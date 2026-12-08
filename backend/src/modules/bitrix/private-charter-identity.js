// IDENTITY of a PRIVATE CHARTER Deal on the SHARED Bitrix24 portal. Older development Cases are numbered like production's (new ones have their own block, common/safety/case-reference.js), so a matching
// reference does not prove whose Deal it is. Before a Deal is ADOPTED (reconciliation, manual recovery) or a document is ATTACHED to it, the Deal read from
// Bitrix24 must have: the expected ID, the pipeline's category, the exact Case reference, no other service's "Required Service", the request's own patient name
// and, when the request has one, its contact number. A missing value is a mismatch. Patient names are only ever COMPARED, never changed or prefixed.
//
// RUN ID BINDING (test runs). An operator may bind a Run ID to ONE request before it is approved (scripts/private-charter-run-bind.js). The binding is a
// request_events row signed with BITRIX_PRIVATE_CHARTER_RUN_SECRET over the database name, request, request reference, owner and Run ID. The Deal of a bound
// request carries the signed tag in Bitrix24's external-source fields (ORIGINATOR_ID / ORIGIN_ID), and only a Deal with exactly that tag is accepted for it.
// An unbound request never accepts a tagged Deal. A binding that cannot be verified (no secret, bad signature, two of them) refuses everything.
// A binding only ADDS restrictions: it enables nothing. Codes only, never a name, number, tag or secret.
//
// WHERE A BINDING IS REQUIRED (approval and Deal creation refuse without one): everywhere that is not a configured production-data environment
// (common/safety/test-data-marker.js), and in production for the accounts listed in BITRIX_PRIVATE_CHARTER_TEST_OWNER_IDS (user ids, comma separated).
// A list that cannot be read refuses every unbound request. The patient name plays no part.
const crypto = require('crypto');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { FIELD } = require('./bitrix-deal');
const { ACTUAL_FIELD, PROFILE_ACTUAL, PROFILE_TEST } = require('./bitrix-profiles');
const { dealProblem } = require('./bitrix-profile-runtime');
const { serviceValueProblem } = require('./deal-document-safeguards');
const { isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { normalizeMobile } = require('../../common/utils/phone');

const RUN_ACTION = 'private_charter_run_bound';
const SECRET_VARIABLE = 'BITRIX_PRIVATE_CHARTER_RUN_SECRET';
const MIN_SECRET_LENGTH = 32;
const RUN_ID = /^RUN-[A-Za-z0-9][A-Za-z0-9-]{2,39}$/; // for example RUN-20261207-001
const RUN_ORIGINATOR = 'HUMANCARE-E2E-RUN';
const TEST_OWNERS_VARIABLE = 'BITRIX_PRIVATE_CHARTER_TEST_OWNER_IDS';

const secretOf = (env) => {
  const secret = env && env[SECRET_VARIABLE];
  return typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH ? secret : null;
};

function databaseOf(env) {
  try { return decodeURIComponent(new URL(String(env.DATABASE_URL)).pathname.replace(/^\//, '')).toLowerCase() || null; } catch { return null; }
}

const sign = (secret, { database, request, runId }) => crypto.createHmac('sha256', secret)
  .update(`pc-run-v1|db=${database}|request=${request.id}|reference=${request.referenceNumber}|owner=${request.userId}|run=${runId}`)
  .digest('hex');

// The `detail` of a new binding event. The caller has checked the secret, the database name and the Run ID.
const buildRunBinding = ({ env, request, runId }) => ({ v: 1, runId, sig: sign(secretOf(env), { database: databaseOf(env), request, runId }) });

function sameHex(a, b) {
  if (typeof a !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/.test(a)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

// -> { status: 'none' } | { status: 'bound', runId, tag } | { status: 'invalid', code }. A database error is thrown, never read as "not bound".
async function readRunBinding(prisma, request, env = process.env) {
  const events = await prisma.requestEvent.findMany({ where: { serviceRequestId: request.id, action: RUN_ACTION }, orderBy: { id: 'asc' } });
  if (!events.length) return { status: 'none' };
  const invalid = (code) => ({ status: 'invalid', code });
  const secret = secretOf(env);
  if (!secret) return invalid('run_secret_missing');
  const database = databaseOf(env);
  const detail = events.length === 1 ? events[0].detail : null;
  if (!database || !detail || detail.v !== 1 || !RUN_ID.test(String(detail.runId))) return invalid('run_binding_invalid');
  if (!sameHex(detail.sig, sign(secret, { database, request, runId: detail.runId }))) return invalid('run_binding_invalid');
  return { status: 'bound', runId: detail.runId, tag: `${detail.runId}:${detail.sig.slice(0, 32)}` };
}

// Why an UNBOUND request may not go on here, or null when no binding is needed.
function unboundProblem(request, env) {
  if (!isProductionDataEnvironment(env)) return 'run_binding_required';
  const owners = String(env[TEST_OWNERS_VARIABLE] ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  if (owners.some((value) => !/^[1-9]\d{0,9}$/.test(value))) return 'test_owner_list_invalid';
  return owners.includes(String(request.userId)) ? 'run_binding_required' : null;
}

// readRunBinding plus the requirement above: used where a Deal is about to come into being (approval, creation). Same shape.
async function requireRunBinding(prisma, request, env = process.env) {
  const run = await readRunBinding(prisma, request, env);
  if (run.status !== 'none') return run;
  const code = unboundProblem(request, env);
  return code ? { status: 'invalid', code } : run;
}

// What a new Deal carries for its binding: nothing for an unbound request, so its payload is exactly as before.
const runDealFields = (run) => (run.status === 'bound' ? { ORIGINATOR_ID: RUN_ORIGINATOR, ORIGIN_ID: run.tag } : {});

// COMPARISON ONLY: nothing here is ever stored or sent. Names tolerate Unicode composition and whitespace; case, accents and word order count.
const canonicalName = (value) => (typeof value === 'string' ? value.normalize('NFC').replace(/\s+/g, ' ').trim() : '');
const digits = (value) => value.replace(/\D/g, '');
// A leading "00" is the international prefix. Two numbers that both parse are compared as E.164; otherwise their digits must be identical. A country code is
// never guessed, so a national number never equals an international one.
const phoneText = (value) => (typeof value === 'string' ? value.trim().replace(/^00/, '+') : '');
function samePhone(expected, actual) {
  const [a, b] = [phoneText(expected), phoneText(actual)];
  const [x, y] = [normalizeMobile(a), normalizeMobile(b)];
  if (x && y) return x.e164 === y.e164;
  return digits(a) !== '' && digits(a) === digits(b);
}

// null when `deal` (as crm.deal.get returns it) is this Private Charter Case's own Deal, otherwise a short code. `run` is what readRunBinding answered.
function privateCharterDealProblem({ profile, caseRecord, dealId, deal, run }) {
  const request = caseRecord && caseRecord.serviceRequest;
  if (!request || request.serviceKey !== PRIVATE_CHARTER_KEY) return 'not_private_charter';
  if (!run || run.status === 'invalid') return (run && run.code) || 'run_binding_unread';
  if (!profile || (profile.name !== PROFILE_ACTUAL && profile.name !== PROFILE_TEST)) return 'category_unknown';
  if (!dealId || !caseRecord.referenceNumber) return 'identity_incomplete';
  const base = dealProblem(profile, deal, dealId, caseRecord.referenceNumber); // Deal ID, category, exact Case reference
  if (base) return base;

  // The established rule (deal-document-safeguards.js): Private Charter's value or nothing, never another service's.
  const service = serviceValueProblem(PRIVATE_CHARTER_KEY, deal);
  if (service) return service;
  const test = profile.name === PROFILE_TEST;

  const name = canonicalName(request.patientName) || canonicalName(caseRecord.patientName);
  if (!name || canonicalName(deal[test ? FIELD.PATIENT_NAME : ACTUAL_FIELD.PATIENT_NAME]) !== name) return 'patient_name_mismatch';
  const contact = phoneText(request.patientContact);
  if (digits(contact) && !samePhone(contact, deal[test ? FIELD.PATIENT_MOBILE : ACTUAL_FIELD.CONTACT_NUMBER])) return 'contact_number_mismatch';

  if (run.status === 'bound') return deal.ORIGINATOR_ID === RUN_ORIGINATOR && deal.ORIGIN_ID === run.tag ? null : 'run_binding_mismatch';
  return deal.ORIGINATOR_ID === RUN_ORIGINATOR ? 'deal_belongs_to_test_run' : null;
}

// For a Deal the caller has just read: the stored binding, then the identity. null or a short code. A database error is thrown.
// 'run_secret_missing' is a configuration fault of this process, not a finding about the Deal: callers try again later.
async function privateCharterReadProblem({ prisma, env, profile, caseRecord, dealId, deal }) {
  const request = caseRecord && caseRecord.serviceRequest;
  if (!request) return 'not_private_charter';
  const run = await readRunBinding(prisma, request, env);
  return privateCharterDealProblem({ profile, caseRecord, dealId, deal, run });
}

module.exports = {
  TEST_OWNERS_VARIABLE, requireRunBinding, canonicalName, samePhone, privateCharterReadProblem,
  RUN_ACTION, SECRET_VARIABLE, RUN_ID, RUN_ORIGINATOR, secretOf, databaseOf, buildRunBinding, readRunBinding, runDealFields, privateCharterDealProblem,
};
