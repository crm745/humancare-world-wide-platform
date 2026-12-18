// Medical Value Travel (MVT) Bitrix24 SPA (Entity Type 1042, Category 14): field mapping and eligibility rules.
// Pure: no network, no database.
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { DealMappingError } = require('./bitrix-deal');
const { MVT_PROFILE, MVT_FIELD, MVT_OPTIONS } = require('./bitrix-profiles');
const { isMvtSpaKey } = require('./bitrix-config');
const { mvtFieldsOf, OTHER_SPECIALTY } = require('../requests/medical-value-travel.validation');
const { COUNTRIES } = require('../../common/constants/countries');

const COUNTRY_NAME = new Map(COUNTRIES.map((c) => [c.code, c.name]));
const COUNTRY_CODE_BY_NAME = new Map(COUNTRIES.map((c) => [c.name.toLowerCase(), c.code]));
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

function exactOption(map, value) {
  return typeof value === 'string' && own(map, value) ? map[value] : undefined;
}

function destinationCountryOf(request) {
  if (request.destinationCountryCode) {
    const name = COUNTRY_NAME.get(String(request.destinationCountryCode).toUpperCase());
    if (name) return name;
  }
  return undefined;
}

function patientCountryCodeOf(request) {
  const name = text(request.country);
  if (!name) return undefined;
  const isoCode = COUNTRY_CODE_BY_NAME.get(name.toLowerCase());
  return isoCode && own(MVT_OPTIONS.COUNTRY_CODE, isoCode) ? MVT_OPTIONS.COUNTRY_CODE[isoCode] : undefined;
}

// Maps an MVT Case + ServiceRequest to Bitrix24 SPA 1042 fields.
// Preserves legacy fields during transition while populating SPA application fields; never touches Bitrix's auto-generated
// Reference ID, and never attaches Medical Reports (UF_CRM_6_1790046997770) or Quotation PDF (UF_CRM_6_1790046633394) at creation time.
function buildMvtSpaFields(caseRecord, request, config = {}) {
  if (!caseRecord || !request) throw new DealMappingError('missing_input', 'A Case and its request are required.');
  if (!isMvtSpaKey(request.serviceKey)) throw new DealMappingError('service_not_mapped', 'Only Medical Value Travel requests are mapped here.');
  const reference = caseRecord.referenceNumber;
  if (typeof reference !== 'string' || reference === '' || reference !== reference.trim()) {
    throw new DealMappingError('reference_invalid', 'The Case reference is missing or has surrounding whitespace.');
  }
  const patientName = text(request.patientName) ?? text(caseRecord.patientName);
  if (!patientName) throw new DealMappingError('patient_name_missing', 'Patient name is missing.');

  const parsedMvt = mvtFieldsOf(request);
  const scope = parsedMvt.ok ? option(MVT_OPTIONS.TREATMENT_SCOPE, request.transferScope) : undefined;
  const specialty = parsedMvt.ok ? exactOption(MVT_OPTIONS.SPECIALTY_REQUIRED, parsedMvt.specialty) : undefined;
  const otherSpecialty = parsedMvt.ok && parsedMvt.specialty === OTHER_SPECIALTY ? text(parsedMvt.other) : undefined;
  const medicalHistory = parsedMvt.ok ? text(parsedMvt.history) : text(request.description);
  const relationship = option(MVT_OPTIONS.RELATIONSHIP, request.relationship || request.deceasedRelation);

  const contact = phoneE164(request.patientContact);
  const age = Number.isInteger(request.patientAge) && request.patientAge >= 0 && request.patientAge <= 129
    ? request.patientAge
    : undefined;
  const genderMap = (config && config.genderOptions) || MVT_OPTIONS.GENDER;
  const gender = option(genderMap, request.patientGender);
  const legacyGender = option(MVT_OPTIONS.LEGACY_GENDER, request.patientGender);

  const fields = {
    categoryId: MVT_PROFILE.categoryId,
    stageId: MVT_PROFILE.newStageId,
    [MVT_FIELD.PATIENT_NAME]: patientName,
    [MVT_FIELD.PATIENT_AGE]: age,
    [MVT_FIELD.PATIENT_GENDER]: legacyGender,
    [MVT_FIELD.PATIENT_CONTACT]: contact,
    [MVT_FIELD.APP_PATIENT_NAME]: patientName,
    [MVT_FIELD.APP_PATIENT_AGE]: age,
    [MVT_FIELD.APP_PATIENT_GENDER]: gender,
    [MVT_FIELD.PATIENT_LOCATION]: text(request.patientLocation),
    [MVT_FIELD.COUNTRY_CODE]: patientCountryCodeOf(request),
    [MVT_FIELD.SERVICE_CODE]: MVT_OPTIONS.SERVICE_CODE.mvt,
    [MVT_FIELD.APP_CONTACT_NUMBER]: contact,
    [MVT_FIELD.RELATIONSHIP]: relationship,
    [MVT_FIELD.TREATMENT_SCOPE]: scope,
    [MVT_FIELD.DESTINATION_COUNTRY]: destinationCountryOf(request),
    [MVT_FIELD.DESTINATION_CITY]: text(request.destination),
    [MVT_FIELD.SPECIALTY_REQUIRED]: specialty,
    [MVT_FIELD.OTHER_SPECIALTY]: otherSpecialty,
    [MVT_FIELD.PREFERRED_TREATMENT_DATE]: optionalDate(request.preferredDate),
    [MVT_FIELD.MEDICAL_HISTORY]: medicalHistory,
  };

  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}

function mvtSpaEligibilityProblem(caseRecord, request, { allowClosed = false } = {}) {
  if (!caseRecord || !request) return 'case_or_request_missing';
  if (caseRecord.serviceRequestId == null || caseRecord.serviceRequestId !== request.id) return 'not_a_request_case';
  if (!isMvtSpaKey(request.serviceKey)) return 'not_mvt';
  if (request.bitrixLeadId != null) return 'has_bitrix_lead';
  if (!allowClosed && CLOSED_STATUSES.includes(caseRecord.status)) return 'case_closed';
  return null;
}

module.exports = {
  buildMvtSpaFields,
  mvtSpaEligibilityProblem,
  CLOSED_STATUSES,
};
