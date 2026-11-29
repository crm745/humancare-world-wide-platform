// What the Reviews page shows, derived from GET /admin/deal-reviews. Pure and DOM-free so `node --test` can run it. The SERVER decides what is allowed
// (`review.actions`, and again on every request); nothing here adds an action it did not offer.

export const REVIEW_TYPE_LABEL = {
  lost_review: 'Deal lost',
  won_review: 'Deal won, not fully paid',
  refund_review: 'Refund',
  completion_review: 'Completion refused',
};

export const SETTLEMENT_LABEL = {
  paid: 'Paid in full',
  no_invoice: 'No invoice',
  unpaid: 'Unpaid',
  partially_paid: 'Partly paid',
  refunded: 'Refunded (not reconciled)',
};

// The reason codes the server accepts (modules/bitrix/deal-review.js REASON_CODES). The audit log holds no free text.
export const REASONS = [
  { value: 'deal_moved_in_error', label: 'Deal was moved in error' },
  { value: 'customer_continuing', label: 'Customer is continuing' },
  { value: 'awaiting_payment', label: 'Waiting for payment' },
  { value: 'payment_verified', label: 'Payment verified' },
  { value: 'reviewed_no_action', label: 'Reviewed, no action needed' },
];

export const reviewTypeLabel = (type) => REVIEW_TYPE_LABEL[type] ?? String(type ?? 'Review');
export const settlementLabel = (code) => SETTLEMENT_LABEL[code] ?? String(code ?? 'Unknown');
export const reasonValid = (value) => REASONS.some((r) => r.value === value);

/**
 * The buttons of one review for this Admin. `resolve` lists "resume" / "complete" only when the server offered them AND the Admin is a Superadmin.
 * Cancelling is done on the Case page ("cancel_case"). `note` explains why something is missing.
 */
export function reviewActions(review, { isSuperadmin = false } = {}) {
  const offered = Array.isArray(review?.actions) ? review.actions : [];
  const resolvable = offered.filter((a) => a === 'resume' || a === 'complete');
  let note = null;
  if (review?.settlement === 'refunded') note = 'A refund is not reconciled: this Case stays under review. It cannot be resumed or completed.';
  else if (review?.type === 'completion_review') note = 'Completion needs full payment. This entry leaves the list when the Case is paid or closed.';
  else if (resolvable.length && !isSuperadmin) note = 'Only a Superadmin can resolve this review.';
  return { resolve: isSuperadmin ? resolvable : [], openCase: true, canCancelOnCase: offered.includes('cancel_case'), note };
}

export function resolveCopy(action, review) {
  const name = review?.caseReference ?? `Case ${review?.caseId}`;
  if (action === 'complete') {
    return { title: `Complete ${name}?`, confirmLabel: 'Complete Case', warning: 'The server checks again that the Case is fully paid. The Case and its request become Completed. The Bitrix24 Deal is not changed.' };
  }
  return { title: `Resume ${name}?`, confirmLabel: 'Resume Case', warning: 'The review ends and the Case is not changed. Quotation acceptance and payment are possible again. The Bitrix24 Deal is not changed.' };
}

export const awaitingCaseName = (row) => row?.caseReference || `Case ${row?.caseId}`;

export function retrySuccess(result, row) {
  const number = result?.invoice?.invoiceNumber;
  const name = number ? `Invoice ${number}` : 'The invoice';
  return result?.created === false ? `${name} for ${awaitingCaseName(row)} already existed.` : `${name} was created for ${awaitingCaseName(row)}.`;
}

export function retryError(err, row) {
  const name = awaitingCaseName(row);
  // no answer, or a server failure: the invoice may or may not exist now; retrying is safe
  if (!err?.status || err.status >= 500) return `${name}: the result is not known. The list was loaded again; retrying is safe.`;
  return `${name}: ${actionError(err)}`;
}

export function actionError(err) {
  if (err?.code === 'superadmin_required' || err?.status === 403) return 'Only a Superadmin can do this.';
  if (err?.status === 0) return 'Unable to reach the server. Check your connection and try again.';
  return err?.message || 'Something went wrong. Please try again.';
}

/** A refusal that means the screen is out of date (or the answer is final): close the dialog and load again. */
export const isStale = (err) => err?.status === 404 || err?.status === 409;
