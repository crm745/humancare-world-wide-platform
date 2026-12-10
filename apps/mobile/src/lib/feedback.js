// Patient feedback on a COMPLETED request: a rating of 1 to 5 stars and an optional comment of at most 500 characters.
//
// WHERE IT SHOWS. Only for a request whose own status is exactly 'completed' (request.status from the backend, or a My Requests list item's
// rawStatus, which is the same value). Never for any other status, and not because only the case is completed: the Request Details banner
// may say "Completed" in that case (lib/requestDetailsView.js statusCard), but feedback asks for the request itself.
//   My Requests       a row at the bottom of a completed card (components/requests/RequestCard.js)
//   Request Details   a button under the Completed banner (app/request-details.js)
// Both open app/request-feedback.js, which shows the form, or the thank-you view once feedback exists (so it can never be given twice).
//
// FEATURE FLAG. PATIENT_FEEDBACK_ENABLED is ON in development (`__DEV__`: the development server and a development build) and OFF in every
// release build (preview and production), because nothing is sent to the care team yet: patients must not see a form that goes nowhere.
// With the flag off there are no entry points, and the feedback screen itself sends anyone who reaches it by a link straight back.
//
// DATA. There is no feedback API yet. submitFeedback() is the ONE place that sends feedback; until the API exists it saves the feedback on
// this device only, per request id, under `hc_feedback:<requestId>` in AsyncStorage: { rating, comment, submittedAt }. The comment is the
// patient's own words, so signing out removes every `hc_feedback:` key (clearSavedFeedback, called from lib/signOut.js) and nothing else.
import AsyncStorage from '@react-native-async-storage/async-storage';

export const PATIENT_FEEDBACK_ENABLED = typeof __DEV__ !== 'undefined' && __DEV__ === true;

export const FEEDBACK_PREFIX = 'hc_feedback:';
export const FEEDBACK_MAX_LENGTH = 500;
export const RATINGS = [1, 2, 3, 4, 5];
export const feedbackKey = (requestId) => `${FEEDBACK_PREFIX}${requestId}`;

// ---- rules (pure) -------------------------------------------------------------------------------------------------------

// The request's own status: a list item carries the backend value in rawStatus (its `status` is the UI's name), a request has it in status.
const statusOf = (request) => {
  if (!request || typeof request !== 'object') return undefined;
  return Object.prototype.hasOwnProperty.call(request, 'rawStatus') ? request.rawStatus : request.status;
};

// True only for status exactly 'completed'.
export const isCompletedForFeedback = (request) => statusOf(request) === 'completed';

// Whether to draw a feedback entry for this request (the flag is passed in by tests).
export const showFeedbackEntry = (request, enabled = PATIENT_FEEDBACK_ENABLED) => Boolean(enabled) && isCompletedForFeedback(request);

export const isValidRating = (n) => Number.isInteger(n) && n >= 1 && n <= 5;

// "Poor" ... "Excellent" for 1 ... 5.
export const ratingLabelKey = (n) => (isValidRating(n) ? `fb_rating_${n}` : null);
// What a screen reader says for each star: "1 star, Poor" ... "5 stars, Excellent".
export const starA11yKey = (n) => `fb_star_a11y_${n}`;

// The line under the stars: a hint before a rating is chosen, then "4 of 5 · Very good".
export function ratingLine(rating, t) {
  if (!isValidRating(rating)) return { chosen: false, text: t('fb_tap_to_rate') };
  return { chosen: true, text: t('fb_rating_line', { n: rating, label: t(ratingLabelKey(rating)) }) };
}

// The comment as typed, never longer than the limit (the input also has maxLength; pasted text is cut here as well).
export const limitComment = (text) => String(text ?? '').slice(0, FEEDBACK_MAX_LENGTH);
export const counterText = (text) => `${limitComment(text).length}/${FEEDBACK_MAX_LENGTH}`;

