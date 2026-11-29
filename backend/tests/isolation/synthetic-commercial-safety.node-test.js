// Commercial E2E harness safety: loopback binding, process ownership and recovery, patient re-login, gate verification. Stubs, fakes and loopback only: no
// database, no external request or DNS query, no real API, Admin Portal, web export, browser or worker. The only processes started or ended are short Node
// scripts of this test; the server.js test loads it with every dependency stubbed.
const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const BACKEND = path.resolve(__dirname, '..', '..');
const dir = path.join(BACKEND, 'scripts', 'synthetic-e2e-orchestrator');
const commercial = (name) => require(path.join(dir, 'commercial', name));
const processes = commercial('processes');
const { runGate, externalAddresses, connectProbe, LIMITS } = commercial('gate');
const { describeEnv, environmentDifferences } = commercial('effectiveConfig');
const { buildCommercialEnv, apiAllowedHosts } = commercial('env');
const engine = commercial('engine');
const { orchestrate, resumeDeal, buildHandlers, startStack } = commercial('run');
const { resolveListenHost } = require(path.join(BACKEND, 'src', 'common', 'net', 'listen-host'));
const evidence = require(path.join(dir, 'egressEvidence'));
const processGuard = require(path.join(dir, 'processGuard'));

const quiet = { log: () => {}, warn: () => {}, error: () => {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hc-safety-'));
const RUN = 'RUN-20261127-abc123';
const PRELOAD = path.join(dir, 'egressGuard.preload.js');
const ENV_FILE = {
  DATABASE_URL: 'mysql://a:b@localhost:3306/humancare_dev', BITRIX_ALLOWED_PORTAL_HOST: 'portal.example.invalid', RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'key-secret-value',
  AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'aws-secret-value', JWT_ACCESS_SECRET: 'jwt-secret-value', SOMETHING_ELSE: 'x',
};
const LOCAL = { testBucket: 'hc-e2e-test', testRegion: 'ap-south-1', paymentsEnvironmentId: 'e2e-local', attachAdminId: 4, autoPublishAdminId: 2 };
const apiEnv = (systemEnv = {}, evidenceFile = '') => buildCommercialEnv({ role: 'api', travelType: 'stretcher', runId: RUN, envFileValues: ENV_FILE, local: LOCAL, evidenceFile, systemEnv });

// ---- 1. loopback binding ------------------------------------------------------------------------------------------------------------------------
test('bind: only the Commercial profile gets a host, and it is 127.0.0.1', () => {
  assert.strictEqual(resolveListenHost({ HC_E2E_PROFILE: 'commercial' }), '127.0.0.1');
  for (const env of [{}, { HC_E2E_PROFILE: '' }, { HC_E2E_PROFILE: 'charter' }, { SYNTHETIC_E2E_ISOLATED: 'true' }]) assert.strictEqual(resolveListenHost(env), null);
  assert.strictEqual(apiEnv().HC_E2E_PROFILE, 'commercial');
});

// The real server.js with a recording `listen`: no listener of any kind is opened.
async function listenArguments(extra) {
  const env = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP']) if (process.env[key] !== undefined) env[key] = process.env[key];
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'helpers', 'listen-probe-child.js')], { cwd: BACKEND, env: { ...env, LISTEN_PROBE: 'stub', ...extra }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let text = '';
    let errors = '';
    child.stdout.on('data', (c) => { text += c; });
    child.stderr.on('data', (c) => { errors += c; });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve(text) : reject(new Error(`exit ${code}: ${errors}`))));
  });
  return JSON.parse(/LISTEN (\{.*\})/.exec(out)[1]);
}

test('bind: without the Commercial profile listen gets the port and the callback only, no host; with it, 127.0.0.1', async () => {
  for (const [extra, expected] of [
    [{}, [4000, 'callback']], [{ PORT: '4555' }, [4555, 'callback']], [{ PORT: '4400', HC_E2E_PROFILE: '' }, [4400, 'callback']],
    [{ PORT: '4400', SYNTHETIC_E2E_ISOLATED: 'true' }, [4400, 'callback']], // the Private Charter E2E API
    [{ PORT: '4400', HC_E2E_PROFILE: 'commercial' }, [4400, '127.0.0.1', 'callback']],
  ]) {
    assert.deepStrictEqual(await listenArguments(extra), { calls: [expected], exportsReturnedServer: true }, JSON.stringify(extra));
  }
});

