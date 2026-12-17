// Automatic sharing of Medical Value Travel (MVT) Medical Reports with Bitrix24 SPA (Entity Type 1042, Category 14, UF_CRM_6_1790046997770).
// Separate from HMR, HHC, GA, and Private Charter sharing.
const { prisma: defaultPrisma } = require('../../db/prisma');
const {
  MVT_SERVICE_KEY,
  isMvtSpaKey,
  isMvtDocumentAutoShareRequested,
  mvtDocumentAutoShareAdminId,
} = require('./bitrix-config');
const { serviceCapabilityStatus } = require('./deal-services');
const { MEDICAL_REPORT_TYPE } = require('./deal-document-safeguards');
const { adminProblem } = require('./deal-document-auto-share');

const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const codeOf = (err) => (err && ((typeof err.publicCode === 'string' && SAFE_CODE.test(err.publicCode) && err.publicCode) || (typeof err.code === 'string' && SAFE_CODE.test(err.code) && err.code) || (typeof err.name === 'string' && SAFE_CODE.test(err.name) && err.name))) || 'error';

function buildContext(overrides = {}) {
  return { prisma: defaultPrisma, env: process.env, now: () => new Date(), log: console, authorize: null, ...overrides };
}

const authorizeOf = (ctx) => ctx.authorize || require('./deal-document.service').authorizeShare;

function readMvtAutoShareSettings(env = process.env) {
  if (!isMvtDocumentAutoShareRequested(env)) return { problem: 'switch_off' };
  const adminId = mvtDocumentAutoShareAdminId(env);
  if (adminId === null) return { problem: 'admin_id_missing_or_invalid' };
  return { settings: { adminId } };
}

async function mvtAutoShareGate(ctx) {
  const { settings, problem } = readMvtAutoShareSettings(ctx.env);
  if (problem) return { ok: false, code: problem };
  if (!serviceCapabilityStatus(MVT_SERVICE_KEY, 'documents_share', ctx.env).allowed) {
    return { ok: false, code: 'documents_share_switched_off' };
  }
  const blocked = await adminProblem(ctx, settings.adminId);
  if (blocked) return { ok: false, code: blocked };
  return { ok: true, adminId: settings.adminId };
}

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
    ctx.log.error(`[mvt-document-auto-share] document ${documentId}: ${codeOf(err)}`);
    return { documentId, outcome: 'error', code: codeOf(err) };
  }
}

async function autoShareMvtDocument({ requestId, documentId }, overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await mvtAutoShareGate(ctx);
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
    if (!request || !isMvtSpaKey(request.serviceKey)) return { documentId: document.id, outcome: 'not_mvt' };
    if (requestId != null && Number(requestId) !== request.id) return { documentId: document.id, outcome: 'request_mismatch' };
    if (document.type !== MEDICAL_REPORT_TYPE) return { documentId: document.id, outcome: 'not_medical_report' };
    if (document.scanStatus !== 'clean' || !document.sha256) return { documentId: document.id, outcome: 'not_clean' };
    if (document.uploadedByUserId == null) return { documentId: document.id, outcome: 'provenance_unverified' };
    return await shareOne(ctx, open.adminId, { requestId: request.id, documentId: document.id });
  } catch (err) {
    ctx.log.error(`[mvt-document-auto-share] document ${documentId}: ${codeOf(err)}`);
    return { outcome: 'error', code: codeOf(err) };
  }
}

const afterMvtScanClean = ({ requestId, documentId }, overrides) =>
  autoShareMvtDocument({ requestId, documentId }, overrides).catch(() => ({ outcome: 'error' }));

module.exports = {
  readMvtAutoShareSettings,
  mvtAutoShareGate,
  autoShareMvtDocument,
  afterMvtScanClean,
};
