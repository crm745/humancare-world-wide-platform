/* global describe, test, expect */
// Commercial Airlines tracking: no "Medical review cleared" step, "Quote approved" only with the backend's `quotationAccepted`, In Progress and Completed
// only from the request's status, and the same answer on Tracking Details, the Request Details header, the list card and the active-request card. Private
// Charter and every other service as before. Mock requests with dummy values only; no device, no network.
const I18N = require('../../data/i18n.json');
const { translate } = require('../translate');
const { toListItem } = require('../requestShape');
const { TRACKING_STEPS, COMMERCIAL_STEPS, trackingPosition, trackingView } = require('../requestTracking');
const { buildTrackingDetails } = require('../trackingDetailsView');
const { cardView, progressOf, STEP_COUNT } = require('../myRequestsView');
const { statusCard } = require('../requestDetailsView');
const { activeCardView } = require('../activeRequests');

const t = (key, values) => translate(I18N, 'EN', key, values);
const ev = (stage) => ({ id: 1, stage, note: null, occurredAt: '2026-11-28T11:36:00.000Z' });
const req = (over = {}, { events = ['submitted', 'quotation_ready'], caseStatus } = {}) => {
  const status = over.status || 'submitted';
  return {
    id: 313, referenceNumber: 'REQ-1313', serviceType: 'Commercial Airlines — Stretcher (CAS)', serviceKey: 'commercialair_stretcher', status, reviewStatus: null,
    createdAt: '2026-11-28T11:16:00.000Z', updatedAt: '2026-11-28T11:16:00.000Z', origin: 'Mumbai, Maharashtra, India', destination: 'Delhi, Delhi, India',
    case: { id: 311, status: caseStatus || status, stageEvents: events.map(ev), documents: [] }, quotationAccepted: false, ...over,
  };
};
const states = (request) => trackingView(request).steps.map((s) => `${s.key}:${s.state}`);
const detail = (request) => buildTrackingDetails(request, t).steps.map((s) => `${s.key}:${s.state}`);

describe('the Commercial steps', () => {
  test('there is no "Medical review cleared" step, for Stretcher, Wheelchair or the bare key', () => {
    expect(COMMERCIAL_STEPS.map((s) => s.key)).toEqual(['submitted', 'payment', 'in_progress', 'completed']);
    for (const serviceKey of ['commercialair_stretcher', 'commercialair_wheelchair', 'commercialair']) {
      expect(buildTrackingDetails(req({ serviceKey }), t).steps.map((s) => s.title)).not.toContain(t('trk_medical'));
    }
  });

  test.each([
    ['published, not accepted', req(), ['submitted:now', 'payment:todo', 'in_progress:todo', 'completed:todo']],
    ['rejected', req({ quotationAccepted: false }), ['submitted:now', 'payment:todo', 'in_progress:todo', 'completed:todo']],
    ['accepted', req({ quotationAccepted: true }), ['submitted:done', 'payment:done', 'in_progress:todo', 'completed:todo']],
    ['wheelchair replacement accepted after a rejection', req({ serviceKey: 'commercialair_wheelchair', quotationAccepted: true }), ['submitted:done', 'payment:done', 'in_progress:todo', 'completed:todo']],
    ['accepted, invoice still pending', req({ quotationAccepted: true, invoices: [], invoicePending: true }), ['submitted:done', 'payment:done', 'in_progress:todo', 'completed:todo']],
    ['accepted and unpaid', req({ quotationAccepted: true, invoices: [{ id: 53, status: 'issued', paymentStatus: 'unpaid' }] }), ['submitted:done', 'payment:done', 'in_progress:todo', 'completed:todo']],
    ['accepted and paid: payment does not move the service', req({ quotationAccepted: true, invoices: [{ id: 53, status: 'issued', paymentStatus: 'paid' }] }), ['submitted:done', 'payment:done', 'in_progress:todo', 'completed:todo']],
    ['in progress', req({ status: 'in_progress', quotationAccepted: true }), ['submitted:done', 'payment:done', 'in_progress:now', 'completed:todo']],
    ['in progress without an acceptance', req({ status: 'in_progress' }), ['submitted:done', 'payment:todo', 'in_progress:now', 'completed:todo']],
    ['completed', req({ status: 'completed', quotationAccepted: true }), ['submitted:done', 'payment:done', 'in_progress:done', 'completed:done']],
    ['completed with no accepted quotation on record', req({ status: 'completed' }), ['submitted:done', 'payment:todo', 'in_progress:done', 'completed:done']],
    ['cancelled before acceptance', req({ status: 'cancelled' }), ['submitted:bad', 'payment:todo', 'in_progress:todo', 'completed:todo']],
    ['cancelled after acceptance', req({ status: 'cancelled', quotationAccepted: true }), ['submitted:done', 'payment:done', 'in_progress:bad', 'completed:todo']],
    ['a "scheduled" status, whose step is hidden', req({ status: 'scheduled' }), ['submitted:now', 'payment:todo', 'in_progress:todo', 'completed:todo']],
  ])('%s', (_name, request, expected) => {
    expect(states(request)).toEqual(expected);
  });

  test('a missing flag is not an acceptance', () => {
    const { quotationAccepted: _unused, ...request } = req();
    expect(states(request)[1]).toBe('payment:todo');
  });
});

