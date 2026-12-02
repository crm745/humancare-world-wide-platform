// Configuration of the quotation AUTO-PUBLISH sweep (quotation-auto-publish.service.js). Everything is read from the environment at call time
// (never at import) and nothing is trimmed, lower-cased or repaired: a wrong value is reported as a short code, never fixed. Every switch is OFF by
// default, and the configuration fails CLOSED: any problem means the sweep does nothing.
//
//   QUOTATION_AUTO_PUBLISH                  exactly "true" turns the sweep on
//   QUOTATION_AUTO_PUBLISH_FROM             ISO 8601 UTC time (the one explicit cutoff): a quotation created BEFORE it is never touched
//   QUOTATION_AUTO_PUBLISH_ADMIN_ID         the existing Admin the sweep acts as (a positive integer). Its account is re-verified on EVERY sweep
//   QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS   optional; how long a clean version must stay unchanged first. Default and minimum 120 (never lower)
// It also needs BITRIX_DEAL_PROFILE=actual (Category 0) and at least one service whose quotation processing is on (quotation-eligibility.js).
// WHERE IT MAY RUN:
//   Private Charter  only an approved local development database: never under NODE_ENV=production, and only when DATABASE_URL names humancare_dev or
//                    humancare_worldwide_dev on a loopback host (the sweep also asks the database server itself, see the service)
//   Commercial       the same development databases (E2E-TEST records only), or EXPLICITLY configured production (common/safety/test-data-marker.js:
//                    NODE_ENV, BITRIX_PRODUCTION_DATA_ENABLED and a non-development database together; NODE_ENV alone is refused)
const { isQuotationSyncActive } = require('../bitrix/bitrix-config');
const { commercialQuotationKeys } = require('./quotation-eligibility');
const { DEVELOPMENT_DATABASES, isDevelopmentDatabase } = require('../../common/safety/development-databases');
const { isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { resolveProfile, PROFILE_ACTUAL } = require('../bitrix/bitrix-profiles');
const { quotationFieldsForProfile } = require('../bitrix/quotation-outbox');

// The Bitrix Category 0 stage the Deal must be in ("Quoted"). Fixed here on purpose: it is not configurable.
const REQUIRED_STAGE_ID = 'UC_R55CKV';
const REQUIRED_DATABASES = DEVELOPMENT_DATABASES;
const MIN_SETTLE_SECONDS = 120;
const MAX_SETTLE_SECONDS = 86400;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const isRequested = (env = process.env) => env.QUOTATION_AUTO_PUBLISH === 'true';

function databaseProblem(env) {
  let url;
  try { url = new URL(env.DATABASE_URL); } catch { return 'database_url_invalid'; }
  if (url.protocol !== 'mysql:') return 'database_url_invalid';
  if (!LOOPBACK_HOSTS.has(url.hostname)) return 'database_host_not_local';
  if (!isDevelopmentDatabase(decodeURIComponent(url.pathname.replace(/^\//, '')))) return 'database_not_humancare_dev';
  return null;
}

/** The validated settings, or { problem } with a short code. Never contains a value. `switch_off` = not requested (the normal, quiet state). */
function readSettings(env = process.env) {
  if (!isRequested(env)) return { problem: 'switch_off' };
  const commercial = commercialQuotationKeys(env);
  const production = env.NODE_ENV === 'production';
  if (production && !(commercial.length && isProductionDataEnvironment(env))) return { problem: 'refused_in_production' };
  const from = env.QUOTATION_AUTO_PUBLISH_FROM;
  if (typeof from !== 'string' || !ISO_UTC.test(from) || Number.isNaN(Date.parse(from))) return { problem: 'cutoff_missing_or_invalid' };
  const adminText = env.QUOTATION_AUTO_PUBLISH_ADMIN_ID;
  if (typeof adminText !== 'string' || !/^[1-9]\d{0,9}$/.test(adminText)) return { problem: 'admin_id_missing_or_invalid' };
  let settleSeconds = MIN_SETTLE_SECONDS;
  if (env.QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS !== undefined && env.QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS !== '') {
    const text = env.QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS;
    if (typeof text !== 'string' || !/^[1-9]\d{0,5}$/.test(text)) return { problem: 'settle_invalid' };
    settleSeconds = Number(text);
    if (settleSeconds < MIN_SETTLE_SECONDS || settleSeconds > MAX_SETTLE_SECONDS) return { problem: 'settle_invalid' };
  }
  const dbProblem = production ? null : databaseProblem(env);
  if (dbProblem) return { problem: dbProblem };
  const profile = resolveProfile(env);
  if (!profile || profile.name !== PROFILE_ACTUAL || String(profile.categoryId) !== '0') return { problem: 'profile_not_actual' };
  if (!quotationFieldsForProfile(profile)) return { problem: 'quotation_fields_not_configured' };
  // Private Charter is never published automatically in production.
  const serviceKeys = [...(!production && isQuotationSyncActive(env) ? [PRIVATE_CHARTER_KEY] : []), ...commercial];
  if (!serviceKeys.length) return { problem: 'quotation_sync_inactive' };
  return { settings: { from: new Date(from), adminId: Number(adminText), settleSeconds, profile, serviceKeys, developmentOnly: !production } };
}

module.exports = { readSettings, isRequested, REQUIRED_STAGE_ID, REQUIRED_DATABASES, MIN_SETTLE_SECONDS, MAX_SETTLE_SECONDS };
