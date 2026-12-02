// Commercial E2E harness: the sequence, approvals, stage commands, the Deal step, verification and the run's ordering. Everything external is a stub: no
// browser, no database, no process is started, no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BACKEND = path.resolve(__dirname, '..', '..');
const dir = path.join(BACKEND, 'scripts', 'synthetic-e2e-orchestrator', 'commercial');
const { buildSequence, TRAVEL_TYPES } = require(path.join(dir, 'sequence'));
const engine = require(path.join(dir, 'engine'));
const steps = require(path.join(dir, 'steps'));
const dealStep = require(path.join(dir, 'dealStep'));
const verify = require(path.join(dir, 'verify'));
const cleanupRecord = require(path.join(dir, 'cleanupRecord'));
const { generateCommercialRunId, buildCommercialIdentity } = require(path.join(dir, 'identity'));
const { orchestrate, buildHandlers, recordCleanup } = require(path.join(dir, 'run'));
const { parseArgs: runnerArgs } = require(path.join(BACKEND, 'src', 'common', 'safety', 'commercial-verification-target'));
const { e2eRecordProblem } = require(path.join(BACKEND, 'src', 'modules', 'bitrix', 'commercial-e2e-identity'));

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-commercial-'));
const ids = (sequence) => sequence.map((s) => s.id);
const before = (list, a, b) => assert.ok(list.indexOf(a) >= 0 && list.indexOf(b) >= 0 && list.indexOf(a) < list.indexOf(b), `${a} before ${b}`);
const approveAll = async (question) => /"(APPROVE [^"]+)"/.exec(question)[1];

test('both travel types: payment FAILS first, is applied and checked unpaid, then succeeds; completion only after settlement', () => {
  for (const type of ['stretcher', 'wheelchair']) {
    const list = ids(buildSequence(type));
    const order = ['pay-fail', 'await-failed-webhook', 'webhook-failed', 'verify-unpaid', 'pay-success', 'await-captured-webhook', 'webhook-captured', 'verify-settled', 'replay-webhook', 'complete-case', 'verify-completed'];
    order.reduce((a, b) => { before(list, a, b); return b; });
    before(list, 'early-completion', 'pay-fail');
    before(list, 'create-deal', 'attach');
    before(list, 'verify-invoice', 'pay-fail');
    assert.strictEqual(new Set(list).size, list.length, 'step ids are unique');
  }
});

test('Wheelchair rejects the first quotation and repeats the whole cycle for a replacement; Stretcher does not', () => {
  const list = ids(buildSequence('wheelchair'));
  const cycle = (n) => ['quotation-upload', 'detect', 'quotation-sync', 'verify-synced', 'quotation-scan', 'verify-content', 'quotation-settle', 'quotation-publish', 'verify-published', 'patient-sees'].map((id) => `${id}-${n}`);
  [...cycle(1), 'patient-reject-1', 'verify-rejected-1', ...cycle(2), 'patient-accept', 'verify-versions', 'verify-invoice'].reduce((a, b) => { before(list, a, b); return b; });
  const stretcher = ids(buildSequence('stretcher'));
  assert.ok(!stretcher.some((id) => /reject|-2$|verify-versions/.test(id)));
  assert.strictEqual(TRAVEL_TYPES.stretcher.requiredService, '2848');
  assert.strictEqual(TRAVEL_TYPES.wheelchair.requiredService, '2850');
});

test('every step that leaves this machine is marked external; no manual or check step is', () => {
  const sequence = buildSequence('wheelchair');
  assert.deepStrictEqual(ids(sequence.filter((s) => s.external)), ['submit', 'create-deal', 'attach', 'detect-1', 'quotation-sync-1', 'quotation-scan-1', 'quotation-publish-1', 'detect-2', 'quotation-sync-2', 'quotation-scan-2', 'quotation-publish-2', 'pay-fail', 'webhook-failed', 'pay-success', 'webhook-captured']);
  for (const s of sequence.filter((x) => x.kind === 'stage' || x.kind === 'deal')) assert.ok(s.external, s.id);
});

test('approval needs the exact phrase naming the step and target; anything else, or no terminal, refuses', async () => {
  const step = { id: 'attach', title: 'Attach' };
  const target = { caseReference: 'REQ-1300', dealId: '9001' };
  assert.strictEqual(engine.approvalPhrase(step, target), 'APPROVE attach REQ-1300 9001');
  await engine.requireApproval({ step, target, ask: async () => ' APPROVE attach REQ-1300 9001 ', log: quiet });
  for (const answer of ['y', 'yes', '', 'APPROVE attach REQ-1300 9002', 'approve attach REQ-1300 9001', null]) {
    await assert.rejects(engine.requireApproval({ step, target, ask: async () => answer, log: quiet }), { code: 'approval_refused' });
  }
  await assert.rejects(engine.requireApproval({ step, target, ask: null, log: quiet }), { code: 'approval_unavailable' });
});

