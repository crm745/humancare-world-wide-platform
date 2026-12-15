import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { localizedFieldError } from './serverErrors';

// Pure rules of the Private Charter request (no React, no native modules), kept apart so they can
// be unit-tested against the backend validator: which draft is a Private Charter request, exactly
// what is sent, and how the API's field errors map back to the form.
//
// The backend validator (backend/src/modules/requests/private-charter.validation.js) is the
// contract. This file only builds what it expects; it never relaxes anything.

export const PRIVATE_CHARTER_KEY = 'privatecharter';
// Must equal the service name in data/services.json and the backend constant.
export const PRIVATE_CHARTER_SERVICE_TYPE = 'Private Charter Air Ambulance Service';

// The app's generic "air" service is the Private Charter tile under an older key (the form
// already shows it as Private Charter). A request is always sent under the real key.
export const normalizeServiceKey = (serviceKey) => (serviceKey === 'air' ? PRIVATE_CHARTER_KEY : serviceKey);
export const isPrivateCharter = (serviceKey) => normalizeServiceKey(serviceKey) === PRIVATE_CHARTER_KEY;

// A city the person picked from the search: only what the server returned for it.
export function toCityChoice(city) {
  return { geonameId: city.geonameId, name: city.name, label: city.label, countryCode: city.countryCode };
}

