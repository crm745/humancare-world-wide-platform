// Has a Case been paid in full, according to HumanCare's OWN payment records? Used to decide whether a Bitrix24 "WON" may complete a Case. A Bitrix stage
// (Confirmed, Invoice, WON) is never proof of payment. Reads only.
//
// Settled = the Case has at least one issued invoice of its ACCEPTED, current quotation, and every such invoice is covered by completed payments (the same
// rule that computes the payable balance). Full settlement only: an authorized partial payment lets a patient pay in parts, it does not settle the Case.
// A refund is never settlement. A Case with an UNRESOLVED refund is never settled and stays under review (bitrix/deal-review.js). Nothing resolves a refund
// today: there is no refund reconciliation, so only a refund the gateway reported as failed, with no inconsistency recorded, is not one.
const { toThousandths } = require('./payment-money');

const RECONCILIATION_ACTION = 'payment.reconciliation_required';
const refundRows = { kind: 'refund', status: { not: 'failed' } }; // pending, completed or anything else: not established as "no refund"
const isRefundFlag = (row) => Boolean(row.afterData && row.afterData.refundInconsistency === true);

// Evidence of a refund on a Case: a refund row, or a recorded refund event that does not match one (e.g. a refund made in the gateway's dashboard). A read
// that fails throws, so the caller changes nothing.
async function hasUnresolvedRefund(db, caseId) {
  if ((await db.payment.findMany({ where: { caseId, ...refundRows }, select: { caseId: true }, take: 1 })).length) return true;
  return (await db.auditLog.findMany({ where: { caseId, action: RECONCILIATION_ACTION }, select: { afterData: true } })).some(isRefundFlag);
}

// The ids of every Case for which hasUnresolvedRefund is true.
async function refundHeldCaseIds(db) {
  const rows = await db.payment.findMany({ where: refundRows, select: { caseId: true } });
  const flags = await db.auditLog.findMany({ where: { action: RECONCILIATION_ACTION, caseId: { not: null } }, select: { caseId: true, afterData: true } });
  return [...new Set([...rows, ...flags.filter(isRefundFlag)].map((row) => row.caseId))];
}

// -> { settled: boolean, code: 'paid' | 'no_invoice' | 'unpaid' | 'partially_paid' | 'refunded' }
async function caseSettlement(db, caseId) {
  if (await hasUnresolvedRefund(db, caseId)) return { settled: false, code: 'refunded' };
  const invoices = await db.invoice.findMany({
    where: { caseId, source: 'quotation', status: 'issued', quotation: { is: { status: 'accepted', supersededAt: null } } },
    select: { id: true, amount: true, payments: { select: { kind: true, status: true, amount: true } } },
  });
  if (!invoices.length) return { settled: false, code: 'no_invoice' };
  for (const invoice of invoices) {
    const completed = invoice.payments.filter((p) => p.status === 'completed');
    const due = toThousandths(invoice.amount);
    const paid = completed.filter((p) => p.kind === 'payment').reduce((sum, p) => sum + (toThousandths(p.amount) ?? 0n), 0n);
    if (due === null || paid < due) return { settled: false, code: paid > 0n ? 'partially_paid' : 'unpaid' };
  }
  return { settled: true, code: 'paid' };
}

module.exports = { caseSettlement, hasUnresolvedRefund, refundHeldCaseIds };
