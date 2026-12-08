// READ-ONLY audit: which existing Private Charter Case -> Bitrix24 Deal links would fail today's identity checks?
//
//   AUDIT_DATABASE_URL=mysql://<read-only user>:<password>@<host>:<port>/<the application's database> node scripts/audit-private-charter-deal-links.js --read-only
//
// It changes nothing, anywhere, and repairs nothing:
//   * --read-only must be given; there is no other mode.
//   * The database is reached only through AUDIT_DATABASE_URL (never DATABASE_URL), and the server's own SHOW GRANTS must prove that this user can only read.
//   * Bitrix24 gets crm.deal.get and crm.deal.list and nothing else: the one function that sends requests refuses every other method.
//   * Needs BITRIX_SYNC_ENABLED=true, BITRIX_PRIVATE_CHARTER_DEAL_ENABLED=true, BITRIX24_WEBHOOK_URL, BITRIX_ALLOWED_PORTAL_HOST (required here), and
//     BITRIX_PRIVATE_CHARTER_RUN_SECRET when any request is bound to a Run ID. The database NAME must be the application's: Run ID signatures cover it.
// The verdict on each Deal is the application's own (verifyPrivateCharterDeal, private-charter-identity.js). On top of it, the Case reference is searched
// in every category, to find a second Deal carrying it. Output: counts, Case IDs and short codes. Never a name, number, address, tag, URL or secret.
//
// Overall result and exit code:  PASS 0 (every link verified) | REVIEW REQUIRED 1 (findings for a person, or no link at all) |
//                                BLOCKED 2 (refused to start, or some link could not be read: the audit is not complete).
const path = require('path');
const { verifyPrivateCharterDeal } = require('../src/modules/bitrix/deal-document-worker.service');
const bitrixDealApi = require('../src/modules/bitrix/bitrix-deal.api');
const { linkPipeline } = require('../src/modules/bitrix/deal-document-safeguards');
const { databaseOf } = require('../src/modules/bitrix/private-charter-identity');
const { isPrivateCharterDealEnabled, bitrixHostProblem } = require('../src/modules/bitrix/bitrix-config');
const { FIELD } = require('../src/modules/bitrix/bitrix-deal');
const { ACTUAL_FIELD, PROFILE_TEST } = require('../src/modules/bitrix/bitrix-profiles');
const { sharedDispatcher } = require('../src/modules/bitrix/queue/dispatcher');
const { PRIVATE_CHARTER_KEY } = require('../src/common/constants/request.constants');

const READ_ONLY_FLAG = '--read-only';
const DATABASE_VARIABLE = 'AUDIT_DATABASE_URL';
const ALLOWED_METHODS = new Set(['crm.deal.get.json', 'crm.deal.list.json']);
const READ_PRIVILEGES = new Set(['USAGE', 'SELECT', 'SHOW VIEW']);
const EXIT = { PASS: 0, 'REVIEW REQUIRED': 1, BLOCKED: 2 };
// Answers that arrived but cannot be judged. Every other failure to read is "unreadable".
const INCOMPLETE_ANSWERS = new Set(['unexpected_shape', 'unreadable_response', 'no_result']);

const safeCode = (code) => (typeof code === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(code) ? code : 'unknown');
const refused = (code) => ({ refused: code, result: 'BLOCKED', exitCode: EXIT.BLOCKED });

function environmentProblem(env) {
  if (!env[DATABASE_VARIABLE]) return 'audit_database_url_missing';
  if (!databaseOf({ DATABASE_URL: env[DATABASE_VARIABLE] })) return 'database_not_identified';
  if (!isPrivateCharterDealEnabled(env)) return 'bitrix_switches_off';
  if (!env.BITRIX24_WEBHOOK_URL) return 'webhook_not_configured';
  if (!String(env.BITRIX_ALLOWED_PORTAL_HOST || '').trim()) return 'portal_allowlist_required';
  return bitrixHostProblem(env) ? 'portal_host_not_allowed' : null;
}

// null only when every grant of the connected user is a read grant. Anything not understood (a role, a REVOKE, a column list) refuses.
async function readOnlyDatabaseProblem(prisma) {
  let rows;
  try { rows = await prisma.$queryRawUnsafe('SHOW GRANTS FOR CURRENT_USER'); } catch { return 'database_grants_unreadable'; }
  let canSelect = false;
  for (const row of Array.isArray(rows) ? rows : []) {
    const value = Object.values(row || {})[0];
    const grant = /^GRANT ([A-Z ,]+) ON \S.* TO .+$/.exec(value instanceof Uint8Array ? Buffer.from(value).toString() : String(value));
    if (!grant || /WITH GRANT OPTION/i.test(grant[0])) return 'database_not_read_only';
    const privileges = grant[1].split(',').map((privilege) => privilege.trim());
    if (privileges.some((privilege) => !READ_PRIVILEGES.has(privilege))) return 'database_not_read_only';
    if (privileges.includes('SELECT')) canSelect = true;
  }
  return canSelect ? null : 'database_grants_unreadable';
}

