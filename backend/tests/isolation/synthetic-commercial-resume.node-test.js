// --resume-run: when a stopped Commercial run may be continued, what is preserved, and what the resumed session is allowed to do. Everything external is a
// stub: no database, browser, process or network. The real manifest, step engine, approvals and verification code run on temporary folders.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BACKEND = path.resolve(__dirname, '..', '..');
const dir = path.join(BACKEND, 'scripts', 'synthetic-e2e-orchestrator', 'commercial');
const resume = require(path.join(dir, 'resume'));
const engine = require(path.join(dir, 'engine'));
const { buildSequence } = require(path.join(dir, 'sequence'));
const { resumeRun, main } = require(path.join(dir, 'run'));

const RUN = 'RUN-20261127-abc123';
const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-resume-'));
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const read = (file) => fs.readFileSync(file, 'utf8');
const REPORT = sha('report');

function writeRun(change = () => {}) {
  const runsDir = tmp();
  const runDir = path.join(runsDir, RUN);
  fs.mkdirSync(runDir);
  const sourcePath = path.join(runDir, 'operations-quotation.pdf');
  fs.writeFileSync(sourcePath, 'quotation-1');
  const steps = {};
  for (const step of buildSequence('stretcher')) {
    if (step.id === 'detect-1') break;
    steps[step.id] = { status: 'done', at: '2026-11-27T15:00:00.000Z', ...(step.id === 'verify-attached' && { data: { shareId: 58 } }) };
  }
  steps['detect-1'] = { status: 'failed_after_start', code: 'exit_1', at: '2026-11-27T15:58:00.000Z' };
  const manifest = {
    runId: RUN, travelType: 'stretcher', bucket: 'hc-e2e-test', patientName: `E2E-TEST ${RUN}`, reportSha256: REPORT, quotations: { 1: { reference: 'HWW/Q/1', sha256: sha('quotation-1'), sourcePath } }, storageKeys: ['case-documents/a.pdf'],
    target: { travelType: 'stretcher', requestId: 262, caseId: 260, caseReference: 'REQ-1262', patientId: 166, eventId: 110, dealId: '22236' },
    registration: { userId: 166 }, deal: { dealId: '22236', source: 'created', verification: 'verified', problem: null }, steps,
  };
  change(manifest);
  engine.writeManifest(runDir, manifest);
  fs.writeFileSync(path.join(runDir, 'egress-evidence.jsonl'), '{"original":"evidence"}\n');
  fs.writeFileSync(path.join(runDir, 'gate-report.json'), '{"original":"gate"}');
  fs.writeFileSync(path.join(runDir, 'commercial-pids.json'), '{"original":"pids"}');
  return { runsDir, runDir, manifest };
}

// The database exactly as it is after the report attachment and the detection that wrote nothing.
function records() {
  return {
    request: { id: 262, userId: 166, serviceKey: 'commercialair_stretcher', patientName: `E2E-TEST ${RUN}`, referenceNumber: 'REQ-1262', bitrixLeadId: null, status: 'submitted' },
    carriers: 1, user: { deletedAt: null },
    case: {
      id: 260, serviceRequestId: 262, referenceNumber: 'REQ-1262', corporateId: null, bitrixLeadId: null, status: 'submitted', charterStage: null,
      bitrixDealLink: { bitrixDealId: '22236', profile: 'actual', categoryId: '0', stageId: 'NEW', externalModifiedAt: null },
      documents: [{ id: 215, sha256: REPORT, scanStatus: 'clean' }],
    },
    inbox: [], shares: [{ id: 58, status: 'attached', sourceCaseDocumentId: 215 }],
    events: [{ id: 110, eventType: 'bitrix.deal.create', status: 'completed' }, { id: 111, eventType: 'bitrix.deal.document.attach', status: 'completed' }],
    quotations: [], invoices: [], payments: [],
  };
}
// Read methods only: any write attempt is a TypeError.
const fakeDb = (r) => ({
  serviceRequest: { findUnique: async () => r.request, count: async () => r.carriers }, user: { findUnique: async () => r.user }, case: { findUnique: async () => r.case },
  integrationInbox: { findMany: async () => r.inbox }, bitrixDealDocument: { findMany: async () => r.shares }, integrationOutbox: { findMany: async () => r.events },
  caseQuotation: { findMany: async () => r.quotations }, invoice: { findMany: async () => r.invoices }, payment: { findMany: async () => r.payments },
});

