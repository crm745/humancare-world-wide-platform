// Teleconsultation (SPA Entity Type 1066, Category 42):
//   1) Outbound Confirmed stage sync (bitrix.tele.stage_confirm) after explicit patient quotation acceptance.
//   2) Inbound stage sync for Activate (DT1066_42:UC_IHTE5U -> in_progress) and Case Completed (DT1066_42:SUCCESS -> completed).
// Quoted, Invoice, Deal lost, and Junk are never exposed as patient-facing milestones or applied to Case status.
const os = require('os');
const crypto = require('crypto');
const { prisma: defaultPrisma } = require('../../db/prisma');
const { TELE_SERVICE_KEY, TELE_STAGE_SYNC_FLAG, dealFlagState } = require('./bitrix-config');
const { dealServiceStatus } = require('./deal-services');
const { TELE_PROFILE, PROFILE_TELE } = require('./bitrix-profiles');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { gatewayForPass } = require('./queue/dispatcher');
const bitrixSpaApi = require('./bitrix-spa.api');

const BATCH_SIZE = 10;
const MAX_CONSECUTIVE_FAILURES = 3;
const MAX_CONFIRM_ATTEMPTS = 8;
const LEASE_SECONDS = 120;
const TELE_CONFIRM_EVENT = 'bitrix.tele.stage_confirm';
const TELE_CONFIRM_ENTITY_TYPE = 'bitrix_tele_stage';
const TELE_CONFIRMED_STAGE_ID = 'DT1066_42:CLIENT';

const OPEN_CASE_STATUSES = ['submitted', 'scheduled', 'in_progress'];
const CLOSED_STATUSES = new Set(['completed', 'cancelled']);
const STATUS_RANK = { submitted: 0, scheduled: 1, in_progress: 2, completed: 3 };
const SAFE_GATE_REASONS = new Set(['circuit_open', 'rate_limited', 'unknown']);

// Only Activate and Case Completed advance the Case; Quoted, Confirmed, Invoice, Deal lost, and Junk do not.
const INBOUND_TELE_STAGES = Object.freeze({
  'DT1066_42:UC_IHTE5U': Object.freeze({ key: 'in_progress', status: 'in_progress', label: 'In Progress', rank: 2 }),
  'DT1066_42:SUCCESS': Object.freeze({ key: 'completed', status: 'completed', label: 'Case Completed', rank: 3 }),
});

const isTeleStageSyncActive = (env = process.env) =>
  dealFlagState(TELE_STAGE_SYNC_FLAG, env) === 'on' && dealServiceStatus(TELE_SERVICE_KEY, env).active;

const makeWorkerId = () => `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`.slice(0, 64);

class ConcurrentChangeError extends Error {
  constructor() { super('The Case changed during processing; nothing was written.'); this.name = 'ConcurrentChangeError'; }
}

function parseBitrixTime(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function processTeleConfirmEvents(overrides = {}) {
  const ctx = {
    prisma: defaultPrisma,
    api: bitrixSpaApi,
    env: process.env,
    log: console,
    now: () => new Date(),
    workerId: makeWorkerId(),
    ...overrides,
  };
  if (!dealServiceStatus(TELE_SERVICE_KEY, ctx.env).active) return { active: false, processed: 0, completed: 0, failed: 0 };
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStartPortal();
  if (!start.ok) return { active: true, processed: 0, completed: 0, failed: 0, paused: start.reason };

  const now = ctx.now();
  const due = await ctx.prisma.integrationOutbox.findMany({
    where: {
      eventType: TELE_CONFIRM_EVENT,
      entityType: TELE_CONFIRM_ENTITY_TYPE,
      status: 'pending',
      nextAttemptAt: { lte: now },
      OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
    },
    orderBy: { id: 'asc' },
    take: BATCH_SIZE,
  });

  let processed = 0;
  let completed = 0;
  let failed = 0;
  for (const event of due) {
    const leaseUntil = new Date(ctx.now().getTime() + LEASE_SECONDS * 1000);
    const claimed = await ctx.prisma.integrationOutbox.updateMany({
      where: {
        id: event.id,
        status: 'pending',
        attempts: event.attempts,
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
      },
      data: {
        status: 'processing',
        attempts: { increment: 1 },
        lockedBy: ctx.workerId,
        lockedUntil: leaseUntil,
      },
    });
    if (claimed.count !== 1) continue;
    processed += 1;

    const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
    const bitrixDealId = String(payload.bitrixDealId || event.entityId || '');
    const stageId = String(payload.stageId || TELE_CONFIRMED_STAGE_ID);
    const nextAttempt = Number(event.attempts) + 1;

    try {
      await ctx.api.updateSpaItem(
        bitrixDealId,
        { stageId },
        {
          env: ctx.env,
          serviceKey: TELE_SERVICE_KEY,
          capability: 'deal',
          entityTypeId: TELE_PROFILE.entityTypeId,
          categoryId: TELE_PROFILE.categoryId,
        },
      );
      await ctx.prisma.$transaction(async (tx) => {
        await tx.integrationOutbox.updateMany({
          where: { id: event.id, status: 'processing', lockedBy: ctx.workerId },
          data: { status: 'completed', lastError: null, lockedBy: null, lockedUntil: null, completedAt: ctx.now() },
        });
        if (event.caseId) {
          await tx.bitrixDealLink.updateMany({
            where: { caseId: event.caseId, bitrixDealId },
            data: { stageId, lastSyncedAt: ctx.now(), lastError: null },
          });
          await appendAuditLog(tx, {
            caseId: event.caseId,
            entityType: 'integration_outbox',
            entityId: String(event.id),
            action: 'bitrix.tele.stage_confirmed',
            actorType: 'system',
            source: 'tele_stage_sync',
            reasonCode: 'quotation_accepted',
            afterData: { bitrixDealId, bitrixStageId: stageId },
            correlationId: `outbox:${event.id}`,
            idempotencyKey: `bitrix.tele.stage_confirmed:${event.id}`,
          });
        }
      });
      completed += 1;
    } catch (err) {
      const definitive = err && err.outcome === 'definitive';
      const exhausted = nextAttempt >= MAX_CONFIRM_ATTEMPTS;
      const status = definitive || exhausted ? 'failed' : 'pending';
      const delaySec = Math.min(60 * nextAttempt, 900);
      const code = String((err && err.code) || 'bitrix_update_failed').slice(0, 64);
      await ctx.prisma.integrationOutbox.updateMany({
        where: { id: event.id, status: 'processing', lockedBy: ctx.workerId },
        data: {
          status,
          lastError: code,
          nextAttemptAt: new Date(ctx.now().getTime() + delaySec * 1000),
          lockedBy: null,
          lockedUntil: null,
        },
      });
      if (status === 'failed') failed += 1;
    }
  }
  return { active: true, processed, completed, failed };
}

async function applyTeleStage(ctx, link, caseRecord, item, entry, modifiedAt) {
  const stageId = item.stageId;
  const idemKey = `bitrix.tele.stage:${link.bitrixDealId}:${stageId}:${modifiedAt.toISOString()}`;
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
      action: 'bitrix.tele.stage_synced',
      actorType: 'bitrix',
      source: 'bitrix_poll',
      reasonCode: `stage:${entry.key}`,
      beforeData: { status: current.status, stageVersion: Number(current.stage_version) },
      afterData: { status: entry.status, stageVersion: Number(current.stage_version) + 1, bitrixStageId: stageId, bitrixDealId: link.bitrixDealId, caseReference: caseRecord.referenceNumber },
      correlationId: `tele-stage:${link.bitrixDealId}`,
      idempotencyKey: idemKey,
    });
    outcome = { result: 'applied', stage: entry.key };
  });
  return outcome;
}

