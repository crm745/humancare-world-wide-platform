// Environment builder, fail-closed validator, and local prerequisite inspector for the Private Charter fake E2E workflow.
// Reads backend/.env as a file without ever modifying it or printing any secret values.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { SYSTEM_KEYS, isLoopbackDatabase } = require('../childEnv');
const { policyToEnv, createPolicy } = require('../egressPolicy');
const { ENV_EVIDENCE } = require('../egressEvidence');
const { isDevelopmentDatabase } = require('../../../src/common/safety/development-databases');
const { databaseOfUrl, secretOf: syntheticSecretOf } = require('../../../src/common/safety/synthetic-e2e-marker');
const { secretOf: runSecretOf, SECRET_VARIABLE } = require('../../../src/modules/bitrix/private-charter-identity');
const { caseNumbering } = require('../../../src/common/safety/case-reference');
const { isBitrixSyncEnabled, isPrivateCharterDealRequested, isQuotationSyncRequested, webhookHost, bitrixHostProblem } = require('../../../src/modules/bitrix/bitrix-config');
const { resolveProfile } = require('../../../src/modules/bitrix/bitrix-profiles');
const { isPaymentsEnabled, credentialProblem } = require('../../../src/modules/payments/razorpay-config');
const { webhookConfigProblem } = require('../../../src/modules/payments/razorpay-webhook.config');
const { validateFakeProcessConfig } = require('../fakes/fakeServiceBridge');

const DEFAULT_API_PORT = 4401;
const FORBIDDEN_PORTS = [4000, 4100];

const TEST_RAZORPAY_CREDENTIALS = Object.freeze({
  keyId: 'rzp_test_fakePcE2e001',
  keySecret: 'fake-rzp-key-secret-pc-e2e-001',
  webhookSecret: 'fake-rzp-webhook-secret-pc-e2e-002',
  environmentId: 'pc_e2e_fake',
});

const PASS_THROUGH = [
  'DATABASE_URL', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET',
  'FIREBASE_SERVICE_ACCOUNT_PATH', 'PHONE_OTP_PROVIDER',
  'NON_PRODUCTION_CASE_REFERENCE_BASE', 'BITRIX_PRIVATE_CHARTER_RUN_SECRET',
  'CLAMAV_HOST', 'CLAMAV_PORT', 'CLAMAV_TIMEOUT_MS',
  'ADMIN_PASSKEY_ENFORCEMENT', 'ADMIN_WEBAUTHN_RP_ID', 'ADMIN_WEBAUTHN_RP_NAME',
  'CORPORATE_PORTAL_URL', 'SECURITY_LOG_RETENTION_DAYS',
];

function deterministicToken(runId, label) {
  return crypto.createHash('sha256').update(`pc-e2e:${runId}:${label}`).digest('hex').slice(0, 32);
}

