// Human Mortal Remains ONLY: automatic confirmation and publication of a quotation after a CLEAN scan. Separate from the Private Charter / Commercial sweep
// (quotation-auto-publish.service.js), which is neither changed nor read for HMR: this one has its own switch and its own designated Admin.
//
// It adds NO rule of its own to a quotation. It decides only WHETHER an Admin action may be taken for a person, then calls the EXISTING confirmQuotation and
// publishQuotation (quotations.service.js) with their `automation` marker (audit actor "system", source "quotation_auto"). Those keep the clean-scan gate, the
// amount / currency / validation rules, the stored-file checksum, the Case lock, the revision compare-and-set, the accepted-quotation / invoice protection, the
// review hold, the idempotent audit rows and the single "quotation_ready" patient notification.
//
// Because publishQuotation skips the live Bitrix24 check for an automatic call, THIS sweep makes it itself, with the same function a person's publication uses
// (checkHmrDealNow: the HMR link, Deal ID, Category 16, exact Case reference, Required Service, the Quoted stage, the stored file id, amount and currency, and the live
// file's bytes against the stored checksum), before the confirmation and AGAIN immediately before the publication.
//
// A version is acted on only when EVERY rule passes; anything else is left as it is for a person or the next sweep:
//   switch    BITRIX_MORTAL_REMAINS_QUOTATION_AUTO_PUBLISH_ENABLED is exactly "true", HMR quotations are on (deal-services.js 'quotation'), and the designated Admin
//             (BITRIX_MORTAL_REMAINS_QUOTATION_AUTO_PUBLISH_ADMIN_ID) is an active, enabled, unlocked Admin (never a Superadmin), re-read before each action
//   cutoff    BITRIX_MORTAL_REMAINS_QUOTATION_AUTO_PUBLISH_FROM (MANDATORY, an ISO 8601 UTC time that exists on the calendar): only a version whose own CaseQuotation.createdAt is
//             on or after it is ever touched. Quotations that existed before activation (drafts included) are therefore excluded for good, however often the worker retries:
//             createdAt is written once and never changes, and the scan time and the time of the run play no part. Missing or invalid = the sweep is off
//   version   the HEAD version of its Case, a draft (or one THIS sweep confirmed), scan "clean" for at least SETTLE seconds, amount and currency present, no validation error
//   case      an open Case that is eligible for an HMR quotation (quotation-eligibility.js), not under Deal review, no accepted live quotation, no invoice
//   bitrix    checkHmrDealNow passes (read only)
// A quotation a PERSON confirmed is never carried on to publication. It never creates an invoice or payment, never writes to Bitrix24 and never responds for the patient.
const { prisma: defaultPrisma } = require('../../db/prisma');
const bitrixDealApi = require('../bitrix/bitrix-deal.api');
const { MORTAL_SERVICE_KEY } = require('../bitrix/bitrix-config');
const { HMR_PROFILE, PROFILE_HMR } = require('../bitrix/bitrix-profiles');
const { quotationCaseProblem, mortalQuotationOn } = require('./quotation-eligibility');
const { checkHmrDealNow } = require('./quotation-deal-check');
const { isUnderDealReview } = require('../../common/constants/deal-review.constants');
const { hmrTestMarkerProblem } = require('../../common/safety/hmr-test-case-allowlist');
const { enqueuePushDeliveries } = require('../notifications/push-delivery-enqueue');
const quotations = require('./quotations.service');

const HMR_AUTO_PUBLISH_FLAG = 'BITRIX_MORTAL_REMAINS_QUOTATION_AUTO_PUBLISH_ENABLED';
const HMR_AUTO_PUBLISH_ADMIN_VARIABLE = 'BITRIX_MORTAL_REMAINS_QUOTATION_AUTO_PUBLISH_ADMIN_ID';
const HMR_AUTO_PUBLISH_FROM_VARIABLE = 'BITRIX_MORTAL_REMAINS_QUOTATION_AUTO_PUBLISH_FROM';
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SETTLE_SECONDS = 120;
const BATCH = 10;
const CLOSED_CASE_STATUSES = ['completed', 'cancelled'];
const SAFE_TOKEN = /[^A-Za-z0-9_.,:-]/g;

const isHmrAutoPublishRequested = (env = process.env) => env[HMR_AUTO_PUBLISH_FLAG] === 'true';
const adminIdOf = (env) => {
  const raw = env[HMR_AUTO_PUBLISH_ADMIN_VARIABLE];
  return typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : null;
};

// The activation time, or null: exactly ISO 8601 UTC ("2026-12-11T10:00:00Z"), a time that exists on the calendar (30 February or hour 24 is refused, not rolled over).
// Nothing is trimmed or repaired.
function activationFrom(env) {
  const text = env[HMR_AUTO_PUBLISH_FROM_VARIABLE];
  if (typeof text !== 'string' || !ISO_UTC.test(text)) return null;
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === text.slice(0, 19) ? date : null;
}

