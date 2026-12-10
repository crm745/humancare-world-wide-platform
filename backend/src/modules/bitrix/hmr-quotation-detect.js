// Human Mortal Remains: the background DETECTION of a quotation on a linked Deal. HMR-only on purpose: the Private Charter / Commercial inbound processor
// (deal-inbox.service.js) and reconciliation (deal-reconcile.service.js) are not widened or changed, and HMR Deals never reach them (they serve the profile named by
// BITRIX_DEAL_PROFILE, and an HMR link carries the fixed "hmr" profile). This sweep is the only thing that notices an HMR quotation.
//
// WHAT IT DOES: while the HMR quotation switch is on (deal-services.js serviceCapabilityStatus('mortal', 'quotation')), every pass looks at a few linked HMR Deals, oldest
// look first, none looked at in the last MIN_RECHECK_MINUTES: one crm.deal.get each, sequential, stopping after MAX_CONSECUTIVE_FAILURES failed reads in a row. A Deal that is
// verifiably THIS Case's Deal (the exact Deal ID, Category 16, the exact Case reference, HMR's Required Service option) goes to detectAndEnqueueQuotationSync with the FIXED HMR
// profile, which compares the Quotation PDF, amount and currency with the stored head version and queues at most ONE idempotent "bitrix.quotation.sync" event. Everything
// after that is the existing quotation synchronization (quotation-sync.service.js, HMR lane).
//
// WHAT IT NEVER DOES: write to Bitrix24 (getDeal only), touch a Case, a quotation, an invoice or a payment, read a Deal that is not linked to an HMR Case, or look at any other
// service. The "last looked at" marker is BitrixDealLink.last_attempt_at (no schema change), exactly as the reconciliation sweep uses it for the other pipelines; the filter
// below only ever selects "hmr" links, so it never shares that marker with them.
//
// SCOPE (test tooling only; the scheduled job never passes it): `scope = { dealId, ignoreRecheck? }` narrows the pass to the ONE link with that Deal id.
const { prisma: defaultPrisma } = require('../../db/prisma');
const { MORTAL_SERVICE_KEY } = require('./bitrix-config');
const { serviceCapabilityStatus } = require('./deal-services');
const { HMR_PROFILE, PROFILE_HMR } = require('./bitrix-profiles');
const { dealProblem, linkProfileProblem } = require('./bitrix-profile-runtime');
const { serviceValueProblem } = require('./deal-document-safeguards');
const { detectAndEnqueueQuotationSync } = require('./quotation-outbox');
const { quotationCaseProblem } = require('../quotations/quotation-eligibility');
const { hmrTestMarkerProblem } = require('../../common/safety/hmr-test-case-allowlist');
const { gatewayForPass } = require('./queue/dispatcher');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const bitrixDealApi = require('./bitrix-deal.api');

const BATCH_SIZE = 10;
const MIN_RECHECK_MINUTES = 5;
const MAX_CONSECUTIVE_FAILURES = 3;
const CLOSED_CASE_STATUSES = ['completed', 'cancelled'];

async function detectHmrQuotations(overrides = {}) {
  const ctx = { prisma: defaultPrisma, api: bitrixDealApi, env: process.env, log: console, now: () => Date.now(), ...overrides };
  if (!serviceCapabilityStatus(MORTAL_SERVICE_KEY, 'quotation', ctx.env).allowed) return { active: false, checked: 0, queued: 0 };
  // Every Bitrix call here passes the shared gateway at the API layer; it is only asked up front so an open circuit pauses the whole pass.
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStart(PRIVATE_CHARTER_QUEUE);
  if (!start.ok) return { active: true, checked: 0, queued: 0, paused: start.reason };
  const scope = ctx.scope || null;
  if (scope && !/^[1-9]\d{0,17}$/.test(String(scope.dealId))) return { active: true, checked: 0, queued: 0 }; // a malformed scope matches nothing
  const cutoff = new Date(ctx.now() - MIN_RECHECK_MINUTES * 60 * 1000);

  const links = await ctx.prisma.bitrixDealLink.findMany({
    where: {
      bitrixDealId: scope ? String(scope.dealId) : { not: null },
      profile: PROFILE_HMR, categoryId: String(HMR_PROFILE.categoryId),
      ...(scope && scope.ignoreRecheck ? {} : { OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lt: cutoff } }] }),
      case: { is: { status: { notIn: CLOSED_CASE_STATUSES }, serviceRequest: { is: { serviceKey: MORTAL_SERVICE_KEY, bitrixLeadId: null } } } },
    },
    include: { case: { include: { serviceRequest: true } } },
    orderBy: { lastAttemptAt: 'asc' },
    take: scope ? 1 : BATCH_SIZE,
  });

  let checked = 0; let queued = 0; let failures = 0;
  for (const link of links) {
    if (failures >= MAX_CONSECUTIVE_FAILURES) break;
    checked += 1;
    // Marked first: whatever happens below, this link is not looked at again for MIN_RECHECK_MINUTES.
    await ctx.prisma.bitrixDealLink.update({ where: { id: link.id }, data: { lastAttemptAt: new Date(ctx.now()) } });

    const caseRecord = link.case;
    const request = caseRecord && caseRecord.serviceRequest;
    if (!request || linkProfileProblem(link, HMR_PROFILE)) continue; // defence in depth: a link of another profile is never read
    if (quotationCaseProblem({ ...caseRecord, bitrixDealLink: link }, request, ctx.env)) continue;
    if (hmrTestMarkerProblem(caseRecord, request, ctx.env)) continue; // outside explicit production data only E2E-TEST records (and an explicitly allowlisted Case) are used

    const read = await ctx.api.getDeal(link.bitrixDealId, { env: ctx.env, serviceKey: MORTAL_SERVICE_KEY, capability: 'quotation' });
    if (read.status !== 'ok') {
      failures += read.status === 'uncertain' ? 1 : 0;
      ctx.log.warn(`[hmr-quotation-detect] deal ${link.bitrixDealId}: ${read.status}${read.reason ? ` (${read.reason})` : ''}`);
      continue;
    }
    failures = 0;
    // Only a Deal that is verifiably THIS Case's HMR Deal is considered: Category 16, the exact reference and HMR's Required Service. A Category 0 Deal fails here.
    const problem = dealProblem(HMR_PROFILE, read.deal, link.bitrixDealId, caseRecord.referenceNumber) || serviceValueProblem(MORTAL_SERVICE_KEY, read.deal, ctx.env);
    if (problem) {
      ctx.log.warn(`[hmr-quotation-detect] deal ${link.bitrixDealId}: not verifiable (${problem}), skipped`);
      continue;
    }
    try {
      const result = await detectAndEnqueueQuotationSync(ctx.prisma, caseRecord, read.deal, HMR_PROFILE);
      if (result.queued) queued += 1;
    } catch (err) {
      // Nothing marks this observation as handled, so a later pass detects it again.
      ctx.log.warn(`[hmr-quotation-detect] deal ${link.bitrixDealId}: quotation event not recorded (${err && err.name ? err.name : 'error'})`);
    }
  }
  return { active: true, checked, queued };
}

module.exports = { detectHmrQuotations, BATCH_SIZE, MIN_RECHECK_MINUTES, MAX_CONSECUTIVE_FAILURES };
