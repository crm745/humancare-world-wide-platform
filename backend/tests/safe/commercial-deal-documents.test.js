/* global describe, test, expect, jest, beforeEach */
// Step 10 Phase 3: Commercial Airlines (Stretcher / Wheelchair) medical report sharing, read-back, reconciliation and revocation.
// No database, no network, synthetic records only. The REAL services (authorize / revoke / retry), the REAL worker, the REAL automatic sharing and the REAL
// Bitrix24 API client run against an in-memory database and a stand-in network whose Deal file field REPLACES its whole list on every update, like Bitrix.
jest.mock('../../src/db/prisma', () => ({ prisma: { $transaction: jest.fn() } }));
jest.mock('../../src/middleware/upload.middleware', () => ({ UPLOAD_DIR: require('os').tmpdir() }));

const { prisma } = require('../../src/db/prisma');
const service = require('../../src/modules/bitrix/deal-document.service');
const auto = require('../../src/modules/bitrix/deal-document-auto-share');
const worker = require('../../src/modules/bitrix/deal-document-worker.service');
const realStore = require('../../src/modules/bitrix/deal-document.store');
const api = require('../../src/modules/bitrix/bitrix-deal.api');
const safeguards = require('../../src/modules/bitrix/deal-document-safeguards');
const harness = require('../../src/modules/bitrix/deal-worker-harness');

const { RECONCILE_WINDOW_SECONDS } = worker;
const S = 'commercialair_stretcher';
const W = 'commercialair_wheelchair';
const PC = 'privatecharter';
const VALUE = { [S]: '2848', [W]: '2850', [PC]: '2844' };
const DOCS = 'BITRIX_COMMERCIAL_DOCUMENTS_ENABLED';
const WEBHOOK = { BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/not-a-token/' };
const BASE = { BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual', BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-001', ...WEBHOOK };
const ON = { ...BASE, [DOCS]: 'true' };
const PC_ON = { ...BASE, BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true' };
const SERVICE_FIELD = 'UF_CRM_6A2FB92FE1881';
const REFERENCE_FIELD = 'UF_CRM_1795176618';
const FILES_FIELD = 'UF_CRM_1795447841';
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64, 0x20)]);
const SHA = 'b'.repeat(64);

let world; let now; let log; let notify; let readFile;
const filesValue = () => (world.nullFilesField ? null : world.files.map((id) => ({ id: Number(id) })));

const makeDocument = (over = {}) => ({
  id: 31, caseId: 7, type: 'Medical Report', name: 'synthetic-report.pdf', fileUrl: 'case-documents/synthetic.pdf', fileSizeBytes: PDF.length, sha256: SHA, scanStatus: 'clean', uploadedByUserId: 12, ...over,
});

function build(key = S, { request = {}, caseRecord = {}, link = {}, documents = [makeDocument()] } = {}) {
  const reference = key === PC ? 'CASE-1007' : 'REQ-1061';
  world = {
    request: { id: 61, userId: 12, serviceKey: key, referenceNumber: 'REQ-1061', status: 'submitted', reviewStatus: key === PC ? 'approved' : null, bitrixLeadId: null, patientName: 'E2E-TEST RUN-20261127-001', ...request },
    caseRecord: { id: 7, referenceNumber: reference, serviceRequestId: 61, status: 'submitted', ...caseRecord },
    link: { id: 5, caseId: 7, bitrixDealId: '9001', categoryId: '0', profile: 'actual', fileLockedBy: null, ...link },
    documents: new Map(documents.map((d) => [d.id, d])), requestDocuments: new Map(),
    shares: [], events: [], audit: [], requestEvents: [],
    deal: { ID: '9001', CATEGORY_ID: '0', [REFERENCE_FIELD]: reference, [SERVICE_FIELD]: [VALUE[key]], UF_CRM_1795169868: 'E2E-TEST RUN-20261127-001' },
    files: ['11', '12'], nextFile: 70, calls: [], fail: {}, omitFilesField: false,
  };
}

// ---- the stand-in network --------------------------------------------------------------------------------------------------------------------
// fail[method]: 'timeout' (before anything happens), 'landed' (applied, then the answer is lost), 'not_found'.
async function network(url, options) {
  const method = url.split('/').pop().replace('.json', '');
  world.calls.push(method);
  const failure = world.fail[method];
  const lost = () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); };
  if (failure === 'timeout') lost();
  if (failure === 'not_found') return { status: 400, ok: false, text: async () => JSON.stringify({ error: 'NOT_FOUND', error_description: 'Not found' }) };
  const body = JSON.parse(options.body);
  let result = world.deal;
  if (method === 'crm.item.get') {
    result = { item: { id: 9001, ...(world.omitFilesField ? {} : { [FILES_FIELD]: filesValue() }) } };
  }
  if (method === 'crm.item.update') {
    world.files = body.fields.ufCrm_1795447841.map((f) => { if (f.id) return String(f.id); world.nextFile += 1; return String(world.nextFile); });
    if (failure === 'landed') lost();
    result = { item: { id: 9001 } };
  }
  return { status: 200, ok: true, text: async () => JSON.stringify({ result }) };
}
const through = (name) => (...args) => api[name](...args.slice(0, -1), { ...args[args.length - 1], fetchImpl: network });
const wrappedApi = { getDeal: through('getDeal'), getDealFiles: through('getDealFiles'), updateDealFiles: through('updateDealFiles') };

