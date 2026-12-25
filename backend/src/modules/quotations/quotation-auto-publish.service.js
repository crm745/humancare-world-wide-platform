// Automatic confirmation and publication of a Private Charter or Commercial (Stretcher / Wheelchair) quotation after a CLEAN scan. It adds NO rule of its own to a quotation: it decides only
// WHETHER an Admin action may be taken for a person, and then calls the EXISTING confirmQuotation and publishQuotation (quotations.service.js), unchanged
// except for their optional `automation` marker, which only changes who the audit row says acted (actor type "system", source "quotation_auto"; the
// designated Admin's id and role are still recorded). So the clean-scan gate, the amount / currency / validation rules, the file-hash check, the Case lock,
// the revision compare-and-set, the idempotent audit rows, the single "quotation_ready" notification and the queuing of its push deliveries all come from the one existing code (publishQuotation): this
// sweep sends and queues nothing of its own.
//
// A version is acted on ONLY when EVERY rule passes; anything else is left exactly as it is for a person (or the next sweep):
//   switch      QUOTATION_AUTO_PUBLISH=true, an explicit cutoff, the designated Admin, and the service's own quotation switch; where it may run depends on
//               the service (quotation-auto-publish.config.js)
//   admin       the designated Admin (id from the configuration) exists, role "admin" (never a superadmin), status "active", not disabled, not locked: re-read on EVERY
//               sweep and again before each of the two actions
//   version     the HEAD version of its Case, a draft, scan "clean", amount and currency present, no validation error, created at or after the cutoff
//   settled     its scan finished at least SETTLE seconds ago (default and minimum 120). Any change of the PDF, amount or currency resets the scan, so a version
//               that changed lately has a recent (or no) scan time
//   bitrix      the Deal is read live (read only) and must be the Case's Deal of the actual pipeline (Category 0), sit in the stage "Quoted" (UC_R55CKV) and still hold
//               EXACTLY this file, amount and currency. Private Charter also: the file is downloaded and its checksum must be this version's
//   case        an open, eligible Case (quotation-eligibility.js), not under Deal review, with NO accepted live quotation and NO invoice (those need a person).
//               Commercial also: the Deal's Required Service must be the travel type's own
//   again       no person looks at the document, so after confirming and immediately BEFORE publishing, the version, the case and the bitrix rules are all
//               read and checked a second time; publishQuotation also re-reads, under the Case lock, the review state and waiting syncs (Private Charter)
//   evidence    Commercial only: the confirmation and publication audit rows record the checksum, file, amount, currency, travel type, stage and review
//               state that were verified; a blocked version gets one "quotation.auto_publish_blocked" row per revision and reason (Private Charter: for the
//               reasons in PRIVATE_CHARTER_RECORDED)
//   batch       versions that can never be published at their revision take no place. Private Charter's batch also ROTATES, so versions that keep failing
//               for a passing reason cannot hold newer ones back; every one is still retried in turn
// It never creates an invoice or a payment, never writes to Bitrix, never starts a charge. A version a PERSON confirmed (and did not publish) is left alone: only a
// confirmation this sweep itself made (its own audit row for this exact revision) is carried on to publication.
const { prisma: defaultPrisma } = require('../../db/prisma');
const bitrixDealApi = require('../bitrix/bitrix-deal.api');
const { isCommercialDealKey, isPrivateCharterAutoPublishRequested, HOMECARE_SERVICE_KEY, GROUND_SERVICE_KEY, MVT_SERVICE_KEY, TELE_SERVICE_KEY, MARINE_SERVICE_KEY } = require('../bitrix/bitrix-config');
const { quotationCaseProblem } = require('./quotation-eligibility');
const { isDevelopmentDatabase } = require('../../common/safety/development-databases');
const { testMarkerProblem, TEST_MARKER } = require('../../common/safety/test-data-marker');
const { isUnderDealReview, REFUND_REVIEW } = require('../../common/constants/deal-review.constants');
const { enqueuePushDeliveries } = require('../notifications/push-delivery-enqueue');
const { appendAuditLog } = require('../../common/audit/business-audit');
const quotations = require('./quotations.service');
const { checkForAutomation } = require('./quotation-deal-check');
const { readSettings, isRequested, productionDatabaseName, privateCharterProductionProblem, cutoffFor } = require('./quotation-auto-publish.config');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { REPLACED_IN_PLACE_HOLD, heldContentMark } = require('../bitrix/quotation-versioning');

