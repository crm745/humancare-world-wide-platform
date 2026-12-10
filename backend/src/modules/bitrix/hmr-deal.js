// Human Mortal Remains (HMR) Bitrix24 Deal: the mapping of a Case and its request into the fields of a Deal in Category 16, and the pure eligibility rule.
// Pure: no network, no database. Private Charter's and Commercial's mappers are neither used nor changed.
//
// What is sent, and only this:
//   TITLE, CATEGORY_ID (16), STAGE_ID (C16:NEW)     the profile's own pipeline (bitrix-profiles.js HMR_PROFILE)
//   Case reference field                             the exact Case reference (the shared "HumanCare Case Reference" Deal field)
//   Required Service (UF_CRM_6A2FB92FE1881, list)    the HMR option, read from BITRIX_MORTAL_REMAINS_REQUIRED_SERVICE_OPTION_ID. It is UNVERIFIED in this repository, so
//                                                    without it nothing is built (required_service_unverified): never guessed, never defaulted.
//   Date of Death   (UF_CRM_1796809189)              the stored date of death, as YYYY-MM-DD
//   HMR Details     (UF_CRM_1796809262)              labelled lines: the deceased's name, age, gender, relationship, place of death, transfer scope, transport mode, current
//                                                    location, destination, country, contact number, preferred date, urgency and the user's own details
// The Supporting Documents field (UF_CRM_1796809334) is NEVER written here: files are attached later by the document sharing, one explicit Admin authorization each.
// Medical History is never used for HMR. Also sent as individual fields (see individualFields): Patient Name, Patient Age, Gender, Origin City, Destination City.
// Also: Transfer Scope, Transport Mode, Relationship and Treatment Urgency, as the verified HMR list options (HMR_OPTIONS). "Friend" has no Relationship option,
// so it stays only in HMR Details.
// Missing optional values are left out (Bitrix reads an explicit null as "clear"). A value that cannot be mapped throws DealMappingError, before any call.
const { DealMappingError, FIELD } = require('./bitrix-deal');
const { HMR_PROFILE, HMR_FIELD, HMR_OPTIONS, ACTUAL_FIELD, ACTUAL_OPTIONS, PROFILE_HMR } = require('./bitrix-profiles');
const { mortalRequiredServiceOption, isMortalDealKey } = require('./bitrix-config');
const { SCOPES, MODES, userDetailsOf } = require('../requests/mortal-remains.validation');
const { parsePhoneNumberFromString } = require('libphonenumber-js');

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
const CLOSED_STATUSES = Object.freeze(['completed', 'cancelled']);
const SYNTHETIC_IDENTITY_PREFIX = 'ZZ-SYNTHETIC';

