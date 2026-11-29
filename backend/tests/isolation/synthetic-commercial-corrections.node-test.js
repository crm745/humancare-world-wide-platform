// The corrections C1-C5 of the Commercial E2E harness. Stubs, fakes and loopback listeners only: no database, no external request or DNS query, no real API,
// Admin Portal, web export or worker; the only child processes are short Node scripts of this test.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const EventEmitter = require('events');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const BACKEND = path.resolve(__dirname, '..', '..');
const dir = path.join(BACKEND, 'scripts', 'synthetic-e2e-orchestrator');
const commercial = (name) => require(path.join(dir, 'commercial', name));
const { createPolicy, policyFromEnv, isPublicAddress } = require(path.join(dir, 'egressPolicy'));
const { backgroundMatches } = require(path.join(dir, 'processGuard'));
const { runGate } = commercial('gate');
const { describeEnv } = commercial('effectiveConfig');
const processes = commercial('processes');
const { buildCommercialEnv, apiAllowedHosts, stageAllowedHosts, FIREBASE_CERT_HOST } = commercial('env');
const config = commercial('config');
const { buildCommercialIdentity } = commercial('identity');
const dealStep = commercial('dealStep');
const cleanupRecord = commercial('cleanupRecord');
const engine = commercial('engine');
const replay = commercial('replay');
const { createWebhookForwarder, WEBHOOK_PATH } = commercial('webhookForwarder');
const { orchestrate, buildHandlers, absorbDealRecord, createLifecycle, recordCleanup } = commercial('run');
const apiEntry = require(path.join(BACKEND, 'src', 'synthetic-e2e-api'));

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-c15-'));
const RUN = 'RUN-20261127-abc123';

// ---- C1: the gate ------------------------------------------------------------------------------------------------------------------------------
function gateContext(over = {}) {
  const evidenceFile = path.join(tmp(), 'e.jsonl');
  const intended = { HC_EGRESS_ALLOW_HOSTS: JSON.stringify(['b', 'a']), PORT: '4400' };
  const lines = [{ role: 'api', pid: 77, kind: 'guard_installed' }, { role: 'api', pid: 77, kind: 'guard_selftest_passed', probes: ['dns.lookup(unlisted)', 'net.connect(unlisted)'] }, { role: 'api', pid: 77, kind: 'database_identity_ok' },
    { role: 'api', pid: 77, kind: 'api_effective_config', allowHosts: ['a', 'b'], listening: { address: '127.0.0.1', port: 4400 }, ...describeEnv(intended) }];
  fs.writeFileSync(evidenceFile, lines.map((l) => JSON.stringify(l)).join('\n'));
  const statuses = { 'http://api/health': 200, 'http://web': 200, 'http://portal': 200, 'http://fwd/health': 404 };
  return {
    evidenceFile, orchestratorSelfTest: Promise.resolve({ ok: true }), apiEnv: intended, apiPid: 77, apiPort: 4400, expectedAllowHosts: ['a', 'b'], proxyPort: 1,
    urls: { api: 'http://api', web: 'http://web', portal: 'http://portal', forwarder: 'http://fwd' }, processes: { api: () => true, admin_portal: () => true },
    bundle: { matchedFiles: ['x.js'] }, workers: () => [], clamavReady: () => true,
    portalPort: 3200, portalProcesses: () => [88],
    ...over,
    probes: {
      proxyCanaryDenied: async () => true, httpStatus: async (url) => statuses[url] || 0, listListeners: (pid) => [{ address: '127.0.0.1', port: pid === 88 ? 3200 : 4400 }],
      connect: async (host) => (host === '127.0.0.1' ? 'connected' : 'refused'), interfaces: () => ({}), statusThroughProxy: async () => 200, ...over.probes,
    },
  };
}
const statusOf = (result, name) => result.checks.find((c) => c.name === name).status;

test('C1 gate: passes only with every required check passed; what cannot be checked is listed as such and not counted as a pass', async () => {
  const result = await runGate(gateContext());
  assert.strictEqual(result.ok, true, JSON.stringify(result.failing));
  assert.ok(result.checks.filter((c) => c.required).every((c) => c.status === 'passed'));
  assert.strictEqual(statusOf(result, 'tunnel_reachability'), 'skipped');
  assert.strictEqual(statusOf(result, 'web_export_and_admin_portal_egress'), 'unverifiable');
  assert.strictEqual(statusOf(result, 'workers_on_other_machines'), 'unverifiable');
});

