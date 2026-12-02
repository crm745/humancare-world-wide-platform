/* global describe, test, expect, jest, beforeEach */
// Server-verified checkout return (src/modules/payments/checkout-return-verify.js). No network, no database: the payment row, Razorpay, the inbox and the processor
// are injected fakes. Every key, id and signature is fake. The real event classifier is used, so the event that would be applied is the real webhook shape.
const crypto = require('crypto');
const { verifyCheckoutReturn, readFields, signatureValid } = require('../../src/modules/payments/checkout-return-verify');
const { classifyEvent } = require('../../src/modules/payments/razorpay-webhook.events');
const { SECRET, ENV } = require('./payments-test-kit');

const PAY = 'pay_FAKEPAYMENT1';
const ORDER = 'order_FAKEORDER1';
const sign = (order = ORDER, pay = PAY, secret = SECRET) => crypto.createHmac('sha256', secret).update(`${order}|${pay}`).digest('hex');
const CLAIMS = { userId: 7, invoiceId: 1, paymentId: 1 };
const body = (over = {}) => ({ razorpay_payment_id: PAY, razorpay_order_id: ORDER, razorpay_signature: sign(), ...over });

const paymentRow = (over = {}) => ({ id: 1, invoiceId: 1, caseId: 10, currency: 'INR', kind: 'payment', amount: '100.000', status: 'pending', externalReference: null, razorpayOrderId: ORDER, ...over });
const invoiceRow = (over = {}) => ({ id: 1, caseId: 10, status: 'issued', amount: '100.000', currency: 'INR', case: { id: 10, serviceRequest: { userId: 7, serviceKey: 'privatecharter' } }, ...over });
const remote = (over = {}) => ({ paymentId: PAY, orderId: ORDER, amountMinor: 10000, currency: 'INR', status: 'captured', captured: true, amountRefundedMinor: 0, createdAtSeconds: 1795500000, method: 'upi', ...over });

// A well-formed Razorpay order as this application creates it: the three identity notes (ENV's environment id is "test"), the row's amount and currency.
const remoteOrder = (over = {}) => ({ orderId: ORDER, status: 'paid', amountMinor: 10000, currency: 'INR', amountPaidMinor: 10000, attempts: 1, notes: { hc_payment_id: '1', hc_invoice_id: '1', hc_environment: 'test' }, ...over });

