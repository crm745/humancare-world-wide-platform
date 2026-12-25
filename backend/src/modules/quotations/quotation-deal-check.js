// The live Bitrix24 check of a quotation version before it reaches a patient. ONE definition, used by the automatic publication sweep
// (quotation-auto-publish.service.js) and by a person's publication of a Commercial quotation (quotations.service.js). Read only: crm.deal.get.
// Private Charter also needs the Deal's whole identity (private-charter-identity.js), and its live file is downloaded and its checksum compared, both
// automatically (checkForAutomation) and for a person's publication (checkPrivateCharterDealNow). Nothing here writes to Bitrix24 or changes a quotation;
// the one write is a queued synchronization when the live file's bytes are found to differ.
const { isReviewStatus } = require('../../common/constants/deal-review.constants');
const { linkProfileProblem, dealProblem, isClosedStage } = require('../bitrix/bitrix-profile-runtime');
const { serviceValueProblem } = require('../bitrix/deal-document-safeguards');
const { privateCharterReadProblem } = require('../bitrix/private-charter-identity');
const { quotationFieldsForProfile, readQuotationSignature, sameAsHead, NO_FILE, enqueueQuotationContentCheck, isClosedHomecareDeal } = require('../bitrix/quotation-outbox');
const { isQuotationSyncActive } = require('../bitrix/bitrix-config');
const { resolveProfile, PROFILE_ACTUAL, HMR_PROFILE, HMR_QUOTED_STAGE_ID, HOMECARE_PROFILE, HOMECARE_QUOTED_STAGE_ID, GA_PROFILE, GA_QUOTED_STAGE_ID, MVT_PROFILE, MVT_QUOTED_STAGE_ID, TELE_PROFILE, TELE_QUOTED_STAGE_ID, MARINE_PROFILE, MARINE_QUOTED_STAGE_ID } = require('../bitrix/bitrix-profiles');
const { isMortalDealKey, HOMECARE_SERVICE_KEY, GROUND_SERVICE_KEY, MVT_SERVICE_KEY, TELE_SERVICE_KEY, MARINE_SERVICE_KEY } = require('../bitrix/bitrix-config');
const { homecareDealEligibilityProblem } = require('../bitrix/hhc-deal');
const { groundDealEligibilityProblem } = require('../bitrix/ga-deal');
const { mvtSpaEligibilityProblem } = require('../bitrix/mvt-spa');
const { teleSpaEligibilityProblem } = require('../bitrix/tele-spa');
const { marineDealEligibilityProblem } = require('../bitrix/marine-deal');
const bitrixDealApi = require('../bitrix/bitrix-deal.api');
const bitrixSpaApi = require('../bitrix/bitrix-spa.api');
const { REQUIRED_STAGE_ID } = require('./quotation-auto-publish.config');

// Private Charter: the Deal of the version must be the Case's linked Deal and carry this request's identity. Resolves a short code or null.
async function privateCharterProblem({ prisma, env }, profile, q, deal) {
  const caseRecord = await prisma.case.findUnique({ where: { id: q.caseId }, include: { serviceRequest: true } });
  const identity = caseRecord && await privateCharterReadProblem({ prisma, env, profile, caseRecord, dealId: q.bitrixDealId, deal });
  return caseRecord && !identity ? null : 'deal_identity_mismatch';
}

