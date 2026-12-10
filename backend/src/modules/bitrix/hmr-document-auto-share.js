// AUTOMATIC sharing of Human Mortal Remains (HMR) Supporting Documents with the Bitrix24 Deal (Category 16, UF_CRM_1796809334).
// Separate from Private Charter and Commercial automatic sharing (deal-document-auto-share.js), which remain untouched.
//
// SWITCHES (OFF by default):
//   BITRIX_MORTAL_REMAINS_DOCUMENT_AUTO_SHARE_ENABLED    must be exactly "true"
//   BITRIX_MORTAL_REMAINS_DOCUMENT_AUTO_SHARE_ADMIN_ID   positive whole number naming the active Admin account the system acts under
// Also requires HMR document sharing capability (BITRIX_SYNC_ENABLED=true, BITRIX_MORTAL_REMAINS_DEAL_ENABLED=true, and a verified
// BITRIX_MORTAL_REMAINS_REQUIRED_SERVICE_OPTION_ID). All ownership, clean-scan, SHA-256, Category 16 Deal verification, idempotency,
// and revocation safeguards are enforced inside authorizeShare -> authorizeCaseDocument (and re-checked by runDealDocumentWorker).
const { prisma: defaultPrisma } = require('../../db/prisma');
const { TEST_MARKER, isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const {
  MORTAL_SERVICE_KEY,
  MORTAL_DOCUMENT_AUTO_SHARE_FLAG,
  MORTAL_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE,
  isMortalDealKey,
  isMortalDocumentAutoShareRequested,
  mortalDocumentAutoShareAdminId,
} = require('./bitrix-config');
const { PROFILE_HMR, HMR_PROFILE } = require('./bitrix-profiles');
const { serviceCapabilityStatus } = require('./deal-services');
const { SUPPORTING_DOCUMENT_TYPE } = require('./deal-document-safeguards');
const { adminProblem } = require('./deal-document-auto-share');
const { SYNTHETIC_IDENTITY_PREFIX } = require('./deal-outbox.store');

const CLOSED_STATUSES = ['completed', 'cancelled'];
const SWEEP_LIMIT = 20;
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const codeOf = (err) => (err && ((typeof err.publicCode === 'string' && SAFE_CODE.test(err.publicCode) && err.publicCode) || (typeof err.code === 'string' && SAFE_CODE.test(err.code) && err.code) || (typeof err.name === 'string' && SAFE_CODE.test(err.name) && err.name))) || 'error';

function buildContext(overrides = {}) {
  return { prisma: defaultPrisma, env: process.env, now: () => new Date(), log: console, authorize: null, ...overrides };
}

const authorizeOf = (ctx) => ctx.authorize || require('./deal-document.service').authorizeShare;

/** { settings: { adminId } } or { problem }. OFF by default (`switch_off`). */
function readHmrAutoShareSettings(env = process.env) {
  if (!isMortalDocumentAutoShareRequested(env)) return { problem: 'switch_off' };
  const adminId = mortalDocumentAutoShareAdminId(env);
  if (adminId === null) return { problem: 'admin_id_missing_or_invalid' };
  return { settings: { adminId } };
}

/** -> { ok: true, adminId } | { ok: false, code }. Verifies the switch, HMR documents_share capability, and active Admin. */
async function hmrAutoShareGate(ctx) {
  const { settings, problem } = readHmrAutoShareSettings(ctx.env);
  if (problem) return { ok: false, code: problem };
  if (!serviceCapabilityStatus(MORTAL_SERVICE_KEY, 'documents_share', ctx.env).allowed) {
    return { ok: false, code: 'documents_share_switched_off' };
  }
  const blocked = await adminProblem(ctx, settings.adminId);
  if (blocked) return { ok: false, code: blocked };
  return { ok: true, adminId: settings.adminId };
}

// One HMR document through authorizeShare(automation: true). Never throws for a data-driven refusal.
async function shareOne(ctx, adminId, { requestId, documentId }) {
  try {
    const result = await authorizeOf(ctx)({ requestId, documentId, adminId, automation: true, env: ctx.env });
    if (result.alreadyAuthorized) {
      return { documentId, outcome: result.revoked ? 'revoked_by_admin' : 'already_shared', shareId: result.share && result.share.id };
    }
    return { documentId, outcome: 'shared', shareId: result.share.id };
  } catch (err) {
    if (err && err.publicCode === 'no_deal_link') return { documentId, outcome: 'not_ready', code: err.publicCode };
    if (err && err.statusCode && err.statusCode < 500) return { documentId, outcome: 'refused', code: codeOf(err) };
    ctx.log.error(`[hmr-document-auto-share] document ${documentId}: ${codeOf(err)}`);
    return { documentId, outcome: 'error', code: codeOf(err) };
  }
}

/** Immediate post-scan hook for ONE HMR Case document. Resolves { outcome, ... }; never throws. */
async function autoShareMortalDocument({ requestId, documentId }, overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await hmrAutoShareGate(ctx);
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
    if (!document) return { outcome: 'not_found' };
    const request = document.case && document.case.serviceRequest;
    if (!request || !isMortalDealKey(request.serviceKey)) return { documentId: document.id, outcome: 'not_mortal' };
    if (requestId != null && Number(requestId) !== request.id) return { documentId: document.id, outcome: 'request_mismatch' };
    if (document.type !== SUPPORTING_DOCUMENT_TYPE) return { documentId: document.id, outcome: 'not_supporting_document' };
    if (document.scanStatus !== 'clean' || !document.sha256) return { documentId: document.id, outcome: 'not_clean' };
    if (document.uploadedByUserId == null) return { documentId: document.id, outcome: 'provenance_unverified' };
    return await shareOne(ctx, open.adminId, { requestId: request.id, documentId: document.id });
  } catch (err) {
    ctx.log.error(`[hmr-document-auto-share] document ${documentId}: ${codeOf(err)}`);
    return { outcome: 'error', code: codeOf(err) };
  }
}