test('C1 gate: any failed, skipped or unverifiable required check fails it', async () => {
  const unreachable = async (url) => (url === 'http://portal' ? 0 : url === 'http://fwd/health' ? 404 : 200);
  const cases = [
    ['orchestrator_guard_self_test', 'failed', { orchestratorSelfTest: Promise.resolve({ ok: false }) }],
    ['orchestrator_guard_self_test', 'failed', { orchestratorSelfTest: Promise.resolve(null) }],
    ['orchestrator_guard_self_test', 'skipped', { orchestratorSelfTest: null }],
    ['orchestrator_guard_self_test', 'unverifiable', { orchestratorSelfTest: Promise.reject(new Error('boom')) }],
    ['proxy_canary_denied', 'failed', { probes: { proxyCanaryDenied: async () => false, httpStatus: unreachable } }],
    ['proxy_canary_denied', 'failed', { probes: { proxyCanaryDenied: async () => undefined, httpStatus: unreachable } }],
    ['admin_portal_reachable', 'failed', { probes: { proxyCanaryDenied: async () => true, httpStatus: unreachable } }],
    ['api_reachable', 'failed', { urls: { api: 'http://down', web: 'http://web', portal: 'http://portal', forwarder: 'http://fwd' } }],
    ['web_export_reachable', 'failed', { urls: { api: 'http://api', web: 'http://down', portal: 'http://portal', forwarder: 'http://fwd' } }],
    ['api_egress_is_allow_list', 'failed', { apiEnv: {} }],
    ['api_egress_is_allow_list', 'failed', { apiEnv: { HC_EGRESS_ALLOW_HOSTS: JSON.stringify(['a', 'b', 'evil']) } }],
    ['own_processes_alive', 'failed', { processes: { api: () => false } }],
    ['own_processes_alive', 'skipped', { processes: {} }],
    ['clamav_ready', 'skipped', { clamavReady: null }],
    ['no_background_worker', 'failed', { workers: () => [{ pid: 9, commandLine: 'node src/worker.js' }] }],
    ['no_background_worker', 'unverifiable', { workers: () => { throw new Error('listing failed'); } }],
    ['web_bundle_targets_isolated_api', 'failed', { bundle: null }],
  ];
  for (const [name, status, over] of cases) {
    const result = await runGate(gateContext(over));
    assert.strictEqual(result.ok, false, name);
    assert.strictEqual(statusOf(result, name), status, `${name} ${JSON.stringify(Object.keys(over))}`);
  }
  const violated = gateContext();
  fs.appendFileSync(violated.evidenceFile, `\n${JSON.stringify({ role: 'api', kind: 'blocked_connect' })}\n`);
  assert.strictEqual(statusOf(await runGate(violated), 'no_egress_violation'), 'failed');
});

test('C1 lifecycle: releases run once, newest first, even when one fails or two callers ask', async () => {
  const order = [];
  const lifecycle = createLifecycle(quiet);
  lifecycle.add(() => order.push('first'));
  lifecycle.add(async () => { throw new Error('x'); });
  lifecycle.add(() => order.push('last'));
  await Promise.all([lifecycle.shutdown(), lifecycle.shutdown()]);
  assert.deepStrictEqual(order, ['last', 'first']);
});

function runStubs(over = {}) {
  const backup = path.join(tmp(), 'dump.sql');
  fs.writeFileSync(backup, 'x');
  const calls = [];
  const note = (name, value) => async () => { calls.push(name); return value; };
  const signals = new EventEmitter();
  const deps = {
    readEnvFile: () => ({
      DATABASE_URL: 'mysql://a:b@localhost:3306/humancare_dev', BITRIX24_WEBHOOK_URL: 'https://portal.example.invalid/rest/1/t/', BITRIX_ALLOWED_PORTAL_HOST: 'portal.example.invalid',
      AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b', RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 's', RAZORPAY_WEBHOOK_SECRET: 'w'.repeat(20),
    }),
    readLocal: () => ({ testBucket: 'hc-e2e-test', testRegion: 'ap-south-1', paymentsEnvironmentId: 'e2e-local', tunnel: { type: 'quick', publicUrl: 'https://abc.trycloudflare.com/' }, backupFile: backup, backupRestoreVerified: true, attachAdminId: 3, autoPublishAdminId: 2 }),
    workersRunning: () => [], recoverOrphans: () => ({ terminated: [], unresolved: [], unverified: [] }), ask: async (q) => /"(APPROVE [^"]+)"/.exec(q)[1], log: quiet, signals, exit: (code) => calls.push(`exit:${code}`),
    createRegistry: () => ({ add: () => {}, ended: () => {}, snapshot: () => {}, terminate: () => {}, close: () => {} }),
    createPolicy: note('policy', { policy: {}, selfTest: Promise.resolve({ ok: true }) }), openDatabase: note('database', { user: { count: async () => 0 } }), clamavReady: note('clamav', true), publisherProblem: async () => null,
    startStack: async ({ onStopper }) => { calls.push('stack'); onStopper(note('stop')); return { web: { url: 'w' }, egress: {}, gate: {}, stopAll: async () => {} }; },
    assertGate: note('gate', { checks: [] }), fixtures: { generateSyntheticPdf: async () => 'x.pdf' },
    safety: { tryAcquirePhoneLock: () => 'lock', releasePhoneLock: () => calls.push('unlock') }, verify: () => ({ unrelatedSnapshot: async () => ({}) }), ...over,
  };
  const base = { runsDir: tmp(), locksDir: tmp(), loadPhonePool: () => ({ numbers: ['+910000000000'], testCode: '000000' }) };
  return { calls, deps, base, signals };
}

