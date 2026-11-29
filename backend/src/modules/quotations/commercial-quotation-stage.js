// ONE-TIME quotation stage for ONE Commercial Case (src/commercial-quotation-worker.js): --stage sync | scan | publish, one stage per run. Each is the existing function
// (runQuotationSync, sweepPendingQuotationScans, sweepQuotationAutoPublish) limited to this Case, so their versioning, content fingerprint, scan checksum binding,
// revision check, Case lock, live Deal re-read and single notification are unchanged. No push delivery is queued. No invoice or payment can result.
// Guards: common/safety/commercial-verification-target.js.
const guard = require('../../common/safety/commercial-verification-target');
const { resolveProfile } = require('../bitrix/bitrix-profiles');
const { quotationFieldsForProfile, QUOTATION_SYNC_EVENT, QUOTATION_ENTITY_TYPE } = require('../bitrix/quotation-outbox');
const { quotationCaseProblem } = require('./quotation-eligibility');
const autoPublishConfig = require('./quotation-auto-publish.config');
const autoPublish = require('./quotation-auto-publish.service');
const { runQuotationSync } = require('../bitrix/quotation-sync.service');
const defaultStore = require('../bitrix/quotation-sync.store');
const { sweepPendingQuotationScans } = require('../bitrix/quotation-scan.service');
const { suppressedEnqueuePush } = require('../notifications/push-delivery-enqueue');

const STAGES = Object.freeze(['sync', 'scan', 'publish']);

// The sync store narrowed to the pending events of this Case, this Deal and this service. Lease recovery is already limited to the Case by `scope`.
function oneCaseStore(base, { caseId, dealId, serviceKey }) {
  const offered = new Set();
  return {
    ...base,
    findCandidateIds: async () => [], // Private Charter: never offered here
    findCommercialCandidateIds: async (db, limit, _scope, key) => {
      if (key !== serviceKey) return [];
      const mine = new Set((await db.integrationOutbox.findMany({
        where: { caseId, entityId: String(dealId), eventType: QUOTATION_SYNC_EVENT, entityType: QUOTATION_ENTITY_TYPE, status: 'pending' }, select: { id: true },
      })).map((r) => Number(r.id)));
      // false = E2E-TEST records only, whatever the environment says.
      const ids = (await base.findCommercialCandidateIds(db, limit, { caseIds: [caseId] }, serviceKey, false)).filter((id) => mine.has(id));
      ids.forEach((id) => offered.add(id));
      return ids;
    },
    claim: async (db, args) => (offered.has(Number(args && args.id)) ? base.claim(db, args) : null),
  };
}

const versions = async (prisma, caseId) => (await prisma.caseQuotation.findMany({
  where: { caseId }, select: { id: true, versionNumber: true, status: true, scanStatus: true }, orderBy: { id: 'asc' },
})).map((q) => ({ id: q.id, versionNumber: q.versionNumber, status: q.status, scanStatus: q.scanStatus }));
const syncEvents = async (prisma, caseId) => (await prisma.integrationOutbox.findMany({
  where: { caseId, eventType: QUOTATION_SYNC_EVENT, entityType: QUOTATION_ENTITY_TYPE, status: { in: ['pending', 'processing', 'failed'] } },
  select: { id: true, status: true, lastError: true }, orderBy: { id: 'asc' },
})).map((e) => ({ id: e.id, status: e.status, code: guard.shortCode(e.lastError) }));

const outcomes = (results) => results.map((r) => ({
  id: r.id, eventId: r.eventId, quotationId: r.quotationId, versionNumber: r.versionNumber, outcome: r.outcome, code: r.code ? guard.shortCode(r.code) : undefined,
}));

