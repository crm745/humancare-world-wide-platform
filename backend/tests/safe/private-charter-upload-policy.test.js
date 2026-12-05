/* global describe, test, expect, beforeEach, beforeAll, jest */
// Private Charter medical reports: PDF and JPEG ONLY, enforced by the server (upload policy 'patient_pdf_jpeg'), tested through the REAL upload controller (direct API calls, not the app's picker).
// Same harness as document-upload-idempotency.test.js: a fake database, ClamAV and Bitrix counted and never contacted, real files in a temporary uploads folder. Every other service keeps the
// 'patient' policy (PDF, JPEG, PNG, WEBP). No database, no network: run with jest.safe.config.js.
const fs = require('fs');
const path = require('path');

// The uploads folder (and its quarantine folder) is a temporary one: nothing here touches the real backend/uploads.
jest.mock('../../src/middleware/upload.middleware', () => {
  const nodeFs = require('fs');
  const nodeOs = require('os');
  const nodePath = require('path');
  return { upload: {}, UPLOAD_DIR: nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'hc-uploads-')) };
});

jest.mock('../../src/db/prisma', () => {
  const state = { requests: [], docs: [], reqDocs: [], events: [], users: [{ id: 7, fullName: 'Asha', email: 'a@example.invalid' }], nextDoc: 1, nextReqDoc: 1, locks: new Map(), delay: true };
  const tick = () => (state.delay ? new Promise((resolve) => setImmediate(resolve)) : Promise.resolve());
  const uniqueError = (target) => Object.assign(new Error(`Unique constraint failed on ${target}`), { code: 'P2002', meta: { target } });
  const match = (row, where) => Object.entries(where || {}).every(([k, v]) => (v && typeof v === 'object' && !(v instanceof Date) ? true : row[k] === v));
  const tables = {
    serviceRequest: {
      async findFirst({ where }) {
        const row = state.requests.find((r) => r.id === where.id && r.userId === where.userId);
        if (!row) return null;
        return { ...row, case: row.case ? { ...row.case, stageEvents: [], documents: state.docs.filter((d) => d.caseId === row.case.id) } : null, requestDocuments: state.reqDocs.filter((d) => d.serviceRequestId === row.id) };
      },
      async findUnique({ where }) { const row = state.requests.find((r) => r.id === where.id); return row ? { ...row } : null; },
      async update({ where, data }) { const row = state.requests.find((r) => r.id === where.id); Object.assign(row, data); return { ...row }; },
    },
    document: {
      async findFirst({ where }) { await tick(); const row = state.docs.find((d) => match(d, where)); return row ? { ...row } : null; },
      async count({ where }) { return state.docs.filter((d) => match(d, where)).length; },
      async findMany({ where }) { return state.docs.filter((d) => match(d, where)).map((d) => ({ ...d })); },
      async create({ data }) {
        await tick();
        if (data.clientUploadId && state.docs.some((d) => d.caseId === data.caseId && d.clientUploadId === data.clientUploadId)) throw uniqueError('uq_documents_case_client_upload');
        const row = { id: state.nextDoc++, uploadedAt: new Date('2026-11-20T10:00:00Z'), clientUploadId: null, ...data };
        state.docs.push(row);
        return { ...row };
      },
    },
    requestDocument: {
      async findFirst({ where }) { await tick(); const row = state.reqDocs.find((d) => match(d, where)); return row ? { ...row } : null; },
      async findMany({ where }) { return state.reqDocs.filter((d) => match(d, where)).map((d) => ({ ...d })); },
      async create({ data }) {
        await tick();
        if (data.clientUploadId && state.reqDocs.some((d) => d.serviceRequestId === data.serviceRequestId && d.clientUploadId === data.clientUploadId)) throw uniqueError('uq_request_documents_request_client_upload');
        const row = { id: state.nextReqDoc++, uploadedAt: new Date('2026-11-20T10:00:00Z'), scanStatus: 'pending', reviewStatus: 'pending', replacesId: null, supersededAt: null, clientUploadId: null, ...data };
        state.reqDocs.push(row);
        return { ...row };
      },
      async update({ where, data }) { const row = state.reqDocs.find((d) => d.id === where.id); Object.assign(row, data); return { ...row }; },
    },
    requestEvent: { async create({ data }) { state.events.push(data); return data; } },
    user: { async findUnique({ where }) { return state.users.find((u) => u.id === where.id) || null; } },
  };
  const prisma = { ...tables, __state: state };
  // A transaction takes the request's row lock when it runs the lock query and keeps it until it ends (InnoDB's SELECT ... FOR UPDATE).
  prisma.$transaction = async (callback) => {
    let release = () => {};
    let lockedId = null;
    const tx = {
      ...tables,
      async $queryRaw(_strings, id) {
        lockedId = id;
        while (state.locks.has(id)) await state.locks.get(id);
        state.locks.set(id, new Promise((resolve) => { release = () => { state.locks.delete(id); resolve(); }; }));
        return [{ id }];
      },
    };
    try { return await callback(tx); } finally { if (lockedId !== null) release(); }
  };
  return { prisma };
});