const buildContext = (overrides = {}) => ({
  prisma: defaultPrisma, api: bitrixDealApi, enqueuePush: enqueuePushDeliveries, storage: null, env: process.env, now: () => new Date(), log: console, svc: quotations, checkDeal: checkHmrDealNow, ...overrides,
});
const describe = (err) => String((err && err.name) || 'error').replace(SAFE_TOKEN, '_').slice(0, 60);

// null when the designated Admin may act, otherwise a short code (the same rule as the other sweep, kept here so that file stays untouched).
async function adminProblem(ctx, adminId) {
  const admin = await ctx.prisma.adminUser.findUnique({ where: { id: adminId }, select: { id: true, role: true, status: true, disabledAt: true, lockedUntil: true } });
  if (!admin) return 'admin_not_found';
  if (admin.role !== 'admin') return 'admin_role_not_admin';
  if (admin.status !== 'active') return 'admin_not_active';
  if (admin.disabledAt) return 'admin_disabled';
  if (admin.lockedUntil && new Date(admin.lockedUntil) > ctx.now()) return 'admin_locked';
  return null;
}

// Did THIS sweep confirm this exact revision? (Its own audit row; a person's confirmation is never carried on.)
async function confirmedByAutomation(ctx, q) {
  if (q.revision < 1) return false;
  const row = await ctx.prisma.auditLog.findFirst({
    where: { entityType: 'case_quotation', entityId: String(q.id), action: 'quotation.confirmed', source: 'quotation_auto', idempotencyKey: `quotation.confirmed:${q.id}:r${q.revision - 1}` },
    select: { id: true },
  });
  return Boolean(row);
}

// The Case's own rules, read now. Resolves { problem, caseRecord } (problem null = passed).
async function checkCase(ctx, q) {
  const caseRecord = await ctx.prisma.case.findFirst({ where: { id: q.caseId }, include: { serviceRequest: true, bitrixDealLink: true } });
  if (!caseRecord || !caseRecord.serviceRequest) return { problem: 'case_not_found' };
  const request = caseRecord.serviceRequest;
  if (request.serviceKey !== MORTAL_SERVICE_KEY) return { problem: 'not_hmr' };
  const link = caseRecord.bitrixDealLink;
  if (!link || link.profile !== PROFILE_HMR || String(link.categoryId) !== String(HMR_PROFILE.categoryId)) return { problem: 'deal_not_hmr' };
  if (quotationCaseProblem(caseRecord, request, ctx.env)) return { problem: 'case_not_eligible' };
  if (hmrTestMarkerProblem(caseRecord, request, ctx.env)) return { problem: 'test_marker_required' };
  if (isUnderDealReview(caseRecord)) return { problem: 'case_under_review' };
  if (CLOSED_CASE_STATUSES.includes(caseRecord.status)) return { problem: 'case_closed' };
  if (await ctx.prisma.caseQuotation.findFirst({ where: { caseId: q.caseId, liveSlot: 1, status: 'accepted' }, select: { id: true } })) return { problem: 'accepted_quotation_live', caseRecord };
  if (await ctx.prisma.invoice.findFirst({ where: { caseId: q.caseId }, select: { id: true } })) return { problem: 'case_has_invoice', caseRecord };
  return { problem: null, caseRecord };
}

/** One quotation. Resolves { id, outcome } (a short code). Never throws for a data-driven refusal. */
async function processOne(ctx, adminId, id, from = activationFrom(ctx.env)) {
  const done = (outcome) => ({ id, outcome });
  if (!from) return done('cutoff_missing_or_invalid');
  const q = await ctx.prisma.caseQuotation.findUnique({ where: { id } });
  if (!q || (q.status !== 'draft' && q.status !== 'confirmed')) return done('not_working_version');
  // Re-checked here, not only in the candidate query: whoever hands this function an id, a version created before activation is never acted on.
  if (!q.createdAt || new Date(q.createdAt) < from) return done('before_cutoff');
  if (q.status === 'confirmed' && !(await confirmedByAutomation(ctx, q))) return done('confirmed_by_person');
  const head = await ctx.prisma.caseQuotation.findFirst({ where: { caseId: q.caseId }, orderBy: { versionNumber: 'desc' }, select: { id: true } });
  if (!head || head.id !== q.id) return done('not_head_version');
  if (q.scanStatus !== 'clean') return done('scan_not_clean');
  if (q.amount == null || q.currency == null || q.validationError) return done('quotation_invalid');
  if (!q.scannedAt || ctx.now().getTime() - new Date(q.scannedAt).getTime() < SETTLE_SECONDS * 1000) return done('not_settled');

  const found = await checkCase(ctx, q);
  if (found.problem) return done(found.problem);
  const first = await ctx.checkDeal({ prisma: ctx.prisma, api: ctx.api, env: ctx.env }, q, found.caseRecord);
  if (first.problem) return done(first.problem);

  const act = { adminId, adminRole: 'admin', automation: true };
  const deps = { prisma: ctx.prisma, storage: ctx.storage || undefined, now: ctx.now, enqueuePush: ctx.enqueuePush, env: ctx.env, log: ctx.log };
  let revision = q.revision;
  try {
    if (q.status === 'draft') {
      if (await adminProblem(ctx, adminId)) return done('admin_unusable');
      const result = await ctx.svc.confirmQuotation({ quotationId: q.id, revision: q.revision, ...act, evidence: first.facts }, deps);
      revision = result.quotation.revision;
    }
    // Nothing verified above is trusted for the publication: the version, the Case, the Admin and the live Deal are all read again.
    const current = await ctx.prisma.caseQuotation.findUnique({ where: { id: q.id } });
    if (!current || current.status !== 'confirmed' || current.revision !== revision) return done('refused:quotation_changed');
    const again = await checkCase(ctx, current);
    if (again.problem) return done(`refused:${again.problem}`);
    const second = await ctx.checkDeal({ prisma: ctx.prisma, api: ctx.api, env: ctx.env }, current, again.caseRecord);
    if (second.problem) return done(`refused:${second.problem}`);
    if (await adminProblem(ctx, adminId)) return done('admin_unusable');
    const published = await ctx.svc.publishQuotation({ quotationId: q.id, revision, ...act, evidence: second.facts }, deps);
    return done(published.alreadyPublished ? 'already_published' : 'published');
  } catch (err) {
    if (err && err.statusCode && err.publicCode) return done(`refused:${String(err.publicCode).replace(SAFE_TOKEN, '_').slice(0, 40)}`);
    throw err;
  }
}

