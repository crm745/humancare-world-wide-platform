// The database half of the Private Charter Bitrix24 Deal integration: the records written, in the SAME
// transaction as the Case, so that a saved request can never be left without its Case or its integration
// event. Nothing here calls Bitrix24 and nothing here needs the Bitrix switches: the event is recorded
// whether or not the Deal worker is enabled, and the (future) worker stays idle until it is switched on.
//
// Per Case (M5/M6 design):
//   * one BitrixDealLink row (unique per Case): syncStatus "pending", no Deal ID yet;
//   * one IntegrationOutbox event "bitrix.deal.create" with the PERMANENT idempotency key
//     "bitrix.deal.create:case:<caseId>" (unique across the table, so a second event for the same Case is
//     refused by the database instead of doubled).
// The payload holds ids only, never patient details, medical content or a secret.
//
// Who may use it: Private Charter, Commercial Stretcher / Wheelchair, HMR and HHC. The database cannot tell kinds of Case apart, so each refuses
// (throwing, which rolls the caller's transaction back). The Private Charter functions refuse unless the Case belongs to a Private Charter
// ServiceRequest that is in the review workflow (reviewStatus not NULL, so the historical NULL requests are
// never enqueued) and that has no Bitrix Lead. Corporate Cases (serviceRequestId NULL) are always refused.
const { PRIVATE_CHARTER_KEY } = require('../../common/constants/request.constants');
const { stampProfile, activeProfileName, PROFILE_ACTUAL, PROFILE_HMR, PROFILE_HHC, PROFILE_GA, PROFILE_MVT, PROFILE_TELE, PROFILE_MARINE, MARINE_PROFILE } = require('./bitrix-profiles');
const { isCommercialDealKey } = require('./bitrix-config');
const { mortalDealEligibilityProblem } = require('./hmr-deal');
const { homecareDealEligibilityProblem } = require('./hhc-deal');
const { groundDealEligibilityProblem } = require('./ga-deal');
const { mvtSpaEligibilityProblem } = require('./mvt-spa');
const { teleSpaEligibilityProblem } = require('./tele-spa');
const { marineDealEligibilityProblem } = require('./marine-deal');

// The link's profile stamp: the profile configured now, or nothing (a link with no stamp reads as the test pipeline, never the actual one).
const profileStamp = (env) => { const name = activeProfileName(env); return name ? { profile: name } : {}; };

const DEAL_CREATE_EVENT = 'bitrix.deal.create';
const DEAL_ENTITY_TYPE = 'case';

const dealCreateIdempotencyKey = (caseId) => `bitrix.deal.create:case:${caseId}`;
// The key of the ONE replacement event a person may authorise for a failed event (manual recovery). It is derived
// from the original event, and the key is unique, so the database itself allows at most one replacement per event.
const dealRecoveryIdempotencyKey = (caseId, originalEventId) => `bitrix.deal.create:case:${caseId}:recovery:${originalEventId}`;

function assertDealEligible(caseRecord, request) {
  const problem = (() => {
    if (!caseRecord || !request) return 'a Case and its ServiceRequest are required';
    if (caseRecord.serviceRequestId == null || caseRecord.serviceRequestId !== request.id) return 'the Case does not belong to this request (Corporate Cases never get a Deal)';
    if (request.serviceKey !== PRIVATE_CHARTER_KEY) return 'only Private Charter requests get a Deal';
    if (request.reviewStatus == null) return 'requests created before the review workflow are excluded until individually reviewed';
    if (request.bitrixLeadId != null) return 'the request already has a Bitrix Lead';
    return null;
  })();
  if (problem) throw new Error(`Bitrix Deal creation not recorded: ${problem}.`);
}

