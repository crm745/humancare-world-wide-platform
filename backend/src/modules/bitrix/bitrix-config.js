// Master switch for sending anything to the real Bitrix24 CRM. OFF unless .env says
// exactly BITRIX_SYNC_ENABLED=true — a missing or misspelled value keeps it off, so
// nothing reaches the CRM by accident.
//
// While off, new requests/cases are simply not synced (no failure is recorded and the
// retry job does nothing), so turning it on later sends only what's created from then
// on, never a backlog from the off period.
function isBitrixSyncEnabled(env = process.env) {
  return env.BITRIX_SYNC_ENABLED === 'true';
}

// Private Charter Deal integration (Category 38). A SECOND switch, OFF unless it says exactly
// BITRIX_PRIVATE_CHARTER_DEAL_ENABLED=true (same convention: missing or misspelled keeps it off).
//
//   isPrivateCharterDealRequested()  the switch itself. When it is on, Private Charter never creates or
//                                    retries a legacy Bitrix Lead (see requests.service.js and
//                                    bitrix-retry.service.js); Corporate and every other service keep theirs.
//   isPrivateCharterDealEnabled()    the switch AND the master switch. This is what the future Deal worker
//                                    must check before it claims or sends anything: while it is false the
//                                    worker stays idle. The Deal link and the "bitrix.deal.create" outbox
//                                    event written at submission stay in the database untouched, so nothing
//                                    is lost while the switch is off; they are sent once it is turned on.
//
// The Deal switch only means something together with the master switch and the request review workflow
// (the Case, link and event are written by that workflow). assertBitrixConfiguration refuses to start the
// API or the worker with an impossible combination.
function isPrivateCharterDealRequested(env = process.env) {
  return env.BITRIX_PRIVATE_CHARTER_DEAL_ENABLED === 'true';
}

function isPrivateCharterDealEnabled(env = process.env) {
  return isPrivateCharterDealRequested(env) && isBitrixSyncEnabled(env);
}

// What the Deal worker checks before it claims or sends anything: both Bitrix switches AND the review workflow
// (the Case, link and event only exist because of that workflow). While false the worker stays completely idle.
function isPrivateCharterDealWorkerActive(env = process.env) {
  return isPrivateCharterDealEnabled(env) && env.PRIVATE_CHARTER_REVIEW_WORKFLOW === 'true';
}

// Commercial Air Ambulance Deal switches, one per service so Stretcher and Wheelchair are turned on independently. Only the NAMES and the reading
// of the value live here; what else a Commercial service needs (master switch, supported profile) is decided in deal-services.js.
// A bad Commercial setting is deliberately NOT part of bitrixConfigurationProblems below: it disables that one service and never stops a process.
const COMMERCIAL_DEAL_FLAGS = Object.freeze({
  commercialair_stretcher: 'BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED',
  commercialair_wheelchair: 'BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED',
});

// Commercial Air Ambulance (one service flow; Stretcher and Wheelchair are travel types) capability switches, independent of the Deal creation switches
// above and of each other. Read like them: only exactly "true" is on. What else a capability needs is decided in deal-services.js.
const COMMERCIAL_CAPABILITY_FLAGS = Object.freeze({
  documents: 'BITRIX_COMMERCIAL_DOCUMENTS_ENABLED',
  stage_sync: 'BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED',
  quotation: 'BITRIX_COMMERCIAL_QUOTATION_ENABLED',
});