test('the engine: approval and worker check before an external step; a refusal runs nothing; the manifest records and resumes', async () => {
  const runDir = tmp();
  const calls = [];
  const sequence = [{ id: 'a', kind: 'check', title: 'a' }, { id: 'b', kind: 'stage', title: 'b', external: true }, { id: 'c', kind: 'check', title: 'c' }];
  const handlers = { check: async (s) => { calls.push(s.id); }, stage: async (s) => { calls.push(s.id); } };
  const run = (over = {}) => engine.runSequence({ steps: sequence, handlers, runDir, manifest: over.manifest || { runId: 'x', target: {} }, ask: approveAll, workersRunning: () => [], log: quiet, ...over });

  await assert.rejects(run({ ask: async () => 'no' }), { code: 'approval_refused' });
  assert.deepStrictEqual(calls, ['a']);
  assert.strictEqual(engine.readManifest(runDir).steps.b.status, 'not_run');
  calls.length = 0;
  await assert.rejects(run({ manifest: { runId: 'x', target: {} }, workersRunning: () => [77] }), { code: 'background_worker_running' });
  assert.deepStrictEqual(calls, [], 'not even the first step starts beside another worker');
  calls.length = 0;
  await assert.rejects(run({ handlers: { ...handlers, stage: async () => { throw Object.assign(new Error('x'), { code: 'boom' }); } } }), { code: 'boom' });
  assert.strictEqual(engine.readManifest(runDir).steps.b.status, 'failed_after_start');
  assert.strictEqual(engine.readManifest(runDir).steps.c, undefined, 'nothing after the failure');
  calls.length = 0;
  await run({ manifest: engine.readManifest(runDir) });
  assert.deepStrictEqual(calls, ['b', 'c'], 'completed steps are not repeated');
});

const TARGET = { caseId: 300, caseReference: 'REQ-1300', requestId: 300, patientId: 12, travelType: 'wheelchair', dealId: '9001', paymentId: 5, invoiceId: 6, eventId: 41 };

test('the runner commands are ones the existing runners accept; --once needs the worker check', () => {
  for (const [stage, extra] of [['attach', {}], ['detect', { '--expect-stage': { key: 'expectStage', required: true, test: (v) => v === 'UC_R55CKV' } }],
    ['sync', { '--stage': { key: 'stage', required: true, test: (v) => v === 'sync' } }], ['scan', { '--stage': { key: 'stage', required: true, test: (v) => v === 'scan' } }], ['publish', { '--stage': { key: 'stage', required: true, test: (v) => v === 'publish' } }],
    ['webhook', { '--payment-id': { key: 'paymentId', required: true, test: Boolean }, '--invoice-id': { key: 'invoiceId', required: true, test: Boolean } }]]) {
    const readiness = steps.runnerCommand(stage, TARGET);
    assert.ok(fs.existsSync(path.join(BACKEND, readiness.entry)), readiness.entry);
    assert.strictEqual(runnerArgs(readiness.args, extra).execute, false);
    assert.throws(() => steps.runnerCommand(stage, TARGET, { execute: true }), { code: 'workers_not_checked' });
    const once = runnerArgs(steps.runnerCommand(stage, TARGET, { execute: true, workersChecked: true }).args, extra);
    assert.deepStrictEqual([once.execute, once.ackWorkerStopped, once.serviceKey, once.dealId], [true, true, 'commercialair_wheelchair', '9001']);
  }
  assert.throws(() => steps.runnerCommand('attach', { ...TARGET, dealId: null }), { code: 'target_incomplete' });
  assert.ok(!Object.values(steps.RUNNERS).some((entry) => /dispatch-deal-event|src\/worker\.js/.test(entry)));
});

test('the run identity is one the server accepts', () => {
  const runId = generateCommercialRunId(() => Date.parse('2026-11-27T00:00:00Z'));
  assert.match(runId, /^RUN-20261127-[a-f0-9]{6}$/);
  const identity = buildCommercialIdentity(runId, '+919999999999');
  assert.strictEqual(identity.patientName, `E2E-TEST ${runId}`);
  assert.strictEqual(e2eRecordProblem({ serviceKey: 'commercialair_stretcher', patientName: identity.patientName }, { BITRIX_COMMERCIAL_E2E_RUN_ID: runId }), null);
});

// ---- the Deal step -----------------------------------------------------------------------------------------------------------------------------
const NAME = 'E2E-TEST RUN-20261127-abc123';
const DEAL_ENV = {
  NODE_ENV: 'development', DATABASE_URL: 'mysql://a:b@localhost:3306/humancare_dev', BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-abc123',
  BITRIX24_WEBHOOK_URL: 'https://portal.example.invalid/rest/1/x/', BITRIX_ALLOWED_PORTAL_HOST: 'portal.example.invalid',
};
const DEAL = { ID: '9001', CATEGORY_ID: '0', UF_CRM_1795176618: 'REQ-1300', UF_CRM_6A2FB92FE1881: ['2850'], UF_CRM_1795169868: NAME };