// ---- the in-memory database ------------------------------------------------------------------------------------------------------------------
const shareRow = (id) => world.shares.find((s) => s.id === id);
const caseWithRelations = () => ({ ...world.caseRecord, serviceRequest: world.request, bitrixDealLink: world.link });
function updateShare({ where, data }) {
  const row = shareRow(where.id);
  if (!row || (where.tryCount !== undefined && row.tryCount !== where.tryCount)) throw Object.assign(new Error('not found'), { code: 'P2025' });
  Object.assign(row, data);
  return { ...row };
}
function createEvent({ data }) {
  if (world.events.some((e) => e.idempotencyKey === data.idempotencyKey)) throw Object.assign(new Error('unique'), { code: 'P2002' });
  const event = { ...data, id: world.events.length + 1, nextAt: data.nextAttemptAt === undefined ? 0 : Math.min(now, data.nextAttemptAt.getTime()), attempts: 0, callStartedAt: null, lastError: null };
  event.nextAt = data.delayedUntil || event.nextAt;
  world.events.push(event);
  return event;
}
const tx = {
  $queryRaw: async () => [],
  serviceRequest: { findUnique: async () => ({ ...world.request }) },
  case: { findUnique: async () => caseWithRelations() },
  document: { findFirst: async ({ where }) => { const d = world.documents.get(where.id); return d && d.caseId === where.caseId ? { ...d } : null; } },
  requestDocument: { findFirst: async () => null },
  bitrixDealDocument: {
    findFirst: async ({ where }) => world.shares.filter((s) => s.sourceCaseDocumentId === where.sourceCaseDocumentId).sort((a, b) => b.generation - a.generation)[0] || null,
    findUnique: async ({ where }) => { const s = shareRow(where.id); return s ? { ...s } : null; },
    findMany: async ({ where }) => world.shares.filter((s) => s.dealLinkId === where.dealLinkId && (where.sha256 === undefined || s.sha256 === where.sha256)).map((s) => ({ ...s })),
    create: async ({ data }) => { const row = { id: world.shares.length + 1, attempts: 0, requestDocumentId: null, bitrixFileId: null, fileIdsBefore: null, lastError: null, authorizedAt: new Date(now), ...data }; world.shares.push(row); return { ...row }; },
    update: async (args) => updateShare(args),
  },
  integrationOutbox: { create: async (args) => createEvent(args) },
  requestEvent: { create: async ({ data }) => { world.requestEvents.push(data); } },
  auditLog: { create: async ({ data }) => { world.audit.push(data); } },
};
const db = {
  $transaction: async (callback) => callback(tx),
  $queryRaw: async () => [{ db: 'humancare_dev' }],
  requestEvent: { findMany: async () => [] }, // no Private Charter run binding
  adminUser: { findUnique: async () => ({ id: 2, role: 'admin', status: 'active', disabledAt: null, lockedUntil: null }) },
  requestDocument: { findMany: async () => [] },
  document: {
    findMany: jest.fn(async () => [...world.documents.values()].filter((d) => d.scanStatus === 'clean' && !world.shares.some((s) => s.sourceCaseDocumentId === d.id))
      .map((d) => ({ id: d.id, case: { serviceRequestId: 61 } }))),
  },
  bitrixDealDocument: {
    findUnique: async ({ where }) => {
      const s = shareRow(where.id);
      return s && { ...s, requestDocument: world.requestDocuments.get(s.requestDocumentId) || null, sourceCaseDocument: world.documents.get(s.sourceCaseDocumentId) || null, dealLink: { ...world.link, case: caseWithRelations() } };
    },
    update: async (args) => updateShare(args),
    findMany: async (args) => tx.bitrixDealDocument.findMany(args),
  },
  integrationOutbox: {
    count: async ({ where }) => world.events.filter((e) => e.eventType === where.eventType && e.entityId.startsWith(where.entityId.startsWith)
      && (where.status === undefined || e.status === where.status)
      && (where.externalCallStartedAt === undefined || (e.callStartedAt != null && e.callStartedAt > where.externalCallStartedAt.gt.getTime()))).length,
  },
};

let selections;
const store = {
  ...realStore,
  recoverExpiredLeases: async () => {},
  // Applies the selection the worker passes, as the SQL does.
  findCandidateIds: async (_db, status, _limit, _scope, selection) => {
    selections.push(selection);
    const key = world.request.serviceKey;
    const wanted = (e) => {
      if (key === PC) return !selection || selection.privateCharter;
      if (!selection) return false;
      return (e.eventType === realStore.ATTACH_EVENT ? selection.shareKeys : selection.revokeKeys).includes(key);
    };
    return world.events.filter((e) => e.status === status && e.nextAt <= now && !String(e.lastError || '').startsWith(realStore.MANUAL_REVIEW_PREFIX) && wanted(e)).map((e) => e.id);
  },
  claim: async (_db, { id, fromStatus, workerId }) => {
    const e = world.events[id - 1];
    if (e.status !== fromStatus) return null;
    e.status = 'processing';
    e.attempts += 1;
    return { id, fromStatus, workerId, attempts: e.attempts, externalCallStartedAt: e.callStartedAt, secondsSinceCall: e.callStartedAt == null ? null : (now - e.callStartedAt) / 1000 };
  },
  loadEvent: async (_db, id) => world.events[id - 1],
  writeResult: async (_db, claim, { status, lastError = null, delaySeconds = 0 }) => { Object.assign(world.events[claim.id - 1], { status, lastError, nextAt: now + delaySeconds * 1000 }); return 1; },
  markExternalCallStarted: async (_db, claim) => { const e = world.events[claim.id - 1]; if (e.callStartedAt != null) return false; e.callStartedAt = now; return true; },
  acquireFileLease: async () => true,
  releaseFileLease: async () => {},
};

beforeEach(() => {
  now = Date.parse('2026-11-26T10:00:00Z');
  selections = [];
  log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  notify = jest.fn(async () => true);
  readFile = jest.fn(async () => PDF);
  db.document.findMany.mockClear();
  prisma.$transaction.mockImplementation(async (callback) => callback(tx));
  build();
});

const authorize = (env = ON, documentId = 31, extra = {}) => service.authorizeShare({ requestId: 61, documentId, adminId: 2, readFile, env, ...extra });
const codeOf = (promise) => promise.then(() => null, (err) => err.publicCode || err.statusCode);
const revoke = () => service.revokeShare({ requestId: 61, shareId: 1, adminId: 2, reason: 'Shared to the wrong record by mistake.' });
// One worker pass; `later` moves the clock past every delay first.
const run = async (env = ON, later = 0) => {
  now += later * 1000;
  return worker.runDealDocumentWorker({ prisma: db, store, api: wrappedApi, env, log, notify, readFile, workerId: 'w', now: () => now });
};
const share = () => world.shares[0];
const updates = () => world.calls.filter((c) => c === 'crm.item.update').length;
const audits = (action) => world.audit.filter((a) => a.action === action);
const attached = async () => { await authorize(); await run(); world.calls = []; };

