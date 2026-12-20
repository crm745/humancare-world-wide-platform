/* global describe, test, expect, jest, beforeAll, beforeEach, afterAll */
// ClamAV technical failure fallback: deferred Document upload, strict download blocking,
// retry sweep, concurrent claim protection, retry exhaustion, late quarantine, and HHC/Bitrix post-clean hooks.
jest.mock('../../src/db/prisma', () => {
  const state = { users: [], admins: [], requests: [], cases: [], documents: [], requestDocuments: [], dealLinks: [], outbox: [], audit: [], nextDocId: 100 };
  const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : { ...row });
  const matchOr = (row, ors) => ors.some((cond) => Object.entries(cond).every(([k, v]) => {
    if (v && typeof v === 'object' && 'lte' in v) return row[k] != null && new Date(row[k]) <= new Date(v.lte);
    return row[k] === v;
  }));
  const matchWhere = (row, where = {}) => Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return matchOr(row, v);
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(row[k]);
    if (v && typeof v === 'object' && 'not' in v) return row[k] !== v.not;
    return row[k] === v;
  });

  const clone = (v) => JSON.parse(JSON.stringify(v));
  const prisma = {
    __state: state,
    $transaction: async (fn) => {
      const snap = {
        requests: clone(state.requests),
        documents: clone(state.documents),
        dealLinks: clone(state.dealLinks),
        outbox: clone(state.outbox),
        audit: clone(state.audit),
      };
      try {
        return await fn(prisma);
      } catch (err) {
        state.requests = snap.requests;
        state.documents = snap.documents;
        state.dealLinks = snap.dealLinks;
        state.outbox = snap.outbox;
        state.audit = snap.audit;
        throw err;
      }
    },
    user: { findUnique: async ({ where }) => state.users.find((u) => u.id === where.id) || null },
    adminUser: { findUnique: async ({ where }) => state.admins.find((a) => a.id === where.id) || null },
    adminPasskey: { count: async () => 0 },
    serviceRequest: {
      findFirst: async ({ where, include }) => {
        const r = state.requests.find((x) => matchWhere(x, where));
        if (!r) return null;
        const c = state.cases.find((k) => k.serviceRequestId === r.id) || null;
        return include ? { ...r, case: c, requestDocuments: [] } : r;
      },
      findUnique: async ({ where, select, include }) => {
        const r = state.requests.find((x) => x.id === where.id);
        if (!r) return null;
        if (select) return pick(r, select);
        const c = include && include.case ? state.cases.find((k) => k.serviceRequestId === r.id) || null : undefined;
        return { ...r, ...(include && include.case ? { case: c } : {}) };
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const r of state.requests) {
          if (matchWhere(r, where)) { Object.assign(r, data); count += 1; }
        }
        return { count };
      },
    },
    case: {
      findUnique: async ({ where, include, select }) => {
        const row = state.cases.find((c) => (where.id !== undefined ? c.id === where.id : where.serviceRequestId !== undefined ? c.serviceRequestId === where.serviceRequestId : c.referenceNumber === where.referenceNumber));
        if (!row) return null;
        const reqRow = state.requests.find((r) => r.id === row.serviceRequestId) || null;
        if (select) return { ...pick(row, select), serviceRequest: reqRow && pick(reqRow, select.serviceRequest.select) };
        return {
          ...row,
          stageEvents: [],
          documents: state.documents.filter((d) => d.caseId === row.id).map((d) => (include && include.documents && include.documents.select ? pick(d, include.documents.select) : { ...d })),
          serviceRequest: reqRow && (include && include.serviceRequest && include.serviceRequest.select ? pick(reqRow, include.serviceRequest.select) : { ...reqRow }),
        };
      },
    },
    document: {
      count: async ({ where }) => state.documents.filter((d) => matchWhere(d, where)).length,
      findMany: async ({ where, select, take }) => {
        const list = state.documents.filter((d) => matchWhere(d, where)).map((d) => pick(d, select));
        return take ? list.slice(0, take) : list;
      },
      findFirst: async ({ where, select }) => {
        const d = state.documents.find((x) => matchWhere(x, where)) || null;
        return d && select ? pick(d, select) : d;
      },
      findUnique: async ({ where, include }) => {
        const d = state.documents.find((x) => x.id === where.id) || null;
        if (!d) return null;
        if (!include) return { ...d };
        const c = state.cases.find((k) => k.id === d.caseId) || null;
        const r = c ? state.requests.find((x) => x.id === c.serviceRequestId) || null : null;
        return { ...d, case: c ? { ...c, serviceRequest: r } : null };
      },
      create: async ({ data }) => {
        if (data.clientUploadId && state.documents.some((d) => d.caseId === data.caseId && d.clientUploadId === data.clientUploadId)) {
          const err = new Error('Duplicate');
          err.code = 'P2002';
          throw err;
        }
        state.nextDocId += 1;
        const row = { id: state.nextDocId, uploadedAt: new Date('2026-12-20T10:00:00Z'), scanAttempts: 0, ...data };
        state.documents.push(row);
        return { ...row };
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const d of state.documents) {
          if (matchWhere(d, where)) {
            for (const [k, v] of Object.entries(data)) {
              if (v && typeof v === 'object' && 'increment' in v) d[k] = (d[k] || 0) + v.increment;
              else d[k] = v;
            }
            count += 1;
          }
        }
        return { count };
      },
    },
    requestDocument: { findUnique: async () => null },
    bitrixDealLink: {
      findUnique: async ({ where }) => state.dealLinks.find((l) => l.caseId === where.caseId) || null,
      create: async ({ data }) => {
        const row = { id: state.dealLinks.length + 1, ...data };
        state.dealLinks.push(row);
        return row;
      },
    },
    integrationOutbox: {
      findUnique: async ({ where }) => state.outbox.find((e) => e.idempotencyKey === where.idempotencyKey) || null,
      create: async ({ data }) => {
        const row = { id: state.outbox.length + 1, ...data };
        state.outbox.push(row);
        return row;
      },
    },
    auditLog: {
      create: async ({ data }) => {
        if (state.auditFails) throw new Error('audit unavailable');
        state.audit.push(data);
        return data;
      },
    },
  };
  return { prisma };
});

