// Pure shaping of the patient's Tracking page (no React, no native modules), so it can be unit-tested.
// Five steps, in order. A request's `status` says which one it is on; the Case's stage events (when a Case
// exists) give the time each step was reached. A cancelled request stops at the step it had reached.
//
// Commercial Airlines differs: it has no "Medical review cleared" step, and "Quote approved" is done only when the
// backend says the patient accepted the current quotation (`quotationAccepted`). Acceptance never moves the request
// to In Progress, and payment plays no part here.
import { formatDayMonth, formatTime } from './dateFormat';

export const TRACKING_STEPS = [
  { key: 'submitted', title: 'trk_received', sub: 'trk_received_sub', chip: 'trk_chip_received' },
  { key: 'scheduled', title: 'trk_medical', sub: 'trk_medical_sub', chip: 'trk_chip_medical' },
  { key: 'payment', title: 'trk_quote', sub: 'trk_quote_sub', chip: 'trk_chip_quote' },
  { key: 'in_progress', title: 'trk_progress', sub: 'trk_progress_sub', chip: 'trk_chip_progress' },
  { key: 'completed', title: 'trk_completed', sub: 'trk_completed_sub', chip: 'trk_chip_completed' },
];

export const stageTitleKey = (stage) => (stage === 'cancelled' ? 'trk_chip_cancelled' : (TRACKING_STEPS.find((s) => s.key === stage) || {}).title || '');

export const COMMERCIAL_STEPS = TRACKING_STEPS.filter((s) => s.key !== 'scheduled');
export const GROUND_STEPS = TRACKING_STEPS.filter((s) => s.key !== 'scheduled');
export const MVT_STEPS = TRACKING_STEPS.filter((s) => s.key !== 'scheduled');
export const MARINE_STEPS = TRACKING_STEPS.filter((s) => s.key !== 'scheduled');
export const HMR_STEPS = [
  { key: 'submitted', title: 'trk_received', sub: 'trk_received_sub', chip: 'trk_chip_received' },
  { key: 'scheduled', title: 'trk_medical', sub: 'trk_medical_sub', chip: 'trk_chip_medical' },
  { key: 'payment', title: 'trk_quote', sub: 'trk_quote_sub', chip: 'trk_chip_quote' },
  { key: 'payment_confirmed', title: 'acs_payment_confirmed', sub: 'acs_payment_confirmed_sub', chip: 'acs_payment_confirmed' },
  { key: 'in_progress', title: 'trk_progress', sub: 'acs_service_in_progress_sub', chip: 'trk_chip_progress' },
  { key: 'completed', title: 'trk_completed', sub: 'acs_completed_sub', chip: 'trk_chip_completed' },
];
const QUOTE_STEP = 'payment'; // the key of "Quote approved"

export const isCommercialAirRequest = (request) => /^commercialair(_|$)/.test(request?.serviceKey || '');
export const isGroundRequest = (request) => /^ground(_|$)/.test(request?.serviceKey || '');
export const isMvtRequest = (request) => /^medvalue(_|$)/.test(request?.serviceKey || '');
export const isTeleRequest = (request) => /^tele(_|$)/.test(request?.serviceKey || '');
export const isHmrRequest = (request) => /^mortal(_|$)/.test(request?.serviceKey || '');
export const isMarineRequest = (request) => /^marine(_|$)/.test(request?.serviceKey || '');
export const stepsFor = (request) => (
  isCommercialAirRequest(request) ? COMMERCIAL_STEPS
    : isGroundRequest(request) ? GROUND_STEPS
      : isMvtRequest(request) ? MVT_STEPS
        : isMarineRequest(request) ? MARINE_STEPS
          : isHmrRequest(request) ? HMR_STEPS
            : TRACKING_STEPS
);
// Marine Medical Safety: 4 milestones (Request received, Quote approved, In Progress, Completed).
const MARINE_STAGE_INDEX = { request_received: 0, quote_approved: 1, in_progress: 2, completed: 3 };
export const marineStageIndex = (request) => (
  isMarineRequest(request) && Object.prototype.hasOwnProperty.call(MARINE_STAGE_INDEX, request.marineTracking?.stage)
    ? MARINE_STAGE_INDEX[request.marineTracking.stage]
    : null
);
// Home Healthcare: the backend's cumulative stage (request-response.js). The five steps stay; reaching a stage marks every earlier one done.
// Absent (an older backend, or still "Request Received") the generic model below applies unchanged.
const HOMECARE_STAGE_INDEX = { quote_approved: 2, in_progress: 3, completed: 4 };
export const homecareStageIndex = (request) => (
  request?.serviceKey === 'homecare' && Object.prototype.hasOwnProperty.call(HOMECARE_STAGE_INDEX, request.homecareTracking?.stage)
    ? HOMECARE_STAGE_INDEX[request.homecareTracking.stage]
    : null
);
const quoteAccepted = (request) => (
  ((isCommercialAirRequest(request) || isGroundRequest(request)) && request.quotationAccepted === true)
  || (isMvtRequest(request) && request.mvtTracking?.quotationAccepted === true)
  || (isTeleRequest(request) && request.teleTracking?.quotationAccepted === true)
);