// Creating a Deal is allowed only for an APPROVED request (the Admin approval is what opens the Case and the Deal).
// assertDealEligible stays the looser check (it is also used for Deals that already exist: inbound stage sync,
// reconciliation, recovery), so a linked Deal of an older, unapproved request keeps working.
function assertDealCreationAllowed(caseRecord, request) {
  assertDealEligible(caseRecord, request);
  if (request.reviewStatus !== 'approved') {
    throw new Error('Bitrix Deal creation not recorded: only approved requests get a Deal.');
  }
}

// `tx` is the caller's transaction. Returns the two rows it wrote.
async function enqueueDealCreation(tx, caseRecord, request) {
  assertDealEligible(caseRecord, request);
  const link = await tx.bitrixDealLink.create({ data: { caseId: caseRecord.id, syncStatus: 'pending', ...profileStamp() } });
  const event = await tx.integrationOutbox.create({
    data: {
      eventType: DEAL_CREATE_EVENT,
      entityType: DEAL_ENTITY_TYPE,
      entityId: String(caseRecord.id),
      caseId: caseRecord.id,
      idempotencyKey: dealCreateIdempotencyKey(caseRecord.id),
      // The event is stamped with the Bitrix profile configured NOW (BITRIX_DEAL_PROFILE), so it can only ever be sent through that one.
      payload: stampProfile({ caseId: caseRecord.id, serviceRequestId: request.id }),
      status: 'pending',
      nextAttemptAt: new Date(),
    },
  });
  return { link, event };
}

// Commercial Stretcher and Wheelchair have no review step: this runs in the transaction that saves the request and
// its Case, whatever the Bitrix switches say (the event stays pending until a worker may send it). Both records are
// ALWAYS stamped "actual", the only pipeline these services are mapped for (deal-services.js), never the configured
// BITRIX_DEAL_PROFILE: so a request saved while that is unset or "test" is not stranded, and is never sent to test.
async function enqueueCommercialDealCreation(tx, caseRecord, request) {
  const problem = (() => {
    if (!caseRecord || !request) return 'a Case and its ServiceRequest are required';
    if (caseRecord.serviceRequestId == null || caseRecord.serviceRequestId !== request.id) return 'the Case does not belong to this request (Corporate Cases never get a Deal)';
    if (!isCommercialDealKey(request.serviceKey)) return 'only Commercial Stretcher and Wheelchair requests are enqueued here';
    if (request.bitrixLeadId != null) return 'the request already has a Bitrix Lead';
    return null;
  })();
  if (problem) throw new Error(`Bitrix Deal creation not recorded: ${problem}.`);
  const link = await tx.bitrixDealLink.create({ data: { caseId: caseRecord.id, syncStatus: 'pending', profile: PROFILE_ACTUAL } });
  const event = await tx.integrationOutbox.create({
    data: {
      eventType: DEAL_CREATE_EVENT,
      entityType: DEAL_ENTITY_TYPE,
      entityId: String(caseRecord.id),
      caseId: caseRecord.id,
      idempotencyKey: dealCreateIdempotencyKey(caseRecord.id),
      payload: { caseId: caseRecord.id, serviceRequestId: request.id, profile: PROFILE_ACTUAL },
      status: 'pending',
      nextAttemptAt: new Date(),
    },
  });
  return { link, event };
}

