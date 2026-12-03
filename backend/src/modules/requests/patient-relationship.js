// The optional "Relationship to Patient" of a request: who the person asking is, to the patient (Self, Father, Mother ...). Pure: no database, no network.
//
// It applies to FIVE services only: Ground Ambulance, Teleconsultation, Home Healthcare, Medical Value Travel and Marine Medical Safety. Each of those validators calls
// validatePatientRelationship() and puts the result in the data it returns; createRequest (requests.service.js) then writes it to service_requests.patient_relationship.
// Every other service (Private Charter, Commercial Air, Mortal Remains, Corporate Medical Solutions, Hospitalization, the older Air key) does not call it and does not know
// the field: its validators, its writes and its responses are exactly what they were.
//
// Optional on purpose: an older app build never sends it, so a missing or null value is fine (stored as NULL). A value that is sent must be one of the approved ones.

const { isGroundKey } = require('../../common/constants/request.constants');

// The approved values, in the order the app shows them. They are stored exactly as written here (VARCHAR(32)).
const PATIENT_RELATIONSHIPS = Object.freeze(['Self', 'Father', 'Mother', 'Brother', 'Sister', 'Spouse', 'Son', 'Daughter', 'Friend', 'Other']);

// The service keys of the five approved services (Ground Ambulance is matched the way the rest of the backend matches it: ground, ground_...).
const PATIENT_RELATIONSHIP_SERVICE_KEYS = Object.freeze(['tele', 'homecare', 'medvalue', 'marine']);
const supportsPatientRelationship = (serviceKey) => isGroundKey(serviceKey) || PATIENT_RELATIONSHIP_SERVICE_KEYS.includes(serviceKey);

// { value } (null when none was sent) or { error }. The message follows the other "must be one of" messages (code choice_invalid, field patientRelationship).
function validatePatientRelationship(body) {
  const raw = body ? body.patientRelationship : undefined;
  if (raw === undefined || raw === null) return { value: null };
  if (typeof raw !== 'string' || !PATIENT_RELATIONSHIPS.includes(raw.trim())) {
    return { error: `patientRelationship must be one of: ${PATIENT_RELATIONSHIPS.join(', ')}` };
  }
  return { value: raw.trim() };
}

module.exports = { PATIENT_RELATIONSHIPS, PATIENT_RELATIONSHIP_SERVICE_KEYS, supportsPatientRelationship, validatePatientRelationship };
