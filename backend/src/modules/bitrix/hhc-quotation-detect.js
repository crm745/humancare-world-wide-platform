// Home Healthcare: the background DETECTION of a quotation on a linked Deal. HHC-only, built like hmr-quotation-detect.js: the inbound processor (deal-inbox.service.js) and
// reconciliation (deal-reconcile.service.js) serve the profile named by BITRIX_DEAL_PROFILE, and an HHC link carries the fixed "hhc" profile, so HHC Deals never reach
// them. This sweep is what notices an HHC quotation.
//
// WHAT IT DOES: while the HHC quotation switch is on (deal-services.js serviceCapabilityStatus('homecare', 'quotation')), every pass looks at a few linked HHC Deals, oldest
// look first, none looked at in the last MIN_RECHECK_MINUTES: one crm.deal.get each, sequential, stopping after MAX_CONSECUTIVE_FAILURES failed reads in a row. A Deal that is
// verifiably THIS Case's Deal (the exact Deal ID, Category 22, the exact Case reference in TITLE, Required Service 2858) goes to detectAndEnqueueQuotationSync with the FIXED
// HHC profile, which compares the Quotation PDF, amount and currency with the stored head version and queues at most ONE idempotent "bitrix.quotation.sync" event.
// Everything after that is the existing quotation synchronization (quotation-sync.service.js, HHC lane), scan and publication.
//
// WHAT IT NEVER DOES: write to Bitrix24 (getDeal only), touch a Case, a quotation, an invoice or a payment, read a Deal that is not linked to an HHC Case, or look at any other
// service. The "last looked at" marker is BitrixDealLink.last_attempt_at (no schema change); the filter below only ever selects "hhc" links.
//
// SCOPE (test tooling only; the scheduled job never passes it): `scope = { dealId, ignoreRecheck? }` narrows the pass to the ONE link with that Deal id.
const { prisma: defaultPrisma } = require('../../db/prisma');
const { HOMECARE_SERVICE_KEY } = require('./bitrix-config');
const { serviceCapabilityStatus } = require('./deal-services');
const { HOMECARE_PROFILE, PROFILE_HHC } = require('./bitrix-profiles');
const { dealProblem, linkProfileProblem } = require('./bitrix-profile-runtime');
const { serviceValueProblem } = require('./deal-document-safeguards');
const { detectAndEnqueueQuotationSync } = require('./quotation-outbox');
const { quotationCaseProblem } = require('../quotations/quotation-eligibility');
const { testMarkerProblem } = require('../../common/safety/test-data-marker');
const { gatewayForPass } = require('./queue/dispatcher');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const bitrixDealApi = require('./bitrix-deal.api');

const BATCH_SIZE = 10;
const MIN_RECHECK_MINUTES = 5;
const MAX_CONSECUTIVE_FAILURES = 3;
const CLOSED_CASE_STATUSES = ['completed', 'cancelled'];

async function detectHomecareQuotations(overrides = {}) {
  const ctx = { prisma: defaultPrisma, api: bitrixDealApi, env: process.env, log: console, now: () => Date.now(), ...overrides };
  if (!serviceCapabilityStatus(HOMECARE_SERVICE_KEY, 'quotation', ctx.env).allowed) return { active: false, checked: 0, queued: 0 };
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
      profile: PROFILE_HHC, categoryId: String(HOMECARE_PROFILE.categoryId),
      ...(scope && scope.ignoreRecheck ? {} : { OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lt: cutoff } }] }),
      case: { is: { status: { notIn: CLOSED_CASE_STATUSES }, serviceRequest: { is: { serviceKey: HOMECARE_SERVICE_KEY, bitrixLeadId: null, homecareApprovedAt: { not: null } } } } },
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
    if (!request || linkProfileProblem(link, HOMECARE_PROFILE)) continue; // defence in depth: a link of another profile is never read
    if (quotationCaseProblem({ ...caseRecord, bitrixDealLink: link }, request, ctx.env)) continue;
    if (testMarkerProblem(request.patientName, ctx.env)) continue; // outside explicit production data only E2E-TEST records are used

    const read = await ctx.api.getDeal(link.bitrixDealId, { env: ctx.env, serviceKey: HOMECARE_SERVICE_KEY, capability: 'quotation' });
    if (read.status !== 'ok') {
      failures += read.status === 'uncertain' ? 1 : 0;
      ctx.log.warn(`[hhc-quotation-detect] deal ${link.bitrixDealId}: ${read.status}${read.reason ? ` (${read.reason})` : ''}`);
      continue;
    }
    failures = 0;
    // Only a Deal that is verifiably THIS Case's HHC Deal is considered: Category 22, the exact reference and Required Service 2858.
    const problem = dealProblem(HOMECARE_PROFILE, read.deal, link.bitrixDealId, caseRecord.referenceNumber) || serviceValueProblem(HOMECARE_SERVICE_KEY, read.deal, ctx.env);
    if (problem) {
      ctx.log.warn(`[hhc-quotation-detect] deal ${link.bitrixDealId}: not verifiable (${problem}), skipped`);
      continue;
    }
    try {
      const result = await detectAndEnqueueQuotationSync(ctx.prisma, caseRecord, read.deal, HOMECARE_PROFILE);
      if (result.queued) queued += 1;
    } catch (err) {
      // Nothing marks this observation as handled, so a later pass detects it again.
      ctx.log.warn(`[hhc-quotation-detect] deal ${link.bitrixDealId}: quotation event not recorded (${err && err.name ? err.name : 'error'})`);
    }
  }
  return { active: true, checked, queued };
}

module.exports = { detectHomecareQuotations, BATCH_SIZE, MIN_RECHECK_MINUTES, MAX_CONSECUTIVE_FAILURES };
