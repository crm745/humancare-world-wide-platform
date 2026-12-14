// The database half of the Deal DOCUMENT worker (see deal-document-worker.service.js): which document events are due, lease
// recovery for them, and the per-Deal file lease. Raw SQL on the database's own clock (UTC_TIMESTAMP(3)), exactly like
// deal-outbox.store.js, whose claim / markExternalCallStarted / writeResult are REUSED unchanged (they work on any outbox row:
// the lease, the fence and the attempts value are the same for every event type). Nothing here calls Bitrix.
//
// One document event = one attempt. An automatic retry or an Admin retry is a NEW event with a new key, so every event has its
// own entity ("<shareId>:attach:<try>") and a failed attempt never blocks the next one or another document.
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { isCaseDocumentDealKey } = require('./bitrix-config');
const base = require('./deal-outbox.store');

const ATTACH_EVENT = 'bitrix.deal.document.attach';
const REMOVE_EVENT = 'bitrix.deal.document.remove';
const EVENT_TYPES = [ATTACH_EVENT, REMOVE_EVENT];
const ENTITY_TYPE = 'deal_document_share';

const attachKey = (shareId, tryNumber) => `${ATTACH_EVENT}:share:${shareId}:try:${tryNumber}`;
const removeKey = (shareId, tryNumber) => `${REMOVE_EVENT}:share:${shareId}:try:${tryNumber}`;
const entityOf = (shareId, kind, tryNumber) => `${shareId}:${kind}:${tryNumber}`;

const marks = (list) => list.map(() => '?').join(', ');

// Which events may be offered. With no selection: APPROVED Private Charter requests only. A selection { privateCharter, shareKeys, revokeKeys } names the
// services that are switched on now: attach events of the shareKeys, remove events of the revokeKeys (Commercial has no review step). null = nothing.
// The parts of a selection: Private Charter (approved requests, either event type) and, per event type, the Case-document services switched on for it.
function selectionParts(selection) {
  const parts = [];
  if (!selection || selection.privateCharter) parts.push({ privateCharter: true });
  for (const [eventType, keys] of [[ATTACH_EVENT, selection && selection.shareKeys], [REMOVE_EVENT, selection && selection.revokeKeys]]) {
    const wanted = (keys || []).filter(isCaseDocumentDealKey);
    if (wanted.length) parts.push({ eventType, keys: wanted });
  }
  return parts;
}

function selectionSql(selection) {
  const parts = [];
  const params = [];
  for (const part of selectionParts(selection)) {
    if (part.privateCharter) {
      parts.push("(sr.service_key = ? AND sr.review_status = 'approved')");
      params.push(PRIVATE_CHARTER_KEY);
    } else {
      parts.push(`(o.event_type = ? AND sr.service_key IN (${marks(part.keys)}))`);
      params.push(part.eventType, ...part.keys);
    }
  }
  return parts.length ? { sql: parts.join(' OR '), params } : null;
}

// The same selections as a filter for the lease-recovery UPDATEs (which have no aliases): an event is recovered only if some selection of this pass would
// offer its type and service (Private Charter: approved requests only). The service comes from the Case -> ServiceRequest, never from the payload.
// `selections` is the list of selection values the pass searches with (undefined = the default, Private Charter). Not passed = no filter (as before the option
// existed; the worker always passes it). An empty list, or one that offers nothing, recovers nothing.
const CASES_OF_SERVICE = 'case_id IN (SELECT c.id FROM cases c JOIN service_requests sr ON sr.id = c.service_request_id WHERE ';
function recoveryFilter(selections) {
  if (selections === undefined) return undefined;
  const parts = [];
  const params = [];
  for (const selection of Array.isArray(selections) ? selections : []) {
    for (const part of selectionParts(selection)) {
      if (part.privateCharter) {
        parts.push(`(${CASES_OF_SERVICE}sr.service_key = ? AND sr.review_status = 'approved'))`);
        params.push(PRIVATE_CHARTER_KEY);
      } else {
        parts.push(`(event_type = ? AND ${CASES_OF_SERVICE}sr.service_key IN (${marks(part.keys)})))`);
        params.push(part.eventType, ...part.keys);
      }
    }
  }
  return parts.length ? { sql: ` AND (${parts.join(' OR ')})`, params } : null;
}

