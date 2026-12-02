// The shared guard of the ONE-TIME Commercial (Stretcher / Wheelchair) verification runners (src/commercial-*-worker.js). It proves WHERE a runner may run and WHAT it
// may touch, then hands exactly that to one stage. It holds no business rule: each stage calls the existing services. Nothing here starts a timer or a job.
//
// Every run needs, all agreeing with each other and with the stored records:
//   --case-id --case-reference REQ-<n> --request-id --patient-id --travel-type stretcher|wheelchair --deal-id
// Modes: readiness (default, writes nothing) or --once (ONE pass). --once also needs --ack-worker-stopped.
//
// Order of checks. A failure stops there, and nothing is written:
//   arguments -> environment (development only) -> Bitrix portal allowlist -> stage configuration -> the database SERVER says an approved development database
//   -> Case, request, patient and Deal link -> ONE crm.deal.get (Category 0, Case reference, Required Service) -> stage checks
// Output is codes, ids and counts only. Exit codes: 0 fine, 1 refused, 2 the stage failed or something else changed.
const { isDevelopmentDatabase } = require('./development-databases');
const { developmentDatabaseProblem, confirmDatabase } = require('./single-stage-runner');

const TRAVEL_TYPES = Object.freeze({ stretcher: 'commercialair_stretcher', wheelchair: 'commercialair_wheelchair' });
const REQUIRED_CATEGORY = '0';
const CLOSED = new Set(['completed', 'cancelled']);
const TEST_RUN_FLAGS = ['HUMANCARE_INTEGRATION_RUN', 'HUMANCARE_SCOPED_RUN', 'HUMANCARE_DEVDB_RUN'];
const SAFE_TOKEN = /^[A-Za-z0-9_.:+-]{1,64}$/;
const ID = /^[1-9]\d{0,9}$/;
const ACK_NOTE = '--ack-worker-stopped is your statement only: this runner cannot check whether the full worker (or another runner) is running.';

class Refusal extends Error {
  constructor(code) { super(code); this.name = 'Refusal'; this.code = code; }
}
const refuse = (code) => new Refusal(code);

// ---- arguments ----------------------------------------------------------------------------------------------------------------------------------
const COMMON_ARGS = Object.freeze({
  '--case-id': { key: 'caseId', required: true, test: (v) => ID.test(v), read: Number },
  '--case-reference': { key: 'caseReference', required: true, test: (v) => /^REQ-\d{1,10}$/.test(v) },
  '--request-id': { key: 'requestId', required: true, test: (v) => ID.test(v), read: Number },
  '--patient-id': { key: 'patientId', required: true, test: (v) => ID.test(v), read: Number },
  '--travel-type': { key: 'travelType', required: true, test: (v) => Object.prototype.hasOwnProperty.call(TRAVEL_TYPES, v) },
  '--deal-id': { key: 'dealId', required: true, test: (v) => /^[1-9]\d{0,17}$/.test(v) },
});
const errorName = (name) => name.slice(2).replace(/-/g, '_');

// -> { execute, ackWorkerStopped, serviceKey, ...values } or throws Refusal. Unknown and repeated arguments are refused.
function parseArgs(argv, extra = {}) {
  const specs = { ...COMMON_ARGS, ...extra };
  const out = { execute: false, ackWorkerStopped: false };
  const seen = new Set();
  let mode = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--once' || arg === '--readiness-only') {
      if (mode) throw refuse('mode_repeated_or_conflicting');
      mode = arg;
    } else if (arg === '--ack-worker-stopped') {
      out.ackWorkerStopped = true;
    } else if (Object.prototype.hasOwnProperty.call(specs, arg)) {
      if (seen.has(arg)) throw refuse('argument_repeated');
      seen.add(arg);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw refuse('argument_value_missing');
      if (!specs[arg].test(value)) throw refuse(`${errorName(arg)}_invalid`);
      out[specs[arg].key] = specs[arg].read ? specs[arg].read(value) : value;
      i += 1;
    } else {
      throw refuse('unknown_argument');
    }
  }
  for (const [name, spec] of Object.entries(specs)) {
    if (spec.required && !seen.has(name)) throw refuse(`${errorName(name)}_required`);
  }
  out.execute = mode === '--once';
  if (out.execute && !out.ackWorkerStopped) throw refuse('worker_stopped_acknowledgement_required');
  out.serviceKey = TRAVEL_TYPES[out.travelType];
  return out;
}

