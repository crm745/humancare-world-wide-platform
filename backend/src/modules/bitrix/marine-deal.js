// Marine Medical Safety (Category 42) Bitrix24 Deal mapper and eligibility rules.
// Pure: no network, no database.
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { DealMappingError } = require('./bitrix-deal');
const {
  MARINE_PROFILE,
  MARINE_FIELD,
  MARINE_OPTIONS,
  mapMarinePatientRelationship,
} = require('./bitrix-profiles');
const { isMarineDealKey } = require('./bitrix-config');
const { parseMarineDescription, isNewMarineFormat } = require('../requests/marine-medical-safety.validation');
const {
  commercialAirCareLevelProblem,
  integerOxygenLpmProblem,
  COMMERCIAL_AIR_CARE_LEVEL_LABEL_EN,
} = require('../../common/constants/request.constants');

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

function criticalLevelOptions(careLevel) {
  if (careLevel == null || careLevel === '') return undefined;
  const problem = commercialAirCareLevelProblem(careLevel);
  if (problem) throw new DealMappingError('care_level_invalid', problem);
  const keys = careLevel.split(',').map((k) => k.trim()).filter(Boolean);
  const ids = keys.map((k) => MARINE_OPTIONS.CRITICAL_LEVEL[k]);
  if (!ids.every(Number.isInteger)) throw new DealMappingError('care_level_invalid', 'Critical level has no verified Bitrix option.');
  return { keys, ids: ids.length ? ids : undefined };
}

// IMPORTANT: UF_CRM_1795171175 is an integer field in Bitrix24, while the mobile app permits
// decimal oxygen flow rates (e.g. 0.5, 2.5 LPM). Never silently round or truncate: fail explicitly if non-integer.
function oxygenFlowRate(request) {
  if (request.equipOxygen !== true) return undefined;
  if (typeof request.equipOxygenLpm === 'number' && Number.isFinite(request.equipOxygenLpm) && !Number.isInteger(request.equipOxygenLpm)) {
    throw new DealMappingError('oxygen_flow_not_integer', 'Oxygen flow rate must be a whole number for Bitrix24 (UF_CRM_1795171175).');
  }
  const problem = integerOxygenLpmProblem(request.equipOxygenLpm);
  if (problem) throw new DealMappingError('oxygen_flow_invalid', problem);
  return request.equipOxygenLpm;
}

function criticalLevelLabels(careLevel) {
  const parsed = criticalLevelOptions(careLevel);
  if (!parsed) return [];
  return parsed.keys.map((k) => COMMERCIAL_AIR_CARE_LEVEL_LABEL_EN[k] || k);
}

function medicalHistoryOf(request) {
  if (isNewMarineFormat(request)) {
    const parsed = parseMarineDescription(request.description);
    return parsed.ok && parsed.history.trim() !== '' ? parsed.history : undefined;
  }
  const parsed = parseMarineDescription(request.description);
  if (parsed.ok) return parsed.history.trim() !== '' ? parsed.history : undefined;
  return cleanText(request.description);
}

function buildMarineDealFields(caseRecord, request) {
  if (!caseRecord || !request) throw new DealMappingError('missing_input', 'A Case and its request are required.');
  if (!isMarineDealKey(request.serviceKey)) throw new DealMappingError('service_not_mapped', 'Only Marine Medical Safety requests are mapped here.');
  const reference = caseRecord.referenceNumber;
  if (typeof reference !== 'string' || reference === '' || reference !== reference.trim()) {
    throw new DealMappingError('reference_invalid', 'The Case reference is missing or has surrounding whitespace.');
  }

  const name = cleanText(request.patientName) || cleanText(caseRecord.patientName);
  if (!name) throw new DealMappingError('patient_name_missing', 'The patient name is missing.');

  const genderKey = typeof request.patientGender === 'string' ? request.patientGender.trim().toLowerCase() : request.patientGender;
  const critical = criticalLevelOptions(request.careLevel);
  const relationship = mapMarinePatientRelationship(request.patientRelationship);
  if (relationship.unsupported) {
    throw new DealMappingError('patient_relationship_unknown', 'Patient relationship has no verified Bitrix option.');
  }
  const history = medicalHistoryOf(request);

  const fields = {
    TITLE: reference,
    CATEGORY_ID: MARINE_PROFILE.categoryId,
    STAGE_ID: MARINE_PROFILE.newStageId,
    [MARINE_FIELD.SERVICE_CODE]: MARINE_OPTIONS.SERVICE_CODE.mms,
    [MARINE_FIELD.PATIENT_NAME]: name,
    [MARINE_FIELD.PATIENT_AGE]: ageValue(request.patientAge),
    [MARINE_FIELD.GENDER]: singleOption(MARINE_OPTIONS.GENDER, genderKey, 'gender', 'Gender'),
    [MARINE_FIELD.SERVICE_SCOPE]: singleOption(MARINE_OPTIONS.SERVICE_SCOPE, request.transferScope, 'service_scope', 'Service Scope'),
    [MARINE_FIELD.ORIGIN_COUNTRY]: cleanText(request.country),
    [MARINE_FIELD.DESTINATION_COUNTRY]: cleanText(request.destinationCountry),
    [MARINE_FIELD.CONTACT_NUMBER]: phoneE164(cleanText(request.patientContact) || cleanText(caseRecord.patientContact)),
    [MARINE_FIELD.ORIGIN_CITY]: cleanText(request.origin),
    [MARINE_FIELD.DESTINATION_CITY]: cleanText(request.destination),
    [MARINE_FIELD.DATE_OF_SERVICE]: dateOnly(request.preferredDate),
    [MARINE_FIELD.PATIENT_RELATIONSHIP]: relationship.enumId,
    [MARINE_FIELD.CRITICAL_LEVEL]: critical ? critical.ids : undefined,
    [MARINE_FIELD.OXYGEN_REQUIRED]: request.equipOxygen === true
      ? MARINE_OPTIONS.OXYGEN_REQUIRED.yes
      : request.equipOxygen === false
        ? MARINE_OPTIONS.OXYGEN_REQUIRED.no
        : undefined,
    [MARINE_FIELD.OXYGEN_FLOW_LPM]: oxygenFlowRate(request),
    [MARINE_FIELD.MEDICAL_HISTORY]: history,
  };

  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

function marineDealEligibilityProblem(caseRecord, request, { allowClosed = false } = {}) {
  if (!caseRecord || !request) return 'case_or_request_missing';
  if (caseRecord.serviceRequestId == null || caseRecord.serviceRequestId !== request.id) return 'not_a_request_case';
  if (!isMarineDealKey(request.serviceKey)) return 'not_marine';
  if (request.bitrixLeadId != null) return 'has_bitrix_lead';
  if (!request.marineApprovedAt) return 'not_auto_approved';
  if (!allowClosed && CLOSED_STATUSES.includes(caseRecord.status)) return 'case_closed';
  return null;
}

module.exports = {
  buildMarineDealFields,
  criticalLevelLabels,
  marineDealEligibilityProblem,
  CLOSED_STATUSES,
};
