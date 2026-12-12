// Home Healthcare (HHC) Deal mapping for the dedicated Category 22 pipeline.
// This mapper sends the verified HHC application fields, including the framed address and medical history
// extracted from the stored Home Healthcare description. Only the verified Full ICU / Semi ICU Care Level options are mapped.

const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { DealMappingError, FIELD } = require('./bitrix-deal');
const { ACTUAL_FIELD, ACTUAL_OPTIONS, HOMECARE_PROFILE, HOMECARE_FIELD, HOMECARE_OPTIONS, PROFILE_HHC } = require('./bitrix-profiles');
const { isNewHomeFormat, parseHomeDescription } = require('../requests/home-healthcare.validation');

const CLOSED_STATUSES = Object.freeze(['completed', 'cancelled']);
const REQUIRED_SERVICE_HHC = 2858; // CRM_DEAL metadata: Home Health Care (HHC)
const SYNTHETIC_IDENTITY_PREFIX = 'ZZ-SYNTHETIC';

const cleanText = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

function phoneE164(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = parsePhoneNumberFromString(value.trim());
  return parsed && parsed.isValid() ? parsed.format('E.164') : undefined;
}

function optionalDate(value) {
  if (value == null || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

function buildHomecareDealFields(caseRecord, request) {
  if (!caseRecord || !request) throw new DealMappingError('missing_input', 'A Case and its request are required.');
  if (request.serviceKey !== 'homecare') throw new DealMappingError('service_not_mapped', 'Only Home Healthcare requests are mapped here.');
  const reference = cleanText(caseRecord.referenceNumber);
  if (!reference || reference !== caseRecord.referenceNumber) throw new DealMappingError('reference_invalid', 'The Case reference is missing or has surrounding whitespace.');
  if (!isNewHomeFormat(request)) throw new DealMappingError('homecare_format_invalid', 'The Home Healthcare request format is not supported for Deal creation.');
  const parsedDescription = parseHomeDescription(request.description);
  if (!parsedDescription.ok) throw new DealMappingError('homecare_description_invalid', 'The Home Healthcare address and medical history could not be read safely.');

  const name = cleanText(request.patientName) || cleanText(caseRecord.patientName);
  if (!name) throw new DealMappingError('patient_name_missing', 'The patient name is missing.');

  const genderKey = typeof request.patientGender === 'string' ? request.patientGender.trim().toLowerCase() : '';
  const gender = Object.prototype.hasOwnProperty.call(ACTUAL_OPTIONS.GENDER, genderKey) ? ACTUAL_OPTIONS.GENDER[genderKey] : undefined;
  const caretakers = String(request.caretakerTypes || '').split(',').map((item) => item.trim()).filter(Boolean);
  const caretakerIds = caretakers.map((key) => HOMECARE_OPTIONS.CARETAKER[key]);
  if (caretakers.some((key, index) => !Number.isInteger(caretakerIds[index]))) {
    throw new DealMappingError('caretaker_type_invalid', 'The selected Home Healthcare caretaker type has no verified Bitrix option.');
  }
  const careRequirement = request.careRequirement == null ? undefined : HOMECARE_OPTIONS.CARE_REQUIREMENT[request.careRequirement];
  if (request.careRequirement != null && !Number.isInteger(careRequirement)) {
    throw new DealMappingError('care_requirement_invalid', 'The selected Home Healthcare care requirement has no verified Bitrix option.');
  }

  const careLevel = typeof request.careLevel === 'string' ? request.careLevel.trim() : request.careLevel;
  const hasCareLevel = careLevel != null && careLevel !== '';
  const careLevelId = hasCareLevel && typeof careLevel === 'string' ? HOMECARE_OPTIONS.CARE_LEVEL[careLevel] : undefined;
  if (hasCareLevel && !Number.isInteger(careLevelId)) {
    throw new DealMappingError('care_level_invalid', 'The selected Home Healthcare care level has no verified Bitrix option.');
  }

  if (request.equipOxygen === true && (!Number.isInteger(request.equipOxygenLpm) || request.equipOxygenLpm < 0 || request.equipOxygenLpm > 15)) {
    throw new DealMappingError('oxygen_flow_invalid', 'The Home Healthcare oxygen flow must be a whole number from 0 to 15 LPM.');
  }

  const fields = {
    TITLE: reference,
    CATEGORY_ID: HOMECARE_PROFILE.categoryId,
    STAGE_ID: HOMECARE_PROFILE.newStageId,
    [FIELD.REQUIRED_SERVICE]: [REQUIRED_SERVICE_HHC],
    [ACTUAL_FIELD.PATIENT_NAME]: name,
    [ACTUAL_FIELD.PATIENT_AGE]: Number.isInteger(request.patientAge) ? request.patientAge : undefined,
    [ACTUAL_FIELD.GENDER]: gender,
    [ACTUAL_FIELD.COUNTRY]: cleanText(request.country),
    [ACTUAL_FIELD.CONTACT_NUMBER]: phoneE164(request.patientContact),
    [ACTUAL_FIELD.PREFERRED_DATE]: optionalDate(request.preferredDate),
    [HOMECARE_FIELD.ADDRESS]: cleanText(parsedDescription.address),
    [HOMECARE_FIELD.MEDICAL_HISTORY]: cleanText(parsedDescription.history),
    [HOMECARE_FIELD.CARETAKER_TYPES]: caretakerIds.length ? caretakerIds : undefined,
    [HOMECARE_FIELD.CARE_REQUIREMENT]: careRequirement,
    [HOMECARE_FIELD.OXYGEN_REQUIRED]: request.equipOxygen === true ? 'Y' : request.equipOxygen === false ? 'N' : undefined,
    [ACTUAL_FIELD.OXYGEN_FLOW_LPM]: request.equipOxygen === true ? request.equipOxygenLpm : undefined,
    [HOMECARE_FIELD.CARE_LEVEL]: careLevelId == null ? undefined : [careLevelId],
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

function homecareDealEligibilityProblem(caseRecord, request, { allowClosed = false } = {}) {
  if (!caseRecord || !request) return 'case_or_request_missing';
  if (caseRecord.serviceRequestId == null || caseRecord.serviceRequestId !== request.id) return 'not_a_request_case';
  if (request.serviceKey !== 'homecare') return 'not_homecare';
  if (request.bitrixLeadId != null) return 'has_bitrix_lead';
  if (!request.homecareApprovedAt) return 'not_auto_approved';
  if (!allowClosed && CLOSED_STATUSES.includes(caseRecord.status)) return 'case_closed';
  if (!allowClosed && CLOSED_STATUSES.includes(request.status)) return 'request_closed';
  if (String(request.patientName || '').toUpperCase().startsWith(SYNTHETIC_IDENTITY_PREFIX)) return 'test_record';
  return null;
}

module.exports = {
  buildHomecareDealFields,
  homecareDealEligibilityProblem,
  REQUIRED_SERVICE_HHC,
  PROFILE_HHC,
};
