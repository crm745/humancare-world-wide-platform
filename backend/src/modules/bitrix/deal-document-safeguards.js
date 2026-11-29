// Ownership and eligibility rules for sharing a HumanCare document with a Bitrix24 Deal. Every COMMERCIAL operation that touches a Deal's files (attach,
// reconcile an uncertain upload, remove) passes these first; a Deal ID alone is never enough. Private Charter sharing keeps its own earlier rules and does
// not call them (deal-document.service.js, deal-document-worker.service.js); their Private Charter branches describe what would fit, and are not enforced there.
// Pure: no database, no network, no writes.
//
// WHOSE FILE. A share has exactly one source (the database enforces it):
//   Private Charter       a request document (request_documents) of THIS request, uploaded by the request's own patient
//   Commercial            a Case document (documents) of THIS Case, a "Medical Report", uploaded by the request's own patient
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
const { isCommercialDealKey } = require('./bitrix-config');
const { FIELD, REQUIRED_SERVICE_PRIVATE_CHARTER } = require('./bitrix-deal');
const { REQUIRED_SERVICE_OPTION } = require('./bitrix-deal-commercial');
const { TEST_PROFILE, PROFILE_ACTUAL, profileForCategory } = require('./bitrix-profiles');
const { dealProblem } = require('./bitrix-profile-runtime');
const { commercialDealEligibilityProblem } = require('./deal-outbox.store');
const { e2eDealProblem } = require('./commercial-e2e-identity');

const MEDICAL_REPORT_TYPE = 'Medical Report';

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
  const commercial = isCommercialDealKey(request.serviceKey);
  if (!commercial && request.serviceKey !== PRIVATE_CHARTER_KEY) return 'service_not_supported';
  if (!document) return 'document_missing';
  if (kind !== (commercial ? 'case' : 'request')) return 'document_source_mismatch';
  if (commercial) {
    if (document.caseId !== caseRecord.id) return 'document_case_mismatch';
    if (document.type !== MEDICAL_REPORT_TYPE) return 'document_type_not_allowed';
    if (caseRecord.referenceNumber !== request.referenceNumber) return 'case_reference_mismatch';
  } else if (document.serviceRequestId !== request.id) return 'document_request_mismatch';
  if (document.uploadedByUserId == null) return 'provenance_unverified';
  if (request.userId == null || document.uploadedByUserId !== request.userId) return 'patient_mismatch';
  return null;
}

// The pipeline a Deal link belongs to: its category decides; a link with no category is a legacy test-pipeline link (never the actual one).
const linkPipeline = (link) => (link.categoryId == null ? TEST_PROFILE : profileForCategory(link.categoryId));

// What only SHARING needs on top of ownership (removing a file never depends on these). null or a short code.
function shareEligibilityProblem({ caseRecord, link, document }) {
  const request = caseRecord.serviceRequest;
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
  if (link.profile != null && link.profile !== pipeline.name) return 'link_profile_mismatch';
  const problem = dealProblem(pipeline, deal, link.bitrixDealId, caseRecord.referenceNumber); // Deal ID, category, exact Case reference
  if (problem) return problem;
  // A guarded Commercial E2E record also needs the exact run identity on the Deal (commercial-e2e-identity.js).
  return serviceValueProblem(serviceKey, deal)
    || e2eDealProblem({ request: caseRecord.serviceRequest, reference: caseRecord.referenceNumber, dealId: link.bitrixDealId, deal, env });
}

// Does the Deal's "Required Service" fit this service (and travel type)? null or a short code.
function serviceValueProblem(serviceKey, deal) {
  const commercial = isCommercialDealKey(serviceKey);
  const values = serviceValues(deal);
  const commercialValues = Object.values(REQUIRED_SERVICE_OPTION).map(String);
  const privateCharter = String(REQUIRED_SERVICE_PRIVATE_CHARTER);
  if (commercial) {
    const expected = String(REQUIRED_SERVICE_OPTION[serviceKey]);
    if (values.some((value) => value !== expected && commercialValues.includes(value))) return 'travel_type_mismatch';
    return values.includes(expected) && !values.includes(privateCharter) ? null : 'service_value_mismatch';
  }
  return values.every((value) => value === privateCharter) ? null : 'service_value_mismatch';
}

module.exports = { shareSourceOf, documentOwnershipProblem, shareEligibilityProblem, dealVerificationProblem, serviceValueProblem, linkPipeline, MEDICAL_REPORT_TYPE };