const BATCH = 10;
const REFUSAL_REPEAT_MS = 60 * 60 * 1000;
const CLOSED_CASE_STATUSES = new Set(['completed', 'cancelled']);
const SAFE_TOKEN = /[^A-Za-z0-9_.,:-]/g;
// A version blocked for one of these AT ITS CURRENT REVISION can never be published at that revision, so it gives its place in the batch to the
// next one. (A refunded Case stays under review permanently, so that review counts too; any other review can be resolved.)
const PERMANENT_BLOCKS = new Set(['accepted_quotation_live', 'accepted_quotation_immutable', 'case_has_invoice']);
const REFUND_BLOCK = 'case_under_review';
// Private Charter: the same, plus a payment, and a live file whose downloaded content is not the synchronized one (a person must look; a new revision is
// looked at afresh), and content the synchronization took from a PDF replaced under the same file id (a person must look at it; marked per content, not
// per revision). A failure to READ anything is never in this list.
const PRIVATE_CHARTER_PERMANENT = new Set([...PERMANENT_BLOCKS, 'case_has_payment', 'bitrix_file_changed', REPLACED_IN_PLACE_HOLD]);
// HHC: a live PDF whose bytes differ from the stored, scanned quotation cannot be published at this revision.
// Unlike Private Charter, HHC has no payment-specific or replaced-in-place hold rules.
const HOMECARE_PERMANENT = new Set([...PERMANENT_BLOCKS, 'bitrix_file_changed']);
const HOMECARE_RECORDED = new Set([...HOMECARE_PERMANENT]);
const GROUND_PERMANENT = new Set([...PERMANENT_BLOCKS, 'bitrix_file_changed']);
const GROUND_RECORDED = new Set([...GROUND_PERMANENT]);
const MVT_PERMANENT = new Set([...PERMANENT_BLOCKS, 'bitrix_file_changed']);
const MVT_RECORDED = new Set([...MVT_PERMANENT]);
const TELE_PERMANENT = new Set([...PERMANENT_BLOCKS, 'bitrix_file_changed']);
const TELE_RECORDED = new Set([...TELE_PERMANENT]);
const MARINE_PERMANENT = new Set([...PERMANENT_BLOCKS, 'bitrix_file_changed']);
const MARINE_RECORDED = new Set([...MARINE_PERMANENT]);
const PRIVATE_CHARTER_RECORDED = new Set([...PRIVATE_CHARTER_PERMANENT, 'deal_identity_mismatch', 'deal_link_unresolved', 'bitrix_file_unverified', REFUND_BLOCK]);
const MANUAL_REVIEW_BLOCKS = new Set(['bitrix_file_changed', 'bitrix_file_unverified']);
// Not a finding about the quotation: nothing to record, the next sweep simply tries again.
const UNRECORDED_BLOCKS = new Set(['bitrix_unavailable', 'service_not_enabled', 'admin_unusable']);

function buildContext(overrides = {}) {
  return { prisma: defaultPrisma, api: bitrixDealApi, enqueuePush: enqueuePushDeliveries, storage: null, env: process.env, now: () => new Date(), log: console, ...overrides };
}

// What a log line may say about an error: its name and code. Never the message (it can quote values) or any query.
const describe = (err) => [String((err && err.name) || 'error').replace(SAFE_TOKEN, '_').slice(0, 60), ...(err && typeof err.code === 'string' ? [`code=${err.code.replace(SAFE_TOKEN, '_').slice(0, 20)}`] : [])].join(' ');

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

// The DATABASE SERVER's own answer, not just the URL.
async function databaseIsDevelopment(ctx) {
  try {
    const rows = await ctx.prisma.$queryRaw`SELECT DATABASE() AS db`;
    return Boolean(rows && rows[0] && isDevelopmentDatabase(rows[0].db));
  } catch { return false; }
}

// Production Private Charter: the server must be on exactly BITRIX_PRODUCTION_DATABASE_NAME, which DATABASE_URL has already been found to name.
async function databaseIsConfiguredProduction(ctx) {
  try {
    const rows = await ctx.prisma.$queryRaw`SELECT DATABASE() AS db`;
    const name = rows && rows[0] && rows[0].db;
    return typeof name === 'string' && name === productionDatabaseName(ctx.env);
  } catch { return false; }
}

