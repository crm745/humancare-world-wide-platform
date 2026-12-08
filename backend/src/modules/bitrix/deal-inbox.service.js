// Processes stored Bitrix24 Deal events (integration_inbox) into Case stage changes. See bitrix-inbound.controller.js
// for how they arrive. NOTHING in a stored event is trusted: for each one the Deal is READ from Bitrix, and it is
// applied only when every check below agrees.
//
// SERVICES: Private Charter, and Commercial Airlines (Stretcher and Wheelchair, one flow, actual pipeline only, switched by
// BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED). Corporate Cases have no Deal and are never touched.
//
// PRIVATE CHARTER applies each approved stage as it arrives, in both pipelines: no settlement check, no review, no forward-only rule, and its own stage
// table (bitrix-profiles.js ACTUAL_STAGES, bitrix-deal-stages.js).
//
// COMMERCIAL ONLY (actual pipeline, COMMERCIAL_STAGES): stages only move FORWARD (skipping ahead is fine, going back is ignored); a Bitrix stage never
// lowers a Case status an Admin set higher; "Confirmed", "Invoice" and WON are not proof of payment. WON completes the Case only when HumanCare's payment
// records show full settlement; otherwise the Case stays open under review, without the patient being told it completed. LOST never closes or cancels it
// but puts it under review. While a review is open (see deal-review.js) WON is never applied.
//
// Per event, in order:
//   1. The exact Deal ID (text) must be linked to a Case through BitrixDealLink (the only mapping; never a name,
//      phone number or anything personal). The Case must be eligible (Commercial: outside production only E2E-TEST records). A Deal that is not
//      linked yet is retried for a while (our own create may still be saving its link), then quarantined; in the actual
//      profile it is not offered and waits for the link.
//   2. crm.deal.get: the Deal's ID, CATEGORY_ID and Case reference field must equal the link's Deal ID, the active
//      profile's category and the Case's exact reference, and its Required Service must fit the service and travel type,
//      or the event is quarantined.
//   3. The Deal's STAGE_ID must be an approved stage of the profile (bitrix-profiles.js, bitrix-deal-stages.js). An unknown or obsolete
//      stage, or a Deal Lost whose reason is not Patient Cancelled (5914), is quarantined, never guessed.
//   4. One transaction, with the Case row locked (SELECT ... FOR UPDATE): decide (stale / already applied / no change /
//      Case already closed / apply), write the fenced inbox result FIRST (0 rows = lease lost, everything rolls back),
//      then the Case change (compare-and-swap on stage_version), the stage event, the link, the fixed-message patient
//      Notification and the AuditLog entry. A failure anywhere rolls the whole transaction back: no partial Case.
//      For a patient-visible stage the notification's PUSH DELIVERIES are queued in the same transaction (notifications/push-delivery-enqueue.js), only for a
//      newly created notification. This service sends nothing and reads no push token: the push delivery worker (off unless PUSH_DELIVERY_ENABLED=true) sends them later.
//   5. Nothing happens after commit.
//
// QUARANTINE = the inbox row ends 'ignored' with last_error "quarantined:<code>" plus an AuditLog entry
// (bitrix.deal.inbound_quarantined). The Case is not touched and the patient is not notified. A transient problem
// (Bitrix unreachable) is retried with a growing delay, then ends 'failed' with an audit entry.
// Inbound events never create a Case, Deal or Lead.
const os = require('os');
const crypto = require('crypto');
const { prisma: defaultPrisma } = require('../../db/prisma');
const { isQuotationSyncActive, isCommercialDealKey } = require('./bitrix-config');
const { DEAL_SERVICES, inboundServiceKeys, serviceCapabilityStatus } = require('./deal-services');
const { serviceValueProblem } = require('./deal-document-safeguards');
const { commercialDealEligibilityProblem } = require('./deal-outbox.store');
const { testMarkerProblem } = require('../../common/safety/test-data-marker');
const { LOST_REVIEW, WON_REVIEW, ACTION_LOST_REQUIRED, ACTION_WON_REQUIRED, isReviewStatus } = require('./deal-review');
const { caseSettlement } = require('../payments/case-settlement');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { gatewayForPass } = require('./queue/dispatcher');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const { assertDealEligible } = require('./deal-outbox');
const { detectAndEnqueueQuotationSync } = require('./quotation-outbox');
const { quotationCaseProblem } = require('../quotations/quotation-eligibility');
const { resolveProfile, activeProfileName, PROFILE_ACTUAL, ACTUAL_STAGE_LOST, commercialStageRank, commercialKeyRank } = require('./bitrix-profiles');
const { linkProfileProblem, dealProblem, lookupProfileStage } = require('./bitrix-profile-runtime');
const bitrixDealApi = require('./bitrix-deal.api');
const defaultStore = require('./deal-inbox.store');
const { LOST_REASON_FIELD } = require('./bitrix-deal-stages');
const { privateCharterReadProblem } = require('./private-charter-identity');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { createPatientNotification } = require('../notifications/notification-core');
const { enqueuePushDeliveries } = require('../notifications/push-delivery-enqueue');
const { suppressionReason, SYNTHETIC_IDENTITY_PREFIX } = require('../notifications/push-delivery.config');

