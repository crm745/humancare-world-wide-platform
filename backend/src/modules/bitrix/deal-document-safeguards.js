// Ownership and eligibility rules for sharing a HumanCare document with a Bitrix24 Deal. Every COMMERCIAL operation that touches a Deal's files (attach,
// reconcile an uncertain upload, remove) passes these first; a Deal ID alone is never enough. Private Charter sharing keeps its own earlier rules and does
// not call them (deal-document.service.js, deal-document-worker.service.js); their Private Charter branches describe what would fit, and are not enforced there.
// Pure: no database, no network, no writes.
//
// WHOSE FILE. A share has exactly one source (the database enforces it):
//   Private Charter       a request document (request_documents) of THIS request, uploaded by the request's own patient
//   Commercial            a Case document (documents) of THIS Case, a "Medical Report", uploaded by the request's own patient
//   Home Healthcare       the same, on an auto-approved request whose verified Category 22 Deal is linked
// An uploader that is not recorded (NULL) is NOT verified and nothing is shared; clientUploadId is never used as proof of who uploaded a file.
//
// WHICH DEAL. The Deal read from Bitrix24 must have the linked ID, the link's pipeline category, the exact Case reference, and a "Required Service"
// value that fits:
//   Commercial       its own travel type's option (Stretcher 2848, Wheelchair 2850), never the other one's or Private Charter's
//   Private Charter  2844, or nothing: the actual-pipeline (Category 0) Private Charter mapper does not write this field. Any other value is refused, also
//                    next to 2844. "Nothing" is accepted only because the ownership checks and the Deal ID, category and Case reference checks must pass too.
//
// Corporate Cases have no service request, so nothing here ever allows them.
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { isCommercialDealKey, isMortalDealKey, isCaseDocumentDealKey, isHomecareDealKey, isGroundDealKey, isMvtSpaKey, isMarineDealKey, mortalRequiredServiceOption } = require('./bitrix-config');
const { FIELD, REQUIRED_SERVICE_PRIVATE_CHARTER } = require('./bitrix-deal');
const { REQUIRED_SERVICE_OPTION } = require('./bitrix-deal-commercial');
const { TEST_PROFILE, PROFILE_ACTUAL, PROFILE_HMR, PROFILE_HHC, PROFILE_GA, PROFILE_MVT, PROFILE_MARINE, MARINE_FIELD, MARINE_OPTIONS, profileForCategory } = require('./bitrix-profiles');
const { dealProblem } = require('./bitrix-profile-runtime');
const { REQUIRED_SERVICE_HHC, homecareDealEligibilityProblem } = require('./hhc-deal');
const { GA_REQUIRED_SERVICE_OPTION, groundDealEligibilityProblem } = require('./ga-deal');
const { mvtSpaEligibilityProblem } = require('./mvt-spa');
const { marineDealEligibilityProblem } = require('./marine-deal');
const { commercialDealEligibilityProblem } = require('./deal-outbox.store');
const { e2eDealProblem } = require('./commercial-e2e-identity');
const { mortalDealEligibilityProblem } = require('./hmr-deal');

const MEDICAL_REPORT_TYPE = 'Medical Report';
// Human Mortal Remains: every uploaded file is stored as this neutral type (requests.controller.js MORTAL_DOCUMENT_TYPE); it is the only one HMR may share.
const SUPPORTING_DOCUMENT_TYPE = 'Supporting Document';
// The one Case-document type a service may share (Commercial and HHC: a Medical Report; HMR: a Supporting Document), or null for a service with no Case-document sharing.
const shareableDocumentType = (serviceKey) => (isMortalDealKey(serviceKey) ? SUPPORTING_DOCUMENT_TYPE : isCommercialDealKey(serviceKey) || isHomecareDealKey(serviceKey) || isGroundDealKey(serviceKey) || isMvtSpaKey(serviceKey) || isMarineDealKey(serviceKey) ? MEDICAL_REPORT_TYPE : null);

// The one source of a share: { kind: 'request' | 'case', document } or null when the share names none or both.
function shareSourceOf(share) {
  const fromRequest = share.requestDocumentId != null;
  const fromCase = share.sourceCaseDocumentId != null;
  if (fromRequest === fromCase) return null;
  return fromRequest ? { kind: 'request', document: share.requestDocument || null } : { kind: 'case', document: share.sourceCaseDocument || null };
}