// Production Private Charter was asked for. A sweep that leaves it out says why (a code, never a value): at once, again when the reason changes,
// and then hourly, not on every sweep. A sweep that includes it (code null) forgets what was said.
const reportedRefusals = new WeakMap(); // by logger
function reportPrivateCharter(ctx, code) {
  if (ctx.env.NODE_ENV !== 'production' || !isRequested(ctx.env) || !isPrivateCharterAutoPublishRequested(ctx.env)) return;
  if (!code) { reportedRefusals.delete(ctx.log); return; }
  const last = reportedRefusals.get(ctx.log);
  const at = ctx.now().getTime();
  if (last && last.code === code && at - last.at < REFUSAL_REPEAT_MS) return;
  reportedRefusals.set(ctx.log, { code, at });
  ctx.log.error(`[quotation-auto-publish] Private Charter automatic publication refused: ${code}`);
}

// Did THIS sweep confirm this exact revision? (Its own audit row; a person's confirmation is never carried on to publication.)
async function confirmedByAutomation(ctx, q) {
  if (q.revision < 1) return false;
  const row = await ctx.prisma.auditLog.findFirst({
    where: { entityType: 'case_quotation', entityId: String(q.id), action: 'quotation.confirmed', source: 'quotation_auto', idempotencyKey: `quotation.confirmed:${q.id}:r${q.revision - 1}` },
    select: { id: true },
  });
  return Boolean(row);
}

// The Case's own rules, read now. Resolves { problem, caseRecord, serviceKey, commercial } (problem null = passed).
async function checkCase(ctx, settings, q) {
  const caseRecord = await ctx.prisma.case.findFirst({ where: { id: q.caseId }, include: { serviceRequest: true, bitrixDealLink: true } });
  if (!caseRecord) return { problem: 'case_not_found' };
  if (quotationCaseProblem(caseRecord, caseRecord.serviceRequest, ctx.env)) return { problem: 'case_not_eligible' };
  const { serviceKey } = caseRecord.serviceRequest;
  const commercial = isCommercialDealKey(serviceKey);
  const found = (problem) => ({ problem, caseRecord, serviceKey, commercial });
  if (!settings.serviceKeys.includes(serviceKey)) return found('service_not_enabled');
  if (isUnderDealReview(caseRecord)) return found('case_under_review');
  // Commercial: outside production only synthetic (E2E-TEST) records are published automatically. A person's confirm and publish are not affected.
  if (commercial && testMarkerProblem(caseRecord.serviceRequest.patientName, ctx.env)) return found('test_marker_required');
  if (CLOSED_CASE_STATUSES.has(caseRecord.status)) return found('case_closed');
  if (await ctx.prisma.caseQuotation.findFirst({ where: { caseId: q.caseId, liveSlot: 1, status: 'accepted' }, select: { id: true } })) return found('accepted_quotation_live');
  if (await ctx.prisma.invoice.findFirst({ where: { caseId: q.caseId }, select: { id: true } })) return found('case_has_invoice');
  return found(null);
}