describe.each([[S], [W]])('%s: sharing a medical report', (key) => {
  beforeEach(() => build(key));

  test('authorize writes the Case document as the one source, and records its id in the audit and request event', async () => {
    const result = await authorize();
    expect(result.alreadyAuthorized).toBe(false);
    expect(share()).toMatchObject({ sourceCaseDocumentId: 31, requestDocumentId: null, status: 'authorized', shareToken: `HC-C31G1-${SHA.slice(0, 8)}`, detectedType: 'pdf' });
    expect(share()).not.toHaveProperty('caseDocumentId');
    expect(world.events).toHaveLength(1);
    expect(audits('bitrix.deal.document.authorized')[0].afterData).toMatchObject({ sourceCaseDocumentId: 31, caseReference: 'REQ-1061', shareId: 1 });
    expect(audits('bitrix.deal.document.authorized')[0].afterData).not.toHaveProperty('requestDocumentId');
    expect(world.requestEvents[0]).toMatchObject({ detail: { shareId: 1, generation: 1, sourceCaseDocumentId: 31 } });
    expect(world.requestEvents[0].documentId).toBeNull();
  });

  test('the worker verifies the Deal, keeps the other files, uploads once and reads back', async () => {
    await authorize();
    await run();
    expect(world.calls).toEqual(['crm.deal.get', 'crm.item.get', 'crm.item.update', 'crm.item.get']);
    expect(world.files).toEqual(['11', '12', '71']);
    expect(share()).toMatchObject({ status: 'attached', bitrixFileId: '71' });
    expect(audits('bitrix.deal.document.attached')[0].afterData).toMatchObject({ sourceCaseDocumentId: 31, bitrixFileId: '71' });
  });

  test('a second authorization and later passes create no second attachment', async () => {
    await attached();
    expect((await authorize()).alreadyAuthorized).toBe(true);
    await run(ON, 3600);
    expect(world.shares).toHaveLength(1);
    expect(world.events).toHaveLength(1);
    expect(world.calls).toEqual([]);
  });

  test('a Deal of the other travel type is never touched', async () => {
    await authorize();
    world.deal[SERVICE_FIELD] = [key === S ? '2850' : '2848'];
    await run();
    expect(world.calls).toEqual(['crm.deal.get']);
    expect(share().lastError).toBe('manual_review_required:deal:travel_type_mismatch');
  });
});

describe('only an eligible medical report is shared', () => {
  test.each([
    ['the documents flag off', {}, BASE, 'sharing_disabled'],
    ['the master switch off', {}, { ...ON, BITRIX_SYNC_ENABLED: 'false' }, 'sharing_disabled'],
    ['the test profile', {}, { ...ON, BITRIX_DEAL_PROFILE: 'test' }, 'sharing_disabled'],
    ['another type of document', { documents: [makeDocument({ type: 'Passport' })] }, ON, 'document_type_not_allowed'],
    ['an unscanned report', { documents: [makeDocument({ scanStatus: null })] }, ON, 'document_not_clean'],
    ['an infected report', { documents: [makeDocument({ scanStatus: 'infected' })] }, ON, 'document_not_clean'],
    ['no checksum', { documents: [makeDocument({ sha256: null })] }, ON, 'document_not_clean'],
    ['another patient\'s upload', { documents: [makeDocument({ uploadedByUserId: 99 })] }, ON, 'ownership_unverified'],
    ['an unrecorded uploader', { documents: [makeDocument({ uploadedByUserId: null })] }, ON, 'ownership_unverified'],
    ['a document of another Case', { documents: [makeDocument({ caseId: 8 })] }, ON, 404],
    ['a Deal link of another Case', { link: { caseId: 8 } }, ON, 'ownership_unverified'],
    ['a closed Case', { caseRecord: { status: 'completed' } }, ON, 'not_eligible'],
    ['a request with a Lead', { request: { bitrixLeadId: 4 } }, ON, 'not_eligible'],
    ['a Deal that is not created yet', { link: { categoryId: null, bitrixDealId: null } }, ON, 'not_eligible'],
    ['a patient without the E2E-TEST marker outside production', { request: { patientName: 'Asha Rao' } }, ON, 'test_marker_required'],
  ])('%s: refused, the file is not opened and nothing is written', async (_name, over, env, code) => {
    build(S, over);
    expect(await codeOf(authorize(env))).toBe(code);
    expect(readFile).not.toHaveBeenCalled();
    expect([world.shares, world.events, world.audit]).toEqual([[], [], []]);
  });

  test('a file that is not really a PDF or image is refused', async () => {
    readFile.mockResolvedValue(Buffer.from('MZ not a document'));
    expect(await codeOf(authorize())).toBe('unsupported_type');
    expect(world.shares).toEqual([]);
  });

  test('a scan that is no longer clean at send time stops the upload', async () => {
    await authorize();
    world.documents.get(31).scanStatus = 'pending';
    await run();
    expect(world.calls).toEqual([]);
    expect(share().status).toBe('failed');
  });
});

describe('uncertain uploads are reconciled by reading, never repeated blindly', () => {
  const uncertain = async (failure = 'landed') => {
    await authorize();
    world.fail['crm.item.update'] = failure;
    await run();
    world.fail = {};
    expect(share().status).toBe('ambiguous');
  };

  test('an upload that landed although the answer was lost is adopted; nothing is sent again', async () => {
    await uncertain('landed');
    await run(ON, 300);
    expect(share()).toMatchObject({ status: 'attached', bitrixFileId: '71' });
    expect(updates()).toBe(1);
    expect(world.files).toEqual(['11', '12', '71']);
  });

  test.each([
    ['the file list times out', () => { world.fail['crm.item.get'] = 'timeout'; }, 'files_unreadable'],
    ['the file field is missing from the answer (not an empty list)', () => { world.omitFilesField = true; }, 'files_unreadable'],
    ['the Deal itself cannot be read', () => { world.fail['crm.deal.get'] = 'timeout'; }, 'deal_unverified'],
  ])('%s: the share is preserved and retried, then goes to a person; there is never a second upload', async (_name, breakRead, code) => {
    await uncertain('landed');
    breakRead();
    await run(ON, 300);
    expect(share()).toMatchObject({ status: 'ambiguous', fileIdsBefore: ['11', '12'], tryCount: 1, attempts: 0 });
    expect(world.events).toHaveLength(1);
    expect(world.events[0]).toMatchObject({ status: 'ambiguous', lastError: `reconciling:${code}` });
    await run(ON, RECONCILE_WINDOW_SECONDS);
    expect(share().lastError).toBe(`manual_review_required:${code}`);
    expect(world.events).toHaveLength(1);
    expect(updates()).toBe(1);
  });

  test('the read recovering within the window adopts the file', async () => {
    await uncertain('landed');
    world.fail['crm.item.get'] = 'timeout';
    await run(ON, 300);
    world.fail = {};
    await run(ON, 700);
    expect(share()).toMatchObject({ status: 'attached', bitrixFileId: '71' });
    expect(updates()).toBe(1);
  });

  test.each([
    ['the Deal is reported missing', () => { world.fail['crm.item.get'] = 'not_found'; }, 'deal_not_found'],
    ['no file list was recorded before the upload', () => { share().fileIdsBefore = null; }, 'no_recorded_file_list'],
    ['the report is no longer clean', () => { world.documents.get(31).scanStatus = 'infected'; }, 'document_not_clean_and_approved'],
  ])('%s: manual review, not a "failed" share that a retry would upload again', async (_name, change, code) => {
    await uncertain();
    change();
    await run(ON, RECONCILE_WINDOW_SECONDS + 1);
    expect(share()).toMatchObject({ status: 'ambiguous', lastError: `manual_review_required:${code}` });
    expect(updates()).toBe(1);
  });

  test('only a READABLE list with no new file, after the window, allows a new upload', async () => {
    await uncertain('timeout');
    await run(ON, 300);
    expect(world.events).toHaveLength(1);
    await run(ON, RECONCILE_WINDOW_SECONDS);
    expect(share().status).toBe('authorized');
    await run(ON, 3600);
    expect(share().status).toBe('attached');
    expect(world.files).toHaveLength(3);
  });

  test('Commercial: a missing file field before the first upload sends nothing (it would delete the other files)', async () => {
    await authorize();
    world.omitFilesField = true;
    await run();
    expect(updates()).toBe(0);
    expect(share()).toMatchObject({ status: 'authorized', lastError: 'read_failed:field_not_in_answer' });
    expect(world.files).toEqual(['11', '12']);
  });

  test('a revocation arriving between the file read and the upload stops the upload and is not overwritten', async () => {
    await authorize();
    const original = wrappedApi.getDealFiles;
    wrappedApi.getDealFiles = async (...args) => { const read = await original(...args); await revoke(); return read; };
    try { await run(); } finally { wrappedApi.getDealFiles = original; }
    expect(updates()).toBe(0);
    expect(share().status).toBe('revoking');
    await run();
    expect(share().status).toBe('revoked');
  });
});

