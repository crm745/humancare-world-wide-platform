// Server-verified CHECKOUT RETURN: when Razorpay's redirect callback comes back to /checkout/return/:ret with razorpay_payment_id, razorpay_order_id and
// razorpay_signature, the backend does not trust any of it. It proves the result itself, then hands it to the SAME guarded path the webhook uses, so the
// patient sees "paid" at once even when the webhook is late. The webhook stays the fallback and is never replaced.
//
// WHAT IS PROVEN BEFORE ANYTHING IS APPLIED (every step must pass; a failure applies nothing):
//   1. the return TOKEN is ours, unexpired and bound to ONE patient, invoice and payment (the caller verifies it and passes its claims);
//   2. the three fields are well-formed, and razorpay_signature = HMAC-SHA256("<order id>|<payment id>", RAZORPAY_KEY_SECRET), compared in constant time;
//   3. the HumanCare payment row of the token is a Razorpay payment of THAT invoice, of THAT patient, whose stored order id is the signed order id;
//   4. Razorpay itself (GET /payments/:id) says: this payment, this order, status captured, not refunded, the same currency and the same amount as the row.
//   5. Razorpay's ORDER (GET /orders/:id) has the same amount and currency and carries, as exact text, THIS payment's id, THIS invoice's id and THIS environment's
//      id in its notes, so an order of another environment that shares the Razorpay account can never complete a payment here.
// A valid signature alone is NOT enough to complete a payment (it proves the payment belongs to the order, not that money was captured): steps 4 and 5 are.
//
// HOW IT IS APPLIED: exactly like scripts/lib/reconcile-razorpay-payment.js, as the allow-listed `payment.captured` event the webhook would have delivered,
// stored in the existing integration inbox under the deterministic id "checkout-return:<payment id>" and processed by the existing processor and payment
// store (invoice-first locks, current reads, conditional write, audit, overpayment flags). So the return and the webhook can both run for one payment: the
// second one is a "duplicate_capture" no-op, never a second completion. This file adds no payment rule of its own.
//
// NEVER: throws to the caller, logs a field / signature / secret, or returns anything but a fixed status word. The browser's answer is only a MESSAGE.
const crypto = require('crypto');
const { isPaymentsEnabled, credentialProblem, paymentsEnvironmentId } = require('./razorpay-config');
const { toThousandths, fromMinorUnits } = require('./payment-money');

const PAYMENT_ID = /^pay_[A-Za-z0-9]{1,60}$/;
const ORDER_ID = /^order_[A-Za-z0-9]{1,58}$/;
const SIGNATURE = /^[0-9a-fA-F]{64}$/;
const GATEWAY_TIMEOUT_MS = 8000; // the patient's browser is waiting: shorter than the 15 s used by background calls
const EVENT_SOURCE = 'checkout-return';

const isText = (v) => typeof v === 'string';

// The fields, or null when any is missing, repeated (an array) or malformed. Nothing else in the body is ever read.
function readFields(body) {
  if (!body || typeof body !== 'object') return null;
  const paymentId = body.razorpay_payment_id;
  const orderId = body.razorpay_order_id;
  const signature = body.razorpay_signature;
  if (!isText(paymentId) || !PAYMENT_ID.test(paymentId) || !isText(orderId) || !ORDER_ID.test(orderId) || !isText(signature) || !SIGNATURE.test(signature)) return null;
  return { paymentId, orderId, signature };
}

// HMAC-SHA256 of "<order id>|<payment id>" with the API key SECRET (Razorpay's documented checkout signature), in constant time. False for any problem.
function signatureValid({ orderId, paymentId, signature }, env) {
  try {
    const secret = env.RAZORPAY_KEY_SECRET;
    if (typeof secret !== 'string' || secret.length === 0) return false;
    const expected = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest();
    const provided = Buffer.from(signature, 'hex');
    return provided.length === expected.length && crypto.timingSafeEqual(expected, provided);
  } catch {
    return false;
  }
}

// The same rule as payment-orders.service.js notesProblem (kept in step with it by a test): the order's notes must carry, as EXACT TEXT, this payment's id
// (hc_payment_id), this invoice's id (hc_invoice_id) and this environment's id (hc_environment). Returns a short reason code, or null when all three match.
function orderIdentityProblem(order, payment, environmentId) {
  const notes = order && order.notes;
  if (!notes || !isText(notes.hc_payment_id) || !isText(notes.hc_invoice_id)) return 'order_notes_missing';
  if (!isText(notes.hc_environment)) return 'order_environment_missing';
  if (!environmentId || notes.hc_environment !== environmentId) return 'order_environment_mismatch';
  if (notes.hc_payment_id !== String(payment.id) || notes.hc_invoice_id !== String(payment.invoiceId)) return 'order_notes_mismatch';
  return null;
}

