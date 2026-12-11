// Human Mortal Remains (Category 16): synchronizes the Deal's ACTIVATE stage (-> in_progress) and CASE COMPLETED stage, WON (-> completed) into the HumanCare Case and its request.
// HMR-only on purpose: the Private Charter / Commercial inbound processor (deal-inbox.service.js) is neither widened nor changed, and HMR Deals never reach it.
//
// WHAT IT DOES: while BITRIX_MORTAL_REMAINS_STAGE_SYNC_ENABLED is on (and the HMR Deal switch, the master switch and the verified Required Service option are), every
// pass reads a few linked HMR Deals whose Case is still open, i.e. submitted, scheduled or in_progress (one crm.deal.get each, sequential, stopping after MAX_CONSECUTIVE_FAILURES uncertain reads in
// a row). A Deal that is verifiably THIS Case's Deal (exact Deal ID, Category 16, exact Case reference, HMR's Required Service) and whose STAGE_ID is exactly the Category 16
// Activate ('C16:FINAL_INVOICE') or Case Completed ('C16:WON') stage (bitrix-profiles.js HMR_STAGES) moves the Case and its request forward to in_progress / completed, in ONE transaction with the Case row locked:
// the Case (compare-and-swap on stage_version), the request status, an "in_progress" / "completed" stage event (idempotency key = Deal, stage and Bitrix modified time), the Deal link and an audit entry.
//
// WHAT IT NEVER DOES: write to Bitrix24 (getDeal only); complete a Case from Activate or any stage but WON; touch a completed or cancelled Case or a cancelled request (never reopened,
// downgraded or overwritten, however old or new the Deal's stage is); move a Case backwards (Activate after completed, WON-then-Activate); apply a Deal state older than the last one applied; create a second event for the same transition; touch quotations,
// invoices, payments or the medical review; notify the patient; look at any other service or category.
const { prisma: defaultPrisma } = require('../../db/prisma');
const { MORTAL_SERVICE_KEY, MORTAL_STAGE_SYNC_FLAG, dealFlagState } = require('./bitrix-config');
const { dealServiceStatus } = require('./deal-services');
const { HMR_PROFILE, HMR_STAGES, PROFILE_HMR, lookupActualStage } = require('./bitrix-profiles');
const { dealProblem, linkProfileProblem } = require('./bitrix-profile-runtime');
const { serviceValueProblem } = require('./deal-document-safeguards');
const { hmrTestMarkerProblem } = require('../../common/safety/hmr-test-case-allowlist');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { gatewayForPass } = require('./queue/dispatcher');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const bitrixDealApi = require('./bitrix-deal.api');

const BATCH_SIZE = 10;
const MAX_CONSECUTIVE_FAILURES = 3;
// A Case that is still open can be moved forward; completed and cancelled are closed and never touched. STATUS_RANK only ever allows a move to a HIGHER rank.
const OPEN_CASE_STATUSES = ['submitted', 'scheduled', 'in_progress'];
const CLOSED_STATUSES = new Set(['completed', 'cancelled']);
const STATUS_RANK = { submitted: 0, scheduled: 1, in_progress: 2, completed: 3 };

// May the sweep run at all? Its own switch AND everything HMR Deal creation needs. Off, absent or invalid = off.
const isHmrStageSyncActive = (env = process.env) => dealFlagState(MORTAL_STAGE_SYNC_FLAG, env) === 'on' && dealServiceStatus(MORTAL_SERVICE_KEY, env).active;

class ConcurrentChangeError extends Error {
  constructor() { super('The Case changed during processing; nothing was written.'); this.name = 'ConcurrentChangeError'; }
}