const dateTime = (iso) => {
  const day = formatDayMonth(iso);
  return day ? `${day} ${formatTime(iso)}` : '';
};

function hmrFacts(request) {
  const hmr = request && typeof request.hmrTracking === 'object' && request.hmrTracking !== null ? request.hmrTracking : null;
  // Never fabricate medical review approval: only when supported by an actual approved reviewStatus.
  const medicalCleared = request?.reviewStatus === 'approved' && (!hmr || hmr.medicalReviewCleared !== false);
  const quoteAccepted = Boolean(hmr && hmr.quotationAccepted === true);
  const paymentConfirmed = Boolean(hmr && hmr.paymentConfirmed === true);
  const caseStatus = request?.case?.status;
  const status = request?.status;
  const cancelled = status === 'cancelled' || caseStatus === 'cancelled';
  const completed = !cancelled && (status === 'completed' || caseStatus === 'completed');
  const inProgress = !cancelled && !completed && (status === 'in_progress' || caseStatus === 'in_progress');
  return {
    medicalCleared,
    quoteAccepted,
    paymentConfirmed,
    cancelled,
    completed,
    inProgress,
    quotationAcceptedAt: hmr?.quotationAcceptedAt || null,
    paymentConfirmedAt: hmr?.paymentConfirmedAt || null,
  };
}

function hmrTrackingPosition(request) {
  const f = hmrFacts(request);
  const events = request?.case?.stageEvents || [];
  if (f.cancelled) {
    if (events.some((e) => e.stage === 'in_progress')) return { index: 4, cancelled: true };
    if (f.paymentConfirmed) return { index: 4, cancelled: true };
    if (f.quoteAccepted) return { index: 3, cancelled: true };
    if (f.medicalCleared) return { index: 2, cancelled: true };
    return { index: 0, cancelled: true };
  }
  if (f.completed) return { index: 5, cancelled: false };
  if (f.inProgress) return { index: 4, cancelled: false };
  if (f.paymentConfirmed) return { index: 3, cancelled: false };
  if (f.quoteAccepted) return { index: 2, cancelled: false };
  if (f.medicalCleared) return { index: 1, cancelled: false };
  return { index: 0, cancelled: false };
}

function hmrTrackingView(request) {
  const f = hmrFacts(request);
  const { index, cancelled } = hmrTrackingPosition(request);
  const events = request?.case?.stageEvents || [];
  const latestEventAt = (stage) => {
    const ev = [...events].reverse().find((e) => e.stage === stage);
    return ev ? ev.occurredAt : null;
  };
  const occurredAtFor = (stepKey, state) => {
    if (state === 'todo') return null;
    if (state === 'bad') return latestEventAt('cancelled') || latestEventAt(stepKey);
    if (stepKey === 'submitted') return latestEventAt('submitted') || request?.createdAt || null;
    if (stepKey === 'scheduled') return latestEventAt('scheduled') || request?.reviewedAt || null;
    if (stepKey === 'payment') return f.quotationAcceptedAt || latestEventAt('payment');
    if (stepKey === 'payment_confirmed') return f.paymentConfirmedAt || latestEventAt('payment_confirmed');
    return latestEventAt(stepKey);
  };
  const stateFor = (stepKey, i) => {
    if (cancelled && i === index) return 'bad';
    switch (stepKey) {
      case 'submitted':
        return index > 0 || f.completed || f.inProgress || f.paymentConfirmed || f.quoteAccepted || f.medicalCleared ? 'done' : 'now';
      case 'scheduled':
        return f.medicalCleared ? 'done' : 'todo';
      case 'payment':
        return f.quoteAccepted ? 'done' : 'todo';
      case 'payment_confirmed':
        return f.paymentConfirmed ? 'done' : 'todo';
      case 'in_progress':
        return f.completed ? 'done' : f.inProgress ? 'now' : 'todo';
      case 'completed':
        return f.completed ? 'done' : 'todo';
      default:
        return 'todo';
    }
  };
  const steps = HMR_STEPS.map((step, i) => {
    const state = stateFor(step.key, i);
    const occurredAt = occurredAtFor(step.key, state);
    return { ...step, state, occurredAt, time: state === 'todo' ? '' : dateTime(occurredAt) };
  });
  return {
    index,
    cancelled,
    chip: cancelled ? 'trk_chip_cancelled' : HMR_STEPS[index].chip,
    steps,
    segments: steps.map((s) => (s.state === 'done' ? 'done' : s.state === 'now' ? 'now' : s.state === 'bad' ? 'bad' : 'todo')),
  };
}