const GOOD_ENV = {
  DATABASE_URL: 'mysql://app:pw@localhost:3306/humancare_dev', BITRIX24_WEBHOOK_URL: 'https://portal.example.invalid/rest/1/t/', BITRIX_ALLOWED_PORTAL_HOST: 'portal.example.invalid',
  AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b', AWS_S3_BUCKET: 'env-bucket', RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'w'.repeat(20),
};

function world(over = {}, db = records()) {
  const backup = path.join(tmp(), 'dump.sql');
  fs.writeFileSync(backup, 'x');
  const local = { testBucket: 'hc-e2e-test', testRegion: 'ap-south-1', paymentsEnvironmentId: 'e2e-local', tunnel: { type: 'quick', publicUrl: 'https://abc.trycloudflare.com/' }, backupFile: backup, backupRestoreVerified: true, attachAdminId: 3, autoPublishAdminId: 2 };
  const calls = [];
  const asked = [];
  const note = (name, value) => async () => { calls.push(name); return value; };
  const deps = {
    readEnvFile: () => GOOD_ENV, readLocal: () => local, workersRunning: () => [], log: quiet,
    ask: async (question) => { asked.push(question); const phrase = /"(APPROVE [^"]+)"/.exec(question); return phrase ? phrase[1] : 'done'; },
    createPolicy: note('policy', { policy: {}, selfTest: Promise.resolve({ ok: true }) }), openDatabase: note('database', fakeDb(db)), clamavReady: note('clamav', true), publisherProblem: async () => null,
    startStack: async ({ runDir }) => {
      calls.push(`stack:${path.basename(runDir)}`);
      fs.writeFileSync(path.join(runDir, 'egress-evidence.jsonl'), ''); // what the real stack does first
      return { web: { url: 'w' }, portalUrl: 'p', egress: {}, gate: {}, envFor: () => ({}), stopAll: note('stop') };
    },
    assertGate: note('gate', { checks: [] }), recoverOrphans: () => { calls.push('recover'); return { terminated: [], unresolved: [], unverified: [] }; },
    signals: new (require('events'))(), exit: () => {},
    createRegistry: () => ({ add: () => {}, ended: () => {}, snapshot: () => {}, terminate: () => {}, close: () => {} }),
    spawnStep: async ({ entry, args }) => { calls.push(`spawn:${path.basename(entry)}${args.includes('--once') ? ':once' : ''}`); return { code: 0, lines: [] }; },
    // The real checks, over the same fake database: the first one after the download stops these tests (there is no quotation).
    verify: () => ({ ...require(path.join(dir, 'verify')), unrelatedSnapshot: note('snapshot', {}) }),
    ...over,
  };
  return { calls, asked, deps };
}

const session = (runDir) => fs.readdirSync(runDir).filter((n) => n.startsWith('resume-'));

test('a complete manifest stopped at detect-1 may be resumed, and only the steps from there on exist for it', () => {
  const { runDir, manifest } = writeRun();
  assert.deepStrictEqual(resume.manifestProblems(manifest, { runId: RUN, runDir }), []);
  const list = resume.resumeSteps('stretcher').map((s) => s.id);
  assert.strictEqual(list[0], 'detect-1');
  assert.strictEqual(list.length, 25);
  for (const never of ['preflight', 'submit', 'verify-submitted', 'create-deal', 'verify-deal', 'attach', 'verify-attached', 'quotation-upload-1']) assert.ok(!list.includes(never), never);
  assert.ok(list.indexOf('quotation-sync-1') < list.indexOf('verify-synced-1') && list.indexOf('verify-synced-1') < list.indexOf('quotation-scan-1'));
});