// Applies one verified Deal state to one Case. Returns { result, code? }. Everything is decided under the Case row lock.
async function applyHmrStage(ctx, link, caseRecord, deal, entry, modifiedAt) {
  const stageId = deal.STAGE_ID;
  const idemKey = `bitrix.hmr.stage:${link.bitrixDealId}:${stageId}:${modifiedAt.toISOString()}`;
  let outcome;
  await ctx.prisma.$transaction(async (tx) => {
    const [current] = await tx.$queryRaw`SELECT id, status, stage_version FROM cases WHERE id = ${caseRecord.id} FOR UPDATE`;
    if (!current) throw new ConcurrentChangeError();
    const fresh = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
    const touch = (data) => tx.bitrixDealLink.update({ where: { caseId: caseRecord.id }, data: { lastSyncedAt: new Date(), lastError: null, ...data } });

    // A completed or cancelled Case is final: a late or repeated Activate never reopens or downgrades it.
    if (CLOSED_STATUSES.has(current.status)) { outcome = { result: 'ignored', code: 'case_closed' }; return; }
    // The request row is locked in this same transaction (after the Case, the order every writer here uses), so a cancellation cannot slip in between this read and the
    // write below. A cancelled request is never advanced, whatever the Case says.
    const [requestRow] = await tx.$queryRaw`SELECT id, status FROM service_requests WHERE id = ${caseRecord.serviceRequest.id} FOR UPDATE`;
    if (!requestRow || requestRow.status === 'cancelled') { outcome = { result: 'ignored', code: 'request_closed' }; return; }
    // A request that is already completed is never taken back to in_progress by Activate (only WON may reconcile an open Case to it).
    if (entry.status === 'in_progress' && requestRow.status === 'completed') { outcome = { result: 'ignored', code: 'request_completed' }; return; }
    // Already applied (a repeated delivery of the same transition): no second event.
    const already = await tx.caseStageEvent.findFirst({ where: { caseId: caseRecord.id, idempotencyKey: idemKey }, select: { id: true } });
    if (already) { outcome = { result: 'ignored', code: 'already_applied' }; return; }
    // An older Deal state than the last one applied is never applied.
    if (fresh && fresh.externalModifiedAt && modifiedAt.getTime() < new Date(fresh.externalModifiedAt).getTime()) { outcome = { result: 'ignored', code: 'stale' }; return; }
    // Not a move forward (Activate on a Case already in progress, or a status this module does not know): nothing to change; only remember what was seen.
    if (!OPEN_CASE_STATUSES.includes(current.status) || STATUS_RANK[entry.status] <= STATUS_RANK[current.status]) {
      await touch({ stageId, externalModifiedAt: modifiedAt });
      outcome = { result: 'ignored', code: 'no_change' };
      return;
    }

    const changed = await tx.case.updateMany({
      where: { id: caseRecord.id, stageVersion: Number(current.stage_version) },
      data: { status: entry.status, stageVersion: { increment: 1 }, ...(entry.status === 'completed' ? { closedAt: new Date() } : {}) },
    });
    if (changed.count !== 1) throw new ConcurrentChangeError();
    await tx.caseStageEvent.create({
      data: {
        caseId: caseRecord.id, stage: entry.key, note: null, previousStage: current.status, actorType: 'bitrix', actorId: null, source: 'bitrix_poll',
        reasonCode: `bitrix:${stageId}`, idempotencyKey: idemKey, externalModifiedAt: modifiedAt,
      },
    });
    // Guarded write with a verified row count: even with the lock above, the request is changed only while it is still neither cancelled nor (for Activate) completed.
    const requestChanged = await tx.serviceRequest.updateMany({
      where: { id: caseRecord.serviceRequest.id, status: { notIn: entry.status === 'completed' ? ['cancelled'] : ['cancelled', 'completed'] } },
      data: { status: entry.status },
    });
    if (requestChanged.count !== 1) throw new ConcurrentChangeError(); // rolls back the Case, the event and everything else; retried on a later pass
    await touch({ stageId, externalModifiedAt: modifiedAt, syncStatus: 'synced' });
    await appendAuditLog(tx, {
      caseId: caseRecord.id, entityType: 'case', entityId: caseRecord.id, action: 'bitrix.hmr.stage_synced', actorType: 'bitrix', source: 'bitrix_poll',
      reasonCode: `stage:${entry.key}`,
      beforeData: { status: current.status, stageVersion: Number(current.stage_version) },
      afterData: { status: entry.status, stageVersion: Number(current.stage_version) + 1, bitrixStageId: stageId, bitrixDealId: link.bitrixDealId, caseReference: caseRecord.referenceNumber },
      correlationId: `hmr-stage:${link.bitrixDealId}`, idempotencyKey: idemKey,
    });
    outcome = { result: 'applied', stage: entry.key };
  });
  return outcome;
}

