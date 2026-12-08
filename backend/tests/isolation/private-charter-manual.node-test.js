// The manual Private Charter runner's safety layer, tested offline: no database, no real network, no environment start.
// Run: node --test tests/isolation/private-charter-manual.node-test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');

const manual = require('../../scripts/synthetic-e2e-orchestrator/private-charter/manual');
const { isHostedCheckoutRequest, FIREBASE_CERT_URL } = require('../../scripts/synthetic-e2e-orchestrator/private-charter/manualPreload');

const BACKEND = path.resolve(__dirname, '..', '..');
const PRELOAD = path.join(BACKEND, 'scripts', 'synthetic-e2e-orchestrator', 'private-charter', 'manualPreload.js');

test('loading the runner opens no database client and creates no upload folder', () => {
  const loaded = Object.keys(require.cache).map((f) => f.replace(/\\/g, '/'));
  assert.ok(!loaded.some((f) => f.endsWith('/src/db/prisma.js') || f.endsWith('/src/middleware/upload.middleware.js')));
});

test('arguments and commands', () => {
  assert.deepEqual(manual.parseArgs(['--phone', '+917000000001']), { phones: ['+917000000001'], resume: null });
  assert.throws(() => manual.parseArgs(['--use-env-database']), /Unknown option/);
  assert.throws(() => manual.parseArgs(['--phone', '12345']), /--phone/);
  assert.throws(() => manual.parseArgs(['--resume', '../x']), /run id/);
  assert.throws(() => manual.testPhones({ phones: [] }, { poolPath: path.join(os.tmpdir(), 'no-such-pool.json') }), /TEST number/);
  assert.deepEqual(manual.parseCommand('quote REQ-1005 --amount 1200'), { name: 'quote', request: 'REQ-1005', amount: '1200' });
  assert.equal(manual.parseCommand('   '), null);
});

test('only a development database served from .synthetic-e2e-runs is accepted', async () => {
  const runs = path.join(BACKEND, '.synthetic-e2e-runs');
  const db = (name, datadir) => ({ $queryRaw: async () => [{ db: name, datadir }] });
  await manual.assertDisposableDatabase(db('humancare_dev', path.join(runs, 'mysql-e2e', 'data') + path.sep));
  await assert.rejects(manual.assertDisposableDatabase(db('humancare_dev', 'C:\\ProgramData\\MySQL\\Data\\')), /not the disposable/);
  await assert.rejects(manual.assertDisposableDatabase(db('humancare_dev', `${runs}-other${path.sep}data`)), /not the disposable/);
  await assert.rejects(manual.assertDisposableDatabase(db('humancare_production', path.join(runs, 'mysql-e2e', 'data'))), /not a development/);
});

test('the certificate download is one GET of one URL and rejects anything unexpected', async () => {
  const asked = [];
  const answer = (statusCode, body) => (url, _options, onResponse) => {
    asked.push(url);
    const req = new EventEmitter();
    const res = Object.assign(new EventEmitter(), { statusCode, headers: { 'cache-control': 'public, max-age=600' }, resume: () => {} });
    process.nextTick(() => { onResponse(res); if (statusCode === 200) { res.emit('data', body); res.emit('end'); } });
    return req;
  };
  const good = await manual.fetchFirebaseCerts({ get: answer(200, JSON.stringify({ k1: '-----BEGIN CERTIFICATE-----\nabc' })), now: () => 0 });
  assert.equal(good.expiresAt, new Date(600000).toISOString());
  assert.deepEqual(asked, [FIREBASE_CERT_URL]);
  await assert.rejects(manual.fetchFirebaseCerts({ get: answer(302, '') }), /HTTP 302/);
  await assert.rejects(manual.fetchFirebaseCerts({ get: answer(200, '{"error":"x"}') }), /unexpected content/);
});

test('every spelling that reaches the hosted Checkout page is intercepted; the other routes are not', () => {
  for (const url of ['/checkout/abc.def', '/CheckOut/abc', '/checkout/abc/', '/checkout/abc?x=1', 'http://127.0.0.1:4401/checkout/abc', '/checkout']) {
    assert.equal(isHostedCheckoutRequest({ url }), true, url);
  }
  for (const url of ['/checkout/return/tok?result=cancelled', '/invoices/5/checkout-sessions', '/health', '/checkouts/1']) {
    assert.equal(isHostedCheckoutRequest({ url }), false, url);
  }
});