test('an invalid or incomplete manifest is refused, with nothing started or written', async () => {
  const cases = [
    [(m) => { delete m.target.dealId; }, 'manifest_target_incomplete'],
    [(m) => { m.runId = 'RUN-20261127-zzz999'; }, 'manifest_run_id_mismatch'],
    [(m) => { m.patientName = 'Asha Rao'; }, 'manifest_patient_name_unexpected'],
    [(m) => { m.registration.userId = 7; }, 'manifest_registration_mismatch'],
    [(m) => { m.deal.verification = 'pending'; }, 'manifest_deal_not_verified'],
    [(m) => { delete m.reportSha256; }, 'manifest_report_digest_missing'],
    [(m) => { delete m.quotations; }, 'manifest_quotation_source_missing'],
    [(m) => { m.quotations[1].sha256 = sha('another file'); }, 'quotation_source_missing_or_changed'],
    [(m) => { m.storageKeys = []; }, 'manifest_storage_keys_missing'],
    [(m) => { delete m.steps.attach; }, 'manifest_earlier_step_not_done'],
    [(m) => { m.steps['detect-1'].status = 'done'; }, 'not_stopped_at_detect_1'],
    [(m) => { m.steps['quotation-sync-1'] = { status: 'done' }; }, 'later_steps_already_recorded'],
    [(m) => { m.resume = { at: 'earlier' }; }, 'run_already_resumed'],
    [(m) => { m.outcome = 'passed'; }, 'run_already_finished'],
    [(m) => { m.travelType = 'sofa'; }, 'manifest_travel_type_invalid'],
  ];
  for (const [change, code] of cases) {
    const { runsDir, runDir } = writeRun(change);
    const before = fs.readdirSync(runDir).sort();
    const w = world();
    await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, w.deps), (err) => err.code === 'resume_refused' && err.problems.includes(code), code);
    assert.deepStrictEqual(w.calls, [], code);
    assert.deepStrictEqual(fs.readdirSync(runDir).sort(), before, code);
  }
  await assert.rejects(resumeRun({ resumeRun: 'RUN-20261127-missing' }, { runsDir: tmp() }, world().deps), { code: 'manifest_unreadable' });
  await assert.rejects(resumeRun({ resumeRun: '../x' }, { runsDir: tmp() }, world().deps), { code: 'run_id_invalid' });
});

test('any record that no longer matches refuses the resume, payment activity included', async () => {
  const cases = [
    [(r) => { r.request.patientName = 'Asha Rao'; }, 'request_mismatch'],
    [(r) => { r.request.userId = 7; }, 'request_mismatch'],
    [(r) => { r.carriers = 2; }, 'run_name_not_unique'],
    [(r) => { r.user = { deletedAt: new Date() }; }, 'patient_account_missing'],
    [(r) => { r.case.referenceNumber = 'REQ-1'; }, 'case_mismatch'],
    [(r) => { r.case.status = 'cancelled'; }, 'case_mismatch'],
    [(r) => { r.case = null; }, 'case_mismatch'],
    [(r) => { r.case.bitrixDealLink.bitrixDealId = '22226'; }, 'deal_link_mismatch'],
    [(r) => { r.case.bitrixDealLink.stageId = 'UC_R55CKV'; }, 'detection_already_applied'],
    [(r) => { r.inbox = [{ id: 1 }]; }, 'deal_events_already_recorded'],
    [(r) => { r.case.documents.push({ id: 216, sha256: sha('x'), scanStatus: 'clean' }); }, 'report_mismatch'],
    [(r) => { r.shares.push({ id: 59, status: 'attached' }); }, 'report_attachment_mismatch'],
    [(r) => { r.shares[0].status = 'revoked'; }, 'report_attachment_mismatch'],
    [(r) => { r.events[1].status = 'pending'; }, 'unfinished_events'],
    [(r) => { r.events.push({ id: 112, eventType: 'bitrix.quotation.sync', status: 'completed' }); }, 'quotation_sync_already_queued'],
    [(r) => { r.quotations = [{ id: 1 }]; }, 'quotation_already_exists'],
    [(r) => { r.invoices = [{ id: 1 }]; }, 'payment_activity_exists'],
    [(r) => { r.payments = [{ id: 1, status: 'failed' }]; }, 'payment_activity_exists'],
  ];
  assert.deepStrictEqual(await resume.recordProblems(fakeDb(records()), writeRun().manifest), []);
  for (const [change, code] of cases) {
    const db = records();
    change(db);
    const { runsDir, runDir, manifest } = writeRun();
    assert.ok((await resume.recordProblems(fakeDb(db), manifest)).includes(code), code);
    const w = world({}, db);
    await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, w.deps), { code: 'resume_records_mismatch' }, code);
    assert.ok(!w.calls.some((c) => c.startsWith('stack') || c.startsWith('spawn')), code);
    assert.deepStrictEqual(session(runDir), [], code);
    assert.strictEqual(engine.readManifest(runDir).resume, undefined, code);
  }
});

