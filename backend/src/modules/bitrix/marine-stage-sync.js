// Marine Medical Safety (Category 42 Deal): records patient-facing tracking milestones from Bitrix Deal stages.
// Only four milestones are exposed to patients:
//   C42:NEW         -> submitted (Request received, already present at submission)
//   C42:PREPARATION -> payment (Quote approved)
//   C42:EXECUTING   -> in_progress (In Progress)
//   C42:WON         -> completed (Completed)
// C42:PREPAYMENT_INVOIC, C42:FINAL_INVOICE, C42:UC_M0BI8N (Junk), C42:LOSE (Deal lost), C42:APOLOGY (Duplicate),
// and unknown stages carry no milestone and never complete a Case or regress existing milestones.
const { MARINE_SERVICE_KEY, MARINE_STAGE_SYNC_FLAG, dealFlagState } = require('./bitrix-config');
const { dealServiceStatus } = require('./deal-services');
const { MARINE_PROFILE, MARINE_STAGES, PROFILE_MARINE, lookupActualStage } = require('./bitrix-profiles');
const { dealProblem, linkProfileProblem } = require('./bitrix-profile-runtime');
const { serviceValueProblem } = require('./deal-document-safeguards');
const { testMarkerProblem } = require('../../common/safety/test-data-marker');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { gatewayForPass } = require('./queue/dispatcher');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const bitrixDealApi = require('./bitrix-deal.api');

const BATCH_SIZE = 10;
const MAX_CONSECUTIVE_FAILURES = 3;
const MILESTONE_RANK = Object.freeze({ payment: 1, in_progress: 2, completed: 3 });

const isMarineStageSyncActive = (env = process.env) =>
  dealFlagState(MARINE_STAGE_SYNC_FLAG, env) === 'on' && dealServiceStatus(MARINE_SERVICE_KEY, env).active;

async function recordMilestone(ctx, link, caseRecord, stageId, milestone, modifiedAt) {
  const idemKey = `bitrix.marine.milestone:${milestone}`;
  let applied = false;
  await ctx.prisma.$transaction(async (tx) => {
    const [current] = await tx.$queryRaw`SELECT id, status FROM cases WHERE id = ${caseRecord.id} FOR UPDATE`;
    if (!current || current.status === 'cancelled') return;
    const [requestRow] = await tx.$queryRaw`SELECT id, status FROM service_requests WHERE id = ${caseRecord.serviceRequest.id} FOR UPDATE`;
    if (!requestRow || requestRow.status === 'cancelled') return;

    const freshLink = await tx.bitrixDealLink.findUnique({ where: { id: link.id } });
    if (freshLink && freshLink.externalModifiedAt && modifiedAt && modifiedAt.getTime() < new Date(freshLink.externalModifiedAt).getTime()) {
      return;
    }

    await tx.bitrixDealLink.updateMany({
      where: { id: link.id, caseId: caseRecord.id },
      data: { stageId, lastSyncedAt: new Date(), lastError: null, ...(modifiedAt ? { externalModifiedAt: modifiedAt } : {}) },
    });

    if (!milestone || !Object.prototype.hasOwnProperty.call(MILESTONE_RANK, milestone)) return;

    const existingEvents = await tx.caseStageEvent.findMany({
      where: { caseId: caseRecord.id, stage: { in: Object.keys(MILESTONE_RANK) } },
      select: { stage: true },
    });
    const targetRank = MILESTONE_RANK[milestone];
    if (existingEvents.some((ev) => (MILESTONE_RANK[ev.stage] || 0) >= targetRank)) return;

    await tx.caseStageEvent.create({
      data: {
        caseId: caseRecord.id,
        stage: milestone,
        note: null,
        actorType: 'bitrix',
        actorId: null,
        source: 'bitrix_poll',
        reasonCode: `bitrix:${stageId}`,
        idempotencyKey: idemKey,
        externalModifiedAt: modifiedAt,
      },
    });
    await appendAuditLog(tx, {
      caseId: caseRecord.id,
      entityType: 'case',
      entityId: String(caseRecord.id),
      action: 'bitrix.marine.stage_synced',
      actorType: 'bitrix',
      source: 'bitrix_poll',
      reasonCode: `stage:${milestone}`,
      afterData: {
        status: current.status,
        bitrixStageId: stageId,
        bitrixDealId: link.bitrixDealId,
        caseReference: caseRecord.referenceNumber,
      },
      correlationId: `marine-stage:${link.bitrixDealId}`,
      idempotencyKey: `${idemKey}:case:${caseRecord.id}`,
    });
    applied = true;
  });
  return applied;
}