// Commercial, and the Private Charter reasons above: one row per version revision and reason, however many sweeps find the same thing. A failure to record never changes the outcome.
async function recordBlocked(ctx, settings, q, found, reason) {
  const recordedForService = found.serviceKey === HOMECARE_SERVICE_KEY
    ? HOMECARE_RECORDED.has(reason)
    : found.serviceKey === GROUND_SERVICE_KEY
      ? GROUND_RECORDED.has(reason)
      : found.serviceKey === MVT_SERVICE_KEY
        ? MVT_RECORDED.has(reason)
        : found.serviceKey === TELE_SERVICE_KEY
          ? TELE_RECORDED.has(reason)
          : found.serviceKey === MARINE_SERVICE_KEY
            ? MARINE_RECORDED.has(reason)
            : found.commercial || PRIVATE_CHARTER_RECORDED.has(reason);
  if (UNRECORDED_BLOCKS.has(reason) || !recordedForService) return;
  const code = String(reason).toLowerCase().replace(/[^a-z0-9_.:-]/g, '_').slice(0, 64);
  try {
    await appendAuditLog(ctx.prisma, {
      caseId: q.caseId, entityType: 'case_quotation', entityId: q.id, action: 'quotation.auto_publish_blocked', actorType: 'system',
      actorId: String(settings.adminId), actorRole: 'admin', source: 'quotation_auto', reasonCode: code,
      afterData: {
        quotationId: q.id, versionNumber: q.versionNumber, caseId: q.caseId, caseReference: found.caseRecord.referenceNumber, serviceKey: found.serviceKey,
        status: q.status, scanStatus: q.scanStatus, sha256: q.sha256, bitrixFileId: q.bitrixFileId,
      },
      correlationId: `quotation:${q.id}:r${q.revision}`, idempotencyKey: `quotation.auto_publish_blocked:${q.id}:r${q.revision}:${code}`,
    });
    // Reached once per revision and reason (a repeat is refused by the unique key above).
    if (MANUAL_REVIEW_BLOCKS.has(reason)) ctx.log.error(`[ALERT] [quotation-auto-publish] quotation ${q.id}: not published, needs manual review (${code})`);
  } catch (err) {
    if (!err || err.code !== 'P2002') ctx.log.error(`[quotation-auto-publish] quotation ${q.id}: the blocked publication was not recorded (${describe(err)})`);
  }
}

// One quotation. Resolves { id, outcome } where outcome is a short code. Never throws for data-driven refusals.
async function processOne(ctx, settings, id) {
  const done = (outcome) => ({ id, outcome });
  const q = await ctx.prisma.caseQuotation.findUnique({ where: { id } });
  if (!q || (q.status !== 'draft' && q.status !== 'confirmed')) return done('not_working_version');
  if (q.status === 'confirmed' && !(await confirmedByAutomation(ctx, q))) return done('confirmed_by_person');

  // The version itself.
  const head = await ctx.prisma.caseQuotation.findFirst({ where: { caseId: q.caseId }, orderBy: { versionNumber: 'desc' }, select: { id: true } });
  if (!head || head.id !== q.id) return done('not_head_version');
  if (q.scanStatus !== 'clean') return done('scan_not_clean');
  if (q.amount == null || q.currency == null || q.validationError) return done('quotation_invalid');
  const settledSince = new Date(Math.max(+new Date(q.createdAt), q.scannedAt ? +new Date(q.scannedAt) : Infinity));
  if (!q.scannedAt || ctx.now().getTime() - settledSince.getTime() < settings.settleSeconds * 1000) return done('not_settled');

  // The Case, then Bitrix.
  const found = await checkCase(ctx, settings, q);
  const since = found.serviceKey && cutoffFor(settings, found.serviceKey); // each service has its own cutoff
  if (since && new Date(q.createdAt) < since) return done('before_cutoff');
  const blocked = async (row, reason, outcome = reason) => { await recordBlocked(ctx, settings, row, found, reason); return done(outcome); };
  if (found.problem) return found.caseRecord ? blocked(q, found.problem) : done(found.problem);
  const first = await checkForAutomation(ctx, settings.profile, q, found);
  if (first.problem) return blocked(q, first.problem);

  const act = { adminId: settings.adminId, adminRole: 'admin', automation: true };
  // The same publication path as an Admin's click, with the same injection points: how push deliveries are queued (`enqueuePush`) and the environment that
  // decides whether a run may queue them at all (a test, scoped or synthetic run never does).
  const deps = { prisma: ctx.prisma, storage: ctx.storage || undefined, now: ctx.now, enqueuePush: ctx.enqueuePush, env: ctx.env, log: ctx.log };
  let revision = q.revision;
  let confirmedNow = false;
  let current = q;
  const refused = (code) => `refused:${String(code).replace(SAFE_TOKEN, '_').slice(0, 40)}${confirmedNow ? ':confirmed' : ''}`;
  const stop = (reason) => blocked(current, reason, refused(reason));
  try {
    if (q.status === 'draft') {
      if (await adminProblem(ctx, settings.adminId)) return done('admin_unusable');
      const result = await quotations.confirmQuotation({ quotationId: q.id, revision: q.revision, ...act, evidence: first.facts }, deps);
      confirmedNow = !result.alreadyConfirmed;
      revision = result.quotation.revision;
    }
    // Nothing verified above is trusted for the publication: it is all read again.
    current = (await ctx.prisma.caseQuotation.findUnique({ where: { id: q.id } })) || q;
    if (current.status !== 'confirmed' || current.revision !== revision) return stop('quotation_changed');
    const again = await checkCase(ctx, settings, current);
    if (again.problem) return stop(again.problem);
    if (again.serviceKey !== found.serviceKey) return stop('travel_type_mismatch');
    const second = await checkForAutomation(ctx, settings.profile, current, again);
    if (second.problem) return stop(second.problem);
    if (await adminProblem(ctx, settings.adminId)) return done('admin_unusable');
    const published = await quotations.publishQuotation({ quotationId: q.id, revision, ...act, evidence: second.facts }, deps);
    return done(published.alreadyPublished ? 'already_published' : 'published');
  } catch (err) {
    if (err && err.statusCode && err.publicCode) return stop(err.publicCode);
    throw err;
  }
}

