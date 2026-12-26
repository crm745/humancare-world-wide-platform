// The Bitrix24 Deal worker: delivers "bitrix.deal.create" events from IntegrationOutbox, one Deal per Case in
// Category 38. Follows the approved M6 design (see deal-outbox.store.js for the SQL, the lease and the fence).
//
// SERVICES AND SWITCHES (deal-services.js). Each Deal service is decided on its own settings:
//   Private Charter    BITRIX_SYNC_ENABLED, BITRIX_PRIVATE_CHARTER_DEAL_ENABLED and PRIVATE_CHARTER_REVIEW_WORKFLOW all exactly "true".
//   Commercial Stretcher / Wheelchair (Category 0)    BITRIX_SYNC_ENABLED, the service's own flag and BITRIX_DEAL_PROFILE "actual".
//   HMR (Category 16) and HHC (Category 22)    BITRIX_SYNC_ENABLED and their own switches, each on a fixed service profile.
// With no active service it does nothing at all (no recovery, no claim, no call). A service that is not active has no event selected or claimed:
// its events stay pending. A scoped pass (test tooling and the single-event dispatch) serves ONE service: Private Charter, or, when the scope names
// a Commercial serviceKey AND exact event ids, that Commercial service alone.
//
// FAIRNESS: every active service gets its OWN candidate batches (BATCH_SIZE per status), Private Charter first, so one service's backlog or
// failure never takes another's place. One queue, rate limiter and circuit breaker are shared; an open circuit stops the whole pass.
//
// PER EVENT
//   pending event, no earlier call  -> build the payload (a mapping problem is a definitive failure, nothing
//                                      sent) -> set external_call_started_at (fenced) -> ONE crm.deal.add ->
//                                      record the result with a fenced write.
//   Private Charter                    before that call the Run ID binding must be in order where one is required and the
//                                      reference clearly absent from EVERY category. The created Deal is read back; a Deal
//                                      that cannot be verified keeps its ID and goes to manual review. A Deal is adopted
//                                      only after its identity is verified (private-charter-identity.js).
//   ambiguous event (outcome of an earlier call unknown) -> NEVER crm.deal.add again: search Category 38 for the
//                                      exact Primary Deal Reference.
//   Bitrix is never called inside a database transaction.
//
// RESULTS (each ONE fenced UPDATE; 0 rows = the lease was lost and nothing else is written):
//   Deal created / adopted     -> 'completed' + BitrixDealLink (exact Deal ID as text) + audit, in ONE transaction.
//   definitive refusal         -> 'failed' (terminal; needs a human decision), link marked 'error'.
//   timeout / lost response    -> 'ambiguous'; reconciled after RECONCILE_FIRST_DELAY_SECONDS.
//   reconciliation: one match  -> adopt it. Several matches -> manual review (never deleted). No match or an
//                                 uncertain lookup -> stay 'ambiguous' and look again every
//                                 RECONCILE_INTERVAL_SECONDS; past RECONCILIATION_WINDOW_SECONDS -> manual review.
//                                 HumanCare never creates a second Deal while the outcome is uncertain.
const os = require('os');
const crypto = require('crypto');
const { prisma: defaultPrisma } = require('../../db/prisma');
const { isPrivateCharterDealWorkerActive, isCommercialDealKey, isMortalDealKey, isHomecareDealKey, isGroundDealKey, isMvtSpaKey, isTeleSpaKey, isMarineDealKey, MORTAL_SERVICE_KEY, GROUND_SERVICE_KEY, MVT_SERVICE_KEY, TELE_SERVICE_KEY, MARINE_SERVICE_KEY, COMMERCIAL_DEAL_FLAGS } = require('./bitrix-config');
const { dealServiceFor, dealServiceStatus, pipelineProfileFor } = require('./deal-services');
const { mortalDealEligibilityProblem } = require('./hmr-deal');
const { homecareDealEligibilityProblem, REQUIRED_SERVICE_HHC } = require('./hhc-deal');
const { groundDealEligibilityProblem, GA_REQUIRED_SERVICE_OPTION } = require('./ga-deal');
const { mvtSpaEligibilityProblem } = require('./mvt-spa');
const { teleSpaEligibilityProblem } = require('./tele-spa');
const { marineDealEligibilityProblem } = require('./marine-deal');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { assertDealEligible, assertDealCreationAllowed } = require('./deal-outbox');
const { testMarkerProblem, isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { cutoffProblem, cutoffConfig } = require('./commercial-activation-cutoff');
const { liveTargets, isLiveTarget } = require('../../common/safety/commercial-live-targets');
const { DealMappingError } = require('./bitrix-deal');
const { resolveProfile, eventProfileProblem, activeProfileName, referenceFieldOf, PROFILE_TEST, PROFILE_ACTUAL, PROFILE_HMR, PROFILE_HHC, PROFILE_GA, PROFILE_MVT, PROFILE_TELE, PROFILE_MARINE, MARINE_FIELD, MARINE_OPTIONS } = require('./bitrix-profiles');
const { linkProfileProblem, dealProblem } = require('./bitrix-profile-runtime');
const bitrixSpaApi = require('./bitrix-spa.api');
const { serviceValueProblem, MEDICAL_REPORT_TYPE } = require('./deal-document-safeguards');
const { autoShareMvtDocument } = require('./mvt-document-auto-share');
const bitrixDealApi = require('./bitrix-deal.api');
const defaultStore = require('./deal-outbox.store');
const { commercialDealEligibilityProblem } = defaultStore;
const { appendAuditLog } = require('../../common/audit/business-audit');
const { reportDealFailures } = require('./deal-failure-alerts');
const { gatewayForPass, classifyCallError } = require('./queue/dispatcher');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const { backoffSeconds } = require('./queue/backoff');

const LEASE_SECONDS = 120; // well above the 15 s request timeout
const MIN_LEASE_LEFT_BEFORE_CALL_SECONDS = bitrixDealApi.REQUEST_TIMEOUT_MS / 1000 + 30;
const MAX_CLAIMS_BEFORE_ANY_CALL = 10;
const BATCH_SIZE = 5; // per service and per status
// Commercial only: reconciliation of ONE service stops for the pass after this many lookups in a row that gave no usable answer. Each service counts its own.
const MAX_CONSECUTIVE_LOOKUP_FAILURES = 3;
// The queue this worker serves (queue/service-registry.js: Private Charter is a kind of the canonical Air Ambulance service). Every Bitrix call it
// makes passes the shared gateway at the API layer (one rate limiter and one circuit breaker for the whole portal); this worker only asks before it
// claims anything.
const SERVICE_KEY = PRIVATE_CHARTER_QUEUE;
// A Deal creation that Bitrix24 REFUSED TO RUN (rate limit, rejected credential, portal unreachable before sending) is retried later with exponential
// backoff and jitter. After this many deliveries it is dead-lettered: status 'failed' with a dead_letter: reason, which the existing failure alert
// (deal-failure-alerts.js) raises and a superadmin resolves with the existing deal-recovery route.
const MAX_DELIVERY_ATTEMPTS = 8;
const { PRECHECK_REFERENCE_EXISTS, READBACK_REVIEW } = defaultStore;
const RECONCILE_FIRST_DELAY_SECONDS = 60;
const RECONCILE_INTERVAL_SECONDS = 5 * 60;
// How long reconciliation keeps looking before it gives up and asks a person. The length is a business decision
// (M6 R3); 24 hours is a conservative PROVISIONAL value, not an approved one.
const RECONCILIATION_WINDOW_SECONDS = 24 * 60 * 60;

class LeaseLostError extends Error {
  constructor() { super('The event lease was lost; nothing was written.'); this.name = 'LeaseLostError'; }
}
const { isGuardedRecord, e2eRecordProblem, e2eRunProblem, e2eDealProblem, expectedPatientName, needsAdoptionCheck, adoptionProblem } = require('./commercial-e2e-identity');
const LIVE_TARGET_SERVICE_KEY = 'commercialair_stretcher';
const { readRunBinding, requireRunBinding, runDealFields, privateCharterDealProblem } = require('./private-charter-identity');
const { FIELD } = require('./bitrix-deal');

const makeWorkerId = () => `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`.slice(0, 64);

function buildContext(overrides = {}) {
  const ctx = {
    prisma: defaultPrisma, store: defaultStore, api: bitrixDealApi, spaApi: bitrixSpaApi, env: process.env, log: console,
    reportFailures: reportDealFailures, workerId: makeWorkerId(), ...overrides,
  };
  // The real worker (no overrides) shares ONE gateway with every other Bitrix worker of the process; a pass with its own env/scope (tests, guarded
  // scripts) gets its own, so its state never leaks into the real one.
  if (!ctx.gateway) ctx.gateway = gatewayForPass(overrides);
  // A scoped pass (scope: { caseIds }, used by scripts/e2e-worker.js) never writes failure alerts about events that are
  // not in its scope: the default alert writer looks at EVERY failed event, so it is replaced unless the caller gives one.
  if (ctx.scope && !('reportFailures' in overrides)) ctx.reportFailures = async () => 0;
  return ctx;
}

// ---- recording results ---------------------------------------------------------------------------------------------

// Event result + link update in one transaction. The fenced event write comes FIRST: if it writes 0 rows the
// transaction is abandoned before anything else is touched.
async function recordResult(ctx, claim, { status, lastError, delaySeconds = 0, link = null, deal = null, audit = null }) {
  await ctx.prisma.$transaction(async (tx) => {
    const written = await ctx.store.writeResult(tx, claim, { status, lastError, delaySeconds });
    if (written !== 1) throw new LeaseLostError();
    if (link) {
      await tx.bitrixDealLink.update({ where: { caseId: claim.caseId }, data: { ...link, lastAttemptAt: new Date() } });
    }
    if (audit) await appendAuditLog(tx, audit);
  });
}

async function safeRecord(ctx, claim, result) {
  try {
    await recordResult(ctx, claim, result);
    return true;
  } catch (err) {
    if (err instanceof LeaseLostError) {
      ctx.log.warn(`[deal-worker] event ${claim.id}: lease lost, result not recorded (recovery will handle it).`);
      return false;
    }
    throw err;
  }
}

function completion(claim, caseRecord, dealId, stageId, adopted) {
  const now = new Date();
  return {
    status: 'completed',
    lastError: null,
    link: { bitrixDealId: dealId, categoryId: String(claim.profile.categoryId), profile: claim.profile.name, stageId: stageId ?? null, syncStatus: 'synced', lastSyncedAt: now, lastError: null },
    audit: {
      caseId: claim.caseId, entityType: 'bitrix_deal_link', entityId: claim.caseId, action: 'bitrix.deal.linked',
      actorType: 'system', source: 'system', reasonCode: adopted ? 'deal_adopted_by_reference' : 'deal_created',
      afterData: { caseId: claim.caseId, caseReference: caseRecord.referenceNumber, bitrixDealId: dealId },
      correlationId: `outbox:${claim.id}`, idempotencyKey: `bitrix.deal.linked:case:${claim.caseId}`,
    },
  };
}

async function recoverMvtMedicalReportShares(ctx, claim) {
  if (!ctx.prisma || !ctx.prisma.document || typeof ctx.prisma.document.findMany !== 'function') return;
  try {
    const documents = await ctx.prisma.document.findMany({
      where: {
        caseId: claim.caseId,
        type: MEDICAL_REPORT_TYPE,
        scanStatus: 'clean',
        sha256: { not: null },
        uploadedByUserId: { not: null },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    for (const doc of documents) {
      try {
        const result = await autoShareMvtDocument(
          { documentId: doc.id },
          { prisma: ctx.prisma, env: ctx.env, log: ctx.log },
        );
        if (result && !['shared', 'already_shared', 'revoked_by_admin'].includes(result.outcome)) {
          ctx.log.warn(`[deal-worker] MVT report auto-share recovery for case ${claim.caseId} document ${doc.id}: ${result.outcome}${result.code ? ` (${result.code})` : ''}`);
        }
      } catch (err) {
        ctx.log.warn(`[deal-worker] MVT report auto-share recovery error for case ${claim.caseId} document ${doc.id}: ${err && err.name ? err.name : 'Error'}`);
      }
    }
  } catch (err) {
    ctx.log.warn(`[deal-worker] MVT report auto-share recovery query failed for case ${claim.caseId}: ${err && err.name ? err.name : 'Error'}`);
  }
}

async function complete(ctx, claim, caseRecord, dealId, stageId, adopted) {
  let recorded;
  try {
    recorded = await safeRecord(ctx, claim, completion(claim, caseRecord, dealId, stageId, adopted));
  } catch (err) {
    // The Deal ID is already linked to another Case (unique), or another write failed: do not guess. The event is
    // left for a person; nothing is created and nothing is deleted.
    if (err && err.code === 'P2002') return manualReview(ctx, claim, 'deal_id_already_linked');
    throw err;
  }
  if (recorded && isMvtSpaKey(claim.serviceKey)) {
    await recoverMvtMedicalReportShares(ctx, claim);
  }
  return recorded;
}

async function failDefinitively(ctx, claim, reason) {
  ctx.log.error(`[deal-worker] event ${claim.id} (case ${claim.caseId}) failed: ${reason}`);
  return safeRecord(ctx, claim, { status: 'failed', lastError: reason, link: { syncStatus: 'error', lastError: reason } });
}

async function markAmbiguous(ctx, claim, reason, delaySeconds) {
  return safeRecord(ctx, claim, { status: 'ambiguous', lastError: reason, delaySeconds, link: { syncStatus: 'pending', lastError: reason } });
}

async function manualReview(ctx, claim, reason) {
  const text = `${ctx.store.MANUAL_REVIEW_PREFIX}:${reason}`;
  // The alert itself (AuditLog row + [ALERT] line, once) is written by reportDealFailures at the end of the pass.
  return safeRecord(ctx, claim, {
    status: 'ambiguous', lastError: text, delaySeconds: RECONCILE_INTERVAL_SECONDS, link: { syncStatus: 'error', lastError: text },
  });
}

// Bitrix24 refused to run the call (or was unreachable before anything was sent): no Deal can exist, so the event goes back to 'pending' for a
// later retry with exponential backoff and jitter, and the dispatcher learns about it. Too many deliveries -> dead letter.
async function retryLater(ctx, claim, kind, err) {
  const reason = `retry:${kind}:${err && err.bitrixCode ? String(err.bitrixCode).toLowerCase() : err && err.code ? err.code : 'unknown'}`;
  // A call our own gateway refused costs nothing and says nothing about the portal, so it never counts toward the dead letter.
  if (kind !== 'deferred' && claim.attempts >= MAX_DELIVERY_ATTEMPTS) return failDefinitively(ctx, claim, `dead_letter:${reason}`);
  const delaySeconds = backoffSeconds(claim.attempts);
  try {
    await ctx.prisma.$transaction(async (tx) => {
      const written = await ctx.store.writeRetry(tx, claim, { lastError: reason, delaySeconds });
      if (written !== 1) throw new LeaseLostError();
      await tx.bitrixDealLink.update({ where: { caseId: claim.caseId }, data: { syncStatus: 'pending', lastError: reason, lastAttemptAt: new Date() } });
    });
    return true;
  } catch (e) {
    if (e instanceof LeaseLostError) return false; // recovery handles it: the evidence stays, so it can only be reconciled, never re-sent
    throw e;
  }
}

// ---- the two flows -------------------------------------------------------------------------------------------------

// What every Deal API call is made with. A Commercial call names its service, so the API checks that service's switch and not Private Charter's.
const isSpaServiceKey = (serviceKey) => isMvtSpaKey(serviceKey) || isTeleSpaKey(serviceKey);
const callOptions = (ctx, claim) => ({
  env: ctx.env,
  ...((isCommercialDealKey(claim.serviceKey) || isMortalDealKey(claim.serviceKey) || isHomecareDealKey(claim.serviceKey) || isGroundDealKey(claim.serviceKey) || isMarineDealKey(claim.serviceKey) || isSpaServiceKey(claim.serviceKey)) && { serviceKey: claim.serviceKey }),
  ...(isSpaServiceKey(claim.serviceKey) && claim.profile && { entityTypeId: claim.profile.entityTypeId, categoryId: claim.profile.categoryId }),
});

// The reference lookup. The test pipeline is searched with its defaults, the other profile with its own category and reference field. Private Charter
// searches EVERY category, so a Deal that was moved is still found.
async function lookupReference(ctx, claim, reference) {
  if (isSpaServiceKey(claim.serviceKey)) {
    const found = await ctx.spaApi.findSpaItemsByTitle(reference, callOptions(ctx, claim));
    return { status: found.status, dealIds: found.itemIds || [], stageId: found.stageId || null, reason: found.reason };
  }
  const options = { ...callOptions(ctx, claim), ...(claim.profile.name !== PROFILE_TEST && { profile: claim.profile }), ...(claim.serviceKey === PRIVATE_CHARTER_KEY && { anyCategory: true }) };
  return ctx.api.findDealsByReference(reference, options);
}

// SAFEGUARD for a guarded Commercial E2E record (commercial-e2e-identity.js): a Deal is created only when the lookup of the reference clearly answers
// "none". A match, several matches, or an unreadable, failed or timed-out lookup refuses. null when creation may go on, otherwise the reason.
async function preCreateProblem(ctx, claim, caseRecord) {
  let found = null;
  try {
    found = await ctx.api.findDealsByReference(caseRecord.referenceNumber, { ...callOptions(ctx, claim), profile: claim.profile });
  } catch { /* a lookup that threw proves nothing */ }
  const status = found && found.status;
  if (status === 'none') return null;
  return status === 'single' || status === 'multiple' ? 'e2e_precheck:reference_exists' : 'e2e_precheck:lookup_not_conclusive';
}

// PRIVATE CHARTER, before any call evidence: crm.deal.add is sent only when the lookup of the reference clearly answers "none".
//   a Deal with this reference  -> failed; a person adopts it (identity verified) or requeues once Bitrix24 is corrected.
//   no clear answer             -> the event stays pending and is looked up again later; after MAX_DELIVERY_ATTEMPTS it fails (requeue).
// null when creation may go on, otherwise { done } with what was recorded.
async function privateCharterPreCreate(ctx, claim, caseRecord) {
  return referencePreCreate(ctx, claim, caseRecord, (reason) => failDefinitively(ctx, claim, reason));
}

// The common rule: crm.deal.add is sent only when the lookup of the reference clearly answers "none". `onExists` records what happens when a Deal with the
// reference is found (one or several). An unclear answer retries later (and fails after MAX_DELIVERY_ATTEMPTS, recorded as `exhaustedReason`).
async function referencePreCreate(ctx, claim, caseRecord, onExists, exhaustedReason = 'precheck:lookup_not_conclusive') {
  let found = null;
  try {
    found = await lookupReference(ctx, claim, caseRecord.referenceNumber);
  } catch { /* a lookup that threw proves nothing */ }
  const status = found && found.status;
  if (status === 'none') return null;
  if (status === 'single' || status === 'multiple') return { done: await onExists(PRECHECK_REFERENCE_EXISTS) };
  // A lookup our own gateway refused says nothing about the portal, so it never counts toward the limit.
  if (!(found && found.reason === 'gate_closed') && claim.attempts >= MAX_DELIVERY_ATTEMPTS) {
    return { done: await failDefinitively(ctx, claim, exhaustedReason) };
  }
  const reason = 'retry:precheck:lookup_not_conclusive';
  return { done: await safeRecord(ctx, claim, { status: 'pending', lastError: reason, delaySeconds: backoffSeconds(claim.attempts), link: { syncStatus: 'pending', lastError: reason } }) };
}

// HUMAN MORTAL REMAINS, before any call evidence: the HMR category (and only it) is searched for the exact Case reference. Only "none" lets creation go on.
// A Deal that already has the reference (one or several) is NEVER adopted here, however well it matches: automatic creation stops and the event goes to manual
// review (manual_review_required:precheck:reference_exists; HumanCare never edits or deletes the Deal). An unclear answer retries later, safely.
// null when creation may go on, otherwise { done } with what was recorded.
function hmrPreCreate(ctx, claim, caseRecord) {
  // Exhausted retries are a dead letter (deal-failure-alerts.js classifies "dead_letter:" as such); Private Charter keeps its own reason.
  return referencePreCreate(ctx, claim, caseRecord, (reason) => manualReview(ctx, claim, reason), 'dead_letter:precheck_lookup_not_conclusive');
}

// HUMAN MORTAL REMAINS: is `deal` (as crm.deal.get returns it) this Case's own HMR Deal? Category 16, the Deal ID asked for, the exact Case reference, and exactly
// the configured Required Service option (the same rules as the document sharing). null or a short code.
const hmrIdentityProblem = (ctx, claim, caseRecord, dealId, deal) => dealProblem(claim.profile, deal, dealId, caseRecord.referenceNumber) || serviceValueProblem(MORTAL_SERVICE_KEY, deal, ctx.env);

// HHC: category, exact Case reference and the one verified Required Service option must all match.
function homecareIdentityProblem(ctx, claim, caseRecord, dealId, deal) {
  const identity = dealProblem(claim.profile, deal, dealId, caseRecord.referenceNumber);
  if (identity) return identity;
  const values = [].concat(deal && deal[FIELD.REQUIRED_SERVICE] != null ? deal[FIELD.REQUIRED_SERVICE] : []).map(String);
  return values.length === 1 && values[0] === String(REQUIRED_SERVICE_HHC) ? null : 'required_service_mismatch';
}

function homecarePreCreate(ctx, claim, caseRecord) {
  return referencePreCreate(ctx, claim, caseRecord, (reason) => manualReview(ctx, claim, reason), 'dead_letter:precheck_lookup_not_conclusive');
}

function groundIdentityProblem(ctx, claim, caseRecord, dealId, deal) {
  const identity = dealProblem(claim.profile, deal, dealId, caseRecord.referenceNumber);
  if (identity) return identity;
  const values = [].concat(deal && deal[FIELD.REQUIRED_SERVICE] != null ? deal[FIELD.REQUIRED_SERVICE] : []).map(String);
  return values.length === 1 && values[0] === String(GA_REQUIRED_SERVICE_OPTION) ? null : 'required_service_mismatch';
}

function groundPreCreate(ctx, claim, caseRecord) {
  return referencePreCreate(ctx, claim, caseRecord, (reason) => manualReview(ctx, claim, reason), 'dead_letter:precheck_lookup_not_conclusive');
}

function mvtPreCreate(ctx, claim, caseRecord) {
  return referencePreCreate(ctx, claim, caseRecord, (reason) => manualReview(ctx, claim, reason), 'dead_letter:precheck_lookup_not_conclusive');
}

// Marine Medical Safety (Deal Category 42): category, Deal ID, exact Case reference (TITLE), and MMS Service Code (8200).
function marineIdentityProblem(ctx, claim, caseRecord, dealId, deal) {
  const identity = dealProblem(claim.profile, deal, dealId, caseRecord.referenceNumber);
  if (identity) return identity;
  const raw = deal && deal[MARINE_FIELD.SERVICE_CODE];
  const values = raw == null || raw === '' ? [] : (Array.isArray(raw) ? raw : [raw]).map((v) => String(v).trim()).filter(Boolean);
  return values.length === 1 && values[0] === String(MARINE_OPTIONS.SERVICE_CODE.mms) ? null : 'service_code_mismatch';
}

// Post-creation readback for Marine Deal Category 42: Bitrix24 can return a Deal ID while silently
// dropping individual custom fields (e.g., if not assigned or writable on Category 42). Checking the
// required patient fields only on newly created Deals ensures a Deal missing Patient Name or Patient
// Age is flagged for manual review with its Deal ID recorded, rather than marked synced or retried.
function marineCreatedFieldProblem(fields, deal) {
  if (!deal || typeof deal !== 'object' || Array.isArray(deal)) return 'deal_missing';
  if (fields && fields[MARINE_FIELD.PATIENT_NAME] !== undefined) {
    const rawName = deal[MARINE_FIELD.PATIENT_NAME];
    if (typeof rawName !== 'string' || rawName.trim() === '') return 'patient_name_not_persisted';
  }
  if (fields && fields[MARINE_FIELD.PATIENT_AGE] !== undefined) {
    const rawAge = deal[MARINE_FIELD.PATIENT_AGE];
    const validNumber = typeof rawAge === 'number' && Number.isInteger(rawAge) && rawAge >= 0 && rawAge <= 129;
    const validString = typeof rawAge === 'string' && /^(0|[1-9]\d{0,2})$/.test(rawAge.trim()) && Number(rawAge.trim()) <= 129;
    if (!validNumber && !validString) return 'patient_age_not_persisted';
  }
  return null;
}

// Before creating a Marine Deal, look up Category 42 by reference. If a single verified Marine Deal already exists,
// adopt/link it safely instead of creating a duplicate; multiple or unverified matches go to manual review.
const ALLOWED_PRECHECK_STATUSES = new Set(['uncertain', 'missing', 'error']);
const ALLOWED_PRECHECK_REASONS = new Set([
  'gate_closed', 'profile_invalid', 'reference_invalid', 'lookup_failed', 'unexpected_shape',
  'truncated', 'total_invalid', 'total_inconsistent', 'filter_not_honoured',
  'switch_off', 'webhook_not_configured', 'host_not_allowed', 'timeout', 'not_sent',
  'network_error', 'server_error', 'bitrix_error', 'http_error', 'unreadable_response', 'no_result',
]);

const MARINE_PRECHECK_BACKOFF = Object.freeze({ baseSeconds: 15, factor: 2, maxSeconds: 120, jitter: 0.2 });
const marinePrecheckBackoffSeconds = (attempt) => backoffSeconds(attempt, MARINE_PRECHECK_BACKOFF);

async function marinePreCreate(ctx, claim, caseRecord) {
  let found = null;
  let lookupThrew = false;
  try {
    found = await lookupReference(ctx, claim, caseRecord.referenceNumber);
  } catch {
    lookupThrew = true; /* a lookup that threw proves nothing */
  }
  const status = found && found.status;
  if (status === 'none') return null;
  if (status === 'single') {
    const dealId = found.dealIds && found.dealIds[0];
    let read = null;
    try { read = await ctx.api.getDeal(dealId, callOptions(ctx, claim)); } catch { /* handled below */ }
    if (!read || read.status !== 'ok') {
      const reason = 'retry:precheck:existing_deal_unreadable';
      return { done: await safeRecord(ctx, claim, { status: 'pending', lastError: reason, delaySeconds: marinePrecheckBackoffSeconds(claim.attempts), link: { syncStatus: 'pending', lastError: reason } }) };
    }
    const problem = marineIdentityProblem(ctx, claim, caseRecord, dealId, read.deal);
    if (problem) return { done: await manualReview(ctx, claim, `precheck:${problem}`) };
    return { done: await complete(ctx, claim, caseRecord, dealId, read.deal.STAGE_ID || claim.profile.newStageId, true) };
  }
  if (status === 'multiple') return { done: await manualReview(ctx, claim, PRECHECK_REFERENCE_EXISTS) };
  const logStatus = lookupThrew
    ? 'error'
    : (status == null ? 'missing' : (ALLOWED_PRECHECK_STATUSES.has(status) ? status : 'other'));
  const rawReason = found && found.reason;
  const logReason = lookupThrew
    ? 'lookup_threw'
    : (typeof rawReason === 'string' && ALLOWED_PRECHECK_REASONS.has(rawReason) ? rawReason : 'other');
  ctx.log.warn(`[deal-worker] event ${claim.id}: Marine precheck inconclusive (status=${logStatus}, reason=${logReason}).`);
  if (!(found && found.reason === 'gate_closed') && claim.attempts >= MAX_DELIVERY_ATTEMPTS) {
    return { done: await failDefinitively(ctx, claim, 'dead_letter:precheck_lookup_not_conclusive') };
  }
  const reason = 'retry:precheck:lookup_not_conclusive';
  return { done: await safeRecord(ctx, claim, { status: 'pending', lastError: reason, delaySeconds: marinePrecheckBackoffSeconds(claim.attempts), link: { syncStatus: 'pending', lastError: reason } }) };
}

async function revalidateLiveTargetBeforeCall(ctx, claim, initialCase, initialRequest) {
  const freshCase = await ctx.prisma.case.findUnique({
    where: { id: claim.caseId },
    include: { serviceRequest: true, bitrixDealLink: true },
  });
  const freshRequest = freshCase && freshCase.serviceRequest;
  const eligibility = commercialDealEligibilityProblem(freshCase, freshRequest, { allowClosed: false });
  if (eligibility) {
    ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (${eligibility}).`);
    return { action: 'abort' };
  }
  if (
    freshCase.serviceRequestId !== initialCase.serviceRequestId
    || freshCase.referenceNumber !== initialCase.referenceNumber
    || freshRequest.id !== initialRequest.id
    || freshRequest.userId !== initialRequest.userId
    || freshRequest.serviceKey !== claim.serviceKey
    || freshRequest.serviceKey !== initialRequest.serviceKey
    || typeof freshRequest.patientName !== 'string'
    || typeof initialRequest.patientName !== 'string'
    || freshRequest.patientName.trim() !== initialRequest.patientName.trim()
  ) {
    ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (live_target_changed).`);
    return { action: 'abort' };
  }
  if (!isLiveTarget(freshRequest, ctx.env) || e2eRecordProblem(freshRequest, ctx.env)) {
    ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (live_target_not_allowed).`);
    return { action: 'abort' };
  }
  const freshLink = freshCase.bitrixDealLink;
  if (!freshLink) return { action: 'fail', reason: 'deal_link_missing' };
  const linkProblem = linkProfileProblem(freshLink, claim.profile);
  if (linkProblem) {
    ctx.log.error(`[deal-worker] event ${claim.id}: not sent (${linkProblem}).`);
    return { action: 'abort' };
  }
  if (freshLink.bitrixDealId) return { action: 'complete_existing', caseRecord: freshCase, link: freshLink };
  let fields;
  try {
    fields = dealServiceFor(claim.serviceKey).buildFields(claim.profile, freshCase, freshRequest);
  } catch (err) {
    if (err instanceof DealMappingError) return { action: 'fail', reason: `mapping:${err.code}` };
    throw err;
  }
  return { action: 'send', caseRecord: freshCase, fields };
}

async function createFlow(ctx, claim, caseRecord) {
  const request = caseRecord.serviceRequest;
  const liveTarget = isCommercialDealKey(claim.serviceKey) && isLiveTarget(request, ctx.env);
  // Production-data Commercial creation is fail-closed until its explicit UTC activation cutoff is configured.
  // This is inside createFlow only: ambiguous events continue through reconcileFlow (lookup/adoption only).
  if (cutoffConfig(claim.serviceKey) && isProductionDataEnvironment(ctx.env)) {
    const cutoffRefusal = cutoffProblem(request, ctx.env);
    if (cutoffRefusal) {
      ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (${cutoffRefusal}).`);
      return false;
    }
  }
  // Outside explicitly configured production only E2E-TEST records (or an allowlisted live Stretcher target) may become a Commercial Deal (the portal is shared). Nothing is sent or written.
  if (isCommercialDealKey(claim.serviceKey) && testMarkerProblem(request.patientName, ctx.env) && !liveTarget) {
    ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (test_marker_required).`);
    return false;
  }
  const guarded = isGuardedRecord(request, ctx.env);
  const runProblem = guarded ? await e2eRunProblem(ctx.prisma, request, ctx.env) : null;
  if (runProblem) {
    ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (${runProblem}).`);
    return false;
  }
  // Human Mortal Remains: outside configured production only an E2E-TEST record may become a Deal (the portal is shared). Nothing is sent or written. This is the
  // environment's data marker only: HMR has no Private Charter run binding and no Commercial identity or cutoff rule.
  if (isMortalDealKey(claim.serviceKey) && testMarkerProblem(request.patientName, ctx.env)) {
    ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (test_marker_required).`);
    return false;
  }
  if (isHomecareDealKey(claim.serviceKey) && testMarkerProblem(request.patientName, ctx.env)) {
    ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (test_marker_required).`);
    return false;
  }
  if (isGroundDealKey(claim.serviceKey) && testMarkerProblem(request.patientName, ctx.env)) {
    ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (test_marker_required).`);
    return false;
  }
  if (isMarineDealKey(claim.serviceKey) && testMarkerProblem(request.patientName, ctx.env)) {
    ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (test_marker_required).`);
    return false;
  }
  let fields;
  try {
    fields = dealServiceFor(claim.serviceKey).buildFields(claim.profile, caseRecord, request, { env: ctx.env });
  } catch (err) {
    if (err instanceof DealMappingError) return failDefinitively(ctx, claim, `mapping:${err.code}`);
    throw err;
  }

  let run = null;
  if (claim.serviceKey === PRIVATE_CHARTER_KEY) {
    run = await requireRunBinding(ctx.prisma, request, ctx.env);
    if (run.status === 'invalid') return failDefinitively(ctx, claim, `run_binding:${run.code}`);
    fields = { ...fields, ...runDealFields(run) };
    const refused = await privateCharterPreCreate(ctx, claim, caseRecord);
    if (refused) return refused.done;
  }

  // Human Mortal Remains: no Deal with this reference may exist in Category 16 (before any call evidence, so a refusal means crm.deal.add was never sent).
  if (isMortalDealKey(claim.serviceKey)) {
    const refused = await hmrPreCreate(ctx, claim, caseRecord);
    if (refused) return refused.done;
  }
  if (isHomecareDealKey(claim.serviceKey)) {
    const refused = await homecarePreCreate(ctx, claim, caseRecord);
    if (refused) return refused.done;
  }
  if (isGroundDealKey(claim.serviceKey)) {
    const refused = await groundPreCreate(ctx, claim, caseRecord);
    if (refused) return refused.done;
  }
  if (isSpaServiceKey(claim.serviceKey)) {
    const refused = await mvtPreCreate(ctx, claim, caseRecord);
    if (refused) return refused.done;
  }
  if (isMarineDealKey(claim.serviceKey)) {
    const refused = await marinePreCreate(ctx, claim, caseRecord);
    if (refused) return refused.done;
  }

  // Before any call evidence: a refusal here means crm.deal.add was never sent.
  if (guarded) {
    const refused = await preCreateProblem(ctx, claim, caseRecord);
    if (refused) return failDefinitively(ctx, claim, refused);
  }

  let activeCase = caseRecord;
  if (liveTarget) {
    const fresh = await revalidateLiveTargetBeforeCall(ctx, claim, caseRecord, request);
    if (fresh.action === 'abort') return false;
    if (fresh.action === 'fail') return failDefinitively(ctx, claim, fresh.reason);
    if (fresh.action === 'complete_existing') {
      return complete(ctx, claim, fresh.caseRecord, fresh.link.bitrixDealId, fresh.link.stageId, true);
    }
    activeCase = fresh.caseRecord;
    fields = fresh.fields;
  }

  // Evidence first, committed BEFORE the call. If the lease cannot cover the call, no call is made.
  const started = await ctx.store.markExternalCallStarted(ctx.prisma, claim, MIN_LEASE_LEFT_BEFORE_CALL_SECONDS);
  if (!started) {
    ctx.log.warn(`[deal-worker] event ${claim.id}: lease too short or lost before the call; no call made.`);
    return false;
  }

  let created;
  try {
    if (isSpaServiceKey(claim.serviceKey)) {
      const spaCreated = await ctx.spaApi.createSpaItem(fields, callOptions(ctx, claim));
      created = { dealId: spaCreated.itemId };
    } else {
      created = await ctx.api.createDeal(fields, callOptions(ctx, claim));
    }
  } catch (err) {
    const kind = classifyCallError(err); // the gateway has already told the breaker, once, at the API layer
    // The portal refused to execute the call (rate limit, credential) or could not be reached before sending: nothing was created, retry later.
    if (kind === 'blocking' || kind === 'unsent' || kind === 'deferred') return retryLater(ctx, claim, kind, err);
    if ((err instanceof bitrixDealApi.BitrixDealCallError || err instanceof bitrixSpaApi.BitrixSpaCallError) && err.outcome === 'definitive') return failDefinitively(ctx, claim, err.message);
    // Anything else (timeout, lost connection, 5xx, unusable answer, unexpected error): the Deal may exist.
    const code = (err instanceof bitrixDealApi.BitrixDealCallError || err instanceof bitrixSpaApi.BitrixSpaCallError) ? err.message : 'unexpected_error_during_call';
    return markAmbiguous(ctx, claim, code, RECONCILE_FIRST_DELAY_SECONDS);
  }
  if (claim.serviceKey === PRIVATE_CHARTER_KEY) {
    const problem = await readBackProblem(ctx, claim, { caseRecord: activeCase, dealId: created.dealId, fields, run });
    if (problem) return createdForReview(ctx, claim, activeCase, created.dealId, problem);
  }
  if (isMortalDealKey(claim.serviceKey)) {
    // Human Mortal Remains: the new Deal is read back and must be this Case's own HMR Deal BEFORE it is linked or the event completed. Nothing is linked on a doubt:
    // unreadable -> the event stays 'ambiguous' (call evidence is already recorded, so it is only ever looked up by reference, verified and adopted, never created again);
    // a different Deal -> a person decides, and the Deal ID is kept in the event text (not on the link, so no document is ever attached to it).
    let read = null;
    try { read = await ctx.api.getDeal(created.dealId, callOptions(ctx, claim)); } catch { /* handled as unreadable */ }
    if (!read || read.status !== 'ok') return markAmbiguous(ctx, claim, 'reconciling:created_deal_unreadable', RECONCILE_INTERVAL_SECONDS);
    const problem = hmrIdentityProblem(ctx, claim, activeCase, created.dealId, read.deal);
    if (problem) {
      ctx.log.error(`[deal-worker] event ${claim.id} (case ${claim.caseId}): Deal ${created.dealId} was created but is not this Case's HMR Deal (${problem}); not linked.`);
      return manualReview(ctx, claim, `created_deal_unverified:${problem}:deal_${created.dealId}`);
    }
  }
  if (isHomecareDealKey(claim.serviceKey)) {
    let read = null;
    try { read = await ctx.api.getDeal(created.dealId, callOptions(ctx, claim)); } catch { /* handled as unreadable */ }
    if (!read || read.status !== 'ok') return markAmbiguous(ctx, claim, 'reconciling:created_deal_unreadable', RECONCILE_INTERVAL_SECONDS);
    const problem = homecareIdentityProblem(ctx, claim, activeCase, created.dealId, read.deal);
    if (problem) {
      ctx.log.error(`[deal-worker] event ${claim.id} (case ${claim.caseId}): Deal ${created.dealId} was created but is not this Case's HHC Deal (${problem}); not linked.`);
      return manualReview(ctx, claim, `created_deal_unverified:${problem}:deal_${created.dealId}`);
    }
  }
  if (isGroundDealKey(claim.serviceKey)) {
    let read = null;
    try { read = await ctx.api.getDeal(created.dealId, callOptions(ctx, claim)); } catch { /* handled as unreadable */ }
    if (!read || read.status !== 'ok') return markAmbiguous(ctx, claim, 'reconciling:created_deal_unreadable', RECONCILE_INTERVAL_SECONDS);
    const problem = groundIdentityProblem(ctx, claim, activeCase, created.dealId, read.deal);
    if (problem) {
      ctx.log.error(`[deal-worker] event ${claim.id} (case ${claim.caseId}): Deal ${created.dealId} was created but is not this Case's GA Deal (${problem}); not linked.`);
      return manualReview(ctx, claim, `created_deal_unverified:${problem}:deal_${created.dealId}`);
    }
  }
  if (isMarineDealKey(claim.serviceKey)) {
    let read = null;
    try { read = await ctx.api.getDeal(created.dealId, callOptions(ctx, claim)); } catch { /* handled as unreadable */ }
    if (!read || read.status !== 'ok') return markAmbiguous(ctx, claim, 'reconciling:created_deal_unreadable', RECONCILE_INTERVAL_SECONDS);
    const problem = marineIdentityProblem(ctx, claim, activeCase, created.dealId, read.deal);
    if (problem) {
      ctx.log.error(`[deal-worker] event ${claim.id} (case ${claim.caseId}): Deal ${created.dealId} was created but is not this Case's Marine Deal (${problem}); not linked.`);
      return manualReview(ctx, claim, `created_deal_unverified:${problem}:deal_${created.dealId}`);
    }
    const fieldProblem = marineCreatedFieldProblem(fields, read.deal);
    if (fieldProblem) return createdForReview(ctx, claim, activeCase, created.dealId, fieldProblem);
  }
  return complete(ctx, claim, activeCase, created.dealId, claim.profile.newStageId, false);
}