function dealWorld({ status = 'pending', dealId = null, patientName = NAME } = {}) {
  const event = { id: 41, caseId: 300, eventType: 'bitrix.deal.create', status, lastError: null };
  const link = { bitrixDealId: dealId };
  const request = { serviceKey: 'commercialair_wheelchair', referenceNumber: 'REQ-1300', patientName };
  const prisma = {
    $queryRaw: async () => [{ db: 'humancare_dev' }],
    integrationOutbox: { findUnique: async () => ({ ...event }) },
    case: { findUnique: async () => ({ id: 300, referenceNumber: 'REQ-1300', serviceRequest: request, bitrixDealLink: { ...link } }) },
  };
  const complete = () => { event.status = 'completed'; link.bitrixDealId = '9001'; };
  const calls = { dispatch: [], worker: [] };
  const deps = {
    gateway: () => ({}),
    api: { getDeal: async () => ({ status: 'ok', deal: { ...DEAL } }) },
    runWorker: async (options) => { calls.worker.push(options.scope); complete(); return { claimed: 1 }; },
    dispatch: async (options) => { calls.dispatch.push(options.execute); if (!options.execute) return { outcome: 'dry_run', ready: true }; complete(); return { outcome: 'completed' }; },
  };
  return { prisma, deps, calls };
}
const dealArgs = (mode) => ['--mode', mode, '--event-id', '41', '--case-reference', 'REQ-1300', '--travel-type', 'wheelchair'];
const runDeal = (world, mode, env = DEAL_ENV) => dealStep.run({ argv: dealArgs(mode), env, prisma: world.prisma, deps: world.deps, log: quiet });

test('Deal step: check writes nothing; create dispatches once and reads the Deal back', async () => {
  const world = dealWorld();
  assert.strictEqual(await runDeal(world, 'check'), 0);
  assert.deepStrictEqual(world.calls.dispatch, [false]);
  assert.strictEqual(await runDeal(world, 'create'), 0);
  assert.deepStrictEqual(world.calls.dispatch, [false, true]);
  assert.deepStrictEqual(world.calls.worker, []);
  const worldwide = dealWorld();
  worldwide.prisma.$queryRaw = async () => [{ db: 'humancare_worldwide_dev' }];
  assert.strictEqual(await runDeal(worldwide, 'check', { ...DEAL_ENV, DATABASE_URL: 'mysql://a:b@localhost:3306/humancare_worldwide_dev' }), 0);
  const wrong = dealWorld();
  wrong.deps.api.getDeal = async () => ({ status: 'ok', deal: { ...DEAL, UF_CRM_1795169868: 'Asha Rao' } });
  assert.strictEqual(await runDeal(wrong, 'create'), 2);
});

test('Deal step refuses without the allowlist, HTTPS, the run id, development, the right database, travel type or patient name', async () => {
  for (const over of [{ BITRIX_ALLOWED_PORTAL_HOST: '' }, { BITRIX_ALLOWED_PORTAL_HOST: 'other.invalid' }, { BITRIX24_WEBHOOK_URL: 'http://portal.example.invalid/rest/' },
    { BITRIX_COMMERCIAL_E2E_RUN_ID: '' }, { NODE_ENV: 'production' }, { NODE_ENV: 'production', DATABASE_URL: 'mysql://a:b@localhost:3306/humancare_worldwide_dev' },
    { BITRIX_PRODUCTION_DATA_ENABLED: 'true' }, { DATABASE_URL: 'mysql://a:b@localhost/humancare_test' }, { DATABASE_URL: 'mysql://a:b@localhost/humancare_production' },
    { DATABASE_URL: 'mysql://a:b@localhost/humancare_unknown' }, { DATABASE_URL: 'mysql://a:b@db.example.com/humancare_worldwide_dev' }]) {
    const world = dealWorld();
    assert.strictEqual(await runDeal(world, 'create', { ...DEAL_ENV, ...over }), 1, JSON.stringify(over));
    assert.deepStrictEqual(world.calls.dispatch, []);
  }
  for (const db of ['humancare_production', 'humancare_test', 'humancare_unknown', 'HUMANCARE_WORLDWIDE_DEV']) {
    const world = dealWorld();
    world.prisma.$queryRaw = async () => [{ db }];
    assert.strictEqual(await runDeal(world, 'create'), 1, db);
    assert.deepStrictEqual(world.calls.dispatch, []);
  }
  for (const world of [dealWorld({ patientName: 'E2E-TEST RUN-20261127-zzz999' })]) {
    assert.strictEqual(await runDeal(world, 'create'), 1);
    assert.deepStrictEqual(world.calls.dispatch, []);
  }
  assert.strictEqual(dealStep.parseArgs(['--mode', 'create', '--event-id', '41', '--case-reference', 'CASE-1', '--travel-type', 'wheelchair']), null);
});

test('resume: one worker pass scoped to exactly that event, then the readback; never for a finished or linked one', async () => {
  for (const status of ['processing', 'ambiguous', 'pending']) {
    const world = dealWorld({ status });
    assert.strictEqual(await runDeal(world, 'resume'), 0, status);
    assert.deepStrictEqual(world.calls.worker, [{ caseIds: [300], eventIds: [41], serviceKey: 'commercialair_wheelchair' }]);
    assert.deepStrictEqual(world.calls.dispatch, []);
  }
  for (const over of [{ status: 'completed' }, { status: 'failed' }]) {
    const world = dealWorld(over);
    assert.strictEqual(await runDeal(world, 'resume'), 1, JSON.stringify(over));
    assert.deepStrictEqual(world.calls.worker, []);
  }
  const linkedElsewhere = dealWorld({ status: 'processing', dealId: '5' }); // linked, but the Deal read back is not that one
  assert.strictEqual(await runDeal(linkedElsewhere, 'resume'), 2);
  assert.deepStrictEqual(linkedElsewhere.calls.worker, []);
  const stillLeased = dealWorld({ status: 'processing' });
  stillLeased.deps.runWorker = async () => ({ claimed: 0 });
  assert.strictEqual(await runDeal(stillLeased, 'resume'), 2);
});