test('a resume runs only from detect-1: no registration, request, Case, Deal or attachment; the original evidence is kept; it cannot be repeated', async () => {
  const { runsDir, runDir, manifest } = writeRun();
  const originalManifest = read(path.join(runDir, 'manifest.json'));
  const w = world();
  // No quotation arrives in the fake world, so the run stops where the downloaded file is checked.
  await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, w.deps), { code: 'no_new_draft_quotation' });

  const spawned = w.calls.filter((c) => c.startsWith('spawn'));
  assert.deepStrictEqual(spawned, [
    'spawn:commercial-deal-detect-worker.js', // the readiness check before the run is marked as resumed
    'spawn:commercial-deal-detect-worker.js', 'spawn:commercial-deal-detect-worker.js:once',
    'spawn:commercial-quotation-worker.js', 'spawn:commercial-quotation-worker.js:once',
  ]);
  const approvals = w.asked.map((q) => /"APPROVE ([a-z0-9-]+) /.exec(q)).filter(Boolean).map((m) => m[1]);
  assert.deepStrictEqual(approvals, ['resume-run', 'tunnel', 'resume-readiness', 'detect-1', 'detect-1-execute', 'quotation-sync-1', 'quotation-sync-1-execute']);

  const [folder] = session(runDir);
  assert.ok(folder);
  assert.ok(w.calls.includes(`stack:${folder}`), 'the stack writes into the new folder');
  for (const [name, text] of [['manifest.json', originalManifest], ['egress-evidence.jsonl', '{"original":"evidence"}\n'], ['gate-report.json', '{"original":"gate"}'], ['commercial-pids.json', '{"original":"pids"}']]) {
    assert.strictEqual(read(path.join(runDir, folder, 'original', name)), text, `${name} is preserved`);
  }
  assert.strictEqual(read(path.join(runDir, 'egress-evidence.jsonl')), '{"original":"evidence"}\n');
  assert.strictEqual(read(path.join(runDir, 'gate-report.json')), '{"original":"gate"}');

  const after = engine.readManifest(runDir);
  assert.strictEqual(after.resume.session, folder);
  assert.deepStrictEqual(after.resume.previousFailure, manifest.steps['detect-1']);
  for (const [name, entry] of Object.entries(manifest.steps)) if (name !== 'detect-1') assert.deepStrictEqual(after.steps[name], entry, `${name} is untouched`);
  assert.deepStrictEqual(after.target, manifest.target);
  assert.deepStrictEqual(after.quotations, manifest.quotations);

  const again = world();
  await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, again.deps), (err) => err.problems.includes('run_already_resumed'));
  assert.deepStrictEqual(again.calls, []);
});

test('a resume that relies on a waived backup warns and records it with the resume', async () => {
  const { runsDir, runDir } = writeRun();
  const logs = [];
  const w = world({ log: { ...quiet, log: (m) => logs.push(m) } });
  const base = w.deps.readLocal();
  w.deps.readLocal = () => ({ ...base, backupRestoreVerified: false, backupRestoreWaivedFor: base.backupFile });
  await resumeRun({ resumeRun: RUN }, { runsDir }, w.deps).catch(() => undefined); // stops at the first check after the download
  assert.deepStrictEqual(logs.filter((m) => m.includes('UNVERIFIED BACKUP')), [`[commercial] WARNING: UNVERIFIED BACKUP — RESTORE VERIFICATION WAIVED: ${base.backupFile}`]);
  assert.deepStrictEqual(JSON.parse(read(path.join(runDir, 'manifest.json'))).resume.backupRestore, { restoreVerification: 'UNVERIFIED_WAIVED', backupFile: base.backupFile });
});

test('a detection that is not ready does not use up the resume', async () => {
  const { runsDir, runDir } = writeRun();
  const originalManifest = read(path.join(runDir, 'manifest.json'));
  const w = world({ spawnStep: async () => ({ code: 1, lines: [] }) });
  await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, w.deps), { code: 'resume_readiness_failed' });
  assert.strictEqual(read(path.join(runDir, 'manifest.json')), originalManifest);
  assert.ok(w.calls.includes('stop'), 'everything started is stopped');
  assert.deepStrictEqual(resume.manifestProblems(engine.readManifest(runDir), { runId: RUN, runDir }), []);
});