// PRIVATE CHARTER, after crm.deal.add: the new Deal is read back and judged like any other, and it must hold the Required Service that was sent.
// null or a short code. Never throws: the Deal exists, so its ID must be recorded whatever happens here.
async function readBackProblem(ctx, claim, { caseRecord, dealId, fields, run }) {
  try {
    const read = await ctx.api.getDeal(dealId, callOptions(ctx, claim));
    if (!read || read.status !== 'ok') return read && read.status === 'not_found' ? 'deal_not_found' : 'deal_unreadable';
    const problem = privateCharterDealProblem({ profile: claim.profile, caseRecord, dealId, deal: read.deal, run });
    if (problem) return problem;
    const held = [].concat(read.deal[FIELD.REQUIRED_SERVICE] ?? []).map(String);
    return [].concat(fields[FIELD.REQUIRED_SERVICE] ?? []).some((value) => !held.includes(String(value))) ? 'service_value_missing' : null;
  } catch {
    return 'deal_unreadable';
  }
}

// The created Deal's ID stays on the link and the event goes to a person (adopt_deal, deal-recovery.service.js). With the ID recorded, no path creates another.
async function createdForReview(ctx, claim, caseRecord, dealId, problem) {
  const text = `${ctx.store.MANUAL_REVIEW_PREFIX}:${READBACK_REVIEW}:${problem}`;
  const { link, audit } = completion(claim, caseRecord, dealId, claim.profile.newStageId, false);
  ctx.log.error(`[deal-worker] event ${claim.id} (case ${claim.caseId}): Deal ${dealId} was created but not verified (${problem}).`);
  try {
    return await safeRecord(ctx, claim, {
      status: 'ambiguous', lastError: text, delaySeconds: RECONCILE_INTERVAL_SECONDS,
      link: { ...link, syncStatus: 'error', lastError: text }, audit: { ...audit, reasonCode: 'deal_created_unverified' },
    });
  } catch (err) {
    if (err && err.code === 'P2002') return manualReview(ctx, claim, 'deal_id_already_linked');
    throw err;
  }
}

