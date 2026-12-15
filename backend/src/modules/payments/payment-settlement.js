// Shared payment settlement verification for Case activation/completion (used by GA stage sync and Admin stage transitions).
const { toThousandths } = require('./payment-money');

async function hasConfirmedPayment(tx, caseId) {
  const acceptedQuotation = await tx.caseQuotation.findFirst({
    where: { caseId, status: 'accepted', supersededAt: null },
    select: { id: true },
  });
  if (!acceptedQuotation) return false;

  const hasRefundRow = (list) => Array.isArray(list) && list.some((p) => p && p.kind === 'refund' && p.status !== 'failed');
  const casePayments = await tx.payment.findMany({ where: { caseId }, select: { kind: true, status: true } });
  if (hasRefundRow(casePayments)) return false;

  const invoices = await tx.invoice.findMany({
    where: { caseId, source: 'quotation', status: 'issued', quotationId: acceptedQuotation.id },
    include: { payments: { select: { kind: true, status: true, amount: true } } },
  });
  if (!invoices.length) return false;

  for (const inv of invoices) {
    const payments = Array.isArray(inv.payments) ? inv.payments : [];
    if (hasRefundRow(payments)) return false;
    const completed = payments.filter((p) => p && p.kind === 'payment' && p.status === 'completed');
    const due = toThousandths(inv.amount);
    const paid = completed.reduce((sum, p) => sum + (toThousandths(p.amount) ?? 0n), 0n);
    if (due === null || due <= 0n || completed.length === 0 || paid < due) return false;
  }
  return true;
}

module.exports = { hasConfirmedPayment };