describe('revocation', () => {
  test('works with the documents flag off: only our file is removed, and the audit names the Case document', async () => {
    await attached();
    await revoke();
    await run(BASE);
    expect(world.calls).toEqual(['crm.deal.get', 'crm.item.get', 'crm.item.update', 'crm.item.get']);
    expect(world.files).toEqual(['11', '12']);
    expect(share().status).toBe('revoked');
    expect(audits('bitrix.deal.document.revocation_requested')[0].afterData).toMatchObject({ sourceCaseDocumentId: 31 });
    expect(audits('bitrix.deal.document.revoked')[0].afterData).toMatchObject({ sourceCaseDocumentId: 31 });
    expect(notify.mock.calls[0][0].text).toContain('Case document 31');
  });

  test.each([
    ['the master switch off', { ...ON, BITRIX_SYNC_ENABLED: 'false' }],
    ['no actual profile', { ...ON, BITRIX_DEAL_PROFILE: 'test' }],
  ])('with %s nothing is claimed or sent', async (_name, env) => {
    await attached();
    await revoke();
    expect(await run(env)).toEqual({ active: false, claimed: 0 });
    expect(world.calls).toEqual([]);
    expect(share().status).toBe('revoking');
  });

  test.each([
    ['the document belongs to another patient', () => { world.documents.get(31).uploadedByUserId = 99; }, 'ownership:patient_mismatch'],
    ['the Deal carries another reference', () => { world.deal[REFERENCE_FIELD] = 'REQ-9'; }, 'deal:reference_mismatch'],
    ['the Deal is for the other travel type', () => { world.deal[SERVICE_FIELD] = ['2850']; }, 'deal:travel_type_mismatch'],
  ])('when %s nothing on the Deal changes and a person is asked', async (_name, change, code) => {
    await attached();
    change();
    await revoke();
    await run(BASE);
    expect(updates()).toBe(0);
    expect(world.files).toEqual(['11', '12', '71']);
    expect(share().lastError).toBe(`manual_review_required:${code}`);
  });

  test.each([['crm.item.get'], ['crm.deal.get']])('an unreadable %s removes nothing and never counts as already removed', async (method) => {
    await attached();
    await revoke();
    world.fail[method] = 'timeout';
    await run(BASE);
    expect(share().status).toBe('revoking');
    expect(updates()).toBe(0);
    world.fail = {};
    await run(BASE, 3600);
    expect(share().status).toBe('revoked');
    expect(world.files).toEqual(['11', '12']);
  });

  test('a missing file field is not read as "already absent"', async () => {
    await attached();
    await revoke();
    world.omitFilesField = true;
    await run(BASE);
    expect(share().status).toBe('revoking');
  });

  test('an uncertain removal that did not happen is sent again by a new event', async () => {
    await attached();
    await revoke();
    world.fail['crm.item.update'] = 'timeout';
    await run(BASE);
    world.fail = {};
    await run(BASE, 300); // the same event: it sees the file still there and queues a new one
    expect(share().status).toBe('revoking');
    await run(BASE, 3600);
    expect(share().status).toBe('revoked');
    expect(world.files).toEqual(['11', '12']);
    expect(updates()).toBe(2);
  });

  test('after an uncertain upload, "not visible yet" is not recorded as revoked until the window has passed', async () => {
    await authorize();
    world.fail['crm.item.update'] = 'timeout';
    await run();
    world.fail = {};
    await revoke();
    await run(BASE, 60);
    expect(share().status).toBe('revoking');
    await run(BASE, RECONCILE_WINDOW_SECONDS);
    expect(share().status).toBe('revoked');
    expect(updates()).toBe(1);
  });

  test('a revoked report is not shared again by the automation; an Admin authorization makes generation 2', async () => {
    await attached();
    await revoke();
    await run(BASE);
    expect(await authorize(ON, 31, { automation: true })).toMatchObject({ alreadyAuthorized: true, revoked: true });
    expect((await authorize()).share).toMatchObject({ generation: 2, shareToken: `HC-C31G2-${SHA.slice(0, 8)}` });
  });

  test('a failed Commercial share can be retried, and another request\'s share id is not found', async () => {
    await authorize();
    share().status = 'failed';
    expect((await service.retryShare({ requestId: 61, shareId: 1, adminId: 2 })).share.status).toBe('authorized');
    share().dealLinkId = 99;
    expect(await codeOf(revoke())).toBe(404);
  });
});

