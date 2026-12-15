// AUTOMATIC sharing of Ground Ambulance (GA) Medical Reports with the Bitrix24 Deal (Category 18, multiple-file UF_CRM_1795447841).
// Separate from Private Charter, Commercial, HMR and HHC automatic sharing.
//
// SWITCHES (OFF by default):
//   BITRIX_GROUND_AMBULANCE_DOCUMENT_AUTO_SHARE_ENABLED    must be exactly "true"
//   BITRIX_GROUND_AMBULANCE_DOCUMENT_AUTO_SHARE_ADMIN_ID   positive whole number naming the active Admin account
const { prisma: defaultPrisma } = require('../../db/prisma');
const { TEST_MARKER, isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { makeNotifier } = require('./deal-document-notify');
const {
  GROUND_SERVICE_KEY,
  isGroundDealKey,
  isGroundDocumentAutoShareRequested,
  groundDocumentAutoShareAdminId,
} = require('./bitrix-config');
const { PROFILE_GA, GA_PROFILE } = require('./bitrix-profiles');
const { serviceCapabilityStatus } = require('./deal-services');
const { MEDICAL_REPORT_TYPE } = require('./deal-document-safeguards');
const { adminProblem } = require('./deal-document-auto-share');

const CLOSED_STATUSES = ['completed', 'cancelled'];
const SWEEP_LIMIT = 20;
const ALERT_AFTER = 5;
const PERMANENT_REFUSALS = Object.freeze(['unsupported_type', 'ownership_unverified']);
const REFUSAL_ENTITY = 'ga_auto_share'; // entityId = the Case document id
const REFUSED_ACTION = 'bitrix.deal.document.auto_share_refused';
const FAILING_ACTION = 'bitrix.deal.document.auto_share_failing';

const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const codeOf = (err) => (err && ((typeof err.publicCode === 'string' && SAFE_CODE.test(err.publicCode) && err.publicCode) || (typeof err.code === 'string' && SAFE_CODE.test(err.code) && err.code) || (typeof err.name === 'string' && SAFE_CODE.test(err.name) && err.name))) || 'error';

const newSweepState = () => ({ gateCode: null, summary: null, failures: new Map(), sweepFailures: 0 });
const processState = newSweepState();

function buildContext(overrides = {}) {
  const ctx = { prisma: defaultPrisma, env: process.env, now: () => new Date(), log: console, authorize: null, state: processState, ...overrides };
  if (!ctx.notify) ctx.notify = makeNotifier({ env: ctx.env });
  return ctx;
}

const authorizeOf = (ctx) => ctx.authorize || require('./deal-document.service').authorizeShare;

async function alertOperations(ctx, text) {
  ctx.log.error(`[ALERT] Ground Ambulance automatic document sharing: ${text}`);
  try {
    await ctx.notify({ subject: 'HumanCare: Ground Ambulance document sharing needs attention', text });
  } catch { /* an alert channel problem never affects the work */ }
}

async function recordAlert(ctx, { adminId, document, action, code, idempotencyKey }) {
  try {
    await appendAuditLog(ctx.prisma, {
      caseId: document.caseId, entityType: REFUSAL_ENTITY, entityId: String(document.id), action,
      actorType: 'system', actorId: adminId, source: 'document_auto_share', reasonCode: code.toLowerCase(),
      afterData: { caseId: document.caseId, sourceCaseDocumentId: document.id }, idempotencyKey,
    });
    return true;
  } catch (err) {
    if (!err || err.code !== 'P2002') ctx.log.error(`[ga-document-auto-share] audit for document ${document.id}: ${codeOf(err)}`);
    return false;
  }
}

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
  if (results.length && (changed || counts.shared)) ctx.log.log(`[ga-document-auto-share] sweep: candidates=${results.length} ${summary}`);
}

function readGroundAutoShareSettings(env = process.env) {
  if (!isGroundDocumentAutoShareRequested(env)) return { problem: 'switch_off' };
  const adminId = groundDocumentAutoShareAdminId(env);
  if (adminId === null) return { problem: 'admin_id_missing_or_invalid' };
  return { settings: { adminId } };
}

async function groundAutoShareGate(ctx) {
  const { settings, problem } = readGroundAutoShareSettings(ctx.env);
  if (problem) return { ok: false, code: problem };
  const capability = serviceCapabilityStatus(GROUND_SERVICE_KEY, 'documents_share', ctx.env);
  if (!capability.allowed) return { ok: false, code: capability.reason === 'documents_field_not_configured' ? capability.reason : 'documents_share_switched_off' };
  const blocked = await adminProblem(ctx, settings.adminId);
  if (blocked) return { ok: false, code: blocked };
  return { ok: true, adminId: settings.adminId };
}

