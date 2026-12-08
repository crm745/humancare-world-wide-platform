// Persistent fake Razorpay service for isolated local Private Charter E2E runs.
// Uses test-only credentials (rzp_test_*) and a dedicated webhook secret distinct from keySecret.
// Implements Razorpay v1 Orders & Payments REST endpoints + test payment capture + webhook signing, delivery & replay.
const http = require('http');
const crypto = require('crypto');
const { createPersistentStore } = require('./persistentStore');

const TEST_KEY_ID_PATTERN = /^rzp_test_[A-Za-z0-9]{6,40}$/;
const MIN_KEY_SECRET = 8;
const MIN_WEBHOOK_SECRET = 16;

function assertFakeCredentials({ keyId, keySecret, webhookSecret }) {
  if (typeof keyId !== 'string' || !TEST_KEY_ID_PATTERN.test(keyId)) {
    throw new Error('FakeRazorpay requires a test-only keyId matching /^rzp_test_[A-Za-z0-9]{6,40}$/');
  }
  if (typeof keySecret !== 'string' || keySecret.length < MIN_KEY_SECRET || keySecret !== keySecret.trim()) {
    throw new Error('FakeRazorpay requires a valid keySecret');
  }
  if (typeof webhookSecret !== 'string' || webhookSecret.length < MIN_WEBHOOK_SECRET || webhookSecret !== webhookSecret.trim()) {
    throw new Error('FakeRazorpay requires a dedicated webhookSecret (>= 16 chars)');
  }
  if (webhookSecret === keySecret) {
    throw new Error('FakeRazorpay webhookSecret must be distinct from keySecret');
  }
}

function signWebhookPayload(rawBody, webhookSecret) {
  if (!Buffer.isBuffer(rawBody)) throw new Error('rawBody must be a Buffer');
  if (typeof webhookSecret !== 'string' || webhookSecret.length < MIN_WEBHOOK_SECRET) {
    throw new Error('webhookSecret is required to sign webhook');
  }
  return crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
}

