// Marine Medical Safety (Category 42 Deal): background DETECTION of a quotation on a linked Deal.
// Mirrors hhc-quotation-detect.js / ga-quotation-detect.js: polls approved Marine Deals (entityType 'deal',
// profile 'marine', categoryId '42'), verifies Deal identity and Service Code 8200, and calls
// detectAndEnqueueQuotationSync with the fixed MARINE_PROFILE (UF_CRM_1776053038841, OPPORTUNITY, CURRENCY_ID).
const { prisma: defaultPrisma } = require('../../db/prisma');
const { MARINE_SERVICE_KEY } = require('./bitrix-config');
const { serviceCapabilityStatus } = require('./deal-services');
const { MARINE_PROFILE, PROFILE_MARINE } = require('./bitrix-profiles');
const { dealProblem, linkProfileProblem } = require('./bitrix-profile-runtime');
const { serviceValueProblem } = require('./deal-document-safeguards');
const { detectAndEnqueueQuotationSync } = require('./quotation-outbox');
const { quotationCaseProblem } = require('../quotations/quotation-eligibility');
const { testMarkerProblem } = require('../../common/safety/test-data-marker');
const { gatewayForPass } = require('./queue/dispatcher');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const bitrixDealApi = require('./bitrix-deal.api');

const BATCH_SIZE = 10;
const MIN_RECHECK_MINUTES = 0.25;
const MAX_CONSECUTIVE_FAILURES = 3;
const CLOSED_CASE_STATUSES = ['completed', 'cancelled'];

async function detectMarineQuotations(overrides = {}) {
  const ctx = { prisma: defaultPrisma, api: bitrixDealApi, env: process.env, log: console, now: () => Date.now(), ...overrides };
  if (!serviceCapabilityStatus(MARINE_SERVICE_KEY, 'quotation', ctx.env).allowed) return { active: false, checked: 0, queued: 0 };
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStart(PRIVATE_CHARTER_QUEUE);
  if (!start.ok) return { active: true, checked: 0, queued: 0, paused: start.reason };
  const scope = ctx.scope || null;
  if (scope && !/^[1-9]\d{0,17}$/.test(String(scope.dealId))) return { active: true, checked: 0, queued: 0 };
  const cutoff = new Date(ctx.now() - MIN_RECHECK_MINUTES * 60 * 1000);

  const links = await ctx.prisma.bitrixDealLink.findMany({
    where: {
      bitrixDealId: scope ? String(scope.dealId) : { not: null },
      entityType: 'deal',
      profile: PROFILE_MARINE,
      categoryId: String(MARINE_PROFILE.categoryId),
      ...(scope && scope.ignoreRecheck ? {} : { OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lt: cutoff } }] }),
      case: {
        is: {
          status: { notIn: CLOSED_CASE_STATUSES },
          serviceRequest: { is: { serviceKey: MARINE_SERVICE_KEY, bitrixLeadId: null, marineApprovedAt: { not: null } } },
        },
      },
    },
    include: { case: { include: { serviceRequest: true } } },
    orderBy: { lastAttemptAt: 'asc' },
    take: scope ? 1 : BATCH_SIZE,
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
    if (!request || link.entityType !== 'deal' || linkProfileProblem(link, MARINE_PROFILE)) continue;
    if (quotationCaseProblem({ ...caseRecord, bitrixDealLink: link }, request, ctx.env)) continue;
    if (testMarkerProblem(request.patientName, ctx.env)) continue;

    const read = await ctx.api.getDeal(link.bitrixDealId, { env: ctx.env, serviceKey: MARINE_SERVICE_KEY, capability: 'quotation' });
    if (read.status !== 'ok') {
      failures += read.status === 'uncertain' ? 1 : 0;
      ctx.log.warn(`[marine-quotation-detect] deal ${link.bitrixDealId}: ${read.status}${read.reason ? ` (${read.reason})` : ''}`);
      continue;
    }
    failures = 0;
    const problem = dealProblem(MARINE_PROFILE, read.deal, link.bitrixDealId, caseRecord.referenceNumber)
      || serviceValueProblem(MARINE_SERVICE_KEY, read.deal, ctx.env);
    if (problem) {
      ctx.log.warn(`[marine-quotation-detect] deal ${link.bitrixDealId}: not verifiable (${problem}), skipped`);
      continue;
    }
    try {
      const result = await detectAndEnqueueQuotationSync(ctx.prisma, caseRecord, read.deal, MARINE_PROFILE);
      if (result.queued) queued += 1;
    } catch (err) {
      ctx.log.warn(`[marine-quotation-detect] deal ${link.bitrixDealId}: quotation event not recorded (${err && err.name ? err.name : 'error'})`);
    }
  }
  return { active: true, checked, queued };
}

module.exports = { detectMarineQuotations, BATCH_SIZE, MIN_RECHECK_MINUTES, MAX_CONSECUTIVE_FAILURES };
