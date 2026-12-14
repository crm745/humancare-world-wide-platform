// AUTOMATIC sharing of Home Healthcare (HHC) Medical Reports with the request's Bitrix24 Deal (Category 22). HHC has no manual Admin sharing.
// Separate from Private Charter, Commercial and HMR automatic sharing, which are untouched.
//
// SWITCHES (OFF by default):
//   BITRIX_HOMECARE_DOCUMENT_AUTO_SHARE_ENABLED    must be exactly "true"
//   BITRIX_HOMECARE_DOCUMENT_AUTO_SHARE_ADMIN_ID   positive whole number naming the active Admin account the system acts under
//   BITRIX_HOMECARE_DOCUMENT_AUTO_SHARE_FROM       activation cutoff (exact UTC timestamp); reports uploaded before it are never shared
// Also requires BITRIX_SYNC_ENABLED=true, BITRIX_HOMECARE_DEAL_ENABLED=true and the verified Category 22 Documents field on the HHC profile
// (documents_share in deal-services.js). While that field is unset, nothing is shared.
//
// WHEN. A report is shared only once the request is approved, the Case is open and the Deal is verified ("synced" with its ID). The Deal is created after
// approval, so:
//   sweepHhcAutoShare()     run before every document-worker pass; it covers reports scanned before approval or before the Deal existed
//   afterHomecareUpload()   after a report upload, for a request whose Deal is already verified
// VISIBILITY. Each sweep logs its counts when they change. A gate that blocks a switched-on automation is alerted once per reason. A refusal the file itself
// causes (PERMANENT_REFUSALS) is audited, alerted once and not tried again. Any other failure keeps being retried and is alerted after ALERT_AFTER passes.
// Ownership, clean scan, SHA-256, idempotency, duplicate content and revocation are enforced inside authorizeShare -> authorizeCaseDocument, and the
// document worker re-checks them and reads the Deal before any upload.
const { prisma: defaultPrisma } = require('../../db/prisma');
const { TEST_MARKER, isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { HOMECARE_SERVICE_KEY, isHomecareDocumentAutoShareRequested, homecareDocumentAutoShareAdminId, homecareDocumentAutoShareFrom } = require('./bitrix-config');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { makeNotifier } = require('./deal-document-notify');
const { PROFILE_HHC, HOMECARE_PROFILE } = require('./bitrix-profiles');
const { serviceCapabilityStatus } = require('./deal-services');
const { MEDICAL_REPORT_TYPE } = require('./deal-document-safeguards');
const { adminProblem } = require('./deal-document-auto-share');
const { SYNTHETIC_IDENTITY_PREFIX } = require('./deal-outbox.store');

const CLOSED_STATUSES = ['completed', 'cancelled'];
const SWEEP_LIMIT = 20;
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const codeOf = (err) => (err && ((typeof err.publicCode === 'string' && SAFE_CODE.test(err.publicCode) && err.publicCode) || (typeof err.code === 'string' && SAFE_CODE.test(err.code) && err.code) || (typeof err.name === 'string' && SAFE_CODE.test(err.name) && err.name))) || 'error';

const ALERT_AFTER = 5;
const PERMANENT_REFUSALS = Object.freeze(['unsupported_type', 'ownership_unverified']);
const REFUSAL_ENTITY = 'hhc_auto_share'; // entityId = the Case document id
const REFUSED_ACTION = 'bitrix.deal.document.auto_share_refused';
const FAILING_ACTION = 'bitrix.deal.document.auto_share_failing';

// What this process has already said, so a 30 second job does not repeat it. A restart only repeats log lines: the audit key stops a second alert per document.
const newSweepState = () => ({ gateCode: null, summary: null, failures: new Map(), sweepFailures: 0 });
const processState = newSweepState();

function buildContext(overrides = {}) {
  const ctx = { prisma: defaultPrisma, env: process.env, now: () => new Date(), log: console, authorize: null, state: processState, ...overrides };
  if (!ctx.notify) ctx.notify = makeNotifier({ env: ctx.env });
  return ctx;
}

// An [ALERT] line and the optional Operations e-mail. Identifiers and codes only.
async function alertOperations(ctx, text) {
  ctx.log.error(`[ALERT] Home Healthcare automatic document sharing: ${text}`);
  try {
    await ctx.notify({ subject: 'HumanCare: Home Healthcare document sharing needs attention', text });
  } catch { /* an alert channel problem never affects the work */ }
}

// The AuditLog row behind a per-document alert. false when it was already written (unique per document and key) or could not be written.
async function recordAlert(ctx, { adminId, document, action, code, idempotencyKey }) {
  try {
    await appendAuditLog(ctx.prisma, {
      caseId: document.caseId, entityType: REFUSAL_ENTITY, entityId: String(document.id), action,
      actorType: 'system', actorId: adminId, source: 'document_auto_share', reasonCode: code.toLowerCase(),
      afterData: { caseId: document.caseId, sourceCaseDocumentId: document.id }, idempotencyKey,
    });
    return true;
  } catch (err) {
    if (!err || err.code !== 'P2002') ctx.log.error(`[hhc-document-auto-share] audit for document ${document.id}: ${codeOf(err)}`);
    return false;
  }
}

// After one attempt: alert what is permanent at once, and anything else that keeps failing.
async function noteOutcome(ctx, adminId, document, result) {
  const { failures } = ctx.state;
  if (result.outcome !== 'refused' && result.outcome !== 'error') { failures.delete(document.id); return; }
  if (result.outcome === 'refused' && PERMANENT_REFUSALS.includes(result.code)) {
    failures.delete(document.id);
    const key = `${REFUSED_ACTION}:document:${document.id}`;
    if (await recordAlert(ctx, { adminId, document, action: REFUSED_ACTION, code: result.code, idempotencyKey: key })) {
      await alertOperations(ctx, `Case document ${document.id} (Case ${document.caseId}) is refused for good (${result.code}) and will not be tried again.`);
    }
    return;
  }
  const last = failures.get(document.id);
  const count = last && last.code === result.code ? last.count + 1 : 1;
  failures.set(document.id, { code: result.code, count });
  if (count !== ALERT_AFTER) return;
  const key = `${FAILING_ACTION}:document:${document.id}:${result.code}`.slice(0, 191);
  if (await recordAlert(ctx, { adminId, document, action: FAILING_ACTION, code: result.code, idempotencyKey: key })) {
    await alertOperations(ctx, `Case document ${document.id} (Case ${document.caseId}) has failed ${count} times in a row (${result.code}). It is still being retried.`);
  }
}

// The documents of this page that were refused for good earlier (indexed lookup on the audit entity).
async function refusedForGood(ctx, page) {
  if (!page.length) return new Set();
  const rows = await ctx.prisma.auditLog.findMany({
    where: { entityType: REFUSAL_ENTITY, entityId: { in: page.map((d) => String(d.id)) }, action: REFUSED_ACTION }, select: { entityId: true },
  });
  return new Set(rows.map((row) => Number(row.entityId)));
}

function logSummary(ctx, results) {
  const counts = {};
  for (const r of results) {
    const name = r.code ? `${r.outcome}:${r.code}` : r.outcome;
    counts[name] = (counts[name] || 0) + 1;
  }
  const summary = Object.keys(counts).sort().map((name) => `${name}=${counts[name]}`).join(' ');
  const changed = summary !== ctx.state.summary;
  ctx.state.summary = summary;
  if (results.length && (changed || counts.shared)) ctx.log.log(`[hhc-document-auto-share] sweep: candidates=${results.length} ${summary}`);
}

const authorizeOf = (ctx) => ctx.authorize || require('./deal-document.service').authorizeShare;

/** { settings: { adminId } } or { problem }. OFF by default (`switch_off`). */
function readHhcAutoShareSettings(env = process.env) {
  if (!isHomecareDocumentAutoShareRequested(env)) return { problem: 'switch_off' };
  const adminId = homecareDocumentAutoShareAdminId(env);
  if (adminId === null) return { problem: 'admin_id_missing_or_invalid' };
  const from = homecareDocumentAutoShareFrom(env);
  if (from === null) return { problem: 'activation_cutoff_missing_or_invalid' };
  return { settings: { adminId, from } };
}

/** -> { ok: true, adminId, from } | { ok: false, code }. The switch, the activation cutoff, the HHC documents_share capability and the active Admin. */
async function hhcAutoShareGate(ctx) {
  const { settings, problem } = readHhcAutoShareSettings(ctx.env);
  if (problem) return { ok: false, code: problem };
  const capability = serviceCapabilityStatus(HOMECARE_SERVICE_KEY, 'documents_share', ctx.env);
  if (!capability.allowed) return { ok: false, code: capability.reason === 'documents_field_not_configured' ? capability.reason : 'documents_share_switched_off' };
  const blocked = await adminProblem(ctx, settings.adminId);
  if (blocked) return { ok: false, code: blocked };
  return { ok: true, adminId: settings.adminId, from: settings.from };
}

// One report through authorizeShare(automation: true). Never throws for a data-driven refusal.
async function shareOne(ctx, adminId, { requestId, documentId }) {
  try {
    const result = await authorizeOf(ctx)({ requestId, documentId, adminId, automation: true, env: ctx.env });
    if (result.alreadyAuthorized) {
      const outcome = result.revoked ? 'revoked_by_admin' : result.duplicateContent ? 'duplicate_content' : 'already_shared';
      return { documentId, outcome, shareId: result.share && result.share.id };
    }
    return { documentId, outcome: 'shared', shareId: result.share.id };
  } catch (err) {
    if (err && err.statusCode && err.statusCode < 500) return { documentId, outcome: 'refused', code: codeOf(err) };
    ctx.log.error(`[hhc-document-auto-share] document ${documentId}: ${codeOf(err)}`);
    return { documentId, outcome: 'error', code: codeOf(err) };
  }
}

// One page of clean HHC reports with no share, on an approved, open request whose Category 22 Deal is verified.
async function hhcCandidates(ctx, { requestIds, limit = SWEEP_LIMIT, afterId = 0, from } = {}) {
  const uploadedFrom = from || homecareDocumentAutoShareFrom(ctx.env);
  if (!uploadedFrom) return [];
  const documents = await ctx.prisma.document.findMany({
    where: {
      id: { gt: afterId },
      uploadedAt: { gte: uploadedFrom },
      type: MEDICAL_REPORT_TYPE,
      scanStatus: 'clean',
      sha256: { not: null },
      uploadedByUserId: { not: null },
      dealShares: { none: {} },
      case: {
        is: {
          status: { notIn: CLOSED_STATUSES },
          bitrixDealLink: {
            is: { profile: PROFILE_HHC, categoryId: String(HOMECARE_PROFILE.categoryId), bitrixDealId: { not: null }, syncStatus: 'synced' },
          },
          serviceRequest: {
            is: {
              serviceKey: HOMECARE_SERVICE_KEY,
              homecareApprovedAt: { not: null },
              status: { notIn: CLOSED_STATUSES },
              bitrixLeadId: null,
              NOT: { patientName: { startsWith: SYNTHETIC_IDENTITY_PREFIX } },
              ...(isProductionDataEnvironment(ctx.env) ? {} : { patientName: { startsWith: TEST_MARKER } }),
              ...(requestIds ? { id: { in: requestIds } } : {}),
            },
          },
        },
      },
    },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true, caseId: true, case: { select: { serviceRequestId: true } } },
  });
  return documents.map((document) => ({ id: document.id, caseId: document.caseId, serviceRequestId: document.case.serviceRequestId }));
}

