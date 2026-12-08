// AUTOMATIC sharing of patient documents with the Bitrix24 Deal. A document is authorized for sharing by the SYSTEM as soon as two things are both true: its malware scan
// is "clean", and its request has a Case with a Deal link (which exists from the request's approval; the Deal itself may be created later: the document worker waits for it).
// It adds NO sharing rule of its own: it calls the EXISTING authorizeShare (deal-document.service.js, with `automation: true`), so the request row lock, the clean-scan
// gate, the file and checksum verification, the one-share-per-(Deal, document, generation) uniqueness, the idempotent outbox event and the audit entries are the existing
// code. The Bitrix attachment, its retries, its read-back reconciliation and the preservation of files already on the Deal are the existing document worker, unchanged.
//
// A document is shared only when ALL hold: scan clean; not rejected (Admin review itself is NOT required); not replaced; belongs to the request given; the request is
// approved and has a Deal link; no share exists yet (an active, failed or REVOKED share is never replaced here: an Admin who revoked a document is obeyed, and a failed
// share is retried by the worker or an Admin). Infected, pending, error and failed scans can never be "clean", so they can never be shared.
//
// COMMERCIAL (Stretcher / Wheelchair) is covered by the sweep only: a clean "Medical Report" of the Case, uploaded by the request's own patient, with no share yet,
// whose Deal already exists on the actual pipeline, while BITRIX_COMMERCIAL_DOCUMENTS_ENABLED (with the master switch and the actual profile) is on. Every rule
// is still checked by authorizeShare.
//
// WHEN IT RUNS (every call is idempotent, so the order of events does not matter):
//   afterScanClean(documentId)       after a document's scan turned "clean" (request-review.service attemptScan): the Case and Deal link exist already
//   afterRequestApproved(requestId)  after a request's approval committed (approveRequest): documents scanned before the Case existed
//   sweep()                          a safety net, run before every document-worker pass: any clean document of an approved request still without a share
// The hooks are best-effort: they never throw and never change the outcome of the scan or the approval.
//
// SWITCH AND ACTOR: DOCUMENT_AUTO_SHARE must be exactly "true" (OFF by default), DOCUMENT_AUTO_SHARE_ADMIN_ID names the existing Admin the sharing acts as (re-verified on EVERY
// run: role "admin", status "active", not disabled, not locked), and it works ONLY against an approved local development database: it refuses under NODE_ENV=production, and
// unless DATABASE_URL names humancare_dev or humancare_worldwide_dev on a loopback host AND the database server itself answers SELECT DATABASE() with that name. Audit rows say actor type "system",
// source "document_auto_share". Nothing here calls Bitrix24 or changes or deletes a document.
//
// PRODUCTION Commercial Stretcher auto-share (sweepCommercialStretcherAutoShare, near the bottom of this file) is a SEPARATE mechanism, not a relaxation of the one above:
// it never checks NODE_ENV or the database name (the gate() above is, and stays, development-only), and it never reads DOCUMENT_AUTO_SHARE or DOCUMENT_AUTO_SHARE_ADMIN_ID.
// It is OFF by default and needs its OWN explicit switch (BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ENABLED=true) and its OWN designated Admin
// (BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ADMIN_ID, re-verified on every run exactly like the Admin above). It is hard-scoped to ONE serviceKey
// ("commercialair_stretcher"): Wheelchair and Private Charter are never touched by it, whatever its switch says. It still requires the existing
// BITRIX_COMMERCIAL_DOCUMENTS_ENABLED capability (with the master switch and the actual profile) to be on, and it shares through the SAME authorizeShare(automation: true)
// as every other automatic share here, so every existing safeguard (ownership, clean scan, checksum, Deal-actual-profile link, one-share-per-content, a revoked share
// never coming back) applies unchanged. Audit rows are therefore still actor type "system", source "document_auto_share": since the development-only gate() above can
// never run while NODE_ENV=production, such a row found in a PRODUCTION database can only have been written by this mechanism, which already makes it unambiguously
// traceable and distinguishable from an Admin-authorized share (actor type "admin", source "admin_portal"). See COMMERCIAL-DEPLOYMENT-CHECKLIST.md section 1.
const { prisma: defaultPrisma } = require('../../db/prisma');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { DEVELOPMENT_DATABASES, isDevelopmentDatabase } = require('../../common/safety/development-databases');
const { developmentDatabaseProblem } = require('../../common/safety/single-stage-runner');
const { TEST_MARKER, isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { COMMERCIAL_DEAL_FLAGS } = require('./bitrix-config');
const { serviceCapabilityStatus } = require('./deal-services');
const { MEDICAL_REPORT_TYPE } = require('./deal-document-safeguards');
const { PROFILE_ACTUAL, ACTUAL_PROFILE } = require('./bitrix-profiles');
const { cutoffEnforced, activationCutoffFor } = require('./commercial-activation-cutoff');

const CLOSED_STATUSES = ['completed', 'cancelled'];

const REQUIRED_DATABASES = DEVELOPMENT_DATABASES;
const SWEEP_LIMIT = 20;
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const codeOf = (err) => (err && ((typeof err.publicCode === 'string' && SAFE_CODE.test(err.publicCode) && err.publicCode) || (typeof err.code === 'string' && SAFE_CODE.test(err.code) && err.code) || (typeof err.name === 'string' && SAFE_CODE.test(err.name) && err.name))) || 'error';

/** { settings: { adminId } } or { problem } (a short code, never a value). `switch_off` is the normal, quiet state. */
function readSettings(env = process.env) {
  if (env.DOCUMENT_AUTO_SHARE !== 'true') return { problem: 'switch_off' };
  if (env.NODE_ENV === 'production') return { problem: 'refused_in_production' };
  const databaseProblem = developmentDatabaseProblem(env);
  if (databaseProblem) return { problem: databaseProblem };
  const adminText = env.DOCUMENT_AUTO_SHARE_ADMIN_ID;
  if (typeof adminText !== 'string' || !/^[1-9]\d{0,9}$/.test(adminText)) return { problem: 'admin_id_missing_or_invalid' };
  return { settings: { adminId: Number(adminText) } };
}

function buildContext(overrides = {}) {
  return { prisma: defaultPrisma, env: process.env, now: () => new Date(), log: console, authorize: null, ...overrides };
}

// null when the designated Admin may act, otherwise a short code.
async function adminProblem(ctx, adminId) {
  const admin = await ctx.prisma.adminUser.findUnique({ where: { id: adminId }, select: { id: true, role: true, status: true, disabledAt: true, lockedUntil: true } });
  if (!admin) return 'admin_not_found';
  if (admin.role !== 'admin') return 'admin_role_not_admin';
  if (admin.status !== 'active') return 'admin_not_active';
  if (admin.disabledAt) return 'admin_disabled';
  if (admin.lockedUntil && new Date(admin.lockedUntil) > ctx.now()) return 'admin_locked';
  return null;
}

async function databaseIsDevelopment(ctx) {
  try {
    const rows = await ctx.prisma.$queryRaw`SELECT DATABASE() AS db`;
    return Boolean(rows && rows[0] && isDevelopmentDatabase(rows[0].db));
  } catch { return false; }
}

// -> { ok: true, adminId } | { ok: false, code }. Every call: the switch, the environment, the live database and the Admin.
async function gate(ctx) {
  const { settings, problem } = readSettings(ctx.env);
  if (problem) return { ok: false, code: problem };
  if (!(await databaseIsDevelopment(ctx))) return { ok: false, code: 'database_not_humancare_dev' };
  const blocked = await adminProblem(ctx, settings.adminId);
  if (blocked) return { ok: false, code: blocked };
  return { ok: true, adminId: settings.adminId };
}

const authorizeOf = (ctx) => ctx.authorize || require('./deal-document.service').authorizeShare;

// One document of a request, already past the gate. Never throws for a data-driven refusal.
async function shareOne(ctx, adminId, { requestId, documentId }) {
  try {
    const result = await authorizeOf(ctx)({ requestId, documentId, adminId, automation: true, env: ctx.env });
    if (result.alreadyAuthorized) return { documentId, outcome: result.revoked ? 'revoked_by_admin' : 'already_shared', shareId: result.share && result.share.id };
    return { documentId, outcome: 'shared', shareId: result.share.id };
  } catch (err) {
    // Not ready yet (the request is not approved, or its Deal link does not exist yet): normal, a later hook or the sweep tries again.
    if (err && (err.publicCode === 'request_not_approved' || err.publicCode === 'no_deal_link')) return { documentId, outcome: 'not_ready', code: err.publicCode };
    if (err && err.statusCode && err.statusCode < 500) return { documentId, outcome: 'refused', code: codeOf(err) };
    ctx.log.error(`[document-auto-share] document ${documentId}: ${codeOf(err)}`);
    return { documentId, outcome: 'error', code: codeOf(err) };
  }
}

/** One document (the scan-clean hook). Resolves { outcome, ... }; never throws. */
async function autoShareDocument(documentId, overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await gate(ctx);
    if (!open.ok) return { outcome: 'disabled', code: open.code };
    const document = await ctx.prisma.requestDocument.findUnique({ where: { id: Number(documentId) }, select: { id: true, serviceRequestId: true, scanStatus: true, reviewStatus: true, supersededAt: true } });
    if (!document) return { outcome: 'not_found' };
    if (document.scanStatus !== 'clean') return { documentId: document.id, outcome: 'not_clean' };
    if (document.reviewStatus === 'rejected') return { documentId: document.id, outcome: 'rejected' };
    if (document.supersededAt) return { documentId: document.id, outcome: 'superseded' };
    return await shareOne(ctx, open.adminId, { requestId: document.serviceRequestId, documentId: document.id });
  } catch (err) {
    ctx.log.error(`[document-auto-share] document ${documentId}: ${codeOf(err)}`);
    return { outcome: 'error', code: codeOf(err) };
  }
}

