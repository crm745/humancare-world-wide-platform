// Turns a Commercial Air Ambulance Case (Stretcher or Wheelchair) and its request into the fields of a Deal in the ACTUAL Air Ambulance pipeline (Category 0).
// Pure: no network, no database. The Private Charter mapper (bitrix-deal-actual.js) is neither used as a base nor changed; only the shared, read-only profile constants are read.
//
// Rules:
//   * Only commercialair_stretcher and commercialair_wheelchair. Any other service key is refused (service_not_mapped) before anything is built.
//   * Required Service is the DEAL's own option (UF_CRM_6A2FB92FE1881): Stretcher 2848, Wheelchair 2850. The Lead ids 2824 / 2826 are never used.
//   * The form's Care Level holds the four critical levels, so it goes to Critical Level (never to the Private Charter-style Care Level list).
//   * Required on Board (UF_CRM_1794830302, a multiple list) carries Oxygen (6006), only when selected, as a numeric id.
//     Nothing selected leaves the field out (never an empty array). The Ventilator option is never sent: for Commercial it is the care level "Ventilated".
//   * Oxygen flow goes to its own Commercial decimal field, never to the Private Charter integer field. It is sent only while Oxygen is selected, validated, never rounded or changed.
//   * The phone is normalised to E.164 for Bitrix only; the stored value is not touched.
//   * `config` is only a test hook, as in the Private Charter mapper: config.options.CRITICAL_LEVEL replaces the Critical Level option table. A missing or
//     non-object config is the same as none.
//   * Medical reports are never written here: the document worker attaches files later.
//   * Missing values are left out (Bitrix reads an explicit null as "clear"). A value that cannot be mapped throws DealMappingError, before any call.
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { DealMappingError, FIELD, URGENCY_OPTION, EQUIPMENT_OPTION } = require('./bitrix-deal');
const { ACTUAL_PROFILE, ACTUAL_FIELD, ACTUAL_OPTIONS } = require('./bitrix-profiles');
const { STORED_CARE_LEVEL_KEYS, oxygenLpmProblem } = require('../../common/constants/request.constants');

// Deal "Required Service" (UF_CRM_6A2FB92FE1881) options for the two Commercial services.
const REQUIRED_SERVICE_OPTION = Object.freeze({ commercialair_stretcher: 2848, commercialair_wheelchair: 2850 });

// Commercial-only Deal field (live, verified read-only): the decimal oxygen flow rate.
const COMMERCIAL_FIELD = Object.freeze({ OXYGEN_FLOW_LPM: 'UF_CRM_1795615823' });

const AGE_MAX = 129;
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

function ageValue(age) {
  if (age == null || age === '') return undefined;
  if (!Number.isInteger(age) || age < 0 || age > AGE_MAX) throw new DealMappingError('age_invalid', `Patient age is not a whole number from 0 to ${AGE_MAX}.`);
  return age;
}

// "+91 98765 43210" -> "+919876543210". A number without its country code, or one libphonenumber does not accept, is refused.
function e164(contact) {
  if (contact == null || contact === '') return undefined;
  const parsed = typeof contact === 'string' && contact.trim().startsWith('+') ? parsePhoneNumberFromString(contact.trim()) : null;
  if (!parsed || !parsed.isValid()) throw new DealMappingError('mobile_not_e164', 'Contact number is not a valid number with its country code.');
  return parsed.number;
}

// The stored care level ("crit_icu,crit_ecmo") as Critical Level option ids, in the table's order. The original four must all have a verified option id in
// `table` (a whole number), and so must every chosen key; otherwise nothing is built (enum_pending), so an undefined id can never reach the payload.
// This reads what is stored, so a retired key (ECMO) on an older request still maps.
const VERIFIED_LEVELS = ['icu', 'ventilated', 'tracheostomy', 'ecmo'];
function criticalLevelOptions(stored, table) {
  if (stored == null || stored === '') return undefined;
  const chosen = typeof stored === 'string' ? stored.split(',').map((piece) => piece.trim()) : [];
  if (!chosen.length || chosen.some((key) => !STORED_CARE_LEVEL_KEYS.includes(key)) || new Set(chosen).size !== chosen.length) {
    throw new DealMappingError('critical_level_unknown', 'Critical level has no Bitrix option.');
  }
  const idOf = (key) => table[key.replace('crit_', '')];
  const keys = STORED_CARE_LEVEL_KEYS.filter((key) => chosen.includes(key));
  if (![...VERIFIED_LEVELS.map((level) => table[level]), ...keys.map(idOf)].every(Number.isInteger)) throw new DealMappingError('enum_pending', 'Critical level: no verified Bitrix option id.');
  return keys.map(idOf);
}

