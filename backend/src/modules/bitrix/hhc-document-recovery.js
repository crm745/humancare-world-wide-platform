// Recovery of abandoned Home Healthcare (HHC) document events. HHC ONLY: the other services keep the shared lease recovery (deal-document.store.js) unchanged.
// Run by the document worker before that shared recovery, and never calls Bitrix.
//
//   1. EXPIRED CLAIMS (a worker crashed or stalled: status "processing", lease over on the database's clock). No Bitrix call recorded -> "pending" again (nothing was
//      sent). A call recorded -> "ambiguous": the worker reads the Deal and never re-sends blindly.
//   2. ORPHANED SHARES (a live share whose current event is "failed" or missing, so nothing would ever pick it up again). Nothing sent -> a new event. Otherwise a person.
//
// BOUNDED. After MAX_CLAIM_RECOVERIES recoveries of one share (an Admin retry starts the count again) it is no longer requeued: it becomes "failed" /
// "revoke_failed" (an Admin can retry), or goes to manual review when an upload may have been sent. Both alert.
// IDEMPOTENT. Every change is a compare-and-swap in one transaction with its audit row; a second run, or a second worker, finds nothing left to do.
const { HOMECARE_SERVICE_KEY } = require('./bitrix-config');
const { appendAuditLog } = require('../../common/audit/business-audit');

const MAX_CLAIM_RECOVERIES = 3;
const PAGE = 50;
const LIVE = ['authorized', 'attaching', 'ambiguous', 'revoking'];
const ENTITY = 'bitrix_deal_document';
const RECOVERED = 'bitrix.deal.document.claim_recovered';
const EXHAUSTED = 'bitrix.deal.document.recovery_stopped';
const RETRIED = 'bitrix.deal.document.retried';

const kindOf = (share) => (share.status === 'revoking' ? 'remove' : 'attach');

const audit = (tx, { share, caseRecord, action, code, key, status }) => appendAuditLog(tx, {
  caseId: caseRecord.id, entityType: ENTITY, entityId: String(share.id), action, actorType: 'system', source: 'system', reasonCode: code,
  afterData: { caseId: caseRecord.id, caseReference: caseRecord.referenceNumber, shareId: share.id, sourceCaseDocumentId: share.sourceCaseDocumentId, status },
  correlationId: `share:${share.id}`, idempotencyKey: `${action}:share:${share.id}:${key}`,
});

// Recoveries of this share since the last Admin retry.
async function recoveriesOf(db, shareId) {
  const rows = await db.auditLog.findMany({
    where: { entityType: ENTITY, entityId: String(shareId), action: { in: [RECOVERED, RETRIED] } }, orderBy: { id: 'asc' }, select: { action: true },
  });
  return rows.reduce((count, row) => (row.action === RETRIED ? 0 : count + 1), 0);
}

async function alertStopped(ctx, share, caseRecord, code) {
  ctx.log.error(`[ALERT] Home Healthcare document recovery stopped for ${caseRecord.referenceNumber} (share ${share.id}): ${code}`);
  try {
    await ctx.notify({
      subject: `HumanCare: Home Healthcare document share needs attention (${caseRecord.referenceNumber})`,
      text: `Share ${share.id} of Case document ${share.sourceCaseDocumentId} on Case ${caseRecord.referenceNumber}: ${code}. Open the HumanCare Case page in the Admin Portal for details.`,
    });
  } catch { /* an alert channel problem never affects the work */ }
}

const caseInclude = { dealLink: { include: { case: true } } };

// ---- 1. expired claims ------------------------------------------------------------------------------------------------------------

async function recoverClaim(ctx, claim, { canAttach }) {
  const share = await ctx.prisma.bitrixDealDocument.findUnique({ where: { id: Number(String(claim.entityId).split(':')[0]) }, include: caseInclude });
  if (!share) return null;
  const kind = claim.eventType === ctx.store.ATTACH_EVENT ? 'attach' : 'remove';
  // Sharing switched off: an attach claim is left as it is, unless it is what a revocation is waiting for.
  if (kind === 'attach' && !canAttach && share.status !== 'revoking') return null;
  const caseRecord = share.dealLink.case;
  const current = claim.entityId === ctx.store.entityOf(share.id, kind, share.tryCount) && LIVE.includes(share.status) && kindOf(share) === kind;
  const manual = `${ctx.store.MANUAL_REVIEW_PREFIX}:claim_abandoned_repeatedly`;

  const outcome = await ctx.prisma.$transaction(async (tx) => {
    const stop = current && (await recoveriesOf(tx, share.id)) >= MAX_CLAIM_RECOVERIES;
    let status = claim.callStarted ? 'ambiguous' : 'pending';
    let lastError = claim.callStarted ? 'lease_expired_during_external_call' : null;
    if (stop && claim.callStarted) lastError = manual;
    if (stop && !claim.callStarted) { status = 'failed'; lastError = 'claim_abandoned_repeatedly'; }
    if ((await ctx.store.releaseExpiredClaim(tx, { id: claim.id, attempts: claim.attempts, status, lastError })) !== 1) return null;

    let shareStatus = share.status;
    if (stop) {
      if (claim.callStarted) shareStatus = 'ambiguous'; // an Admin can revoke an ambiguous share; a "revoking" one can be neither retried nor revoked
      else shareStatus = kind === 'attach' ? 'failed' : 'revoke_failed';
      await tx.bitrixDealDocument.updateMany({ where: { id: share.id, tryCount: share.tryCount, status: share.status }, data: { status: shareStatus, lastError } });
    }
    await audit(tx, {
      share, caseRecord, action: stop ? EXHAUSTED : RECOVERED, status: shareStatus,
      code: claim.callStarted ? `${kind}:claim_expired_after_call` : `${kind}:claim_expired_before_call`, key: `event:${claim.id}:claim:${claim.attempts}`,
    });
    return stop ? 'stopped' : 'released';
  });
  if (outcome === 'stopped') await alertStopped(ctx, share, caseRecord, 'the worker abandoned it repeatedly');
  if (outcome) ctx.log.warn(`[hhc-document-recovery] share ${share.id}, event ${claim.id}: expired claim ${outcome}.`);
  return outcome;
}