const mockScan = jest.fn();
jest.mock('../../src/modules/request-review/request-review.service', () => {
  const actual = jest.requireActual('../../src/modules/request-review/request-review.service');
  return { ...actual, scanRequestDocument: (...args) => mockScan(...args) };
});
const mockClam = jest.fn();
jest.mock('../../src/integrations/clamav/clamav', () => ({ scanFile: (...args) => mockClam(...args), ping: async () => true, ENGINE: 'clamav', settings: () => ({}) }));
const mockCase = { id: 20, corporateId: 5, bitrixLeadId: 777 };
jest.mock('../../src/modules/cases/cases.service', () => ({ ...jest.requireActual('../../src/modules/cases/cases.service'), getCaseById: async () => ({ ...mockCase }) }));
const mockBitrix = jest.fn(async () => ({}));
jest.mock('../../src/modules/bitrix/bitrix.service', () => ({ sendMedicalReportToBitrix: (...args) => mockBitrix(...args) }));

const { prisma } = require('../../src/db/prisma');
const { uploadRequestDocument } = require('../../src/modules/requests/requests.controller');
const { uploadCaseDocument } = require('../../src/modules/cases/cases.controller');
const { resolveAdminDownload } = require('../../src/modules/request-review/request-review.service');
const { UPLOAD_DIR, } = require('../../src/middleware/upload.middleware');
const { toPatientRequest } = require('../../src/modules/requests/request-response');
const { parseClientUploadId } = require('../../src/modules/requests/client-upload-id');

const state = prisma.__state;
const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_C = '33333333-3333-4333-8333-333333333333';
const dir = UPLOAD_DIR; // the (temporary) uploads folder: the original path hashes the stored file from here, as in production
let fileCounter = 0;
const tmpFiles = [];

// A structurally valid PDF (tests/safe/document-fixtures.js): the storage service's checks (type, structure) run on the real bytes, as in production.
const fx = require('./document-fixtures');
let PDF;
// Distinct, byte-stable, valid PDFs (same length, different bytes): A and B for "same name and size, different content", C and D for other documents.
const PDFS = {};
beforeAll(async () => {
  PDF = await fx.validPdf();
  const { PDFDocument } = require('pdf-lib');
  for (const [key, width] of [['A', 201], ['B', 202], ['C', 203], ['D', 204]]) {
    const doc = await PDFDocument.create();
    doc.addPage([width, 200]);
    PDFS[key] = Buffer.from(await doc.save());
  }
});

