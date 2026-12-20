// What the Cases pages show, derived from GET /admin/cases and GET /admin/cases/:id. Pure and DOM-free so
// `node --test` can run it. Nothing here invents a field. The details response carries storage paths
// (`fileUrl`); `documentView` copies only the safe fields, so a path can never reach the page.
import { statusLabel } from '../quotations/quotationView.mjs';

export const CASE_STATUS_LABEL = {
  submitted: 'Submitted',
  scheduled: 'Scheduled',
  in_progress: 'In progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
};
export const CASE_STATUS_TONE = { submitted: 'info', scheduled: 'info', in_progress: 'warning', completed: 'success', cancelled: 'neutral' };

export const CASE_URGENCY_LABEL = { routine: 'Routine', urgent: 'Urgent', critical: 'Critical' };

export const PAGE_SIZE = 25;

const has = (v) => v !== null && v !== undefined && String(v).trim() !== '';

export const caseStatusLabel = (status) => CASE_STATUS_LABEL[status] ?? (has(status) ? String(status).replace(/_/g, ' ') : 'Unknown');
export const caseStatusTone = (status) => CASE_STATUS_TONE[status] ?? 'neutral';
export const caseUrgencyLabel = (urgency) => (has(urgency) ? CASE_URGENCY_LABEL[urgency] ?? String(urgency) : null);

/** Where the Case came from: the corporate that submitted it, or a patient's approved request. */
export function caseSource(c) {
  if (c?.corporate?.companyName) return c.corporate.companyName;
  if (c?.corporateId != null) return `Corporate #${c.corporateId}`;
  return 'Patient request';
}

/** Case-insensitive search over what the list shows. An empty search keeps every Case. */
export function filterCases(cases, search) {
  const q = String(search ?? '').trim().toLowerCase();
  if (!q) return cases;
  return cases.filter((c) =>
    [c.referenceNumber, c.patientName, c.serviceType, c.origin, c.destination, c.country, caseSource(c)].some((v) => has(v) && String(v).toLowerCase().includes(q)),
  );
}

export function pageOf(items, offset, limit = PAGE_SIZE) {
  return items.slice(offset, offset + limit);
}

/** A case id in the URL: the numeric id, or the CASE-... reference the API also accepts. */
export function validCaseId(id) {
  const s = String(id ?? '');
  return /^\d+$/.test(s) || /^CASE-\d+$/i.test(s) ? s : null;
}

/** The request this Case came from, or null (corporate Cases have none). */
export function linkedRequest(c) {
  const r = c?.serviceRequest;
  return r && r.id != null ? { id: r.id, referenceNumber: r.referenceNumber ?? `Request #${r.id}` } : null;
}

/** Stage events, oldest first. The id breaks ties. */
export function sortStageEvents(events) {
  return [...(events ?? [])].sort((a, b) => new Date(a.occurredAt) - new Date(b.occurredAt) || a.id - b.id);
}

/** A Case document as shown: name, kind, size, upload time. The stored path is deliberately dropped. */
export function documentView(d) {
  return {
    id: d.id,
    name: d.name,
    type: has(d.type) ? d.type : null,
    sizeBytes: Number.isFinite(d.fileSizeBytes) ? d.fileSizeBytes : null,
    uploadedAt: d.uploadedAt ?? null,
    // Sent only for a Commercial Case: whether this file can be downloaded from the Case itself.
    ...(d.downloadable === true && { downloadable: true }),
    // Sent only for a Human Mortal Remains Case: whether an Admin may authorize this document for the Bitrix Deal (the server decides).
    ...(d.shareable === true && { shareable: true }),
  };
}

/**
 * The source-request fields the server puts on a Commercial Stretcher / Wheelchair Case, or null. Such a request is not in the request review workflow,
 * so GET /admin/requests/:id must not be asked for it.
 */
export function commercialSource(c) {
  const s = c?.commercialSource;
  return s && has(s.serviceKey) ? s : null;
}

/**
 * The source-request fields the server puts on a Human Mortal Remains Case ({ serviceKey: 'mortal', requestId }), or null. Any other service key is not an HMR Case. Its documents belong to the Case and its Bitrix
 * sharing is asked through the request id; the request REVIEW workflow does not apply, so GET /admin/requests/:id must not be asked for it.
 */
export function mortalSource(c) {
  const s = c?.mortalSource;
  return s && s.serviceKey === 'mortal' && Number.isInteger(s.requestId) && s.requestId > 0 ? { serviceKey: s.serviceKey, requestId: s.requestId } : null;
}