// ---- 2. orphaned shares ---------------------------------------------------------------------------------------------------------

async function recoverOrphan(ctx, share, { canAttach }) {
  const kind = kindOf(share);
  if (kind === 'attach' && !canAttach) return null;
  if (String(share.lastError || '').startsWith(ctx.store.MANUAL_REVIEW_PREFIX)) return null; // already with a person
  const event = await ctx.prisma.integrationOutbox.findFirst({
    where: { entityType: ctx.store.ENTITY_TYPE, entityId: ctx.store.entityOf(share.id, kind, share.tryCount) }, select: { id: true, status: true, externalCallStartedAt: true },
  });
  if (event && event.status !== 'failed') return null; // something will still act on it
  const caseRecord = share.dealLink.case;
  // Only an upload can be duplicated. A removal reads the Deal first and is safe to run again.
  const mayHaveSent = kind === 'attach' && (Boolean(event && event.externalCallStartedAt) || share.status === 'ambiguous' || (!event && Array.isArray(share.fileIdsBefore)));

  const outcome = await ctx.prisma.$transaction(async (tx) => {
    const exhausted = (await recoveriesOf(tx, share.id)) >= MAX_CLAIM_RECOVERIES;
    const guard = { id: share.id, tryCount: share.tryCount, status: share.status };
    const tryNumber = share.tryCount + 1;
    let data;
    if (mayHaveSent) data = { status: 'ambiguous', lastError: `${ctx.store.MANUAL_REVIEW_PREFIX}:event_lost_after_call` };
    else if (exhausted) data = { status: kind === 'attach' ? 'failed' : 'revoke_failed', lastError: 'claim_abandoned_repeatedly' };
    else data = { status: kind === 'attach' ? 'authorized' : 'revoking', tryCount: tryNumber, lastError: null };
    if ((await tx.bitrixDealDocument.updateMany({ where: guard, data })).count !== 1) return null;

    const requeue = !mayHaveSent && !exhausted;
    if (requeue) {
      await tx.integrationOutbox.create({
        data: {
          eventType: kind === 'attach' ? ctx.store.ATTACH_EVENT : ctx.store.REMOVE_EVENT, entityType: ctx.store.ENTITY_TYPE, entityId: ctx.store.entityOf(share.id, kind, tryNumber),
          caseId: caseRecord.id, idempotencyKey: kind === 'attach' ? ctx.store.attachKey(share.id, tryNumber) : ctx.store.removeKey(share.id, tryNumber),
          payload: { shareId: share.id, caseId: caseRecord.id, tryNumber }, status: 'pending', nextAttemptAt: new Date(ctx.now()),
        },
      });
    }
    await audit(tx, {
      share, caseRecord, action: requeue ? RECOVERED : EXHAUSTED, status: data.status,
      code: requeue ? `${kind}:requeued` : mayHaveSent ? `${kind}:event_lost_after_call` : `${kind}:recovery_limit`, key: `try:${share.tryCount}`,
    });
    return requeue ? 'requeued' : 'stopped';
  });
  if (outcome === 'stopped') await alertStopped(ctx, share, caseRecord, mayHaveSent ? 'its event was lost after a possible upload' : 'its event failed repeatedly');
  if (outcome) ctx.log.warn(`[hhc-document-recovery] share ${share.id}: orphaned ${kind} ${outcome}.`);
  return outcome;
}

/** One recovery pass. `canAttach`: HHC sharing is allowed now (removals are recovered whenever this is called). Never throws. */
async function recoverHomecareShares(ctx, { canAttach }) {
  const outcomes = [];
  const attempt = async (label, work) => {
    try {
      const outcome = await work();
      if (outcome) outcomes.push(outcome);
    } catch (err) {
      ctx.log.error(`[hhc-document-recovery] ${label}: ${err && err.name ? err.name : 'error'}`);
    }
  };
  await attempt('expired claims', async () => {
    for (const claim of await ctx.store.findExpiredClaims(ctx.prisma, { serviceKey: HOMECARE_SERVICE_KEY, limit: PAGE })) {
      await attempt(`event ${claim.id}`, () => recoverClaim(ctx, claim, { canAttach }));
    }
  });
  await attempt('orphaned shares', async () => {
    let afterId = 0;
    let page;
    do {
      page = await ctx.prisma.bitrixDealDocument.findMany({
        where: { id: { gt: afterId }, status: { in: LIVE }, dealLink: { case: { serviceRequest: { serviceKey: HOMECARE_SERVICE_KEY } } } },
        include: caseInclude, orderBy: { id: 'asc' }, take: PAGE,
      });
      for (const share of page) {
        afterId = share.id;
        await attempt(`share ${share.id}`, () => recoverOrphan(ctx, share, { canAttach }));
      }
    } while (page.length === PAGE);
  });
  return outcomes;
}

module.exports = { MAX_CLAIM_RECOVERIES, recoverHomecareShares };
