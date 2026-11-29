// ONE-TIME processing of the STORED Razorpay Test Mode webhook events of ONE Commercial payment (src/commercial-webhook-worker.js). Guards:
// common/safety/commercial-verification-target.js.
//
// It reads no file and accepts no payload: only ids. The events are rows the webhook receiver stored AFTER verifying their signature. It never calls Razorpay, creates
// no order and needs no API key. Each event is applied by the existing claim() and processClaim() (lease fence, one transaction, idempotent capture and refund);
// processBatch is never called and no lease is recovered.
//
// Which events: those of the payment's own order; and refund events ONLY when the original payment is this Case's completed payment, the gateway payment id matches
// it alone, and every refund row carrying that refund id belongs to it.
const crypto = require('crypto');
const guard = require('../../common/safety/commercial-verification-target');
const { workerGateProblem } = require('./razorpay-webhook.worker');
const { paymentsEnvironmentId } = require('./razorpay-config');
const processor = require('./razorpay-webhook.processor');
const defaultInbox = require('./razorpay-webhook.inbox.store');
const payments = require('./razorpay-payment.store');

const SOURCE = 'razorpay';
const ORDER_EVENTS = new Set(['payment.captured', 'payment.failed', 'order.paid']);
const REFUND_EVENTS = new Set(['refund.processed', 'refund.failed']);
const ORDER_ID = /^order_[A-Za-z0-9]{1,58}$/;
const PAYMENT_ID = /^pay_[A-Za-z0-9]{1,60}$/;
const REFUND_ID = /^rfnd_[A-Za-z0-9]{1,60}$/;
const FAILED = new Set(['failed', 'lease_lost', 'unrecorded']);

// A short code when the payment configuration is not clearly a non-production Test Mode one, or null. Never a value.
function razorpayProblem(env) {
  const gate = workerGateProblem(env);
  if (gate) return gate;
  const key = env.RAZORPAY_KEY_ID;
  if (key !== undefined && key !== '' && !String(key).startsWith('rzp_test_')) return 'razorpay_key_not_test_mode';
  if (![undefined, '', 'false'].includes(env.PAYMENTS_LIVE_MODE)) return 'payments_live_mode_set';
  if (/^(prod|production|live)/.test(paymentsEnvironmentId(env))) return 'environment_id_is_production';
  return null;
}

// What the receiver always writes on a verified event: the event name and the fingerprint and identity source of the signed body.
const fromReceiver = (row) => Boolean(row.payload && row.payload.event === row.eventType && /^[0-9a-f]{64}$/.test(String(row.payload.bodySha256)) && typeof row.payload.eventIdSource === 'string');

function isOrderEvent(row, orderId) {
  if (row.entityType !== 'order' || row.entityId !== orderId || !ORDER_EVENTS.has(row.eventType) || !fromReceiver(row)) return false;
  const body = row.eventType === 'order.paid' ? row.payload.order : row.payload.payment;
  return Boolean(body) && (row.eventType === 'order.paid' ? body.id : body.orderId) === orderId;
}

function isRefundEventOf(row, gatewayPaymentId) {
  const refund = row.payload && row.payload.refund;
  return row.entityType === 'refund' && REFUND_EVENTS.has(row.eventType) && fromReceiver(row) && Boolean(refund)
    && REFUND_ID.test(String(row.entityId)) && refund.id === row.entityId && refund.paymentId === gatewayPaymentId;
}

const SELECT = { id: true, eventType: true, entityType: true, entityId: true, status: true, payload: true, nextAttemptAt: true };

async function orderRows(prisma, orderId, status) {
  const rows = await prisma.integrationInbox.findMany({ where: { source: SOURCE, entityType: 'order', entityId: orderId, status }, select: SELECT, orderBy: { id: 'asc' } });
  return rows.filter((row) => isOrderEvent(row, orderId));
}