function setup({ payment = paymentRow(), invoice = invoiceRow(), gateway = { status: 'ok', payment: remote() }, gatewayOrder = { status: 'ok', order: remoteOrder() }, inbox = { status: 'received' }, stored = { stored: true }, claimed = { id: 9 }, processed = { status: 'processed', code: null, outcome: 'completed' }, env = ENV } = {}) {
  const calls = { fetchPayment: [], storeEvent: [], claim: [], processClaim: [], logs: [] };
  const db = {
    payment: { findUnique: jest.fn(async () => (payment ? { ...payment } : null)), update: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
    integrationInbox: { findUnique: jest.fn(async () => (inbox ? { id: 9, ...inbox } : null)) },
  };
  const deps = {
    fetchPayment: jest.fn(async (...a) => { calls.fetchPayment.push(a); if (gateway instanceof Error) throw gateway; return gateway; }),
    fetchOrder: jest.fn(async () => gatewayOrder),
    loadInvoice: jest.fn(async () => (invoice ? { ...invoice } : null)),
    ownedBy: (inv, userId) => Boolean(inv && inv.case && inv.case.serviceRequest && inv.case.serviceRequest.userId === userId),
    storeEvent: jest.fn(async (...a) => { calls.storeEvent.push(a); return stored; }),
    claim: jest.fn(async (...a) => { calls.claim.push(a); return claimed; }),
    processClaim: jest.fn(async (...a) => { calls.processClaim.push(a); return processed; }),
  };
  const log = { warn: (m) => calls.logs.push(m), error: (m) => calls.logs.push(m), log: (m) => calls.logs.push(m) };
  const run = (over = {}) => verifyCheckoutReturn({ claims: CLAIMS, body: body(), ...over }, { db, env, deps, log });
  return { db, deps, calls, run };
}
const wrote = (s) => s.deps.storeEvent.mock.calls.length + s.deps.processClaim.mock.calls.length;

describe('the signature', () => {
  test('HMAC-SHA256("<order>|<payment>", key secret) verifies; any change does not', () => {
    const f = { orderId: ORDER, paymentId: PAY, signature: sign() };
    expect(signatureValid(f, ENV)).toBe(true);
    expect(signatureValid({ ...f, orderId: 'order_OTHER1' }, ENV)).toBe(false);
    expect(signatureValid({ ...f, paymentId: 'pay_OTHER1' }, ENV)).toBe(false);
    expect(signatureValid({ ...f, signature: sign(ORDER, PAY, 'ANOTHER_SECRET_VALUE_1') }, ENV)).toBe(false);
    expect(signatureValid({ ...f, signature: sign().toUpperCase() }, ENV)).toBe(true); // hex case is not significant
    expect(signatureValid(f, { ...ENV, RAZORPAY_KEY_SECRET: '' })).toBe(false);
  });
  test('the fields must be single, well-formed text values', () => {
    expect(readFields(body())).toEqual({ paymentId: PAY, orderId: ORDER, signature: sign() });
    for (const bad of [null, undefined, 'x', {}, body({ razorpay_payment_id: ['pay_A', 'pay_B'] }), body({ razorpay_order_id: 'nope' }), body({ razorpay_signature: 'abc' }), body({ razorpay_signature: 'z'.repeat(64) })]) {
      expect(readFields(bad)).toBeNull();
    }
  });
});

describe('a verified, captured payment', () => {
  test('is applied ONCE through the existing inbox + processor, as the payment.captured event the webhook would have sent', async () => {
    const s = setup();
    expect(await s.run()).toEqual({ status: 'applied', code: null });
    expect(s.calls.fetchPayment).toHaveLength(1);
    expect(s.calls.fetchPayment[0][0]).toBe(PAY);
    expect(s.calls.fetchPayment[0][1].timeoutMs).toBe(8000);
    expect(s.calls.storeEvent).toHaveLength(1);
    const stored = s.calls.storeEvent[0][1];
    expect(stored).toMatchObject({ externalEventId: `checkout-return:${PAY}`, eventType: 'payment.captured', entityType: 'order', entityId: ORDER, status: 'received' });
    expect(stored.payload.payment).toMatchObject({ id: PAY, orderId: ORDER, amount: 10000, currency: 'INR', status: 'captured' });
    expect(s.calls.claim).toHaveLength(1);
    expect(s.calls.processClaim).toHaveLength(1);
    // it applies nothing itself: no direct write to a Payment
    for (const fn of ['update', 'updateMany', 'create']) expect(s.db.payment[fn]).not.toHaveBeenCalled();
  });
  test('the stored event is exactly what the real classifier produces for a verified capture', async () => {
    const s = setup();
    await s.run();
    const facts = { id: PAY, order_id: ORDER, amount: 10000, currency: 'INR', status: 'captured' };
    const expected = classifyEvent({ event: 'payment.captured', created_at: 1795500000, payload: { payment: { entity: facts } } }, { bodySha256: 'x'.repeat(64), eventIdSource: 'reconciliation' });
    expect(s.calls.storeEvent[0][1].payload.payment).toEqual(expected.payload.payment);
  });
  test('the webhook got there first: the processor says duplicate_capture, the return reports already_completed and nothing is completed twice', async () => {
    const s = setup({ processed: { status: 'processed', code: null, outcome: 'duplicate_capture' } });
    expect(await s.run()).toEqual({ status: 'already_completed', code: null });
  });
  test('a payment already completed (webhook first) is a no-op: Razorpay is not even asked', async () => {
    const s = setup({ payment: paymentRow({ status: 'completed', externalReference: PAY }) });
    expect(await s.run()).toEqual({ status: 'already_completed', code: null });
    expect(s.calls.fetchPayment).toHaveLength(0);
    expect(wrote(s)).toBe(0);
  });
  test('a repeated return: the capture is already stored and processed, so nothing is applied again', async () => {
    const s = setup({ stored: { stored: false, duplicate: true }, inbox: { status: 'processed' } });
    expect(await s.run()).toEqual({ status: 'duplicate', code: 'inbox_row_processed' });
    expect(s.calls.claim).toHaveLength(0);
    expect(s.calls.processClaim).toHaveLength(0);
  });
  test('another process (the worker) holds the stored event: not claimable, so nothing is applied here', async () => {
    const s = setup({ stored: { stored: false, duplicate: true }, claimed: null });
    expect(await s.run()).toEqual({ status: 'duplicate', code: 'inbox_row_not_claimable' });
    expect(s.calls.processClaim).toHaveLength(0);
  });
  test('the processor flags or retries it (not completed): reported as not_applied with its short code only', async () => {
    const s = setup({ processed: { status: 'processed', code: 'amount_mismatch', outcome: 'amount_mismatch' } });
    expect(await s.run()).toEqual({ status: 'not_applied', code: 'amount_mismatch' });
  });
});

describe('an invalid or unprovable return applies nothing', () => {
  test('a wrong signature: bad_signature, no read, no Razorpay call, no write', async () => {
    const s = setup();
    expect(await s.run({ body: body({ razorpay_signature: 'a'.repeat(64) }) })).toEqual({ status: 'bad_signature', code: 'signature_mismatch' });
    expect(s.db.payment.findUnique).not.toHaveBeenCalled();
    expect(s.calls.fetchPayment).toHaveLength(0);
    expect(wrote(s)).toBe(0);
  });
  test('a signature made with another secret (a forged callback) is refused', async () => {
    const s = setup();
    expect((await s.run({ body: body({ razorpay_signature: sign(ORDER, PAY, 'ATTACKER_GUESSED_SECRET') }) })).status).toBe('bad_signature');
    expect(wrote(s)).toBe(0);
  });
  test('a valid signature for a DIFFERENT order than the payment of the token: mismatch, Razorpay is not asked', async () => {
    const s = setup();
    const other = { razorpay_payment_id: 'pay_OTHERPAY1', razorpay_order_id: 'order_OTHER1', razorpay_signature: sign('order_OTHER1', 'pay_OTHERPAY1') };
    expect(await s.run({ body: other })).toEqual({ status: 'mismatch', code: 'payment_does_not_match_token' });
    expect(s.calls.fetchPayment).toHaveLength(0);
    expect(wrote(s)).toBe(0);
  });
  test('the token names another invoice, another patient or a missing payment: mismatch', async () => {
    for (const [claims, over] of [[{ ...CLAIMS, invoiceId: 2 }, {}], [{ ...CLAIMS, userId: 8 }, {}], [CLAIMS, { payment: null }], [CLAIMS, { payment: paymentRow({ kind: 'refund' }) }], [CLAIMS, { invoice: null }]]) {
      const s = setup(over);
      expect((await s.run({ claims })).status).toBe('mismatch');
      expect(wrote(s)).toBe(0);
    }
  });
  test('a payment that is failed or cancelled locally, or already carries another gateway payment id: not applied from the return', async () => {
    for (const payment of [paymentRow({ status: 'failed' }), paymentRow({ status: 'cancelled' }), paymentRow({ externalReference: 'pay_SOMEONEELSE1' })]) {
      const s = setup({ payment });
      expect((await s.run()).status).toBe('mismatch');
      expect(wrote(s)).toBe(0);
    }
  });
  test('Razorpay says not captured (authorized / failed / created): not_captured, nothing written (the webhook will follow)', async () => {
    for (const status of ['authorized', 'failed', 'created']) {
      const s = setup({ gateway: { status: 'ok', payment: remote({ status, captured: false }) } });
      expect(await s.run()).toEqual({ status: 'not_captured', code: `gateway_status_${status}` });
      expect(wrote(s)).toBe(0);
    }
  });
  test('Razorpay cannot be asked or answers unclearly: unverified, nothing written, never an error to the browser', async () => {
    for (const gateway of [{ status: 'uncertain', reason: 'timeout' }, { status: 'not_found' }, new Error('network down')]) {
      const s = setup({ gateway });
      expect((await s.run()).status).toBe('unverified');
      expect(wrote(s)).toBe(0);
    }
  });
  test('Razorpay disagrees with the row (amount, currency, order, payment id, refunded): mismatch, nothing written', async () => {
    for (const over of [{ amountMinor: 9999 }, { amountMinor: 10001 }, { currency: 'USD' }, { orderId: 'order_OTHER1' }, { paymentId: 'pay_OTHERPAY1' }, { amountRefundedMinor: 100 }]) {
      const s = setup({ gateway: { status: 'ok', payment: remote(over) } });
      expect((await s.run()).status).toBe('mismatch');
      expect(wrote(s)).toBe(0);
    }
  });
  test('Razorpay order belongs to another environment or invoice/payment note: mismatch, nothing written', async () => {
    for (const notes of [{ hc_environment: 'production', hc_invoice_id: '1', hc_payment_id: '1' }, { hc_environment: 'test', hc_invoice_id: '99', hc_payment_id: '1' }, { hc_environment: 'test', hc_invoice_id: '1', hc_payment_id: '99' }]) {
      const s = setup();
      s.deps.fetchOrder = jest.fn(async () => ({ status: 'ok', order: { orderId: ORDER, status: 'paid', amountMinor: 10000, currency: 'INR', notes } }));
      expect((await s.run()).status).toBe('mismatch');
      expect(wrote(s)).toBe(0);
    }
  });
  test('the Razorpay ORDER must prove its identity: another environment, invoice or payment, padded / look-alike ids, or MISSING notes: mismatch, nothing written', async () => {
    const good = { hc_payment_id: '1', hc_invoice_id: '1', hc_environment: 'test' };
    for (const [notes, code] of [
      [{ ...good, hc_environment: 'production' }, 'order_environment_mismatch'],
      [{ ...good, hc_invoice_id: '99' }, 'order_notes_mismatch'],
      [{ ...good, hc_payment_id: '99' }, 'order_notes_mismatch'],
      [{ ...good, hc_payment_id: '01' }, 'order_notes_mismatch'],
      [{ ...good, hc_invoice_id: ' 1' }, 'order_notes_mismatch'],
      [{ ...good, hc_payment_id: 1 }, 'order_notes_missing'], // a number is not exact text
      [{ hc_payment_id: '1', hc_invoice_id: '1' }, 'order_environment_missing'],
      [{ hc_environment: 'test' }, 'order_notes_missing'],
      [null, 'order_notes_missing'],
      [{}, 'order_notes_missing'],
    ]) {
      const s = setup({ gatewayOrder: { status: 'ok', order: remoteOrder({ notes }) } });
      expect(await s.run()).toEqual({ status: 'mismatch', code });
      expect(wrote(s)).toBe(0);
    }
  });
  test('the order must match in id, amount and currency', async () => {
    for (const over of [{ orderId: 'order_OTHER1' }, { amountMinor: 9999 }, { amountMinor: 10001 }, { currency: 'USD' }]) {
      const s = setup({ gatewayOrder: { status: 'ok', order: remoteOrder(over) } });
      expect((await s.run()).status).toBe('mismatch');
      expect(wrote(s)).toBe(0);
    }
  });
  test('the order lookup is REQUIRED: if it cannot be read the return is "unverified" and nothing is written (the webhook completes it)', async () => {
    for (const gatewayOrder of [{ status: 'uncertain', reason: 'timeout' }, { status: 'not_found' }]) {
      const s = setup({ gatewayOrder });
      expect((await s.run()).status).toBe('unverified');
      expect(wrote(s)).toBe(0);
    }
  });
  test('the identity rule stays the same as the order service\'s notesProblem (drift guard)', () => {
    jest.isolateModules(() => {
      jest.doMock('../../src/db/prisma', () => ({ prisma: {} }));
      const { notesProblem } = require('../../src/modules/payments/payment-orders.service');
      const { orderIdentityProblem } = require('../../src/modules/payments/checkout-return-verify');
      const payment = { id: 1, invoiceId: 1 };
      for (const notes of [null, {}, { hc_payment_id: '1', hc_invoice_id: '1' }, { hc_payment_id: '1', hc_invoice_id: '1', hc_environment: 'test' }, { hc_payment_id: '1', hc_invoice_id: '1', hc_environment: 'production' },
        { hc_payment_id: '2', hc_invoice_id: '1', hc_environment: 'test' }, { hc_payment_id: 1, hc_invoice_id: '1', hc_environment: 'test' }]) {
        for (const environmentId of ['test', null]) expect(orderIdentityProblem({ notes }, payment, environmentId)).toBe(notesProblem({ notes }, payment, environmentId));
      }
    });
  });
  test('Razorpay itself says the payment FAILED: not_captured with the code the controller turns into "failed"', async () => {
    const s = setup({ gateway: { status: 'ok', payment: remote({ status: 'failed', captured: false }) } });
    expect(await s.run()).toEqual({ status: 'not_captured', code: 'gateway_status_failed' });
  });
  test('payments off or not configured, or no usable fields (a cancel / error callback): skipped, the old message-only behaviour, no query', async () => {
    for (const [env, b] of [[{ ...ENV, PAYMENTS_ENABLED: 'false' }, body()], [{ ...ENV, RAZORPAY_KEY_SECRET: '' }, body()], [ENV, { 'error[code]': 'BAD_REQUEST_ERROR' }], [ENV, undefined]]) {
      const s = setup({ env });
      expect((await s.run({ body: b })).status).toBe('skipped');
      expect(s.db.payment.findUnique).not.toHaveBeenCalled();
    }
  });
  test('an unexpected database failure is swallowed into "unverified" (the webhook is still the fallback)', async () => {
    const s = setup();
    s.db.payment.findUnique.mockRejectedValue(new Error('connection lost'));
    expect(await s.run()).toEqual({ status: 'unverified', code: 'verification_error' });
  });
});

describe('secrets never leave', () => {
  test('no result or log line contains the key secret, a signature or a payment / order id', async () => {
    const results = [];
    for (const over of [{}, { body: body({ razorpay_signature: 'a'.repeat(64) }) }, { claims: { ...CLAIMS, userId: 8 } }]) {
      const s = setup();
      results.push(await s.run(over), ...s.calls.logs);
    }
    const s2 = setup({ gateway: new Error(`boom ${SECRET}`) });
    results.push(await s2.run(), ...s2.calls.logs);
    const text = JSON.stringify(results);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('a'.repeat(64));
    expect(text).not.toContain(sign());
    expect(text).not.toContain(PAY);
    expect(text).not.toContain(ORDER);
  });
});
