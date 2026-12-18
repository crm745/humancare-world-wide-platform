// Medical Value Travel (SPA Entity Type 1042, Category 14): synchronizes the 5 approved patient-facing stages
// from Bitrix24 (DYNAMIC_1042_STAGE_14) into the HumanCare Case, ServiceRequest, and CaseStageEvent.
// Internal operational stages (Standown, Junk Lead, Admission, Discharge, Payment, Invoice, Deal Lost) are never exposed or applied.
const { prisma: defaultPrisma } = require('../../db/prisma');
const { MVT_SERVICE_KEY, MVT_STAGE_SYNC_FLAG, dealFlagState } = require('./bitrix-config');
const { dealServiceStatus } = require('./deal-services');
const { MVT_PROFILE, MVT_STAGES, PROFILE_MVT } = require('./bitrix-profiles');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { gatewayForPass } = require('./queue/dispatcher');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const bitrixSpaApi = require('./bitrix-spa.api');

const BATCH_SIZE = 10;
const MAX_CONSECUTIVE_FAILURES = 3;
const OPEN_CASE_STATUSES = ['submitted', 'scheduled', 'in_progress'];
const CLOSED_STATUSES = new Set(['completed', 'cancelled']);
const STATUS_RANK = { submitted: 0, scheduled: 1, in_progress: 2, completed: 3 };
const SAFE_GATE_REASONS = new Set(['circuit_open', 'rate_limited', 'unknown']);

const isMvtStageSyncActive = (env = process.env) =>
  dealFlagState(MVT_STAGE_SYNC_FLAG, env) === 'on' && dealServiceStatus(MVT_SERVICE_KEY, env).active;

class ConcurrentChangeError extends Error {
  constructor() { super('The Case changed during processing; nothing was written.'); this.name = 'ConcurrentChangeError'; }
}

function parseBitrixTime(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function applyMvtStage(ctx, link, caseRecord, item, entry, modifiedAt) {
  const stageId = item.stageId;
  const idemKey = `bitrix.mvt.stage:${link.bitrixDealId}:${stageId}:${modifiedAt.toISOString()}`;
  let outcome;
  await ctx.prisma.$transaction(async (tx) => {
    const [current] = await tx.$queryRaw`SELECT id, status, stage_version FROM cases WHERE id = ${caseRecord.id} FOR UPDATE`;
    if (!current) throw new ConcurrentChangeError();
    const fresh = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
    const touch = (data) => tx.bitrixDealLink.update({ where: { caseId: caseRecord.id }, data: { lastSyncedAt: new Date(), lastError: null, ...data } });

    if (CLOSED_STATUSES.has(current.status)) { outcome = { result: 'ignored', code: 'case_closed' }; return; }
    const [requestRow] = await tx.$queryRaw`SELECT id, status FROM service_requests WHERE id = ${caseRecord.serviceRequest.id} FOR UPDATE`;
    if (!requestRow || requestRow.status === 'cancelled') { outcome = { result: 'ignored', code: 'request_closed' }; return; }
    if (entry.status !== 'completed' && requestRow.status === 'completed') { outcome = { result: 'ignored', code: 'request_completed' }; return; }

    const already = await tx.caseStageEvent.findFirst({ where: { caseId: caseRecord.id, idempotencyKey: idemKey }, select: { id: true } });
    if (already) { outcome = { result: 'ignored', code: 'already_applied' }; return; }
    if (fresh && fresh.externalModifiedAt && modifiedAt.getTime() < new Date(fresh.externalModifiedAt).getTime()) {
      outcome = { result: 'ignored', code: 'stale' };
      return;
    }

    const sameStatusNewMilestone = entry.status === current.status && entry.milestone && stageId !== (fresh && fresh.stageId);
    if (!OPEN_CASE_STATUSES.includes(current.status) || (STATUS_RANK[entry.status] < STATUS_RANK[current.status]) || (entry.status === current.status && !sameStatusNewMilestone)) {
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
        caseId: caseRecord.id,
        stage: entry.key,
        note: entry.label,
        previousStage: current.status,
        actorType: 'bitrix',
        actorId: null,
        source: 'bitrix_poll',
        reasonCode: `bitrix:${stageId}`,
        idempotencyKey: idemKey,
        externalModifiedAt: modifiedAt,
      },
    });

    const requestChanged = await tx.serviceRequest.updateMany({
      where: { id: caseRecord.serviceRequest.id, status: { notIn: entry.status === 'completed' ? ['cancelled'] : ['cancelled', 'completed'] } },
      data: { status: entry.status },
    });
    if (requestChanged.count !== 1) throw new ConcurrentChangeError();

    await touch({ stageId, externalModifiedAt: modifiedAt, syncStatus: 'synced' });
    await appendAuditLog(tx, {
      caseId: caseRecord.id,
      entityType: 'case',
      entityId: caseRecord.id,
      action: 'bitrix.mvt.stage_synced',
      actorType: 'bitrix',
      source: 'bitrix_poll',
      reasonCode: `stage:${entry.milestone || entry.key}`,
      beforeData: { status: current.status, stageVersion: Number(current.stage_version) },
      afterData: { status: entry.status, stageVersion: Number(current.stage_version) + 1, bitrixStageId: stageId, bitrixDealId: link.bitrixDealId, caseReference: caseRecord.referenceNumber },
      correlationId: `mvt-stage:${link.bitrixDealId}`,
      idempotencyKey: idemKey,
    });
    outcome = { result: 'applied', stage: entry.key, milestone: entry.milestone };
  });
  return outcome;
}

