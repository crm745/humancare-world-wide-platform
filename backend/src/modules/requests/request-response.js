// What a patient's phone is sent about a request (POST /requests, GET /requests/me, GET /requests/me/:id).
//
// An allow-list: only the fields below leave the server, so a column added to service_requests or cases later is
// private until it is added here. Never sent to a patient: the owner's id, the Bitrix sync fields (lead id, attempts,
// last error), the geoname ids and timezone of the cities, and everything internal on the Case (staff notes, billing,
// corporate id, policy reference, additional info, special requirements, referral source, the Bitrix fields).
//
// The PDF summary (request-summary.pdf.js) and the other server-side code read the full row themselves; this is only
// for what goes out in a response.

const { criticalLevelList, PRIVATE_CHARTER_KEY, isCommercialAirKey, isGroundKey, isMortalRequestKey } = require('../../common/constants/request.constants');
const { PROFILE_ACTUAL, MVT_STAGES } = require('../bitrix/bitrix-profiles');
const { MVT_SERVICE_KEY, TELE_SERVICE_KEY, MARINE_SERVICE_KEY } = require('../bitrix/bitrix-config');
const { toThousandths } = require('../payments/payment-money');

// How a Private Charter request is tracked on the phone.
//
//   trackingFlow   "five_stage" = the approved five-stage journey (Request Received, Quotation Ready, Payment Confirmed, Service In Progress,
//                  Completed); null = the existing tracking; absent = not a Private Charter request (or no Case information was loaded to decide).
//   trackingStage  for a five_stage request, the stage it is at now: one of FIVE_STAGE_KEYS.
//
// The flow is DISPLAY configuration, separate from the Bitrix worker: it needs no Bitrix switch, no BITRIX_DEAL_PROFILE, no worker, outbox event or
// Deal, and it never creates one. It is decided, in this order:
//   1. a Deal link that already exists wins: its profile "actual" -> five_stage; "test" (or any other value) -> the existing tracking. Links made
//      before profiles were stamped "test" in the migration, so a historical record keeps the existing tracking;
//   2. a request with no usable link (not approved yet, or its link has no profile because none was configured when it was made) follows
//      PRIVATE_CHARTER_TRACKING_FLOW: unset or "five_stage" -> five_stage, anything else (for example "standard") -> the existing tracking.
//      Only a request in the review workflow (reviewStatus set) is eligible: older requests from before it keep the existing tracking.
// A quotation, a payment or a stage event never decides it. Nothing about Bitrix is sent: only these two neutral values.
const TRACKING_FLOW_FIVE_STAGE = 'five_stage';
const TRACKING_FLOW_ENV = 'PRIVATE_CHARTER_TRACKING_FLOW';
const FIVE_STAGE_KEYS = Object.freeze(['request_received', 'quotation_ready', 'payment_confirmed', 'service_in_progress', 'completed']);
// The Case stage events that reach each of the five stages (Request Received is always reached).
const FIVE_STAGE_EVENTS = Object.freeze({ quotation_ready: 1, payment_confirmed: 2, in_progress: 3, completed: 4 });

// The flow the deployment intends for new Private Charter requests.
const intendedFlow = (env = process.env) => {
  const value = env[TRACKING_FLOW_ENV];
  return value === undefined || value === '' || value === TRACKING_FLOW_FIVE_STAGE ? TRACKING_FLOW_FIVE_STAGE : null;
};

// `caseRecord` is the request's Case as loaded (undefined = not loaded, null = none). `options.newRequest`: it was just created, so it has no
// Case or link yet.
function trackingFlowOf(request, caseRecord, options = {}) {
  if (request.serviceKey !== PRIVATE_CHARTER_KEY) return undefined;
  if (!options.newRequest) {
    if (caseRecord === undefined) return undefined; // no Case information at all: say nothing rather than guess
    if (isObject(caseRecord) && !('bitrixDealLink' in caseRecord)) return undefined; // the link was not loaded: same
    const link = isObject(caseRecord) ? caseRecord.bitrixDealLink : null;
    if (isObject(link) && link.profile != null) return link.profile === PROFILE_ACTUAL ? TRACKING_FLOW_FIVE_STAGE : null;
  }
  if (request.reviewStatus == null) return null; // a request from before the review workflow
  return intendedFlow();
}