test('C1 a failed gate never reports success, opens no browser, writes the report and stops everything', async () => {
  for (const gateOnly of [true, false]) {
    const failing = Object.assign(new Error('isolation gate failed'), { code: 'gate_failed', checks: [{ name: 'proxy_canary_denied', required: true, status: 'failed' }] });
    const logs = [];
    const world = runStubs({ assertGate: async () => { throw failing; }, log: { ...quiet, log: (m) => logs.push(m) } });
    await assert.rejects(orchestrate({ travelType: 'stretcher', gateOnly }, world.base, world.deps), { code: 'gate_failed' });
    assert.ok(!world.calls.includes('journey') && world.calls.includes('stop'));
    assert.ok(!logs.some((m) => /checks passed/.test(m)));
    const [runId] = fs.readdirSync(world.base.runsDir);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(world.base.runsDir, runId, 'gate-report.json'), 'utf8')).outcome, 'required_checks_failed');
  }
});

test('C1 SIGINT, SIGTERM, SIGHUP and SIGBREAK stop what was started, release the lock and exit 130; the handlers are removed afterwards', async () => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    let release;
    const world = runStubs();
    world.deps.registration = () => ({ selectPhone: async (_pool, { tryLock }) => ({ phone: '+910000000000', lock: tryLock('+910000000000') }), assertNoAccount: async () => {}, handoff: async () => { world.signals.emit(signal); await new Promise((r) => { release = r; setTimeout(r, 50); }); return {}; } });
    await orchestrate({ travelType: 'stretcher' }, world.base, world.deps).catch((err) => assert.strictEqual(err.code, 'registration_not_verified'));
    release();
    assert.strictEqual(world.calls.filter((c) => c === 'stop').length, 1);
    assert.ok(world.calls.includes('unlock') && world.calls.includes('exit:130'));
    assert.strictEqual(world.signals.listenerCount(signal), 0);
  }
});