async function reconcileFlow(ctx, claim, caseRecord) {
  const found = await lookupReference(ctx, claim, caseRecord.referenceNumber);
  claim.lookupFailed = !['single', 'multiple', 'none'].includes(found.status);
  if (found.status === 'single') {
    // A matching reference never authorizes adopting a Deal for a guarded record: it is read back and verified first.
    const request = caseRecord.serviceRequest;
    // Configured production, a real patient: the other direction of the same collision. A development E2E Deal with this reference is never adopted.
    if (needsAdoptionCheck(request, ctx.env)) {
      const dealId = found.dealIds[0];
      let read = null;
      try { read = await ctx.api.getDeal(dealId, callOptions(ctx, claim)); } catch { /* handled as unreadable */ }
      const problem = !read || read.status !== 'ok' ? 'deal_unreadable' : adoptionProblem(read.deal, dealId);
      if (problem === 'deal_unreadable') {
        const over = claim.secondsSinceCall == null || claim.secondsSinceCall >= RECONCILIATION_WINDOW_SECONDS;
        return over ? manualReview(ctx, claim, 'deal_unreadable_after_waiting_period') : markAmbiguous(ctx, claim, 'reconciling:deal_unreadable', RECONCILE_INTERVAL_SECONDS);
      }
      if (problem) return manualReview(ctx, claim, problem);
    }
    // Private Charter: the Deal is read back and its identity verified. The reference alone never authorizes adopting it.
    if (claim.serviceKey === PRIVATE_CHARTER_KEY) {
      const dealId = found.dealIds[0];
      const run = await readRunBinding(ctx.prisma, request, ctx.env);
      let read = null;
      if (run.status !== 'invalid') {
        try { read = await ctx.api.getDeal(dealId, callOptions(ctx, claim)); } catch { /* handled as unreadable */ }
      }
      if (!read || read.status !== 'ok') {
        const code = run.status === 'invalid' ? run.code : 'deal_unreadable';
        const over = claim.secondsSinceCall == null || claim.secondsSinceCall >= RECONCILIATION_WINDOW_SECONDS;
        return over ? manualReview(ctx, claim, `${code}_after_waiting_period`) : markAmbiguous(ctx, claim, `reconciling:${code}`, RECONCILE_INTERVAL_SECONDS);
      }
      const problem = privateCharterDealProblem({ profile: claim.profile, caseRecord, dealId, deal: read.deal, run });
      if (problem) return manualReview(ctx, claim, `identity:${problem}`);
    }
    // Human Mortal Remains: the same rule. The reference alone never authorizes adopting a Deal; it is read back and must be this Case's own HMR Deal.
    // Unreadable: look again within the waiting period, then a person decides. Nothing is adopted, edited or deleted.
    if (isMortalDealKey(claim.serviceKey)) {
      const dealId = found.dealIds[0];
      let read = null;
      try { read = await ctx.api.getDeal(dealId, callOptions(ctx, claim)); } catch { /* handled as unreadable */ }
      if (!read || read.status !== 'ok') {
        const over = claim.secondsSinceCall == null || claim.secondsSinceCall >= RECONCILIATION_WINDOW_SECONDS;
        return over ? manualReview(ctx, claim, 'deal_unreadable_after_waiting_period') : markAmbiguous(ctx, claim, 'reconciling:deal_unreadable', RECONCILE_INTERVAL_SECONDS);
      }
      const problem = hmrIdentityProblem(ctx, claim, caseRecord, dealId, read.deal);
      if (problem) return manualReview(ctx, claim, `identity:${problem}`);
    }
    if (isHomecareDealKey(claim.serviceKey)) {
      const dealId = found.dealIds[0];
      let read = null;
      try { read = await ctx.api.getDeal(dealId, callOptions(ctx, claim)); } catch { /* handled as unreadable */ }
      if (!read || read.status !== 'ok') {
        const over = claim.secondsSinceCall == null || claim.secondsSinceCall >= RECONCILIATION_WINDOW_SECONDS;
        return over ? manualReview(ctx, claim, 'deal_unreadable_after_waiting_period') : markAmbiguous(ctx, claim, 'reconciling:deal_unreadable', RECONCILE_INTERVAL_SECONDS);
      }
      const problem = homecareIdentityProblem(ctx, claim, caseRecord, dealId, read.deal);
      if (problem) return manualReview(ctx, claim, `identity:${problem}`);
    }
    if (isGroundDealKey(claim.serviceKey)) {
      const dealId = found.dealIds[0];
      let read = null;
      try { read = await ctx.api.getDeal(dealId, callOptions(ctx, claim)); } catch { /* handled as unreadable */ }
      if (!read || read.status !== 'ok') {
        const over = claim.secondsSinceCall == null || claim.secondsSinceCall >= RECONCILIATION_WINDOW_SECONDS;
        return over ? manualReview(ctx, claim, 'deal_unreadable_after_waiting_period') : markAmbiguous(ctx, claim, 'reconciling:deal_unreadable', RECONCILE_INTERVAL_SECONDS);
      }
      const problem = groundIdentityProblem(ctx, claim, caseRecord, dealId, read.deal);
      if (problem) return manualReview(ctx, claim, `identity:${problem}`);
    }
    if (isMarineDealKey(claim.serviceKey)) {
      const dealId = found.dealIds[0];
      let read = null;
      try { read = await ctx.api.getDeal(dealId, callOptions(ctx, claim)); } catch { /* handled as unreadable */ }
      if (!read || read.status !== 'ok') {
        const over = claim.secondsSinceCall == null || claim.secondsSinceCall >= RECONCILIATION_WINDOW_SECONDS;
        return over ? manualReview(ctx, claim, 'deal_unreadable_after_waiting_period') : markAmbiguous(ctx, claim, 'reconciling:deal_unreadable', RECONCILE_INTERVAL_SECONDS);
      }
      const problem = marineIdentityProblem(ctx, claim, caseRecord, dealId, read.deal);
      if (problem) return manualReview(ctx, claim, `identity:${problem}`);
    }
    if (isGuardedRecord(request, ctx.env)) {
      // Without this run's identity nothing is read or adopted and the event is left as it is.
      const runProblem = await e2eRunProblem(ctx.prisma, request, ctx.env);
      if (runProblem) {
        ctx.log.warn(`[deal-worker] event ${claim.id}: not adopted (${runProblem}).`);
        return false;
      }
      const dealId = found.dealIds[0];
      let read = null;
      try { read = await ctx.api.getDeal(dealId, callOptions(ctx, claim)); } catch { /* handled as unreadable */ }
      if (!read || read.status !== 'ok') {
        const over = claim.secondsSinceCall == null || claim.secondsSinceCall >= RECONCILIATION_WINDOW_SECONDS;
        return over ? manualReview(ctx, claim, 'e2e_deal_unreadable_after_waiting_period') : markAmbiguous(ctx, claim, 'reconciling:e2e_deal_unreadable', RECONCILE_INTERVAL_SECONDS);
      }
      const problem = e2eDealProblem({ request, reference: caseRecord.referenceNumber, dealId, deal: read.deal, env: ctx.env });
      if (problem) return manualReview(ctx, claim, problem);
    }
    return complete(ctx, claim, caseRecord, found.dealIds[0], found.stageId, true);
  }
  if (found.status === 'multiple') return manualReview(ctx, claim, 'multiple_matching_deals');

  const waited = claim.secondsSinceCall;
  const windowOver = waited == null || waited >= RECONCILIATION_WINDOW_SECONDS;
  const why = found.status === 'none' ? 'no_match' : `lookup_uncertain:${found.reason || 'unknown'}`;
  if (windowOver) return manualReview(ctx, claim, `${why}_after_waiting_period`);
  // One empty or uncertain answer proves nothing: look again later, and never create another Deal.
  return markAmbiguous(ctx, claim, `reconciling:${why}`, RECONCILE_INTERVAL_SECONDS);
}

