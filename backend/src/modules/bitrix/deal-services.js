// The services that can have a Bitrix24 DEAL, keyed by the request's serviceKey (ServiceRequest.serviceKey). One definition per service says which
// queue it uses, which pipeline profiles it may be processed with, which switch turns it on and how its Deal fields are built.
// Pure: no database, no network. The switches themselves are read by bitrix-config.js.
//
// Used by the Deal worker (which services it serves), the manual recovery, document sharing and the inbound side (inbox and reconciliation sweep).
// Quotations: Private Charter, Commercial and (behind its own switch) HMR (modules/quotations/quotation-eligibility.js).
//
// Pipeline ownership: a definition names the profiles it supports; category, initial stage and Case reference field come from that profile
// (bitrix-profiles.js). There is still ONE active profile (BITRIX_DEAL_PROFILE); a service whose profiles do not include it is not processed.
//
// A request kind with no definition here has no Deal integration. Corporate-portal Cases have no ServiceRequest, so no serviceKey: they keep
// their Lead and never match anything here.
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const {
  COMMERCIAL_DEAL_FLAGS, COMMERCIAL_CAPABILITY_FLAGS, dealFlagState, isBitrixSyncEnabled, isPrivateCharterDealWorkerActive, isQuotationSyncActive,
  MORTAL_SERVICE_KEY, MORTAL_DEAL_FLAG, MORTAL_REQUIRED_SERVICE_VARIABLE, MORTAL_DOCUMENT_AUTO_SHARE_FLAG, MORTAL_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE, MORTAL_QUOTATION_FLAG,
  isMortalDealKey, isMortalDealRequested, isMortalDocumentAutoShareRequested, mortalRequiredServiceOption, mortalDocumentAutoShareAdminId,
  HOMECARE_SERVICE_KEY, HOMECARE_DEAL_FLAG, HOMECARE_QUOTATION_FLAG, isHomecareDealKey, isHomecareDealRequested, HOMECARE_DOCUMENT_AUTO_SHARE_FLAG,
  GROUND_SERVICE_KEY, GROUND_DEAL_FLAG, GROUND_QUOTATION_FLAG, isGroundDealKey, isGroundDealRequested, GROUND_DOCUMENT_AUTO_SHARE_FLAG,
  MVT_SERVICE_KEY, MVT_SPA_FLAG, MVT_QUOTATION_FLAG, MVT_STAGE_SYNC_FLAG, MVT_DOCUMENT_AUTO_SHARE_FLAG, MVT_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE,
  isMvtSpaKey, isMvtSpaRequested, isMvtDocumentAutoShareRequested, mvtDocumentAutoShareAdminId,
  TELE_SERVICE_KEY, TELE_SPA_FLAG, TELE_QUOTATION_FLAG, TELE_STAGE_SYNC_FLAG, isTeleSpaKey,
  MARINE_SERVICE_KEY, MARINE_DEAL_FLAG, MARINE_QUOTATION_FLAG, MARINE_STAGE_SYNC_FLAG, MARINE_DOCUMENT_AUTO_SHARE_FLAG, isMarineDealKey, isMarineDealRequested,
} = require('./bitrix-config');
const { resolveProfile, PROFILE_ACTUAL, PROFILE_TEST, HMR_PROFILE, PROFILE_HMR, HOMECARE_PROFILE, PROFILE_HHC, GA_PROFILE, PROFILE_GA, MVT_PROFILE, PROFILE_MVT, TELE_PROFILE, PROFILE_TELE, MARINE_PROFILE, PROFILE_MARINE, documentsConfig } = require('./bitrix-profiles');
const { buildHmrDealFields } = require('./hmr-deal');
const { buildHomecareDealFields } = require('./hhc-deal');
const { buildGroundDealFields } = require('./ga-deal');
const { buildMvtSpaFields } = require('./mvt-spa');
const { buildTeleSpaFields } = require('./tele-spa');
const { buildMarineDealFields } = require('./marine-deal');
const { buildProfileDealFields } = require('./bitrix-profile-runtime');
const { buildActualCommercialFields } = require('./bitrix-deal-commercial');
const { DealMappingError } = require('./bitrix-deal');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const { isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { SERVICE_CUTOFFS, activationCutoffFor } = require('./commercial-activation-cutoff');

// `pipeline.fixedProfile` (HMR only): the service always runs on that profile object, whatever BITRIX_DEAL_PROFILE says (or does not say).
const definition = ({ pipeline, ...rest }) => Object.freeze({
  entityType: 'deal', ...rest,
  pipeline: Object.freeze({ supportedProfiles: Object.freeze([...pipeline.supportedProfiles]), ...(pipeline.fixedProfile && { fixedProfile: pipeline.fixedProfile }) }),
});

// Human Mortal Remains: Category 16 on its own fixed profile, its own switch, no review step. It shares the Air Ambulance queue's gateway (one portal, one rate
// limit and circuit breaker); the queue name only says which gateway entry is asked before anything is claimed.
const mortal = () => definition({
  serviceKey: MORTAL_SERVICE_KEY,
  queue: PRIVATE_CHARTER_QUEUE,
  flag: MORTAL_DEAL_FLAG,
  pipeline: { supportedProfiles: [PROFILE_HMR], fixedProfile: HMR_PROFILE },
  buildFields: (profile, caseRecord, request, options = {}) => {
    if (!profile || profile.name !== PROFILE_HMR) throw new DealMappingError('profile_unsupported', 'Human Mortal Remains is mapped for its own Category 16 profile only.');
    return buildHmrDealFields(caseRecord, request, { env: options.env });
  },
});

// Home Healthcare: Category 22 on its own fixed profile. It is queued only after the HHC automatic-approval gate opens.
const homecare = () => definition({
  serviceKey: HOMECARE_SERVICE_KEY,
  queue: PRIVATE_CHARTER_QUEUE,
  flag: HOMECARE_DEAL_FLAG,
  pipeline: { supportedProfiles: [PROFILE_HHC], fixedProfile: HOMECARE_PROFILE },
  buildFields: (profile, caseRecord, request, options = {}) => {
    if (!profile || profile.name !== PROFILE_HHC) throw new DealMappingError('profile_unsupported', 'Home Healthcare is mapped for its own Category 22 profile only.');
    return buildHomecareDealFields(caseRecord, request, { env: options.env });
  },
});

// Ground Ambulance: Category 18 on its own fixed profile.
const ground = () => definition({
  serviceKey: GROUND_SERVICE_KEY,
  queue: PRIVATE_CHARTER_QUEUE,
  flag: GROUND_DEAL_FLAG,
  pipeline: { supportedProfiles: [PROFILE_GA], fixedProfile: GA_PROFILE },
  buildFields: (profile, caseRecord, request, options = {}) => {
    if (!profile || profile.name !== PROFILE_GA) throw new DealMappingError('profile_unsupported', 'Ground Ambulance is mapped for its own Category 18 profile only.');
    return buildGroundDealFields(caseRecord, request, { env: options.env });
  },
});

// Medical Value Travel: SPA Entity Type 1042, Category 14 on its own fixed profile.
const mvt = () => definition({
  entityType: 'spa',
  entityTypeId: 1042,
  serviceKey: MVT_SERVICE_KEY,
  queue: PRIVATE_CHARTER_QUEUE,
  flag: MVT_SPA_FLAG,
  pipeline: { supportedProfiles: [PROFILE_MVT], fixedProfile: MVT_PROFILE },
  buildFields: (profile, caseRecord, request, options = {}) => {
    if (!profile || profile.name !== PROFILE_MVT) throw new DealMappingError('profile_unsupported', 'Medical Value Travel is mapped for its own SPA 1042 Category 14 profile only.');
    return buildMvtSpaFields(caseRecord, request, options);
  },
});

// Teleconsultation: SPA Entity Type 1066, Category 42 on its own fixed profile.
const tele = () => definition({
  entityType: 'spa',
  entityTypeId: 1066,
  serviceKey: TELE_SERVICE_KEY,
  queue: PRIVATE_CHARTER_QUEUE,
  flag: TELE_SPA_FLAG,
  pipeline: { supportedProfiles: [PROFILE_TELE], fixedProfile: TELE_PROFILE },
  buildFields: (profile, caseRecord, request) => {
    if (!profile || profile.name !== PROFILE_TELE) throw new DealMappingError('profile_unsupported', 'Teleconsultation is mapped for its own SPA 1066 Category 42 profile only.');
    return buildTeleSpaFields(caseRecord, request);
  },
});

// Marine Medical Safety: Category 42 on its own fixed Deal profile.
const marine = () => definition({
  serviceKey: MARINE_SERVICE_KEY,
  queue: PRIVATE_CHARTER_QUEUE,
  flag: MARINE_DEAL_FLAG,
  pipeline: { supportedProfiles: [PROFILE_MARINE], fixedProfile: MARINE_PROFILE },
  buildFields: (profile, caseRecord, request) => {
    if (!profile || profile.name !== PROFILE_MARINE) throw new DealMappingError('profile_unsupported', 'Marine Medical Safety is mapped for its own Category 42 profile only.');
    return buildMarineDealFields(caseRecord, request);
  },
});

// Commercial Stretcher and Wheelchair are Air Ambulance request kinds (same queue, limiter and circuit breaker), on the actual pipeline only.
const commercial = (serviceKey) => definition({
  serviceKey,
  queue: PRIVATE_CHARTER_QUEUE, // the canonical Air Ambulance queue
  flag: COMMERCIAL_DEAL_FLAGS[serviceKey],
  pipeline: { supportedProfiles: [PROFILE_ACTUAL] },
  buildFields: (profile, caseRecord, request) => {
    if (!profile || profile.name !== PROFILE_ACTUAL) throw new DealMappingError('profile_unsupported', 'Commercial Air Ambulance is mapped for the actual pipeline only.');
    return buildActualCommercialFields(caseRecord, request);
  },
});

const DEAL_SERVICES = Object.freeze({
  [PRIVATE_CHARTER_KEY]: definition({
    serviceKey: PRIVATE_CHARTER_KEY,
    queue: PRIVATE_CHARTER_QUEUE,
    flag: 'BITRIX_PRIVATE_CHARTER_DEAL_ENABLED', // read by isPrivateCharterDealWorkerActive, together with the master switch and review workflow
    pipeline: { supportedProfiles: [PROFILE_ACTUAL, PROFILE_TEST] },
    buildFields: buildProfileDealFields,
  }),
  commercialair_stretcher: commercial('commercialair_stretcher'),
  commercialair_wheelchair: commercial('commercialair_wheelchair'),
});

// Services that run on fixed profiles of their own (HMR and HHC). Kept apart from DEAL_SERVICES on purpose: that table is the set the Private Charter / Commercial paths
// iterate (inbound stage synchronization, batches and exclusions), and neither HMR nor HHC is picked up by those paths.
const OWN_PROFILE_SERVICES = Object.freeze({ [MORTAL_SERVICE_KEY]: mortal(), [HOMECARE_SERVICE_KEY]: homecare(), [GROUND_SERVICE_KEY]: ground(), [MVT_SERVICE_KEY]: mvt(), [TELE_SERVICE_KEY]: tele(), [MARINE_SERVICE_KEY]: marine() });

const own = (object, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(object, key);
const dealServiceFor = (serviceKey) => (own(DEAL_SERVICES, serviceKey) ? DEAL_SERVICES[serviceKey] : own(OWN_PROFILE_SERVICES, serviceKey) ? OWN_PROFILE_SERVICES[serviceKey] : null);

// The active profile when this service supports it, otherwise null (the service is then not processed).
function pipelineProfileFor(service, env = process.env) {
  if (service && service.pipeline.fixedProfile) return service.pipeline.fixedProfile; // HMR: never BITRIX_DEAL_PROFILE
  const profile = resolveProfile(env);
  return service && profile && service.pipeline.supportedProfiles.includes(profile.name) ? profile : null;
}

const inactive = (serviceKey, reason, problems = []) => ({ serviceKey, active: false, reason, problems, profile: null });

// May this service be processed now? -> { serviceKey, active, reason, problems, profile }. `problems` is non-empty only for a Commercial switch that
// was set but cannot be honoured: those are alerted (reportCommercialDealConfiguration). Each service is decided on its own settings only.
function dealServiceStatus(serviceKey, env = process.env) {
  const service = dealServiceFor(serviceKey);
  if (!service) return inactive(serviceKey, 'not_registered');
  const profile = pipelineProfileFor(service, env);

  if (serviceKey === PRIVATE_CHARTER_KEY) {
    // Private Charter's own rule, unchanged. Its impossible combinations still stop the start-up (bitrix-config.js).
    if (!isPrivateCharterDealWorkerActive(env)) return inactive(serviceKey, 'switched_off');
    if (!profile) return inactive(serviceKey, 'profile_not_supported');
  } else {
    const state = dealFlagState(service.flag, env);
    if (state === 'off') return inactive(serviceKey, 'switched_off');
    if (state === 'invalid') return inactive(serviceKey, 'configuration_invalid', ['flag_value_invalid']);
    const problems = [];
    if (!isBitrixSyncEnabled(env)) problems.push('master_switch_off');
    if (!profile) problems.push('profile_not_supported');
    // HMR: its Deal "Required Service" option id is not verified in the repository, so without a configured one nothing is created, looked up or shared.
    if (isMortalDealKey(serviceKey) && mortalRequiredServiceOption(env) === null) problems.push('required_service_unverified');
    if (problems.length) return inactive(serviceKey, 'configuration_invalid', problems);
  }
  return { serviceKey, active: true, reason: null, problems: [], profile };
}

// May one CAPABILITY of a service be used now? -> { allowed, reason }. Capabilities: 'deal' (creation), 'documents_share', 'documents_revoke',
// 'stage_sync', 'quotation'.
//   Private Charter   its existing switches, unchanged (quotation: the quotation synchronization rule).
//   Commercial        the master switch and the actual profile, plus the capability's own flag. Removing a shared file ('documents_revoke') needs no
//                     capability flag, so a wrongly shared file can still be withdrawn after sharing is turned off. The Deal creation flags are not read.
const CAPABILITY_FLAG = Object.freeze({
  documents_share: COMMERCIAL_CAPABILITY_FLAGS.documents, documents_revoke: null, stage_sync: COMMERCIAL_CAPABILITY_FLAGS.stage_sync, quotation: COMMERCIAL_CAPABILITY_FLAGS.quotation,
});
const verdict = (reason) => ({ allowed: reason === null, reason });

function serviceCapabilityStatus(serviceKey, capability, env = process.env) {
  const service = dealServiceFor(serviceKey);
  if (!service) return verdict('service_not_supported');
  if (capability === 'deal') return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
  if (!Object.prototype.hasOwnProperty.call(CAPABILITY_FLAG, capability)) return verdict('unknown_capability');
  if (isHomecareDealKey(serviceKey)) {
    if (capability === 'documents_share' || capability === 'documents_revoke') {
      // Fail closed until the Category 22 Documents field has been verified and set on the HHC profile.
      if (!documentsConfig(HOMECARE_PROFILE)) return verdict('documents_field_not_configured');
      // Removing a shared file needs the master and HHC Deal switches only, so a file can be withdrawn after automatic sharing is turned off.
      if (capability === 'documents_revoke') return verdict(!isBitrixSyncEnabled(env) ? 'master_switch_off' : isHomecareDealRequested(env) ? null : 'switched_off');
      const share = dealFlagState(HOMECARE_DOCUMENT_AUTO_SHARE_FLAG, env);
      if (share !== 'on') return verdict(share === 'off' ? 'switched_off' : 'configuration_invalid');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    if (capability !== 'quotation') return verdict('capability_not_supported');

    const state = dealFlagState(HOMECARE_QUOTATION_FLAG, env);
    if (state === 'off') return verdict('switched_off');
    if (state === 'invalid') return verdict('configuration_invalid');

    return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
}
  if (isGroundDealKey(serviceKey)) {
    if (capability === 'documents_share' || capability === 'documents_revoke') {
      if (!documentsConfig(GA_PROFILE)) return verdict('documents_field_not_configured');
      if (capability === 'documents_revoke') return verdict(!isBitrixSyncEnabled(env) ? 'master_switch_off' : isGroundDealRequested(env) ? null : 'switched_off');
      const share = dealFlagState(GROUND_DOCUMENT_AUTO_SHARE_FLAG, env);
      if (share !== 'on') return verdict(share === 'off' ? 'switched_off' : 'configuration_invalid');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    if (capability === 'quotation') {
      const state = dealFlagState(GROUND_QUOTATION_FLAG, env);
      if (state === 'off') return verdict('switched_off');
      if (state === 'invalid') return verdict('configuration_invalid');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    return verdict('capability_not_supported');
  }
  if (isMvtSpaKey(serviceKey)) {
    if (capability === 'documents_share' || capability === 'documents_revoke') {
      if (!documentsConfig(MVT_PROFILE)) return verdict('documents_field_not_configured');
      if (capability === 'documents_revoke') return verdict(!isBitrixSyncEnabled(env) ? 'master_switch_off' : isMvtSpaRequested(env) ? null : 'switched_off');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    if (capability === 'quotation') {
      const state = dealFlagState(MVT_QUOTATION_FLAG, env);
      if (state === 'off') return verdict('switched_off');
      if (state === 'invalid') return verdict('configuration_invalid');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    if (capability === 'stage_sync') {
      const state = dealFlagState(MVT_STAGE_SYNC_FLAG, env);
      if (state === 'off') return verdict('switched_off');
      if (state === 'invalid') return verdict('configuration_invalid');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    return verdict('capability_not_supported');
  }
  if (isTeleSpaKey(serviceKey)) {
    if (capability === 'quotation') {
      const state = dealFlagState(TELE_QUOTATION_FLAG, env);
      if (state === 'off') return verdict('switched_off');
      if (state === 'invalid') return verdict('configuration_invalid');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    if (capability === 'stage_sync') {
      const state = dealFlagState(TELE_STAGE_SYNC_FLAG, env);
      if (state === 'off') return verdict('switched_off');
      if (state === 'invalid') return verdict('configuration_invalid');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    return verdict('capability_not_supported');
  }
  if (isMarineDealKey(serviceKey)) {
    if (capability === 'documents_share' || capability === 'documents_revoke') {
      if (!documentsConfig(MARINE_PROFILE)) return verdict('documents_field_not_configured');
      if (capability === 'documents_revoke') return verdict(!isBitrixSyncEnabled(env) ? 'master_switch_off' : isMarineDealRequested(env) ? null : 'switched_off');
      const share = dealFlagState(MARINE_DOCUMENT_AUTO_SHARE_FLAG, env);
      if (share !== 'on') return verdict(share === 'off' ? 'switched_off' : 'configuration_invalid');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    if (capability === 'quotation') {
      const state = dealFlagState(MARINE_QUOTATION_FLAG, env);
      if (state === 'off') return verdict('switched_off');
      if (state === 'invalid') return verdict('configuration_invalid');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    if (capability === 'stage_sync') {
      const state = dealFlagState(MARINE_STAGE_SYNC_FLAG, env);
      if (state === 'off') return verdict('switched_off');
      if (state === 'invalid') return verdict('configuration_invalid');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    return verdict('capability_not_supported');
  }
  if (isMortalDealKey(serviceKey)) {
    // HMR: sharing needs exactly what Deal creation needs (its own switch, the master switch, the verified Required Service option; no Commercial flag). Removing a
    // shared file needs its own switch and the master switch; this capability check does NOT read the verified option. The option is still REQUIRED for a removal to
    // happen: the worker verifies the Deal first (dealVerificationProblem -> serviceValueProblem), and without the configured Required Service option no HMR Deal can be
    // verified ('required_service_unverified'), so the removal goes to a person and no file is touched. Fail closed: a file is removed only from a verified HMR Deal.
    // With the HMR switch off nothing is shared or removed. HMR has no stage synchronization.
    // 'quotation': its OWN switch (BITRIX_MORTAL_REMAINS_QUOTATION_ENABLED) AND everything Deal creation needs (HMR switch, master switch, the verified Required Service
    // option). No Private Charter or Commercial flag is read. Off, absent or invalid = not allowed (an invalid value is alerted by reportMortalDealConfiguration).
    if (capability === 'quotation') {
      const state = dealFlagState(MORTAL_QUOTATION_FLAG, env);
      if (state === 'off') return verdict('switched_off');
      if (state === 'invalid') return verdict('configuration_invalid');
      return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    }
    if (capability === 'documents_share') return verdict(dealServiceStatus(serviceKey, env).active ? null : 'switched_off');
    if (capability === 'documents_revoke') return verdict(!isBitrixSyncEnabled(env) ? 'master_switch_off' : isMortalDealRequested(env) ? null : 'switched_off');
    return verdict('capability_not_supported');
  }
  if (serviceKey === PRIVATE_CHARTER_KEY) {
    const on = capability === 'quotation' ? isQuotationSyncActive(env) : isPrivateCharterDealWorkerActive(env);
    return verdict(on ? null : 'switched_off');
  }
  if (!isBitrixSyncEnabled(env)) return verdict('master_switch_off');
  if (!pipelineProfileFor(service, env)) return verdict('profile_not_supported');
  const flag = CAPABILITY_FLAG[capability];
  if (flag === null) return verdict(null);
  const state = dealFlagState(flag, env);
  return verdict(state === 'on' ? null : state === 'off' ? 'switched_off' : 'configuration_invalid');
}

// The services whose inbound Deal events may be processed now: Private Charter by its existing switches; Commercial by the master switch, the actual
// profile and BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED.
const inboundServiceKeys = (env = process.env) => Object.keys(DEAL_SERVICES).filter((key) => serviceCapabilityStatus(key, 'stage_sync', env).allowed);

// Called once when the API or the worker starts. One "[ALERT]" line per Commercial service whose switch cannot be honoured. It never throws and
// never stops the process: Private Charter, Corporate Cases and the other Commercial service are not affected. Names and codes only, never a value.
function reportCommercialDealConfiguration(env = process.env, log = console) {
  const reported = Object.keys(COMMERCIAL_DEAL_FLAGS).map((serviceKey) => dealServiceStatus(serviceKey, env)).filter((status) => status.problems.length);
  for (const { serviceKey, problems } of reported) {
    log.error(`[ALERT] Bitrix24 Deal configuration: ${serviceKey} is disabled (${problems.join(', ')}); check ${COMMERCIAL_DEAL_FLAGS[serviceKey]}.`);
  }
  for (const flag of Object.values(COMMERCIAL_CAPABILITY_FLAGS)) {
    if (dealFlagState(flag, env) === 'invalid') log.error(`[ALERT] Bitrix24 Commercial configuration: ${flag} has an invalid value and is treated as off.`);
  }
  // Production-data mode only: a Commercial service whose activation cutoff is missing or invalid creates no new Deal and auto-shares no document (fail closed,
  // enforced elsewhere). This only REPORTS it, per service, by service key and variable NAME: never the configured value. Non-fatal, like everything above.
  if (isProductionDataEnvironment(env)) {
    for (const [serviceKey, { envKey }] of Object.entries(SERVICE_CUTOFFS)) {
      if (!activationCutoffFor(serviceKey, env)) {
        log.error(`[ALERT] Bitrix24 Commercial configuration: ${serviceKey} activation cutoff is missing or invalid, so no new Deal or document share is allowed for it; check ${envKey}.`);
      }
    }
  }
  return reported;
}

// One "[ALERT]" line when the HMR switch is on but cannot be honoured (names and codes only, never a value). Never throws, never stops the process.
function reportMortalDealConfiguration(env = process.env, log = console) {
  const status = dealServiceStatus(MORTAL_SERVICE_KEY, env);
  if (status.problems.length) log.error(`[ALERT] Bitrix24 Deal configuration: ${MORTAL_SERVICE_KEY} is disabled (${status.problems.join(', ')}); check ${MORTAL_DEAL_FLAG} and ${MORTAL_REQUIRED_SERVICE_VARIABLE}.`);
  if (dealFlagState(MORTAL_QUOTATION_FLAG, env) === 'invalid') log.error(`[ALERT] Bitrix24 HMR configuration: ${MORTAL_QUOTATION_FLAG} has an invalid value and is treated as off.`);
  const autoShareState = dealFlagState(MORTAL_DOCUMENT_AUTO_SHARE_FLAG, env);
  if (autoShareState === 'invalid') {
    log.error(`[ALERT] Bitrix24 HMR configuration: ${MORTAL_DOCUMENT_AUTO_SHARE_FLAG} has an invalid value and is treated as off.`);
  } else if (isMortalDocumentAutoShareRequested(env)) {
    const autoProblems = [];
    if (mortalDocumentAutoShareAdminId(env) === null) autoProblems.push('admin_id_missing_or_invalid');
    if (!serviceCapabilityStatus(MORTAL_SERVICE_KEY, 'documents_share', env).allowed) autoProblems.push('documents_share_disabled');
    if (autoProblems.length) {
      log.error(`[ALERT] Bitrix24 HMR configuration: document auto-share is disabled (${autoProblems.join(', ')}); check ${MORTAL_DOCUMENT_AUTO_SHARE_FLAG}, ${MORTAL_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE}, ${MORTAL_DEAL_FLAG} and ${MORTAL_REQUIRED_SERVICE_VARIABLE}.`);
    }
  }
  return status.problems.length ? [status] : [];
}

function reportMvtSpaConfiguration(env = process.env, log = console) {
  const status = dealServiceStatus(MVT_SERVICE_KEY, env);
  if (status.problems.length) log.error(`[ALERT] Bitrix24 SPA configuration: ${MVT_SERVICE_KEY} is disabled (${status.problems.join(', ')}); check ${MVT_SPA_FLAG}.`);
  if (dealFlagState(MVT_QUOTATION_FLAG, env) === 'invalid') log.error(`[ALERT] Bitrix24 MVT configuration: ${MVT_QUOTATION_FLAG} has an invalid value and is treated as off.`);
  if (dealFlagState(MVT_STAGE_SYNC_FLAG, env) === 'invalid') log.error(`[ALERT] Bitrix24 MVT configuration: ${MVT_STAGE_SYNC_FLAG} has an invalid value and is treated as off.`);
  const autoShareState = dealFlagState(MVT_DOCUMENT_AUTO_SHARE_FLAG, env);
  if (autoShareState === 'invalid') {
    log.error(`[ALERT] Bitrix24 MVT configuration: ${MVT_DOCUMENT_AUTO_SHARE_FLAG} has an invalid value and is treated as off.`);
  } else if (isMvtDocumentAutoShareRequested(env)) {
    const autoProblems = [];
    if (mvtDocumentAutoShareAdminId(env) === null) autoProblems.push('admin_id_missing_or_invalid');
    if (!serviceCapabilityStatus(MVT_SERVICE_KEY, 'documents_share', env).allowed) autoProblems.push('documents_share_disabled');
    if (autoProblems.length) {
      log.error(`[ALERT] Bitrix24 MVT configuration: document auto-share is disabled (${autoProblems.join(', ')}); check ${MVT_DOCUMENT_AUTO_SHARE_FLAG}, ${MVT_DOCUMENT_AUTO_SHARE_ADMIN_ID_VARIABLE}, and ${MVT_SPA_FLAG}.`);
    }
  }
  return status.problems.length ? [status] : [];
}

module.exports = { DEAL_SERVICES, OWN_PROFILE_SERVICES, dealServiceFor, pipelineProfileFor, dealServiceStatus, serviceCapabilityStatus, inboundServiceKeys, reportCommercialDealConfiguration, reportMortalDealConfiguration, reportMvtSpaConfiguration };