// ---- C2: the API's egress -----------------------------------------------------------------------------------------------------------------------
const ENV_FILE = { DATABASE_URL: 'mysql://a:b@localhost:3306/humancare_dev', BITRIX_ALLOWED_PORTAL_HOST: 'portal.example.invalid', RAZORPAY_KEY_ID: 'rzp_test_x', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' };
const LOCAL = { testBucket: 'hc-e2e-test', testRegion: 'ap-south-1', paymentsEnvironmentId: 'e2e-local', attachAdminId: 4 };
const apiEnv = (env = {}) => buildCommercialEnv({ role: 'api', travelType: 'stretcher', runId: RUN, envFileValues: { ...ENV_FILE, ...env }, local: LOCAL, evidenceFile: '', systemEnv: {} });

test('C2 the API allow-list is exactly Razorpay, the Firebase certificate host, the test bucket and a non-loopback scanner', () => {
  assert.deepStrictEqual(apiAllowedHosts(ENV_FILE, LOCAL), ['api.razorpay.com', 'www.googleapis.com', 'hc-e2e-test.s3.ap-south-1.amazonaws.com']);
  assert.deepStrictEqual(apiAllowedHosts({ ...ENV_FILE, CLAMAV_HOST: '172.20.1.5' }, LOCAL).slice(3), ['172.20.1.5']);
  const policy = policyFromEnv(apiEnv({ CLAMAV_HOST: '172.20.1.5' }));
  for (const host of [...apiAllowedHosts(ENV_FILE, LOCAL), 'localhost', '127.0.0.1', '172.20.1.5']) assert.strictEqual(policy.isBlocked(host), false, host);
  for (const host of ['portal.example.invalid', 'x.bitrix24.in', 'smtp.gmail.com', 'exp.host', 'appleid.apple.com', 'oauth2.googleapis.com', 'accounts.google.com', 'identitytoolkit.googleapis.com',
    'other-bucket.s3.ap-south-1.amazonaws.com', 's3.ap-south-1.amazonaws.com', 'lumberjack.razorpay.com', 'example.com', '169.254.169.254', '172.20.1.6', '8.8.8.8']) assert.strictEqual(policy.isBlocked(host), true, host);
  assert.deepStrictEqual(stageAllowedHosts({ ...ENV_FILE, CLAMAV_HOST: '172.20.1.5' }, LOCAL, 'scan'), ['portal.example.invalid', 'hc-e2e-test.s3.ap-south-1.amazonaws.com', '172.20.1.5']);
  assert.strictEqual(stageAllowedHosts({ ...ENV_FILE, CLAMAV_HOST: '172.20.1.5' }, LOCAL, 'sync').length, 2);
});

test('C2 the Firebase host is the one the installed library fetches certificates from, and the app does not ask for revocation checks', () => {
  const verifier = fs.readFileSync(path.join(BACKEND, 'node_modules', 'firebase-admin', 'lib', 'auth', 'token-verifier.js'), 'utf8');
  assert.strictEqual(new URL(/const CLIENT_CERT_URL = '([^']+)'/.exec(verifier)[1]).hostname, FIREBASE_CERT_HOST);
  const calls = fs.readFileSync(path.join(BACKEND, 'src', 'integrations', 'firebase', 'firebase.js'), 'utf8').match(/verifyIdToken\([^;]*\)/g);
  assert.ok(calls.length > 0 && calls.every((call) => !call.includes(',')), 'a second argument would need another Google host');
});

test('C2 resolved addresses fail closed: an allowed name may not lead to loopback, a private or metadata address, or nonsense', () => {
  const policy = createPolicy({ allowOnlyHosts: ['api.razorpay.com', '172.20.1.5'] });
  const ok = (name, address) => assert.strictEqual(policy.checkResolved(name, address).blocked, false, `${name} -> ${address}`);
  const refused = (name, address) => assert.strictEqual(policy.checkResolved(name, address).blocked, true, `${name} -> ${address}`);
  ok('api.razorpay.com', '52.66.10.1');
  ok('api.razorpay.com', '2406:da1a::1');
  ok('localhost', '127.0.0.1');
  ok('172.20.1.5', '172.20.1.5');
  for (const address of ['127.0.0.1', '10.0.0.4', '192.168.1.1', '172.16.0.1', '100.64.0.1', '169.254.169.254', '0.0.0.0', '224.0.0.1', '::1', '::ffff:10.0.0.1', 'fd00::1', 'fe80::1', '', 'not-an-address', undefined]) refused('api.razorpay.com', address);
  assert.strictEqual(isPublicAddress('8.8.8.8'), true);
  assert.strictEqual(createPolicy({}).checkResolved('anything', '10.0.0.1').blocked, false, 'the block-list policy is unchanged');
});

test('C2 a process under the API role is refused unknown hosts, Bitrix and a rebinding answer; without an allow-list it does not start', async () => {
  const system = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const script = `
    const net = require('net');
    const attempt = (options) => new Promise((resolve) => { const s = net.connect(options); s.on('error', (e) => resolve(e.code)); s.on('connect', () => { s.destroy(); resolve('connected'); }); });
    (async () => {
      const out = {};
      out.bitrix = await attempt({ host: 'portal.example.invalid', port: 443 });
      out.unknown = await attempt({ host: 'example.com', port: 443 });
      out.rebinding = await attempt({ host: 'api.razorpay.com', port: 443, lookup: (h, o, cb) => cb(null, '127.0.0.1', 4) });
      try { await fetch('https://exp.host/x'); out.expo = 'sent'; } catch (e) { out.expo = (e.cause && e.cause.code) || e.code; }
      console.log(JSON.stringify(out)); process.exit(0);
    })();`;
  const run = (env) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--require', path.join(dir, 'egressGuard.preload.js'), '-e', script], { cwd: BACKEND, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('exit', (code) => resolve({ code, out: out.trim().split('\n').pop() }));
  });
  const env = { ...system, ...apiEnv(), HC_EGRESS_EVIDENCE: '' };
  assert.deepStrictEqual(JSON.parse((await run(env)).out), { bitrix: 'EGRESS_BLOCKED', unknown: 'EGRESS_BLOCKED', rebinding: 'EGRESS_BLOCKED', expo: 'EGRESS_BLOCKED' });
  const open = { ...env };
  delete open.HC_EGRESS_ALLOW_HOSTS;
  assert.deepStrictEqual(await run(open), { code: 1, out: '' });
});

test('C2 the API entry refuses a missing or wider allow-list, and preflight refuses a dotted bucket or a public scanner', () => {
  const problems = (over) => apiEntry.apiConfigurationProblems({ ...apiEnv(), ...over });
  assert.ok(!problems({}).includes('egress_not_allow_listed'));
  for (const value of [undefined, '', '[]', 'nonsense', JSON.stringify(['api.razorpay.com', 'smtp.gmail.com'])]) assert.ok(problems({ HC_EGRESS_ALLOW_HOSTS: value }).includes('egress_not_allow_listed'), String(value));
  assert.deepStrictEqual(config.storageProblems({ ...LOCAL, testBucket: 'my.bucket' }, ENV_FILE), ['test_bucket_missing']);
  const scanner = (host) => config.bitrixAndDatabaseProblems({ ...ENV_FILE, BITRIX24_WEBHOOK_URL: 'https://portal.example.invalid/r/', CLAMAV_HOST: host });
  for (const host of ['', 'localhost', '127.0.0.1', '172.20.1.5', '192.168.0.9']) assert.deepStrictEqual(scanner(host), [], host);
  assert.deepStrictEqual(scanner('scanner.example.com'), ['clamav_host_not_local']);
});

