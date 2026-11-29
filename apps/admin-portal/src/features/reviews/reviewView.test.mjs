import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionError, awaitingCaseName, isStale, reasonValid, REASONS, resolveCopy, retryError, retrySuccess, reviewActions, reviewTypeLabel, settlementLabel } from './reviewView.mjs';

const review = (over = {}) => ({ type: 'won_review', caseId: 7, caseReference: 'REQ-1061', settlement: 'paid', actions: ['resume', 'complete', 'cancel_case'], ...over });

test('only a Superadmin gets resume / complete, and only the ones the server offered', () => {
  assert.deepEqual(reviewActions(review(), { isSuperadmin: true }).resolve, ['resume', 'complete']);
  assert.deepEqual(reviewActions(review({ actions: ['resume', 'cancel_case'], settlement: 'unpaid' }), { isSuperadmin: true }).resolve, ['resume']);
  const admin = reviewActions(review(), { isSuperadmin: false });
  assert.deepEqual(admin.resolve, []);
  assert.match(admin.note, /Superadmin/);
});

test('a refund or completion review offers no resolving action, for anyone', () => {
  const refund = reviewActions(review({ type: 'refund_review', settlement: 'refunded', actions: ['cancel_case'] }), { isSuperadmin: true });
  assert.deepEqual([refund.resolve, refund.canCancelOnCase], [[], true]);
  assert.match(refund.note, /stays under review/);
  const closed = reviewActions(review({ type: 'refund_review', settlement: 'refunded', actions: [] }), { isSuperadmin: true });
  assert.equal(closed.canCancelOnCase, false);
  assert.match(reviewActions(review({ type: 'completion_review', settlement: 'unpaid', actions: ['cancel_case'] }), { isSuperadmin: true }).note, /full payment/);
});

test('awaiting invoices: how a row is named and how a retry answer reads', () => {
  const row = { id: 9, caseId: 7, caseReference: 'REQ-1061' };
  assert.equal(awaitingCaseName(row), 'REQ-1061');
  assert.equal(awaitingCaseName({ caseId: 7, caseReference: null }), 'Case 7');
  assert.equal(retrySuccess({ created: true, invoice: { invoiceNumber: 'INV-REQ-1061-V1' } }, row), 'Invoice INV-REQ-1061-V1 was created for REQ-1061.');
  assert.match(retrySuccess({ created: false, invoice: {} }, row), /already existed/);
  assert.equal(retryError({ status: 409, message: 'This request is closed.' }, row), 'REQ-1061: This request is closed.');
  for (const status of [0, 500, 503]) assert.match(retryError({ status, message: 'x' }, row), /result is not known/);
});

test('labels, reasons and errors', () => {
  assert.equal(reviewTypeLabel('refund_review'), 'Refund');
  assert.equal(settlementLabel('partially_paid'), 'Partly paid');
  assert.equal(reviewTypeLabel('new_kind'), 'new_kind');
  assert.deepEqual(REASONS.map((r) => r.value), ['deal_moved_in_error', 'customer_continuing', 'awaiting_payment', 'payment_verified', 'reviewed_no_action']);
  assert.equal(reasonValid('free text'), false);
  assert.match(resolveCopy('complete', review()).title, /Complete REQ-1061/);
  assert.match(resolveCopy('resume', review()).warning, /not changed/);
  assert.match(actionError({ status: 403 }), /Superadmin/);
  assert.equal(actionError({ status: 409, message: 'The Case is not fully settled (unpaid).' }), 'The Case is not fully settled (unpaid).');
  assert.deepEqual([isStale({ status: 409 }), isStale({ status: 404 }), isStale({ status: 500 })], [true, true, false]);
});