// The saved comment in the quotation marks of the language (punctuation, not words, so not a dictionary text).
export const QUOTES = Object.freeze({ EN: ['"', '"'], HI: ['"', '"'], AR: ['«', '»'], DE: ['„', '“'], JA: ['「', '」'], 'ZH-CN': ['“', '”'] });
export const quoted = (text, lang) => { const [open, close] = QUOTES[lang] || QUOTES.EN; return `${open}${text}${close}`; };

// The Submit button: disabled until a rating is chosen, and while sending (so it can never be pressed twice).
export function submitState({ rating, sending }) {
  return {
    disabled: !isValidRating(rating) || Boolean(sending),
    busy: Boolean(sending),
    labelKey: sending ? 'fb_submitting' : 'fb_submit',
  };
}

// What the feedback screen shows:
//   'off'          the flag is off: the screen goes back
//   'loading'      the request or the saved feedback is not known yet
//   'unavailable'  the request is not completed: no form
//   'thanks'       feedback exists (just sent, or sent before): the thank-you view, never the form
//   'form'         the form
export function feedbackMode({ enabled = PATIENT_FEEDBACK_ENABLED, request, feedbackLoaded, feedback }) {
  if (!enabled) return 'off';
  if (!request || !feedbackLoaded) return 'loading';
  if (!isCompletedForFeedback(request)) return 'unavailable';
  if (feedback) return 'thanks';
  return 'form';
}

// ---- storage ------------------------------------------------------------------------------------------------------------

// A saved record, or null when there is none or it is not one we wrote.
export function parseFeedback(text) {
  if (!text) return null;
  try {
    const r = JSON.parse(text);
    if (!r || !isValidRating(r.rating)) return null;
    return { rating: r.rating, comment: typeof r.comment === 'string' ? limitComment(r.comment) : '', submittedAt: typeof r.submittedAt === 'string' ? r.submittedAt : null };
  } catch {
    return null;
  }
}

// Screens showing a request's feedback state update when feedback is sent (My Requests switches the row to "Feedback submitted").
const listeners = new Set();
export function onFeedbackChanged(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const notify = (requestId, record) => listeners.forEach((fn) => { try { fn(requestId, record); } catch { /* a listener never breaks sending */ } });

export async function getFeedback(requestId, { storage = AsyncStorage } = {}) {
  if (!requestId) return null;
  try {
    return parseFeedback(await storage.getItem(feedbackKey(requestId)));
  } catch {
    return null;
  }
}

// Sends the feedback for one request. Resolves the saved record; rejects when it could not be sent (the screen keeps the rating and the text
// and offers Retry).
// TODO(feedback API): when the backend has a feedback endpoint, send { rating, comment } for this request here (authenticated, through
// lib/api.js), and keep the local record only as the "already submitted" marker, or read that state from the request instead. Until then
// nothing leaves this device, which is why the feature is behind PATIENT_FEEDBACK_ENABLED.
export async function submitFeedback(requestId, { rating, comment } = {}, { storage = AsyncStorage, now = () => new Date() } = {}) {
  if (!requestId) throw new Error('feedback_no_request');
  if (!isValidRating(rating)) throw new Error('feedback_no_rating');
  const record = { rating, comment: limitComment(comment).trim(), submittedAt: now().toISOString() };
  await storage.setItem(feedbackKey(requestId), JSON.stringify(record));
  notify(String(requestId), record);
  return record;
}

// On sign-out: removes every saved feedback (the `hc_feedback:` keys) and nothing else. Never throws (signing out must not fail because of it).
export async function clearSavedFeedback({ storage = AsyncStorage } = {}) {
  try {
    const keys = (await storage.getAllKeys()) || [];
    const mine = keys.filter((k) => typeof k === 'string' && k.startsWith(FEEDBACK_PREFIX));
    if (mine.length) await storage.multiRemove(mine);
    notify(null, null);
    return mine.length;
  } catch {
    return 0;
  }
}