// -> { rows, excluded: [{ id, code }] }. Nothing is eligible unless the original payment is completed and its gateway id is its own.
async function refundRows(prisma, payment, status) {
  const gatewayId = payment.externalReference;
  if (payment.status !== 'completed' || !PAYMENT_ID.test(String(gatewayId))) return { rows: [], excluded: [] };
  const stored = await prisma.integrationInbox.findMany({ where: { source: SOURCE, entityType: 'refund', status }, select: SELECT, orderBy: { id: 'asc' } });
  const candidates = stored.filter((row) => isRefundEventOf(row, gatewayId));
  if (!candidates.length) return { rows: [], excluded: [] };
  const owner = await payments.findPaymentByGatewayPaymentId(prisma, gatewayId);
  const rows = [];
  const excluded = [];
  for (const row of candidates) {
    const recorded = await prisma.payment.findMany({ where: { kind: 'refund', externalReference: row.entityId }, select: { caseId: true, invoiceId: true, refundOfPaymentId: true } });
    if (owner.outcome !== 'found' || owner.payment.id !== payment.id) excluded.push({ id: row.id, code: 'original_payment_not_unique' });
    else if (recorded.some((r) => r.caseId !== payment.caseId || r.invoiceId !== payment.invoiceId || r.refundOfPaymentId !== payment.id)) excluded.push({ id: row.id, code: 'refund_row_of_another_payment' });
    else rows.push(row);
  }
  return { rows, excluded };
}

// The one payment: this Case's, this invoice's, a Razorpay payment (not a refund). Throws Refusal.
async function loadPayment(prisma, args) {
  const payment = await prisma.payment.findUnique({ where: { id: args.paymentId }, select: payments.PAYMENT_FIELDS });
  if (!payment) throw new guard.Refusal('payment_not_found');
  if (payment.caseId !== args.caseId) throw new guard.Refusal('payment_case_mismatch');
  if (payment.invoiceId !== args.invoiceId) throw new guard.Refusal('payment_invoice_mismatch');
  if (payment.kind !== 'payment') throw new guard.Refusal('not_a_payment_row');
  if (!ORDER_ID.test(String(payment.razorpayOrderId))) throw new guard.Refusal('not_a_razorpay_payment');
  const invoice = await prisma.invoice.findUnique({ where: { id: payment.invoiceId }, select: { id: true, caseId: true, status: true } });
  if (!invoice || invoice.caseId !== args.caseId) throw new guard.Refusal('invoice_case_mismatch');
  return { payment, invoice };
}

// Everything that must NOT change: other inbox events, payments, invoices, outbox events and Deal links.
async function snapshot(prisma, { caseId, invoiceId, paymentId }) {
  const byId = { orderBy: { id: 'asc' } };
  const [inbox, otherPayments, invoices, outbox, links] = await Promise.all([
    prisma.integrationInbox.findMany({ select: { id: true, status: true, attempts: true, lockedBy: true, lockedUntil: true, nextAttemptAt: true, lastError: true }, ...byId }),
    prisma.payment.findMany({ select: { id: true, invoiceId: true, refundOfPaymentId: true, status: true, amount: true, externalReference: true, updatedAt: true }, ...byId }),
    prisma.invoice.findMany({ where: { id: { not: invoiceId } }, select: { id: true, status: true, amount: true, updatedAt: true }, ...byId }),
    prisma.integrationOutbox.findMany({ select: { id: true, status: true, attempts: true, lockedBy: true, lastError: true }, ...byId }),
    prisma.bitrixDealLink.findMany({ where: { caseId: { not: caseId } }, select: { id: true, stageId: true, syncStatus: true }, ...byId }),
  ]);
  return { inbox, payments: otherPayments.filter((p) => p.id !== paymentId && p.refundOfPaymentId !== paymentId), invoices, outbox, links };
}

// Compares the rows that existed before (a new webhook arriving during the run is not a change), leaving out the events this run processed.
function unchanged(before, after, processedIds) {
  return Object.keys(before).every((name) => {
    const skip = name === 'inbox' ? processedIds : new Set();
    const existed = before[name].filter((r) => !skip.has(r.id));
    const ids = new Set(existed.map((r) => r.id));
    const now = after[name].filter((r) => ids.has(r.id));
    const digest = (rows) => crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    return digest(existed) === digest(now);
  });
}

