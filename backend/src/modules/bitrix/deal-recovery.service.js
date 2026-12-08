// Manual recovery of a Private Charter or Commercial (Stretcher / Wheelchair) Deal event that did not complete. Decided by a person (superadmin), recorded
// in the append-only AuditLog, and designed so that it can never produce a second Deal for a Case:
//
//   mode "requeue"          the event FAILED BEFORE any Bitrix call (external_call_started_at is NULL: a mapping,
//                           eligibility or lease failure). The Case data is validated again; if the original problem
//                           is not corrected the request is refused. A NEW event (new key) is written.
//   mode "confirm_no_deal"  the event has call evidence (Bitrix refused definitively, or reconciliation ran its whole
//                           waiting period without a match). Bitrix is searched again first: a Deal that exists is a
//                           refusal (adopt it instead), and only a clean answer that there is no Deal (status "none")
//                           goes on, so an uncertain answer is refused. The person attests, with a reason, that they
//                           also checked in Bitrix. A NEW event (new key) is written.
//   mode "adopt_deal"       an ambiguous event in manual review, or a Private Charter event that was not sent because a
//                           Deal with its reference already existed. The person names the Bitrix Deal ID; Bitrix must
//                           confirm that this Deal carries the exact Case reference in the profile's category, and for
//                           Private Charter the Deal's identity is verified (private-charter-identity.js). The event
//                           is then completed and the link set, as reconciliation would have done.
//
// Never done here: the original event is never deleted, never reset to pending, and its last_error / call evidence
// are never changed (adopt only completes it, as M6 rule R1 does). An event with call evidence is never requeued by
// "requeue". An ambiguous event still being reconciled (no manual-review marker) cannot be touched at all.
//
// Duplicate protection: the replacement's idempotency key is derived from the original event
// (dealRecoveryIdempotencyKey) and is UNIQUE, so the database allows one replacement per event whatever happens.
// The original event row and every event of the Case are locked (SELECT ... FOR UPDATE) in one transaction, so two
// concurrent requests are serialised and the second sees the first one's replacement. A Case that already has an
// event waiting or running, or a Deal ID on its link, is refused.
//
// The reason is a CODE from a fixed list, not free text: the audit writer deliberately has no free-text column,
// so a patient detail cannot end up in the audit trail.
const { appendAuditLog } = require('../../common/audit/business-audit');
const { assertDealEligible, DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE, dealRecoveryIdempotencyKey } = require('./deal-outbox');
const { DealMappingError } = require('./bitrix-deal');
const { resolveProfile, eventProfileProblem, referenceFieldOf, PROFILE_TEST } = require('./bitrix-profiles');
const { buildProfileDealFields, linkProfileProblem } = require('./bitrix-profile-runtime');
const { MANUAL_REVIEW_PREFIX, PRECHECK_REFERENCE_EXISTS, READBACK_REVIEW, commercialDealEligibilityProblem } = require('./deal-outbox.store');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { readRunBinding, privateCharterDealProblem } = require('./private-charter-identity');
const { isCommercialDealKey } = require('./bitrix-config');
const { dealServiceFor, dealServiceStatus } = require('./deal-services');
const { isLiveTarget } = require('../../common/safety/commercial-live-targets');
const { isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { cutoffProblem } = require('./commercial-activation-cutoff');
const { isGuardedRecord, e2eRecordProblem, e2eRunProblem, e2eDealProblem, needsAdoptionCheck, adoptionProblem } = require('./commercial-e2e-identity');

const WHEELCHAIR_SERVICE_KEY = 'commercialair_wheelchair';

const MODES = ['requeue', 'confirm_no_deal', 'adopt_deal'];
const REASON_CODES = ['data_corrected', 'bitrix_issue_resolved', 'checked_in_bitrix', 'deal_found_in_bitrix'];
const ACTION_RECOVERY = 'bitrix.deal.recovery';
const ACTION_ADOPTED = 'bitrix.deal.adopted_manually';
const NO_MATCH_REVIEWS = [`${MANUAL_REVIEW_PREFIX}:no_match`, `${MANUAL_REVIEW_PREFIX}:lookup_uncertain`];

class RecoveryError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'RecoveryError';
    this.status = status;
    this.code = code;
  }
}
const refuse = (status, code, message) => new RecoveryError(status, code, message);

