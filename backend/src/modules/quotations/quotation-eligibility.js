// Which Cases may have a quotation, and which services' quotation processing is switched on. ONE definition, used by every quotation, invoice and payment
// path. Pure: no database, no network.
//
//   Private Charter   unchanged: assertDealEligible (review workflow, no Lead); processing is on by isQuotationSyncActive.
//   Commercial        Stretcher and Wheelchair only (never the legacy bare "commercialair"): the request's own Case with the same reference, no Lead, a
//                     patient, and a linked Deal of the "actual" pipeline (Category 0). Processing is on by BITRIX_SYNC_ENABLED, BITRIX_DEAL_PROFILE=actual
//                     and BITRIX_COMMERCIAL_QUOTATION_ENABLED; no Private Charter switch is read.
//   HMR               Human Mortal Remains ("mortal"), behind its OWN switch (BITRIX_MORTAL_REMAINS_QUOTATION_ENABLED, deal-services.js 'quotation'): the request's own Case
//                     with the same reference, no Lead, a patient, and a linked Deal of the FIXED "hmr" profile in Category 16. With the switch off (or its prerequisites
//                     missing) nothing is eligible, so every quotation, invoice and payment path refuses HMR. No Private Charter or Commercial switch is read.
// Corporate Cases have no service request and are never eligible.
//
// `caseRecord` for a Commercial service must carry `bitrixDealLink` { profile, categoryId, bitrixDealId }; without it nothing is eligible.
const { assertDealEligible } = require('../bitrix/deal-outbox');
const { isCommercialDealKey, isMortalDealKey, isGroundDealKey, isMvtSpaKey, isTeleSpaKey, isMarineDealKey, isQuotationSyncActive, COMMERCIAL_DEAL_FLAGS, MORTAL_SERVICE_KEY, HOMECARE_SERVICE_KEY, GROUND_SERVICE_KEY, MVT_SERVICE_KEY, TELE_SERVICE_KEY, MARINE_SERVICE_KEY } = require('../bitrix/bitrix-config');
const { mortalDealEligibilityProblem } = require('../bitrix/hmr-deal');
const { homecareDealEligibilityProblem } = require('../bitrix/hhc-deal');
const { groundDealEligibilityProblem } = require('../bitrix/ga-deal');
const { mvtSpaEligibilityProblem } = require('../bitrix/mvt-spa');
const { teleSpaEligibilityProblem } = require('../bitrix/tele-spa');
const { marineDealEligibilityProblem } = require('../bitrix/marine-deal');
const { commercialDealEligibilityProblem } = require('../bitrix/deal-outbox.store');
const { serviceCapabilityStatus } = require('../bitrix/deal-services');
const { ACTUAL_PROFILE, PROFILE_ACTUAL, HMR_PROFILE, PROFILE_HMR, HOMECARE_PROFILE, PROFILE_HHC, GA_PROFILE, PROFILE_GA, MVT_PROFILE, PROFILE_MVT, TELE_PROFILE, PROFILE_TELE, MARINE_PROFILE, PROFILE_MARINE } = require('../bitrix/bitrix-profiles');
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');

// HMR: is quotation processing switched on now? (its own switch plus the HMR Deal prerequisites, deal-services.js)
const mortalQuotationOn = (env = process.env) => serviceCapabilityStatus(MORTAL_SERVICE_KEY, 'quotation', env).allowed;

// HHC quotation processing is controlled by its own capability and HHC Deal prerequisites.
const homecareQuotationOn = (env = process.env) => serviceCapabilityStatus(HOMECARE_SERVICE_KEY, 'quotation', env).allowed;

const groundQuotationOn = (env = process.env) => serviceCapabilityStatus(GROUND_SERVICE_KEY, 'quotation', env).allowed;

const mvtQuotationOn = (env = process.env) => serviceCapabilityStatus(MVT_SERVICE_KEY, 'quotation', env).allowed;

const teleQuotationOn = (env = process.env) => serviceCapabilityStatus(TELE_SERVICE_KEY, 'quotation', env).allowed;

const marineQuotationOn = (env = process.env) => serviceCapabilityStatus(MARINE_SERVICE_KEY, 'quotation', env).allowed;

function marineQuotationCaseProblem(caseRecord, request, env) {
  if (!marineQuotationOn(env)) return 'marine_quotation_off';
  const problem = marineDealEligibilityProblem(caseRecord, request, { allowClosed: true });
  if (problem) return problem;
  if (!Number.isInteger(request.userId) || request.userId < 1) return 'patient_missing';
  if (!caseRecord.referenceNumber || caseRecord.referenceNumber !== request.referenceNumber) return 'reference_mismatch';
  const link = caseRecord.bitrixDealLink;
  if (!link || !link.bitrixDealId) return 'deal_not_linked';
  if ((link.entityType != null && link.entityType !== 'deal') || link.profile !== PROFILE_MARINE || link.categoryId == null || String(link.categoryId) !== String(MARINE_PROFILE.categoryId)) return 'deal_not_marine';
  return null;
}

function teleQuotationCaseProblem(caseRecord, request, env) {
  if (!teleQuotationOn(env)) return 'tele_quotation_off';
  const problem = teleSpaEligibilityProblem(caseRecord, request, { allowClosed: true });
  if (problem) return problem;
  if (!Number.isInteger(request.userId) || request.userId < 1) return 'patient_missing';
  if (!caseRecord.referenceNumber || caseRecord.referenceNumber !== request.referenceNumber) return 'reference_mismatch';
  const link = caseRecord.bitrixDealLink;
  if (!link || !link.bitrixDealId) return 'deal_not_linked';
  if (link.profile !== PROFILE_TELE || link.categoryId == null || String(link.categoryId) !== String(TELE_PROFILE.categoryId)) return 'deal_not_tele';
  return null;
}

