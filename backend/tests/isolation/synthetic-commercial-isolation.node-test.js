// Commercial E2E harness: environments, egress rules, worker detection, preflight and the webhook forwarder. No database, no external service, no application
// server: loopback listeners on ephemeral ports and one short child process under the guard. Every value is fake.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const BACKEND = path.resolve(__dirname, '..', '..');
const dir = path.join(BACKEND, 'scripts', 'synthetic-e2e-orchestrator');
const { createPolicy, policyToEnv, policyFromEnv, ENV_ALLOW } = require(path.join(dir, 'egressPolicy'));
const { backgroundMatches } = require(path.join(dir, 'processGuard'));
const { buildCommercialEnv, stageAllowedHosts, ROLES } = require(path.join(dir, 'commercial', 'env'));
const config = require(path.join(dir, 'commercial', 'config'));
const { createWebhookForwarder, WEBHOOK_PATH, MAX_BODY } = require(path.join(dir, 'commercial', 'webhookForwarder'));
const apiEntry = require(path.join(BACKEND, 'src', 'synthetic-e2e-api'));
const { parseArgs } = require(path.join(dir, 'run'));

const ENV_FILE = Object.freeze({
  DATABASE_URL: 'mysql://app:pw@localhost:3306/humancare_dev', JWT_ACCESS_SECRET: 'a'.repeat(40), JWT_REFRESH_SECRET: 'b'.repeat(40),
  BITRIX24_WEBHOOK_URL: 'https://portal.example.invalid/rest/1/fake-token/', BITRIX_ALLOWED_PORTAL_HOST: 'portal.example.invalid', BITRIX_INBOUND_APPLICATION_TOKEN: 'inbound-fake',
  AWS_ACCESS_KEY_ID: 'AKIAFAKE', AWS_SECRET_ACCESS_KEY: 'fake-secret', AWS_S3_BUCKET: 'the-env-bucket', AWS_REGION: 'ap-south-1', STORAGE_PROVIDER: 's3',
  RAZORPAY_KEY_ID: 'rzp_test_FAKE000000', RAZORPAY_KEY_SECRET: 'fake-key-secret', RAZORPAY_WEBHOOK_SECRET: 'fake-webhook-secret-000000',
  PAYMENTS_ENABLED: 'true', BITRIX_SYNC_ENABLED: 'true', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', BITRIX_PRODUCTION_DATA_ENABLED: 'true',
  SMTP_HOST: 'smtp.invalid', SMTP_PASS: 'x', SOME_UNKNOWN_SECRET: 'must-not-pass', DOCUMENT_AUTO_SHARE: 'true', PUSH_DELIVERY_ENABLED: 'true',
});
const LOCAL = Object.freeze({ testBucket: 'hc-e2e-test', testRegion: 'ap-south-1', paymentsEnvironmentId: 'e2e-local', attachAdminId: 4, autoPublishAdminId: 2 });
const RUN = 'RUN-20261127-abc123';
const envFor = (role, travelType = 'stretcher') => buildCommercialEnv({
  role, travelType, runId: RUN, envFileValues: ENV_FILE, local: LOCAL, evidenceFile: 'e.jsonl', apiPolicy: createPolicy({ blockedHosts: ['portal.example.invalid'] }), systemEnv: {},
});
const SWITCHES = ['BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED', 'BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED', 'BITRIX_COMMERCIAL_DOCUMENTS_ENABLED', 'BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED', 'BITRIX_COMMERCIAL_QUOTATION_ENABLED'];
const onOf = (env) => SWITCHES.filter((k) => env[k] === 'true');

test('every child: development, the run id, the test bucket; nothing else of .env passes and no dangerous switch survives', () => {
  for (const role of ROLES) {
    const env = envFor(role);
    assert.strictEqual(env.NODE_ENV, 'development', role);
    assert.strictEqual(env.BITRIX_COMMERCIAL_E2E_RUN_ID, RUN);
    assert.strictEqual(env.AWS_S3_BUCKET, 'hc-e2e-test');
    assert.strictEqual(env.SOME_UNKNOWN_SECRET, '');
    assert.strictEqual(env.SMTP_HOST, '');
    assert.strictEqual(env.SMTP_PASS, '');
    assert.strictEqual(env.BITRIX_PRIVATE_CHARTER_DEAL_ENABLED, 'false');
    assert.strictEqual(env.BITRIX_QUOTATION_SYNC_ENABLED, 'false');
    assert.strictEqual(env.BITRIX_PRODUCTION_DATA_ENABLED, '');
    assert.strictEqual(env.PUSH_DELIVERY_ENABLED, 'false');
    assert.strictEqual(env.BITRIX_INBOUND_APPLICATION_TOKEN, '');
    assert.strictEqual(env.DOCUMENT_AUTO_SHARE, role === 'attach' ? 'true' : '');
  }
  assert.strictEqual(ENV_FILE.BITRIX_SYNC_ENABLED, 'true', 'the file values are not modified');
});