describe('which events the worker takes', () => {
  test('with the documents flag off an authorized share waits untouched', async () => {
    await authorize();
    await run(BASE);
    expect(selections[0]).toEqual({ privateCharter: false, shareKeys: [], revokeKeys: [S, W] });
    expect(world.calls).toEqual([]);
    expect(world.events[0]).toMatchObject({ status: 'pending', attempts: 0 });
  });

  test('with Private Charter only (no actual profile) the query is asked as before, with no selection', async () => {
    await run({ ...PC_ON, BITRIX_DEAL_PROFILE: 'test' });
    expect(selections).toEqual([undefined, undefined]);
  });

  test('the SQL names each switched-on service and direction, and nothing else', async () => {
    const sql = { $queryRawUnsafe: jest.fn(async () => []) };
    await realStore.findCandidateIds(sql, 'pending', 5);
    expect(sql.$queryRawUnsafe.mock.calls[0]).not.toContain(S);
    await realStore.findCandidateIds(sql, 'pending', 5, undefined, { privateCharter: false, shareKeys: [], revokeKeys: [S, W] });
    const [text, ...params] = sql.$queryRawUnsafe.mock.calls[1];
    expect(text).not.toContain('review_status');
    expect(params).toEqual([realStore.ATTACH_EVENT, realStore.REMOVE_EVENT, realStore.ENTITY_TYPE, 'pending', realStore.REMOVE_EVENT, S, W, expect.any(String), 5]);
    expect((text.match(/\?/g) || []).length).toBe(params.length);
    expect(await realStore.findCandidateIds(sql, 'pending', 5, undefined, { privateCharter: false, shareKeys: ['ground'], revokeKeys: [] })).toEqual([]);
  });
});

