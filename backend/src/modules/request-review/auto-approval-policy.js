// The rules of the automatic Private Charter approval (the policy is described at the top of auto-approval.js). Pure: nothing here reads or writes the
// database or storage. A module of its own so that the engine (auto-approval.js) and approveRequest() (request-review.service.js), which both judge
// these rules, need not import each other. It must never import either of them.
const { activeProfileName } = require('../bitrix/bitrix-profiles');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { REQUEST_STATUS, SCAN, REVIEW, ACTION } = require('./request-review.config');
const { E2E_NAME_PREFIX, FIELDS: E2E_FIXTURE_FIELDS } = require('./e2e-document-verification');

const SYNTHETIC_NAME_PREFIX = 'ZZ-SYNTHETIC';
const SYNTHETIC_ACTION_PREFIX = 'synthetic_e2e';
// The visible marker of a designated E2E test request (disjoint from the synthetic orchestrator's prefix above); defined once, beside the fixture verifier.
const E2E_MAX_MOBILES = 5;
const E2E_MOBILE = /^\+[1-9]\d{7,14}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const E2E_DATABASE = 'humancare_dev';
const ALLOWED_MIME = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const SHA256 = /^[a-f0-9]{64}$/;
const HOLD_EVENTS = new Set([ACTION.DOCUMENT_REJECTED, ACTION.DOCUMENTS_REQUESTED]);
const GENDERS = new Set(['male', 'female', 'other']);

// ---- configuration ------------------------------------------------------------------------------------------------------------------