test('preflight, workers, an unresolved process, a refused approval or no terminal start nothing', async () => {
  const attempt = async (over, code) => {
    const { runsDir, runDir } = writeRun();
    const w = world(over);
    await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, w.deps), { code }, code);
    assert.ok(!w.calls.some((c) => c.startsWith('stack') || c.startsWith('spawn')), code);
    assert.deepStrictEqual(session(runDir), [], code);
  };
  await attempt({ readLocal: () => ({}) }, 'preflight_failed');
  await attempt({ workersRunning: () => [9] }, 'background_worker_running');
  await attempt({ ask: null }, 'approval_unavailable');
  await attempt({ ask: async () => 'no' }, 'approval_refused');
  await attempt({ clamavReady: async () => false }, 'clamav_not_ready');
  await attempt({ recoverOrphans: () => ({ terminated: [], unresolved: [{ runId: RUN, pid: 4, reason: 'that run is still active' }], unverified: [] }) }, 'unresolved_processes');
});

test('--resume-run takes only the run id', async () => {
  for (const extra of [{ travelType: 'stretcher' }, { resumeDeal: RUN }, { cleanupRecord: RUN }, { gateOnly: true }, { confirm: 'file-removed' }]) {
    await assert.rejects(main({ resumeRun: RUN, ...extra }, { runsDir: tmp() }), { code: 'option_conflict' });
  }
});

test('the command line accepts --resume-run with its run id only', () => {
  const { parseArgs } = require(path.join(dir, '..', 'run'));
  assert.strictEqual(parseArgs(['--resume-run', RUN]).resumeRun, RUN);
  assert.throws(() => parseArgs(['--resume-run']), /needs a value/);
  assert.throws(() => parseArgs(['--resume-run', '--gate-only']), /needs a value/);
});

// ---- resuming at the publication of a quotation ------------------------------------------------------------------------------------------------
const SOURCE = sha('quotation-1');
function publicationRun({ travelType = 'stretcher', failedStep = 'quotation-publish-1', status = 'failed_after_start', change = () => {} } = {}) {
  const run = writeRun((m) => {
    const sequence = buildSequence(travelType);
    m.travelType = travelType;
    m.target.travelType = travelType;
    m.startedAt = '2026-11-27T15:00:00.000Z';
    m.steps = {};
    for (const step of sequence) {
      if (step.id === failedStep) break;
      m.steps[step.id] = { status: 'done', at: '2026-11-27T15:00:00.000Z', ...(step.id === 'verify-attached' && { data: { shareId: 58 } }) };
    }
    m.steps[failedStep] = { status, code: 'exit_2', at: '2026-11-27T16:00:00.000Z' };
    change(m);
  });
  const original = path.join(run.runDir, 'operations-quotation.pdf');
  if (run.manifest.quotations && run.manifest.quotations[2]) fs.writeFileSync(run.manifest.quotations[2].sourcePath, 'quotation-2');
  return { ...run, original };
}

const version = (over = {}) => ({ id: 104, versionNumber: 1, status: 'draft', scanStatus: 'clean', sha256: SOURCE, storageKey: 'quotations/case-260/q.pdf', amount: '100.000', currency: 'INR', validationError: null, revision: 2, createdAt: new Date('2026-11-27T15:00:00Z'), scannedAt: new Date('2026-11-27T15:10:00Z'), bitrixFileId: '65', contentFingerprint: 'f1', ...over });
const bySystem = (action, q, over = {}) => ({ action, actorType: 'system', source: 'quotation_auto', actorId: '2', idempotencyKey: `${action}:${q.id}:r${action === 'quotation.confirmed' ? q.revision - (q.status === 'published' ? 2 : 1) : q.revision - 1}`, afterData: { sha256: q.sha256 }, ...over });
function publicationRecords(q = version(), over = {}) {
  const r = records();
  r.case.bitrixDealLink = { bitrixDealId: '22236', profile: 'actual', categoryId: '0', stageId: 'UC_R55CKV', syncStatus: 'synced' };
  r.events = [{ id: 110, status: 'completed' }, { id: 112, eventType: 'bitrix.quotation.sync', status: 'completed' }];
  r.quotations = [q];
  r.audits = q.status === 'published' ? [bySystem('quotation.confirmed', q), bySystem('quotation.published', q)] : q.status === 'confirmed' ? [bySystem('quotation.confirmed', q)] : [];
  r.notices = q.status === 'published' ? [{ id: 1 }] : [];
  return Object.assign(r, over);
}
const publicationDb = (r) => ({ ...fakeDb(r), auditLog: { findMany: async ({ where }) => (where.action ? [] : r.audits) }, notification: { findMany: async () => r.notices } });