function dateOnly(value, code, label) {
  if (value == null || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new DealMappingError(code, `${label} is not a valid date.`);
  return date.toISOString().slice(0, 10);
}

const URGENCY_LABEL = Object.freeze({ critical_6h: 'Critical (within 6h)', urgent_24h: 'Urgent (24h)', planned: 'Planned' });
function phoneE164(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined;

  const phone = parsePhoneNumberFromString(value.trim());

  return phone && phone.isValid() ? phone.format('E.164') : undefined;
}
// A valid date as YYYY-MM-DD, or undefined (an optional value that cannot be read is left out rather than refused).
function optionalDate(value) {
  if (value == null || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

// The "HMR Details" text. Labelled lines, in a fixed order; a value that is not there leaves its line out.
function hmrDetailsText(caseRecord, request, dateOfDeath) {
  const lines = [
    ['Deceased Name', text(request.patientName) ?? text(caseRecord.patientName)],
    ['Age', request.patientAge != null ? String(request.patientAge) : undefined],
    ['Gender', text(request.patientGender)],
    ['Relationship to Deceased', text(request.deceasedRelation)],
    ['Place of Death', text(request.placeOfDeath)],
    ['Date of Death', dateOfDeath],
    ['Transfer Scope', SCOPES[request.transferScope]],
    ['Transport Mode', MODES[request.transportMode]],
    ['Current Location', text(request.origin)],
    ['Destination', text(request.destination)],
    ['Country', text(request.country)],
    ['Contact Number', text(request.patientContact)],
    ['Preferred Date', optionalDate(request.preferredDate)], // optional: an unreadable value is left out, never a refusal
    ['Urgency', URGENCY_LABEL[request.urgency]],
    ['Additional Details', text(userDetailsOf(request.description))],
  ];
  return lines.filter(([, value]) => value !== undefined).map(([label, value]) => `${label}: ${value}`).join('\n');
}

// Individual Deal fields that are compatible with HMR. Each is optional: a missing or unusable value is simply left out (it is still in HMR Details).
// Reused from the shared Deal fields: Patient Name, Patient Age, Gender (its option ids belong to the field itself), Origin City, Destination City.
function individualFields(caseRecord, request) {
  const gender = typeof request.patientGender === 'string' ? request.patientGender.trim().toLowerCase() : undefined;
  const age = Number.isInteger(request.patientAge) && request.patientAge >= 1 && request.patientAge <= 120 ? request.patientAge : undefined;
  return {
    [ACTUAL_FIELD.PATIENT_NAME]: text(request.patientName) ?? text(caseRecord.patientName),
    [ACTUAL_FIELD.PATIENT_AGE]: age,
    [ACTUAL_FIELD.GENDER]: gender && own(ACTUAL_OPTIONS.GENDER, gender) ? ACTUAL_OPTIONS.GENDER[gender] : undefined,
    [ACTUAL_FIELD.ORIGIN_CITY]: text(request.origin),
    [ACTUAL_FIELD.DESTINATION_CITY]: text(request.destination),
    // Shared Deal fields of the same type (string / string E.164 / date), as the Private Charter mapper writes them.
    [ACTUAL_FIELD.COUNTRY]: text(request.country),
    [ACTUAL_FIELD.CONTACT_NUMBER]: phoneE164(request.patientContact),
    [ACTUAL_FIELD.PREFERRED_DATE]: optionalDate(request.preferredDate),
    [HMR_FIELD.TRANSFER_SCOPE]: option(HMR_OPTIONS.TRANSFER_SCOPE, request.transferScope),
    [HMR_FIELD.TRANSPORT_MODE]: option(HMR_OPTIONS.TRANSPORT_MODE, request.transportMode),
    [HMR_FIELD.RELATIONSHIP]: option(HMR_OPTIONS.RELATIONSHIP, request.deceasedRelation),
    [HMR_FIELD.PLACE_OF_DEATH]: text(request.placeOfDeath),
    [HMR_FIELD.TREATMENT_URGENCY]: option(HMR_OPTIONS.TREATMENT_URGENCY, request.urgency),
  };
}

// A verified enum option id for a stored value (trimmed, lower-cased), or undefined (the field is then left out).
function option(map, value) {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
  return key && own(map, key) ? map[key] : undefined;
}

// `config.requiredServiceOption` (a whole number) and `config.env` are test hooks; production reads the environment.
function buildHmrDealFields(caseRecord, request, config = {}) {
  if (!caseRecord || !request) throw new DealMappingError('missing_input', 'A Case and its request are required.');
  if (!isMortalDealKey(request.serviceKey)) throw new DealMappingError('service_not_mapped', 'Only Human Mortal Remains requests are mapped here.');
  const reference = caseRecord.referenceNumber;
  if (typeof reference !== 'string' || reference === '' || reference !== reference.trim()) {
    throw new DealMappingError('reference_invalid', 'The Case reference is missing or has surrounding whitespace.');
  }
  const option = config && config.requiredServiceOption !== undefined ? config.requiredServiceOption : mortalRequiredServiceOption((config && config.env) || process.env);
  if (!Number.isInteger(option) || option < 1) throw new DealMappingError('required_service_unverified', 'The HMR Required Service option id has not been verified.');
  if (!text(request.patientName) && !text(caseRecord.patientName)) throw new DealMappingError('deceased_name_missing', 'The deceased person\'s name is missing.');
  if (!own(SCOPES, request.transferScope)) throw new DealMappingError('transfer_scope_invalid', 'Transfer scope is not supported.');
  if (!own(MODES, request.transportMode)) throw new DealMappingError('transport_mode_invalid', 'Transport mode is not supported.');
  if (request.dateOfDeath == null) throw new DealMappingError('date_of_death_missing', 'Date of death is missing.');
  const dateOfDeath = dateOnly(request.dateOfDeath, 'date_of_death_invalid', 'Date of death');

  const fields = {
    TITLE: reference,
    CATEGORY_ID: HMR_PROFILE.categoryId,
    STAGE_ID: HMR_PROFILE.newStageId,
    [ACTUAL_FIELD.CASE_REFERENCE]: reference,
    [FIELD.REQUIRED_SERVICE]: [option], // a multiple list, like the other services' Required Service
    [HMR_FIELD.DATE_OF_DEATH]: dateOfDeath,
    [HMR_FIELD.HMR_DETAILS]: hmrDetailsText(caseRecord, request, dateOfDeath),
    ...individualFields(caseRecord, request),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}

// Why an HMR Deal event must not be CREATED or looked up, as a short code, or null. `allowClosed` is for work that cannot create a Deal (looking up an ambiguous
// creation): a closed Case or request is then no reason. There is NO review-status rule (HMR has no request review) and NO run-binding rule.
function mortalDealEligibilityProblem(caseRecord, request, { allowClosed = false } = {}) {
  if (!caseRecord || !request) return 'case_or_request_missing';
  if (caseRecord.serviceRequestId == null || caseRecord.serviceRequestId !== request.id) return 'not_a_request_case';
  if (!isMortalDealKey(request.serviceKey)) return 'not_mortal';
  if (request.bitrixLeadId != null) return 'has_bitrix_lead';
  if (!allowClosed && CLOSED_STATUSES.includes(caseRecord.status)) return 'case_closed';
  if (!allowClosed && CLOSED_STATUSES.includes(request.status)) return 'request_closed';
  if (String(request.patientName || '').toUpperCase().startsWith(SYNTHETIC_IDENTITY_PREFIX)) return 'test_record';
  return null;
}

module.exports = { buildHmrDealFields, mortalDealEligibilityProblem, hmrDetailsText, PROFILE_HMR };