// The pipeline this worker sends to is the one named by BITRIX_DEAL_PROFILE (no default), and an event may only be sent through the
// profile it was queued for (and a Case's link only through the profile it belongs to). On any mismatch nothing is sent and the event
// is left untouched (its lease runs out and it returns to its state). The profile then drives the category, the stage, the field
// mapping and the reference lookup of every flow below.
function profileGate(ctx, claim) {
  // HMR, HHC, GA, MVT and Tele run on their own fixed profiles, whatever BITRIX_DEAL_PROFILE says; every other service on the configured one, as before.
  const active = (isMortalDealKey(claim.serviceKey) || isHomecareDealKey(claim.serviceKey) || isGroundDealKey(claim.serviceKey) || isMarineDealKey(claim.serviceKey) || isSpaServiceKey(claim.serviceKey)) ? pipelineProfileFor(dealServiceFor(claim.serviceKey), ctx.env) : resolveProfile(ctx.env);
  const problem = eventProfileProblem(claim.payload, active);
  if (problem) return { problem };
  // A Deal is never created or searched for without the profile's Case reference field (no fallback to the title).
  if (!referenceFieldOf(active)) return { problem: 'reference_field_not_configured' };
  return { active };
}

async function processClaim(ctx, claim) {
  if (!claim.serviceKey) claim.serviceKey = PRIVATE_CHARTER_KEY; // a claim that names no service is a Private Charter claim, as before
  const gate = profileGate(ctx, claim);
  if (gate.problem) {
    ctx.log.error(`[deal-worker] event ${claim.id}: not sent (${gate.problem}).`);
    return false;
  }
  claim.profile = gate.active;
  const caseRecord = await ctx.prisma.case.findUnique({
    where: { id: claim.caseId },
    include: { serviceRequest: true, bitrixDealLink: true },
  });
  // Defence in depth: the candidate query already excludes these, and the checks are repeated on the loaded rows.
  const commercial = isCommercialDealKey(claim.serviceKey);
  if (commercial) {
    // A Case that stopped being eligible after it was selected (closed, marked as a test, another service) is not a failure: nothing is sent or
    // written, and the event goes back to its state when the lease runs out. An ambiguous event is only ever looked up, never sent again, so a
    // closed Case or request does not stop it: a Deal that may already exist must still be found.
    const problem = commercialDealEligibilityProblem(caseRecord, caseRecord && caseRecord.serviceRequest, { allowClosed: claim.fromStatus === 'ambiguous' })
      || (caseRecord.serviceRequest.serviceKey !== claim.serviceKey ? 'service_mismatch' : null);
    if (problem) {
      ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (${problem}).`);
      return false;
    }
  } else if (isMortalDealKey(claim.serviceKey)) {
    // HMR: no review status, no Private Charter approval. The same "not eligible any more is not a failure" rule as Commercial: nothing is sent or written.
    const problem = mortalDealEligibilityProblem(caseRecord, caseRecord && caseRecord.serviceRequest, { allowClosed: claim.fromStatus === 'ambiguous' })
      || (caseRecord.serviceRequest.serviceKey !== claim.serviceKey ? 'service_mismatch' : null);
    if (problem) {
      ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (${problem}).`);
      return false;
    }
  } else if (isHomecareDealKey(claim.serviceKey)) {
    const problem = homecareDealEligibilityProblem(caseRecord, caseRecord && caseRecord.serviceRequest, { allowClosed: claim.fromStatus === 'ambiguous' })
      || (caseRecord.serviceRequest.serviceKey !== claim.serviceKey ? 'service_mismatch' : null);
    if (problem) {
      ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (${problem}).`);
      return false;
    }
  } else if (isGroundDealKey(claim.serviceKey)) {
    const problem = groundDealEligibilityProblem(caseRecord, caseRecord && caseRecord.serviceRequest, { allowClosed: claim.fromStatus === 'ambiguous' })
      || (caseRecord.serviceRequest.serviceKey !== claim.serviceKey ? 'service_mismatch' : null);
    if (problem) {
      ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (${problem}).`);
      return false;
    }
  } else if (isMvtSpaKey(claim.serviceKey)) {
    const problem = mvtSpaEligibilityProblem(caseRecord, caseRecord && caseRecord.serviceRequest, { allowClosed: claim.fromStatus === 'ambiguous' })
      || (caseRecord.serviceRequest.serviceKey !== claim.serviceKey ? 'service_mismatch' : null);
    if (problem) {
      ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (${problem}).`);
      return false;
    }
  } else if (isTeleSpaKey(claim.serviceKey)) {
    const problem = teleSpaEligibilityProblem(caseRecord, caseRecord && caseRecord.serviceRequest, { allowClosed: claim.fromStatus === 'ambiguous' })
      || (caseRecord.serviceRequest.serviceKey !== claim.serviceKey ? 'service_mismatch' : null);
    if (problem) {
      ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (${problem}).`);
      return false;
    }
  } else if (isMarineDealKey(claim.serviceKey)) {
    const problem = marineDealEligibilityProblem(caseRecord, caseRecord && caseRecord.serviceRequest, { allowClosed: claim.fromStatus === 'ambiguous' })
      || (caseRecord.serviceRequest.serviceKey !== claim.serviceKey ? 'service_mismatch' : null);
    if (problem) {
      ctx.log.warn(`[deal-worker] event ${claim.id}: not sent (${problem}).`);
      return false;
    }
  } else {
    try {
      assertDealEligible(caseRecord, caseRecord && caseRecord.serviceRequest);
    } catch (err) {
      return failDefinitively(ctx, claim, `not_eligible: ${err.message}`);
    }
  }
  const link = caseRecord.bitrixDealLink;
  if (!link) return failDefinitively(ctx, claim, 'deal_link_missing');
  const linkProblem = linkProfileProblem(link, claim.profile);
  if (linkProblem) {
    ctx.log.error(`[deal-worker] event ${claim.id}: not sent (${linkProblem}).`);
    return false;
  }
  if (link.bitrixDealId) {
    // The Case already has its Deal: never create another; just finish the event.
    return complete(ctx, claim, caseRecord, link.bitrixDealId, link.stageId, true);
  }
  // A call may already have been started for this event (evidence set): never send crm.deal.add again.
  if (claim.fromStatus === 'pending' && claim.externalCallStartedAt == null) {
    // Defence in depth (the candidate query already offers only approved requests): a Deal is never CREATED for a
    // request that is not approved. Nothing is sent and nothing is written; the event is left as it is (its lease
    // runs out and it returns to pending), so it can still be sent once the request is approved.
    // Commercial requests have no review step, so there is no approval to wait for.
    if (!commercial && !isMortalDealKey(claim.serviceKey) && !isHomecareDealKey(claim.serviceKey) && !isGroundDealKey(claim.serviceKey) && !isMarineDealKey(claim.serviceKey) && !isSpaServiceKey(claim.serviceKey)) {
      try {
        assertDealCreationAllowed(caseRecord, caseRecord.serviceRequest);
      } catch (err) {
        ctx.log.warn(`[deal-worker] event ${claim.id}: the request is not approved; no Deal is created.`);
        return false;
      }
    }
    return createFlow(ctx, claim, caseRecord);
  }
  return reconcileFlow(ctx, claim, caseRecord);
}