// A real child process with the manual preload: the same guard, binding, Checkout page and Firebase verification the API gets.
test('API process: loopback only, no live Checkout, Firebase verified offline, every external host blocked', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-pc-manual-'));
  try {
    // A throwaway key pair stands in for Google's: the public half is what the runner would have downloaded.
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const certsFile = path.join(dir, 'certs.json');
    fs.writeFileSync(certsFile, JSON.stringify({ certs: { testkid: publicKey } }));
    const keyFile = path.join(dir, 'service-account.json');
    fs.writeFileSync(keyFile, JSON.stringify({ type: 'service_account', project_id: 'hc-manual-test', client_email: 'x@hc-manual-test.iam.gserviceaccount.com', private_key: privateKey }));
    const evidenceFile = path.join(dir, 'evidence.jsonl');
    const env = manual.buildManualEnv({
      role: 'api', runId: 'RUN-20300101-abc123', apiPort: 4401, evidenceFile, certsFile, uploadDir: path.join(dir, 'uploads'),
      fakeBitrixOrigin: 'http://127.0.0.1:4411', fakeRazorpayOrigin: 'http://127.0.0.1:4412',
      envFileValues: { DATABASE_URL: 'mysql://u:p@127.0.0.1:1/humancare_dev', FIREBASE_SERVICE_ACCOUNT_PATH: keyFile, STORAGE_PROVIDER: 's3', AWS_S3_BUCKET: 'real', SMTP_HOST: 'real' },
    });
    assert.equal(env.STORAGE_PROVIDER, 'local');
    assert.equal(env.AWS_S3_BUCKET, '');
    assert.equal(env.SMTP_HOST, '');
    assert.equal(env.HC_UPLOAD_DIR, path.join(dir, 'uploads'));
    assert.deepEqual(JSON.parse(env.HC_EGRESS_ALLOW_HOSTS).sort(), ['127.0.0.1', '::1', 'localhost']);

    const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const seconds = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: 'RS256', kid: 'testkid', typ: 'JWT' })}.${b64({
      iss: 'https://securetoken.google.com/hc-manual-test', aud: 'hc-manual-test', sub: 'uid1', user_id: 'uid1', iat: seconds, exp: seconds + 600, auth_time: seconds,
      phone_number: '+917000000001', firebase: { sign_in_provider: 'phone' },
    })}`;
    const token = `${unsigned}.${crypto.sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;

    const script = path.join(dir, 'probe.js');
    fs.writeFileSync(script, `
      const http = require('http');
      const { verifyPhoneProof } = require(${JSON.stringify(path.join(BACKEND, 'src', 'integrations', 'firebase', 'firebase.js'))});
      const server = http.createServer((req, res) => res.end('real-route'));
      server.listen('0', async () => {
        const { address, port } = server.address();
        const get = async (p) => (await fetch('http://127.0.0.1:' + port + p)).text();
        const tried = async (url) => { try { await fetch(url); return 'REACHED'; } catch (e) { return e.code || (e.cause && e.cause.code) || e.name; } };
        const out = {
          address,
          checkout: await get('/checkout/abc'),
          other: await get('/health'),
          phone: await verifyPhoneProof(process.argv[2]),
          forged: await verifyPhoneProof(process.argv[2].slice(0, -6) + 'AAAAAA').then(() => 'ACCEPTED', (e) => e.code),
        };
        out.violationsBeforeProbes = require('fs').readFileSync(process.env.HC_EGRESS_EVIDENCE, 'utf8').split('\\n').filter((l) => l.includes('"blocked_')).length;
        out.external = [];
        for (const url of ['https://checkout.razorpay.com/v1/checkout.js', 'https://www.googleapis.com/', 'https://real.bitrix24.in/rest/']) out.external.push(await tried(url));
        console.log('RESULT ' + JSON.stringify(out));
        process.exit(0);
      });
    `);
    const { code, stdout, stderr } = await new Promise((resolve) => {
      const child = spawn(process.execPath, ['--require', PRELOAD, script, token], { cwd: BACKEND, env: { ...env, NODE_PATH: path.join(BACKEND, 'node_modules') } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('exit', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(code, 0, stderr);
    const out = JSON.parse(stdout.split('RESULT ')[1]);
    assert.equal(out.address, '127.0.0.1');
    assert.match(out.checkout, /payment is disabled/);
    assert.doesNotMatch(out.checkout, /checkout\.razorpay\.com|<script/);
    assert.equal(out.other, 'real-route');
    assert.equal(out.phone, '+917000000001');
    assert.equal(out.forged, 'otp_invalid');
    assert.equal(out.violationsBeforeProbes, 0, 'Firebase verification attempted no external connection');
    assert.deepEqual(out.external, ['EGRESS_BLOCKED', 'EGRESS_BLOCKED', 'EGRESS_BLOCKED']);
    assert.equal(manual.isolationFromEvidence(evidenceFile).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('API process ends on the shutdown message and when its parent disconnects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-pc-manual-'));
  try {
    const certsFile = path.join(dir, 'certs.json');
    fs.writeFileSync(certsFile, JSON.stringify({ certs: { k: 'x' } }));
    const env = manual.buildManualEnv({
      role: 'api', runId: 'RUN-20300101-abc123', evidenceFile: path.join(dir, 'evidence.jsonl'), certsFile, uploadDir: dir,
      fakeBitrixOrigin: 'http://127.0.0.1:4411', fakeRazorpayOrigin: 'http://127.0.0.1:4412', envFileValues: { DATABASE_URL: 'mysql://u:p@127.0.0.1:1/humancare_dev' },
    });
    const script = path.join(dir, 'serve.js');
    fs.writeFileSync(script, "require('http').createServer(() => {}).listen(0, () => process.send('up'));");
    for (const end of [(child) => child.send({ type: 'shutdown' }), (child) => child.disconnect()]) {
      const child = spawn(process.execPath, ['--require', PRELOAD, script], { cwd: BACKEND, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      await new Promise((resolve) => child.once('message', resolve));
      const exited = new Promise((resolve) => child.once('exit', resolve));
      end(child);
      const kill = setTimeout(() => child.kill(), 5000);
      assert.equal(await exited, 0);
      clearTimeout(kill);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
