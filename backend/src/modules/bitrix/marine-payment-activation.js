// Marine Medical Safety (Category 42 Deal): Bitrix Deal activation (C42:PREPARATION -> C42:EXECUTING)
// authorized ONLY by a verified settled payment (Razorpay payment.captured -> hasConfirmedPayment === true).
// Patient quotation acceptance alone never triggers Deal activation, and Razorpay stores stay decoupled from Bitrix.
const { MARINE_SERVICE_KEY } = require('./bitrix-config');
const { serviceCapabilityStatus } = require('./deal-services');
const { MARINE_PROFILE, PROFILE_MARINE, MARINE_QUOTED_STAGE_ID } = require('./bitrix-profiles');
const { dealProblem } = require('./bitrix-profile-runtime');
const { serviceValueProblem } = require('./deal-document-safeguards');
const { hasConfirmedPayment } = require('../payments/payment-settlement');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { gatewayForPass } = require('./queue/dispatcher');
const bitrixDealApi = require('./bitrix-deal.api');

const MARINE_ACTIVATE_FROM_STAGE = MARINE_QUOTED_STAGE_ID; // C42:PREPARATION
const MARINE_ACTIVATE_TO_STAGE = 'C42:EXECUTING';
const BATCH_SIZE = 10;
const CLOSED_CASE_STATUSES = ['completed', 'cancelled'];

async function processMarineDealActivations(overrides = {}) {
  const ctx = {
    prisma: overrides.prisma || require('../../db/prisma').prisma,
    api: bitrixDealApi,
    env: process.env,
    log: console,
    now: () => new Date(),
    ...overrides,
  };
  if (!serviceCapabilityStatus(MARINE_SERVICE_KEY, 'stage_sync', ctx.env).allowed) {
    return { active: false, processed: 0, completed: 0, skipped: 0, failed: 0 };
  }
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStartPortal();
  if (!start.ok) return { active: true, processed: 0, completed: 0, skipped: 0, failed: 0, paused: start.reason };

  const links = await ctx.prisma.bitrixDealLink.findMany({
    where: {
      bitrixDealId: { not: null },
      entityType: 'deal',
      profile: PROFILE_MARINE,
      categoryId: String(MARINE_PROFILE.categoryId),
      OR: [{ stageId: null }, { stageId: MARINE_ACTIVATE_FROM_STAGE }],
      case: {
        is: {
          status: { notIn: CLOSED_CASE_STATUSES },
          serviceRequest: {
            is: {
              serviceKey: MARINE_SERVICE_KEY,
              bitrixLeadId: null,
              marineApprovedAt: { not: null },
            },
          },
        },
      },
    },
    include: { case: { include: { serviceRequest: true } } },
    orderBy: { lastSyncedAt: 'asc' },
    take: BATCH_SIZE,
  });

  let processed = 0;
  let completed = 0;
  let skipped = 0;
  let failed = 0;
  for (const link of links) {
    const caseRecord = link.case;
    const request = caseRecord && caseRecord.serviceRequest;
    if (!caseRecord || !request || request.serviceKey !== MARINE_SERVICE_KEY || !request.marineApprovedAt || link.entityType !== 'deal' || link.profile !== PROFILE_MARINE) {
      skipped += 1;
      continue;
    }
    processed += 1;

    try {
      if (!(await hasConfirmedPayment(ctx.prisma, caseRecord.id))) {
        skipped += 1;
        continue;
      }

      const bitrixDealId = String(link.bitrixDealId);
      const read = await ctx.api.getDeal(bitrixDealId, { env: ctx.env, serviceKey: MARINE_SERVICE_KEY, capability: 'stage_sync' });
      if (read.status !== 'ok') {
        skipped += 1;
        continue;
      }
      const identity = dealProblem(MARINE_PROFILE, read.deal, bitrixDealId, caseRecord.referenceNumber)
        || serviceValueProblem(MARINE_SERVICE_KEY, read.deal, ctx.env);
      if (identity) {
        failed += 1;
        ctx.log.warn(`[marine-payment-activation] deal ${bitrixDealId}: ${identity}`);
        continue;
      }

      const currentStage = read.deal.STAGE_ID;
      if (currentStage !== MARINE_ACTIVATE_FROM_STAGE && currentStage !== MARINE_ACTIVATE_TO_STAGE) {
        skipped += 1;
        continue;
      }

      if (currentStage === MARINE_ACTIVATE_FROM_STAGE) {
        await ctx.api.updateDealStage(bitrixDealId, MARINE_ACTIVATE_TO_STAGE, {
          env: ctx.env,
          serviceKey: MARINE_SERVICE_KEY,
          capability: 'stage_sync',
          expectedCategoryId: MARINE_PROFILE.categoryId,
        });
      }

      await ctx.prisma.$transaction(async (tx) => {
        await tx.bitrixDealLink.updateMany({
          where: { id: link.id, caseId: caseRecord.id },
          data: { stageId: MARINE_ACTIVATE_TO_STAGE, lastSyncedAt: ctx.now(), lastError: null },
        });
        await appendAuditLog(tx, {
          caseId: caseRecord.id,
          entityType: 'case',
          entityId: String(caseRecord.id),
          action: 'bitrix.marine.stage_activated',
          actorType: 'system',
          source: 'marine_payment_activation',
          reasonCode: currentStage === MARINE_ACTIVATE_TO_STAGE ? 'already_executing' : 'payment_confirmed',
          afterData: { bitrixDealId, bitrixStageId: MARINE_ACTIVATE_TO_STAGE },
          correlationId: `marine-activate:${caseRecord.id}`,
          idempotencyKey: `bitrix.marine.stage_activated:case:${caseRecord.id}`,
        });
      });
      completed += 1;
    } catch (err) {
      failed += 1;
      ctx.log.warn(`[marine-payment-activation] case ${caseRecord.id}: ${(err && err.code) || 'error'}`);
    }
  }
  return { active: true, processed, completed, skipped, failed };
}

module.exports = {
  MARINE_ACTIVATE_FROM_STAGE,
  MARINE_ACTIVATE_TO_STAGE,
  processMarineDealActivations,
};