// The Deal must be this Case's Deal, in the stage "Quoted", still holding exactly this file, amount and currency (and, Commercial, the travel type's own
// Required Service). Resolves { problem } (a short code) or { facts } (what was verified, for the audit trail).
// `requiredStage` is the one stage a quotation may be published in (the Private Charter / Commercial "Quoted" stage unless the caller names its own: HMR's).
async function checkDeal({ prisma, api, env }, profile, q, { caseRecord, serviceKey, commercial, requiredStage = REQUIRED_STAGE_ID }) {
  const fields = quotationFieldsForProfile(profile);
  const link = await prisma.bitrixDealLink.findUnique({ where: { caseId: q.caseId } });
  if (!link || !link.bitrixDealId || link.bitrixDealId !== q.bitrixDealId) return { problem: 'deal_not_linked' };
  if (isReviewStatus(link.syncStatus)) return { problem: 'case_under_review' };
  // Private Charter: a link left in "error" (a Deal that could not be verified) is unresolved, so a person looks first.
  if (!commercial && link.syncStatus === 'error') return { problem: 'deal_link_unresolved' };
  if (linkProfileProblem(link, profile)) return { problem: 'deal_profile_mismatch' };
  const read = await api.getDeal(q.bitrixDealId, { env, ...(commercial && { serviceKey, capability: 'quotation' }) });
  if (read.status !== 'ok') return { problem: 'bitrix_unavailable' };
  if (dealProblem(profile, read.deal, q.bitrixDealId, caseRecord.referenceNumber)) return { problem: 'deal_mismatch' };
  if (commercial && serviceValueProblem(serviceKey, read.deal, env)) return { problem: 'travel_type_mismatch' };
  if (!commercial) {
    const identity = await privateCharterProblem({ prisma, env }, profile, q, read.deal);
    if (identity) return { problem: identity };
  }
  if (read.deal.STAGE_ID !== requiredStage) return { problem: 'stage_not_quoted' };
  const signature = readQuotationSignature(read.deal, fields, profile);
  if (signature.fileId === NO_FILE || signature.fileId === 'invalid' || !sameAsHead(signature, q)) return { problem: 'bitrix_content_differs' };
  return { facts: { serviceKey, bitrixDealId: q.bitrixDealId, bitrixStageId: read.deal.STAGE_ID, dealSyncStatus: link.syncStatus ?? null, scanStatus: q.scanStatus } };
}

// The same check for a PERSON's publication of a Commercial quotation, on the environment's own profile. Anything that stops the Deal from being read
// (no usable profile, a switch off, Bitrix24 unreachable) is a problem: nothing is published on an unchecked Deal.
async function checkCommercialDealNow({ prisma, api, env }, q, caseRecord) {
  const profile = resolveProfile(env);
  if (!profile || profile.name !== PROFILE_ACTUAL || !quotationFieldsForProfile(profile)) return { problem: 'bitrix_unavailable' };
  try {
    return await checkDeal({ prisma, api: api || bitrixDealApi, env }, profile, q, { caseRecord, serviceKey: caseRecord.serviceRequest.serviceKey, commercial: true });
  } catch {
    return { problem: 'bitrix_unavailable' };
  }
}

// The same check for a PERSON's publication of an HMR quotation, on HMR's FIXED profile (never BITRIX_DEAL_PROFILE). It is Commercial's strict check (the link, the
// Deal ID, Category 16, the exact Case reference, the Required Service option, the Quoted stage C16:UC_HE6L52, and the stored file id, amount and currency) PLUS the
// bytes of the live file against the stored checksum, with the Deal read again afterwards: a PDF changed while it was being fetched is seen too. Read only: nothing
// is written and no synchronization is queued. Anything that cannot be read (a switch off, Bitrix24 unreachable, a category that is missing) is a problem: nothing is
// published on an unchecked Deal.
async function checkHmrDealNow({ prisma, api, env }, q, caseRecord) {
  const fields = quotationFieldsForProfile(HMR_PROFILE);
  const serviceKey = caseRecord && caseRecord.serviceRequest && caseRecord.serviceRequest.serviceKey;
  if (!fields || !isMortalDealKey(serviceKey)) return { problem: 'bitrix_unavailable' };
  const ctx = { prisma, api: api || bitrixDealApi, env };
  const found = { caseRecord, serviceKey, commercial: true, requiredStage: HMR_QUOTED_STAGE_ID };
  try {
    const first = await checkDeal(ctx, HMR_PROFILE, q, found);
    if (first.problem) return first;
    const field = await ctx.api.getDealFileField(q.bitrixDealId, fields.FILE, { env, serviceKey, capability: 'quotation', expectedCategoryId: HMR_PROFILE.categoryId });
    if (field.status !== 'ok') return { problem: 'bitrix_file_unverified' };
    if (!field.file || field.file.id !== q.bitrixFileId) return { problem: 'bitrix_content_differs' };
    const download = await ctx.api.downloadBitrixFile(field.file, { env, serviceKey, capability: 'quotation' });
    if (download.sha256 !== q.sha256) return { problem: 'bitrix_file_changed' };
    return await checkDeal(ctx, HMR_PROFILE, q, found);
  } catch {
    return { problem: 'bitrix_unavailable' };
  }
}


