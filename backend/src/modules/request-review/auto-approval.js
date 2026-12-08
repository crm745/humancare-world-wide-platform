// AUTOMATIC APPROVAL OF PRIVATE CHARTER REQUESTS: the policy. (The synthetic E2E engine is separate and stays untouched.)
// This module decides WHETHER a request may be approved without a person; approveRequest() (request-review.service.js) does the approving.
// The rules themselves are in auto-approval-policy.js, which both use; here are the file inspection, the engine and the sweep.
// Anything uncertain is left for a person.
//
// SWITCHES. Off by default. Needs all of: PRIVATE_CHARTER_AUTO_APPROVE=true, PRIVATE_CHARTER_REVIEW_WORKFLOW=true, a valid date in
// PRIVATE_CHARTER_AUTO_APPROVE_FROM, and a path to approve on: PRIVATE_CHARTER_AUTO_APPROVE_ACCEPT_UNVERIFIED_CONTENT=true (genuine requests)
// or a usable designated-E2E mode (below). If PRIVATE_CHARTER_AUTO_APPROVE_REQUIRED_DOCUMENTS names any kind, every request is held: no
// document type is stored, so a kind cannot be verified.
//
// ELIGIBILITY. A Private Charter request, "in_review", with a complete stored form, no Bitrix Lead, no Case, no synthetic marker, and no
// history of a rejected document or a request for more documents. It has at least one current document, and no two have the same content.
//   cutoff    created at or after PRIVATE_CHARTER_AUTO_APPROVE_FROM. Set it to go-live: whatever is older stays with people.
//   profile   BITRIX_DEAL_PROFILE=actual, so the Deal event is stamped for the actual pipeline. An unstamped event counts as test only.
//   Run ID    where private-charter-identity.js requires a signed Run ID binding (outside production data, and for listed test accounts), a
//             request without a verified one is refused. An invalid binding is refused anywhere.
//
// GENUINE OR DESIGNATED E2E. The two paths never mix.
//   genuine   no E2E_NAME_PREFIX on the patient name, owner not a designated number, and unverified content explicitly accepted.
//   E2E       PRIVATE_CHARTER_AUTO_APPROVE_E2E_MODE=true with 1 to 5 E.164 numbers in PRIVATE_CHARTER_AUTO_APPROVE_E2E_MOBILES (test numbers only).
//             Refused under NODE_ENV=production, and unless DATABASE_URL is humancare_dev on loopback and SELECT DATABASE() agrees. The owner must
//             be a designated number AND the name must carry the prefix: either one alone is held. Every document must also be this patient's
//             fictional fixture (e2e-document-verification.js). All the other rules here still apply.
//
// DOCUMENTS AND INTEGRITY. Each current document is scanned clean, pending or approved, not an upload for a post-approval document request, of
// an allowed type, with a recorded SHA-256 and size. The engine then reads the stored bytes through the checksum-verified reader: the real
// type must match the recorded one and the structure must be valid. approveRequest() checks every file against its size and SHA-256 again.
//   uninspected or new files are refused: a clean scan and a database row say nothing about these checks. The engine passes approveRequest()
//   a record of the document ids, checksums and key request fields it inspected. No record, a current document that is not in it, a changed
//   checksum or a changed request means refusal; a later pass can inspect the new state.
//
// EXISTING CASE. Automatic mode only opens a new Case. One that already exists (for example from the earlier open-at-submission flow) has a
// history these rules did not judge, so a person decides; an Admin approval reuses it.
//
// DECIDED UNDER THE LOCK. The engine's first evaluate() is only a filter: uploads, Admin decisions and configuration can change after it.
// approveRequest() therefore locks the request row, re-reads everything and applies evaluate() again with the same `env`, plus the Run ID,
// E2E database and inspection checks. That answer is the one that counts. (An already approved request just returns its Case.)
//
// ATOMICITY. One transaction holds the pending documents' approvals and their events, the Case and its copies of the documents, the request's
// approval and its events (including "auto_approved"), and the Deal link and outbox event. All commit or none do. Bitrix is not called in it.
// Document auto-sharing stays outside it: after commit and best-effort.
//
// WHAT "APPROVED" MEANS. A document approved here passed malware, file type, structure and integrity checks, NOT clinical or Operations
// verification: nobody has judged that it is the right document or that its contents are true or medically sufficient. The "auto_approved"
// event records contentVerified: false, or true only when the E2E fixture verifier passed every document (a test-data match, nothing
// clinical). Operations must still review the Deal and its documents; nothing here does or records that review.
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { REQUEST_STATUS } = require('./request-review.config');
const { detectFileType } = require('../documents/file-type');
const { requireRunBinding } = require('../bitrix/private-charter-identity');
const {
  E2E_NAME_PREFIX, E2E_DATABASE, e2eConfig, autoApprovalConfig, missingFormFields, evaluate, inspectionRecord, inspectionProblem, autoApprovalEventDetail,
} = require('./auto-approval-policy');