// The only way a request leaves this script.
function readOnlyFetch(env, fetchImpl) {
  return async (url, init) => {
    const base = env.BITRIX24_WEBHOOK_URL;
    if (!String(url).startsWith(base) || !ALLOWED_METHODS.has(String(url).slice(base.length))) throw new Error('The audit may only read Deals.');
    return fetchImpl(url, { ...init, redirect: 'error' });
  };
}

// The Deal keys the identity check looks at. An answer without one of them is incomplete, which is reported as such rather than as a mismatch.
const identityKeys = (profile) => (profile.name === PROFILE_TEST
  ? ['ID', 'CATEGORY_ID', FIELD.REFERENCE, FIELD.PATIENT_NAME, FIELD.PATIENT_MOBILE]
  : ['ID', 'CATEGORY_ID', ACTUAL_FIELD.CASE_REFERENCE, ACTUAL_FIELD.PATIENT_NAME, ACTUAL_FIELD.CONTACT_NUMBER]);

// -> { caseId, outcome: 'verified' | 'missing' | 'mismatch' | 'unreadable' | 'incomplete', codes: [..] }
async function auditLink({ prisma, env, options }, row) {
  const { case: caseRecord, ...link } = row;
  const verdictOf = (outcome, ...codes) => ({ caseId: link.caseId, outcome, codes });
  let answer = null;
  const api = {
    async getDeal(dealId) {
      answer = await bitrixDealApi.getDeal(dealId, options);
      return answer;
    },
  };
  const checked = await verifyPrivateCharterDeal({ prisma, env, api }, link, caseRecord);
  const profile = linkPipeline(link);

  let verdict;
  if (checked.status === 'ok') verdict = verdictOf('verified');
  else if (checked.status === 'not_found') verdict = verdictOf('missing', 'deal_not_found');
  else if (checked.status === 'mismatch') {
    const partial = answer && answer.status === 'ok' && identityKeys(profile).some((key) => !Object.prototype.hasOwnProperty.call(answer.deal, key));
    verdict = partial ? verdictOf('incomplete', 'incomplete_response') : verdictOf('mismatch', safeCode(checked.code));
  } else {
    const code = safeCode(checked.code);
    return verdictOf(INCOMPLETE_ANSWERS.has(code) ? 'incomplete' : 'unreadable', code); // Bitrix could not be read: no second call
  }
  if (!profile) return verdict;

  // Does exactly this Deal, and only it, carry the Case reference?
  const found = await bitrixDealApi.findDealsByReference(caseRecord.referenceNumber, { ...options, profile, anyCategory: true });
  let code = null;
  if (found.status === 'multiple') code = 'duplicate_reference';
  else if (found.status === 'single' && found.dealIds[0] !== link.bitrixDealId) code = 'reference_on_another_deal';
  else if (found.status === 'none' && verdict.outcome === 'verified') code = 'reference_search_empty';
  else if (found.status === 'uncertain') code = `reference_search_${safeCode(found.reason)}`;
  if (!code) return verdict;
  if (verdict.outcome !== 'verified') return { ...verdict, codes: [...verdict.codes, code] };
  // A verified Deal whose search could not be completed is unreadable; a search that answered something else is ambiguous.
  const answered = found.status !== 'uncertain' || ['truncated', 'total_invalid', 'total_inconsistent', 'filter_not_honoured', ...INCOMPLETE_ANSWERS].includes(found.reason);
  return verdictOf(answered ? 'incomplete' : 'unreadable', code);
}

function summarise(database, verdicts, unlinked) {
  const count = (outcome) => verdicts.filter((verdict) => verdict.outcome === outcome).length;
  const mismatchesByCode = {};
  for (const { outcome, codes } of verdicts) if (outcome === 'mismatch') mismatchesByCode[codes[0]] = (mismatchesByCode[codes[0]] || 0) + 1;
  const totals = { linked: verdicts.length, verified: count('verified'), missing: count('missing'), mismatched: count('mismatch'), unreadable: count('unreadable'), incomplete: count('incomplete') };
  let result = totals.verified === totals.linked && totals.linked > 0 ? 'PASS' : 'REVIEW REQUIRED';
  if (totals.unreadable) result = 'BLOCKED';
  return { database, result, exitCode: EXIT[result], totals, unlinked, mismatchesByCode, findings: verdicts.filter((verdict) => verdict.outcome !== 'verified') };
}