function defaultDeps() {
  const api = require('./razorpay.api');
  const inboxStore = require('./razorpay-webhook.inbox.store');
  const processor = require('./razorpay-webhook.processor');
  const { loadInvoice } = require('./payment-orders.store');
  const { ownedBy } = require('./payment-orders.service');
  return { fetchPayment: api.fetchPayment, fetchOrder: api.fetchOrder, loadInvoice, ownedBy, storeEvent: inboxStore.storeEvent, claim: inboxStore.claim, processClaim: processor.processClaim };
}

const PAYMENT_SELECT = { id: true, invoiceId: true, caseId: true, currency: true, kind: true, amount: true, status: true, externalReference: true, razorpayOrderId: true };

// Words returned (fixed; never a value):
//   applied            Razorpay confirmed the capture and it was recorded now
//   already_completed  the payment was already completed (the webhook got there first, or this is a repeat): nothing was written
//   duplicate          the capture was already stored for processing: nothing was written
//   bad_signature      the signature did not verify: nothing was written
//   mismatch           the fields do not belong to the payment of this return token: nothing was written
//   not_captured       Razorpay does not (yet) say captured: nothing was written; the webhook will follow
//   unverified         Razorpay could not be asked or answered unclearly: nothing was written; the webhook will follow
//   not_applied        stored but the processor did not complete it (it is flagged or retried by the existing rules)
//   skipped            nothing to verify (payments off / not configured / no usable fields): the old behaviour (message only)
/**
 * @param claims  { userId, invoiceId, paymentId }  from a VERIFIED return token
 * @param body    the callback's parsed form body (only three fields are read)
 * @param ctx     { db, env, fetchImpl?, deps?, log? }
 */
