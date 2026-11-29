// Commercial E2E: the service request submitted BY HAND in the person's own browser, and what must hold before any Deal step. Stand-ins only: no browser,
// database, network or process.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = path.resolve(__dirname, '..', '..', 'scripts', 'synthetic-e2e-orchestrator', 'commercial');
const manualRequest = require(path.join(dir, 'manualRequest'));
const reportStorage = require(path.join(dir, 'reportStorage'));
const { buildCommercialEnv } = require(path.join(dir, 'env'));
const verify = require(path.join(dir, 'verify'));
const engine = require(path.join(dir, 'engine'));
const { buildSequence } = require(path.join(dir, 'sequence'));
const { buildHandlers } = require(path.join(dir, 'run'));

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-request-'));
const RUN = 'RUN-20261127-abc123';
const NAME = `E2E-TEST ${RUN}`;
const PHONE = '+917000000001';
const START = new Date('2026-11-27T10:00:00Z');
const PDF = path.join(tmp(), `synthetic-${RUN}.pdf`);
fs.writeFileSync(PDF, '%PDF-1.4 synthetic');
const SHA = crypto.createHash('sha256').update(fs.readFileSync(PDF)).digest('hex');

const request = (over = {}) => ({
  id: 7, userId: 42, referenceNumber: 'REQ-1300', serviceKey: 'commercialair_stretcher', patientName: NAME, patientAge: 45, patientGender: 'Male', patientContact: '+91 7000000001',
  origin: 'Mumbai', destination: 'Delhi', country: 'India', preferredDate: new Date('2026-12-11T00:00:00Z'), description: 'SYNTHETIC TEST - no real medical information.',
  careLevel: 'crit_icu', urgency: 'planned', equipOxygen: false, equipCardiacMonitor: false, bitrixLeadId: null, createdAt: new Date('2026-11-27T10:03:00Z'), ...over,
});
const document = (over = {}) => ({ id: 1, scanStatus: 'clean', uploadedByUserId: 42, sha256: SHA, fileUrl: 'case-documents/2026/11/0123456789abcdef0123456789abcdef.pdf', ...over });
const caseRecord = (over = {}) => ({ id: 300, referenceNumber: 'REQ-1300', patientName: NAME, bitrixDealLink: { bitrixDealId: null, profile: 'actual' }, documents: [document()], ...over });

// What exists appears only once the person has submitted.
function database({ requests = [request()], before = [], cases = [caseRecord()], events = [{ id: 41, eventType: 'bitrix.deal.create', status: 'pending', attempts: 0 }] } = {}) {
  const state = { submitted: false, caseReads: 0 };
  return {
    state,
    serviceRequest: { findMany: async () => (state.submitted ? requests : before), findUnique: async () => requests[0] },
    case: { findUnique: async () => { state.caseReads += 1; return cases[Math.min(state.caseReads - 1, cases.length - 1)]; } },
    integrationOutbox: { findMany: async () => events },
  };
}
function run({ prisma = database(), typed = 'done', logs = [], over = {} } = {}) {
  let clock = START.getTime();
  return manualRequest.handoff({
    prisma, webUrl: 'http://localhost:8481', userId: 42, patientName: NAME, phone: PHONE, pdfPath: PDF, travelType: 'stretcher', log: { ...quiet, log: (m) => logs.push(m) },
    now: () => new Date(clock), sleep: async (ms) => { clock += ms; }, waitMs: 9000, pollMs: 3000, ask: async () => { prisma.state.submitted = true; return typed; }, ...over,
  });
}

test('request: shows where to submit, the run\'s name, number and file, waits for "done", and finds what the person submitted', async () => {
  const logs = [];
  assert.deepStrictEqual(await run({ logs }), { requestId: 7, referenceNumber: 'REQ-1300', reportSha256: SHA });
  const shown = logs.join('\n');
  for (const text of ['your own browser at http://localhost:8481', NAME, '7000000001', PDF, 'Stretcher', 'NEVER a real patient or medical document', 'Submit it ONCE']) assert.ok(shown.includes(text), text);
});

