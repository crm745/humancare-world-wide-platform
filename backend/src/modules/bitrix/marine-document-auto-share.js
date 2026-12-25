// Automatic sharing of Marine Medical Safety (Category 42) Medical Reports to UF_CRM_1795447841.
// Combines MVT's immediate post-clean hook (afterMarineUpload) with HHC's sweep (sweepMarineAutoShare)
// so reports scanned clean before the Deal is synced are automatically attached once the Deal is ready.
const { prisma: defaultPrisma } = require('../../db/prisma');
const { TEST_MARKER, isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const {
  MARINE_SERVICE_KEY,
  isMarineDealKey,
  isMarineDocumentAutoShareRequested,
  marineDocumentAutoShareAdminId,
} = require('./bitrix-config');
const { PROFILE_MARINE, MARINE_PROFILE } = require('./bitrix-profiles');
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

function readMarineAutoShareSettings(env = process.env) {
  if (!isMarineDocumentAutoShareRequested(env)) return { problem: 'switch_off' };
  const adminId = marineDocumentAutoShareAdminId(env);
  if (adminId === null) return { problem: 'admin_id_missing_or_invalid' };
  return { settings: { adminId } };
}

async function marineAutoShareGate(ctx) {
  const { settings, problem } = readMarineAutoShareSettings(ctx.env);
  if (problem) return { ok: false, code: problem };
  if (!serviceCapabilityStatus(MARINE_SERVICE_KEY, 'documents_share', ctx.env).allowed) {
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
      const outcome = result.revoked ? 'revoked_by_admin' : result.duplicateContent ? 'duplicate_content' : 'already_shared';
      return { documentId, outcome, shareId: result.share && result.share.id };
    }
    return { documentId, outcome: 'shared', shareId: result.share.id };
  } catch (err) {
    if (err && err.publicCode === 'no_deal_link') return { documentId, outcome: 'not_ready', code: err.publicCode };
    if (err && err.statusCode && err.statusCode < 500) return { documentId, outcome: 'refused', code: codeOf(err) };
    ctx.log.error(`[marine-document-auto-share] document ${documentId}: ${codeOf(err)}`);
    return { documentId, outcome: 'error', code: codeOf(err) };
  }
}

async function marineCandidates(ctx, { requestIds, limit = SWEEP_LIMIT, afterId = 0 } = {}) {
  const prod = isProductionDataEnvironment(ctx.env);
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
          corporateId: null,
          status: { notIn: CLOSED_STATUSES },
          bitrixDealLink: {
            is: {
              entityType: 'deal',
              profile: PROFILE_MARINE,
              categoryId: String(MARINE_PROFILE.categoryId),
              syncStatus: 'synced',
              bitrixDealId: { not: null },
            },
          },
          serviceRequest: {
            is: {
              ...(Array.isArray(requestIds) && requestIds.length ? { id: { in: requestIds } } : {}),
              serviceKey: MARINE_SERVICE_KEY,
              bitrixLeadId: null,
              marineApprovedAt: { not: null },
              status: { notIn: CLOSED_STATUSES },
              ...(!prod ? { patientName: { contains: TEST_MARKER } } : {}),
            },
          },
        },
      },
    },
    orderBy: { id: 'asc' },
    take: limit,
    select: {
      id: true,
      caseId: true,
      case: { select: { serviceRequestId: true } },
    },
  });
  return documents.map((d) => ({ id: d.id, caseId: d.caseId, serviceRequestId: d.case.serviceRequestId }));
}

async function sweepMarineAutoShare(overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await marineAutoShareGate(ctx);
    if (!open.ok) return { outcome: 'disabled', code: open.code, results: [] };
    const limit = overrides.limit || SWEEP_LIMIT;
    const results = [];
    let shared = 0;
    let afterId = 0;
    let page;
    do {
      page = await marineCandidates(ctx, { requestIds: overrides.requestIds, limit, afterId });
      for (const document of page) {
        if (shared >= limit) break;
        afterId = document.id;
        if (!isMarineDealKey(MARINE_SERVICE_KEY)) continue;
        const result = await shareOne(ctx, open.adminId, { requestId: document.serviceRequestId, documentId: document.id });
        if (result.outcome === 'shared') shared += 1;
        results.push(result);
      }
    } while (page.length === limit && shared < limit);
    return { outcome: 'ok', results };
  } catch (err) {
    ctx.log.error(`[marine-document-auto-share] sweep failed: ${codeOf(err)}`);
    return { outcome: 'error', results: [] };
  }
}

const afterMarineUpload = ({ requestId }, overrides = {}) =>
  sweepMarineAutoShare({ ...overrides, requestIds: [requestId] }).catch(() => ({ outcome: 'error', results: [] }));

module.exports = {
  SWEEP_LIMIT,
  readMarineAutoShareSettings,
  marineAutoShareGate,
  marineCandidates,
  sweepMarineAutoShare,
  afterMarineUpload,
};
