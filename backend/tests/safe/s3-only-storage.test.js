/* global describe, test, expect, beforeAll, beforeEach, afterEach, jest */
// S3 as the only permanent document store: where uploads are staged, that production refuses local disk, that temporary files are
// removed after success and failure, and that scanning, downloading, the Bitrix24 retry and older local files work through the
// storage service. No network and no AWS: the S3 client is a fake, ClamAV is a fake daemon on the loopback address.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable, PassThrough } = require('stream');
const { startFakeClamd } = require('../helpers/fake-clamd');

// legacy-scan reaches the database client when it is loaded; nothing here queries it.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const KEYS = ['STORAGE_PROVIDER', 'AWS_REGION', 'AWS_S3_BUCKET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'HC_UPLOAD_DIR', 'UPLOAD_DIR', 'NODE_ENV', 'BITRIX_SYNC_ENABLED', 'BITRIX24_WEBHOOK_URL'];

let PDF; // a real one-page PDF, so the upload structure checks accept it
beforeAll(async () => {
  const { PDFDocument } = require('pdf-lib');
  const document = await PDFDocument.create();
  document.addPage([200, 200]);
  PDF = Buffer.from(await document.save({ useObjectStreams: false }));
});

let saved;
let sandbox;
let legacyDir;
let tempDir;
let originalFetch;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  originalFetch = global.fetch;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-s3-only-'));
  legacyDir = path.join(sandbox, 'legacy-uploads');
  tempDir = path.join(sandbox, 'os-tmp');
  fs.mkdirSync(tempDir);
  Object.assign(process.env, {
    STORAGE_PROVIDER: 's3', AWS_REGION: 'ap-southeast-2', AWS_S3_BUCKET: 'unit-test-private-bucket', HC_UPLOAD_DIR: legacyDir,
  });
  jest.spyOn(os, 'tmpdir').mockReturnValue(tempDir); // the system temporary folder of this test only
  delete process.env.UPLOAD_DIR;
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  jest.resetModules();
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  global.fetch = originalFetch;
  jest.restoreAllMocks();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// A fake private bucket behind the REAL S3 adapter.
