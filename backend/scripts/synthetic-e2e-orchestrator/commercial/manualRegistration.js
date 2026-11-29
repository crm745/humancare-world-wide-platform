// Registration of the run's patient BY HAND, in the person's OWN browser at the harness's web address. The harness opens no browser, never knows the password
// and never asks for it or the code. It then proves from the database, read-only, that exactly the account made for THIS run exists. It cannot see which
// browser or app was used: the report's storage is checked later for that (reportStorage.js).
const { splitPhone } = require('../browserJourney');
const { PORTS } = require('./config');

const CONSENT_TYPE = 'terms_privacy';
const COMPLETED_EVENT = 'register_completed'; // modules/auth/security-events.js

const fail = (code, message = code) => Object.assign(new Error(message), { code });
// Accounts are stored in E.164; matching the last ten digits also catches any other way the same number was written.
const withNumber = (phone) => ({ mobile: { endsWith: phone.slice(-10) } });

// The first number of the pool that no account uses AND no other run holds. A used number cannot register again.
async function selectPhone(pool, { prisma, tryLock }) {
  let registered = 0;
  for (const phone of pool.numbers) {
    if ((await prisma.user.count({ where: withNumber(phone) })) > 0) { registered += 1; continue; }
    const lock = tryLock(phone);
    if (lock) return { phone, lock };
  }
  if (registered) throw fail('phone_pool_no_free_number', `no test number is both unregistered and unlocked (${registered} of ${pool.numbers.length} already have an account)`);
  throw fail('phone_pool_locked', 'every test phone number is locked by another run');
}

// Before anything is shown: no account may exist for this run's email or number.
async function assertNoAccount(prisma, { identity, phone }) {
  const found = await prisma.user.count({ where: { OR: [{ email: identity.email.toLowerCase() }, withNumber(phone)] } });
  if (found) throw fail('account_already_exists', 'an account with this run\'s email or number already exists; start a new run');
}

const instructions = ({ identity, phone, webUrl }) => [
  'REGISTER THIS PATIENT YOURSELF in your own browser. Do not use your own account, and never the dev app on port 8082.',
  `  First check:    http://localhost:${PORTS.api}/health shows {"status":"ok"}`,
  `  Then open:      ${webUrl}/register   (a window that is not signed in there)`,
  `  First name:     ${identity.firstName}`,
  `  Last name:      ${identity.lastName}`,
  '  Gender:         any',
  '  Nationality:    India',
  `  Mobile number:  ${splitPhone(phone)}   (+91)`,
  `  Email:          ${identity.email}`,
  '  Password:       choose your own and remember it; you may need it to sign in again. NEVER type it in this terminal.',
  '  Code:           the Firebase TEST code for this number (phone-pool.local.json). Type it in the browser only.',
  'Tick the consent box, press CREATE ACCOUNT, complete any CAPTCHA and the code, and wait until you are signed in.',
];

// Every condition must hold; the first that does not is named. Reads only.
async function verifyAccount(prisma, { identity, phone, since }) {
  const accounts = await prisma.user.findMany({ where: { OR: [{ email: identity.email.toLowerCase() }, withNumber(phone)] }, include: { consents: true } });
  if (!accounts.length) throw fail('account_not_found', 'no account has this run\'s email or number');
  if (accounts.length !== 1) throw fail('account_ambiguous', 'more than one account has this run\'s email or number');
  const [user] = accounts;
  const refuse = (code, message) => { throw fail(code, message); };
  if (user.email !== identity.email.toLowerCase()) refuse('account_email_mismatch', 'the account\'s email is not this run\'s');
  if (user.mobile !== phone) refuse('account_number_mismatch', 'the account\'s mobile number is not the one reserved for this run');
  if (user.firstName !== identity.firstName || user.lastName !== identity.lastName) refuse('account_name_mismatch', 'the account\'s names are not exactly this run\'s');
  if (!(user.createdAt && new Date(user.createdAt).getTime() >= since.getTime())) refuse('account_not_created_now', 'the account was not created during this registration');
  if (user.isVerified !== true) refuse('account_not_verified', 'the code was not completed');
  if (!(user.consents || []).some((c) => c.type === CONSENT_TYPE && c.accepted === true)) refuse('account_consent_missing', 'the account has no accepted consent');
  if (!(await prisma.securityEvent.count({ where: { userId: user.id, event: COMPLETED_EVENT } }))) refuse('registration_not_completed', 'no completed registration is recorded for the account');
  return { userId: user.id };
}

// Shows what to enter, waits for "done" (no time limit), then verifies. One attempt: anything else ends the run.
async function handoff({ prisma, webUrl, identity, phone, ask, log = console, now = () => new Date(), checkWorkers = () => {} }) {
  await assertNoAccount(prisma, { identity, phone });
  const since = now();
  for (const line of instructions({ identity, phone, webUrl })) log.log(`[register] ${line}`);
  checkWorkers('before the manual registration');
  const answer = ask && await ask('Type "done" here when you are signed in (nothing else, never your password or code): ');
  checkWorkers('after the manual registration');
  // What was typed is compared and dropped: it is never logged or kept.
  if (String(answer || '').trim() !== 'done') throw fail('registration_not_confirmed');
  const { userId } = await verifyAccount(prisma, { identity, phone, since });
  log.log('[register] verified: this account was created for this run');
  return { userId, verifiedAt: now().toISOString() };
}

module.exports = { selectPhone, assertNoAccount, instructions, verifyAccount, handoff };