function buildPrivateCharterChildEnv({
  role,
  runId,
  apiPort = DEFAULT_API_PORT,
  fakeBitrixOrigin,
  fakeRazorpayOrigin,
  bitrixProfile = 'actual',
  envFileValues = {},
  evidenceFile = '',
  blockedHosts = [],
  blockedIps = [],
  allowFirebase = false,
  razorpayCreds = TEST_RAZORPAY_CREDENTIALS,
  autoPublishAdminId = null,
  autoApproveFrom = '2026-01-01T00:00:00Z',
  autoPublishFrom = '2026-01-01T00:00:00Z',
  autoPublishSettleSeconds = 120,
  systemEnv = process.env,
}) {
  if (!['api', 'worker', 'driver'].includes(role)) throw new Error(`Unknown role: ${role}`);
  const dbName = databaseOfUrl(envFileValues.DATABASE_URL || '');
  if (!isDevelopmentDatabase(dbName)) throw new Error(`DATABASE_URL must target a development database (got "${dbName || 'unknown'}")`);
  if (!isLoopbackDatabase(envFileValues.DATABASE_URL || '')) throw new Error('DATABASE_URL must point to a loopback host');

  const env = {};
  for (const key of SYSTEM_KEYS) if (systemEnv[key] !== undefined) env[key] = systemEnv[key];
  for (const key of Object.keys(envFileValues)) env[key] = ''; // deny-by-default
  for (const key of PASS_THROUGH) if (envFileValues[key] !== undefined) env[key] = envFileValues[key];

  const inboundToken = deterministicToken(runId, 'bitrix-inbound');
  const allowOnlyHosts = ['127.0.0.1', 'localhost', '::1', ...(allowFirebase ? ['www.googleapis.com'] : [])];
  const policy = createPolicy({
    blockedHosts,
    blockedIps,
    allowOnlyHosts,
  });

  Object.assign(env, {
    NODE_ENV: 'development',
    PORT: role === 'api' ? String(apiPort) : '',
    PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true',
    BITRIX_SYNC_ENABLED: 'true',
    BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true',
    BITRIX_QUOTATION_SYNC_ENABLED: 'true',
    BITRIX_DEAL_PROFILE: bitrixProfile,
    BITRIX24_WEBHOOK_URL: `${fakeBitrixOrigin.replace(/\/$/, '')}/rest/`,
    BITRIX_ALLOWED_PORTAL_HOST: '127.0.0.1',
    BITRIX_INBOUND_APPLICATION_TOKEN: inboundToken,
    BITRIX_PRODUCTION_DATA_ENABLED: 'false',
    BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED: 'false',
    BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED: 'false',
    BITRIX_COMMERCIAL_DOCUMENTS_ENABLED: 'false',
    BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED: 'false',
    BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'false',
    PRIVATE_CHARTER_AUTO_APPROVE: 'true',
    PRIVATE_CHARTER_AUTO_APPROVE_FROM: autoApproveFrom,
    PRIVATE_CHARTER_AUTO_APPROVE_ACCEPT_UNVERIFIED_CONTENT: 'true',
    QUOTATION_AUTO_PUBLISH: autoPublishAdminId ? 'true' : 'false',
    QUOTATION_AUTO_PUBLISH_FROM: autoPublishFrom,
    QUOTATION_AUTO_PUBLISH_ADMIN_ID: autoPublishAdminId ? String(autoPublishAdminId) : '',
    QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS: String(autoPublishSettleSeconds),
    PAYMENTS_ENABLED: 'true',
    PAYMENTS_LIVE_MODE: 'false',
    PAYMENTS_ENVIRONMENT_ID: razorpayCreds.environmentId,
    RAZORPAY_KEY_ID: razorpayCreds.keyId,
    RAZORPAY_KEY_SECRET: razorpayCreds.keySecret,
    RAZORPAY_WEBHOOK_SECRET: razorpayCreds.webhookSecret,
    STORAGE_PROVIDER: 'local',
    EMAIL_PROVIDER: 'console',
    PUSH_DELIVERY_ENABLED: 'false',
    SYNTHETIC_E2E_AUTO_APPROVE: '',
    SYNTHETIC_E2E_SECRET: '',
    AWS_ACCESS_KEY_ID: '',
    AWS_SECRET_ACCESS_KEY: '',
    AWS_S3_BUCKET: '',
    AWS_REGION: '',
    SMTP_HOST: '',
    SMTP_PORT: '',
    SMTP_USER: '',
    SMTP_PASS: '',
    HC_EGRESS_ROLE: role === 'api' ? 'api' : 'step',
    HC_EGRESS_EVIDENCE: evidenceFile,
    HC_FAKE_SERVICES_BRIDGE: 'true',
    HC_FAKE_BITRIX_URL: fakeBitrixOrigin,
    HC_FAKE_RAZORPAY_URL: fakeRazorpayOrigin,
    ...policyToEnv(policy),
  });

  if (role === 'api') {
    env.ADMIN_PORTAL_URL = `http://localhost:${apiPort}`;
    env.ADMIN_WEBAUTHN_ORIGIN = `http://localhost:${apiPort}`;
  }

  validateFakeProcessConfig(env);
  return env;
}

function privateCharterEnvProblems(env, role) {
  const problems = [];
  if (FORBIDDEN_PORTS.includes(Number(env.PORT))) problems.push('forbidden_port');
  if (role === 'api' && (!env.PORT || Number(env.PORT) < 1024)) problems.push('api_port_invalid');
  if (env.STORAGE_PROVIDER !== 'local') problems.push('storage_not_local');
  if (env.PUSH_DELIVERY_ENABLED !== 'false') problems.push('push_not_disabled');
  if (env.QUOTATION_AUTO_PUBLISH === 'true' && !env.QUOTATION_AUTO_PUBLISH_ADMIN_ID) problems.push('auto_publish_admin_missing');
  try {
    validateFakeProcessConfig(env);
  } catch (err) {
    problems.push(...(err.problems || ['fake_config_invalid']));
  }
  return problems;
}

