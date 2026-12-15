// Ground Ambulance (GA) Bitrix24 Deal: maps a Case and its ServiceRequest into Category 18 Deal fields,
// and defines the pure eligibility rule. Pure: no network, no database.
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { DealMappingError, FIELD } = require('./bitrix-deal');
const { GA_PROFILE, GA_FIELD, GA_OPTIONS, GA_REQUIRED_SERVICE_OPTION } = require('./bitrix-profiles');
const { isGroundDealKey } = require('./bitrix-config');
const { groundCareLevelProblem, oxygenLpmProblem } = require('../../common/constants/request.constants');

const CLOSED_STATUSES = Object.freeze(['completed', 'cancelled']);
const AGE_MAX = 129;
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const cleanText = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

function ageValue(age) {
  if (age == null || age === '') return undefined;
  if (!Number.isInteger(age) || age < 0 || age > AGE_MAX) {
    throw new DealMappingError('age_invalid', `Patient age is not a whole number from 0 to ${AGE_MAX}.`);
  }
  return age;
}

function phoneE164(value) {
  if (value == null || value === '') return undefined;
  const parsed = typeof value === 'string' && value.trim().startsWith('+') ? parsePhoneNumberFromString(value.trim()) : null;
  if (!parsed || !parsed.isValid()) throw new DealMappingError('mobile_not_e164', 'Contact number is not a valid number with its country code.');
  return parsed.number;
}

function dateOnly(value) {
  if (value == null || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new DealMappingError('date_invalid', 'Preferred date is not a valid date.');
  return date.toISOString().slice(0, 10);
}

function singleOption(table, value, code, label) {
  if (value == null || value === '') return undefined;
  if (!own(table, value)) throw new DealMappingError(`${code}_unknown`, `${label} has no verified Bitrix option.`);
  return table[value];
}

function criticalLevelOptions(careLevel, travelType) {
  if (careLevel == null || careLevel === '') return undefined;
  const problem = groundCareLevelProblem(careLevel, travelType);
  if (problem) throw new DealMappingError('care_level_invalid', problem);
  const ids = careLevel.split(',').map((k) => k.trim()).filter(Boolean).map((k) => GA_OPTIONS.CRITICAL_LEVEL[k]);
  if (!ids.every(Number.isInteger)) throw new DealMappingError('care_level_invalid', 'Critical level has no verified Bitrix option.');
  return ids.length ? ids : undefined;
}

function oxygenFlowRate(request) {
  if (request.equipOxygen !== true) return undefined;
  const problem = oxygenLpmProblem(request.equipOxygenLpm);
  if (problem) throw new DealMappingError('oxygen_flow_invalid', problem);
  return request.equipOxygenLpm;
}

function buildGroundDealFields(caseRecord, request) {
  if (!caseRecord || !request) throw new DealMappingError('missing_input', 'A Case and its request are required.');
  if (!isGroundDealKey(request.serviceKey)) throw new DealMappingError('service_not_mapped', 'Only Ground Ambulance requests are mapped here.');
  const reference = caseRecord.referenceNumber;
  if (typeof reference !== 'string' || reference === '' || reference !== reference.trim()) {
    throw new DealMappingError('reference_invalid', 'The Case reference is missing or has surrounding whitespace.');
  }

  const travelTypeId = singleOption(GA_OPTIONS.TRAVEL_TYPE, request.travelType, 'travel_type', 'Travel type');
  if (!Number.isInteger(travelTypeId)) throw new DealMappingError('travel_type_missing', 'Ground Ambulance Travel type is required.');

  const name = cleanText(request.patientName) || cleanText(caseRecord.patientName);
  if (!name) throw new DealMappingError('patient_name_missing', 'The patient name is missing.');

  const genderKey = typeof request.patientGender === 'string' ? request.patientGender.trim().toLowerCase() : request.patientGender;
  const fields = {
    TITLE: reference,
    CATEGORY_ID: GA_PROFILE.categoryId,
    STAGE_ID: GA_PROFILE.newStageId,
    [GA_FIELD.CASE_REFERENCE]: reference,
    [FIELD.REQUIRED_SERVICE]: [GA_REQUIRED_SERVICE_OPTION],
    [GA_FIELD.PATIENT_NAME]: name,
    [GA_FIELD.PATIENT_AGE]: ageValue(request.patientAge),
    [GA_FIELD.GENDER]: singleOption(GA_OPTIONS.GENDER, genderKey, 'gender', 'Gender'),
    [GA_FIELD.TRAVEL_TYPE]: travelTypeId,
    [GA_FIELD.CRITICAL_LEVEL]: criticalLevelOptions(request.careLevel, request.travelType),
    [GA_FIELD.ORIGIN_CITY]: cleanText(request.origin),
    [GA_FIELD.DESTINATION_CITY]: cleanText(request.destination),
    [GA_FIELD.COUNTRY]: cleanText(request.country),
    [GA_FIELD.CONTACT_NUMBER]: phoneE164(request.patientContact),
    [GA_FIELD.PREFERRED_DATE]: dateOnly(request.preferredDate),
    [GA_FIELD.MEDICAL_HISTORY]: cleanText(request.description),
    [GA_FIELD.OXYGEN_REQUIRED]: request.equipOxygen === true ? GA_OPTIONS.OXYGEN_REQUIRED.yes : request.equipOxygen === false ? GA_OPTIONS.OXYGEN_REQUIRED.no : undefined,
    [GA_FIELD.OXYGEN_FLOW_LPM]: oxygenFlowRate(request),
    [GA_FIELD.URGENCY]: singleOption(GA_OPTIONS.URGENCY, request.urgency, 'urgency', 'Urgency'),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

function groundDealEligibilityProblem(caseRecord, request, { allowClosed = false } = {}) {
  if (!caseRecord || !request) return 'case_or_request_missing';
  if (caseRecord.serviceRequestId == null || caseRecord.serviceRequestId !== request.id) return 'not_a_request_case';
  if (!isGroundDealKey(request.serviceKey)) return 'not_ground';
  if (request.bitrixLeadId != null) return 'has_bitrix_lead';
  if (!allowClosed && CLOSED_STATUSES.includes(caseRecord.status)) return 'case_closed';
  return null;
}

module.exports = { buildGroundDealFields, groundDealEligibilityProblem, GA_REQUIRED_SERVICE_OPTION };