test('request: each safeguard fails on its own', async () => {
  for (const [code, options] of [
    ['request_not_confirmed', { typed: 'yes' }],
    ['request_already_exists', { prisma: database({ before: [request()] }) }],
    ['request_not_found', { prisma: database({ requests: [] }) }],
    ['request_ambiguous', { prisma: database({ requests: [request(), request({ id: 8 })] }) }],
    ['request_wrong_account', { prisma: database({ requests: [request({ userId: 5 })] }) }],
    ['request_wrong_service', { prisma: database({ requests: [request({ serviceKey: 'commercialair_wheelchair' })] }) }],
    ['request_patient_name_mismatch', { prisma: database({ requests: [request({ patientName: 'Asha Rao' })] }) }],
    ['request_contact_mismatch', { prisma: database({ requests: [request({ patientContact: '+91 9876543210' })] }) }],
    ['request_not_created_now', { prisma: database({ requests: [request({ createdAt: new Date('2026-11-27T09:00:00Z') })] }) }],
    ['report_not_uploaded', { prisma: database({ cases: [caseRecord({ documents: [] })] }) }],
    ['report_not_uploaded', { prisma: database({ cases: [caseRecord({ documents: [document({ scanStatus: 'pending' })] })] }) }],
    ['registration_not_verified', { over: { userId: undefined } }],
  ]) await assert.rejects(run(options), { code }, code);
});

test('request: a report still being stored is waited for, not sent again', async () => {
  const prisma = database({ cases: [caseRecord({ documents: [] }), caseRecord({ documents: [] }), caseRecord()] });
  assert.strictEqual((await run({ prisma })).requestId, 7);
  assert.strictEqual(prisma.state.caseReads, 3);
});

const check = (prisma, over = {}) => verify.submitted(prisma, { requestId: 7, travelType: 'stretcher', patientName: NAME, patientUserId: 42, patientContact: PHONE, reportSha256: SHA, ...over });
const submittedDb = (options) => { const prisma = database(options); prisma.state.submitted = true; return prisma; };

test('verify: a hand-typed request passes only when the file is the synthetic one and a Deal can be built from it', async () => {
  const good = await check(submittedDb());
  assert.deepStrictEqual([good.requestId, good.caseReference, good.patientId, good.eventId], [7, 'REQ-1300', 42, 41]);
  for (const [code, options, over] of [
    ['report_is_not_the_synthetic_file', { cases: [caseRecord({ documents: [document({ sha256: 'f'.repeat(64) })] })] }],
    ['report_is_not_the_synthetic_file', {}, { reportSha256: undefined }],
    ['report_not_clean_or_not_the_patients', { cases: [caseRecord({ documents: [document(), document({ id: 2 })] })] }],
    ['contact_not_the_reserved_number', { requests: [request({ patientContact: '+91 9876543210' })] }],
    ['contact_not_the_reserved_number', {}, { patientContact: undefined }],
    ['request_not_this_runs_account', { requests: [request({ userId: 5 })] }],
    ['deal_link_unexpected', { cases: [caseRecord({ bitrixDealLink: { bitrixDealId: '9001', profile: 'actual' } })] }],
    ['creation_event_unexpected', { events: [{ id: 41, eventType: 'bitrix.deal.create', status: 'pending', attempts: 1 }] }],
  ]) await assert.rejects(check(submittedDb(options), over), { code }, code);
  // The Deal mapper's own refusals, found before anything is sent.
  for (const over of [{ patientGender: 'unknown' }, { urgency: 'someday' }, { patientContact: '+91 0000000001' }]) {
    const contact = over.patientContact ? { patientContact: '+910000000001' } : {};
    await assert.rejects(check(submittedDb({ requests: [request(over)] }), contact), (err) => /^deal_mapping_/.test(err.code), JSON.stringify(over));
  }
});