const LEASE_SECONDS = 120;
const MAX_ATTEMPTS = 8;
const NOT_LINKED_RETRIES = 5; // test profile: a Deal we just created may not have its link saved yet
const NOT_LINKED_DELAY_SECONDS = 15 * 60; // actual profile: an unlinked event is not offered; this only applies if it is processed directly
const BATCH_SIZE = 10;
const SAME_SECOND_DELAY_SECONDS = 30;
const ACTUAL_STAGE_WON = 'WON';
const CLOSED_STATUSES = new Set(['completed', 'cancelled']);
// How far a Case status has got; in the actual pipeline a Bitrix stage never moves it back. (A cancelled Case is closed and never reaches this.)
const STATUS_RANK = { submitted: 0, scheduled: 1, in_progress: 2, completed: 3 };
const statusRank = (status) => (Object.prototype.hasOwnProperty.call(STATUS_RANK, status) ? STATUS_RANK[status] : -1);
const retryDelay = (attempts) => Math.min(60 * attempts, 900);

class LeaseLostError extends Error {
  constructor() { super('The inbox lease was lost; nothing was written.'); this.name = 'LeaseLostError'; }
}
class ConcurrentChangeError extends Error {
  constructor() { super('The Case changed during processing; nothing was written.'); this.name = 'ConcurrentChangeError'; }
}

const makeWorkerId = () => `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`.slice(0, 64);

// `enqueuePush(tx, notification)` queues the patient's push deliveries inside the stage transaction. A run that must never queue them (a scoped or synthetic
// detection, an operator script with --no-push) passes `suppressedEnqueuePush` explicitly. The old `push` option (a direct sender) is gone: a caller that still
// passes it meant "no push", and silently ignoring it would queue deliveries, so it is refused loudly instead.
function buildContext(overrides = {}) {
  if (Object.prototype.hasOwnProperty.call(overrides, 'push')) {
    throw new Error('deal-inbox: the "push" option was replaced by "enqueuePush"; pass suppressedEnqueuePush to queue no push deliveries.');
  }
  const ctx = {
    prisma: defaultPrisma, store: defaultStore, api: bitrixDealApi, env: process.env, log: console,
    enqueuePush: enqueuePushDeliveries, lostReasonField: LOST_REASON_FIELD, workerId: makeWorkerId(), ...overrides,
  };
  if (typeof ctx.enqueuePush !== 'function') ctx.enqueuePush = enqueuePushDeliveries; // undefined = the default, never "nothing"
  return ctx;
}

// A test, scoped, integration or synthetic run, or a synthetic E2E patient identity, never gets push deliveries queued (the in-app notification is
// unaffected). The same rules the delivery worker applies when it sends (push-delivery.config.js). This is the ENVIRONMENT guard; a caller that must
// suppress for another reason (a scoped detection) passes suppressedEnqueuePush, which does not depend on the environment at all.
function pushMayBeQueued(ctx, serviceRequest) {
  if (suppressionReason(ctx.env)) return false;
  const name = serviceRequest && typeof serviceRequest.patientName === 'string' ? serviceRequest.patientName : '';
  return !name.startsWith(SYNTHETIC_IDENTITY_PREFIX);
}

