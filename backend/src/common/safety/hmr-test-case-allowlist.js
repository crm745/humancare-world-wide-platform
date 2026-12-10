// A narrow, explicit exception to the E2E-TEST marker rule for HUMAN MORTAL REMAINS ONLY (serviceKey "mortal").
//
// Outside explicitly configured production data (common/safety/test-data-marker.js) only a record whose patient name starts with E2E-TEST may be processed, because the Bitrix24
// portal is shared. An operator may want to run ONE real, personally owned HMR Case through the quotation-detection / synchronization and automatic-publication
// paths without switching on BITRIX_PRODUCTION_DATA_ENABLED, which would open every real patient. This module is that exception and nothing more:
//   Deal CREATION is deliberately NOT covered: it keeps the original marker protection (deal-worker.service.js, deal-outbox.store.js are untouched).
//
//   BITRIX_MORTAL_REMAINS_TEST_CASES   "<case id>:<reference>[,<case id>:<reference>]" (at most MAX_ENTRIES), e.g. "24:REQ-1024"
//
//   * BOTH the Case id and its exact reference number must match, so the same id in another database (a development copy) never matches by accident.
//   * The request must be a Human Mortal Remains one. Nothing here is read for Private Charter, Commercial or HMR document sharing: they keep calling testMarkerProblem.
//   * Strict, nothing repaired: any entry that is not exactly "<positive integer>:<REQ-digits>" (no spaces, no empty entry, no duplicate id, too many entries) makes the
//     WHOLE value invalid, and an invalid or absent value allows nothing.
//   * It lifts ONLY the marker rule. Every other check of those paths (Category 16, the Deal reference, the Required Service, the Quoted stage, the PDF, the scan,
//     amount, currency, checksum, eligibility, revision, invoice protection and the auto-publish activation cutoff) is untouched.
const { testMarkerProblem } = require('./test-data-marker');

const VARIABLE = 'BITRIX_MORTAL_REMAINS_TEST_CASES';
const MAX_ENTRIES = 3;
const ENTRY = /^([1-9]\d{0,9}):(REQ-\d{1,12})$/;
const MORTAL_SERVICE_KEY = 'mortal';

/** The allowlisted Cases as [{ caseId, reference }], or [] when the value is absent or ANY part of it is invalid. */
function hmrTestCases(env = process.env) {
  const text = env && env[VARIABLE];
  if (typeof text !== 'string' || text === '') return [];
  const parts = text.split(',');
  if (parts.length > MAX_ENTRIES) return [];
  const entries = [];
  for (const part of parts) {
    const match = ENTRY.exec(part);
    if (!match) return [];
    const caseId = Number(match[1]);
    if (!Number.isSafeInteger(caseId) || entries.some((e) => e.caseId === caseId)) return [];
    entries.push({ caseId, reference: match[2] });
  }
  return entries;
}

/** Is this exact Human Mortal Remains Case (id AND reference, on both the Case and its request) explicitly allowlisted? */
function isHmrTestCase(caseRecord, request, env = process.env) {
  if (!caseRecord || !request || request.serviceKey !== MORTAL_SERVICE_KEY) return false;
  return hmrTestCases(env).some((e) => e.caseId === caseRecord.id && e.reference === caseRecord.referenceNumber && e.reference === request.referenceNumber);
}

/** testMarkerProblem for a Human Mortal Remains path: null for an allowlisted Case, otherwise exactly the normal answer. */
function hmrTestMarkerProblem(caseRecord, request, env = process.env) {
  return isHmrTestCase(caseRecord, request, env) ? null : testMarkerProblem(request && request.patientName, env);
}

/** SQL for the candidate queries: `OR (c.id = ? AND c.reference_number = ? AND sr.reference_number = ?)` per allowlisted Case, and its parameters. Empty when none. */
function hmrTestCaseSql(env = process.env) {
  const cases = hmrTestCases(env);
  return {
    sql: cases.map(() => ' OR (c.id = ? AND c.reference_number = ? AND sr.reference_number = ?)').join(''),
    params: cases.flatMap((e) => [e.caseId, e.reference, e.reference]),
  };
}

module.exports = { VARIABLE, MAX_ENTRIES, hmrTestCases, isHmrTestCase, hmrTestMarkerProblem, hmrTestCaseSql };
