// The Commercial gate. Nothing that registers a patient or reaches an external service may run until it has passed. Every check ends in exactly one of:
// passed | failed | skipped | unverifiable. The gate passes ONLY when every REQUIRED check is "passed": a skipped or unverifiable required check fails it.
// A pass is NOT full isolation: only the API (and the one-time stages) run under an allow-list. What is not covered is listed as informational limitations.
// Local checks only (connections to this machine's own addresses, the run's evidence file, local process and socket listings).
const http = require('http');
const net = require('net');
const os = require('os');
const evidence = require('../egressEvidence');
const { proxyCanaryDenied, httpStatus } = require('../isolationSelfTest');
const { ENV_ALLOW, normalizeHost } = require('../egressPolicy');
const { SYSTEM_KEYS } = require('../childEnv');
const { environmentDifferences } = require('./effectiveConfig');

const STATUSES = Object.freeze(['passed', 'failed', 'skipped', 'unverifiable']);
const LOOPBACK_V4 = '127.0.0.1';
const UNLISTED_PROBES = Object.freeze(['dns.lookup(unlisted)', 'net.connect(unlisted)']);
// libuv adds these to a child on Windows even when the environment given to it does not hold them.
const OS_ADDED = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR'];

// What is NOT established, always listed so a pass is never read as more than it is. None of these is required.
const LIMITS = Object.freeze([
  { name: 'tunnel_reachability', status: 'skipped', detail: 'would be an external request; the tunnel and webhook address are the operator\'s statement' },
  { name: 'web_export_and_admin_portal_egress', status: 'unverifiable', detail: 'the web export (which has already run) and the Admin Portal run outside the network guard' },
  { name: 'operator_browser_unfiltered', status: 'unverifiable', detail: 'patient and Admin work happens in your own browser: nothing filters it, and nothing shows which browser or app was used' },
  { name: 'orchestrator_block_list_only', status: 'unverifiable', detail: 'this process (database reads, ClamAV check) refuses Bitrix24 only and may start processes' },
  { name: 'workers_on_other_machines', status: 'unverifiable', detail: 'only local node processes can be listed, and only at the moment of the check' },
  { name: 'api_traffic_outside_javascript', status: 'unverifiable', detail: 'the database engine connects natively; the guard cannot see it' },
  { name: 'api_report_is_self_reported', status: 'unverifiable', detail: 'the allow-list and environment are the API\'s own report; secret values are not compared, only which names are set' },
]);

// 'connected' | 'refused' | 'unknown:<code>'
function connectProbe(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs, () => finish('unknown:timeout'));
    socket.once('connect', () => finish('connected'));
    socket.once('error', (err) => finish(err.code === 'ECONNREFUSED' ? 'refused' : `unknown:${err.code || 'error'}`));
    try { socket.connect({ host, port }); } catch (err) { finish(`unknown:${err.code || 'error'}`); }
  });
}

// Every address of this machine that is not loopback (a link-local IPv6 address needs its zone).
const externalAddresses = (interfaces) => Object.values(interfaces || {}).flat()
  .filter((entry) => entry && !entry.internal)
  .map((entry) => (entry.scopeid && /^fe80:/i.test(entry.address) ? `${entry.address}%${entry.scopeid}` : entry.address));

// The status of a GET sent the way the browser sends it: to the filtering proxy, with the full address. 0 when nothing answers.
function statusThroughProxy(proxyPort, url, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const request = http.request({ host: LOOPBACK_V4, port: proxyPort, method: 'GET', path: url, headers: { host: new URL(url).host } }, (response) => {
      response.resume();
      resolve(response.statusCode || 0);
    });
    request.setTimeout(timeoutMs, () => { request.destroy(); resolve(0); });
    request.on('error', () => resolve(0));
    request.end();
  });
}

const defaultProbes = () => ({
  proxyCanaryDenied, httpStatus, statusThroughProxy, connect: connectProbe, interfaces: () => os.networkInterfaces(),
  listListeners: (pid) => require('../processGuard').listListeners(pid),
});

const result = (status, detail = null) => ({ status, detail });
const isLoopbackAddress = (address) => address === '::1' || /^(::ffff:)?127\.\d+\.\d+\.\d+$/i.test(address);

