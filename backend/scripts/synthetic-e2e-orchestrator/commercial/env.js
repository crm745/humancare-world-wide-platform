// The COMPLETE environment of each Commercial E2E child process. Deny by default (like ../childEnv.js): every key of backend/.env is set to "" first, so
// neither dotenv nor Prisma can refill it, then only what that one process needs is added. backend/.env is never written and no existing flag changes.
const { SYSTEM_KEYS } = require('../childEnv');
const { policyToEnv, createPolicy } = require('../egressPolicy');
const { ENV_EVIDENCE } = require('../egressEvidence');
const { PORTS } = require('./config');
const { API_HOST: RAZORPAY_HOST } = require('../../../src/modules/payments/razorpay.api');
const { TRAVEL_TYPES } = require('./sequence');

const ROLES = Object.freeze(['api', 'deal', 'attach', 'detect', 'sync', 'scan', 'publish', 'webhook']);

// Every switch that could make something happen is set explicitly, to off unless a role turns exactly its own on.
const ALL_OFF = Object.freeze({
  BITRIX_SYNC_ENABLED: 'false', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'false', BITRIX_QUOTATION_SYNC_ENABLED: 'false',
  BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED: 'false', BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED: 'false', BITRIX_COMMERCIAL_DOCUMENTS_ENABLED: 'false',
  BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED: 'false', BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'false', BITRIX_PRODUCTION_DATA_ENABLED: '',
  BITRIX24_WEBHOOK_URL: '', BITRIX_ALLOWED_PORTAL_HOST: '', BITRIX_INBOUND_APPLICATION_TOKEN: '',
  DOCUMENT_AUTO_SHARE: '', QUOTATION_AUTO_PUBLISH: 'false', QUOTATION_AUTO_PUBLISH_FROM: '', QUOTATION_AUTO_PUBLISH_ADMIN_ID: '', QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS: '', PUSH_DELIVERY_ENABLED: 'false', SYNTHETIC_E2E_AUTO_APPROVE: '', SYNTHETIC_E2E_SECRET: '',
  PAYMENTS_ENABLED: 'false', PAYMENTS_LIVE_MODE: '', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', RAZORPAY_WEBHOOK_SECRET: '',
  SMTP_HOST: '', SMTP_PORT: '', SMTP_USER: '', SMTP_PASS: '', EMAIL_FROM: '', EMAIL_PROVIDER: 'console', OPERATIONS_ALERT_EMAIL: '',
  AWS_S3_READ_FALLBACK_BUCKET: '', AWS_S3_READ_FALLBACK_REGION: '', AWS_S3_FORCE_PATH_STYLE: '', AWS_SESSION_TOKEN: '', UPLOAD_DIR: '', HC_UPLOAD_DIR: '',
});
const COMMON_PASS = ['DATABASE_URL', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'CLAMAV_HOST', 'CLAMAV_PORT', 'CLAMAV_TIMEOUT_MS'];
const API_PASS = ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'FIREBASE_SERVICE_ACCOUNT_PATH', 'PHONE_OTP_PROVIDER', 'GOOGLE_CLIENT_ID_ANDROID', 'GOOGLE_CLIENT_ID_WEB',
  'SECURITY_LOG_RETENTION_DAYS', 'ADMIN_PASSKEY_ENFORCEMENT', 'ADMIN_WEBAUTHN_RP_ID', 'ADMIN_WEBAUTHN_RP_NAME', 'CORPORATE_PORTAL_URL', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'];