// The stage a five_stage request is at: the furthest of the five that its Case has reached. Before approval, or with no Case, it is Request Received.
function fiveStageOf(request, caseRecord) {
  let furthest = 0;
  if (request.reviewStatus === 'approved' && isObject(caseRecord)) {
    for (const event of Array.isArray(caseRecord.stageEvents) ? caseRecord.stageEvents : []) {
      if (isObject(event) && Object.prototype.hasOwnProperty.call(FIVE_STAGE_EVENTS, event.stage)) furthest = Math.max(furthest, FIVE_STAGE_EVENTS[event.stage]);
    }
    if (caseRecord.status === 'in_progress') furthest = Math.max(furthest, 3);
    if (caseRecord.status === 'completed') furthest = 4;
  }
  return FIVE_STAGE_KEYS[furthest];
}

// Sets trackingFlow / trackingStage on the outgoing request.
function addTracking(out, request, caseRecord, options) {
  const flow = trackingFlowOf(request, caseRecord, options);
  if (flow === undefined) return;
  out.trackingFlow = flow;
  if (flow === TRACKING_FLOW_FIVE_STAGE) out.trackingStage = fiveStageOf(request, options && options.newRequest ? null : caseRecord);
}

// Commercial Airlines and Ground Ambulance: has the patient accepted the quotation that is still current? A yes/no for the app's tracking, and nothing else about any
// quotation (no id, version, amount, status or file). It says nothing about the service having started or been paid. Absent for every other service, and
// when the Case's quotations were not loaded (say nothing rather than guess).
function addQuotationAccepted(out, request, caseRecord) {
  if ((!isCommercialAirKey(request.serviceKey) && !isGroundKey(request.serviceKey)) || caseRecord === undefined) return;
  if (isObject(caseRecord) && !Array.isArray(caseRecord.quotations)) return;
  out.quotationAccepted = isObject(caseRecord) && caseRecord.quotations.some((q) => isObject(q) && q.status === 'accepted' && q.supersededAt == null);
}

function isoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function latestIso(values) {
  let bestMs = -Infinity;
  let bestIso = null;
  for (const value of values) {
    const iso = isoOrNull(value);
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (ms >= bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

// Human Mortal Remains only: patient-safe tracking milestones derived from authoritative quotation & completed payment records
// (never from payment initiation / pending rows, and never fabricating medical review approval). Absent for every other service,
// and when the Case's quotations or invoices were not loaded (say nothing rather than guess).
function addHmrTracking(out, request, caseRecord) {
  if (!isMortalRequestKey(request.serviceKey) || caseRecord === undefined) return;
  const medicalReviewCleared = request.reviewStatus === 'approved';
  if (caseRecord === null) {
    out.hmrTracking = {
      medicalReviewCleared,
      quotationAccepted: false,
      quotationAcceptedAt: null,
      paymentConfirmed: false,
      paymentConfirmedAt: null,
    };
    return;
  }
  if (!isObject(caseRecord) || !Array.isArray(caseRecord.quotations) || !Array.isArray(caseRecord.invoices)) return;

  const acceptedQuotation = caseRecord.quotations.find((q) => isObject(q) && q.status === 'accepted' && q.supersededAt == null) || null;
  const quotationAccepted = Boolean(acceptedQuotation);
  const quotationAcceptedAt = acceptedQuotation ? isoOrNull(acceptedQuotation.decidedAt) : null;

  const hasRefundRow = (list) => Array.isArray(list) && list.some((p) => isObject(p) && p.kind === 'refund' && p.status !== 'failed');
  const unresolvedRefund = caseRecord.hasUnresolvedRefund === true
    || hasRefundRow(caseRecord.payments)
    || (Array.isArray(caseRecord.auditLogs) && caseRecord.auditLogs.some((a) => isObject(a) && a.action === 'payment.reconciliation_required' && isObject(a.afterData) && a.afterData.refundInconsistency === true))
    || caseRecord.invoices.some((inv) => isObject(inv) && hasRefundRow(inv.payments));

  const eligibleInvoices = caseRecord.invoices.filter((inv) => {
    if (!isObject(inv) || inv.source !== 'quotation' || inv.status !== 'issued') return false;
    if (isObject(inv.quotation)) return inv.quotation.status === 'accepted' && inv.quotation.supersededAt == null;
    return Boolean(acceptedQuotation && inv.quotationId != null && inv.quotationId === acceptedQuotation.id);
  });

  let paymentConfirmed = false;
  let paymentConfirmedAt = null;
  if (!unresolvedRefund && eligibleInvoices.length > 0) {
    const paymentDates = [];
    let allSettled = true;
    for (const inv of eligibleInvoices) {
      const payments = Array.isArray(inv.payments) ? inv.payments : [];
      const completed = payments.filter((p) => isObject(p) && p.kind === 'payment' && p.status === 'completed');
      const due = toThousandths(inv.amount);
      const paid = completed.reduce((sum, p) => sum + (toThousandths(p.amount) ?? 0n), 0n);
      if (due === null || due <= 0n || completed.length === 0 || paid < due) {
        allSettled = false;
        break;
      }
      for (const p of completed) paymentDates.push(p.transactedAt);
    }
    if (allSettled) {
      paymentConfirmed = true;
      paymentConfirmedAt = latestIso(paymentDates);
    }
  }

  out.hmrTracking = {
    medicalReviewCleared,
    quotationAccepted,
    quotationAcceptedAt,
    paymentConfirmed,
    paymentConfirmedAt,
  };
}

// Home Healthcare only: the furthest of the four tracking stages the request has reached, so a later stage always includes the earlier ones.
// "Completed" / "In Progress" come from the Case or request status or a recorded stage event (hhc-stage-sync.js records Activate and Case Completed);
// "Quote approved" from the accepted current quotation or the recorded Quoted event. A cancelled request keeps what it had reached. Absent when the Case was not loaded.
function addHomecareTracking(out, request, caseRecord) {
  if (request.serviceKey !== 'homecare' || caseRecord === undefined) return;
  const record = isObject(caseRecord) ? caseRecord : {};
  const events = Array.isArray(record.stageEvents) ? record.stageEvents : [];
  const reached = (stage) => events.some((event) => isObject(event) && event.stage === stage);
  const accepted = (Array.isArray(record.quotations) ? record.quotations : []).find((q) => isObject(q) && q.status === 'accepted' && q.supersededAt == null);
  const statusIs = (status) => request.status === status || record.status === status;

  let stage = 'request_received';
  if (statusIs('completed') || reached('completed')) stage = 'completed';
  else if (statusIs('in_progress') || reached('in_progress')) stage = 'in_progress';
  else if (accepted || reached('payment')) stage = 'quote_approved';
  out.homecareTracking = { stage, quotationAcceptedAt: accepted ? isoOrNull(accepted.decidedAt) : null };
}

// Marine Medical Safety only: the furthest of the four tracking milestones the request has reached (Request received, Quote approved, In Progress, Completed).
// Internal Bitrix stage IDs and operational stages (Confirmed, Invoice, Junk, Deal lost, Duplicate) are never exposed or treated as completed.
function addMarineTracking(out, request, caseRecord) {
  if (request.serviceKey !== MARINE_SERVICE_KEY || caseRecord === undefined) return;
  const record = isObject(caseRecord) ? caseRecord : {};
  const events = Array.isArray(record.stageEvents) ? record.stageEvents : [];
  const reached = (stage) => events.some((event) => isObject(event) && event.stage === stage);
  const accepted = (Array.isArray(record.quotations) ? record.quotations : []).find((q) => isObject(q) && q.status === 'accepted' && q.supersededAt == null);
  const statusIs = (status) => request.status === status || record.status === status;

  let stage = 'request_received';
  if (statusIs('completed') || reached('completed')) stage = 'completed';
  else if (statusIs('in_progress') || reached('in_progress')) stage = 'in_progress';
  else if (accepted || reached('payment')) stage = 'quote_approved';
  out.marineTracking = { stage, quotationAcceptedAt: accepted ? isoOrNull(accepted.decidedAt) : null };
}

// The fields of the request itself the app's list, details, tracking and request-tracking screens read.
const REQUEST_FIELDS = [
  'id', 'referenceNumber', 'status', 'serviceType', 'serviceKey',
  'patientName', 'patientAge', 'patientGender', 'patientLocation', 'patientContact',
  'origin', 'destination', 'country', 'preferredDate', 'careLevel', 'description',
  'deceasedRelation', 'placeOfDeath', 'dateOfDeath', 'transferScope', 'transportMode', 'careRequirement', 'caretakerTypes', 'specialty', 'otherSpecialty', 'relationship', 'consultationType',
  'companyName', 'employeeCount', 'selectedProgrammes',
  'mobility', 'equipOxygen', 'equipCardiacMonitor', 'equipVentilator', 'urgency',
  'travelType', 'criticalLevel', 'oxygenRequired', 'oxygenFlowLpm',
  'originCityName', 'originCountryCode', 'destinationCityName', 'destinationCountryCode',
  'reviewStatus', 'documentsRequestReason', 'submittedAt', 'reviewedAt', 'createdAt', 'updatedAt',
];
// What an Admin has asked the patient for after approval (the service already selects only these).
const DOCUMENT_REQUEST_FIELDS = ['id', 'description', 'reason', 'createdAt'];
const CASE_FIELDS = ['id', 'referenceNumber', 'status', 'urgency', 'createdAt', 'updatedAt'];
// The note is written by staff and shown to the patient on Tracking and in the PDF timeline.
const STAGE_EVENT_FIELDS = ['id', 'stage', 'note', 'occurredAt'];
const CASE_DOCUMENT_FIELDS = ['id', 'type', 'name', 'fileSizeBytes', 'uploadedAt', 'clientUploadId'];
const REQUEST_DOCUMENT_FIELDS = [
  'id', 'originalName', 'sizeBytes', 'uploadedAt', 'replacesId', 'supersededAt', 'scanStatus', 'reviewStatus', 'rejectionReason', 'clientUploadId',
];

const isObject = (value) => value !== null && typeof value === 'object';

// The listed fields of `source` that it has, nothing else (a field it does not have stays absent).
function pick(source, fields) {
  const out = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(source, field)) out[field] = source[field];
  }
  return out;
}

const pickEach = (list, fields) => (Array.isArray(list) ? list.map((item) => pick(item, fields)) : list);

function toPatientCase(caseRecord) {
  if (!isObject(caseRecord)) return caseRecord; // null: no Case yet
  const out = pick(caseRecord, CASE_FIELDS);
  if ('stageEvents' in caseRecord) out.stageEvents = pickEach(caseRecord.stageEvents, STAGE_EVENT_FIELDS);
  if ('documents' in caseRecord) out.documents = pickEach(caseRecord.documents, CASE_DOCUMENT_FIELDS);
  if ('documentRequests' in caseRecord) out.documentRequests = pickEach(caseRecord.documentRequests, DOCUMENT_REQUEST_FIELDS);
  return out;
}

// One request as the patient's phone gets it.
const MVT_MILESTONE_KEYS = Object.freeze(['enquiry', 'quotation', 'in_progress', 'confirm', 'completed']);
const MVT_REASON_TO_MILESTONE = Object.freeze(
  Object.fromEntries(Object.entries(MVT_STAGES).map(([stageId, entry]) => [`bitrix:${stageId}`, entry.milestone])),
);

// Medical Value Travel: patient-facing 5-stage tracking (Enquiry, Quotation, In Progress, Confirm, Case Completed).
// Internal operational stages are never exposed.
function addMvtTracking(out, request, caseRecord) {
  if (!request || request.serviceKey !== MVT_SERVICE_KEY || caseRecord === undefined) return;
  if (!isObject(caseRecord)) {
    out.mvtTracking = { currentStage: 'enquiry', quotationAccepted: false };
    return;
  }
  const events = Array.isArray(caseRecord.stageEvents) ? caseRecord.stageEvents : [];
  let furthest = 0;
  for (const ev of events) {
    if (!isObject(ev)) continue;
    const milestone = MVT_REASON_TO_MILESTONE[ev.reasonCode];
    const idx = milestone ? MVT_MILESTONE_KEYS.indexOf(milestone) : -1;
    if (idx > furthest) furthest = idx;
  }
  if (caseRecord.status === 'scheduled') furthest = Math.max(furthest, 1);
  if (caseRecord.status === 'in_progress') furthest = Math.max(furthest, 2);
  if (caseRecord.status === 'completed') furthest = 4;
  const quotations = Array.isArray(caseRecord.quotations) ? caseRecord.quotations : [];
  const quotationAccepted = quotations.some((q) => isObject(q) && q.status === 'accepted' && q.supersededAt == null);
  out.mvtTracking = {
    currentStage: MVT_MILESTONE_KEYS[furthest],
    quotationAccepted,
    stages: MVT_MILESTONE_KEYS,
  };
}

const TELE_MILESTONE_KEYS = Object.freeze(['request_received', 'medical_review_cleared', 'quote_approved', 'in_progress', 'completed']);

// Teleconsultation: patient-facing 5-stage tracking.
// Medical review cleared comes ONLY from internal medical_review_cleared CaseStageEvent.
// Quote approved comes ONLY from an accepted CaseQuotation (never Bitrix Quoted).
// In Progress / Completed come ONLY from Activate (in_progress) / Case Completed (completed).
// Invoice, Deal lost, and Junk are never exposed.
function addTeleTracking(out, request, caseRecord) {
  if (!request || request.serviceKey !== TELE_SERVICE_KEY || caseRecord === undefined) return;
  if (!isObject(caseRecord)) {
    out.teleTracking = {
      currentStage: 'request_received',
      medicalReviewCleared: false,
      medicalReviewClearedAt: null,
      quotationAccepted: false,
      quotationAcceptedAt: null,
      inProgress: false,
      completed: false,
      stages: TELE_MILESTONE_KEYS,
    };
    return;
  }
  const events = Array.isArray(caseRecord.stageEvents) ? caseRecord.stageEvents : [];
  const medEvent = events.find((e) => isObject(e) && e.stage === 'medical_review_cleared') || null;
  const medicalReviewCleared = Boolean(medEvent);
  const medicalReviewClearedAt = medEvent ? isoOrNull(medEvent.occurredAt) : null;

  const quotations = Array.isArray(caseRecord.quotations) ? caseRecord.quotations : [];
  const acceptedQ = quotations.find((q) => isObject(q) && q.status === 'accepted' && q.supersededAt == null) || null;
  const quotationAccepted = Boolean(acceptedQ);
  const quotationAcceptedAt = acceptedQ ? isoOrNull(acceptedQ.decidedAt) : null;

  const inProgress = caseRecord.status === 'in_progress' || request.status === 'in_progress' || events.some((e) => isObject(e) && e.stage === 'in_progress');
  const completed = caseRecord.status === 'completed' || request.status === 'completed' || events.some((e) => isObject(e) && e.stage === 'completed');

  let currentStage = 'request_received';
  if (completed) currentStage = 'completed';
  else if (inProgress) currentStage = 'in_progress';
  else if (quotationAccepted) currentStage = 'quote_approved';
  else if (medicalReviewCleared) currentStage = 'medical_review_cleared';

  out.teleTracking = {
    currentStage,
    medicalReviewCleared,
    medicalReviewClearedAt,
    quotationAccepted,
    quotationAcceptedAt,
    inProgress,
    completed,
    stages: TELE_MILESTONE_KEYS,
  };
}

function toPatientRequest(request, options = {}) {
  if (!isObject(request)) return request;
  const out = pick(request, REQUEST_FIELDS);
  // Critical Level goes out as a list (a value stored before the multi-select is a list of one).
  if ('criticalLevel' in out) out.criticalLevel = out.criticalLevel == null ? null : criticalLevelList(out.criticalLevel);
  // Commercial Air oxygen flow rate: present only when one was saved, so every other service (Private Charter
  // included) returns exactly the fields it always did.
  if (request.equipOxygenLpm != null) out.equipOxygenLpm = request.equipOxygenLpm;
  // Relationship to Patient: present only when one was saved (the five services that ask for it), so every other service and every older request keeps its exact fields.
  if (request.patientRelationship != null) out.patientRelationship = request.patientRelationship;
  // Destination Country: present only when one was saved (Ground, Medical Value Travel, Marine), so every other service and every older request keeps its exact fields.
  if (request.destinationCountry != null) out.destinationCountry = request.destinationCountry;
  if ('case' in request) out.case = toPatientCase(request.case);
  addTracking(out, request, 'case' in request ? request.case : undefined, options);
  addQuotationAccepted(out, request, 'case' in request ? request.case : undefined);
  addHmrTracking(out, request, 'case' in request ? request.case : undefined);
  addHomecareTracking(out, request, 'case' in request ? request.case : undefined);
  addMarineTracking(out, request, 'case' in request ? request.case : undefined);
  addMvtTracking(out, request, 'case' in request ? request.case : undefined);
  addTeleTracking(out, request, 'case' in request ? request.case : undefined);
  if ('requestDocuments' in request) {
    out.requestDocuments = pickEach(request.requestDocuments, REQUEST_DOCUMENT_FIELDS);
    // Phase 5: this server remembers the app's upload ids, so a document list WITHOUT an id for a file the app sent really means the server does not have it. An older server
    // never sends this, and the app then treats the answer as incomplete (it never assumes an upload is missing).
    out.clientUploadIdSupported = true;
  }
  return out;
}

// A row of the request list: the request itself, plus how it is tracked. The list query loads only what that needs (the Case's status, its stage
// names, its Deal link's profile and whether a quotation was accepted); that Case is NOT sent, so a list row keeps the shape it always had, with
// trackingFlow / trackingStage (Private Charter) or quotationAccepted (Commercial Airlines) added.
function toPatientListRequest(request) {
  if (!isObject(request)) return request;
  const { case: caseRecord, ...rest } = request;
  const out = toPatientRequest(rest); // no Case key: nothing about the Case is sent and no tracking is decided here
  addTracking(out, request, 'case' in request ? caseRecord : undefined, {});
  addQuotationAccepted(out, request, 'case' in request ? caseRecord : undefined);
  addHmrTracking(out, request, 'case' in request ? caseRecord : undefined);
  addHomecareTracking(out, request, 'case' in request ? caseRecord : undefined);
  addMarineTracking(out, request, 'case' in request ? caseRecord : undefined);
  addMvtTracking(out, request, 'case' in request ? caseRecord : undefined);
  addTeleTracking(out, request, 'case' in request ? caseRecord : undefined);
  return out;
}

const toPatientRequests = (requests) => (Array.isArray(requests) ? requests.map(toPatientListRequest) : requests);

module.exports = {
  toPatientRequest, toPatientRequests, toPatientListRequest, toPatientCase,
  TRACKING_FLOW_FIVE_STAGE, TRACKING_FLOW_ENV, FIVE_STAGE_KEYS, REQUEST_FIELDS, CASE_FIELDS, STAGE_EVENT_FIELDS, CASE_DOCUMENT_FIELDS, REQUEST_DOCUMENT_FIELDS,
};
