// The review of a COMMERCIAL AIRLINES Case whose Bitrix24 Deal needs a person, in the actual (Category 0) pipeline. Private Charter and every other
// service never get a review, and their completion needs no settlement.
//   lost_review  the Deal moved to LOST. Lost never cancels or closes a Case by itself.
//   won_review   the Deal moved to WON but HumanCare's payment records do not show full settlement (payments/case-settlement.js). The Case stays open.
//   refund_review a refund was recorded. A Case with an unresolved refund (payments/case-settlement.js) cannot be resumed, dismissed or completed, whatever its
//                 review is called, and closing it does not end the review.
// A Commercial Case whose completion was refused is also listed (completion_review, from the audit log: such a Case may have no Deal link) until it is paid.
// While a review is open the patient can neither accept a quotation nor start a payment, and nothing completes the Case automatically. A payment that still
// arrives (an order opened earlier) is ALWAYS recorded, and flagged here. Nothing in this file calls Bitrix24 or Razorpay.
//
// WHO. Any Admin may look (listDealReviews). Only a Superadmin may settle or dismiss, checked here as well as on the route:
//   resume    end the review; the Case is not changed
//   complete  won_review only, and only when the payments now show full settlement: completes the Case
//   (to cancel the Case instead, a Superadmin uses the existing stage change; see assertStageChangeAllowed)
// A Commercial Case (requiresSettlement) is never completed without full settlement: not here, not by the stage change (by anyone, with or without a review)
// and not by Bitrix24. An offline payment or waiver would need an exception process, which does not exist.
//
// WHERE THE STATE IS. BitrixDealLink.syncStatus (no schema change). The inbound processor opens a review and keeps it; only a Superadmin action ends it.
// The history is the append-only audit log: who, what, a reason code and the time.
const { appendAuditLog } = require('../../common/audit/business-audit');
const { caseSettlement, hasUnresolvedRefund, refundHeldCaseIds } = require('../payments/case-settlement');
const { isCommercialAirKey } = require('../../common/constants/request.constants');
const { LOST_REVIEW, WON_REVIEW, REFUND_REVIEW, REVIEW_STATUSES, ACTION_PAYMENT_DURING_REVIEW, isReviewStatus, isUnderDealReview } = require('../../common/constants/deal-review.constants');

const ACTION_LOST_REQUIRED = 'bitrix.deal.lost_review_required';
const ACTION_WON_REQUIRED = 'bitrix.deal.won_review_required';
const ACTION_RESOLVED = 'bitrix.deal.review_resolved';
const ACTION_DISMISSED = 'bitrix.deal.review_dismissed';
const ACTION_QUARANTINED = 'bitrix.deal.inbound_quarantined';
const ACTION_COMPLETION_REVIEW = 'bitrix.deal.completion_review_required';
const RESOLVE_ACTIONS = Object.freeze(['resume', 'complete']);
// Reasons are short codes, as for the Deal recovery: the audit log holds no free text.
const REASON_CODES = Object.freeze(['deal_moved_in_error', 'customer_continuing', 'awaiting_payment', 'payment_verified', 'reviewed_no_action']);
const CLOSED_STATUSES = ['completed', 'cancelled'];
const LIST_LIMIT = 100;

// Loaded only when no client is passed: the payment modules import this file and must not create a client by doing so.
const defaultPrisma = () => require('../../db/prisma').prisma;

function httpError(statusCode, message, publicCode) {
  return Object.assign(new Error(message), { statusCode, publicCode });
}

function requireSuperadmin(actor) {
  if (!actor || actor.role !== 'superadmin' || !Number.isInteger(Number(actor.id))) throw httpError(403, 'Superadmin access required', 'superadmin_required');
}
function requireReason(reasonCode) {
  if (!REASON_CODES.includes(reasonCode)) throw httpError(400, `reasonCode must be one of: ${REASON_CODES.join(', ')}`, 'reason_required');
}
const refundUnresolved = () => httpError(409, 'This Case has a refund that is not reconciled: its review stays open.', 'refund_unresolved');
const byActor = (actor) => ({ actorType: 'admin', actorId: String(actor.id), actorRole: 'superadmin', source: 'admin_portal' });