// Non-secret diagnostic of local prerequisites from backend/.env + local files.
async function inspectLocalPrerequisites({
  envFileValues = {},
  backendRoot = path.resolve(__dirname, '..', '..', '..'),
  phonePoolPath = path.resolve(__dirname, '..', 'phone-pool.local.json'),
  clamavProbe = null,
} = {}) {
  const missing = [];
  const numbering = caseNumbering({ ...envFileValues, NODE_ENV: 'development' });
  if (numbering.problem) missing.push({ key: 'NON_PRODUCTION_CASE_REFERENCE_BASE', status: numbering.problem });

  if (!runSecretOf(envFileValues)) missing.push({ key: SECRET_VARIABLE, status: 'missing_or_short' });
  if (!syntheticSecretOf(envFileValues)) missing.push({ key: 'SYNTHETIC_E2E_SECRET', status: 'missing_or_short' });

  // Bitrix configuration in .env (for normal API/worker warning + fake config check)
  const rawWebhookHost = webhookHost(envFileValues.BITRIX24_WEBHOOK_URL);
  const rawBitrixPointsLive = Boolean(rawWebhookHost && !['127.0.0.1', 'localhost', '::1'].includes(rawWebhookHost));
  const bitrixProfile = resolveProfile(envFileValues);
  if (!isBitrixSyncEnabled(envFileValues)) missing.push({ key: 'BITRIX_SYNC_ENABLED', status: 'off_in_env' });
  if (!isPrivateCharterDealRequested(envFileValues)) missing.push({ key: 'BITRIX_PRIVATE_CHARTER_DEAL_ENABLED', status: 'off_in_env' });
  if (!isQuotationSyncRequested(envFileValues)) missing.push({ key: 'BITRIX_QUOTATION_SYNC_ENABLED', status: 'off_in_env' });
  if (!bitrixProfile) missing.push({ key: 'BITRIX_DEAL_PROFILE', status: 'unset_in_env' });
  const hostProblem = bitrixHostProblem(envFileValues);
  if (hostProblem) missing.push({ key: 'BITRIX_ALLOWED_PORTAL_HOST', status: hostProblem });
  if (envFileValues.PRIVATE_CHARTER_AUTO_APPROVE !== 'true') missing.push({ key: 'PRIVATE_CHARTER_AUTO_APPROVE', status: 'off_in_env' });
  if (envFileValues.QUOTATION_AUTO_PUBLISH !== 'true') missing.push({ key: 'QUOTATION_AUTO_PUBLISH', status: 'off_in_env' });

  // Razorpay configuration in .env
  if (!isPaymentsEnabled(envFileValues)) missing.push({ key: 'PAYMENTS_ENABLED', status: 'off_in_env' });
  const rzpCredProblem = credentialProblem(envFileValues);
  if (rzpCredProblem) missing.push({ key: 'RAZORPAY_CREDENTIALS', status: rzpCredProblem });
  const rzpWhProblem = webhookConfigProblem(envFileValues);
  if (rzpWhProblem) missing.push({ key: 'RAZORPAY_WEBHOOK_SECRET', status: rzpWhProblem });

  // Firebase test config
  const fbPath = envFileValues.FIREBASE_SERVICE_ACCOUNT_PATH || '';
  const fbExists = Boolean(fbPath && fs.existsSync(path.isAbsolute(fbPath) ? fbPath : path.resolve(backendRoot, fbPath)));
  if (!fbPath || !fbExists) missing.push({ key: 'FIREBASE_SERVICE_ACCOUNT_PATH', status: fbPath ? 'file_missing' : 'unset' });

  // Phone pool
  const phonePoolExists = fs.existsSync(phonePoolPath);
  if (!phonePoolExists) missing.push({ key: 'phone-pool.local.json', status: 'missing' });

  // ClamAV
  let clamavAvailable = null;
  if (typeof clamavProbe === 'function') {
    clamavAvailable = await clamavProbe();
    if (!clamavAvailable) missing.push({ key: 'CLAMAV', status: 'unreachable' });
  }

  return {
    databaseName: databaseOfUrl(envFileValues.DATABASE_URL || ''),
    normalEnvPointsToRealBitrixPortal: rawBitrixPointsLive,
    normalPortalHost: rawWebhookHost || null,
    caseReferenceBaseOk: !numbering.problem,
    runSecretOk: Boolean(runSecretOf(envFileValues)),
    quotationSyncOnInEnv: isQuotationSyncRequested(envFileValues),
    autoApproveOnInEnv: envFileValues.PRIVATE_CHARTER_AUTO_APPROVE === 'true',
    autoPublishOnInEnv: envFileValues.QUOTATION_AUTO_PUBLISH === 'true',
    razorpayTestModeInEnv: String(envFileValues.RAZORPAY_KEY_ID || '').startsWith('rzp_test_') && !rzpCredProblem && !rzpWhProblem,
    firebaseConfigured: fbExists,
    phonePoolExists,
    clamavAvailable,
    missing,
  };
}

module.exports = {
  DEFAULT_API_PORT,
  FORBIDDEN_PORTS,
  TEST_RAZORPAY_CREDENTIALS,
  PASS_THROUGH,
  deterministicToken,
  buildPrivateCharterChildEnv,
  privateCharterEnvProblems,
  inspectLocalPrerequisites,
};
