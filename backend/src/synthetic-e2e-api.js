// Entry point for the ISOLATED API used by the synthetic E2E orchestrator (scripts/synthetic-e2e-orchestrator/).
//
// It is NOT the normal API entry (src/server.js is untouched and still what `npm start` / `npm run dev` run). It only
// ever starts under the orchestrator, which gives it a sanitized environment and `--require`s the egress guard first.
// Before anything listens it refuses to continue unless EVERY one of these holds (fail closed, any error = refuse):
//   * the egress guard is really installed in this process (checked on the live socket hook, not just an env flag);
//   * Bitrix is off and every Bitrix credential/webhook/token is empty; SMTP and payment credentials are empty;
//   * the port is the isolated one (4400), never 4000 (normal dev API) or 4100 (payment E2E runner);
//   * DATABASE_URL names an approved development database (humancare_dev or humancare_worldwide_dev) on a loopback host, and the API's OWN Prisma connection answers
//     SELECT DATABASE() with that exact development database. The check runs before `./server` is required, so before app.listen.
// Only then does it hand over to the unmodified src/server.js. It starts no job runner and never requires src/worker.js or
// src/jobs (the guard's module tripwire enforces that too).
//
//   node --require scripts/synthetic-e2e-orchestrator/egressGuard.preload.js src/synthetic-e2e-api.js   (orchestrator only)
const fs = require('fs');
const net = require('net');
const { databaseOfUrl } = require('./common/safety/synthetic-e2e-marker');
const { isDevelopmentDatabase } = require('./common/safety/development-databases');

const ISOLATED_API_PORT = 4400;
const FORBIDDEN_PORTS = [4000, 4100];
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]'];
const BLANK_REQUIRED = ['BITRIX24_WEBHOOK_URL', 'BITRIX_INBOUND_APPLICATION_TOKEN', 'BITRIX_ALLOWED_PORTAL_HOST', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'];

function egressGuardInstalled() {
  return net.Socket.prototype.connect.name === 'guardedConnect';
}

function databaseHost(url) {
  try { return new URL(String(url)).hostname.toLowerCase(); } catch { return null; }
}

function commercialProblems(env) {
  const problems = [];
  if (!String(env.RAZORPAY_KEY_ID || '').startsWith('rzp_test_')) problems.push('razorpay_key_not_test_mode');
  if (!['', 'false'].includes(env.PAYMENTS_LIVE_MODE || '')) problems.push('payments_live_mode_set');
  if (/^(prod|production|live)/.test(env.PAYMENTS_ENVIRONMENT_ID || 'production')) problems.push('payments_environment_id_not_test');
  if (env.STORAGE_PROVIDER !== 's3' || !env.HC_E2E_TEST_BUCKET || env.AWS_S3_BUCKET !== env.HC_E2E_TEST_BUCKET) problems.push('storage_not_the_test_bucket');
  if (env.AWS_S3_READ_FALLBACK_BUCKET) problems.push('storage_read_fallback_set');
  if (!['', 'false'].includes(env.BITRIX_PRODUCTION_DATA_ENABLED || '')) problems.push('production_data_switch_set');
  if (env.DOCUMENT_AUTO_SHARE === 'true') problems.push('document_auto_share_in_api');
  if (!egressIsAllowListed(env)) problems.push('egress_not_allow_listed');
  return problems;
}

// The Commercial API may reach ONLY Razorpay, the Firebase certificate host, the test bucket and a non-loopback ClamAV (commercial/env.js).
function egressIsAllowListed(env) {
  let hosts;
  try { hosts = JSON.parse(env.HC_EGRESS_ALLOW_HOSTS || 'null'); } catch { return false; }
  if (!Array.isArray(hosts) || !hosts.length) return false;
  const permitted = new Set(['api.razorpay.com', 'www.googleapis.com', `${env.HC_E2E_TEST_BUCKET}.s3.${env.AWS_REGION}.amazonaws.com`, String(env.CLAMAV_HOST || '').toLowerCase()].filter(Boolean));
  return hosts.every((host) => permitted.has(host));
}

// Every configuration problem that can be decided WITHOUT touching the database. Pure; codes only (never a value).
function apiConfigurationProblems(env = process.env) {
  const problems = [];
  if (!egressGuardInstalled()) problems.push('egress_guard_not_installed');
  if (env.HC_EGRESS_ROLE !== 'api') problems.push('egress_role_not_api');
  if (env.NODE_ENV === 'production') problems.push('production_refused');
  if (env.NODE_ENV === 'test') problems.push('test_environment_refused');
  const port = Number(env.PORT);
  if (port !== ISOLATED_API_PORT || FORBIDDEN_PORTS.includes(port)) problems.push('port_not_isolated_4400');
  if (env.BITRIX_SYNC_ENABLED !== 'false') problems.push('bitrix_sync_not_false');
  if (!['false', ''].includes(env.BITRIX_PRIVATE_CHARTER_DEAL_ENABLED || '')) problems.push('bitrix_deal_switch_not_off');
  if (!['false', ''].includes(env.BITRIX_QUOTATION_SYNC_ENABLED || '')) problems.push('bitrix_quotation_switch_not_off');
  // The COMMERCIAL profile (scripts/synthetic-e2e-orchestrator/commercial) needs Razorpay TEST MODE and the dedicated S3 test bucket. Everything else, Bitrix
  // and SMTP included, stays blank. Without HC_E2E_PROFILE the rules are exactly the Private Charter ones.
  const commercial = env.HC_E2E_PROFILE === 'commercial';
  const permitted = commercial ? ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] : [];
  for (const key of BLANK_REQUIRED) if (!permitted.includes(key) && String(env[key] || '') !== '') problems.push(`${key.toLowerCase()}_not_blank`);
  if (!commercial && env.PAYMENTS_ENABLED === 'true') problems.push('payments_enabled');
  if (commercial) problems.push(...commercialProblems(env));
  if (String(env.SYNTHETIC_E2E_AUTO_APPROVE || '') === 'true') problems.push('auto_approve_enabled_in_api');
  // The synthetic approval secret belongs to the dedicated worker's approval engine only. The API must never hold it.
  if (String(env.SYNTHETIC_E2E_SECRET || '') !== '') problems.push('synthetic_secret_present_in_api');
  if (!isDevelopmentDatabase(databaseOfUrl(env.DATABASE_URL))) problems.push('database_not_identified');
  if (!LOOPBACK_HOSTS.includes(databaseHost(env.DATABASE_URL))) problems.push('database_host_not_loopback');
  return problems;
}