async function syncMarineStages(overrides = {}) {
  const ctx = {
    prisma: overrides.prisma || require('../../db/prisma').prisma,
    api: bitrixDealApi,
    env: process.env,
    log: console,
    ...overrides,
  };
  if (!isMarineStageSyncActive(ctx.env)) return { active: false, checked: 0, applied: 0 };
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStart(PRIVATE_CHARTER_QUEUE);
  if (!start.ok) return { active: true, checked: 0, applied: 0, paused: start.reason };

  const links = await ctx.prisma.bitrixDealLink.findMany({
    where: {
      bitrixDealId: { not: null },
      entityType: 'deal',
      profile: PROFILE_MARINE,
      categoryId: String(MARINE_PROFILE.categoryId),
      case: {
        is: {
          status: { notIn: ['completed', 'cancelled'] },
          stageEvents: { none: { stage: 'completed' } },
          serviceRequest: { is: { serviceKey: MARINE_SERVICE_KEY, bitrixLeadId: null, marineApprovedAt: { not: null } } },
        },
      },
    },
    include: { case: { include: { serviceRequest: true } } },
    orderBy: { lastSyncedAt: 'asc' },
    take: BATCH_SIZE,
  });

  let checked = 0;
  let applied = 0;
  let failures = 0;
  for (const link of links) {
    if (failures >= MAX_CONSECUTIVE_FAILURES) break;
    const caseRecord = link.case;
    const request = caseRecord && caseRecord.serviceRequest;
    await ctx.prisma.bitrixDealLink.update({ where: { id: link.id }, data: { lastSyncedAt: new Date() } });
    if (!request || link.entityType !== 'deal' || linkProfileProblem(link, MARINE_PROFILE)) continue;
    if (testMarkerProblem(request.patientName, ctx.env)) continue;
    checked += 1;

    try {
      const read = await ctx.api.getDeal(link.bitrixDealId, {
        env: ctx.env,
        serviceKey: MARINE_SERVICE_KEY,
        capability: 'stage_sync',
      });
      if (read.status !== 'ok') {
        failures += read.status === 'uncertain' ? 1 : 0;
        ctx.log.warn(`[marine-stage-sync] deal ${link.bitrixDealId}: ${read.status}${read.reason ? ` (${read.reason})` : ''}`);
        continue;
      }
      failures = 0;

      const problem = dealProblem(MARINE_PROFILE, read.deal, link.bitrixDealId, caseRecord.referenceNumber)
        || serviceValueProblem(MARINE_SERVICE_KEY, read.deal, ctx.env);
      if (problem) {
        ctx.log.warn(`[marine-stage-sync] deal ${link.bitrixDealId}: not verifiable (${problem}), skipped`);
        continue;
      }

      const stage = lookupActualStage(read.deal.STAGE_ID, MARINE_STAGES);
      if (!stage.ok) continue;
      const modifiedAt = new Date(read.deal.DATE_MODIFY);
      const known = typeof read.deal.DATE_MODIFY === 'string' && !Number.isNaN(modifiedAt.getTime());
      if (await recordMilestone(ctx, link, caseRecord, read.deal.STAGE_ID, stage.entry.milestone || null, known ? modifiedAt : null)) {
        applied += 1;
      }
    } catch (err) {
      ctx.log.warn(`[marine-stage-sync] deal ${link.bitrixDealId}: not applied (${err && err.name ? err.name : 'error'}); retried on a later pass`);
    }
  }
  return { active: true, checked, applied };
}

module.exports = { syncMarineStages, isMarineStageSyncActive, BATCH_SIZE, MILESTONE_RANK };
