// The optional "Destination Country" of a request: the country the trip goes TO. Pure: no database, no network.
//
// It applies to THREE services only: Ground Ambulance, Medical Value Travel and Marine Medical Safety. Each of those validators calls one of the two functions below and puts the result in
// the data it returns; createRequest (requests.service.js) then writes it to service_requests.destination_country as the country's DISPLAY NAME, like the existing `country` column (which
// holds the origin country). Every other service (Private Charter, Commercial Air, Mortal Remains, Teleconsultation, Home Healthcare, Corporate Medical Solutions, Hospitalization, the older
// Air key) does not call them and does not know the field: its validators, writes and responses are exactly what they were.
//
// Optional on purpose: an older app build never sends it, so a missing or null value is fine (stored as NULL). A value that is sent must be a country of the shared list
// (common/constants/countries.js, the same list the app holds; tests/countries.test.js keeps the two equal). The existing country rules (domestic / international) are not touched.

const { COUNTRIES } = require('../../common/constants/countries');

const NAME_BY_CODE = new Map(COUNTRIES.map((country) => [country.code, country.name]));
// Names are compared after Unicode normalisation (a name such as "Côte d’Ivoire" may arrive composed or decomposed); the answer is always the list's own spelling.
const nfc = (text) => text.normalize('NFC');
const CANONICAL_BY_NAME = new Map(COUNTRIES.map((country) => [nfc(country.name), country.name]));

// The three services that ask it, by their exact keys (Ground Ambulance is matched the way the rest of the backend matches it: ground, ground_...).
const { isGroundKey } = require('../../common/constants/request.constants');

const DESTINATION_COUNTRY_SERVICE_KEYS = Object.freeze(['medvalue', 'marine']);
const supportsDestinationCountry = (serviceKey) => isGroundKey(serviceKey) || DESTINATION_COUNTRY_SERVICE_KEYS.includes(serviceKey);

const isAbsent = (value) => value === undefined || value === null;

// Ground Ambulance: the app sends the country's NAME (as it does for `country`). { value } (the canonical name, or null when none was sent) or { error }.
function validateDestinationCountryName(body) {
  const raw = body ? body.destinationCountry : undefined;
  if (isAbsent(raw)) return { value: null };
  const canonical = typeof raw === 'string' ? CANONICAL_BY_NAME.get(nfc(raw.trim())) : undefined;
  if (!canonical) return { error: 'destinationCountry must be one of the supported countries, for example "India"' };
  return { value: canonical };
}

// Medical Value Travel and Marine: the app sends the ISO 3166-1 code (as it does for `country`). { value } (the country's name, or null when none was sent) or { error }.
function validateDestinationCountryCode(body) {
  const raw = body ? body.destinationCountry : undefined;
  if (isAbsent(raw)) return { value: null };
  const code = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!/^[A-Z]{2}$/.test(code) || !NAME_BY_CODE.has(code)) return { error: 'destinationCountry must be a two-letter ISO 3166-1 country code, for example "IN"' };
  return { value: NAME_BY_CODE.get(code) };
}

module.exports = { DESTINATION_COUNTRY_SERVICE_KEYS, supportsDestinationCountry, validateDestinationCountryName, validateDestinationCountryCode };