// ---- waiting inbound events --------------------------------------------------------------------------------------------------------------------
// Deal events whose Deal is not linked to any Case. They are never processed, expired or ignored while unlinked; this only counts them.
async function waitingEventSummary(db = defaultPrisma()) {
  const [row] = await db.$queryRaw`
    SELECT COUNT(*) AS events, COUNT(DISTINCT i.entity_id) AS deals, MIN(i.received_at) AS oldest
    FROM integration_inbox i
    LEFT JOIN bitrix_deal_links l ON l.bitrix_deal_id = i.entity_id
    WHERE i.source = 'bitrix24' AND i.event_type = 'ONCRMDEALUPDATE' AND i.status = 'received' AND l.id IS NULL`;
  return { events: Number((row && row.events) || 0), deals: Number((row && row.deals) || 0), oldestReceivedAt: (row && row.oldest) || null };
}

// ---- what needs a person ------------------------------------------------------------------------------------------------------------------------
// The review list is Commercial only: no other service has reviews, and its quarantined events are not shown.
async function commercialCaseIds(db, caseIds) {
  const ids = [...new Set(caseIds.filter((id) => id != null))];
  if (!ids.length) return new Set();
  const cases = await db.case.findMany({ where: { id: { in: ids } }, select: { id: true, serviceRequest: { select: { serviceKey: true } } } });
  return new Set(cases.filter((c) => c.serviceRequest && isCommercialAirKey(c.serviceRequest.serviceKey)).map((c) => c.id));
}

const LINK_SELECT = { caseId: true, bitrixDealId: true, stageId: true, syncStatus: true, externalModifiedAt: true, case: { select: { referenceNumber: true, status: true, serviceRequestId: true } } };

