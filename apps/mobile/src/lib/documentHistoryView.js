// Pure view rules for the documents of a request on the request-details screen (no React, no native
// modules), so they can be unit-tested. Built only on documentHistory(), which already limits what a
// document shows to safe display fields: nothing here can reach a storage name, checksum or file URL.
import { documentHistory, reviewState } from './requestDocuments';
import { formatDisplayDate } from './requestShape';
import { formatFileSizeText } from './fileSizeText';
import { documentGuidanceText, documentNameText, documentStatusText, rejectedVersionText } from './documentText';

// "2 KB", "1.4 MB" in the language the app shows (lib/fileSizeText.js); the numbers are unchanged.
export function formatSize(bytes) {
  return formatFileSizeText(bytes);
}

const STATUS_CLASS = {
  approved: 'text-success',
  rejected: 'text-danger',
  unsafe: 'text-danger',
  scan_failed: 'text-danger',
  awaiting_review: 'text-primary',
  checking: 'text-faint',
};

// One row per version, oldest upload first, every version kept:
//   name, meta ("2 KB · 01 Nov 2026"), statusLabel / statusClass, reason (rejected only), guidance (what to do, for a
//   current file that could not be accepted or checked),
//   notes ("Replaces x.pdf", "Replaced by y.pdf"), superseded (an earlier version, shown dimmed)
// A rejected version that has been replaced no longer asks for a replacement, so it just reads "Rejected".
// With `t` the app's own words (status, guidance, the notes, a stand-in name) are in the person's language (lib/documentText.js); without it they are English, as before.
// A file name and the Admin's rejection reason are shown as they were written.
export function historyRows(requestDocuments, t) {
  const items = documentHistory(requestDocuments);
  const byId = new Map(items.map((item) => [item.id, item]));
  return items.map((item) => {
    const notes = [];
    const nameOf = (id) => (t ? documentNameText(byId.get(id).name, t) : byId.get(id).name);
    if (item.replacesId !== null) notes.push(t ? t('dh_replaces', { name: nameOf(item.replacesId) }) : `Replaces ${nameOf(item.replacesId)}`);
    if (item.replacedById !== null) notes.push(t ? t('dh_replaced_by', { name: nameOf(item.replacedById) }) : `Replaced by ${nameOf(item.replacedById)}`);
    const oldRejected = !item.isCurrent && item.status === 'rejected';
    return {
      id: item.id,
      name: t ? documentNameText(item.name, t) : item.name,
      meta: [formatSize(item.sizeBytes), item.uploadedAt ? formatDisplayDate(item.uploadedAt) : ''].filter(Boolean).join(' · '),
      status: item.status,
      statusLabel: oldRejected ? (t ? rejectedVersionText(t) : 'Rejected') : (t ? documentStatusText(item.status, t, item.statusLabel) : item.statusLabel),
      statusClass: STATUS_CLASS[item.status] || 'text-faint',
      reason: item.rejectionReason,
      guidance: t ? documentGuidanceText(item.status, t, item.guidance) : item.guidance,
      notes,
      superseded: !item.isCurrent,
    };
  });
}

// The "Documents" line of the request details.
//   workflow request  the current documents of requestDocuments (a replaced version is not counted)
//   anything else     the Case documents, exactly as the screen always showed them
export function documentsSummary(request) {
  if (reviewState(request) !== null) {
    const current = documentHistory(request.requestDocuments).filter((d) => d.isCurrent);
    return current.length ? `${current[0].name}${current.length > 1 ? ` +${current.length - 1}` : ''} >` : 'No documents yet';
  }
  const docs = request?.case?.documents || [];
  return docs.length ? `${docs[0].name}${docs.length > 1 ? ` +${docs.length - 1}` : ''} >` : 'No documents yet';
}