// Ids of due document events of one status (see selectionSql). With a scope ({ caseIds }) only those Cases'
// events are offered; an empty or malformed scope is refused (never read as "everything").
async function findCandidateIds(db, status, limit, scope, selection) {
  const caseIds = base.normalizeCaseIds(scope && scope.caseIds);
  const services = selectionSql(selection);
  if (!services) return [];
  const rows = await db.$queryRawUnsafe(
    `SELECT o.id AS id
     FROM integration_outbox o
     JOIN cases c ON c.id = o.case_id
     JOIN service_requests sr ON sr.id = c.service_request_id
     WHERE o.event_type IN (${marks(EVENT_TYPES)})
       AND o.entity_type = ?
       AND o.status = ?
       AND o.next_attempt_at <= UTC_TIMESTAMP(3)
       AND (o.locked_until IS NULL OR o.locked_until <= UTC_TIMESTAMP(3))
       AND (${services.sql})
       AND (o.last_error IS NULL OR o.last_error NOT LIKE ?)
       ${caseIds ? `AND o.case_id IN (${marks(caseIds)})` : ''}
     ORDER BY o.id
     LIMIT ?`,
    ...EVENT_TYPES, ENTITY_TYPE, status, ...services.params, `${base.MANUAL_REVIEW_PREFIX}%`, ...(caseIds || []), limit,
  );
  return rows.map((row) => Number(row.id));
}

// Expired leases of document events (same rules as deal-outbox.store.js): no call started -> back to pending (or failed after too
// many claims); a call WAS started -> ambiguous (reconciled by reading the Deal, never repeated blindly).
// `selections` (see recoveryFilter) limits this to the events the pass actually serves; the expired events of anything else stay exactly as they are.
async function recoverExpiredLeases(db, { maxClaims, caseIds, selections }) {
  const scope = base.normalizeCaseIds(caseIds);
  const filter = recoveryFilter(selections);
  if (filter === null) return { failed: 0, pending: 0, ambiguous: 0 };
  const where = `event_type IN (${marks(EVENT_TYPES)}) AND entity_type = ? AND status = 'processing' AND locked_until <= UTC_TIMESTAMP(3)`
    + `${scope ? ` AND case_id IN (${marks(scope)})` : ''}${filter ? filter.sql : ''}`;
  const params = [...EVENT_TYPES, ENTITY_TYPE, ...(scope || []), ...(filter ? filter.params : [])];
  const failed = await db.$executeRawUnsafe(
    `UPDATE integration_outbox SET status = 'failed', last_error = 'lease_expired_repeatedly_before_any_external_call',
        locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
     WHERE ${where} AND external_call_started_at IS NULL AND attempts >= ?`, ...params, maxClaims);
  const pending = await db.$executeRawUnsafe(
    `UPDATE integration_outbox SET status = 'pending', next_attempt_at = UTC_TIMESTAMP(3), locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
     WHERE ${where} AND external_call_started_at IS NULL AND attempts < ?`, ...params, maxClaims);
  const ambiguous = await db.$executeRawUnsafe(
    `UPDATE integration_outbox SET status = 'ambiguous', last_error = 'lease_expired_during_external_call',
        next_attempt_at = UTC_TIMESTAMP(3), locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
     WHERE ${where} AND external_call_started_at IS NOT NULL`, ...params);
  return { failed: Number(failed), pending: Number(pending), ambiguous: Number(ambiguous) };
}