test('the API has no Bitrix access at all, and Razorpay test values; it passes its own Commercial start-up rules', () => {
  const env = envFor('api');
  assert.strictEqual(env.BITRIX_SYNC_ENABLED, 'false');
  for (const key of ['BITRIX24_WEBHOOK_URL', 'BITRIX_ALLOWED_PORTAL_HOST']) assert.strictEqual(env[key], '');
  assert.deepStrictEqual(onOf(env), []);
  assert.strictEqual(env.PORT, '4400');
  assert.strictEqual(env.ADMIN_WEBAUTHN_ORIGIN, 'http://localhost:3200');
  // The guard itself is only installed in a spawned process; every other rule must pass.
  assert.deepStrictEqual(apiEntry.apiConfigurationProblems(env), ['egress_guard_not_installed']);
});

test('the API refuses live keys, live mode, another bucket, a production id, Bitrix credentials; without the profile the old rules apply', () => {
  const problems = (over) => apiEntry.apiConfigurationProblems({ ...envFor('api'), ...over });
  assert.ok(problems({ RAZORPAY_KEY_ID: 'rzp_live_x' }).includes('razorpay_key_not_test_mode'));
  assert.ok(problems({ PAYMENTS_LIVE_MODE: 'true' }).includes('payments_live_mode_set'));
  assert.ok(problems({ AWS_S3_BUCKET: 'the-env-bucket' }).includes('storage_not_the_test_bucket'));
  assert.ok(problems({ PAYMENTS_ENVIRONMENT_ID: 'production' }).includes('payments_environment_id_not_test'));
  assert.ok(problems({ BITRIX24_WEBHOOK_URL: 'https://x/' }).includes('bitrix24_webhook_url_not_blank'));
  assert.ok(problems({ BITRIX_SYNC_ENABLED: 'true' }).includes('bitrix_sync_not_false'));
  const privateCharterProfile = problems({ HC_E2E_PROFILE: '' });
  for (const code of ['razorpay_key_id_not_blank', 'aws_access_key_id_not_blank', 'payments_enabled']) assert.ok(privateCharterProfile.includes(code), code);
});

test('each stage turns on exactly its own switches, per travel type', () => {
  assert.deepStrictEqual(onOf(envFor('deal', 'stretcher')), ['BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED']);
  assert.deepStrictEqual(onOf(envFor('deal', 'wheelchair')), ['BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED']);
  assert.deepStrictEqual(onOf(envFor('attach')), ['BITRIX_COMMERCIAL_DOCUMENTS_ENABLED']);
  assert.strictEqual(envFor('attach').DOCUMENT_AUTO_SHARE_ADMIN_ID, '4');
  assert.deepStrictEqual(onOf(envFor('detect')), ['BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED', 'BITRIX_COMMERCIAL_QUOTATION_ENABLED']);
  for (const role of ['sync', 'scan', 'webhook']) assert.deepStrictEqual(onOf(envFor(role)), ['BITRIX_COMMERCIAL_QUOTATION_ENABLED'], role);
  // Only the publish process has automatic publication on; every other one, the API included, has it off.
  assert.deepStrictEqual(onOf(envFor('publish')), ['BITRIX_COMMERCIAL_QUOTATION_ENABLED']);
  assert.strictEqual(envFor('publish').QUOTATION_AUTO_PUBLISH, 'true');
  assert.strictEqual(envFor('publish').QUOTATION_AUTO_PUBLISH_ADMIN_ID, '2');
  for (const role of ROLES.filter((r) => r !== 'publish')) assert.strictEqual(envFor(role).QUOTATION_AUTO_PUBLISH, 'false', role);
  for (const role of ROLES.filter((r) => r !== 'api')) assert.strictEqual(envFor(role).PAYMENTS_ENABLED, role === 'webhook' ? 'true' : 'false', role);
  const webhook = envFor('webhook');
  assert.strictEqual(webhook.RAZORPAY_KEY_ID, '');
  assert.strictEqual(webhook.RAZORPAY_KEY_SECRET, '');
  assert.ok(webhook.RAZORPAY_WEBHOOK_SECRET);
});

