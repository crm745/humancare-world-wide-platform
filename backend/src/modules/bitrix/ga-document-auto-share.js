// AUTOMATIC sharing of Ground Ambulance (GA) Medical Reports with the Bitrix24 Deal (Category 18, multiple-file UF_CRM_1795447841).
// Separate from Private Charter, Commercial, HMR and HHC automatic sharing.
//
// SWITCHES (OFF by default):
//   BITRIX_GROUND_AMBULANCE_DOCUMENT_AUTO_SHARE_ENABLED    must be exactly "true"
//   BITRIX_GROUND_AMBULANCE_DOCUMENT_AUTO_SHARE_ADMIN_ID   positive whole number naming the active Admin account
const { prisma: defaultPrisma } = require('../../db/prisma');
const { TEST_MARKER, isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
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

const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const codeOf = (err) => (err && ((typeof err.publicCode === 'string' && SAFE_CODE.test(err.publicCode) && err.publicCode) || (typeof err.code === 'string' && SAFE_CODE.test(err.code) && err.code) || (typeof err.name === 'string' && SAFE_CODE.test(err.name) && err.name))) || 'error';

function buildContext(overrides = {}) {
  return { prisma: defaultPrisma, env: process.env, now: () => new Date(), log: console, authorize: null, ...overrides };
}

const authorizeOf = (ctx) => ctx.authorize || require('./deal-document.service').authorizeShare;

function readGroundAutoShareSettings(env = process.env) {
  if (!isGroundDocumentAutoShareRequested(env)) return { problem: 'switch_off' };
  const adminId = groundDocumentAutoShareAdminId(env);
  if (adminId === null) return { problem: 'admin_id_missing_or_invalid' };
  return { settings: { adminId } };
}

async function groundAutoShareGate(ctx) {
  const { settings, problem } = readGroundAutoShareSettings(ctx.env);
  if (problem) return { ok: false, code: problem };
  if (!serviceCapabilityStatus(GROUND_SERVICE_KEY, 'documents_share', ctx.env).allowed) {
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
async function gaCandidates(ctx, { requestIds, limit } = {}) {
  const documents = await ctx.prisma.document.findMany({
    where: {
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
    select: { id: true, case: { select: { serviceRequestId: true } } },
  });
  return documents.map((document) => ({ id: document.id, serviceRequestId: document.case.serviceRequestId }));
}

/** Safety-net sweep for GA Medical Reports (OFF by default). Shares through authorizeShare(automation: true). */
async function sweepGroundAutoShare(overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await groundAutoShareGate(ctx);
    if (!open.ok) return { outcome: 'disabled', code: open.code, results: [] };
    const candidates = await gaCandidates(ctx, {
      requestIds: overrides.requestIds,
      limit: overrides.limit || SWEEP_LIMIT,
    });
    const results = [];
    for (const document of candidates) {
      results.push(await shareOne(ctx, open.adminId, { requestId: document.serviceRequestId, documentId: document.id }));
    }
    return { outcome: 'done', results };
  } catch (err) {
    ctx.log.error(`[ga-document-auto-share] sweep: ${codeOf(err)}`);
    return { outcome: 'error', code: codeOf(err), results: [] };
  }
}

module.exports = {
  SWEEP_LIMIT,
  readGroundAutoShareSettings,
  groundAutoShareGate,
  autoShareGroundDocument,
  afterGroundScanClean,
  gaCandidates,
  sweepGroundAutoShare,
};