async function syncMvtStages(overrides = {}) {
  const ctx = { prisma: defaultPrisma, api: bitrixSpaApi, env: process.env, log: console, ...overrides };
  if (!isMvtStageSyncActive(ctx.env)) return { active: false, checked: 0, applied: 0 };
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStart(PRIVATE_CHARTER_QUEUE);
  if (!start.ok) return { active: true, checked: 0, applied: 0, paused: start.reason };

  const links = await ctx.prisma.bitrixDealLink.findMany({
    where: {
      bitrixDealId: { not: null },
      entityType: 'spa',
      profile: PROFILE_MVT,
      categoryId: String(MVT_PROFILE.categoryId),
      case: { is: { status: { in: OPEN_CASE_STATUSES }, serviceRequest: { is: { serviceKey: MVT_SERVICE_KEY, bitrixLeadId: null } } } },
    },
    include: { case: { include: { serviceRequest: true } } },
    orderBy: { updatedAt: 'asc' },
    take: BATCH_SIZE,
  });

  let checked = 0;
  let applied = 0;
  let failures = 0;
  for (const link of links) {
    if (failures >= MAX_CONSECUTIVE_FAILURES) break;
    const caseRecord = link.case;
    const request = caseRecord && caseRecord.serviceRequest;
    if (!request) continue;
    checked += 1;

    const read = await ctx.api.getSpaItem(link.bitrixDealId, { env: ctx.env, serviceKey: MVT_SERVICE_KEY, capability: 'stage_sync' });
    if (read.status !== 'ok') {
      failures += read.status === 'uncertain' ? 1 : 0;
      const gateReason = read.gateReason ? (SAFE_GATE_REASONS.has(read.gateReason) ? read.gateReason : 'unknown') : '';
      const detail = [read.reason, gateReason].filter(Boolean).join(': ');
      ctx.log.warn(`[mvt-stage-sync] item ${link.bitrixDealId}: ${read.status}${detail ? ` (${detail})` : ''}`);
      continue;
    }
    failures = 0;

    const { item } = read;
    if (
      link.entityType !== 'spa'
      || (link.entityTypeId != null && Number(link.entityTypeId) !== MVT_PROFILE.entityTypeId)
      || String(item.id) !== String(link.bitrixDealId)
      || (item.entityTypeId != null && Number(item.entityTypeId) !== MVT_PROFILE.entityTypeId)
      || String(item.categoryId) !== String(MVT_PROFILE.categoryId)
    ) {
      ctx.log.warn(`[mvt-stage-sync] item ${link.bitrixDealId}: SPA association mismatch, skipped`);
      continue;
    }
    const entry = Object.prototype.hasOwnProperty.call(MVT_STAGES, item.stageId) ? MVT_STAGES[item.stageId] : null;
    if (!entry) {
      // Internal operational stages (Standown, Junk Lead, Admission, Discharge, Payment, Invoice, Deal Lost) are ignored.
      continue;
    }
    const modifiedAt = parseBitrixTime(item.updatedTime || item.movedTime || item.createdTime) || new Date();
    const res = await applyMvtStage(ctx, link, caseRecord, item, entry, modifiedAt);
    if (res && res.result === 'applied') applied += 1;
  }
  return { active: true, checked, applied };
}

module.exports = {
  syncMvtStages,
  applyMvtStage,
  isMvtStageSyncActive,
  BATCH_SIZE,
  MAX_CONSECUTIVE_FAILURES,
};