test('a stage may reach only the portal and the test bucket; the policy survives the trip through the environment', () => {
  const hosts = stageAllowedHosts(ENV_FILE, LOCAL, 'sync');
  assert.deepStrictEqual(hosts, ['portal.example.invalid', 'hc-e2e-test.s3.ap-south-1.amazonaws.com']);
  const policy = policyFromEnv(envFor('sync'));
  for (const host of [...hosts, 'localhost', '127.0.0.1', '::1']) assert.strictEqual(policy.isBlocked(host), false, host);
  for (const host of ['api.razorpay.com', 'other.bitrix24.in', 'the-env-bucket.s3.ap-south-1.amazonaws.com', 'example.com', 's3.ap-south-1.amazonaws.com', '93.184.216.34', '127.0.0.2', 'egress-canary.bitrix24.invalid']) {
    assert.strictEqual(policy.isBlocked(host), true, host);
  }
});

test('the default (block-list) policy and its environment are unchanged', () => {
  const policy = createPolicy({ blockedHosts: ['portal.example.invalid'] });
  assert.strictEqual(policy.isBlocked('example.com'), false);
  assert.strictEqual(policy.isBlocked('portal.example.invalid'), true);
  assert.strictEqual(policy.allowOnlyHosts(), null);
  assert.ok(!(ENV_ALLOW in policyToEnv(policy)));
});

test('a process under the step role is refused other hosts and cannot load the general worker or a job', async () => {
  const env = { ...Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP'].filter((k) => process.env[k]).map((k) => [k, process.env[k]])), ...envFor('sync'), HC_EGRESS_EVIDENCE: '' };
  const script = `
    const net = require('net');
    const out = {};
    for (const [name, file] of [['worker', './src/worker.js'], ['jobs', './src/jobs/index.js']]) { try { require(require('path').resolve(file)); out[name] = 'loaded'; } catch (e) { out[name] = e.code; } }
    const socket = net.connect({ host: 'api.razorpay.com', port: 443 });
    socket.on('error', (e) => { out.razorpay = e.code; console.log(JSON.stringify(out)); process.exit(0); });
    socket.on('connect', () => { out.razorpay = 'connected'; console.log(JSON.stringify(out)); process.exit(0); });
  `;
  const output = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--require', path.join(dir, 'egressGuard.preload.js'), '-e', script], { cwd: BACKEND, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.on('data', (c) => { text += c; });
    child.on('error', reject);
    child.on('exit', () => resolve(text));
  });
  assert.deepStrictEqual(JSON.parse(output.trim().split('\n').pop()), { worker: 'EGRESS_BLOCKED', jobs: 'EGRESS_BLOCKED', razorpay: 'EGRESS_BLOCKED' });
});

test('worker detection sees every worker and runner entry, however started, and nothing else', () => {
  const match = (commandLine) => backgroundMatches([{ pid: 1, commandLine }]).length === 1;
  for (const line of ['node src/worker.js', 'node worker.js', '"C:\\node.exe" "C:\\x\\backend\\src\\worker.js"', 'node src/commercial-quotation-worker.js --once', 'node src\\quotation-sync-worker.js',
    'node src/push-delivery-worker.js', 'node scripts/dispatch-deal-event.js --execute', 'node src/jobs/bitrix-retry.job.js', 'node "C:\\n\\npm-cli.js" run start:worker']) assert.ok(match(line), line);
  for (const line of ['node src/server.js', 'node src/synthetic-e2e-api.js', 'node vite.js --port 3200', 'node myworker.json', 'node scripts/synthetic-e2e-orchestrator/run.js --travel-type wheelchair']) assert.ok(!match(line), line);
});