/**
 * The source-request fields the server puts on a Home Healthcare Case ({ serviceKey: 'homecare', requestId }), or null. Such a request is not in the request
 * review workflow, so GET /admin/requests/:id must not be asked for it; the request id is only used to read its automatic document sharing.
 */
export function homecareSource(c) {
  const s = c?.homecareSource;
  return s && s.serviceKey === 'homecare' && Number.isInteger(s.requestId) && s.requestId > 0 ? { serviceKey: s.serviceKey, requestId: s.requestId } : null;
}

/**
 * The source-request fields the server puts on a Ground Ambulance Case, or null.
 * Such a request is not in the Private Charter review workflow, so GET /admin/requests/:id must not be asked for it.
 */
export function groundSource(c) {
  const s = c?.groundSource;
  return s && s.serviceKey === 'ground' && Number.isInteger(s.requestId) && s.requestId > 0 ? s : null;
}

/**
 * The source-request fields the server puts on a Medical Value Travel Case, or null.
 * Such a request is not in the Private Charter review workflow, so GET /admin/requests/:id must not be asked for it.
 */
export function mvtSource(c) {
  const s = c?.mvtSource;
  return s && s.serviceKey === 'medvalue' && Number.isInteger(s.requestId) && s.requestId > 0 ? s : null;
}

/**
 * The id of the request whose REVIEW details (GET /admin/requests/:id) the Case page loads, or null. Only a Case opened from a request in the review workflow has one:
 * a Commercial, Human Mortal Remains, Home Healthcare, Ground Ambulance or MVT Case never does (they are not in that workflow), and a corporate Case has no request.
 */
export function reviewRequestId(c) {
  const request = linkedRequest(c);
  return request && !commercialSource(c) && !mortalSource(c) && !homecareSource(c) && !groundSource(c) && !mvtSource(c) ? String(request.id) : null;
}

/** The Commercial request's oxygen answer, or null when it gave none. */
export function commercialOxygenLabel(source) {
  if (source?.equipOxygen === true) return source.equipOxygenLpm > 0 ? `Yes, ${source.equipOxygenLpm} LPM` : 'Yes';
  if (source?.equipOxygen === false) return 'No';
  return null;
}

/**
 * The patient-request document (from GET /admin/requests/:id) that became this Case document, if any,
 * matched by `caseDocumentId`. Only that record carries the scan and review state the download rules use.
 */
export function sourceDocumentFor(caseDocument, requestDocuments) {
  return (requestDocuments ?? []).find((rd) => rd.caseDocumentId === caseDocument.id) ?? null;
}

/** A CaseQuotation represented as a safe Documents-section item. */
export function quotationDocumentView(q, caseReference) {
  const version = Number.isInteger(q?.versionNumber) ? `Version ${q.versionNumber}` : 'Version ?';
  const status = statusLabel(q?.status);
  return {
    id: `quotation-${q.id}`,
    name: `${caseReference || 'case'}-quotation-v${q.versionNumber}.pdf`,
    type: `Quotation · ${version} (${status})`,
    sizeBytes: Number.isFinite(q?.sizeBytes) ? q.sizeBytes : null,
    uploadedAt: q?.createdAt ?? null,
    downloadable: q?.actions?.canViewFile === true,
    isQuotation: true,
    quotation: q,
  };
}

/**
 * Combines Case documents with quotation PDFs across all quotation-eligible services.
 * Skips any quotation whose filename already exists in `caseDocuments` (or was already added) to prevent duplicates.
 */
export function mergeCaseDocuments(caseDocuments, quotations, caseReference) {
  const base = Array.isArray(caseDocuments) ? caseDocuments : [];
  const list = Array.isArray(quotations) ? quotations : [];
  if (list.length === 0) return base;

  const existingNames = new Set(
    base.map((d) => String(d?.name ?? '').trim().toLowerCase()).filter(Boolean),
  );
  const seenIds = new Set();
  const extra = [];

  for (const q of list) {
    if (!q || q.id == null || seenIds.has(q.id)) continue;
    const item = quotationDocumentView(q, caseReference);
    const key = item.name.trim().toLowerCase();
    if (existingNames.has(key)) continue;
    seenIds.add(q.id);
    existingNames.add(key);
    extra.push(item);
  }

  return [...base, ...extra];
}
