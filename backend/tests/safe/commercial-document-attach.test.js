/* global describe, test, expect, jest */
// The Commercial document runner with the REAL sharing sweep and the REAL document worker on an in-memory database and Deal: only this Case's attach events run,
// removal events are never claimed, no lease is recovered, no alert is mailed, and a second run attaches nothing. No database, no network.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const guard = require('../../src/common/safety/commercial-verification-target');
const { stage, attachOnlyStore } = require('../../src/modules/bitrix/commercial-document-attach');
const baseStore = require('../../src/modules/bitrix/deal-document.store');
const { runDealDocumentWorker } = require('../../src/modules/bitrix/deal-document-worker.service');
const kit = require('./commercial-verification-kit');

const { BASE_ENV, TARGET_ARGS, ONCE, makeDb, seed, makeDeal, makeLog, unrelatedState } = kit;
const ENV = { ...BASE_ENV, DOCUMENT_AUTO_SHARE: 'true', DOCUMENT_AUTO_SHARE_ADMIN_ID: '9' };
const SHA = 'a'.repeat(64);
const { ATTACH_EVENT, REMOVE_EVENT, ENTITY_TYPE } = baseStore;

const document = (id, caseId, over = {}) => ({ id, caseId, type: 'Medical Report', name: 'report.pdf', fileUrl: '/uploads/documents/x.pdf', fileSizeBytes: 3, sha256: SHA, scanStatus: 'clean', uploadedByUserId: 55, ...over });
const share = (id, dealLinkId, documentId, over = {}) => ({
  id, dealLinkId, sourceCaseDocumentId: documentId, requestDocumentId: null, sha256: SHA, detectedType: 'pdf', shareToken: `HC-D${documentId}G1`, status: 'authorized',
  tryCount: 1, attempts: 0, bitrixFileId: null, fileIdsBefore: null, lastError: null, authorizedAt: new Date(), ...over,
});
const event = (id, caseId, eventType, shareId, over = {}) => ({
  id, caseId, eventType, entityType: ENTITY_TYPE, entityId: `${shareId}:x:1`, status: 'pending', idempotencyKey: `e${id}`, payload: { shareId, caseId, tryNumber: 1 }, lastError: null, ...over,
});

// The document store in memory; the filtering it must do is the same as the real statement's (state, service, direction and Case).
function memoryStore(db) {
  const row = (id) => db.tables.integrationOutbox.find((r) => r.id === id);
  const claimed = [];
  return {
    ...baseStore,
    claimed,
    recoverExpiredLeases: jest.fn(async () => ({})),
    findCandidateIds: jest.fn(async (_db, status, limit, scope, selection) => db.tables.integrationOutbox.filter((e) => e.status === status && scope.caseIds.includes(e.caseId)
      && e.eventType === ATTACH_EVENT && selection.shareKeys.length > 0 && !selection.revokeKeys.length && !selection.privateCharter).map((e) => e.id).slice(0, limit)),
    claim: async (_db, { id, fromStatus, workerId }) => {
      const e = row(id);
      if (e.status !== fromStatus) return null;
      e.status = 'processing'; claimed.push(id);
      return { id, fromStatus, workerId, attempts: 1, externalCallStartedAt: null, secondsSinceCall: null };
    },
    loadEvent: async (_db, id) => (row(id) ? { ...row(id) } : null),
    markExternalCallStarted: async () => true,
    writeResult: async (_db, claim, { status, lastError = null }) => { Object.assign(row(claim.id), { status, lastError }); return 1; },
    acquireFileLease: async () => true,
    releaseFileLease: async () => undefined,
  };
}