// ---- environment and portal ---------------------------------------------------------------------------------------------------------------------
// null only for an unambiguous local development environment on an approved development database. A code, never a value.
function environmentProblem(env) {
  if (env.NODE_ENV === 'production') return 'refused_in_production';
  if (env.NODE_ENV === 'test') return 'node_env_test';
  if (![undefined, '', 'development'].includes(env.NODE_ENV)) return 'node_env_ambiguous';
  if (![undefined, '', 'false'].includes(env.BITRIX_PRODUCTION_DATA_ENABLED)) return 'production_data_switch_set';
  if (TEST_RUN_FLAGS.some((name) => ![undefined, '', 'false'].includes(env[name]))) return 'test_run_flag_set';
  const problem = developmentDatabaseProblem(env);
  if (problem) return problem;
  const url = new URL(env.DATABASE_URL); // parsed successfully just above
  if (url.searchParams.has('socket') || url.searchParams.has('host')) return 'database_url_ambiguous';
  return null;
}

// Unlike bitrixHostProblem alone, the allowlist is REQUIRED here, and the webhook must be https.
function portalProblem(env) {
  const { bitrixHostProblem } = require('../../modules/bitrix/bitrix-config');
  if (!String(env.BITRIX_ALLOWED_PORTAL_HOST || '').trim()) return 'portal_allowlist_required';
  const host = bitrixHostProblem(env);
  if (host) return host;
  return String(env.BITRIX24_WEBHOOK_URL).toLowerCase().startsWith('https://') ? null : 'webhook_not_https';
}

// Bitrix switches shared by every stage: valid settings, the actual profile (Category 0) and the capability this stage reads the Deal with.
function bitrixProblems(env, serviceKey, capabilities) {
  const { assertBitrixConfiguration } = require('../../modules/bitrix/bitrix-config');
  const { resolveProfile, PROFILE_ACTUAL } = require('../../modules/bitrix/bitrix-profiles');
  const { serviceCapabilityStatus } = require('../../modules/bitrix/deal-services');
  try { assertBitrixConfiguration(env); } catch { return ['bitrix_configuration_invalid']; }
  const profile = resolveProfile(env);
  if (!profile || profile.name !== PROFILE_ACTUAL || String(profile.categoryId) !== REQUIRED_CATEGORY) return ['profile_not_actual'];
  return capabilities.filter((capability) => !serviceCapabilityStatus(serviceKey, capability, env).allowed).map((capability) => `${capability}_switched_off`);
}

