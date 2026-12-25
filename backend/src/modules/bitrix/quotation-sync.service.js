// The Bitrix24 -> HumanCare quotation synchronization worker. It delivers "bitrix.quotation.sync" outbox events (queued by
// quotation-outbox.js when the Deal's Quotation PDF, amount or currency differ from what is stored).
//
// WHAT IT DOES, per event: re-read the Deal (never trusting the event), verify it is this Case's Deal, read the Quotation PDF,
// download it with the existing safe helper (https, pinned portal host, no redirects, 10 MB, PDF structure check), store it in
// the local uploads folder under a unique non-public key, and record it in case_quotations as a DRAFT with scan_status "pending".
//
// WHAT IT NEVER DOES: write to Bitrix24 (it calls getDeal, getDealFileField and downloadBitrixFile only); confirm, publish or
// accept a quotation; create an invoice or a payment; notify a patient; touch a version that is published, accepted or
// rejected; delete a stored file that a version refers to.
//
// VERSIONING (quotation-versioning.js, decided under the Case row lock with the head version re-read inside the transaction):
//   no version yet -> draft v1 | head unpublished (draft/confirmed) and changed -> that version is updated in place
//   head published/accepted/rejected/withdrawn/superseded and changed -> a NEW draft version | identical content -> nothing.
//   Private Charter also: the same PDF and money under a new file id or amount text -> the unpublished working version takes the new reference (revision + 1,
//   its scan kept). A PDF replaced under the same file id is synchronized like any change, and those bytes are held from automatic publication.
//   EXCEPT a Commercial Case (Stretcher, Wheelchair) with an accepted quotation or an invoice: no version is written at all (commercialProtection(),
//   checked right after the Case lock); the event completes with the protection code and an audit row. Private Charter is not affected.
//
// RETRIES: a read or storage problem that may pass is retried with a growing delay, up to MAX_ATTEMPTS, then the event fails with an
// audit row and an [ALERT] line. A definitive problem (not a PDF, too large, the Deal is not this Case's) fails at once. A corrected
// upload in Bitrix is a different observation and so a new event. Everything is idempotent: the event is unique, the file key is
// derived from the event, a version is unique per (Case, number), and the whole result is one transaction.
const os = require('os');
const crypto = require('crypto');
const { prisma: defaultPrisma } = require('../../db/prisma');
const { isCommercialDealKey, isMortalDealKey, isHomecareDealKey, isGroundDealKey, isMvtSpaKey, isTeleSpaKey, isMarineDealKey, MORTAL_SERVICE_KEY, HOMECARE_SERVICE_KEY, GROUND_SERVICE_KEY, MVT_SERVICE_KEY, TELE_SERVICE_KEY, MARINE_SERVICE_KEY } = require('./bitrix-config');
const { quotationCaseProblem, quotationServiceKeys } = require('../quotations/quotation-eligibility');
const { serviceCapabilityStatus } = require('./deal-services');
const { serviceValueProblem } = require('./deal-document-safeguards');
const { testMarkerProblem, isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { hmrTestMarkerProblem } = require('../../common/safety/hmr-test-case-allowlist');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { gatewayForPass } = require('./queue/dispatcher');
const { resolveProfile, activeProfileName, HMR_PROFILE, HOMECARE_PROFILE, GA_PROFILE, MVT_PROFILE, TELE_PROFILE, MARINE_PROFILE } = require('./bitrix-profiles');
const bitrixSpaApi = require('./bitrix-spa.api');
const { linkProfileProblem, dealProblem, isClosedStage } = require('./bitrix-profile-runtime');
const bitrixDealApi = require('./bitrix-deal.api');
const defaultStore = require('./quotation-sync.store');
const { appendAuditLog } = require('../../common/audit/business-audit');
const { parseQuotationMoney } = require('./quotation-money');
const { contentFingerprint, decideVersion, WORKING_STATUSES, REPLACED_IN_PLACE_HOLD, heldContentMark } = require('./quotation-versioning');
const { readQuotationSignature, sameAsHead, quotationFieldsForProfile, NO_FILE, isClosedHomecareDeal } = require('./quotation-outbox');
const { createQuotationStorage, keyFor } = require('./quotation-storage');
const { privateCharterReadProblem } = require('./private-charter-identity');
const { commercialProtection } = require('../quotations/commercial-quotation-protection');

const LEASE_SECONDS = 120;
const MAX_ATTEMPTS = 8;
const MAX_CLAIMS_RECOVERY = 10;
const BATCH_SIZE = 5;
const LAST_SEEN_THROTTLE_MS = 10 * 60 * 1000;
const CLOSED_CASE_STATUSES = new Set(['completed', 'cancelled']);
const retryDelay = (attempts) => Math.min(60 * attempts, 900);

class LeaseLostError extends Error {
  constructor() { super('The event lease was lost; nothing was written.'); this.name = 'LeaseLostError'; }
}
class ConcurrentChangeError extends Error {
  constructor() { super('The quotation changed during processing; nothing was written.'); this.name = 'ConcurrentChangeError'; }
}

// HMR (mortal) and HHC (homecare) are synchronized exactly like Commercial in everything that matters here: no review step, no Private Charter identity binding and no "replaced under the
// same file id" hold (so the unpublished-version rules are the plain ones), the accepted-quotation / invoice protection applies, and the downloaded file's checksum is
// named in the audit trail. Private Charter is the only service that is not "direct".
const isDirectQuotationKey = (serviceKey) => isCommercialDealKey(serviceKey) || isMortalDealKey(serviceKey) || isHomecareDealKey(serviceKey) || isGroundDealKey(serviceKey) || isMvtSpaKey(serviceKey) || isTeleSpaKey(serviceKey) || isMarineDealKey(serviceKey);

// Services with a Bitrix24 pipeline of their own run in a lane of their own, on a FIXED profile. Every other service is in the 'default' lane.
const FIXED_LANE_PROFILES = Object.freeze({ hmr: HMR_PROFILE, hhc: HOMECARE_PROFILE, ga: GA_PROFILE, mvt: MVT_PROFILE, tele: TELE_PROFILE, marine: MARINE_PROFILE });
const laneOf = (serviceKey) => (isMortalDealKey(serviceKey) ? 'hmr' : isHomecareDealKey(serviceKey) ? 'hhc' : isGroundDealKey(serviceKey) ? 'ga' : isMvtSpaKey(serviceKey) ? 'mvt' : isTeleSpaKey(serviceKey) ? 'tele' : isMarineDealKey(serviceKey) ? 'marine' : 'default');

const makeWorkerId = () => `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`.slice(0, 64);

function buildContext(overrides = {}) {
  return {
    prisma: defaultPrisma, store: defaultStore, api: bitrixDealApi, spaApi: bitrixSpaApi, env: process.env, log: console, storage: null,
    workerId: makeWorkerId(), now: () => new Date(), ...overrides,
  };
}
const storageOf = (ctx) => ctx.storage || (ctx.storage = createQuotationStorage());

// ---- audit ---------------------------------------------------------------------------------------------------------------
const base = (claim, caseRecord) => ({ caseId: caseRecord ? caseRecord.id : claim.caseId, actorType: 'bitrix', source: 'bitrix_quotation', correlationId: `outbox:${claim.id}` });
function quotationAudit(action, claim, caseRecord, row, extra = {}) {
  return {
    ...base(claim, caseRecord), entityType: 'case_quotation', entityId: row.id, action, reasonCode: extra.reasonCode || null,
    afterData: {
      quotationId: row.id, versionNumber: row.versionNumber, bitrixFileId: row.bitrixFileId, bitrixDealId: claim.dealId, status: row.status,
      scanStatus: row.scanStatus, sizeBytes: row.sizeBytes, validationError: row.validationError ?? null,
      ...(caseRecord ? { caseId: caseRecord.id, caseReference: caseRecord.referenceNumber } : {}), eventId: claim.id, ...(extra.after || {}),
    },
    ...(extra.before ? { beforeData: extra.before } : {}),
    idempotencyKey: `${action}:event:${claim.id}`,
  };
}
function eventAudit(action, claim, caseRecord, code) {
  return {
    ...base(claim, caseRecord), entityType: 'integration_outbox', entityId: claim.id, action, reasonCode: `code:${String(code).toLowerCase().replace(/[^a-z0-9_.:-]/g, '_').slice(0, 56)}`,
    afterData: { eventId: claim.id, bitrixDealId: claim.dealId, ...(caseRecord ? { caseId: caseRecord.id, caseReference: caseRecord.referenceNumber } : {}) },
    idempotencyKey: `${action}:event:${claim.id}`,
  };
}

// ---- results that write no version ----------------------------------------------------------------------------------------
async function finish(ctx, claim, { status, code = null, delaySeconds = 0, audit = null, outcome }) {
  try {
    await ctx.prisma.$transaction(async (tx) => {
      const written = await ctx.store.writeResult(tx, claim, { status, lastError: code, delaySeconds });
      if (written !== 1) throw new LeaseLostError();
      if (audit) await appendAuditLog(tx, audit);
    });
    return { outcome, code };
  } catch (err) {
    if (err instanceof LeaseLostError) { ctx.log.warn(`[quotation-sync] event ${claim.id}: lease lost, result not recorded.`); return { outcome: 'lease_lost' }; }
    throw err;
  }
}
const complete = (ctx, claim, outcome, code = null, audit = null) => finish(ctx, claim, { status: 'completed', code, audit, outcome });

async function failDefinitively(ctx, claim, code, caseRecord = null) {
  ctx.log.error(`[ALERT] Bitrix24 quotation sync event ${claim.id} (deal ${claim.dealId}) failed: ${code}`);
  return finish(ctx, claim, { status: 'failed', code, audit: eventAudit('quotation.sync_failed', claim, caseRecord, code), outcome: 'failed' });
}
async function retryLater(ctx, claim, code, caseRecord = null) {
  if (claim.attempts >= MAX_ATTEMPTS) {
    ctx.log.error(`[ALERT] Bitrix24 quotation sync event ${claim.id} (deal ${claim.dealId}) failed after ${claim.attempts} attempts: ${code}`);
    return finish(ctx, claim, { status: 'failed', code, audit: eventAudit('quotation.sync_failed', claim, caseRecord, code), outcome: 'failed' });
  }
  return finish(ctx, claim, { status: 'pending', code, delaySeconds: retryDelay(claim.attempts), outcome: 'retry' });
}

// ---- Private Charter: the hold on a PDF replaced under the same file id, and a new reference to unchanged content ---------------------------------
async function isHeld(tx, row) {
  const marks = await tx.auditLog.findMany({
    where: { entityType: 'case_quotation', entityId: String(row.id), action: 'quotation.auto_publish_blocked', reasonCode: REPLACED_IN_PLACE_HOLD, correlationId: heldContentMark(row.id, row.sha256) },
    select: { id: true },
  });
  return marks.length > 0;
}

// Written with the content it holds, in the same transaction, so the sweep can never see one without the other. Once per version and content.
async function holdForReview(ctx, tx, claim, caseRecord, row) {
  if (await isHeld(tx, row)) return;
  const mark = heldContentMark(row.id, row.sha256);
  await appendAuditLog(tx, {
    ...quotationAudit('quotation.auto_publish_blocked', claim, caseRecord, row, { reasonCode: REPLACED_IN_PLACE_HOLD }),
    correlationId: mark,
    idempotencyKey: `quotation.auto_publish_blocked:${mark}:${REPLACED_IN_PLACE_HOLD}`,
  });
  ctx.log.error(`[ALERT] [quotation-sync] quotation ${row.id}: the PDF was replaced under the same Bitrix24 file id; not published automatically, needs manual review.`);
}

// An unpublished version of this Deal whose stored file id or money text is no longer what the Deal shows.
const holdsOldReference = (version, claim, signature) => WORKING_STATUSES.has(version.status) && version.bitrixDealId === claim.dealId && !sameAsHead(signature, version);

// The downloaded PDF and the money are exactly the working version's, so only its Bitrix24 reference moves. The caller has verified the Deal's identity and
// downloaded and checked the file. A published, accepted or rejected version is never touched.
async function adoptReference(ctx, claim, caseRecord, content, signature) {
  return ctx.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM cases WHERE id = ${caseRecord.id} FOR UPDATE`;
    const written = await ctx.store.writeResult(tx, claim, { status: 'completed', lastError: null });
    if (written !== 1) throw new LeaseLostError();
    const head = await tx.caseQuotation.findFirst({ where: { caseId: caseRecord.id }, orderBy: { versionNumber: 'desc' } });
    if (!head || head.contentFingerprint !== content.fingerprint) throw new ConcurrentChangeError();
    if (!holdsOldReference(head, claim, signature)) return { outcome: 'unchanged' };
    // The revision changes, so the sweep's own confirmation would no longer be recognised: that one goes back to draft to be confirmed again. A PERSON's
    // confirmation stays, so the sweep still leaves it alone.
    const bySweep = head.status === 'confirmed' && (await tx.auditLog.findMany({
      where: { entityType: 'case_quotation', entityId: String(head.id), action: 'quotation.confirmed', source: 'quotation_auto', idempotencyKey: `quotation.confirmed:${head.id}:r${head.revision - 1}` },
      select: { id: true },
    })).length > 0;
    const fields = {
      bitrixFileId: content.fileId, bitrixAmountRaw: content.money.amountRaw, bitrixCurrencyRaw: content.money.currencyRaw, bitrixDealStageId: content.stageId,
      lastSeenAt: ctx.now(), ...(bySweep && { status: 'draft', confirmedByAdminId: null, confirmedAt: null }),
    };
    const { count } = await tx.caseQuotation.updateMany({
      where: { id: head.id, revision: head.revision, status: { in: [...WORKING_STATUSES] } },
      data: { ...fields, revision: { increment: 1 } },
    });
    if (count !== 1) throw new ConcurrentChangeError();
    const row = { ...head, ...fields, revision: head.revision + 1 };
    await appendAuditLog(tx, quotationAudit('quotation.working_version_updated', claim, caseRecord, row, {
      reasonCode: 'same_content_new_bitrix_reference', before: { status: head.status, bitrixFileId: head.bitrixFileId, sizeBytes: head.sizeBytes }, after: { sha256: head.sha256 },
    }));
    return { outcome: 'reference_updated', quotationId: head.id, versionNumber: head.versionNumber };
  });
}

// ---- the version write ----------------------------------------------------------------------------------------------------
async function writeVersion(ctx, claim, link, caseRecord, content) {
  let stagedUnused = false;
  const result = await ctx.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM cases WHERE id = ${caseRecord.id} FOR UPDATE`; // serialises every quotation writer of this Case
    // A Commercial or HMR Case whose quotation was accepted, or that has an invoice, takes no new or changed version. Decided under the same lock as the write.
    if (isDirectQuotationKey(caseRecord.serviceRequest && caseRecord.serviceRequest.serviceKey)) {
      const protectedBy = await commercialProtection(tx, caseRecord.id);
      if (protectedBy) {
        const done = await ctx.store.writeResult(tx, claim, { status: 'completed', lastError: protectedBy.code });
        if (done !== 1) throw new LeaseLostError();
        await appendAuditLog(tx, eventAudit('quotation.sync_blocked_by_protection', claim, caseRecord, protectedBy.code));
        stagedUnused = true; // the newly staged file is removed below unless some version refers to it
        return { outcome: 'protected', code: protectedBy.code };
      }
    }
    const written = await ctx.store.writeResult(tx, claim, { status: 'completed', lastError: null });
    if (written !== 1) throw new LeaseLostError();
    const head = await tx.caseQuotation.findFirst({ where: { caseId: caseRecord.id }, orderBy: { versionNumber: 'desc' } });
    const decision = decideVersion(head, content.fingerprint);

    if (decision.action === 'unchanged') {
      stagedUnused = true; // somebody (an earlier event) already stored this exact content
      const seen = head.lastSeenAt ? ctx.now().getTime() - new Date(head.lastSeenAt).getTime() : Infinity;
      if (seen > LAST_SEEN_THROTTLE_MS) await tx.caseQuotation.updateMany({ where: { id: head.id, revision: head.revision }, data: { lastSeenAt: ctx.now() } });
      return { outcome: 'unchanged' };
    }
    const fields = {
      bitrixDealId: claim.dealId, bitrixFileId: content.fileId, bitrixAmountRaw: content.money.amountRaw, bitrixCurrencyRaw: content.money.currencyRaw,
      bitrixDealStageId: content.stageId, contentFingerprint: content.fingerprint, storageProvider: content.storageProvider || 'local', storageKey: content.storageKey,
      sizeBytes: content.sizeBytes, sha256: content.sha256, amount: content.money.amount, currency: content.money.currency,
      validationError: content.money.error, lastSeenAt: ctx.now(),
    };
    // Private Charter: other bytes under the file id the head already has, or held bytes that no person has published yet.
    const hold = !isDirectQuotationKey(caseRecord.serviceRequest && caseRecord.serviceRequest.serviceKey) && Boolean(head) && (head.sha256 !== content.sha256
      ? head.bitrixFileId === content.fileId
      : !head.publishedAt && await isHeld(tx, head));
    // Commercial publication is automatic, so its trail also names the downloaded file's checksum.
    const proof = isDirectQuotationKey(caseRecord.serviceRequest && caseRecord.serviceRequest.serviceKey) ? { sha256: content.sha256 } : {};
    if (decision.action === 'create') {
      const row = await tx.caseQuotation.create({
        data: { caseId: caseRecord.id, dealLinkId: link.id, versionNumber: decision.versionNumber, ...fields, status: 'draft', workingSlot: 1, scanStatus: 'pending', revision: 0 },
      });
      await appendAuditLog(tx, quotationAudit('quotation.version_created', claim, caseRecord, row, { reasonCode: head ? 'content_changed_after_head' : 'first_upload', after: { ...(head && { previousQuotationId: head.id }), ...proof } }));
      if (hold) await holdForReview(ctx, tx, claim, caseRecord, row);
      return { outcome: 'created', quotationId: row.id, versionNumber: row.versionNumber };
    }
    // update_working: the unpublished working version takes the new content; a confirmed one returns to draft.
    const { count } = await tx.caseQuotation.updateMany({
      where: { id: head.id, revision: head.revision, status: { in: ['draft', 'confirmed'] } },
      data: {
        ...fields, status: 'draft', workingSlot: 1, confirmedByAdminId: null, confirmedAt: null,
        scanStatus: 'pending', scanEngine: null, scanDetail: null, scannedAt: null, scanAttempts: 0, scanNextAttemptAt: null, revision: { increment: 1 },
      },
    });
    if (count !== 1) throw new ConcurrentChangeError();
    const row = { ...head, ...fields, status: 'draft', scanStatus: 'pending', revision: head.revision + 1 };
    await appendAuditLog(tx, quotationAudit('quotation.working_version_updated', claim, caseRecord, row, {
      reasonCode: head.status === 'confirmed' ? 'confirmed_returned_to_draft' : 'content_changed_before_publication',
      before: { status: head.status, bitrixFileId: head.bitrixFileId, sizeBytes: head.sizeBytes },
      after: proof,
    }));
    if (hold) await holdForReview(ctx, tx, claim, caseRecord, row);
    return { outcome: 'updated', quotationId: head.id, versionNumber: head.versionNumber };
  });

  // A staged file that no version refers to (an identical version already existed) is removed; one that is referenced is never touched.
  if (stagedUnused) {
    const referenced = await ctx.prisma.caseQuotation.findUnique({ where: { storageKey: content.storageKey }, select: { id: true } });
    if (!referenced) await storageOf(ctx).remove(content.storageKey, content.storageProvider || 'local').catch(() => undefined);
  }
  return result;
}

