// When the Case page offers Cancel / Complete, and what it says. Pure and DOM-free so `node --test` can run it. The SERVER decides whether the change is
// allowed (full payment, refunds, Superadmin while under review: modules/bitrix/deal-review.js); this only presents the action and its answer.

const CLOSED = new Set(['completed', 'cancelled']);
// Commercial Airlines patient Cases only. Private Charter, Corporate Cases and other services are not offered these actions.
const COMMERCIAL = /^commercialair(_.*)?$/;

export const CASE_ACTIONS = [
  { stage: 'completed', label: 'Mark completed' },
  { stage: 'cancelled', label: 'Cancel Case' },
];

export const caseActionsOffered = ({ status, serviceKey } = {}) => (COMMERCIAL.test(serviceKey ?? '') && !CLOSED.has(status) ? CASE_ACTIONS : []);

// Only a Commercial Case needs full payment to be completed (modules/bitrix/deal-review.js); an unknown or other service is not told it does.
export function caseActionCopy(stage, reference, serviceKey) {
  if (stage === 'completed') {
    const payment = COMMERCIAL.test(serviceKey ?? '') ? 'A paid service is completed only when HumanCare records show full payment. ' : '';
    return {
      title: `Mark ${reference} as completed?`, confirmLabel: 'Mark completed', tone: 'primary',
      warning: `${payment}The patient sees the new status. The Bitrix24 Deal is not changed: update it there.`,
    };
  }
  return {
    title: `Cancel ${reference}?`, confirmLabel: 'Cancel Case', tone: 'danger',
    warning: 'The Case and its request become Cancelled and the patient sees it. It cannot be reopened from this page. No refund is made and the Bitrix24 Deal is not changed.',
  };
}

export function caseActionError(err) {
  if (err?.code === 'superadmin_required' || err?.status === 403) return 'This Case is under review: only a Superadmin can change it.';
  if (err?.code === 'payment_not_settled') return `${err.message} Check the Reviews page.`;
  if (err?.status === 0) return 'Unable to reach the server. Check your connection and try again.';
  return err?.message || 'Something went wrong. Please try again.';
}