// Human Mortal Remains (HMR) Deal integration (Category 16). Its OWN switch, OFF unless it says exactly BITRIX_MORTAL_REMAINS_DEAL_ENABLED=true, and it needs the
// master switch too. A bad value disables only HMR and never stops a process (like Commercial). Its Deal "Required Service" option id has NOT been verified in this
// repository, so it is never hard-coded or guessed: it is read from BITRIX_MORTAL_REMAINS_REQUIRED_SERVICE_OPTION_ID (a positive whole number that a person verified
// against the portal's field metadata). Unset or invalid = null = HMR stays inactive (fail closed). What else HMR needs is decided in deal-services.js.
// Home Healthcare (Category 22) has its own Deal switch. Outbox rows may be written while this
// switch is off; the worker leaves them pending until both this switch and the master switch are on.
const HOMECARE_SERVICE_KEY = 'homecare';
const HOMECARE_DEAL_FLAG = 'BITRIX_HOMECARE_DEAL_ENABLED';
const HOMECARE_QUOTATION_FLAG = 'BITRIX_HOMECARE_QUOTATION_ENABLED';
// HHC stage synchronization (the patient's tracking milestones): its OWN switch, OFF unless exactly "true"; read by bitrix/hhc-stage-sync.js.
const HOMECARE_STAGE_SYNC_FLAG = 'BITRIX_HOMECARE_STAGE_SYNC_ENABLED';
const isHomecareDealKey = (serviceKey) => serviceKey === HOMECARE_SERVICE_KEY;
const isHomecareDealRequested = (env = process.env) => env[HOMECARE_DEAL_FLAG] === 'true';
const isHomecareDealEnabled = (env = process.env) => isHomecareDealRequested(env) && isBitrixSyncEnabled(env);

// HHC automatic Medical Report sharing: its OWN switch (OFF unless exactly "true") and its OWN designated Admin. No other service's switch or Admin is read.
// There is no manual Admin sharing for HHC.
const HOMECARE_DOCUMENT_AUTO_SHARE_FLAG = 'BITRIX_HOMECARE_DOCUMENT_AUTO_SHARE_ENABLED';
const HOMECARE_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE = 'BITRIX_HOMECARE_DOCUMENT_AUTO_SHARE_ADMIN_ID';
const isHomecareDocumentAutoShareRequested = (env = process.env) => env[HOMECARE_DOCUMENT_AUTO_SHARE_FLAG] === 'true';
function homecareDocumentAutoShareAdminId(env = process.env) {
  const raw = env[HOMECARE_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE];
  return typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : null;
}
// HHC activation cutoff: only reports uploaded at or after it are shared automatically. An exact UTC timestamp such as 2027-01-15T00:00:00.000Z; unset or
// invalid = null = nothing is shared (fail closed), in every environment.
const HOMECARE_DOCUMENT_AUTO_SHARE_FROM_VARIABLE = 'BITRIX_HOMECARE_DOCUMENT_AUTO_SHARE_FROM';
function homecareDocumentAutoShareFrom(env = process.env) {
  const raw = env[HOMECARE_DOCUMENT_AUTO_SHARE_FROM_VARIABLE];
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw)) return null;
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) && date.toISOString() === raw ? date : null;
}

// How long an authorized HHC share waits for a temporary condition (Deal link not "synced", automation Admin unavailable) before it fails for an Admin to retry.
// Whole hours, 1 to 720; anything else = 24.
const HOMECARE_DOCUMENT_HOLD_HOURS_VARIABLE = 'BITRIX_HOMECARE_DOCUMENT_HOLD_HOURS';
function homecareDocumentHoldMs(env = process.env) {
  const raw = env[HOMECARE_DOCUMENT_HOLD_HOURS_VARIABLE];
  const hours = typeof raw === 'string' && /^[1-9]\d{0,2}$/.test(raw) && Number(raw) <= 720 ? Number(raw) : 24;
  return hours * 60 * 60 * 1000;
}