/** Every eligible document of ONE request (the approval hook). Resolves { outcome, results }; never throws. */
async function autoShareRequest(requestId, overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await gate(ctx);
    if (!open.ok) return { outcome: 'disabled', code: open.code, results: [] };
    const documents = await ctx.prisma.requestDocument.findMany({
      where: { serviceRequestId: Number(requestId), scanStatus: 'clean', supersededAt: null, reviewStatus: { not: 'rejected' } }, orderBy: { id: 'asc' }, select: { id: true },
    });
    const results = [];
    for (const { id } of documents) results.push(await shareOne(ctx, open.adminId, { requestId: Number(requestId), documentId: id }));
    return { outcome: 'done', results };
  } catch (err) {
    ctx.log.error(`[document-auto-share] request ${requestId}: ${codeOf(err)}`);
    return { outcome: 'error', code: codeOf(err), results: [] };
  }
}

// Commercial medical reports with no share, narrowed to what could be authorized (so refusable rows do not fill the batch).
// `services` narrows which serviceKey(s) are even considered (default: every Commercial service whose capability is on); every key given is still re-checked
// against the capability itself, so a caller can never widen eligibility, only narrow it.
async function commercialCandidates(ctx, { requestIds, limit, services } = {}) {
  const candidateKeys = services || Object.keys(COMMERCIAL_DEAL_FLAGS);
  const serviceKeys = candidateKeys.filter((key) => serviceCapabilityStatus(key, 'documents_share', ctx.env).allowed);
  // PRODUCTION-DATA activation cutoff (commercial-activation-cutoff.js), per service and independent: only a request created on/after that service's
  // BITRIX_COMMERCIAL_<SERVICE>_LIVE_FROM instant is a candidate. A service whose cutoff is missing or invalid is dropped (fail closed); the other services are
  // unaffected. Outside production-data mode nothing here changes. Anchor: service_requests.created_at (never changed after creation).
  const groups = []; // [{ keys, createdAtGte }], one per distinct cutoff
  const unrestricted = [];
  for (const key of serviceKeys) {
    if (!cutoffEnforced(key, ctx.env)) { unrestricted.push(key); continue; }
    const cutoff = activationCutoffFor(key, ctx.env);
    if (cutoff) groups.push({ keys: [key], createdAtGte: new Date(cutoff) });
  }
  if (unrestricted.length) groups.unshift({ keys: unrestricted, createdAtGte: null });
  if (!groups.length) return [];
  const requestScope = (group) => ({ serviceKey: { in: group.keys }, ...(group.createdAtGte ? { createdAt: { gte: group.createdAtGte } } : {}) });
  const serviceFilter = groups.length === 1 ? requestScope(groups[0]) : { OR: groups.map(requestScope) };
  const documents = await ctx.prisma.document.findMany({
    where: {
      type: MEDICAL_REPORT_TYPE, scanStatus: 'clean', sha256: { not: null }, uploadedByUserId: { not: null }, dealShares: { none: {} },
      case: {
        is: {
          status: { notIn: CLOSED_STATUSES },
          bitrixDealLink: { is: { profile: PROFILE_ACTUAL, categoryId: String(ACTUAL_PROFILE.categoryId), bitrixDealId: { not: null } } },
          serviceRequest: {
            is: {
              ...serviceFilter, status: { notIn: CLOSED_STATUSES }, bitrixLeadId: null,
              ...(isProductionDataEnvironment(ctx.env) ? {} : { patientName: { startsWith: TEST_MARKER } }),
              ...(requestIds ? { id: { in: requestIds } } : {}),
            },
          },
        },
      },
    },
    orderBy: { id: 'asc' }, take: limit, select: { id: true, case: { select: { serviceRequestId: true } } },
  });
  return documents.map((document) => ({ id: document.id, serviceRequestId: document.case.serviceRequestId }));
}