// Human Mortal Remains. No review step, no Private Charter rule: this runs in the transaction that saves the request and its Case, and only when the HMR Deal service
// is active (requests.service.js decides; the Lead is then not made). IDEMPOTENT: it writes only what is MISSING (the link, unique per Case, and the event, with its
// permanent per-Case key), so a repeated call, or a Case that already has them, gets nothing new and never a second Deal. Both records are ALWAYS stamped "hmr", the
// only pipeline this service is mapped for, never the configured BITRIX_DEAL_PROFILE.
async function ensureMortalDealCreation(tx, caseRecord, request) {
  const problem = mortalDealEligibilityProblem(caseRecord, request);
  if (problem) throw new Error(`Bitrix Deal creation not recorded: ${problem}.`);
  let link = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
  let linkCreated = false;
  if (!link) {
    link = await tx.bitrixDealLink.create({ data: { caseId: caseRecord.id, syncStatus: 'pending', profile: PROFILE_HMR } });
    linkCreated = true;
  }
  let event = await tx.integrationOutbox.findUnique({ where: { idempotencyKey: dealCreateIdempotencyKey(caseRecord.id) } });
  let eventCreated = false;
  if (!event && !link.bitrixDealId) {
    event = await tx.integrationOutbox.create({
      data: {
        eventType: DEAL_CREATE_EVENT,
        entityType: DEAL_ENTITY_TYPE,
        entityId: String(caseRecord.id),
        caseId: caseRecord.id,
        idempotencyKey: dealCreateIdempotencyKey(caseRecord.id),
        payload: { caseId: caseRecord.id, serviceRequestId: request.id, profile: PROFILE_HMR },
        status: 'pending',
        nextAttemptAt: new Date(),
      },
    });
    eventCreated = true;
  }
  return { link, event, linkCreated, eventCreated };
}

// HHC: approval is automatic, not an Admin review. This writes the Deal link and outbox event in
// the same transaction that marks the HHC request approved. The permanent Case idempotency key
// prevents duplicate Deal events, including concurrent final-report uploads.
async function ensureHomecareDealCreation(tx, caseRecord, request) {
  const problem = homecareDealEligibilityProblem(caseRecord, request);
  if (problem) throw new Error(`Bitrix Deal creation not recorded: ${problem}.`);
  let link = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
  let linkCreated = false;
  if (!link) {
    link = await tx.bitrixDealLink.create({ data: { caseId: caseRecord.id, syncStatus: 'pending', profile: PROFILE_HHC } });
    linkCreated = true;
  } else if (link.profile !== PROFILE_HHC) {
    throw new Error('Bitrix Deal creation not recorded: existing_link_profile_mismatch.');
  }
  let event = await tx.integrationOutbox.findUnique({ where: { idempotencyKey: dealCreateIdempotencyKey(caseRecord.id) } });
  let eventCreated = false;
  if (event && (!event.payload || event.payload.profile !== PROFILE_HHC)) throw new Error('Bitrix Deal creation not recorded: existing_event_profile_mismatch.');
  if (!event && !link.bitrixDealId) {
    event = await tx.integrationOutbox.create({
      data: {
        eventType: DEAL_CREATE_EVENT,
        entityType: DEAL_ENTITY_TYPE,
        entityId: String(caseRecord.id),
        caseId: caseRecord.id,
        idempotencyKey: dealCreateIdempotencyKey(caseRecord.id),
        payload: { caseId: caseRecord.id, serviceRequestId: request.id, profile: PROFILE_HHC },
        status: 'pending',
        nextAttemptAt: new Date(),
      },
    });
    eventCreated = true;
  }
  return { link, event, linkCreated, eventCreated };
}

// Ground Ambulance (Category 18): enqueued in the request-creation transaction when GA Deal is active.
async function enqueueGroundDealCreation(tx, caseRecord, request) {
  const problem = groundDealEligibilityProblem(caseRecord, request);
  if (problem) throw new Error(`Bitrix Deal creation not recorded: ${problem}.`);
  const link = await tx.bitrixDealLink.create({ data: { caseId: caseRecord.id, syncStatus: 'pending', profile: PROFILE_GA } });
  const event = await tx.integrationOutbox.create({
    data: {
      eventType: DEAL_CREATE_EVENT,
      entityType: DEAL_ENTITY_TYPE,
      entityId: String(caseRecord.id),
      caseId: caseRecord.id,
      idempotencyKey: dealCreateIdempotencyKey(caseRecord.id),
      payload: { caseId: caseRecord.id, serviceRequestId: request.id, profile: PROFILE_GA },
      status: 'pending',
      nextAttemptAt: new Date(),
    },
  });
  return { link, event };
}

