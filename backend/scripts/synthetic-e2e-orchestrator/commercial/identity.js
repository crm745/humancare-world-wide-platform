// The identity of one Commercial E2E run: the server-side run id (BITRIX_COMMERCIAL_E2E_RUN_ID) and the exact patient name made from it. Pure.
const crypto = require('crypto');
const { buildIdentity } = require('../identity');
const { expectedPatientName, RUN_ID_VARIABLE } = require('../../../src/modules/bitrix/commercial-e2e-identity');

function generateCommercialRunId(now = Date.now) {
  const day = new Date(now()).toISOString().slice(0, 10).replace(/-/g, '');
  return `RUN-${day}-${crypto.randomBytes(3).toString('hex')}`;
}

// A new account and phone lock per run, as for the synthetic run; only the names differ. The patient name must be EXACTLY what the server expects.
function buildCommercialIdentity(runId, phone) {
  // No password: the person registers by hand, in their own browser, and the harness never has one.
  const { password: _unused, ...base } = buildIdentity(runId, phone);
  const patientName = expectedPatientName({ [RUN_ID_VARIABLE]: runId });
  if (!patientName) throw new Error('the run id is not one the server accepts');
  return { ...base, firstName: 'E2E-TEST', lastName: `R${runId.slice(-6)}`, // a name needs a letter, and the hex tail may be all digits
     patientName, email: `e2e-commercial+${runId.toLowerCase()}@e2e-orchestrator.invalid` };
}

module.exports = { generateCommercialRunId, buildCommercialIdentity };
