// The database half of the Deal worker: claiming, fencing and recovery of "bitrix.deal.create" outbox events, as
// specified by the M6 design (prisma/schema.prisma, model IntegrationOutbox). Every statement is raw SQL because
// the lease is set AND checked with the database's own UTC clock (UTC_TIMESTAMP(3)); ordinary Prisma updates use
// the application clock, which M6 forbids mixing with it. Nothing here calls Bitrix.
//
// `db` is the Prisma client or a transaction. Functions that must be atomic are called inside the caller's
// transaction (claim opens its own).
//
// The fence: every result is ONE UPDATE that checks id, status 'processing', the attempts value this worker
// claimed, locked_by, and locked_until still in the future. 0 rows written = this worker no longer owns the
// event and must write nothing else.
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE, dealRecoveryIdempotencyKey } = require('./deal-outbox');
const { isCommercialDealKey, isMortalDealKey, isHomecareDealKey, isGroundDealKey, isMvtSpaKey, isTeleSpaKey, isMarineDealKey, MVT_SERVICE_KEY, TELE_SERVICE_KEY, MARINE_SERVICE_KEY } = require('./bitrix-config');
const { TEST_MARKER } = require('../../common/safety/test-data-marker');
const { activationCutoffFor, cutoffConfig } = require('./commercial-activation-cutoff');

// A manual-review marker, in last_error (the status vocabulary is fixed by M6, so "ambiguous" stays the status).
const MANUAL_REVIEW_PREFIX = 'manual_review_required';
// last_error of a Private Charter event that was NOT sent because Bitrix24 already had a Deal with its reference: recovery may adopt that Deal.
const PRECHECK_REFERENCE_EXISTS = 'precheck:reference_exists';
// Private Charter: manual review of a Deal that WAS created (its ID is on the link) but could not be verified when read back.
const READBACK_REVIEW = 'readback';
const MAX_ERROR_LENGTH = 500;
// The visible name prefix of the synthetic E2E orchestrator's identity. Its requests are approved and given a Case and an outbox event (so the whole
// approval path is exercised), but that identity must NEVER be dispatched to a live Bitrix24 portal: the candidate queries below never offer such an
// event, in any status, for any profile, whatever it is stamped with. It is a literal here on purpose: this module must not depend on the synthetic engine.
const SYNTHETIC_IDENTITY_PREFIX = 'ZZ-SYNTHETIC';
const LIVE_TARGET_SERVICE_KEY = 'commercialair_stretcher';
const MAX_LIVE_TARGETS = 3;

// Why a Commercial Deal event must not be CREATED in Bitrix24, as a short code, or null when it may be. In production-data mode, new Commercial
// Stretcher creation is additionally restricted to requests created on/after BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM. Test records follow the rule above.
// findCandidateIds applies the same rules in SQL; the worker and the recovery repeat them with this on the loaded rows.
// `allowClosed` is for work that cannot create a Deal (looking up an ambiguous creation, adopting an existing Deal): a closed Case or request is then
// not a reason. Every other rule still applies.
const CLOSED_STATUSES = Object.freeze(['completed', 'cancelled']);
function commercialDealEligibilityProblem(caseRecord, request, { allowClosed = false } = {}) {
  if (!caseRecord || !request) return 'case_or_request_missing';
  if (caseRecord.serviceRequestId == null || caseRecord.serviceRequestId !== request.id) return 'not_a_request_case';
  if (!isCommercialDealKey(request.serviceKey)) return 'not_commercial';
  if (request.bitrixLeadId != null) return 'has_bitrix_lead';
  if (!allowClosed && CLOSED_STATUSES.includes(caseRecord.status)) return 'case_closed';
  if (!allowClosed && CLOSED_STATUSES.includes(request.status)) return 'request_closed';
  if (String(request.patientName || '').toUpperCase().startsWith(SYNTHETIC_IDENTITY_PREFIX)) return 'test_record';
  return null;
}

const toNumber = (value) => (value == null ? null : Number(value));

// last_error must never hold a URL, token or secret: URLs are removed and the text is capped.
function cleanError(text) {
  if (text == null) return null;
  return String(text).replace(/https?:\/\/\S+/gi, '[url]').slice(0, MAX_ERROR_LENGTH);
}

// Ids of due events of one status that are allowed to be processed AT ALL. The joins exclude Corporate Cases
// (no service request), other services, NULL review status and requests that already have a Lead. Events in manual
// review are never offered again. A NEW (pending) event is offered only when its request is APPROVED: a draft or an
// unapproved request never creates a Deal. An ambiguous event (a call may already have been made) is still offered
// for reconciliation whatever the request's state.
// An event whose request carries the synthetic E2E identity (patient name starting with SYNTHETIC_IDENTITY_PREFIX) is never offered, in either statement.
// A SCOPE limits a pass to the events of the listed Cases only (used by the guarded test worker, scripts/e2e-worker.js):
// 1 to MAX_SCOPE_CASES positive whole Case ids. An empty or malformed list is refused, never read as "everything".
const MAX_SCOPE_CASES = 50;
function normalizeCaseIds(caseIds) {
  if (caseIds === undefined || caseIds === null) return null;
  if (!Array.isArray(caseIds) || caseIds.length < 1 || caseIds.length > MAX_SCOPE_CASES || caseIds.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw new Error(`A scope needs 1 to ${MAX_SCOPE_CASES} positive whole Case ids.`);
  }
  return [...new Set(caseIds)];
}
const marks = (list) => list.map(() => '?').join(', ');

