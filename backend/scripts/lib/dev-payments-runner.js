// The environment and readiness rules of the LOCAL PAYMENTS-ONLY runner (scripts/dev-payments-runner.js). Pure and testable: no process is started here,
// nothing is read from disk and nothing is printed.
//
// WHAT THE RUNNER IS: the HTTP API plus exactly ONE scheduled job, the Razorpay webhook inbox worker, against the local development database
// `humancare_worldwide_dev` (and no other: not `humancare_dev`, not `humancare_test`, not production). It exists so a Razorpay TEST MODE payment can be
// exercised end to end on one machine without src/worker.js, which would run every scheduled job (Bitrix, scans, purges, quotation publication ...).
//
// WHAT MAKES IT SAFE (every rule is a short code in runnerProblems; the runner refuses to start on any of them):
//   - the environment is backend/.env with EVERY Bitrix / quotation-publication switch forced OFF in memory and the Bitrix webhook URL and inbound token blanked
//     (the file is read, never written); the forced values are applied AFTER the file, so the file cannot turn them back on;
//   - NODE_ENV must be neither production nor test; PAYMENTS_LIVE_MODE must not be "true"; the Razorpay Key ID must be a rzp_test_ key;
//   - DATABASE_URL must be mysql on a loopback host and name EXACTLY `humancare_worldwide_dev`; the entry script then asks the database server itself
//     (SELECT DATABASE()) and refuses unless it answers the same name;
//   - the job list is fixed here and checked against the job module's own name; no other job is ever created.
// Problems are fixed codes; a value (a URL, a key, a secret) is never part of one.
const { isPaymentsEnabled, credentialProblem } = require('../../src/modules/payments/razorpay-config');
const { webhookConfigProblem } = require('../../src/modules/payments/razorpay-webhook.config');

const REQUIRED_DATABASE = 'humancare_worldwide_dev';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const RUNNER_JOBS = Object.freeze(['razorpay-webhook-inbox']);

// Everything that can make the application talk to Bitrix24 or publish a quotation, forced off. A key missing from backend/.env is simply added as "off".
const FORCED_OFF = Object.freeze({
  BITRIX_SYNC_ENABLED: 'false',
  BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'false',
  BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED: 'false',
  BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED: 'false',
  BITRIX_COMMERCIAL_DOCUMENTS_ENABLED: 'false',
  BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED: 'false',
  BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'false',
  BITRIX_QUOTATION_SYNC_ENABLED: 'false',
  BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ENABLED: 'false',
  QUOTATION_AUTO_PUBLISH: 'false',
  BITRIX24_WEBHOOK_URL: '',
  BITRIX_INBOUND_APPLICATION_TOKEN: '',
});

/** The complete environment of the runner: the parsed backend/.env values, then the forced-off switches (which always win). Does not touch process.env. */
function buildDevPaymentsEnv(fileValues, { overrides = {} } = {}) {
  const env = { ...(fileValues || {}), ...overrides, ...FORCED_OFF };
  if (!env.NODE_ENV) env.NODE_ENV = 'development';
  return env;
}

// The database named by a URL, or null.
function databaseNameOf(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'mysql:') return null;
    return decodeURIComponent(url.pathname.replace(/^\//, ''));
  } catch { return null; }
}

/** Fixed codes naming what stops the runner; an empty list means ready. Never contains a value. */
function runnerProblems(env) {
  const problems = [];
  if (env.NODE_ENV === 'production') problems.push('node_env_production');
  if (env.NODE_ENV === 'test') problems.push('node_env_test');

  let url = null;
  try { url = new URL(env.DATABASE_URL); } catch { /* reported below */ }
  if (!url || url.protocol !== 'mysql:') problems.push('database_url_invalid');
  else {
    if (!LOOPBACK_HOSTS.has(url.hostname)) problems.push('database_host_not_local');
    if (databaseNameOf(env.DATABASE_URL) !== REQUIRED_DATABASE) problems.push('database_not_humancare_worldwide_dev');
  }

  if (!isPaymentsEnabled(env)) problems.push('payments_disabled');
  const webhook = webhookConfigProblem(env); // the webhook secret, then the environment id
  if (webhook) problems.push(webhook);
  const credentials = credentialProblem(env);
  if (credentials) problems.push(credentials);
  if (!credentials && !/^rzp_test_/.test(env.RAZORPAY_KEY_ID || '')) problems.push('key_not_test_mode');
  if (env.PAYMENTS_LIVE_MODE === 'true') problems.push('live_mode_flag_set');

  const port = Number(env.PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) problems.push('port_invalid');

  // Defensive: the forced switches really are in force in this environment object.
  for (const [key, value] of Object.entries(FORCED_OFF)) if (env[key] !== value) { problems.push('bitrix_not_forced_off'); break; }
  return [...new Set(problems)];
}

/** What the database SERVER answered: true only for exactly the required development database. */
const identityOk = (row) => Boolean(row) && row.db === REQUIRED_DATABASE;

module.exports = { buildDevPaymentsEnv, runnerProblems, databaseNameOf, identityOk, REQUIRED_DATABASE, RUNNER_JOBS, FORCED_OFF };
