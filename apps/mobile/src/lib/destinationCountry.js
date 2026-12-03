// "Destination Country": the country the trip goes TO, asked next to the destination place. Pure (no React, no native modules), so it is unit-tested.
//
// It is asked by THREE services only: Ground Ambulance, Medical Value Travel and Marine Medical Safety, always by their exact service keys. Private Charter, Commercial Airline, Mortal Remains,
// Teleconsultation, Home Healthcare, Corporate Medical Solutions, Hospitalization and the older Air key never ask it, never keep it in a draft and never send it.
//
// The existing "Country" of these forms is now the ORIGIN country (it only changed its name on screen); its rules are untouched. This field has no rule tying it to the origin country or to
// the destination city: Domestic / International checks stay exactly as they were.
//
// The backend (backend/src/modules/requests/destination-country.js) accepts the same field for the same three services and treats it as optional so an older app build is not refused; this app
// asks it as required. Ground Ambulance sends the country's NAME (as it does for `country`); Medical Value Travel and Marine send the ISO code (as they do for `country`).
import { nameOf } from './phoneCountry';

export const DESTINATION_COUNTRY_SERVICES = Object.freeze(['ground', 'medvalue', 'marine']);
export const asksDestinationCountry = (serviceKey) => DESTINATION_COUNTRY_SERVICES.includes(serviceKey);

// A chosen country: its ISO code is one of the app's countries (the picker is the only way to set it).
export const isValidDestinationCountry = (draft) => !!draft && typeof draft.destCountryIso === 'string' && /^[A-Z]{2}$/.test(draft.destCountryIso) && nameOf(draft.destCountryIso) !== '';

// Whether the answer is missing (for the three services' Step 1 problem lists; true = wrong).
export const destinationCountryProblem = (draft) => !isValidDestinationCountry(draft);

// What picking a country puts in the draft: the name (shown) and the ISO code. Unlike the origin Country it does NOT touch the contact number's calling code.
export const pickDestinationCountry = (isoCode) => ({ destCountry: nameOf(isoCode), destCountryIso: isoCode });

// The piece of the request body: { destinationCountry } only when a country was chosen (never an empty or invalid value). `serviceKey`: 'ground' sends the NAME, 'medvalue' and 'marine' the ISO CODE.
export function destinationCountryPayload(draft, serviceKey) {
  if (!asksDestinationCountry(serviceKey) || !isValidDestinationCountry(draft)) return {};
  return { destinationCountry: serviceKey === 'ground' ? nameOf(draft.destCountryIso) : draft.destCountryIso };
}