// ---- verification ------------------------------------------------------------------------------------------------------------------------------
const version = (over) => ({ id: 1, versionNumber: 1, status: 'rejected', storageKey: 'q/1.pdf', bitrixFileId: 'f1', amount: '100.00', currency: 'INR', decidedAt: new Date('2026-11-27'), rejectionReason: 'x', contentFingerprint: 'a', ...over });
const quotationDb = (rows) => ({ caseQuotation: { findMany: async () => rows } });

test('Wheelchair versions: the rejected one must be byte-for-byte unchanged and the accepted one a new version with a new file', async () => {
  const first = version();
  const record = verify.versionRecord(first);
  const replacement = version({ id: 2, versionNumber: 2, status: 'accepted', storageKey: 'q/2.pdf', contentFingerprint: 'b' });
  const target = { caseId: 300 };
  assert.deepStrictEqual(await verify.versions(quotationDb([first, replacement]), target, record), { acceptedQuotationId: 2 });
  await assert.rejects(verify.versions(quotationDb([version({ amount: '90.00' }), replacement]), target, record), { code: 'rejected_version_changed' });
  await assert.rejects(verify.versions(quotationDb([version({ status: 'superseded' }), replacement]), target, record), { code: 'rejected_version_changed' });
  await assert.rejects(verify.versions(quotationDb([first]), target, record), { code: 'replacement_not_a_new_accepted_version' });
  await assert.rejects(verify.versions(quotationDb([first, { ...replacement, contentFingerprint: 'a' }]), target, record), { code: 'replacement_reuses_the_old_file' });
});

test('after the failed payment: unpaid and not completed; after success: one completed payment, settled, not yet completed', async () => {
  const db = (payments, status = 'submitted', invoices = [{ id: 6 }]) => ({
    payment: { findMany: async ({ where }) => payments.filter((p) => !where.status || p.status === where.status) },
    case: { findUnique: async () => ({ status }) }, invoice: { findMany: async () => invoices },
  });
  const target = { caseId: 300, invoiceId: 6 };
  const unpaid = async () => ({ settled: false, code: 'unpaid' });
  const paid = async () => ({ settled: true, code: 'paid' });
  await verify.unpaid(db([{ id: 1, status: 'pending' }]), target, unpaid);
  await assert.rejects(verify.unpaid(db([{ id: 1, status: 'completed' }]), target, unpaid), { code: 'payment_completed_after_a_failure' });
  await assert.rejects(verify.unpaid(db([], 'completed'), target, unpaid), { code: 'case_completed_too_early' });
  await verify.settled(db([{ id: 1, status: 'completed' }]), target, paid);
  await assert.rejects(verify.settled(db([{ id: 1, status: 'completed' }, { id: 2, status: 'completed' }]), target, paid), { code: 'not_exactly_one_completed_payment' });
  await assert.rejects(verify.settled(db([{ id: 1, status: 'completed' }]), target, unpaid), { code: 'not_fully_settled' });
  await assert.rejects(verify.settled(db([{ id: 1, status: 'completed' }], 'completed'), target, paid), { code: 'case_completed_too_early' });
  await assert.rejects(verify.settled(db([{ id: 1, status: 'completed' }], 'submitted', [{}, {}]), target, paid), { code: 'not_exactly_one_invoice' });
});

test('unrelated records: a changed or removed older row is reported, a new row is not', () => {
  const base = { case: { 1: 'a', 2: 'b' }, integrationOutbox: {}, integrationInbox: {}, payment: {}, invoice: {}, bitrixDealLink: {} };
  assert.deepStrictEqual(verify.changedUnrelated(base, { ...base, case: { 1: 'a', 2: 'b', 3: 'new' } }), []);
  assert.deepStrictEqual(verify.changedUnrelated(base, { ...base, case: { 1: 'changed' } }), ['case:1', 'case:2']);
});

test('cleanup record: the Case reference may be cleared only after the file is removed and the Deal ID is retained', () => {
  const record = cleanupRecord.newRecord({ runId: 'RUN-1', travelType: 'stretcher', bucket: 'b', storageKeys: ['k', 'k'], target: { dealId: '9001', caseReference: 'REQ-1' }, deal: { verification: 'verified' } });
  assert.deepStrictEqual(record.storedObjects, ['k']);
  assert.throws(() => cleanupRecord.confirm(record, 'reference-cleared'), { code: 'file_not_removed_yet' });
  const removed = cleanupRecord.confirm(record, 'file-removed');
  assert.ok(cleanupRecord.confirm(removed, 'reference-cleared').referenceClearedAt);
  assert.throws(() => cleanupRecord.confirm({ ...record, dealId: null }, 'file-removed'), { code: 'deal_id_not_recorded' });
  const runsDir = tmp();
  const runDir = path.join(runsDir, 'RUN-20261127-abc123');
  fs.mkdirSync(runDir);
  engine.writeManifest(runDir, { runId: 'RUN-20261127-abc123', target: { dealId: '9001' }, deal: { verification: 'verified' } });
  assert.ok(recordCleanup({ cleanupRecord: 'RUN-20261127-abc123', confirm: 'file-removed' }, { runsDir }, quiet).record.fileRemovedAt);
  assert.throws(() => recordCleanup({ cleanupRecord: '../x' }, { runsDir }, quiet), { code: 'run_id_invalid' });
});