// ---- the one target -----------------------------------------------------------------------------------------------------------------------------
// -> { caseRecord, request, link } or throws Refusal. Reads one Case with its request and Deal link; writes nothing.
async function loadTarget(prisma, env, args, { allowClosed = false } = {}) {
  const { isCommercialDealKey } = require('../../modules/bitrix/bitrix-config');
  const { commercialDealEligibilityProblem } = require('../../modules/bitrix/deal-outbox.store');
  const { PROFILE_ACTUAL } = require('../../modules/bitrix/bitrix-profiles');
  const { testMarkerProblem } = require('./test-data-marker');

  const caseRecord = await prisma.case.findUnique({ where: { id: args.caseId }, include: { serviceRequest: true, bitrixDealLink: true } });
  if (!caseRecord || caseRecord.id !== args.caseId) throw refuse('case_not_found');
  if (caseRecord.referenceNumber !== args.caseReference) throw refuse('case_reference_mismatch');
  if (caseRecord.corporateId != null) throw refuse('corporate_case');
  const request = caseRecord.serviceRequest;
  if (!request) throw refuse('case_has_no_request');
  if (request.id !== args.requestId || caseRecord.serviceRequestId !== request.id) throw refuse('request_mismatch');
  if (request.referenceNumber !== args.caseReference) throw refuse('request_reference_mismatch');
  if (!Number.isInteger(request.userId) || request.userId !== args.patientId) throw refuse('patient_mismatch');
  if (!isCommercialDealKey(request.serviceKey)) throw refuse('service_not_commercial'); // also the legacy bare "commercialair"
  if (request.serviceKey !== args.serviceKey) throw refuse('travel_type_mismatch');
  if (caseRecord.bitrixLeadId != null || request.bitrixLeadId != null) throw refuse('has_bitrix_lead');
  const eligibility = commercialDealEligibilityProblem(caseRecord, request, { allowClosed });
  if (eligibility) throw refuse(eligibility);
  const marker = testMarkerProblem(request.patientName, env);
  if (marker) throw refuse(marker);
  const identity = require('../../modules/bitrix/commercial-e2e-identity').e2eRecordProblem(request, env); // the server-side run id, before any Bitrix call
  if (identity) throw refuse(identity);
  const link = caseRecord.bitrixDealLink;
  if (!link || !link.bitrixDealId) throw refuse('deal_not_linked');
  if (link.caseId !== caseRecord.id || link.bitrixDealId !== args.dealId) throw refuse('deal_link_mismatch');
  if (link.profile !== PROFILE_ACTUAL) throw refuse('deal_link_not_actual');
  if (String(link.categoryId) !== REQUIRED_CATEGORY) throw refuse('link_category_mismatch');
  return { caseRecord, request, link };
}

// ONE read of the linked Deal: ID, Category 0, exact Case reference and ONLY this travel type's Required Service (2848 or 2850).
async function verifyDeal(api, env, args, found, capability) {
  const { ACTUAL_PROFILE } = require('../../modules/bitrix/bitrix-profiles');
  const { dealProblem } = require('../../modules/bitrix/bitrix-profile-runtime');
  const { serviceValueProblem } = require('../../modules/bitrix/deal-document-safeguards');
  const { REQUIRED_SERVICE_OPTION } = require('../../modules/bitrix/bitrix-deal-commercial');
  const { FIELD } = require('../../modules/bitrix/bitrix-deal');

  const read = await api.getDeal(args.dealId, { env, serviceKey: args.serviceKey, capability });
  if (read.status === 'not_found') throw refuse('deal_not_found_in_bitrix');
  if (read.status !== 'ok') throw refuse(SAFE_TOKEN.test(String(read.reason)) ? `bitrix_read_failed:${read.reason}` : 'bitrix_read_failed');
  const { deal } = read;
  if (String(deal.ID) !== args.dealId) throw refuse('deal_id_mismatch');
  if (String(deal.CATEGORY_ID) !== REQUIRED_CATEGORY) throw refuse('deal_category_mismatch');
  const problem = dealProblem(ACTUAL_PROFILE, deal, args.dealId, found.caseRecord.referenceNumber);
  if (problem) throw refuse(`deal_${problem}`);
  const values = [].concat(deal[FIELD.REQUIRED_SERVICE] ?? []).filter((v) => v !== false && v !== '').map(String);
  if (serviceValueProblem(args.serviceKey, deal) || values.length !== 1 || values[0] !== String(REQUIRED_SERVICE_OPTION[args.serviceKey])) throw refuse('required_service_mismatch');
  // The reference is not proof on a shared portal: the Deal must also carry this run's exact patient name.
  const { e2eDealProblem } = require('../../modules/bitrix/commercial-e2e-identity');
  const identity = e2eDealProblem({ request: found.request, reference: found.caseRecord.referenceNumber, dealId: args.dealId, deal, env });
  if (identity) throw refuse(identity);
  return deal;
}

