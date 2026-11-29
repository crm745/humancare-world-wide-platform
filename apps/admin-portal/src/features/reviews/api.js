import { http } from '@/services/http';

/**
 * GET /admin/deal-reviews (any Admin). Resolves { reviews, quarantinedEvents, paymentsDuringReview, waitingEvents }; the server decides which actions
 * each review offers (`review.actions`).
 */
export async function getDealReviews({ signal } = {}) {
  const { data } = await http.get('/admin/deal-reviews', { signal });
  return {
    reviews: Array.isArray(data.reviews) ? data.reviews : [],
    quarantinedEvents: Array.isArray(data.quarantinedEvents) ? data.quarantinedEvents : [],
    paymentsDuringReview: Array.isArray(data.paymentsDuringReview) ? data.paymentsDuringReview : [],
    waitingEvents: data.waitingEvents ?? null,
  };
}

/** GET /admin/invoices/awaiting?service=commercial (any Admin): accepted COMMERCIAL AIRLINES quotations with no invoice, at most 50. `id` is the quotation's. */
export async function listAwaitingInvoices({ signal } = {}) {
  const { data } = await http.get('/admin/invoices/awaiting', { params: { service: 'commercial' }, signal });
  return Array.isArray(data.quotations) ? data.quotations : [];
}

/** POST /admin/quotations/:id/invoice (any Admin). Idempotent: resolves { created, invoice }, with the existing invoice when there is one. */
export async function retryInvoice(quotationId) {
  const { data } = await http.post(`/admin/quotations/${encodeURIComponent(quotationId)}/invoice`, {});
  return data;
}

/** Superadmin only (the server checks). `action` is "resume" or "complete". */
export async function resolveDealReview(caseId, { action, reasonCode }) {
  const { data } = await http.post(`/admin/cases/${encodeURIComponent(caseId)}/deal-review/resolve`, { action, reasonCode });
  return data;
}

/** Superadmin only (the server checks). The event and its audit entry stay; it only leaves the list. */
export async function dismissQuarantinedEvent(inboxEventId, { reasonCode }) {
  const { data } = await http.post(`/admin/deal-reviews/quarantined/${encodeURIComponent(inboxEventId)}/dismiss`, { reasonCode });
  return data;
}