/** The safety-net sweep (OFF by default). At most `limit` NEW shares per pass. A duplicate or refused report never gets a share row, so it stays a candidate:
 *  the pages continue past it, and it cannot keep newer reports out. */
async function sweepHhcAutoShare(overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await hhcAutoShareGate(ctx);
    if (!open.ok) {
      // Off is normal and silent. Switched on but blocked is worth one alert per reason.
      if (open.code !== 'switch_off' && ctx.state.gateCode !== open.code) await alertOperations(ctx, `switched on but blocked (${open.code}); nothing is being shared.`);
      ctx.state.gateCode = open.code === 'switch_off' ? null : open.code;
      return { outcome: 'disabled', code: open.code, results: [] };
    }
    ctx.state.gateCode = null;
    const limit = overrides.limit || SWEEP_LIMIT;
    const results = [];
    let shared = 0;
    let afterId = 0;
    let page;
    do {
      page = await hhcCandidates(ctx, { requestIds: overrides.requestIds, limit, afterId, from: open.from });
      const refused = await refusedForGood(ctx, page);
      for (const document of page) {
        if (shared >= limit) break;
        afterId = document.id;
        if (refused.has(document.id)) { results.push({ documentId: document.id, outcome: 'refused_for_good' }); continue; }
        const result = await shareOne(ctx, open.adminId, { requestId: document.serviceRequestId, documentId: document.id });
        if (result.outcome === 'shared') shared += 1;
        results.push(result);
        await noteOutcome(ctx, open.adminId, document, result);
      }
    } while (page.length === limit && shared < limit);
    ctx.state.sweepFailures = 0;
    if (!overrides.requestIds) logSummary(ctx, results);
    return { outcome: 'done', results };
  } catch (err) {
    ctx.log.error(`[hhc-document-auto-share] sweep: ${codeOf(err)}`);
    ctx.state.sweepFailures += 1;
    if (ctx.state.sweepFailures === ALERT_AFTER) await alertOperations(ctx, `the sweep has failed ${ALERT_AFTER} times in a row (${codeOf(err)}).`);
    return { outcome: 'error', code: codeOf(err), results: [] };
  }
}

/** The upload hook for ONE request. Best effort: never throws, never changes the outcome of the upload or the approval. */
const afterHomecareUpload = ({ requestId }, overrides = {}) => sweepHhcAutoShare({ ...overrides, requestIds: [requestId] })
  .catch(() => ({ outcome: 'error', results: [] }));

module.exports = { SWEEP_LIMIT, ALERT_AFTER, PERMANENT_REFUSALS, REFUSAL_ENTITY, REFUSED_ACTION, FAILING_ACTION, newSweepState, readHhcAutoShareSettings, hhcAutoShareGate, hhcCandidates, sweepHhcAutoShare, afterHomecareUpload };
