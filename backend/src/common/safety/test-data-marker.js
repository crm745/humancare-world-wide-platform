// May this patient's data be shared with Bitrix24 (or a quotation published automatically) from THIS environment?
//
// The Bitrix24 portal is shared by development and production, so outside production only synthetic records may be used: the patient name must start with
// the visible marker "E2E-TEST". Production is never inferred from one value. It needs ALL of:
//   NODE_ENV exactly "production"  AND  BITRIX_PRODUCTION_DATA_ENABLED exactly "true"  AND  a database that is not one of the development / test databases.
// Anything else (unset, misspelled, production NODE_ENV without the switch, the switch without NODE_ENV) is a development environment: the marker is
// required. Pure: no database, no network. The marker is a label, not proof: it cannot show that a file's content is synthetic.
const { DEVELOPMENT_DATABASES } = require('./development-databases');

const TEST_MARKER = 'E2E-TEST'; // the same visible marker the synthetic end-to-end tooling uses (request-review/e2e-document-verification.js)
const PRODUCTION_SWITCH = 'BITRIX_PRODUCTION_DATA_ENABLED';
const NON_PRODUCTION_DATABASES = new Set([...DEVELOPMENT_DATABASES, 'humancare_test']);

function databaseName(env) {
  try { return decodeURIComponent(new URL(String(env.DATABASE_URL)).pathname.replace(/^\//, '')).toLowerCase(); } catch { return null; }
}

function isProductionDataEnvironment(env = process.env) {
  return env.NODE_ENV === 'production' && env[PRODUCTION_SWITCH] === 'true' && !NON_PRODUCTION_DATABASES.has(databaseName(env));
}

// null when this patient's records may be used here, otherwise 'test_marker_required'.
function testMarkerProblem(patientName, env = process.env) {
  if (isProductionDataEnvironment(env)) return null;
  return typeof patientName === 'string' && patientName.startsWith(TEST_MARKER) ? null : 'test_marker_required';
}

module.exports = { TEST_MARKER, PRODUCTION_SWITCH, isProductionDataEnvironment, testMarkerProblem };