/** Best-effort post-scan hook called after ClamAV clean scan + S3 persistence of an HMR document. */
const afterMortalScanClean = ({ requestId, documentId }, overrides) =>
  autoShareMortalDocument({ requestId, documentId }, overrides).catch(() => ({ outcome: 'error' }));

/** Eligible HMR Supporting Documents with no share yet, scoped strictly to Category 16 (hmr profile) and serviceKey "mortal". */
async function hmrCandidates(ctx, { requestIds, limit } = {}) {
  const documents = await ctx.prisma.document.findMany({
    where: {
      type: SUPPORTING_DOCUMENT_TYPE,
      scanStatus: 'clean',
      sha256: { not: null },
      uploadedByUserId: { not: null },
      dealShares: { none: {} },
      case: {
        is: {
          status: { notIn: CLOSED_STATUSES },
          bitrixDealLink: {
            is: {
              profile: PROFILE_HMR,
              categoryId: String(HMR_PROFILE.categoryId),
              bitrixDealId: { not: null },
            },
          },
          serviceRequest: {
            is: {
              serviceKey: MORTAL_SERVICE_KEY,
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
    select: { id: true, case: { select: { serviceRequestId: true } } },
  });
  return documents.map((document) => ({ id: document.id, serviceRequestId: document.case.serviceRequestId }));
}

/** Safety-net sweep for HMR Supporting Documents (OFF by default). Shares through authorizeShare(automation: true). */
async function sweepHmrAutoShare(overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await hmrAutoShareGate(ctx);
    if (!open.ok) return { outcome: 'disabled', code: open.code, results: [] };
    const candidates = await hmrCandidates(ctx, {
      requestIds: overrides.requestIds,
      limit: overrides.limit || SWEEP_LIMIT,
    });
    const results = [];
    for (const document of candidates) {
      results.push(await shareOne(ctx, open.adminId, { requestId: document.serviceRequestId, documentId: document.id }));
    }
    return { outcome: 'done', results };
  } catch (err) {
    ctx.log.error(`[hmr-document-auto-share] sweep: ${codeOf(err)}`);
    return { outcome: 'error', code: codeOf(err), results: [] };
  }
}

module.exports = {
  MORTAL_SERVICE_KEY,
  MORTAL_DOCUMENT_AUTO_SHARE_FLAG,
  MORTAL_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE,
  SWEEP_LIMIT,
  readHmrAutoShareSettings,
  hmrAutoShareGate,
  autoShareMortalDocument,
  afterMortalScanClean,
  hmrCandidates,
  sweepHmrAutoShare,
};