function fakeS3({ failUpload = false } = {}) {
  const { createS3Adapter } = require('../../src/storage/s3.adapter');
  const objects = new Map();
  const puts = [];
  const read = async (stream) => {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  const missing = () => Object.assign(new Error('missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
  const client = {
    send: async (command) => {
      const { Key } = command.input;
      const kind = command.constructor.name;
      if (kind === 'DeleteObjectCommand') { objects.delete(Key); return {}; }
      if (!objects.has(Key)) throw missing();
      const body = objects.get(Key);
      return kind === 'HeadObjectCommand' ? { ContentLength: body.length } : { Body: Readable.from([body]), ContentLength: body.length };
    },
  };
  const uploader = async (_client, params) => {
    if (failUpload) { await read(params.Body); throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' }); }
    puts.push(params);
    objects.set(params.Key, await read(params.Body));
    return {};
  };
  const adapter = createS3Adapter({ config: { region: 'ap-southeast-2', bucket: 'unit-test-private-bucket' }, client, uploader });
  return { adapter, objects, puts };
}

function stagedFile(bytes = PDF, name = 'report.pdf') {
  const { STAGING_DIR } = require('../../src/middleware/upload.middleware');
  const file = path.join(STAGING_DIR, `${Date.now()}-0123456789ab-${name}`);
  fs.writeFileSync(file, bytes);
  return { path: file, originalname: name, mimetype: 'application/pdf' };
}

describe('where uploads go in S3 mode', () => {
  test('temporary files are staged in the system temporary folder, and no uploads folder is created', () => {
    const { STAGING_DIR, UPLOAD_DIR } = require('../../src/middleware/upload.middleware');
    expect(STAGING_DIR).toBe(path.join(tempDir, 'humancare-upload-staging'));
    expect(fs.statSync(STAGING_DIR).isDirectory()).toBe(true);
    expect(UPLOAD_DIR).toBe(legacyDir);
    expect(fs.existsSync(legacyDir)).toBe(false);
  });

  test('local storage keeps staging in the upload folder, as before', () => {
    process.env.STORAGE_PROVIDER = 'local';
    const { STAGING_DIR, UPLOAD_DIR } = require('../../src/middleware/upload.middleware');
    expect(STAGING_DIR).toBe(UPLOAD_DIR);
    expect(fs.existsSync(UPLOAD_DIR)).toBe(true);
  });

  test('production refuses local storage, however it is spelled out, and accepts S3 with no access keys', () => {
    const { readStorageConfig } = require('../../src/storage/config');
    for (const STORAGE_PROVIDER of [undefined, '', 'local', 'LOCAL']) {
      expect(() => readStorageConfig({ NODE_ENV: 'production', STORAGE_PROVIDER })).toThrow(/must be "s3"/);
    }
    const config = readStorageConfig({ NODE_ENV: 'production', STORAGE_PROVIDER: 's3', AWS_REGION: 'ap-southeast-2', AWS_S3_BUCKET: 'unit-test-private-bucket' });
    expect(config).toEqual({ provider: 's3', region: 'ap-southeast-2', bucket: 'unit-test-private-bucket', forcePathStyle: false });
  });
});

describe('upload to S3 and temporary-file cleanup', () => {
  const clean = async () => ({ status: 'clean' });

  test('success: the object is in the bucket, encrypted and with no ACL, and the temporary file is gone', async () => {
    const { ingestUpload } = require('../../src/storage/ingest');
    const s3 = fakeS3();
    const file = stagedFile();
    const stored = await ingestUpload({ file, area: 'case-documents', scanner: clean, storage: s3.adapter });
    expect(stored.provider).toBe('s3');
    expect(stored.key).toMatch(/^case-documents\/\d{4}\/\d{2}\/[a-f0-9]{32}\.pdf$/);
    expect(s3.objects.get(stored.key)).toEqual(PDF);
    expect(s3.puts[0].ServerSideEncryption).toBe('AES256');
    expect(s3.puts[0]).not.toHaveProperty('ACL');
    expect(fs.existsSync(file.path)).toBe(false);
    expect(fs.existsSync(legacyDir)).toBe(false);
  });

  test('S3 failure: the upload is refused, nothing is written locally and the temporary file is gone', async () => {
    const { ingestUpload } = require('../../src/storage/ingest');
    const s3 = fakeS3({ failUpload: true });
    const file = stagedFile();
    await expect(ingestUpload({ file, area: 'case-documents', scanner: clean, storage: s3.adapter })).rejects.toMatchObject({ code: 'upload_failed' });
    expect(s3.objects.size).toBe(0);
    expect(fs.existsSync(file.path)).toBe(false);
    expect(fs.existsSync(legacyDir)).toBe(false);
  });

  test('an infected upload is never sent to the documents bucket and its temporary file is gone', async () => {
    const { ingestUpload } = require('../../src/storage/ingest');
    const s3 = fakeS3();
    const file = stagedFile();
    await expect(ingestUpload({ file, area: 'corporate-documents', policy: 'organization', scanner: async () => ({ status: 'infected', signature: 'x' }), storage: s3.adapter }))
      .rejects.toMatchObject({ publicCode: 'file_infected' });
    expect(s3.puts).toHaveLength(0);
    expect(fs.existsSync(file.path)).toBe(false);
  });

  test('leftovers of a crash are removed once old; recent and unrelated files are kept', async () => {
    const { STAGING_DIR, removeStaleStagedUploads } = require('../../src/middleware/upload.middleware');
    const old = stagedFile(PDF, 'old.pdf').path;
    const recent = stagedFile(PDF, 'recent.pdf').path;
    const unrelated = path.join(STAGING_DIR, 'notes.txt');
    fs.writeFileSync(unrelated, 'x');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(old, twoHoursAgo, twoHoursAgo);
    fs.utimesSync(unrelated, twoHoursAgo, twoHoursAgo);
    expect(await removeStaleStagedUploads()).toBe(1);
    expect([fs.existsSync(old), fs.existsSync(recent), fs.existsSync(unrelated)]).toEqual([false, true, true]);
  });

  test('with local storage nothing in the upload folder is ever swept', async () => {
    process.env.STORAGE_PROVIDER = 'local';
    const { removeStaleStagedUploads } = require('../../src/middleware/upload.middleware');
    const file = stagedFile(PDF, 'stored.pdf').path;
    const longAgo = new Date(0);
    fs.utimesSync(file, longAgo, longAgo);
    expect(await removeStaleStagedUploads()).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe('reading back from S3', () => {
  const KEY = `case-documents/2026/11/${'a'.repeat(32)}.pdf`;

  function response() {
    const res = new PassThrough();
    const headers = {};
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    Object.assign(res, {
      set: (k, v) => { headers[k] = v; return res; }, type: (t) => { headers['Content-Type'] = t; return res; },
      attachment: (name) => { headers['Content-Disposition'] = name; return res; },
    });
    return { res, headers, body: () => Buffer.concat(chunks) };
  }

  test('virus scanning reads the object from S3 as a stream', async () => {
    const clamav = require('../../src/integrations/clamav/clamav');
    const s3 = fakeS3();
    s3.objects.set(KEY, PDF);
    const clamd = await startFakeClamd('ok');
    try {
      const { stream } = await s3.adapter.download(KEY);
      expect((await clamav.scanStream(stream, { host: '127.0.0.1', port: clamd.port, timeoutMs: 2000 })).status).toBe('clean');
    } finally {
      await clamd.close();
    }
  });

  test('a download streams the bytes through the backend with private headers: no redirect and no bucket URL', async () => {
    const storage = require('../../src/storage');
    const { sendStoredFile } = require('../../src/storage/respond');
    const s3 = fakeS3();
    s3.objects.set(KEY, PDF);
    storage.setStorageForTests(s3.adapter);
    const out = response();
    await sendStoredFile(out.res, { key: KEY, filename: 'report.pdf' });
    expect(out.body()).toEqual(PDF);
    expect(out.headers['Cache-Control']).toBe('private, no-store');
    expect(JSON.stringify(out.headers)).not.toMatch(/amazonaws|unit-test-private-bucket|Location/);
    storage.setStorageForTests(null);
  });

  test('a file stored before object storage is still read from the local folder in S3 mode', async () => {
    fs.mkdirSync(legacyDir);
    fs.writeFileSync(path.join(legacyDir, '1700000000000-old.pdf'), PDF);
    const storage = require('../../src/storage');
    const { keyFromStoredReference } = require('../../src/storage/keys');
    expect(storage.activeProvider()).toBe('s3');
    expect(await storage.readBuffer(keyFromStoredReference('/uploads/1700000000000-old.pdf'))).toEqual(PDF);
  });

  test('a Bitrix24 retry takes the report from S3, not from a local path', async () => {
    process.env.BITRIX_SYNC_ENABLED = 'true';
    process.env.BITRIX24_WEBHOOK_URL = 'https://example.bitrix24.com/rest/1/testtoken/';
    const sent = [];
    global.fetch = jest.fn(async (url, options) => {
      sent.push({ url, body: JSON.parse(options.body) });
      return { ok: true, status: 200, json: async () => ({ result: url.includes('crm.lead.get') ? {} : true }) };
    });
    const storage = require('../../src/storage');
    const s3 = fakeS3();
    s3.objects.set(KEY, PDF);
    storage.setStorageForTests(s3.adapter);
    const { sendMedicalReportToBitrix } = require('../../src/modules/bitrix/bitrix.service');
    const document = { id: 1, name: 'report.pdf', fileUrl: KEY, scanStatus: 'clean' };
    expect(await sendMedicalReportToBitrix(55, document)).toBe(true);
    const update = sent.find((call) => call.url.includes('crm.lead.update'));
    expect(JSON.stringify(update.body)).toContain(PDF.toString('base64'));

    // The object cannot be read: nothing is sent, and the caller is told so (the next sweep tries again).
    s3.objects.clear();
    sent.length = 0;
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await sendMedicalReportToBitrix(55, document)).toBe(false);
    expect(sent).toHaveLength(0);
    storage.setStorageForTests(null);
  });
});
