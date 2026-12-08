/* global describe, test, expect, jest, beforeEach */
// Step 10 Phase 4: inbound Bitrix24 events and stage synchronization on the actual (Category 0) pipeline, for Private Charter and Commercial Airlines
// (Stretcher and Wheelchair). No database, no network, synthetic records only: the REAL inbox processor, reconciliation sweep, Deal review and the
// quotation / payment gates run against an in-memory record and a stand-in Bitrix24 API.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/integrations/push/expo-push.service', () => ({ sendExpoPush: jest.fn() }));

const { runInboxWorker } = require('../../src/modules/bitrix/deal-inbox.service');
const inboxStore = require('../../src/modules/bitrix/deal-inbox.store');
const { reconcileDeals } = require('../../src/modules/bitrix/deal-reconcile.service');
const review = require('../../src/modules/bitrix/deal-review');
const { inboundServiceKeys } = require('../../src/modules/bitrix/deal-services');
const bitrixApi = require('../../src/modules/bitrix/bitrix-deal.api');
const { ACTUAL_STAGES, COMMERCIAL_STAGES, commercialStageRank } = require('../../src/modules/bitrix/bitrix-profiles');
const { eligibilityProblem } = require('../../src/modules/payments/payment-orders.service');
const quotations = require('../../src/modules/quotations/patient-quotations.service');
const { PRIVATE_CHARTER_KEY: PC } = require('../../src/common/constants/request.constants');