describe('every screen says the same', () => {
  const accepted = req({ quotationAccepted: true });

  test('Tracking Details: quote done, nothing under way, the badge says "Quote approved" while the request status stays "submitted"', () => {
    const d = buildTrackingDetails(accepted, t);
    expect(detail(accepted)).toEqual(['submitted:done', 'payment:done', 'in_progress:pending', 'completed:pending']);
    expect([d.total, d.index, d.currentTitle, d.badge.label]).toEqual([4, 1, t('trk_quote'), t('trk_chip_quote')]);
    expect(d.badge.label).toBe('Quote approved');
    expect(d.status).toBe('submitted'); // the status itself is not changed
    expect(accepted.status).toBe('submitted');
  });

  test('the badge keeps the colours of "submitted" (display text only)', () => {
    expect(buildTrackingDetails(accepted, t).badge).toMatchObject({ bg: buildTrackingDetails(req(), t).badge.bg, fg: buildTrackingDetails(req(), t).badge.fg });
  });

  test('Commercial, quotation NOT accepted: the badge stays "Submitted"', () => {
    for (const request of [req(), req({ quotationAccepted: false }), (({ quotationAccepted: _q, ...r }) => r)(req())]) {
      expect(buildTrackingDetails(request, t).badge.label).toBe(t('status_submitted'));
    }
  });

  test('Commercial Activate (status in_progress): the badge says "In progress", accepted or not, and the In Progress step is the current one', () => {
    for (const quotationAccepted of [true, false]) {
      const d = buildTrackingDetails(req({ status: 'in_progress', quotationAccepted }), t);
      expect(d.badge.label).toBe(t('status_progress'));
      expect(d.steps.find((s) => s.key === 'in_progress').state).toBe('current');
    }
  });

  test('acceptance alone never completes or starts the In Progress step', () => {
    const steps = buildTrackingDetails(accepted, t).steps;
    expect(steps.find((s) => s.key === 'in_progress').state).toBe('pending');
    expect(steps.find((s) => s.key === 'payment').state).toBe('done');
  });

  test('Completed and Cancelled badges are unchanged, accepted or not', () => {
    for (const quotationAccepted of [true, false]) {
      expect(buildTrackingDetails(req({ status: 'completed', quotationAccepted }), t).badge.label).toBe(t('status_completed'));
      expect(buildTrackingDetails(req({ status: 'cancelled', quotationAccepted }), t).badge.label).toBe(t('status_cancelled'));
    }
  });

  test('the Request Details header badge agrees with Tracking', () => {
    expect(require('../requestDetailsView').statusBadge(accepted, t).label).toBe('Quote approved');
    expect(require('../requestDetailsView').statusBadge(req(), t).label).toBe(t('status_submitted'));
  });

  test('the list card and the active card: step 2 of 4, "Quote approved"', () => {
    const item = toListItem(accepted);
    const card = cardView(item, t);
    expect(card.progress).toMatchObject({ kind: 'step', step: 2, filled: 2, total: 4, stageKey: 'trk_quote' });
    expect(card.label).toContain(t('mr_a11y_step', { n: 2, total: 4 }));
    expect(activeCardView(item, t)).toMatchObject({ progress: { step: 2, total: 4 }, stage: t('trk_quote') });
  });

  test('before acceptance both cards are at step 1 of 4', () => {
    const item = toListItem(req());
    expect(cardView(item, t).progress).toMatchObject({ step: 1, total: 4, stageKey: 'trk_received' });
    expect(activeCardView(item, t).progress).toMatchObject({ step: 1, total: 4 });
  });

  test('in progress: step 3 of 4 on the cards and the Request Details header', () => {
    const request = req({ status: 'in_progress', quotationAccepted: true });
    expect(cardView(toListItem(request), t).progress).toMatchObject({ step: 3, total: 4, stageKey: 'trk_progress' });
    expect(activeCardView(toListItem(request), t).progress).toMatchObject({ step: 3, total: 4 });
    expect(statusCard(request)).toMatchObject({ kind: 'active', step: 3, total: 4, stageKey: 'trk_progress' });
  });

  test('completed and cancelled cards use four segments', () => {
    expect(cardView(toListItem(req({ status: 'completed', quotationAccepted: true })), t).progress).toMatchObject({ kind: 'completed', filled: 4, total: 4 });
    expect(cardView(toListItem(req({ status: 'cancelled', quotationAccepted: true })), t).progress).toMatchObject({ kind: 'cancelled', filled: 0, total: 4 });
  });
});