// ---- the report's storage ------------------------------------------------------------------------------------------------------------------------
const LOCAL = { testBucket: 'humancare-commercial', testRegion: 'ap-southeast-2', attachAdminId: 2, paymentsEnvironmentId: 'e2e-local' };
const ENV_FILE = { DATABASE_URL: 'mysql://a:b@localhost:3306/humancare_dev', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b', AWS_S3_BUCKET: 'application-bucket', BITRIX24_WEBHOOK_URL: 'https://portal.example.invalid/r/', BITRIX_ALLOWED_PORTAL_HOST: 'portal.example.invalid', RAZORPAY_KEY_SECRET: 's', CLAMAV_HOST: 'localhost' };

test('storage: the check can reach only the test bucket, with no database, Bitrix24, scanner or payment access', () => {
  const env = buildCommercialEnv({ role: 'storage', travelType: 'stretcher', runId: RUN, envFileValues: ENV_FILE, local: LOCAL, evidenceFile: 'e', systemEnv: {} });
  assert.deepStrictEqual(JSON.parse(env.HC_EGRESS_ALLOW_HOSTS), ['humancare-commercial.s3.ap-southeast-2.amazonaws.com']);
  assert.deepStrictEqual([env.HC_EGRESS_ROLE, env.AWS_S3_BUCKET, env.AWS_REGION, env.AWS_ACCESS_KEY_ID], ['step', 'humancare-commercial', 'ap-southeast-2', 'a']);
  assert.deepStrictEqual([env.DATABASE_URL, env.BITRIX24_WEBHOOK_URL, env.BITRIX_ALLOWED_PORTAL_HOST, env.RAZORPAY_KEY_SECRET, env.CLAMAV_HOST, env.BITRIX_SYNC_ENABLED], ['', '', '', '', '', 'false']);
});

test('storage: one HeadObject of the stored key in the test bucket; anything else is not confirmation', async () => {
  assert.deepStrictEqual(reportStorage.command('/uploads/request-documents/2026/11/abc.pdf').args, ['--key', 'request-documents/2026/11/abc.pdf']);
  assert.deepStrictEqual(reportStorage.command('case-documents/2026/11/abc.pdf').args, ['--key', 'case-documents/2026/11/abc.pdf']);
  assert.throws(() => reportStorage.command('1795-old-local-file.pdf'), { code: 'report_stored_locally' });
  assert.throws(() => reportStorage.command('../x/y'));
  const sent = [];
  const sdk = (fail) => ({ S3Client: class { async send(command) { sent.push(command); if (fail) throw Object.assign(new Error('x'), { name: 'NotFound' }); } }, HeadObjectCommand: class { constructor(input) { this.input = input; } } });
  const env = { HC_E2E_TEST_BUCKET: 'humancare-commercial', AWS_S3_BUCKET: 'humancare-commercial', AWS_REGION: 'ap-southeast-2' };
  const argv = ['--key', 'case-documents/2026/11/abc.pdf'];
  assert.strictEqual(await reportStorage.run({ argv, env, sdk: sdk(false), log: quiet }), 0);
  assert.deepStrictEqual(sent.map((c) => c.input), [{ Bucket: 'humancare-commercial', Key: 'case-documents/2026/11/abc.pdf' }]);
  assert.strictEqual(await reportStorage.run({ argv, env, sdk: sdk(true), log: quiet }), 1);
  assert.strictEqual(await reportStorage.run({ argv, env: { ...env, AWS_S3_BUCKET: 'application-bucket' }, sdk: sdk(false), log: quiet }), 1);
  assert.strictEqual(sent.length, 2, 'a wrong bucket is never asked');
  assert.ok(!/PutObject|DeleteObject|CopyObject|GetObject/.test(fs.readFileSync(path.join(dir, 'reportStorage.js'), 'utf8')));
});

// ---- the sequence up to the Deal ----------------------------------------------------------------------------------------------------------------
async function upToDeal({ prisma = submittedDb(), storageExit = 0 } = {}) {
  const steps = buildSequence('stretcher');
  const upTo = steps.slice(0, steps.findIndex((s) => s.id === 'create-deal') + 1).filter((s) => s.id !== 'preflight');
  const calls = [];
  const runDir = tmp();
  const manifest = { target: { travelType: 'stretcher' }, steps: {} };
  const handlers = buildHandlers({
    manifest, runDir, prisma, verify, stack: { web: { url: 'http://localhost:8481' }, envFor: (role) => ({ role }) }, identity: { patientName: NAME }, phone: PHONE, patientUserId: 42, travelType: 'stretcher',
    pdfPath: PDF, log: quiet, workersRunning: () => [], ask: async () => 'done',
    spawnStep: async ({ entry, env }) => { calls.push(`spawn:${env.role}:${path.basename(entry)}`); return { code: env.role === 'storage' ? storageExit : 0 }; },
    manualRequest: { handoff: async (options) => { calls.push('by-hand'); assert.deepStrictEqual([options.userId, options.patientName, options.phone, options.pdfPath, options.webUrl], [42, NAME, PHONE, PDF, 'http://localhost:8481']); return { requestId: 7, referenceNumber: 'REQ-1300', reportSha256: SHA }; } },
  });
  const asked = [];
  const ask = async (question) => { const approval = /"(APPROVE [^"]+)"/.exec(question)[1]; asked.push(approval.split(' ')[1]); return approval; };
  let error = null;
  await engine.runSequence({ steps: upTo, handlers, runDir, manifest, ask, workersRunning: () => [], log: quiet }).catch((err) => { error = err; });
  return { calls, asked, manifest, error, upTo };
}

