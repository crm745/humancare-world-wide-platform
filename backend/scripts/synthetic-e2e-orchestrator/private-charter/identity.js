// Ordinary fictional patient identity for Private Charter E2E runs.
// NEVER adds synthetic prefixes (such as ZZ-SYNTHETIC or E2E-TEST) and preserves the exact patient name entered.
const crypto = require('crypto');

const FORBIDDEN_PREFIXES = ['ZZ-SYNTHETIC', 'E2E-TEST'];
const DEFAULT_PATIENT_NAMES = Object.freeze([
  'Aarav Mehta',
  'Kavya Deshmukh',
  'Rohan Kulkarni',
  'Meera Nair',
]);

function generatePrivateCharterRunId(now = Date.now) {
  const day = new Date(now()).toISOString().slice(0, 10).replace(/-/g, '');
  return `RUN-${day}-${crypto.randomBytes(3).toString('hex')}`;
}

function assertOrdinaryPatientName(patientName) {
  const name = typeof patientName === 'string' ? patientName.replace(/\s+/g, ' ').trim() : '';
  if (!name || name.length < 3) throw new Error('patientName must be an ordinary non-empty name');
  const upper = name.toUpperCase();
  for (const prefix of FORBIDDEN_PREFIXES) {
    if (upper.startsWith(prefix)) {
      throw new Error(`Private Charter E2E patientName must not use synthetic prefix "${prefix}"`);
    }
  }
  return name;
}

function buildPrivateCharterIdentity({ runId, phone, patientName = null } = {}) {
  if (!runId) throw new Error('runId is required');
  if (typeof phone !== 'string' || !/^\+[1-9]\d{6,14}$/.test(phone)) {
    throw new Error('phone must be a valid E.164 test phone number');
  }
  const chosenName = patientName
    ? assertOrdinaryPatientName(patientName)
    : DEFAULT_PATIENT_NAMES[crypto.randomInt(0, DEFAULT_PATIENT_NAMES.length)];
  const parts = chosenName.split(' ');
  const firstName = parts[0];
  const lastName = parts.slice(1).join(' ') || 'Sharma';
  const slug = runId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
  return {
    runId,
    firstName,
    lastName,
    patientName: chosenName,
    email: `patient.${slug}@pc-e2e.invalid`,
    mobile: phone,
    password: `PcE2e-${crypto.randomBytes(9).toString('base64url')}-1!`,
  };
}

module.exports = {
  FORBIDDEN_PREFIXES,
  DEFAULT_PATIENT_NAMES,
  generatePrivateCharterRunId,
  assertOrdinaryPatientName,
  buildPrivateCharterIdentity,
};