// HHC: verify the approved request, fixed Category 22 Deal, exact quotation
// fields and the actual PDF bytes. The Deal is read again after downloading.
async function checkHomecareDealNow({ prisma, api, env }, q, caseRecord) {
  const request = caseRecord && caseRecord.serviceRequest;
  if (!caseRecord || !request || request.serviceKey !== HOMECARE_SERVICE_KEY) {
    return { problem: 'deal_identity_mismatch' };
  }

  const eligibility = homecareDealEligibilityProblem(
    caseRecord,
    request,
    { allowClosed: true }
  );
  if (eligibility) return { problem: eligibility };

  if (!Number.isInteger(request.userId) || request.userId < 1) {
    return { problem: 'patient_missing' };
  }
  if (!caseRecord.referenceNumber ||
      caseRecord.referenceNumber !== request.referenceNumber) {
    return { problem: 'reference_mismatch' };
  }

  const fields = quotationFieldsForProfile(HOMECARE_PROFILE);
  if (!fields) return { problem: 'bitrix_unavailable' };

  const ctx = { prisma, api: api || bitrixDealApi, env };
  const found = {
    caseRecord,
    serviceKey: HOMECARE_SERVICE_KEY,
    commercial: true,
    requiredStage: HOMECARE_QUOTED_STAGE_ID,
  };

  try {
    const first = await checkDeal(ctx, HOMECARE_PROFILE, q, found);
    if (first.problem) return first;

    const field = await ctx.api.getDealFileField(
      q.bitrixDealId,
      fields.FILE,
      {
        env,
        serviceKey: HOMECARE_SERVICE_KEY,
        capability: 'quotation',
        expectedCategoryId: HOMECARE_PROFILE.categoryId,
      }
    );

    if (field.status !== 'ok') return { problem: 'bitrix_file_unverified' };
    if (!field.file || String(field.file.id) !== String(q.bitrixFileId)) {
      return { problem: 'bitrix_content_differs' };
    }

    const download = await ctx.api.downloadBitrixFile(field.file, {
      env,
      serviceKey: HOMECARE_SERVICE_KEY,
      capability: 'quotation',
    });

    if (!download || download.sha256 !== q.sha256) {
      return { problem: 'bitrix_file_changed' };
    }

    return await checkDeal(ctx, HOMECARE_PROFILE, q, found);
  } catch {
    return { problem: 'bitrix_unavailable' };
  }
}

// HHC: may a new draft still be made for this Deal? It must be this Case's linked, verified Category 22 Deal and still open (any open stage). Read only.
async function checkHomecareDealOpen({ prisma, api, env }, q, caseRecord) {
  try {
    const link = await prisma.bitrixDealLink.findUnique({ where: { caseId: q.caseId } });
    if (!link || !link.bitrixDealId || link.bitrixDealId !== q.bitrixDealId) return { problem: 'deal_not_linked' };
    if (linkProfileProblem(link, HOMECARE_PROFILE)) return { problem: 'deal_profile_mismatch' };
    const read = await (api || bitrixDealApi).getDeal(q.bitrixDealId, { env, serviceKey: HOMECARE_SERVICE_KEY, capability: 'quotation' });
    if (read.status !== 'ok') return { problem: 'bitrix_unavailable' };
    if (dealProblem(HOMECARE_PROFILE, read.deal, q.bitrixDealId, caseRecord.referenceNumber) || serviceValueProblem(HOMECARE_SERVICE_KEY, read.deal, env)) return { problem: 'deal_mismatch' };
    if (isClosedStage(HOMECARE_PROFILE, read.deal.STAGE_ID) || isClosedHomecareDeal(HOMECARE_PROFILE, read.deal)) return { problem: 'deal_closed' };
    return { problem: null };
  } catch {
    return { problem: 'bitrix_unavailable' };
  }
}

// The test pipeline has no "Quoted" stage: only its two stages before the service starts may take a quotation.
const TEST_QUOTABLE_STAGES = new Set(['C38:NEW', 'C38:PREPAYMENT_INVOIC']);
function privateCharterStageProblem(profile, stageId) {
  if (isClosedStage(profile, stageId)) return 'deal_closed'; // won or lost
  if (profile.name === PROFILE_ACTUAL) return stageId === REQUIRED_STAGE_ID ? null : 'stage_not_quoted';
  return TEST_QUOTABLE_STAGES.has(stageId) ? null : 'stage_not_eligible';
}