// ---- C3: the account name (the request itself is filled in by hand: synthetic-commercial-request.node-test.js) ----------------------------------
test('C3 the account\'s last name always contains a letter, even when the run id ends in digits only, and stays unique per run', () => {
  for (const runId of ['RUN-20261127-000000', 'RUN-20261127-123456', RUN]) {
    const identity = buildCommercialIdentity(runId, '+910000000000');
    assert.match(identity.lastName, /\p{L}/u);
    assert.strictEqual(identity.lastName, `R${runId.slice(-6)}`);
    assert.strictEqual(identity.patientName, `E2E-TEST ${runId}`);
    assert.ok(identity.email.includes(runId.toLowerCase()));
  }
});

// ---- C4: the Deal ID is recorded at once -------------------------------------------------------------------------------------------------------
const NAME = `E2E-TEST ${RUN}`;
const DEAL_ENV = { NODE_ENV: 'development', DATABASE_URL: 'mysql://a:b@localhost:3306/humancare_dev', BITRIX_COMMERCIAL_E2E_RUN_ID: RUN, BITRIX24_WEBHOOK_URL: 'https://portal.example.invalid/rest/1/x/', BITRIX_ALLOWED_PORTAL_HOST: 'portal.example.invalid' };
const GOOD_DEAL = { ID: '9001', CATEGORY_ID: '0', UF_CRM_1795176618: 'REQ-1300', UF_CRM_6A2FB92FE1881: ['2848'], UF_CRM_1795169868: NAME };

function dealWorld({ status = 'pending', dealId = null, getDeal = async () => ({ status: 'ok', deal: GOOD_DEAL }), afterCreate = () => {} } = {}) {
  const event = { id: 41, caseId: 300, eventType: 'bitrix.deal.create', status, lastError: null };
  const link = { bitrixDealId: dealId };
  const prisma = {
    $queryRaw: async () => [{ db: 'humancare_dev' }],
    integrationOutbox: { findUnique: async () => ({ ...event }) },
    case: { findUnique: async () => ({ id: 300, referenceNumber: 'REQ-1300', serviceRequest: { serviceKey: 'commercialair_stretcher', referenceNumber: 'REQ-1300', patientName: NAME }, bitrixDealLink: { ...link } }) },
    bitrixDealLink: { findUnique: async () => ({ ...link }) },
  };
  const created = [];
  // The stand-in worker: creates through the client it was given (as the real one does), then links.
  const work = async (options) => {
    const { dealId: id } = await options.api.createDeal({}, {});
    afterCreate();
    link.bitrixDealId = id;
    event.status = 'completed';
    return { claimed: 1 };
  };
  const deps = {
    gateway: () => ({}), api: { createDeal: async () => { created.push(1); return { dealId: '9001' }; }, getDeal },
    runWorker: work,
    dispatch: async (options) => {
      if (!options.execute) return { outcome: 'dry_run', ready: true };
      await options.runWorker({});
      return { outcome: 'completed', state: { dealId: link.bitrixDealId, status: event.status } };
    },
  };
  return { prisma, deps, created, event, link };
}
const resultPath = () => path.join(tmp(), dealStep.RESULT_NAME);
const runDeal = (world, mode, file) => dealStep.run({ argv: ['--mode', mode, '--event-id', '41', '--case-reference', 'REQ-1300', '--travel-type', 'stretcher', '--result-file', file], env: DEAL_ENV, prisma: world.prisma, deps: world.deps, log: quiet });
const recorded = (file) => dealStep.readResult(file);

test('C4 creation followed by a failed readback: the ID is on record, marked failed (or pending when unreadable), never verified', async () => {
  const wrong = resultPath();
  let atReadback;
  const world = dealWorld({ getDeal: async () => { atReadback = recorded(wrong); return { status: 'ok', deal: { ...GOOD_DEAL, UF_CRM_1795169868: 'Asha Rao' } }; } });
  assert.strictEqual(await runDeal(world, 'create', wrong), 2);
  assert.deepStrictEqual([atReadback.dealId, atReadback.verification], ['9001', 'pending'], 'recorded BEFORE the readback');
  assert.deepStrictEqual([recorded(wrong).dealId, recorded(wrong).verification, recorded(wrong).problem], ['9001', 'failed', 'e2e_deal_patient_name_mismatch']);

  const unreadable = resultPath();
  const silent = dealWorld({ getDeal: async () => { throw new Error('timeout'); } });
  assert.strictEqual(await runDeal(silent, 'create', unreadable), 2);
  assert.deepStrictEqual([recorded(unreadable).dealId, recorded(unreadable).verification], ['9001', 'pending']);

  const good = resultPath();
  assert.strictEqual(await runDeal(dealWorld(), 'create', good), 0);
  assert.strictEqual(recorded(good).verification, 'verified');
});