// Idempotent version used by the Admin approval, inside the approval's transaction. It writes only what is MISSING:
// the Deal link (unique per Case) and the "bitrix.deal.create" event (unique key per Case). A Case that already has
// its link and event (an older one, or a repeated call) gets nothing new, and a Case whose link already holds a Deal
// ID never gets another event. An existing event is never reset or recreated, whatever its status (a failed or
// ambiguous one is a person's decision, see deal-recovery.service.js).
async function ensureDealCreation(tx, caseRecord, request, env = process.env) {
  assertDealCreationAllowed(caseRecord, request);
  let link = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
  let linkCreated = false;
  if (!link) {
    link = await tx.bitrixDealLink.create({ data: { caseId: caseRecord.id, syncStatus: 'pending', ...profileStamp(env) } });
    linkCreated = true;
  }
  let event = await tx.integrationOutbox.findUnique({ where: { idempotencyKey: dealCreateIdempotencyKey(caseRecord.id) } });
  let eventCreated = false;
  if (!event && !link.bitrixDealId) {
    event = await tx.integrationOutbox.create({
      data: {
        eventType: DEAL_CREATE_EVENT,
        entityType: DEAL_ENTITY_TYPE,
        entityId: String(caseRecord.id),
        caseId: caseRecord.id,
        idempotencyKey: dealCreateIdempotencyKey(caseRecord.id),
        payload: stampProfile({ caseId: caseRecord.id, serviceRequestId: request.id }, env),
        status: 'pending',
        nextAttemptAt: new Date(),
      },
    });
    eventCreated = true;
  }
  return { link, event, linkCreated, eventCreated };
}

// Medical Value Travel (SPA Entity Type 1042, Category 14). Idempotent: writes only missing link (entityType: 'spa', entityTypeId: 1042, profile: 'mvt') and outbox event.
async function ensureMvtSpaCreation(tx, caseRecord, request) {
  const problem = mvtSpaEligibilityProblem(caseRecord, request);
  if (problem) throw new Error(`Bitrix SPA creation not recorded: ${problem}.`);
  let link = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
  let linkCreated = false;
  if (!link) {
    link = await tx.bitrixDealLink.create({
      data: { caseId: caseRecord.id, entityType: 'spa', entityTypeId: 1042, categoryId: '14', syncStatus: 'pending', profile: PROFILE_MVT },
    });
    linkCreated = true;
  }
  let event = await tx.integrationOutbox.findUnique({ where: { idempotencyKey: dealCreateIdempotencyKey(caseRecord.id) } });
  let eventCreated = false;
  if (!event && !link.bitrixDealId) {
    event = await tx.integrationOutbox.create({
      data: {
        eventType: DEAL_CREATE_EVENT,
        entityType: DEAL_ENTITY_TYPE,
        entityId: String(caseRecord.id),
        caseId: caseRecord.id,
        idempotencyKey: dealCreateIdempotencyKey(caseRecord.id),
        payload: { caseId: caseRecord.id, serviceRequestId: request.id, profile: PROFILE_MVT, entityType: 'spa', entityTypeId: 1042 },
        status: 'pending',
        nextAttemptAt: new Date(),
      },
    });
    eventCreated = true;
  }
  return { link, event, linkCreated, eventCreated };
}