const MORTAL_SERVICE_KEY = 'mortal';
const MORTAL_DEAL_FLAG = 'BITRIX_MORTAL_REMAINS_DEAL_ENABLED';
const MORTAL_REQUIRED_SERVICE_VARIABLE = 'BITRIX_MORTAL_REMAINS_REQUIRED_SERVICE_OPTION_ID';
const MORTAL_DOCUMENT_AUTO_SHARE_FLAG = 'BITRIX_MORTAL_REMAINS_DOCUMENT_AUTO_SHARE_ENABLED';
// HMR quotations: its OWN switch, OFF unless exactly "true". It is read by deal-services.js (serviceCapabilityStatus('mortal', 'quotation')), which also needs the master
// switch, the HMR Deal switch and the verified Required Service option. No Private Charter or Commercial switch is read, and none of them opens HMR.
const MORTAL_QUOTATION_FLAG = 'BITRIX_MORTAL_REMAINS_QUOTATION_ENABLED';
const MORTAL_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE = 'BITRIX_MORTAL_REMAINS_DOCUMENT_AUTO_SHARE_ADMIN_ID';
// HMR stage synchronization (Activate -> in_progress): its OWN switch, OFF unless exactly "true"; read by bitrix/hmr-stage-sync.js together with everything Deal creation needs.
const MORTAL_STAGE_SYNC_FLAG = 'BITRIX_MORTAL_REMAINS_STAGE_SYNC_ENABLED';
const isMortalDealKey = (serviceKey) => serviceKey === MORTAL_SERVICE_KEY;
const isMortalDealRequested = (env = process.env) => env[MORTAL_DEAL_FLAG] === 'true';
const isMortalDealEnabled = (env = process.env) => isMortalDealRequested(env) && isBitrixSyncEnabled(env);
const isMortalDocumentAutoShareRequested = (env = process.env) => env[MORTAL_DOCUMENT_AUTO_SHARE_FLAG] === 'true';
const isMortalDocumentAutoShareEnabled = (env = process.env) => isMortalDocumentAutoShareRequested(env) && isMortalDealEnabled(env);
function mortalRequiredServiceOption(env = process.env) {
  const raw = env[MORTAL_REQUIRED_SERVICE_VARIABLE];
  return typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw.trim()) ? Number(raw.trim()) : null;
}
function mortalDocumentAutoShareAdminId(env = process.env) {
  const raw = env[MORTAL_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE];
  return typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : null;
}

// Ground Ambulance (Category 18) Deal integration. Its OWN switches, OFF unless explicitly "true".
const GROUND_SERVICE_KEY = 'ground';
const GROUND_DEAL_FLAG = 'BITRIX_GROUND_AMBULANCE_DEAL_ENABLED';
const GROUND_QUOTATION_FLAG = 'BITRIX_GROUND_AMBULANCE_QUOTATION_ENABLED';
const GROUND_STAGE_SYNC_FLAG = 'BITRIX_GROUND_AMBULANCE_STAGE_SYNC_ENABLED';
const GROUND_DOCUMENT_AUTO_SHARE_FLAG = 'BITRIX_GROUND_AMBULANCE_DOCUMENT_AUTO_SHARE_ENABLED';
const GROUND_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE = 'BITRIX_GROUND_AMBULANCE_DOCUMENT_AUTO_SHARE_ADMIN_ID';
const isGroundDealKey = (serviceKey) => serviceKey === GROUND_SERVICE_KEY;
const isGroundDealRequested = (env = process.env) => env[GROUND_DEAL_FLAG] === 'true';
const isGroundDealEnabled = (env = process.env) => isGroundDealRequested(env) && isBitrixSyncEnabled(env);
const isGroundDocumentAutoShareRequested = (env = process.env) => env[GROUND_DOCUMENT_AUTO_SHARE_FLAG] === 'true';
const isGroundDocumentAutoShareEnabled = (env = process.env) => isGroundDocumentAutoShareRequested(env) && isGroundDealEnabled(env);
function groundDocumentAutoShareAdminId(env = process.env) {
  const raw = env[GROUND_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE];
  return typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : null;
}

