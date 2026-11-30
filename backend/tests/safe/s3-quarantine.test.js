/* global describe, test, expect, beforeAll, beforeEach, afterEach, afterAll, jest */
// Infected files and the private S3 quarantine. Both buckets are fakes behind the REAL S3 adapter, ClamAV and the database are mocked:
// no network, no AWS, no database.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

// Every local file of this suite lives in its own throwaway folder, never in backend/uploads. Set before the upload folder is first read.
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-quarantine-'));
process.env.HC_UPLOAD_DIR = SANDBOX;

jest.mock('../../src/integrations/clamav/clamav', () => ({
  scanFile: jest.fn(), scanStream: jest.fn(), ready: jest.fn(async () => ({ ok: true })), isReady: jest.fn(async () => true), ping: jest.fn(async () => true),
  lastSummary: () => null, ENGINE: 'clamav', settings: () => ({}),
}));
jest.mock('../../src/db/prisma', () => {
  const prisma = {
    requestDocument: { findUnique: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
    requestEvent: { create: jest.fn() },
    document: { count: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    user: { findUnique: jest.fn() },
  };
  prisma.$transaction = jest.fn(async (work) => work(prisma));
  return { prisma };
});
jest.mock('../../src/modules/documents/documents.service', () => ({ addDocumentToCase: jest.fn(), getDocumentForUser: jest.fn(), findCaseDocumentByClientUploadId: jest.fn() }));
jest.mock('../../src/modules/cases/cases.service', () => ({ getCaseById: jest.fn(), listCasesForCorporate: jest.fn(), createCaseByCorporate: jest.fn() }));
jest.mock('../../src/modules/requests/requests.service', () => ({ ...jest.requireActual('../../src/modules/requests/requests.service'), getRequestForUser: jest.fn() }));
jest.mock('../../src/modules/corporate-portal/corporate-portal.service', () => ({ addCorporateDocument: jest.fn(async (_id, data) => ({ id: 1, ...data })) }));
jest.mock('../../src/modules/bitrix/bitrix.service', () => ({ sendMedicalReportToBitrix: jest.fn(), attachMedicalReport: jest.fn(), createLead: jest.fn() }));

const clamav = require('../../src/integrations/clamav/clamav');
const { prisma } = require('../../src/db/prisma');
const documentsService = require('../../src/modules/documents/documents.service');
const casesService = require('../../src/modules/cases/cases.service');
const requestsService = require('../../src/modules/requests/requests.service');
const corporateService = require('../../src/modules/corporate-portal/corporate-portal.service');
const storage = require('../../src/storage');
const quarantine = require('../../src/storage/quarantine');
const { createS3Adapter } = require('../../src/storage/s3.adapter');
const { readQuarantineConfig } = require('../../src/storage/config');
const { STAGING_DIR } = require('../../src/middleware/upload.middleware');

const DOCS_BUCKET = 'unit-test-documents';
const QUARANTINE_BUCKET = 'unit-test-quarantine';
const INFECTED = { status: 'infected', signature: 'Eicar-Test-Signature' };
const CLEAN = { status: 'clean' };
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

let PDF;
let operations; // every write and delete on either bucket, in order
let documentsBucket;
let quarantineBucket;
let logs;

beforeAll(async () => {
  const { PDFDocument } = require('pdf-lib');
  const document = await PDFDocument.create();
  document.addPage([200, 200]);
  PDF = Buffer.from(await document.save({ useObjectStreams: false }));
});

function fakeBucket(name) {
  const bucket = { objects: new Map(), puts: [], reads: 0, failUpload: false, failDelete: false };
  const read = async (stream) => {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  const missing = () => Object.assign(new Error('missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
  const client = {
    send: async (command) => {
      const { Key, Bucket } = command.input;
      expect(Bucket).toBe(name);
      const kind = command.constructor.name;
      if (kind === 'DeleteObjectCommand') {
        if (bucket.failDelete) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
        operations.push(`delete ${name} ${Key}`);
        bucket.objects.delete(Key);
        return {};
      }
      if (!bucket.objects.has(Key)) throw missing();
      const body = bucket.objects.get(Key);
      if (kind === 'HeadObjectCommand') return { ContentLength: body.length };
      bucket.reads += 1;
      return { Body: Readable.from([body]), ContentLength: body.length };
    },
  };
  const uploader = async (_client, params) => {
    const bytes = await read(params.Body);
    if (bucket.failUpload) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
    operations.push(`put ${name} ${params.Key}`);
    bucket.puts.push(params);
    bucket.objects.set(params.Key, bytes);
    return {};
  };
  bucket.adapter = createS3Adapter({ config: { region: 'ap-southeast-2', bucket: name }, client, uploader });
  return bucket;
}

afterAll(() => fs.rmSync(SANDBOX, { recursive: true, force: true }));

beforeEach(() => {
  jest.clearAllMocks();
  operations = [];
  documentsBucket = fakeBucket(DOCS_BUCKET);
  quarantineBucket = fakeBucket(QUARANTINE_BUCKET);
  storage.setStorageForTests(documentsBucket.adapter);
  quarantine.setQuarantineForTests(quarantineBucket.adapter);
  logs = [];
  for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation((...args) => logs.push(args.join(' ')));
});

afterEach(() => {
  storage.setStorageForTests(null);
  quarantine.setQuarantineForTests(null);
  jest.restoreAllMocks();
});

function staged(name = 'report.pdf', bytes = PDF) {
  const file = path.join(STAGING_DIR, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${name}`);
  fs.writeFileSync(file, bytes);
  return { path: file, originalname: name, mimetype: 'application/pdf', size: bytes.length };
}

function response() {
  const out = { statusCode: 200, body: null, err: null };
  out.res = { status: (code) => { out.statusCode = code; return out.res; }, json: (body) => { out.body = body; return out.res; }, set: () => out.res, attachment: () => out.res, send: (body) => { out.body = body; return out.res; } };
  out.next = (err) => { out.err = err; };
  return out;
}

const onlyQuarantined = () => {
  expect(quarantineBucket.objects.size).toBe(1);
  const [[key, bytes]] = quarantineBucket.objects;
  expect(key).toMatch(/^infected\/\d{4}\/\d{2}\/[a-f0-9]{32}$/);
  return { key, bytes, params: quarantineBucket.puts[0] };
};
const noPersonalData = (params) => {
  expect(JSON.stringify([params.Key, params.Metadata])).not.toMatch(/report|passport|pdf|Asha/i);
  expect(logs.join('\n')).not.toMatch(/report\.pdf|passport|Asha|AKIA/);
};

describe('a new infected upload', () => {
  test('corporate document: refused, copied to quarantine only, no row, temporary file gone', async () => {
    const { postDocument } = require('../../src/modules/corporate-portal/corporate-portal.controller');
    clamav.scanFile.mockResolvedValue(INFECTED);
    const file = staged('passport.pdf');
    const out = response();
    await postDocument({ file, body: { type: 'Passport', name: 'Asha passport' }, user: { corporateId: 3 } }, out.res, out.next);
    expect(out.err).toMatchObject({ statusCode: 422, publicCode: 'file_infected' });
    expect(corporateService.addCorporateDocument).not.toHaveBeenCalled();
    expect(documentsBucket.objects.size).toBe(0);
    const stored = onlyQuarantined();
    expect(stored.bytes).toEqual(PDF);
    expect(stored.params).toMatchObject({ Bucket: QUARANTINE_BUCKET, ServerSideEncryption: 'AES256', ContentType: 'application/octet-stream' });
    expect(stored.params).not.toHaveProperty('ACL');
    expect(Object.keys(stored.params.Metadata).sort()).toEqual(['detected-at', 'scan-result', 'signature', 'source']);
    expect(stored.params.Metadata).toMatchObject({ source: 'upload-corporate-documents', 'scan-result': 'infected', signature: 'Eicar-Test-Signature' });
    expect(fs.existsSync(file.path)).toBe(false);
    noPersonalData(stored.params);
  });

  test('corporate Case upload and patient upload (scanned before storage): the same', async () => {
    const { uploadCaseDocument } = require('../../src/modules/cases/cases.controller');
    const { uploadRequestDocument } = require('../../src/modules/requests/requests.controller');
    casesService.getCaseById.mockResolvedValue({ id: 9, corporateId: 3 });
    requestsService.getRequestForUser.mockResolvedValue({ id: 5, userId: 7, serviceKey: 'groundambulance', status: 'submitted', reviewStatus: null, case: { id: 9 }, requestDocuments: [] });
    prisma.document.count.mockResolvedValue(0);
    clamav.scanFile.mockResolvedValue(INFECTED);
    for (const [handler, req] of [
      [uploadCaseDocument, { params: { id: '9' }, body: { type: 'Medical Report' }, user: { corporateId: 3 } }],
      [uploadRequestDocument, { params: { id: '5' }, body: {}, user: { id: 7 } }],
    ]) {
      quarantineBucket.objects.clear();
      const file = staged();
      const out = response();
      await handler({ ...req, file }, out.res, out.next);
      expect(out.err).toMatchObject({ statusCode: 422, publicCode: 'file_infected' });
      expect(quarantineBucket.objects.size).toBe(1);
      expect(documentsBucket.objects.size).toBe(0);
      expect(fs.existsSync(file.path)).toBe(false);
    }
    expect(documentsService.addDocumentToCase).not.toHaveBeenCalled();
  });

  test('quarantine failing: still refused, nothing stored anywhere, temporary file gone, logged without file details', async () => {
    const { postDocument } = require('../../src/modules/corporate-portal/corporate-portal.controller');
    clamav.scanFile.mockResolvedValue(INFECTED);
    quarantineBucket.failUpload = true;
    const file = staged('passport.pdf');
    const out = response();
    await postDocument({ file, body: { type: 'Passport' }, user: { corporateId: 3 } }, out.res, out.next);
    expect(out.err).toMatchObject({ statusCode: 422, publicCode: 'file_infected' });
    expect(documentsBucket.objects.size + quarantineBucket.objects.size).toBe(0);
    expect(fs.existsSync(file.path)).toBe(false);
    expect(logs.join('\n')).toMatch(/could NOT be quarantined \(upload_failed\)/);
    expect(logs.join('\n')).not.toContain('passport');
  });
});

describe('clean uploads are unaffected', () => {
  test('corporate document, corporate Case document and patient document go to the documents bucket only', async () => {
    const { postDocument } = require('../../src/modules/corporate-portal/corporate-portal.controller');
    const { uploadCaseDocument } = require('../../src/modules/cases/cases.controller');
    const { uploadRequestDocument } = require('../../src/modules/requests/requests.controller');
    casesService.getCaseById.mockResolvedValue({ id: 9, corporateId: 3 });
    requestsService.getRequestForUser.mockResolvedValue({ id: 5, userId: 7, serviceKey: 'groundambulance', status: 'submitted', reviewStatus: null, case: { id: 9 }, requestDocuments: [] });
    prisma.document.count.mockResolvedValue(0);
    documentsService.addDocumentToCase.mockImplementation(async (_caseId, data) => ({ id: 2, ...data }));
    clamav.scanFile.mockResolvedValue(CLEAN);
    const files = [staged(), staged(), staged()];
    const outs = [response(), response(), response()];
    await postDocument({ file: files[0], body: { type: 'Passport' }, user: { corporateId: 3 } }, outs[0].res, outs[0].next);
    await uploadCaseDocument({ file: files[1], params: { id: '9' }, body: { type: 'Other' }, user: { corporateId: 3 } }, outs[1].res, outs[1].next);
    await uploadRequestDocument({ file: files[2], params: { id: '5' }, body: {}, user: { id: 7 } }, outs[2].res, outs[2].next);
    expect(outs.map((o) => [o.err, o.statusCode])).toEqual([[null, 201], [null, 201], [null, 201]]);
    expect(documentsBucket.objects.size).toBe(3);
    expect(quarantineBucket.puts).toHaveLength(0);
    for (const file of files) expect(fs.existsSync(file.path)).toBe(false);
    for (const params of documentsBucket.puts) expect(params).not.toHaveProperty('Metadata');
  });
});

describe('an object already in storage that a scan finds infected (review workflow)', () => {
  const KEY = `request-documents/2026/11/${'b'.repeat(32)}.pdf`;
  let row;

  beforeEach(() => {
    row = { id: 41, serviceRequestId: 5, storageKey: KEY, sha256: sha(PDF), sizeBytes: PDF.length, scanStatus: 'pending', scanAttempts: 0, scanNextAttemptAt: null, supersededAt: null };
    documentsBucket.objects.set(KEY, PDF);
    prisma.requestDocument.findUnique.mockImplementation(async () => ({ ...row }));
    prisma.requestDocument.findFirst.mockImplementation(async () => ({ ...row }));
    prisma.requestDocument.updateMany.mockImplementation(async ({ data }) => { Object.assign(row, data); return { count: 1 }; });
  });

  const scan = () => require('../../src/modules/request-review/request-review.service').scanRequestDocument(41, { streamScanner: async (stream) => { stream.destroy(); return INFECTED; }, health: async () => true });

  test('copied to quarantine FIRST, then removed from normal storage', async () => {
    await scan();
    expect(row.scanStatus).toBe('infected');
    const stored = onlyQuarantined();
    expect(stored.bytes).toEqual(PDF);
    expect(stored.params.Metadata).toMatchObject({ source: 'request-document', 'record-id': '41', 'scan-result': 'infected' });
    expect(documentsBucket.objects.has(KEY)).toBe(false);
    expect(operations).toEqual([`put ${QUARANTINE_BUCKET} ${stored.key}`, `delete ${DOCS_BUCKET} ${KEY}`]);
  });

  test('quarantine upload failing keeps the original, which stays blocked, and logs an error', async () => {
    quarantineBucket.failUpload = true;
    await scan();
    expect(row.scanStatus).toBe('infected');
    expect(documentsBucket.objects.get(KEY)).toEqual(PDF);
    expect(operations).toEqual([]);
    expect(logs.join('\n')).toMatch(/could NOT be quarantined \(upload_failed\). The original is kept/);
  });

  test('bytes that are not the scanned ones are never treated as quarantined: the original is kept', async () => {
    await expect(quarantine.moveToQuarantine({ from: documentsBucket.adapter, key: KEY, sha256: sha(Buffer.from('other')), source: 'request-document' }))
      .rejects.toMatchObject({ code: 'quarantine_failed', cause: 'file_changed' });
    expect(documentsBucket.objects.has(KEY)).toBe(true);
  });

  test('a delete that fails is reported, and the original stays blocked', async () => {
    documentsBucket.failDelete = true;
    await scan();
    expect(quarantineBucket.objects.size).toBe(1);
    expect(documentsBucket.objects.has(KEY)).toBe(true);
    expect(logs.join('\n')).toMatch(/original could NOT be removed/);
  });

  test('no download route hands it out: Admin and patient are refused and the quarantine is never read', async () => {
    await scan();
    const { resolveAdminDownload } = require('../../src/modules/request-review/request-review.service');
    await expect(resolveAdminDownload({ requestId: 5, documentId: 41, adminId: 1 })).rejects.toMatchObject({ statusCode: 409, publicCode: 'document_not_clean' });
    const { downloadDocument } = require('../../src/modules/documents/documents.controller');
    documentsService.getDocumentForUser.mockResolvedValue({ id: 2, name: 'report.pdf', fileUrl: KEY, scanStatus: 'infected', case: { serviceRequest: { userId: 7 } } });
    prisma.requestDocument.findUnique.mockResolvedValue(null); // the original (non-workflow) path
    const out = response();
    await downloadDocument({ params: { id: '2' }, user: { id: 7, role: 'patient' } }, out.res, out.next);
    expect(out.err).toMatchObject({ publicCode: 'document_not_clean' });
    expect(out.body).toBeNull();
    expect(quarantineBucket.reads).toBe(0);
  });

  test('a document stored before object storage (local file) stays readable; it is copied to quarantine and never deleted', async () => {
    const local = storage.getLocal();
    const name = '1700000000000-old.pdf';
    fs.writeFileSync(path.join(SANDBOX, name), PDF);
    const chunks = [];
    for await (const chunk of (await local.download(name)).stream) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(PDF);
    const moved = await quarantine.moveToQuarantine({ from: local, keepOriginal: true, key: name, sha256: sha(PDF), source: 'legacy-document', recordId: 8 });
    expect(moved.originalRemoved).toBe(false);
    expect(onlyQuarantined().bytes).toEqual(PDF);
    expect(fs.readFileSync(path.join(SANDBOX, name))).toEqual(PDF);
    fs.rmSync(path.join(SANDBOX, name));
  });
});

describe('the legacy backfill in S3 mode (rescanning existing documents)', () => {
  const KEY = `case-documents/2026/11/${'d'.repeat(32)}.pdf`;
  const LOCAL = '1700000000000-older.pdf';

  function fakeDb() {
    const rows = [KEY, `/uploads/${LOCAL}`].map((fileUrl, i) => ({ id: i + 1, caseId: 10, type: 'Medical Report', fileUrl, scanStatus: null, scanAttempts: 0, case: { referenceNumber: 'CASE-10' } }));
    const db = {
      document: {
        groupBy: async () => [], findFirst: async () => null, findMany: async () => rows.map((r) => ({ ...r })),
        updateMany: async ({ where, data }) => { Object.assign(rows.find((r) => r.id === where.id), data); return { count: 1 }; },
      },
      auditLog: { findFirst: async () => null, create: async () => ({}) },
    };
    db.$transaction = async (work) => work(db);
    return { db, rows };
  }

  async function run() {
    const { backfillLegacyDocuments } = require('../../src/modules/documents/legacy-backfill');
    documentsBucket.objects.set(KEY, PDF);
    fs.writeFileSync(path.join(SANDBOX, LOCAL), PDF);
    const { db, rows } = fakeDb();
    const report = await backfillLegacyDocuments({
      db, execute: true, scanner: async () => INFECTED, ping: async () => true, uploadDir: SANDBOX, quarantineDir: path.join(SANDBOX, 'quarantine'), storage, tempDir: SANDBOX,
    });
    expect(fs.readdirSync(SANDBOX).filter((n) => n.startsWith('hc-staged-'))).toEqual([]);
    return { report, rows };
  }

  afterEach(() => fs.rmSync(path.join(SANDBOX, LOCAL), { force: true }));

  test('the S3 object is copied then deleted; the local legacy file is copied and kept; no local quarantine folder is made', async () => {
    const { report, rows } = await run();
    expect(rows.map((r) => r.scanStatus)).toEqual(['infected', 'infected']);
    expect(report.items.map((i) => i.quarantined)).toEqual([true, true]);
    expect(quarantineBucket.objects.size).toBe(2);
    expect(documentsBucket.objects.has(KEY)).toBe(false);
    expect(fs.readFileSync(path.join(SANDBOX, LOCAL))).toEqual(PDF);
    expect(report.infectedObjectsInStorage.map((i) => i.documentId)).toEqual([2]);
    expect(report.quarantineFailures).toBe(0);
    expect(fs.existsSync(path.join(SANDBOX, 'quarantine'))).toBe(false);
  });

  test('quarantine failing keeps both originals and reports them', async () => {
    quarantineBucket.failUpload = true;
    const { report } = await run();
    expect(documentsBucket.objects.has(KEY)).toBe(true);
    expect(fs.existsSync(path.join(SANDBOX, LOCAL))).toBe(true);
    expect(report.quarantineFailures).toBe(2);
    expect(report.infectedObjectsInStorage).toHaveLength(2);
  });
});

describe('configuration', () => {
  const base = { STORAGE_PROVIDER: 's3', AWS_REGION: 'ap-southeast-2', AWS_S3_BUCKET: DOCS_BUCKET };

  test('a separate bucket with the default credential chain; no bucket name is built in', () => {
    expect(readQuarantineConfig({ ...base, AWS_S3_QUARANTINE_BUCKET: QUARANTINE_BUCKET })).toEqual({ provider: 's3', region: 'ap-southeast-2', bucket: QUARANTINE_BUCKET, forcePathStyle: false });
    expect(() => readQuarantineConfig(base)).toThrow(/AWS_S3_QUARANTINE_BUCKET is not set/);
  });

  test('the documents bucket (or its read fallback) is refused, so the expiry rule can never reach patient documents', () => {
    expect(() => readQuarantineConfig({ ...base, AWS_S3_QUARANTINE_BUCKET: DOCS_BUCKET })).toThrow(/separate bucket/);
    expect(() => readQuarantineConfig({ ...base, AWS_S3_QUARANTINE_BUCKET: 'unit-test-old', AWS_S3_READ_FALLBACK_BUCKET: 'unit-test-old', AWS_S3_READ_FALLBACK_REGION: 'ap-south-1' })).toThrow(/separate bucket/);
  });

  test('without it, an infected stored object is neither read nor deleted', async () => {
    quarantine.setQuarantineForTests(null);
    const saved = process.env.AWS_S3_QUARANTINE_BUCKET;
    delete process.env.AWS_S3_QUARANTINE_BUCKET;
    const KEY = `request-documents/2026/11/${'c'.repeat(32)}.pdf`;
    documentsBucket.objects.set(KEY, PDF);
    try {
      await expect(quarantine.moveToQuarantine({ from: documentsBucket.adapter, key: KEY, sha256: sha(PDF), source: 'request-document' }))
        .rejects.toMatchObject({ code: 'quarantine_failed', cause: 'config_missing' });
      expect(documentsBucket.reads).toBe(0);
      expect(documentsBucket.objects.has(KEY)).toBe(true);
    } finally {
      if (saved !== undefined) process.env.AWS_S3_QUARANTINE_BUCKET = saved;
    }
  });
});

describe('temporary folder', () => {
  test('no staged file is left behind by any upload above', () => {
    expect(STAGING_DIR).toBe(SANDBOX);
    expect(fs.readdirSync(STAGING_DIR)).toEqual([]);
  });
});