// A world whose publication runner, when EXECUTED, does what the application does once: publishes the draft, with its audit rows and one notification.
function publicationWorld(r, over = {}) {
  const published = [];
  const w = world({
    openDatabase: async () => publicationDb(r),
    spawnStep: async ({ entry, args }) => {
      const stage = args[args.indexOf('--stage') + 1];
      w.calls.push(`spawn:${path.basename(entry)}:${stage}${args.includes('--once') ? ':once' : ''}`);
      if (stage === 'publish' && args.includes('--once')) {
        const q = r.quotations[r.quotations.length - 1];
        published.push(q.id);
        q.status = 'published';
        q.revision += 2;
        r.audits = [bySystem('quotation.confirmed', q), bySystem('quotation.published', q)];
        r.notices.push({ id: 1 });
      }
      return { code: 0, lines: [] };
    },
    // The patient's step is where these tests stop.
    ask: async (question) => { w.asked.push(question); const phrase = /"(APPROVE [^"]+)"/.exec(question); if (phrase) return phrase[1]; return /patient, in your browser/.test(question) ? 'stop' : 'done'; },
    ...over,
  }, r);
  return { ...w, published };
}
const approvalsOf = (w) => w.asked.map((q) => /"APPROVE ([a-z0-9-]+) /.exec(q)).filter(Boolean).map((m) => m[1]);

for (const [name, q, failedStep] of [
  ['a draft, stopped at the publication', version(), 'quotation-publish-1'],
  ['a draft, stopped at the settle wait', version(), 'quotation-settle-1'],
  ['a version the system had confirmed', version({ status: 'confirmed', revision: 3 }), 'quotation-publish-1'],
  ['a draft although the publish step was recorded done', version(), 'verify-published-1'],
]) {
  test(`publication resume: ${name} goes through the settle wait and ONE publication; the original manifest is kept`, async () => {
    const { runsDir, runDir } = publicationRun({ failedStep });
    const originalManifest = read(path.join(runDir, 'manifest.json'));
    const r = publicationRecords({ ...q });
    const w = publicationWorld(r);
    await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, w.deps), { code: 'not_confirmed' });
    assert.deepStrictEqual(w.calls.filter((c) => c.startsWith('spawn')), ['spawn:commercial-quotation-worker.js:publish', 'spawn:commercial-quotation-worker.js:publish:once']);
    assert.deepStrictEqual([w.published, r.notices.length], [[104], 1]);
    assert.deepStrictEqual(approvalsOf(w), ['resume-run', 'tunnel', 'quotation-publish-1', 'quotation-publish-1-execute']);
    const after = engine.readManifest(runDir);
    assert.deepStrictEqual(['quotation-settle-1', 'quotation-publish-1', 'verify-published-1', 'patient-sees-1'].map((id) => after.steps[id].status), ['done', 'done', 'done', 'failed_after_start']);
    assert.strictEqual(after.publicationResumes[1].fromStep, 'quotation-settle-1');
    assert.strictEqual(read(path.join(runDir, session(runDir)[0], 'original', 'manifest.json')), originalManifest);
    assert.strictEqual(after.resume, undefined, 'the detect-1 resume is not used up');
    for (const id of ['create-deal', 'detect-1', 'quotation-sync-1', 'verify-content-1']) assert.strictEqual(after.steps[id].at, '2026-11-27T15:00:00.000Z', `${id} is untouched`);
  });
}