/** The safety net: clean, current, non-rejected documents of approved Private Charter requests that have a Deal link and NO share at all, and the Commercial
 *  medical reports above. `requestIds` narrows it. */
async function sweep(overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await gate(ctx);
    if (!open.ok) return { outcome: 'disabled', code: open.code, results: [] };
    const documents = await ctx.prisma.requestDocument.findMany({
      where: {
        scanStatus: 'clean', supersededAt: null, reviewStatus: { not: 'rejected' }, dealShares: { none: {} },
        ...(overrides.requestIds ? { serviceRequestId: { in: overrides.requestIds } } : {}),
        serviceRequest: { is: { serviceKey: PRIVATE_CHARTER_KEY, reviewStatus: 'approved', case: { is: { bitrixDealLink: { isNot: null } } } } },
      },
      orderBy: { id: 'asc' }, take: overrides.limit || SWEEP_LIMIT, select: { id: true, serviceRequestId: true },
    });
    const results = [];
    const commercial = await commercialCandidates(ctx, { requestIds: overrides.requestIds, limit: overrides.limit || SWEEP_LIMIT });
    for (const document of [...documents, ...commercial]) results.push(await shareOne(ctx, open.adminId, { requestId: document.serviceRequestId, documentId: document.id }));
    return { outcome: 'done', results };
  } catch (err) {
    ctx.log.error(`[document-auto-share] sweep: ${codeOf(err)}`);
    return { outcome: 'error', code: codeOf(err), results: [] };
  }
}