async function shareOne(ctx, adminId, { requestId, documentId }) {
  try {
    const result = await authorizeOf(ctx)({ requestId, documentId, adminId, automation: true, env: ctx.env });
    if (result.alreadyAuthorized) {
      const outcome = result.revoked ? 'revoked_by_admin' : result.duplicateContent ? 'duplicate_content' : 'already_shared';
      return { documentId, outcome, shareId: result.share && result.share.id };
    }
    return { documentId, outcome: 'shared', shareId: result.share.id };
  } catch (err) {
    if (err && (err.publicCode === 'no_deal_link' || err.publicCode === 'deal_not_verified')) return { documentId, outcome: 'not_ready', code: err.publicCode };
    if (err && err.statusCode && err.statusCode < 500) return { documentId, outcome: 'refused', code: codeOf(err) };
    ctx.log.error(`[ga-document-auto-share] document ${documentId}: ${codeOf(err)}`);
    return { documentId, outcome: 'error', code: codeOf(err) };
  }
}

/** Immediate post-scan hook for ONE GA Case document. Resolves { outcome, ... }; never throws. */
async function autoShareGroundDocument({ requestId, documentId }, overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await groundAutoShareGate(ctx);
    if (!open.ok) return { outcome: 'disabled', code: open.code };
    const document = await ctx.prisma.document.findUnique({
      where: { id: Number(documentId) },
      select: {
        id: true,
        caseId: true,
        type: true,
        scanStatus: true,
        sha256: true,
        uploadedByUserId: true,
        case: { select: { serviceRequestId: true, serviceRequest: { select: { id: true, serviceKey: true } } } },
      },
    });
    if (!document || !document.case || !document.case.serviceRequest) return { outcome: 'refused', code: 'document_not_found' };
    if (requestId != null && Number(document.case.serviceRequest.id) !== Number(requestId)) return { outcome: 'refused', code: 'request_mismatch' };
    if (!isGroundDealKey(document.case.serviceRequest.serviceKey)) return { outcome: 'refused', code: 'not_ground' };
    if (document.type !== MEDICAL_REPORT_TYPE) return { outcome: 'refused', code: 'wrong_document_type' };
    if (document.scanStatus !== 'clean' || !document.sha256) return { outcome: 'refused', code: 'document_not_clean' };
    if (!Number.isInteger(document.uploadedByUserId)) return { outcome: 'refused', code: 'uploader_missing' };
    return await shareOne(ctx, open.adminId, { requestId: document.case.serviceRequest.id, documentId: document.id });
  } catch (err) {
    ctx.log.error(`[ga-document-auto-share] auto-share failed for document ${documentId}: ${codeOf(err)}`);
    return { outcome: 'error', code: codeOf(err) };
  }
}

async function afterGroundScanClean({ requestId, documentId }, overrides = {}) {
  return autoShareGroundDocument({ requestId, documentId }, overrides);
}

/** Eligible GA Medical Reports with no share yet, scoped strictly to Category 18 (ga profile) and serviceKey "ground". */
async function gaCandidates(ctx, { requestIds, limit = SWEEP_LIMIT, afterId = 0 } = {}) {
  const documents = await ctx.prisma.document.findMany({
    where: {
      id: { gt: afterId },
      type: MEDICAL_REPORT_TYPE,
      scanStatus: 'clean',
      sha256: { not: null },
      uploadedByUserId: { not: null },
      dealShares: { none: {} },
      case: {
        is: {
          status: { notIn: CLOSED_STATUSES },
          bitrixDealLink: {
            is: {
              profile: PROFILE_GA,
              categoryId: String(GA_PROFILE.categoryId),
              bitrixDealId: { not: null },
              syncStatus: 'synced',
            },
          },
          serviceRequest: {
            is: {
              serviceKey: GROUND_SERVICE_KEY,
              bitrixLeadId: null,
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

/** Safety-net sweep for GA Medical Reports (OFF by default). Shares through authorizeShare(automation: true). */
async function sweepGroundAutoShare(overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await groundAutoShareGate(ctx);
    if (!open.ok) {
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
      page = await gaCandidates(ctx, { requestIds: overrides.requestIds, limit, afterId });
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
    ctx.log.error(`[ga-document-auto-share] sweep: ${codeOf(err)}`);
    ctx.state.sweepFailures += 1;
    if (ctx.state.sweepFailures === ALERT_AFTER) await alertOperations(ctx, `the sweep has failed ${ALERT_AFTER} times in a row (${codeOf(err)}).`);
    return { outcome: 'error', code: codeOf(err), results: [] };
  }
}

module.exports = {
  SWEEP_LIMIT,
  ALERT_AFTER,
  PERMANENT_REFUSALS,
  REFUSAL_ENTITY,
  REFUSED_ACTION,
  FAILING_ACTION,
  newSweepState,
  readGroundAutoShareSettings,
  groundAutoShareGate,
  autoShareGroundDocument,
  afterGroundScanClean,
  gaCandidates,
  sweepGroundAutoShare,
};