// The designated-E2E settings. { requested, enabled, mobiles: Set, reason }. Never enabled by accident: it needs the explicit switch, a non-production
// process, a loopback humancare_dev database URL, and a valid list of designated numbers (1 to 5, E.164). A requested-but-unusable mode is NOT
// silently dropped: its reason is what the disabled configuration reports.
function e2eConfig(env = process.env) {
  const off = { requested: false, enabled: false, mobiles: new Set(), reason: 'e2e_mode_off' };
  if (env.PRIVATE_CHARTER_AUTO_APPROVE_E2E_MODE !== 'true') return off;
  const refuse = (reason) => ({ ...off, requested: true, reason });
  if (env.NODE_ENV === 'production') return refuse('e2e_refused_in_production');
  let url;
  try { url = new URL(String(env.DATABASE_URL || '')); } catch { return refuse('e2e_requires_local_dev_database'); }
  if (url.pathname.replace(/^\//, '') !== E2E_DATABASE || !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return refuse('e2e_requires_local_dev_database');
  const mobiles = String(env.PRIVATE_CHARTER_AUTO_APPROVE_E2E_MOBILES || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!mobiles.length) return refuse('e2e_mobiles_missing');
  if (mobiles.length > E2E_MAX_MOBILES || mobiles.some((m) => !E2E_MOBILE.test(m))) return refuse('e2e_mobiles_invalid');
  return { requested: true, enabled: true, mobiles: new Set(mobiles), reason: null };
}

// { enabled, from } - enabled only when the switch is exactly "true" and the start time is a valid date.
function autoApprovalConfig(env = process.env) {
  if (env.PRIVATE_CHARTER_AUTO_APPROVE !== 'true') return { enabled: false, reason: 'switch_off' };
  if (env.PRIVATE_CHARTER_REVIEW_WORKFLOW !== 'true') return { enabled: false, reason: 'review_workflow_off' };
  const raw = typeof env.PRIVATE_CHARTER_AUTO_APPROVE_FROM === 'string' ? env.PRIVATE_CHARTER_AUTO_APPROVE_FROM.trim() : '';
  const from = raw ? new Date(raw) : null;
  if (!from || Number.isNaN(from.getTime())) return { enabled: false, reason: 'start_time_missing_or_invalid' };
  // Approving genuine requests without a person on file type and structure alone is a business decision: explicit, never by default.
  const acceptsGenuine = env.PRIVATE_CHARTER_AUTO_APPROVE_ACCEPT_UNVERIFIED_CONTENT === 'true';
  const e2e = e2eConfig(env);
  if (!acceptsGenuine && !e2e.enabled) return { enabled: false, reason: e2e.requested ? e2e.reason : 'unverified_content_not_accepted' };
  const requiredDocuments = String(env.PRIVATE_CHARTER_AUTO_APPROVE_REQUIRED_DOCUMENTS || '').split(',').map((x) => x.trim()).filter(Boolean);
  return { enabled: true, from, requiredDocuments, acceptsGenuine, e2e };
}

// ---- the rules (pure) ---------------------------------------------------------------------------------------------------------------

// Fields the Private Charter validation requires at submission; read back from the stored row. [] when complete.
function missingFormFields(r) {
  const miss = [];
  if (!r.patientName || !String(r.patientName).trim()) miss.push('patientName');
  if (!(Number.isInteger(r.patientAge) && r.patientAge >= 1 && r.patientAge <= 120)) miss.push('patientAge');
  if (!GENDERS.has(r.patientGender)) miss.push('patientGender');
  if (!/^[A-Za-z]{2}$/.test(r.country || '')) miss.push('country');
  if (!r.patientContact || !String(r.patientContact).trim()) miss.push('patientContact');
  if (!r.preferredDate) miss.push('preferredDate');
  if (!r.travelType) miss.push('travelType');
  if (!r.origin || !r.destination) miss.push('route');
  // Organ Transfer does not ask Critical Level or Oxygen. Every other travel type must answer them.
  if (r.travelType !== 'organ_transfer') {
    if (!r.criticalLevel) miss.push('criticalLevel');
    if (r.oxygenRequired === null || r.oxygenRequired === undefined) miss.push('oxygenRequired');
    else if (r.oxygenRequired === true && !(Number.isInteger(r.oxygenFlowLpm) && r.oxygenFlowLpm > 0)) miss.push('oxygenFlowLpm');
  }
  return miss;
}

function documentProblem(d) {
  if (d.scanStatus !== SCAN.CLEAN) return `document_scan_${d.scanStatus}`;
  if (d.reviewStatus === REVIEW.REJECTED) return 'document_rejected';
  if (d.reviewStatus !== REVIEW.PENDING && d.reviewStatus !== REVIEW.APPROVED) return 'document_review_status_invalid';
  if (d.documentRequestId != null) return 'document_is_post_approval_request';
  if (typeof d.sha256 !== 'string' || !SHA256.test(d.sha256) || !(d.sizeBytes > 0)) return 'document_checksum_missing';
  if (!ALLOWED_MIME.has(d.mimeType)) return 'document_type_not_allowed';
  return null;
}

// -> { ok: true, pending: [documents still to approve] } | { ok: false, code }. Same input -> same answer; reads and writes nothing.
// `input`: { request, documents (ALL rows of the request), eventActions: [string], hasCase, env, config }.
// `approvalBlockers` is the existing service function (injectable for tests).
function evaluate(input, { approvalBlockers } = {}) {
  const { request, documents, eventActions = [], hasCase = false, owner = null, env = process.env, config = autoApprovalConfig(env) } = input;
  if (!config.enabled) return { ok: false, code: config.reason || 'disabled' };
  if (!request) return { ok: false, code: 'request_not_found' };
  if (request.serviceKey !== PRIVATE_CHARTER_KEY) return { ok: false, code: 'not_private_charter' };
  if (request.reviewStatus !== REQUEST_STATUS.IN_REVIEW) return { ok: false, code: 'not_in_review' };
  if (!request.createdAt || new Date(request.createdAt) < config.from) return { ok: false, code: 'before_start_time' };
  if (String(request.patientName || '').startsWith(SYNTHETIC_NAME_PREFIX) || eventActions.some((a) => String(a).startsWith(SYNTHETIC_ACTION_PREFIX))) {
    return { ok: false, code: 'synthetic_request' }; // the synthetic engine alone handles these
  }
  // Which path is this request on? A visibly marked test request may enter ONLY through the designated E2E identity; everything else is the
  // genuine path, which needs its own explicit acceptance. A designated number never produces an unmarked request.
  const marked = String(request.patientName || '').startsWith(E2E_NAME_PREFIX);
  const e2e = config.e2e || { enabled: false, mobiles: new Set() };
  const designated = Boolean(e2e.enabled && owner && typeof owner.mobile === 'string' && e2e.mobiles.has(owner.mobile));
  if (marked) {
    if (!e2e.enabled) return { ok: false, code: 'e2e_mode_off' };
    if (!designated) return { ok: false, code: 'e2e_identity_not_designated' };
  } else {
    if (designated) return { ok: false, code: 'e2e_identity_requires_test_name' };
    if (!config.acceptsGenuine) return { ok: false, code: 'unverified_content_not_accepted' };
  }
  if (activeProfileName(env) !== 'actual') return { ok: false, code: 'profile_not_actual' };
  if (request.bitrixLeadId != null) return { ok: false, code: 'has_bitrix_lead' };
  if (hasCase) return { ok: false, code: 'case_exists' };
  if (request.documentsRequestReason) return { ok: false, code: 'documents_requested' };
  if (eventActions.some((a) => HOLD_EVENTS.has(a))) return { ok: false, code: 'review_history_requires_a_person' };
  const missing = missingFormFields(request);
  if (missing.length) return { ok: false, code: `incomplete_form:${missing.join('+')}` };

  // HumanCare keeps no document type, so a required KIND can never be verified by machine: hold rather than guess.
  if (config.requiredDocuments && config.requiredDocuments.length) return { ok: false, code: 'required_document_types_unverifiable' };
  const current = documents.filter((d) => d.supersededAt == null);
  if (!current.length) return { ok: false, code: 'no_documents' };
  for (const d of current) {
    const problem = documentProblem(d);
    if (problem) return { ok: false, code: problem };
  }
  if (new Set(current.map((d) => d.sha256)).size !== current.length) return { ok: false, code: 'duplicate_document_content' };
  const blockers = approvalBlockers(request, current).filter((b) => b.code !== 'awaiting_review');
  if (blockers.length) return { ok: false, code: String(blockers[0].code) };
  return { ok: true, e2e: marked, current, pending: current.filter((d) => d.reviewStatus === REVIEW.PENDING) };
}

// ---- what was inspected ---------------------------------------------------------------------------------------------------------------
// The stored bytes are read before the approval's transaction. The engine hands the transaction a record of exactly what it read, and the
// transaction refuses when the rows under its lock are not those: a file uploaded or replaced meanwhile was never inspected, and a changed
// request was never compared with its E2E fixture. The record is held in memory only; of it, just the verifier's outcome reaches the
// "auto_approved" event.
const requestFingerprint = (r) => JSON.stringify(
  [r.patientName, r.patientAge, r.patientGender, r.origin, r.destination, r.originCityName, r.destinationCityName].map((v) => v ?? null),
);
const inspectionRecord = (request, documents, contentVerified = false) => ({
  request: requestFingerprint(request), documents: documents.map((d) => ({ id: d.id, sha256: d.sha256 })), contentVerified: contentVerified === true,
});

// null when every current document and the request are what was inspected, otherwise a short code.
function inspectionProblem(inspected, request, current) {
  if (!inspected || !Array.isArray(inspected.documents)) return 'documents_not_inspected';
  const seen = new Map(inspected.documents.map((d) => [d.id, d.sha256]));
  if (current.some((d) => seen.get(d.id) !== d.sha256)) return 'documents_changed_since_inspection';
  return inspected.request === requestFingerprint(request) ? null : 'request_changed_since_inspection';
}

// The detail of the "auto_approved" event, from the verdict reached under the lock. contentVerified needs BOTH a designated E2E request and a
// successful verifier result carried by the inspection record.
function autoApprovalEventDetail({ verdict, config, inspected }) {
  const contentVerified = verdict.e2e === true && inspected.contentVerified === true;
  return { documents: verdict.current.length, rules: 'v2', startedFrom: config.from.toISOString(), contentVerified, verified: contentVerified ? 'e2e_fixture_text_match' : 'file_type_and_structure_only', ...(contentVerified && { fields: E2E_FIXTURE_FIELDS }), ...(verdict.e2e && { e2e: true }) };
}

module.exports = { E2E_NAME_PREFIX, E2E_DATABASE, e2eConfig, autoApprovalConfig, missingFormFields, evaluate, inspectionRecord, inspectionProblem, autoApprovalEventDetail };