const requestStatusFor = (status) => (status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled' : status === 'submitted' ? 'submitted' : 'in_progress');

function auditEntry(action, claim, { code, caseRecord = null, extra = {} }) {
  return {
    caseId: caseRecord ? caseRecord.id : null, entityType: 'integration_inbox', entityId: claim.id, action,
    actorType: 'bitrix', source: 'bitrix_webhook', reasonCode: code,
    afterData: {
      inboxEventId: claim.id, bitrixDealId: claim.dealId,
      ...(caseRecord ? { caseId: caseRecord.id, caseReference: caseRecord.referenceNumber } : {}), ...extra,
    },
    correlationId: `inbox:${claim.id}`, idempotencyKey: `${action}:inbox:${claim.id}`,
  };
}

// ---- results that do not change a Case ---------------------------------------------------------------------------
async function finish(ctx, claim, { status, code, delaySeconds = 0, audit = null }) {
  try {
    await ctx.prisma.$transaction(async (tx) => {
      const written = await ctx.store.writeResult(tx, claim, { status, lastError: code, delaySeconds });
      if (written !== 1) throw new LeaseLostError();
      if (audit) await appendAuditLog(tx, audit);
    });
    return true;
  } catch (err) {
    if (err instanceof LeaseLostError) { ctx.log.warn(`[deal-inbox] event ${claim.id}: lease lost, result not recorded.`); return false; }
    throw err;
  }
}

async function quarantine(ctx, claim, code, caseRecord = null, extra = {}) {
  ctx.log.error(`[ALERT] Bitrix24 inbound Deal event ${claim.id} (deal ${claim.dealId}) quarantined: ${code}`);
  return finish(ctx, claim, {
    status: 'ignored', code: `quarantined:${code}`,
    audit: auditEntry('bitrix.deal.inbound_quarantined', claim, { code: `quarantine:${code}`, caseRecord, extra }),
  });
}

async function retryLater(ctx, claim, code, caseRecord = null) {
  if (claim.attempts >= MAX_ATTEMPTS) {
    ctx.log.error(`[ALERT] Bitrix24 inbound Deal event ${claim.id} (deal ${claim.dealId}) failed after ${claim.attempts} attempts: ${code}`);
    return finish(ctx, claim, { status: 'failed', code, audit: auditEntry('bitrix.deal.inbound_failed', claim, { code: `failed:${code}`, caseRecord }) });
  }
  return finish(ctx, claim, { status: 'received', code, delaySeconds: retryDelay(claim.attempts) });
}

// ---- applying a stage --------------------------------------------------------------------------------------------
async function applyStage(ctx, claim, caseRecord, deal, entry, modifiedAt, commercial) {
  const stageId = deal.STAGE_ID;
  const idemKey = `bitrix.deal.stage:${claim.dealId}:${stageId}:${modifiedAt.toISOString()}`;
  let outcome;

  await ctx.prisma.$transaction(async (tx) => {
    const [current] = await tx.$queryRaw`SELECT id, status, charter_stage, stage_version FROM cases WHERE id = ${caseRecord.id} FOR UPDATE`;
    if (!current) throw new ConcurrentChangeError();
    const link = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
    const previousStage = current.charter_stage ?? null;
    const previousStatus = current.status;
    const closeInbox = (status, code) => ctx.store.writeResult(tx, claim, { status, lastError: code });
    const requireFence = (written) => { if (written !== 1) throw new LeaseLostError(); };

    // (a) The same transition was already applied (a repeated or concurrent delivery).
    const already = await tx.caseStageEvent.findFirst({ where: { caseId: caseRecord.id, idempotencyKey: idemKey }, select: { id: true } });
    // (b) An older state than the last one applied: never move the Case backwards.
    const stale = link && link.externalModifiedAt && modifiedAt.getTime() < new Date(link.externalModifiedAt).getTime();
    const statusHeld = (status) => commercial && statusRank(status) <= statusRank(previousStatus);
    const sameState = previousStage === entry.key && (entry.status === null || entry.status === previousStatus || statusHeld(entry.status));
    const closed = CLOSED_STATUSES.has(previousStatus);
    // Backward: the incoming stage is before the furthest one this Case or its Deal link has already reached.
    // A WON that was held (not applied) does not count as reached: the Case never got there.
    const linkRank = link && link.stageId !== ACTUAL_STAGE_WON ? commercialStageRank(link.stageId) : -1;
    const backward = commercial && commercialStageRank(stageId) < Math.max(commercialKeyRank(previousStage), linkRank);
    const underReview = Boolean(commercial && link && isReviewStatus(link.syncStatus));
    const syncStatus = underReview ? link.syncStatus : 'synced'; // only a Superadmin ends a review

    const ignore = async (code) => {
      requireFence(await closeInbox('ignored', `ignored:${code}`));
      await appendAuditLog(tx, auditEntry('bitrix.deal.inbound_ignored', claim, { code: `ignored:${code}`, caseRecord, extra: { bitrixStageId: stageId } }));
      outcome = { result: 'ignored', code };
    };

    // (b2) Bitrix's modified time has one-second precision. A DIFFERENT stage with exactly the same modified time as
    // the last one applied cannot be ordered against it (two readers could have crossed). The first time, look again
    // after a short wait; the second read is later than any reader that was in flight, so it is applied.
    const sameSecondConflict = !already && link && link.externalModifiedAt && link.stageId && link.stageId !== stageId
      && modifiedAt.getTime() === new Date(link.externalModifiedAt).getTime() && claim.attempts < 2;

    if (already) return ignore('already_applied');
    if (stale) return ignore('stale_event');
    if (sameSecondConflict) {
      requireFence(await ctx.store.writeResult(tx, claim, { status: 'received', lastError: 'same_second_conflict', delaySeconds: SAME_SECOND_DELAY_SECONDS }));
      outcome = { result: 'deferred', code: 'same_second_conflict' };
      return undefined;
    }
    if (sameState) {
      requireFence(await closeInbox('ignored', 'ignored:no_change'));
      await tx.bitrixDealLink.update({ where: { caseId: caseRecord.id }, data: { stageId, externalModifiedAt: modifiedAt, lastSyncedAt: new Date(), syncStatus, lastError: null } });
      await appendAuditLog(tx, auditEntry('bitrix.deal.inbound_ignored', claim, { code: 'ignored:no_change', caseRecord, extra: { bitrixStageId: stageId } }));
      outcome = { result: 'ignored', code: 'no_change' };
      return undefined;
    }
    if (closed) {
      // A completed or cancelled Case is never reopened or changed by an inbound event: a person decides.
      requireFence(await closeInbox('ignored', 'quarantined:case_already_closed'));
      await appendAuditLog(tx, auditEntry('bitrix.deal.inbound_quarantined', claim, { code: 'quarantine:case_already_closed', caseRecord, extra: { bitrixStageId: stageId } }));
      outcome = { result: 'quarantined', code: 'case_already_closed' };
      return undefined;
    }

    if (backward) return ignore('backward_stage'); // the link keeps the furthest stage it applied
    if (entry.status === 'completed' && underReview) {
      // Nothing completes a Case while a review is open: a person decides.
      const code = link.syncStatus === LOST_REVIEW ? 'completed_during_lost_review' : 'completed_during_won_review';
      requireFence(await closeInbox('ignored', `quarantined:${code}`));
      await appendAuditLog(tx, auditEntry('bitrix.deal.inbound_quarantined', claim, { code: `quarantine:${code}`, caseRecord, extra: { bitrixStageId: stageId } }));
      outcome = { result: 'quarantined', code };
      return undefined;
    }
    if (commercial && entry.status === 'completed') {
      // Bitrix's WON is not proof of payment. Read under the Case lock, which every payment writer takes too.
      const settlement = await caseSettlement(tx, caseRecord.id);
      if (!settlement.settled) {
        // The same held WON again (the Deal was edited after a Superadmin settled the review): nothing new to ask.
        if (link && link.stageId === stageId) {
          await ignore('no_change');
          await tx.bitrixDealLink.update({ where: { caseId: caseRecord.id }, data: { externalModifiedAt: modifiedAt, lastSyncedAt: new Date() } });
          return undefined;
        }
        requireFence(await closeInbox('processed', null));
        await tx.bitrixDealLink.update({ where: { caseId: caseRecord.id }, data: { stageId, externalModifiedAt: modifiedAt, lastSyncedAt: new Date(), syncStatus: WON_REVIEW, lastError: null } });
        await appendAuditLog(tx, {
          caseId: caseRecord.id, entityType: 'case', entityId: String(caseRecord.id), action: ACTION_WON_REQUIRED, actorType: 'bitrix', source: 'bitrix_webhook', reasonCode: settlement.code,
          afterData: { caseId: caseRecord.id, caseReference: caseRecord.referenceNumber, status: previousStatus, bitrixStageId: stageId, bitrixDealId: claim.dealId, inboxEventId: claim.id },
          correlationId: `inbox:${claim.id}`, idempotencyKey: `won_review:${claim.dealId}:${modifiedAt.toISOString()}`,
        });
        outcome = { result: 'review', code: 'won_unsettled', alert: true };
        return undefined;
      }
    }

    // (c) Apply. The inbox result is written first, so a lost lease rolls everything else back.
    requireFence(await closeInbox('processed', null));
    const nextStatus = entry.status === null || statusHeld(entry.status) ? previousStatus : entry.status;
    const nextVersion = Number(current.stage_version) + 1;
    const changed = await tx.case.updateMany({
      where: { id: caseRecord.id, stageVersion: Number(current.stage_version) },
      data: { charterStage: entry.key, status: nextStatus, stageVersion: { increment: 1 }, ...(CLOSED_STATUSES.has(nextStatus) ? { closedAt: new Date() } : {}) },
    });
    if (changed.count !== 1) throw new ConcurrentChangeError();
    const stageEvent = await tx.caseStageEvent.create({
      data: {
        caseId: caseRecord.id, stage: entry.key, note: null, previousStage, actorType: 'bitrix', actorId: null, source: 'bitrix_webhook',
        reasonCode: `bitrix:${stageId}`, idempotencyKey: idemKey, externalModifiedAt: modifiedAt,
      },
    });
    if (entry.status !== null && entry.status === nextStatus) {
      await tx.serviceRequest.update({ where: { id: caseRecord.serviceRequest.id }, data: { status: requestStatusFor(nextStatus) } });
    }
    await tx.bitrixDealLink.update({ where: { caseId: caseRecord.id }, data: { stageId, externalModifiedAt: modifiedAt, lastSyncedAt: new Date(), syncStatus, lastError: null } });
    if (entry.patientVisible && entry.message) {
      // Through the central core, inside this transaction: a failure rolls the whole stage change back. The profile's
      // `message` only decides WHETHER to notify; the title and body are the catalogue's fixed text. The stage event just
      // written is the stable event reference. The push deliveries are queued right after it, in the SAME transaction, only for a newly
      // created notification: a replay (created: false) queues nothing, and a failure to queue rolls the whole stage change back too.
      const serviceRequest = caseRecord.serviceRequest;
      const created = await createPatientNotification({
        recipientId: serviceRequest.userId,
        kind: 'stage_update',
        caseId: caseRecord.id,
        serviceRequestId: serviceRequest.id,
        eventRef: `cse${stageEvent.id}`,
        data: { screen: 'request', entityType: 'service_request', entityId: serviceRequest.id },
      }, { tx });
      if (created.created && pushMayBeQueued(ctx, serviceRequest)) await ctx.enqueuePush(tx, created.notification);
    }
    await appendAuditLog(tx, {
      caseId: caseRecord.id, entityType: 'case', entityId: caseRecord.id, action: 'bitrix.deal.stage_synced',
      actorType: 'bitrix', source: 'bitrix_webhook', reasonCode: `stage:${entry.key}`,
      beforeData: { charterStage: previousStage, status: previousStatus, stageVersion: Number(current.stage_version) },
      afterData: {
        charterStage: entry.key, status: nextStatus, stageVersion: nextVersion, bitrixStageId: stageId, bitrixDealId: claim.dealId,
        caseId: caseRecord.id, caseReference: caseRecord.referenceNumber, inboxEventId: claim.id,
      },
      correlationId: `inbox:${claim.id}`, idempotencyKey: idemKey,
    });
    outcome = { result: 'applied', stage: entry.key };
    return undefined;
  });
  if (outcome.alert) ctx.log.error(`[ALERT] Bitrix24 Deal ${claim.dealId} of Case ${caseRecord.referenceNumber} is WON without full payment: the Case stays open for review.`);
  return outcome;
}

// ---- Deal Lost (actual pipeline): the Case stays as it is and goes to an Admin -----------------------------------
async function applyLost(ctx, claim, caseRecord, deal, modifiedAt) {
  const stageId = deal.STAGE_ID;
  let outcome;
  await ctx.prisma.$transaction(async (tx) => {
    const [current] = await tx.$queryRaw`SELECT id, status, charter_stage, stage_version FROM cases WHERE id = ${caseRecord.id} FOR UPDATE`;
    if (!current) throw new ConcurrentChangeError();
    const link = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
    const lastModified = link && link.externalModifiedAt ? new Date(link.externalModifiedAt).getTime() : null;
    const done = async (status, lastError, result, code, action) => {
      if ((await ctx.store.writeResult(tx, claim, { status, lastError })) !== 1) throw new LeaseLostError();
      if (action) await appendAuditLog(tx, auditEntry(action, claim, { code: lastError, caseRecord, extra: { bitrixStageId: stageId } }));
      outcome = { result, code };
    };
    if (lastModified !== null && modifiedAt.getTime() < lastModified) return done('ignored', 'ignored:stale_event', 'ignored', 'stale_event', 'bitrix.deal.inbound_ignored');
    if (lastModified === modifiedAt.getTime() && link.stageId && link.stageId !== stageId && claim.attempts < 2) {
      if ((await ctx.store.writeResult(tx, claim, { status: 'received', lastError: 'same_second_conflict', delaySeconds: SAME_SECOND_DELAY_SECONDS })) !== 1) throw new LeaseLostError();
      outcome = { result: 'deferred', code: 'same_second_conflict' };
      return undefined;
    }
    if (CLOSED_STATUSES.has(current.status)) return done('ignored', 'quarantined:case_already_closed', 'quarantined', 'case_already_closed', 'bitrix.deal.inbound_quarantined');
    // Already Lost on the last look (an edit of a lost Deal, or one an Admin has already settled): nothing new to ask.
    const known = Boolean(link && link.stageId === stageId);
    const underReview = Boolean(link && link.syncStatus === LOST_REVIEW);
    const open = !known && !underReview;
    await done(known ? 'ignored' : 'processed', known ? 'ignored:no_change' : null, known ? 'ignored' : 'review', known ? 'no_change' : 'deal_lost', known ? 'bitrix.deal.inbound_ignored' : null);
    // Back to Lost while the review is still open: no second alert, but the move is kept in the history.
    if (!known && underReview) await appendAuditLog(tx, auditEntry('bitrix.deal.lost_again_under_review', claim, { code: 'review:already_open', caseRecord, extra: { bitrixStageId: stageId } }));
    await tx.bitrixDealLink.update({
      where: { caseId: caseRecord.id },
      // Any other open review (a refund, a held WON) is kept: only a Superadmin ends one.
      data: { stageId, externalModifiedAt: modifiedAt, lastSyncedAt: new Date(), syncStatus: open || underReview ? LOST_REVIEW : link && isReviewStatus(link.syncStatus) ? link.syncStatus : 'synced', lastError: null },
    });
    if (open) {
      await appendAuditLog(tx, {
        caseId: caseRecord.id, entityType: 'case', entityId: String(caseRecord.id), action: ACTION_LOST_REQUIRED, actorType: 'bitrix', source: 'bitrix_webhook', reasonCode: 'deal_lost',
        afterData: { caseId: caseRecord.id, caseReference: caseRecord.referenceNumber, status: current.status, bitrixStageId: stageId, bitrixDealId: claim.dealId, inboxEventId: claim.id },
        correlationId: `inbox:${claim.id}`, idempotencyKey: `lost_review:${claim.dealId}:${modifiedAt.toISOString()}`,
      });
      outcome.alert = true;
    }
    return undefined;
  });
  // After the commit only, so the line is never written for something that rolled back.
  if (outcome.alert) ctx.log.error(`[ALERT] Bitrix24 Deal ${claim.dealId} of Case ${caseRecord.referenceNumber} is Lost: review required; quotation acceptance and payment are blocked.`);
  return outcome;
}

// ---- one event ---------------------------------------------------------------------------------------------------
async function processInboxEvent(ctx, claim) {
  // The profile this processor works for (BITRIX_DEAL_PROFILE, no default). It decides the category, the reference field and the stage table.
  const active = resolveProfile(ctx.env);
  if (!active) {
    ctx.log.error(`[deal-inbox] event ${claim.id}: not processed (profile_not_configured).`);
    return false;
  }
  const link = await ctx.prisma.bitrixDealLink.findUnique({
    where: { bitrixDealId: claim.dealId },
    include: { case: { include: { serviceRequest: true } } },
  });
  if (!link) {
    // Actual profile (the only one Commercial uses): never dropped, the event waits for the link however long that takes. Test profile: as before.
    if (active.name === PROFILE_ACTUAL) return finish(ctx, claim, { status: 'received', code: 'waiting_for_link', delaySeconds: NOT_LINKED_DELAY_SECONDS });
    return claim.attempts < NOT_LINKED_RETRIES ? retryLater(ctx, claim, 'deal_not_linked_yet') : quarantine(ctx, claim, 'deal_not_linked');
  }
  // A Deal of the other profile is never touched: the event is left as it is (nothing is written, nothing is consumed).
  const linkIssue = linkProfileProblem(link, active);
  if (linkIssue) {
    ctx.log.error(`[deal-inbox] event ${claim.id}: not processed (${linkIssue}).`);
    return false;
  }
  const caseRecord = link.case;
  const request = caseRecord && caseRecord.serviceRequest;
  const serviceKey = request && request.serviceKey;
  const commercial = isCommercialDealKey(serviceKey);
  // A switched-off service's event is left as it is (the store does not offer it; this is the second line).
  if ((commercial || serviceKey === PRIVATE_CHARTER_KEY) && !serviceCapabilityStatus(serviceKey, 'stage_sync', ctx.env).allowed) {
    ctx.log.warn(`[deal-inbox] event ${claim.id}: not processed (stage_sync_off).`);
    return false;
  }
  if (commercial) {
    // A closed Case is judged later (it is never reopened); here only whose Case this is.
    if (commercialDealEligibilityProblem(caseRecord, request, { allowClosed: true }) || caseRecord.referenceNumber !== request.referenceNumber) {
      return quarantine(ctx, claim, 'case_not_eligible', caseRecord);
    }
    if (testMarkerProblem(request.patientName, ctx.env)) return quarantine(ctx, claim, 'test_marker_required', caseRecord);
  } else {
    try {
      assertDealEligible(caseRecord, request);
    } catch {
      return quarantine(ctx, claim, 'case_not_eligible', caseRecord);
    }
  }

  const read = await ctx.api.getDeal(claim.dealId, { env: ctx.env, ...(commercial ? { serviceKey, capability: 'stage_sync' } : {}) });
  if (read.status === 'not_found') return quarantine(ctx, claim, 'deal_not_found', caseRecord);
  if (read.status !== 'ok') return retryLater(ctx, claim, 'bitrix_read_failed', caseRecord);

  const deal = read.deal;
  const dealIssue = dealProblem(active, deal, claim.dealId, caseRecord.referenceNumber) || (commercial ? serviceValueProblem(serviceKey, deal) : null);
  if (dealIssue) return quarantine(ctx, claim, dealIssue, caseRecord);
  // Private Charter: the whole identity (private-charter-identity.js), before anything about the Case, a quotation or the patient is written.
  if (!commercial) {
    const identity = await privateCharterReadProblem({ prisma: ctx.prisma, env: ctx.env, profile: active, caseRecord, dealId: claim.dealId, deal });
    if (identity === 'run_secret_missing') return retryLater(ctx, claim, identity, caseRecord);
    if (identity) return quarantine(ctx, claim, `identity_${identity}`, caseRecord);
  }

  // Quotation synchronization (off unless the service's quotation switch is on): the Deal was just verified as this Case's Deal, so
  // the Quotation PDF / amount / currency it carries are compared with the stored head version and, if they differ, ONE idempotent
  // "bitrix.quotation.sync" event is queued. Independent of the stage (an unknown stage is quarantined below, the quotation is
  // still noticed). If recording the event fails the whole inbox event is retried: a lost trigger would not come back by itself.
  // Each service by its own switch: Private Charter by isQuotationSyncActive; Commercial by BITRIX_COMMERCIAL_QUOTATION_ENABLED, and only an eligible Case.
  const quotationsOn = commercial
    ? serviceCapabilityStatus(serviceKey, 'quotation', ctx.env).allowed && !quotationCaseProblem({ ...caseRecord, bitrixDealLink: link }, request)
    : isQuotationSyncActive(ctx.env);
  if (quotationsOn) {
    try {
      await detectAndEnqueueQuotationSync(ctx.prisma, caseRecord, deal, active);
    } catch (err) {
      ctx.log.warn(`[deal-inbox] event ${claim.id}: quotation event not recorded (${err && err.name ? err.name : 'error'}).`);
      return retryLater(ctx, claim, 'quotation_enqueue_failed', caseRecord);
    }
  }

  const actual = active.name === PROFILE_ACTUAL;
  const lost = commercial && actual && deal.STAGE_ID === ACTUAL_STAGE_LOST;
  const stage = lost ? { ok: true } : lookupProfileStage(active, deal.STAGE_ID, deal, { lostReasonField: ctx.lostReasonField, serviceKey });
  if (!stage.ok) return quarantine(ctx, claim, stage.code, caseRecord, commercial && typeof deal.STAGE_ID === 'string' ? { bitrixStageId: deal.STAGE_ID.slice(0, 64) } : {});

  const modifiedAt = new Date(deal.DATE_MODIFY);
  if (typeof deal.DATE_MODIFY !== 'string' || Number.isNaN(modifiedAt.getTime())) return quarantine(ctx, claim, 'modified_time_missing', caseRecord);

  if (lost) return applyLost(ctx, claim, caseRecord, deal, modifiedAt);
  return applyStage(ctx, claim, caseRecord, deal, stage.entry, modifiedAt, commercial);
}

// One pass. Does nothing at all unless at least one service may synchronize stages (see inboundServiceKeys).
async function runInboxWorker(overrides = {}) {
  const ctx = buildContext(overrides);
  const enabled = inboundServiceKeys(ctx.env);
  if (!enabled.length) return { active: false, claimed: 0 };
  // Every Bitrix call of this worker passes the shared gateway at the API layer; here it is only asked BEFORE anything is claimed, so an open circuit
  // pauses the pass without using up a single delivery attempt.
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStart(PRIVATE_CHARTER_QUEUE);
  if (!start.ok) return { active: true, claimed: 0, paused: start.reason };

  await ctx.store.recoverExpiredLeases(ctx.prisma, { maxAttempts: MAX_ATTEMPTS });
  let claimed = 0;
  // Private Charter and Commercial each have their own batch, so one's backlog never takes the other's places.
  const ids = new Set();
  for (const group of [enabled.filter((key) => key === PRIVATE_CHARTER_KEY), enabled.filter(isCommercialDealKey)]) {
    if (!group.length) continue;
    const excluded = Object.keys(DEAL_SERVICES).filter((key) => !group.includes(key));
    for (const id of await ctx.store.findDueIds(ctx.prisma, BATCH_SIZE, activeProfileName(ctx.env), excluded)) ids.add(id);
  }
  for (const id of ids) {
    const claim = await ctx.store.claim(ctx.prisma, { id, workerId: ctx.workerId, leaseSeconds: LEASE_SECONDS });
    if (!claim) continue;
    claimed += 1;
    try {
      await processInboxEvent(ctx, claim);
    } catch (err) {
      // Rolled back or unknown: nothing partial exists. The lease expires and recovery retries the event.
      ctx.log.error(`[deal-inbox] event ${claim.id}: ${err && err.name ? err.name : 'error'}; left for lease recovery.`);
    }
  }
  return { active: true, claimed };
}

module.exports = { runInboxWorker, processInboxEvent, LeaseLostError, ConcurrentChangeError, LEASE_SECONDS, MAX_ATTEMPTS, NOT_LINKED_RETRIES, NOT_LINKED_DELAY_SECONDS, BATCH_SIZE };
