// Ground Ambulance (Category 18): synchronizes Activate (C18:EXECUTING -> in_progress) and Case Completed (C18:WON -> completed)
// into the HumanCare Case and ServiceRequest. Preserves the payment-before-Activate rule: Activate only advances status when
// an accepted quotation has fully settled, issued quotation invoices with no unresolved refunds.
const { prisma: defaultPrisma } = require('../../db/prisma');
const { GROUND_SERVICE_KEY, GROUND_STAGE_SYNC_FLAG, dealFlagState } = require('./bitrix-config');
const { dealServiceStatus } = require('./deal-services');
const { GA_PROFILE, GA_STAGES, PROFILE_GA, lookupActualStage } = require('./bitrix-profiles');
const { linkProfileProblem } = require('./bitrix-profile-runtime');
const { serviceValueProblem } = require('./deal-document-safeguards');
const { dealProblem } = require('./bitrix-profile-runtime');
const { testMarkerProblem } = require('../../common/safety/test-data-marker');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { gatewayForPass } = require('./queue/dispatcher');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const { hasConfirmedPayment } = require('../payments/payment-settlement');
const bitrixDealApi = require('./bitrix-deal.api');

const BATCH_SIZE = 10;
const MAX_CONSECUTIVE_FAILURES = 3;
const OPEN_CASE_STATUSES = ['submitted', 'scheduled', 'in_progress'];
const CLOSED_STATUSES = new Set(['completed', 'cancelled']);
const STATUS_RANK = { submitted: 0, scheduled: 1, in_progress: 2, completed: 3 };

const isGroundStageSyncActive = (env = process.env) => dealFlagState(GROUND_STAGE_SYNC_FLAG, env) === 'on' && dealServiceStatus(GROUND_SERVICE_KEY, env).active;

class ConcurrentChangeError extends Error {
  constructor() { super('The Case changed during processing; nothing was written.'); this.name = 'ConcurrentChangeError'; }
}

