/* Standalone Node isolation & persistent-fake tests (no DB required). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const dns = require('node:dns');
const { spawnSync } = require('node:child_process');

const BACKEND = path.resolve(__dirname, '..', '..');
const { createFakeBitrixStore, createFakeBitrixServer, deterministicPdfBytes } = require(path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/fakes/fakeBitrix'));
const { createFakeRazorpayStore, createFakeRazorpayServer, signWebhookPayload } = require(path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/fakes/fakeRazorpay'));
const { validateFakeProcessConfig, installFakeServiceBridge, verifyFakeEndpointsReachable } = require(path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/fakes/fakeServiceBridge'));
const { TEST_RAZORPAY_CREDENTIALS, buildPrivateCharterChildEnv, privateCharterEnvProblems, inspectLocalPrerequisites } = require(path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/private-charter/env'));
const { generatePrivateCharterRunId, buildPrivateCharterIdentity, assertOrdinaryPatientName } = require(path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/private-charter/identity'));
const { createPolicy } = require(path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/egressPolicy'));
const egressGuard = require(path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/egressGuard'));
const bitrixApi = require(path.join(BACKEND, 'src/modules/bitrix/bitrix-deal.api'));
const razorpayApi = require(path.join(BACKEND, 'src/modules/payments/razorpay.api'));
const { verifyWebhookSignature } = require(path.join(BACKEND, 'src/modules/payments/razorpay-webhook.signature'));
const { makeHandler: makeRazorpayWebhookHandler } = require(path.join(BACKEND, 'src/modules/payments/razorpay-webhook.controller'));
const { makeHandler: makeBitrixInboundHandler } = require(path.join(BACKEND, 'src/modules/bitrix/bitrix-inbound.controller'));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('persistent fake Bitrix and fake Razorpay share state across separate OS processes', () => {
  const dir = makeTempDir('hc-pc-persist-');
  const bitrixFile = path.join(dir, 'bitrix.json');
  const rzpFile = path.join(dir, 'razorpay.json');
  try {
    // Process A creates a Deal and a Razorpay order
    const procA = spawnSync(process.execPath, [
      '-e',
      `
      const { createFakeBitrixStore } = require(${JSON.stringify(path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/fakes/fakeBitrix'))});
      const { createFakeRazorpayStore } = require(${JSON.stringify(path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/fakes/fakeRazorpay'))});
      const b = createFakeBitrixStore({ stateFile: ${JSON.stringify(bitrixFile)} });
      const added = b.crmDealAdd({ fields: { TITLE: 'CASE-8100000001', CATEGORY_ID: 0, STAGE_ID: 'NEW', UF_CRM_1795169868: 'Aarav Mehta' } });
      b.setQuotation(added.body.result, { profile: 'actual', amount: '125000', currency: 'INR', stageId: 'UC_R55CKV' });
      const r = createFakeRazorpayStore({
        stateFile: ${JSON.stringify(rzpFile)},
        keyId: ${JSON.stringify(TEST_RAZORPAY_CREDENTIALS.keyId)},
        keySecret: ${JSON.stringify(TEST_RAZORPAY_CREDENTIALS.keySecret)},
        webhookSecret: ${JSON.stringify(TEST_RAZORPAY_CREDENTIALS.webhookSecret)},
      });
      const ord = r.createOrder({ amount: 12500000, currency: 'INR', receipt: 'HCP10', notes: { hc_payment_id: '10', hc_invoice_id: '20', hc_environment: 'pc_e2e_fake' } });
      r.captureTestPayment(ord.body.id);
      console.log(JSON.stringify({ dealId: added.body.result, orderId: ord.body.id }));
      `,
    ], { encoding: 'utf8' });
    assert.equal(procA.status, 0, procA.stderr);
    const outA = JSON.parse(procA.stdout.trim());

    // Process B (a completely separate process) reads and mutates the persisted state
    const procB = spawnSync(process.execPath, [
      '-e',
      `
      const { createFakeBitrixStore } = require(${JSON.stringify(path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/fakes/fakeBitrix'))});
      const { createFakeRazorpayStore } = require(${JSON.stringify(path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/fakes/fakeRazorpay'))});
      const b = createFakeBitrixStore({ stateFile: ${JSON.stringify(bitrixFile)} });
      const deal = b.readBackDeal(${JSON.stringify(outA.dealId)});
      const r = createFakeRazorpayStore({
        stateFile: ${JSON.stringify(rzpFile)},
        keyId: ${JSON.stringify(TEST_RAZORPAY_CREDENTIALS.keyId)},
        keySecret: ${JSON.stringify(TEST_RAZORPAY_CREDENTIALS.keySecret)},
        webhookSecret: ${JSON.stringify(TEST_RAZORPAY_CREDENTIALS.webhookSecret)},
      });
      const ord = r.getOrder(${JSON.stringify(outA.orderId)});
      console.log(JSON.stringify({ dealTitle: deal.deal.TITLE, patient: deal.deal.UF_CRM_1795169868, stage: deal.deal.STAGE_ID, orderStatus: ord.body.status, paid: ord.body.amount_paid }));
      `,
    ], { encoding: 'utf8' });
    assert.equal(procB.status, 0, procB.stderr);
    const outB = JSON.parse(procB.stdout.trim());
    assert.deepEqual(outB, {
      dealTitle: 'CASE-8100000001',
      patient: 'Aarav Mehta',
      stage: 'UC_R55CKV',
      orderStatus: 'paid',
      paid: 12500000,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fake Razorpay rejects live keys and reused secrets, and verifies/replays webhook signatures', async () => {
  const dir = makeTempDir('hc-pc-rzp-');
  try {
    const stateFile = path.join(dir, 'rzp.json');
    assert.throws(() => createFakeRazorpayStore({
      stateFile,
      keyId: 'rzp_live_1234567890',
      keySecret: 'secret-1234',
      webhookSecret: 'webhook-secret-12345678',
    }), /test-only keyId/);

    assert.throws(() => createFakeRazorpayStore({
      stateFile,
      keyId: 'rzp_test_1234567890',
      keySecret: 'same-secret-0123456789',
      webhookSecret: 'same-secret-0123456789',
    }), /distinct/);

    const store = createFakeRazorpayStore({
      stateFile,
      keyId: TEST_RAZORPAY_CREDENTIALS.keyId,
      keySecret: TEST_RAZORPAY_CREDENTIALS.keySecret,
      webhookSecret: TEST_RAZORPAY_CREDENTIALS.webhookSecret,
    });
    const ord = store.createOrder({
      amount: 50000,
      currency: 'INR',
      receipt: 'HCP77',
      notes: { hc_payment_id: '77', hc_invoice_id: '88', hc_environment: TEST_RAZORPAY_CREDENTIALS.environmentId },
    });
    const cap = store.captureTestPayment(ord.body.id);
    const built = store.buildWebhookEvent({ event: 'payment.captured', orderId: ord.body.id, paymentId: cap.payment.id });
    const whEnv = {
      RAZORPAY_WEBHOOK_SECRET: TEST_RAZORPAY_CREDENTIALS.webhookSecret,
      RAZORPAY_KEY_SECRET: TEST_RAZORPAY_CREDENTIALS.keySecret,
      PAYMENTS_ENVIRONMENT_ID: TEST_RAZORPAY_CREDENTIALS.environmentId,
    };
    assert.deepEqual(verifyWebhookSignature(built.rawBody, built.signature, { env: whEnv }), { ok: true });
    assert.equal(verifyWebhookSignature(built.rawBody, '0'.repeat(64), { env: whEnv }).ok, false);

    // Deliver & replay against real webhook handler (no TCP listen needed via mock fetch)
    const inboxRows = [];
    const db = {
      integrationInbox: {
        findMany: async () => [],
        findFirst: async () => null,
        create: async ({ data }) => {
          if (inboxRows.some((r) => r.externalEventId === data.externalEventId)) {
            const err = new Error('dup');
            err.code = 'P2002';
            throw err;
          }
          inboxRows.push(data);
          return data;
        },
      },
    };
    const handler = makeRazorpayWebhookHandler({ db, env: whEnv, log: { warn: () => {}, error: () => {} } });
    const mockFetch = async (_url, init) => {
      let statusCode = 200;
      let jsonBody = null;
      const req = { body: init.body, headers: Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k.toLowerCase(), v])) };
      const res = {
        set: () => {},
        status: (code) => { statusCode = code; return res; },
        json: (b) => { jsonBody = b; return res; },
      };
      await handler(req, res);
      return { status: statusCode, text: async () => JSON.stringify(jsonBody) };
    };

    const first = await store.deliverWebhook({
      targetUrl: 'http://127.0.0.1:4401/integrations/razorpay/webhook',
      event: 'payment.captured',
      orderId: ord.body.id,
      paymentId: cap.payment.id,
      fetchImpl: mockFetch,
    });
    assert.equal(first.status, 200);
    assert.equal(inboxRows.length, 1);

    const replayed = await store.replayWebhook(first.deliveryId, {
      targetUrl: 'http://127.0.0.1:4401/integrations/razorpay/webhook',
      fetchImpl: mockFetch,
    });
    assert.equal(replayed.status, 200);
    assert.equal(inboxRows.length, 1, 'replay must not create a second inbox row');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fake Bitrix + fake Razorpay work end-to-end through real API clients and fail closed when blocked or unavailable', async () => {
  const dir = makeTempDir('hc-pc-bridge-');
  const bitrixServer = createFakeBitrixServer({ stateFile: path.join(dir, 'bitrix.json') });
  const rzpServer = createFakeRazorpayServer({
    stateFile: path.join(dir, 'rzp.json'),
    keyId: TEST_RAZORPAY_CREDENTIALS.keyId,
    keySecret: TEST_RAZORPAY_CREDENTIALS.keySecret,
    webhookSecret: TEST_RAZORPAY_CREDENTIALS.webhookSecret,
  });

  // In-process dispatch adapter into the real fake server handlers (works both with and without loopback socket permission)
  const bitrixHandler = bitrixServer.server.listeners('request')[0];
  const rzpHandler = rzpServer.server.listeners('request')[0];
  const dispatchToHandler = (handler, host, port) => async (url, init = {}) => {
    const parsed = new URL(String(url));
    const chunks = [];
    if (init.body !== undefined) {
      chunks.push(Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body)));
    }
    const bodyBuf = Buffer.concat(chunks);
    const req = new (require('stream').Readable)({
      read() {
        if (bodyBuf.length) this.push(bodyBuf);
        this.push(null);
      },
    });
    req.url = `${parsed.pathname}${parsed.search}`;
    req.method = init.method || 'GET';
    req.headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    return new Promise((resolve) => {
      let status = 200;
      const outHeaders = {};
      const resChunks = [];
      const res = {
        writeHead: (s, h = {}) => { status = s; Object.assign(outHeaders, h); },
        end: (chunk) => {
          if (chunk) resChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          const buf = Buffer.concat(resChunks);
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: { get: (k) => outHeaders[k] || outHeaders[k.toLowerCase()] || null },
            text: async () => buf.toString('utf8'),
            json: async () => JSON.parse(buf.toString('utf8')),
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(buf));
                controller.close();
              },
            }),
          });
        },
      };
      handler(req, res);
    });
  };

  try {
    const env = buildPrivateCharterChildEnv({
      role: 'driver',
      runId: 'RUN-20261207-abc123',
      fakeBitrixOrigin: 'http://127.0.0.1:4411',
      fakeRazorpayOrigin: 'http://127.0.0.1:4412',
      envFileValues: {
        DATABASE_URL: 'mysql://root@127.0.0.1:3306/humancare_worldwide_dev',
        BITRIX24_WEBHOOK_URL: 'https://b24-4orefh.bitrix24.in/rest/1/secret/',
      },
      blockedHosts: ['b24-4orefh.bitrix24.in'],
    });
    assert.deepEqual(privateCharterEnvProblems(env, 'driver'), []);
    const validated = validateFakeProcessConfig(env);
    assert.equal(validated.portalHost, '127.0.0.1');

    const localDispatcher = async (url, init) => {
      const parsed = new URL(String(url));
      if (parsed.origin === 'http://127.0.0.1:4411') return dispatchToHandler(bitrixHandler, '127.0.0.1', 4411)(url, init);
      if (parsed.origin === 'http://127.0.0.1:4412') return dispatchToHandler(rzpHandler, '127.0.0.1', 4412)(url, init);
      throw new Error(`Unexpected unisolated fetch destination: ${parsed.origin}`);
    };

    // Install bridge over localDispatcher
    const fakeGlobal = { fetch: localDispatcher };
    const bridge = installFakeServiceBridge({ env, target: fakeGlobal });

    // Verify health probe passes when available, and fails closed when unavailable
    const health = await verifyFakeEndpointsReachable({
      fakeBitrixOrigin: 'http://127.0.0.1:4411',
      fakeRazorpayOrigin: 'http://127.0.0.1:4412',
      fetchImpl: fakeGlobal.fetch,
    });
    assert.equal(health.bitrix.service, 'fake-bitrix');
    assert.equal(health.razorpay.service, 'fake-razorpay');

    // Bitrix Deal create + readback + file download through real bitrix-deal.api.js
    const createdDeal = await bitrixApi.createDeal({
      TITLE: 'CASE-8100000001',
      CATEGORY_ID: 0,
      STAGE_ID: 'NEW',
      UF_CRM_1795176618: 'CASE-8100000001',
      UF_CRM_1795169868: 'Aarav Mehta',
    }, { env, fetchImpl: fakeGlobal.fetch });
    assert.equal(createdDeal.dealId, '9000000001');

    const quotePdf = deterministicPdfBytes('pc-e2e-quote');
    bitrixServer.store.setQuotation(createdDeal.dealId, {
      profile: 'actual',
      pdfBytes: quotePdf,
      amount: '150000',
      currency: 'INR',
      stageId: 'UC_R55CKV',
    });
    const fileField = await bitrixApi.getDealFileField(createdDeal.dealId, 'UF_CRM_1795177914', { env, fetchImpl: fakeGlobal.fetch });
    assert.equal(fileField.status, 'ok');
    const downloaded = await bitrixApi.downloadBitrixFile(fileField.file, { env, fetchImpl: fakeGlobal.fetch });
    assert.equal(Buffer.compare(downloaded.bytes, quotePdf), 0);

    // Razorpay order create + fetch through real razorpay.api.js
    const order = await razorpayApi.createOrder({
      amountMinor: 15000000,
      currency: 'INR',
      receipt: 'HCP99',
      notes: { hc_payment_id: 99, hc_invoice_id: 199, hc_environment: TEST_RAZORPAY_CREDENTIALS.environmentId },
    }, { env, fetchImpl: fakeGlobal.fetch });
    assert.match(order.orderId, /^order_fake[A-Za-z0-9]+$/);
    const fetchedOrder = await razorpayApi.fetchOrder(order.orderId, { env, fetchImpl: fakeGlobal.fetch });
    assert.equal(fetchedOrder.status, 'ok');
    assert.equal(fetchedOrder.order.orderId, order.orderId);

    // Fake-service unavailability stops workflow immediately (never falls back to live)
    bitrixServer.setUnavailable(true);
    rzpServer.setUnavailable(true);
    await assert.rejects(
      () => verifyFakeEndpointsReachable({ fakeBitrixOrigin: 'http://127.0.0.1:4411', fakeRazorpayOrigin: 'http://127.0.0.1:4412', fetchImpl: fakeGlobal.fetch }),
      (err) => err.code === 'fake_service_unavailable',
    );
    await assert.rejects(
      () => razorpayApi.createOrder({
        amountMinor: 10000,
        currency: 'INR',
        receipt: 'HCP100',
        notes: { hc_payment_id: 100, hc_invoice_id: 200, hc_environment: TEST_RAZORPAY_CREDENTIALS.environmentId },
      }, { env, fetchImpl: fakeGlobal.fetch }),
      (err) => err.code === 'server_error',
    );
    bridge.restore();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('child process with private-charter preload blocks live Bitrix and direct Razorpay sockets/DNS/fetch', () => {
  const dir = makeTempDir('hc-pc-preload-');
  try {
    const evidenceFile = path.join(dir, 'evidence.jsonl');
    fs.writeFileSync(evidenceFile, '');
    const env = buildPrivateCharterChildEnv({
      role: 'driver',
      runId: 'RUN-20261207-pre1',
      fakeBitrixOrigin: 'http://127.0.0.1:4411',
      fakeRazorpayOrigin: 'http://127.0.0.1:4412',
      envFileValues: {
        DATABASE_URL: 'mysql://root@127.0.0.1:3306/humancare_worldwide_dev',
        BITRIX24_WEBHOOK_URL: 'https://b24-4orefh.bitrix24.in/rest/1/secret/',
      },
      blockedHosts: ['b24-4orefh.bitrix24.in'],
      evidenceFile,
    });
    const probe = spawnSync(process.execPath, [
      '--require',
      path.join(BACKEND, 'scripts/synthetic-e2e-orchestrator/private-charter/preload.js'),
      '-e',
      `
      const net = require('net');
      const dns = require('dns');
      (async () => {
        const results = {};
        try { await globalThis.fetch('https://b24-4orefh.bitrix24.in/rest/crm.deal.add.json'); results.liveBitrixFetch = 'allowed'; }
        catch (e) { results.liveBitrixFetch = e.code || e.message; }
        try { await globalThis.fetch('https://api.razorpay.com/non-v1/probe'); results.nonV1RazorpayFetch = 'allowed'; }
        catch (e) { results.nonV1RazorpayFetch = e.code || e.message; }
        try { await dns.promises.lookup('b24-4orefh.bitrix24.in'); results.liveBitrixDns = 'allowed'; }
        catch (e) { results.liveBitrixDns = e.code || e.message; }
        try { await dns.promises.lookup('api.razorpay.com'); results.liveRazorpayDns = 'allowed'; }
        catch (e) { results.liveRazorpayDns = e.code || e.message; }
        await new Promise((resolve) => {
          const s = net.connect({ host: 'api.razorpay.com', port: 443 });
          s.on('error', (e) => { results.liveRazorpaySocket = e.code || e.message; resolve(); });
          s.on('connect', () => { results.liveRazorpaySocket = 'allowed'; s.destroy(); resolve(); });
        });
        console.log(JSON.stringify(results));
      })();
      `,
    ], { cwd: BACKEND, env, encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    const out = JSON.parse(probe.stdout.trim());
    assert.equal(out.liveBitrixFetch, 'EGRESS_BLOCKED');
    assert.equal(out.nonV1RazorpayFetch, 'EGRESS_BLOCKED');
    assert.equal(out.liveBitrixDns, 'EGRESS_BLOCKED');
    assert.equal(out.liveRazorpayDns, 'EGRESS_BLOCKED');
    assert.equal(out.liveRazorpaySocket, 'EGRESS_BLOCKED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ordinary fictional patient identity rejects synthetic prefixes and prerequisite inspector reports missing items without secrets', async () => {
  assert.throws(() => assertOrdinaryPatientName('ZZ-SYNTHETIC 123'), /must not use synthetic prefix/);
  assert.throws(() => assertOrdinaryPatientName('E2E-TEST Aarav'), /must not use synthetic prefix/);
  const id = buildPrivateCharterIdentity({ runId: generatePrivateCharterRunId(), phone: '+917000000001', patientName: 'Kavya Deshmukh' });
  assert.equal(id.patientName, 'Kavya Deshmukh');

  const prereq = await inspectLocalPrerequisites({
    envFileValues: {
      DATABASE_URL: 'mysql://root@127.0.0.1:3306/humancare_worldwide_dev',
      BITRIX24_WEBHOOK_URL: 'https://b24-4orefh.bitrix24.in/rest/1/supersecret/',
      RAZORPAY_KEY_ID: 'rzp_test_abcdef1234',
      RAZORPAY_KEY_SECRET: 'supersecretkey',
      RAZORPAY_WEBHOOK_SECRET: 'supersecretwebhook',
    },
    phonePoolPath: path.join(os.tmpdir(), 'does-not-exist-pool.json'),
    clamavProbe: async () => false,
  });
  const text = JSON.stringify(prereq);
  assert.equal(text.includes('supersecret'), false, 'must never leak secret values');
  assert.equal(prereq.normalEnvPointsToRealBitrixPortal, true);
  assert.ok(prereq.missing.some((m) => m.key === 'NON_PRODUCTION_CASE_REFERENCE_BASE'));
  assert.ok(prereq.missing.some((m) => m.key === 'BITRIX_PRIVATE_CHARTER_RUN_SECRET'));
  assert.ok(prereq.missing.some((m) => m.key === 'CLAMAV'));
});
