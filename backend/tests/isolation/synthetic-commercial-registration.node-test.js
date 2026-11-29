// Commercial E2E: registration BY HAND in the person's own browser. Stand-ins only: no browser, database, network or process.
const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BACKEND = path.resolve(__dirname, '..', '..');
const dir = path.join(BACKEND, 'scripts', 'synthetic-e2e-orchestrator');
const registration = require(path.join(dir, 'commercial', 'manualRegistration'));
const verify = require(path.join(dir, 'commercial', 'verify'));
const engine = require(path.join(dir, 'commercial', 'engine'));
const { orchestrate } = require(path.join(dir, 'commercial', 'run'));
const { buildCommercialIdentity } = require(path.join(dir, 'commercial', 'identity'));

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-register-'));
const PHONE = '+917000000001';
const SECRET = 'Chosen-by-the-person-9!';
const CODE = '654321';
const RUN = 'RUN-20261127-abc123';
const identity = buildCommercialIdentity(RUN, PHONE);
const START = new Date('2026-11-27T10:00:00Z');

const goodAccount = (over = {}) => ({
  id: 42, email: identity.email.toLowerCase(), mobile: PHONE, firstName: identity.firstName, lastName: identity.lastName, createdAt: new Date('2026-11-27T10:01:00Z'),
  isVerified: true, consents: [{ type: 'terms_privacy', accepted: true }], ...over,
});
// `accounts` is what exists once the person has registered; before that there is nothing.
function database({ accounts = [goodAccount()], completed = 1, existing = 0 } = {}) {
  const calls = [];
  const read = (name, value) => async (args) => { calls.push([name, args]); return value; };
  return { calls, user: { count: read('count', existing), findMany: read('findMany', accounts) }, securityEvent: { count: read('events', completed) } };
}
const handoff = ({ prisma = database(), ask = async () => 'done', logs = [] } = {}) => registration.handoff({
  prisma, webUrl: 'http://localhost:8481', identity, phone: PHONE, ask, now: () => START, log: { ...quiet, log: (m) => logs.push(m) },
});

test('register: the run\'s identity has no password at all', () => {
  assert.ok(!Object.keys(identity).includes('password'));
  assert.deepStrictEqual([identity.firstName, identity.lastName, identity.patientName], ['E2E-TEST', 'Rabc123', `E2E-TEST ${RUN}`]);
});

test('register: shows what to enter in the person\'s own browser, waits for "done", verifies, and keeps only the user id and time', async () => {
  const prisma = database();
  const logs = [];
  const asked = [];
  const result = await handoff({ prisma, logs, ask: async (q) => { asked.push(q); return ' done '; } });
  assert.deepStrictEqual(result, { userId: 42, verifiedAt: START.toISOString() });
  const shown = logs.join('\n');
  for (const text of ['E2E-TEST', 'Rabc123', '7000000001', identity.email, 'India', 'Do not use your own account', 'never the dev app on port 8082', 'http://localhost:8481/register', 'http://localhost:4400/health', 'NEVER type it in this terminal']) assert.ok(shown.includes(text), text);
  assert.match(shown, /Password: +choose your own/);
  assert.ok(!shown.includes(CODE));
  assert.strictEqual(asked.length, 1);
  assert.match(asked[0], /never your password or code/);
  assert.strictEqual(prisma.calls[0][0], 'count', 'an existing account is looked for before anything is shown');
});

test('register: anything but "done" or a pre-existing account stops, with nothing typed echoed', async () => {
  for (const [over, code] of [
    [{ ask: async () => SECRET }, 'registration_not_confirmed'], [{ ask: async () => CODE }, 'registration_not_confirmed'], [{ ask: null }, 'registration_not_confirmed'],
    [{ prisma: database({ existing: 1 }) }, 'account_already_exists'],
  ]) {
    const logs = [];
    await assert.rejects(handoff({ ...over, logs }), (err) => {
      assert.strictEqual(err.code, code);
      for (const secret of [SECRET, CODE]) assert.ok(!`${err.message} ${err.stack} ${logs.join(' ')}`.includes(secret), code);
      return true;
    });
    if (code === 'account_already_exists') assert.deepStrictEqual(logs, [], 'no details are shown');
  }
});