// ---- one pass ------------------------------------------------------------------------------------------------------

// The services this pass serves, in order, each with the profile name its events must be stamped with. Private Charter keeps its own rule and the
// configured profile, exactly as before; a Commercial service is served only for the actual profile.
function servicesToServe(ctx) {
  const commercialService = (serviceKey) => ({ serviceKey, profileName: PROFILE_ACTUAL });
  // A scope that names a service: only a Commercial one, only with event ids, only while it is active. Anything else serves nothing.
  if (ctx.scope && ctx.scope.serviceKey !== undefined) {
    const { serviceKey, eventIds } = ctx.scope;
    if (eventIds && isMortalDealKey(serviceKey)) return dealServiceStatus(serviceKey, ctx.env).active ? [{ serviceKey, profileName: PROFILE_HMR }] : [];
    if (eventIds && isHomecareDealKey(serviceKey)) return dealServiceStatus(serviceKey, ctx.env).active ? [{ serviceKey, profileName: PROFILE_HHC }] : [];
    if (eventIds && isGroundDealKey(serviceKey)) return dealServiceStatus(serviceKey, ctx.env).active ? [{ serviceKey, profileName: PROFILE_GA }] : [];
    if (eventIds && isMvtSpaKey(serviceKey)) return dealServiceStatus(serviceKey, ctx.env).active ? [{ serviceKey, profileName: PROFILE_MVT }] : [];
    if (eventIds && isTeleSpaKey(serviceKey)) return dealServiceStatus(serviceKey, ctx.env).active ? [{ serviceKey, profileName: PROFILE_TELE }] : [];
    if (eventIds && isMarineDealKey(serviceKey)) return dealServiceStatus(serviceKey, ctx.env).active ? [{ serviceKey, profileName: PROFILE_MARINE }] : [];
    return eventIds && isCommercialDealKey(serviceKey) && dealServiceStatus(serviceKey, ctx.env).active ? [commercialService(serviceKey)] : [];
  }
  const services = [];
  if (isPrivateCharterDealWorkerActive(ctx.env)) services.push({ serviceKey: PRIVATE_CHARTER_KEY, profileName: activeProfileName(ctx.env) });
  if (!ctx.scope) {
    for (const serviceKey of Object.keys(COMMERCIAL_DEAL_FLAGS)) {
      if (dealServiceStatus(serviceKey, ctx.env).active) services.push(commercialService(serviceKey));
    }
    // Human Mortal Remains: served on its own, by its own switch, whatever the Private Charter and Commercial settings are.
    if (dealServiceStatus(MORTAL_SERVICE_KEY, ctx.env).active) services.push({ serviceKey: MORTAL_SERVICE_KEY, profileName: PROFILE_HMR });
    if (dealServiceStatus('homecare', ctx.env).active) services.push({ serviceKey: 'homecare', profileName: PROFILE_HHC });
    if (dealServiceStatus(GROUND_SERVICE_KEY, ctx.env).active) services.push({ serviceKey: GROUND_SERVICE_KEY, profileName: PROFILE_GA });
    if (dealServiceStatus(MVT_SERVICE_KEY, ctx.env).active) services.push({ serviceKey: MVT_SERVICE_KEY, profileName: PROFILE_MVT });
    if (dealServiceStatus(TELE_SERVICE_KEY, ctx.env).active) services.push({ serviceKey: TELE_SERVICE_KEY, profileName: PROFILE_TELE });
    if (dealServiceStatus(MARINE_SERVICE_KEY, ctx.env).active) services.push({ serviceKey: MARINE_SERVICE_KEY, profileName: PROFILE_MARINE });
  }
  return services;
}