// Medical Value Travel (SPA Entity Type 1042, Category 14) switches. OFF unless explicitly "true".
const MVT_SERVICE_KEY = 'medvalue';
const MVT_SPA_FLAG = 'BITRIX_MVT_SPA_ENABLED';
const MVT_QUOTATION_FLAG = 'BITRIX_MVT_QUOTATION_ENABLED';
const MVT_STAGE_SYNC_FLAG = 'BITRIX_MVT_STAGE_SYNC_ENABLED';
const MVT_DOCUMENT_AUTO_SHARE_FLAG = 'BITRIX_MVT_DOCUMENT_AUTO_SHARE_ENABLED';
const MVT_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE = 'BITRIX_MVT_DOCUMENT_AUTO_SHARE_ADMIN_ID';
const isMvtSpaKey = (serviceKey) => serviceKey === MVT_SERVICE_KEY;
const isMvtSpaRequested = (env = process.env) => env[MVT_SPA_FLAG] === 'true';
const isMvtSpaEnabled = (env = process.env) => isMvtSpaRequested(env) && isBitrixSyncEnabled(env);
const isMvtDocumentAutoShareRequested = (env = process.env) => env[MVT_DOCUMENT_AUTO_SHARE_FLAG] === 'true';
const isMvtDocumentAutoShareEnabled = (env = process.env) => isMvtDocumentAutoShareRequested(env) && isMvtSpaEnabled(env);
function mvtDocumentAutoShareAdminId(env = process.env) {
  const raw = env[MVT_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE];
  return typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : null;
}

// Teleconsultation (SPA Entity Type 1066, Category 42) switches. OFF unless explicitly "true".
const TELE_SERVICE_KEY = 'tele';
const TELE_SPA_FLAG = 'BITRIX_TELE_SPA_ENABLED';
const TELE_QUOTATION_FLAG = 'BITRIX_TELE_QUOTATION_ENABLED';
const TELE_STAGE_SYNC_FLAG = 'BITRIX_TELE_STAGE_SYNC_ENABLED';
const isTeleSpaKey = (serviceKey) => serviceKey === TELE_SERVICE_KEY;
const isTeleSpaRequested = (env = process.env) => env[TELE_SPA_FLAG] === 'true';
const isTeleSpaEnabled = (env = process.env) => isTeleSpaRequested(env) && isBitrixSyncEnabled(env);

// Marine Medical Safety (Category 42) Deal integration. Its OWN switch, OFF unless explicitly "true".
const MARINE_SERVICE_KEY = 'marine';
const MARINE_DEAL_FLAG = 'BITRIX_MARINE_DEAL_ENABLED';
const MARINE_QUOTATION_FLAG = 'BITRIX_MARINE_QUOTATION_ENABLED';
const MARINE_STAGE_SYNC_FLAG = 'BITRIX_MARINE_STAGE_SYNC_ENABLED';
const MARINE_DOCUMENT_AUTO_SHARE_FLAG = 'BITRIX_MARINE_DOCUMENT_AUTO_SHARE_ENABLED';
const MARINE_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE = 'BITRIX_MARINE_DOCUMENT_AUTO_SHARE_ADMIN_ID';
const isMarineDealKey = (serviceKey) => serviceKey === MARINE_SERVICE_KEY;
const isMarineDealRequested = (env = process.env) => env[MARINE_DEAL_FLAG] === 'true';
const isMarineDealEnabled = (env = process.env) => isMarineDealRequested(env) && isBitrixSyncEnabled(env);
const isMarineDocumentAutoShareRequested = (env = process.env) => env[MARINE_DOCUMENT_AUTO_SHARE_FLAG] === 'true';
const isMarineDocumentAutoShareEnabled = (env = process.env) => isMarineDocumentAutoShareRequested(env) && isMarineDealEnabled(env);
function marineDocumentAutoShareAdminId(env = process.env) {
  const raw = env[MARINE_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE];
  return typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : null;
}