// An EVENT scope narrows a Case scope further, to exact outbox event ids (used by the single-event dispatch, single-event-dispatch.js). Same rules as
// the Case ids: 1 to MAX_SCOPE_CASES positive whole numbers, an empty or malformed list is refused (never read as "everything"), and it only makes
// sense TOGETHER with a Case scope, so an event scope alone is refused too.
function normalizeEventIds(eventIds, caseIds) {
  if (eventIds === undefined || eventIds === null) return null;
  if (!Array.isArray(eventIds) || eventIds.length < 1 || eventIds.length > MAX_SCOPE_CASES || eventIds.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw new Error(`An event scope needs 1 to ${MAX_SCOPE_CASES} positive whole event ids.`);
  }
  if (!caseIds) throw new Error('An event scope is only valid together with a Case scope.');
  return [...new Set(eventIds)];
}

// The same statement as findCandidateIds below plus "AND o.case_id IN (...)". Kept as text next to it; a test compares
// the two statements so they cannot drift apart.
const SCOPED_CANDIDATES_SQL = `
    SELECT o.id AS id
    FROM integration_outbox o
    JOIN cases c ON c.id = o.case_id
    JOIN service_requests sr ON sr.id = c.service_request_id
    WHERE o.event_type = ?
      AND o.entity_type = ?
      AND o.status = ?
      AND o.next_attempt_at <= UTC_TIMESTAMP(3)
      AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
      AND sr.service_key = ?
      AND sr.review_status IS NOT NULL
      AND (o.status <> 'pending' OR sr.review_status = 'approved')
      AND sr.bitrix_lead_id IS NULL
      AND (o.last_error IS NULL OR o.last_error NOT LIKE ?)
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.profile')), 'test') = ?
      AND sr.patient_name NOT LIKE ?
      AND o.case_id IN (%CASES%)
    ORDER BY o.id
    LIMIT ?`;

// Commercial Stretcher / Wheelchair candidates, one service at a time. There is no review step, so no review_status rule. A test record is never offered,
// nothing is excluded by age, and a closed Case or request is offered only for an 'ambiguous' event (a lookup of a Deal that may exist, never a
// creation). What is not offered is not touched: it stays as it is. Unless `productionData` (common/safety/test-data-marker.js), a creation is offered only
// for an E2E-TEST record, so that other records do not fill the batch; the worker checks the exact marker again before the call.
// And unless `productionData`, only the record of the CURRENT E2E run is offered, whatever the status: `runName` is the exact patient name made from the
// server-side run id (commercial-e2e-identity.js), null without one (then nothing is offered: `= NULL` matches no row). BINARY: exact, not case-insensitive.
async function findCommercialCandidateIds(db, status, limit, profile, serviceKey, productionData, runName, env) {
  const enforceCutoff = productionData && cutoffConfig(serviceKey) ? 1 : 0;
  const cutoffValue = enforceCutoff ? activationCutoffFor(serviceKey, env) : null;
  const cutoff = cutoffValue ? new Date(cutoffValue) : null;
  const rows = await db.$queryRaw`
    SELECT o.id AS id
    FROM integration_outbox o
    JOIN cases c ON c.id = o.case_id
    JOIN service_requests sr ON sr.id = c.service_request_id
    WHERE o.event_type = ${DEAL_CREATE_EVENT}
      AND o.entity_type = ${DEAL_ENTITY_TYPE}
      AND o.status = ${status}
      AND o.next_attempt_at <= UTC_TIMESTAMP(3)
      AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
      AND sr.service_key = ${serviceKey}
      AND (o.status = 'ambiguous' OR (c.status NOT IN ('completed', 'cancelled') AND sr.status NOT IN ('completed', 'cancelled')))
      AND sr.bitrix_lead_id IS NULL
      AND (o.last_error IS NULL OR o.last_error NOT LIKE ${`${MANUAL_REVIEW_PREFIX}%`})
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.profile')), 'test') = ${profile}
      AND sr.patient_name NOT LIKE ${`${SYNTHETIC_IDENTITY_PREFIX}%`}
      AND (o.status = 'ambiguous' OR ${productionData ? 1 : 0} = 1 OR sr.patient_name LIKE ${`${TEST_MARKER}%`})
      AND (${productionData ? 1 : 0} = 1 OR BINARY sr.patient_name = ${runName})
      AND (o.status = 'ambiguous' OR ${enforceCutoff} = 0 OR (${cutoff} IS NOT NULL AND sr.created_at >= ${cutoff}))
    ORDER BY o.id
    LIMIT ${limit}`;
  return rows.map((row) => Number(row.id));
}