test('C4 interrupted right after Bitrix24 answered, then resumed: the same ID is kept and nothing is created again', async () => {
  const file = resultPath();
  const world = dealWorld({ afterCreate: () => { throw Object.assign(new Error('killed'), { code: 'interrupted' }); } });
  await assert.rejects(runDeal(world, 'create', file), { code: 'interrupted' });
  assert.deepStrictEqual([recorded(file).dealId, recorded(file).source, recorded(file).verification], ['9001', 'create_response', 'pending']);

  // On resume the link already holds the Deal (the other order of the same interruption).
  world.link.bitrixDealId = '9001';
  assert.strictEqual(await runDeal(world, 'resume', file), 0);
  assert.strictEqual(world.created.length, 1);
  assert.deepStrictEqual([recorded(file).dealId, recorded(file).verification], ['9001', 'verified']);

  // A resume that only has an existing link records it too.
  const fresh = resultPath();
  assert.strictEqual(await runDeal(dealWorld({ status: 'completed', dealId: '9001' }), 'resume', fresh), 0);
  assert.strictEqual(recorded(fresh).dealId, '9001');
});

test('C4 a record that cannot be written does not make a successful creation look failed', async () => {
  const world = dealWorld();
  world.deps.writeResult = () => { throw Object.assign(new Error('disk'), { code: 'ENOSPC' }); };
  await assert.rejects(runDeal(world, 'create', resultPath()), { code: 'ENOSPC' }); // only the later, post-creation write surfaces it
  assert.deepStrictEqual([world.created.length, world.event.status, world.link.bitrixDealId], [1, 'completed', '9001']);
});

test('C4 a recorded ID is never replaced, and the result file is the only accepted target name', () => {
  const file = resultPath();
  dealStep.writeResult(file, { dealId: '9001', source: 'create_response' });
  assert.throws(() => dealStep.writeResult(file, { dealId: '9002' }), { code: 'deal_id_conflict' });
  dealStep.writeResult(file, { dealId: null });
  assert.strictEqual(recorded(file).dealId, '9001');
  assert.strictEqual(dealStep.parseArgs(['--mode', 'create', '--event-id', '1', '--case-reference', 'REQ-1', '--travel-type', 'stretcher', '--result-file', path.join(os.tmpdir(), '.env')]), null);
});

test('C4 the manifest takes the ID even when the creation step fails; an unverified Deal gets no further stage', async () => {
  const runDir = tmp();
  const manifest = { runId: RUN, target: { caseId: 300, caseReference: 'REQ-1300', eventId: 41, travelType: 'stretcher', patientId: 1, requestId: 300 } };
  const spawnStep = async ({ args }) => {
    if (args.includes('check')) return { code: 0 };
    dealStep.writeResult(path.join(runDir, dealStep.RESULT_NAME), { dealId: '9001', source: 'create_response', verification: 'failed', problem: 'e2e_deal_patient_name_mismatch' });
    return { code: 2 };
  };
  const handlers = buildHandlers({ manifest, runDir, prisma: {}, stack: { web: {}, envFor: () => ({}) }, spawnStep, workersRunning: () => [], log: quiet, ask: async () => '' });
  await assert.rejects(handlers['create-deal']({ id: 'create-deal' }), { code: 'exit_2' });
  const saved = engine.readManifest(runDir);
  assert.deepStrictEqual([saved.target.dealId, saved.deal.verification], ['9001', 'failed']);
  await assert.rejects(handlers.stage({ id: 'attach', stage: 'attach' }), { code: 'deal_not_verified' });

  // Without the file, the database link is recorded as pending.
  const other = tmp();
  const target = { target: { caseId: 300 } };
  await absorbDealRecord({ prisma: { bitrixDealLink: { findUnique: async () => ({ bitrixDealId: '9001' }) } }, manifest: target, runDir: other });
  assert.deepStrictEqual([target.target.dealId, target.deal.verification], ['9001', 'pending']);
});

test('C4 cleanup does not proceed on an ID alone: an unverified Deal needs the ownership check first', () => {
  const runsDir = tmp();
  const runDir = path.join(runsDir, RUN);
  fs.mkdirSync(runDir);
  engine.writeManifest(runDir, { runId: RUN, target: {} });
  dealStep.writeResult(path.join(runDir, dealStep.RESULT_NAME), { dealId: '9001', source: 'create_response' });
  const base = { runsDir };
  assert.strictEqual(recordCleanup({ cleanupRecord: RUN }, base, quiet).record.dealId, '9001');
  for (const what of ['file-removed', 'deal-junked', 'reference-cleared']) assert.throws(() => recordCleanup({ cleanupRecord: RUN, confirm: what }, base, quiet), { code: 'deal_ownership_not_checked' });
  recordCleanup({ cleanupRecord: RUN, confirm: 'deal-ownership-checked' }, base, quiet);
  assert.throws(() => recordCleanup({ cleanupRecord: RUN, confirm: 'reference-cleared' }, base, quiet), { code: 'file_not_removed_yet' });
  assert.ok(recordCleanup({ cleanupRecord: RUN, confirm: 'file-removed' }, base, quiet).record.fileRemovedAt);
  assert.strictEqual(cleanupRecord.newRecord({ target: {} }).dealVerification, 'pending');
});

