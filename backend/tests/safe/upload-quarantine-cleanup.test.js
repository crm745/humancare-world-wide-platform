/* global describe, test, expect, beforeAll, beforeEach, afterEach, afterAll, jest */
// The temporary file of an upload, and the streams opened on it. A quarantine or storage step that fails early used to leave an open() pending on a
// stream nobody listened to; deleting the file then raised an uncaught ENOENT that ends the process. Every race here is FORCED: opening the file is
// delayed, so the delete wins every time. The real application, multer, ingest, quarantine and storage adapters run; the buckets, ClamAV's verdict and
// the database are fakes. No network beyond a closed local port, no AWS, no database. (Jest fails a test that raises an uncaught error.)
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-temp-cleanup-'));
process.env.HC_UPLOAD_DIR = SANDBOX;
process.env.JWT_ACCESS_SECRET = 'fake-upload-cleanup-jwt-secret-0123456';

jest.mock('../../src/integrations/clamav/clamav', () => ({
  ...jest.requireActual('../../src/integrations/clamav/clamav'),
  scanFile: jest.fn(), ready: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/modules/corporate-portal/corporate-portal.service', () => ({ addCorporateDocument: jest.fn(async (_id, data) => ({ id: 1, ...data })) }));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const clamav = require('../../src/integrations/clamav/clamav');
const corporateService = require('../../src/modules/corporate-portal/corporate-portal.service');
const storage = require('../../src/storage');
const quarantine = require('../../src/storage/quarantine');
const { createS3Adapter } = require('../../src/storage/s3.adapter');
const { createLocalAdapter } = require('../../src/storage/local.adapter');
const { ingestUpload, discardTemp } = require('../../src/storage/ingest');
const { scanBeforeStore } = require('../../src/modules/documents/legacy-scan');
const { STAGING_DIR } = require('../../src/middleware/upload.middleware');
const { app } = require('../../src/app');

const INFECTED = { status: 'infected', signature: 'Eicar-Test-Signature' };
const TOKEN = jwt.sign({ sub: 4, role: 'corporate', corporateId: 3 }, process.env.JWT_ACCESS_SECRET, { expiresIn: '5m' });
const realOpen = fs.open;
const realCreateReadStream = fs.createReadStream;
const realRm = fs.promises.rm;

let PDF;
let documentsBucket;
let opened; // every read stream made during a test
let logs;

beforeAll(async () => {
  const { PDFDocument } = require('pdf-lib');
  const document = await PDFDocument.create();
  document.addPage([200, 200]);
  PDF = Buffer.from(await document.save({ useObjectStreams: false }));
});
afterAll(() => fs.rmSync(SANDBOX, { recursive: true, force: true }));

// A fake private bucket behind the REAL S3 adapter. `fail`: 'before_reading' rejects at once, 'after_reading' once the body has been read.
function fakeBucket(fail) {
  const bucket = { puts: [] };
  const uploader = async (_client, params) => {
    if (fail === 'before_reading') throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
    const chunks = [];
    for await (const chunk of params.Body) chunks.push(chunk);
    if (fail === 'after_reading') throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
    bucket.puts.push({ ...params, bytes: Buffer.concat(chunks) });
    return {};
  };
  bucket.adapter = createS3Adapter({ config: { region: 'ap-southeast-2', bucket: 'unit-test-bucket' }, client: {}, uploader });
  return bucket;
}

beforeEach(() => {
  clamav.scanFile.mockReset().mockResolvedValue(INFECTED);
  corporateService.addCorporateDocument.mockClear();
  documentsBucket = fakeBucket();
  storage.setStorageForTests(documentsBucket.adapter);
  quarantine.setQuarantineForTests(null); // no AWS_S3_QUARANTINE_BUCKET (tests/safe/no-network-or-database.js): the bucket is MISSING
  logs = [];
  for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation((...args) => logs.push(args.join(' ')));
  opened = [];
  jest.spyOn(fs, 'createReadStream').mockImplementation((...args) => { const stream = realCreateReadStream(...args); opened.push(stream); return stream; });
});
afterEach(() => {
  storage.setStorageForTests(null);
  quarantine.setQuarantineForTests(null);
  jest.restoreAllMocks();
});

const inStaging = (file) => path.dirname(path.resolve(String(file))) === path.resolve(STAGING_DIR);
// Opening a staged file for reading happens late, or fails with `code`.
const slowOpen = (code) => jest.spyOn(fs, 'open').mockImplementation((file, flags, ...rest) => {
  if (flags !== 'r' || !inStaging(file)) return realOpen(file, flags, ...rest);
  const done = rest[rest.length - 1];
  return setTimeout(() => (code ? done(Object.assign(new Error(code), { code })) : realOpen(file, flags, ...rest)), 40);
});
const failingRm = (code) => jest.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
  if (inStaging(file)) throw Object.assign(new Error(code), { code });
  return realRm(file, options);
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 150)); // time for a stray stream error to surface
const stagedFiles = () => fs.readdirSync(STAGING_DIR, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
function staged() {
  const file = path.join(STAGING_DIR, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-report.pdf`);
  fs.writeFileSync(file, PDF);
  return { path: file, originalname: 'report.pdf', mimetype: 'application/pdf' };
}
const ingest = (file) => ingestUpload({ file, area: 'corporate-documents', policy: 'organization' });
const INFECTED_ERROR = { statusCode: 422, publicCode: 'file_infected' };

const QUARANTINE_FAILURES = [
  ['the quarantine bucket is missing', () => {}, 'config_missing'],
  ['the quarantine upload fails before reading the file', () => quarantine.setQuarantineForTests(fakeBucket('before_reading').adapter), 'upload_failed'],
  ['the quarantine upload fails after reading the file', () => quarantine.setQuarantineForTests(fakeBucket('after_reading').adapter), 'upload_failed'],
];

describe('an infected upload over the API', () => {
  const post = () => request(app).post('/corporate/documents').set('Authorization', `Bearer ${TOKEN}`).field('type', 'Passport').attach('file', PDF, { filename: 'passport.pdf', contentType: 'application/pdf' });

  test.each(QUARANTINE_FAILURES)('%s: refused safely, nothing stored, no temporary file, the API keeps answering', async (_name, arrange, cause) => {
    arrange();
    slowOpen();
    const res = await post();
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('file_infected');
    await settle();
    expect(documentsBucket.puts).toHaveLength(0);
    expect(corporateService.addCorporateDocument).not.toHaveBeenCalled();
    expect(stagedFiles()).toEqual([]);
    expect(logs.join('\n')).toContain(`could NOT be quarantined (${cause})`);
    expect((await request(app).get('/health')).status).toBe(200);
  });
});

describe('quarantine borrows the temporary file and gives it back closed', () => {
  test.each(QUARANTINE_FAILURES)('%s: every stream on the file is closed before the failure is reported', async (_name, arrange, cause) => {
    arrange();
    slowOpen();
    const file = staged();
    await expect(quarantine.quarantineTempFile(file.path, { source: 'test' })).rejects.toMatchObject({ code: 'quarantine_failed', cause });
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.filter((s) => !s.closed)).toEqual([]);
    expect(fs.existsSync(file.path)).toBe(true); // quarantine never deletes it: its owner does
    await discardTemp(file);
  });

  test.each(QUARANTINE_FAILURES)('%s, in ingestUpload and in the scan-before-store path: refused, file gone, nothing stored', async (_name, arrange) => {
    arrange();
    slowOpen();
    for (const run of [ingest, scanBeforeStore]) {
      const file = staged();
      await expect(run(file)).rejects.toMatchObject(INFECTED_ERROR);
      await settle();
      expect(fs.existsSync(file.path)).toBe(false);
    }
    expect(documentsBucket.puts).toHaveLength(0);
  });

  test('cleanup winning the race: the file is deleted while the quarantine copy is still opening it', async () => {
    quarantine.setQuarantineForTests(fakeBucket().adapter);
    const file = staged();
    let reads = 0;
    jest.spyOn(fs, 'open').mockImplementation((name, flags, ...rest) => {
      if (flags !== 'r' || name !== file.path || (reads += 1) < 2) return realOpen(name, flags, ...rest); // the checksum is taken first
      fs.unlinkSync(file.path);
      return realOpen(name, flags, ...rest);
    });
    await expect(quarantine.quarantineTempFile(file.path, { source: 'test' })).rejects.toMatchObject({ code: 'quarantine_failed' });
    await settle();
    expect(opened.filter((s) => !s.closed)).toEqual([]);
  });
});

describe('the temporary file is already gone', () => {
  test('removing it again is a success and says nothing', async () => {
    const file = staged();
    fs.unlinkSync(file.path);
    await discardTemp(file);
    await discardTemp(file);
    expect(logs).toEqual([]);
  });

  test.each([
    ['bucket missing', () => {}],
    ['bucket present', () => quarantine.setQuarantineForTests(fakeBucket().adapter)],
  ])('removed during the scan, infected (%s): still refused, nothing stored', async (_name, arrange) => {
    arrange();
    const file = staged();
    clamav.scanFile.mockImplementation(async () => { fs.unlinkSync(file.path); return INFECTED; });
    await expect(ingest(file)).rejects.toMatchObject(INFECTED_ERROR);
    await settle();
    expect(documentsBucket.puts).toHaveLength(0);
    expect(logs.join('\n')).toContain('could NOT be quarantined (ENOENT)');
  });

  test('removed after a clean scan: the upload fails and nothing is stored', async () => {
    const file = staged();
    clamav.scanFile.mockImplementation(async () => { fs.unlinkSync(file.path); return { status: 'clean' }; });
    await expect(ingest(file)).rejects.toMatchObject({ code: 'upload_failed' });
    await settle();
    expect(documentsBucket.puts).toHaveLength(0);
  });
});

describe('unrelated filesystem errors are not mistaken for "already gone"', () => {
  test('a delete that fails is logged with its code and no file name; an infected upload stays refused', async () => {
    failingRm('EPERM');
    const file = staged();
    await expect(ingest(file)).rejects.toMatchObject(INFECTED_ERROR);
    expect(documentsBucket.puts).toHaveLength(0);
    expect(logs.join('\n')).toContain('a temporary upload file could NOT be removed (EPERM)');
    expect(logs.join('\n')).not.toContain('report.pdf');
    expect(fs.existsSync(file.path)).toBe(true);
    fs.unlinkSync(file.path);
  });

  test('the same on the scan-before-store path', async () => {
    failingRm('EBUSY');
    const file = staged();
    await expect(scanBeforeStore(file)).rejects.toMatchObject(INFECTED_ERROR);
    expect(logs.join('\n')).toContain('could NOT be removed (EBUSY)');
    fs.unlinkSync(file.path);
  });

  test('after a successful upload it does not turn the success into a failure', async () => {
    clamav.scanFile.mockResolvedValue({ status: 'clean' });
    failingRm('EACCES');
    const file = staged();
    await expect(ingest(file)).resolves.toMatchObject({ provider: 's3', scanned: true });
    expect(documentsBucket.puts).toHaveLength(1);
    expect(logs.join('\n')).toContain('could NOT be removed (EACCES)');
    fs.unlinkSync(file.path);
  });

  test('a read that fails keeps its own code', async () => {
    quarantine.setQuarantineForTests(fakeBucket().adapter);
    slowOpen('EACCES');
    const file = staged();
    await expect(quarantine.quarantineTempFile(file.path, { source: 'test' })).rejects.toMatchObject({ code: 'quarantine_failed', cause: 'EACCES' });
    await expect(ingest(file)).rejects.toMatchObject({ code: 'EACCES' });
    expect(documentsBucket.puts).toHaveLength(0);
    expect(fs.existsSync(file.path)).toBe(false);
  });
});

describe('a stream handed over to something that fails before reading it', () => {
  test('S3 adapter: the upload is rejected, even when the file is gone by then', async () => {
    slowOpen();
    const file = staged();
    const pending = fakeBucket('before_reading').adapter.upload('a/b.pdf', fs.createReadStream(file.path));
    fs.unlinkSync(file.path);
    await expect(pending).rejects.toMatchObject({ code: 'upload_failed' });
    await settle();
  });

  test('local adapter: a storage folder that cannot be made, with the file gone', async () => {
    slowOpen();
    const root = path.join(SANDBOX, 'not-a-folder');
    fs.writeFileSync(root, 'x');
    const file = staged();
    const pending = createLocalAdapter({ root }).upload('a/b.pdf', fs.createReadStream(file.path));
    fs.unlinkSync(file.path);
    await expect(pending).rejects.toThrow();
    await settle();
    fs.unlinkSync(root);
  });

  test('local adapter: a source that failed before the folder was ready is reported', async () => {
    const root = fs.mkdtempSync(path.join(SANDBOX, 'local-'));
    const source = new Readable({ read() {} });
    const pending = createLocalAdapter({ root }).upload('a/b.pdf', source);
    source.destroy(Object.assign(new Error('gone'), { code: 'ENOENT' }));
    await expect(pending).rejects.toMatchObject({ code: 'upload_failed', cause: 'ENOENT' });
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('ClamAV: a ready-made stream that cannot be opened while the scanner is unreachable is a scan error, never "clean"', async () => {
    const verdict = await clamav.scanStream(fs.createReadStream(path.join(SANDBOX, 'missing.pdf')), { host: '127.0.0.1', port: 1, timeoutMs: 2000 });
    expect(verdict.status).toBe('error');
    await settle();
  });
});