// Which of these candidates can never be published at their current revision: a recorded permanent block of exactly that revision, or a
// confirmation a PERSON made (the sweep never carries one on). A new revision has neither, so it is looked at afresh. Every other refusal is retried.
async function blockedForGood(ctx, rows, permanent) {
  const out = new Set();
  if (!rows.length) return out;
  const marks = await ctx.prisma.auditLog.findMany({
    where: { entityType: 'case_quotation', action: 'quotation.auto_publish_blocked', entityId: { in: rows.map((r) => String(r.id)) }, reasonCode: { in: [...permanent, REFUND_BLOCK] } },
    select: { correlationId: true, reasonCode: true },
  });
  for (const row of rows) {
    const keys = [`quotation:${row.id}:r${row.revision}`, heldContentMark(row.id, row.sha256)];
    const mine = marks.filter((m) => keys.includes(m.correlationId)).map((m) => m.reasonCode);
    if (mine.some((code) => permanent.has(code))) { out.add(row.id); continue; }
    if (mine.includes(REFUND_BLOCK)) {
      const link = await ctx.prisma.bitrixDealLink.findUnique({ where: { caseId: row.caseId } });
      if (link && link.syncStatus === REFUND_REVIEW) { out.add(row.id); continue; }
    }
    if (row.status === 'confirmed' && !(await confirmedByAutomation(ctx, row))) out.add(row.id);
  }
  return out;
}

// The oldest `wanted` candidates of one service, paging on past the ones blocked for good, so they never use up the batch.
async function dueCandidates(ctx, where, pageSize, permanent, wanted = pageSize) {
  const due = [];
  for (let skip = 0; due.length < wanted; skip += pageSize) {
    const page = await ctx.prisma.caseQuotation.findMany({ where, orderBy: { id: 'asc' }, ...(skip && { skip }), take: pageSize, select: { id: true, caseId: true, revision: true, status: true, sha256: true } });
    const gone = await blockedForGood(ctx, page, permanent);
    due.push(...page.filter((r) => !gone.has(r.id)));
    if (page.length < pageSize) break;
  }
  return due.slice(0, wanted).map(({ id }) => ({ id }));
}

// Private Charter's turn-taking: each batch starts after the last version of the previous one and wraps around (candidates are in id order). Kept in
// memory only: after a restart it begins at the oldest again.
let privateCharterCursor = 0;
function nextInTurn(candidates, limit) {
  const start = Math.max(0, candidates.findIndex((c) => c.id > privateCharterCursor));
  const batch = [...candidates.slice(start), ...candidates.slice(0, start)].slice(0, limit);
  if (batch.length) privateCharterCursor = batch[batch.length - 1].id;
  return batch;
}

let running = false; // one pass at a time within this process; across processes the Case lock and the compare-and-set decide

/** One sweep. Resolves { active, code?, checked, results }. While the switch is off, or anything about the configuration, the database or the designated Admin is not
 *  exactly right, nothing is read beyond that check and nothing is written. */