describe('the automatic sharing sweep', () => {
  const ENV = { ...ON, DOCUMENT_AUTO_SHARE: 'true', DOCUMENT_AUTO_SHARE_ADMIN_ID: '2', NODE_ENV: 'development', DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev' };
  const sweep = (env, extra = {}) => auto.sweep({ prisma: db, env, log, now: () => new Date(now), authorize: (args) => service.authorizeShare({ ...args, readFile }), ...extra });

  test.each([[S], [W]])('%s: authorizes a clean medical report once, as the system', async (key) => {
    build(key);
    expect((await sweep(ENV)).results).toMatchObject([{ documentId: 31, outcome: 'shared' }]);
    expect((await sweep(ENV)).results).toEqual([]);
    expect(world.shares).toHaveLength(1);
    expect(audits('bitrix.deal.document.authorized')[0]).toMatchObject({ actorType: 'system', source: 'document_auto_share' });
  });

  test('asks only for what could be shared: clean medical reports of open, linked, marked Commercial requests', async () => {
    await sweep(ENV, { requestIds: [61] });
    const { where } = db.document.findMany.mock.calls[0][0];
    expect(where).toMatchObject({ type: 'Medical Report', scanStatus: 'clean', uploadedByUserId: { not: null }, dealShares: { none: {} } });
    expect(where.case.is.bitrixDealLink.is).toEqual({ profile: 'actual', categoryId: '0', bitrixDealId: { not: null } });
    expect(where.case.is.serviceRequest.is).toMatchObject({ serviceKey: { in: [S, W] }, bitrixLeadId: null, patientName: { startsWith: 'E2E-TEST' }, id: { in: [61] } });
  });

  test('does not look at Case documents while the documents flag is off', async () => {
    await sweep({ ...ENV, [DOCS]: 'false' });
    expect(db.document.findMany).not.toHaveBeenCalled();
  });
});

// A SEPARATE, production-safe mechanism (REQ-1003 fix): unlike `auto.sweep` above, it never checks NODE_ENV or the database name, has its OWN switch and
// OWN designated Admin, and is hard-scoped to commercialair_stretcher only. It shares through the SAME authorizeShare(automation: true), so every
// ownership, scan, checksum and eligibility rule proven above applies unchanged; these tests cover only what is NEW: the gate and the Stretcher-only scope.
describe('the PRODUCTION Commercial Stretcher auto-share (a separate, narrowly-scoped mechanism)', () => {
  const PROD_SWITCH = 'BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ENABLED';
  const PROD_ADMIN = 'BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ADMIN_ID';
  const PROD_ENV = { ...ON, NODE_ENV: 'production', DATABASE_URL: 'mysql://u:p@db.example.com:3306/humancare_prod', [PROD_SWITCH]: 'true', [PROD_ADMIN]: '2' };
  const prodSweep = (env, extra = {}) => auto.sweepCommercialStretcherAutoShare({ prisma: db, env, log, now: () => new Date(now), authorize: (args) => service.authorizeShare({ ...args, readFile }), ...extra });
  const devSweep = (env) => auto.sweep({ prisma: db, env, log, now: () => new Date(now), authorize: (args) => service.authorizeShare({ ...args, readFile }) });

  test('off by default: nothing is shared, even with NODE_ENV=production, a non-development database and every other production switch on', async () => {
    build(S);
    expect(await prodSweep(ON)).toMatchObject({ outcome: 'disabled', code: 'switch_off' });
    expect(await prodSweep({ ...ON, NODE_ENV: 'production', DATABASE_URL: 'mysql://u:p@db.example.com:3306/humancare_prod' })).toMatchObject({ outcome: 'disabled', code: 'switch_off' });
    expect(world.shares).toEqual([]);
  });

  test.each([['TRUE'], ['1'], ['yes']])('only exactly "true" turns it on (%s keeps it off)', async (value) => {
    build(S);
    expect(await prodSweep({ ...PROD_ENV, [PROD_SWITCH]: value })).toMatchObject({ outcome: 'disabled', code: 'switch_off' });
  });

  test('on, in production, with a non-development database: an eligible Stretcher medical report is authorized as the system, and the worker still attaches it', async () => {
    build(S);
    const result = await prodSweep(PROD_ENV);
    expect(result).toMatchObject({ outcome: 'done', results: [{ documentId: 31, outcome: 'shared' }] });
    expect(share()).toMatchObject({ sourceCaseDocumentId: 31, status: 'authorized' });
    expect(audits('bitrix.deal.document.authorized')[0]).toMatchObject({ actorType: 'system', source: 'document_auto_share' });
    expect((await prodSweep(PROD_ENV)).results).toEqual([]); // idempotent: the share already exists
    await run(PROD_ENV);
    expect(share()).toMatchObject({ status: 'attached' });
  });

  test('a report that exists only as a request document (no Case-level Document row) is never a candidate: it is not silently treated as a Commercial document', async () => {
    build(S, { documents: [] }); // the Case has no `documents` row at all, as if only request_documents ever recorded the upload
    expect(await prodSweep(PROD_ENV)).toMatchObject({ outcome: 'done', results: [] });
    expect(world.shares).toEqual([]);
  });

  test('Wheelchair is never asked for by this mechanism, even configured and eligible the same way', async () => {
    build(W);
    await prodSweep(PROD_ENV, { requestIds: [61] });
    const { where } = db.document.findMany.mock.calls[0][0];
    expect(where.case.is.serviceRequest.is.serviceKey).toEqual({ in: [S] });
  });

  test('Private Charter is never touched: the request-document table is never queried', async () => {
    build(S);
    const spy = jest.spyOn(db.requestDocument, 'findMany');
    await prodSweep(PROD_ENV);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('the existing Commercial documents capability still gates it: off refuses it even with the new switch on', async () => {
    build(S);
    expect(await prodSweep({ ...PROD_ENV, [DOCS]: 'false' })).toMatchObject({ outcome: 'disabled', code: 'documents_share_switched_off' });
    expect(world.shares).toEqual([]);
  });

  test('a missing or malformed designated Admin id fails closed', async () => {
    build(S);
    expect(await prodSweep({ ...PROD_ENV, [PROD_ADMIN]: undefined })).toMatchObject({ outcome: 'disabled', code: 'admin_id_missing_or_invalid' });
    expect(await prodSweep({ ...PROD_ENV, [PROD_ADMIN]: '0' })).toMatchObject({ outcome: 'disabled', code: 'admin_id_missing_or_invalid' });
    expect(world.shares).toEqual([]);
  });

  test('a revoked Stretcher share is never re-shared by this mechanism; an Admin can still authorize it by hand', async () => {
    build(S);
    await prodSweep(PROD_ENV);
    share().status = 'revoked';
    expect((await prodSweep(PROD_ENV)).results).toEqual([]); // it already has a share row, so it is not even a candidate
    expect(world.shares).toHaveLength(1);
    const manual = await service.authorizeShare({ requestId: 61, documentId: 31, adminId: 3, readFile, env: PROD_ENV });
    expect(manual.alreadyAuthorized).toBe(false);
    expect(world.shares).toHaveLength(2);
  });

  test('the development-only sweep stays refused in production: running both (as the scheduled job does) still authorizes exactly once', async () => {
    build(S);
    const devEnv = { ...PROD_ENV, DOCUMENT_AUTO_SHARE: 'true', DOCUMENT_AUTO_SHARE_ADMIN_ID: '2' };
    expect(await devSweep(devEnv)).toMatchObject({ outcome: 'disabled', code: 'refused_in_production' });
    await prodSweep(PROD_ENV);
    await prodSweep(PROD_ENV);
    expect(world.shares).toHaveLength(1);
    expect(world.events).toHaveLength(1);
  });
});

describe('Private Charter Required Service compatibility', () => {
  const verify = (over = {}) => {
    build(PC);
    const deal = { ...world.deal, ...over };
    return safeguards.dealVerificationProblem({ caseRecord: caseWithRelations(), link: world.link, deal, env: ON });
  };

  test.each([[['2844']], [[2844]], [[]], [''], [false], [null], [undefined]])('%j on its own Deal is accepted', (value) => {
    expect(verify({ [SERVICE_FIELD]: value })).toBeNull();
  });

  test.each([[['2846']], [['9999']], [['2844', '9999']], [['2844', '2848']], [['2848']]])('%j is refused', (value) => {
    expect(verify({ [SERVICE_FIELD]: value })).toBe('service_value_mismatch');
  });

  test.each([
    ['another category', { CATEGORY_ID: '38' }, 'category_mismatch'],
    ['another Case reference', { [REFERENCE_FIELD]: 'CASE-9' }, 'reference_mismatch'],
    ['another Deal', { ID: '1' }, 'deal_id_mismatch'],
  ])('an empty value does not excuse %s', (_name, over, code) => {
    expect(verify({ ...over, [SERVICE_FIELD]: [] })).toBe(code);
  });

  const privateCharter = (deal = {}, document = {}) => {
    build(PC);
    Object.assign(world.deal, deal);
    world.requestDocuments.set(31, { id: 31, serviceRequestId: 61, uploadedByUserId: 12, originalName: 'r.pdf', storageKey: 'r.pdf', sizeBytes: PDF.length, sha256: SHA, scanStatus: 'clean', reviewStatus: 'approved', ...document });
    world.shares.push({ id: 1, dealLinkId: 5, requestDocumentId: 31, sha256: SHA, detectedType: 'pdf', shareToken: 'HC-D31G1-bbbbbbbb', status: 'authorized', tryCount: 1, attempts: 0, bitrixFileId: null, fileIdsBefore: null, authorizedAt: new Date(now) });
    createEvent({ data: { eventType: realStore.ATTACH_EVENT, entityId: '1:attach:1', idempotencyKey: 'k', payload: { shareId: 1, tryNumber: 1 }, status: 'pending' } });
  };

  test('an empty Required Service is shared when every other check passes', async () => {
    privateCharter({ [SERVICE_FIELD]: [] });
    await run(PC_ON);
    expect(share().status).toBe('attached');
    expect(audits('bitrix.deal.document.attached')[0].afterData).toMatchObject({ requestDocumentId: 31 });
  });

  test('no recorded uploader does not stop a Private Charter share, as before', async () => {
    privateCharter({}, { uploadedByUserId: null });
    await run(PC_ON);
    expect(share().status).toBe('attached');
  });

  test('another Required Service value stops a Private Charter share before anything is uploaded', async () => {
    privateCharter({ [SERVICE_FIELD]: ['9999'] });
    await run(PC_ON);
    expect(share()).toMatchObject({ status: 'failed', lastError: 'deal:service_value_mismatch' });
    expect(updates()).toBe(0);
  });

  test('an unreadable file list during a Private Charter reconciliation schedules a new attempt, as before', async () => {
    privateCharter();
    world.fail['crm.item.update'] = 'landed';
    await run(PC_ON);
    world.fail = { 'crm.item.get': 'timeout' };
    await run(PC_ON, 300);
    expect(world.events).toHaveLength(2);
    expect(share().status).toBe('authorized');
    expect(updates()).toBe(1);
  });
});

describe('revoking after an uncertain upload that is not on the Deal', () => {
  const uncertainThenRevoked = async (arrange, env) => {
    arrange();
    world.fail['crm.item.update'] = 'timeout'; // sent, nothing arrived, no answer
    await run(env);
    world.fail = {};
    await service.revokeShare({ requestId: 61, shareId: 1, adminId: 2, reason: 'Shared to the wrong record by mistake.' });
    await run(env, 1);
  };

  test('Commercial: not settled while the upload may still arrive', async () => {
    build(S);
    await authorize();
    world.fail['crm.item.update'] = 'timeout';
    await run();
    world.fail = {};
    await revoke();
    await run(ON, 1);
    expect(share().status).toBe('revoking');
  });

  test('Private Charter: settled at once as revoked, as before', async () => {
    await uncertainThenRevoked(() => {
      build(PC);
      world.requestDocuments.set(31, { id: 31, serviceRequestId: 61, uploadedByUserId: 12, originalName: 'r.pdf', storageKey: 'r.pdf', sizeBytes: PDF.length, sha256: SHA, scanStatus: 'clean', reviewStatus: 'approved' });
      world.shares.push({ id: 1, dealLinkId: 5, requestDocumentId: 31, sha256: SHA, detectedType: 'pdf', shareToken: 'HC-D31G1-bbbbbbbb', status: 'authorized', tryCount: 1, attempts: 0, bitrixFileId: null, fileIdsBefore: null, authorizedAt: new Date(now) });
      createEvent({ data: { eventType: realStore.ATTACH_EVENT, entityId: '1:attach:1', idempotencyKey: 'k', payload: { shareId: 1, tryNumber: 1 }, status: 'pending' } });
    }, PC_ON);
    expect(share().status).toBe('revoked');
    expect(updates()).toBe(1);
  });
});

describe('the same medical report uploaded twice', () => {
  const twice = () => build(S, { documents: [makeDocument(), makeDocument({ id: 32, name: 'synthetic-report-again.pdf', fileUrl: 'case-documents/again.pdf' })] });

  test('is shared once: the second document is answered with the first share and nothing new is written', async () => {
    twice();
    await authorize(ON, 31);
    const second = await authorize(ON, 32);
    expect(second).toMatchObject({ alreadyAuthorized: true, duplicateContent: true, share: { id: 1, sourceCaseDocumentId: 31 } });
    await run();
    expect([world.shares.length, world.events.length, updates()]).toEqual([1, 1, 1]);
    expect(world.files).toHaveLength(3);
  });

  test('a different file of the same patient is still shared', async () => {
    build(S, { documents: [makeDocument(), makeDocument({ id: 32, sha256: 'e'.repeat(64) })] });
    await authorize(ON, 31);
    expect((await authorize(ON, 32)).alreadyAuthorized).toBe(false);
    await run();
    expect(world.files).toHaveLength(4);
  });

  test('revoked content is not brought back by the automation through the other copy; an Admin may share it on purpose', async () => {
    twice();
    await authorize(ON, 31);
    await run();
    await revoke();
    await run(BASE);
    expect(await authorize(ON, 32, { automation: true })).toMatchObject({ revoked: true, duplicateContent: true });
    expect((await authorize(ON, 32)).share).toMatchObject({ sourceCaseDocumentId: 32, generation: 1 });
  });

  test('two shares of one content that already exist: the second never uploads while the first is attached', async () => {
    twice();
    await authorize(ON, 31);
    await run();
    world.shares.push({ ...share(), id: 2, sourceCaseDocumentId: 32, status: 'authorized', bitrixFileId: null, fileIdsBefore: null, tryCount: 1, attempts: 0 });
    createEvent({ data: { eventType: realStore.ATTACH_EVENT, entityId: '2:attach:1', idempotencyKey: 'dup', payload: { shareId: 2, tryNumber: 1 }, status: 'pending' } });
    await run();
    expect(shareRow(2)).toMatchObject({ status: 'failed', lastError: 'duplicate_content_on_deal' });
    expect(updates()).toBe(1);
  });

  test('Private Charter: two request documents with the same bytes make two shares, as before', async () => {
    build(PC);
    const report = (id) => ({ id, serviceRequestId: 61, uploadedByUserId: 12, originalName: 'r.pdf', storageKey: `r${id}.pdf`, sizeBytes: PDF.length, sha256: SHA, scanStatus: 'clean', reviewStatus: 'approved', caseDocumentId: id + 10 });
    const original = [tx.requestDocument.findFirst, tx.bitrixDealDocument.findFirst];
    tx.requestDocument.findFirst = async ({ where }) => report(where.id);
    tx.bitrixDealDocument.findFirst = async ({ where }) => world.shares.find((s) => s.requestDocumentId === where.requestDocumentId) || null;
    try {
      expect((await authorize(PC_ON, 41)).alreadyAuthorized).toBe(false);
      expect(await authorize(PC_ON, 42)).toMatchObject({ alreadyAuthorized: false, share: { requestDocumentId: 42 } });
      expect(world.shares).toHaveLength(2);
    } finally {
      [tx.requestDocument.findFirst, tx.bitrixDealDocument.findFirst] = original;
    }
  });
});

describe('retrying after "the file is not visible yet"', () => {
  // Bitrix answers success but the file does not appear: the share fails only after the whole window.
  const acceptedButInvisible = async () => {
    await authorize();
    const original = wrappedApi.updateDealFiles;
    wrappedApi.updateDealFiles = async () => { world.calls.push('crm.item.update'); return { ok: true }; };
    try { await run(); } finally { wrappedApi.updateDealFiles = original; }
    await run(ON, 300);
    await run(ON, RECONCILE_WINDOW_SECONDS);
    expect(share()).toMatchObject({ status: 'failed', lastError: 'file_not_visible_after_update', fileIdsBefore: ['11', '12'] });
    expect(updates()).toBe(1);
    world.calls = [];
  };
  const retry = () => service.retryShare({ requestId: 61, shareId: 1, adminId: 2 });

  test('the file turned up late: the retry sends nothing and asks a person', async () => {
    await acceptedButInvisible();
    world.files.push('90');
    await retry();
    await run(ON, 60);
    expect(updates()).toBe(0);
    expect(share()).toMatchObject({ status: 'ambiguous', lastError: 'manual_review_required:earlier_upload_may_be_present' });
    expect(world.files).toEqual(['11', '12', '90']);
  });

  test('still readable and still not there: the retry reads first, then uploads once', async () => {
    await acceptedButInvisible();
    await retry();
    await run(ON, 60);
    expect(world.calls).toEqual(['crm.deal.get', 'crm.item.get', 'crm.item.update', 'crm.item.get']);
    expect(share().status).toBe('attached');
    expect(world.files).toHaveLength(3);
  });

  test.each([
    ['the file list cannot be read', () => { world.fail['crm.item.get'] = 'timeout'; }],
    ['the file field is missing', () => { world.omitFilesField = true; }],
  ])('%s: the retry sends nothing', async (_name, breakRead) => {
    await acceptedButInvisible();
    breakRead();
    await retry();
    await run(ON, 60);
    expect(updates()).toBe(0);
    expect(share().status).toBe('authorized');
  });

  test('a file that belongs to another share of the Deal does not block the retry', async () => {
    await acceptedButInvisible();
    world.shares.push({ ...share(), id: 2, sha256: 'e'.repeat(64), status: 'attached', bitrixFileId: '90', sourceCaseDocumentId: 99 });
    world.files.push('90');
    await retry();
    await run(ON, 60);
    expect(share().status).toBe('attached');
  });

  test('revoking and authorizing again does not get round the check', async () => {
    await acceptedButInvisible();
    await revoke();
    await run(BASE, 60);
    expect(share().status).toBe('revoked');
    world.files.push('90'); // the first upload turns up after all
    await authorize();
    await run(ON, 60);
    expect(updates()).toBe(0);
    expect(shareRow(2).lastError).toBe('manual_review_required:earlier_upload_may_be_present');
  });

  test('an upload Bitrix refused leaves no "may exist" evidence, so a later retry is not blocked by an unrelated new file', async () => {
    await authorize();
    const original = wrappedApi.updateDealFiles;
    wrappedApi.updateDealFiles = async () => { throw new api.BitrixDealCallError('definitive', 'bitrix_error', 'HTTP 400 ACCESS_DENIED'); };
    try { await run(); } finally { wrappedApi.updateDealFiles = original; }
    expect(share().status).toBe('failed');
    expect(Array.isArray(share().fileIdsBefore)).toBe(false);
    world.files.push('90');
    await retry();
    await run(ON, 60);
    expect(share().status).toBe('attached');
  });
});

describe('Private Charter: a missing file field means no files, as before', () => {
  const state = (files) => {
    build(PC);
    world.requestDocuments.set(31, { id: 31, serviceRequestId: 61, uploadedByUserId: 12, originalName: 'r.pdf', storageKey: 'r.pdf', sizeBytes: PDF.length, sha256: SHA, scanStatus: 'clean', reviewStatus: 'approved' });
    world.files = files;
    world.shares.push({ id: 1, dealLinkId: 5, requestDocumentId: 31, sha256: SHA, detectedType: 'pdf', shareToken: 'HC-D31G1-bbbbbbbb', status: 'authorized', tryCount: 1, attempts: 0, bitrixFileId: null, fileIdsBefore: null, authorizedAt: new Date(now) });
    createEvent({ data: { eventType: realStore.ATTACH_EVENT, entityId: '1:attach:1', idempotencyKey: 'k', payload: { shareId: 1, tryNumber: 1 }, status: 'pending' } });
  };

  test('an explicitly empty list is uploaded to, as before', async () => {
    state([]);
    await run(PC_ON);
    expect(share().status).toBe('attached');
    expect(world.files).toHaveLength(1);
  });

  test('a missing field is read as no files, so the upload is sent', async () => {
    state([]);
    world.omitFilesField = true;
    await run(PC_ON);
    expect(updates()).toBe(1);
  });

  test('a revocation of an attached share is settled on a missing field', async () => {
    state(['11']);
    await run(PC_ON);
    await service.revokeShare({ requestId: 61, shareId: 1, adminId: 2, reason: 'Shared to the wrong record by mistake.' });
    world.omitFilesField = true;
    await run(PC_ON, 60);
    expect(share().status).toBe('revoked');
    expect(updates()).toBe(1);
  });
});

describe('an explicit null on the file field is unreadable, not an empty list', () => {
  test.each([[S], [W]])('%s: no upload on a null field', async (key) => {
    build(key);
    await authorize();
    world.nullFilesField = true;
    await run();
    expect(updates()).toBe(0);
    expect(share()).toMatchObject({ status: 'authorized', lastError: 'read_failed:field_null' });
  });

  test('a removal is neither sent nor recorded as done on a null field', async () => {
    await attached();
    await revoke();
    world.nullFilesField = true;
    await run(BASE);
    expect(share().status).toBe('revoking');
    expect(updates()).toBe(0);
  });

  test('a reconciliation on a null field never uploads again', async () => {
    await authorize();
    world.fail['crm.item.update'] = 'landed';
    await run();
    world.fail = {};
    world.nullFilesField = true;
    await run(ON, 300);
    await run(ON, RECONCILE_WINDOW_SECONDS);
    expect(updates()).toBe(1);
    expect(share().lastError).toBe('manual_review_required:files_unreadable');
  });
});

describe('Corporate Cases stay out of Deal document sharing', () => {
  test('a Case with no service request is never owned, and its document cannot be authorized through a request', () => {
    build(S);
    const caseRecord = { ...world.caseRecord, serviceRequestId: null, serviceRequest: null, corporateId: 4 };
    expect(safeguards.documentOwnershipProblem({ caseRecord, link: world.link, kind: 'case', document: makeDocument({ uploadedByUserId: null }) })).toBe('case_or_request_missing');
  });

  test('the worker query joins service_requests, so a Corporate event is never selected', async () => {
    const sql = { $queryRawUnsafe: jest.fn(async () => []) };
    await realStore.findCandidateIds(sql, 'pending', 5, undefined, { privateCharter: true, shareKeys: [S, W], revokeKeys: [S, W] });
    expect(sql.$queryRawUnsafe.mock.calls[0][0]).toContain('JOIN service_requests sr ON sr.id = c.service_request_id');
  });
});

describe('the fake Bitrix24 API used by the guarded worker', () => {
  test('verifies only a Deal it knows', async () => {
    const fake = harness.makeFakeBitrixApi();
    const { dealId } = await fake.createDeal({ CATEGORY_ID: '0', [REFERENCE_FIELD]: 'REQ-1061' });
    expect(await fake.getDeal(dealId)).toEqual({ status: 'ok', deal: { ID: dealId, CATEGORY_ID: '0', [REFERENCE_FIELD]: 'REQ-1061' } });
    expect((await fake.getDeal('5')).status).toBe('uncertain');
  });
});