// The Bitrix client a stage gets: only the methods it names, only for the one Deal. A file may be downloaded only after it was read from that Deal.
function scopedDealApi(api, dealId, methods) {
  const mine = (id) => String(id) === String(dealId);
  const outside = () => ({ status: 'uncertain', reason: 'out_of_scope' });
  const refuseCall = () => { throw Object.assign(new Error('out_of_scope'), { name: 'Refusal', code: 'out_of_scope' }); };
  const files = new Set();
  const all = {
    getDeal: async (id, options) => (mine(id) ? api.getDeal(id, options) : outside()),
    getDealFiles: async (id, options) => (mine(id) ? api.getDealFiles(id, options) : outside()),
    updateDealFiles: async (id, entries, options) => (mine(id) ? api.updateDealFiles(id, entries, options) : refuseCall()),
    getDealFileField: async (id, field, options) => {
      if (!mine(id)) return outside();
      const read = await api.getDealFileField(id, field, options);
      if (read.status === 'ok' && read.file) files.add(String(read.file.id));
      return read;
    },
    downloadBitrixFile: async (file, options) => (file && files.has(String(file.id)) ? api.downloadBitrixFile(file, options) : refuseCall()),
  };
  return Object.freeze(Object.fromEntries(methods.map((name) => [name, all[name]])));
}

// ---- output -------------------------------------------------------------------------------------------------------------------------------------
const SECRET_NAME = /SECRET|PASSWORD|PASSWD|TOKEN|KEY|WEBHOOK|DATABASE_URL|CREDENTIAL/i;

// A secret value and, when it is a URL, the credential parts inside it (a password, a webhook token), which could be logged on their own.
function secretParts(secret) {
  let url;
  try { url = new URL(secret); } catch { return [secret]; }
  const decoded = (part) => { try { return decodeURIComponent(part); } catch { return part; } };
  return [secret, url.password, decoded(url.password), ...url.pathname.split('/').filter((segment) => !isDevelopmentDatabase(segment))];
}

// Removes URLs (of any scheme) and every secret-looking environment value from a line.
function redact(env, value) {
  let text = String(value);
  for (const [name, secret] of Object.entries(env)) {
    if (!SECRET_NAME.test(name) || typeof secret !== 'string') continue;
    for (const part of secretParts(secret)) if (part.length >= 6) text = text.split(part).join('[redacted]');
  }
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]');
}
// Errors and objects are reduced to a name or a fixed word, so no message, stack or payload can reach the console through them.
const printable = (env, v) => (v instanceof Error ? redact(env, v.name) : typeof v === 'object' && v !== null ? '[object]' : redact(env, v));
function redactingLog(env, log) {
  const wrap = (level) => (...parts) => (log[level] || log.log).call(log, parts.map((p) => printable(env, p)).join(' '));
  return { log: wrap('log'), info: wrap('info'), warn: wrap('warn'), error: wrap('error') };
}

// A short code from text that may be free text (a stored last_error, an exception code).
const shortCode = (text) => (text == null ? null : String(text).replace(/https?:\/\/\S+/gi, 'url').replace(/[^A-Za-z0-9_.:+-]/g, '_').slice(0, 64));
const safeCode = (err) => (err && typeof err.code === 'string' && SAFE_TOKEN.test(err.code) ? err.code : err && typeof err.name === 'string' && SAFE_TOKEN.test(err.name) ? err.name : 'Error');

// What may be printed from a report: numbers, booleans, null and identifier-shaped text, at any depth.
function sanitize(value) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return SAFE_TOKEN.test(value) ? value : '[omitted]';
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, sanitize(v)]));
  return undefined;
}

// ---- the run ------------------------------------------------------------------------------------------------------------------------------------
/**
 * @param stage {
 *   label, args?, apiMethods: string[], capability(args) -> the Deal-read capability, allowClosed?,
 *   configProblems(env, args) -> string[], liveProblems?(ctx) -> string[], preview(ctx) -> object, confirmProblem?(ctx) -> string|null,
 *   execute(ctx) -> { report, failed } }
 * ctx = { env, prisma, api (scoped to the Deal), log, args, found: { caseRecord, request, link, deal }, deps }
 */