async function sweepQuotationAutoPublish(overrides = {}) {
  const ctx = buildContext(overrides);
  const { settings, problem } = readSettings(ctx.env);
  if (problem) {
    reportPrivateCharter(ctx, privateCharterProductionProblem(ctx.env) || problem);
    return { active: false, code: problem, checked: 0, results: [] };
  }
  if (running) return { active: true, skipped: 'already_running', checked: 0, results: [] };
  running = true;
  try {
    if (settings.developmentOnly && !(await databaseIsDevelopment(ctx))) return { active: false, code: 'database_not_humancare_dev', checked: 0, results: [] };
    const serverRefused = !settings.developmentOnly && settings.serviceKeys.includes(PRIVATE_CHARTER_KEY) && !(await databaseIsConfiguredProduction(ctx));
    if (serverRefused) settings.serviceKeys = settings.serviceKeys.filter((key) => key !== PRIVATE_CHARTER_KEY); // Commercial is not affected
    if (!settings.developmentOnly) {
      reportPrivateCharter(ctx, serverRefused ? 'private_charter_database_not_production'
        : settings.serviceKeys.includes(PRIVATE_CHARTER_KEY) ? null : privateCharterProductionProblem(ctx.env));
    }
    if (serverRefused && !settings.serviceKeys.length) return { active: false, code: 'private_charter_database_not_production', checked: 0, results: [] };
    const blocked = await adminProblem(ctx, settings.adminId);
    if (blocked) return { active: true, code: blocked, checked: 0, results: [] };

    const cutoff = new Date(ctx.now().getTime() - settings.settleSeconds * 1000);
    // One batch per service, so one service's waiting drafts never take another's place. Outside explicit production only E2E-TEST records are offered
    // for Commercial (processOne checks the marker again).
    const due = [];
    for (const serviceKey of settings.serviceKeys) {
      const commercial = isCommercialDealKey(serviceKey);
      const serviceRequest = { serviceKey, ...(commercial && settings.developmentOnly ? { patientName: { startsWith: TEST_MARKER } } : {}) };
      const where = {
        ...(overrides.quotationIds ? { id: { in: overrides.quotationIds } } : {}),
        ...(overrides.caseIds ? { caseId: { in: overrides.caseIds } } : {}), // a one-time runner limits a pass to the Cases it was given
        // A closed Case takes no place either (it is a candidate again if it is reopened).
        case: { is: { serviceRequest: { is: serviceRequest }, status: { notIn: [...CLOSED_CASE_STATUSES] } } },
        status: { in: ['draft', 'confirmed'] }, scanStatus: 'clean', createdAt: { gte: cutoffFor(settings, serviceKey) }, scannedAt: { lte: cutoff },
        amount: { not: null }, currency: { not: null }, validationError: null,
      };
      const limit = overrides.limit || BATCH;
      if (commercial) {
        due.push(...await dueCandidates(ctx, where, limit, PERMANENT_BLOCKS));
      } else if (serviceKey === HOMECARE_SERVICE_KEY) {
        // HHC uses its own permanent blocks and direct selection; no Private Charter rotation or holds.
        due.push(...await dueCandidates(ctx, where, limit, HOMECARE_PERMANENT));
      } else if (serviceKey === GROUND_SERVICE_KEY) {
        // GA uses its own permanent blocks and direct selection; no Private Charter rotation or holds.
        due.push(...await dueCandidates(ctx, where, limit, GROUND_PERMANENT));
      } else if (serviceKey === MVT_SERVICE_KEY) {
        // MVT uses its own permanent blocks and direct selection; no Private Charter rotation or holds.
        due.push(...await dueCandidates(ctx, where, limit, MVT_PERMANENT));
      } else if (serviceKey === TELE_SERVICE_KEY) {
        // Teleconsultation uses its own permanent blocks and direct selection; no Private Charter rotation or holds.
        due.push(...await dueCandidates(ctx, where, limit, TELE_PERMANENT));
      } else if (serviceKey === MARINE_SERVICE_KEY) {
        // Marine uses its own permanent blocks and direct selection; no Private Charter rotation or holds.
        due.push(...await dueCandidates(ctx, where, limit, MARINE_PERMANENT));
      } else {
        due.push(...nextInTurn(await dueCandidates(ctx, where, limit, PRIVATE_CHARTER_PERMANENT, Infinity), limit));
      }
    }
    const results = [];
    for (const { id } of due) {
      try { results.push(await processOne(ctx, settings, id)); } catch (err) {
        ctx.log.error(`[quotation-auto-publish] quotation ${id}: ${describe(err)}`);
        results.push({ id, outcome: 'error' });
      }
    }
    return { active: true, checked: results.length, results };
  } finally {
    running = false;
  }
}

module.exports = { sweepQuotationAutoPublish, processOne, adminProblem, databaseIsDevelopment, BATCH };