// The one check that needs the database: the API's own connection must answer an approved exact development database name.
async function confirmDatabase(prisma) {
  try {
    const rows = await prisma.$queryRaw`SELECT DATABASE() AS db`;
    return Boolean(rows && rows[0] && isDevelopmentDatabase(rows[0].db));
  } catch {
    return false;
  }
}

// Fails closed: throws (naming every problem by code) unless every check holds.
async function assertApiSafeToRun(prisma, env = process.env) {
  const problems = apiConfigurationProblems(env);
  if (!problems.length && !(await confirmDatabase(prisma))) problems.push('database_not_identified');
  if (problems.length) throw Object.assign(new Error(`refused: ${problems.join(', ')}`), { problems });
}

function note(event) {
  const file = process.env.HC_EGRESS_EVIDENCE;
  if (!file) return;
  try { fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, role: 'api', ...event })}\n`); } catch { /* reported by the orchestrator as a missing record */ }
}

async function main() {
  // dotenv never overrides a variable that is already set (even to ""), so the orchestrator's environment wins.
  require('dotenv').config();
  const { prisma } = require('./db/prisma');
  try {
    await assertApiSafeToRun(prisma);
    // A second look after Prisma has loaded: nothing may have changed the effective environment.
    const again = apiConfigurationProblems(process.env);
    if (again.length) throw Object.assign(new Error(`refused: ${again.join(', ')}`), { problems: again });
    note({ kind: 'database_identity_ok', database: databaseOfUrl(process.env.DATABASE_URL) });
  } catch (err) {
    note({ kind: 'identity_failed', problems: err.problems || ['error'] });
    console.error(`[synthetic-e2e-api] Could not start: ${err.message}`);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(1);
    return;
  }
  const { server } = require('./server'); // listens on PORT (4400) only now; the Commercial profile on 127.0.0.1 only
  if (process.env.HC_E2E_PROFILE === 'commercial') reportEffectiveConfig(server);
}

// The Commercial gate reads this back instead of trusting the configuration it intended: the allow-list of the INSTALLED guard, the address actually bound,
// and the effective environment as names and non-secret switches. Written once, when the server is listening.
function reportEffectiveConfig(server, { env = process.env, write = note, policy } = {}) {
  const { describeEnv } = require('../scripts/synthetic-e2e-orchestrator/commercial/effectiveConfig');
  const send = () => {
    const installed = policy !== undefined ? policy : require('../scripts/synthetic-e2e-orchestrator/egressGuard').installedPolicy();
    write({ kind: 'api_effective_config', allowHosts: installed ? installed.allowOnlyHosts() : null, listening: server.address(), ...describeEnv(env) });
  };
  if (server.listening) send(); else server.once('listening', send);
}

if (require.main === module) {
  main().catch((err) => {
    note({ kind: 'identity_failed', problems: ['unexpected_error'] });
    console.error('[synthetic-e2e-api] Unexpected error:', err.message);
    process.exit(1);
  });
}

module.exports = { ISOLATED_API_PORT, apiConfigurationProblems, confirmDatabase, assertApiSafeToRun, egressGuardInstalled, reportEffectiveConfig };
