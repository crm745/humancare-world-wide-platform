/* global describe, test, expect, jest, beforeAll, beforeEach, afterAll */
// GET /admin/cases/:id and GET /admin/cases/:id/documents/:docId/file for Commercial Stretcher / Wheelchair Cases, through the REAL application over HTTP:
// who may call, which Cases and documents qualify, what is verified and audited before a byte is sent, and that everything else answers as before.
// Prisma and the storage adapter are in-memory stand-ins; no database, bucket or network.
jest.mock('../../src/db/prisma', () => {
  const state = { cases: [], requests: [], documents: [], requestDocuments: [], audit: [], auditFails: false };
  const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : { ...row });
  const admins = [{ id: 7, status: 'active', role: 'admin' }, { id: 8, status: 'active', role: 'superadmin' }, { id: 9, status: 'disabled', role: 'admin' }];
  const prisma = {
    __state: state,
    adminUser: { findUnique: async ({ where }) => admins.find((a) => a.id === where.id) || null },
    adminPasskey: { count: async () => 0 },
    case: {
      findUnique: async ({ where, include, select }) => {
        const row = state.cases.find((c) => (where.id !== undefined ? c.id === where.id : c.referenceNumber === where.referenceNumber));
        if (!row) return null;
        const request = state.requests.find((r) => r.id === row.serviceRequestId) || null;
        if (select) return { ...pick(row, select), serviceRequest: request && pick(request, select.serviceRequest.select) };
        return {
          ...row,
          stageEvents: [],
          documents: state.documents.filter((d) => d.caseId === row.id).map((d) => pick(d, include.documents.select)),
          serviceRequest: request && pick(request, include.serviceRequest.select),
        };
      },
    },
    serviceRequest: {
      findUnique: async ({ where, select }) => { const r = state.requests.find((x) => x.id === where.id); return r ? pick(r, select) : null; },
      // The request review lookup: only a request that is in the workflow.
      findFirst: async ({ where }) => state.requests.find((r) => r.id === where.id && !(where.reviewStatus && r.reviewStatus == null)) || null,
    },
    document: {
      findMany: async ({ where, select }) => state.documents.filter((d) => d.caseId === where.caseId).map((d) => pick(d, select)),
      findFirst: async ({ where }) => state.documents.find((d) => d.id === where.id && d.caseId === where.caseId) || null,
    },
    requestDocument: { findUnique: async ({ where }) => state.requestDocuments.find((d) => d.storageKey === where.storageKey) || null },
    auditLog: { create: async ({ data }) => { if (state.auditFails) throw new Error('audit unavailable'); state.audit.push(data); return data; } },
  };
  return { prisma };
});
jest.mock('../../src/middleware/upload.middleware', () => {
  const pass = () => (_req, _res, next) => next();
  return { UPLOAD_DIR: require('os').tmpdir(), upload: { single: pass, array: pass, fields: pass, any: pass, none: pass }, uploadPatient: { single: pass, array: pass, fields: pass, any: pass, none: pass } };
});
jest.mock('../../src/integrations/clamav/clamav', () => ({}));

const crypto = require('crypto');
const { Readable } = require('stream');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const storage = require('../../src/storage');
const { prisma } = require('../../src/db/prisma');
const { app } = require('../../src/app');

const SECRET = 'fake-case-document-jwt-secret-0123456';
const token = (payload, options = { expiresIn: '5m' }) => jwt.sign(payload, SECRET, options);
const ADMIN = token({ sub: 7, role: 'admin' });
const SUPERADMIN = token({ sub: 8, role: 'admin' });

const state = prisma.__state;
const files = new Map();
const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const keyOf = (n) => `case-documents/2026/11/${String(n).padStart(32, '0')}.pdf`;
const BYTES = Buffer.from('%PDF-1.4 synthetic medical report');

// Case ids: 1 Stretcher, 2 Wheelchair, 3 Private Charter, 4 Corporate, 5 legacy commercialair, 6 another Stretcher, 7 a Stretcher held by a corporate.
const SERVICES = { 1: 'commercialair_stretcher', 2: 'commercialair_wheelchair', 3: 'privatecharter', 5: 'commercialair', 6: 'commercialair_stretcher', 7: 'commercialair_stretcher' };
const CASE_IDS = [1, 2, 3, 4, 5, 6, 7];
const DOC = (caseId) => caseId * 10; // the one document of a Case