async function listDealReviews({ prisma = defaultPrisma() } = {}) {
  const links = await prisma.bitrixDealLink.findMany({
    where: { syncStatus: { in: [...REVIEW_STATUSES] }, case: { is: { status: { notIn: CLOSED_STATUSES } } } },
    select: LINK_SELECT,
    orderBy: { externalModifiedAt: 'desc' }, take: LIST_LIMIT,
  });
  const held = new Set(await refundHeldCaseIds(prisma));
  const commercialLinks = await commercialCaseIds(prisma, links.map((l) => l.caseId));
  const reviews = [];
  const listed = new Set();
  const add = (type, caseId, record, link, settlement, actions) => {
    listed.add(caseId);
    reviews.push({
      type, caseId, caseReference: record.referenceNumber, caseStatus: record.status, requestId: record.serviceRequestId,
      bitrixDealId: link ? link.bitrixDealId : null, bitrixStageId: link ? link.stageId : null, since: link ? link.externalModifiedAt : null, settlement, actions,
    });
  };
  const cancelOnly = (record) => (CLOSED_STATUSES.includes(record.status) ? [] : ['cancel_case']);
  for (const link of links.filter((l) => !held.has(l.caseId) && commercialLinks.has(l.caseId))) {
    const settlement = await caseSettlement(prisma, link.caseId);
    const canComplete = link.syncStatus === WON_REVIEW && settlement.settled;
    add(link.syncStatus, link.caseId, link.case, link, settlement.code, ['resume', ...(canComplete ? ['complete'] : []), 'cancel_case']);
  }
  // Every Commercial Case with an unresolved refund, closed or not, with or without a Deal link or a stored review.
  if (held.size) {
    const cases = await prisma.case.findMany({ where: { id: { in: [...held] } }, select: { id: true, referenceNumber: true, status: true, serviceRequestId: true, serviceRequest: { select: { serviceKey: true } }, bitrixDealLink: { select: LINK_SELECT } } });
    for (const record of cases.filter((c) => c.serviceRequest && isCommercialAirKey(c.serviceRequest.serviceKey))) {
      const link = record.bitrixDealLink;
      add(link && isReviewStatus(link.syncStatus) ? link.syncStatus : REFUND_REVIEW, record.id, record, link, 'refunded', cancelOnly(record));
    }
  }
  const refused = await prisma.auditLog.findMany({ where: { action: ACTION_COMPLETION_REVIEW }, select: { caseId: true }, orderBy: { id: 'desc' }, take: LIST_LIMIT });
  const waiting = refused.map((row) => row.caseId).filter((id) => !listed.has(id));
  if (waiting.length) {
    const cases = await prisma.case.findMany({ where: { id: { in: waiting }, status: { notIn: CLOSED_STATUSES } }, select: { id: true, referenceNumber: true, status: true, serviceRequestId: true, bitrixDealLink: { select: LINK_SELECT } } });
    for (const record of cases) {
      const settlement = await caseSettlement(prisma, record.id);
      if (!settlement.settled) add('completion_review', record.id, record, record.bitrixDealLink, settlement.code, ['cancel_case']);
    }
  }
  const dismissed = new Set((await prisma.auditLog.findMany({ where: { action: ACTION_DISMISSED }, select: { entityId: true } })).map((r) => r.entityId));
  // Paged, so other services' entries never take Commercial ones out of the list.
  const quarantined = [];
  for (let skip = 0; quarantined.length < LIST_LIMIT; skip += LIST_LIMIT) {
    const page = await prisma.auditLog.findMany({
      where: { action: ACTION_QUARANTINED, caseId: { not: null } },
      select: { entityId: true, caseId: true, reasonCode: true, afterData: true, occurredAt: true }, orderBy: { id: 'desc' }, ...(skip && { skip }), take: LIST_LIMIT,
    });
    const commercial = await commercialCaseIds(prisma, page.map((row) => row.caseId));
    quarantined.push(...page.filter((row) => commercial.has(row.caseId) && !dismissed.has(row.entityId)));
    if (page.length < LIST_LIMIT) break;
  }
  const flagged = await prisma.auditLog.findMany({
    where: { action: ACTION_PAYMENT_DURING_REVIEW }, select: { caseId: true, reasonCode: true, afterData: true, occurredAt: true }, orderBy: { id: 'desc' }, take: LIST_LIMIT,
  });
  const commercialPayments = await commercialCaseIds(prisma, flagged.map((row) => row.caseId));
  const payments = flagged.filter((row) => commercialPayments.has(row.caseId));
  return {
    reviews,
    quarantinedEvents: quarantined.slice(0, LIST_LIMIT).map((row) => ({
      inboxEventId: Number(row.entityId), caseId: row.caseId, code: row.reasonCode, bitrixStageId: (row.afterData && row.afterData.bitrixStageId) || null, occurredAt: row.occurredAt,
    })),
    paymentsDuringReview: payments.map((row) => ({
      caseId: row.caseId, review: row.reasonCode, paymentId: row.afterData && row.afterData.paymentId, invoiceId: row.afterData && row.afterData.invoiceId, occurredAt: row.occurredAt,
    })),
    waitingEvents: await waitingEventSummary(prisma),
  };
}

// ---- settling (Superadmin) ----------------------------------------------------------------------------------------------------------------------
async function lockCase(tx, id) {
  await tx.$queryRaw`SELECT id FROM cases WHERE id = ${id} FOR UPDATE`;
  const caseRecord = await tx.case.findUnique({ where: { id }, include: { bitrixDealLink: true } });
  if (!caseRecord) throw httpError(404, 'Case not found');
  return caseRecord;
}