// One read of the live Deal: identity, stage, file id, amount and currency. Resolves { problem } or { fileId }.
// The link is checked first, with the same refusals as checkDeal: an unlinked or unresolved Case causes no call to Bitrix24.
async function readPrivateCharterDeal({ prisma, api, env }, profile, fields, q) {
  const link = await prisma.bitrixDealLink.findUnique({ where: { caseId: q.caseId } });
  if (!link || !link.bitrixDealId || link.bitrixDealId !== q.bitrixDealId) return { problem: 'deal_not_linked' };
  if (isReviewStatus(link.syncStatus)) return { problem: 'case_under_review' };
  if (link.syncStatus === 'error') return { problem: 'deal_link_unresolved' };
  if (linkProfileProblem(link, profile)) return { problem: 'deal_profile_mismatch' };
  const read = await api.getDeal(q.bitrixDealId, { env });
  if (read.status !== 'ok') return { problem: 'bitrix_unavailable' };
  const problem = (await privateCharterProblem({ prisma, env }, profile, q, read.deal)) || privateCharterStageProblem(profile, read.deal.STAGE_ID);
  if (problem) return { problem };
  const signature = readQuotationSignature(read.deal, fields, profile);
  if (signature.fileId === NO_FILE || signature.fileId === 'invalid' || !sameAsHead(signature, q)) return { problem: 'bitrix_content_differs' };
  return { fileId: signature.fileId };
}

// The BYTES of the Deal's live file against this version's checksum (a file id alone proves nothing about the content). null, or:
//   bitrix_content_differs   the file field no longer names this file
//   bitrix_file_changed      the file was downloaded and its content is not the synchronized one; a synchronization of it is queued
//   bitrix_file_unverified   the field or the file could not be read (or that synchronization could not be queued), so nothing is settled
async function liveFileProblem({ prisma, api, env }, profile, fields, q, fileId) {
  try {
    const field = await api.getDealFileField(q.bitrixDealId, fields.FILE, { env });
    if (field.status !== 'ok') return 'bitrix_file_unverified';
    if (!field.file || field.file.id !== fileId) return 'bitrix_content_differs';
    const download = await api.downloadBitrixFile(field.file, { env });
    if (download.sha256 === q.sha256) return null;
    if (isQuotationSyncActive(env)) await enqueueQuotationContentCheck(prisma, q, profile, download.sha256);
    return 'bitrix_file_changed';
  } catch {
    return 'bitrix_file_unverified';
  }
}

// What the sweep verifies, before confirming and again before publishing. Commercial: checkDeal. Private Charter: checkDeal, the live file's content, then
// checkDeal once more, so a change made while the file was being fetched is seen too.
async function checkForAutomation(ctx, profile, q, found) {
  if (found.serviceKey === HOMECARE_SERVICE_KEY) {
    return checkHomecareDealNow(ctx, q, found.caseRecord);
  }
  if (found.serviceKey === GROUND_SERVICE_KEY) {
    return checkGroundDealNow(ctx, q, found.caseRecord);
  }
  if (found.serviceKey === MVT_SERVICE_KEY) {
    return checkMvtSpaNow(ctx, q, found.caseRecord);
  }
  if (found.serviceKey === TELE_SERVICE_KEY) {
    return checkTeleSpaNow(ctx, q, found.caseRecord);
  }
  if (found.serviceKey === MARINE_SERVICE_KEY) {
    return checkMarineDealNow(ctx, q, found.caseRecord);
  }
  const first = await checkDeal(ctx, profile, q, found);
  if (first.problem || found.commercial) return first;
  const problem = await liveFileProblem(ctx, profile, quotationFieldsForProfile(profile), q, q.bitrixFileId);
  return problem ? { problem } : checkDeal(ctx, profile, q, found);
}

