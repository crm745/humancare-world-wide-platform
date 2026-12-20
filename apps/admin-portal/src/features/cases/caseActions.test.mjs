import { test } from 'node:test';
import assert from 'node:assert/strict';
import { caseActionCopy, caseActionError, caseActionsOffered, teleMedicalReviewError, teleMedicalReviewState } from './caseActions.mjs';

const stages = (c) => caseActionsOffered(c).map((a) => a.stage);

test('offered only for open Commercial Airlines Cases', () => {
  for (const serviceKey of ['commercialair', 'commercialair_stretcher', 'commercialair_wheelchair']) {
    for (const status of ['submitted', 'scheduled', 'in_progress']) assert.deepEqual(stages({ status, serviceKey }), ['completed', 'cancelled']);
    for (const status of ['completed', 'cancelled']) assert.deepEqual(stages({ status, serviceKey }), []);
  }
});

test('not offered for Private Charter, corporate Cases or any other service', () => {
  // corporate Cases have no request, so no service key
  for (const serviceKey of ['privatecharter', undefined, null, '', 'ground', 'air', 'homecare', 'corporate', 'commercialairline']) {
    for (const status of ['submitted', 'scheduled', 'in_progress', 'completed', 'cancelled']) assert.deepEqual(stages({ status, serviceKey }), []);
  }
});

test('the full-payment requirement is stated for Commercial only', () => {
  for (const serviceKey of ['commercialair', 'commercialair_stretcher', 'commercialair_wheelchair']) {
    assert.match(caseActionCopy('completed', 'REQ-1061', serviceKey).warning, /only when HumanCare records show full payment/);
  }
  for (const serviceKey of ['privatecharter', 'ground', 'commercialairline', '', null, undefined]) {
    const { warning } = caseActionCopy('completed', 'CASE-1007', serviceKey);
    assert.doesNotMatch(warning, /payment|paid/i);
    assert.match(warning, /The patient sees the new status/);
  }
});

test('the dialog says what does not happen, and refusals are explained', () => {
  assert.match(caseActionCopy('cancelled', 'REQ-1061').warning, /No refund is made/);
  assert.match(caseActionError({ status: 403 }), /only a Superadmin/);
  assert.equal(caseActionError({ status: 409, code: 'payment_not_settled', message: 'The Case is not fully settled (refunded).' }), 'The Case is not fully settled (refunded). Check the Reviews page.');
});

test('teleMedicalReviewState is offered only for tele cases and reflects cleared state', () => {
  assert.equal(teleMedicalReviewState({ status: 'submitted', stageEvents: [] }, 'medvalue'), null);
  assert.equal(teleMedicalReviewState({ status: 'submitted', stageEvents: [] }, 'commercialair_stretcher'), null);

  assert.deepEqual(teleMedicalReviewState({ status: 'submitted', stageEvents: [] }, 'tele'), {
    cleared: false,
    canClear: true,
    clearedAt: null,
    clearedByAdminId: null,
  });

  assert.deepEqual(teleMedicalReviewState({ status: 'completed', stageEvents: [] }, 'tele'), {
    cleared: false,
    canClear: false,
    clearedAt: null,
    clearedByAdminId: null,
  });

  assert.deepEqual(
    teleMedicalReviewState({
      status: 'submitted',
      stageEvents: [{ stage: 'medical_review_cleared', occurredAt: '2026-12-20T10:00:00.000Z', actorId: '7' }],
    }, 'tele'),
    {
      cleared: true,
      canClear: false,
      clearedAt: '2026-12-20T10:00:00.000Z',
      clearedByAdminId: '7',
    },
  );

  assert.match(teleMedicalReviewError({ status: 403 }), /authorized Admin/);
  assert.match(teleMedicalReviewError({ status: 0 }), /Unable to reach/);
  assert.equal(teleMedicalReviewError({ status: 409, message: 'Closed case' }), 'Closed case');
});