function makeFile(name = 'report.pdf', body = PDF, mimetype = 'application/pdf') {
  fileCounter += 1;
  const filename = `${Date.now()}-${fileCounter}-${name}`;
  const full = path.join(dir, filename);
  fs.writeFileSync(full, body);
  tmpFiles.push(full);
  return { path: full, originalname: name, filename, mimetype, size: Buffer.byteLength(body) };
}
async function upload({ userId = 7, requestId = 1, file = makeFile(), clientUploadId, extra = {} } = {}) {
  const out = { file };
  const res = { status(code) { out.status = code; return this; }, json(payload) { out.body = payload; return this; } };
  const body = { ...(clientUploadId !== undefined ? { clientUploadId } : {}), ...extra };
  await uploadRequestDocument({ file, user: { id: userId }, params: { id: requestId }, body }, res, (err) => { out.err = err; });
  return out;
}
const exists = (file) => fs.existsSync(file.path); // the TEMPORARY file multer wrote: always removed once the upload is handled (stored, refused or failed)
// The objects the storage service holds under the uploads folder (request-documents/ and case-documents/), as absolute paths.
function storedObjects(root = dir) {
  return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'quarantine')
    .flatMap((e) => { const sub = path.join(root, e.name); const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((x) => (x.isDirectory() ? walk(path.join(d, x.name)) : [path.join(d, x.name)])); return walk(sub); });
}
const objectOf = (row) => path.join(dir, row.storageKey || row.fileUrl);
const GENERATED = /^(case|request)-documents\/\d{4}\/\d{2}\/[a-f0-9]{32}\.pdf$/;
// A refusal reaches the client either as a direct answer (the original flow) or through next(err) (the review workflow's HTTP errors): both carry a status and a code.
const statusOf = (out) => (out.status !== undefined ? out.status : out.err && out.err.statusCode);
const codeOf = (out) => (out.body && out.body.code) || (out.err && (out.err.publicCode || out.err.code));

beforeEach(() => {
  state.requests.length = 0; state.docs.length = 0; state.reqDocs.length = 0; state.events.length = 0; state.locks.clear();
  state.nextDoc = 1; state.nextReqDoc = 1;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
  mockScan.mockReset();
  mockScan.mockImplementation(async (id) => { const row = state.reqDocs.find((d) => d.id === id); row.scanStatus = 'clean'; return { ...row }; });
  mockBitrix.mockClear();
  mockClam.mockReset();
  mockClam.mockImplementation(async () => ({ status: 'clean' }));
  // request 1: the review workflow (no Case yet); request 2: the original flow, a Case and a Bitrix lead; request 3: Mortal Remains; request 4: owned by another patient
  state.requests.push(
    { id: 1, userId: 7, serviceKey: 'privatecharter', serviceType: 'Private Charter Air Ambulance Service', reviewStatus: 'awaiting_documents', case: null, bitrixLeadId: null, submittedAt: null },
    { id: 2, userId: 7, serviceKey: 'ground', serviceType: 'Ground Ambulance', reviewStatus: null, case: { id: 20 }, bitrixLeadId: 555, patientName: 'Asha', patientContact: '+91 98765 43210' },
    // an older Private Charter request on the original (Case) path: the same policy applies there
    { id: 5, userId: 7, serviceKey: 'privatecharter', serviceType: 'Private Charter Air Ambulance Service', reviewStatus: null, case: { id: 50 }, bitrixLeadId: null, patientName: 'Asha', patientContact: '+91 98765 43210' },
  );
});
afterAll(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ } });


const PNG = fx.validPng();
const JPG = fx.validJpeg();
const WEBP = fx.validWebp();
const DOC = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600, 0)]);
const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(600, 0)]);
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

// Nothing was stored, nothing scanned, nothing created, and the temporary file is gone.
function expectRefused(out, requestRows = state.reqDocs, docRows = state.docs) {
  expect(statusOf(out)).toBe(400);
  expect(requestRows).toHaveLength(0);
  expect(docRows).toHaveLength(0);
  expect(exists(out.file)).toBe(false);
  expect(storedObjects()).toHaveLength(0);
  expect(mockScan).not.toHaveBeenCalled(); // no review-workflow scan
  expect(mockClam).not.toHaveBeenCalled(); // ClamAV never contacted
}

