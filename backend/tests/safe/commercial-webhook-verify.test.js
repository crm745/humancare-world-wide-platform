/* global describe, test, expect, jest */
// The Commercial webhook runner with the REAL event processor and payment store on an in-memory database: only the events of one verified payment are applied, test
// mode only, never twice, and nothing else changes. No database, no network, no Razorpay.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const guard = require('../../src/common/safety/commercial-verification-target');
const { stage } = require('../../src/modules/payments/commercial-webhook-verify');
const kit = require('./commercial-verification-kit');

const { BASE_ENV, TARGET_ARGS, ONCE, makeDb, seed, makeDeal, makeLog, unrelatedState, copy } = kit;
const ENV = {
  ...BASE_ENV, PAYMENTS_ENABLED: 'true', PAYMENTS_ENVIRONMENT_ID: 'development', RAZORPAY_WEBHOOK_SECRET: 'fake-webhook-secret-0000', RAZORPAY_KEY_ID: 'rzp_test_FAKEKEY123456',
};
const ARGS = [...TARGET_ARGS, '--payment-id', '500', '--invoice-id', '600'];
const WHEN = '2030-01-02T10:00:00.000Z';

const row = (id, eventType, entityType, entityId, body, over = {}) => ({
  id, source: 'razorpay', externalEventId: `evt_${id}`, eventType, entityType, entityId, status: 'received', attempts: 0, nextAttemptAt: new Date(0), lockedBy: null, lastError: null,
  payload: { event: eventType, occurredAt: WHEN, bodySha256: 'b'.repeat(64), eventIdSource: 'header', ...body }, ...over,
});
const captured = (id, orderId, paymentId, over) => row(id, 'payment.captured', 'order', orderId, { payment: { id: paymentId, orderId, amount: 150000, currency: 'INR', status: 'captured' } }, over);
const refunded = (id, refundId, paymentId) => row(id, 'refund.processed', 'refund', refundId, { refund: { id: refundId, paymentId, amount: 50000, currency: 'INR', status: 'processed' } });