const SWEEP_LIMIT = 20;
const MIME_OF_TYPE = Object.freeze({ pdf: 'application/pdf', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' });

// ---- the stored bytes (async: reads storage) ------------------------------------------------------------------------------------------
// -> null when the file is what it says it is and well-formed, otherwise a short code. Reads through the existing checksum-verified reader, so a file that
// changed since it was scanned is refused too. Never throws.
// `inspectStoredDocument` also hands back the verified bytes and the REAL type (from the bytes) so a later step does not read the file twice.
async function inspectStoredDocument(document, { readFile, validateStructure } = {}) {
  let bytes;
  try {
    bytes = await readFile(document);
  } catch (err) {
    return { problem: `document_unreadable:${codeOf(err)}` };
  }
  const type = detectFileType(bytes);
  if (!type) return { problem: 'document_type_unverifiable' };
  if (MIME_OF_TYPE[type] !== document.mimeType) return { problem: 'document_type_mismatch' };
  let problem;
  try {
    problem = await validateStructure(type, bytes);
  } catch {
    return { problem: 'document_structure_unverifiable' };
  }
  if (problem) return { problem: `document_structure_invalid:${String(problem.code || 'invalid').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 30)}` };
  return { problem: null, bytes, type };
}

async function verifyStoredDocument(document, deps) {
  return (await inspectStoredDocument(document, deps)).problem;
}

// ---- the engine ---------------------------------------------------------------------------------------------------------------------

const codeOf = (err) => String((err && (err.publicCode || err.code || err.statusCode)) || 'error').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 40);

function createAutoApproval(deps = {}) {
  const env = deps.env || process.env;
  const log = deps.log || console;
  const getPrisma = () => deps.prisma || require('../../db/prisma').prisma;
  const getServices = () => deps.services || require('./request-review.service');
  const readFile = (document) => (deps.readFile || require('./request-review.files').readVerifiedFile)(document);
  const verifyFixture = (args) => (deps.verifyFixture || require('./e2e-document-verification').verifyE2EFixture)(args);
  const validateStructure = (type, bytes) => (deps.validateStructure || require('../../storage/structure').validateStructure)(type, bytes);

  let databaseConfirmed = false;
  // E2E requests only: the live server itself must say it is humancare_dev (the URL alone is not trusted).
  async function confirmDatabase(prisma) {
    if (databaseConfirmed) return true;
    try {
      const rows = await prisma.$queryRaw`SELECT DATABASE() AS db`;
      databaseConfirmed = Boolean(rows && rows[0] && rows[0].db === E2E_DATABASE);
    } catch {
      databaseConfirmed = false;
    }
    return databaseConfirmed;
  }

  async function load(prisma, requestId, config) {
    const request = await prisma.serviceRequest.findUnique({ where: { id: requestId } });
    if (!request) return null;
    // The owner's number is only needed (and only read) when the designated-E2E mode is on.
    const owner = config.e2e && config.e2e.enabled ? await prisma.user.findUnique({ where: { id: request.userId }, select: { mobile: true } }) : null;
    const [documents, events, caseRecord] = await Promise.all([
      prisma.requestDocument.findMany({ where: { serviceRequestId: requestId }, orderBy: { id: 'asc' } }),
      prisma.requestEvent.findMany({ where: { serviceRequestId: requestId }, select: { action: true } }),
      prisma.case.findUnique({ where: { serviceRequestId: requestId } }),
    ]);
    return { request, documents, owner, eventActions: events.map((e) => e.action), hasCase: Boolean(caseRecord) };
  }

  // Never throws: the callers (the upload response, the scan job) must not be affected.
  async function processRequest(rawRequestId) {
    try {
      const config = autoApprovalConfig(env);
      if (!config.enabled) return { outcome: 'disabled' };
      const requestId = Number(rawRequestId);
      if (!Number.isInteger(requestId) || requestId < 1) return { outcome: 'bad_request_id' };
      const prisma = getPrisma();
      const { approveRequest, approvalBlockers } = getServices();
      const loaded = await load(prisma, requestId, config);
      if (!loaded) return { outcome: 'held', code: 'request_not_found' };
      const verdict = evaluate({ ...loaded, env, config }, { approvalBlockers });
      if (!verdict.ok) return { outcome: 'held', code: verdict.code };
      if (verdict.e2e && !(await confirmDatabase(prisma))) return { outcome: 'held', code: 'database_not_identified' };
      // Checked here so that nothing (not even a document review) is written for a request approveRequest would refuse.
      const run = await requireRunBinding(prisma, loaded.request, env);
      if (run.status === 'invalid') return { outcome: 'held', code: run.code };
      // The cheap rules passed; now the stored bytes themselves. Any file that cannot be read or verified holds the whole request for a person.
      // For the designated E2E identity ONLY, the content itself is then checked: each document must be this patient's fictional fixture. The result of
      // the verifier is kept; contentVerified below is derived from those results and nowhere else.
      const contentResults = [];
      for (const document of verdict.current) {
        const inspected = await inspectStoredDocument(document, { readFile, validateStructure });
        if (inspected.problem) return { outcome: 'held', code: inspected.problem };
        if (verdict.e2e) {
          const result = await verifyFixture({ bytes: inspected.bytes, type: inspected.type, request: loaded.request });
          if (!result || result.verified !== true) return { outcome: 'held', code: `e2e_document_content_unverified:${String((result && result.code) || 'unknown').slice(0, 60)}` };
          contentResults.push(result);
        }
      }
      const contentVerified = verdict.e2e === true && contentResults.length === verdict.current.length && contentResults.length > 0 && contentResults.every((r) => r.verified === true);

      const stage = 'request_approval';
      try {
        // Every rule above is judged again inside this call, under the request's row lock and with the same `env`.
        const result = await approveRequest({
          requestId, adminId: null, actorType: 'system', autoApproveDocuments: true, env, inspected: inspectionRecord(loaded.request, verdict.current, contentVerified),
        });
        if (result && result.alreadyApproved) return { outcome: 'already_approved' };
        return { outcome: 'approved' };
      } catch (err) {
        // A blocker found inside the approval (a person rejected a file meanwhile, a file changed, storage unreachable) leaves the
        // request in review exactly as it was; nothing partial can exist because the approval is one transaction.
        const blocker = err && Array.isArray(err.blockers) && err.blockers[0] ? `: ${codeOf({ code: err.blockers[0].code })}` : '';
        log.warn(`[auto-approval] request ${requestId}: ${stage} did not complete (${codeOf(err)}${blocker}); left for review.`);
        return { outcome: 'held', code: codeOf(err), stage };
      }
    } catch (err) {
      log.warn(`[auto-approval] unexpected error (${codeOf(err)}).`);
      return { outcome: 'error', code: codeOf(err) };
    }
  }

  // The periodic pass: only requests that could qualify are even looked at (in review, no Case, created after the start time).
  // The passes take turns: each starts after the last request the previous one looked at (by id, which is unique) and wraps around to the
  // oldest, so requests that stay held never keep newer ones waiting for good, and each is looked at again on a later turn. Kept in memory
  // only: after a restart the turns begin at the oldest again (nothing is lost, the database says what is still waiting).
  let sweepCursor = 0;
  async function sweep({ limit = SWEEP_LIMIT } = {}) {
    try {
      const config = autoApprovalConfig(env);
      if (!config.enabled) return { processed: 0, results: [] };
      const prisma = getPrisma();
      const where = { serviceKey: PRIVATE_CHARTER_KEY, reviewStatus: REQUEST_STATUS.IN_REVIEW, createdAt: { gte: config.from }, bitrixLeadId: null, case: { is: null } };
      const results = [];
      // A request held for its Run ID binding takes none of the `limit` places: the pass reads on past it.
      const start = sweepCursor;
      // One circle at most: from the start to the newest, then from the oldest back up to the start. No request is taken twice in a pass.
      for (let after = start, wrapped = false; results.length < limit;) {
        const page = await prisma.serviceRequest.findMany({
          where: { ...where, ...(after && { id: { gt: after } }) },
          select: { id: true, userId: true, referenceNumber: true }, orderBy: { id: 'asc' }, take: limit,
        });
        for (const candidate of page) {
          if (results.length >= limit || (wrapped && candidate.id > start)) break;
          sweepCursor = candidate.id; // moved first: a request that makes the pass fail is not where the next one starts again
          if ((await requireRunBinding(prisma, candidate, env)).status === 'invalid') continue;
          results.push({ requestId: candidate.id, ...(await processRequest(candidate.id)) });
        }
        const atEnd = page.length < limit;
        if (wrapped && (atEnd || page[page.length - 1].id >= start)) break;
        if (!atEnd) after = page[page.length - 1].id;
        else if (start) { after = 0; wrapped = true; } else break;
      }
      return { processed: results.length, results };
    } catch {
      return { processed: 0, results: [] };
    }
  }

  return { processRequest, sweep };
}

let shared = null;
const engine = () => shared || (shared = createAutoApproval());
const autoApproveIfEligible = (requestId) => engine().processRequest(requestId);
const sweepAutoApprovals = (options) => engine().sweep(options);

module.exports = { E2E_NAME_PREFIX, E2E_DATABASE, inspectionRecord, inspectionProblem, autoApprovalEventDetail, e2eConfig, autoApprovalConfig, evaluate, missingFormFields, inspectStoredDocument, verifyStoredDocument, createAutoApproval, autoApproveIfEligible, sweepAutoApprovals, SWEEP_LIMIT };