test('every step of both sequences has a handler', () => {
  const handlers = buildHandlers({ manifest: { target: {} }, stack: { web: {} } });
  for (const type of ['stretcher', 'wheelchair']) for (const s of buildSequence(type)) assert.ok(handlers[s.id] || handlers[s.kind], `${type}: ${s.id}`);
});

// ---- ordering of a run -------------------------------------------------------------------------------------------------------------------------
const GOOD_ENV = {
  DATABASE_URL: 'mysql://app:pw@localhost:3306/humancare_dev', BITRIX24_WEBHOOK_URL: 'https://portal.example.invalid/rest/1/t/', BITRIX_ALLOWED_PORTAL_HOST: 'portal.example.invalid',
  AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b', AWS_S3_BUCKET: 'env-bucket', RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'w'.repeat(20),
};

function runWorld(over = {}) {
  const backup = path.join(tmp(), 'dump.sql');
  fs.writeFileSync(backup, 'x');
  const local = { testBucket: 'hc-e2e-test', testRegion: 'ap-south-1', paymentsEnvironmentId: 'e2e-local', tunnel: { type: 'quick', publicUrl: 'https://abc.trycloudflare.com/' }, backupFile: backup, backupRestoreVerified: true, attachAdminId: 3, autoPublishAdminId: 2 };
  const calls = [];
  const note = (name, value) => async () => { calls.push(name); return value; };
  const deps = {
    readEnvFile: () => GOOD_ENV, readLocal: () => local, workersRunning: () => [], ask: approveAll, log: quiet,
    createPolicy: note('policy', { policy: {}, selfTest: Promise.resolve({ ok: true }) }), openDatabase: note('database', { user: { count: async () => 0 } }), clamavReady: note('clamav', true), publisherProblem: async () => null,
    startStack: async () => { calls.push('stack'); return { web: { url: 'w' }, egress: {}, gate: {}, stopAll: note('stop') }; },
    assertGate: note('gate', { checks: [] }), recoverOrphans: () => ({ terminated: [], unresolved: [], unverified: [] }), signals: new (require('events'))(), exit: () => {},
    createRegistry: () => ({ add: () => {}, ended: () => {}, snapshot: () => {}, terminate: () => {}, close: () => {} }),
    spawnStep: note('spawn', { code: 0 }),
    verify: () => ({ unrelatedSnapshot: note('snapshot', {}) }),
    fixtures: { generateSyntheticPdf: async () => 'x.pdf' },
    safety: { tryAcquirePhoneLock: () => 'lock', releasePhoneLock: () => { calls.push('unlock'); } },
    ...over,
  };
  const base = { runsDir: tmp(), locksDir: tmp(), loadPhonePool: () => ({ numbers: ['+910000000000'], testCode: '000000' }) };
  return { calls, deps, base, local };
}

test('a failed preflight, a running worker or no terminal starts nothing', async () => {
  const bad = runWorld();
  bad.local.testBucket = 'env-bucket';
  await assert.rejects(orchestrate({ travelType: 'stretcher' }, bad.base, bad.deps), { code: 'preflight_failed' });
  const busy = runWorld({ workersRunning: () => [9] });
  await assert.rejects(orchestrate({ travelType: 'stretcher' }, busy.base, busy.deps), { code: 'background_worker_running' });
  const noTerminal = runWorld({ ask: null });
  await assert.rejects(orchestrate({ travelType: 'stretcher' }, noTerminal.base, noTerminal.deps), { code: 'approval_unavailable' });
  for (const world of [bad, busy, noTerminal]) assert.deepStrictEqual(world.calls, []);
  await assert.rejects(orchestrate({ travelType: 'sofa' }, bad.base, bad.deps), { code: 'travel_type_invalid' });
  await assert.rejects(orchestrate({ travelType: 'stretcher', headless: true }, bad.base, bad.deps), { code: 'headless_refused' });
});

test('gate-only starts the isolated stack and stops it: no phone, browser, step or snapshot', async () => {
  const world = runWorld();
  assert.strictEqual((await orchestrate({ travelType: 'wheelchair', gateOnly: true }, world.base, world.deps)).exitCode, 0);
  assert.deepStrictEqual(world.calls, ['policy', 'database', 'clamav', 'stack', 'gate', 'stop']);
});