// The same statement as findCommercialCandidateIds plus the Case AND event filters (a test compares the two so they cannot drift apart). A scoped
// Commercial pass is the single-event dispatch: it always names both.
const COMMERCIAL_SCOPED_CANDIDATES_SQL = `
    SELECT o.id AS id
    FROM integration_outbox o
    JOIN cases c ON c.id = o.case_id
    JOIN service_requests sr ON sr.id = c.service_request_id
    WHERE o.event_type = ?
      AND o.entity_type = ?
      AND o.status = ?
      AND o.next_attempt_at <= UTC_TIMESTAMP(3)
      AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
      AND sr.service_key = ?
      AND (o.status = 'ambiguous' OR (c.status NOT IN ('completed', 'cancelled') AND sr.status NOT IN ('completed', 'cancelled')))
      AND sr.bitrix_lead_id IS NULL
      AND (o.last_error IS NULL OR o.last_error NOT LIKE ?)
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.profile')), 'test') = ?
      AND sr.patient_name NOT LIKE ?
      AND (o.status = 'ambiguous' OR ? = 1 OR sr.patient_name LIKE ?)
      AND (? = 1 OR BINARY sr.patient_name = ?)
      AND (o.status = 'ambiguous' OR ? = 0 OR (? IS NOT NULL AND sr.created_at >= ?))
      AND o.case_id IN (%CASES%)
      AND o.id IN (%EVENTS%)
    ORDER BY o.id
    LIMIT ?`;

async function findScopedCommercialCandidateIds(db, status, limit, scope, profile, serviceKey, productionData, runName, env) {
  const enforceCutoff = productionData && cutoffConfig(serviceKey) ? 1 : 0;
  const cutoffValue = enforceCutoff ? activationCutoffFor(serviceKey, env) : null;
  const cutoff = cutoffValue ? new Date(cutoffValue) : null;
  const caseIds = normalizeCaseIds(scope.caseIds);
  const eventIds = normalizeEventIds(scope.eventIds, caseIds);
  if (!caseIds || !eventIds) return []; // never a whole service, and never a whole Case
  const rows = await db.$queryRawUnsafe(
    COMMERCIAL_SCOPED_CANDIDATES_SQL.replace('%CASES%', marks(caseIds)).replace('%EVENTS%', marks(eventIds)),
    DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE, status, serviceKey, `${MANUAL_REVIEW_PREFIX}%`, profile, `${SYNTHETIC_IDENTITY_PREFIX}%`, productionData ? 1 : 0, `${TEST_MARKER}%`, productionData ? 1 : 0, runName, enforceCutoff, cutoff, cutoff, ...caseIds, ...eventIds, limit,
  );
  return rows.map((row) => Number(row.id));
}

function normalizeLiveTargets(targets) {
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > MAX_LIVE_TARGETS) return [];
  const valid = [];
  const seen = new Set();
  for (const target of targets) {
    if (!target || typeof target !== 'object') return [];
    const { requestId, userId } = target;
    if (!Number.isSafeInteger(requestId) || requestId <= 0 || !Number.isSafeInteger(userId) || userId <= 0) return [];
    const key = `${requestId}:${userId}`;
    if (seen.has(key)) return [];
    seen.add(key);
    valid.push({ requestId, userId });
  }
  return valid;
}

// Separate parameterised candidate query for explicitly allowlisted Commercial Stretcher live E2E targets (1-3 exact request+owner pairs).
// Never used for scoped dispatch, Private Charter, Wheelchair, or when productionData=true. Excludes ZZ-SYNTHETIC and E2E-TEST names regardless of collation.
async function findLiveTargetCandidateIds(db, status, limit, profile, serviceKey, targets) {
  if (serviceKey !== LIVE_TARGET_SERVICE_KEY) return [];
  if (!Number.isSafeInteger(limit) || limit <= 0) return [];
  const validTargets = normalizeLiveTargets(targets);
  if (!validTargets.length) return [];
  const pairPredicates = validTargets.map(() => '(sr.id = ? AND sr.user_id = ?)').join(' OR ');
  const sql = `
    SELECT o.id AS id
    FROM integration_outbox o
    JOIN cases c ON c.id = o.case_id
    JOIN service_requests sr ON sr.id = c.service_request_id
    WHERE o.event_type = ?
      AND o.entity_type = ?
      AND o.status = ?
      AND o.next_attempt_at <= UTC_TIMESTAMP(3)
      AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
      AND sr.service_key = ?
      AND (o.status = 'ambiguous' OR (c.status NOT IN ('completed', 'cancelled') AND sr.status NOT IN ('completed', 'cancelled')))
      AND sr.bitrix_lead_id IS NULL
      AND (o.last_error IS NULL OR o.last_error NOT LIKE ?)
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.profile')), 'test') = ?
      AND TRIM(sr.patient_name) <> ''
      AND UPPER(TRIM(sr.patient_name)) NOT LIKE ?
      AND UPPER(TRIM(sr.patient_name)) NOT LIKE ?
      AND (${pairPredicates})
    ORDER BY o.id
    LIMIT ?`;
  const rows = await db.$queryRawUnsafe(
    sql,
    DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE, status, LIVE_TARGET_SERVICE_KEY, `${MANUAL_REVIEW_PREFIX}%`, profile,
    `${SYNTHETIC_IDENTITY_PREFIX}%`, `${TEST_MARKER}%`, ...validTargets.flatMap((t) => [t.requestId, t.userId]), limit,
  );
  return rows.map((row) => Number(row.id));
}