async function resolveDealReview({ caseId, actor, action = 'resume', reasonCode, prisma = defaultPrisma(), now = () => new Date() }) {
  requireSuperadmin(actor);
  requireReason(reasonCode);
  if (!RESOLVE_ACTIONS.includes(action)) throw httpError(400, `action must be one of: ${RESOLVE_ACTIONS.join(', ')}`, 'action_invalid');
  const id = Number(caseId);
  if (!Number.isInteger(id) || id < 1) throw httpError(400, 'The Case is not valid.');
  return prisma.$transaction(async (tx) => {
    const caseRecord = await lockCase(tx, id); // the same Case lock as the inbound processor and every payment writer
    if (await hasUnresolvedRefund(tx, id)) throw refundUnresolved();
    if (!isUnderDealReview(caseRecord)) throw httpError(409, 'This Case is not waiting for a Deal review.', 'not_under_review');
    const link = caseRecord.bitrixDealLink;
    const review = link.syncStatus;
    if (action === 'complete') {
      if (review !== WON_REVIEW) throw httpError(409, 'Only a WON review can complete the Case.', 'action_not_allowed');
      if (CLOSED_STATUSES.includes(caseRecord.status)) throw httpError(409, 'The Case is already closed.', 'case_closed');
      const settlement = await caseSettlement(tx, id);
      if (!settlement.settled) throw httpError(409, `The Case is not fully settled (${settlement.code}).`, 'payment_not_settled');
      const at = now();
      await tx.case.update({ where: { id }, data: { charterStage: 'completed', status: 'completed', closedAt: at, stageVersion: { increment: 1 } } });
      await tx.caseStageEvent.create({
        data: { caseId: id, stage: 'completed', previousStage: caseRecord.charterStage ?? null, actorType: 'admin', actorId: String(actor.id), source: 'admin_review', reasonCode },
      });
      if (caseRecord.serviceRequestId != null) await tx.serviceRequest.update({ where: { id: caseRecord.serviceRequestId }, data: { status: 'completed' } });
    }
    await tx.bitrixDealLink.update({ where: { id: link.id }, data: { syncStatus: 'synced', lastError: null } });
    await appendAuditLog(tx, {
      caseId: id, entityType: 'case', entityId: String(id), action: ACTION_RESOLVED, ...byActor(actor), reasonCode,
      beforeData: { status: caseRecord.status, reviewStatus: review },
      afterData: { caseId: id, caseReference: caseRecord.referenceNumber, bitrixDealId: link.bitrixDealId, status: action === 'complete' ? 'completed' : caseRecord.status, mode: action },
      correlationId: `case:${id}`, idempotencyKey: null,
    });
    return { caseId: id, resolved: true, action };
  });
}

/** A Superadmin dismisses one quarantined inbound event from the review list. The event and its audit entry stay. */
async function dismissQuarantinedEvent({ inboxEventId, actor, reasonCode, prisma = defaultPrisma() }) {
  requireSuperadmin(actor);
  requireReason(reasonCode);
  const id = Number(inboxEventId);
  if (!Number.isInteger(id) || id < 1) throw httpError(400, 'The event is not valid.');
  const entry = await prisma.auditLog.findFirst({ where: { action: ACTION_QUARANTINED, entityType: 'integration_inbox', entityId: String(id) }, select: { caseId: true } });
  if (!entry || !(await commercialCaseIds(prisma, [entry.caseId])).size) throw httpError(404, 'Quarantined event not found');
  if (entry.caseId != null && await hasUnresolvedRefund(prisma, entry.caseId)) throw refundUnresolved();
  try {
    await appendAuditLog(prisma, {
      caseId: entry.caseId, entityType: 'integration_inbox', entityId: String(id), action: ACTION_DISMISSED, ...byActor(actor), reasonCode,
      afterData: { inboxEventId: id }, idempotencyKey: `${ACTION_DISMISSED}:inbox:${id}`,
    });
  } catch (err) {
    if (err && err.code === 'P2002') return { inboxEventId: id, dismissed: true, already: true };
    throw err;
  }
  return { inboxEventId: id, dismissed: true };
}

