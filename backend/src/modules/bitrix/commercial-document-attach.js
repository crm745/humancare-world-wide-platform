// ONE-TIME document sharing and attachment for ONE Commercial Case (src/commercial-document-attach-worker.js). It adds no sharing or upload rule: the existing
// automatic-share sweep (narrowed to the request), then ONE pass of the existing document worker, which keeps its file lease, read-back verification,
// reconciliation, retries and preservation of files already on the Deal. Guards: common/safety/commercial-verification-target.js.
//
// The worker gets a store that offers and claims ONLY this Case's ATTACH events: a removal event is never offered, and no lease is recovered. No alert e-mail is
// sent. No Private Charter switch is needed. Needs DOCUMENT_AUTO_SHARE=true and DOCUMENT_AUTO_SHARE_ADMIN_ID, as the sweep always does.
const guard = require('../../common/safety/commercial-verification-target');
const autoShare = require('./deal-document-auto-share');
const defaultStore = require('./deal-document.store');
const { runDealDocumentWorker } = require('./deal-document-worker.service');
const { MEDICAL_REPORT_TYPE } = require('./deal-document-safeguards');

// The base store narrowed to one Case, one Deal link and attach events.
function attachOnlyStore(base, { caseId, linkId, serviceKey }) {
  const offered = new Set();
  const belongs = async (db, id) => {
    const event = await base.loadEvent(db, id);
    if (!event || event.eventType !== base.ATTACH_EVENT || event.caseId !== caseId) return false;
    const shareId = event.payload && Number(event.payload.shareId);
    if (!Number.isInteger(shareId)) return false;
    const share = await db.bitrixDealDocument.findUnique({ where: { id: shareId }, include: { sourceCaseDocument: true } });
    return Boolean(share && share.dealLinkId === linkId && share.sourceCaseDocument && share.sourceCaseDocument.caseId === caseId);
  };
  return {
    ...base,
    recoverExpiredLeases: async () => ({ failed: 0, pending: 0, ambiguous: 0 }),
    findCandidateIds: async (db, status, limit) => {
      // Asked as: attach events of this service only. Every id is then checked again.
      const ids = await base.findCandidateIds(db, status, limit, { caseIds: [caseId] }, { privateCharter: false, shareKeys: [serviceKey], revokeKeys: [] });
      const mine = [];
      for (const id of ids) if (await belongs(db, id)) mine.push(id);
      mine.forEach((id) => offered.add(id));
      return mine;
    },
    claim: async (db, args) => (offered.has(Number(args && args.id)) ? base.claim(db, args) : null),
  };
}

const shares = async (prisma, linkId) => prisma.bitrixDealDocument.findMany({
  where: { dealLinkId: linkId }, select: { id: true, status: true, lastError: true, sourceCaseDocumentId: true }, orderBy: { id: 'asc' },
});
const events = async (prisma, caseId) => prisma.integrationOutbox.findMany({
  where: { caseId, eventType: { in: [defaultStore.ATTACH_EVENT, defaultStore.REMOVE_EVENT] } }, select: { id: true, eventType: true, status: true }, orderBy: { id: 'asc' },
});
const countBy = (rows, status, eventType) => rows.filter((r) => r.status === status && r.eventType === eventType).length;

const stage = {
  label: 'commercial-document-attach',
  apiMethods: ['getDeal', 'getDealFiles', 'updateDealFiles'],
  capability: () => 'documents_share',
  configProblems(env, args) {
    const problems = guard.bitrixProblems(env, args.serviceKey, ['documents_share']);
    const { problem } = autoShare.readSettings(env);
    if (problem) problems.push(problem === 'switch_off' ? 'document_auto_share_switched_off' : problem);
    return problems;
  },
  async liveProblems({ prisma, env }) {
    const { settings } = autoShare.readSettings(env);
    const problem = await autoShare.adminProblem({ prisma, now: () => new Date() }, settings.adminId);
    return problem ? [problem] : [];
  },
  async preview({ prisma, args, found }) {
    const documents = await prisma.document.findMany({
      where: { caseId: args.caseId, type: MEDICAL_REPORT_TYPE }, select: { id: true, scanStatus: true, sha256: true, uploadedByUserId: true, dealShares: { select: { id: true } } },
    });
    const queued = await events(prisma, args.caseId);
    return {
      medicalReports: documents.length,
      eligibleWithoutShare: documents.filter((d) => d.scanStatus === 'clean' && d.sha256 && d.uploadedByUserId === args.patientId && !d.dealShares.length).map((d) => d.id),
      shares: (await shares(prisma, found.link.id)).map((s) => ({ id: s.id, status: s.status })),
      attachEvents: {
        pending: countBy(queued, 'pending', defaultStore.ATTACH_EVENT), ambiguous: countBy(queued, 'ambiguous', defaultStore.ATTACH_EVENT),
        processing: countBy(queued, 'processing', defaultStore.ATTACH_EVENT),
      },
      removeEventsLeftUntouched: queued.filter((r) => r.eventType === defaultStore.REMOVE_EVENT && r.status !== 'completed').length,
    };
  },
  async execute({ prisma, env, log, args, found, api, deps }) {
    const sweep = deps.sweep || autoShare.sweep;
    const runWorker = deps.runWorker || runDealDocumentWorker;
    const store = attachOnlyStore(deps.store || defaultStore, { caseId: args.caseId, linkId: found.link.id, serviceKey: args.serviceKey });
    const sharesBefore = new Map((await shares(prisma, found.link.id)).map((s) => [s.id, `${s.status}|${s.lastError}`]));

    const swept = await sweep({ prisma, env, log, requestIds: [args.requestId], ...(deps.authorize ? { authorize: deps.authorize } : {}) });
    if (swept.outcome !== 'done') return { report: { sweep: swept.outcome, code: swept.code || null }, failed: true };
    const worker = await runWorker({
      prisma, env, log, api, store, scope: { caseIds: [args.caseId] }, notify: async () => false, ...(deps.readFile ? { readFile: deps.readFile } : {}),
    });

    const changed = (await shares(prisma, found.link.id)).filter((s) => sharesBefore.get(s.id) !== `${s.status}|${s.lastError}`)
      .map((s) => ({ id: s.id, documentId: s.sourceCaseDocumentId, status: s.status, code: guard.shortCode(s.lastError) }));
    const queued = await events(prisma, args.caseId);
    return {
      report: {
        sweep: swept.results.map((r) => ({ documentId: r.documentId, outcome: r.outcome, code: r.code ? guard.shortCode(r.code) : undefined })),
        claimed: worker.claimed, ...(worker.paused ? { paused: true } : {}), shares: changed,
        waiting: { pending: countBy(queued, 'pending', defaultStore.ATTACH_EVENT), ambiguous: countBy(queued, 'ambiguous', defaultStore.ATTACH_EVENT), processing: countBy(queued, 'processing', defaultStore.ATTACH_EVENT) },
      },
      failed: worker.active !== true || Boolean(worker.paused) || swept.results.some((r) => r.outcome === 'error')
        || changed.some((s) => s.status === 'failed' || String(s.code).startsWith(defaultStore.MANUAL_REVIEW_PREFIX)),
    };
  },
};

module.exports = { stage, attachOnlyStore };