// Was this event queued because the publication check found other bytes under the same file id (quotation-outbox.js)?
async function asksContentCheck(ctx, claim) {
  const event = await ctx.prisma.integrationOutbox.findFirst({ where: { id: claim.id }, select: { payload: true } });
  return Boolean(event && event.payload && event.payload.verifyContent === true);
}

// ---- one event ------------------------------------------------------------------------------------------------------------
// `lane` is how the event was found: 'default' (Private Charter and Commercial: the profile named by BITRIX_DEAL_PROFILE, no default), 'hmr' or 'hhc' (found by that
// service's own finder: its FIXED profile, never BITRIX_DEAL_PROFILE). A lane only ever processes its own services: an HMR or HHC Case in the default lane, or another
// service's in their lanes, is refused before any Bitrix24 call.
async function processQuotationEvent(ctx, claim, lane = 'default') {
  const mortalLane = lane === 'hmr';
  const fixedLane = Object.prototype.hasOwnProperty.call(FIXED_LANE_PROFILES, lane);
  // The profile decides the pipeline's quotation fields, category, reference field and closed stages.
  const profile = fixedLane ? FIXED_LANE_PROFILES[lane] : resolveProfile(ctx.env);
  if (!profile) {
    ctx.log.error(`[quotation-sync] event ${claim.id}: not processed (profile_not_configured).`);
    return { outcome: 'profile_not_configured' };
  }
  const link = await ctx.prisma.bitrixDealLink.findUnique({ where: { caseId: claim.caseId }, include: { case: { include: { serviceRequest: true } } } });
  if (!link || !link.bitrixDealId || link.bitrixDealId !== claim.dealId) return failDefinitively(ctx, claim, 'deal_not_linked');
  const linkedKey = link.case && link.case.serviceRequest && link.case.serviceRequest.serviceKey;
  if (laneOf(linkedKey) !== lane) {
    ctx.log.error(`[quotation-sync] event ${claim.id}: not processed (service_lane_mismatch).`);
    return { outcome: 'service_lane_mismatch' };
  }
  // A Case's Deal of the other profile is never read: nothing is called and the event is left as it is.
  const linkIssue = linkProfileProblem(link, profile);
  if (linkIssue) {
    ctx.log.error(`[quotation-sync] event ${claim.id}: not processed (${linkIssue}).`);
    return { outcome: linkIssue };
  }
  // The profile's own quotation fields. If they are missing or unusable, refuse (definitively; nothing is read or stored) rather than read another
  // pipeline's fields from this Deal.
  const quotationFields = quotationFieldsForProfile(profile); // fields valid AND the PDF field verified single-file
  if (!quotationFields) return failDefinitively(ctx, claim, 'quotation_not_configured');
  const caseRecord = link.case;
  const request = caseRecord && caseRecord.serviceRequest;
  const commercial = isCommercialDealKey(request && request.serviceKey);
  const direct = commercial || fixedLane; // Commercial, HMR or HHC: no Private Charter identity binding, no review hold
  // A Commercial, HMR or HHC event waits untouched while its switch is off, or (outside explicit production) for a record without the E2E-TEST marker.
  if (direct) {
    const blocked = !serviceCapabilityStatus(request.serviceKey, 'quotation', ctx.env).allowed ? 'quotation_switched_off' : (mortalLane ? hmrTestMarkerProblem(caseRecord, request, ctx.env) : testMarkerProblem(request.patientName, ctx.env));
    if (blocked) {
      ctx.log.warn(`[quotation-sync] event ${claim.id}: not processed (${blocked}).`);
      return { outcome: blocked };
    }
  }
  if (quotationCaseProblem(caseRecord && { ...caseRecord, bitrixDealLink: link }, request, ctx.env)) return failDefinitively(ctx, claim, 'case_not_eligible', caseRecord);
  // A Commercial, HMR or HHC read names its service, so the API client checks that service's switches and no Private Charter one.
  const access = { env: ctx.env, ...(direct && { serviceKey: request.serviceKey, capability: 'quotation' }) };
  if (CLOSED_CASE_STATUSES.has(caseRecord.status)) return complete(ctx, claim, 'case_closed', 'case_closed');

  const isSpa = profile.entityType === 'spa';
  const spaApi = ctx.spaApi || bitrixSpaApi;
  const spaAccess = isSpa ? { ...access, entityTypeId: profile.entityTypeId, categoryId: profile.categoryId } : access;
  const read = isSpa
    ? await spaApi.getSpaItem(claim.dealId, spaAccess).then((r) => ({ status: r.status, deal: r.item && { ...r.item, STAGE_ID: r.item.stageId, OPPORTUNITY: r.item.OPPORTUNITY ?? r.item.opportunity, CURRENCY_ID: r.item.CURRENCY_ID ?? r.item.currencyId }, reason: r.reason }))
    : await ctx.api.getDeal(claim.dealId, access);
  if (read.status === 'not_found') return failDefinitively(ctx, claim, 'deal_not_found', caseRecord);
  if (read.status !== 'ok') return retryLater(ctx, claim, 'bitrix_read_failed', caseRecord);
  const deal = read.deal;
  const dealIssue = isSpa
    ? (link.entityType !== 'spa' || (link.entityTypeId != null && Number(link.entityTypeId) !== profile.entityTypeId) || String(deal.id) !== String(claim.dealId) || (deal.entityTypeId != null && Number(deal.entityTypeId) !== profile.entityTypeId) || String(deal.categoryId) !== String(profile.categoryId) ? `${profile.name}_identity_mismatch` : null)
    : (dealProblem(profile, deal, claim.dealId, caseRecord.referenceNumber) || (direct ? serviceValueProblem(request.serviceKey, deal, ctx.env) : null));
  if (dealIssue) return failDefinitively(ctx, claim, dealIssue, caseRecord);
  // Private Charter: no file is read, downloaded or stored from a Deal whose identity is not verified (private-charter-identity.js).
  if (!direct) {
    const identity = await privateCharterReadProblem({ prisma: ctx.prisma, env: ctx.env, profile, caseRecord, dealId: claim.dealId, deal });
    if (identity === 'run_secret_missing') return retryLater(ctx, claim, identity, caseRecord);
    if (identity) return failDefinitively(ctx, claim, `identity_${identity}`, caseRecord);
  }
  if (isClosedStage(profile, deal.STAGE_ID) || isClosedHomecareDeal(profile, deal)) return complete(ctx, claim, 'deal_closed', 'deal_closed');

  const signature = readQuotationSignature(deal, quotationFields, profile);
  if (signature.fileId === 'invalid') return retryLater(ctx, claim, 'file_field_unreadable', caseRecord);
  const head = await ctx.prisma.caseQuotation.findFirst({ where: { caseId: caseRecord.id }, orderBy: { versionNumber: 'desc' } });

  if (signature.fileId === NO_FILE) {
    if (!head || head.bitrixFileId == null) return complete(ctx, claim, 'no_file', 'no_file');
    // The file was removed in Bitrix. Nothing is deleted or changed here; Operations are told, once.
    ctx.log.error(`[ALERT] Bitrix24 quotation file removed for case ${caseRecord.id} (deal ${claim.dealId}); the stored version is unchanged.`);
    return complete(ctx, claim, 'file_removed', 'file_removed', quotationAudit('quotation.file_removed_in_bitrix', claim, caseRecord, head, { reasonCode: 'file_empty_in_bitrix' }));
  }
  if (sameAsHead(signature, head) && (direct || !(await asksContentCheck(ctx, claim)))) return complete(ctx, claim, 'unchanged', 'unchanged');

  // Only now the file itself: the one extra read that carries the download link, then the download.
  // HMR and HHC: this read is separate from the identity read above, so it also asserts the Deal's own category (16 or 22) in its answer; a missing category is a refusal.
  const fileRead = isSpa
    ? await spaApi.getSpaFileField(claim.dealId, quotationFields.FILE, {
      ...spaAccess,
      ...(profile.quotationFileMultiple && { allowMultiple: true, fileId: signature.fileId }),
    })
    : await ctx.api.getDealFileField(
      claim.dealId,
      quotationFields.FILE,
      fixedLane
        ? { ...access, expectedCategoryId: profile.categoryId, ...(profile.quotationFileMultiple && { allowMultiple: true, fileId: signature.fileId }) }
        : access,
    );
  if (fileRead.status === 'not_found') return failDefinitively(ctx, claim, 'deal_not_found', caseRecord);
  if (fileRead.status !== 'ok') return retryLater(ctx, claim, 'bitrix_file_read_failed', caseRecord);
  if (!fileRead.file || fileRead.file.id !== signature.fileId) return retryLater(ctx, claim, 'file_changed_during_read', caseRecord);

  let download;
  try {
    download = await ctx.api.downloadBitrixFile(fileRead.file, access);
  } catch (err) {
    const code = err && err.code ? `download_${String(err.code).slice(0, 40)}` : 'download_error';
    return err && err.outcome === 'definitive' ? failDefinitively(ctx, claim, code, caseRecord) : retryLater(ctx, claim, code, caseRecord);
  }

  const money = parseQuotationMoney(signature.amountRaw, signature.currencyRaw);
  const fingerprint = contentFingerprint({ pdfSha256: download.sha256, amount: money.amount, currency: money.currency, amountRaw: money.amountRaw, currencyRaw: money.currencyRaw });
  const storageKey = keyFor(caseRecord.id, claim.id, download.sha256);
  const content = { fileId: signature.fileId, money, fingerprint, storageKey, sizeBytes: download.byteCount, sha256: download.sha256, stageId: typeof deal.STAGE_ID === 'string' ? deal.STAGE_ID.slice(0, 64) : null };

  const settle = async (write) => {
    try {
      return await write();
    } catch (err) {
      if (err instanceof LeaseLostError) { ctx.log.warn(`[quotation-sync] event ${claim.id}: lease lost, result not recorded.`); return { outcome: 'lease_lost' }; }
      if (err instanceof ConcurrentChangeError) return retryLater(ctx, claim, 'concurrent_change', caseRecord);
      throw err;
    }
  };

  // The identical content may already be the head (the same PDF uploaded again): nothing to store. Private Charter's unpublished version still takes the new
  // file id, or it could never match the Deal again.
  const latest = await ctx.prisma.caseQuotation.findFirst({ where: { caseId: caseRecord.id }, orderBy: { versionNumber: 'desc' } });
  if (latest && decideVersion(latest, fingerprint).action === 'unchanged') {
    if (direct || !holdsOldReference(latest, claim, signature)) return complete(ctx, claim, 'unchanged', 'unchanged_content');
    return settle(() => adoptReference(ctx, claim, caseRecord, content, signature));
  }

  try {
    const put = await storageOf(ctx).putIfAbsent(storageKey, download.bytes, download.sha256);
    content.storageProvider = (put && put.provider) || storageOf(ctx).provider || 'local'; // the provider that really holds the file
  } catch (err) {
    const permanent = err && ['key_invalid', 'conflict', 'hash_mismatch', 'empty_file'].includes(err.code);
    return permanent ? failDefinitively(ctx, claim, `storage_${err.code}`, caseRecord) : retryLater(ctx, claim, `storage_${(err && err.code) || 'error'}`, caseRecord);
  }

  return settle(() => writeVersion(ctx, claim, link, caseRecord, content));
}