// ---- PRODUCTION Commercial Stretcher auto-share (a SEPARATE mechanism; see the file header) -----------------------------------
// Scope: this serviceKey only. Never read by commercialCandidates' default scope (which is every Commercial service), only by
// stretcherProductionSweep below, which always passes `services: [STRETCHER_SERVICE_KEY]` explicitly.
const STRETCHER_SERVICE_KEY = 'commercialair_stretcher';
const PRODUCTION_STRETCHER_SWITCH = 'BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ENABLED';
const PRODUCTION_STRETCHER_ADMIN_ID = 'BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ADMIN_ID';

/** { settings: { adminId } } or { problem }, exactly like readSettings above but for the production Stretcher-only switch: no NODE_ENV or database check,
 *  its own switch and its own Admin id, OFF by default (`switch_off` is the normal, quiet state). */
function readProductionStretcherSettings(env = process.env) {
  if (env[PRODUCTION_STRETCHER_SWITCH] !== 'true') return { problem: 'switch_off' };
  const adminText = env[PRODUCTION_STRETCHER_ADMIN_ID];
  if (typeof adminText !== 'string' || !/^[1-9]\d{0,9}$/.test(adminText)) return { problem: 'admin_id_missing_or_invalid' };
  return { settings: { adminId: Number(adminText) } };
}

// -> { ok: true, adminId } | { ok: false, code }. Every call: the switch, the existing Commercial documents capability (master switch, actual profile,
// BITRIX_COMMERCIAL_DOCUMENTS_ENABLED) and the designated Admin, re-verified exactly like gate() above. Never checks NODE_ENV or the database name.
async function productionStretcherGate(ctx) {
  const { settings, problem } = readProductionStretcherSettings(ctx.env);
  if (problem) return { ok: false, code: problem };
  if (!serviceCapabilityStatus(STRETCHER_SERVICE_KEY, 'documents_share', ctx.env).allowed) return { ok: false, code: 'documents_share_switched_off' };
  const blocked = await adminProblem(ctx, settings.adminId);
  if (blocked) return { ok: false, code: blocked };
  return { ok: true, adminId: settings.adminId };
}

/** The production Commercial Stretcher sweep: the same safety-net sweep as `sweep()` above, narrowed to commercialair_stretcher documents only, gated by its
 *  OWN switch and Admin (never DOCUMENT_AUTO_SHARE, never the development database check). Every document still goes through the SAME authorizeShare
 *  (automation: true), so ownership, clean scan, checksum, the actual-profile Deal link, one-share-per-content and "a revoked share is never re-shared" are
 *  unchanged. `requestIds` and `limit` narrow it like the sweep above. OFF by default; fails closed on any missing or unverifiable configuration. */