// Teleconsultation (SPA Entity Type 1066, Category 42). Idempotent: writes only missing link (entityType: 'spa', entityTypeId: 1066, profile: 'tele') and outbox event.
async function ensureTeleSpaCreation(tx, caseRecord, request) {
  const problem = teleSpaEligibilityProblem(caseRecord, request);
  if (problem) throw new Error(`Bitrix SPA creation not recorded: ${problem}.`);
  let link = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
  let linkCreated = false;
  if (!link) {
    link = await tx.bitrixDealLink.create({
      data: { caseId: caseRecord.id, entityType: 'spa', entityTypeId: 1066, categoryId: '42', syncStatus: 'pending', profile: PROFILE_TELE },
    });
    linkCreated = true;
  }
  let event = await tx.integrationOutbox.findUnique({ where: { idempotencyKey: dealCreateIdempotencyKey(caseRecord.id) } });
  let eventCreated = false;
  if (!event && !link.bitrixDealId) {
    event = await tx.integrationOutbox.create({
      data: {
        eventType: DEAL_CREATE_EVENT,
        entityType: DEAL_ENTITY_TYPE,
        entityId: String(caseRecord.id),
        caseId: caseRecord.id,
        idempotencyKey: dealCreateIdempotencyKey(caseRecord.id),
        payload: { caseId: caseRecord.id, serviceRequestId: request.id, profile: PROFILE_TELE, entityType: 'spa', entityTypeId: 1066 },
        status: 'pending',
        nextAttemptAt: new Date(),
      },
    });
    eventCreated = true;
  }
  return { link, event, linkCreated, eventCreated };
}

// Marine Medical Safety (Category 42). Idempotent: writes only missing link (entityType: 'deal', categoryId: '42', profile: 'marine') and outbox event.
async function ensureMarineDealCreation(tx, caseRecord, request) {
  const problem = marineDealEligibilityProblem(caseRecord, request);
  if (problem) throw new Error(`Bitrix Deal creation not recorded: ${problem}.`);
  let link = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
  let linkCreated = false;
  if (!link) {
    link = await tx.bitrixDealLink.create({
      data: {
        caseId: caseRecord.id,
        entityType: 'deal',
        categoryId: String(MARINE_PROFILE.categoryId),
        syncStatus: 'pending',
        profile: PROFILE_MARINE,
      },
    });
    linkCreated = true;
  } else {
    if (link.profile !== PROFILE_MARINE) throw new Error('Bitrix Deal creation not recorded: existing_link_profile_mismatch.');
    if (link.entityType !== 'deal') throw new Error('Bitrix Deal creation not recorded: existing_link_entity_type_mismatch.');
    if (link.categoryId !== String(MARINE_PROFILE.categoryId)) throw new Error('Bitrix Deal creation not recorded: existing_link_category_mismatch.');
  }
  let event = await tx.integrationOutbox.findUnique({ where: { idempotencyKey: dealCreateIdempotencyKey(caseRecord.id) } });
  let eventCreated = false;
  if (event) {
    const payload = event.payload && typeof event.payload === 'object' ? event.payload : null;
    if (
      event.eventType !== DEAL_CREATE_EVENT
      || event.entityType !== DEAL_ENTITY_TYPE
      || event.caseId !== caseRecord.id
      || !payload
      || payload.caseId !== caseRecord.id
      || payload.serviceRequestId !== request.id
      || payload.profile !== PROFILE_MARINE
    ) {
      throw new Error('Bitrix Deal creation not recorded: existing_event_mismatch.');
    }
  }
  if (!event && !link.bitrixDealId) {
    event = await tx.integrationOutbox.create({
      data: {
        eventType: DEAL_CREATE_EVENT,
        entityType: DEAL_ENTITY_TYPE,
        entityId: String(caseRecord.id),
        caseId: caseRecord.id,
        idempotencyKey: dealCreateIdempotencyKey(caseRecord.id),
        payload: { caseId: caseRecord.id, serviceRequestId: request.id, profile: PROFILE_MARINE },
        status: 'pending',
        nextAttemptAt: new Date(),
      },
    });
    eventCreated = true;
  }
  return { link, event, linkCreated, eventCreated };
}

module.exports = { enqueueDealCreation, enqueueCommercialDealCreation, ensureMortalDealCreation, ensureHomecareDealCreation, enqueueGroundDealCreation, ensureMvtSpaCreation, ensureTeleSpaCreation, ensureMarineDealCreation, ensureDealCreation, assertDealCreationAllowed, assertDealEligible, dealCreateIdempotencyKey, dealRecoveryIdempotencyKey, DEAL_CREATE_EVENT, DEAL_ENTITY_TYPE };