// Which patient Cases may complete only with full settlement: EVERY Commercial Airlines Case (including the bare "commercialair" key of older builds, with or
// without a Deal link). Private Charter, other services and Corporate Cases are not.
const requiresSettlement = (request) => Boolean(request) && isCommercialAirKey(request.serviceKey);

// The existing Admin stage change, inside its own transaction, for a Case of a patient's request. Anything but Commercial is left as it was.
//   completed   a Commercial Case needs full settlement, whoever asks and whether or not it was ever under review
//   under review only a Superadmin may change the stage; closing the Case (cancelled, or completed when settled) ends the review, unless a refund is unresolved
// The request is read HERE: the caller's copy does not carry the service, and the rule must not depend on what a caller happened to load.
async function assertStageChangeAllowed(tx, { caseId, stage, actor }) {
  await tx.$queryRaw`SELECT id FROM cases WHERE id = ${caseId} FOR UPDATE`;
  const caseRecord = await tx.case.findUnique({ where: { id: caseId }, include: { serviceRequest: true } });
  if (!caseRecord) throw httpError(404, 'Case not found');
  const request = caseRecord.serviceRequest;
  if (!requiresSettlement(request)) return;
  const link = await tx.bitrixDealLink.findUnique({ where: { caseId } });
  const underReview = Boolean(link && isReviewStatus(link.syncStatus));
  if (underReview) requireSuperadmin(actor);
  if (stage === 'completed') {
    const settlement = await caseSettlement(tx, caseId);
    if (!settlement.settled) {
      const refused = httpError(409, `The Case is not fully settled (${settlement.code}).`, 'payment_not_settled');
      // The caller's transaction rolls back, so it records the review afterwards (recordCompletionReview).
      refused.completionReview = { caseId, caseReference: caseRecord.referenceNumber, status: caseRecord.status, code: settlement.code };
      throw refused;
    }
  }
  if (!underReview) return;
  if (CLOSED_STATUSES.includes(stage) && !(await hasUnresolvedRefund(tx, caseId))) await tx.bitrixDealLink.update({ where: { id: link.id }, data: { syncStatus: 'synced', lastError: null } });
  await appendAuditLog(tx, {
    caseId, entityType: 'case', entityId: String(caseId), action: 'bitrix.deal.review_stage_changed', ...byActor(actor), reasonCode: `stage:${stage}`,
    beforeData: { reviewStatus: link.syncStatus }, afterData: { caseId, status: stage }, correlationId: `case:${caseId}`, idempotencyKey: null,
  });
}

/** The refused completion of a Commercial Case, kept for review (once per Case; an audit entry only: no payment, invoice or Deal record is made). */
async function recordCompletionReview(prisma, { caseId, caseReference, status, code }) {
  try {
    await appendAuditLog(prisma, {
      caseId, entityType: 'case', entityId: String(caseId), action: ACTION_COMPLETION_REVIEW, actorType: 'system', source: 'system', reasonCode: code,
      afterData: { caseId, caseReference, status }, correlationId: `case:${caseId}`, idempotencyKey: `completion_review:case:${caseId}`,
    });
  } catch (err) {
    if (!err || err.code !== 'P2002') throw err;
  }
}

module.exports = {
  recordCompletionReview, ACTION_COMPLETION_REVIEW, REFUND_REVIEW,
  LOST_REVIEW, WON_REVIEW, REVIEW_STATUSES, ACTION_LOST_REQUIRED, ACTION_WON_REQUIRED, ACTION_RESOLVED, ACTION_DISMISSED, ACTION_PAYMENT_DURING_REVIEW, REASON_CODES,
  isReviewStatus, isUnderDealReview, requiresSettlement, waitingEventSummary, listDealReviews, resolveDealReview, dismissQuarantinedEvent, assertStageChangeAllowed,
};