test('register: every identity safeguard fails on its own', async () => {
  for (const [world, code] of [
    [{ accounts: [] }, 'account_not_found'],
    [{ accounts: [goodAccount(), goodAccount({ id: 43 })] }, 'account_ambiguous'],
    [{ accounts: [goodAccount({ email: 'someone@example.com' })] }, 'account_email_mismatch'],
    [{ accounts: [goodAccount({ mobile: '+917000000009' })] }, 'account_number_mismatch'],
    [{ accounts: [goodAccount({ firstName: 'Real' })] }, 'account_name_mismatch'],
    [{ accounts: [goodAccount({ lastName: 'rabc123' })] }, 'account_name_mismatch'],
    [{ accounts: [goodAccount({ createdAt: new Date('2026-11-27T09:59:59Z') })] }, 'account_not_created_now'], // for example the person's own account
    [{ accounts: [goodAccount({ isVerified: false })] }, 'account_not_verified'],
    [{ accounts: [goodAccount({ consents: [] })] }, 'account_consent_missing'],
    [{ accounts: [goodAccount({ consents: [{ type: 'terms_privacy', accepted: false }] })] }, 'account_consent_missing'],
    [{ completed: 0 }, 'registration_not_completed'],
  ]) {
    await assert.rejects(handoff({ prisma: database(world) }), { code }, code);
  }
});

test('register: the number chosen is one no account uses and no run holds', async () => {
  const pool = { numbers: ['+917000000001', '+917000000002', '+917000000003'] };
  const used = { '7000000001': 1 };
  const prisma = { user: { count: async ({ where }) => used[where.mobile.endsWith] || 0 } };
  const tried = [];
  const chosen = await registration.selectPhone(pool, { prisma, tryLock: (n) => { tried.push(n); return n.endsWith('3') ? 'lock-3' : null; } });
  assert.deepStrictEqual(chosen, { phone: '+917000000003', lock: 'lock-3' });
  assert.deepStrictEqual(tried, ['+917000000002', '+917000000003'], 'a used number is never even locked');
  await assert.rejects(registration.selectPhone(pool, { prisma, tryLock: () => null }), { code: 'phone_pool_no_free_number' });
  await assert.rejects(registration.selectPhone(pool, { prisma: { user: { count: async () => 0 } }, tryLock: () => null }), { code: 'phone_pool_locked' });
});

test('register: a request of any other account is refused afterwards', async () => {
  const prisma = { serviceRequest: { findUnique: async () => ({ id: 7, userId: 5, serviceKey: 'commercialair_stretcher', patientName: identity.patientName, bitrixLeadId: null }) } };
  for (const patientUserId of [42, undefined]) {
    await assert.rejects(verify.submitted(prisma, { requestId: 7, travelType: 'stretcher', patientName: identity.patientName, patientUserId }), { code: 'request_not_this_runs_account' });
  }
});