const S = 'commercialair_stretcher';
const W = 'commercialair_wheelchair';
const FLAG = 'BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED';
const BASE = { BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual' };
const COMMERCIAL_ON = { ...BASE, [FLAG]: 'true' };
const PC_ON = { ...BASE, BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true' };
const envFor = (key) => (key === PC ? PC_ON : COMMERCIAL_ON);
const SERVICE_FIELD = 'UF_CRM_6A2FB92FE1881';
const REFERENCE_FIELD = 'UF_CRM_1795176618';
const VALUE = { [PC]: '2844', [S]: '2848', [W]: '2850' };
const DEAL = '9001';
const SERVICES = [[PC], [S], [W]];
const COMMERCIAL = [[S], [W]];

let world; let log;

function build(key = S, { request = {}, caseRecord = {}, link = {} } = {}) {
  const reference = key === PC ? 'CASE-1007' : 'REQ-1061';
  world = {
    key,
    request: { id: 61, userId: 12, serviceKey: key, referenceNumber: 'REQ-1061', status: 'submitted', reviewStatus: key === PC ? 'approved' : null, bitrixLeadId: null, patientName: 'E2E-TEST Asha', patientContact: '+971501234567', ...request },
    caseRecord: { id: 7, referenceNumber: reference, serviceRequestId: 61, status: 'submitted', charterStage: null, stageVersion: 0, closedAt: null, ...caseRecord },
    link: { id: 5, caseId: 7, bitrixDealId: DEAL, categoryId: '0', profile: 'actual', stageId: 'NEW', externalModifiedAt: null, syncStatus: 'synced', lastError: null, ...link },
    deal: { ID: DEAL, CATEGORY_ID: '0', [REFERENCE_FIELD]: reference, [SERVICE_FIELD]: [VALUE[key]], STAGE_ID: 'NEW', DATE_MODIFY: '2030-01-02T10:00:00Z' },
    minute: 0, inbox: [], stageEvents: [], audit: [], notifications: [], payments: [{ kind: 'payment', status: 'completed', amount: '100.000' }], invoiced: true,
  };
}

const caseWithRelations = () => ({ ...world.caseRecord, serviceRequest: { ...world.request }, bitrixDealLink: { ...world.link } });
const tx = {
  $queryRaw: async () => [{ id: 7, status: world.caseRecord.status, charter_stage: world.caseRecord.charterStage, stage_version: world.caseRecord.stageVersion }],
  bitrixDealLink: {
    findUnique: async () => ({ ...world.link }),
    update: async ({ data }) => { Object.assign(world.link, data); },
  },
  caseStageEvent: {
    findFirst: async ({ where }) => world.stageEvents.find((e) => e.idempotencyKey === where.idempotencyKey) || null,
    create: async ({ data }) => { const row = { id: world.stageEvents.length + 1, ...data }; world.stageEvents.push(row); return { ...row }; },
  },
  case: {
    updateMany: async ({ data }) => { const c = world.caseRecord; c.charterStage = data.charterStage; c.status = data.status; c.stageVersion += 1; if (data.closedAt) c.closedAt = data.closedAt; return { count: 1 }; },
    findUnique: async () => caseWithRelations(),
  },
  serviceRequest: { update: async ({ data }) => { Object.assign(world.request, data); } },
  invoice: { findMany: async () => (world.invoiced ? [{ id: 1, amount: '100.000', payments: world.payments }] : []) },
  auditLog: { create: async ({ data }) => { world.audit.push(data); }, findMany: async () => [] },
  payment: { findMany: async () => [] },
};
const db = {
  $transaction: async (callback) => callback(tx),
  requestEvent: { findMany: async () => [] },
  bitrixDealLink: {
    findUnique: async ({ where }) => (where.bitrixDealId === world.link.bitrixDealId ? { ...world.link, case: caseWithRelations() } : null),
    findMany: jest.fn(async () => [{ ...world.link, case: caseWithRelations() }]),
    update: async ({ data }) => { Object.assign(world.link, data); },
  },
  integrationInbox: { create: jest.fn(async () => undefined) },
  payment: tx.payment,
};
const store = {
  recoverExpiredLeases: async () => {},
  findDueIds: jest.fn(async () => world.inbox.filter((e) => e.status === 'received').map((e) => e.id)),
  claim: async (_db, { id, workerId }) => { const e = world.inbox[id - 1]; e.status = 'processing'; e.attempts += 1; return { id, workerId, attempts: e.attempts, dealId: e.dealId }; },
  writeResult: async (_db, claim, { status, lastError = null }) => { Object.assign(world.inbox[claim.id - 1], { status, lastError }); return 1; },
};
const api = { getDeal: jest.fn(async () => ({ status: 'ok', deal: { UF_CRM_1795169868: world.request.patientName, UF_CRM_1795171315: world.request.patientContact, ...world.deal } })) };
const SUPER = { id: 3, role: 'superadmin' };
const run = (env = envFor(world.key)) => runInboxWorker({ prisma: db, store, api, env, log, workerId: 'w', enqueuePush: jest.fn() });
const queue = () => { world.inbox.push({ id: world.inbox.length + 1, status: 'received', attempts: 0, dealId: DEAL, lastError: null }); };
const last = () => world.inbox[world.inbox.length - 1];

// The Deal moves to `stageId` one minute later, and the webhook for it is processed.
async function move(stageId, { env, at } = {}) {
  world.minute += 1;
  world.deal.STAGE_ID = stageId;
  world.deal.DATE_MODIFY = at || `2030-01-02T10:${String(world.minute).padStart(2, '0')}:00Z`;
  queue();
  await run(env);
  return last();
}
const audits = (action) => world.audit.filter((a) => a.action === action);
const alerts = () => log.error.mock.calls.map((c) => c[0]).filter((line) => line.startsWith('[ALERT]'));

beforeEach(() => {
  jest.clearAllMocks();
  log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  build();
});

describe('the approved mapping', () => {
  const table = (stages) => Object.entries(stages).filter(([, e]) => e.workflow).map(([id, e]) => [id, e.key, e.status]);

  test('Commercial: stage ids, keys, statuses and order', () => {
    expect(table(COMMERCIAL_STAGES).map((row) => [...row, commercialStageRank(row[0])])).toEqual([
      ['NEW', 'patient_details', 'submitted', 0], ['UC_R55CKV', 'quotation_ready', null, 1], ['UC_9E9NRI', 'confirmed', null, 2],
      ['UC_HS6O2F', 'in_progress', 'in_progress', 3], ['UC_VVQPQB', 'invoice', null, 4], ['WON', 'completed', 'completed', 5],
    ]);
    for (const id of ['LOSE', 'UC_CFXC9U', 'UC_ZSJGIL', 'UC_NOPE']) expect(commercialStageRank(id)).toBe(-1);
    expect(COMMERCIAL_STAGES.UC_9E9NRI.key).not.toBe('payment_confirmed');
  });

  test('Private Charter keeps its own table: Confirmed is payment_confirmed and there is no Invoice stage', () => {
    expect(table(ACTUAL_STAGES)).toEqual([
      ['NEW', 'patient_details', 'submitted'], ['UC_R55CKV', 'quotation_ready', null], ['UC_9E9NRI', 'payment_confirmed', null],
      ['UC_HS6O2F', 'in_progress', 'in_progress'], ['WON', 'completed', 'completed'],
    ]);
    expect(ACTUAL_STAGES.UC_9E9NRI.mobileLabel).toBe('Payment Confirmed');
  });
});

describe('Private Charter: inbound stages are applied as before', () => {
  beforeEach(() => { build(PC); world.invoiced = false; });

  test('Confirmed writes payment_confirmed, which the patient tracking reads', async () => {
    expect((await move('UC_9E9NRI')).status).toBe('processed');
    expect(world.caseRecord).toMatchObject({ charterStage: 'payment_confirmed', status: 'submitted' });
    expect(world.stageEvents.map((e) => e.stage)).toEqual(['payment_confirmed']);
  });

  test('WON completes the Case without any invoice or payment record, and opens no review', async () => {
    expect((await move('WON')).status).toBe('processed');
    expect(world.caseRecord).toMatchObject({ status: 'completed', charterStage: 'completed' });
    expect(world.link.syncStatus).toBe('synced');
    expect(audits('bitrix.deal.won_review_required')).toEqual([]);
  });

  test('there is no forward-only rule: a later, earlier-ranked stage is applied', async () => {
    await move('UC_HS6O2F');
    expect((await move('UC_R55CKV')).status).toBe('processed');
    expect(world.caseRecord).toMatchObject({ charterStage: 'quotation_ready', status: 'in_progress' });
    expect((await move('NEW')).status).toBe('processed');
    expect(world.caseRecord.status).toBe('submitted');
  });

  test.each([
    ['LOSE', 'non_workflow_stage'], ['UC_CFXC9U', 'non_workflow_stage'], ['UC_ZSJGIL', 'non_workflow_stage'], ['UC_VVQPQB', 'unknown_stage'], ['UC_NOPE', 'unknown_stage'],
  ])('%s is quarantined (%s): no review, nothing on the Case changes', async (stage, code) => {
    const before = { ...world.caseRecord };
    expect(await move(stage)).toMatchObject({ status: 'ignored', lastError: `quarantined:${code}` });
    expect(world.caseRecord).toEqual(before);
    expect(world.link.syncStatus).toBe('synced');
    expect(audits('bitrix.deal.lost_review_required')).toEqual([]);
    expect(audits('bitrix.deal.inbound_quarantined')[0].afterData).not.toHaveProperty('bitrixStageId');
  });

  test.each([['completed'], ['cancelled']])('a Case the Admin made %s is never reopened', async (status) => {
    world.caseRecord.status = status;
    expect(await move('UC_HS6O2F')).toMatchObject({ lastError: 'quarantined:case_already_closed' });
    expect(world.caseRecord.status).toBe(status);
  });

  test("a Deal carrying another service's Required Service is quarantined: the Case is not changed", async () => {
    world.deal[SERVICE_FIELD] = ['2848'];
    expect(await move('UC_R55CKV')).toMatchObject({ status: 'ignored', lastError: 'quarantined:identity_service_value_mismatch' });
    expect(world.caseRecord).toMatchObject({ charterStage: null, stageVersion: 0 });
    expect(world.notifications).toEqual([]);
  });
});

describe.each(COMMERCIAL)('%s: forward-only synchronization', (key) => {
  beforeEach(() => build(key));

  test('moves forward through every stage; Confirmed and Invoice neither confirm payment nor complete the Case', async () => {
    for (const [stage, charter, status] of [['UC_R55CKV', 'quotation_ready', 'submitted'], ['UC_9E9NRI', 'confirmed', 'submitted'], ['UC_HS6O2F', 'in_progress', 'in_progress'], ['UC_VVQPQB', 'invoice', 'in_progress']]) {
      expect((await move(stage)).status).toBe('processed');
      expect(world.caseRecord).toMatchObject({ charterStage: charter, status, closedAt: null });
    }
    expect(world.stageEvents.map((e) => e.stage)).not.toContain('payment_confirmed');
    await move('WON');
    expect(world.caseRecord).toMatchObject({ charterStage: 'completed', status: 'completed' });
    expect(world.caseRecord.closedAt).toBeInstanceOf(Date);
    expect(audits('bitrix.deal.stage_synced')).toHaveLength(5);
  });

  test('forward skips are allowed; a backward move is ignored, audited and changes nothing', async () => {
    await move('UC_VVQPQB');
    const before = { ...world.caseRecord };
    for (const back of ['UC_HS6O2F', 'UC_9E9NRI', 'NEW']) expect(await move(back)).toMatchObject({ status: 'ignored', lastError: 'ignored:backward_stage' });
    expect(world.caseRecord).toEqual(before);
    expect(world.link.stageId).toBe('UC_VVQPQB');
    expect(audits('bitrix.deal.inbound_ignored')).toHaveLength(3);
  });

  test('a Bitrix stage never lowers a status the Admin set higher', async () => {
    world.caseRecord.status = 'in_progress';
    world.request.status = 'in_progress';
    await move('UC_R55CKV');
    expect(world.caseRecord).toMatchObject({ charterStage: 'quotation_ready', status: 'in_progress' });
    build(key, { caseRecord: { status: 'scheduled' }, request: { status: 'in_progress' }, link: { stageId: null } });
    await move('NEW');
    expect(world.caseRecord.status).toBe('scheduled');
    expect(world.request.status).toBe('in_progress');
  });

  test.each([['completed'], ['cancelled']])('a Case the Admin made %s is never reopened', async (status) => {
    world.caseRecord.status = status;
    expect(await move('UC_HS6O2F')).toMatchObject({ lastError: 'quarantined:case_already_closed' });
    expect(world.caseRecord.status).toBe(status);
  });

  test('duplicate and older events change nothing', async () => {
    await move('UC_HS6O2F');
    const snapshot = JSON.stringify([world.caseRecord, world.stageEvents]);
    queue();
    await run();
    expect(last().lastError).toBe('ignored:already_applied');
    expect(await move('UC_VVQPQB', { at: '2030-01-01T00:00:00Z' })).toMatchObject({ lastError: 'ignored:stale_event' });
    expect(JSON.stringify([world.caseRecord, world.stageEvents])).toBe(snapshot);
  });

  test.each([
    ['another Deal ID', { ID: '9002' }, 'deal_id_mismatch'],
    ['another category', { CATEGORY_ID: '38' }, 'category_mismatch'],
    ['another Case reference', { [REFERENCE_FIELD]: 'REQ-9' }, 'reference_mismatch'],
    ['another service value', { [SERVICE_FIELD]: ['2846'] }, 'service_value_mismatch'],
  ])('a Deal with %s is quarantined', async (_name, over, code) => {
    Object.assign(world.deal, over);
    expect(await move('UC_R55CKV')).toMatchObject({ status: 'ignored', lastError: `quarantined:${code}` });
    expect(world.stageEvents).toEqual([]);
    expect(alerts()).toHaveLength(1);
  });

  test.each([['UC_NOPE', 'unknown_stage'], ['UC_CFXC9U', 'non_workflow_stage'], ['UC_ZSJGIL', 'non_workflow_stage']])('%s is quarantined with its stage id, never ignored silently', async (stage, code) => {
    expect(await move(stage)).toMatchObject({ lastError: `quarantined:${code}` });
    expect(audits('bitrix.deal.inbound_quarantined')[0]).toMatchObject({ caseId: 7, afterData: { bitrixStageId: stage } });
    expect(alerts()).toHaveLength(1);
    expect(world.caseRecord.charterStage).toBeNull();
  });
});

describe('Commercial: travel type and eligibility', () => {
  test.each([[S, '2850'], [W, '2848']])('%s: the Required Service of another travel type or service is refused', async (key, value) => {
    build(key);
    world.deal[SERVICE_FIELD] = [value];
    expect((await move('UC_R55CKV')).lastError).toMatch(/quarantined:(travel_type_mismatch|service_value_mismatch)/);
  });

  test('Private Charter accepts an empty Required Service', async () => {
    build(PC);
    world.deal[SERVICE_FIELD] = [];
    expect((await move('UC_R55CKV')).status).toBe('processed');
  });

  test.each([
    ['a request with a Lead', { request: { bitrixLeadId: 4 } }, 'case_not_eligible'],
    ['a Case reference that is not the request reference', { caseRecord: { referenceNumber: 'REQ-2' } }, 'case_not_eligible'],
    ['a patient without the marker outside production', { request: { patientName: 'Asha Rao' } }, 'test_marker_required'],
  ])('%s is quarantined before Bitrix is asked', async (_name, over, code) => {
    build(S, over);
    expect(await move('UC_R55CKV')).toMatchObject({ lastError: `quarantined:${code}` });
    expect(api.getDeal).not.toHaveBeenCalled();
  });

  test('production needs no marker', async () => {
    build(S, { request: { patientName: 'Asha Rao' } });
    const production = { ...COMMERCIAL_ON, NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.internal/humancare' };
    expect((await move('UC_R55CKV', { env: production })).status).toBe('processed');
  });

  test('the Deal is read as this Commercial service for stage synchronization', async () => {
    await move('UC_R55CKV');
    expect(api.getDeal).toHaveBeenCalledWith(DEAL, expect.objectContaining({ serviceKey: S, capability: 'stage_sync' }));
  });

  test('the real API client lets that call out only with the stage sync switch', async () => {
    const fetchImpl = jest.fn(async () => ({ status: 200, ok: true, text: async () => JSON.stringify({ result: { ID: DEAL } }) }));
    const options = (env) => ({ env: { ...env, BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/x/' }, fetchImpl, serviceKey: S, capability: 'stage_sync' });
    expect((await bitrixApi.getDeal(DEAL, options(BASE))).status).toBe('uncertain');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await bitrixApi.getDeal(DEAL, options(COMMERCIAL_ON))).status).toBe('ok');
  });
});

describe('separate batches: Commercial never takes Private Charter places', () => {
  test('inbound events are asked for once per group', async () => {
    await run({ ...PC_ON, [FLAG]: 'true' });
    expect(store.findDueIds.mock.calls.map((c) => [c[1], c[3]])).toEqual([[10, [S, W]], [10, [PC]]]);
  });
});

describe('switches', () => {
  test('nothing is switched on by default, and each service follows only its own switches', () => {
    expect(inboundServiceKeys({})).toEqual([]);
    expect(inboundServiceKeys(BASE)).toEqual([]);
    expect(inboundServiceKeys({ ...COMMERCIAL_ON, BITRIX_SYNC_ENABLED: 'false' })).toEqual([]);
    expect(inboundServiceKeys({ ...COMMERCIAL_ON, BITRIX_DEAL_PROFILE: 'test' })).toEqual([]);
    expect(inboundServiceKeys(COMMERCIAL_ON)).toEqual([S, W]);
    expect(inboundServiceKeys(PC_ON)).toEqual([PC]);
  });

  test('with everything off the worker and the sweep touch nothing', async () => {
    queue();
    expect(await run(BASE)).toEqual({ active: false, claimed: 0 });
    expect(await reconcileDeals({ prisma: db, api, env: BASE, log })).toMatchObject({ active: false });
    expect(db.bitrixDealLink.findMany).not.toHaveBeenCalled();
    expect(api.getDeal).not.toHaveBeenCalled();
  });

  test('a switched-off service is excluded from the query, and its event is left unprocessed if offered anyway', async () => {
    queue();
    await run(PC_ON);
    expect(store.findDueIds.mock.calls[0].slice(2)).toEqual(['actual', [S, W]]);
    expect(last().status).toBe('processing'); // nothing written
    expect(world.audit).toEqual([]);
    expect(api.getDeal).not.toHaveBeenCalled();
  });
});

describe('Deal Lost: the Case stays open and goes to an Admin', () => {
  test.each(COMMERCIAL)('%s: nothing on the Case changes; one review, audit entry and alert', async (key) => {
    build(key);
    await move('UC_R55CKV');
    const before = { ...world.caseRecord };
    expect((await move('LOSE')).status).toBe('processed');
    expect(world.caseRecord).toEqual(before);
    expect(world.link).toMatchObject({ stageId: 'LOSE', syncStatus: 'lost_review' });
    expect(audits('bitrix.deal.lost_review_required')).toHaveLength(1);
    expect(audits('bitrix.deal.lost_review_required')[0]).toMatchObject({ caseId: 7, reasonCode: 'deal_lost' });
    expect(alerts()).toHaveLength(1);
    // an edit of the lost Deal, and a repeated delivery, ask nothing new
    await move('LOSE');
    queue();
    await run();
    expect(audits('bitrix.deal.lost_review_required')).toHaveLength(1);
    expect(alerts()).toHaveLength(1);
    expect(world.link.syncStatus).toBe('lost_review');
  });

  test('during the review a forward stage keeps the block, and WON is not applied', async () => {
    await move('UC_R55CKV');
    await move('LOSE');
    await move('UC_9E9NRI');
    expect(world.caseRecord.charterStage).toBe('confirmed');
    expect(world.link.syncStatus).toBe('lost_review');
    expect(await move('WON')).toMatchObject({ lastError: 'quarantined:completed_during_lost_review' });
    expect(world.caseRecord).toMatchObject({ status: 'submitted', closedAt: null });
    await move('LOSE');
    expect(audits('bitrix.deal.lost_review_required')).toHaveLength(1);
    expect(audits('bitrix.deal.lost_again_under_review')).toHaveLength(1);
  });

  test('an older Lost event never opens a review, and a closed Case is not reviewed', async () => {
    await move('UC_HS6O2F');
    expect(await move('LOSE', { at: '2030-01-01T00:00:00Z' })).toMatchObject({ lastError: 'ignored:stale_event' });
    expect(world.link.syncStatus).toBe('synced');
    world.caseRecord.status = 'completed';
    expect(await move('LOSE')).toMatchObject({ lastError: 'quarantined:case_already_closed' });
    expect(world.link.syncStatus).toBe('synced');
  });

  test('an Admin resumes the Case; the same lost Deal does not reopen it, a new move to Lost does', async () => {
    await move('UC_R55CKV');
    await move('LOSE');
    const resume = () => review.resolveDealReview({ caseId: 7, actor: SUPER, reasonCode: 'customer_continuing', prisma: db });
    expect(await resume()).toEqual({ caseId: 7, resolved: true, action: 'resume' });
    expect(world.link.syncStatus).toBe('synced');
    expect(audits('bitrix.deal.review_resolved')[0]).toMatchObject({ actorType: 'admin', actorId: '3', actorRole: 'superadmin', reasonCode: 'customer_continuing' });
    await expect(resume()).rejects.toMatchObject({ statusCode: 409 });
    await move('LOSE');
    expect(world.link.syncStatus).toBe('synced');
    await move('UC_9E9NRI');
    await move('LOSE');
    expect(world.link.syncStatus).toBe('lost_review');
    expect(audits('bitrix.deal.lost_review_required')).toHaveLength(2);
  });

  test('the Admin list shows open reviews, quarantined events not dismissed, payments during review and waiting events', async () => {
    const rows = {
      'bitrix.deal.review_dismissed': [{ entityId: '5' }],
      'bitrix.deal.inbound_quarantined': [
        { entityId: '4', caseId: 8, reasonCode: 'quarantine:unknown_stage', afterData: { bitrixStageId: 'UC_NOPE' }, occurredAt: 'now' },
        { entityId: '5', caseId: 8, reasonCode: 'quarantine:non_workflow_stage', afterData: {}, occurredAt: 'now' },
        { entityId: '6', caseId: 9, reasonCode: 'quarantine:unknown_stage', afterData: {}, occurredAt: 'now' }, // Private Charter: not shown
      ],
      'payment.received_during_review': [{ caseId: 7, reasonCode: 'lost_review', afterData: { paymentId: 2, invoiceId: 1 }, occurredAt: 'now' }],
    };
    const prisma = {
      $queryRaw: jest.fn(async () => [{ events: 3n, deals: 2n, oldest: 'then' }]),
      invoice: { findMany: jest.fn(async () => []) },
      payment: { findMany: jest.fn(async () => []) },
      // Cases 7 and 8 are Commercial, Case 9 is Private Charter
      case: { findMany: jest.fn(async ({ where }) => where.id.in.map((id) => ({ id, serviceRequest: { serviceKey: id === 9 ? PC : S } }))) },
      bitrixDealLink: { findMany: jest.fn(async () => [{ caseId: 7, bitrixDealId: DEAL, stageId: 'LOSE', syncStatus: 'lost_review', externalModifiedAt: 'then', case: { referenceNumber: 'REQ-1061', status: 'submitted', serviceRequestId: 61 } }]) },
      auditLog: { findMany: jest.fn(async ({ where }) => rows[where.action] || []) },
    };
    const list = await review.listDealReviews({ prisma });
    await expect(review.dismissQuarantinedEvent({ inboxEventId: 6, actor: SUPER, reasonCode: 'reviewed_no_action', prisma: { ...prisma, auditLog: { findFirst: async () => ({ caseId: 9 }) } } })).rejects.toMatchObject({ statusCode: 404 });
    expect(list.reviews).toMatchObject([{ type: 'lost_review', caseId: 7, settlement: 'no_invoice', actions: ['resume', 'cancel_case'] }]);
    expect(list.quarantinedEvents).toEqual([{ inboxEventId: 4, caseId: 8, code: 'quarantine:unknown_stage', bitrixStageId: 'UC_NOPE', occurredAt: 'now' }]);
    expect(list.paymentsDuringReview).toEqual([{ caseId: 7, review: 'lost_review', paymentId: 2, invoiceId: 1, occurredAt: 'now' }]);
    expect(list.waitingEvents).toEqual({ events: 3, deals: 2, oldestReceivedAt: 'then' });
    expect(prisma.bitrixDealLink.findMany.mock.calls[0][0].where.syncStatus).toEqual({ in: ['lost_review', 'won_review', 'refund_review'] });
  });
});

describe('while under review the patient can neither accept a quotation nor pay', () => {
  const invoice = (syncStatus, serviceKey = S) => ({
    source: 'quotation', status: 'issued', quotationId: 3, currency: 'INR', dueDate: null, quotation: { status: 'accepted', supersededAt: null },
    case: serviceKey === PC
      ? { status: 'submitted', closedAt: null, serviceRequest: { serviceKey }, bitrixDealLink: { syncStatus } }
      : { status: 'submitted', closedAt: null, referenceNumber: 'REQ-1061', serviceRequestId: 61, serviceRequest: { id: 61, userId: 12, serviceKey, referenceNumber: 'REQ-1061', bitrixLeadId: null, patientName: 'E2E-TEST Asha' }, bitrixDealLink: { syncStatus, profile: 'actual', categoryId: '0', bitrixDealId: DEAL } },
  });

  test('Private Charter payments are not tied to a Deal review, as before', () => {
    expect(eligibilityProblem(invoice('lost_review', PC), new Date())).toBeNull();
  });

  test('a new payment order and checkout are refused by the shared eligibility rule', () => {
    expect(eligibilityProblem(invoice('synced'), new Date())).toBeNull();
    expect(eligibilityProblem(invoice('lost_review'), new Date())).toBe('invoice_not_payable');
  });

  const quotationDb = (syncStatus) => {
    const q = { id: 3, caseId: 7, status: 'published', revision: 0, supersededAt: null, validUntil: null, scanStatus: 'clean', amount: '10.000', currency: 'INR', validationError: null, versionNumber: 1 };
    const client = {
      $queryRaw: async () => [],
      caseQuotation: { findUnique: async () => ({ ...q }), updateMany: jest.fn(async ({ data }) => { Object.assign(q, data, { revision: 1 }); return { count: 1 }; }) },
      case: { findFirst: async () => ({ id: 7, referenceNumber: 'REQ-1061', status: 'submitted', serviceRequestId: 61, serviceRequest: { id: 61, userId: 12, serviceKey: S, referenceNumber: 'REQ-1061', bitrixLeadId: null, patientName: 'E2E-TEST Asha' }, bitrixDealLink: { syncStatus, profile: 'actual', categoryId: '0', bitrixDealId: DEAL } }) },
      invoice: { findFirst: async () => null },
      auditLog: { create: async () => {} },
    };
    client.$transaction = async (callback) => callback(client);
    return client;
  };

  test('acceptance is refused and nothing is written; rejection stays possible', async () => {
    const blocked = quotationDb('lost_review');
    await expect(quotations.acceptQuotation({ userId: 12, quotationId: 3 }, { prisma: blocked })).rejects.toMatchObject({ publicCode: 'case_under_review' });
    expect(blocked.caseQuotation.updateMany).not.toHaveBeenCalled();
    await expect(quotations.rejectQuotation({ userId: 12, quotationId: 3, reason: 'too expensive' }, { prisma: quotationDb('lost_review') })).resolves.toMatchObject({ quotation: { status: 'rejected' } });
    await expect(quotations.acceptQuotation({ userId: 12, quotationId: 3 }, { prisma: quotationDb('synced') })).resolves.toMatchObject({ quotation: { status: 'accepted' } });
  });
});

describe('reconciliation sweep', () => {
  const sweep = (env) => reconcileDeals({ prisma: db, api, env, log });
  const asked = (call = 0) => db.bitrixDealLink.findMany.mock.calls[call][0].where.case.is.serviceRequest.is;

  test.each([[S], [W]])('%s: a changed Deal is queued once, read as that service', async (key) => {
    build(key);
    world.deal.STAGE_ID = 'UC_R55CKV';
    expect(await sweep(COMMERCIAL_ON)).toMatchObject({ checked: 1, queued: 1 });
    expect(asked()).toEqual({ serviceKey: { in: [S, W] }, bitrixLeadId: null });
    expect(api.getDeal).toHaveBeenCalledWith(DEAL, expect.objectContaining({ serviceKey: key, capability: 'stage_sync' }));
  });

  test('with both sides on each is asked apart, with its own batch; Corporate Cases (no request) can match neither', async () => {
    await sweep({ ...PC_ON, [FLAG]: 'true' });
    expect(db.bitrixDealLink.findMany).toHaveBeenCalledTimes(2);
    expect(asked(0)).toEqual({ serviceKey: PC, reviewStatus: { not: null }, bitrixLeadId: null });
    expect(asked(1)).toEqual({ serviceKey: { in: [S, W] }, bitrixLeadId: null });
    expect(db.bitrixDealLink.findMany.mock.calls.map((c) => c[0].take)).toEqual([10, 10]);
  });
});

describe('unlinked events: they wait in the actual profile', () => {
  test.each([['actual'], ['test']])('the %s profile asks by the link profile and leaves switched-off services out', async (profile) => {
    const sql = { $queryRaw: jest.fn(async () => []) };
    await inboxStore.findDueIds(sql, 10, profile, [S, W]);
    const [strings, ...values] = sql.$queryRaw.mock.calls[0];
    const text = strings.join('?');
    expect(text).not.toContain('l.id IS NOT NULL'); // in the actual profile the COALESCE below already leaves unlinked events out
    expect(text).toContain("COALESCE(l.profile, 'test') = ?");
    expect(text).toContain('NOT IN (?, ?, ?)');
    expect(values).toEqual(expect.arrayContaining([profile, S, W, '-']));
  });

  test('an unlinked event is never ignored or failed, however often it is looked at, and is processed once the Deal is linked', async () => {
    world.link.bitrixDealId = null;
    queue();
    for (let i = 0; i < 20; i += 1) {
      await run();
      expect(last()).toMatchObject({ status: 'received', lastError: 'waiting_for_link' });
    }
    expect(world.audit).toEqual([]);
    expect(api.getDeal).not.toHaveBeenCalled();
    world.link.bitrixDealId = DEAL;
    world.deal.STAGE_ID = 'UC_R55CKV';
    await run();
    expect(last().status).toBe('processed');
    queue();
    await run();
    expect(last().lastError).toBe('ignored:already_applied');
    expect(world.stageEvents).toHaveLength(1);
  });

  test('the waiting count covers received events with no link', async () => {
    const sql = { $queryRaw: jest.fn(async () => [{ events: 0n, deals: 0n, oldest: null }]) };
    expect(await review.waitingEventSummary(sql)).toEqual({ events: 0, deals: 0, oldestReceivedAt: null });
    const text = sql.$queryRaw.mock.calls[0][0].join('?');
    expect(text).toContain("i.status = 'received' AND l.id IS NULL");
  });
});