async function checkMarineDealNow({ prisma, api, env }, q, caseRecord) {
  const request = caseRecord && caseRecord.serviceRequest;
  if (!caseRecord || !request || request.serviceKey !== MARINE_SERVICE_KEY) return { problem: 'deal_identity_mismatch' };
  const eligibility = marineDealEligibilityProblem(caseRecord, request, { allowClosed: true });
  if (eligibility) return { problem: eligibility };
  if (!Number.isInteger(request.userId) || request.userId < 1) return { problem: 'patient_missing' };
  if (!caseRecord.referenceNumber || caseRecord.referenceNumber !== request.referenceNumber) return { problem: 'reference_mismatch' };
  const link = await prisma.bitrixDealLink.findUnique({ where: { caseId: q.caseId } });
  if (!link || !link.bitrixDealId || link.bitrixDealId !== q.bitrixDealId) return { problem: 'deal_not_linked' };
  if (link.entityType !== 'deal') return { problem: 'deal_profile_mismatch' };
  const fields = quotationFieldsForProfile(MARINE_PROFILE);
  if (!fields) return { problem: 'bitrix_unavailable' };
  const ctx = { prisma, api: api || bitrixDealApi, env };
  const found = { caseRecord, serviceKey: MARINE_SERVICE_KEY, commercial: true, requiredStage: MARINE_QUOTED_STAGE_ID };
  try {
    const first = await checkDeal(ctx, MARINE_PROFILE, q, found);
    if (first.problem) return first;
    const field = await ctx.api.getDealFileField(q.bitrixDealId, fields.FILE, {
      env, serviceKey: MARINE_SERVICE_KEY, capability: 'quotation', expectedCategoryId: MARINE_PROFILE.categoryId, allowMultiple: true, fileId: q.bitrixFileId,
    });
    if (field.status !== 'ok') return { problem: 'bitrix_file_unverified' };
    if (!field.file || String(field.file.id) !== String(q.bitrixFileId)) return { problem: 'bitrix_content_differs' };
    const download = await ctx.api.downloadBitrixFile(field.file, { env, serviceKey: MARINE_SERVICE_KEY, capability: 'quotation' });
    if (!download || download.sha256 !== q.sha256) return { problem: 'bitrix_file_changed' };
    return await checkDeal(ctx, MARINE_PROFILE, q, found);
  } catch {
    return { problem: 'bitrix_unavailable' };
  }
}

async function checkGroundDealNow({ prisma, api, env }, q, caseRecord) {
  const request = caseRecord && caseRecord.serviceRequest;
  if (!caseRecord || !request || request.serviceKey !== GROUND_SERVICE_KEY) return { problem: 'deal_identity_mismatch' };
  const eligibility = groundDealEligibilityProblem(caseRecord, request, { allowClosed: true });
  if (eligibility) return { problem: eligibility };
  if (!Number.isInteger(request.userId) || request.userId < 1) return { problem: 'patient_missing' };
  if (!caseRecord.referenceNumber || caseRecord.referenceNumber !== request.referenceNumber) return { problem: 'reference_mismatch' };
  const fields = quotationFieldsForProfile(GA_PROFILE);
  if (!fields) return { problem: 'bitrix_unavailable' };
  const ctx = { prisma, api: api || bitrixDealApi, env };
  const found = { caseRecord, serviceKey: GROUND_SERVICE_KEY, commercial: true, requiredStage: GA_QUOTED_STAGE_ID };
  try {
    const first = await checkDeal(ctx, GA_PROFILE, q, found);
    if (first.problem) return first;
    const field = await ctx.api.getDealFileField(q.bitrixDealId, fields.FILE, {
      env, serviceKey: GROUND_SERVICE_KEY, capability: 'quotation', expectedCategoryId: GA_PROFILE.categoryId, allowMultiple: true, fileId: q.bitrixFileId,
    });
    if (field.status !== 'ok') return { problem: 'bitrix_file_unverified' };
    if (!field.file || field.file.id !== q.bitrixFileId) return { problem: 'bitrix_content_differs' };
    const download = await ctx.api.downloadBitrixFile(field.file, { env, serviceKey: GROUND_SERVICE_KEY, capability: 'quotation' });
    if (download.sha256 !== q.sha256) return { problem: 'bitrix_file_changed' };
    return await checkDeal(ctx, GA_PROFILE, q, found);
  } catch {
    return { problem: 'bitrix_unavailable' };
  }
}