test('without ClamAV nothing starts; a refused approval opens no browser and everything is stopped', async () => {
  const noScanner = runWorld({ clamavReady: async () => false });
  await assert.rejects(orchestrate({ travelType: 'stretcher' }, noScanner.base, noScanner.deps), { code: 'clamav_not_ready' });
  assert.ok(!noScanner.calls.includes('stack'));
  const tunnelRefused = runWorld({ ask: async () => 'no' });
  await assert.rejects(orchestrate({ travelType: 'stretcher' }, tunnelRefused.base, tunnelRefused.deps), { code: 'approval_refused' });
  assert.ok(!tunnelRefused.calls.includes('journey'));
  assert.ok(tunnelRefused.calls.includes('stop'));
  let asked = 0;
  const registerRefused = runWorld({ ask: async (q) => { asked += 1; return asked === 1 ? approveAll(q) : 'no'; } });
  await assert.rejects(orchestrate({ travelType: 'stretcher' }, registerRefused.base, registerRefused.deps), { code: 'approval_refused' });
  assert.ok(!registerRefused.calls.includes('journey') && !registerRefused.calls.includes('spawn'));
  assert.ok(registerRefused.calls.includes('stop') && registerRefused.calls.includes('unlock'));
});

// Registration and code entry are the shared browserJourney.js steps. Their texts are read from that file and matched against what the app really shows,
// the way Playwright matches: exact is case-sensitive and whole; otherwise case-insensitive substring. A new literal there must be listed here.
test('app texts: every registration and code-entry selector matches the app\'s English strings', () => {
  const read = (...parts) => fs.readFileSync(path.join(BACKEND, ...parts), 'utf8');
  const mobile = (...parts) => read('..', 'apps', 'mobile', 'src', ...parts);
  const i18n = JSON.parse(mobile('data', 'i18n.json'));
  const english = i18n.EN || i18n.en || i18n;
  const journeySource = read('scripts', 'synthetic-e2e-orchestrator', 'browserJourney.js');
  const region = journeySource.slice(journeySource.indexOf('const pickCountry'), journeySource.indexOf('if (afterRegistration)'));

  const selectors = [
    ...[...region.matchAll(/getBy(?:Label|Placeholder|Text)\('([^']+)'(?:, \{ exact: (true|false) \})?\)/g)].map((m) => ({ text: m[1], exact: m[2] === 'true' })),
    ...[...region.matchAll(/\bpick\('([^']+)', '([^']+)'\)/g)].flatMap((m) => [{ text: m[1], exact: true }, { text: m[2], exact: true }]),
    ...[...region.matchAll(/\bpickCountry\(\/\^([A-Za-z]+)\//g)].map((m) => ({ text: m[1], exact: false })),
  ];

  // What each selector is looking for: an i18n key, or a text written in the screen itself.
  const keys = {
    'search country or code': 'country_picker_search', 'first name': 'field_first_name', 'last name': 'field_last_name', 'select gender': 'gender_placeholder', male: 'gender_male',
    nationality: 'field_nationality', 'mobile number': 'field_mobile_number', 'create a password': 'ph_create_password', 're-enter your password': 'ph_reenter_password',
    'create account': 'register_btn', 'verify & continue': 'otp_verify_btn',
  };
  const written = { 'you@example.com': mobile('app', 'register.js'), 'by submitting the above information': mobile('components', 'SignupConsents.js') };

  const seen = new Set();
  for (const { text, exact } of selectors) {
    const id = text.toLowerCase();
    seen.add(id);
    if (written[id] !== undefined) {
      assert.ok(written[id].includes(text), `"${text}" is not written in the screen`);
      continue;
    }
    assert.ok(keys[id], `selector "${text}" is not listed in this test`);
    const shown = english[keys[id]];
    assert.strictEqual(typeof shown, 'string', `app text ${keys[id]} not found`);
    assert.ok(exact ? shown === text : shown.toLowerCase().includes(id), `selector "${text}"${exact ? ' (exact)' : ''} does not match the app's "${shown}" (${keys[id]})`);
  }
  assert.deepStrictEqual([...seen].sort(), [...Object.keys(keys), ...Object.keys(written)].sort(), 'a listed selector was not found in browserJourney.js');
  // The mobile input is labelled by that key.
  assert.ok(mobile('components', 'NationalityPhone.js').includes("accessibilityLabel={t('field_mobile_number')}"));
});

// ---- the genuine Operations quotation: source integrity, content, and automatic publication ------------------------------------------------------
const quotationPdf = require(path.join(dir, 'quotationPdf'));
const RUN_ID = 'RUN-20261127-abc123';
const PATIENT = `E2E-TEST ${RUN_ID}`;
const sha256 = (bytes) => require('crypto').createHash('sha256').update(bytes).digest('hex');
// Files that only START as a PDF: nothing reads further, so no wording, text layer or amount can matter.
const OPAQUE = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 255, 17, 128]), Buffer.from(' no text, not even a document')]);
const quotePdf = () => OPAQUE;