// Abandoned claims of ONE service's document events (used by hhc-document-recovery.js): still "processing" after the lease ran out on the database's clock.
async function findExpiredClaims(db, { serviceKey, limit }) {
  const rows = await db.$queryRawUnsafe(
    `SELECT o.id AS id, o.event_type AS event_type, o.entity_id AS entity_id, o.attempts AS attempts, o.external_call_started_at IS NOT NULL AS call_started
     FROM integration_outbox o
     JOIN cases c ON c.id = o.case_id
     JOIN service_requests sr ON sr.id = c.service_request_id
     WHERE o.event_type IN (${marks(EVENT_TYPES)}) AND o.entity_type = ? AND o.status = 'processing' AND o.locked_until <= UTC_TIMESTAMP(3) AND sr.service_key = ?
     ORDER BY o.id
     LIMIT ?`,
    ...EVENT_TYPES, ENTITY_TYPE, serviceKey, limit,
  );
  return rows.map((row) => ({ id: Number(row.id), eventType: row.event_type, entityId: row.entity_id, attempts: Number(row.attempts), callStarted: Number(row.call_started) === 1 }));
}

// Releases one abandoned claim, only if it is still the same expired claim. Returns 1, or 0 when someone else got there first.
async function releaseExpiredClaim(db, { id, attempts, status, lastError }) {
  return Number(await db.$executeRawUnsafe(
    `UPDATE integration_outbox
     SET status = ?, last_error = ?, next_attempt_at = UTC_TIMESTAMP(3), locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
     WHERE id = ? AND status = 'processing' AND attempts = ? AND locked_until <= UTC_TIMESTAMP(3)`,
    status, lastError, id, attempts,
  ));
}

// The event's type, entity and payload (claim() does not return them).
async function loadEvent(db, id) {
  const rows = await db.$queryRawUnsafe('SELECT id, event_type, entity_id, case_id, status, payload FROM integration_outbox WHERE id = ?', id);
  if (!rows[0]) return null;
  const row = rows[0];
  let payload = row.payload;
  if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { payload = null; } }
  return { id: Number(row.id), eventType: row.event_type, entityId: row.entity_id, caseId: row.case_id == null ? null : Number(row.case_id), status: row.status, payload };
}

// The per-Deal file lease. Bitrix replaces a file field's whole list on update, so only one worker at a time may read-modify-write
// one Deal's files. Taken with a compare-and-swap on the database clock; the holder may extend its own lease. Returns true when held.
async function acquireFileLease(db, linkId, workerId, seconds) {
  const changed = await db.$executeRawUnsafe(
    `UPDATE bitrix_deal_links
     SET file_locked_by = ?, file_locked_until = UTC_TIMESTAMP(3) + INTERVAL ? SECOND, updated_at = UTC_TIMESTAMP(3)
     WHERE id = ? AND (file_locked_until IS NULL OR file_locked_until <= UTC_TIMESTAMP(3) OR file_locked_by = ?)`,
    workerId, seconds, linkId, workerId,
  );
  return Number(changed) === 1;
}

async function releaseFileLease(db, linkId, workerId) {
  await db.$executeRawUnsafe('UPDATE bitrix_deal_links SET file_locked_by = NULL, file_locked_until = NULL, updated_at = UTC_TIMESTAMP(3) WHERE id = ? AND file_locked_by = ?', linkId, workerId);
}

module.exports = {
  ATTACH_EVENT, REMOVE_EVENT, EVENT_TYPES, ENTITY_TYPE, attachKey, removeKey, entityOf,
  findCandidateIds, recoverExpiredLeases, recoveryFilter, findExpiredClaims, releaseExpiredClaim, loadEvent, acquireFileLease, releaseFileLease,
  // reused unchanged from the Deal-creation store
  claim: base.claim, markExternalCallStarted: base.markExternalCallStarted, writeResult: base.writeResult,
  MANUAL_REVIEW_PREFIX: base.MANUAL_REVIEW_PREFIX, normalizeCaseIds: base.normalizeCaseIds,
};
