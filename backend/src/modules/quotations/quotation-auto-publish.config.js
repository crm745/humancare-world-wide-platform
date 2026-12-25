// Configuration of the quotation AUTO-PUBLISH sweep (quotation-auto-publish.service.js). Everything is read from the environment at call time
// (never at import) and nothing is trimmed, lower-cased or repaired: a wrong value is reported as a short code, never fixed. Every switch is OFF by
// default, and the configuration fails CLOSED: any problem means the sweep does nothing.
//
//   QUOTATION_AUTO_PUBLISH                  exactly "true" turns the sweep on
//   QUOTATION_AUTO_PUBLISH_FROM             ISO 8601 UTC time, the explicit cutoff: a quotation created BEFORE it is never touched. In production it is
//                                           Commercial's only. Outside production Private Charter uses it too (the development tooling sets only this one)
//   BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM  production only: Private Charter's own cutoff, a UTC time that exists on the calendar. No fallback to the
//                                           one above. Ignored outside production
//   BITRIX_PRODUCTION_DATABASE_NAME         Private Charter in production only: the name of the production database, stated independently of
//                                           DATABASE_URL. No default and no fallback. DATABASE_URL and the database server must both give exactly it
//   BITRIX_PRODUCTION_DATABASE_HOST         Private Charter in production only: the production database's DNS name (a bare hostname). No default and
//                                           no fallback. DATABASE_URL must name exactly this host (letter case aside). It checks the CONFIGURED target,
//                                           not the server actually reached over the network
//   QUOTATION_AUTO_PUBLISH_ADMIN_ID         the existing Admin the sweep acts as (a positive integer). Its account is re-verified on EVERY sweep
//   QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS   optional; how long a clean version must stay unchanged first. Default and minimum 120 (never lower)
// It also needs BITRIX_DEAL_PROFILE=actual (Category 0) and at least one service whose quotation processing is on (quotation-eligibility.js).
// WHERE IT MAY RUN:
//   Private Charter  outside production: only an approved local development database, DATABASE_URL naming humancare_dev or humancare_worldwide_dev on a
//                    loopback host. Under NODE_ENV=production: only with BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED=true, the configured production-data
//                    environment below, DATABASE_URL naming exactly BITRIX_PRODUCTION_DATABASE_NAME (itself not NAMED as development, test, staging,
//                    UAT, pre-production, sandbox or demo) on exactly the host BITRIX_PRODUCTION_DATABASE_HOST, the Private Charter Deal and quotation sync switches, its
//                    own cutoff, and BITRIX_ALLOWED_PORTAL_HOST set and equal to the webhook's host (mandatory here, whatever other calls accept).
//                    In both, the sweep also asks the database server itself (see the service)
//   Commercial       the same development databases (E2E-TEST records only), or EXPLICITLY configured production (common/safety/test-data-marker.js:
//                    NODE_ENV, BITRIX_PRODUCTION_DATA_ENABLED and a non-development database together; NODE_ENV alone is refused)
const { isQuotationSyncActive, isPrivateCharterAutoPublishRequested, bitrixHostProblem } = require('../bitrix/bitrix-config');
const { commercialQuotationKeys, homecareQuotationOn, groundQuotationOn, mvtQuotationOn, teleQuotationOn, marineQuotationOn } = require('./quotation-eligibility');
const { DEVELOPMENT_DATABASES, isDevelopmentDatabase } = require('../../common/safety/development-databases');
const { isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { NON_PRODUCTION_NAME } = require('../../common/safety/case-reference');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { resolveProfile, PROFILE_ACTUAL, HOMECARE_PROFILE, GA_PROFILE, MVT_PROFILE, TELE_PROFILE, MARINE_PROFILE } = require('../bitrix/bitrix-profiles');
const { quotationFieldsForProfile } = require('../bitrix/quotation-outbox');

// The Bitrix Category 0 stage the Deal must be in ("Quoted"). Fixed here on purpose: it is not configurable.
const REQUIRED_STAGE_ID = 'UC_R55CKV';
const REQUIRED_DATABASES = DEVELOPMENT_DATABASES;
const MIN_SETTLE_SECONDS = 120;
const MAX_SETTLE_SECONDS = 86400;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SAFE_DATABASE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
// Added to NON_PRODUCTION_NAME for Private Charter publication only; Case numbering keeps its own list.
const OTHER_NON_PRODUCTION_NAME = /(^|[_-])(uat|preprod|preproduction|pre[_-]prod|pre[_-]production|sandbox|demo)\d*($|[_-])/;
// A DNS name of two or more labels (letters, digits, inner hyphens; 63 at most each). The last label starts with a letter, so no IP address passes.
const DNS_HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const MAX_HOSTNAME_LENGTH = 253;

const isRequested = (env = process.env) => env.QUOTATION_AUTO_PUBLISH === 'true';

function databaseProblem(env) {
  let url;
  try { url = new URL(env.DATABASE_URL); } catch { return 'database_url_invalid'; }
  if (url.protocol !== 'mysql:') return 'database_url_invalid';
  if (!LOOPBACK_HOSTS.has(url.hostname)) return 'database_host_not_local';
  if (!isDevelopmentDatabase(decodeURIComponent(url.pathname.replace(/^\//, '')))) return 'database_not_humancare_dev';
  return null;
}

// The configured production database name, or null when it is missing, not a plain database name, or named as a non-production one.
function configuredProductionName(env) {
  const name = env.BITRIX_PRODUCTION_DATABASE_NAME;
  if (typeof name !== 'string' || !SAFE_DATABASE_NAME.test(name)) return null;
  const lower = name.toLowerCase();
  return NON_PRODUCTION_NAME.test(lower) || OTHER_NON_PRODUCTION_NAME.test(lower) ? null : name;
}

// That name, only when DATABASE_URL gives exactly the same one (letter case included). isProductionDataEnvironment alone is not enough here: it
// accepts a staging name and a URL it cannot read.
function productionDatabaseName(env) {
  const configured = configuredProductionName(env);
  if (!configured) return null;
  try {
    const url = new URL(env.DATABASE_URL);
    return url.protocol === 'mysql:' && decodeURIComponent(url.pathname.replace(/^\//, '')) === configured ? configured : null;
  } catch { return null; }
}

// The hostname lower-cased, or null when the text is anything but a bare DNS name. Nothing is trimmed or cut off: a scheme, port, path,
// credentials or trailing dot makes it null.
const normalizeHostname = (text) => (typeof text === 'string' && text.length <= MAX_HOSTNAME_LENGTH && DNS_HOSTNAME.test(text) ? text.toLowerCase() : null);

// Does DATABASE_URL name exactly the configured production host? Prisma's "socket" parameter replaces the host, so a URL with it never matches.
function databaseHostMatches(env) {
  const expected = normalizeHostname(env.BITRIX_PRODUCTION_DATABASE_HOST);
  if (!expected) return false;
  try {
    const url = new URL(env.DATABASE_URL);
    return !url.searchParams.has('socket') && normalizeHostname(url.hostname) === expected;
  } catch { return false; }
}

const isUtcText = (text) => typeof text === 'string' && ISO_UTC.test(text) && !Number.isNaN(Date.parse(text));

// A UTC time that exists on the calendar, or null: 30 February or hour 24 is refused, not rolled over.
function strictUtc(text) {
  if (!isUtcText(text)) return null;
  const date = new Date(text);
  return date.toISOString().slice(0, 19) === text.slice(0, 19) ? date : null;
}

// null when Private Charter may be published automatically under NODE_ENV=production, otherwise a short code. The Admin, settle period, profile and
// quotation fields are checked by readSettings for every service.
function privateCharterProductionProblem(env) {
  if (!isPrivateCharterAutoPublishRequested(env)) return 'private_charter_switch_off';
  if (!isProductionDataEnvironment(env)) return 'private_charter_database_not_production';
  if (!configuredProductionName(env)) return 'private_charter_database_name_missing_or_invalid';
  if (!normalizeHostname(env.BITRIX_PRODUCTION_DATABASE_HOST)) return 'private_charter_database_host_missing_or_invalid';
  if (!productionDatabaseName(env)) return 'private_charter_database_not_production';
  if (!databaseHostMatches(env)) return 'private_charter_database_host_mismatch';
  if (!isQuotationSyncActive(env)) return 'quotation_sync_inactive';
  if (!strictUtc(env.BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM)) return 'private_charter_cutoff_missing_or_invalid';
  // Elsewhere an unset allowlist means "no restriction"; here it is refused. The rest is the rule every Bitrix24 call applies.
  if (!String(env.BITRIX_ALLOWED_PORTAL_HOST || '').trim()) return 'private_charter_portal_allowlist_required';
  const hostProblem = bitrixHostProblem(env);
  if (hostProblem) return `private_charter_${hostProblem}`;
  return null;
}

// The cutoff of one service: Private Charter's own where there is one (production), otherwise the shared one.
const cutoffFor = (settings, serviceKey) => (serviceKey === PRIVATE_CHARTER_KEY && settings.privateCharterFrom) || settings.from;

/** The validated settings, or { problem } with a short code. Never contains a value. `switch_off` = not requested (the normal, quiet state). */
function readSettings(env = process.env) {
  if (!isRequested(env)) return { problem: 'switch_off' };
  const commercial = commercialQuotationKeys(env);
  const production = env.NODE_ENV === 'production';
  // HHC: its own capability (BITRIX_HOMECARE_QUOTATION_ENABLED plus the HHC Deal prerequisites). Like Commercial, it may run under NODE_ENV=production only in the
  // explicitly configured production-data environment (isProductionDataEnvironment, checked on the next line) and only with the shared cutoff below. It stands on its
  // own: it never needs, and never enables, Private Charter or Commercial, and their gates never depend on it.
  const homecareOn = homecareQuotationOn(env);
  const groundOn = groundQuotationOn(env);
  const mvtOn = mvtQuotationOn(env);
  const teleOn = teleQuotationOn(env);
  const marineOn = marineQuotationOn(env);
  if (production && !((commercial.length || homecareOn || groundOn || mvtOn || teleOn || marineOn || isPrivateCharterAutoPublishRequested(env)) && isProductionDataEnvironment(env))) return { problem: 'refused_in_production' };
  const from = isUtcText(env.QUOTATION_AUTO_PUBLISH_FROM) ? new Date(env.QUOTATION_AUTO_PUBLISH_FROM) : null;
  // Only production Private Charter can run without the shared cutoff (it has its own).
  if (!from && !(production && isPrivateCharterAutoPublishRequested(env))) return { problem: 'cutoff_missing_or_invalid' };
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
  const needsActualProfile = Boolean(
    commercial.length ||
    isPrivateCharterAutoPublishRequested(env) ||
    (!production && isQuotationSyncActive(env))
  );
  const profile = needsActualProfile ? resolveProfile(env) : HOMECARE_PROFILE;
  if (needsActualProfile && (!profile || profile.name !== PROFILE_ACTUAL || String(profile.categoryId) !== '0')) return { problem: 'profile_not_actual' };
  if (needsActualProfile && !quotationFieldsForProfile(profile)) return { problem: 'quotation_fields_not_configured' };
  const homecareFieldsProblem = homecareOn && !quotationFieldsForProfile(HOMECARE_PROFILE) ? 'homecare_quotation_fields_not_configured' : null;
  const groundFieldsProblem = groundOn && !quotationFieldsForProfile(GA_PROFILE) ? 'ga_quotation_fields_not_configured' : null;
  const mvtFieldsProblem = mvtOn && !quotationFieldsForProfile(MVT_PROFILE) ? 'mvt_quotation_fields_not_configured' : null;
  const teleFieldsProblem = teleOn && !quotationFieldsForProfile(TELE_PROFILE) ? 'tele_quotation_fields_not_configured' : null;
  const marineFieldsProblem = marineOn && !quotationFieldsForProfile(MARINE_PROFILE) ? 'marine_quotation_fields_not_configured' : null;
  // Each service stands on its own: a Private Charter problem never removes a Commercial service.
  let privateCharterProblem = isQuotationSyncActive(env) ? null : 'quotation_sync_inactive';
  if (production) privateCharterProblem = privateCharterProductionProblem(env);
  const serviceKeys = [...(privateCharterProblem ? [] : [PRIVATE_CHARTER_KEY]), ...(from ? commercial : []), ...(homecareOn && !homecareFieldsProblem && from ? ['homecare'] : []), ...(groundOn && !groundFieldsProblem && from ? ['ground'] : []), ...(mvtOn && !mvtFieldsProblem && from ? ['medvalue'] : []), ...(teleOn && !teleFieldsProblem && from ? ['tele'] : []), ...(marineOn && !marineFieldsProblem && from ? ['marine'] : [])];
  if (!serviceKeys.length) return { problem: homecareFieldsProblem || groundFieldsProblem || mvtFieldsProblem || teleFieldsProblem || marineFieldsProblem || ((commercial.length || homecareOn || groundOn || mvtOn || teleOn || marineOn) && !from ? 'cutoff_missing_or_invalid' : privateCharterProblem) };
  const privateCharterFrom = production && !privateCharterProblem ? strictUtc(env.BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM) : null;
  return { settings: { from, ...(privateCharterFrom && { privateCharterFrom }), adminId: Number(adminText), settleSeconds, profile, serviceKeys, developmentOnly: !production } };
}

module.exports = { readSettings, isRequested, productionDatabaseName, privateCharterProductionProblem, cutoffFor, REQUIRED_STAGE_ID, REQUIRED_DATABASES, MIN_SETTLE_SECONDS, MAX_SETTLE_SECONDS };