test('preflight: dedicated bucket, test mode, tunnel kind, allowlist, backup, admin', () => {
  const stat = { size: 10, mtimeMs: Date.now() };
  const local = { ...LOCAL, tunnel: { type: 'quick', publicUrl: 'https://abc.trycloudflare.com/' }, backupFile: path.join(os.tmpdir(), 'dump.sql'), backupRestoreVerified: true };
  const check = (over = {}, env = {}, s = stat) => config.preflightProblems({ ...local, ...over }, { ...ENV_FILE, ...env }, { fsImpl: { statSync: () => s } });
  assert.deepStrictEqual(check(), []);
  assert.deepStrictEqual(check({}, { DATABASE_URL: 'mysql://a:b@localhost:3306/humancare_worldwide_dev' }), []);
  assert.deepStrictEqual(check({ testBucket: 'the-env-bucket' }), ['test_bucket_is_the_env_bucket']);
  assert.deepStrictEqual(check({}, { RAZORPAY_KEY_ID: 'rzp_live_abc' }), ['razorpay_key_not_test_mode']);
  assert.deepStrictEqual(check({}, { PAYMENTS_LIVE_MODE: 'true' }), ['payments_live_mode_set']);
  assert.deepStrictEqual(check({ paymentsEnvironmentId: 'prod-in' }), ['payments_environment_id_invalid']);
  assert.deepStrictEqual(check({ tunnel: { type: 'named', publicUrl: 'https://abc.trycloudflare.com/' } }), ['tunnel_named_url_is_a_quick_url']);
  assert.deepStrictEqual(check({ tunnel: { type: 'quick', publicUrl: 'http://localhost:4400/' } }), ['tunnel_public_url_invalid']);
  assert.deepStrictEqual(check({}, { BITRIX_ALLOWED_PORTAL_HOST: '' }), ['portal_allowlist_required']);
  assert.deepStrictEqual(check({}, { DATABASE_URL: 'mysql://a:b@db.example.com/humancare_dev' }), ['database_not_local_humancare_dev']);
  assert.deepStrictEqual(check({}, { DATABASE_URL: 'mysql://a:b@db.example.com/humancare_worldwide_dev' }), ['database_not_local_humancare_dev']);
  assert.deepStrictEqual(check({}, { DATABASE_URL: 'mysql://a:b@localhost/humancare_test' }), ['database_not_local_humancare_dev']);
  assert.deepStrictEqual(check({}, { DATABASE_URL: 'mysql://a:b@localhost/humancare_production' }), ['database_not_local_humancare_dev']);
  assert.deepStrictEqual(check({}, { DATABASE_URL: 'mysql://a:b@localhost/humancare_unknown' }), ['database_not_local_humancare_dev']);
  assert.deepStrictEqual(check({}, { DATABASE_URL: 'mysql://a:b@localhost/HUMANCARE_WORLDWIDE_DEV' }), ['database_not_local_humancare_dev']);
  assert.deepStrictEqual(check({}, {}, { size: 10, mtimeMs: Date.now() - 25 * 3600 * 1000 }), ['backup_older_than_24_hours']);
  assert.deepStrictEqual(check({}, {}, { size: 0, mtimeMs: Date.now() }), ['backup_file_empty']);
  assert.deepStrictEqual(check({ backupRestoreVerified: false }), ['backup_restore_not_confirmed']);
  assert.deepStrictEqual(check({ backupFile: path.join(BACKEND, 'dump.sql') }), ['backup_file_inside_repository']);
  assert.deepStrictEqual(check({ attachAdminId: 0 }), ['attach_admin_id_missing']);
  for (const bad of [0, undefined, '2']) assert.deepStrictEqual(check({ autoPublishAdminId: bad }), ['auto_publish_admin_id_missing']);
});

test('orchestrator live database identity check accepts DEVELOPMENT_DATABASES when passed, and rejects production/unknown names', async () => {
  const orchestratorConfig = require(path.join(BACKEND, 'scripts', 'synthetic-e2e-orchestrator', 'config'));
  const { DEVELOPMENT_DATABASES } = require(path.join(BACKEND, 'src', 'common', 'safety', 'development-databases'));
  const fake = (db) => ({ $queryRaw: async () => [{ db }] });
  assert.strictEqual(await orchestratorConfig.checkDatabaseIdentity(fake('humancare_dev'), { allowedDatabases: DEVELOPMENT_DATABASES }), 'humancare_dev');
  assert.strictEqual(await orchestratorConfig.checkDatabaseIdentity(fake('humancare_worldwide_dev'), { allowedDatabases: DEVELOPMENT_DATABASES }), 'humancare_worldwide_dev');
  for (const bad of ['humancare_production', 'humancare_test', 'humancare_unknown', 'HUMANCARE_WORLDWIDE_DEV', null, '']) {
    await assert.rejects(orchestratorConfig.checkDatabaseIdentity(fake(bad), { allowedDatabases: DEVELOPMENT_DATABASES }), { code: 'database_wrong' });
  }
  await assert.rejects(orchestratorConfig.checkDatabaseIdentity(fake('humancare_worldwide_dev')), { code: 'database_wrong' });
});