// The batches of ONE service. Returns the gateway's reason when the whole pass must stop, otherwise null.
async function serveService(ctx, { serviceKey, profileName }, counters) {
  let lookupFailures = 0;
  for (const fromStatus of ['pending', 'ambiguous']) {
    const targets = !ctx.scope && serviceKey === LIVE_TARGET_SERVICE_KEY ? liveTargets(ctx.env) : undefined;
    const ids = await ctx.store.findCandidateIds(
      ctx.prisma, fromStatus, BATCH_SIZE, ctx.scope, profileName, serviceKey,
      isProductionDataEnvironment(ctx.env), expectedPatientName(ctx.env), targets, ctx.env,
    );
    for (const id of ids) {
      if ((isCommercialDealKey(serviceKey) || isMortalDealKey(serviceKey) || isHomecareDealKey(serviceKey) || isGroundDealKey(serviceKey) || isMarineDealKey(serviceKey) || isSpaServiceKey(serviceKey)) && fromStatus === 'ambiguous' && lookupFailures >= MAX_CONSECUTIVE_LOOKUP_FAILURES) {
        ctx.log.warn(`[deal-worker] ${serviceKey}: reconciliation stopped for this pass after ${lookupFailures} failed lookups in a row.`);
        break;
      }
      // The shared gateway is asked BEFORE anything is claimed: an open circuit means "wait for the next pass", and no delivery attempt is used up.
      const start = ctx.gateway.canStartPortal();
      if (!start.ok) return start.reason;
      let claim = null;
      try {
        claim = await ctx.store.claim(ctx.prisma, { id, fromStatus, workerId: ctx.workerId, leaseSeconds: LEASE_SECONDS });
        if (!claim) continue;
        claim.serviceKey = serviceKey;
        counters.claimed += 1;
        await processClaim(ctx, claim);
        if (claim.lookupFailed !== undefined) lookupFailures = claim.lookupFailed ? lookupFailures + 1 : 0;
      } catch (err) {
        if (fromStatus === 'ambiguous') lookupFailures += 1;
        // Unknown failure: leave the event as it is. If a call had started, lease expiry makes it 'ambiguous';
        // if not, it returns to 'pending'. Log the error name only (messages could carry data).
        ctx.log.error(`[deal-worker] event ${claim ? claim.id : id}: unexpected ${err && err.name ? err.name : 'error'}; left for lease recovery.`);
      }
    }
  }
  return null;
}