// Human Mortal Remains candidates. No review_status rule (HMR has no request review) and no run-binding rule. Like Commercial: a closed Case or request is offered only for an
// 'ambiguous' event (a lookup of a Deal that may exist, never a creation), a synthetic orchestrator identity is never offered, and unless `productionData` a creation is offered
// only for an E2E-TEST record (the portal is shared; the worker checks the marker again before the call). An optional scope narrows the pass to exact Case and event ids.
async function findMortalCandidateIds(db, status, limit, scope, profile, productionData) {
  const caseIds = normalizeCaseIds(scope && scope.caseIds);
  const eventIds = normalizeEventIds(scope && scope.eventIds, caseIds);
  const sql = `
    SELECT o.id AS id
    FROM integration_outbox o
    JOIN cases c ON c.id = o.case_id
    JOIN service_requests sr ON sr.id = c.service_request_id
    WHERE o.event_type = ?
      AND o.entity_type = ?
      AND o.status = ?
      AND o.next_attempt_at <= UTC_TIMESTAMP(3)
      AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
      AND sr.service_key = ?
      AND (o.status = 'ambiguous' OR (c.status NOT IN ('completed', 'cancelled') AND sr.status NOT IN ('completed', 'cancelled')))
      AND sr.bitrix_lead_id IS NULL
      AND (o.last_error IS NULL OR o.last_error NOT LIKE ?)
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.profile')), 'test') = ?
      AND UPPER(TRIM(sr.patient_name)) NOT LIKE ?
      AND (o.status = 'ambiguous' OR ? = 1 OR sr.patient_name LIKE ?)
      ${caseIds ? `AND o.case_id IN (${marks(caseIds)})` : ''}
      ${eventIds ? `AND o.id IN (${marks(eventIds)})` : ''}
    ORDER BY o.id
    LIMIT ?`;
  const rows = await db.$queryRawUnsafe(
    sql,
    DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE, status, 'mortal', `${MANUAL_REVIEW_PREFIX}%`, profile, `${SYNTHETIC_IDENTITY_PREFIX}%`, productionData ? 1 : 0, `${TEST_MARKER}%`,
    ...(caseIds || []), ...(eventIds || []), limit,
  );
  return rows.map((row) => Number(row.id));
}

// HHC candidates. A pending event is offered only after the automatic approval timestamp exists;
// an ambiguous event remains eligible for reconciliation even if the Case later closes. In non-
// production-data environments, only E2E-TEST patients can reach the shared Bitrix portal.
async function findHomecareCandidateIds(db, status, limit, scope, profile, productionData) {
  const caseIds = normalizeCaseIds(scope && scope.caseIds);
  const eventIds = normalizeEventIds(scope && scope.eventIds, caseIds);
  const sql = `
    SELECT o.id AS id
    FROM integration_outbox o
    JOIN cases c ON c.id = o.case_id
    JOIN service_requests sr ON sr.id = c.service_request_id
    WHERE o.event_type = ?
      AND o.entity_type = ?
      AND o.status = ?
      AND o.next_attempt_at <= UTC_TIMESTAMP(3)
      AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
      AND sr.service_key = 'homecare'
      AND sr.homecare_approved_at IS NOT NULL
      AND (o.status = 'ambiguous' OR (c.status NOT IN ('completed', 'cancelled') AND sr.status NOT IN ('completed', 'cancelled')))
      AND sr.bitrix_lead_id IS NULL
      AND (o.last_error IS NULL OR o.last_error NOT LIKE ?)
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.profile')), 'test') = ?
      AND UPPER(TRIM(sr.patient_name)) NOT LIKE ?
      AND (o.status = 'ambiguous' OR ? = 1 OR sr.patient_name LIKE ?)
      ${caseIds ? `AND o.case_id IN (${marks(caseIds)})` : ''}
      ${eventIds ? `AND o.id IN (${marks(eventIds)})` : ''}
    ORDER BY o.id
    LIMIT ?`;
  const rows = await db.$queryRawUnsafe(
    sql,
    DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE, status, `${MANUAL_REVIEW_PREFIX}%`, profile, `${SYNTHETIC_IDENTITY_PREFIX}%`, productionData ? 1 : 0, `${TEST_MARKER}%`,
    ...(caseIds || []), ...(eventIds || []), limit,
  );
  return rows.map((row) => Number(row.id));
}

async function findGroundCandidateIds(db, status, limit, scope, profile, productionData) {
  const caseIds = normalizeCaseIds(scope && scope.caseIds);
  const eventIds = normalizeEventIds(scope && scope.eventIds, caseIds);
  const sql = `
    SELECT o.id AS id
    FROM integration_outbox o
    JOIN cases c ON c.id = o.case_id
    JOIN service_requests sr ON sr.id = c.service_request_id
    WHERE o.event_type = ?
      AND o.entity_type = ?
      AND o.status = ?
      AND o.next_attempt_at <= UTC_TIMESTAMP(3)
      AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
      AND sr.service_key = ?
      AND (o.status = 'ambiguous' OR (c.status NOT IN ('completed', 'cancelled') AND sr.status NOT IN ('completed', 'cancelled')))
      AND sr.bitrix_lead_id IS NULL
      AND (o.last_error IS NULL OR o.last_error NOT LIKE ?)
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.profile')), 'test') = ?
      AND UPPER(TRIM(sr.patient_name)) NOT LIKE ?
      AND (o.status = 'ambiguous' OR ? = 1 OR sr.patient_name LIKE ?)
      ${caseIds ? `AND o.case_id IN (${marks(caseIds)})` : ''}
      ${eventIds ? `AND o.id IN (${marks(eventIds)})` : ''}
    ORDER BY o.id
    LIMIT ?`;
  const rows = await db.$queryRawUnsafe(
    sql,
    DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE, status, 'ground', `${MANUAL_REVIEW_PREFIX}%`, profile, `${SYNTHETIC_IDENTITY_PREFIX}%`, productionData ? 1 : 0, `${TEST_MARKER}%`,
    ...(caseIds || []), ...(eventIds || []), limit,
  );
  return rows.map((row) => Number(row.id));
}