// null when the document, patient, request, Case and Deal link all belong together, otherwise a short code. Needed for EVERY operation, removal included.
function documentOwnershipProblem({ caseRecord, link, kind, document }) {
  const request = caseRecord && caseRecord.serviceRequest;
  if (!caseRecord || !request) return 'case_or_request_missing';
  if (caseRecord.serviceRequestId == null || caseRecord.serviceRequestId !== request.id) return 'case_request_mismatch';
  if (!link || link.caseId !== caseRecord.id) return 'deal_link_mismatch';
  const commercial = isCaseDocumentDealKey(request.serviceKey); // Commercial and HMR share Case documents
  if (!commercial && request.serviceKey !== PRIVATE_CHARTER_KEY) return 'service_not_supported';
  if (!document) return 'document_missing';
  if (kind !== (commercial ? 'case' : 'request')) return 'document_source_mismatch';
  if (commercial) {
    if (document.caseId !== caseRecord.id) return 'document_case_mismatch';
    if (document.type !== shareableDocumentType(request.serviceKey)) return 'document_type_not_allowed';
    if (caseRecord.referenceNumber !== request.referenceNumber) return 'case_reference_mismatch';
  } else if (document.serviceRequestId !== request.id) return 'document_request_mismatch';
  if (document.uploadedByUserId == null) return 'provenance_unverified';
  if (request.userId == null || document.uploadedByUserId !== request.userId) return 'patient_mismatch';
  return null;
}

// The pipeline a Deal link belongs to: its category and entityType decide; a link with no category is a legacy test-pipeline link (never the actual one).
const linkPipeline = (link) => (link.categoryId == null ? TEST_PROFILE : profileForCategory(link.categoryId, link.entityType));

// What only SHARING needs on top of ownership (removing a file never depends on these). null or a short code.
function shareEligibilityProblem({ caseRecord, link, document }) {
  const request = caseRecord.serviceRequest;
  if (isMortalDealKey(request.serviceKey)) {
    // HMR: its own rule (no review status, no Commercial test-record or identity rule), on its own Category 16 profile only.
    const mortalProblem = mortalDealEligibilityProblem(caseRecord, request);
    if (mortalProblem) return mortalProblem;
    const hmr = linkPipeline(link);
    if (!hmr || hmr.name !== PROFILE_HMR || link.profile !== PROFILE_HMR) return 'deal_link_not_hmr';
    return document.scanStatus !== 'clean' || !document.sha256 ? 'document_not_clean' : null;
  }
  if (isHomecareDealKey(request.serviceKey)) {
    // HHC: approved, open, not a Lead or synthetic record, and a Category 22 Deal that was read back and verified ("synced" with its ID recorded).
    const homecareProblem = homecareDealEligibilityProblem(caseRecord, request);
    if (homecareProblem) return homecareProblem;
    const hhc = linkPipeline(link);
    if (!hhc || hhc.name !== PROFILE_HHC || link.profile !== PROFILE_HHC) return 'deal_link_not_hhc';
    if (!link.bitrixDealId || link.syncStatus !== 'synced') return 'deal_not_verified';
    return document.scanStatus !== 'clean' || !document.sha256 ? 'document_not_clean' : null;
  }
  if (isGroundDealKey(request.serviceKey)) {
    const gaProblem = groundDealEligibilityProblem(caseRecord, request);
    if (gaProblem) return gaProblem;
    const ga = linkPipeline(link);
    if (!ga || ga.name !== PROFILE_GA || link.profile !== PROFILE_GA) return 'deal_link_not_ga';
    if (!link.bitrixDealId || link.syncStatus !== 'synced') return 'deal_not_verified';
    return document.scanStatus !== 'clean' || !document.sha256 ? 'document_not_clean' : null;
  }
  if (isMvtSpaKey(request.serviceKey)) {
    const mvtProblem = mvtSpaEligibilityProblem(caseRecord, request);
    if (mvtProblem) return mvtProblem;
    const mvt = linkPipeline(link);
    if (!mvt || mvt.name !== PROFILE_MVT || link.profile !== PROFILE_MVT) return 'deal_link_not_mvt';
    if (!link.bitrixDealId || link.syncStatus !== 'synced') return 'deal_not_verified';
    return document.scanStatus !== 'clean' || !document.sha256 ? 'document_not_clean' : null;
  }
  if (isMarineDealKey(request.serviceKey)) {
    const marineProblem = marineDealEligibilityProblem(caseRecord, request);
    if (marineProblem) return marineProblem;
    const marine = linkPipeline(link);
    if (!marine || marine.name !== PROFILE_MARINE || link.profile !== PROFILE_MARINE) return 'deal_link_not_marine';
    if (!link.bitrixDealId || link.syncStatus !== 'synced') return 'deal_not_verified';
    return document.scanStatus !== 'clean' || !document.sha256 ? 'document_not_clean' : null;
  }
  if (!isCommercialDealKey(request.serviceKey)) return request.bitrixLeadId != null ? 'request_has_lead' : null;
  const problem = commercialDealEligibilityProblem(caseRecord, request); // closed Case or request, test record excluded from Bitrix, Lead
  if (problem) return problem;
  const pipeline = linkPipeline(link);
  if (!pipeline || pipeline.name !== PROFILE_ACTUAL || link.profile !== PROFILE_ACTUAL) return 'deal_link_not_actual';
  if (document.scanStatus !== 'clean' || !document.sha256) return 'document_not_clean';
  return null;
}

const serviceValues = (deal) => [].concat(deal[FIELD.REQUIRED_SERVICE] ?? []).filter((value) => value !== false && value !== '').map(String);