// One pass of the worker. Returns how many events it claimed. Safe to call repeatedly; the job runner never
// overlaps two passes.
async function runDealWorker(overrides = {}) {
  const ctx = buildContext(overrides);
  const services = servicesToServe(ctx);
  if (!services.length) return { active: false, claimed: 0 };

  // Only the services this pass actually serves (with their profiles) are recovered; an expired event of a switched-off service is left exactly as it is.
  await ctx.store.recoverExpiredLeases(ctx.prisma, {
    maxClaims: MAX_CLAIMS_BEFORE_ANY_CALL, services: services.map(({ serviceKey, profileName }) => ({ serviceKey, profileName })), ...(ctx.scope && { caseIds: ctx.scope.caseIds, eventIds: ctx.scope.eventIds }),
  });
  const counters = { claimed: 0 };
  let paused = null;
  let privateCharterFailure = null;
  for (const service of services) {
    try {
      paused = await serveService(ctx, service, counters);
    } catch (err) {
      // This service's candidate query failed: the others are still served. Private Charter's failure still fails the pass, as before.
      if (service.serviceKey === PRIVATE_CHARTER_KEY) privateCharterFailure = err;
      ctx.log.error(`[deal-worker] ${service.serviceKey}: unexpected ${err && err.name ? err.name : 'error'}; skipped this pass.`);
    }
    if (paused) break;
  }
  if (privateCharterFailure) throw privateCharterFailure;
  if (paused) ctx.log.warn(`[deal-worker] paused this pass: ${paused}.`);
  // Alerts for failed / manual-review events (see deal-failure-alerts.js). A problem here never affects delivery.
  try {
    await ctx.reportFailures({ prisma: ctx.prisma, log: ctx.log });
  } catch (err) {
    ctx.log.error(`[deal-worker] could not write failure alerts: ${err && err.name ? err.name : 'error'}`);
  }
  return { active: true, claimed: counters.claimed, ...(paused && { paused }) };
}

module.exports = {
  runDealWorker, processClaim, LeaseLostError,
  LEASE_SECONDS, MIN_LEASE_LEFT_BEFORE_CALL_SECONDS, MAX_CLAIMS_BEFORE_ANY_CALL, BATCH_SIZE, MAX_CONSECUTIVE_LOOKUP_FAILURES, MAX_DELIVERY_ATTEMPTS, SERVICE_KEY,
  RECONCILE_FIRST_DELAY_SECONDS, RECONCILE_INTERVAL_SECONDS, RECONCILIATION_WINDOW_SECONDS,
};