async function sweepCommercialStretcherAutoShare(overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await productionStretcherGate(ctx);
    if (!open.ok) return { outcome: 'disabled', code: open.code, results: [] };
    const candidates = await commercialCandidates(ctx, {
      requestIds: overrides.requestIds, limit: overrides.limit || SWEEP_LIMIT, services: [STRETCHER_SERVICE_KEY],
    });
    const results = [];
    for (const document of candidates) results.push(await shareOne(ctx, open.adminId, { requestId: document.serviceRequestId, documentId: document.id }));
    return { outcome: 'done', results };
  } catch (err) {
    ctx.log.error(`[document-auto-share] commercial-stretcher-production sweep: ${codeOf(err)}`);
    return { outcome: 'error', code: codeOf(err), results: [] };
  }
}

// ---- PRODUCTION Commercial Wheelchair auto-share (a SEPARATE mechanism, independent of the Stretcher one above) -----------------
// Same design as the Stretcher mechanism: its OWN switch and OWN designated Admin, hard-scoped to ONE serviceKey, never reading the development-only or the
// Stretcher settings, sharing only through authorizeShare(automation: true). Switching either one off never affects the other.
const WHEELCHAIR_SERVICE_KEY = 'commercialair_wheelchair';
const PRODUCTION_WHEELCHAIR_SWITCH = 'BITRIX_COMMERCIAL_WHEELCHAIR_DOCUMENT_AUTO_SHARE_ENABLED';
const PRODUCTION_WHEELCHAIR_ADMIN_ID = 'BITRIX_COMMERCIAL_WHEELCHAIR_DOCUMENT_AUTO_SHARE_ADMIN_ID';

/** { settings: { adminId } } or { problem }: its own switch (exactly "true", OFF by default) and its own Admin id; no NODE_ENV or database check. */
function readProductionWheelchairSettings(env = process.env) {
  if (env[PRODUCTION_WHEELCHAIR_SWITCH] !== 'true') return { problem: 'switch_off' };
  const adminText = env[PRODUCTION_WHEELCHAIR_ADMIN_ID];
  if (typeof adminText !== 'string' || !/^[1-9]\d{0,9}$/.test(adminText)) return { problem: 'admin_id_missing_or_invalid' };
  return { settings: { adminId: Number(adminText) } };
}

// -> { ok: true, adminId } | { ok: false, code }. Every call: the switch, the existing Commercial documents capability and the designated Admin.
async function productionWheelchairGate(ctx) {
  const { settings, problem } = readProductionWheelchairSettings(ctx.env);
  if (problem) return { ok: false, code: problem };
  if (!serviceCapabilityStatus(WHEELCHAIR_SERVICE_KEY, 'documents_share', ctx.env).allowed) return { ok: false, code: 'documents_share_switched_off' };
  const blocked = await adminProblem(ctx, settings.adminId);
  if (blocked) return { ok: false, code: blocked };
  return { ok: true, adminId: settings.adminId };
}

/** The production Commercial Wheelchair sweep: commercialCandidates narrowed to commercialair_wheelchair only, then the SAME authorizeShare (automation: true). */
async function sweepCommercialWheelchairAutoShare(overrides = {}) {
  const ctx = buildContext(overrides);
  try {
    const open = await productionWheelchairGate(ctx);
    if (!open.ok) return { outcome: 'disabled', code: open.code, results: [] };
    const candidates = await commercialCandidates(ctx, {
      requestIds: overrides.requestIds, limit: overrides.limit || SWEEP_LIMIT, services: [WHEELCHAIR_SERVICE_KEY],
    });
    const results = [];
    for (const document of candidates) results.push(await shareOne(ctx, open.adminId, { requestId: document.serviceRequestId, documentId: document.id }));
    return { outcome: 'done', results };
  } catch (err) {
    ctx.log.error(`[document-auto-share] commercial-wheelchair-production sweep: ${codeOf(err)}`);
    return { outcome: 'error', code: codeOf(err), results: [] };
  }
}



// ---- PRODUCTION Private Charter document auto-share -------------------------
const PRODUCTION_PRIVATE_CHARTER_SWITCH =
  'BITRIX_PRIVATE_CHARTER_DOCUMENT_AUTO_SHARE_ENABLED';

const PRODUCTION_PRIVATE_CHARTER_ADMIN_ID =
  'BITRIX_PRIVATE_CHARTER_DOCUMENT_AUTO_SHARE_ADMIN_ID';