// MVT (Medical Value Travel) SPA candidates. Follows the GA selector structure: no review_status or
// homecare_approved_at requirement; pending events require non-closed Case/Request and productionData or TEST_MARKER;
// ambiguous events remain eligible for reconciliation even if closed.
async function findMvtCandidateIds(db, status, limit, scope, profile, productionData) {
  const caseIds = normalizeCaseIds(scope && scope.caseIds);
  const eventIds = normalizeEventIds(scope && scope.eventIds, caseIds);
  const sql = `
    SELECT o.id AS id
    FROM integration_outbox o
    JOIN cases c ON c.id = o.case_id
    JOIN service_requests sr ON sr.id = c.service_request_id
    WHERE o.event_type = ?
      AND o.entity_type = ?
      AND o.status = ?
      AND o.next_attempt_at <= UTC_TIMESTAMP(3)
      AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
      AND sr.service_key = ?
      AND (o.status = 'ambiguous' OR (c.status NOT IN ('completed', 'cancelled') AND sr.status NOT IN ('completed', 'cancelled')))
      AND sr.bitrix_lead_id IS NULL
      AND (o.last_error IS NULL OR o.last_error NOT LIKE ?)
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.profile')), 'test') = ?
      AND UPPER(TRIM(sr.patient_name)) NOT LIKE ?
      AND (o.status = 'ambiguous' OR ? = 1 OR sr.patient_name LIKE ?)
      ${caseIds ? `AND o.case_id IN (${marks(caseIds)})` : ''}
      ${eventIds ? `AND o.id IN (${marks(eventIds)})` : ''}
    ORDER BY o.id
    LIMIT ?`;
  const rows = await db.$queryRawUnsafe(
    sql,
    DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE, status, MVT_SERVICE_KEY, `${MANUAL_REVIEW_PREFIX}%`, profile, `${SYNTHETIC_IDENTITY_PREFIX}%`, productionData ? 1 : 0, `${TEST_MARKER}%`,
    ...(caseIds || []), ...(eventIds || []), limit,
  );
  return rows.map((row) => Number(row.id));
}

// Teleconsultation SPA (Entity Type 1066, Category 42) candidates.
async function findTeleCandidateIds(db, status, limit, scope, profile, productionData) {
  const caseIds = normalizeCaseIds(scope && scope.caseIds);
  const eventIds = normalizeEventIds(scope && scope.eventIds, caseIds);
  const sql = `
    SELECT o.id AS id
    FROM integration_outbox o
    JOIN cases c ON c.id = o.case_id
    JOIN service_requests sr ON sr.id = c.service_request_id
    WHERE o.event_type = ?
      AND o.entity_type = ?
      AND o.status = ?
      AND o.next_attempt_at <= UTC_TIMESTAMP(3)
      AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
      AND sr.service_key = ?
      AND (o.status = 'ambiguous' OR (c.status NOT IN ('completed', 'cancelled') AND sr.status NOT IN ('completed', 'cancelled')))
      AND sr.bitrix_lead_id IS NULL
      AND (o.last_error IS NULL OR o.last_error NOT LIKE ?)
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.profile')), 'test') = ?
      AND UPPER(TRIM(sr.patient_name)) NOT LIKE ?
      AND (o.status = 'ambiguous' OR ? = 1 OR sr.patient_name LIKE ?)
      ${caseIds ? `AND o.case_id IN (${marks(caseIds)})` : ''}
      ${eventIds ? `AND o.id IN (${marks(eventIds)})` : ''}
    ORDER BY o.id
    LIMIT ?`;
  const rows = await db.$queryRawUnsafe(
    sql,
    DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE, status, TELE_SERVICE_KEY, `${MANUAL_REVIEW_PREFIX}%`, profile, `${SYNTHETIC_IDENTITY_PREFIX}%`, productionData ? 1 : 0, `${TEST_MARKER}%`,
    ...(caseIds || []), ...(eventIds || []), limit,
  );
  return rows.map((row) => Number(row.id));
}

// Marine Medical Safety (Deal Category 42) candidates. Pending events require marine_approved_at;
// ambiguous events remain eligible for reconciliation even if the Case later closes.
async function findMarineCandidateIds(db, status, limit, scope, profile, productionData) {
  const caseIds = normalizeCaseIds(scope && scope.caseIds);
  const eventIds = normalizeEventIds(scope && scope.eventIds, caseIds);
  const sql = `
    SELECT o.id AS id
    FROM integration_outbox o
    JOIN cases c ON c.id = o.case_id
    JOIN service_requests sr ON sr.id = c.service_request_id
    WHERE o.event_type = ?
      AND o.entity_type = ?
      AND o.status = ?
      AND o.next_attempt_at <= UTC_TIMESTAMP(3)
      AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
      AND sr.service_key = ?
      AND sr.marine_approved_at IS NOT NULL
      AND (o.status = 'ambiguous' OR (c.status NOT IN ('completed', 'cancelled') AND sr.status NOT IN ('completed', 'cancelled')))
      AND sr.bitrix_lead_id IS NULL
      AND (o.last_error IS NULL OR o.last_error NOT LIKE ?)
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.profile')), 'test') = ?
      AND UPPER(TRIM(sr.patient_name)) NOT LIKE ?
      AND (o.status = 'ambiguous' OR ? = 1 OR sr.patient_name LIKE ?)
      ${caseIds ? `AND o.case_id IN (${marks(caseIds)})` : ''}
      ${eventIds ? `AND o.id IN (${marks(eventIds)})` : ''}
    ORDER BY o.id
    LIMIT ?`;
  const rows = await db.$queryRawUnsafe(
    sql,
    DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE, status, MARINE_SERVICE_KEY, `${MANUAL_REVIEW_PREFIX}%`, profile, `${SYNTHETIC_IDENTITY_PREFIX}%`, productionData ? 1 : 0, `${TEST_MARKER}%`,
    ...(caseIds || []), ...(eventIds || []), limit,
  );
  return rows.map((row) => Number(row.id));
}