async function syncTeleStages(overrides = {}) {
  const ctx = { prisma: defaultPrisma, api: bitrixSpaApi, env: process.env, log: console, ...overrides };
  if (!isTeleStageSyncActive(ctx.env)) return { active: false, checked: 0, applied: 0 };
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStartPortal();
  if (!start.ok) return { active: true, checked: 0, applied: 0, paused: start.reason };

  const links = await ctx.prisma.bitrixDealLink.findMany({
    where: {
      bitrixDealId: { not: null },
      entityType: 'spa',
      profile: PROFILE_TELE,
      categoryId: String(TELE_PROFILE.categoryId),
      case: { is: { status: { in: OPEN_CASE_STATUSES }, serviceRequest: { is: { serviceKey: TELE_SERVICE_KEY, bitrixLeadId: null } } } },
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
    checked += 1;
    const caseRecord = link.case;
    const request = caseRecord && caseRecord.serviceRequest;
    if (!request || !caseRecord.referenceNumber) continue;

    const read = await ctx.api.getSpaItem(link.bitrixDealId, {
      env: ctx.env,
      serviceKey: TELE_SERVICE_KEY,
      capability: 'stage_sync',
      entityTypeId: TELE_PROFILE.entityTypeId,
      categoryId: TELE_PROFILE.categoryId,
    });
    if (read.status !== 'ok') {
      failures += read.status === 'uncertain' ? 1 : 0;
      const gateReason = read.gateReason ? (SAFE_GATE_REASONS.has(read.gateReason) ? read.gateReason : 'unknown') : '';
      const detail = [read.reason, gateReason].filter(Boolean).join(': ');
      ctx.log.warn(`[tele-stage-sync] item ${link.bitrixDealId}: ${read.status}${detail ? ` (${detail})` : ''}`);
      continue;
    }
    failures = 0;
    const { item } = read;
    if (
      link.entityType !== 'spa'
      || (link.entityTypeId != null && Number(link.entityTypeId) !== TELE_PROFILE.entityTypeId)
      || String(item.id) !== String(link.bitrixDealId)
      || (item.entityTypeId != null && Number(item.entityTypeId) !== TELE_PROFILE.entityTypeId)
      || String(item.categoryId) !== String(TELE_PROFILE.categoryId)
    ) {
      ctx.log.warn(`[tele-stage-sync] item ${link.bitrixDealId}: not verifiable, skipped`);
      continue;
    }
    const entry = INBOUND_TELE_STAGES[item.stageId];
    if (!entry) continue; // Quoted, Confirmed, Invoice, Deal lost, Junk are ignored here
    const modifiedAt = parseBitrixTime(item.updatedTime || item.movedTime || item.createdTime) || new Date();
    const res = await applyTeleStage(ctx, link, caseRecord, item, entry, modifiedAt);
    if (res && res.result === 'applied') applied += 1;
  }
  return { active: true, checked, applied };
}

module.exports = {
  processTeleConfirmEvents,
  syncTeleStages,
  isTeleStageSyncActive,
  TELE_CONFIRM_EVENT,
  TELE_CONFIRM_ENTITY_TYPE,
  TELE_CONFIRMED_STAGE_ID,
  INBOUND_TELE_STAGES,
};