// Where a request stands: the index of the step it is on (in stepsFor(request)) and whether it was cancelled there. An accepted Commercial quotation puts
// the request at least at "Quote approved"; one cancelled after the acceptance keeps that step done and stops at the next one.
export function teleTrackingPosition(request) {
  const tele = request && typeof request.teleTracking === 'object' && request.teleTracking !== null ? request.teleTracking : null;
  const cancelled = request?.status === 'cancelled' || request?.case?.status === 'cancelled';
  const medicalCleared = Boolean(tele && tele.medicalReviewCleared === true);
  const accepted = Boolean(tele && tele.quotationAccepted === true);
  const completed = !cancelled && Boolean((tele && tele.completed) || request?.status === 'completed' || request?.case?.status === 'completed');
  const inProgress = !cancelled && !completed && Boolean((tele && tele.inProgress) || request?.status === 'in_progress' || request?.case?.status === 'in_progress');
  let index = 0;
  if (completed) index = 4;
  else if (inProgress) index = 3;
  else if (accepted) index = 2;
  else if (medicalCleared) index = 1;
  return { index, cancelled };
}

function teleTrackingView(request) {
  const { index, cancelled } = teleTrackingPosition(request);
  const tele = request?.teleTracking || {};
  const events = request?.case?.stageEvents || [];
  const latestEventAt = (stage) => [...events].reverse().find((e) => e.stage === stage)?.occurredAt || null;
  const steps = TRACKING_STEPS.map((step, i) => {
    let state = 'todo';
    if (step.key === 'submitted') state = 'done';
    else if (step.key === 'scheduled') state = tele.medicalReviewCleared ? 'done' : (cancelled && index === 1 ? 'bad' : i === index ? 'now' : 'todo');
    else if (step.key === 'payment') state = tele.quotationAccepted ? 'done' : (cancelled && index === 2 ? 'bad' : i === index ? 'now' : 'todo');
    else if (step.key === 'in_progress') state = index >= 4 ? 'done' : index === 3 ? (cancelled ? 'bad' : 'now') : 'todo';
    else if (step.key === 'completed') state = index === 4 ? 'done' : 'todo';

    let occurredAt = null;
    if (state === 'bad') occurredAt = latestEventAt('cancelled');
    else if (state !== 'todo') {
      if (step.key === 'submitted') occurredAt = request?.createdAt || null;
      else if (step.key === 'scheduled') occurredAt = tele.medicalReviewClearedAt || latestEventAt('medical_review_cleared');
      else if (step.key === 'payment') occurredAt = tele.quotationAcceptedAt || null;
      else occurredAt = latestEventAt(step.key);
    }
    return { ...step, state, occurredAt, time: state === 'todo' ? '' : dateTime(occurredAt) };
  });
  return {
    index,
    cancelled,
    chip: cancelled ? 'trk_chip_cancelled' : TRACKING_STEPS[index].chip,
    steps,
    segments: steps.map((s) => (s.state === 'done' ? 'done' : s.state === 'now' ? 'now' : s.state === 'bad' ? 'bad' : 'todo')),
  };
}

export function trackingPosition(request) {
  if (isTeleRequest(request)) return teleTrackingPosition(request);
  if (isHmrRequest(request)) return hmrTrackingPosition(request);
  const marine = marineStageIndex(request);
  if (marine !== null) {
    if (request.status !== 'cancelled' && request?.case?.status !== 'cancelled') return { index: marine, cancelled: false };
    return { index: Math.min(marine + 1, MARINE_STEPS.length - 1), cancelled: true };
  }
  const homecare = homecareStageIndex(request);
  if (homecare !== null) {
    if (request.status !== 'cancelled') return { index: homecare, cancelled: false };
    return { index: Math.min(homecare + 1, 3), cancelled: true }; // stops at "In Progress" at the latest
  }
  const steps = stepsFor(request);
  const indexOfStage = (stage) => steps.findIndex((s) => s.key === stage);
  const accepted = quoteAccepted(request);
  const events = request?.case?.stageEvents || [];
  if (request?.status === 'cancelled') {
    const reached = events.map((e) => indexOfStage(e.stage)).filter((i) => i >= 0);
    const mvtStage = isMvtRequest(request) ? request.mvtTracking?.currentStage : null;
    const mvtFloor = mvtStage === 'in_progress' || mvtStage === 'confirm' ? indexOfStage('in_progress') : 0;
    const index = Math.max(reached.length ? Math.max(...reached) : 0, mvtFloor);
    return { index: accepted ? Math.max(index, indexOfStage(QUOTE_STEP) + 1) : index, cancelled: true };
  }
  const mvtStage = isMvtRequest(request) ? request.mvtTracking?.currentStage : null;
  const mvtIndex = mvtStage === 'completed' ? indexOfStage('completed')
    : mvtStage === 'in_progress' || mvtStage === 'confirm' ? indexOfStage('in_progress')
      : 0;
  const index = Math.max(0, indexOfStage(request?.status), mvtIndex);
  return { index: accepted ? Math.max(index, indexOfStage(QUOTE_STEP)) : index, cancelled: false };
}