async function runRunner(stage, { argv, env, prisma, api, log = console, deps = {} }) {
  const out = redactingLog(env, log);
  const label = `[${stage.label}]`;
  const refused = (codes, note = 'Nothing was written.') => { out.error(`${label} refused: ${codes}. ${note}`); return 1; };

  let args;
  let ctx;
  let preview;
  try {
    args = parseArgs(argv, stage.args);
    const problem = environmentProblem(env) || portalProblem(env);
    if (problem) return refused(problem);
    const configuration = stage.configProblems(env, args);
    if (configuration.length) return refused(configuration.join(', '));
    if (!(await confirmDatabase(prisma))) return refused('database_not_humancare_dev');

    const client = api || require('../../modules/bitrix/bitrix-deal.api');
    const found = await loadTarget(prisma, env, args, { allowClosed: stage.allowClosed === true });
    found.deal = await verifyDeal(client, env, args, found, stage.capability(args));
    ctx = { env, prisma, api: scopedDealApi(client, args.dealId, stage.apiMethods), log: out, args, found, deps };
    const live = stage.liveProblems ? await stage.liveProblems(ctx) : [];
    if (live.length) return refused(live.join(', '));
    preview = await stage.preview(ctx);
  } catch (err) {
    if (err instanceof Refusal) return refused(err.code);
    out.error(`${label} failed before running: ${safeCode(err)}. Nothing was written.`);
    return 2;
  }

  const target = { caseId: args.caseId, caseReference: args.caseReference, requestId: args.requestId, patientId: args.patientId, travelType: args.travelType, dealId: args.dealId };
  out.log(`${label} NOTE: ${ACK_NOTE}`);
  if (!args.execute) {
    out.log(`${label} READY (readiness only: nothing was written; one read-only Bitrix call). ${JSON.stringify(sanitize({ target, preview }))}`);
    return 0;
  }
  out.log(`${label} PREVIEW ${JSON.stringify(sanitize({ target, preview }))}`);

  let result;
  try {
    const unconfirmed = stage.confirmProblem ? await stage.confirmProblem(ctx) : null;
    if (unconfirmed) return refused(unconfirmed);
    result = await stage.execute(ctx);
  } catch (err) {
    if (err instanceof Refusal) return refused(err.code);
    out.error(`${label} failed: ${safeCode(err)}. The pass may be partly applied; run the readiness check before trying again.`);
    return 2;
  }
  out.log(`${label} done. ${JSON.stringify(sanitize(result.report))}`);
  if (result.failed) {
    out.error(`${label} ALERT: the pass did not complete cleanly; read the report above.`);
    return 2;
  }
  return 0;
}

// The entry-file wrapper: loads backend/.env inside main (values already in the process environment win), keeps secrets off the console, runs one stage
// and closes the database. `loadStage` is called only after the environment is loaded.
async function main(loadStage, argv = process.argv.slice(2)) {
  require('dotenv').config({ path: require('path').resolve(__dirname, '..', '..', '..', '.env'), quiet: true });
  const real = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  Object.assign(console, redactingLog(process.env, real));
  let prisma;
  try {
    ({ prisma } = require('../../db/prisma'));
    return await runRunner(loadStage(), { argv, env: process.env, prisma, log: real });
  } catch (err) {
    real.error(`[commercial-verification] failed: ${safeCode(err)}.`);
    return 2;
  } finally {
    if (prisma) await prisma.$disconnect().catch(() => undefined);
  }
}

module.exports = {
  runRunner, main, parseArgs, environmentProblem, portalProblem, bitrixProblems, loadTarget, verifyDeal, scopedDealApi, redact, redactingLog, sanitize, shortCode,
  Refusal, TRAVEL_TYPES, CLOSED, ACK_NOTE,
};