// `serviceKey` names the ONE Deal service whose events are wanted (default Private Charter). A key with no Deal service gets nothing.
// `productionData` and `runName` matter to Commercial only; they default to false and null (marker required, and no run: nothing is offered).
async function findCandidateIds(db, status, limit, scope, profile = null, serviceKey = PRIVATE_CHARTER_KEY, productionData = false, runName = null, targets = [], env = process.env) {
  if (isMortalDealKey(serviceKey)) return findMortalCandidateIds(db, status, limit, scope, profile, productionData);
  if (isHomecareDealKey(serviceKey)) return findHomecareCandidateIds(db, status, limit, scope, profile, productionData);
  if (isGroundDealKey(serviceKey)) return findGroundCandidateIds(db, status, limit, scope, profile, productionData);
  if (isMvtSpaKey(serviceKey)) return findMvtCandidateIds(db, status, limit, scope, profile, productionData);
  if (isTeleSpaKey(serviceKey)) return findTeleCandidateIds(db, status, limit, scope, profile, productionData);
  if (isMarineDealKey(serviceKey)) return findMarineCandidateIds(db, status, limit, scope, profile, productionData);
  if (serviceKey !== PRIVATE_CHARTER_KEY) {
    if (!isCommercialDealKey(serviceKey)) return [];
    if (scope) return findScopedCommercialCandidateIds(db, status, limit, scope, profile, serviceKey, productionData, runName, env);
    const ids = await findCommercialCandidateIds(db, status, limit, profile, serviceKey, productionData, runName, env);
    if (serviceKey !== LIVE_TARGET_SERVICE_KEY || productionData) return ids;
    const liveIds = await findLiveTargetCandidateIds(db, status, limit, profile, serviceKey, targets);
    if (!liveIds.length) return ids;
    const liveSet = new Set(liveIds);
    return [...liveIds, ...ids.filter((id) => !liveSet.has(id))].slice(0, limit);
  }
  const caseIds = normalizeCaseIds(scope && scope.caseIds);
  const eventIds = normalizeEventIds(scope && scope.eventIds, caseIds);
  if (caseIds) {
    // With an event scope the statement gains one more condition, "AND o.id IN (...)", right before ORDER BY; without it the statement is unchanged.
    const sql = SCOPED_CANDIDATES_SQL.replace('%CASES%', marks(caseIds)).replace('ORDER BY o.id', eventIds ? `AND o.id IN (${marks(eventIds)})\n    ORDER BY o.id` : 'ORDER BY o.id');
    const rows = await db.$queryRawUnsafe(
      sql,
      DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE, status, PRIVATE_CHARTER_KEY, `${MANUAL_REVIEW_PREFIX}%`, profile, `${SYNTHETIC_IDENTITY_PREFIX}%`, ...caseIds, ...(eventIds || []), limit,
    );
    return rows.map((row) => Number(row.id));
  }
  const rows = await db.$queryRaw`
    SELECT o.id AS id
    FROM integration_outbox o
    JOIN cases c ON c.id = o.case_id
    JOIN service_requests sr ON sr.id = c.service_request_id
    WHERE o.event_type = ${DEAL_CREATE_EVENT}
      AND o.entity_type = ${DEAL_ENTITY_TYPE}
      AND o.status = ${status}
      AND o.next_attempt_at <= UTC_TIMESTAMP(3)
      AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
      AND sr.service_key = ${PRIVATE_CHARTER_KEY}
      AND sr.review_status IS NOT NULL
      AND (o.status <> 'pending' OR sr.review_status = 'approved')
      AND sr.bitrix_lead_id IS NULL
      AND (o.last_error IS NULL OR o.last_error NOT LIKE ${`${MANUAL_REVIEW_PREFIX}%`})
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.profile')), 'test') = ${profile}
      AND sr.patient_name NOT LIKE ${`${SYNTHETIC_IDENTITY_PREFIX}%`}
    ORDER BY o.id
    LIMIT ${limit}`;
  return rows.map((row) => Number(row.id));
}