async function syncHmrStages(overrides = {}) {
  const ctx = { prisma: defaultPrisma, api: bitrixDealApi, env: process.env, log: console, ...overrides };
  if (!isHmrStageSyncActive(ctx.env)) return { active: false, checked: 0, applied: 0 };
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStart(PRIVATE_CHARTER_QUEUE);
  if (!start.ok) return { active: true, checked: 0, applied: 0, paused: start.reason };

  const links = await ctx.prisma.bitrixDealLink.findMany({
    where: {
      bitrixDealId: { not: null }, profile: PROFILE_HMR, categoryId: String(HMR_PROFILE.categoryId),
      case: { is: { status: { in: OPEN_CASE_STATUSES }, serviceRequest: { is: { serviceKey: MORTAL_SERVICE_KEY, bitrixLeadId: null } } } },
    },
    include: { case: { include: { serviceRequest: true } } },
    orderBy: { updatedAt: 'asc' }, // every look touches the link, so the least recently looked-at Deals come first
    take: BATCH_SIZE,
  });

  let checked = 0; let applied = 0; let failures = 0;
  for (const link of links) {
    if (failures >= MAX_CONSECUTIVE_FAILURES) break;
    const caseRecord = link.case;
    const request = caseRecord && caseRecord.serviceRequest;
    if (!request || linkProfileProblem(link, HMR_PROFILE)) continue; // a link of another profile is never read
    if (hmrTestMarkerProblem(caseRecord, request, ctx.env)) continue; // outside explicit production data only E2E-TEST records (and an allowlisted Case) are used
    checked += 1;
    const skip = (code) => ctx.prisma.bitrixDealLink.update({ where: { id: link.id }, data: { lastError: code } }); // also rotates the link to the back of the queue

    const read = await ctx.api.getDeal(link.bitrixDealId, { env: ctx.env, serviceKey: MORTAL_SERVICE_KEY }); // the read-only "deal" capability: sweep's own switch (isHmrStageSyncActive) already requires it
    if (read.status !== 'ok') {
      failures += read.status === 'uncertain' ? 1 : 0;
      ctx.log.warn(`[hmr-stage-sync] deal ${link.bitrixDealId}: ${read.status}${read.reason ? ` (${read.reason})` : ''}`);
      await skip(`read_${read.status}`);
      continue;
    }
    failures = 0;
    const problem = dealProblem(HMR_PROFILE, read.deal, link.bitrixDealId, caseRecord.referenceNumber) || serviceValueProblem(MORTAL_SERVICE_KEY, read.deal, ctx.env);
    if (problem) { ctx.log.warn(`[hmr-stage-sync] deal ${link.bitrixDealId}: not verifiable (${problem}), skipped`); await skip(problem); continue; }

    // Only the Category 16 table is consulted, and only its Activate and Case Completed entries carry a status; any other stage (including an unknown or a foreign-category id) changes nothing.
    const stage = lookupActualStage(read.deal.STAGE_ID, HMR_STAGES);
    if (!stage.ok || !stage.entry.status) {
      await ctx.prisma.bitrixDealLink.update({ where: { id: link.id }, data: { lastSyncedAt: new Date(), lastError: null } });
      continue;
    }
    const modifiedAt = new Date(read.deal.DATE_MODIFY);
    if (typeof read.deal.DATE_MODIFY !== 'string' || Number.isNaN(modifiedAt.getTime())) { await skip('modified_time_missing'); continue; }
    // A Deal that is looked at but not moved (ignored under the lock, or a rolled-back failure such as a deadlock or a lost compare-and-swap) is rotated to the back of the
    // queue like every other look (the batch is ordered by updatedAt), so a few permanently refused Cases can never starve the others. The Case itself is untouched and is
    // selected again on a later pass; nothing is retried inside this pass.
    const rotate = async (code) => { try { await skip(code); } catch { /* the rotation is best effort; the next pass tries again */ } };
    try {
      const result = await applyHmrStage(ctx, link, caseRecord, read.deal, stage.entry, modifiedAt);
      if (result.result === 'applied') applied += 1;
      else if (result.code !== 'no_change') await rotate(`ignored_${result.code}`); // 'no_change' already touched the link inside its transaction
    } catch (err) {
      ctx.log.warn(`[hmr-stage-sync] deal ${link.bitrixDealId}: not applied (${err && err.name ? err.name : 'error'}); retried on a later pass`);
      await rotate('apply_failed');
    }
  }
  return { active: true, checked, applied };
}

module.exports = { syncHmrStages, applyHmrStage, isHmrStageSyncActive, BATCH_SIZE, OPEN_CASE_STATUSES };