// What each one-time stage turns on, and nothing else.
const STAGE_SWITCHES = Object.freeze({
  deal: (type) => ({ [type.dealFlag]: 'true' }),
  attach: (_type, local) => ({ BITRIX_COMMERCIAL_DOCUMENTS_ENABLED: 'true', DOCUMENT_AUTO_SHARE: 'true', DOCUMENT_AUTO_SHARE_ADMIN_ID: String(local.attachAdminId) }),
  detect: () => ({ BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED: 'true', BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true' }),
  sync: () => ({ BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true' }),
  scan: () => ({ BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true' }),
  // The ONLY process with automatic publication on. The cutoff is the run's own start, so no earlier quotation can be taken.
  publish: (_type, local, { publishFrom }) => ({
    BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true', QUOTATION_AUTO_PUBLISH: 'true', QUOTATION_AUTO_PUBLISH_FROM: publishFrom || '',
    QUOTATION_AUTO_PUBLISH_ADMIN_ID: String(local.autoPublishAdminId),
  }),
  webhook: () => ({ BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true', PAYMENTS_ENABLED: 'true' }),
});

// firebase-admin verifyIdToken (without revocation checking, as integrations/firebase/firebase.js calls it) fetches only the public certificates from this host
// (firebase-admin/lib/auth/token-verifier.js, CLIENT_CERT_URL).
const FIREBASE_CERT_HOST = 'www.googleapis.com';
// The one S3 host the SDK uses for a bucket name without dots (virtual-hosted style). Preflight refuses a name with dots.
const bucketHost = (local) => `${local.testBucket}.s3.${local.testRegion}.amazonaws.com`;
// A ClamAV that is not on loopback (for example inside WSL); preflight allows only a private address or loopback.
function scannerHost(envFileValues) {
  const host = String(envFileValues.CLAMAV_HOST || '').trim().toLowerCase();
  return host && !['localhost', '127.0.0.1', '::1'].includes(host) ? [host] : [];
}

// The only hosts the API may reach besides this machine, and why: Razorpay (it creates the Test Mode orders), the Firebase certificates (it verifies the
// test phone's token), the test bucket (report upload, quotation download) and the scanner (it scans the report before storing it).
const apiAllowedHosts = (envFileValues, local) => [RAZORPAY_HOST, FIREBASE_CERT_HOST, bucketHost(local), ...scannerHost(envFileValues)];

// The only hosts a one-time stage may reach: the portal, the test bucket, and for the scan stage the scanner.
const stageAllowedHosts = (envFileValues, local, role) => [
  String(envFileValues.BITRIX_ALLOWED_PORTAL_HOST || '').trim().toLowerCase(),
  bucketHost(local),
  ...(role === 'scan' ? scannerHost(envFileValues) : []),
].filter(Boolean);

// The report check (reportStorage.js): the AWS credentials and the test bucket only. No database, Bitrix24, scanner or payment access.
function storageEnv({ runId, envFileValues, local, evidenceFile, systemEnv }) {
  const env = {};
  for (const key of SYSTEM_KEYS) if (systemEnv[key] !== undefined) env[key] = systemEnv[key];
  for (const key of Object.keys(envFileValues)) env[key] = '';
  for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']) if (envFileValues[key] !== undefined) env[key] = envFileValues[key];
  return Object.assign(env, ALL_OFF, {
    NODE_ENV: 'development', BITRIX_COMMERCIAL_E2E_RUN_ID: runId, AWS_S3_BUCKET: local.testBucket, AWS_REGION: local.testRegion, HC_E2E_TEST_BUCKET: local.testBucket,
    [ENV_EVIDENCE]: evidenceFile, HC_EGRESS_ROLE: 'step', ...policyToEnv(createPolicy({ allowOnlyHosts: [bucketHost(local)] })),
  });
}

function buildCommercialEnv({ role, travelType, runId, envFileValues, local, evidenceFile, publishFrom = null, systemEnv = process.env }) {
  const type = TRAVEL_TYPES[travelType];
  if (type && role === 'storage') return storageEnv({ runId, envFileValues, local, evidenceFile, systemEnv });
  if (!type || !ROLES.includes(role)) throw Object.assign(new Error('unknown role or travel type'), { code: 'bad_role' });
  const env = {};
  for (const key of SYSTEM_KEYS) if (systemEnv[key] !== undefined) env[key] = systemEnv[key];
  for (const key of Object.keys(envFileValues)) env[key] = '';
  for (const key of COMMON_PASS) if (envFileValues[key] !== undefined) env[key] = envFileValues[key];
  Object.assign(env, ALL_OFF, {
    NODE_ENV: 'development', BITRIX_DEAL_PROFILE: 'actual', BITRIX_COMMERCIAL_E2E_RUN_ID: runId,
    STORAGE_PROVIDER: 's3', AWS_S3_BUCKET: local.testBucket, AWS_REGION: local.testRegion, HC_E2E_TEST_BUCKET: local.testBucket, [ENV_EVIDENCE]: evidenceFile,
  });

  if (role === 'api') {
    for (const key of API_PASS) if (envFileValues[key] !== undefined) env[key] = envFileValues[key];
    const portal = `http://localhost:${PORTS.portal}`;
    // The API needs NO Bitrix24 access: submission only records the Deal event.
    Object.assign(env, {
      PORT: String(PORTS.api), HC_E2E_PROFILE: 'commercial', ADMIN_PORTAL_URL: portal, ADMIN_WEBAUTHN_ORIGIN: portal,
      PAYMENTS_ENABLED: 'true', PAYMENTS_ENVIRONMENT_ID: local.paymentsEnvironmentId, HC_EGRESS_ROLE: 'api',
      // Its own allow-list, never the orchestrator's or the browser's wider policy.
      ...policyToEnv(createPolicy({ allowOnlyHosts: apiAllowedHosts(envFileValues, local) })),
    });
    return env;
  }

  Object.assign(env, {
    BITRIX_SYNC_ENABLED: 'true',
    BITRIX24_WEBHOOK_URL: envFileValues.BITRIX24_WEBHOOK_URL || '',
    BITRIX_ALLOWED_PORTAL_HOST: envFileValues.BITRIX_ALLOWED_PORTAL_HOST || '',
    HC_EGRESS_ROLE: 'step',
    ...policyToEnv(createPolicy({ allowOnlyHosts: stageAllowedHosts(envFileValues, local, role) })),
    ...STAGE_SWITCHES[role](type, local, { publishFrom }),
  });
  if (role === 'webhook') {
    // It never calls Razorpay: the webhook secret and the environment id only. No API key.
    env.PAYMENTS_ENVIRONMENT_ID = local.paymentsEnvironmentId;
    env.RAZORPAY_WEBHOOK_SECRET = envFileValues.RAZORPAY_WEBHOOK_SECRET || '';
  }
  return env;
}

module.exports = { ROLES, buildCommercialEnv, stageAllowedHosts, apiAllowedHosts, FIREBASE_CERT_HOST, ALL_OFF };