test('Private Charter: its browser journey still registers by itself, and Commercial no longer launches one', () => {
  const journey = fs.readFileSync(path.join(dir, 'browserJourney.js'), 'utf8');
  for (const step of ["await step('fill-registration'", "await step('submit-registration'", "await step('firebase-otp'", 'await page.keyboard.type(testCode']) assert.ok(journey.includes(step), step);
  assert.ok(!/register = null|if \(register\)/.test(journey));
  assert.ok(!fs.existsSync(path.join(dir, 'commercial', 'journey.js')));
  for (const file of fs.readdirSync(path.join(dir, 'commercial'))) {
    const code = fs.readFileSync(path.join(dir, 'commercial', file), 'utf8');
    assert.ok(!/require\('playwright'\)|runJourney|chromium|\.fill\(|keyboard\.type/.test(code), file);
  }
});

// ---- the whole run up to the request step -----------------------------------------------------------------------------------------------------------
function world({ typed = 'done', unverified = false } = {}) {
  const backup = path.join(tmp(), 'dump.sql');
  fs.writeFileSync(backup, 'x');
  const events = [];
  const logs = [];
  const asked = [];
  let account = null;
  const prisma = {
    user: {
      count: async () => (account ? 1 : 0),
      findMany: async () => (account ? [account] : []),
    },
    securityEvent: { count: async () => 1 },
  };
  const note = (name, value) => async () => { events.push(name); return value; };
  const deps = {
    readEnvFile: () => ({
      DATABASE_URL: 'mysql://app:pw@localhost:3306/humancare_dev', BITRIX24_WEBHOOK_URL: 'https://portal.example.invalid/rest/1/t/', BITRIX_ALLOWED_PORTAL_HOST: 'portal.example.invalid',
      AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b', RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'w'.repeat(20),
    }),
    readLocal: () => ({ testBucket: 'hc-e2e-test', testRegion: 'ap-south-1', paymentsEnvironmentId: 'e2e-local', tunnel: { type: 'quick', publicUrl: 'https://abc.trycloudflare.com/' }, backupFile: backup, backupRestoreVerified: true, attachAdminId: 3, autoPublishAdminId: 2 }),
    workersRunning: () => [], recoverOrphans: () => ({ terminated: [], unresolved: [], unverified: [] }), signals: new EventEmitter(), exit: () => {},
    createRegistry: () => ({ add: () => {}, ended: () => {}, snapshot: () => {}, terminate: () => {}, close: () => {} }),
    createPolicy: note('policy', { policy: {}, selfTest: Promise.resolve({ ok: true }) }), openDatabase: note('database', prisma), clamavReady: note('clamav', true), publisherProblem: async () => null,
    startStack: async () => ({ web: { url: 'http://localhost:8481' }, egress: {}, gate: {}, stopAll: async () => {} }),
    assertGate: note('gate', { checks: [] }), fixtures: { generateSyntheticPdf: async () => 'x.pdf' }, verify: () => ({ unrelatedSnapshot: async () => ({}) }),
    safety: { tryAcquirePhoneLock: () => 'lock', releasePhoneLock: () => events.push('unlock') },
    manualRequest: () => ({ handoff: async () => { events.push('submit'); throw Object.assign(new Error('far enough'), { code: 'stop_here' }); } }),
    log: { ...quiet, log: (m) => logs.push(m) },
    ask: async (question) => {
      asked.push(question);
      const approval = /"(APPROVE [^"]+)"/.exec(question);
      if (approval) { events.push(approval[1].split(' ')[1]); return approval[1]; }
      events.push('person');
      const name = /E2E-TEST (RUN-\d{8}-[0-9a-f]{6})/;
      // The person registers while the harness waits.
      const manifest = JSON.parse(fs.readFileSync(engine.manifestPath(path.join(base.runsDir, fs.readdirSync(base.runsDir)[0])), 'utf8'));
      const own = buildCommercialIdentity(name.exec(manifest.patientName)[1], PHONE);
      account = goodAccount({ email: own.email.toLowerCase(), lastName: own.lastName, createdAt: new Date(Date.now() + 1000), isVerified: !unverified });
      return typed;
    },
  };
  const base = { runsDir: tmp(), locksDir: tmp(), loadPhonePool: () => ({ numbers: [PHONE], testCode: CODE }) };
  const everything = () => {
    const files = fs.readdirSync(base.runsDir, { recursive: true }).map((f) => path.join(base.runsDir, f)).filter((f) => fs.statSync(f).isFile());
    return `${files.map((f) => fs.readFileSync(f, 'utf8')).join('\n')}\n${logs.join('\n')}`;
  };
  return { deps, base, events, logs, asked, everything };
}
const manifestOf = (w) => engine.readManifest(path.join(w.base.runsDir, fs.readdirSync(w.base.runsDir)[0]));

test('run: approve, register in your own browser, verify, then the existing sequence continues with the account recorded', async () => {
  const w = world();
  await assert.rejects(orchestrate({ travelType: 'stretcher' }, w.base, w.deps), { code: 'stop_here' });
  assert.deepStrictEqual(w.events.filter((e) => ['tunnel', 'register', 'person', 'submit', 'unlock'].includes(e)), ['tunnel', 'register', 'person', 'submit', 'submit', 'unlock']);
  assert.strictEqual(manifestOf(w).registration.userId, 42);
  assert.deepStrictEqual(Object.keys(manifestOf(w).registration), ['userId', 'verifiedAt']);
  assert.ok(w.asked.some((q) => /APPROVE register/.test(q)));
  assert.ok(!w.everything().includes(CODE), 'the code is nowhere');
  assert.ok(!JSON.stringify(manifestOf(w)).includes('7000000001'), 'the number is not in the manifest');
});

test('run: an unconfirmed or unverified account stops before any request step, and two runs never share an identity', async () => {
  const ids = new Set();
  for (const [over, code] of [[{ typed: SECRET }, 'registration_not_confirmed'], [{ unverified: true }, 'account_not_verified']]) {
    const w = world(over);
    await assert.rejects(orchestrate({ travelType: 'stretcher' }, w.base, w.deps), { code });
    assert.ok(!w.events.includes('submit') && w.events.includes('unlock'), code);
    assert.strictEqual(manifestOf(w).registration, undefined);
    assert.ok(!w.everything().includes(SECRET) && !w.everything().includes(CODE), code);
    ids.add(manifestOf(w).patientName);
  }
  assert.strictEqual(ids.size, 2);
});