async function applyGroundStage(ctx, link, caseRecord, deal, entry, modifiedAt) {
  const stageId = deal.STAGE_ID;
  const idemKey = `bitrix.ga.stage:${link.bitrixDealId}:${stageId}:${modifiedAt.toISOString()}`;
  let outcome;
  await ctx.prisma.$transaction(async (tx) => {
    const [current] = await tx.$queryRaw`SELECT id, status, stage_version FROM cases WHERE id = ${caseRecord.id} FOR UPDATE`;
    if (!current) throw new ConcurrentChangeError();
    const fresh = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
    const touch = (data) => tx.bitrixDealLink.update({ where: { caseId: caseRecord.id }, data: { lastSyncedAt: new Date(), lastError: null, ...data } });

    if (CLOSED_STATUSES.has(current.status)) { outcome = { result: 'ignored', code: 'case_closed' }; return; }
    const [requestRow] = await tx.$queryRaw`SELECT id, status FROM service_requests WHERE id = ${caseRecord.serviceRequest.id} FOR UPDATE`;
    if (!requestRow || requestRow.status === 'cancelled') { outcome = { result: 'ignored', code: 'request_closed' }; return; }
    if (entry.status === 'in_progress' && requestRow.status === 'completed') { outcome = { result: 'ignored', code: 'request_completed' }; return; }
    const already = await tx.caseStageEvent.findFirst({ where: { caseId: caseRecord.id, idempotencyKey: idemKey }, select: { id: true } });
    if (already) { outcome = { result: 'ignored', code: 'already_applied' }; return; }
    if (fresh && fresh.externalModifiedAt && modifiedAt.getTime() < new Date(fresh.externalModifiedAt).getTime()) { outcome = { result: 'ignored', code: 'stale' }; return; }

    if (!entry.status || !OPEN_CASE_STATUSES.includes(current.status) || STATUS_RANK[entry.status] <= STATUS_RANK[current.status]) {
      await touch({ stageId, externalModifiedAt: modifiedAt });
      outcome = { result: 'ignored', code: 'no_change' };
      return;
    }

    // Payment-before-Activate rule: Confirmed is never proof of payment; verify actual payment records.
    if (entry.status === 'in_progress' && !(await hasConfirmedPayment(tx, caseRecord.id))) {
      await touch({ stageId, externalModifiedAt: modifiedAt });
      outcome = { result: 'ignored', code: 'payment_not_confirmed' };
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
    const requestChanged = await tx.serviceRequest.updateMany({
      where: { id: caseRecord.serviceRequest.id, status: { notIn: entry.status === 'completed' ? ['cancelled'] : ['cancelled', 'completed'] } },
      data: { status: entry.status },
    });
    if (requestChanged.count !== 1) throw new ConcurrentChangeError();
    await touch({ stageId, externalModifiedAt: modifiedAt, syncStatus: 'synced' });
    await appendAuditLog(tx, {
      caseId: caseRecord.id, entityType: 'case', entityId: caseRecord.id, action: 'bitrix.ga.stage_synced', actorType: 'bitrix', source: 'bitrix_poll',
      reasonCode: `stage:${entry.key}`,
      afterData: { status: entry.status, bitrixStageId: stageId, bitrixDealId: link.bitrixDealId, caseReference: caseRecord.referenceNumber },
      correlationId: `ga-stage:${link.bitrixDealId}`, idempotencyKey: `${idemKey}:case:${caseRecord.id}`,
    });
    outcome = { result: 'applied', status: entry.status };
  });
  return outcome;
}

async function syncGroundStages(overrides = {}) {
  const ctx = { prisma: defaultPrisma, api: bitrixDealApi, env: process.env, log: console, ...overrides };
  if (!isGroundStageSyncActive(ctx.env)) return { active: false, checked: 0, applied: 0 };
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStart(PRIVATE_CHARTER_QUEUE);
  if (!start.ok) return { active: true, checked: 0, applied: 0, paused: start.reason };

  const links = await ctx.prisma.bitrixDealLink.findMany({
    where: {
      bitrixDealId: { not: null },
      profile: PROFILE_GA,
      categoryId: String(GA_PROFILE.categoryId),
      case: { is: { status: { in: OPEN_CASE_STATUSES }, serviceRequest: { is: { serviceKey: GROUND_SERVICE_KEY, bitrixLeadId: null } } } },
    },
    include: { case: { include: { serviceRequest: true } } },
    orderBy: { lastSyncedAt: 'asc' },
    take: BATCH_SIZE,
  });

  let checked = 0; let applied = 0; let failures = 0;
  for (const link of links) {
    if (failures >= MAX_CONSECUTIVE_FAILURES) break;
    const caseRecord = link.case;
    const request = caseRecord && caseRecord.serviceRequest;
    await ctx.prisma.bitrixDealLink.update({ where: { id: link.id }, data: { lastSyncedAt: new Date() } });
    if (!request || linkProfileProblem(link, GA_PROFILE)) continue;
    if (testMarkerProblem(request.patientName, ctx.env)) continue;
    checked += 1;

    try {
      const read = await ctx.api.getDeal(link.bitrixDealId, { env: ctx.env, serviceKey: GROUND_SERVICE_KEY });
      if (read.status !== 'ok') {
        failures += read.status === 'uncertain' ? 1 : 0;
        continue;
      }
      failures = 0;
      const deal = read.deal;
      const verifyProblem = dealProblem(GA_PROFILE, deal, link.bitrixDealId, caseRecord.referenceNumber)
        || serviceValueProblem(GROUND_SERVICE_KEY, deal, ctx.env);
      if (verifyProblem) {
        await ctx.prisma.bitrixDealLink.update({ where: { id: link.id }, data: { lastError: `stage_sync:${verifyProblem}`.slice(0, 500) } });
        continue;
      }
      const stage = lookupActualStage(deal.STAGE_ID, GA_STAGES);
      if (!stage.ok) {
        await ctx.prisma.bitrixDealLink.update({ where: { id: link.id }, data: { lastError: `stage_sync:${stage.code}:${deal.STAGE_ID || ''}`.slice(0, 500) } });
        continue;
      }
      const modifiedAt = deal.DATE_MODIFY ? new Date(deal.DATE_MODIFY) : new Date();
      if (Number.isNaN(modifiedAt.getTime())) continue;
      const res = await applyGroundStage(ctx, link, caseRecord, deal, stage.entry, modifiedAt);
      if (res && res.result === 'applied') applied += 1;
    } catch (err) {
      if (!(err instanceof ConcurrentChangeError)) failures += 1;
      ctx.log.warn(`[ga-stage-sync] link ${link.id}: ${err.message}`);
    }
  }
  return { active: true, checked, applied };
}

module.exports = { syncGroundStages, applyGroundStage, hasConfirmedPayment, isGroundStageSyncActive, BATCH_SIZE, OPEN_CASE_STATUSES };