let running = false; // one pass at a time in this process; across processes the Case lock and the compare-and-set decide
let cursor = 0; // candidates are taken in id order after this one and wrap around, so a version that keeps failing never holds newer ones back

/** One sweep. Resolves { active, code?, checked, results }. Switch off or anything wrong with the configuration: nothing is read and nothing is written. */
async function sweepHmrQuotationAutoPublish(overrides = {}) {
  const ctx = buildContext(overrides);
  if (!isHmrAutoPublishRequested(ctx.env)) return { active: false, code: 'switch_off', checked: 0, results: [] };
  if (!mortalQuotationOn(ctx.env)) return { active: false, code: 'hmr_quotation_off', checked: 0, results: [] };
  const adminId = adminIdOf(ctx.env);
  if (!adminId) return { active: false, code: 'admin_id_missing_or_invalid', checked: 0, results: [] };
  const from = activationFrom(ctx.env);
  if (!from) return { active: false, code: 'cutoff_missing_or_invalid', checked: 0, results: [] };
  if (running) return { active: true, skipped: 'already_running', checked: 0, results: [] };
  running = true;
  try {
    const blocked = await adminProblem(ctx, adminId);
    if (blocked) return { active: true, code: blocked, checked: 0, results: [] };
    const scannedBefore = new Date(ctx.now().getTime() - SETTLE_SECONDS * 1000);
    const where = {
      ...(overrides.quotationIds ? { id: { in: overrides.quotationIds } } : {}),
      case: { is: {
        status: { notIn: CLOSED_CASE_STATUSES },
        serviceRequest: { is: { serviceKey: MORTAL_SERVICE_KEY, bitrixLeadId: null } },
        bitrixDealLink: { is: { profile: PROFILE_HMR, categoryId: String(HMR_PROFILE.categoryId) } },
      } },
      status: { in: ['draft', 'confirmed'] }, createdAt: { gte: from }, scanStatus: 'clean', scannedAt: { lte: scannedBefore }, amount: { not: null }, currency: { not: null }, validationError: null,
    };
    const select = { id: true };
    let due = await ctx.prisma.caseQuotation.findMany({ where: { ...where, id: { ...(where.id || {}), gt: cursor } }, orderBy: { id: 'asc' }, take: BATCH, select });
    if (due.length < BATCH && cursor > 0) {
      const wrapped = await ctx.prisma.caseQuotation.findMany({ where: { ...where, id: { ...(where.id || {}), lte: cursor } }, orderBy: { id: 'asc' }, take: BATCH - due.length, select });
      due = [...due, ...wrapped];
    }
    if (due.length) cursor = due[due.length - 1].id;
    const results = [];
    for (const { id } of due) {
      try { results.push(await processOne(ctx, adminId, id, from)); } catch (err) {
        ctx.log.error(`[hmr-quotation-auto-publish] quotation ${id}: ${describe(err)}`);
        results.push({ id, outcome: 'error' });
      }
    }
    return { active: true, checked: results.length, results };
  } finally {
    running = false;
  }
}

module.exports = { sweepHmrQuotationAutoPublish, processOne, isHmrAutoPublishRequested, HMR_AUTO_PUBLISH_FLAG, HMR_AUTO_PUBLISH_ADMIN_VARIABLE, HMR_AUTO_PUBLISH_FROM_VARIABLE, activationFrom, SETTLE_SECONDS };