// ---- C5: the replay and the worker checks -----------------------------------------------------------------------------------------------------------
const SECRET = 'fake-webhook-secret-000000';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
function delivery({ orderId = 'order_ours', paymentId = 'pay_ours', event = 'payment.captured', eventId = 'evt_ours_0001', secret = SECRET } = {}) {
  const body = Buffer.from(JSON.stringify({ event, created_at: 1795000000, payload: { payment: { entity: { id: paymentId, order_id: orderId, amount: 100, currency: 'INR', status: 'captured' } } } }));
  return { body, headers: { 'x-razorpay-event-id': eventId, 'x-razorpay-signature': crypto.createHmac('sha256', secret).update(body).digest('hex') }, status: 200 };
}
const rowOf = (d, id, over = {}) => {
  const parsed = JSON.parse(d.body.toString());
  return { id, externalEventId: d.headers['x-razorpay-event-id'], eventType: parsed.event, entityId: parsed.payload.payment.entity.order_id, status: 'processed', attempts: 1, payload: { bodySha256: sha(d.body), eventIdSource: 'header' }, ...over };
};

function replayWorld(deliveries, { onReplay } = {}) {
  const ours = deliveries[0];
  const rows = [rowOf(ours, 1)];
  const payments = [{ id: 5, kind: 'payment', status: 'completed', amount: '100.00', externalReference: 'pay_ours', razorpayOrderId: 'order_ours' }];
  const sent = [];
  const prisma = {
    integrationInbox: { findMany: async ({ where }) => rows.filter((r) => r.entityId === where.entityId).map((r) => ({ ...r })) },
    payment: { findMany: async () => payments.map((p) => ({ ...p })) }, invoice: { findMany: async () => [{ id: 6, status: 'issued', amount: '100.00' }] },
  };
  const forwarder = { deliveries: () => deliveries, replay: async (d) => { sent.push(d); if (onReplay) onReplay({ rows, payments }); return 200; } };
  return { prisma, forwarder, sent, rows, payments, run: () => replay.replayOwnCapturedEvent({ prisma, forwarder, target: { orderId: 'order_ours', invoiceId: 6, caseId: 300 }, secret: SECRET }) };
}

test('C5 only this order\'s captured delivery is replayed, whatever arrived after it', async () => {
  const ours = delivery();
  const world = replayWorld([ours, delivery({ orderId: 'order_other', paymentId: 'pay_other', eventId: 'evt_other_001' }), delivery({ event: 'payment.failed', paymentId: 'pay_failed', eventId: 'evt_failed_001' })]);
  assert.deepStrictEqual(await world.run(), { eventId: 'evt_ours_0001', eventType: 'payment.captured', gatewayPaymentId: 'pay_ours' });
  assert.deepStrictEqual(world.sent, [ours]);
});

test('C5 a delivery that differs in event id, body, order, payment or signature is not replayed', async () => {
  const good = delivery();
  const row = rowOf(good, 1);
  const match = { orderId: 'order_ours', gatewayPaymentId: 'pay_ours', secret: SECRET };
  assert.strictEqual(replay.deliveryMatches(good, row, match), true);
  const bad = [
    { ...good, headers: { ...good.headers, 'x-razorpay-event-id': 'evt_forged_001' } },
    { ...good, body: Buffer.from(`${good.body} `) },
    { ...good, headers: { ...good.headers, 'x-razorpay-signature': 'a'.repeat(64) } },
    delivery({ secret: 'another-secret-000000000' }),
  ];
  for (const candidate of bad) assert.strictEqual(replay.deliveryMatches(candidate, row, match), false);
  for (const over of [{ orderId: 'order_other' }, { gatewayPaymentId: 'pay_other' }, { secret: '' }]) assert.strictEqual(replay.deliveryMatches(good, row, { ...match, ...over }), false);
  const none = replayWorld([good]);
  none.forwarder.deliveries = () => [delivery({ orderId: 'order_other', eventId: 'evt_other_001' })];
  await assert.rejects(none.run(), { code: 'no_captured_delivery_of_this_payment' });
  assert.deepStrictEqual(none.sent, []);
});