function validateInput({ actor, caseId, eventId, mode, reasonCode, dealId }) {
  if (!actor || actor.role !== 'superadmin') throw refuse(403, 'forbidden', 'Superadmin access required.');
  if (!Number.isInteger(actor.id) || actor.id <= 0) throw refuse(403, 'forbidden', 'A signed-in Admin is required.');
  if (!Number.isInteger(caseId) || caseId <= 0 || !Number.isInteger(eventId) || eventId <= 0) throw refuse(400, 'invalid_ids', 'caseId and eventId must be whole numbers.');
  if (!MODES.includes(mode)) throw refuse(400, 'invalid_mode', `mode must be one of: ${MODES.join(', ')}.`);
  if (typeof reasonCode !== 'string' || !REASON_CODES.includes(reasonCode)) {
    throw refuse(400, 'reason_required', `An explicit reasonCode is required: one of ${REASON_CODES.join(', ')}.`);
  }
  if (mode === 'adopt_deal' && !(typeof dealId === 'string' && /^[1-9]\d*$/.test(dealId))) {
    throw refuse(400, 'invalid_deal_id', 'dealId must be the Bitrix Deal ID as digits.');
  }
}

function liveTargetChanged(verifiedCase, lockedCase, env) {
  const before = verifiedCase && verifiedCase.serviceRequest;
  const after = lockedCase && lockedCase.serviceRequest;
  if (!isLiveTarget(before, env) && !isLiveTarget(after, env)) return false;
  if (!before || !after) return true;
  return lockedCase.serviceRequestId !== verifiedCase.serviceRequestId
    || after.id !== before.id
    || after.userId !== before.userId
    || after.serviceKey !== before.serviceKey
    || typeof after.patientName !== 'string'
    || typeof before.patientName !== 'string'
    || after.patientName.trim() !== before.patientName.trim()
    || lockedCase.referenceNumber !== verifiedCase.referenceNumber;
}

// Private Charter: what the Deal was compared with before the transaction must still be the same under the lock.
function privateCharterChanged(verifiedCase, lockedCase) {
  const before = verifiedCase.serviceRequest;
  const after = lockedCase.serviceRequest;
  return !after || after.id !== before.id || lockedCase.referenceNumber !== verifiedCase.referenceNumber || lockedCase.patientName !== verifiedCase.patientName
    || ['userId', 'serviceKey', 'referenceNumber', 'patientName', 'patientContact'].some((key) => after[key] !== before[key]);
}

function wheelchairCutoffError(request, env) {
  if (!request || request.serviceKey !== WHEELCHAIR_SERVICE_KEY) return null;
  if (!isProductionDataEnvironment(env)) return null;
  const problem = cutoffProblem(request, env);
  if (!problem) return null;
  const message = problem === 'commercial_wheelchair_activation_cutoff_missing_or_invalid'
    ? 'Commercial Wheelchair activation cutoff is not configured with a valid UTC timestamp.'
    : 'Commercial Wheelchair request was created before the configured activation cutoff.';
  return refuse(409, problem, message);
}

function writeAudit(tx, action, ctx) {
  return appendAuditLog(tx, {
    caseId: ctx.caseId, entityType: 'integration_outbox', entityId: ctx.eventId, action,
    actorType: 'admin', actorId: ctx.actor.id, actorRole: ctx.actor.role, source: 'admin_portal',
    isOverride: ctx.mode !== 'requeue', reasonCode: ctx.reasonCode,
    beforeData: ctx.before,
    afterData: {
      eventId: ctx.eventId, newEventId: ctx.newEventId, caseId: ctx.caseId, caseReference: ctx.caseRecord.referenceNumber,
      status: ctx.status, ...(ctx.dealId ? { bitrixDealId: ctx.dealId } : {}),
    },
    correlationId: `recovery:${ctx.eventId}`, idempotencyKey: `${action}:event:${ctx.eventId}`,
  });
}