function singleOption(table, value, code, label) {
  if (value == null || value === '') return undefined;
  if (!own(table, value)) throw new DealMappingError(`${code}_unknown`, `${label} has no Bitrix option.`);
  return table[value];
}

function dateOnly(value) {
  if (value == null) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new DealMappingError('date_invalid', 'Preferred date is not a valid date.');
  return date.toISOString().slice(0, 10);
}

// Required on Board: Oxygen, only when true. Nothing selected -> undefined, never an empty array.
function requiredOnBoard(request) {
  const options = [];
  if (request.equipOxygen === true) options.push(EQUIPMENT_OPTION.equipOxygen);
  return options.length ? options : undefined;
}

// The oxygen flow rate exists only while Oxygen is selected, and must be exactly what the form allowed.
function oxygenFlowRate(request) {
  if (request.equipOxygen !== true) return undefined;
  if (oxygenLpmProblem(request.equipOxygenLpm) !== null) throw new DealMappingError('oxygen_flow_invalid', 'Oxygen flow rate is not an acceptable number.');
  return request.equipOxygenLpm;
}

function buildActualCommercialFields(caseRecord, request, config = {}) {
  if (!caseRecord || !request) throw new DealMappingError('missing_input', 'A Case and its request are required.');
  if (!own(REQUIRED_SERVICE_OPTION, request.serviceKey)) throw new DealMappingError('service_not_mapped', 'Only Commercial Stretcher and Commercial Wheelchair are mapped here.');
  const reference = caseRecord.referenceNumber;
  if (typeof reference !== 'string' || reference === '' || reference !== reference.trim()) {
    throw new DealMappingError('reference_invalid', 'The Case reference is missing or has surrounding whitespace.');
  }

  const criticalLevelTable = (config && config.options && config.options.CRITICAL_LEVEL) || ACTUAL_OPTIONS.CRITICAL_LEVEL;
  const F = ACTUAL_FIELD;
  const fields = {
    TITLE: reference,
    CATEGORY_ID: ACTUAL_PROFILE.categoryId,
    STAGE_ID: ACTUAL_PROFILE.newStageId,
    [F.CASE_REFERENCE]: reference,
    [FIELD.REQUIRED_SERVICE]: [REQUIRED_SERVICE_OPTION[request.serviceKey]], // a multiple list
    [F.PATIENT_NAME]: text(request.patientName) ?? text(caseRecord.patientName),
    [F.PATIENT_AGE]: ageValue(request.patientAge),
    [F.GENDER]: singleOption(ACTUAL_OPTIONS.GENDER, typeof request.patientGender === 'string' ? request.patientGender.trim().toLowerCase() : request.patientGender, 'gender', 'Gender'),
    [F.ORIGIN_CITY]: text(request.origin),
    [F.DESTINATION_CITY]: text(request.destination),
    [F.COUNTRY]: text(request.country), // the full country name, as the form sends it
    [F.CONTACT_NUMBER]: e164(request.patientContact),
    [F.PREFERRED_DATE]: dateOnly(request.preferredDate),
    [F.MEDICAL_HISTORY]: text(request.description),
    [F.CRITICAL_LEVEL]: criticalLevelOptions(request.careLevel, criticalLevelTable),
    [FIELD.URGENCY]: singleOption(URGENCY_OPTION, request.urgency, 'urgency', 'Urgency'),
    [FIELD.REQUIRED_ON_BOARD]: requiredOnBoard(request),
    [COMMERCIAL_FIELD.OXYGEN_FLOW_LPM]: oxygenFlowRate(request),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}

module.exports = { buildActualCommercialFields, REQUIRED_SERVICE_OPTION, COMMERCIAL_FIELD };
