// Teleconsultation (Bitrix24 SPA Entity Type 1066, Category 42): field mapping and eligibility rules.
// Pure: no network, no database.
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { DealMappingError } = require('./bitrix-deal');
const { TELE_PROFILE, TELE_FIELD, TELE_OPTIONS } = require('./bitrix-profiles');
const { isTeleSpaKey } = require('./bitrix-config');

const CLOSED_STATUSES = Object.freeze(['completed', 'cancelled']);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

function phoneE164(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const phone = parsePhoneNumberFromString(value.trim());
  return phone && phone.isValid() ? phone.format('E.164') : undefined;
}

function optionalDate(value) {
  if (value == null || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

function option(map, value) {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
  return key && own(map, key) ? map[key] : undefined;
}

function parseMedicalNotes(request) {
  const explicitIssue = text(request.presentMedicalIssue);
  const explicitAllergy = text(request.allergyDetails);
  if (explicitIssue !== undefined || explicitAllergy !== undefined) {
    return { issue: explicitIssue, allergy: explicitAllergy };
  }
  const desc = typeof request.description === 'string' ? request.description.replace(/\r\n?/g, '\n').trim() : '';
  if (!desc) return { issue: undefined, allergy: undefined };

  const issueHeader = 'Present medical issue:\n';
  const allergyHeader = 'Allergic issue:\n';
  const hasIssue = desc.startsWith(issueHeader);
  const allergyIdx = desc.indexOf(`\n\n${allergyHeader}`);
  if (hasIssue && allergyIdx !== -1) {
    return {
      issue: text(desc.slice(issueHeader.length, allergyIdx)),
      allergy: text(desc.slice(allergyIdx + 2 + allergyHeader.length)),
    };
  }
  if (hasIssue) {
    return { issue: text(desc.slice(issueHeader.length)), allergy: undefined };
  }
  if (desc.startsWith(allergyHeader)) {
    return { issue: undefined, allergy: text(desc.slice(allergyHeader.length)) };
  }
  return { issue: text(desc), allergy: undefined };
}

// Maps a Teleconsultation Case + ServiceRequest to Bitrix24 SPA 1066 (Category 42) fields.
// Omits Consultation Scope and Preferred Visit Date for online consultations.
function buildTeleSpaFields(caseRecord, request) {
  if (!caseRecord || !request) throw new DealMappingError('missing_input', 'A Case and its request are required.');
  if (!isTeleSpaKey(request.serviceKey)) throw new DealMappingError('service_not_mapped', 'Only Teleconsultation requests are mapped here.');
  const reference = caseRecord.referenceNumber;
  if (typeof reference !== 'string' || reference === '' || reference !== reference.trim()) {
    throw new DealMappingError('reference_invalid', 'The Case reference is missing or has surrounding whitespace.');
  }
  const patientName = text(request.patientName) ?? text(caseRecord.patientName);
  if (!patientName) throw new DealMappingError('patient_name_missing', 'Patient name is missing.');

  const consultationTypeKey = typeof request.consultationType === 'string' ? request.consultationType.trim().toLowerCase() : '';
  const consultationTypeOption = option(TELE_OPTIONS.CONSULTATION_TYPE, consultationTypeKey);
  if (consultationTypeOption === undefined) {
    throw new DealMappingError('consultation_type_invalid', 'Teleconsultation type is missing or unsupported.');
  }

  const isHouseCall = consultationTypeKey === 'house_call';
  const consultationScope = isHouseCall ? option(TELE_OPTIONS.CONSULTATION_SCOPE, request.transferScope) : undefined;
  const preferredVisitDate = isHouseCall ? optionalDate(request.preferredDate) : undefined;

  const age = Number.isInteger(request.patientAge) && request.patientAge >= 0 && request.patientAge <= 129
    ? request.patientAge
    : undefined;
  const gender = option(TELE_OPTIONS.GENDER, request.patientGender);
  const contact = phoneE164(request.patientContact);
  const address = text(request.currentAddress) ?? text(request.origin) ?? text(request.patientLocation) ?? text(caseRecord.origin);
  const { issue, allergy } = parseMedicalNotes(request);

  const fields = {
    title: reference,
    categoryId: TELE_PROFILE.categoryId,
    stageId: TELE_PROFILE.newStageId,
    [TELE_FIELD.CONSULTATION_TYPE]: consultationTypeOption,
    [TELE_FIELD.CONSULTATION_SCOPE]: consultationScope,
    [TELE_FIELD.PATIENT_NAME]: patientName,
    [TELE_FIELD.PATIENT_AGE]: age,
    [TELE_FIELD.PATIENT_GENDER]: gender,
    [TELE_FIELD.COUNTRY]: text(request.country),
    [TELE_FIELD.CONTACT_NUMBER]: contact,
    [TELE_FIELD.CURRENT_ADDRESS]: address,
    [TELE_FIELD.PRESENT_MEDICAL_ISSUE]: issue,
    [TELE_FIELD.ALLERGY_DETAILS]: allergy,
    [TELE_FIELD.PREFERRED_VISIT_DATE]: preferredVisitDate,
  };

  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}

function teleSpaEligibilityProblem(caseRecord, request, { allowClosed = false } = {}) {
  if (!caseRecord || !request) return 'case_or_request_missing';
  if (caseRecord.serviceRequestId == null || caseRecord.serviceRequestId !== request.id) return 'not_a_request_case';
  if (!isTeleSpaKey(request.serviceKey)) return 'not_tele';
  if (request.bitrixLeadId != null) return 'has_bitrix_lead';
  if (!allowClosed && CLOSED_STATUSES.includes(caseRecord.status)) return 'case_closed';
  return null;
}

module.exports = {
  buildTeleSpaFields,
  teleSpaEligibilityProblem,
  CLOSED_STATUSES,
};
