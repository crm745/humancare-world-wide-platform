// "Relationship to Patient": who the person filling in the form is, to the patient. Pure (no React, no native modules), so it is unit-tested.
//
// It is asked by FIVE services only: Ground Ambulance, Teleconsultation, Home Healthcare, Medical Value Travel and Marine Medical Safety, always by their exact service keys (the same
// equality each service's own predicate uses). Private Charter, Commercial Airline, Mortal Remains (which has its own "Relation to the Deceased"), Corporate Medical Solutions,
// Hospitalization and the older Air key never ask it, never keep it in a draft and never send it.
//
// The backend (backend/src/modules/requests/patient-relationship.js) accepts the same ten values for the same five services, and treats the field as optional so an older app build is
// not refused; this app asks it as required.

// The ten approved values, in the order the list shows them. They are what is sent and saved; the words on screen come from the dictionary (PATIENT_RELATIONSHIP_LABEL_KEYS).
export const PATIENT_RELATIONSHIPS = Object.freeze(['Self', 'Father', 'Mother', 'Brother', 'Sister', 'Spouse', 'Son', 'Daughter', 'Friend', 'Other']);

// The dictionary key of each value's name. Father ... Other are the keys Mortal Remains' relation list already uses (rd_rel_*); Self is new.
export const PATIENT_RELATIONSHIP_LABEL_KEYS = Object.freeze({
  Self: 'rd_rel_self', Father: 'rd_rel_father', Mother: 'rd_rel_mother', Brother: 'rd_rel_brother', Sister: 'rd_rel_sister',
  Spouse: 'rd_rel_spouse', Son: 'rd_rel_son', Daughter: 'rd_rel_daughter', Friend: 'rd_rel_friend', Other: 'rd_rel_other',
});

// The service keys that ask it: exactly these five.
export const PATIENT_RELATIONSHIP_SERVICES = Object.freeze(['ground', 'tele', 'homecare', 'medvalue', 'marine']);
export const asksPatientRelationship = (serviceKey) => PATIENT_RELATIONSHIP_SERVICES.includes(serviceKey);

export const isValidPatientRelationship = (value) => typeof value === 'string' && PATIENT_RELATIONSHIPS.includes(value);

// Whether the answer is missing or not one of the ten (for the five services' Step 1 problem lists; true = wrong).
export const patientRelationshipProblem = (draft) => !isValidPatientRelationship(draft ? draft.patientRelationship : undefined);

// The piece of the request body for the field: { patientRelationship } only when the answer is one of the ten, otherwise nothing (an empty or invalid value is never sent).
export const patientRelationshipPayload = (draft) => (isValidPatientRelationship(draft ? draft.patientRelationship : undefined) ? { patientRelationship: draft.patientRelationship } : {});

// The options' words in the current language, for the Select (value -> text).
export const patientRelationshipLabels = (t) => Object.fromEntries(PATIENT_RELATIONSHIPS.map((value) => [value, t(PATIENT_RELATIONSHIP_LABEL_KEYS[value])]));

// One value's words ('' for anything that is not one of the ten, so nothing unknown is shown as if it were an answer).
export const patientRelationshipLabel = (value, t) => (isValidPatientRelationship(value) ? t(PATIENT_RELATIONSHIP_LABEL_KEYS[value]) : '');
