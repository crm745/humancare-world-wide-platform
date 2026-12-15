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

// The dictionary key of a stage event's stored key ("in_progress"), '' for one we do not know (it is then shown as stored).
export const stageTitleKey = (stage) => (stage === 'cancelled' ? 'trk_chip_cancelled' : (TRACKING_STEPS.find((s) => s.key === stage) || {}).title || '');

export const COMMERCIAL_STEPS = TRACKING_STEPS.filter((s) => s.key !== 'scheduled');
const QUOTE_STEP = 'payment'; // the key of "Quote approved"

export const isCommercialAirRequest = (request) => /^commercialair(_|$)/.test(request?.serviceKey || '');
export const stepsFor = (request) => (isCommercialAirRequest(request) ? COMMERCIAL_STEPS : TRACKING_STEPS);
const quoteAccepted = (request) => isCommercialAirRequest(request) && request.quotationAccepted === true;

const dateTime = (iso) => {
  const day = formatDayMonth(iso);
  return day ? `${day} ${formatTime(iso)}` : '';
};

// Where a request stands: the index of the step it is on (in stepsFor(request)) and whether it was cancelled there. An accepted Commercial quotation puts
// the request at least at "Quote approved"; one cancelled after the acceptance keeps that step done and stops at the next one.
export function trackingPosition(request) {
  const steps = stepsFor(request);
  const indexOfStage = (stage) => steps.findIndex((s) => s.key === stage);
  const accepted = quoteAccepted(request);
  const events = request?.case?.stageEvents || [];
  if (request?.status === 'cancelled') {
    const reached = events.map((e) => indexOfStage(e.stage)).filter((i) => i >= 0);
    const index = reached.length ? Math.max(...reached) : 0;
    return { index: accepted ? Math.max(index, indexOfStage(QUOTE_STEP) + 1) : index, cancelled: true };
  }
  const index = Math.max(0, indexOfStage(request?.status));
  return { index: accepted ? Math.max(index, indexOfStage(QUOTE_STEP)) : index, cancelled: false };
}

// Everything the screen draws: the chip, the progress segments and the timeline rows.
export function trackingView(request) {
  const { index, cancelled } = trackingPosition(request);
  const events = request?.case?.stageEvents || [];
  const done = request?.status === 'completed';
  const timeFor = (step, i) => {
    const event = [...events].reverse().find((e) => e.stage === step.key);
    if (event) return dateTime(event.occurredAt);
    return i === 0 ? dateTime(request?.createdAt) : '';
  };
  const commercial = isCommercialAirRequest(request);
  const defined = stepsFor(request);
  const steps = defined.map((step, i) => {
    let state = 'todo';
    // Commercial "Quote approved" follows the acceptance alone: never the position or the Case being completed.
    if (commercial && step.key === QUOTE_STEP) {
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