test('publication resume: an already published version is only verified; nothing publishes and no second notification can follow', async () => {
  for (const failedStep of ['quotation-publish-1', 'verify-published-1', 'quotation-settle-1']) {
    const { runsDir, runDir, manifest } = publicationRun({ failedStep });
    const r = publicationRecords(version({ status: 'published', revision: 4 }));
    const w = publicationWorld(r);
    await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, w.deps), { code: 'not_confirmed' }, failedStep);
    assert.deepStrictEqual(w.calls.filter((c) => c.startsWith('spawn')), [], failedStep);
    assert.deepStrictEqual([w.published, r.notices.length, approvalsOf(w)], [[], 1, ['resume-run', 'tunnel']], failedStep);
    const after = engine.readManifest(runDir);
    assert.strictEqual(after.publicationResumes[1].fromStep, 'verify-published-1', failedStep);
    assert.strictEqual(after.steps['verify-published-1'].status, 'done', failedStep);
    if (failedStep === 'quotation-publish-1') assert.deepStrictEqual(after.steps[failedStep], manifest.steps[failedStep], 'its failed record stays as history');

    // A second resume of the same round is refused, and still publishes nothing.
    const again = publicationWorld(r);
    await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, again.deps), { code: 'resume_refused' }, failedStep);
    assert.deepStrictEqual(again.calls, []);
  }
});

test('publication resume: every unexpected state is refused before anything starts, and nothing is changed', async () => {
  const published = () => version({ status: 'published', revision: 4 });
  const cases = [
    [(r) => { r.quotations[0].status = 'withdrawn'; }, 'quotation_state_unexpected'],
    [(r) => { r.quotations[0].status = 'accepted'; }, 'quotation_state_unexpected'],
    [(r) => { r.quotations[0].sha256 = sha('other'); }, 'stored_file_differs_from_source'],
    [(r) => { r.quotations[0].scanStatus = 'pending'; }, 'scan_not_clean'],
    [(r) => { r.quotations[0].amount = null; }, 'quotation_amount_or_currency_invalid'],
    [(r) => { r.quotations.push(version({ id: 105, versionNumber: 2 })); }, 'version_count_unexpected'],
    [(r) => { r.quotations = []; }, 'version_count_unexpected'],
    [(r) => { r.invoices = [{ id: 1 }]; }, 'payment_activity_exists'],
    [(r) => { r.payments = [{ id: 1 }]; }, 'payment_activity_exists'],
    [(r) => { r.events[1].status = 'pending'; }, 'unfinished_events'],
    [(r) => { r.case.bitrixDealLink.syncStatus = 'lost_review'; }, 'deal_under_review'],
    [(r) => { r.request.userId = 7; }, 'request_mismatch'],
    [(r) => { r.notices = [{ id: 1 }]; }, 'publication_traces_on_an_unpublished_version'],
    [(r) => { r.quotations = [version({ status: 'confirmed', revision: 3 })]; r.audits = [{ ...bySystem('quotation.confirmed', r.quotations[0]), actorType: 'admin', source: 'admin_portal' }]; }, 'confirmed_not_by_the_system'],
    [(r) => { r.quotations = [version({ status: 'confirmed', revision: 5 })]; r.audits = [bySystem('quotation.confirmed', version({ status: 'confirmed', revision: 3 }))]; }, 'confirmed_not_by_the_system'],
    [(r) => { Object.assign(r, publicationRecords(published())); r.notices = []; }, 'not_exactly_one_notification'],
    [(r) => { Object.assign(r, publicationRecords(published())); r.notices = [{ id: 1 }, { id: 2 }]; }, 'not_exactly_one_notification'],
    [(r) => { Object.assign(r, publicationRecords(published())); r.audits = r.audits.map((a) => ({ ...a, actorType: 'admin', source: 'admin_portal' })); }, 'not_published_automatically'],
  ];
  for (const [change, code] of cases) {
    const { runsDir, runDir } = publicationRun();
    const originalManifest = read(path.join(runDir, 'manifest.json'));
    const r = publicationRecords();
    change(r);
    const w = publicationWorld(r);
    await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, w.deps), (err) => err.code === 'resume_records_mismatch' && err.problems.includes(code), code);
    assert.ok(!w.calls.some((c) => c.startsWith('stack') || c.startsWith('spawn')), code);
    assert.deepStrictEqual([session(runDir), w.published], [[], []], code);
    assert.strictEqual(read(path.join(runDir, 'manifest.json')), originalManifest, code);
  }
});