// Takes one event, or returns null when it cannot be taken (someone else has it, it is not due, or an EARLIER event
// of the same Case is not completed). One transaction: a locking read of the event and of the Case's earlier
// events, then the compare-and-swap UPDATE. Only 'completed' events do not block a later one.
async function claim(db, { id, fromStatus, workerId, leaseSeconds }) {
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`
      SELECT id, status, attempts, case_id, entity_type, entity_id, idempotency_key, external_call_started_at, payload,
             TIMESTAMPDIFF(SECOND, external_call_started_at, UTC_TIMESTAMP(3)) AS seconds_since_call
      FROM integration_outbox
      WHERE id = ${id}
        AND next_attempt_at <= UTC_TIMESTAMP(3)
        AND (locked_until IS NULL OR locked_until <= UTC_TIMESTAMP(3))
      FOR UPDATE`;
    const row = rows[0];
    if (!row || row.status !== fromStatus) return null;

    const earlier = await tx.$queryRaw`
      SELECT id, status, last_error FROM integration_outbox
      WHERE entity_type = ${row.entity_type} AND entity_id = ${row.entity_id} AND id < ${id}
      ORDER BY id
      FOR UPDATE`;
    for (const event of earlier) {
      if (event.status === 'completed') continue;
      // A person's recovery decision (see deal-recovery.service.js) releases a failed event, or an ambiguous one in
      // manual review, in exactly two ways: for its own replacement event, and for later events once that
      // replacement has COMPLETED. Everything else still blocks, as M6 requires.
      const decided = event.status === 'failed' || (event.status === 'ambiguous' && String(event.last_error || '').startsWith(MANUAL_REVIEW_PREFIX));
      if (!decided) return null;
      const replacementKey = dealRecoveryIdempotencyKey(row.entity_id, event.id);
      if (row.idempotency_key === replacementKey) continue;
      const replacement = await tx.$queryRaw`SELECT status FROM integration_outbox WHERE idempotency_key = ${replacementKey}`;
      if (!replacement[0] || replacement[0].status !== 'completed') return null;
    }

    const changed = await tx.$executeRaw`
      UPDATE integration_outbox
      SET status = 'processing', attempts = attempts + 1, locked_by = ${workerId},
          locked_until = UTC_TIMESTAMP(3) + INTERVAL ${leaseSeconds} SECOND, updated_at = UTC_TIMESTAMP(3)
      WHERE id = ${id} AND status = ${fromStatus} AND attempts = ${row.attempts}
        AND (locked_until IS NULL OR locked_until <= UTC_TIMESTAMP(3))`;
    if (Number(changed) !== 1) return null;
    return {
      id,
      fromStatus,
      workerId,
      attempts: Number(row.attempts) + 1,
      caseId: toNumber(row.case_id),
      externalCallStartedAt: row.external_call_started_at ?? null,
      secondsSinceCall: toNumber(row.seconds_since_call),
      payload: row.payload ?? null, // carries the Bitrix profile the event was queued for
    };
  });
}

// Sets external_call_started_at BEFORE the Bitrix call, only for the current claimant, and only if the lease will
// outlive the call (`minRemainingSeconds` = request timeout + margin). The evidence is written once and never
// overwritten or cleared. Returns true when it was written.
async function markExternalCallStarted(db, claimed, minRemainingSeconds) {
  const changed = await db.$executeRaw`
    UPDATE integration_outbox
    SET external_call_started_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3)
    WHERE id = ${claimed.id} AND status = 'processing' AND attempts = ${claimed.attempts} AND locked_by = ${claimed.workerId}
      AND locked_until > UTC_TIMESTAMP(3) + INTERVAL ${minRemainingSeconds} SECOND
      AND external_call_started_at IS NULL`;
  return Number(changed) === 1;
}

// Puts an event back to 'pending' for a LATER retry, clearing the external-call evidence. ONLY for the case where Bitrix24 refused to execute
// the call at all (rate limit, rejected credential): then no Deal can exist, and leaving the evidence set would send the retry to reconciliation,
// which never creates a Deal. Fenced exactly like writeResult (same lease, same attempts value), so a worker that lost its lease writes nothing.
// Returns the number of rows written (1 or 0).
async function writeRetry(db, claimed, { lastError = null, delaySeconds = 60 }) {
  const changed = await db.$executeRaw`
    UPDATE integration_outbox
    SET status = 'pending', last_error = ${cleanError(lastError)}, external_call_started_at = NULL,
        next_attempt_at = UTC_TIMESTAMP(3) + INTERVAL ${delaySeconds} SECOND,
        locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
    WHERE id = ${claimed.id} AND status = 'processing' AND attempts = ${claimed.attempts} AND locked_by = ${claimed.workerId}
      AND locked_until > UTC_TIMESTAMP(3) AND external_call_started_at IS NOT NULL`;
  return Number(changed);
}

// The single fenced result UPDATE for completed / failed / ambiguous (and a reschedule). The lease is released.
// Returns the number of rows written: 1 = recorded, 0 = this worker lost its lease and wrote nothing.
async function writeResult(db, claimed, { status, lastError = null, delaySeconds = 0 }) {
  const changed = await db.$executeRaw`
    UPDATE integration_outbox
    SET status = ${status}, last_error = ${cleanError(lastError)},
        next_attempt_at = UTC_TIMESTAMP(3) + INTERVAL ${delaySeconds} SECOND,
        completed_at = CASE WHEN ${status} = 'completed' THEN UTC_TIMESTAMP(3) ELSE completed_at END,
        locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
    WHERE id = ${claimed.id} AND status = 'processing' AND attempts = ${claimed.attempts} AND locked_by = ${claimed.workerId}
      AND locked_until > UTC_TIMESTAMP(3)`;
  return Number(changed);
}