// null when `deal` (as crm.deal.get returns it) is this Case's own Deal for this service, otherwise a short code.
function dealVerificationProblem({ caseRecord, link, deal, env = process.env }) {
  const { serviceKey } = caseRecord.serviceRequest;
  const commercial = isCommercialDealKey(serviceKey);
  const pipeline = linkPipeline(link);
  if (!pipeline) return 'category_unknown';
  if (commercial && pipeline.name !== PROFILE_ACTUAL) return 'category_mismatch';
  if (isMortalDealKey(serviceKey) && pipeline.name !== PROFILE_HMR) return 'category_mismatch'; // an HMR Deal is in Category 16 and nowhere else
  if (!isMortalDealKey(serviceKey) && pipeline.name === PROFILE_HMR) return 'category_mismatch'; // and no other service's Deal may be in it
  if (isHomecareDealKey(serviceKey) !== (pipeline.name === PROFILE_HHC)) return 'category_mismatch'; // HHC and Category 22 belong only to each other
  if (isGroundDealKey(serviceKey) !== (pipeline.name === PROFILE_GA)) return 'category_mismatch'; // GA and Category 18 belong only to each other
  if (isMvtSpaKey(serviceKey) !== (pipeline.name === PROFILE_MVT)) return 'category_mismatch'; // MVT and SPA 1042 Category 14 belong only to each other
  if (isMarineDealKey(serviceKey) !== (pipeline.name === PROFILE_MARINE)) return 'category_mismatch'; // Marine and Deal Category 42 belong only to each other
  if (link.profile != null && link.profile !== pipeline.name) return 'link_profile_mismatch';
  if (isMvtSpaKey(serviceKey)) {
    if (link.entityType !== 'spa' || (link.entityTypeId != null && Number(link.entityTypeId) !== pipeline.entityTypeId)) return 'entity_type_mismatch';
    if (!deal || String(deal.id) !== String(link.bitrixDealId)) return 'deal_id_mismatch';
    if (deal.entityTypeId != null && Number(deal.entityTypeId) !== pipeline.entityTypeId) return 'entity_type_mismatch';
    if (deal.categoryId == null || String(deal.categoryId) !== String(pipeline.categoryId)) return 'category_mismatch';
    return null;
  }
  const problem = dealProblem(pipeline, deal, link.bitrixDealId, caseRecord.referenceNumber); // Deal ID, category, exact Case reference
  if (problem) return problem;
  // A guarded Commercial E2E record also needs the exact run identity on the Deal (commercial-e2e-identity.js).
  return serviceValueProblem(serviceKey, deal, env)
    || e2eDealProblem({ request: caseRecord.serviceRequest, reference: caseRecord.referenceNumber, dealId: link.bitrixDealId, deal, env });
}

// Does the Deal's "Required Service" fit this service (and travel type)? null or a short code.
function serviceValueProblem(serviceKey, deal, env = process.env) {
  const commercial = isCommercialDealKey(serviceKey);
  const values = serviceValues(deal);
  if (isMortalDealKey(serviceKey)) {
    // HMR: exactly its own verified option, and nothing else.
    const option = mortalRequiredServiceOption(env);
    if (option === null) return 'required_service_unverified';
    return values.length === 1 && values[0] === String(option) ? null : 'service_value_mismatch';
  }
  if (isHomecareDealKey(serviceKey)) {
    // HHC Category 22: exactly its verified Required Service option.
    return values.length === 1 && values[0] === String(REQUIRED_SERVICE_HHC)
      ? null
      : 'service_value_mismatch';
  }
  if (isGroundDealKey(serviceKey)) {
    return values.length === 1 && values[0] === String(GA_REQUIRED_SERVICE_OPTION)
      ? null
      : 'service_value_mismatch';
  }
  if (isMarineDealKey(serviceKey)) {
    const rawCode = deal && deal[MARINE_FIELD.SERVICE_CODE];
    const codes = rawCode == null || rawCode === '' ? [] : (Array.isArray(rawCode) ? rawCode : [rawCode]).map((v) => String(v).trim()).filter(Boolean);
    return codes.length === 1 && codes[0] === String(MARINE_OPTIONS.SERVICE_CODE.mms)
      ? null
      : 'service_code_mismatch';
  }
  const commercialValues = Object.values(REQUIRED_SERVICE_OPTION).map(String);
  const privateCharter = String(REQUIRED_SERVICE_PRIVATE_CHARTER);
  if (commercial) {
    const expected = String(REQUIRED_SERVICE_OPTION[serviceKey]);
    if (values.some((value) => value !== expected && commercialValues.includes(value))) return 'travel_type_mismatch';
    return values.includes(expected) && !values.includes(privateCharter) ? null : 'service_value_mismatch';
  }
  return values.every((value) => value === privateCharter) ? null : 'service_value_mismatch';
}

module.exports = { shareSourceOf, documentOwnershipProblem, shareEligibilityProblem, dealVerificationProblem, serviceValueProblem, linkPipeline, MEDICAL_REPORT_TYPE, SUPPORTING_DOCUMENT_TYPE, shareableDocumentType };