describe('Private Charter and other services are unchanged', () => {
  const other = (serviceKey, over = {}) => req({ serviceKey, serviceType: 'Ground Ambulance', ...over });

  test.each([['ground'], ['hospital'], ['air'], ['marine'], ['homecare']])('%s keeps the five steps and ignores the flag', (serviceKey) => {
    const plain = other(serviceKey);
    const flagged = other(serviceKey, { quotationAccepted: true });
    expect(states(plain)).toEqual(['submitted:now', 'scheduled:todo', 'payment:todo', 'in_progress:todo', 'completed:todo']);
    expect(states(flagged)).toEqual(states(plain));
    expect(trackingPosition(other(serviceKey, { status: 'in_progress' })).index).toBe(3);
    expect(trackingView(plain).steps).toHaveLength(TRACKING_STEPS.length);
    expect(toListItem(flagged)).not.toHaveProperty('quotationAccepted');
    const progress = cardView(toListItem(flagged), t).progress;
    expect(progress).toMatchObject({ step: 1, filled: 1 });
    expect(progress).not.toHaveProperty('total');
    expect(STEP_COUNT).toBe(5);
  });

  test('Private Charter keeps its own milestones, with or without the flag', () => {
    const charter = req({ serviceKey: 'privatecharter', serviceType: 'Private Charter Air Ambulance Service' });
    expect(buildTrackingDetails({ ...charter, quotationAccepted: true }, t).steps).toEqual(buildTrackingDetails(charter, t).steps);
    const fiveStage = { ...charter, trackingFlow: 'five_stage', trackingStage: 'quotation_ready' };
    expect(progressOf('submitted', toListItem(fiveStage))).toMatchObject({ step: 2, filled: 2, stageKey: 'acs_quotation_ready' });
    expect(toListItem(fiveStage)).not.toHaveProperty('quotationAccepted');
  });

  test('the badge stays "Submitted" for Private Charter and every other service, even with the flag', () => {
    for (const serviceKey of ['privatecharter', 'ground', 'hospital', 'air', 'marine', 'homecare']) {
      const request = req({ serviceKey, serviceType: 'Other', quotationAccepted: true });
      expect(buildTrackingDetails(request, t).badge.label).toBe(t('status_submitted'));
    }
  });
});