test('the quotation\'s content is not checked: any file that is a PDF is accepted, with only its path asked for', async () => {
  assert.deepStrictEqual(Object.keys(quotationPdf).sort(), ['MAX_BYTES', 'readSource']);
  const folder = tmp();
  for (const [name, bytes] of [['opaque.pdf', OPAQUE], ['broken.pdf', Buffer.from('%PDF-1.7 broken')], ['other.pdf', Buffer.from('%PDF-1.4 Patient: someone else, REQ-9999, RUN-20261127-ffffff, USD 1')]]) {
    const file = path.join(folder, name);
    fs.writeFileSync(file, bytes);
    const manifest = { runId: RUN_ID, patientName: PATIENT, target: { caseReference: 'REQ-1300' } };
    const asked = [];
    const answers = ['done', file];
    const handlers = buildHandlers({ manifest, runDir: folder, stack: { web: {} }, travelType: 'stretcher', log: quiet, workersRunning: () => [], ask: async (q) => { asked.push(q); return answers.shift(); } });
    await handlers['quotation-upload-1']({ id: 'quotation-upload-1', title: 'u' });
    assert.deepStrictEqual(manifest.quotations, { 1: { sourcePath: file, sha256: sha256(bytes), sizeBytes: bytes.length } });
    assert.strictEqual(asked.length, 2, 'no reference or other value from the document is asked for');
    const checked = await verify.content({ caseQuotation: { findMany: async () => [quotationRow({ sha256: sha256(bytes) })] } }, { caseId: 1 }, 1, { source: manifest.quotations[1] });
    assert.deepStrictEqual(checked, { quotationId: 104 });
  }
});

test('the source copy must be a local PDF file', () => {
  const folder = tmp();
  const file = path.join(folder, 'q.pdf');
  fs.writeFileSync(file, '%PDF-1.7 x');
  assert.strictEqual(quotationPdf.readSource(`"${file}"`).sha256, sha256('%PDF-1.7 x'));
  fs.writeFileSync(path.join(folder, 'q.txt'), 'hello');
  for (const [value, code] of [['q.pdf', 'source_path_not_absolute'], [path.join(folder, 'no.pdf'), 'source_file_missing'], [folder, 'source_file_unusable'], [path.join(folder, 'q.txt'), 'source_file_not_a_pdf']]) {
    assert.throws(() => quotationPdf.readSource(value), { code }, code);
  }
});

const quotationRow = (over = {}) => ({ id: 104, versionNumber: 1, status: 'draft', scanStatus: 'clean', sha256: 'a'.repeat(64), storageKey: 'quotations/case-1/x.pdf', amount: '100000.000', currency: 'INR', validationError: null, ...over });
const codeOf = async (run) => run.then(() => null, (err) => err.code);

test('verify-synced: the stored file must be the source file, with a positive amount; the storage key is recorded either way', async () => {
  const mine = 'a'.repeat(64);
  const check = async (rows, source = mine, round = 1) => {
    const keys = [];
    const code = await codeOf(verify.synced({ caseQuotation: { findMany: async () => rows } }, { caseId: 1 }, round, source, (k) => keys.push(k)));
    assert.deepStrictEqual(keys, rows.length ? ['quotations/case-1/x.pdf'] : []);
    return code;
  };
  assert.strictEqual(await check([quotationRow()]), null);
  assert.strictEqual(await check([quotationRow({ sha256: 'b'.repeat(64) })]), 'stored_file_differs_from_source');
  assert.strictEqual(await check([quotationRow({ amount: '0.000' })]), 'quotation_amount_or_currency_invalid');
  assert.strictEqual(await check([quotationRow({ currency: null })]), 'quotation_amount_or_currency_invalid');
  assert.strictEqual(await check([]), 'no_new_draft_quotation');
  assert.strictEqual(await check([quotationRow({ status: 'published' })]), 'no_new_draft_quotation');
  assert.strictEqual(await check([quotationRow()], mine, 2), 'no_new_draft_quotation');
  assert.strictEqual(await check([quotationRow()], null), 'source_quotation_pdf_unknown');
});

test('verify-content: needs a clean scan and the unchanged source file, stored byte for byte', async () => {
  const bytes = quotePdf();
  const file = path.join(tmp(), 'q.pdf');
  fs.writeFileSync(file, bytes);
  const source = { sourcePath: file, sha256: sha256(bytes) };
  const run = (over = {}, from = source) => verify.content({ caseQuotation: { findMany: async () => [quotationRow({ sha256: source.sha256, ...over })] } }, { caseId: 1 }, 1, { source: from });
  assert.deepStrictEqual(await run(), { quotationId: 104 });
  assert.strictEqual(await codeOf(run({ scanStatus: 'pending' })), 'no_clean_scanned_draft');
  assert.strictEqual(await codeOf(run({ scanStatus: 'infected' })), 'no_clean_scanned_draft');
  assert.strictEqual(await codeOf(run({ sha256: 'b'.repeat(64) })), 'source_file_changed');
  assert.strictEqual(await codeOf(run({}, null)), 'source_quotation_pdf_unknown');
  fs.writeFileSync(file, '%PDF-1.7 replaced');
  assert.strictEqual(await codeOf(run()), 'source_file_changed');
  fs.writeFileSync(file, 'no longer a PDF');
  assert.strictEqual(await codeOf(run()), 'source_file_not_a_pdf');
  fs.rmSync(file);
  assert.strictEqual(await codeOf(run()), 'source_file_missing');
});