function format(report) {
  if (report.refused) return `Private Charter Deal link audit: refused (${report.refused}). Nothing was audited.\nRESULT: BLOCKED`;
  const { totals, mismatchesByCode, findings } = report;
  return [
    `Private Charter Deal link audit (read-only), database ${report.database}`,
    `Linked Private Charter Cases:        ${totals.linked}`,
    `Verified links:                      ${totals.verified}`,
    `Missing Deals:                       ${totals.missing}`,
    `Identity mismatches:                 ${totals.mismatched}`,
    ...Object.keys(mismatchesByCode).sort().map((code) => `    ${code}: ${mismatchesByCode[code]}`),
    `Unreadable Deals:                    ${totals.unreadable}`,
    `Incomplete or ambiguous responses:   ${totals.incomplete}`,
    `Not audited (link without a Deal ID): ${report.unlinked}`,
    ...(findings.length ? ['', 'Findings (Case ID, outcome, reason codes):', ...findings.map((f) => `  ${f.caseId}  ${f.outcome}  ${f.codes.join(',')}`)] : []),
    '',
    `RESULT: ${report.result}`,
  ].join('\n');
}

// `prisma` is built by `connect(url)` only after every other check has passed. `fetchImpl` and `gateway` are replaced by tests.
async function run({ argv, env, connect, fetchImpl, gateway }) {
  if (argv.length !== 1 || argv[0] !== READ_ONLY_FLAG) return refused('read_only_flag_required');
  const problem = environmentProblem(env);
  if (problem) return refused(problem);

  const auditEnv = { ...env, DATABASE_URL: env[DATABASE_VARIABLE] };
  const options = {
    env: auditEnv,
    fetchImpl: readOnlyFetch(auditEnv, fetchImpl || ((...args) => fetch(...args))),
    gateway: gateway || (fetchImpl ? undefined : sharedDispatcher()), // real calls keep the shared rate limit and circuit breaker
  };

  let prisma = null;
  try {
    prisma = connect(auditEnv.DATABASE_URL);
    const databaseProblem = await readOnlyDatabaseProblem(prisma);
    if (databaseProblem) return refused(databaseProblem);

    const privateCharter = { case: { serviceRequest: { serviceKey: PRIVATE_CHARTER_KEY } } };
    const links = await prisma.bitrixDealLink.findMany({
      where: { bitrixDealId: { not: null }, ...privateCharter },
      orderBy: { caseId: 'asc' },
      select: {
        caseId: true, bitrixDealId: true, categoryId: true, profile: true,
        case: { select: { id: true, referenceNumber: true, patientName: true, serviceRequest: { select: { id: true, userId: true, serviceKey: true, referenceNumber: true, patientName: true, patientContact: true } } } },
      },
    });
    const unlinked = await prisma.bitrixDealLink.count({ where: { bitrixDealId: null, ...privateCharter } });

    const verdicts = [];
    for (const link of links) {
      try {
        verdicts.push(await auditLink({ prisma, env: auditEnv, options }, link));
      } catch {
        verdicts.push({ caseId: link.caseId, outcome: 'unreadable', codes: ['audit_error'] }); // never skipped, never the error's text
      }
    }
    return summarise(databaseOf(auditEnv), verdicts, unlinked);
  } catch {
    return refused('database_read_failed');
  } finally {
    if (prisma && prisma.$disconnect) await prisma.$disconnect().catch(() => undefined);
  }
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  // Any other client built while this script runs must not hold the application's read-write connection either.
  process.env.DATABASE_URL = process.env[DATABASE_VARIABLE] || 'mysql://blocked:blocked@127.0.0.1:1/audit_url_missing';
  const connect = (url) => {
    const { PrismaClient } = require('@prisma/client');
    return new PrismaClient({ datasourceUrl: url, log: [] });
  };
  let report;
  try {
    report = await run({ argv: process.argv.slice(2), env: process.env, connect });
  } catch {
    report = refused('unexpected_error');
  }
  console.log(format(report));
  process.exitCode = report.exitCode;
}

if (require.main === module) main();

module.exports = { run, format, readOnlyDatabaseProblem, readOnlyFetch, READ_ONLY_FLAG, DATABASE_VARIABLE };