// ctx: { evidenceFile, orchestratorSelfTest: Promise, apiEnv, apiPid, apiPort, expectedAllowHosts, proxyPort, urls: { api, web, portal, forwarder },
//        processes: { name: () => boolean alive }, portalPort, portalProcesses: () => [verified pid] | null, bundle, workers: () => [{ pid, commandLine }],
//        clamavReady: () => boolean, probes? }
async function runGate(ctx) {
  const probes = { ...defaultProbes(), ...(ctx.probes || {}) };
  const checks = [];
  const check = async (name, fn) => {
    let status;
    let detail = null;
    try {
      const outcome = await fn();
      if (outcome === 'skipped' || outcome === 'unverifiable') status = outcome;
      else if (outcome && typeof outcome === 'object') ({ status, detail = null } = outcome);
      else status = outcome === true ? 'passed' : 'failed';
    } catch (err) {
      status = 'unverifiable';
      detail = `could not be checked: ${String(err && (err.code || err.message)).slice(0, 120)}`;
    }
    if (!STATUSES.includes(status)) status = 'unverifiable';
    checks.push({ name, required: true, status, detail });
  };
  const summary = () => evidence.summarize(evidence.readAll(ctx.evidenceFile), ['api']);
  // Only what the process this run spawned wrote about itself.
  const apiRecords = () => (ctx.apiPid ? evidence.readAll(ctx.evidenceFile).filter((r) => r.role === 'api' && r.pid === ctx.apiPid) : []);
  const apiReport = () => apiRecords().filter((r) => r.kind === 'api_effective_config').pop() || null;
  const fromReport = (name, fn) => check(name, async () => {
    const report = apiReport();
    return report ? fn(report) : result('unverifiable', 'the API process reported no effective configuration');
  });

  await check('orchestrator_guard_self_test', async () => {
    if (!ctx.orchestratorSelfTest) return 'skipped';
    const selfTest = await ctx.orchestratorSelfTest;
    return Boolean(selfTest && selfTest.ok === true);
  });
  await check('api_guard_installed', () => summary().byRole.api.installed === true);
  await check('api_guard_self_test', () => summary().byRole.api.selftest === true);
  await check('api_database_identity_humancare_dev', () => summary().byRole.api.identity === true);
  await check('api_egress_is_allow_list', () => { // the INTENDED configuration; the effective one is checked below
    const configured = JSON.parse((ctx.apiEnv && ctx.apiEnv[ENV_ALLOW]) || 'null');
    return Array.isArray(configured) && configured.length > 0 && JSON.stringify([...configured].sort()) === JSON.stringify([...ctx.expectedAllowHosts].sort());
  });
  await fromReport('api_effective_allow_list', (report) => {
    if (!Array.isArray(report.allowHosts) || !report.allowHosts.length) return result('failed', 'the installed policy is not an allow-list');
    const sorted = (hosts) => JSON.stringify(hosts.map(normalizeHost).sort());
    return sorted(report.allowHosts) === sorted(ctx.expectedAllowHosts) ? result('passed') : result('failed', `effective: ${report.allowHosts.join(', ')}`);
  });
  await fromReport('api_effective_environment', (report) => {
    if (!ctx.apiEnv) return result('unverifiable', 'no intended environment');
    const differences = environmentDifferences(ctx.apiEnv, report, { ignore: [...SYSTEM_KEYS, ...OS_ADDED] });
    return differences.length ? result('failed', differences.slice(0, 15).join(', ')) : result('passed');
  });
  await fromReport('api_listens_loopback_only', (report) => {
    const bound = report.listening;
    if (!bound || bound.address !== LOOPBACK_V4 || bound.port !== ctx.apiPort) return result('failed', `reported: ${bound ? `${bound.address}:${bound.port}` : 'nothing'}`);
    const listeners = probes.listListeners(ctx.apiPid);
    const wider = listeners.filter((l) => l.address !== LOOPBACK_V4);
    if (wider.length) return result('failed', `socket table: ${wider.map((l) => `${l.address}:${l.port}`).join(', ')}`);
    if (!listeners.some((l) => l.port === ctx.apiPort)) return result('unverifiable', 'the socket table shows no listener of the API process on its port');
    return result('passed', `${LOOPBACK_V4}:${ctx.apiPort}`);
  });
  await check('api_refuses_other_addresses', async () => {
    if (!ctx.apiPort) return result('unverifiable', 'no API port');
    // Without this, every refusal below would be meaningless.
    if ((await probes.connect(LOOPBACK_V4, ctx.apiPort)) !== 'connected') return result('unverifiable', `${LOOPBACK_V4} does not answer`);
    const addresses = ['::1', ...externalAddresses(probes.interfaces())];
    const answers = await Promise.all(addresses.map(async (address) => [address, await probes.connect(address, ctx.apiPort)]));
    const open = answers.filter(([, answer]) => answer === 'connected').map(([address]) => address);
    if (open.length) return result('failed', `answers on ${open.join(', ')}`);
    const unclear = answers.filter(([, answer]) => answer !== 'refused').map(([address, answer]) => `${address} (${answer})`);
    return unclear.length ? result('unverifiable', unclear.join(', ')) : result('passed', `refused on ${addresses.length} other address(es)`);
  });
  await check('api_unlisted_host_refused', () => {
    const records = apiRecords();
    if (records.some((r) => r.kind === 'guard_selftest_failed')) return result('failed', 'the API\'s self-test failed');
    const passed = records.some((r) => r.kind === 'guard_selftest_passed' && Array.isArray(r.probes) && UNLISTED_PROBES.every((p) => r.probes.includes(p)));
    return passed ? result('passed') : result('unverifiable', 'the API process recorded no refusal of an unlisted host');
  });
  // Every listener of every verified Admin Portal process. Its processes are identified by ownership, never by name or by whatever holds the port.
  await check('admin_portal_listens_loopback_only', () => {
    const pids = ctx.portalProcesses ? ctx.portalProcesses() : null;
    if (!pids || !pids.length) return result('unverifiable', 'the Admin Portal process cannot be verified as this run\'s');
    const listeners = pids.flatMap((pid) => probes.listListeners(pid));
    const wider = listeners.filter((l) => !isLoopbackAddress(l.address));
    if (wider.length) return result('failed', `listens on ${wider.map((l) => `${l.address}:${l.port}`).join(', ')}`);
    if (!listeners.some((l) => l.port === ctx.portalPort)) return result('unverifiable', 'no listener of the Admin Portal on its port was found');
    return result('passed', listeners.map((l) => `${l.address}:${l.port}`).join(', '));
  });
  await check('proxy_canary_denied', async () => (await probes.proxyCanaryDenied(ctx.proxyPort)) === true);
  // The web app calls "localhost" through this proxy, not the address the API is bound to: that path must work before anyone is registered.
  await check('api_reachable_via_browser_proxy', async () => {
    if (!ctx.proxyPort || !ctx.apiPort) return result('unverifiable', 'no browser proxy or API port');
    const status = await probes.statusThroughProxy(ctx.proxyPort, `http://localhost:${ctx.apiPort}/health`);
    if (status === 0) return result('unverifiable', 'the browser proxy did not answer');
    return result(status === 200 ? 'passed' : 'failed', `HTTP ${status}`);
  });
  for (const [name, url, expected] of [['api_reachable', `${ctx.urls.api}/health`, 200], ['web_export_reachable', ctx.urls.web, 200], ['admin_portal_reachable', ctx.urls.portal, 200],
    ['forwarder_refuses_other_paths', `${ctx.urls.forwarder}/health`, 404]]) {
    await check(name, async () => {
      const status = await probes.httpStatus(url);
      return result(status === expected ? 'passed' : 'failed', `HTTP ${status}`);
    });
  }
  await check('web_bundle_targets_isolated_api', () => Boolean(ctx.bundle && ctx.bundle.matchedFiles && ctx.bundle.matchedFiles.length > 0));
  await check('own_processes_alive', () => {
    const entries = Object.entries(ctx.processes || {});
    if (!entries.length) return 'skipped';
    const dead = entries.filter(([, alive]) => !alive()).map(([name]) => name);
    return result(dead.length ? 'failed' : 'passed', dead.length ? `exited: ${dead.join(', ')}` : null);
  });
  await check('clamav_ready', async () => (ctx.clamavReady ? (await ctx.clamavReady()) === true : 'skipped'));
  await check('no_background_worker', () => {
    const found = ctx.workers();
    return result(found.length ? 'failed' : 'passed', found.length ? `pid ${found.map((p) => p.pid).join(', ')}` : null);
  });
  // Read last: a probe above may itself have been refused.
  await check('no_egress_violation', () => {
    const { violations } = summary();
    return result(violations.length ? 'failed' : 'passed', violations.length ? violations.map((v) => `${v.role || '?'}:${v.kind}`).join(', ') : null);
  });

  checks.push(...LIMITS.map((limit) => ({ required: false, ...limit })));
  const failing = checks.filter((c) => c.required && c.status !== 'passed');
  return { ok: failing.length === 0 && checks.some((c) => c.required), isolation: 'partial', checks, failing: failing.map((c) => `${c.name}=${c.status}`) };
}

async function assertGate(ctx) {
  const outcome = await runGate(ctx);
  if (!outcome.ok) throw Object.assign(new Error(`gate failed: ${outcome.failing.join(', ')}`), { code: 'gate_failed', checks: outcome.checks });
  return outcome;
}

module.exports = { runGate, assertGate, connectProbe, externalAddresses, LIMITS, STATUSES };