test('backup restore waiver: only the exact file it names, nothing else waived, and never recorded as verified', () => {
  const file = path.join(os.tmpdir(), 'humancare_dev-full-20261128-150713.sql');
  const fresh = { size: 10, mtimeMs: Date.now() };
  const local = { ...LOCAL, tunnel: { type: 'quick', publicUrl: 'https://abc.trycloudflare.com/' }, backupFile: file, backupRestoreVerified: false, backupRestoreWaivedFor: file };
  const check = (over = {}, s = fresh) => config.preflightProblems({ ...local, ...over }, ENV_FILE, { fsImpl: { statSync: () => { if (!s) throw new Error('ENOENT'); return s; } } });
  const refused = ['backup_restore_not_confirmed'];

  assert.deepStrictEqual(check(), []);
  assert.deepStrictEqual(config.backupWaiver(local), { restoreVerification: 'UNVERIFIED_WAIVED', backupFile: file });
  assert.strictEqual(config.WAIVER_WARNING, 'UNVERIFIED BACKUP — RESTORE VERIFICATION WAIVED');
  assert.strictEqual(local.backupRestoreVerified, false, 'the waiver never turns it into a verification');

  // Another backup file than the waived one.
  assert.deepStrictEqual(check({ backupFile: path.join(os.tmpdir(), 'humancare_dev-full-20261129-090000.sql') }), refused);
  // A missing or incorrect waiver: never a prefix, another case, another spelling of the path, or a mere "true".
  for (const waivedFor of [undefined, null, '', true, 'true', '*', os.tmpdir(), `${file} `, file.toUpperCase(), `${file}.bak`, file.replace(/([\\/])/, '$1$1'), path.basename(file)]) {
    assert.deepStrictEqual(check({ backupRestoreWaivedFor: waivedFor }), refused, String(waivedFor));
  }
  assert.deepStrictEqual(check({ backupFile: undefined, backupRestoreWaivedFor: undefined }), ['backup_file_missing']);

  // Every other backup check still applies to the waived file.
  assert.deepStrictEqual(check({}, { size: 10, mtimeMs: Date.now() - 25 * 3600 * 1000 }), ['backup_older_than_24_hours']);
  assert.deepStrictEqual(check({}, { size: 0, mtimeMs: Date.now() }), ['backup_file_empty']);
  assert.deepStrictEqual(check({}, null), ['backup_file_missing']);
  const inside = path.join(BACKEND, 'dump.sql');
  assert.deepStrictEqual(check({ backupFile: inside, backupRestoreWaivedFor: inside }), ['backup_file_inside_repository']);
  // And every other preflight check.
  assert.deepStrictEqual(check({ autoPublishAdminId: undefined }), ['auto_publish_admin_id_missing']);

  // A really verified backup relies on no waiver, so nothing is announced or recorded.
  assert.strictEqual(config.backupWaiver({ ...local, backupRestoreVerified: true }), null);
});

test('the example local settings do not pass preflight as copied, and the file is ignored by git', () => {
  const example = JSON.parse(fs.readFileSync(path.join(dir, 'commercial-e2e.local.json.example'), 'utf8'));
  assert.ok(config.preflightProblems(example, ENV_FILE).length > 0);
  assert.match(fs.readFileSync(path.join(BACKEND, '.gitignore'), 'utf8'), /^\/scripts\/synthetic-e2e-orchestrator\/commercial-e2e\.local\.json\r?$/m);
});