test('verify-published: only a publication the application made itself, with evidence and one notification', async () => {
  const sha = 'a'.repeat(64);
  const by = (action, over = {}) => ({ action, actorType: 'system', source: 'quotation_auto', actorId: '2', afterData: { sha256: sha }, ...over });
  const run = ({ rows = [quotationRow({ status: 'published' })], audits = [by('quotation.confirmed'), by('quotation.published')], blocked = [], notices = [{ id: 1 }] } = {}) => verify.published({
    caseQuotation: { findMany: async () => rows },
    auditLog: { findMany: async ({ where }) => (where.action === 'quotation.auto_publish_blocked' ? blocked : audits) },
    notification: { findMany: async () => notices },
  }, { caseId: 1 }, 1, { sourceSha256: sha, adminId: 2 });
  assert.strictEqual((await run()).quotationId, 104);
  const person = { actorType: 'admin', source: 'admin_portal' };
  assert.strictEqual(await codeOf(run({ audits: [by('quotation.confirmed'), by('quotation.published', person)] })), 'not_published_automatically');
  assert.strictEqual(await codeOf(run({ audits: [by('quotation.confirmed', person), by('quotation.published')] })), 'not_published_automatically');
  assert.strictEqual(await codeOf(run({ audits: [by('quotation.published')] })), 'not_published_automatically');
  assert.strictEqual(await codeOf(run({ audits: [by('quotation.confirmed'), by('quotation.published', { actorId: '9' })] })), 'not_published_automatically');
  assert.strictEqual(await codeOf(run({ audits: [by('quotation.confirmed'), by('quotation.published', { afterData: {} })] })), 'publication_evidence_missing');
  assert.strictEqual(await codeOf(run({ notices: [] })), 'not_exactly_one_notification');
  assert.strictEqual(await codeOf(run({ rows: [quotationRow({ status: 'published', sha256: 'b'.repeat(64) })] })), 'published_file_is_not_the_source');
  await assert.rejects(run({ rows: [quotationRow()], blocked: [{ reasonCode: 'stage_not_quoted' }] }), /blocked \(stage_not_quoted\)/);
});

test('the settle wait counts from the scan', async () => {
  const scannedAt = new Date('2030-01-01T00:00:00Z');
  const prisma = { caseQuotation: { findMany: async () => [quotationRow({ createdAt: new Date('2029-12-31T00:00:00Z'), scannedAt })] } };
  assert.strictEqual(await verify.settleRemaining(prisma, { caseId: 1 }, 125, +scannedAt + 100000), 25000);
  assert.strictEqual(await verify.settleRemaining(prisma, { caseId: 1 }, 125, +scannedAt + 200000), 0);
});

test('the upload step records only a PDF file, a replacement must differ, and it gives up after three attempts', async () => {
  const folder = tmp();
  const good = path.join(folder, 'good.pdf');
  const second = path.join(folder, 'second.pdf');
  const text = path.join(folder, 'note.txt');
  fs.writeFileSync(good, quotePdf());
  fs.writeFileSync(second, '%PDF-1.7 revised');
  fs.writeFileSync(text, 'hello');
  const upload = async (answers, { round = 1, quotations } = {}) => {
    const manifest = { runId: RUN_ID, patientName: PATIENT, target: { caseReference: 'REQ-1300' }, ...(quotations && { quotations }) };
    const handlers = buildHandlers({ manifest, runDir: folder, stack: { web: {} }, travelType: 'wheelchair', log: quiet, workersRunning: () => [], ask: async () => answers.shift() });
    const code = await codeOf(handlers[`quotation-upload-${round}`]({ id: `quotation-upload-${round}`, title: 'u' }));
    return { code, manifest };
  };
  const ok = await upload(['done', good]);
  assert.deepStrictEqual([ok.code, ok.manifest.quotations[1].sha256], [null, sha256(fs.readFileSync(good))]);
  assert.strictEqual((await upload(['done', text, good])).code, null);
  const refused = await upload(['done', text, path.join(folder, 'none.pdf'), 'q.pdf']);
  assert.deepStrictEqual([refused.code, refused.manifest.quotations], ['quotation_source_not_accepted', undefined]);
  const first = { 1: ok.manifest.quotations[1] };
  assert.strictEqual((await upload(['done', good, good, good], { round: 2, quotations: first })).code, 'quotation_source_not_accepted');
  assert.strictEqual((await upload(['done', good, second], { round: 2, quotations: first })).code, null);
});

test('a run starts only when the application\'s automatic publication is usable', async () => {
  const world = runWorld({ publisherProblem: async () => 'admin_not_active' });
  await assert.rejects(orchestrate({ travelType: 'stretcher' }, world.base, world.deps), { code: 'auto_publication_unavailable' });
  assert.ok(!world.calls.includes('stack'));
});

test('both travel types check the download between the sync and the scan, for every round', () => {
  for (const [type, rounds] of [['stretcher', [1]], ['wheelchair', [1, 2]]]) {
    const list = ids(buildSequence(type));
    for (const n of rounds) {
      before(list, `quotation-sync-${n}`, `verify-synced-${n}`);
      before(list, `verify-synced-${n}`, `quotation-scan-${n}`);
      before(list, `quotation-scan-${n}`, `verify-content-${n}`);
      before(list, `verify-content-${n}`, `quotation-publish-${n}`);
      before(list, `verify-published-${n}`, `patient-sees-${n}`);
      before(list, `verify-published-${n}`, 'patient-accept');
    }
  }
});