describe('Private Charter (review workflow): PDF and JPEG only', () => {
  test('a valid PDF is accepted', async () => {
    const out = await upload({ file: makeFile('report.pdf', PDF, 'application/pdf') });
    expect(out.err).toBeUndefined();
    expect(out.status).toBe(201);
    expect(state.reqDocs).toHaveLength(1);
    expect(mockScan).toHaveBeenCalledTimes(1); // the virus scan still runs
  });
  test.each([['photo.jpg'], ['photo.jpeg'], ['PHOTO.JPG'], ['Photo.JPEG']])('a valid JPEG named %s is accepted', async (name) => {
    const out = await upload({ file: makeFile(name, JPG, 'image/jpeg') });
    expect(out.err).toBeUndefined();
    expect(out.status).toBe(201);
    expect(state.reqDocs).toHaveLength(1);
  });
  test('an uppercase PDF name is accepted', async () => {
    expect((await upload({ file: makeFile('REPORT.PDF', PDF, 'application/pdf') })).status).toBe(201);
  });

  test.each([
    ['PNG', 'scan.png', PNG, 'image/png'],
    ['WEBP', 'scan.webp', WEBP, 'image/webp'],
    ['DOC', 'letter.doc', DOC, 'application/msword'],
    ['DOCX', 'letter.docx', DOCX, DOCX_MIME],
    ['an unknown type', 'notes.txt', Buffer.from('plain text that is not a document at all'), 'text/plain'],
  ])('%s is refused', async (_label, name, body, mime) => {
    expectRefused(await upload({ file: makeFile(name, body, mime) }));
  });

  test('a PNG or WEBP that says so is refused for its type (not allowed here), with a clear code', async () => {
    const png = await upload({ file: makeFile('scan.png', PNG, 'image/png') });
    expect(codeOf(png)).toBe('file_type_not_allowed');
    const webp = await upload({ file: makeFile('scan.webp', WEBP, 'image/webp') });
    expect(codeOf(webp)).toBe('file_type_not_allowed');
  });

  test.each([
    ['PNG renamed to .pdf', 'scan.pdf', PNG, 'application/pdf'],
    ['PNG renamed to .jpg', 'scan.jpg', PNG, 'image/jpeg'],
    ['WEBP renamed to .jpeg', 'photo.jpeg', WEBP, 'image/jpeg'],
    ['WEBP renamed to .pdf', 'photo.pdf', WEBP, 'application/pdf'],
    ['DOCX renamed to .pdf', 'letter.pdf', DOCX, 'application/pdf'],
    ['DOC renamed to .jpg', 'letter.jpg', DOC, 'image/jpeg'],
  ])('%s is refused', async (_label, name, body, mime) => {
    expectRefused(await upload({ file: makeFile(name, body, mime) }));
  });

  test.each([
    ['a PDF that declares image/jpeg', 'report.pdf', PDF, 'image/jpeg'],
    ['a JPEG that declares application/pdf', 'photo.jpg', JPG, 'application/pdf'],
    ['a PDF that declares image/png', 'report.pdf', PDF, 'image/png'],
    ['a JPEG that declares image/png', 'photo.jpg', JPG, 'image/png'],
    ['a PDF named .jpg', 'report.jpg', PDF, 'application/pdf'],
    ['a JPEG named .pdf', 'photo.pdf', JPG, 'image/jpeg'],
    ['a PDF named .png', 'report.png', PDF, 'application/pdf'],
    ['a PDF with no extension', 'report', PDF, 'application/pdf'],
  ])('%s is refused', async (_label, name, body, mime) => {
    expectRefused(await upload({ file: makeFile(name, body, mime) }));
  });

  test('the 10 MB limit still applies', async () => {
    const big = Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024 + 1 - PDF.length, 0x20)]);
    const out = await upload({ file: makeFile('big.pdf', big, 'application/pdf') });
    expect(statusOf(out)).toBeGreaterThanOrEqual(400);
    expect(state.reqDocs).toHaveLength(0);
  });

  test('a refused file never moves the request out of "awaiting documents"', async () => {
    await upload({ file: makeFile('scan.png', PNG, 'image/png') });
    expect(state.requests.find((r) => r.id === 1).reviewStatus).toBe('awaiting_documents');
    await upload({ file: makeFile('report.pdf', PDF, 'application/pdf') });
    expect(state.requests.find((r) => r.id === 1).reviewStatus).toBe('in_review');
  });
});

