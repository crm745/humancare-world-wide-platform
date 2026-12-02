/* global describe, test, expect, jest */
// scripts/lib/send-test-razorpay-webhook.js: the synthetic webhook sender. No network, no database: `post` is a fake. Every key, secret and id is fake.
// The events it builds are checked against the REAL receiver code (signature verifier + event classifier), so what it sends is what the receiver accepts.
const lib = require('../../scripts/lib/send-test-razorpay-webhook');
const { verifyWebhookSignature } = require('../../src/modules/payments/razorpay-webhook.signature');
const { classifyEvent } = require('../../src/modules/payments/razorpay-webhook.events');

const WEBHOOK_SECRET = 'FAKE_WEBHOOK_SECRET_0123456789';
const ENV = { NODE_ENV: 'development', PAYMENTS_ENABLED: 'true', PAYMENTS_ENVIRONMENT_ID: 'development', RAZORPAY_KEY_ID: 'rzp_test_FAKEKEY123456', RAZORPAY_KEY_SECRET: 'FAKE_KEY_SECRET_ABCDEFGH', RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET };
const NOW = new Date('2026-12-02T10:00:00.000Z');
const base = ['--url', 'http://localhost:5000', '--event', 'payment.captured', '--order-id', 'order_FAKE1', '--payment-id', 'pay_FAKE1', '--amount-minor', '10000'];
const args = (extra = []) => lib.parseArgs([...base, ...extra]);
const go = (a, over = {}) => lib.run(a, { env: ENV, now: () => NOW, post: over.post || jest.fn(async () => 200), ...over });

describe('arguments', () => {
  test('a complete argument list parses; amounts become whole numbers', () => {
    expect(args()).toMatchObject({ event: 'payment.captured', orderId: 'order_FAKE1', paymentId: 'pay_FAKE1', amountMinor: 10000, currency: 'INR', send: false, badSignature: false, twice: false });
  });
  test.each([
    [['--url', 'http://localhost:5000', '--event', 'payment.refunded', '--order-id', 'order_A', '--payment-id', 'pay_A', '--amount-minor', '1'], 'event_invalid'],
    [['--url', 'http://localhost:5000', '--event', 'payment.captured', '--order-id', 'x', '--payment-id', 'pay_A', '--amount-minor', '1'], 'order_id_invalid'],
    [['--url', 'http://localhost:5000', '--event', 'payment.captured', '--order-id', 'order_A', '--payment-id', 'x', '--amount-minor', '1'], 'payment_id_invalid'],
    [['--url', 'http://localhost:5000', '--event', 'payment.captured', '--order-id', 'order_A', '--payment-id', 'pay_A', '--amount-minor', '10.5'], 'amount_invalid'],
    [['--url', 'http://localhost:5000', '--event', 'payment.captured', '--order-id', 'order_A', '--payment-id', 'pay_A', '--amount-minor', '0'], 'amount_invalid'],
    [['--event', 'payment.captured', '--order-id', 'order_A', '--payment-id', 'pay_A', '--amount-minor', '1'], 'url_missing'],
    [[...base, '--bogus'], 'unknown_argument'],
    [[...base, '--send', '--send'], 'argument_repeated'],
    [[...base, '--event-id', 'short'], 'event_id_invalid'],
  ])('%j is refused as %s', (argv, code) => {
    expect(() => lib.parseArgs(argv)).toThrow(expect.objectContaining({ code }));
  });
  test('order.paid needs no payment id', () => {
    expect(lib.parseArgs(['--url', 'http://localhost:5000', '--event', 'order.paid', '--order-id', 'order_A', '--amount-minor', '100']).event).toBe('order.paid');
  });
});

describe('the target', () => {
  test('only a local server or a Cloudflare quick tunnel', () => {
    expect(lib.targetOf('http://localhost:5000')).toMatchObject({ kind: 'local', href: 'http://localhost:5000/integrations/razorpay/webhook' });
    expect(lib.targetOf('http://127.0.0.1:5000/')).toMatchObject({ kind: 'local' });
    expect(lib.targetOf('https://random-words-here.trycloudflare.com')).toMatchObject({ kind: 'tunnel', href: 'https://random-words-here.trycloudflare.com/integrations/razorpay/webhook' });
  });
  test.each([
    'https://api.humancareworldwideglobal.com',
    'https://api.humancareworldwideglobal.com/integrations/razorpay/webhook',
    'http://api.humancareworldwideglobal.com',
    'https://example.com',
    'https://evil.com/.trycloudflare.com',
    'https://trycloudflare.com.evil.com',
    'http://random.trycloudflare.com', // a tunnel is https only
    'https://random.trycloudflare.com:8443',
    'https://user:pass@random.trycloudflare.com',
    'http://localhost:5000/?x=1',
    'http://localhost:5000/other/path',
    'https://localhost:5000', // local is plain http
    'not a url',
  ])('%s is refused', (url) => {
    expect(() => lib.targetOf(url)).toThrow(lib.Refusal);
  });
});