test('bind and gate: the real server.js under the real guard listens on 127.0.0.1 only, and the gate verifies it from the process itself', async (t) => {
  const evidenceFile = path.join(tmp(), 'e.jsonl');
  fs.writeFileSync(evidenceFile, '');
  const system = {};
  for (const key of require(path.join(dir, 'childEnv')).SYSTEM_KEYS) if (process.env[key] !== undefined) system[key] = process.env[key];
  const env = { ...apiEnv(system, evidenceFile), PORT: '0' }; // an ephemeral port: nothing of a real run is touched
  const child = spawn(process.execPath, ['--require', PRELOAD, path.join(__dirname, 'helpers', 'listen-probe-child.js')], { cwd: BACKEND, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let out = '';
  let errors = '';
  child.stderr.on('data', (c) => { errors += c; });
  const bound = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no READY line: ${errors}`)), 30000);
    child.stdout.on('data', (c) => { out += c; const match = /READY (\{.*\})/.exec(out); if (match) { clearTimeout(timer); resolve(JSON.parse(match[1])); } });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`exited ${code}: ${errors}`)); });
  });
  assert.strictEqual(bound.address, '127.0.0.1');
  assert.strictEqual(await connectProbe('127.0.0.1', bound.port), 'connected');
  for (const address of ['::1', ...externalAddresses(os.networkInterfaces())]) assert.notStrictEqual(await connectProbe(address, bound.port), 'connected', address);

  const result = await runGate({
    evidenceFile, apiEnv: env, apiPid: child.pid, apiPort: bound.port, expectedAllowHosts: apiAllowedHosts(ENV_FILE, LOCAL), urls: {}, workers: () => [],
    probes: { proxyCanaryDenied: async () => true, httpStatus: async () => 0 }, // the real connect, interface and socket-table probes
  });
  for (const name of ['api_guard_installed', 'api_guard_self_test', 'api_effective_allow_list', 'api_effective_environment', 'api_listens_loopback_only', 'api_refuses_other_addresses', 'api_unlisted_host_refused', 'no_egress_violation']) {
    const check = result.checks.find((c) => c.name === name);
    assert.strictEqual(check.status, 'passed', `${name}: ${check.detail}`);
  }
  const written = fs.readFileSync(evidenceFile, 'utf8');
  for (const secret of ['key-secret-value', 'aws-secret-value', 'jwt-secret-value', 'mysql://']) assert.ok(!written.includes(secret), secret);
});

// ---- 4. gate ------------------------------------------------------------------------------------------------------------------------------------
test('guard: an ordinary unlisted external host is refused by name and by connection, and neither reaches DNS or a socket', async () => {
  const script = `
    const dns = require('dns'); const net = require('net');
    const lookup = () => new Promise((r) => dns.lookup('example.com', (e) => r(e && e.code)));
    const connect = () => new Promise((r) => net.connect({ host: 'example.com', port: 443 }).once('error', (e) => r(e.code)).once('connect', () => r('connected')));
    Promise.all([lookup(), connect()]).then(([l, c]) => { process.stdout.write(JSON.stringify({ l, c, reached: global.reachedNetwork.filter((x) => x.includes('example.com')) })); process.exit(0); });`;
  const env = { ...apiEnv(), HC_EGRESS_EVIDENCE: '' };
  for (const key of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP']) if (process.env[key] !== undefined) env[key] = process.env[key];
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--require', path.join(__dirname, 'helpers', 'egress-original-stubs.js'), '--require', PRELOAD, '-e', script], { cwd: BACKEND, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.on('data', (c) => { text += c; });
    child.once('error', reject);
    child.once('exit', () => resolve(text));
  });
  assert.deepStrictEqual(JSON.parse(out), { l: 'EGRESS_BLOCKED', c: 'EGRESS_BLOCKED', reached: [] });
});

function gateWorld({ records, report = {}, probes = {}, intended = { PORT: '4400', BITRIX_SYNC_ENABLED: 'false', RAZORPAY_KEY_ID: 'rzp_test_x' } } = {}) {
  const evidenceFile = path.join(tmp(), 'e.jsonl');
  const lines = records || [
    { pid: 50, kind: 'guard_selftest_passed', probes: ['dns.lookup(unlisted)', 'net.connect(unlisted)'] },
    { pid: 50, kind: 'api_effective_config', allowHosts: ['a'], listening: { address: '127.0.0.1', port: 4400 }, ...describeEnv(intended), ...report },
  ];
  fs.writeFileSync(evidenceFile, lines.map((l) => JSON.stringify({ role: 'api', ...l })).join('\n'));
  return runGate({
    evidenceFile, apiEnv: intended, apiPid: 50, apiPort: 4400, expectedAllowHosts: ['a'], urls: {}, workers: () => [],
    probes: { listListeners: () => [{ address: '127.0.0.1', port: 4400 }], connect: async (h) => (h === '127.0.0.1' ? 'connected' : 'refused'), interfaces: () => ({ lan: [{ address: '192.168.1.20', internal: false }] }), ...probes },
  });
}
const statusOf = async (name, world) => (await gateWorld(world)).checks.find((c) => c.name === name).status;

test('gate: each effective check passes, fails on a difference and is unverifiable when it cannot be made', async () => {
  const all = (await gateWorld()).checks;
  for (const name of ['api_effective_allow_list', 'api_effective_environment', 'api_listens_loopback_only', 'api_refuses_other_addresses', 'api_unlisted_host_refused']) assert.strictEqual(all.find((c) => c.name === name).status, 'passed', name);

  assert.strictEqual(await statusOf('api_effective_allow_list', { report: { allowHosts: ['a', 'evil.example.com'] } }), 'failed');
  assert.strictEqual(await statusOf('api_effective_allow_list', { report: { allowHosts: null } }), 'failed');
  assert.strictEqual(await statusOf('api_effective_environment', { report: { setKeys: ['PORT', 'BITRIX_SYNC_ENABLED', 'RAZORPAY_KEY_ID', 'SMTP_PASS'] } }), 'failed');
  assert.strictEqual(await statusOf('api_effective_environment', { report: { switches: { ...describeEnv({ PORT: '4400' }).switches, BITRIX_SYNC_ENABLED: 'true' } } }), 'failed');
  assert.strictEqual(await statusOf('api_listens_loopback_only', { report: { listening: { address: '::', port: 4400 } } }), 'failed');
  assert.strictEqual(await statusOf('api_listens_loopback_only', { probes: { listListeners: () => [{ address: '127.0.0.1', port: 4400 }, { address: '0.0.0.0', port: 9229 }] } }), 'failed');
  assert.strictEqual(await statusOf('api_listens_loopback_only', { probes: { listListeners: () => [] } }), 'unverifiable');
  assert.strictEqual(await statusOf('api_listens_loopback_only', { probes: { listListeners: () => { throw new Error('denied'); } } }), 'unverifiable');
  assert.strictEqual(await statusOf('api_refuses_other_addresses', { probes: { connect: async (h) => (h === '::1' || h === '127.0.0.1' ? 'connected' : 'refused') } }), 'failed');
  assert.strictEqual(await statusOf('api_refuses_other_addresses', { probes: { connect: async (h) => (h === '127.0.0.1' ? 'connected' : 'unknown:timeout') } }), 'unverifiable');
  assert.strictEqual(await statusOf('api_refuses_other_addresses', { probes: { connect: async () => 'refused' } }), 'unverifiable');
  assert.strictEqual(await statusOf('api_unlisted_host_refused', { records: [{ pid: 50, kind: 'guard_selftest_passed', probes: ['net.connect(name)'] }] }), 'unverifiable');
  assert.strictEqual(await statusOf('api_unlisted_host_refused', { records: [{ pid: 50, kind: 'guard_selftest_failed' }] }), 'failed');
  for (const name of ['api_effective_allow_list', 'api_effective_environment', 'api_listens_loopback_only']) assert.strictEqual(await statusOf(name, { records: [] }), 'unverifiable', name);
});

test('gate: another process\'s evidence is ignored, and any unverifiable required check fails the gate', async () => {
  const foreign = [{ pid: 999, kind: 'guard_selftest_passed', probes: ['dns.lookup(unlisted)', 'net.connect(unlisted)'] }, { pid: 999, kind: 'api_effective_config', allowHosts: ['a'], listening: { address: '127.0.0.1', port: 4400 }, ...describeEnv({}) }];
  const result = await gateWorld({ records: foreign });
  for (const name of ['api_effective_allow_list', 'api_effective_environment', 'api_listens_loopback_only', 'api_unlisted_host_refused']) assert.strictEqual(result.checks.find((c) => c.name === name).status, 'unverifiable', name);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.isolation, 'partial');
});

test('gate: environment differences are names only; Windows system variables and name case are not differences', () => {
  const intended = { RAZORPAY_KEY_SECRET: 'secret-value', SMTP_PASS: '', Path: 'x', PORT: '4400' };
  const report = describeEnv({ RAZORPAY_KEY_SECRET: 'secret-value', SMTP_PASS: '', PATH: 'x', PORT: '4400', LOGONSERVER: 'h', PRISMA_SOMETHING: '1' });
  assert.deepStrictEqual(environmentDifferences(intended, report, { ignore: ['PATH', 'LOGONSERVER'] }), []);
  assert.ok(!JSON.stringify(report).includes('secret-value'));
  assert.deepStrictEqual(environmentDifferences(intended, describeEnv({ PORT: '4400', SMTP_PASS: 'p', NODE_OPTIONS: '--inspect' })), ['missing:PATH', 'missing:RAZORPAY_KEY_SECRET', 'switch:NODE_OPTIONS', 'unexpected:NODE_OPTIONS', 'unexpected:SMTP_PASS']);
});

test('gate: the limitations disclose what is unguarded and are never required', () => {
  const names = LIMITS.map((l) => l.name);
  for (const name of ['web_export_and_admin_portal_egress', 'operator_browser_unfiltered', 'orchestrator_block_list_only', 'api_traffic_outside_javascript', 'workers_on_other_machines', 'tunnel_reachability']) assert.ok(names.includes(name), name);
  assert.ok(LIMITS.every((l) => l.status !== 'passed'));
});

const runDeps = (over = {}) => {
  const backup = path.join(tmp(), 'dump.sql');
  fs.writeFileSync(backup, 'x');
  const calls = [];
  const note = (name, value) => async () => { calls.push(name); return value; };
  const registry = { add: (role) => calls.push(`add:${role}`), ended: () => calls.push('ended'), snapshot: () => {}, terminate: () => calls.push('terminate'), close: () => calls.push('close') };
  const deps = {
    readEnvFile: () => { calls.push('env'); return { ...ENV_FILE, BITRIX24_WEBHOOK_URL: 'https://portal.example.invalid/rest/1/t/', RAZORPAY_WEBHOOK_SECRET: 'w'.repeat(20) }; },
    readLocal: () => ({ ...LOCAL, tunnel: { type: 'quick', publicUrl: 'https://abc.trycloudflare.com/' }, backupFile: backup, backupRestoreVerified: true }),
    workersRunning: () => [], recoverOrphans: () => { calls.push('recover'); return { terminated: [], unresolved: [], unverified: [] }; }, createRegistry: () => registry,
    ask: async (q) => /"(APPROVE [^"]+)"/.exec(q)[1], log: quiet, signals: new EventEmitter(), exit: (code) => calls.push(`exit:${code}`),
    createPolicy: note('policy', { policy: {}, selfTest: Promise.resolve({ ok: true }) }), openDatabase: note('database', { user: { count: async () => 0 } }), clamavReady: note('clamav', true), publisherProblem: async () => null,
    startStack: async () => { calls.push('stack'); return { web: { url: 'w' }, egress: {}, gate: {}, stopAll: async () => { calls.push('stop'); } }; },
    assertGate: note('gate', { checks: [{ name: 'api_guard_installed', required: true, status: 'passed' }] }), ...over,
  };
  return { calls, deps, registry, base: { runsDir: tmp(), locksDir: tmp(), loadPhonePool: () => ({ numbers: ['+910000000000'], testCode: '000000' }) } };
};

test('gate report: required checks and limitations are separate, the outcome is not "isolated", and the order of release is terminate, stop, close', async () => {
  const logs = [];
  const world = runDeps({ log: { ...quiet, log: (m) => logs.push(m) } });
  const { runId } = await orchestrate({ travelType: 'stretcher', gateOnly: true }, world.base, world.deps);
  const report = JSON.parse(fs.readFileSync(path.join(world.base.runsDir, runId, 'gate-report.json'), 'utf8'));
  assert.deepStrictEqual([report.outcome, report.isolation], ['required_checks_passed', 'partial']);
  assert.deepStrictEqual(report.requiredChecks.map((c) => c.name), ['api_guard_installed']);
  assert.deepStrictEqual(report.informationalLimitations, JSON.parse(JSON.stringify(LIMITS)));
  const text = logs.join('\n');
  assert.match(text, /REQUIRED CHECKS[\s\S]*INFORMATIONAL LIMITATIONS[\s\S]*Isolation is PARTIAL/);
  assert.ok(!/isolated/i.test(text), text);
  assert.deepStrictEqual(world.calls.filter((c) => ['terminate', 'stop', 'close'].includes(c)), ['terminate', 'stop', 'close']);
});

test('a waived backup: the warning is printed with the file, the manifest records it, and a verified or unwaived one does neither', async () => {
  const start = async ({ waive = true, verified = false, gateOnly = false } = {}) => {
    const logs = [];
    const world = runDeps({ log: { ...quiet, log: (m) => logs.push(m) }, ask: async () => '' }); // no approval: the run stops right after its manifest is written
    const base = world.deps.readLocal();
    const local = { ...base, backupRestoreVerified: verified, ...(waive && { backupRestoreWaivedFor: base.backupFile }) };
    world.deps.readLocal = () => local;
    let code = null;
    await orchestrate({ travelType: 'stretcher', gateOnly }, world.base, world.deps).catch((err) => { code = err.code; });
    const [runId] = fs.readdirSync(world.base.runsDir);
    const file = runId && path.join(world.base.runsDir, runId, 'manifest.json');
    return { code, local, calls: world.calls, warnings: logs.filter((m) => m.includes('UNVERIFIED BACKUP')), manifest: file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null };
  };

  const waived = await start();
  assert.strictEqual(waived.code, 'approval_refused');
  assert.deepStrictEqual(waived.warnings, [`[commercial] WARNING: UNVERIFIED BACKUP — RESTORE VERIFICATION WAIVED: ${waived.local.backupFile}`]);
  assert.deepStrictEqual(waived.manifest.backupRestore, { restoreVerification: 'UNVERIFIED_WAIVED', backupFile: waived.local.backupFile });
  assert.strictEqual(waived.local.backupRestoreVerified, false);

  const gate = await start({ gateOnly: true });
  assert.deepStrictEqual([gate.code, gate.warnings.length, gate.manifest], [null, 1, null]);

  const verified = await start({ verified: true });
  assert.deepStrictEqual([verified.warnings, 'backupRestore' in verified.manifest], [[], false]);

  const unwaived = await start({ waive: false });
  assert.deepStrictEqual([unwaived.code, unwaived.warnings, unwaived.manifest], ['preflight_failed', [], null]);
  assert.ok(!unwaived.calls.includes('stack'));
});

// ---- 2. process ownership and recovery ----------------------------------------------------------------------------------------------------------
const proc = (pid, parentPid, created, commandLine = '', name = 'node.exe') => ({ pid, parentPid, created: String(created), commandLine, name });
const MARK = processes.runMarker(RUN);
function recorded(listing, add = [['admin-portal', 200, [MARK, 'vite.js']]]) {
  const runsDir = tmp();
  const runDir = path.join(runsDir, RUN);
  fs.mkdirSync(runDir);
  const registry = processes.createRegistry(runDir, RUN, { ownerPid: 100, listProcesses: () => listing, kill: () => {} });
  for (const [role, pid, markers] of add) registry.add(role, pid, markers);
  const read = () => JSON.parse(fs.readFileSync(path.join(runDir, processes.PID_FILE), 'utf8'));
  return { runsDir, runDir, registry, read };
}
// A machine whose process list changes as processes are ended.
function machine(listing, { refuse = [], immortal = [] } = {}) {
  let live = [...listing];
  const killed = [];
  return {
    killed,
    listProcesses: () => [...live],
    kill: (pid) => {
      if (refuse.includes(pid)) throw Object.assign(new Error('denied'), { code: 'EPERM' });
      killed.push(pid);
      if (!immortal.includes(pid)) live = live.filter((p) => p.pid !== pid);
    },
  };
}
const OWNER = proc(100, 1, 10, 'node scripts\\synthetic-e2e-orchestrator\\run.js');
const PORTAL = proc(200, 100, 20, `node ${MARK} x\\vite.js`);
const ESBUILD = proc(201, 200, 21, 'esbuild --service', 'esbuild.exe');
const DEEP = proc(202, 201, 22, 'helper', 'helper.exe');

test('processes: a root and its whole tree are recorded with identity; conhost, the lister and older "children" are not', () => {
  const listing = [OWNER, PORTAL, ESBUILD, DEEP, proc(203, 200, 23, '', 'conhost.exe'), proc(204, 100, 24, 'powershell Get-CimInstance Win32_Process', 'powershell.exe'),
    proc(205, 200, 5, 'older than its supposed parent: the PID was reused'), proc(206, 1, 30, `node ${MARK} lookalike`)];
  const world = recorded(listing);
  world.registry.snapshot();
  const saved = world.read();
  assert.deepStrictEqual(saved.processes.map((p) => [p.pid, p.source, p.created, p.parentPid]), [[200, 'root', '20', 100], [201, 'descendant', '21', 200], [202, 'descendant', '22', 201]]);
  assert.strictEqual(saved.ownerCreated, '10');
});

test('processes: a PID that is not this orchestrator\'s child gives the root no identity', () => {
  const world = recorded([OWNER, proc(200, 55, 20, `node ${MARK} x\\vite.js`)]);
  assert.strictEqual(world.read().processes[0].created, '');
});

test('recovery: the tree is ended, descendants first, including a grandchild whose parent already exited', () => {
  const world = recorded([OWNER, PORTAL, ESBUILD, DEEP]);
  world.registry.snapshot();
  const after = machine([PORTAL, DEEP]); // the owner and the middle process are gone
  const result = processes.recoverOrphans(world.runsDir, { ...after, ownerPid: 999 });
  assert.deepStrictEqual(after.killed, [202, 200]);
  assert.deepStrictEqual(result.unresolved, []);
  assert.strictEqual(world.read().recovered, true);
});

test('recovery: a child that appeared after the last snapshot is taken while its parent is still verifiably alive', () => {
  const world = recorded([OWNER, PORTAL]);
  const after = machine([PORTAL, ESBUILD]);
  processes.recoverOrphans(world.runsDir, { ...after, ownerPid: 999 });
  assert.deepStrictEqual(after.killed, [201, 200]);
});

test('recovery: a reused PID (another creation time) is never ended; an unrecorded lookalike is only reported', () => {
  const world = recorded([OWNER, PORTAL]);
  const after = machine([proc(200, 1, 90, `node ${MARK} x\\vite.js`), proc(300, 1, 91, `node ${MARK} lookalike ${RUN}`)]);
  const result = processes.recoverOrphans(world.runsDir, { ...after, ownerPid: 999 });
  assert.deepStrictEqual(after.killed, []);
  assert.deepStrictEqual([result.unresolved, result.unverified.map((u) => u.pid)], [[], [200, 300]]); // both name the run: reported, nothing more
  assert.strictEqual(world.read().recovered, true);
});

test('recovery: what cannot be verified or ended stays unresolved, and the run is not marked recovered', () => {
  const cases = [
    ['unreadable command line', machine([{ ...PORTAL, commandLine: '' }])],
    ['unreadable creation time', machine([{ ...PORTAL, created: '' }])],
    ['refused kill', machine([PORTAL], { refuse: [200] })],
    ['survives the kill', machine([PORTAL], { immortal: [200] })],
  ];
  for (const [name, after] of cases) {
    const world = recorded([OWNER, PORTAL]);
    const result = processes.recoverOrphans(world.runsDir, { ...after, ownerPid: 999 });
    assert.strictEqual(result.unresolved.length, 1, name);
    assert.strictEqual(result.terminated.length, 0, name);
    assert.strictEqual(world.read().recovered, false, name);
    assert.strictEqual(processes.recoverOrphans(world.runsDir, { ...after, ownerPid: 999 }).unresolved.length, 1, `${name}: still unresolved next time`);
  }
  const renamed = recorded([OWNER, PORTAL, ESBUILD]);
  renamed.registry.snapshot();
  const after = machine([{ ...ESBUILD, name: 'other.exe' }]);
  assert.strictEqual(processes.recoverOrphans(renamed.runsDir, { ...after, ownerPid: 999 }).unresolved.length, 1);
  assert.deepStrictEqual(after.killed, []);
});

test('recovery: an active run, an unreadable record or an unreadable process list ends nothing', () => {
  const active = recorded([OWNER, PORTAL]);
  const running = machine([OWNER, PORTAL]);
  assert.match(processes.recoverOrphans(active.runsDir, { ...running, ownerPid: 999 }).unresolved[0].reason, /still active/);
  assert.throws(() => processes.recoverOrphans(active.runsDir, { listProcesses: () => { throw new Error('unreadable'); }, kill: running.kill, ownerPid: 999 }));
  fs.writeFileSync(path.join(active.runDir, processes.PID_FILE), '{');
  assert.match(processes.recoverOrphans(active.runsDir, { ...running, ownerPid: 999 }).unresolved[0].reason, /unreadable/);
  assert.deepStrictEqual(running.killed, []);
});

test('registry: terminate ends only verified processes, close reports recovered only when all are gone, and a reopened record keeps its entries', () => {
  const runsDir = tmp();
  const runDir = path.join(runsDir, RUN);
  fs.mkdirSync(runDir);
  const world = machine([OWNER, PORTAL, ESBUILD, proc(300, 1, 91, `node ${MARK} lookalike`)], { immortal: [201] });
  const registry = processes.createRegistry(runDir, RUN, { ownerPid: 100, ...world });
  registry.add('admin-portal', 200, [MARK, 'vite.js']);
  registry.terminate();
  assert.deepStrictEqual(world.killed, [201, 200]);
  assert.strictEqual(registry.close(), false);

  const resumed = machine([proc(400, 1, 50, 'node run.js'), proc(500, 400, 60, `node ${MARK} egressGuard.preload.js`)]);
  const again = processes.createRegistry(runDir, RUN, { ownerPid: 400, ...resumed });
  again.add('stage:deal', 500, [MARK, 'egressGuard.preload.js']);
  assert.deepStrictEqual(again.list().map((p) => p.pid), [200, 201, 500]);
  fs.writeFileSync(path.join(runDir, processes.PID_FILE), 'not json');
  assert.throws(() => processes.createRegistry(runDir, RUN, { ownerPid: 400, ...resumed }), { code: 'pid_file_unreadable' });
});

test('a new run and a resume refuse to start while a process is unresolved; recovery comes before preflight', async () => {
  const unresolved = () => ({ terminated: [], unverified: [], unresolved: [{ runId: RUN, pid: 200, reason: 'still running after the attempt to end it' }] });
  const run = runDeps({ recoverOrphans: unresolved });
  await assert.rejects(orchestrate({ travelType: 'stretcher' }, run.base, run.deps), { code: 'unresolved_processes' });
  assert.deepStrictEqual(run.calls, []);
  const resume = runDeps({ recoverOrphans: unresolved });
  fs.mkdirSync(path.join(resume.base.runsDir, RUN));
  engine.writeManifest(path.join(resume.base.runsDir, RUN), { runId: RUN, travelType: 'stretcher', target: {} });
  await assert.rejects(resumeDeal({ resumeDeal: RUN }, resume.base, resume.deps), { code: 'unresolved_processes' });
  assert.deepStrictEqual(resume.calls, []);
  const stale = runDeps({ readLocal: () => ({}) });
  await assert.rejects(orchestrate({ travelType: 'stretcher' }, stale.base, stale.deps), { code: 'preflight_failed' });
  assert.deepStrictEqual(stale.calls, ['recover', 'env']);
});

test('resume-deal: the child is registered, the stop signals release it, and the record is closed', async () => {
  for (const signal of [null, 'SIGINT', 'SIGHUP', 'SIGBREAK', 'SIGTERM']) {
    const child = new EventEmitter();
    Object.assign(child, { pid: 4242, exitCode: null, signalCode: null, kill: () => { child.exitCode = 1; setImmediate(() => child.emit('exit', 1)); } });
    const world = runDeps();
    world.deps.spawnStep = async ({ onSpawn }) => {
      onSpawn(child);
      if (signal) { world.deps.signals.emit(signal); world.deps.signals.emit(signal); await new Promise((r) => child.once('exit', r)); return { code: -1 }; }
      child.exitCode = 0;
      child.emit('exit', 0);
      return { code: 0 };
    };
    const runDir = path.join(world.base.runsDir, RUN);
    fs.mkdirSync(runDir);
    engine.writeManifest(runDir, { runId: RUN, travelType: 'stretcher', target: { eventId: 41, caseReference: 'REQ-1', travelType: 'stretcher' } });
    await resumeDeal({ resumeDeal: RUN }, world.base, world.deps);
    await new Promise((r) => setImmediate(r));
    for (const [call, times] of [['add:stage:deal', 1], ['terminate', 1], ['close', 1]]) assert.strictEqual(world.calls.filter((c) => c === call).length, times, `${signal} ${call}`);
    assert.strictEqual(world.calls.includes('exit:130'), Boolean(signal));
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) assert.strictEqual(world.deps.signals.listenerCount(name), 0);
  }
});

test('start-up records the web export before anything else can happen to it', async () => {
  const order = [];
  const child = new EventEmitter();
  Object.assign(child, { pid: 77, exitCode: 0, signalCode: null });
  const registry = { add: (role) => order.push(`add:${role}`), ended: () => {}, snapshot: () => order.push('snapshot') };
  const deps = {
    processManager: { assertPortsFree: async () => {} },
    webBuild: { prepareBundle: async ({ exporter }) => { await exporter({}); throw Object.assign(new Error('stop here'), { code: 'stop_here' }); }, runExport: async ({ onSpawn }) => onSpawn(child) },
  };
  await assert.rejects(startStack({ runDir: tmp(), runId: RUN, travelType: 'stretcher', envFileValues: ENV_FILE, local: LOCAL, policy: {}, log: quiet, registry, deps }), { code: 'stop_here' });
  assert.deepStrictEqual(order, ['add:web-export']);
});

test('real processes: a parent and its child are recorded from the live listing and both recovered; the socket table is readable', async (t) => {
  const script = "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); console.log(c.pid); setTimeout(() => {}, 60000);";
  const runsDir = tmp();
  const runDir = path.join(runsDir, RUN);
  fs.mkdirSync(runDir);
  const parent = spawn(process.execPath, [MARK, '-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  let childPid = null;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  t.after(() => { for (const pid of [childPid, parent.pid]) if (pid && alive(pid)) process.kill(pid); });
  childPid = Number(await new Promise((resolve) => parent.stdout.once('data', (c) => resolve(String(c).trim()))));
  const registry = processes.createRegistry(runDir, RUN);
  registry.add('stage:test', parent.pid, [MARK]);
  registry.snapshot();
  const file = path.join(runDir, processes.PID_FILE);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const mine = saved.processes.filter((p) => [parent.pid, childPid].includes(p.pid));
  assert.deepStrictEqual(mine.map((p) => [p.pid, p.source]), [[parent.pid, 'root'], [childPid, 'descendant']]);
  assert.ok(mine.every((p) => /^\d+$/.test(p.created)));
  // As after a crash: the owner no longer exists. Only these two are on record for the real recovery to end.
  fs.writeFileSync(file, JSON.stringify({ ...saved, ownerPid: 2147483000, processes: mine }, null, 2));
  const result = processes.recoverOrphans(runsDir);
  assert.deepStrictEqual(result.terminated.map((x) => x.pid), [childPid, parent.pid], JSON.stringify(result));
  assert.deepStrictEqual(result.unresolved, []);
  assert.ok(!alive(parent.pid) && !alive(childPid));

  const listed = await processGuard.listProcessesAsync();
  assert.ok(listed.some((p) => p.pid === process.pid && /^\d+$/.test(p.created)), 'the non-blocking listing');
  assert.deepStrictEqual(processGuard.listListeners(2147483000), [], 'a process with no listener gives an empty list, not an error');

  const server = require('net').createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  assert.ok(processGuard.listListeners(process.pid).some((l) => l.address === '127.0.0.1' && l.port === server.address().port));
});

// ---- Admin Portal listeners ----------------------------------------------------------------------------------------------------------------------
test('gate: the Admin Portal check passes only when every listener of its verified processes is loopback', async () => {
  const run = async ({ pids = [60, 61], sockets = { 60: [{ address: '::1', port: 3200 }], 61: [] }, listListeners } = {}) => {
    const result = await runGate({
      evidenceFile: path.join(tmp(), 'none'), urls: {}, workers: () => [], portalPort: 3200, portalProcesses: pids === 'none' ? undefined : () => pids,
      probes: { listListeners: listListeners || ((pid) => sockets[pid] || []) },
    });
    const check = result.checks.find((c) => c.name === 'admin_portal_listens_loopback_only');
    assert.strictEqual(check.required, true);
    if (check.status !== 'passed') assert.ok(result.failing.includes(`admin_portal_listens_loopback_only=${check.status}`) && !result.ok);
    return check.status;
  };
  assert.strictEqual(await run(), 'passed');
  assert.strictEqual(await run({ sockets: { 60: [{ address: '127.0.0.1', port: 3200 }, { address: '::1', port: 3200 }] } }), 'passed');
  for (const address of ['0.0.0.0', '::', '192.168.1.20', 'fe80::1']) assert.strictEqual(await run({ sockets: { 60: [{ address, port: 3200 }] } }), 'failed', address);
  assert.strictEqual(await run({ sockets: { 60: [{ address: '127.0.0.1', port: 3200 }], 61: [{ address: '0.0.0.0', port: 9999 }] } }), 'failed', 'a helper\'s listener counts');
  assert.strictEqual(await run({ pids: null }), 'unverifiable');
  assert.strictEqual(await run({ pids: 'none' }), 'unverifiable');
  assert.strictEqual(await run({ sockets: {} }), 'unverifiable');
  assert.strictEqual(await run({ listListeners: () => { throw new Error('denied'); } }), 'unverifiable');
});

test('processes: the portal\'s processes are given only when the root is verifiably this run\'s', () => {
  const tree = recorded([OWNER, PORTAL, ESBUILD, DEEP, proc(300, 1, 30, `node ${MARK} x\\vite.js`)]);
  assert.deepStrictEqual(tree.registry.verifiedTree('admin-portal', 200), [200, 201, 202]);
  assert.strictEqual(tree.registry.verifiedTree('admin-portal', 300), null, 'a lookalike is not the portal');
  for (const changed of [{ created: '99' }, { commandLine: 'node other.js' }]) {
    const listing = [OWNER, PORTAL];
    const world = recorded(listing);
    listing[1] = { ...PORTAL, ...changed };
    assert.strictEqual(world.registry.verifiedTree('admin-portal', 200), null, JSON.stringify(changed));
  }
});

// ---- registration: early records and unproven children -------------------------------------------------------------------------------------------
test('processes: observe records new descendants without blocking, never marks anything gone, and is silent once closing', async () => {
  const runDir = tmp();
  let live = [OWNER];
  const registry = processes.createRegistry(runDir, RUN, { ownerPid: 100, listProcesses: () => live, listProcessesAsync: async () => live, kill: () => {} });
  const browser = proc(700, 100, 40, 'msedge', 'msedge.exe');
  live = [OWNER, browser, proc(701, 700, 41, 'msedge --type=renderer', 'msedge.exe')];
  await registry.observe();
  assert.deepStrictEqual(registry.list().map((p) => p.pid), [700, 701]);
  live = [OWNER];
  await registry.observe();
  assert.ok(registry.list().every((p) => !p.endedAt), 'only a synchronous snapshot decides what is gone');
  registry.close();
  live = [OWNER, proc(702, 100, 50, 'late', 'msedge.exe')];
  assert.strictEqual(await registry.observe(), false);
});

test('recovery: a dead orchestrator\'s unrecorded children are unresolved, never ended, and tracked until they and their children are gone', () => {
  const world = recorded([OWNER, PORTAL]);
  const browser = proc(700, 100, 40, 'msedge --remote-debugging-pipe', 'msedge.exe');
  const renderer = proc(701, 700, 41, 'msedge --type=renderer', 'msedge.exe');
  const first = machine([browser, renderer, proc(800, 1, 42, 'unrelated')]);
  const result = processes.recoverOrphans(world.runsDir, { ...first, ownerPid: 999 });
  assert.deepStrictEqual(first.killed, []);
  assert.deepStrictEqual(result.unresolved.map((u) => u.pid), [700, 701]);
  assert.deepStrictEqual(result.unverified, []);
  assert.strictEqual(world.read().recovered, false);
  // The parent exits; its child can no longer be linked by itself, but it was put on record as unproven.
  const second = machine([renderer]);
  assert.deepStrictEqual(processes.recoverOrphans(world.runsDir, { ...second, ownerPid: 999 }).unresolved.map((u) => u.pid), [701]);
  assert.deepStrictEqual([second.killed, world.read().recovered], [[], false]);
  const third = machine([proc(701, 1, 90, 'the PID reused by something else')]);
  assert.deepStrictEqual(processes.recoverOrphans(world.runsDir, { ...third, ownerPid: 999 }).unresolved, []);
  assert.deepStrictEqual([third.killed, world.read().recovered, world.read().unproven], [[], true, []]);
});

test('recovery: unproven children stand beside owned ones; a later holder of the dead PID keeps its own children; unreadable times stay unresolved', () => {
  const mixed = recorded([OWNER, PORTAL]);
  const after = machine([PORTAL, proc(700, 100, 40, 'msedge', 'msedge.exe')]);
  const result = processes.recoverOrphans(mixed.runsDir, { ...after, ownerPid: 999 });
  assert.deepStrictEqual([after.killed, result.unresolved.map((u) => u.pid), mixed.read().recovered], [[200], [700], false]);

  const reused = recorded([OWNER, PORTAL]);
  const other = machine([proc(100, 1, 500, 'a new program with the old PID', 'app.exe'), proc(900, 100, 501, 'its child', 'app.exe'), proc(901, 100, 5, 'older than the dead orchestrator', 'app.exe')]);
  assert.deepStrictEqual(processes.recoverOrphans(reused.runsDir, { ...other, ownerPid: 999 }).unresolved, []);
  assert.strictEqual(reused.read().recovered, true);

  // A record that ended without ever having an identity does not hide a later unrecorded child that was given its PID.
  const ended = recorded([OWNER]); // 200 had already exited when it was added: no identity
  ended.registry.ended(200);
  const reusedPid = machine([proc(200, 100, 60, 'msedge', 'msedge.exe')]);
  assert.deepStrictEqual(processes.recoverOrphans(ended.runsDir, { ...reusedPid, ownerPid: 999 }).unresolved.map((u) => u.pid), [200]);
  assert.deepStrictEqual(reusedPid.killed, []);

  const unreadable = recorded([OWNER, PORTAL]);
  const blind = machine([proc(700, 100, '', '', 'msedge.exe')]);
  assert.deepStrictEqual(processes.recoverOrphans(unreadable.runsDir, { ...blind, ownerPid: 999 }).unresolved.map((u) => u.pid), [700]);
  assert.deepStrictEqual(blind.killed, []);
});