function mvtQuotationCaseProblem(caseRecord, request, env) {
  if (!mvtQuotationOn(env)) return 'mvt_quotation_off';
  const problem = mvtSpaEligibilityProblem(caseRecord, request, { allowClosed: true });
  if (problem) return problem;
  if (!Number.isInteger(request.userId) || request.userId < 1) return 'patient_missing';
  if (!caseRecord.referenceNumber || caseRecord.referenceNumber !== request.referenceNumber) return 'reference_mismatch';
  const link = caseRecord.bitrixDealLink;
  if (!link || !link.bitrixDealId) return 'deal_not_linked';
  if (link.profile !== PROFILE_MVT || link.categoryId == null || String(link.categoryId) !== String(MVT_PROFILE.categoryId)) return 'deal_not_mvt';
  return null;
}

function groundQuotationCaseProblem(caseRecord, request, env) {
  if (!groundQuotationOn(env)) return 'ga_quotation_off';
  const problem = groundDealEligibilityProblem(caseRecord, request, { allowClosed: true });
  if (problem) return problem;
  if (!Number.isInteger(request.userId) || request.userId < 1) return 'patient_missing';
  if (!caseRecord.referenceNumber || caseRecord.referenceNumber !== request.referenceNumber) return 'reference_mismatch';
  const link = caseRecord.bitrixDealLink;
  if (!link || !link.bitrixDealId) return 'deal_not_linked';
  if (link.profile !== PROFILE_GA || link.categoryId == null || String(link.categoryId) !== String(GA_PROFILE.categoryId)) return 'deal_not_ga';
  return null;
}

function homecareQuotationCaseProblem(caseRecord, request, env) {
  if (!homecareQuotationOn(env)) return 'hhc_quotation_off';

  const problem = homecareDealEligibilityProblem(caseRecord, request, { allowClosed: true });
  if (problem) return problem;

  if (!Number.isInteger(request.userId) || request.userId < 1) return 'patient_missing';
  if (!caseRecord.referenceNumber || caseRecord.referenceNumber !== request.referenceNumber) return 'reference_mismatch';

  const link = caseRecord.bitrixDealLink;
  if (!link || !link.bitrixDealId) return 'deal_not_linked';

  if (link.profile !== PROFILE_HHC || link.categoryId == null ||
      String(link.categoryId) !== String(HOMECARE_PROFILE.categoryId)) return 'deal_not_hhc';

  return null;
}

// HMR's own rule. `caseRecord` must carry `bitrixDealLink` { profile, categoryId, bitrixDealId }; without it nothing is eligible.
function mortalQuotationCaseProblem(caseRecord, request, env) {
  if (!mortalQuotationOn(env)) return 'hmr_quotation_off';
  const problem = mortalDealEligibilityProblem(caseRecord, request, { allowClosed: true });
  if (problem) return problem;
  if (!Number.isInteger(request.userId) || request.userId < 1) return 'patient_missing';
  if (!caseRecord.referenceNumber || caseRecord.referenceNumber !== request.referenceNumber) return 'reference_mismatch';
  const link = caseRecord.bitrixDealLink;
  if (!link || !link.bitrixDealId) return 'deal_not_linked';
  // Strict: the link must say "hmr" AND Category 16. A missing category is never read as valid (the Deal worker stamps both when it creates the link).
  if (link.profile !== PROFILE_HMR || link.categoryId == null || String(link.categoryId) !== String(HMR_PROFILE.categoryId)) return 'deal_not_hmr';
  return null;
}

// null when the Case may have a quotation, otherwise a short code. A closed Case is not a reason here: each action has its own rule for that.
// `env` only matters for HMR (its switch); every other service reads no environment here.
function quotationCaseProblem(caseRecord, request, env = process.env) {
  if (request && isMortalDealKey(request.serviceKey)) return mortalQuotationCaseProblem(caseRecord, request, env);
  if (request && request.serviceKey === HOMECARE_SERVICE_KEY) return homecareQuotationCaseProblem(caseRecord, request, env);
  if (request && isGroundDealKey(request.serviceKey)) return groundQuotationCaseProblem(caseRecord, request, env);
  if (request && isMvtSpaKey(request.serviceKey)) return mvtQuotationCaseProblem(caseRecord, request, env);
  if (request && isTeleSpaKey(request.serviceKey)) return teleQuotationCaseProblem(caseRecord, request, env);
  if (request && isMarineDealKey(request.serviceKey)) return marineQuotationCaseProblem(caseRecord, request, env);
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
// HMR comes last and only with its own switch, so the sync, scan and detection of every other service are exactly as before.
const quotationServiceKeys = (env = process.env) => [...(isQuotationSyncActive(env) ? [PRIVATE_CHARTER_KEY] : []), ...commercialQuotationKeys(env), ...(mortalQuotationOn(env) ? [MORTAL_SERVICE_KEY] : []), ...(homecareQuotationOn(env) ? [HOMECARE_SERVICE_KEY] : []), ...(groundQuotationOn(env) ? [GROUND_SERVICE_KEY] : []), ...(mvtQuotationOn(env) ? [MVT_SERVICE_KEY] : []), ...(teleQuotationOn(env) ? [TELE_SERVICE_KEY] : []), ...(marineQuotationOn(env) ? [MARINE_SERVICE_KEY] : [])];

module.exports = { quotationCaseProblem, commercialQuotationKeys, quotationServiceKeys, mortalQuotationOn, homecareQuotationOn, groundQuotationOn, mvtQuotationOn, teleQuotationOn, marineQuotationOn };