async function verifyCheckoutReturn({ claims, body }, { db, env = process.env, fetchImpl, deps, log = console } = {}) {
  try {
    if (!isPaymentsEnabled(env) || credentialProblem(env)) return { status: 'skipped', code: 'payments_not_ready' };
    const fields = readFields(body);
    if (!fields) return { status: 'skipped', code: 'no_usable_fields' };

    // 2. The signature, before any query or network call.
    if (!signatureValid(fields, env)) {
      log.warn('[checkout-return] rejected: signature_mismatch');
      return { status: 'bad_signature', code: 'signature_mismatch' };
    }

    const d = deps || defaultDeps();

    // 3. The payment of the token, its invoice and its patient.
    const payment = await db.payment.findUnique({ where: { id: claims.paymentId }, select: PAYMENT_SELECT });
    if (!payment || payment.invoiceId !== claims.invoiceId || payment.kind !== 'payment' || payment.razorpayOrderId !== fields.orderId) return { status: 'mismatch', code: 'payment_does_not_match_token' };
    const invoice = await d.loadInvoice(db, payment.invoiceId);
    if (!invoice || invoice.id !== payment.invoiceId || invoice.caseId !== payment.caseId || !d.ownedBy(invoice, claims.userId)) return { status: 'mismatch', code: 'invoice_does_not_match_token' };
    if (payment.status === 'completed') return { status: 'already_completed', code: null };
    if (payment.status !== 'pending') return { status: 'mismatch', code: 'payment_not_pending' };
    if (payment.externalReference && payment.externalReference !== fields.paymentId) return { status: 'mismatch', code: 'payment_reference_differs' };

    // 4. Razorpay's own answer about the payment AND its order (asked together: the patient's browser is waiting).
    // The order lookup is REQUIRED (not optional): without it the order's identity cannot be proven, so the answer is "unverified" and the webhook completes it.
    const [looked, lookedOrder] = await Promise.all([
      d.fetchPayment(fields.paymentId, { env, fetchImpl, timeoutMs: GATEWAY_TIMEOUT_MS }),
      d.fetchOrder(fields.orderId, { env, fetchImpl, timeoutMs: GATEWAY_TIMEOUT_MS }),
    ]);
    if (looked.status !== 'ok') return { status: 'unverified', code: `gateway_payment_${looked.status}` };
    const remote = looked.payment;
    if (remote.paymentId !== fields.paymentId || remote.orderId !== fields.orderId) return { status: 'mismatch', code: 'gateway_payment_does_not_match' };
    if (remote.status !== 'captured' || remote.captured !== true) return { status: 'not_captured', code: `gateway_status_${remote.status}` };
    if (remote.amountRefundedMinor !== 0) return { status: 'mismatch', code: 'gateway_payment_refunded' };
    const expected = toThousandths(payment.amount);
    if (remote.currency !== payment.currency || remote.currency !== invoice.currency) return { status: 'mismatch', code: 'currency_mismatch' };
    const received = fromMinorUnits(remote.amountMinor, remote.currency);
    if (expected === null || received === null || expected !== received) return { status: 'mismatch', code: 'amount_mismatch' };
    if (!Number.isSafeInteger(remote.createdAtSeconds)) return { status: 'unverified', code: 'gateway_time_missing' };

    // 5. The order: same id, amount and currency, and ALL THREE identity notes present and exactly equal (payment id, invoice id, environment id). Missing notes
    // are a failure, not a pass: every order this application creates carries them (razorpay.api.js createOrder requires them).
    if (lookedOrder.status !== 'ok') return { status: 'unverified', code: `gateway_order_${lookedOrder.status}` };
    const remoteOrder = lookedOrder.order;
    if (remoteOrder.orderId !== fields.orderId) return { status: 'mismatch', code: 'gateway_order_does_not_match' };
    if (remoteOrder.currency !== payment.currency || fromMinorUnits(remoteOrder.amountMinor, remoteOrder.currency) !== expected) return { status: 'mismatch', code: 'order_amount_mismatch' };
    const identity = orderIdentityProblem(remoteOrder, payment, paymentsEnvironmentId(env));
    if (identity) return { status: 'mismatch', code: identity };

    // 5. The event the webhook would have delivered, built from VERIFIED facts only, through the existing classifier and processor.
    const { classifyEvent } = require('./razorpay-webhook.events');
    const facts = { id: remote.paymentId, order_id: remote.orderId, amount: remote.amountMinor, currency: remote.currency, status: 'captured' };
    const envelope = { event: 'payment.captured', created_at: remote.createdAtSeconds, payload: { payment: { entity: facts } } };
    const bodySha256 = crypto.createHash('sha256').update(JSON.stringify({ [EVENT_SOURCE]: facts, created_at: remote.createdAtSeconds })).digest('hex');
    const event = classifyEvent(envelope, { bodySha256, eventIdSource: 'reconciliation' });
    if (event.malformed || event.status !== 'received' || event.entityId !== payment.razorpayOrderId) return { status: 'unverified', code: 'event_not_classifiable' };
    const externalEventId = `${EVENT_SOURCE}:${remote.paymentId}`;

    const stored = await d.storeEvent(db, {
      externalEventId, eventType: event.eventType, entityType: event.entityType, entityId: event.entityId,
      occurredAt: event.occurredAt, payload: event.payload, status: event.status, lastError: event.lastError,
    });
    const row = await db.integrationInbox.findUnique({ where: { source_externalEventId: { source: 'razorpay', externalEventId } }, select: { id: true, status: true } });
    if (!row) return { status: 'unverified', code: 'inbox_row_missing' };
    if (row.status !== 'received') return { status: stored && stored.duplicate ? 'duplicate' : 'not_applied', code: `inbox_row_${row.status}` };
    const claimed = await d.claim(db, { id: row.id, workerId: `checkout-return-${process.pid}` });
    if (!claimed) return { status: 'duplicate', code: 'inbox_row_not_claimable' }; // another process (the worker) holds or finished it
    const result = await d.processClaim(db, claimed, { env });
    const done = result.status === 'processed' && (result.outcome === 'completed' || result.outcome === 'duplicate_capture' || result.outcome === 'already_completed');
    if (done) return { status: result.outcome === 'completed' ? 'applied' : 'already_completed', code: null };
    return { status: 'not_applied', code: typeof result.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(result.code) ? result.code : 'not_applied' };
  } catch (err) {
    // Whatever went wrong, the payment is not lost: nothing here is the only way to complete it. The webhook (or reconciliation) still can.
    log.error(`[checkout-return] verification failed: ${(err && typeof err.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(err.code) && err.code) || (err && err.name) || 'error'}`);
    return { status: 'unverified', code: 'verification_error' };
  }
}

module.exports = { verifyCheckoutReturn, readFields, signatureValid, orderIdentityProblem, GATEWAY_TIMEOUT_MS };