function seed() {
  files.clear();
  state.audit = [];
  state.auditFails = false;
  state.requestDocuments = [];
  state.cases = CASE_IDS.map((id) => ({
    id, serviceRequestId: id === 4 ? null : 100 + id, corporateId: id === 4 || id === 7 ? 2 : null, referenceNumber: `REQ-${1000 + id}`, status: 'submitted', patientName: 'E2E-TEST patient',
  }));
  state.requests = CASE_IDS.filter((id) => id !== 4).map((id) => ({
    id: 100 + id, userId: 9, referenceNumber: `REQ-${1000 + id}`, serviceKey: SERVICES[id], equipOxygen: id === 1 ? true : null, equipOxygenLpm: id === 1 ? 2.5 : null,
    reviewStatus: id === 3 ? 'approved' : null,
  }));
  state.documents = CASE_IDS.map((id) => {
    files.set(keyOf(id), BYTES);
    return {
      id: DOC(id), caseId: id, type: 'Medical Report', name: `report-${id}.pdf`, fileUrl: keyOf(id), fileSizeBytes: BYTES.length, uploadedAt: new Date('2026-11-27T10:00:00Z'),
      sha256: sha(BYTES), scanStatus: 'clean',
    };
  });
}

let savedEnv; let spies;
beforeAll(() => {
  savedEnv = { ...process.env };
  Object.assign(process.env, { JWT_ACCESS_SECRET: SECRET, NODE_ENV: 'test' });
  delete process.env.ADMIN_PASSKEY_ENFORCEMENT;
  spies = ['log', 'info', 'warn', 'error'].map((n) => jest.spyOn(console, n).mockImplementation(() => undefined));
  storage.setStorageForTests({
    provider: 'local',
    async download(key) {
      if (!files.has(key)) throw new storage.StorageError('not_found', 'The stored file is missing.');
      const bytes = files.get(key);
      return { stream: Readable.from([bytes]), size: bytes.length };
    },
  });
});
afterAll(() => {
  storage.setStorageForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  spies.forEach((s) => s.mockRestore());
});
beforeEach(seed);

const get = (url, auth = ADMIN) => { const r = request(app).get(url); return auth ? r.set('Authorization', `Bearer ${auth}`) : r; };
const binary = (res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); };
const download = (caseId, docId = DOC(caseId), auth = ADMIN) => get(`/admin/cases/${caseId}/documents/${docId}/file`, auth);
const refused = async (res, status, code) => {
  expect(res.status).toBe(status);
  if (code) expect(res.body.code).toBe(code);
  expect(res.headers['content-disposition']).toBeUndefined();
  expect(JSON.stringify(res.body)).not.toMatch(/case-documents|uploads/);
  expect(state.audit).toEqual([]);
};

