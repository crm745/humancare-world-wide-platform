// What the Commercial API reports about ITSELF once it is listening, and how the gate compares that with what was intended. Pure.
// Only variable NAMES and the values of non-secret safety switches: no credential, token, connection string or hash of one is ever written.
const SWITCH_KEYS = Object.freeze([
  'NODE_ENV', 'NODE_OPTIONS', 'PORT', 'HC_E2E_PROFILE', 'HC_EGRESS_ROLE', 'STORAGE_PROVIDER', 'AWS_S3_BUCKET', 'AWS_REGION', 'HC_E2E_TEST_BUCKET', 'AWS_S3_READ_FALLBACK_BUCKET', 'CLAMAV_HOST',
  'BITRIX_SYNC_ENABLED', 'BITRIX_PRIVATE_CHARTER_DEAL_ENABLED', 'BITRIX_QUOTATION_SYNC_ENABLED', 'BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED', 'BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED',
  'BITRIX_COMMERCIAL_DOCUMENTS_ENABLED', 'BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED', 'BITRIX_COMMERCIAL_QUOTATION_ENABLED', 'BITRIX_PRODUCTION_DATA_ENABLED', 'BITRIX_DEAL_PROFILE', 'BITRIX_COMMERCIAL_E2E_RUN_ID',
  'DOCUMENT_AUTO_SHARE', 'QUOTATION_AUTO_PUBLISH', 'PUSH_DELIVERY_ENABLED', 'SYNTHETIC_E2E_AUTO_APPROVE', 'PAYMENTS_ENABLED', 'PAYMENTS_LIVE_MODE', 'PAYMENTS_ENVIRONMENT_ID', 'EMAIL_PROVIDER',
  'ADMIN_PASSKEY_ENFORCEMENT',
]);
// A non-empty variable with such a name that the harness did not give the API is a difference, even when backend/.env does not hold it.
const WATCHED = /^(BITRIX|SMTP|RAZORPAY|PAYMENTS|AWS|SYNTHETIC|FIREBASE|GOOGLE|DOCUMENT|QUOTATION|PUSH|EMAIL|OPERATIONS|JWT|DATABASE|ADMIN|CORPORATE|CLAMAV|CORS|TRUST|AUTH|STORAGE|UPLOAD|HC_|NODE_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|PORT$)/;

const upper = (env) => {
  const out = {};
  for (const [key, value] of Object.entries(env || {})) if (value !== undefined && !(out[key.toUpperCase()])) out[key.toUpperCase()] = String(value);
  return out;
};

function describeEnv(env) {
  const values = upper(env);
  return {
    switches: Object.fromEntries(SWITCH_KEYS.map((key) => [key, values[key] || ''])),
    setKeys: Object.keys(values).filter((key) => values[key] !== '').sort(),
  };
}

// Differences between the environment the harness built (`intended`) and the API's own report. Names only. System variables (Windows adds its own) are not compared.
function environmentDifferences(intended, report, { ignore = [] } = {}) {
  const values = upper(intended);
  const skip = new Set(ignore.map((key) => key.toUpperCase()));
  const actual = new Set((report.setKeys || []).map((key) => String(key).toUpperCase()));
  const differences = [];
  for (const key of SWITCH_KEYS) if (String((report.switches || {})[key] || '') !== (values[key] || '')) differences.push(`switch:${key}`);
  for (const [key, value] of Object.entries(values)) {
    if (skip.has(key)) continue;
    if ((value !== '') !== actual.has(key)) differences.push(value !== '' ? `missing:${key}` : `unexpected:${key}`);
  }
  for (const key of actual) if (!(key in values) && !skip.has(key) && WATCHED.test(key)) differences.push(`unexpected:${key}`);
  return [...new Set(differences)].sort();
}

module.exports = { SWITCH_KEYS, describeEnv, environmentDifferences };