function createFakeRazorpayStore({
  stateFile,
  keyId,
  keySecret,
  webhookSecret,
  now = () => new Date(),
  firstSeq = 1,
} = {}) {
  assertFakeCredentials({ keyId, keySecret, webhookSecret });

  const store = createPersistentStore({
    stateFile,
    createInitial: () => ({
      version: 1,
      nextOrderSeq: firstSeq,
      nextPaymentSeq: firstSeq,
      nextEventSeq: 1,
      orders: {},
      payments: {},
      deliveries: [],
      calls: [],
    }),
  });
  store.init();

  const expectedBasic = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;

  function isAuthorized(authHeader) {
    if (typeof authHeader !== 'string') return false;
    const a = Buffer.from(authHeader, 'utf8');
    const b = Buffer.from(expectedBasic, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function recordCall(state, method, path, summary = {}) {
    state.calls.push({ method, path, at: new Date(now()).toISOString(), pid: process.pid, ...summary });
  }

  function createOrder(body = {}) {
    const amount = body && body.amount;
    const currency = body && body.currency;
    const receipt = body && body.receipt;
    const notes = body && body.notes && typeof body.notes === 'object' && !Array.isArray(body.notes) ? body.notes : {};
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return { status: 400, body: { error: { code: 'BAD_REQUEST_ERROR', description: 'amount must be a positive integer' } } };
    }
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
      return { status: 400, body: { error: { code: 'BAD_REQUEST_ERROR', description: 'currency must be a 3-letter ISO code' } } };
    }
    if (typeof receipt !== 'string' || !/^HCP[1-9]\d{0,9}$/.test(receipt)) {
      return { status: 400, body: { error: { code: 'BAD_REQUEST_ERROR', description: 'receipt is invalid' } } };
    }

    return store.update((state) => {
      const seq = state.nextOrderSeq;
      state.nextOrderSeq += 1;
      const orderId = `order_fake${String(seq).padStart(6, '0')}`;
      const order = {
        id: orderId,
        entity: 'order',
        amount,
        amount_paid: 0,
        amount_due: amount,
        currency,
        receipt,
        status: 'created',
        attempts: 0,
        notes: { ...notes },
        created_at: Math.floor(new Date(now()).getTime() / 1000),
      };
      state.orders[orderId] = order;
      recordCall(state, 'POST', '/v1/orders', { orderId, receipt, amount, currency });
      return { status: 200, body: { ...order } };
    });
  }

  function getOrder(orderId) {
    return store.update((state) => {
      recordCall(state, 'GET', `/v1/orders/${orderId}`, { orderId });
      const order = state.orders[String(orderId)];
      if (!order) return { status: 404, body: { error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } } };
      return { status: 200, body: { ...order } };
    });
  }

  function listOrders({ receipt, count = 10 } = {}) {
    return store.update((state) => {
      recordCall(state, 'GET', '/v1/orders', { receipt: receipt || null });
      let items = Object.values(state.orders);
      if (receipt !== undefined) items = items.filter((o) => o.receipt === receipt);
      const limit = Number.isInteger(Number(count)) && Number(count) > 0 ? Number(count) : 10;
      const sliced = items.slice(0, limit).map((o) => ({ ...o }));
      return { status: 200, body: { entity: 'collection', count: sliced.length, items: sliced } };
    });
  }

  function getPayment(paymentId) {
    return store.update((state) => {
      recordCall(state, 'GET', `/v1/payments/${paymentId}`, { paymentId });
      const payment = state.payments[String(paymentId)];
      if (!payment) return { status: 404, body: { error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } } };
      return { status: 200, body: { ...payment } };
    });
  }

  function listOrderPayments(orderId) {
    return store.update((state) => {
      recordCall(state, 'GET', `/v1/orders/${orderId}/payments`, { orderId });
      if (!state.orders[String(orderId)]) {
        return { status: 404, body: { error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } } };
      }
      const items = Object.values(state.payments).filter((p) => p.order_id === String(orderId)).map((p) => ({ ...p }));
      return { status: 200, body: { entity: 'collection', count: items.length, items } };
    });
  }

  // ---- Test payment capture / failure & webhook signing/delivery/replay -------------------------------------
  function captureTestPayment(orderId, { amountMinor, currency, method = 'upi', createdAtSeconds } = {}) {
    return store.update((state) => {
      const order = state.orders[String(orderId)];
      if (!order) throw new Error(`FakeRazorpay: order ${orderId} not found`);
      const amt = amountMinor !== undefined ? amountMinor : order.amount;
      const cur = currency !== undefined ? currency : order.currency;
      const seq = state.nextPaymentSeq;
      state.nextPaymentSeq += 1;
      const paymentId = `pay_fake${String(seq).padStart(6, '0')}`;
      const ts = Number.isSafeInteger(createdAtSeconds) ? createdAtSeconds : Math.floor(new Date(now()).getTime() / 1000);
      const payment = {
        id: paymentId,
        entity: 'payment',
        amount: amt,
        currency: cur,
        status: 'captured',
        order_id: order.id,
        captured: true,
        amount_refunded: 0,
        method,
        created_at: ts,
      };
      state.payments[paymentId] = payment;
      order.amount_paid = amt;
      order.amount_due = Math.max(0, order.amount - amt);
      order.status = amt >= order.amount ? 'paid' : 'attempted';
      order.attempts += 1;
      return { order: { ...order }, payment: { ...payment } };
    });
  }

  function failTestPayment(orderId, { amountMinor, currency, method = 'upi', createdAtSeconds } = {}) {
    return store.update((state) => {
      const order = state.orders[String(orderId)];
      if (!order) throw new Error(`FakeRazorpay: order ${orderId} not found`);
      const amt = amountMinor !== undefined ? amountMinor : order.amount;
      const cur = currency !== undefined ? currency : order.currency;
      const seq = state.nextPaymentSeq;
      state.nextPaymentSeq += 1;
      const paymentId = `pay_fake${String(seq).padStart(6, '0')}`;
      const ts = Number.isSafeInteger(createdAtSeconds) ? createdAtSeconds : Math.floor(new Date(now()).getTime() / 1000);
      const payment = {
        id: paymentId,
        entity: 'payment',
        amount: amt,
        currency: cur,
        status: 'failed',
        order_id: order.id,
        captured: false,
        amount_refunded: 0,
        method,
        created_at: ts,
      };
      state.payments[paymentId] = payment;
      order.status = 'attempted';
      order.attempts += 1;
      return { order: { ...order }, payment: { ...payment } };
    });
  }

  function buildWebhookEvent({ event = 'payment.captured', orderId, paymentId, eventId, createdAtSeconds, badSignature = false } = {}) {
    const state = store.read();
    const order = state.orders[String(orderId)];
    if (!order) throw new Error(`FakeRazorpay: order ${orderId} not found`);
    let payment = paymentId ? state.payments[String(paymentId)] : null;
    if (!payment && event !== 'order.paid') {
      payment = Object.values(state.payments).find((p) => p.order_id === order.id);
    }
    if (event !== 'order.paid' && !payment) {
      throw new Error(`FakeRazorpay: no payment found for order ${orderId}`);
    }
    const ts = Number.isSafeInteger(createdAtSeconds) ? createdAtSeconds : Math.floor(new Date(now()).getTime() / 1000);
    const envelope = {
      entity: 'event',
      event,
      created_at: ts,
      payload: event === 'order.paid'
        ? { order: { entity: { id: order.id, entity: 'order', amount: order.amount, amount_paid: order.amount_paid, currency: order.currency, status: order.status } } }
        : { payment: { entity: { id: payment.id, entity: 'payment', order_id: order.id, amount: payment.amount, currency: payment.currency, status: payment.status, captured: payment.captured } } },
    };
    const rawBody = Buffer.from(JSON.stringify(envelope), 'utf8');
    const signature = badSignature ? crypto.randomBytes(32).toString('hex') : signWebhookPayload(rawBody, webhookSecret);
    const evId = eventId || `evt_fake_${crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 16)}`;
    return {
      event,
      eventId: evId,
      orderId: order.id,
      paymentId: payment ? payment.id : null,
      rawBody,
      signature,
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': signature,
        'X-Razorpay-Event-Id': evId,
      },
    };
  }

  async function deliverWebhook({
    targetUrl,
    event = 'payment.captured',
    orderId,
    paymentId,
    eventId,
    createdAtSeconds,
    badSignature = false,
    fetchImpl = (...args) => fetch(...args),
  }) {
    const built = buildWebhookEvent({ event, orderId, paymentId, eventId, createdAtSeconds, badSignature });
    const res = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: built.headers,
      body: built.rawBody,
      redirect: 'error',
    });
    const text = await res.text().catch(() => '');
    let responseBody = null;
    try { responseBody = JSON.parse(text); } catch { responseBody = null; }

    const delivery = store.update((state) => {
      const seq = state.nextEventSeq;
      state.nextEventSeq += 1;
      const entry = {
        deliveryId: seq,
        at: new Date(now()).toISOString(),
        event: built.event,
        eventId: built.eventId,
        orderId: built.orderId,
        paymentId: built.paymentId,
        signature: built.signature,
        rawBodyBase64: built.rawBody.toString('base64'),
        badSignature,
        status: res.status,
      };
      state.deliveries.push(entry);
      return entry;
    });

    return {
      deliveryId: delivery.deliveryId,
      eventId: built.eventId,
      orderId: built.orderId,
      paymentId: built.paymentId,
      signature: built.signature,
      status: res.status,
      body: responseBody,
    };
  }

  async function replayWebhook(deliveryId, { targetUrl, fetchImpl = (...args) => fetch(...args) }) {
    const state = store.read();
    const delivery = state.deliveries.find((d) => d.deliveryId === deliveryId);
    if (!delivery) throw new Error(`FakeRazorpay: delivery ${deliveryId} not found`);
    const rawBody = Buffer.from(delivery.rawBodyBase64, 'base64');
    const headers = {
      'Content-Type': 'application/json',
      'X-Razorpay-Signature': delivery.signature,
      'X-Razorpay-Event-Id': delivery.eventId,
    };
    const res = await fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: rawBody,
      redirect: 'error',
    });
    const text = await res.text().catch(() => '');
    let responseBody = null;
    try { responseBody = JSON.parse(text); } catch { responseBody = null; }
    return {
      replayed: true,
      deliveryId: delivery.deliveryId,
      eventId: delivery.eventId,
      status: res.status,
      body: responseBody,
    };
  }

  return {
    stateFile: store.stateFile,
    keyId,
    isAuthorized,
    createOrder,
    getOrder,
    listOrders,
    getPayment,
    listOrderPayments,
    captureTestPayment,
    failTestPayment,
    buildWebhookEvent,
    deliverWebhook,
    replayWebhook,
    getCalls: () => store.read().calls,
    getState: () => store.read(),
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { return resolve(JSON.parse(text)); } catch (err) { return reject(err); }
    });
    req.on('error', reject);
  });
}

