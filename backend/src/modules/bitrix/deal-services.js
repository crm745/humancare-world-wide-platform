// The services that can have a Bitrix24 DEAL, keyed by the request's serviceKey (ServiceRequest.serviceKey). One definition per service says which
// queue it uses, which pipeline profiles it may be processed with, which switch turns it on and how its Deal fields are built.
// Pure: no database, no network. The switches themselves are read by bitrix-config.js.
//
// Used by the Deal worker (which services it serves), the manual recovery, document sharing and the inbound side (inbox and reconciliation sweep).
// Quotations: Private Charter and Commercial (modules/quotations/quotation-eligibility.js).
//
// Pipeline ownership: a definition names the profiles it supports; category, initial stage and Case reference field come from that profile
// (bitrix-profiles.js). There is still ONE active profile (BITRIX_DEAL_PROFILE); a service whose profiles do not include it is not processed.
//
// A request kind with no definition here has no Deal integration. Corporate-portal Cases have no ServiceRequest, so no serviceKey: they keep
// their Lead and never match anything here.
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const {
  COMMERCIAL_DEAL_FLAGS, COMMERCIAL_CAPABILITY_FLAGS, dealFlagState, isBitrixSyncEnabled, isPrivateCharterDealWorkerActive, isQuotationSyncActive,
} = require('./bitrix-config');
const { resolveProfile, PROFILE_ACTUAL, PROFILE_TEST } = require('./bitrix-profiles');
const { buildProfileDealFields } = require('./bitrix-profile-runtime');
const { buildActualCommercialFields } = require('./bitrix-deal-commercial');
const { DealMappingError } = require('./bitrix-deal');
const { PRIVATE_CHARTER_QUEUE } = require('./queue/service-registry');
const { isProductionDataEnvironment } = require('../../common/safety/test-data-marker');
const { SERVICE_CUTOFFS, activationCutoffFor } = require('./commercial-activation-cutoff');

const definition = ({ pipeline, ...rest }) => Object.freeze({
  entityType: 'deal', ...rest, pipeline: Object.freeze({ supportedProfiles: Object.freeze([...pipeline.supportedProfiles]) }),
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

const dealServiceFor = (serviceKey) => (typeof serviceKey === 'string' && Object.prototype.hasOwnProperty.call(DEAL_SERVICES, serviceKey) ? DEAL_SERVICES[serviceKey] : null);

// The active profile when this service supports it, otherwise null (the service is then not processed).
function pipelineProfileFor(service, env = process.env) {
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

module.exports = { DEAL_SERVICES, dealServiceFor, pipelineProfileFor, dealServiceStatus, serviceCapabilityStatus, inboundServiceKeys, reportCommercialDealConfiguration };