test('C5 the duplicate proves idempotency for this order: a new row, a changed row or a second completed payment fails', async () => {
  for (const [code, onReplay] of [
    ['replay_changed_the_order', ({ rows }) => rows.push({ ...rows[0], id: 2 })],
    ['replay_changed_the_order', ({ rows }) => { rows[0].attempts += 1; }],
    ['replay_changed_the_order', ({ rows }) => { rows[0].status = 'received'; }],
    ['replay_changed_the_order', ({ payments }) => payments.push({ ...payments[0], id: 9 })],
  ]) await assert.rejects(replayWorld([delivery()], { onReplay }).run(), { code });
  const twice = replayWorld([delivery()]);
  twice.payments.push({ ...twice.payments[0], id: 9 });
  await assert.rejects(twice.run(), { code: 'no_single_completed_payment_for_the_order' });
});

test('C5 end to end over loopback: the forwarder captures, replays byte for byte, and the duplicate reaches only the local stand-in', async (t) => {
  const received = [];
  const upstream = http.createServer((req, res) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => { received.push(Buffer.concat(c)); res.writeHead(200); res.end(); }); });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const forwarder = createWebhookForwarder({ port: 0, upstreamPort: upstream.address().port });
  const { port } = await forwarder.listen();
  t.after(async () => { await forwarder.close(); upstream.close(); upstream.closeAllConnections(); });
  const ours = delivery();
  for (const d of [ours, delivery({ orderId: 'order_other', eventId: 'evt_other_001' })]) {
    await new Promise((resolve) => { const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: WEBHOOK_PATH, headers: d.headers }, (res) => { res.resume(); res.on('end', resolve); }); req.end(d.body); });
  }
  const world = replayWorld([ours]);
  world.forwarder = forwarder;
  await replay.replayOwnCapturedEvent({ prisma: world.prisma, forwarder, target: { orderId: 'order_ours', invoiceId: 6, caseId: 300 }, secret: SECRET });
  assert.strictEqual(received.length, 3);
  assert.ok(received[2].equals(ours.body));
});

const worker = { pid: 4321, commandLine: 'node C:\\repo\\backend\\src\\worker.js' };
const appearsAfter = (n) => { let calls = 0; return () => { calls += 1; return calls > n ? [worker] : []; }; };

test('C5 a worker appearing during a manual pause stops the run and is named; nothing is killed', async () => {
  let asked = 0;
  const present = [];
  const handlers = buildHandlers({ manifest: { target: {} }, stack: { web: {} }, ask: async () => { asked += 1; present.push(worker); return 'done'; }, workersRunning: () => present, log: quiet });
  await assert.rejects(handlers.manual({ id: 'quotation-upload-1', title: 'upload' }), (err) => {
    assert.strictEqual(err.code, 'background_worker_running');
    assert.match(err.message, /after the manual pause: pid 4321 \(node .*worker\.js\)/);
    return true;
  });
  assert.strictEqual(asked, 1);
  assert.strictEqual(present.length, 1, 'the process is left alone');
  const before = buildHandlers({ manifest: { target: {} }, stack: { web: {} }, ask: async () => { asked += 1; return 'done'; }, workersRunning: () => [worker], log: quiet });
  await assert.rejects(before.manual({ id: 'm', title: 'm' }), /before the manual pause/);
  assert.strictEqual(asked, 1, 'not even asked');
});

test('C5 a worker appearing during a webhook wait is detected at the next poll, and after a step by the engine', async () => {
  let polls = 0;
  const handlers = buildHandlers({
    manifest: { target: { orderId: 'order_ours' } }, stack: { web: {} }, log: quiet, workersRunning: appearsAfter(2),
    verify: { storedWebhooks: async () => { polls += 1; return []; } },
    pollUntil: async ({ check }) => { for (let i = 0; i < 5; i += 1) { const r = await check(); if (r.done) return r.value; } throw new Error('timed out'); },
  });
  await assert.rejects(handlers['await-failed-webhook']({ id: 'await-failed-webhook', outcome: 'failed' }), /during the webhook wait: pid 4321/);
  assert.strictEqual(polls, 1);
  const runDir = tmp();
  await assert.rejects(engine.runSequence({ steps: [{ id: 'a', kind: 'manual', title: 'a' }], handlers: { manual: async () => {} }, runDir, manifest: {}, ask: null, workersRunning: appearsAfter(1), log: quiet }), /after the step: pid 4321/);
  assert.strictEqual(engine.readManifest(runDir).steps.a.status, 'failed_after_start');
});

test('C5 detection also sees a worker started without ".js" and the guarded e2e scripts, and not the harness itself', () => {
  const match = (commandLine) => backgroundMatches([{ pid: 1, commandLine }]).length === 1;
  for (const line of ['node src/worker', 'node ./src/commercial-webhook-worker', 'node scripts/e2e-deal-create-live.js --execute', 'node scripts\\e2e-payments-runner.js --run']) assert.ok(match(line), line);
  for (const line of ['node scripts/synthetic-e2e-orchestrator/run.js', 'node src/synthetic-e2e-api.js --hc-run=RUN-1', `node ${processes.runMarker(RUN)} vite.js`, 'node src/worker-utils/x.js']) assert.ok(!match(line), line);
});