function homecareTrackingView(request) {
  const { index, cancelled } = trackingPosition(request);
  const events = request.case?.stageEvents || [];
  const latestEventAt = (stage) => [...events].reverse().find((e) => e.stage === stage)?.occurredAt || null;
  const steps = TRACKING_STEPS.map((step, i) => {
    let state = 'todo';
    if (i < index) state = 'done';
    else if (i === index) state = cancelled ? 'bad' : step.key === 'in_progress' ? 'now' : 'done';
    let occurredAt = null;
    if (state === 'bad') occurredAt = latestEventAt('cancelled');
    else if (state !== 'todo') {
      occurredAt = (step.key === QUOTE_STEP && request.homecareTracking.quotationAcceptedAt) || latestEventAt(step.key) || (i === 0 ? request.createdAt || null : null);
    }
    return { ...step, state, occurredAt, time: state === 'todo' ? '' : dateTime(occurredAt) };
  });
  return {
    index,
    cancelled,
    chip: cancelled ? 'trk_chip_cancelled' : TRACKING_STEPS[index].chip,
    steps,
    segments: steps.map((s) => s.state),
  };
}

function marineTrackingView(request) {
  const { index, cancelled } = trackingPosition(request);
  const events = request.case?.stageEvents || [];
  const latestEventAt = (stage) => [...events].reverse().find((e) => e.stage === stage)?.occurredAt || null;
  const steps = MARINE_STEPS.map((step, i) => {
    let state = 'todo';
    if (i < index) state = 'done';
    else if (i === index) state = cancelled ? 'bad' : step.key === 'in_progress' ? 'now' : 'done';
    let occurredAt = null;
    if (state === 'bad') occurredAt = latestEventAt('cancelled');
    else if (state !== 'todo') {
      occurredAt = (step.key === QUOTE_STEP && request.marineTracking?.quotationAcceptedAt) || latestEventAt(step.key) || (i === 0 ? request.createdAt || null : null);
    }
    return { ...step, state, occurredAt, time: state === 'todo' ? '' : dateTime(occurredAt) };
  });
  return {
    index,
    cancelled,
    chip: cancelled ? 'trk_chip_cancelled' : MARINE_STEPS[index].chip,
    steps,
    segments: steps.map((s) => s.state),
  };
}

// Everything the screen draws: the chip, the progress segments and the timeline rows.
export function trackingView(request) {
  if (isTeleRequest(request)) return teleTrackingView(request);
  if (isHmrRequest(request)) return hmrTrackingView(request);
  if (marineStageIndex(request) !== null) return marineTrackingView(request);
  if (homecareStageIndex(request) !== null) return homecareTrackingView(request);
  const { index, cancelled } = trackingPosition(request);
  const events = request?.case?.stageEvents || [];
  const done = request?.status === 'completed';
  const timeFor = (step, i) => {
    const event = [...events].reverse().find((e) => e.stage === step.key);
    if (event) return dateTime(event.occurredAt);
    return i === 0 ? dateTime(request?.createdAt) : '';
  };
  const commercial = isCommercialAirRequest(request);
  const ground = isGroundRequest(request);
  const mvt = isMvtRequest(request);
  const defined = stepsFor(request);
  const steps = defined.map((step, i) => {
    let state = 'todo';
    // Commercial, Ground and MVT "Quote approved" follows the acceptance alone: never the position, Bitrix Quoted (scheduled) or the Case being completed.
    if ((commercial || ground || mvt) && step.key === QUOTE_STEP) {
      if (quoteAccepted(request)) state = 'done';
      else if (i === index) state = cancelled ? 'bad' : 'now';
    } else if (done || i < index) state = 'done';
    else if (i === index) state = cancelled ? 'bad' : 'now';
    return { ...step, state, time: state === 'todo' ? '' : timeFor(step, i) };
  });
  return {
    index,
    cancelled,
    chip: cancelled ? 'trk_chip_cancelled' : defined[index].chip,
    steps,
    segments: steps.map((s) => (s.state === 'done' ? 'done' : s.state === 'now' ? 'now' : s.state === 'bad' ? 'bad' : 'todo')),
  };
}

// Where the line between the two cities sits: 0 at the first step, 1 at the last, halfway for a cancelled request.
export const routeProgress = (view) => (view.cancelled ? 0.5 : view.index / (view.steps.length - 1));

// The city part of "Mumbai, Maharashtra, India".
export const cityName = (place) => String(place || '').split(',')[0].trim();
