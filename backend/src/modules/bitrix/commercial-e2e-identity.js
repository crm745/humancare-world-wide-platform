// IDENTITY SAFEGUARDS for Commercial (Stretcher / Wheelchair) E2E records on the SHARED Bitrix24 portal. Development and production number requests the same
// way (REQ-<1000 + id>), so a matching reference proves NOTHING about whose Deal it is. For a guarded record:
//   1. a Deal is created only after a read-only lookup of the reference clearly answers "none" (deal-worker.service.js);
//   2. the run is identified by a SERVER-SIDE setting, BITRIX_COMMERCIAL_E2E_RUN_ID (never a request body or a browser value): the stored patient name must be
//      exactly "E2E-TEST <run id>", and only one request may carry it;
//   3. an existing Deal is adopted, or written to, only after ID, Category 0, reference, this travel type's Required Service and that exact patient name are read
//      back from Bitrix24. A missing value is a mismatch.
//
// WHICH RECORDS: Commercial only. Outside explicitly configured production (common/safety/test-data-marker.js) EVERY Commercial record is guarded; in production
// only a record whose name starts with the E2E-TEST marker. Real production patients, Private Charter and every other service are not affected.
// A missing or invalid run id refuses: nothing is sent. Codes only, never a name or an id value.
const { isCommercialDealKey } = require('./bitrix-config');
const { FIELD } = require('./bitrix-deal');
const { REQUIRED_SERVICE_OPTION } = require('./bitrix-deal-commercial');
const { ACTUAL_PROFILE, ACTUAL_FIELD } = require('./bitrix-profiles');
const { dealProblem } = require('./bitrix-profile-runtime');
const { TEST_MARKER, isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { isLiveTarget } = require('../../common/safety/commercial-live-targets');

const RUN_ID_VARIABLE = 'BITRIX_COMMERCIAL_E2E_RUN_ID';
const RUN_ID = /^RUN-[A-Za-z0-9][A-Za-z0-9-]{2,39}$/; // for example RUN-20261127-001

const isGuardedRecord = (request, env = process.env) => Boolean(request && isCommercialDealKey(request.serviceKey))
  && (!isProductionDataEnvironment(env) || String(request.patientName || '').startsWith(TEST_MARKER));

// The one patient name this process may act on, or null.
function expectedPatientName(env = process.env) {
  const runId = env[RUN_ID_VARIABLE];
  return typeof runId === 'string' && RUN_ID.test(runId) ? `${TEST_MARKER} ${runId}` : null;
}

// Is the STORED record this run's? null (also for a record that is not guarded) or a code. No database, no network.
function e2eRecordProblem(request, env = process.env) {
  if (!isGuardedRecord(request, env)) return null;
  if (isLiveTarget(request, env)) return null;
  if (!env[RUN_ID_VARIABLE]) return 'e2e_run_id_missing';
  const expected = expectedPatientName(env);
  if (!expected) return 'e2e_run_id_invalid';
  return request.patientName === expected ? null : 'e2e_patient_name_mismatch';
}

// The same, and the run id belongs to ONE request only. Used before a Deal is created or adopted.
async function e2eRunProblem(prisma, request, env = process.env) {
  const problem = e2eRecordProblem(request, env);
  if (problem || !isGuardedRecord(request, env) || isLiveTarget(request, env)) return problem;
  const carriers = await prisma.serviceRequest.count({ where: { patientName: expectedPatientName(env) } });
  return carriers === 1 ? null : 'e2e_run_id_not_unique';
}

// Is `deal` (as crm.deal.get returns it) THIS run's Deal? null (also for a record that is not guarded) or a code.
function e2eDealProblem({ request, reference, dealId, deal, env = process.env }) {
  if (!isGuardedRecord(request, env)) return null;
  const record = e2eRecordProblem(request, env);
  if (record) return record;
  if (!dealId || !reference) return 'e2e_identity_incomplete';
  const problem = dealProblem(ACTUAL_PROFILE, deal, dealId, reference); // Deal ID, Category 0, exact reference
  if (problem) return `e2e_${problem}`;
  const services = [].concat(deal[FIELD.REQUIRED_SERVICE] ?? []).filter((value) => value !== false && value !== '').map(String);
  if (services.length !== 1 || services[0] !== String(REQUIRED_SERVICE_OPTION[request.serviceKey])) return 'e2e_required_service_mismatch';
  if (isLiveTarget(request, env)) {
    const dealName = deal[ACTUAL_FIELD.PATIENT_NAME];
    return typeof dealName === 'string' && typeof request.patientName === 'string' && dealName.trim() === request.patientName.trim()
      ? null
      : 'e2e_deal_patient_name_mismatch';
  }
  return deal[ACTUAL_FIELD.PATIENT_NAME] === expectedPatientName(env) ? null : 'e2e_deal_patient_name_mismatch';
}

// THE OTHER DIRECTION: a Commercial record that is NOT guarded (a real patient in configured production) must never take over a development E2E Deal that
// happens to carry the same reference. Checked before a Deal is ADOPTED; creation is not affected.
const needsAdoptionCheck = (request, env = process.env) => Boolean(request && isCommercialDealKey(request.serviceKey)) && !isGuardedRecord(request, env);

// `deal` as crm.deal.get returned it. null when it may be adopted. 'deal_unreadable' when it is not clearly the Deal asked for or its name is not text;
// 'marked_e2e_deal' when the name, trimmed and in any case, starts with the E2E-TEST marker. A Deal with no patient name is adopted as before.
function adoptionProblem(deal, dealId) {
  if (!deal || typeof deal !== 'object' || String(deal.ID) !== String(dealId)) return 'deal_unreadable';
  const name = deal[ACTUAL_FIELD.PATIENT_NAME];
  if (name === undefined || name === null || name === false) return null;
  if (typeof name !== 'string') return 'deal_unreadable';
  return name.trim().toUpperCase().startsWith(TEST_MARKER) ? 'marked_e2e_deal' : null;
}

module.exports = { RUN_ID_VARIABLE, isGuardedRecord, expectedPatientName, e2eRecordProblem, e2eRunProblem, e2eDealProblem, needsAdoptionCheck, adoptionProblem };