test('sequence: request checks, then the bucket check, and only then the Deal approval', async () => {
  const world = await upToDeal({ storageExit: 1 });
  assert.deepStrictEqual(world.upTo.map((s) => s.id), ['submit', 'verify-submitted', 'create-deal']);
  assert.strictEqual(world.error.code, 'report_not_in_test_bucket');
  assert.deepStrictEqual(world.calls, ['by-hand', 'spawn:storage:reportStorage.js']);
  assert.deepStrictEqual(world.asked, ['submit'], 'no Deal approval is even asked');
  assert.strictEqual(world.manifest.steps['create-deal'], undefined);
});

test('sequence: a failed record check stops before the bucket check and any Deal step', async () => {
  const world = await upToDeal({ prisma: submittedDb({ cases: [caseRecord({ documents: [document({ sha256: 'f'.repeat(64) })] })] }) });
  assert.strictEqual(world.error.code, 'report_is_not_the_synthetic_file');
  assert.deepStrictEqual(world.calls, ['by-hand']);
});

test('manual steps: every patient and Admin action is asked for and needs "done"; payments are read afterwards', async () => {
  const asked = [];
  const read = [];
  const manifest = { target: { caseId: 300, caseReference: 'REQ-1300' } };
  const handlers = buildHandlers({ manifest, runDir: tmp(), prisma: {}, stack: { web: { url: 'http://localhost:8481' }, portalUrl: 'http://localhost:3200' }, workersRunning: () => [], log: quiet,
    verify: { openPayment: async () => { read.push('payment'); return { paymentId: 5, orderId: 'order_x' }; } }, ask: async (q) => { asked.push(q); return 'done'; } });
  for (const id of ['admin-sign-in', 'patient-sees-1', 'patient-accept']) await handlers[id]({ id });
  for (const [id, outcome] of [['pay-fail', 'failed'], ['pay-success', 'captured']]) await handlers[id]({ id, outcome });
  assert.deepStrictEqual(read, ['payment', 'payment']);
  for (const [index, text] of [[0, 'http://localhost:3200/cases/300'], [1, 'view the quotation PDF'], [2, 'ACCEPT'], [3, 'FAIL'], [4, 'SUCCESSFUL']]) assert.ok(asked[index].includes(text) && asked[index].includes('Type "done"'), text);
  const refused = buildHandlers({ manifest, runDir: tmp(), prisma: {}, stack: { web: { url: 'w' } }, workersRunning: () => [], log: quiet, verify: {}, ask: async () => 'no' });
  await assert.rejects(refused['patient-accept']({ id: 'patient-accept' }), { code: 'not_confirmed' });
});