jest.mock('../../src/integrations/clamav/clamav', () => ({
  ENGINE: 'clamav',
  isReady: jest.fn(),
  scanFile: jest.fn(),
  scanStream: jest.fn(),
  lastSummary: () => 'ClamAV 1.5.4/28179',
}));
jest.mock('../../src/modules/bitrix/bitrix.service', () => ({
  sendMedicalReportToBitrix: jest.fn(async () => undefined),
}));
jest.mock('../../src/modules/bitrix/mvt-document-auto-share', () => ({
  afterMvtScanClean: jest.fn(async () => undefined),
}));
jest.mock('../../src/modules/bitrix/hhc-document-auto-share', () => ({
  afterHomecareUpload: jest.fn(async () => undefined),
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { PDFDocument } = require('pdf-lib');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const storage = require('../../src/storage');
const clamav = require('../../src/integrations/clamav/clamav');
const { prisma } = require('../../src/db/prisma');
const { app } = require('../../src/app');
const { sweepPendingCaseDocuments, claimCaseDocumentScan } = require('../../src/modules/documents/case-document-scan.service');
const { sendMedicalReportToBitrix } = require('../../src/modules/bitrix/bitrix.service');
const { afterMvtScanClean } = require('../../src/modules/bitrix/mvt-document-auto-share');

const SECRET = 'fake-legacy-fallback-jwt-secret-0123456';
const PATIENT_TOKEN = jwt.sign({ sub: 9, role: 'patient' }, SECRET, { expiresIn: '5m' });
const CORPORATE_TOKEN = jwt.sign({ sub: 20, role: 'corporate', corporateId: 2 }, SECRET, { expiresIn: '5m' });
const ADMIN_TOKEN = jwt.sign({ sub: 7, role: 'admin' }, SECRET, { expiresIn: '5m' });

let PDF_BYTES;
let PDF_SHA;

const state = prisma.__state;
const storedObjects = new Map();
let savedEnv;
let spies;

const makeTestStorage = (provider = 'local') => ({
  provider,
  async upload(key, stream) {
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    const buf = Buffer.concat(chunks);
    storedObjects.set(key, buf);
    return { key, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  },
  async download(key) {
    const buf = storedObjects.get(key);
    if (!buf) throw new storage.StorageError('not_found', 'Missing');
    return { stream: Readable.from([buf]), size: buf.length };
  },
  async delete(key) { storedObjects.delete(key); },
  async exists(key) { return storedObjects.has(key); },
});

beforeAll(async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]);
  PDF_BYTES = Buffer.from(await pdf.save());
  PDF_SHA = crypto.createHash('sha256').update(PDF_BYTES).digest('hex');
  savedEnv = { ...process.env };
  Object.assign(process.env, { JWT_ACCESS_SECRET: SECRET, NODE_ENV: 'test' });
  delete process.env.ADMIN_PASSKEY_ENFORCEMENT;
  delete process.env.LEGACY_DOCUMENT_OWNER_GATE;
  spies = ['log', 'info', 'warn', 'error'].map((n) => jest.spyOn(console, n).mockImplementation(() => undefined));
  storage.setStorageForTests(makeTestStorage('local'));
});

afterAll(() => {
  storage.setStorageForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  spies.forEach((s) => s.mockRestore());
});

beforeEach(() => {
  storedObjects.clear();
  jest.clearAllMocks();
  state.users = [{ id: 9, name: 'Patient', email: 'p@example.com' }];
  state.admins = [{ id: 7, status: 'active', role: 'admin' }];
  state.requests = [
    { id: 1, userId: 9, referenceNumber: 'REQ-1001', serviceKey: 'medvalue', reviewStatus: null, status: 'submitted', bitrixLeadId: null },
    { id: 2, userId: 9, referenceNumber: 'REQ-1002', serviceKey: 'homecare', reviewStatus: null, status: 'submitted', homecareExpectedReportCount: 1, homecareApprovedAt: null },
    { id: 3, userId: 9, referenceNumber: 'REQ-1003', serviceKey: 'hospital', reviewStatus: null, status: 'submitted', bitrixLeadId: 555 },
  ];
  state.cases = [
    { id: 1, serviceRequestId: 1, corporateId: 2, referenceNumber: 'REQ-1001', status: 'submitted' },
    { id: 2, serviceRequestId: 2, corporateId: null, referenceNumber: 'REQ-1002', status: 'submitted' },
    { id: 3, serviceRequestId: 3, corporateId: null, referenceNumber: 'REQ-1003', status: 'submitted' },
  ];
  state.documents = [];
  state.dealLinks = [];
  state.outbox = [];
  state.audit = [];
});

async function uploadPdf(requestId, clientUploadId = '11111111-1111-4111-8111-111111111111') {
  const req = request(app)
    .post(`/requests/me/${requestId}/documents`)
    .set('Authorization', `Bearer ${PATIENT_TOKEN}`)
    .attach('file', PDF_BYTES, { filename: 'report.pdf', contentType: 'application/pdf' });
  if (clientUploadId) req.field('clientUploadId', clientUploadId);
  return req;
}

describe('ClamAV technical failure fallback', () => {
  test('defers scan when ClamAV is unavailable, returns 201, blocks all downloads, and skips Bitrix/HHC', async () => {
    clamav.isReady.mockResolvedValue(false);

    const res = await uploadPdf(2);
    expect(res.status).toBe(201);
    expect(res.body.document.scanStatus).toBe('error');
    expect(res.body.document.clientUploadId).toBe('11111111-1111-4111-8111-111111111111');
    expect(storedObjects.size).toBe(1);
    expect(state.requests[1].homecareApprovedAt).toBeNull();
    expect(state.outbox).toHaveLength(0);

    const docId = res.body.document.id;
    // Patient owner must be blocked even when LEGACY_DOCUMENT_OWNER_GATE is off!
    const patientDl = await request(app).get(`/documents/${docId}/file`).set('Authorization', `Bearer ${PATIENT_TOKEN}`);
    expect(patientDl.status).toBe(409);
    expect(patientDl.body.code).toBe('document_not_scanned');

    // Admin Case Details shows pendingScan: true and never exposes fileUrl/sha256/scanStatus
    state.cases[0].corporateId = null;
    const uploadMvt = await uploadPdf(1, '22222222-2222-4222-8222-222222222222');
    expect(uploadMvt.status).toBe(201);
    expect(afterMvtScanClean).not.toHaveBeenCalled();

    const adminCase = await request(app).get('/admin/cases/1').set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(adminCase.status).toBe(200);
    expect(adminCase.body.case.documents[0].pendingScan).toBe(true);
    expect(adminCase.body.case.documents[0].downloadable).toBe(false);
    expect(adminCase.text).not.toMatch(/sha256|scanStatus|fileUrl/);

    const adminDl = await request(app).get(`/admin/cases/1/documents/${uploadMvt.body.document.id}/file`).set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(adminDl.status).toBe(409);
    expect(adminDl.body.code).toBe('document_not_clean');
  });

  test('clean upload preserves immediate workflow; malware upload returns 422 and creates no Document', async () => {
    clamav.isReady.mockResolvedValue(true);
    clamav.scanFile.mockResolvedValueOnce({ status: 'clean' });

    const cleanRes = await uploadPdf(3, '33333333-3333-4333-8333-333333333333');
    expect(cleanRes.status).toBe(201);
    expect(state.documents[0].scanStatus).toBe('clean');
    expect(sendMedicalReportToBitrix).toHaveBeenCalledTimes(1);

    clamav.scanFile.mockResolvedValueOnce({ status: 'infected', signature: 'Eicar-Test-Signature' });
    const infectedRes = await uploadPdf(3, '44444444-4444-4444-8444-444444444444');
    expect(infectedRes.status).toBe(422);
    expect(infectedRes.body.code).toBe('file_infected');
    expect(state.documents).toHaveLength(1);
  });

  test('upload idempotency replays existing deferred Document on matching clientUploadId', async () => {
    clamav.isReady.mockResolvedValue(false);
    const first = await uploadPdf(1, '55555555-5555-4555-8555-555555555555');
    expect(first.status).toBe(201);

    const replay = await uploadPdf(1, '55555555-5555-4555-8555-555555555555');
    expect(replay.status).toBe(200);
    expect(replay.body.document.id).toBe(first.body.document.id);
    expect(state.documents).toHaveLength(1);
  });

  test('retry sweep handles ClamAV outage without using attempts, concurrent claims, clean recovery + HHC approval, late infection, and exhaustion', async () => {
    clamav.isReady.mockResolvedValue(false);
    await uploadPdf(2, '66666666-6666-4666-8666-666666666666');
    const doc = state.documents[0];

    // Outage: no attempt consumed
    const outageSweep = await sweepPendingCaseDocuments();
    expect(outageSweep.scannerUnavailable).toBe(true);
    expect(doc.scanAttempts).toBe(0);

    // Concurrent claim: only one winner
    const c1 = await claimCaseDocumentScan(prisma, doc.id);
    const c2 = await claimCaseDocumentScan(prisma, doc.id);
    expect(c1.claimed).toBe(true);
    expect(c2.claimed).toBe(false);

    // Reset to error and run clean sweep -> HHC approval + Deal outbox
    doc.scanStatus = 'error';
    doc.scanNextAttemptAt = new Date(Date.now() - 1000);
    clamav.isReady.mockResolvedValue(true);
    clamav.scanStream.mockResolvedValue({ status: 'clean' });
    const cleanSweep = await sweepPendingCaseDocuments({ streamScanner: clamav.scanStream });
    expect(cleanSweep.scanned).toBe(1);
    expect(doc.scanStatus).toBe('clean');
    expect(state.requests[1].homecareApprovedAt).toBeTruthy();
    expect(state.outbox).toHaveLength(1);

    // Clean document is now downloadable by patient
    const dl = await request(app).get(`/documents/${doc.id}/file`).set('Authorization', `Bearer ${PATIENT_TOKEN}`);
    expect(dl.status).toBe(200);
  });

  test('retry exhaustion marks failed and exposes scanFailed in Admin Portal; corporate remains blocked on unscanned', async () => {
    storedObjects.set('case-documents/2026/12/abcd.pdf', PDF_BYTES);
    state.documents.push({
      id: 901,
      caseId: 1,
      type: 'Medical Report',
      name: 'exhausted.pdf',
      fileUrl: 'case-documents/2026/12/abcd.pdf',
      fileSizeBytes: PDF_BYTES.length,
      sha256: PDF_SHA,
      scanStatus: 'error',
      scanAttempts: 9,
      scanNextAttemptAt: new Date(Date.now() - 1000),
    });

    const corpBlocked = await request(app).get('/documents/901/file').set('Authorization', `Bearer ${CORPORATE_TOKEN}`);
    expect(corpBlocked.status).toBe(409);

    clamav.isReady.mockResolvedValue(true);
    const sweep = await sweepPendingCaseDocuments({ streamScanner: async () => ({ status: 'error', detail: 'timeout' }) });
    expect(sweep.failed).toBe(1);
    expect(state.documents[0].scanStatus).toBe('failed');

    state.cases[0].corporateId = null;
    const adminCase = await request(app).get('/admin/cases/1').set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(adminCase.status).toBe(200);
    expect(adminCase.body.case.documents[0].scanFailed).toBe(true);
    expect(adminCase.body.case.documents[0].downloadable).toBe(false);
  });

  test('Home Healthcare approval failure rolls back the clean-status transaction', async () => {
    clamav.isReady.mockResolvedValue(false);
    await uploadPdf(2, '77777777-7777-4777-8777-777777777777');
    const docId = state.documents[0].id;
    state.documents[0].scanNextAttemptAt = new Date(Date.now() - 1000);

    const origOutboxCreate = prisma.integrationOutbox.create;
    prisma.integrationOutbox.create = async () => { throw new Error('db outbox failure'); };
    clamav.isReady.mockResolvedValue(true);
    try {
      await expect(
        sweepPendingCaseDocuments({ streamScanner: async () => ({ status: 'clean' }) }),
      ).rejects.toThrow('db outbox failure');
    } finally {
      prisma.integrationOutbox.create = origOutboxCreate;
    }

    const doc = state.documents.find((d) => d.id === docId);
    expect(doc.scanStatus).not.toBe('clean');
    expect(state.requests[1].homecareApprovedAt).toBeNull();
    expect(state.outbox).toHaveLength(0);
  });

  test('quarantine movement failure writes durable audit log and preserves infected download blocking even if audit fails', async () => {
    const quarantine = require('../../src/storage/quarantine');
    storage.setStorageForTests(makeTestStorage('s3'));
    quarantine.setQuarantineForTests({ upload: async () => { throw new Error('s3 quarantine down'); } });

    try {
      storedObjects.set('case-documents/2026/12/inf1.pdf', PDF_BYTES);
      state.documents.push({
        id: 950,
        caseId: 1,
        type: 'Medical Report',
        name: 'late-infected.pdf',
        fileUrl: 'case-documents/2026/12/inf1.pdf',
        fileSizeBytes: PDF_BYTES.length,
        sha256: PDF_SHA,
        scanStatus: 'error',
        scanAttempts: 0,
        scanNextAttemptAt: new Date(Date.now() - 1000),
      });

      clamav.isReady.mockResolvedValue(true);
      await sweepPendingCaseDocuments({ streamScanner: async () => ({ status: 'infected', signature: 'Eicar-Test' }) });

      const failedAudit = state.audit.find((a) => a.action === 'case_document_quarantine_failed');
      expect(failedAudit).toBeDefined();
      expect(failedAudit).toMatchObject({
        caseId: 1,
        entityType: 'document',
        entityId: '950',
        actorType: 'system',
        source: 'scan_worker',
        reasonCode: 'quarantine_failed',
        afterData: { sourceCaseDocumentId: 950, status: 'infected' },
      });

      // Even if auditLog.create throws, infected status and download blocking remain intact
      storedObjects.set('case-documents/2026/12/inf2.pdf', PDF_BYTES);
      state.documents.push({
        id: 951,
        caseId: 1,
        type: 'Medical Report',
        name: 'late-infected-2.pdf',
        fileUrl: 'case-documents/2026/12/inf2.pdf',
        fileSizeBytes: PDF_BYTES.length,
        sha256: PDF_SHA,
        scanStatus: 'error',
        scanAttempts: 0,
        scanNextAttemptAt: new Date(Date.now() - 1000),
      });
      const origAuditCreate = prisma.auditLog.create;
      prisma.auditLog.create = async ({ data }) => {
        if (data.action === 'case_document_quarantine_failed') throw new Error('audit db down');
        state.audit.push(data);
        return data;
      };
      try {
        await sweepPendingCaseDocuments({ streamScanner: async () => ({ status: 'infected', signature: 'Eicar-Test' }) });
      } finally {
        prisma.auditLog.create = origAuditCreate;
      }

      const doc2 = state.documents.find((d) => d.id === 951);
      expect(doc2.scanStatus).toBe('infected');
      const dlPatient = await request(app).get('/documents/951/file').set('Authorization', `Bearer ${PATIENT_TOKEN}`);
      expect(dlPatient.status).toBe(409);
      state.cases[0].corporateId = null;
      const dlAdmin = await request(app).get('/admin/cases/1/documents/951/file').set('Authorization', `Bearer ${ADMIN_TOKEN}`);
      expect(dlAdmin.status).toBe(409);
    } finally {
      quarantine.setQuarantineForTests(null);
      storage.setStorageForTests(makeTestStorage('local'));
    }
  });
});
