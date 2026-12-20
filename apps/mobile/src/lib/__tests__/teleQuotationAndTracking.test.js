/* global describe, test, expect */
import { hasQuotationFeature, quotationAmount, quotationState, validateRejectionReason } from '../quotationView';
import { TRACKING_STEPS, isTeleRequest, stepsFor, trackingPosition, trackingView } from '../requestTracking';
import { statusBadge } from '../requestDetailsView';

const t = (key) => key;

describe('Mobile Teleconsultation quotation visibility and 5-milestone tracking', () => {
  test('1 & 2. Teleconsultation quotation visibility and amount/currency formatting (USD, INR, EUR, GBP)', () => {
    expect(hasQuotationFeature('tele')).toBe(true);
    expect(hasQuotationFeature('medvalue')).toBe(true);

    expect(quotationAmount({ amount: '1500.000', currency: 'INR' })).toContain('1,500.00');
    expect(quotationAmount({ amount: '250.500', currency: 'USD' })).toContain('250.50');
    expect(quotationAmount({ amount: '999.000', currency: 'EUR' })).toContain('999.00');
    expect(quotationAmount({ amount: '400.000', currency: 'GBP' })).toContain('400.00');
  });

  test('3. Patient acceptance and rejection states', () => {
    expect(quotationState({
      quotation: { id: 1, status: 'published', canDecide: true, expired: false },
    }).kind).toBe('available');

    expect(quotationState({
      quotation: { id: 1, status: 'accepted', canDecide: false, expired: false },
    }).kind).toBe('accepted');

    expect(quotationState({
      quotation: null,
      lastDecision: { status: 'rejected', versionNumber: 1 },
    }).kind).toBe('rejected');

    expect(validateRejectionReason('Too expensive')).toEqual({ ok: true, value: 'Too expensive' });
    expect(validateRejectionReason('no').ok).toBe(false);
  });

  test('4, 5, 6, 7, 8 & 9. 5-milestone tracking: pending -> medical cleared -> quote approved -> in_progress -> completed', () => {
    const base = {
      id: 200,
      serviceKey: 'tele',
      status: 'submitted',
      createdAt: '2026-12-20T09:00:00.000Z',
      case: { id: 100, status: 'submitted', stageEvents: [] },
    };

    expect(isTeleRequest(base)).toBe(true);
    expect(stepsFor(base).map((s) => s.key)).toEqual(['submitted', 'scheduled', 'payment', 'in_progress', 'completed']);
    expect(TRACKING_STEPS).toHaveLength(5);

    // 4. Medical review pending (even if backend status were 'scheduled' from Quoted, teleTracking governs)
    const pending = trackingView({
      ...base,
      status: 'scheduled',
      teleTracking: {
        currentStage: 'request_received',
        medicalReviewCleared: false,
        quotationAccepted: false,
        inProgress: false,
        completed: false,
      },
    });
    expect(pending.index).toBe(0);
    expect(pending.steps.map((s) => `${s.key}:${s.state}`)).toEqual([
      'submitted:done',
      'scheduled:todo',
      'payment:todo',
      'in_progress:todo',
      'completed:todo',
    ]);

    // 5. Medical review cleared
    const cleared = trackingView({
      ...base,
      teleTracking: {
        currentStage: 'medical_review_cleared',
        medicalReviewCleared: true,
        medicalReviewClearedAt: '2026-12-20T10:00:00.000Z',
        quotationAccepted: false,
        inProgress: false,
        completed: false,
      },
    });
    expect(cleared.index).toBe(1);
    expect(cleared.steps.map((s) => `${s.key}:${s.state}`)).toEqual([
      'submitted:done',
      'scheduled:done',
      'payment:todo',
      'in_progress:todo',
      'completed:todo',
    ]);

    // 6. Quote approved only after patient acceptance
    const quoted = trackingView({
      ...base,
      teleTracking: {
        currentStage: 'quote_approved',
        medicalReviewCleared: true,
        quotationAccepted: true,
        quotationAcceptedAt: '2026-12-20T11:00:00.000Z',
        inProgress: false,
        completed: false,
      },
    });
    expect(quoted.index).toBe(2);
    expect(quoted.steps.map((s) => `${s.key}:${s.state}`)).toEqual([
      'submitted:done',
      'scheduled:done',
      'payment:done',
      'in_progress:todo',
      'completed:todo',
    ]);
    expect(statusBadge({
      ...base,
      teleTracking: { quotationAccepted: true },
    }, t).label).toBe('trk_chip_quote');

    // 7. Activate -> In Progress
    const active = trackingPosition({
      ...base,
      status: 'in_progress',
      teleTracking: {
        currentStage: 'in_progress',
        medicalReviewCleared: true,
        quotationAccepted: true,
        inProgress: true,
        completed: false,
      },
    });
    expect(active).toEqual({ index: 3, cancelled: false });

    // 8. Case Completed -> Completed
    const done = trackingView({
      ...base,
      status: 'completed',
      teleTracking: {
        currentStage: 'completed',
        medicalReviewCleared: true,
        quotationAccepted: true,
        inProgress: true,
        completed: true,
      },
    });
    expect(done.index).toBe(4);
    expect(done.steps.every((s) => s.state === 'done')).toBe(true);
    // 9. Invoice, Deal lost, and Junk never appear
    expect(done.steps.map((s) => s.key)).not.toContain('invoice');
    expect(done.steps.map((s) => s.key)).not.toContain('deal_lost');
    expect(done.steps.map((s) => s.key)).not.toContain('junk');
  });
});