// A city the person typed because GeoNames has no match, and chose to use as typed ("Use ..."). It has no geonameId (none is ever invented)
// and says so with `manual: true`. `countryCode` is the country context, or null when there is none.
export const MANUAL_CITY_MAX = 100;
export function toManualCity(text, countryCode) {
  const name = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return { manual: true, name, label: name, countryCode: countryCode ? String(countryCode).toUpperCase() : null };
}
export const isManualCity = (city) => !!city && city.manual === true;
// Is this text acceptable as a manual city (the backend's rule: 2-100 characters, a letter, plain place-name characters)?
export const isManualCityName = (text) => {
  const name = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return Array.from(name).length >= 2 && Array.from(name).length <= MANUAL_CITY_MAX && /\p{L}/u.test(name) && /^[\p{L}\p{M}\p{N} .,'\u2019()\-/&]+$/u.test(name);
};
// What a city is sent as: { geonameId } for a picked one, { name, countryCode? } for one typed by hand (undefined when there is none).
// `country` (the form's Origin / Destination Country, when it has one) is what a typed city is sent with: the server holds a typed city to the country selected for its own field.
export function cityRef(city, country) {
  if (!city) return undefined;
  if (isManualCity(city)) {
    const code = country || city.countryCode;
    return code ? { name: city.name, countryCode: code } : { name: city.name };
  }
  return { geonameId: city.geonameId };
}

// The Origin Country of Private Charter is the patient's existing country (draft.countryIso): there is no separate origin-country answer.
// The Destination Country is its own answer. A draft saved before it existed has none: the country of a destination city that was picked from GeoNames stands in for it,
// so the request is still sent in the newer format when it can be ('' when unknown).
export const destCountryOf = (draft) => draft.destCountryIso || (draft.destCity && !isManualCity(draft.destCity) && draft.destCity.countryCode) || '';

// Choosing the Destination Country: null when it is the country already chosen. Changing an existing one clears ONLY the Destination City and its typed text; choosing one for the first
// time (a draft saved before it existed) keeps what was typed. The patient's country, Origin City and phone code are never in the result.
export function destCountryPickPatch(draft, code) {
  if (code === draft.destCountryIso) return null;
  return draft.destCountryIso ? { destCountryIso: code, destCity: null, dest: '' } : { destCountryIso: code };
}

// Changing the patient/origin country on the Private Charter form also clears ONLY the Origin City and its typed text (it was searched and verified within the old country).
// Nothing is cleared when there was no country before, or when the same one is picked again. Spread this AFTER pickRequestCountry's patch (which owns country and phone code).
export function originCityResetPatch(draft, code) {
  return draft.countryIso && code !== draft.countryIso ? { originCity: null, location: '' } : {};
}

// The contact number as the server stores it (E.164), worked out with the same library and the
// same steps as the backend's normalizeMobile: national digits behind the calling code, trunk
// prefix dropped by the country's own rules. null when it is not a valid number.
export function contactE164(callingCode, nationalNumber) {
  const cc = String(callingCode || '').replace(/\D/g, '');
  const digits = String(nationalNumber || '').replace(/\D/g, '');
  if (!cc || !digits) return null;
  const parsed = parsePhoneNumberFromString(`+${cc}${digits}`);
  return parsed && parsed.isValid() ? parsed.number : null;
}

// Medical reports are optional on every service that takes them, Private Charter included: nothing stops a request for want of a document. (Kept as an export so its callers
// need no change.) The upload itself, the file checks and the virus scan are unchanged: a report that is attached is still sent and scanned.
export const needsDocument = () => false;

// The age limit the server applies to Private Charter (the form's general check allows up to 129).
export const PRIVATE_CHARTER_MAX_AGE = 120;
export const isPrivateCharterAge = (value) => {
  const text = String(value ?? '').trim();
  return /^\d{1,3}$/.test(text) && Number(text) >= 1 && Number(text) <= PRIVATE_CHARTER_MAX_AGE;
};

// The revised Private Charter form's choices (the same keys as the backend's request.constants).
export const TRAVEL_TYPES = ['patient_transfer', 'organ_transfer'];
export const ORGAN_TRANSFER = 'organ_transfer';
// An Organ Transfer moves an organ, not a patient: Critical Level and Oxygen Required do not apply, so they are not asked and never sent.
// Its description is "Organ / Transplant Details" and its upload "Supporting Documents" (the same fields and API names as Patient Transfer).
export const isOrganTransfer = (draft) => !!draft && isPrivateCharter(draft.service) && draft.travelType === ORGAN_TRANSFER;
// Critical Level and Oxygen Required: Private Charter only, and not on an Organ Transfer.
export const asksClinicalNeeds = (draft) => !!draft && isPrivateCharter(draft.service) && draft.travelType !== ORGAN_TRANSFER;
export const CRITICAL_LEVELS = ['icu', 'ventilated', 'tracheostomy', 'ward', 'inotropic', 'home'];
// Critical Level is a multi-select: the chosen keys, each at most once, in the order of the form (a bare key from an older draft is a list of one).
export const orderedCriticalLevels = (value) => {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return CRITICAL_LEVELS.filter((key) => list.includes(key));
};
// Tapping a choice selects it, tapping it again deselects it.
export const toggleCriticalLevel = (value, key) => {
  const list = orderedCriticalLevels(value);
  return orderedCriticalLevels(list.includes(key) ? list.filter((k) => k !== key) : [...list, key]);
};
export const OXYGEN_FLOW_MIN = 1;
export const OXYGEN_FLOW_MAX = 60;
// The flow rate is a whole number of litres per minute, 1 to 60.
export const isOxygenFlow = (value) => {
  const text = String(value ?? '').trim();
  return /^\d{1,3}$/.test(text) && Number(text) >= OXYGEN_FLOW_MIN && Number(text) <= OXYGEN_FLOW_MAX;
};

// Organ Transfer does not ask Critical Level or Oxygen: the form shows them disabled and the request carries neither (the server accepts that for Organ Transfer only).
// Critical Level / Oxygen are asked (enabled, and required) for every Private Charter travel type except Organ Transfer.
export const asksCriticalAndOxygen = (draft) => !isOrganTransfer(draft);
// Choosing the travel type: the draft patch. Changing to or from Organ Transfer clears Critical Level, Oxygen and the flow rate, so nothing chosen under the other type is ever kept or
// sent, and going back to Patient Transfer starts with empty answers (nothing is restored). Choosing the same type again, or the first one, changes nothing else.
export const MEDICAL_ANSWERS_CLEARED = { criticalLevel: [], oxygenRequired: null, oxygenFlowLpm: '' };
export function travelTypePatch(draft, travelType) {
  const crossing = draft.travelType !== travelType && (travelType === ORGAN_TRANSFER || draft.travelType === ORGAN_TRANSFER);
  return crossing ? { travelType, ...MEDICAL_ANSWERS_CLEARED } : { travelType };
}

// Mobility is a list of keys (several for Private Charter). An older draft, or a caller, may still hold one key as text.
export const mobilityList = (value) => (Array.isArray(value) ? value : value ? [value] : []);

// Care level and mobility on a request that is not Private Charter allow ONE choice: the single key, or '' when none or several.
export const singleChoice = (list) => (list.length === 1 ? list[0] : '');

// The request body for POST /requests, in the formats the backend stores: gender in lower case,
// the contact number in E.164, the country as an ISO code, each city as { geonameId } (picked) or { name, countryCode? } (typed by hand), the
// care level and mobility as lists of the chosen keys (one or more; the server refuses 'care_na' combined with another and any repeat), the equipment as booleans, the date as YYYY-MM-DD. There is no patientLocation, and no
// deceased fields. Optional values the person left empty are left out.
export function buildPrivateCharterPayload(draft) {
  const contact = contactE164(draft.cc, draft.phone);
  // Newer format: the existing `country` is the origin country (the Origin City is held to it) and `destinationCountry` is sent too (the Destination City is held to it). If the Destination
  // Country is unknown (an old draft with a typed destination and no country) it is not sent, and the request goes in the earlier format the server still accepts.
  const destinationCountry = destCountryOf(draft);
  return {
    serviceKey: PRIVATE_CHARTER_KEY,
    serviceType: PRIVATE_CHARTER_SERVICE_TYPE,
    patientName: draft.name,
    patientAge: isPrivateCharterAge(draft.age) ? Number(String(draft.age).trim()) : draft.age || undefined,
    patientGender: draft.gender ? String(draft.gender).toLowerCase() : undefined,
    patientContact: contact || (draft.phone ? `${draft.cc} ${draft.phone}` : undefined),
    country: draft.countryIso || undefined,
    ...(destinationCountry ? { destinationCountry } : {}),
    origin: cityRef(draft.originCity, draft.countryIso),
    destination: cityRef(draft.destCity, destinationCountry),
    preferredDate: draft.date || undefined,
    travelType: draft.travelType || undefined,
    description: draft.desc || undefined,
    // Organ Transfer: Critical Level and Oxygen are disabled, so neither is sent (whatever the draft holds); the server accepts that for Organ Transfer only. Nothing is made up.
    ...(isOrganTransfer(draft) ? {} : {
      criticalLevel: orderedCriticalLevels(draft.criticalLevel),
      oxygenRequired: typeof draft.oxygenRequired === 'boolean' ? draft.oxygenRequired : undefined,
      // The rate is sent only with "Yes"; with "No" (or unanswered) it is never sent, whatever was typed before.
      oxygenFlowLpm: draft.oxygenRequired === true && isOxygenFlow(draft.oxygenFlowLpm) ? Number(String(draft.oxygenFlowLpm).trim()) : undefined,
    }),
  };
}

// --- The API's field errors, back onto the form ---------------------------------------------
// API field -> the form step it is on (1 patient and trip, 2 medical) and the anchor to scroll to.
// A field that is not on the form (serviceKey, serviceType, anything unexpected) has no entry.
export const API_FIELD_LOCATION = {
  patientName: { step: 1, anchor: 'name' },
  patientAge: { step: 1, anchor: 'age' },
  patientGender: { step: 1, anchor: 'age' },
  country: { step: 1, anchor: 'country' },
  origin: { step: 1, anchor: 'location' },
  destinationCountry: { step: 1, anchor: 'destCountry' },
  destination: { step: 1, anchor: 'dest' },
  patientContact: { step: 1, anchor: 'phone' },
  preferredDate: { step: 1, anchor: 'date' },
  travelType: { step: 1, anchor: 'travelType' },
  description: { step: 2, anchor: 'desc' },
  criticalLevel: { step: 2, anchor: 'critical' },
  oxygenRequired: { step: 2, anchor: 'oxygen' },
  oxygenFlowLpm: { step: 2, anchor: 'oxygen' },
};

// Draft key -> the API field it feeds. Changing one clears that field's server error.
const DRAFT_TO_API = {
  name: ['patientName'], age: ['patientAge'], gender: ['patientGender'],
  phone: ['patientContact'], cc: ['patientContact'], phoneCountry: ['patientContact'],
  country: ['country'], countryIso: ['country'],
  location: ['origin'], originCity: ['origin'], dest: ['destination'], destCity: ['destination'],
  destCountryIso: ['destinationCountry', 'destination'],
  date: ['preferredDate'], travelType: ['travelType'], desc: ['description'], criticalLevel: ['criticalLevel'],
  oxygenRequired: ['oxygenRequired', 'oxygenFlowLpm'], oxygenFlowLpm: ['oxygenFlowLpm'],
};

// The `fields` object of a 400 response, as { apiField: message } (text values only), or null.
export function fieldErrorsFromError(err, t) {
  const fields = err && err.status === 400 && err.data && err.data.fields;
  if (!fields || typeof fields !== 'object') return null;
  const out = {};
  const codes = err.data && err.data.fieldCodes && typeof err.data.fieldCodes === 'object' ? err.data.fieldCodes : null;
  for (const [field, message] of Object.entries(fields)) {
    if (typeof message !== 'string' || !message) continue;
    // With a translator and a stable code for this field, the message is shown in the person's language; otherwise the server's English text, as before.
    const translated = t && codes ? localizedFieldError(codes[field], field, t) : null;
    out[field] = translated || message;
  }
  return Object.keys(out).length ? out : null;
}

// The errors still standing after the person changed these draft keys.
export function clearErrorsForPatch(errors, patch) {
  if (!errors) return errors;
  let next = errors;
  for (const key of Object.keys(patch)) {
    for (const field of DRAFT_TO_API[key] || []) {
      if (field in next) { if (next === errors) next = { ...errors }; delete next[field]; }
    }
  }
  return Object.keys(next).length ? next : null;
}

// Where to send the person: the earliest step holding an error, and the first field on it.
// `step` is 0 when none of the errors belongs to a field on the form.
export function firstErrorLocation(errors) {
  const located = Object.keys(errors || {}).map((field) => API_FIELD_LOCATION[field]).filter(Boolean);
  if (!located.length) return { step: 0, anchor: null };
  const step = Math.min(...located.map((l) => l.step));
  return { step, anchor: firstAnchorOnStep(errors, step) };
}

// Page order of the anchors on each step: where a step scrolls to first.
const ANCHOR_ORDER = {
  1: ['name', 'age', 'travelType', 'country', 'location', 'destCountry', 'dest', 'phone', 'date'],
  2: ['desc', 'critical', 'oxygen'],
};
export function firstAnchorOnStep(errors, step) {
  const here = new Set(Object.keys(errors || {}).map((field) => API_FIELD_LOCATION[field]).filter((l) => l && l.step === step).map((l) => l.anchor));
  return (ANCHOR_ORDER[step] || []).find((anchor) => here.has(anchor)) || null;
}

// The messages for errors that no field on the form shows (for a toast).
export function unplacedMessages(errors) {
  return Object.entries(errors || {}).filter(([field]) => !API_FIELD_LOCATION[field]).map(([, message]) => message);
}