describe('the environment', () => {
  test('test mode only, never production, secret present', () => {
    expect(lib.environmentProblem(ENV)).toBeNull();
    expect(lib.environmentProblem({ ...ENV, NODE_ENV: 'production' })).toBe('node_env_production');
    expect(lib.environmentProblem({ ...ENV, PAYMENTS_ENABLED: 'false' })).toBe('payments_disabled');
    expect(lib.environmentProblem({ ...ENV, RAZORPAY_KEY_ID: 'rzp_live_FAKEKEY123456' })).toBe('not_test_mode_key');
    expect(lib.environmentProblem({ ...ENV, RAZORPAY_WEBHOOK_SECRET: undefined })).toBe('webhook_secret_unusable');
    expect(lib.environmentProblem({ ...ENV, RAZORPAY_WEBHOOK_SECRET: 'short' })).toBe('webhook_secret_unusable');
  });
});

describe('what is sent', () => {
  test('a dry run (the default) sends nothing and shows the plan', async () => {
    const post = jest.fn();
    const r = await go(args(), { post });
    expect(r.status).toBe('dry_run');
    expect(r.plan).toMatchObject({ event: 'payment.captured', orderId: 'order_FAKE1', amountMinor: 10000, target: 'localhost:5000', deliveries: 1 });
    expect(post).not.toHaveBeenCalled();
  });
  test('--send posts a body the REAL receiver verifies and classifies', async () => {
    const post = jest.fn(async () => 200);
    const r = await go(args(['--send', '--event-id', 'evt_test_00000001']), { post });
    expect(r).toMatchObject({ status: 'sent', httpStatuses: [200] });
    const [href, { headers, body }] = post.mock.calls[0];
    expect(href).toBe('http://localhost:5000/integrations/razorpay/webhook');
    expect(headers['X-Razorpay-Event-Id']).toBe('evt_test_00000001');
    expect(verifyWebhookSignature(body, headers['X-Razorpay-Signature'], { env: ENV })).toEqual({ ok: true });
    const event = classifyEvent(JSON.parse(body.toString('utf8')), { bodySha256: 'x'.repeat(64), eventIdSource: 'header' });
    expect(event).toMatchObject({ eventType: 'payment.captured', status: 'received', entityType: 'order', entityId: 'order_FAKE1' });
    expect(event.payload.payment).toMatchObject({ id: 'pay_FAKE1', orderId: 'order_FAKE1', amount: 10000, currency: 'INR', status: 'captured' });
    expect(event.occurredAt.toISOString()).toBe('2026-12-02T10:00:00.000Z');
  });
  test('payment.failed and order.paid are classified by the real classifier too', async () => {
    for (const [event, extra] of [['payment.failed', []], ['order.paid', []]]) {
      const post = jest.fn(async () => 200);
      const a = lib.parseArgs(['--url', 'http://localhost:5000', '--event', event, '--order-id', 'order_FAKE1', '--payment-id', 'pay_FAKE1', '--amount-minor', '10000', '--send', ...extra]);
      await go(a, { post });
      const body = post.mock.calls[0][1].body;
      expect(classifyEvent(JSON.parse(body.toString('utf8')), { bodySha256: 'x'.repeat(64), eventIdSource: 'header' })).toMatchObject({ eventType: event, status: 'received', entityId: 'order_FAKE1' });
    }
  });
  test('--bad-signature sends a signature the receiver REJECTS', async () => {
    const post = jest.fn(async () => 401);
    const r = await go(args(['--send', '--bad-signature']), { post });
    expect(r.httpStatuses).toEqual([401]);
    const [, { headers, body }] = post.mock.calls[0];
    expect(verifyWebhookSignature(body, headers['X-Razorpay-Signature'], { env: ENV })).toMatchObject({ ok: false, kind: 'signature' });
  });
  test('--twice delivers the SAME event (same id, same bytes) twice, to test duplicate handling', async () => {
    const post = jest.fn(async () => 200);
    const r = await go(args(['--send', '--twice']), { post });
    expect(r.httpStatuses).toEqual([200, 200]);
    expect(post.mock.calls[0][1].body.equals(post.mock.calls[1][1].body)).toBe(true);
    expect(post.mock.calls[0][1].headers['X-Razorpay-Event-Id']).toBe(post.mock.calls[1][1].headers['X-Razorpay-Event-Id']);
  });
  test('a refusal sends nothing (production, live key, production host)', async () => {
    for (const [a, env] of [[args(['--send']), { ...ENV, NODE_ENV: 'production' }], [args(['--send']), { ...ENV, RAZORPAY_KEY_ID: 'rzp_live_FAKEKEY123456' }]]) {
      const post = jest.fn();
      expect((await go(a, { env, post })).status).toBe('refused');
      expect(post).not.toHaveBeenCalled();
    }
    const prod = { ...args(['--send']), url: 'https://api.humancareworldwideglobal.com' };
    const post = jest.fn();
    expect(await go(prod, { post })).toEqual({ status: 'refused', code: 'target_not_local_or_tunnel' });
    expect(post).not.toHaveBeenCalled();
  });
  test('the secret and the signature are never in a result; a network failure reports a fixed code, not its message', async () => {
    const ok = await go(args(['--send']));
    const failed = await go(args(['--send']), { post: async () => { throw new Error(`connect failed http://localhost:5000 ${WEBHOOK_SECRET}`); } });
    expect(failed).toEqual({ status: 'refused', code: 'send_failed' });
    const text = JSON.stringify([ok, failed]);
    expect(text).not.toContain(WEBHOOK_SECRET);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
  });
});