test('the forwarder passes only the webhook path, byte for byte with its signature, and can replay it', async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(200); res.end(); });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const forwarder = createWebhookForwarder({ port: 0, upstreamPort: upstream.address().port });
  const { port } = await forwarder.listen();
  t.after(async () => { await forwarder.close(); upstream.close(); upstream.closeAllConnections(); });

  const send = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(body);
  });
  assert.deepStrictEqual(forwarder.deliveries(), []);
  for (const [method, url] of [['GET', WEBHOOK_PATH], ['POST', '/admin/login'], ['POST', `${WEBHOOK_PATH}?x=1`], ['POST', `${WEBHOOK_PATH}/`], ['GET', '/health'], ['POST', '/integrations/razorpay/../../admin/login']]) {
    assert.strictEqual(await send(method, url, ''), 404, `${method} ${url}`);
  }
  assert.strictEqual(seen.length, 0);
  const body = Buffer.from('{"event":"payment.failed",  "x":1,"x":2}');
  assert.strictEqual(await send('POST', WEBHOOK_PATH, body, { 'content-type': 'application/json', 'x-razorpay-signature': 'sig', 'x-razorpay-event-id': 'ev', authorization: 'Bearer nope', cookie: 'a=b' }), 200);
  assert.ok(seen[0].body.equals(body));
  assert.strictEqual(seen[0].headers['x-razorpay-signature'], 'sig');
  assert.strictEqual(seen[0].headers.authorization, undefined);
  assert.strictEqual(seen[0].headers.cookie, undefined);
  assert.strictEqual(await forwarder.replay(forwarder.deliveries()[0]), 200);
  assert.ok(seen[1].body.equals(body));
  assert.strictEqual(await send('POST', WEBHOOK_PATH, Buffer.alloc(MAX_BODY + 1)), 413);
  assert.strictEqual(seen.length, 2);
});

test('run options: a Private Charter command line parses as before; Commercial options need values', () => {
  assert.deepStrictEqual(Object.keys(parseArgs([])).sort(), ['apply', 'cleanup', 'gateOnly', 'headless', 'recover', 'reuseWebBuild']);
  assert.strictEqual(parseArgs(['--travel-type', 'wheelchair']).travelType, 'wheelchair');
  assert.strictEqual(parseArgs(['--resume-deal', RUN]).resumeDeal, RUN);
  assert.strictEqual(parseArgs(['--cleanup-record', RUN, '--confirm', 'file-removed']).confirm, 'file-removed');
  assert.throws(() => parseArgs(['--travel-type']), /needs a value/);
});

// The existing source rules (synthetic-isolation-env) read only the top folder of the orchestrator, so they are repeated here for commercial/.
test('the Commercial sources touch no firewall, write no .env or mobile file, and never load the general worker, a job or dispatch-deal-event', () => {
  const folder = path.join(dir, 'commercial');
  for (const name of fs.readdirSync(folder).filter((n) => n.endsWith('.js'))) {
    const code = fs.readFileSync(path.join(folder, name), 'utf8').replace(/\/\/.*$/gm, '');
    assert.ok(!/NetFirewallRule|netsh|advfirewall/i.test(code), `${name} touches the firewall`);
    assert.ok(!/(writeFile|appendFile|copyFile|rename|unlink|rm|truncate)\w*\s*\([^)]*(ENV_FILE|\.env\b|MOBILE_ROOT)/.test(code), `${name} writes to an .env or mobile path`);
    assert.ok(!/require\([^)]*(src\/worker|src\/jobs|\/jobs\/|dispatch-deal-event)/.test(code), `${name} loads a worker, job or the dispatch script`);
  }
});

// The EXISTING one-time publication runner accepts the environment the harness builds for it: the application's own settings rules, no new mechanism.
test('the publish process passes the application\'s own automatic-publication rules, for this run\'s quotations only', () => {
  const { readSettings } = require(path.join(BACKEND, 'src', 'modules', 'quotations', 'quotation-auto-publish.config'));
  const local = { ...LOCAL };
  const env = buildCommercialEnv({
    role: 'publish', travelType: 'stretcher', runId: RUN, local, evidenceFile: '', publishFrom: '2026-11-27T10:00:00.000Z', systemEnv: {},
    envFileValues: { ...ENV_FILE, DATABASE_URL: 'mysql://a:b@localhost:3306/humancare_dev' },
  });
  const { settings, problem } = readSettings(env);
  assert.strictEqual(problem, undefined);
  assert.deepStrictEqual([settings.serviceKeys.includes('commercialair_stretcher'), settings.serviceKeys.includes('privatecharter'), settings.adminId, settings.settleSeconds, settings.developmentOnly],
    [true, false, 2, 120, true]);
  assert.strictEqual(settings.from.toISOString(), '2026-11-27T10:00:00.000Z');
  assert.strictEqual(readSettings({ ...env, QUOTATION_AUTO_PUBLISH_FROM: '' }).problem, 'cutoff_missing_or_invalid');
});