// Expired leases (never by the expired worker; a compare-and-swap on status 'processing' and the expiry):
//   (a) no external call was started      -> back to 'pending' (or 'failed' once claimed too many times);
//   (b) an external call WAS started      -> 'ambiguous' (outcome unknown; reconciliation, never a re-send).
// 'failed' events are never touched.
// With `caseIds` (a scope) the same three statements touch only the events of those Cases.
// With `services` (what the pass actually serves: [{ serviceKey, profileName }]) they touch only events of those services: the service comes from the event's
// Case -> ServiceRequest (never from the payload) and the profile from the payload, exactly like the candidate queries. An event of a service that is switched off
// for this pass stays exactly as it is. An empty list recovers nothing. Without `services` every service is recovered (the behaviour before the option existed;
// both workers always pass it).
function serviceRecoveryFilter(services) {
  if (services === undefined) return undefined;
  const served = (Array.isArray(services) ? services : []).filter((s) => s && typeof s.serviceKey === 'string' && s.serviceKey !== '' && typeof s.profileName === 'string' && s.profileName !== '');
  if (!served.length) return null;
  const one = "(case_id IN (SELECT c.id FROM cases c JOIN service_requests sr ON sr.id = c.service_request_id WHERE sr.service_key = ?) AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.profile')), 'test') = ?)";
  return { sql: ` AND (${served.map(() => one).join(' OR ')})`, params: served.flatMap((s) => [s.serviceKey, s.profileName]) };
}

async function recoverExpiredLeasesFiltered(db, maxClaims, caseIds, eventIds, filter) {
  const where = `event_type = ? AND status = 'processing' AND locked_until <= UTC_TIMESTAMP(3)`
    + `${caseIds ? ` AND case_id IN (${marks(caseIds)})` : ''}${eventIds ? ` AND id IN (${marks(eventIds)})` : ''}${filter ? filter.sql : ''}`;
  const scopeParams = [...(caseIds || []), ...(eventIds || []), ...(filter ? filter.params : [])];
  const failed = await db.$executeRawUnsafe(
    `UPDATE integration_outbox SET status = 'failed', last_error = 'lease_expired_repeatedly_before_any_external_call',
        locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
     WHERE ${where} AND external_call_started_at IS NULL AND attempts >= ?`, DEAL_CREATE_EVENT, ...scopeParams, maxClaims);
  const pending = await db.$executeRawUnsafe(
    `UPDATE integration_outbox SET status = 'pending', next_attempt_at = UTC_TIMESTAMP(3), locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
     WHERE ${where} AND external_call_started_at IS NULL AND attempts < ?`, DEAL_CREATE_EVENT, ...scopeParams, maxClaims);
  const ambiguous = await db.$executeRawUnsafe(
    `UPDATE integration_outbox SET status = 'ambiguous', last_error = 'lease_expired_during_external_call',
        next_attempt_at = UTC_TIMESTAMP(3), locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
     WHERE ${where} AND external_call_started_at IS NOT NULL`, DEAL_CREATE_EVENT, ...scopeParams);
  return { failed: Number(failed), pending: Number(pending), ambiguous: Number(ambiguous) };
}

async function recoverExpiredLeases(db, { maxClaims, caseIds, eventIds, services }) {
  const scoped = normalizeCaseIds(caseIds);
  const eventScope = scoped ? normalizeEventIds(eventIds, scoped) : null;
  const filter = serviceRecoveryFilter(services);
  if (filter === null) return { failed: 0, pending: 0, ambiguous: 0 }; // no service is served this pass: nothing is recovered
  if (scoped || filter) return recoverExpiredLeasesFiltered(db, maxClaims, scoped, eventScope, filter);
  const failed = await db.$executeRaw`
    UPDATE integration_outbox
    SET status = 'failed', last_error = 'lease_expired_repeatedly_before_any_external_call',
        locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
    WHERE event_type = ${DEAL_CREATE_EVENT} AND status = 'processing' AND locked_until <= UTC_TIMESTAMP(3)
      AND external_call_started_at IS NULL AND attempts >= ${maxClaims}`;
  const pending = await db.$executeRaw`
    UPDATE integration_outbox
    SET status = 'pending', next_attempt_at = UTC_TIMESTAMP(3), locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
    WHERE event_type = ${DEAL_CREATE_EVENT} AND status = 'processing' AND locked_until <= UTC_TIMESTAMP(3)
      AND external_call_started_at IS NULL AND attempts < ${maxClaims}`;
  const ambiguous = await db.$executeRaw`
    UPDATE integration_outbox
    SET status = 'ambiguous', last_error = 'lease_expired_during_external_call',
        next_attempt_at = UTC_TIMESTAMP(3), locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
    WHERE event_type = ${DEAL_CREATE_EVENT} AND status = 'processing' AND locked_until <= UTC_TIMESTAMP(3)
      AND external_call_started_at IS NOT NULL`;
  return { failed: Number(failed), pending: Number(pending), ambiguous: Number(ambiguous) };
}

module.exports = {
  normalizeCaseIds, normalizeEventIds, MAX_SCOPE_CASES, SCOPED_CANDIDATES_SQL, COMMERCIAL_SCOPED_CANDIDATES_SQL, SYNTHETIC_IDENTITY_PREFIX,
  commercialDealEligibilityProblem, PRECHECK_REFERENCE_EXISTS, READBACK_REVIEW, findCandidateIds, findHomecareCandidateIds, findMvtCandidateIds, findMarineCandidateIds, claim, markExternalCallStarted, writeResult, writeRetry, recoverExpiredLeases, cleanError, MANUAL_REVIEW_PREFIX,
};
