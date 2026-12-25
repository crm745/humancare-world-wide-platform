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
    ...(d.pendingScan === true && { pendingScan: true }),
    ...(d.scanFailed === true && { scanFailed: true }),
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
 * The source-request fields the server puts on a Marine Medical Safety Case, or null.
 * Such a request is not in the Private Charter review workflow, so GET /admin/requests/:id must not be asked for it.
 */
export function marineSource(c) {
  const s = c?.marineSource;
  return s && s.serviceKey === 'marine' && Number.isInteger(s.requestId) && s.requestId > 0 ? s : null;
}

/**
 * The id of the request whose REVIEW details (GET /admin/requests/:id) the Case page loads, or null. Only a Case opened from a request in the review workflow has one:
 * a Commercial, Human Mortal Remains, Home Healthcare, Ground Ambulance, MVT or Marine Case never does (they are not in that workflow), and a corporate Case has no request.
 */
export function reviewRequestId(c) {
  const request = linkedRequest(c);
  if (!request) return null;
  if (c?.requestDetails) return c.requestDetails.reviewStatus != null ? String(request.id) : null;
  return !commercialSource(c) && !mortalSource(c) && !homecareSource(c) && !groundSource(c) && !mvtSource(c) && !marineSource(c) ? String(request.id) : null;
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

const TRANSFER_SCOPE_LABEL = { domestic: 'Domestic', international: 'International' };
const TRANSPORT_MODE_LABEL = {
  private_charter: 'Private Charter',
  commercial_air_cargo: 'Commercial Air Cargo',
  ground_transportation: 'Ground Transportation',
};
const CONSULTATION_TYPE_LABEL = { online: 'Online Consultation', house_call: 'House Call' };
const CARE_REQUIREMENT_LABEL = { '12_hours': '12 Hours', '24_hours': '24 Hours' };
const CARETAKER_LABEL = { nurse: 'Nurse', caretaker: 'Caretaker' };
const CORPORATE_PROGRAMME_LABEL = {
  doctor: 'Doctor',
  nurse: 'Nurse',
  medical_room_management: 'Medical room management',
  first_aid_training: 'First aid training',
  acls_bls_training: 'ACLS & BLS training',
  events: 'Events',
  pre_employment_health_checkup: 'Pre-employment health checkup',
};

export const isMortalServiceKey = (serviceKey) => /^mortal(_|$)/.test(String(serviceKey ?? ''));

export function transferScopeLabel(value) {
  if (!has(value)) return null;
  return Object.hasOwn(TRANSFER_SCOPE_LABEL, value) ? TRANSFER_SCOPE_LABEL[value] : String(value);
}

export function transportModeLabel(value) {
  if (!has(value)) return null;
  return Object.hasOwn(TRANSPORT_MODE_LABEL, value) ? TRANSPORT_MODE_LABEL[value] : String(value);
}

export function consultationTypeLabel(value) {
  if (!has(value)) return null;
  return Object.hasOwn(CONSULTATION_TYPE_LABEL, value) ? CONSULTATION_TYPE_LABEL[value] : String(value);
}

export function careRequirementLabel(value) {
  if (!has(value)) return null;
  return Object.hasOwn(CARE_REQUIREMENT_LABEL, value) ? CARE_REQUIREMENT_LABEL[value] : String(value);
}

export function caretakerTypesLabel(value) {
  if (!has(value)) return null;
  return String(value)
    .split(',')
    .map((piece) => piece.trim())
    .filter(Boolean)
    .map((piece) => (Object.hasOwn(CARETAKER_LABEL, piece) ? CARETAKER_LABEL[piece] : piece))
    .join(', ');
}

export function corporateProgrammesLabel(programmes) {
  if (!Array.isArray(programmes) || programmes.length === 0) return null;
  const labels = programmes
    .filter((k) => has(k))
    .map((k) => (Object.hasOwn(CORPORATE_PROGRAMME_LABEL, k) ? CORPORATE_PROGRAMME_LABEL[k] : String(k)));
  return labels.length ? labels.join(', ') : null;
}

export function mvtSpecialtyLabel(source) {
  if (!source || !has(source.specialty)) return null;
  if (source.specialty === 'Other' && has(source.otherSpecialty)) return `Other: ${source.otherSpecialty}`;
  return String(source.specialty);
}

export function locationLabels(serviceKey) {
  if (serviceKey === 'privatecharter') return { origin: 'Origin City', destination: 'Destination City' };
  if (serviceKey === 'marine') return { origin: 'Origin City / Port', destination: 'Destination City / Port' };
  if (serviceKey === 'homecare') return { origin: 'Complete home address', destination: 'Destination' };
  if (serviceKey === 'tele') return { origin: 'Current address', destination: 'Destination' };
  if (serviceKey === 'corporate') return { origin: 'Office address', destination: 'Destination' };
  return { origin: 'Origin', destination: 'Destination' };
}

export function descriptionFieldLabel(serviceKey) {
  if (serviceKey === 'ground' || serviceKey === 'tele') return 'Present medical issue';
  if (serviceKey === 'privatecharter' || serviceKey === 'homecare' || serviceKey === 'marine' || serviceKey === 'medvalue') return 'Medical history';
  if (serviceKey === 'corporate') return 'Requirements';
  return 'Description';
}

/**
 * Extracts clean human-readable text from structured v1 service descriptions
 * (Home Healthcare v1, Marine Medical Safety v1, Medical Value Travel v1, Corporate Medical Solutions v1).
 * Historical or plain descriptions are returned as-is.
 */
export function formatCaseDescription(description) {
  if (!has(description)) return null;
  const text = String(description);
  if (/^Marine Medical Safety v1 \(history 0\)$/.test(text.trim())) return null;
  const firstBreak = text.indexOf('\n');
  if (firstBreak < 0) return text;
  const header = text.slice(0, firstBreak);

  if (/^Medical Value Travel v1 \(other \d+, history \d+\)$/.test(header)) {
    const marker = '\nMedical History:\n';
    const idx = text.indexOf(marker);
    if (idx >= 0) {
      const history = text.slice(idx + marker.length).trim();
      return history || null;
    }
  }
  if (/^Marine Medical Safety v1 \(history \d+\)$/.test(header)) {
    const marker = '\nMedical History:\n';
    const idx = text.indexOf(marker);
    if (idx >= 0) {
      const history = text.slice(idx + marker.length).trim();
      return history || null;
    }
  }
  if (/^Home Healthcare v1 \(address \d+, history \d+\)$/.test(header)) {
    const marker = '\nMedical History:\n';
    const idx = text.indexOf(marker);
    if (idx >= 0) {
      const history = text.slice(idx + marker.length).trim();
      return history || null;
    }
    return null;
  }
  if (/^Corporate Medical Solutions v1 \(any \d+, special \d+\)$/.test(header)) {
    const anyMarker = '\nAny Requirement:\n';
    const specialMarker = '\nSpecial Requirement:\n';
    const anyIdx = text.indexOf(anyMarker);
    const specialIdx = text.indexOf(specialMarker);
    const parts = [];
    if (anyIdx >= 0) {
      const end = specialIdx > anyIdx ? specialIdx : text.length;
      const val = text.slice(anyIdx + anyMarker.length, end).trim();
      if (val) parts.push(`Any requirement: ${val}`);
    }
    if (specialIdx >= 0) {
      const val = text.slice(specialIdx + specialMarker.length).trim();
      if (val) parts.push(`Special requirement: ${val}`);
    }
    return parts.length ? parts.join('\n') : null;
  }
  return text;
}