// A PERSON's publication of a Private Charter quotation: the Deal's identity and stage, the file, amount and currency, and the bytes of the live file against
// this version's checksum. The Deal is read again AFTER the download, so a change made while the file was being fetched is seen too.
async function checkPrivateCharterDealNow({ prisma, api, env }, q) {
  const profile = resolveProfile(env);
  const fields = profile && quotationFieldsForProfile(profile);
  if (!fields) return { problem: 'bitrix_unavailable' };
  const ctx = { prisma, api: api || bitrixDealApi, env };
  try {
    const first = await readPrivateCharterDeal(ctx, profile, fields, q);
    if (first.problem) return first;
    const file = await liveFileProblem(ctx, profile, fields, q, first.fileId);
    if (file) return { problem: file === 'bitrix_file_unverified' ? 'bitrix_unavailable' : 'bitrix_content_differs' }; // a person's codes, as before
    const last = await readPrivateCharterDeal(ctx, profile, fields, q);
    return last.problem ? last : { facts: {} };
  } catch {
    return { problem: 'bitrix_unavailable' };
  }
}

function verifyMvtSpaSnapshot(item, fields, q) {
  if (String(item.id) !== String(q.bitrixDealId) || String(item.categoryId) !== String(MVT_PROFILE.categoryId)) return { problem: 'deal_mismatch' };
  if (MVT_PROFILE.closedStageIds.includes(item.stageId)) return { problem: 'deal_closed' };
  if (item.stageId !== MVT_QUOTED_STAGE_ID) return { problem: 'deal_stage_changed' };
  const normalized = {
    ...item,
    opportunity: item.opportunity ?? item.OPPORTUNITY,
    currencyId: item.currencyId ?? item.CURRENCY_ID,
  };
  const signature = readQuotationSignature(normalized, fields, MVT_PROFILE);
  if (signature.fileId === NO_FILE || signature.fileId === 'invalid' || !sameAsHead(signature, q)) {
    return { problem: 'bitrix_content_differs' };
  }
  return { problem: null };
}

async function checkMvtSpaNow({ env }, q, caseRecord) {
  const request = caseRecord && caseRecord.serviceRequest;
  if (!caseRecord || !request || request.serviceKey !== MVT_SERVICE_KEY) return { problem: 'deal_identity_mismatch' };
  const eligibility = mvtSpaEligibilityProblem(caseRecord, request, { allowClosed: true });
  if (eligibility) return { problem: eligibility };
  if (!Number.isInteger(request.userId) || request.userId < 1) return { problem: 'patient_missing' };
  if (!caseRecord.referenceNumber || caseRecord.referenceNumber !== request.referenceNumber) return { problem: 'reference_mismatch' };
  const fields = quotationFieldsForProfile(MVT_PROFILE);
  if (!fields) return { problem: 'bitrix_unavailable' };
  try {
    const read = await bitrixSpaApi.getSpaItem(q.bitrixDealId, { env, serviceKey: MVT_SERVICE_KEY, capability: 'quotation' });
    if (read.status === 'not_found') return { problem: 'deal_not_found' };
    if (read.status !== 'ok') return { problem: 'bitrix_unavailable' };
    const first = verifyMvtSpaSnapshot(read.item, fields, q);
    if (first.problem) return first;

    const field = await bitrixSpaApi.getSpaFileField(q.bitrixDealId, fields.FILE, {
      env, serviceKey: MVT_SERVICE_KEY, capability: 'quotation', allowMultiple: true, fileId: q.bitrixFileId,
    });
    if (field.status !== 'ok') return { problem: 'bitrix_file_unverified' };
    if (!field.file || field.file.id !== q.bitrixFileId) return { problem: 'bitrix_content_differs' };
    const download = await bitrixDealApi.downloadBitrixFile(field.file, { env, serviceKey: MVT_SERVICE_KEY, capability: 'quotation' });
    if (download.sha256 !== q.sha256) return { problem: 'bitrix_file_changed' };

    const recheck = await bitrixSpaApi.getSpaItem(q.bitrixDealId, { env, serviceKey: MVT_SERVICE_KEY, capability: 'quotation' });
    if (recheck.status === 'not_found') return { problem: 'deal_not_found' };
    if (recheck.status !== 'ok') return { problem: 'bitrix_unavailable' };
    const second = verifyMvtSpaSnapshot(recheck.item, fields, q);
    if (second.problem) return second;
    return { problem: null };
  } catch {
    return { problem: 'bitrix_unavailable' };
  }
}