function world() {
  const data = seed();
  data.document = [document(60, 300), document(61, 301, { uploadedByUserId: 56 })];
  data.bitrixDealDocument = [
    share(70, 2, 61), // another Case's share
    share(71, 1, 63, { status: 'revoking', bitrixFileId: '555' }), // this Case's removal
  ];
  data.integrationOutbox = [
    event(80, 301, ATTACH_EVENT, 70), event(81, 300, REMOVE_EVENT, 71), event(82, 301, REMOVE_EVENT, 70, { status: 'ambiguous' }),
    event(83, 300, ATTACH_EVENT, 70, { status: 'processing' }), event(84, 300, ATTACH_EVENT, 70), // claims this Case but points at another Case's share
  ];
  const db = makeDb(data);
  const store = memoryStore(db);
  const files = ['100'];
  const api = {
    getDeal: jest.fn(async () => ({ status: 'ok', deal: makeDeal() })),
    getDealFiles: jest.fn(async () => ({ status: 'ok', ids: [...files] })),
    updateDealFiles: jest.fn(async (_id, entries) => { if (entries.some((e) => e.fileData)) files.push('101'); return { ok: true }; }),
  };
  // Stands in for authorizeShare (its own rules are covered by commercial-deal-documents.test.js): one share and one attach event for the document.
  const authorize = jest.fn(async ({ requestId, documentId }) => {
    expect(requestId).toBe(900);
    const created = await db.bitrixDealDocument.create({ data: share(90, 1, documentId) });
    await db.integrationOutbox.create({ data: event(91, 300, ATTACH_EVENT, 90) });
    return { share: created, alreadyAuthorized: false };
  });
  const runWorker = jest.fn((options) => runDealDocumentWorker(options));
  const deps = { store, authorize, runWorker, readFile: async () => Buffer.from('pdf') };
  const run = async (argv = TARGET_ARGS, env = {}) => {
    const log = makeLog();
    const code = await guard.runRunner(stage, { argv: [...argv], env: { ...ENV, ...env }, prisma: db, api, log, deps });
    return { code, text: log.text() };
  };
  return { db, store, api, authorize, runWorker, run, files };
}

describe('the Commercial document runner', () => {
  test('readiness writes nothing and authorizes nothing', async () => {
    const w = world();
    const result = await w.run();
    expect(result.code).toBe(0);
    expect(result.text).toContain('"eligibleWithoutShare":[60]');
    expect(result.text).toContain('"removeEventsLeftUntouched":1');
    expect(w.db.writes).toEqual([]);
    expect(w.authorize).not.toHaveBeenCalled();
    expect(w.api.updateDealFiles).not.toHaveBeenCalled();
  });
  test.each([
    [{ DOCUMENT_AUTO_SHARE: 'false' }, 'document_auto_share_switched_off'], [{ BITRIX_COMMERCIAL_DOCUMENTS_ENABLED: 'false' }, 'documents_share_switched_off'],
    [{ DOCUMENT_AUTO_SHARE_ADMIN_ID: '404' }, 'admin_not_found'],
  ])('%j is refused (%s)', async (env, code) => {
    const w = world();
    const result = await w.run(TARGET_ARGS, env);
    expect(result.code).toBe(1);
    expect(result.text).toContain(code);
    expect(w.db.writes).toEqual([]);
  });

  test('one pass attaches this Case only, keeps the files already on the Deal, claims no removal and recovers no lease; a second run attaches nothing', async () => {
    const w = world();
    const others = unrelatedState(w.db);
    const untouched = () => JSON.stringify(w.db.tables.integrationOutbox.filter((e) => [80, 81, 82, 83, 84].includes(e.id)));
    const events = untouched();

    const first = await w.run([...TARGET_ARGS, ...ONCE]);
    expect(first.text).not.toContain('ALERT');
    expect(first.code).toBe(0);
    expect(w.authorize).toHaveBeenCalledTimes(1);
    expect(w.api.updateDealFiles).toHaveBeenCalledTimes(1);
    expect(w.api.updateDealFiles.mock.calls[0][0]).toBe('5001');
    expect(w.api.updateDealFiles.mock.calls[0][1][0]).toEqual({ id: '100' });
    expect(w.store.claimed).toHaveLength(1);
    expect(w.store.claimed).not.toEqual(expect.arrayContaining([81, 82, 83, 84]));
    expect(w.store.recoverExpiredLeases).not.toHaveBeenCalled();
    expect(await w.runWorker.mock.calls[0][0].notify({ subject: 'x', text: 'y' })).toBe(false);
    expect(untouched()).toBe(events);
    expect(unrelatedState(w.db)).toBe(others);
    expect(w.db.tables.bitrixDealDocument.find((s) => s.id === 71).status).toBe('revoking');

    const second = await w.run([...TARGET_ARGS, ...ONCE]);
    expect(second.code).toBe(0);
    expect(w.authorize).toHaveBeenCalledTimes(1);
    expect(w.api.updateDealFiles).toHaveBeenCalledTimes(1);
    expect(w.files).toEqual(['100', '101']);
  });

  test('the store refuses to claim an event it did not offer, whatever the base store returns', async () => {
    const w = world();
    const base = { ...memoryStore(w.db), findCandidateIds: async () => [80, 81, 82, 84], claim: jest.fn() };
    const store = attachOnlyStore(base, { caseId: 300, linkId: 1, serviceKey: kit.STRETCHER });
    expect(await store.findCandidateIds(w.db, 'pending', 5)).toEqual([]);
    for (const id of [80, 81, 82, 84]) expect(await store.claim(w.db, { id })).toBeNull();
    expect(base.claim).not.toHaveBeenCalled();
  });
});