const RUN = {
  async sync({ prisma, env, log, api, args, deps }) {
    const store = oneCaseStore(deps.store || defaultStore, { caseId: args.caseId, dealId: args.dealId, serviceKey: args.serviceKey });
    const result = await (deps.runSync || runQuotationSync)({ prisma, env, log, api, store, scope: { caseIds: [args.caseId] }, ...(deps.storage ? { storage: deps.storage } : {}) });
    const results = result.results || [];
    return {
      report: { claimed: result.claimed, ...(result.paused ? { paused: true } : {}), results: outcomes(results), events: await syncEvents(prisma, args.caseId), versions: await versions(prisma, args.caseId) },
      failed: result.active !== true || Boolean(result.paused) || results.length !== result.claimed || results.some((r) => r.outcome === 'failed' || r.outcome === 'lease_lost'),
    };
  },
  async scan({ prisma, env, log, args, deps }) {
    const result = await (deps.runScan || sweepPendingQuotationScans)({
      prisma, env, log, caseIds: [args.caseId], ...(deps.storage ? { storage: deps.storage } : {}), ...(deps.scanner ? { scanner: deps.scanner, health: async () => true } : {}),
    });
    const results = result.results || [];
    return {
      report: { due: result.due ?? 0, checked: result.checked, ...(result.scannerUnavailable ? { scannerUnavailable: true } : {}), results: outcomes(results), versions: await versions(prisma, args.caseId) },
      failed: result.active !== true || Boolean(result.scannerUnavailable) || result.checked !== (result.due ?? 0)
        || results.some((r) => ['failed', 'infected', 'storage_unavailable', 'exhausted'].includes(r.outcome)),
    };
  },
  async publish({ prisma, env, log, api, args, deps }) {
    const result = await (deps.runPublish || autoPublish.sweepQuotationAutoPublish)({
      prisma, env, log, api, caseIds: [args.caseId], enqueuePush: suppressedEnqueuePush, ...(deps.storage ? { storage: deps.storage } : {}), ...(deps.now ? { now: deps.now } : {}),
    });
    const results = result.results || [];
    return {
      report: { checked: result.checked, ...(result.code ? { code: result.code } : {}), results: outcomes(results), versions: await versions(prisma, args.caseId) },
      failed: result.active !== true || Boolean(result.code) || Boolean(result.skipped) || results.some((r) => r.outcome === 'error' || String(r.outcome).startsWith('refused:')),
    };
  },
};

const stage = {
  label: 'commercial-quotation',
  args: { '--stage': { key: 'stage', required: true, test: (v) => STAGES.includes(v) } },
  apiMethods: ['getDeal', 'getDealFileField', 'downloadBitrixFile'],
  capability: () => 'quotation',
  configProblems(env, args) {
    const problems = guard.bitrixProblems(env, args.serviceKey, ['quotation']);
    if (problems.length) return problems;
    if (args.stage === 'sync' && !quotationFieldsForProfile(resolveProfile(env))) return ['quotation_fields_not_configured'];
    if (args.stage === 'publish') {
      const { settings, problem } = autoPublishConfig.readSettings(env);
      if (problem) return [problem === 'switch_off' ? 'quotation_auto_publish_switched_off' : problem];
      if (!settings.developmentOnly || !settings.serviceKeys.includes(args.serviceKey)) return ['service_not_enabled'];
    }
    return [];
  },
  async liveProblems({ prisma, env, args, found, deps }) {
    const problem = quotationCaseProblem(found.caseRecord, found.request);
    if (problem) return [problem];
    if (args.stage === 'scan' && !(await (deps.scannerReady || (() => require('../../integrations/clamav/clamav').isReady()))())) return ['clamav_unavailable'];
    if (args.stage === 'publish') {
      const { settings } = autoPublishConfig.readSettings(env);
      const admin = await autoPublish.adminProblem({ prisma, now: () => new Date() }, settings.adminId);
      if (admin) return [admin];
    }
    return [];
  },
  async preview({ prisma, args }) {
    return { stage: args.stage, events: await syncEvents(prisma, args.caseId), versions: await versions(prisma, args.caseId) };
  },
  async execute(ctx) {
    const done = await RUN[ctx.args.stage](ctx);
    return { report: { stage: ctx.args.stage, ...done.report }, failed: done.failed };
  },
};

module.exports = { stage, oneCaseStore, STAGES };