function verifyTeleSpaSnapshot(item, fields, q) {
  if (
    String(item.id) !== String(q.bitrixDealId)
    || (item.entityTypeId != null && Number(item.entityTypeId) !== TELE_PROFILE.entityTypeId)
    || String(item.categoryId) !== String(TELE_PROFILE.categoryId)
  ) {
    return { problem: 'deal_mismatch' };
  }
  if (TELE_PROFILE.closedStageIds.includes(item.stageId)) return { problem: 'deal_closed' };
  if (item.stageId !== TELE_QUOTED_STAGE_ID) return { problem: 'deal_stage_changed' };
  const normalized = {
    ...item,
    opportunity: item.opportunity ?? item.OPPORTUNITY,
    currencyId: item.currencyId ?? item.CURRENCY_ID,
  };
  const signature = readQuotationSignature(normalized, fields, TELE_PROFILE);
  if (signature.fileId === NO_FILE || signature.fileId === 'invalid' || !sameAsHead(signature, q)) {
    return { problem: 'bitrix_content_differs' };
  }
  return { problem: null };
}

async function checkTeleSpaNow({ env, spaApi, api }, q, caseRecord) {
  const spa = spaApi || bitrixSpaApi;
  const downloader = api || bitrixDealApi;
  const request = caseRecord && caseRecord.serviceRequest;
  if (!caseRecord || !request || request.serviceKey !== TELE_SERVICE_KEY) return { problem: 'deal_identity_mismatch' };
  const eligibility = teleSpaEligibilityProblem(caseRecord, request, { allowClosed: true });
  if (eligibility) return { problem: eligibility };
  if (!Number.isInteger(request.userId) || request.userId < 1) return { problem: 'patient_missing' };
  if (!caseRecord.referenceNumber || caseRecord.referenceNumber !== request.referenceNumber) return { problem: 'reference_mismatch' };
  const link = caseRecord.bitrixDealLink;
  if (
    link
    && (
      link.entityType !== 'spa'
      || (link.entityTypeId != null && Number(link.entityTypeId) !== TELE_PROFILE.entityTypeId)
      || link.profile !== TELE_PROFILE.name
      || String(link.categoryId) !== String(TELE_PROFILE.categoryId)
      || String(link.bitrixDealId) !== String(q.bitrixDealId)
    )
  ) {
    return { problem: 'deal_mismatch' };
  }
  const fields = quotationFieldsForProfile(TELE_PROFILE);
  if (!fields) return { problem: 'bitrix_unavailable' };
  const spaOptions = {
    env,
    serviceKey: TELE_SERVICE_KEY,
    capability: 'quotation',
    entityTypeId: TELE_PROFILE.entityTypeId,
    categoryId: TELE_PROFILE.categoryId,
  };
  try {
    const read = await spa.getSpaItem(q.bitrixDealId, spaOptions);
    if (read.status === 'not_found') return { problem: 'deal_not_found' };
    if (read.status !== 'ok') return { problem: 'bitrix_unavailable' };
    const first = verifyTeleSpaSnapshot(read.item, fields, q);
    if (first.problem) return first;

    const field = await spa.getSpaFileField(q.bitrixDealId, fields.FILE, spaOptions);
    if (field.status !== 'ok') return { problem: 'bitrix_file_unverified' };
    if (!field.file || field.file.id !== q.bitrixFileId) return { problem: 'bitrix_content_differs' };
    const download = await downloader.downloadBitrixFile(field.file, { env, serviceKey: TELE_SERVICE_KEY, capability: 'quotation' });
    if (download.sha256 !== q.sha256) return { problem: 'bitrix_file_changed' };

    const recheck = await spa.getSpaItem(q.bitrixDealId, spaOptions);
    if (recheck.status === 'not_found') return { problem: 'deal_not_found' };
    if (recheck.status !== 'ok') return { problem: 'bitrix_unavailable' };
    const second = verifyTeleSpaSnapshot(recheck.item, fields, q);
    if (second.problem) return second;
    return { problem: null };
  } catch {
    return { problem: 'bitrix_unavailable' };
  }
}

module.exports = { checkDeal, checkForAutomation, checkCommercialDealNow, checkPrivateCharterDealNow, checkHmrDealNow, checkHomecareDealNow, checkHomecareDealOpen, checkGroundDealNow, checkMarineDealNow, checkMvtSpaNow, checkTeleSpaNow };
