// Which Cases may have a quotation, and which services' quotation processing is switched on. ONE definition, used by every quotation, invoice and payment
// path. Pure: no database, no network.
//
//   Private Charter   unchanged: assertDealEligible (review workflow, no Lead); processing is on by isQuotationSyncActive.
//   Commercial        Stretcher and Wheelchair only (never the legacy bare "commercialair"): the request's own Case with the same reference, no Lead, a
//                     patient, and a linked Deal of the "actual" pipeline (Category 0). Processing is on by BITRIX_SYNC_ENABLED, BITRIX_DEAL_PROFILE=actual
//                     and BITRIX_COMMERCIAL_QUOTATION_ENABLED; no Private Charter switch is read.
// Corporate Cases have no service request and are never eligible.
//
// `caseRecord` for a Commercial service must carry `bitrixDealLink` { profile, categoryId, bitrixDealId }; without it nothing is eligible.
const { assertDealEligible } = require('../bitrix/deal-outbox');
const { isCommercialDealKey, isQuotationSyncActive, COMMERCIAL_DEAL_FLAGS } = require('../bitrix/bitrix-config');
const { commercialDealEligibilityProblem } = require('../bitrix/deal-outbox.store');
const { serviceCapabilityStatus } = require('../bitrix/deal-services');
const { ACTUAL_PROFILE, PROFILE_ACTUAL } = require('../bitrix/bitrix-profiles');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');

// null when the Case may have a quotation, otherwise a short code. A closed Case is not a reason here: each action has its own rule for that.
function quotationCaseProblem(caseRecord, request) {
  if (!request || !isCommercialDealKey(request.serviceKey)) {
    try { assertDealEligible(caseRecord, request); } catch { return 'not_eligible'; }
    return null;
  }
  const problem = commercialDealEligibilityProblem(caseRecord, request, { allowClosed: true });
  if (problem) return problem;
  if (!Number.isInteger(request.userId) || request.userId < 1) return 'patient_missing';
  if (!caseRecord.referenceNumber || caseRecord.referenceNumber !== request.referenceNumber) return 'reference_mismatch';
  const link = caseRecord.bitrixDealLink;
  if (!link || !link.bitrixDealId) return 'deal_not_linked';
  if (link.profile !== PROFILE_ACTUAL || (link.categoryId != null && String(link.categoryId) !== String(ACTUAL_PROFILE.categoryId))) return 'deal_not_actual';
  return null;
}

// The Commercial services whose quotation processing is switched on now.
const commercialQuotationKeys = (env = process.env) => Object.keys(COMMERCIAL_DEAL_FLAGS).filter((key) => serviceCapabilityStatus(key, 'quotation', env).allowed);

// Every service whose quotation processing is switched on now ([] = the sync, scan and publication workers stay idle).
const quotationServiceKeys = (env = process.env) => [...(isQuotationSyncActive(env) ? [PRIVATE_CHARTER_KEY] : []), ...commercialQuotationKeys(env)];

module.exports = { quotationCaseProblem, commercialQuotationKeys, quotationServiceKeys };