/** Private Charter production settings. OFF by default. */
function readProductionPrivateCharterSettings(env = process.env) {
  if (env[PRODUCTION_PRIVATE_CHARTER_SWITCH] !== 'true') {
    return { problem: 'switch_off' };
  }

  const adminText = env[PRODUCTION_PRIVATE_CHARTER_ADMIN_ID];

  if (typeof adminText !== 'string' || !/^[1-9]\d{0,9}$/.test(adminText)) {
    return { problem: 'admin_id_missing_or_invalid' };
  }

  return { settings: { adminId: Number(adminText) } };
}

/** Verify Private Charter document-sharing capability and designated Admin. */
async function productionPrivateCharterGate(ctx) {
  const { settings, problem } = readProductionPrivateCharterSettings(ctx.env);

  if (problem) {
    return { ok: false, code: problem };
  }

  if (!serviceCapabilityStatus(PRIVATE_CHARTER_KEY, 'documents_share', ctx.env).allowed) {
    return { ok: false, code: 'documents_share_switched_off' };
  }

  const blocked = await adminProblem(ctx, settings.adminId);

  if (blocked) {
    return { ok: false, code: blocked };
  }

  return { ok: true, adminId: settings.adminId };
}

/**
 * Production Private Charter safety-net sweep.
 * Only approved Private Charter requests with a Deal link and eligible
 * unshared documents are considered.
 * Every document passes through the existing authorizeShare safeguards.
 */
async function sweepPrivateCharterAutoShare(overrides = {}) {
  const ctx = buildContext(overrides);

  try {
    const open = await productionPrivateCharterGate(ctx);

    if (!open.ok) {
      return { outcome: 'disabled', code: open.code, results: [] };
    }

    const documents = await ctx.prisma.requestDocument.findMany({
      where: {
        scanStatus: 'clean',
        supersededAt: null,
        reviewStatus: { not: 'rejected' },
        dealShares: { none: {} },
        ...(overrides.requestIds
          ? { serviceRequestId: { in: overrides.requestIds } }
          : {}),
        serviceRequest: {
          is: {
            serviceKey: PRIVATE_CHARTER_KEY,
            reviewStatus: 'approved',
            case: {
              is: {
                bitrixDealLink: { isNot: null },
              },
            },
          },
        },
      },
      orderBy: { id: 'asc' },
      take: overrides.limit || SWEEP_LIMIT,
      select: {
        id: true,
        serviceRequestId: true,
      },
    });

    const results = [];

    for (const document of documents) {
      results.push(
        await shareOne(ctx, open.adminId, {
          requestId: document.serviceRequestId,
          documentId: document.id,
        })
      );
    }

    return { outcome: 'done', results };
  } catch (err) {
    ctx.log.error(
      `[document-auto-share] private-charter-production sweep: ${codeOf(err)}`
    );

    return { outcome: 'error', code: codeOf(err), results: [] };
  }
}

// The hooks used by the scan and approval.
const afterScanClean = (documentId, overrides) =>
  autoShareDocument(documentId, overrides).catch(() => ({ outcome: 'error' }));

const afterRequestApproved = (requestId, overrides) =>
  autoShareRequest(requestId, overrides).catch(() => ({
    outcome: 'error',
    results: [],
  }));

module.exports = {
  readSettings,
  adminProblem,
  gate,
  autoShareDocument,
  autoShareRequest,
  sweep,
  afterScanClean,
  afterRequestApproved,
  REQUIRED_DATABASES,
  SWEEP_LIMIT,

  STRETCHER_SERVICE_KEY,
  PRODUCTION_STRETCHER_SWITCH,
  PRODUCTION_STRETCHER_ADMIN_ID,
  readProductionStretcherSettings,
  productionStretcherGate,
  sweepCommercialStretcherAutoShare,

  WHEELCHAIR_SERVICE_KEY,
  PRODUCTION_WHEELCHAIR_SWITCH,
  PRODUCTION_WHEELCHAIR_ADMIN_ID,
  readProductionWheelchairSettings,
  productionWheelchairGate,
  sweepCommercialWheelchairAutoShare,

  PRODUCTION_PRIVATE_CHARTER_SWITCH,
  PRODUCTION_PRIVATE_CHARTER_ADMIN_ID,
  readProductionPrivateCharterSettings,
  productionPrivateCharterGate,
  sweepPrivateCharterAutoShare,
};