async function processRows({ prisma, env, deps }, rows, stillMine, seen, results) {
  const inbox = deps.inbox || defaultInbox;
  const apply = deps.processClaim || processor.processClaim;
  const workerId = `rzp-verify-${crypto.randomBytes(6).toString('hex')}`;
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const claim = await inbox.claim(prisma, { id: row.id, workerId });
    if (!claim) { results.push({ eventId: row.id, eventType: row.eventType, status: 'not_due_or_taken' }); continue; }
    // Selected rows never change what they are; checked again so a claim is never applied for something else.
    if (!stillMine({ ...claim, payload: claim.payload })) throw new guard.Refusal('claimed_event_mismatch');
    const done = await apply(prisma, claim, { env, ...(deps.processorDeps ? { deps: deps.processorDeps } : {}) });
    results.push({ eventId: row.id, eventType: row.eventType, status: done.status, outcome: done.outcome, code: guard.shortCode(done.code) });
  }
}

const ID = /^[1-9]\d{0,9}$/;
const summary = (rows) => rows.map((r) => ({ id: r.id, eventType: r.eventType }));

const stage = {
  label: 'commercial-webhook',
  args: {
    '--payment-id': { key: 'paymentId', required: true, test: (v) => ID.test(v), read: Number },
    '--invoice-id': { key: 'invoiceId', required: true, test: (v) => ID.test(v), read: Number },
  },
  apiMethods: [],
  capability: () => 'quotation',
  allowClosed: true, // a refund may follow completion
  configProblems(env, args) {
    const problem = razorpayProblem(env);
    return problem ? [problem] : guard.bitrixProblems(env, args.serviceKey, ['quotation']);
  },
  async liveProblems({ prisma, args }) {
    await loadPayment(prisma, args);
    return [];
  },
  async preview({ prisma, args }) {
    const { payment, invoice } = await loadPayment(prisma, args);
    const orders = await orderRows(prisma, payment.razorpayOrderId, 'received');
    const refunds = await refundRows(prisma, payment, 'received');
    const processing = await orderRows(prisma, payment.razorpayOrderId, 'processing');
    return {
      payment: { id: payment.id, status: payment.status }, invoice: { id: invoice.id, status: invoice.status },
      orderEvents: summary(orders), refundEvents: summary(refunds.rows), refundEventsExcluded: refunds.excluded,
      notDueYet: [...orders, ...refunds.rows].filter((r) => r.nextAttemptAt && new Date(r.nextAttemptAt).getTime() > Date.now()).length,
      leftProcessing: processing.length,
    };
  },
  async execute({ prisma, env, args, deps }) {
    const first = await loadPayment(prisma, args);
    const orderId = first.payment.razorpayOrderId;
    const before = await snapshot(prisma, args);
    const seen = new Set();
    const results = [];

    await processRows({ prisma, env, deps }, await orderRows(prisma, orderId, 'received'), (claim) => isOrderEvent(claim, orderId), seen, results);
    // Re-read: a capture just applied is what makes the payment's refunds verifiable.
    const { payment } = await loadPayment(prisma, args);
    const refunds = await refundRows(prisma, payment, 'received');
    await processRows({ prisma, env, deps }, refunds.rows, (claim) => isRefundEventOf(claim, payment.externalReference), seen, results);

    const after = await snapshot(prisma, args);
    const othersUnchanged = unchanged(before, after, seen);
    const final = (await loadPayment(prisma, args)).payment;
    const refundCount = await prisma.payment.count({ where: { refundOfPaymentId: args.paymentId, kind: 'refund', status: 'completed' } });
    return {
      report: { results, refundEventsExcluded: refunds.excluded, payment: { id: final.id, status: final.status }, completedRefunds: refundCount, othersUnchanged },
      failed: !othersUnchanged || results.some((r) => FAILED.has(r.status) || r.code === 'processing_error' || r.code === 'environment_not_configured'),
    };
  },
};

module.exports = { stage, razorpayProblem, isOrderEvent, isRefundEventOf, orderRows, refundRows, snapshot, unchanged };