const payment = (id, invoiceId, caseId, over = {}) => ({
  id, invoiceId, caseId, currency: 'INR', kind: 'payment', refundOfPaymentId: null, amount: '1500.000', status: 'pending', method: null, externalReference: null,
  transactedAt: null, razorpayOrderId: `order_${id}`, createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const refundRow = (id, invoiceId, caseId, original, reference) => payment(id, invoiceId, caseId, { kind: 'refund', refundOfPaymentId: original, amount: '500.000', razorpayOrderId: null, externalReference: reference });

function memoryInbox(db) {
  const find = (id) => db.tables.integrationInbox.find((r) => r.id === id);
  const claimed = [];
  const writeResult = async (_db, claim, { status, lastError = null }) => { Object.assign(find(claim.id), { status, lastError }); return 1; };
  return {
    claimed,
    claim: async (_db, { id, workerId }) => {
      const r = find(id);
      if (!r || r.status !== 'received' || r.nextAttemptAt.getTime() > Date.now()) return null;
      r.status = 'processing'; r.attempts += 1; claimed.push(id);
      return { ...copy(r), workerId };
    },
    holdLease: async () => true,
    writeResult,
    retryOrFail: async (_db, claim, { code }) => ({ status: 'received', written: await writeResult(null, claim, { status: 'received', lastError: code }) }),
    recoverExpiredLeases: jest.fn(),
    findDueIds: jest.fn(),
  };
}

function world({ patch } = {}) {
  const data = seed();
  Object.assign(data.case[0], { status: 'completed' }); // a refund may follow completion
  data.invoice = [{ id: 600, caseId: 300, status: 'issued', amount: '1500.000', currency: 'INR' }, { id: 601, caseId: 301, status: 'issued', amount: '1500.000', currency: 'INR' }];
  data.payment = [
    payment(500, 600, 300), payment(501, 601, 301, { status: 'completed', externalReference: 'pay_OTHER' }),
    refundRow(502, 600, 300, 500, 'rfnd_MINE'), refundRow(503, 601, 301, 501, 'rfnd_OTHER'), refundRow(504, 601, 301, 501, 'rfnd_CROSSED'),
  ];
  data.integrationInbox = [
    captured(1, 'order_500', 'pay_MINE'),
    captured(2, 'order_501', 'pay_OTHER'),
    refunded(3, 'rfnd_MINE', 'pay_MINE'),
    refunded(4, 'rfnd_OTHER', 'pay_OTHER'),
    refunded(5, 'rfnd_CROSSED', 'pay_MINE'), // names our payment, but the refund row belongs to another Case
    row(6, 'payment.captured', 'order', 'order_500', { payment: { id: 'pay_X', orderId: 'order_500', amount: 150000, currency: 'INR', status: 'captured' }, bodySha256: undefined }), // not from the receiver
    { ...row(7, 'ONCRMDEALUPDATE', 'deal', '5001', {}), source: 'bitrix24' },
  ];
  data.integrationOutbox = [{ id: 20, caseId: 301, status: 'pending', idempotencyKey: 'k' }];
  if (patch) patch(data);
  const db = makeDb(data);
  const inbox = memoryInbox(db);
  const api = { getDeal: jest.fn(async () => ({ status: 'ok', deal: makeDeal() })) };
  const run = async (argv = ARGS, env = {}) => {
    const log = makeLog();
    const code = await guard.runRunner(stage, { argv: [...argv], env: { ...ENV, ...env }, prisma: db, api, log, deps: { inbox, processorDeps: { inbox } } });
    return { code, text: log.text() };
  };
  const status = (id) => db.tables.integrationInbox.find((r) => r.id === id).status;
  return { db, inbox, api, run, status };
}

describe('refused before any event is read or written', () => {
  test.each([
    [{ RAZORPAY_KEY_ID: 'rzp_live_FAKEKEY123456' }, 'razorpay_key_not_test_mode'], [{ RAZORPAY_KEY_ID: 'something' }, 'razorpay_key_not_test_mode'],
    [{ PAYMENTS_LIVE_MODE: 'true' }, 'payments_live_mode_set'], [{ PAYMENTS_ENVIRONMENT_ID: 'production' }, 'environment_id_is_production'],
    [{ PAYMENTS_ENVIRONMENT_ID: '' }, 'environment_id_missing'], [{ PAYMENTS_ENABLED: 'false' }, 'payments_disabled'], [{ RAZORPAY_WEBHOOK_SECRET: '' }, 'webhook_secret_missing'],
  ])('%j (%s)', async (env, code) => {
    const w = world();
    const result = await w.run([...ARGS, ...ONCE], env);
    expect(result.code).toBe(1);
    expect(result.text).toContain(code);
    expect(w.db.writes).toEqual([]);
    expect(w.inbox.claimed).toEqual([]);
    expect(w.api.getDeal).not.toHaveBeenCalled();
  });
  test.each([
    [['--payment-id', '501', '--invoice-id', '601'], 'payment_case_mismatch'], [['--payment-id', '500', '--invoice-id', '601'], 'payment_invoice_mismatch'],
    [['--payment-id', '502', '--invoice-id', '600'], 'not_a_payment_row'], [['--payment-id', '999', '--invoice-id', '600'], 'payment_not_found'],
  ])('%j (%s)', async (ids, code) => {
    const w = world();
    const result = await w.run([...TARGET_ARGS, ...ids, ...ONCE]);
    expect(result.code).toBe(1);
    expect(result.text).toContain(code);
    expect(w.inbox.claimed).toEqual([]);
  });
  test('a payload or a file cannot be passed in', async () => {
    const w = world();
    expect((await w.run([...ARGS, '--payload', '{}'])).text).toContain('unknown_argument');
  });
});

describe('processing', () => {
  test('readiness lists the order event and writes nothing; refunds are not eligible before the capture is applied', async () => {
    const w = world();
    const result = await w.run();
    expect(result.code).toBe(0);
    expect(result.text).toContain('"orderEvents":[{"id":1,');
    expect(result.text).toContain('"refundEvents":[]');
    expect(w.db.writes).toEqual([]);
    expect(w.inbox.claimed).toEqual([]);
  });

  test('applies this payment\'s capture and its verified refund only; a second run changes nothing', async () => {
    const w = world();
    const others = unrelatedState(w.db);
    const first = await w.run([...ARGS, ...ONCE]);
    expect(first.text).not.toContain('ALERT');
    expect(first.code).toBe(0);
    expect(w.inbox.claimed).toEqual([1, 3]);
    expect(w.db.tables.payment.find((p) => p.id === 500)).toMatchObject({ status: 'completed', externalReference: 'pay_MINE' });
    expect(w.db.tables.payment.find((p) => p.id === 502).status).toBe('completed');
    expect(w.status(1)).toBe('processed');
    for (const id of [2, 4, 5, 6, 7]) expect(w.status(id)).toBe('received');
    expect(first.text).toContain('refund_row_of_another_payment');
    expect(first.text).toContain('"othersUnchanged":true');
    expect(unrelatedState(w.db)).toBe(others);
    expect(w.inbox.recoverExpiredLeases).not.toHaveBeenCalled();
    expect(w.inbox.findDueIds).not.toHaveBeenCalled();
    expect(w.db.writes.some((write) => write.startsWith('notification'))).toBe(false);

    const writes = w.db.writes.length;
    const second = await w.run([...ARGS, ...ONCE]);
    expect(second.code).toBe(0);
    expect(w.inbox.claimed).toEqual([1, 3]);
    expect(w.db.writes.length).toBe(writes);
  });

  test('refunds are left alone while the original payment is not completed', async () => {
    const w = world({ patch: (data) => { data.integrationInbox.shift(); } });
    expect((await w.run([...ARGS, ...ONCE])).code).toBe(0);
    expect(w.inbox.claimed).toEqual([]);
    expect(w.status(3)).toBe('received');
  });

  test('a gateway payment id shared with another payment verifies no refund', async () => {
    const w = world({
      patch: (data) => {
        Object.assign(data.payment[0], { status: 'completed', externalReference: 'pay_MINE' });
        Object.assign(data.payment[1], { externalReference: 'pay_MINE' });
        data.integrationInbox.shift();
      },
    });
    const result = await w.run([...ARGS, ...ONCE]);
    expect(result.text).toContain('original_payment_not_unique');
    expect(w.inbox.claimed).toEqual([]);
  });

  test('an event that is not due is left and reported', async () => {
    const w = world({ patch: (data) => { data.integrationInbox[0].nextAttemptAt = new Date(Date.now() + 60000); } });
    const result = await w.run([...ARGS, ...ONCE]);
    expect(result.text).toContain('not_due_or_taken');
    expect(w.status(1)).toBe('received');
  });

  test('a change to anything else exits 2', async () => {
    const w = world();
    const apply = w.inbox.writeResult;
    w.inbox.writeResult = async (...args) => { w.db.tables.integrationOutbox[0].status = 'completed'; return apply(...args); };
    const result = await w.run([...ARGS, ...ONCE]);
    expect(result.code).toBe(2);
    expect(result.text).toContain('"othersUnchanged":false');
  });
});
