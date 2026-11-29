// The live Bitrix24 check of a quotation version before it reaches a patient. ONE definition, used by the automatic publication sweep
// (quotation-auto-publish.service.js) and by a person's publication of a Commercial quotation (quotations.service.js). Read only: one crm.deal.get.
const { isReviewStatus } = require('../../common/constants/deal-review.constants');
const { linkProfileProblem, dealProblem } = require('../bitrix/bitrix-profile-runtime');
const { serviceValueProblem } = require('../bitrix/deal-document-safeguards');
const { quotationFieldsForProfile, readQuotationSignature, sameAsHead, NO_FILE } = require('../bitrix/quotation-outbox');
const { resolveProfile, PROFILE_ACTUAL } = require('../bitrix/bitrix-profiles');
const bitrixDealApi = require('../bitrix/bitrix-deal.api');
const { REQUIRED_STAGE_ID } = require('./quotation-auto-publish.config');

// The Deal must be this Case's Deal, in the stage "Quoted", still holding exactly this file, amount and currency (and, Commercial, the travel type's own
// Required Service). Resolves { problem } (a short code) or { facts } (what was verified, for the audit trail).
async function checkDeal({ prisma, api, env }, profile, q, { caseRecord, serviceKey, commercial }) {
  const fields = quotationFieldsForProfile(profile);
  const link = await prisma.bitrixDealLink.findUnique({ where: { caseId: q.caseId } });
  if (!link || !link.bitrixDealId || link.bitrixDealId !== q.bitrixDealId) return { problem: 'deal_not_linked' };
  if (commercial && isReviewStatus(link.syncStatus)) return { problem: 'case_under_review' };
  if (linkProfileProblem(link, profile)) return { problem: 'deal_profile_mismatch' };
  const read = await api.getDeal(q.bitrixDealId, { env, ...(commercial && { serviceKey, capability: 'quotation' }) });
  if (read.status !== 'ok') return { problem: 'bitrix_unavailable' };
  if (dealProblem(profile, read.deal, q.bitrixDealId, caseRecord.referenceNumber)) return { problem: 'deal_mismatch' };
  if (commercial && serviceValueProblem(serviceKey, read.deal)) return { problem: 'travel_type_mismatch' };
  if (read.deal.STAGE_ID !== REQUIRED_STAGE_ID) return { problem: 'stage_not_quoted' };
  const signature = readQuotationSignature(read.deal, fields);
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

module.exports = { checkDeal, checkCommercialDealNow };
