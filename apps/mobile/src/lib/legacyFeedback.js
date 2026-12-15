// What is left of the old in-app feedback (the star rating and comment, now replaced by the Google Review invitation: lib/googleReview.js).
//
// 1. Its records on the phone. The old form saved each request's rating and comment under `hc_feedback:<requestId>` (it was only ever on in
//    development builds). removeLegacyFeedback() deletes exactly those keys and nothing else; cleanupLegacyFeedbackOnce() does it once per
//    phone (at start-up), then remembers that it was done. Sign-out also removes them, as it always did. Never throws.
// 2. Its address. An old link to /request-feedback?id=<request> goes to that request's Request Details; without a usable id, to My Requests.
export const LEGACY_FEEDBACK_PREFIX = 'hc_feedback:';
export const LEGACY_CLEANUP_MARKER = 'hc_feedback_cleanup_v1';

export async function removeLegacyFeedback({ storage }) {
  try {
    const keys = (await storage.getAllKeys()) || [];
    const old = keys.filter((k) => typeof k === 'string' && k.startsWith(LEGACY_FEEDBACK_PREFIX));
    if (old.length) await storage.multiRemove(old);
    return old.length;
  } catch {
    return 0;
  }
}

export async function cleanupLegacyFeedbackOnce({ storage }) {
  try {
    if (await storage.getItem(LEGACY_CLEANUP_MARKER)) return 0;
    const removed = await removeLegacyFeedback({ storage });
    await storage.setItem(LEGACY_CLEANUP_MARKER, '1');
    return removed;
  } catch {
    return 0;
  }
}

// Where an old /request-feedback link goes. Request ids are whole numbers; anything else goes to My Requests.
export function legacyFeedbackTarget(id) {
  const value = Array.isArray(id) ? id[0] : id;
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  return /^[1-9]\d{0,17}$/.test(text) ? { pathname: '/request-details', params: { id: text } } : '/my-requests';
}
