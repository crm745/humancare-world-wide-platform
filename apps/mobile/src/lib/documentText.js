// The words of the document review workflow in the person's language. lib/requestDocuments.js keeps its pure rules and a stable `key` for every status, plus the English
// text; this turns that key into the dictionary text when the screen draws it. Display only: statuses, keys and what the server sent are unchanged. A key this file does not
// know, or a missing translation, gives the English text that came with it. Text the Admin or the patient wrote (a rejection reason, a request description, a file name) is
// never passed through here.
const own = (object, key) => (typeof key === 'string' && Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined);

// the status chip of a workflow request (reviewPill)
export const REVIEW_PILL_KEYS = Object.freeze({
  awaiting_documents: 'rv_pill_awaiting_documents', changes_requested: 'rv_pill_changes_requested', in_review: 'rv_pill_in_review', approved: 'rv_pill_approved',
});
// the banner of a workflow request (reviewBanner)
export const REVIEW_BANNER_KEYS = Object.freeze({
  awaiting_documents: 'rv_banner_awaiting_documents', changes_requested: 'rv_banner_changes_requested', in_review: 'rv_banner_in_review', approved: 'rv_banner_approved',
});
// one document's status (documentStatus), and what to do about it (guidance)
export const DOCUMENT_STATUS_KEYS = Object.freeze({
  checking: 'doc_status_checking', awaiting_review: 'doc_status_awaiting_review', approved: 'doc_status_approved', rejected: 'doc_status_rejected', unsafe: 'doc_status_unsafe', scan_failed: 'doc_status_scan_failed',
});
export const DOCUMENT_GUIDANCE_KEYS = Object.freeze({ unsafe: 'doc_guidance_unsafe', scan_failed: 'doc_guidance_scan_failed' });

// The name documentHistory() gives a document that came without one.
export const UNNAMED_DOCUMENT = 'Document';

function textFor(keys, key, t, fallback, values) {
  const dictKey = own(keys, key);
  if (!dictKey || typeof t !== 'function') return fallback;
  const text = t(dictKey, values);
  return typeof text === 'string' && text !== '' && text !== dictKey ? text : fallback;
}

export const reviewPillText = (pill, t) => (pill ? textFor(REVIEW_PILL_KEYS, pill.key, t, pill.label) : '');
export const reviewBannerText = (banner, t) => (banner ? textFor(REVIEW_BANNER_KEYS, banner.key, t, banner.title) : '');
export const documentStatusText = (status, t, fallback) => textFor(DOCUMENT_STATUS_KEYS, status, t, fallback);
// `fallback` is the English guidance documentHistory() gave (null when there is nothing to do): no guidance stays no guidance.
export const documentGuidanceText = (status, t, fallback) => (fallback ? textFor(DOCUMENT_GUIDANCE_KEYS, status, t, fallback) : fallback);
// An earlier, replaced version that was rejected just reads "Rejected".
export const rejectedVersionText = (t) => textFor({ rejected: 'doc_status_rejected_old' }, 'rejected', t, 'Rejected');
// Only the app's own stand-in name is translated; a real file name is the patient's and stays as it is.
export const documentNameText = (name, t) => (name === UNNAMED_DOCUMENT ? textFor({ unnamed: 'doc_unnamed' }, 'unnamed', t, name) : name);
