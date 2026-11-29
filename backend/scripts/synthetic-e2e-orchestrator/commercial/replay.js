// The duplicate-delivery check: replay ONLY the captured delivery of THIS run's successful payment, and prove that nothing about this order changed.
// "This run's" means all of: the stored inbox row of this order (written by the receiver after verifying the signature), whose body hash and event id equal
// the captured delivery's; a signature that verifies over the captured bytes; and the order id and gateway payment id of this run's one completed payment.
const crypto = require('crypto');
const { StepError } = require('./engine');
const { classifyEvent } = require('../../../src/modules/payments/razorpay-webhook.events');

const STEP = 'replay-webhook';
const ensure = (condition, code) => { if (!condition) throw new StepError(STEP, code); };
const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function signatureMatches(body, signature, secret) {
  if (!secret || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  return crypto.timingSafeEqual(crypto.createHmac('sha256', secret).update(body).digest(), Buffer.from(signature, 'hex'));
}

// Is this captured delivery the one the stored row came from, for this order and payment?
function deliveryMatches(delivery, row, { orderId, gatewayPaymentId, secret }) {
  const bodySha256 = sha256(delivery.body);
  const stored = row.payload || {};
  if (stored.bodySha256 !== bodySha256) return false;
  const eventId = stored.eventIdSource === 'header' ? delivery.headers['x-razorpay-event-id'] : `sha256:${bodySha256}`;
  if (row.externalEventId !== eventId) return false;
  if (!signatureMatches(delivery.body, delivery.headers['x-razorpay-signature'], secret)) return false;
  let envelope;
  try { envelope = JSON.parse(delivery.body.toString('utf8')); } catch { return false; }
  const event = classifyEvent(envelope, { bodySha256, eventIdSource: stored.eventIdSource });
  if (event.malformed || event.entityType !== 'order' || event.entityId !== orderId || event.eventType !== row.eventType) return false;
  const payment = event.payload && event.payload.payment;
  return Boolean(payment) && payment.id === gatewayPaymentId && payment.orderId === orderId;
}

// Everything of this order and invoice that a duplicate delivery must leave untouched.
async function orderState(prisma, { orderId, invoiceId, caseId }) {
  const rows = await prisma.integrationInbox.findMany({ where: { source: 'razorpay', entityType: 'order', entityId: orderId }, orderBy: { id: 'asc' } });
  const payments = await prisma.payment.findMany({ where: { invoiceId }, orderBy: { id: 'asc' } });
  const invoices = await prisma.invoice.findMany({ where: { caseId }, orderBy: { id: 'asc' } });
  return {
    rows,
    digest: JSON.stringify({
      inbox: rows.map((r) => [r.id, r.externalEventId, r.eventType, r.status, r.attempts]),
      payments: payments.map((p) => [p.id, p.kind, p.status, String(p.amount), p.externalReference ?? null]),
      invoices: invoices.map((i) => [i.id, i.status, String(i.amount)]),
    }),
    completed: payments.filter((p) => p.kind === 'payment' && p.status === 'completed' && p.razorpayOrderId === orderId),
  };
}

async function replayOwnCapturedEvent({ prisma, forwarder, target, secret }) {
  const before = await orderState(prisma, target);
  ensure(before.completed.length === 1 && before.completed[0].externalReference, 'no_single_completed_payment_for_the_order');
  const match = { orderId: target.orderId, gatewayPaymentId: before.completed[0].externalReference, secret };
  let chosen = null;
  for (const row of before.rows.filter((r) => r.eventType === 'payment.captured')) {
    const delivery = forwarder.deliveries().find((d) => d.status === 200 && deliveryMatches(d, row, match));
    if (delivery) { chosen = { row, delivery }; break; }
  }
  ensure(chosen, 'no_captured_delivery_of_this_payment');
  ensure((await forwarder.replay(chosen.delivery)) === 200, 'replay_not_accepted');
  const after = await orderState(prisma, target);
  ensure(after.digest === before.digest, 'replay_changed_the_order');
  ensure(after.rows.filter((r) => r.externalEventId === chosen.row.externalEventId).length === 1, 'replay_stored_a_second_event');
  return { eventId: chosen.row.externalEventId, eventType: chosen.row.eventType, gatewayPaymentId: match.gatewayPaymentId };
}

module.exports = { signatureMatches, deliveryMatches, orderState, replayOwnCapturedEvent };