// "on" only for exactly "true"; absent, empty or exactly "false" is "off"; anything else is "invalid" (off, and worth an alert).
// A request kind with a Commercial Deal: no Lead is made for it, and its Deal records are written when it is saved, whatever its switch says.
const isCommercialDealKey = (serviceKey) => typeof serviceKey === 'string' && Object.prototype.hasOwnProperty.call(COMMERCIAL_DEAL_FLAGS, serviceKey);
// A request kind whose shared documents are CASE documents ("documents" rows, sourceCaseDocumentId): Commercial, HMR, HHC, GA, MVT and Marine. None is a Private Charter request.
const isCaseDocumentDealKey = (serviceKey) => isCommercialDealKey(serviceKey) || isMortalDealKey(serviceKey) || isHomecareDealKey(serviceKey) || isGroundDealKey(serviceKey) || isMvtSpaKey(serviceKey) || isMarineDealKey(serviceKey);

function dealFlagState(name, env = process.env) {
  const value = env[name];
  if (value === 'true') return 'on';
  return value === undefined || value === '' || value === 'false' ? 'off' : 'invalid';
}

// Quotation synchronization (Phase 1). A THIRD switch, OFF unless it says exactly BITRIX_QUOTATION_SYNC_ENABLED=true.
// It only ever READS from Bitrix24 and stores the Deal's Quotation PDF as an unpublished draft; it needs everything the Deal
// worker needs. While it is off, nothing is detected, queued, fetched or scanned.
function isQuotationSyncRequested(env = process.env) {
  return env.BITRIX_QUOTATION_SYNC_ENABLED === 'true';
}

function isQuotationSyncActive(env = process.env) {
  return isQuotationSyncRequested(env) && isPrivateCharterDealWorkerActive(env);
}

// Automatic publication of Private Charter quotations in PRODUCTION. A switch of its own, OFF unless it says exactly
// BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED=true. It is only read under NODE_ENV=production; what else must be true is decided in
// quotations/quotation-auto-publish.config.js. A bad value disables only this and never stops a process.
function isPrivateCharterAutoPublishRequested(env = process.env) {
  return env.BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED === 'true';
}

// ---- which Bitrix24 portal may be contacted ----------------------------------------------------------------------------
// BITRIX_ALLOWED_PORTAL_HOST is a bare host name (no scheme, path or wildcard), for example "sandbox.example.bitrix24.in".
// The host of BITRIX24_WEBHOOK_URL must equal it EXACTLY, or nothing is sent. In a test environment (NODE_ENV=test) the
// allowlist is REQUIRED: .env.test may hold the live portal's webhook, so a test process can only reach Bitrix24 after
// someone has named the host on purpose. Outside tests it is optional (unset = no restriction, as before). Codes only,
// never the host value, so nothing sensitive reaches a log.
const HOST_NAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

