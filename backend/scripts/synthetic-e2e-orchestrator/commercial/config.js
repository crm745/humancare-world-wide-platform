// Operator-local settings (commercial-e2e.local.json, gitignored) and the preflight rules of a Commercial run. backend/.env is only READ. Codes, never values.
const fs = require('fs');
const path = require('path');
const { databaseOfUrl } = require('../../../src/common/safety/synthetic-e2e-marker');
const { isDevelopmentDatabase } = require('../../../src/common/safety/development-databases');
const { isLoopbackDatabase } = require('../childEnv');

const LOCAL_FILE = path.join(__dirname, '..', 'commercial-e2e.local.json');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/; // no dots: the SDK then uses one host, which is what the egress allow-list names
const LOCAL_SCANNER = /^(localhost|::1|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)?$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const ENVIRONMENT_ID = /^[a-z][a-z0-9_-]{1,31}$/;
const PORTS = Object.freeze({ api: 4400, web: 8481, portal: 3200, forwarder: 4401 });

function readLocalConfig(file = LOCAL_FILE) {
  if (!fs.existsSync(file)) throw Object.assign(new Error('commercial-e2e.local.json does not exist (copy the .example file)'), { code: 'local_config_missing' });
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw Object.assign(new Error('commercial-e2e.local.json is not valid JSON'), { code: 'local_config_invalid' }); }
}

function storageProblems(local, env) {
  const problems = [];
  if (!BUCKET.test(local.testBucket || '')) problems.push('test_bucket_missing');
  if (!REGION.test(local.testRegion || '')) problems.push('test_region_missing');
  // A DEDICATED test bucket: never the one backend/.env names, nor its read fallback.
  if (local.testBucket && [env.AWS_S3_BUCKET, env.AWS_S3_READ_FALLBACK_BUCKET].includes(local.testBucket)) problems.push('test_bucket_is_the_env_bucket');
  if (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) problems.push('aws_credentials_missing');
  return problems;
}

function razorpayProblems(local, env) {
  const problems = [];
  if (!String(env.RAZORPAY_KEY_ID || '').startsWith('rzp_test_')) problems.push('razorpay_key_not_test_mode');
  if (!['', 'false'].includes(env.PAYMENTS_LIVE_MODE || '')) problems.push('payments_live_mode_set');
  if (!env.RAZORPAY_KEY_SECRET) problems.push('razorpay_key_secret_missing');
  if (!env.RAZORPAY_WEBHOOK_SECRET || env.RAZORPAY_WEBHOOK_SECRET.length < 16 || env.RAZORPAY_WEBHOOK_SECRET === env.RAZORPAY_KEY_SECRET) problems.push('razorpay_webhook_secret_invalid');
  const id = local.paymentsEnvironmentId || '';
  if (!ENVIRONMENT_ID.test(id) || /^(prod|production|live)/.test(id)) problems.push('payments_environment_id_invalid');
  return problems;
}

// A named tunnel keeps one address; a quick tunnel's address changes every run, so the operator confirms the webhook was updated.
function tunnelProblems(local) {
  const tunnel = local.tunnel || {};
  const problems = [];
  if (!['named', 'quick'].includes(tunnel.type)) problems.push('tunnel_type_missing');
  let url = null;
  try { url = new URL(tunnel.publicUrl); } catch { /* reported below */ }
  if (!url || url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.username) problems.push('tunnel_public_url_invalid');
  else if (/^(localhost|127\.|\[)/.test(url.hostname)) problems.push('tunnel_public_url_invalid');
  else if (tunnel.type === 'named' && url.hostname.endsWith('.trycloudflare.com')) problems.push('tunnel_named_url_is_a_quick_url');
  else if (tunnel.type === 'quick' && !url.hostname.endsWith('.trycloudflare.com')) problems.push('tunnel_quick_url_unexpected');
  return problems;
}

function bitrixAndDatabaseProblems(env) {
  const problems = [];
  if (!isDevelopmentDatabase(databaseOfUrl(env.DATABASE_URL)) || !isLoopbackDatabase(env.DATABASE_URL)) problems.push('database_not_local_humancare_dev');
  let host = null;
  try { const url = new URL(env.BITRIX24_WEBHOOK_URL); if (url.protocol === 'https:') host = url.hostname.toLowerCase(); } catch { /* reported below */ }
  if (!host) problems.push('webhook_missing_or_not_https');
  if (!env.BITRIX_ALLOWED_PORTAL_HOST) problems.push('portal_allowlist_required');
  else if (host && env.BITRIX_ALLOWED_PORTAL_HOST.trim().toLowerCase() !== host) problems.push('webhook_host_not_allowed');
  if (!LOCAL_SCANNER.test(String(env.CLAMAV_HOST || '').trim())) problems.push('clamav_host_not_local');
  return problems;
}

// The operator's explicit waiver of the restore confirmation, for ONE dump file: backupRestoreWaivedFor must be exactly backupFile (no normalizing), so it
// never carries over to another dump. It waives nothing else and never turns backupRestoreVerified into true. null, or what a run records about it.
function backupWaiver(local) {
  const file = local.backupFile;
  return local.backupRestoreVerified !== true && typeof file === 'string' && file !== '' && local.backupRestoreWaivedFor === file
    ? { restoreVerification: 'UNVERIFIED_WAIVED', backupFile: file }
    : null;
}
const WAIVER_WARNING = 'UNVERIFIED BACKUP — RESTORE VERIFICATION WAIVED';

// The dump must exist outside the repository, not be empty and be recent. This does NOT prove it restores: the operator verifies that, or waives it above.
function backupProblems(local, { now = Date.now(), fsImpl = fs } = {}) {
  const file = local.backupFile;
  if (!file || !path.isAbsolute(file)) return ['backup_file_missing'];
  const inside = path.relative(REPO_ROOT, file);
  if (inside && !inside.startsWith('..') && !path.isAbsolute(inside)) return ['backup_file_inside_repository'];
  let stat;
  try { stat = fsImpl.statSync(file); } catch { return ['backup_file_missing']; }
  if (!stat.size) return ['backup_file_empty'];
  if (now - stat.mtimeMs > BACKUP_MAX_AGE_MS) return ['backup_older_than_24_hours'];
  if (local.backupRestoreVerified !== true && !backupWaiver(local)) return ['backup_restore_not_confirmed'];
  return [];
}

const adminId = (value) => Number.isInteger(value) && value > 0;
// autoPublishAdminId: the existing Admin (role "admin", never superadmin) the automatic publication acts as. Never defaulted from another setting.
const adminProblems = (local) => [
  ...(adminId(local.attachAdminId) ? [] : ['attach_admin_id_missing']),
  ...(adminId(local.autoPublishAdminId) ? [] : ['auto_publish_admin_id_missing']),
];

function preflightProblems(local, env, options) {
  return [
    ...bitrixAndDatabaseProblems(env), ...storageProblems(local, env), ...razorpayProblems(local, env), ...tunnelProblems(local),
    ...backupProblems(local, options), ...adminProblems(local),
  ];
}

module.exports = { LOCAL_FILE, PORTS, readLocalConfig, preflightProblems, storageProblems, razorpayProblems, tunnelProblems, bitrixAndDatabaseProblems, backupProblems, backupWaiver, WAIVER_WARNING };
