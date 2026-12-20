// Teleconsultation (SPA Entity Type 1066, Category 42): background detection of Quotation PDF (UF_CRM_10_1796454373618),
// Final Quotation Amount (UF_CRM_10_1796454332307), and Final Quotation Currency (UF_CRM_10_1796455049166) on a linked Tele SPA item.
const { prisma: defaultPrisma } = require('../../db/prisma');
const { TELE_SERVICE_KEY } = require('./bitrix-config');
const { serviceCapabilityStatus } = require('./deal-services');
const { TELE_PROFILE, PROFILE_TELE } = require('./bitrix-profiles');
const { linkProfileProblem } = require('./bitrix-profile-runtime');
const { detectAndEnqueueQuotationSync } = require('./quotation-outbox');
const { quotationCaseProblem } = require('../quotations/quotation-eligibility');
const { gatewayForPass } = require('./queue/dispatcher');
const bitrixSpaApi = require('./bitrix-spa.api');

const BATCH_SIZE = 10;
const MIN_RECHECK_MINUTES = 5;
const MAX_CONSECUTIVE_FAILURES = 3;
const CLOSED_CASE_STATUSES = ['completed', 'cancelled'];
const SAFE_GATE_REASONS = new Set(['circuit_open', 'rate_limited', 'unknown']);

async function detectTeleQuotations(overrides = {}) {
  const ctx = { prisma: defaultPrisma, api: bitrixSpaApi, env: process.env, log: console, now: () => Date.now(), ...overrides };
  if (!serviceCapabilityStatus(TELE_SERVICE_KEY, 'quotation', ctx.env).allowed) return { active: false, checked: 0, queued: 0 };
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStartPortal();
  if (!start.ok) return { active: true, checked: 0, queued: 0, paused: start.reason };

  const cutoff = new Date(ctx.now() - MIN_RECHECK_MINUTES * 60 * 1000);
  const links = await ctx.prisma.bitrixDealLink.findMany({
    where: {
      bitrixDealId: { not: null },
      entityType: 'spa',
      profile: PROFILE_TELE,
      categoryId: String(TELE_PROFILE.categoryId),
      OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lt: cutoff } }],
      case: { is: { status: { notIn: CLOSED_CASE_STATUSES }, serviceRequest: { is: { serviceKey: TELE_SERVICE_KEY, bitrixLeadId: null } } } },
    },
    include: { case: { include: { serviceRequest: true } } },
    orderBy: { lastAttemptAt: 'asc' },
    take: BATCH_SIZE,
  });

  let checked = 0;
  let queued = 0;
  let failures = 0;
  for (const link of links) {
    if (failures >= MAX_CONSECUTIVE_FAILURES) break;
    checked += 1;
    await ctx.prisma.bitrixDealLink.update({ where: { id: link.id }, data: { lastAttemptAt: new Date(ctx.now()) } });

    const caseRecord = link.case;
    const request = caseRecord && caseRecord.serviceRequest;
    if (!request || linkProfileProblem(link, TELE_PROFILE)) continue;
    if (quotationCaseProblem({ ...caseRecord, bitrixDealLink: link }, request, ctx.env)) continue;

    const read = await ctx.api.getSpaItem(link.bitrixDealId, {
      env: ctx.env,
      serviceKey: TELE_SERVICE_KEY,
      capability: 'quotation',
      entityTypeId: TELE_PROFILE.entityTypeId,
      categoryId: TELE_PROFILE.categoryId,
    });
    if (read.status !== 'ok') {
      failures += read.status === 'uncertain' ? 1 : 0;
      const gateReason = read.gateReason ? (SAFE_GATE_REASONS.has(read.gateReason) ? read.gateReason : 'unknown') : '';
      const detail = [read.reason, gateReason].filter(Boolean).join(': ');
      ctx.log.warn(`[tele-quotation-detect] item ${link.bitrixDealId}: ${read.status}${detail ? ` (${detail})` : ''}`);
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
      ctx.log.warn(`[tele-quotation-detect] item ${link.bitrixDealId}: not verifiable, skipped`);
      continue;
    }
    const normalized = {
      ...item,
      ID: item.id,
      STAGE_ID: item.stageId,
      opportunity: item.opportunity ?? item.OPPORTUNITY,
      currencyId: item.currencyId ?? item.CURRENCY_ID,
    };
    try {
      const result = await detectAndEnqueueQuotationSync(ctx.prisma, caseRecord, normalized, TELE_PROFILE);
      if (result.queued) queued += 1;
    } catch (err) {
      ctx.log.warn(`[tele-quotation-detect] item ${link.bitrixDealId}: quotation event not recorded (${err && err.name ? err.name : 'error'})`);
    }
  }
  return { active: true, checked, queued };
}

module.exports = { detectTeleQuotations, BATCH_SIZE, MIN_RECHECK_MINUTES, MAX_CONSECUTIVE_FAILURES };