function webhookHost(webhookUrl) {
  try {
    const url = new URL(String(webhookUrl));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

// null when the webhook host may be used, otherwise a short reason code.
function bitrixHostProblem(env = process.env, webhookUrl = env.BITRIX24_WEBHOOK_URL) {
  const host = webhookHost(webhookUrl);
  if (!host) return 'webhook_host_invalid';
  const allowed = String(env.BITRIX_ALLOWED_PORTAL_HOST || '').trim().toLowerCase();
  if (!allowed) return env.NODE_ENV === 'test' ? 'allowlist_required_in_test' : null;
  if (!HOST_NAME.test(allowed)) return 'allowlist_invalid';
  return host === allowed ? null : 'host_not_allowed';
}

// ---- the shared Bitrix24 rate limit --------------------------------------------------------------------------------------
// ONE limiter (queue/dispatcher.js) paces every Bitrix24 call of every worker. Its size is configurable:
//   BITRIX_RATE_LIMIT_PER_SECOND     sustained calls per second     default 2   a positive number (decimals allowed, e.g. 0.5), at most 50
//   BITRIX_RATE_LIMIT_BURST          bucket size (calls at once)    default 10  a positive whole number, at most 1000
//   BITRIX_MAX_CONCURRENT_REQUESTS   calls in flight at once        default 1   a positive whole number, at most 20
// Absent (or empty) = the default. Anything else that is not a plain positive decimal number within its bounds (0, negative, "abc", "1e3", "2x", a
// value too large) is NOT silently replaced: assertBitrixConfiguration refuses to start the API or the worker and names the variable.
const RATE_LIMIT_DEFAULTS = Object.freeze({ ratePerSecond: 2, burst: 10, maxConcurrent: 1 });
const RATE_LIMIT_VARIABLES = Object.freeze([
  Object.freeze({ name: 'BITRIX_RATE_LIMIT_PER_SECOND', key: 'ratePerSecond', max: 50, whole: false }),
  Object.freeze({ name: 'BITRIX_RATE_LIMIT_BURST', key: 'burst', max: 1000, whole: true }),
  Object.freeze({ name: 'BITRIX_MAX_CONCURRENT_REQUESTS', key: 'maxConcurrent', max: 20, whole: true }),
]);
const PLAIN_DECIMAL = /^\d+(\.\d+)?$/;

// -> { settings: { ratePerSecond, burst, maxConcurrent }, problems: [text] }. `settings` always holds a usable value for every key (the default for a
// missing or invalid one); callers that must not run with an invalid value check `problems` first.
function bitrixRateLimitSettings(env = process.env) {
  const settings = { ...RATE_LIMIT_DEFAULTS };
  const problems = [];
  for (const { name, key, max, whole } of RATE_LIMIT_VARIABLES) {
    const raw = env[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    const text = String(raw).trim();
    const value = PLAIN_DECIMAL.test(text) ? Number(text) : NaN;
    const shown = text.length > 20 ? `${text.slice(0, 20)}...` : text;
    if (!Number.isFinite(value) || value <= 0) problems.push(`${name} must be a positive number (got "${shown}").`);
    else if (whole && !Number.isInteger(value)) problems.push(`${name} must be a positive whole number (got "${shown}").`);
    else if (value > max) problems.push(`${name} must be at most ${max} (got "${shown}").`);
    else settings[key] = value;
  }
  return { settings, problems };
}

// The reasons the current settings cannot be used (empty when they can).
function bitrixConfigurationProblems(env = process.env) {
  const problems = [...bitrixRateLimitSettings(env).problems];
  // A configured webhook that is not on the allowlist is refused at start-up when any Bitrix switch is on.
  if ((isBitrixSyncEnabled(env) || isPrivateCharterDealRequested(env)) && env.BITRIX24_WEBHOOK_URL) {
    const hostProblem = bitrixHostProblem(env);
    if (hostProblem) problems.push(`The Bitrix24 webhook host is not allowed (${hostProblem}); set BITRIX_ALLOWED_PORTAL_HOST to the portal that may be contacted.`);
  }
  if (isPrivateCharterDealRequested(env)) {
    if (!isBitrixSyncEnabled(env)) {
      problems.push('BITRIX_PRIVATE_CHARTER_DEAL_ENABLED=true needs BITRIX_SYNC_ENABLED=true.');
    }
    if (env.PRIVATE_CHARTER_REVIEW_WORKFLOW !== 'true') {
      problems.push('BITRIX_PRIVATE_CHARTER_DEAL_ENABLED=true needs PRIVATE_CHARTER_REVIEW_WORKFLOW=true.');
    }
  }
  if (isQuotationSyncRequested(env) && !isPrivateCharterDealRequested(env)) {
    problems.push('BITRIX_QUOTATION_SYNC_ENABLED=true needs BITRIX_PRIVATE_CHARTER_DEAL_ENABLED=true (and so BITRIX_SYNC_ENABLED=true and PRIVATE_CHARTER_REVIEW_WORKFLOW=true).');
  }
  return problems;
}

// Called once when the API or the worker starts. Throws, with every problem named, instead of letting the
// process run with Private Charter neither creating Leads nor able to create Deals.
function assertBitrixConfiguration(env = process.env) {
  const problems = bitrixConfigurationProblems(env);
  if (problems.length) throw new Error(`Bitrix24 settings are not valid: ${problems.join(' ')}`);
}

module.exports = {
  isBitrixSyncEnabled,
  isPrivateCharterDealRequested,
  isPrivateCharterDealEnabled,
  isPrivateCharterDealWorkerActive,
  COMMERCIAL_DEAL_FLAGS,
  COMMERCIAL_CAPABILITY_FLAGS,
  dealFlagState,
  isCommercialDealKey,
  MORTAL_SERVICE_KEY, MORTAL_DEAL_FLAG, MORTAL_REQUIRED_SERVICE_VARIABLE, MORTAL_DOCUMENT_AUTO_SHARE_FLAG, MORTAL_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE, MORTAL_QUOTATION_FLAG, MORTAL_STAGE_SYNC_FLAG,
  isMortalDealKey, isMortalDealRequested, isMortalDealEnabled, isMortalDocumentAutoShareRequested, isMortalDocumentAutoShareEnabled,
  HOMECARE_SERVICE_KEY, HOMECARE_DEAL_FLAG, HOMECARE_QUOTATION_FLAG, HOMECARE_STAGE_SYNC_FLAG, isHomecareDealKey, isHomecareDealRequested, isHomecareDealEnabled,
  GROUND_SERVICE_KEY, GROUND_DEAL_FLAG, GROUND_QUOTATION_FLAG, GROUND_STAGE_SYNC_FLAG, GROUND_DOCUMENT_AUTO_SHARE_FLAG, GROUND_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE,
  isGroundDealKey, isGroundDealRequested, isGroundDealEnabled, isGroundDocumentAutoShareRequested, isGroundDocumentAutoShareEnabled, groundDocumentAutoShareAdminId,
  MVT_SERVICE_KEY, MVT_SPA_FLAG, MVT_QUOTATION_FLAG, MVT_STAGE_SYNC_FLAG, MVT_DOCUMENT_AUTO_SHARE_FLAG, MVT_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE,
  isMvtSpaKey, isMvtSpaRequested, isMvtSpaEnabled, isMvtDocumentAutoShareRequested, isMvtDocumentAutoShareEnabled, mvtDocumentAutoShareAdminId,
  TELE_SERVICE_KEY, TELE_SPA_FLAG, TELE_QUOTATION_FLAG, TELE_STAGE_SYNC_FLAG,
  isTeleSpaKey, isTeleSpaRequested, isTeleSpaEnabled,
  MARINE_SERVICE_KEY, MARINE_DEAL_FLAG, MARINE_QUOTATION_FLAG, MARINE_STAGE_SYNC_FLAG, MARINE_DOCUMENT_AUTO_SHARE_FLAG, MARINE_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE,
  isMarineDealKey, isMarineDealRequested, isMarineDealEnabled, isMarineDocumentAutoShareRequested, isMarineDocumentAutoShareEnabled, marineDocumentAutoShareAdminId,
  mortalRequiredServiceOption, mortalDocumentAutoShareAdminId, isCaseDocumentDealKey,
  HOMECARE_DOCUMENT_AUTO_SHARE_FLAG, HOMECARE_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE, isHomecareDocumentAutoShareRequested, homecareDocumentAutoShareAdminId,
  HOMECARE_DOCUMENT_AUTO_SHARE_FROM_VARIABLE, homecareDocumentAutoShareFrom, HOMECARE_DOCUMENT_HOLD_HOURS_VARIABLE, homecareDocumentHoldMs,
  isQuotationSyncRequested,
  isQuotationSyncActive,
  isPrivateCharterAutoPublishRequested,
  bitrixConfigurationProblems,
  assertBitrixConfiguration,
  bitrixRateLimitSettings,
  RATE_LIMIT_DEFAULTS,
  webhookHost,
  bitrixHostProblem,
};