// One pass. Does nothing at all unless at least one service's quotation processing is on (quotation-eligibility.js).
async function runQuotationSync(overrides = {}) {
  const ctx = buildContext(overrides);
  const services = quotationServiceKeys(ctx.env);
  if (!services.length) return { active: false, claimed: 0 };
  // Every Bitrix call of this worker passes the shared gateway at the API layer; here it is only asked BEFORE anything is claimed, so an open circuit
  // pauses the pass without using up a single delivery attempt.
  ctx.gateway = ctx.gateway || gatewayForPass(overrides);
  const start = ctx.gateway.canStartPortal();
  if (!start.ok) return { active: true, claimed: 0, results: [], paused: start.reason };
  const scope = ctx.scope;
  await ctx.store.recoverExpiredLeases(ctx.prisma, { maxClaims: MAX_CLAIMS_RECOVERY, ...(scope && { caseIds: scope.caseIds }) });
  let claimed = 0;
  const results = [];
  // Each service has its own batch, so one service's backlog never takes another's place.
  const ids = [];
  const fixedLaneIds = new Map(); // event id -> lane, for events found by the HMR or HHC finder: processed in that lane only
  for (const serviceKey of services) {
    if (serviceKey === MORTAL_SERVICE_KEY || serviceKey === HOMECARE_SERVICE_KEY || serviceKey === GROUND_SERVICE_KEY || serviceKey === MVT_SERVICE_KEY || serviceKey === TELE_SERVICE_KEY || serviceKey === MARINE_SERVICE_KEY) {
      const found = serviceKey === MORTAL_SERVICE_KEY
        ? await ctx.store.findHmrCandidateIds(ctx.prisma, BATCH_SIZE, scope, isProductionDataEnvironment(ctx.env), ctx.env)
        : serviceKey === HOMECARE_SERVICE_KEY
          ? await ctx.store.findHomecareCandidateIds(ctx.prisma, BATCH_SIZE, scope, isProductionDataEnvironment(ctx.env))
          : serviceKey === GROUND_SERVICE_KEY
            ? await ctx.store.findGroundCandidateIds(ctx.prisma, BATCH_SIZE, scope, isProductionDataEnvironment(ctx.env))
            : serviceKey === MVT_SERVICE_KEY
              ? await ctx.store.findMvtCandidateIds(ctx.prisma, BATCH_SIZE, scope, isProductionDataEnvironment(ctx.env))
              : serviceKey === TELE_SERVICE_KEY
                ? await ctx.store.findTeleCandidateIds(ctx.prisma, BATCH_SIZE, scope, isProductionDataEnvironment(ctx.env))
                : await ctx.store.findMarineCandidateIds(ctx.prisma, BATCH_SIZE, scope, isProductionDataEnvironment(ctx.env));
      for (const id of found) fixedLaneIds.set(id, laneOf(serviceKey));
      ids.push(...found);
      continue;
    }
    ids.push(...(serviceKey === PRIVATE_CHARTER_KEY
      ? await ctx.store.findCandidateIds(ctx.prisma, BATCH_SIZE, scope, activeProfileName(ctx.env))
      : await ctx.store.findCommercialCandidateIds(ctx.prisma, BATCH_SIZE, scope, serviceKey, isProductionDataEnvironment(ctx.env))));
  }
  for (const id of ids) {
    const claim = await ctx.store.claim(ctx.prisma, { id, workerId: ctx.workerId, leaseSeconds: LEASE_SECONDS });
    if (!claim) continue;
    claimed += 1;
    try {
      results.push({ eventId: id, ...(await processQuotationEvent(ctx, claim, fixedLaneIds.get(id) || 'default')) });
    } catch (err) {
      // Rolled back or unknown: nothing partial exists. The lease expires and recovery retries the event.
      ctx.log.error(`[quotation-sync] event ${claim.id}: ${err && err.name ? err.name : 'error'}; left for lease recovery.`);
    }
  }
  return { active: true, claimed, results };
}

module.exports = { runQuotationSync, processQuotationEvent, LeaseLostError, ConcurrentChangeError, LEASE_SECONDS, MAX_ATTEMPTS, BATCH_SIZE, retryDelay };