async function recoverDealEvent({ prisma, api, env = process.env, actor, caseId, eventId, mode, reasonCode, dealId }) {
  validateInput({ actor, caseId, eventId, mode, reasonCode, dealId });

  // Read-only look first (no lock); everything is checked again under lock below.
  const first = await prisma.integrationOutbox.findUnique({ where: { id: eventId } });
  if (!first || first.eventType !== DEAL_CREATE_EVENT || first.caseId !== caseId) throw refuse(404, 'event_not_found', 'No such Deal event for this Case.');
  const caseForReference = await prisma.case.findUnique({ where: { id: caseId }, select: { referenceNumber: true, serviceRequestId: true, serviceRequest: { select: { id: true, userId: true, serviceKey: true, patientName: true } } } });
  if (!caseForReference) throw refuse(404, 'case_not_found', 'No such Case.');
  // Recovery works only in the profile the event was queued under (BITRIX_DEAL_PROFILE, no default): the lookup uses that profile's
  // category and reference field, so a Deal of the other pipeline can never be adopted or matched.
  const active = resolveProfile(env);
  if (!active) throw refuse(409, 'profile_not_configured', 'No Bitrix profile is configured (BITRIX_DEAL_PROFILE).');
  if (!referenceFieldOf(active)) throw refuse(409, 'reference_field_not_configured', 'The configured Bitrix profile has no usable Case reference field.');
  if (eventProfileProblem(first.payload, active)) throw refuse(409, 'profile_mismatch', 'This event belongs to a different Bitrix profile than the one configured.');

  // A Commercial event is handled only while its own service is switched on and usable: otherwise Bitrix is not contacted and nothing is written.
  const serviceKey = caseForReference.serviceRequest ? caseForReference.serviceRequest.serviceKey : null;
  if (isCommercialDealKey(serviceKey) && !dealServiceStatus(serviceKey, env).active) {
    throw refuse(409, 'service_not_active', 'The Bitrix Deal integration of this service is not switched on.');
  }

  // Bitrix is read BEFORE the transaction (never inside one).
  let found = null;
  let privateCharterCase = null; // the record a Private Charter Deal was verified against
  if (mode !== 'requeue') {
    // A Commercial lookup names its service, so the API checks that service's switch and not Private Charter's.
    const options = { env, ...(isCommercialDealKey(serviceKey) && { serviceKey }) };
    // Private Charter searches every category: a Deal that was moved still counts.
    const lookup = { ...options, ...(active.name !== PROFILE_TEST && { profile: active }), ...(serviceKey === PRIVATE_CHARTER_KEY && { anyCategory: true }) };
    found = await api.findDealsByReference(caseForReference.referenceNumber, lookup);
    const exists = found.status === 'single' || found.status === 'multiple';
    // Only a clean "none" allows a replacement event: an uncertain answer may hide the Deal, and a second one would be created.
    if (mode === 'confirm_no_deal' && found.status !== 'none') {
      if (exists) throw refuse(409, 'deal_exists_in_bitrix', 'Bitrix already has a Deal with this reference. Adopt it instead of creating another.');
      throw refuse(409, 'lookup_not_conclusive', 'Bitrix did not confirm that no Deal exists for this reference. Nothing was done; try again later.');
    }
    if (mode === 'adopt_deal' && !(exists && found.dealIds.includes(dealId))) {
      throw refuse(409, 'deal_not_confirmed', 'Bitrix did not confirm this Deal for the Case reference.');
    }
    // Configured production, a real patient: a development E2E Deal with this reference is never adopted, and an unreadable Deal is not adopted either.
    if (mode === 'adopt_deal' && needsAdoptionCheck(caseForReference.serviceRequest, env)) {
      let read = null;
      try { read = await api.getDeal(dealId, options); } catch { /* handled as unreadable */ }
      const problem = !read || read.status !== 'ok' ? 'deal_unreadable' : adoptionProblem(read.deal, dealId);
      if (problem) throw refuse(409, 'deal_not_confirmed', `Bitrix did not confirm that this Deal may be adopted (${problem}).`);
    }
    // Private Charter (private-charter-identity.js): the reference alone never authorizes adoption.
    if (mode === 'adopt_deal' && serviceKey === PRIVATE_CHARTER_KEY) {
      privateCharterCase = await prisma.case.findUnique({ where: { id: caseId }, include: { serviceRequest: true } });
      const run = await readRunBinding(prisma, privateCharterCase.serviceRequest, env);
      let read = null;
      try { read = await api.getDeal(dealId, options); } catch { /* handled as unreadable */ }
      const problem = !read || read.status !== 'ok' ? 'deal_unreadable'
        : privateCharterDealProblem({ profile: active, caseRecord: privateCharterCase, dealId, deal: read.deal, run });
      if (problem) throw refuse(409, 'deal_identity_not_verified', `This Deal is not verified as this Case's Deal (${problem}).`);
    }
    // A guarded Commercial E2E record (commercial-e2e-identity.js): the reference alone never authorizes adoption.
    if (mode === 'adopt_deal' && isGuardedRecord(caseForReference.serviceRequest, env)) {
      let problem = found.status === 'single' ? await e2eRunProblem(prisma, caseForReference.serviceRequest, env) : 'e2e_reference_ambiguous';
      if (!problem) {
        const read = await api.getDeal(dealId, options);
        problem = read.status !== 'ok' ? 'e2e_deal_unreadable'
          : e2eDealProblem({ request: caseForReference.serviceRequest, reference: caseForReference.referenceNumber, dealId, deal: read.deal, env });
      }
      if (problem) throw refuse(409, 'e2e_identity_not_verified', `This Deal is not verified as this test run's Deal (${problem}).`);
    }
  }

  return prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw`
      SELECT id, status, case_id, last_error, external_call_started_at, locked_by FROM integration_outbox WHERE id = ${eventId} FOR UPDATE`;
    if (!row || Number(row.case_id) !== caseId) throw refuse(404, 'event_not_found', 'No such Deal event for this Case.');
    const all = await tx.$queryRaw`
      SELECT id, status, event_type, idempotency_key FROM integration_outbox
      WHERE entity_type = ${DEAL_ENTITY_TYPE} AND entity_id = ${String(caseId)} ORDER BY id FOR UPDATE`;

    const replacementKey = dealRecoveryIdempotencyKey(caseId, eventId);
    const existing = all.find((event) => event.idempotency_key === replacementKey);
    if (existing) throw refuse(409, 'already_recovered', `This event already has a replacement (event ${existing.id}).`);
    if (all.some((event) => event.event_type === DEAL_CREATE_EVENT && ['pending', 'processing'].includes(event.status))) {
      throw refuse(409, 'event_in_flight', 'A Deal event for this Case is already waiting or running.');
    }

    const caseRecord = await tx.case.findUnique({ where: { id: caseId }, include: { serviceRequest: true, bitrixDealLink: true } });
    const request = caseRecord && caseRecord.serviceRequest;
    const commercial = isCommercialDealKey(request && request.serviceKey);
    // The service whose switch was checked before Bitrix was read must still be the Case's service.
    if (commercial && request.serviceKey !== serviceKey) throw refuse(409, 'event_changed', 'The Case changed; nothing was done.');
    try {
      if (!commercial) assertDealEligible(caseRecord, request);
      // Adopting links a Deal that already exists, so a closed Case does not stop it; the modes that lead to a new Deal refuse a closed Case.
      else if (commercialDealEligibilityProblem(caseRecord, request, { allowClosed: mode === 'adopt_deal' })) throw new Error('not eligible');
    } catch {
      throw refuse(409, 'not_eligible', 'The Case is not eligible for a Bitrix Deal.');
    }
    // The record verified against Bitrix must still be the same under the lock.
    if (mode === 'adopt_deal' && (e2eRecordProblem(request, env) || liveTargetChanged(caseForReference, caseRecord, env)
      || (privateCharterCase && privateCharterChanged(privateCharterCase, caseRecord)))) {
      throw refuse(409, 'event_changed', 'The Case changed; nothing was done.');
    }
    const link = caseRecord.bitrixDealLink;
    if (!link) throw refuse(409, 'deal_link_missing', 'The Case has no Deal link.');
    if (linkProfileProblem(link, active)) throw refuse(409, 'profile_mismatch', 'The Case\'s Deal link belongs to a different Bitrix profile.');
    const evidence = row.external_call_started_at != null;
    const lastError = String(row.last_error || '');
    const inManualReview = row.status === 'ambiguous' && lastError.startsWith(MANUAL_REVIEW_PREFIX);
    // A Private Charter Deal that was created but not verified is already on the link: adopting exactly that Deal (verified above) closes its event.
    const createdUnverified = mode === 'adopt_deal' && serviceKey === PRIVATE_CHARTER_KEY && inManualReview
      && lastError.startsWith(`${MANUAL_REVIEW_PREFIX}:${READBACK_REVIEW}:`) && link.bitrixDealId === dealId;
    if (link.bitrixDealId && !createdUnverified) throw refuse(409, 'deal_already_linked', 'The Case already has a Bitrix Deal.');
    const base = { actor, caseId, eventId, mode, reasonCode, caseRecord, before: { eventId, status: row.status } };

    if (mode === 'adopt_deal') {
      const foundBeforeSending = !commercial && !evidence && row.status === 'failed' && lastError === PRECHECK_REFERENCE_EXISTS;
      if (!inManualReview && !foundBeforeSending) {
        throw refuse(409, 'reconciliation_required', 'Only an ambiguous event that reconciliation could not settle (manual review) can be resolved by adopting a Deal.');
      }
      if (lastError.startsWith(`${MANUAL_REVIEW_PREFIX}:deal_id_already_linked`)) throw refuse(409, 'deal_id_already_linked', 'That Deal is linked to another Case.');
      const changed = await tx.$executeRaw`
        UPDATE integration_outbox
        SET status = 'completed', completed_at = UTC_TIMESTAMP(3), locked_by = NULL, locked_until = NULL, updated_at = UTC_TIMESTAMP(3)
        WHERE id = ${eventId} AND status = ${row.status} AND locked_by IS NULL`;
      if (Number(changed) !== 1) throw refuse(409, 'event_changed', 'The event changed; nothing was done.');
      try {
        await tx.bitrixDealLink.update({
          where: { caseId },
          data: {
            bitrixDealId: dealId, categoryId: String(active.categoryId), profile: active.name, stageId: found.stageId ?? null, syncStatus: 'synced',
            lastSyncedAt: new Date(), lastAttemptAt: new Date(), lastError: null,
          },
        });
      } catch (err) {
        if (err && err.code === 'P2002') throw refuse(409, 'deal_id_already_linked', 'That Deal is linked to another Case.');
        throw err;
      }
      await writeAudit(tx, ACTION_ADOPTED, { ...base, newEventId: null, status: 'completed', dealId });
      return { mode, eventId, newEventId: null, status: 'completed', bitrixDealId: dealId };
    }

    if (mode === 'requeue') {
      if (evidence) throw refuse(409, 'external_call_evidence', 'A Bitrix call was started for this event. It cannot be requeued; use reconciliation or confirm_no_deal.');
      if (row.status !== 'failed') throw refuse(409, 'not_failed', 'Only a failed event can be requeued.');
    } else {
      const bitrixRefusal = row.status === 'failed' && lastError.startsWith('Bitrix24 Deal call:');
      const noMatchReview = inManualReview && NO_MATCH_REVIEWS.some((prefix) => lastError.startsWith(prefix));
      if (!evidence) throw refuse(409, 'use_requeue', 'No Bitrix call was made for this event; use requeue.');
      if (!bitrixRefusal && !noMatchReview) {
        throw refuse(409, 'not_recoverable', 'This event cannot be replaced: reconciliation has not finished, or a Deal may exist.');
      }
    }

    // Production-data Wheelchair recovery modes that create a replacement Deal event fail closed before mapping or outbox writes.
    const cutoffError = wheelchairCutoffError(request, env);
    if (cutoffError) throw cutoffError;

    // The original problem must be gone: the CURRENT Case data must now map to a valid Deal.
    try {
      const buildFields = commercial ? dealServiceFor(request.serviceKey).buildFields : buildProfileDealFields;
      buildFields(active, caseRecord, request);
    } catch (err) {
      if (err instanceof DealMappingError) throw refuse(422, 'not_corrected', `The Case data still cannot be sent (${err.code}). Correct it first.`);
      throw err;
    }

    let created;
    try {
      created = await tx.integrationOutbox.create({
        data: {
          eventType: DEAL_CREATE_EVENT, entityType: DEAL_ENTITY_TYPE, entityId: String(caseId), caseId, idempotencyKey: replacementKey,
          payload: { caseId, serviceRequestId: caseRecord.serviceRequestId, recoveryOf: eventId, profile: active.name },
          status: 'pending', nextAttemptAt: new Date(0), // the epoch: due at once, with no application clock involved
          correlationId: `recovery:${eventId}`,
        },
      });
    } catch (err) {
      if (err && err.code === 'P2002') throw refuse(409, 'already_recovered', 'This event already has a replacement.');
      throw err;
    }
    await tx.bitrixDealLink.update({ where: { caseId }, data: { syncStatus: 'pending', lastError: null } });
    await writeAudit(tx, ACTION_RECOVERY, { ...base, newEventId: created.id, status: 'pending' });
    return { mode, eventId, newEventId: created.id, status: 'pending' };
  });
}

module.exports = { recoverDealEvent, RecoveryError, MODES, REASON_CODES, ACTION_RECOVERY, ACTION_ADOPTED };