test('publication resume: a manifest without the source file (an older run), a changed source, a later step or another stop is refused', async () => {
  const cases = [
    [(m) => { delete m.quotations; }, 'manifest_quotation_source_missing'],
    [(m) => { m.quotations[1].sha256 = sha('another file'); }, 'quotation_source_missing_or_changed'],
    [(m) => { m.steps['patient-sees-1'] = { status: 'done' }; }, 'later_steps_already_recorded'],
    [(m) => { m.steps['pay-fail'] = { status: 'not_run' }; }, 'later_steps_already_recorded'],
    [(m) => { m.outcome = 'passed'; }, 'run_already_finished'],
    [(m) => { m.publicationResumes = { 1: {} }; }, 'publication_already_resumed'],
    [(m) => { delete m.startedAt; }, 'manifest_start_time_missing'],
  ];
  for (const [change, code] of cases) {
    const { runsDir } = publicationRun({ change });
    const w = publicationWorld(publicationRecords());
    await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, w.deps), (err) => err.code === 'resume_refused' && err.problems.includes(code), code);
    assert.deepStrictEqual(w.calls, [], code);
  }
  // Any other stopped step keeps the old refusal.
  for (const failedStep of ['verify-content-1', 'quotation-scan-1', 'patient-sees-1', 'pay-fail']) {
    const { runsDir, manifest } = publicationRun({ failedStep });
    assert.strictEqual(resume.publicationPoint(manifest), null, failedStep);
    await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, publicationWorld(publicationRecords()).deps), { code: 'resume_refused' }, failedStep);
  }
});

test('publication resume: a state that changes while the harness starts is not resumed on the old decision', async () => {
  const { runsDir, runDir } = publicationRun();
  const originalManifest = read(path.join(runDir, 'manifest.json'));
  const r = publicationRecords();
  const w = publicationWorld(r, { assertGate: async () => { Object.assign(r, publicationRecords(version({ status: 'published', revision: 4 }))); return { checks: [] }; } });
  await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir }, w.deps), { code: 'resume_state_changed' });
  assert.deepStrictEqual(w.published, []);
  assert.strictEqual(read(path.join(runDir, 'manifest.json')), originalManifest);
});

test('publication resume, round 2: the rejected first version must be exactly as recorded', async () => {
  const verify = require(path.join(dir, 'verify'));
  const first = version({ id: 104, status: 'rejected', sha256: sha('quotation-1'), decidedAt: new Date('2026-11-27T15:30:00Z'), rejectionReason: 'no' });
  const second = version({ id: 105, versionNumber: 2, sha256: sha('quotation-2'), contentFingerprint: 'f2', storageKey: 'quotations/case-260/q2.pdf' });
  const prepare = () => publicationRun({
    travelType: 'wheelchair', failedStep: 'quotation-publish-2',
    change: (m) => {
      m.quotations = { ...m.quotations, 2: { reference: 'HWW/Q/2', sha256: sha('quotation-2'), sourcePath: m.quotations[1].sourcePath.replace('.pdf', '-2.pdf') } };
      m.rejectedVersion = verify.versionRecord(first);
    },
  });
  const records2 = (rejectedRow) => {
    const r = publicationRecords({ ...second }, { quotations: [rejectedRow, { ...second }] });
    r.request.serviceKey = 'commercialair_wheelchair';
    return r;
  };

  const bad = prepare();
  const refused = publicationWorld(records2({ ...first, rejectionReason: 'edited' }));
  await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir: bad.runsDir }, refused.deps), (err) => err.problems.includes('rejected_version_changed'));
  assert.deepStrictEqual(refused.published, []);

  const good = prepare();
  const r = records2({ ...first });
  const w = publicationWorld(r);
  await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir: good.runsDir }, w.deps), { code: 'not_confirmed' });
  assert.deepStrictEqual([w.published, r.quotations[0].status], [[105], 'rejected']);
  assert.strictEqual(engine.readManifest(good.runDir).publicationResumes[2].fromStep, 'quotation-settle-2');

  const missing = publicationRun({ travelType: 'wheelchair', failedStep: 'quotation-publish-2' });
  await assert.rejects(resumeRun({ resumeRun: RUN }, { runsDir: missing.runsDir }, publicationWorld(r).deps), (err) => err.problems.includes('manifest_rejected_version_missing'));
});