describe('an older Private Charter request on the original (Case) path: the same policy', () => {
  test('PDF and JPEG are accepted', async () => {
    expect((await upload({ requestId: 5, file: makeFile('report.pdf', PDF, 'application/pdf') })).status).toBe(201);
    expect((await upload({ requestId: 5, file: makeFile('photo.jpg', JPG, 'image/jpeg') })).status).toBe(201);
    expect(state.docs).toHaveLength(2);
  });
  test.each([['scan.png', PNG, 'image/png'], ['scan.webp', WEBP, 'image/webp'], ['letter.docx', DOCX, DOCX_MIME], ['scan.pdf', PNG, 'application/pdf']])('%s is refused before it is scanned or stored', async (name, body, mime) => {
    const out = await upload({ requestId: 5, file: makeFile(name, body, mime) });
    expectRefused(out);
    expect(mockClam).not.toHaveBeenCalled();
  });
});

describe('every other service keeps the existing patient policy', () => {
  test('Ground Ambulance (original path) still takes PDF, JPEG, PNG and WEBP', async () => {
    for (const [name, body, mime] of [['a.pdf', PDF, 'application/pdf'], ['a.jpg', JPG, 'image/jpeg'], ['a.png', PNG, 'image/png'], ['a.webp', WEBP, 'image/webp']]) {
      const out = await upload({ requestId: 2, file: makeFile(name, body, mime) });
      expect({ name, status: out.status, err: out.err && out.err.publicCode }).toEqual({ name, status: 201, err: undefined });
    }
    expect(state.docs).toHaveLength(4);
  });
  test('Ground Ambulance still refuses DOC and DOCX (as before)', async () => {
    expect(statusOf(await upload({ requestId: 2, file: makeFile('a.doc', DOC, 'application/msword') }))).toBe(400);
    expect(statusOf(await upload({ requestId: 2, file: makeFile('a.docx', DOCX, DOCX_MIME) }))).toBe(400);
    expect(state.docs).toHaveLength(0);
  });
});

describe('the policy itself', () => {
  const { patientUploadPolicy } = require('../../src/modules/requests/upload-policy');
  const ingest = require('../../src/storage/ingest');
  test('only Private Charter gets patient_pdf_jpeg; everything else (and no request at all) keeps patient', () => {
    expect(patientUploadPolicy({ serviceKey: 'privatecharter' })).toBe('patient_pdf_jpeg');
    for (const serviceKey of ['ground', 'commercialair', 'mortal', 'homecare', 'marine', 'medvalue', 'tele', 'corporate', 'air', undefined]) expect(patientUploadPolicy({ serviceKey })).toBe('patient');
    expect(patientUploadPolicy(null)).toBe('patient');
  });
  test('the existing policies are unchanged, and an unknown policy accepts nothing', async () => {
    const dirTmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'hc-pol-'));
    const f = (name, body, mime) => { const p = path.join(dirTmp, `${Math.random().toString(16).slice(2)}.tmp`); fs.writeFileSync(p, body); return { path: p, originalname: name, mimetype: mime, size: body.length }; };
    await expect(ingest.validateUpload(f('a.png', PNG, 'image/png'), { policy: 'patient' })).resolves.toMatchObject({ type: 'png' });
    await expect(ingest.validateUpload(f('a.webp', WEBP, 'image/webp'), { policy: 'patient' })).resolves.toMatchObject({ type: 'webp' });
    await expect(ingest.validateUpload(f('a.png', PNG, 'image/png'), { policy: 'patient_pdf_jpeg' })).rejects.toMatchObject({ publicCode: 'file_type_not_allowed' });
    await expect(ingest.validateUpload(f('a.pdf', PDF, 'application/pdf'), { policy: 'patient_pdf_jpeg' })).resolves.toMatchObject({ type: 'pdf' });
    await expect(ingest.validateUpload(f('a.jpg', JPG, 'image/jpeg'), { policy: 'patient_pdf_jpeg' })).resolves.toMatchObject({ type: 'jpeg' });
    await expect(ingest.validateUpload(f('a.pdf', PDF, 'application/pdf'), { policy: 'nope' })).rejects.toMatchObject({ statusCode: 500 });
    fs.rmSync(dirTmp, { recursive: true, force: true });
  });
});
