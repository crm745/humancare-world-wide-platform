/* global describe, test, expect, jest, beforeEach */
// Private Charter Deal identity (private-charter-identity.js) and everything that relies on it: creation, reconciliation, manual recovery, document
// attachment and the signed Run ID binding. No database and no network: Prisma, the outbox stores and the Bitrix24 client are in-memory mocks.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const identity = require('../../src/modules/bitrix/private-charter-identity');
const { runDealWorker, MAX_DELIVERY_ATTEMPTS, RECONCILIATION_WINDOW_SECONDS } = require('../../src/modules/bitrix/deal-worker.service');
const documentWorker = require('../../src/modules/bitrix/deal-document-worker.service');
const documentStore = require('../../src/modules/bitrix/deal-document.store');
const outboxStore = require('../../src/modules/bitrix/deal-outbox.store');
const { recoverDealEvent } = require('../../src/modules/bitrix/deal-recovery.service');
const { classifyFailure } = require('../../src/modules/bitrix/deal-failure-alerts');
const { createDispatcher } = require('../../src/modules/bitrix/queue/dispatcher');
const { ACTUAL_PROFILE, TEST_PROFILE, ACTUAL_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');
const { FIELD } = require('../../src/modules/bitrix/bitrix-deal');
const bind = require('../../scripts/private-charter-run-bind');

const { privateCharterDealProblem, readRunBinding, buildRunBinding, runDealFields, RUN_ACTION, RUN_ORIGINATOR } = identity;

const REF = 'CASE-1007';
const NAME = "Asha  O'Rao-Iyer"; // inner double space, apostrophe and hyphen: compared as stored
const PHONE = '+919812345678';
const ENV = {
  BITRIX_DEAL_PROFILE: 'actual', BITRIX_SYNC_ENABLED: 'true', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true',
  DATABASE_URL: 'mysql://user:pass@localhost:3306/humancare', [identity.SECRET_VARIABLE]: 's'.repeat(40), NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true',
};
const NONE = { status: 'none' };

const request = (over = {}) => ({
  id: 3, userId: 12, serviceKey: 'privatecharter', referenceNumber: 'REQ-1003', reviewStatus: 'approved', bitrixLeadId: null, patientName: NAME, patientContact: PHONE,
  patientAge: 54, patientGender: 'female', travelType: 'patient_transfer', origin: 'Mumbai', destination: 'Delhi', criticalLevel: 'icu', oxygenRequired: false, country: 'IN',
  preferredDate: new Date('2030-03-05T00:00:00Z'), ...over,
});
const caseOf = (over = {}, requestOver = {}) => ({ id: 7, referenceNumber: REF, serviceRequestId: 3, patientName: NAME, status: 'submitted', serviceRequest: request(requestOver), ...over });
const dealOf = (over = {}) => ({
  ID: '9001', CATEGORY_ID: '0', [ACTUAL_FIELD.CASE_REFERENCE]: REF, [ACTUAL_FIELD.PATIENT_NAME]: NAME, [ACTUAL_FIELD.CONTACT_NUMBER]: PHONE, ...over,
});
const bindingEvent = (runId = 'RUN-20261207-001', env = ENV, requestOver = {}) => ({ id: 1, serviceRequestId: 3, action: RUN_ACTION, detail: buildRunBinding({ env, request: request(requestOver), runId }) });
const eventsDb = (rows = []) => ({ requestEvent: { findMany: jest.fn(async () => rows) } });
const boundRun = () => readRunBinding(eventsDb([bindingEvent()]), request(), ENV);

// ================================================================ the identity check ============================================================
describe('privateCharterDealProblem', () => {
  const problem = (deal = {}, { record = caseOf(), run = NONE, profile = ACTUAL_PROFILE, dealId = '9001' } = {}) => (
    privateCharterDealProblem({ profile, caseRecord: record, dealId, deal: dealOf(deal), run }));

  test('a matching Deal passes; the contact number may be formatted differently', () => {
    expect(problem()).toBeNull();
    expect(problem({ [ACTUAL_FIELD.CONTACT_NUMBER]: '+91 98123-45678', [ACTUAL_FIELD.PATIENT_NAME]: ` ${NAME} ` })).toBeNull();
  });

  test('the test pipeline is checked on its own fields', () => {
    const deal = { ID: '9001', CATEGORY_ID: '38', [FIELD.REFERENCE]: REF, [FIELD.PATIENT_NAME]: NAME, [FIELD.PATIENT_MOBILE]: PHONE, [FIELD.REQUIRED_SERVICE]: ['2844'] };
    expect(privateCharterDealProblem({ profile: TEST_PROFILE, caseRecord: caseOf(), dealId: '9001', deal, run: NONE })).toBeNull();
    expect(privateCharterDealProblem({ profile: TEST_PROFILE, caseRecord: caseOf(), dealId: '9001', deal: dealOf(), run: NONE })).toBe('category_mismatch');
  });

  test.each([
    ['another Deal ID', { ID: '9002' }, 'deal_id_mismatch'],
    ['another category', { CATEGORY_ID: '38' }, 'category_mismatch'],
    ['another Case reference', { [ACTUAL_FIELD.CASE_REFERENCE]: 'CASE-9' }, 'reference_mismatch'],
    ['another service', { [FIELD.REQUIRED_SERVICE]: ['2848'] }, 'service_value_mismatch'],
    ['another patient', { [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }, 'patient_name_mismatch'],
    ['another letter case', { [ACTUAL_FIELD.PATIENT_NAME]: NAME.toUpperCase() }, 'patient_name_mismatch'],
    ['a prefixed name', { [ACTUAL_FIELD.PATIENT_NAME]: `E2E-TEST ${NAME}` }, 'patient_name_mismatch'],
    ['another contact number', { [ACTUAL_FIELD.CONTACT_NUMBER]: '+919800000000' }, 'contact_number_mismatch'],
    ['a test-run Deal for an unbound request', { ORIGINATOR_ID: RUN_ORIGINATOR, ORIGIN_ID: 'RUN-X:abc' }, 'deal_belongs_to_test_run'],
  ])('mismatch: %s', (_name, over, code) => {
    expect(problem(over)).toBe(code);
  });

  test.each([
    ['no reference on the Deal', { [ACTUAL_FIELD.CASE_REFERENCE]: undefined }, 'reference_mismatch'],
    ['no patient name on the Deal', { [ACTUAL_FIELD.PATIENT_NAME]: undefined }, 'patient_name_mismatch'],
    ['a patient name that is not text', { [ACTUAL_FIELD.PATIENT_NAME]: [NAME] }, 'patient_name_mismatch'],
    ['no contact number on the Deal', { [ACTUAL_FIELD.CONTACT_NUMBER]: '' }, 'contact_number_mismatch'],
  ])('missing: %s', (_name, over, code) => {
    expect(problem(over)).toBe(code);
  });

  test('missing on our side: no patient name, no Case reference, no Deal, no binding answer', () => {
    expect(problem({}, { record: caseOf({ patientName: '' }, { patientName: '' }) })).toBe('patient_name_mismatch');
    expect(problem({}, { record: caseOf({ referenceNumber: '' }) })).toBe('identity_incomplete');
    expect(privateCharterDealProblem({ profile: ACTUAL_PROFILE, caseRecord: caseOf(), dealId: '9001', deal: null, run: NONE })).toBe('deal_missing');
    expect(problem({}, { run: null })).toBe('run_binding_unread');
    expect(problem({}, { record: caseOf({}, { serviceKey: 'commercialair_stretcher' }) })).toBe('not_private_charter');
  });

  test('a request without a contact number is verified on the rest', () => {
    expect(problem({ [ACTUAL_FIELD.CONTACT_NUMBER]: undefined }, { record: caseOf({}, { patientContact: null }) })).toBeNull();
  });

  test('a bound request accepts only the Deal with its own signed tag', async () => {
    const run = await boundRun();
    expect(problem(runDealFields(run), { run })).toBeNull();
    expect(problem({}, { run })).toBe('run_binding_mismatch');
    expect(problem({ ORIGINATOR_ID: RUN_ORIGINATOR, ORIGIN_ID: `RUN-20261207-001:${'0'.repeat(32)}` }, { run })).toBe('run_binding_mismatch');
    expect(problem(runDealFields(run), { run: { status: 'invalid', code: 'run_secret_missing' } })).toBe('run_secret_missing');
  });
});

// ================================================================ the signed binding ============================================================
describe('readRunBinding', () => {
  test('no event: not bound, and nothing is added to a Deal', async () => {
    const run = await readRunBinding(eventsDb(), request(), ENV);
    expect(run).toEqual({ status: 'none' });
    expect(runDealFields(run)).toEqual({});
  });

  test('a signed event: the Run ID and a tag that holds no patient data', async () => {
    const run = await boundRun();
    expect(run).toMatchObject({ status: 'bound', runId: 'RUN-20261207-001' });
    expect(run.tag).toMatch(/^RUN-20261207-001:[0-9a-f]{32}$/);
  });

  const forged = () => { const event = bindingEvent(); event.detail = { ...event.detail, runId: 'RUN-OTHER-001' }; return event; };
  test.each([
    ['the secret is missing', [bindingEvent()], { ...ENV, [identity.SECRET_VARIABLE]: '' }, {}, 'run_secret_missing'],
    ['the secret is short', [bindingEvent()], { ...ENV, [identity.SECRET_VARIABLE]: 'short' }, {}, 'run_secret_missing'],
    ['another secret', [bindingEvent()], { ...ENV, [identity.SECRET_VARIABLE]: 'x'.repeat(40) }, {}, 'run_binding_invalid'],
    ['the Run ID was edited', [forged()], ENV, {}, 'run_binding_invalid'],
    ['copied to another database', [bindingEvent()], { ...ENV, DATABASE_URL: 'mysql://u:p@db.example:3306/humancare_prod' }, {}, 'run_binding_invalid'],
    ['copied to another owner', [bindingEvent()], ENV, { userId: 99 }, 'run_binding_invalid'],
    ['two bindings', [bindingEvent(), bindingEvent('RUN-20261207-002')], ENV, {}, 'run_binding_invalid'],
  ])('refused: %s', async (_name, rows, env, over, code) => {
    expect(await readRunBinding(eventsDb(rows), request(over), env)).toEqual({ status: 'invalid', code });
  });

  test('a database error is thrown, never read as "not bound"', async () => {
    const db = { requestEvent: { findMany: async () => { throw new Error('db down'); } } };
    await expect(readRunBinding(db, request(), ENV)).rejects.toThrow('db down');
  });
});

describe('scripts/private-charter-run-bind', () => {
  const ARGS = ['3', '--owner-id', '12', '--run-id', 'RUN-20261207-001'];
  const OPT = { ...ENV, ALLOW_PRIVATE_CHARTER_RUN_BINDING: 'true' };
  let tx; let prisma; let stored;
  beforeEach(() => {
    stored = request({ reviewStatus: 'in_review' });
    tx = {
      $queryRaw: jest.fn(async () => []),
      serviceRequest: { findUnique: jest.fn(async () => stored), update: jest.fn() },
      case: { findUnique: jest.fn(async () => null) },
      bitrixDealLink: { findUnique: jest.fn(async () => null) },
      integrationOutbox: { count: jest.fn(async () => 0) },
      requestEvent: { findMany: jest.fn(async () => []), create: jest.fn(async () => ({})) },
    };
    prisma = { $transaction: jest.fn(async (cb) => cb(tx)) };
  });
  const runBind = (env = OPT, argv = ARGS) => bind.run({ argv, env, prisma });

  test('writes one signed event that verifies, and never writes to the request', async () => {
    expect(await runBind()).toMatchObject({ ok: true, outcome: 'bound' });
    const data = tx.requestEvent.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ serviceRequestId: 3, action: RUN_ACTION });
    expect(JSON.stringify(data)).not.toContain('Asha');
    expect(await readRunBinding(eventsDb([data]), stored, ENV)).toMatchObject({ status: 'bound' });
    expect(tx.serviceRequest.update).not.toHaveBeenCalled();
    expect(stored.patientName).toBe(NAME);
  });

  test.each([
    ['no opt-in', ENV, 'opt_in_missing'],
    ['no secret', { ...OPT, [identity.SECRET_VARIABLE]: '' }, 'secret_missing'],
    ['no database', { ...OPT, DATABASE_URL: '' }, 'database_not_identified'],
  ])('refused before any query: %s', async (_name, env, code) => {
    expect(await runBind(env)).toMatchObject({ ok: false, code });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test.each([
    ['an approved request', () => { stored.reviewStatus = 'approved'; }, 'already_approved'],
    ['another service', () => { stored.serviceKey = 'commercialair_stretcher'; }, 'not_private_charter'],
    ['another owner', () => { stored.userId = 99; }, 'owner_mismatch'],
    ['a Lead', () => { stored.bitrixLeadId = 4; }, 'has_bitrix_footprint'],
    ['a linked Deal', () => { tx.case.findUnique.mockResolvedValue({ id: 7 }); tx.bitrixDealLink.findUnique.mockResolvedValue({ bitrixDealId: '5' }); }, 'has_bitrix_footprint'],
    ['a started Bitrix call', () => { tx.case.findUnique.mockResolvedValue({ id: 7 }); tx.integrationOutbox.count.mockResolvedValue(1); }, 'has_bitrix_footprint'],
    ['an existing binding', () => { tx.requestEvent.findMany.mockResolvedValue([{ serviceRequestId: 3, detail: {} }]); }, 'already_bound'],
    ['a Run ID in use', () => { tx.requestEvent.findMany.mockResolvedValue([{ serviceRequestId: 4, detail: { runId: 'RUN-20261207-001' } }]); }, 'run_id_in_use'],
  ])('refused: %s', async (_name, arrange, code) => {
    arrange();
    expect(await runBind()).toMatchObject({ ok: false, code });
    expect(tx.requestEvent.create).not.toHaveBeenCalled();
  });
});

// ================================================================ creation, uncertain outcomes, reconciliation ==================================
describe('the Deal worker', () => {
  let event; let link; let bindings; let api; let prisma; let store;

  beforeEach(() => {
    event = { status: 'pending', lastError: null, callStartedAt: null, attempts: 0, secondsSinceCall: 120 };
    link = { id: 1, caseId: 7, bitrixDealId: null, profile: 'actual' };
    bindings = [];
    api = {
      createDeal: jest.fn(async () => ({ dealId: '9001' })),
      findDealsByReference: jest.fn(async () => ({ status: 'none', dealIds: [] })),
      getDeal: jest.fn(async () => ({ status: 'ok', deal: dealOf() })),
    };
    const tx = { bitrixDealLink: { update: jest.fn(async ({ data }) => { Object.assign(link, data); }) }, auditLog: { create: jest.fn(async () => undefined) } };
    prisma = {
      $transaction: jest.fn(async (cb) => cb(tx)),
      case: { findUnique: jest.fn(async () => ({ ...caseOf(), bitrixDealLink: { ...link } })) },
      requestEvent: { findMany: jest.fn(async () => bindings) },
    };
    store = {
      MANUAL_REVIEW_PREFIX: outboxStore.MANUAL_REVIEW_PREFIX,
      recoverExpiredLeases: jest.fn(async () => undefined),
      findCandidateIds: jest.fn(async (_db, status) => (status === event.status && !String(event.lastError || '').startsWith('manual_review') ? [1] : [])),
      claim: jest.fn(async (_db, { fromStatus, workerId }) => {
        event.attempts += 1;
        event.status = 'processing';
        return { id: 1, fromStatus, workerId, attempts: event.attempts, caseId: 7, externalCallStartedAt: event.callStartedAt, secondsSinceCall: event.callStartedAt == null ? null : event.secondsSinceCall, payload: { caseId: 7, profile: 'actual' } };
      }),
      markExternalCallStarted: jest.fn(async () => { event.callStartedAt = 1; return true; }),
      writeResult: jest.fn(async (_db, _claim, { status, lastError }) => { Object.assign(event, { status, lastError }); return 1; }),
      writeRetry: jest.fn(async (_db, _claim, { lastError }) => { Object.assign(event, { status: 'pending', lastError, callStartedAt: null }); return 1; }),
    };
  });
  const pass = () => runDealWorker({ prisma, store, api, env: ENV, log: { warn: jest.fn(), error: jest.fn(), log: jest.fn() }, workerId: 'w', reportFailures: async () => 0, gateway: createDispatcher() });
  const timeoutOnCreate = () => api.createDeal.mockRejectedValue(new Error('socket hang up'));

  test('creates only after the lookup answers "none", with the patient name exactly as stored and no run tag', async () => {
    await pass();
    expect(api.findDealsByReference).toHaveBeenCalledWith(REF, { env: ENV, profile: ACTUAL_PROFILE, anyCategory: true });
    const fields = api.createDeal.mock.calls[0][0];
    expect(fields[ACTUAL_FIELD.PATIENT_NAME]).toBe(NAME);
    expect(fields).not.toHaveProperty('ORIGINATOR_ID');
    expect(fields).not.toHaveProperty('ORIGIN_ID');
    expect(link.bitrixDealId).toBe('9001');
  });

  test('a bound request sends its signed tag and still the exact patient name', async () => {
    bindings = [bindingEvent()];
    await pass();
    const fields = api.createDeal.mock.calls[0][0];
    expect(fields).toMatchObject({ ORIGINATOR_ID: RUN_ORIGINATOR, ORIGIN_ID: (await boundRun()).tag, [ACTUAL_FIELD.PATIENT_NAME]: NAME, TITLE: REF });
  });

  test('a binding that cannot be verified sends nothing at all', async () => {
    bindings = [{ ...bindingEvent(), detail: { v: 1, runId: 'RUN-20261207-001', sig: '0'.repeat(64) } }];
    await pass();
    expect(api.findDealsByReference).not.toHaveBeenCalled();
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(event).toMatchObject({ status: 'failed', lastError: 'run_binding:run_binding_invalid', callStartedAt: null });
  });

  test.each(['single', 'multiple'])('a reference that already has a Deal (%s) creates nothing', async (status) => {
    api.findDealsByReference.mockResolvedValue({ status, dealIds: ['55'] });
    await pass();
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(event).toMatchObject({ status: 'failed', lastError: 'precheck:reference_exists', callStartedAt: null });
    expect(classifyFailure(event.lastError).code).toBe('precheck:reference_exists');
  });

  test.each([
    ['an uncertain answer', async () => ({ status: 'uncertain', dealIds: [], reason: 'timeout' })],
    ['an unknown answer', async () => ({ dealIds: [] })],
    ['a lookup that throws', async () => { throw new Error('down'); }],
  ])('%s before creating: nothing is sent, the event stays pending without call evidence, then gives up', async (_name, answer) => {
    api.findDealsByReference.mockImplementation(answer);
    await pass();
    expect(event).toMatchObject({ status: 'pending', lastError: 'retry:precheck:lookup_not_conclusive', callStartedAt: null });
    event.attempts = MAX_DELIVERY_ATTEMPTS - 1;
    await pass();
    expect(event).toMatchObject({ status: 'failed', lastError: 'precheck:lookup_not_conclusive' });
    expect(api.createDeal).not.toHaveBeenCalled();
  });

  test('a lookup our own gateway refused never counts toward giving up', async () => {
    api.findDealsByReference.mockResolvedValue({ status: 'uncertain', dealIds: [], reason: 'gate_closed' });
    event.attempts = MAX_DELIVERY_ATTEMPTS + 3;
    await pass();
    expect(event.status).toBe('pending');
  });

  describe('after an uncertain creation', () => {
    beforeEach(async () => {
      timeoutOnCreate();
      await pass();
      expect(event).toMatchObject({ status: 'ambiguous', callStartedAt: 1 });
      api.findDealsByReference.mockResolvedValue({ status: 'single', dealIds: ['9001'], stageId: 'NEW' });
    });

    test('a matching Deal is adopted; crm.deal.add is not repeated', async () => {
      await pass();
      expect(link.bitrixDealId).toBe('9001');
      expect(event.status).toBe('completed');
      expect(api.createDeal).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['another patient', { [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }, 'patient_name_mismatch'],
      ['no patient name', { [ACTUAL_FIELD.PATIENT_NAME]: undefined }, 'patient_name_mismatch'],
      ['another contact number', { [ACTUAL_FIELD.CONTACT_NUMBER]: '+10000000000' }, 'contact_number_mismatch'],
    ])('a Deal with %s is not adopted: manual review', async (_name, over, code) => {
      api.getDeal.mockResolvedValue({ status: 'ok', deal: dealOf(over) });
      await pass();
      expect(link.bitrixDealId).toBeNull();
      expect(event).toMatchObject({ status: 'ambiguous', lastError: `manual_review_required:identity:${code}` });
      await pass();
      expect(api.createDeal).toHaveBeenCalledTimes(1);
    });

    test('an unreadable Deal is waited for, then goes to a person', async () => {
      api.getDeal.mockResolvedValue({ status: 'uncertain', reason: 'timeout' });
      await pass();
      expect(event).toMatchObject({ status: 'ambiguous', lastError: 'reconciling:deal_unreadable' });
      event.secondsSinceCall = RECONCILIATION_WINDOW_SECONDS;
      await pass();
      expect(event.lastError).toBe('manual_review_required:deal_unreadable_after_waiting_period');
      expect(link.bitrixDealId).toBeNull();
    });

    test('several matching Deals are ambiguous: none is adopted', async () => {
      api.findDealsByReference.mockResolvedValue({ status: 'multiple', dealIds: ['9001', '9002'] });
      await pass();
      expect(event.lastError).toBe('manual_review_required:multiple_matching_deals');
      expect(link.bitrixDealId).toBeNull();
    });
  });
});

// ================================================================ manual recovery ===============================================================
describe('manual recovery', () => {
  let row; let link; let record; let locked; let api; let prisma; let tx; let created;

  beforeEach(() => {
    row = { id: 1, status: 'ambiguous', case_id: 7, event_type: 'bitrix.deal.create', last_error: 'manual_review_required:no_match_after_waiting_period', external_call_started_at: new Date(), locked_by: null, idempotency_key: 'bitrix.deal.create:case:7' };
    link = { caseId: 7, bitrixDealId: null, profile: 'actual' };
    record = caseOf();
    locked = null;
    created = [];
    tx = {
      $queryRaw: jest.fn(async () => [row]),
      $executeRaw: jest.fn(async () => 1),
      case: { findUnique: jest.fn(async () => ({ ...(locked || record), bitrixDealLink: link })) },
      integrationOutbox: { create: jest.fn(async ({ data }) => { created.push(data); return { id: 100 }; }) },
      bitrixDealLink: { update: jest.fn(async ({ data }) => { Object.assign(link, data); }) },
      auditLog: { create: jest.fn(async () => undefined) },
    };
    prisma = {
      integrationOutbox: { findUnique: jest.fn(async () => ({ id: 1, eventType: 'bitrix.deal.create', caseId: 7, payload: { caseId: 7, profile: 'actual' } })) },
      case: { findUnique: jest.fn(async () => record) },
      requestEvent: { findMany: jest.fn(async () => []) },
      $transaction: jest.fn(async (cb) => cb(tx)),
    };
    api = {
      findDealsByReference: jest.fn(async () => ({ status: 'single', dealIds: ['9001'], stageId: 'NEW' })),
      getDeal: jest.fn(async () => ({ status: 'ok', deal: dealOf() })),
    };
  });
  const recover = (over) => recoverDealEvent({ prisma, api, env: ENV, actor: { id: 9, role: 'superadmin' }, caseId: 7, eventId: 1, reasonCode: 'checked_in_bitrix', ...over });
  const adopt = () => recover({ mode: 'adopt_deal', reasonCode: 'deal_found_in_bitrix', dealId: '9001' });
  const refusedWith = async (promise, code) => {
    await expect(promise).rejects.toMatchObject({ status: 409, code });
    expect(link.bitrixDealId).toBeNull();
    expect(created).toHaveLength(0);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  };

  test.each([
    [{ status: 'uncertain', dealIds: [], reason: 'timeout' }],
    [{ status: 'uncertain', dealIds: [], reason: 'truncated' }],
    [{ status: 'uncertain', dealIds: [], reason: 'filter_not_honoured' }],
    [{ dealIds: [] }],
  ])('confirm_no_deal fails closed on %j', async (answer) => {
    api.findDealsByReference.mockResolvedValue(answer);
    await refusedWith(recover({ mode: 'confirm_no_deal' }), 'lookup_not_conclusive');
  });

  test('confirm_no_deal writes one replacement only on a clean "none"', async () => {
    api.findDealsByReference.mockResolvedValue({ status: 'none', dealIds: [] });
    expect(await recover({ mode: 'confirm_no_deal' })).toMatchObject({ status: 'pending', newEventId: 100 });
    expect(created).toHaveLength(1);
  });

  test('adopt_deal links a verified Deal', async () => {
    expect(await adopt()).toMatchObject({ status: 'completed', bitrixDealId: '9001' });
    expect(link.bitrixDealId).toBe('9001');
  });

  test.each([
    ['another patient', () => api.getDeal.mockResolvedValue({ status: 'ok', deal: dealOf({ [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }) })],
    ['no contact number', () => api.getDeal.mockResolvedValue({ status: 'ok', deal: dealOf({ [ACTUAL_FIELD.CONTACT_NUMBER]: undefined }) })],
    ['an unreadable Deal', () => api.getDeal.mockResolvedValue({ status: 'uncertain' })],
    ['a read that throws', () => api.getDeal.mockRejectedValue(new Error('down'))],
    ['a bound request and an untagged Deal', () => prisma.requestEvent.findMany.mockResolvedValue([bindingEvent()])],
  ])('adopt_deal refuses %s', async (_name, arrange) => {
    arrange();
    await refusedWith(adopt(), 'deal_identity_not_verified');
  });

  test('adopt_deal refuses when the record changed between verification and the lock', async () => {
    locked = caseOf({}, { patientName: 'Priya Nair' });
    await refusedWith(adopt(), 'event_changed');
  });

  describe('an event that was not sent because the reference already had a Deal', () => {
    beforeEach(() => { Object.assign(row, { status: 'failed', last_error: 'precheck:reference_exists', external_call_started_at: null }); });

    test('may adopt that Deal once verified', async () => {
      expect(await adopt()).toMatchObject({ status: 'completed', bitrixDealId: '9001' });
    });

    test('may not adopt a Deal of another patient', async () => {
      api.getDeal.mockResolvedValue({ status: 'ok', deal: dealOf({ [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }) });
      await refusedWith(adopt(), 'deal_identity_not_verified');
    });

    test('any other failed event still cannot be resolved by adopting', async () => {
      row.last_error = 'precheck:lookup_not_conclusive';
      await refusedWith(adopt(), 'reconciliation_required');
    });
  });
});

// ================================================================ document attachment ===========================================================
describe('attaching a Private Charter document', () => {
  let share; let event; let ctx; let api; let bindings;

  beforeEach(() => {
    bindings = [];
    const document = { id: 31, serviceRequestId: 3, uploadedByUserId: 12, originalName: 'report.pdf', storageKey: 'r.pdf', sizeBytes: 4, sha256: 'a'.repeat(64), scanStatus: 'clean', reviewStatus: 'approved' };
    share = {
      id: 1, dealLinkId: 5, requestDocumentId: 31, requestDocument: document, sourceCaseDocumentId: null, sha256: document.sha256, detectedType: 'pdf', shareToken: 'HC-D31G1-aaaaaaaa',
      status: 'authorized', tryCount: 1, attempts: 0, bitrixFileId: null, fileIdsBefore: null, authorizedAt: new Date(),
      dealLink: { id: 5, caseId: 7, bitrixDealId: '9001', categoryId: '0', profile: 'actual', case: caseOf() },
    };
    event = null;
    const files = ['11'];
    api = {
      getDeal: jest.fn(async () => ({ status: 'ok', deal: dealOf() })),
      getDealFiles: jest.fn(async () => ({ status: 'ok', ids: [...files] })),
      updateDealFiles: jest.fn(async () => { files.push('77'); return { ok: true }; }),
    };
    const tx = {
      bitrixDealDocument: { update: jest.fn(async ({ data }) => { Object.assign(share, data); }), findUnique: jest.fn(async () => ({ status: share.status })) },
      integrationOutbox: { create: jest.fn(async () => undefined) },
      auditLog: { create: jest.fn(async () => undefined) },
    };
    ctx = {
      env: ENV, api, log: { warn: jest.fn(), error: jest.fn(), log: jest.fn() }, notify: jest.fn(async () => true), workerId: 'w', now: () => Date.now(),
      readFile: jest.fn(async () => Buffer.from('%PDF')),
      prisma: {
        $transaction: jest.fn(async (cb) => cb(tx)),
        bitrixDealDocument: { findUnique: jest.fn(async () => share), update: tx.bitrixDealDocument.update },
        requestEvent: { findMany: jest.fn(async () => bindings) },
      },
      store: {
        ...documentStore,
        loadEvent: jest.fn(async () => ({ eventType: documentStore.ATTACH_EVENT, payload: { shareId: 1, tryNumber: 1 } })),
        writeResult: jest.fn(async (_db, _claim, result) => { event = result; return 1; }),
        markExternalCallStarted: jest.fn(async () => true), acquireFileLease: jest.fn(async () => true), releaseFileLease: jest.fn(async () => undefined),
      },
    };
  });
  const attach = (claim = {}) => documentWorker.processClaim(ctx, { id: 1, fromStatus: 'pending', attempts: 1, externalCallStartedAt: null, secondsSinceCall: null, ...claim });
  const nothingSent = () => {
    expect(ctx.readFile).not.toHaveBeenCalled();
    expect(api.getDealFiles).not.toHaveBeenCalled();
    expect(api.updateDealFiles).not.toHaveBeenCalled();
  };

  test('a matching Deal receives the file', async () => {
    await attach();
    expect(api.updateDealFiles).toHaveBeenCalledTimes(1);
    expect(share).toMatchObject({ status: 'attached', bitrixFileId: '77' });
  });

  test.each([
    ['another patient', { [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }, 'patient_name_mismatch'],
    ['no patient name', { [ACTUAL_FIELD.PATIENT_NAME]: undefined }, 'patient_name_mismatch'],
    ['another reference', { [ACTUAL_FIELD.CASE_REFERENCE]: 'CASE-9' }, 'reference_mismatch'],
    ['another category', { CATEGORY_ID: '38' }, 'category_mismatch'],
    ['another contact number', { [ACTUAL_FIELD.CONTACT_NUMBER]: '+10000000000' }, 'contact_number_mismatch'],
    ['a test-run tag', { ORIGINATOR_ID: RUN_ORIGINATOR }, 'deal_belongs_to_test_run'],
  ])('a Deal with %s gets nothing, and the file is never read', async (_name, over, code) => {
    api.getDeal.mockResolvedValue({ status: 'ok', deal: dealOf(over) });
    await attach();
    nothingSent();
    expect(share).toMatchObject({ status: 'failed', lastError: `deal:${code}` });
  });

  test('a bound request: the untagged Deal is refused, its own tagged Deal is accepted', async () => {
    bindings = [bindingEvent()];
    await attach();
    nothingSent();
    expect(share.lastError).toBe('deal:run_binding_mismatch');
    share.status = 'authorized';
    api.getDeal.mockResolvedValue({ status: 'ok', deal: dealOf(runDealFields(await boundRun())) });
    await attach();
    expect(share.status).toBe('attached');
  });

  test('a missing Deal fails the share; an unreadable one is tried again later; neither sends anything', async () => {
    api.getDeal.mockResolvedValue({ status: 'not_found' });
    await attach();
    expect(share).toMatchObject({ status: 'failed', lastError: 'deal_not_found' });
    share.status = 'authorized';
    api.getDeal.mockResolvedValue({ status: 'uncertain', reason: 'timeout' });
    await attach();
    expect(share).toMatchObject({ status: 'authorized', lastError: 'deal_unverified:timeout' });
    nothingSent();
  });

  test('while reconciling an uncertain upload, a mismatched Deal goes to a person and nothing is adopted', async () => {
    Object.assign(share, { status: 'ambiguous', fileIdsBefore: ['11'] });
    api.getDeal.mockResolvedValue({ status: 'ok', deal: dealOf({ [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }) });
    await attach({ fromStatus: 'ambiguous', externalCallStartedAt: new Date(), secondsSinceCall: 60 });
    nothingSent();
    expect(share).toMatchObject({ status: 'ambiguous', bitrixFileId: null });
    expect(event.lastError).toBe(`${documentStore.MANUAL_REVIEW_PREFIX}:deal:patient_name_mismatch`);
  });
});

// ================================================================ comparison-only normalisation =================================================
describe('comparison-only normalisation of names and phone numbers', () => {
  const problem = (stored, onDeal) => {
    const record = caseOf({}, stored);
    const copy = JSON.stringify(record);
    const deal = dealOf(onDeal);
    const dealCopy = JSON.stringify(deal);
    const result = privateCharterDealProblem({ profile: ACTUAL_PROFILE, caseRecord: record, dealId: '9001', deal, run: NONE });
    expect([JSON.stringify(record), JSON.stringify(deal)]).toEqual([copy, dealCopy]); // nothing stored or read is altered
    return result;
  };
  const named = (a, b) => problem({ patientName: a }, { [ACTUAL_FIELD.PATIENT_NAME]: b });
  const phoned = (a, b) => problem({ patientContact: a }, { [ACTUAL_FIELD.CONTACT_NUMBER]: b });

  test.each([
    ['composed and decomposed accents', 'Jos\u00e9 N\u00fa\u00f1ez', 'Jose\u0301 Nu\u0301n\u0303ez'],
    ['outer and repeated whitespace', 'Asha Rao', '  Asha \u00a0 Rao\t'],
  ])('names: %s match', (_name, a, b) => { expect(named(a, b)).toBeNull(); });

  test.each([
    ['letter case', 'Asha Rao', 'ASHA RAO'],
    ['a removed accent', 'Jos\u00e9 Rao', 'Jose Rao'],
    ['word order', 'Asha Rao', 'Rao Asha'],
    ['a different name', 'Asha Rao', 'Asha Roy'],
    ['a test prefix', 'Asha Rao', 'E2E-TEST Asha Rao'],
  ])('names: %s does not match', (_name, a, b) => { expect(named(a, b)).toBe('patient_name_mismatch'); });

  test.each([
    ['a leading 00', '+971501234567', '00971501234567'],
    ['formatting and a trunk zero in brackets', '+971501234567', '+971 (0)50 123-4567'],
    ['00 on the stored side', '00919812345678', '+91 98123 45678'],
    ['two identical national numbers', '0501234567', '050 123 4567'],
  ])('phones: %s matches', (_name, a, b) => { expect(phoned(a, b)).toBeNull(); });

  test.each([
    ['another number', '+971501234567', '+971501234568'],
    ['another country code', '+971501234567', '+91501234567'],
    ['a national number against an international one (no country is guessed)', '+971501234567', '0501234567'],
    ['digits without a "+" or "00"', '+919812345678', '9812345678'],
    ['no number on the Deal', '+971501234567', ''],
  ])('phones: %s does not match', (_name, a, b) => { expect(phoned(a, b)).toBe('contact_number_mismatch'); });
});

// ================================================================ creation: binding first, then read-back =======================================
describe('Deal creation: the Run ID binding and the read-back', () => {
  let event; let link; let bindings; let api; let prisma; let store; let sent; let audit;
  const secretEnv = { ...ENV, NODE_ENV: 'test', BITRIX_PRODUCTION_DATA_ENABLED: undefined };

  beforeEach(() => {
    event = { status: 'pending', lastError: null, callStartedAt: null, attempts: 0 };
    link = { id: 1, caseId: 7, bitrixDealId: null, profile: 'actual', syncStatus: 'pending' };
    bindings = []; sent = null; audit = [];
    api = {
      createDeal: jest.fn(async (fields) => { sent = fields; return { dealId: '9001' }; }),
      findDealsByReference: jest.fn(async () => ({ status: 'none', dealIds: [] })),
      getDeal: jest.fn(async () => ({ status: 'ok', deal: dealOf() })),
    };
    const tx = { bitrixDealLink: { update: jest.fn(async ({ data }) => { Object.assign(link, data); }) }, auditLog: { create: jest.fn(async ({ data }) => { audit.push(data); }) } };
    prisma = {
      $transaction: jest.fn(async (cb) => cb(tx)),
      case: { findUnique: jest.fn(async () => ({ ...caseOf(), bitrixDealLink: { ...link } })) },
      requestEvent: { findMany: jest.fn(async () => bindings) },
    };
    store = {
      MANUAL_REVIEW_PREFIX: outboxStore.MANUAL_REVIEW_PREFIX,
      recoverExpiredLeases: jest.fn(async () => undefined),
      findCandidateIds: jest.fn(async (_db, status) => (status === event.status && !String(event.lastError || '').startsWith('manual_review') ? [1] : [])),
      claim: jest.fn(async (_db, { fromStatus, workerId }) => {
        event.attempts += 1;
        event.status = 'processing';
        return { id: 1, fromStatus, workerId, attempts: event.attempts, caseId: 7, externalCallStartedAt: event.callStartedAt, secondsSinceCall: event.callStartedAt == null ? null : 120, payload: { caseId: 7, profile: 'actual' } };
      }),
      markExternalCallStarted: jest.fn(async () => { event.callStartedAt = 1; return true; }),
      writeResult: jest.fn(async (_db, _claim, { status, lastError = null }) => { Object.assign(event, { status, lastError }); return 1; }),
      writeRetry: jest.fn(async (_db, _claim, { lastError }) => { Object.assign(event, { status: 'pending', lastError, callStartedAt: null }); return 1; }),
    };
  });
  const pass = (env = ENV) => runDealWorker({ prisma, store, api, env, log: { warn: jest.fn(), error: jest.fn(), log: jest.fn() }, workerId: 'w', reportFailures: async () => 0, gateway: createDispatcher() });

  test.each([
    ['missing', () => [], secretEnv, 'run_binding_required'],
    ['missing for a designated test owner in production', () => [], { ...ENV, [identity.TEST_OWNERS_VARIABLE]: '12' }, 'run_binding_required'],
    ['invalid', () => [bindingEvent('RUN-20261207-001', { ...ENV, [identity.SECRET_VARIABLE]: 'x'.repeat(40) })], ENV, 'run_binding_invalid'],
  ])('a %s binding: no Bitrix call of any kind', async (_name, rows, env, code) => {
    bindings = rows();
    await pass(env);
    expect(api.findDealsByReference).not.toHaveBeenCalled();
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(api.getDeal).not.toHaveBeenCalled();
    expect(event).toMatchObject({ status: 'failed', lastError: `run_binding:${code}`, callStartedAt: null });
  });

  test('a valid binding outside production creates, reads back the signed tag and completes', async () => {
    bindings = [bindingEvent('RUN-20261207-001', secretEnv)];
    api.getDeal.mockImplementation(async () => ({ status: 'ok', deal: { ...sent, ID: '9001' } }));
    await pass(secretEnv);
    expect(sent.ORIGINATOR_ID).toBe(RUN_ORIGINATOR);
    expect(event.status).toBe('completed');
    expect(link).toMatchObject({ bitrixDealId: '9001', syncStatus: 'synced' });
  });

  test('read-back success: one create, one read, linked and completed', async () => {
    await pass();
    expect(api.createDeal).toHaveBeenCalledTimes(1);
    expect(api.getDeal).toHaveBeenCalledTimes(1);
    expect(api.getDeal.mock.calls[0][0]).toBe('9001');
    expect(event.status).toBe('completed');
  });

  test.each([
    ['another Deal ID', { ID: '9002' }, 'deal_id_mismatch'],
    ['another category', { CATEGORY_ID: '38' }, 'category_mismatch'],
    ['another Case reference', { [ACTUAL_FIELD.CASE_REFERENCE]: 'CASE-1' }, 'reference_mismatch'],
    ['another patient', { [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }, 'patient_name_mismatch'],
    ['another phone', { [ACTUAL_FIELD.CONTACT_NUMBER]: '+919999999999' }, 'contact_number_mismatch'],
    ['another service', { [FIELD.REQUIRED_SERVICE]: ['2846'] }, 'travel_type_mismatch'],
    ['no Case reference field', { [ACTUAL_FIELD.CASE_REFERENCE]: undefined }, 'reference_mismatch'],
    ['no patient name field', { [ACTUAL_FIELD.PATIENT_NAME]: undefined }, 'patient_name_mismatch'],
    ['no phone field', { [ACTUAL_FIELD.CONTACT_NUMBER]: undefined }, 'contact_number_mismatch'],
  ])('read-back with %s: the Deal ID is kept for manual review and nothing is created again', async (_name, over, code) => {
    api.getDeal.mockResolvedValue({ status: 'ok', deal: dealOf(over) });
    await pass();
    expect(event).toMatchObject({ status: 'ambiguous', lastError: expect.stringMatching(/^manual_review_required:readback:/) });
    if (code !== 'travel_type_mismatch') expect(event.lastError).toBe(`manual_review_required:readback:${code}`);
    expect(link).toMatchObject({ bitrixDealId: '9001', syncStatus: 'error' });
    expect(audit.map((a) => a.reasonCode)).toContain('deal_created_unverified');
    await pass(); await pass();
    expect(api.createDeal).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['times out', () => api.getDeal.mockResolvedValue({ status: 'uncertain', reason: 'timeout' })],
    ['throws', () => api.getDeal.mockRejectedValue(new Error('socket hang up'))],
    ['reports no such Deal', () => api.getDeal.mockResolvedValue({ status: 'not_found' }), 'deal_not_found'],
  ])('a read-back that %s: the Deal ID is kept for manual review and nothing is created again', async (_name, arrange, code = 'deal_unreadable') => {
    arrange();
    await pass(); await pass(); await pass();
    expect(event).toMatchObject({ status: 'ambiguous', lastError: `manual_review_required:readback:${code}` });
    expect(link.bitrixDealId).toBe('9001');
    expect(api.createDeal).toHaveBeenCalledTimes(1);
  });

  test('an uncertain create is never repeated, even when later lookups find nothing', async () => {
    api.createDeal.mockRejectedValue(new Error('socket hang up'));
    await pass(); await pass(); await pass();
    expect(api.createDeal).toHaveBeenCalledTimes(1);
    expect(api.getDeal).not.toHaveBeenCalled();
    expect(event.status).toBe('ambiguous');
  });
});

// ================================================================ a Deal moved to another category ==============================================
describe('the reference lookup spans every category for Private Charter', () => {
  const api = require('../../src/modules/bitrix/bitrix-deal.api');
  const env = { BITRIX_SYNC_ENABLED: 'true', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', BITRIX24_WEBHOOK_URL: 'https://fake-bitrix.invalid/rest/1/FAKE_TOKEN/' };
  const moved = { ID: '555', CATEGORY_ID: '12', STAGE_ID: 'C12:NEW', [ACTUAL_FIELD.CASE_REFERENCE]: REF };
  const lookup = async (body, options = { anyCategory: true }) => {
    const fetchImpl = jest.fn(async () => ({ status: 200, ok: true, text: async () => JSON.stringify(body) }));
    const result = await api.findDealsByReference(REF, { env, fetchImpl, profile: ACTUAL_PROFILE, gateway: createDispatcher(), ...options });
    return { result, filter: JSON.parse(fetchImpl.mock.calls[0][1].body).filter };
  };

  test('a Deal in another category is found, and the request has no category filter', async () => {
    const { result, filter } = await lookup({ result: [moved], total: 1 });
    expect(result).toMatchObject({ status: 'single', dealIds: ['555'] });
    expect(filter).toEqual({ [`=${ACTUAL_FIELD.CASE_REFERENCE}`]: REF });
  });

  test('an answer reporting more matches than it returned is never "none"', async () => {
    expect((await lookup({ result: [], total: 3 })).result).toMatchObject({ status: 'uncertain', reason: 'truncated' });
  });

  test('without anyCategory (Commercial) the category is still filtered and checked', async () => {
    const { result, filter } = await lookup({ result: [moved], total: 1 }, {});
    expect(filter).toHaveProperty('CATEGORY_ID', 0);
    expect(result.status).toBe('uncertain');
  });

  test.each([
    ['a Deal in another category', { status: 'single', dealIds: ['555'] }],
    ['an incomplete answer', { status: 'uncertain', dealIds: [], reason: 'truncated' }],
    ['a failed lookup', { status: 'uncertain', dealIds: [], reason: 'timeout' }],
  ])('confirm_no_deal is refused for %s and writes nothing', async (_name, answer) => {
    const prisma = {
      integrationOutbox: { findUnique: jest.fn(async () => ({ id: 1, eventType: 'bitrix.deal.create', caseId: 7, payload: { caseId: 7, profile: 'actual' } })) },
      case: { findUnique: jest.fn(async () => caseOf()) },
      $transaction: jest.fn(),
    };
    const bitrix = { findDealsByReference: jest.fn(async () => answer), getDeal: jest.fn() };
    await expect(recoverDealEvent({ prisma, api: bitrix, env: ENV, actor: { id: 9, role: 'superadmin' }, caseId: 7, eventId: 1, mode: 'confirm_no_deal', reasonCode: 'checked_in_bitrix' })).rejects.toMatchObject({ status: 409 });
    expect(bitrix.findDealsByReference).toHaveBeenCalledWith(REF, expect.objectContaining({ anyCategory: true }));
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

// ================================================================ retired live scripts ==========================================================
describe('retired live scripts', () => {
  test('the old live Deal creation script refuses before doing anything', () => {
    const { spawnSync } = require('child_process');
    const path = require('path');
    const run = spawnSync(process.execPath, [path.join(__dirname, '../../scripts/e2e-deal-create-live.js'), '--execute'], {
      encoding: 'utf8', timeout: 30000, env: { ...process.env, BITRIX24_WEBHOOK_URL: '', DATABASE_URL: 'mysql://u:p@db.invalid:3306/none' },
    });
    expect(run.status).not.toBe(0);
    expect(`${run.stdout}${run.stderr}`).toContain('RETIRED');
  });
});