describe('downloading a Commercial medical report', () => {
  test.each([[1, 'Stretcher'], [2, 'Wheelchair']])('Case %i (%s): the verified file, as an attachment that is never cached or sniffed, and audited', async (caseId) => {
    const res = await download(caseId).buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(res.body.equals(BYTES)).toBe(true);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="report-${caseId}.pdf"`);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(state.audit).toHaveLength(1);
    expect(state.audit[0]).toMatchObject({
      caseId, entityType: 'case_document', entityId: String(DOC(caseId)), action: 'case_document.downloaded', actorType: 'admin', actorId: '7', actorRole: 'admin', source: 'admin_portal',
      afterData: { caseId, sourceCaseDocumentId: DOC(caseId) },
    });
    expect(JSON.stringify(state.audit[0])).not.toMatch(/case-documents|report-/);
  });

  test('by the Case reference too, and the audit names the Superadmin who downloaded', async () => {
    const res = await get(`/admin/cases/REQ-1001/documents/${DOC(1)}/file`, SUPERADMIN);
    expect(res.status).toBe(200);
    expect(state.audit[0]).toMatchObject({ actorId: '8', actorRole: 'superadmin' });
  });

  test('no file is sent when the audit entry cannot be written', async () => {
    state.auditFails = true;
    const res = await download(1);
    expect(res.status).toBe(500);
    expect(res.headers['content-disposition']).toBeUndefined();
    expect(JSON.stringify(res.body)).toBe('{"error":"Internal server error"}');
  });
});

describe('who may call', () => {
  const refusedTokens = [
    ['no token', null, 401], ['a patient', token({ sub: 9, role: 'patient' }), 401], ['a corporate user', token({ sub: 3, role: 'corporate', corporateId: 2 }), 401],
    ['a disabled Admin', token({ sub: 9, role: 'admin' }), 401], ['an expired Admin token', token({ sub: 7, role: 'admin' }, { expiresIn: -10 }), 401],
    ['a token signed with another secret', jwt.sign({ sub: 7, role: 'admin' }, 'another-secret-another-secret-12345'), 401],
  ];
  test.each(refusedTokens)('%s is refused on both routes', async (_who, auth, status) => {
    await refused(await download(1, DOC(1), auth), status);
    const view = await get('/admin/cases/1', auth);
    expect(view.status).toBe(status);
    expect(view.body.case).toBeUndefined();
  });
});

describe('which Case and document', () => {
  test('a document of another Case is not found, whichever Case is named', async () => {
    await refused(await download(1, DOC(6)), 404);
    await refused(await download(1, DOC(3)), 404);
    await refused(await download(6, DOC(1)), 404);
  });

  test.each([['unknown Case', 99, 10], ['unknown document', 1, 999], ['document id that is not a number', 1, 'abc'], ['zero document id', 1, 0]])('%s: 404', async (_what, caseId, docId) => {
    await refused(await download(caseId, docId), 404);
  });

  test.each([[3, 'Private Charter'], [4, 'Corporate'], [5, 'legacy commercialair'], [7, 'Commercial held by a corporate']])('Case %i (%s) cannot use this route', async (caseId) => {
    await refused(await download(caseId), 404);
  });
});

describe('what is verified', () => {
  const doc = () => state.documents.find((d) => d.id === DOC(1));
  test.each(['infected', 'pending', 'error', 'failed', null])('scan status %p: refused', async (scanStatus) => {
    doc().scanStatus = scanStatus;
    await refused(await download(1), 409, 'document_not_clean');
  });

  test('no recorded checksum: refused', async () => {
    doc().sha256 = null;
    await refused(await download(1), 409, 'checksum_missing');
  });

  test('a missing file: 404', async () => {
    files.delete(keyOf(1));
    await refused(await download(1), 404, 'file_missing');
  });

  test.each([['other bytes of the same length', Buffer.from(BYTES).fill('x', 10, 14)], ['a longer file', Buffer.concat([BYTES, Buffer.from('more')])]])('%s: refused', async (_what, bytes) => {
    files.set(keyOf(1), bytes);
    await refused(await download(1), 409, 'file_changed');
  });

  test('a file that belongs to a request review upload is refused, also under the older "/uploads/" reference', async () => {
    state.requestDocuments = [{ id: 1, storageKey: keyOf(1), caseDocumentId: DOC(1), scanStatus: 'clean', reviewStatus: 'approved' }];
    await refused(await download(1), 409, 'not_verified');
    doc().fileUrl = `/uploads/${keyOf(1)}`;
    await refused(await download(1), 409, 'not_verified');
  });
});

describe('GET /admin/cases/:id', () => {
  const view = async (id) => { const res = await get(`/admin/cases/${id}`); expect(res.status).toBe(200); return { res, c: res.body.case }; };

  test('Commercial: the source fields and a downloadable flag, never a stored path or checksum', async () => {
    const { res, c } = await view(1);
    expect(c.commercialSource).toEqual({ serviceKey: 'commercialair_stretcher', equipOxygen: true, equipOxygenLpm: 2.5 });
    expect(c.documents).toEqual([expect.objectContaining({ id: DOC(1), name: 'report-1.pdf', downloadable: true })]);
    expect(Object.keys(c.documents[0]).sort()).toEqual(['caseId', 'downloadable', 'fileSizeBytes', 'id', 'name', 'type', 'uploadedAt']);
    expect(res.text).not.toMatch(/case-documents|fileUrl|sha256|storageKey|scanStatus/);
    expect((await view(2)).c.commercialSource).toEqual({ serviceKey: 'commercialair_wheelchair', equipOxygen: null, equipOxygenLpm: null });
  });

  test('a document that would be refused is not offered', async () => {
    state.documents.find((d) => d.id === DOC(1)).scanStatus = 'infected';
    expect((await view(1)).c.documents[0].downloadable).toBe(false);
    state.requestDocuments = [{ id: 1, storageKey: keyOf(2) }];
    expect((await view(2)).c.documents[0].downloadable).toBe(false);
  });

  test.each([[3, 'Private Charter'], [4, 'Corporate'], [5, 'legacy commercialair'], [7, 'Commercial held by a corporate']])('Case %i (%s) is answered exactly as before', async (caseId) => {
    const { res, c } = await view(caseId);
    expect(c.commercialSource).toBeUndefined();
    expect(Object.keys(c.documents[0]).sort()).toEqual(['caseId', 'fileSizeBytes', 'id', 'name', 'type', 'uploadedAt']);
    expect(res.text).not.toMatch(/case-documents|downloadable/);
  });
});

describe('the request review API is unchanged', () => {
  test('a Commercial request (no review status) is still not found there', async () => {
    const res = await get('/admin/requests/101');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Request not found');
  });
});