function createFakeRazorpayServer({
  stateFile,
  keyId,
  keySecret,
  webhookSecret,
  host = '127.0.0.1',
  port = 0,
  now = () => new Date(),
  firstSeq,
} = {}) {
  const store = createFakeRazorpayStore({ stateFile, keyId, keySecret, webhookSecret, now, firstSeq });
  let unavailable = false;

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, `http://${host}`);
    if (parsed.pathname === '/__fake/health' && req.method === 'GET') {
      if (unavailable) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, service: 'fake-razorpay', unavailable: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'fake-razorpay', pid: process.pid, keyId, stateFile: store.stateFile }));
      return;
    }

    if (unavailable) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'SERVER_ERROR', description: 'Fake Razorpay is unavailable' } }));
      return;
    }

    if (!store.isAuthorized(req.headers.authorization)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } }));
      return;
    }

    let out = null;
    if (req.method === 'POST' && parsed.pathname === '/v1/orders') {
      let body;
      try { body = await readJsonBody(req); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'BAD_REQUEST_ERROR', description: 'Invalid JSON' } }));
        return;
      }
      out = store.createOrder(body);
    } else if (req.method === 'GET' && parsed.pathname === '/v1/orders') {
      out = store.listOrders({
        receipt: parsed.searchParams.get('receipt') ?? undefined,
        count: parsed.searchParams.get('count') ?? 10,
      });
    } else if (req.method === 'GET' && /^\/v1\/orders\/([^/]+)\/payments$/.test(parsed.pathname)) {
      const orderId = parsed.pathname.match(/^\/v1\/orders\/([^/]+)\/payments$/)[1];
      out = store.listOrderPayments(orderId);
    } else if (req.method === 'GET' && /^\/v1\/orders\/([^/]+)$/.test(parsed.pathname)) {
      const orderId = parsed.pathname.match(/^\/v1\/orders\/([^/]+)$/)[1];
      out = store.getOrder(orderId);
    } else if (req.method === 'GET' && /^\/v1\/payments\/([^/]+)$/.test(parsed.pathname)) {
      const paymentId = parsed.pathname.match(/^\/v1\/payments\/([^/]+)$/)[1];
      out = store.getPayment(paymentId);
    } else {
      out = { status: 404, body: { error: { code: 'BAD_REQUEST_ERROR', description: 'The requested URL was not found on the server' } } };
    }

    res.writeHead(out.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out.body));
  });

  return {
    store,
    server,
    setUnavailable: (flag) => { unavailable = Boolean(flag); },
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        resolve({
          host: addr.address,
          port: addr.port,
          baseUrl: `http://${addr.address}:${addr.port}/v1`,
          healthUrl: `http://${addr.address}:${addr.port}/__fake/health`,
        });
      });
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

module.exports = {
  TEST_KEY_ID_PATTERN,
  assertFakeCredentials,
  signWebhookPayload,
  createFakeRazorpayStore,
  createFakeRazorpayServer,
};
