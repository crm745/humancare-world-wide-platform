/* global describe, test, expect, jest, beforeEach */
// The three safeguards for Commercial E2E records on the shared Bitrix24 portal (modules/bitrix/commercial-e2e-identity.js): look up before creating, a server-side
// run identity, and verification before adoption or a write. The real Deal worker, Admin recovery, runner guard and Deal API client over in-memory fakes. No
// database and no network: every "Bitrix" answer comes from the stand-in below.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/modules/bitrix/bitrix.service', () => ({ createLead: jest.fn(), sendMedicalReportToBitrix: jest.fn() }));

const identity = require('../../src/modules/bitrix/commercial-e2e-identity');
const realApi = require('../../src/modules/bitrix/bitrix-deal.api');
const realStore = require('../../src/modules/bitrix/deal-outbox.store');
const { runDealWorker } = require('../../src/modules/bitrix/deal-worker.service');
const { recoverDealEvent, RecoveryError } = require('../../src/modules/bitrix/deal-recovery.service');
const { createDispatcher } = require('../../src/modules/bitrix/queue/dispatcher');
const { ACTUAL_PROFILE, ACTUAL_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');
const guard = require('../../src/common/safety/commercial-verification-target');
const { isLiveTarget } = require('../../src/common/safety/commercial-live-targets');
const kit = require('./commercial-verification-kit');

const S = 'commercialair_stretcher';
const W = 'commercialair_wheelchair';
const PC = 'privatecharter';
const VALUE = { [S]: '2848', [W]: '2850' };
const SERVICE_FIELD = 'UF_CRM_6A2FB92FE1881';
const REFERENCE_FIELD = 'UF_CRM_1795176618';
const NAME_FIELD = ACTUAL_FIELD.PATIENT_NAME;
const RUN_ID = 'RUN-20261127-001';
const RUN_NAME = `E2E-TEST ${RUN_ID}`;
const REFERENCE = 'REQ-1061';

const DEV = Object.freeze({
  BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual', BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED: 'true', BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED: 'true',
  BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/not-a-token/', BITRIX_COMMERCIAL_E2E_RUN_ID: RUN_ID,
});
const PRODUCTION = Object.freeze({
  ...DEV, BITRIX_COMMERCIAL_E2E_RUN_ID: undefined, NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_prod',
  // The Commercial activation cutoffs (commercial-activation-cutoff.js), set well before every fixture's createdAt below so these E2E-identity safeguard
  // tests (not about the cutoff itself) are unaffected by them. The cutoffs' own rules are covered in commercial-deal-worker.test.js and commercial-activation-cutoff.test.js.
  BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM: '2020-01-01T00:00:00.000Z',
  BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM: '2020-01-01T00:00:00.000Z',
});

const dealFor = (key, over = {}) => ({ ID: '9001', CATEGORY_ID: '0', STAGE_ID: 'NEW', [REFERENCE_FIELD]: REFERENCE, [SERVICE_FIELD]: [VALUE[key]], [NAME_FIELD]: RUN_NAME, ...over });

// ---- one request, its Case, link and Deal creation event ---------------------------------------------------------------------------------------
let request; let link; let event; let others; let bitrix; let sent; let log; let prisma; let store;

function setUp(key = S, { patientName = RUN_NAME, status = 'pending' } = {}) {
  request = {
    id: 61, userId: 12, serviceKey: key, referenceNumber: REFERENCE, status: 'submitted', reviewStatus: null, patientName, patientContact: '+919812345678',
    preferredDate: new Date('2030-03-05T00:00:00Z'), bitrixLeadId: null, createdAt: new Date('2029-01-01'),
    ...(key === PC && { reviewStatus: 'approved', patientAge: 54, patientGender: 'female', travelType: 'patient_transfer', origin: 'Mumbai', destination: 'Delhi', criticalLevel: 'icu', oxygenRequired: false, country: 'India', equipOxygen: false }),
  };
  link = { caseId: 7, bitrixDealId: null, profile: 'actual', syncStatus: 'pending' };
  event = { id: 1, status, attempts: 0, lastError: null, callStartedAt: status === 'ambiguous' ? 1 : null, secondsSinceCall: 10 };
  others = [];
  // What the portal answers. `list`: the Deals found for the reference. `deal`: what crm.deal.get returns. `fail[method]`: 'timeout' | 'error'.
  bitrix = { list: [], deal: dealFor(key), fail: {} };
  sent = [];
  log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  const kase = () => ({ id: 7, referenceNumber: REFERENCE, serviceRequestId: 61, status: 'submitted', serviceRequest: request, bitrixDealLink: link });
  const tx = { bitrixDealLink: { update: jest.fn(async ({ data }) => { Object.assign(link, data); }) }, auditLog: { create: jest.fn(async () => undefined) } };
  prisma = {
    $transaction: jest.fn(async (cb) => cb(tx)),
    requestEvent: { findMany: jest.fn(async () => []) },
    case: { findUnique: jest.fn(async () => kase()) },
    serviceRequest: { count: jest.fn(async ({ where }) => [request, ...others].filter((r) => r.patientName === where.patientName).length) },
  };
  store = {
    MANUAL_REVIEW_PREFIX: realStore.MANUAL_REVIEW_PREFIX,
    recoverExpiredLeases: jest.fn(async () => undefined),
    findCandidateIds: jest.fn(async (_db, fromStatus, _limit, _scope, _profile, serviceKey) => (
      serviceKey === request.serviceKey && event.status === fromStatus && !String(event.lastError || '').startsWith(realStore.MANUAL_REVIEW_PREFIX) ? [1] : [])),
    claim: jest.fn(async (_db, { id, fromStatus, workerId }) => {
      if (event.status !== fromStatus) return null;
      event.status = 'processing'; event.attempts += 1;
      return { id, fromStatus, workerId, attempts: event.attempts, caseId: 7, externalCallStartedAt: event.callStartedAt, secondsSinceCall: event.callStartedAt ? event.secondsSinceCall : null, payload: { caseId: 7, profile: 'actual' } };
    }),
    markExternalCallStarted: jest.fn(async () => { event.callStartedAt = 1; return true; }),
    writeResult: jest.fn(async (_db, _claim, { status: next, lastError = null }) => { Object.assign(event, { status: next, lastError }); return 1; }),
    writeRetry: jest.fn(async (_db, _claim, { lastError }) => { Object.assign(event, { status: 'pending', lastError, callStartedAt: null }); return 1; }),
  };
}

// The stand-in network behind the REAL Deal API client.
async function fetchImpl(url, options) {
  const method = url.split('/').pop().replace('.json', '');
  sent.push(method);
  if (bitrix.fail[method] === 'timeout') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  if (bitrix.fail[method] === 'error') return { status: 500, ok: false, text: async () => 'portal error' };
  const body = JSON.parse(options.body);
  const result = method === 'crm.deal.add' ? 9001 : method === 'crm.deal.get' ? bitrix.deal : bitrix.list;
  if (method === 'crm.deal.add') bitrix.added = body.fields;
  return { status: 200, ok: true, text: async () => JSON.stringify({ result, ...(method === 'crm.deal.list' && { total: result.length }) }) }; // a list says its total, as Bitrix24 does
}
const api = Object.fromEntries(['createDeal', 'findDealsByReference', 'getDeal'].map((name) => [name, (...args) => realApi[name](...args.slice(0, -1), { ...args[args.length - 1], fetchImpl })]));
const run = (env = DEV) => runDealWorker({ prisma, store, api, env, log, workerId: 'w', reportFailures: async () => 0, gateway: createDispatcher() });
const listed = (...ids) => ids.map((id) => ({ ID: id, CATEGORY_ID: '0', STAGE_ID: 'NEW', [REFERENCE_FIELD]: REFERENCE }));
const created = () => sent.filter((m) => m === 'crm.deal.add').length;
const notSent = () => { expect(created()).toBe(0); expect(store.markExternalCallStarted).not.toHaveBeenCalled(); expect(link.bitrixDealId).toBeNull(); };
const warned = (code) => log.warn.mock.calls.some((c) => String(c[0]).includes(code));

// ---- safeguard 1: look up before creating --------------------------------------------------------------------------------------------------------
describe.each([[S], [W]])('%s: before creating', (key) => {
  beforeEach(() => setUp(key));

  test('no existing reference: the one controlled creation proceeds, after a Category 0 lookup of the exact reference', async () => {
    await run();
    expect(sent).toEqual(['crm.deal.list', 'crm.deal.add']);
    expect(bitrix.added).toMatchObject({ CATEGORY_ID: 0, [REFERENCE_FIELD]: REFERENCE, [SERVICE_FIELD]: [Number(VALUE[key])], [NAME_FIELD]: RUN_NAME });
    expect(event.status).toBe('completed');
    expect(link.bitrixDealId).toBe('9001');
  });

  test.each([
    ['an existing matching reference', () => { bitrix.list = listed('55'); }, 'e2e_precheck:reference_exists'],
    ['several matching references', () => { bitrix.list = listed('55', '56'); }, 'e2e_precheck:reference_exists'],
    ['a lookup timeout', () => { bitrix.fail['crm.deal.list'] = 'timeout'; }, 'e2e_precheck:lookup_not_conclusive'],
    ['a lookup error', () => { bitrix.fail['crm.deal.list'] = 'error'; }, 'e2e_precheck:lookup_not_conclusive'],
    ['an answer the filter did not honour', () => { bitrix.list = [{ ID: '55', CATEGORY_ID: '0', [REFERENCE_FIELD]: 'REQ-1' }]; }, 'e2e_precheck:lookup_not_conclusive'],
  ])('%s: creation refused, with no call evidence', async (_name, arrange, reason) => {
    arrange();
    await run();
    notSent();
    expect(event).toMatchObject({ status: 'failed', lastError: reason, callStartedAt: null });
    await run(); // nothing recovers by creating another
    expect(created()).toBe(0);
  });

  test('a lookup that throws proves nothing: creation refused', async () => {
    await runDealWorker({
      prisma, store, env: DEV, log, workerId: 'w', reportFailures: async () => 0, gateway: createDispatcher(),
      api: { ...api, findDealsByReference: async () => { throw new Error('boom'); } },
    });
    notSent();
    expect(event.lastError).toBe('e2e_precheck:lookup_not_conclusive');
  });

  test('a repeated invocation creates no second Deal', async () => {
    await run();
    await run();
    expect(created()).toBe(1);
  });
});

// ---- safeguard 2: the server-side run identity ---------------------------------------------------------------------------------------------------
describe('the run identity', () => {
  beforeEach(() => setUp(S));

  test.each([
    ['no run id is configured', { BITRIX_COMMERCIAL_E2E_RUN_ID: undefined }, RUN_NAME, 'e2e_run_id_missing'],
    ['the run id is malformed', { BITRIX_COMMERCIAL_E2E_RUN_ID: 'Asha Rao' }, 'E2E-TEST Asha Rao', 'e2e_run_id_invalid'],
    ['the stored name carries another run', {}, 'E2E-TEST RUN-20261127-999', 'e2e_patient_name_mismatch'],
    ['the stored name only starts with this run', {}, `${RUN_NAME} extra`, 'e2e_patient_name_mismatch'],
    ['the stored name is just the marker', {}, 'E2E-TEST Asha Rao', 'e2e_patient_name_mismatch'],
  ])('%s: nothing is looked up or sent', async (_name, over, patientName, code) => {
    request.patientName = patientName;
    await run({ ...DEV, ...over });
    expect(sent).toEqual([]);
    notSent();
    expect(warned(code)).toBe(true);
  });

  test('a run id carried by a second request is refused', async () => {
    others.push({ id: 62, patientName: RUN_NAME });
    await run();
    expect(sent).toEqual([]);
    expect(warned('e2e_run_id_not_unique')).toBe(true);
  });

  test('which records are guarded: every Commercial record outside configured production, only marked ones inside it, never another service', () => {
    const real = { serviceKey: S, patientName: 'Asha Rao' };
    expect(identity.isGuardedRecord(real, DEV)).toBe(true);
    expect(identity.isGuardedRecord(real, { ...DEV, NODE_ENV: 'production' })).toBe(true); // NODE_ENV alone is not configured production
    expect(identity.isGuardedRecord(real, PRODUCTION)).toBe(false);
    expect(identity.isGuardedRecord({ ...real, patientName: RUN_NAME }, PRODUCTION)).toBe(true);
    expect(identity.e2eRecordProblem({ ...real, patientName: RUN_NAME }, PRODUCTION)).toBe('e2e_run_id_missing');
    for (const serviceKey of [PC, 'commercialair', 'ground', null]) expect(identity.isGuardedRecord({ serviceKey, patientName: RUN_NAME }, DEV)).toBe(false);
  });
});

// ---- safeguard 3: verify before adoption ---------------------------------------------------------------------------------------------------------
const MISMATCHES = [
  ['a wrong patient name', { [NAME_FIELD]: 'E2E-TEST RUN-20261127-999' }, 'e2e_deal_patient_name_mismatch'],
  ['a real patient name', { [NAME_FIELD]: 'Asha Rao' }, 'e2e_deal_patient_name_mismatch'],
  ['a missing patient name', { [NAME_FIELD]: undefined }, 'e2e_deal_patient_name_mismatch'],
  ['an empty patient name', { [NAME_FIELD]: '' }, 'e2e_deal_patient_name_mismatch'],
  ['a wrong Deal ID', { ID: '9002' }, 'e2e_deal_id_mismatch'],
  ['a wrong Category', { CATEGORY_ID: '38' }, 'e2e_category_mismatch'],
  ['a missing Category', { CATEGORY_ID: undefined }, 'e2e_category_mismatch'],
  ['a wrong request reference', { [REFERENCE_FIELD]: 'REQ-9999' }, 'e2e_reference_mismatch'],
  ['a wrong Required Service', { [SERVICE_FIELD]: ['2844'] }, 'e2e_required_service_mismatch'],
  ['a missing Required Service', { [SERVICE_FIELD]: [] }, 'e2e_required_service_mismatch'],
  ['two Required Service values', { [SERVICE_FIELD]: ['2848', '2850'] }, 'e2e_required_service_mismatch'],
];

describe.each([[S], [W]])('%s: reconciliation of an ambiguous creation', (key) => {
  beforeEach(() => { setUp(key, { status: 'ambiguous' }); bitrix.list = listed('9001'); });

  test('this run\'s own Deal is adopted after being read back; nothing is created', async () => {
    await run();
    expect(sent).toEqual(['crm.deal.list', 'crm.deal.get']);
    expect(event.status).toBe('completed');
    expect(link.bitrixDealId).toBe('9001');
  });

  test.each(MISMATCHES.filter(([name]) => name !== 'two Required Service values'))('a matching reference with %s is not adopted', async (_name, over, code) => {
    bitrix.deal = dealFor(key, over);
    await run();
    expect(created()).toBe(0);
    expect(link.bitrixDealId).toBeNull();
    expect(event).toMatchObject({ status: 'ambiguous', lastError: `${realStore.MANUAL_REVIEW_PREFIX}:${code}` });
  });

  test('the other travel type\'s Deal is not adopted', async () => {
    bitrix.deal = dealFor(key === S ? W : S);
    await run();
    expect(link.bitrixDealId).toBeNull();
    expect(event.lastError).toBe(`${realStore.MANUAL_REVIEW_PREFIX}:e2e_required_service_mismatch`);
  });

  test('a Deal that cannot be read is not adopted and nothing is created: it is looked at again, then goes to a person', async () => {
    bitrix.fail['crm.deal.get'] = 'timeout';
    await run();
    expect(event).toMatchObject({ status: 'ambiguous', lastError: 'reconciling:e2e_deal_unreadable' });
    event.secondsSinceCall = 25 * 60 * 60;
    await run();
    expect(event.lastError).toBe(`${realStore.MANUAL_REVIEW_PREFIX}:e2e_deal_unreadable_after_waiting_period`);
    expect(created()).toBe(0);
    expect(link.bitrixDealId).toBeNull();
  });

  test('without the run identity the Deal is neither read nor adopted, and the event is left as it was claimed', async () => {
    await run({ ...DEV, BITRIX_COMMERCIAL_E2E_RUN_ID: undefined });
    expect(sent).toEqual(['crm.deal.list']);
    expect(link.bitrixDealId).toBeNull();
    expect(store.writeResult).not.toHaveBeenCalled();
  });
});

test('the identity check itself: both travel types pass on their own Deal and fail on every mismatch', () => {
  for (const key of [S, W]) {
    const check = (over) => identity.e2eDealProblem({ request: { serviceKey: key, patientName: RUN_NAME }, reference: REFERENCE, dealId: '9001', deal: dealFor(key, over), env: DEV });
    expect(check({})).toBeNull();
    for (const [, over, code] of MISMATCHES) expect(check(over)).toBe(code);
    expect(identity.e2eDealProblem({ request: { serviceKey: key, patientName: RUN_NAME }, reference: undefined, dealId: '9001', deal: {}, env: DEV })).toBe('e2e_identity_incomplete');
  }
});

// ---- Admin recovery (adopt_deal) -----------------------------------------------------------------------------------------------------------------
let tx; let recoveryPrisma;
function setUpAdoption(key, patientName = RUN_NAME) {
  const stored = { id: 1, status: 'ambiguous', case_id: 7, last_error: `${realStore.MANUAL_REVIEW_PREFIX}:no_match_after_waiting_period`, external_call_started_at: new Date(), locked_by: null };
    setUp(key, { patientName, status: 'ambiguous' });
    bitrix.list = listed('9001');
    tx = {
      $queryRaw: jest.fn(async () => [{ ...stored, event_type: 'bitrix.deal.create' }]), $executeRaw: jest.fn(async () => 1),
      case: { findUnique: jest.fn(async () => ({ id: 7, referenceNumber: REFERENCE, serviceRequestId: 61, status: 'submitted', serviceRequest: request, bitrixDealLink: link })) },
      bitrixDealLink: { update: jest.fn(async ({ data }) => { Object.assign(link, data); }) }, auditLog: { create: jest.fn(async () => undefined) },
    };
    recoveryPrisma = {
      integrationOutbox: { findUnique: jest.fn(async () => ({ id: 1, eventType: 'bitrix.deal.create', caseId: 7, payload: { caseId: 7, profile: 'actual' } })) },
      case: { findUnique: jest.fn(async () => ({ referenceNumber: REFERENCE, serviceRequestId: request.id, serviceRequest: { id: request.id, userId: request.userId, serviceKey: request.serviceKey, patientName: request.patientName } })) },
      serviceRequest: prisma.serviceRequest,
      $transaction: jest.fn(async (cb) => cb(tx)),
    };
}
const adopt = (env = DEV) => recoverDealEvent({ prisma: recoveryPrisma, api, env, actor: { id: 9, role: 'superadmin' }, caseId: 7, eventId: 1, mode: 'adopt_deal', reasonCode: 'deal_found_in_bitrix', dealId: '9001' });
const refusal = (promise) => promise.then(() => null, (err) => (err instanceof RecoveryError ? `${err.status}:${err.code}` : err));

describe.each([[S], [W]])('%s: Admin adoption', (key) => {
  beforeEach(() => setUpAdoption(key));

  test('this run\'s own Deal is linked', async () => {
    expect(await adopt()).toMatchObject({ status: 'completed', bitrixDealId: '9001' });
    expect(link.bitrixDealId).toBe('9001');
  });

  test.each([
    ['a wrong patient name', () => { bitrix.deal = dealFor(key, { [NAME_FIELD]: 'Asha Rao' }); }],
    ['a missing patient name', () => { bitrix.deal = dealFor(key, { [NAME_FIELD]: undefined }); }],
    ['the other travel type\'s Deal', () => { bitrix.deal = dealFor(key === S ? W : S); }],
    ['an unreadable Deal', () => { bitrix.fail['crm.deal.get'] = 'error'; }],
    ['several Deals with the reference', () => { bitrix.list = listed('9001', '9002'); }],
  ])('%s: refused, nothing written', async (_name, arrange) => {
    arrange();
    expect(await refusal(adopt())).toBe('409:e2e_identity_not_verified');
    expect(recoveryPrisma.$transaction).not.toHaveBeenCalled();
    expect(link.bitrixDealId).toBeNull();
  });

  test('without the run identity nothing is adopted', async () => {
    expect(await refusal(adopt({ ...DEV, BITRIX_COMMERCIAL_E2E_RUN_ID: undefined }))).toBe('409:e2e_identity_not_verified');
    expect(sent).not.toContain('crm.deal.get');
  });
});

// ---- the one-time verification runners -----------------------------------------------------------------------------------------------------------
describe('the runner guard', () => {
  const probe = async ({ deal = kit.makeDeal(), env = {} } = {}) => {
    const client = { getDeal: jest.fn(async () => ({ status: 'ok', deal })) };
    const execute = jest.fn(async () => ({ report: {}, failed: false }));
    const stage = { label: 'probe', apiMethods: ['getDeal'], capability: () => 'stage_sync', configProblems: () => [], preview: async () => ({}), execute };
    const lines = kit.makeLog();
    const exit = await guard.runRunner(stage, { argv: [...kit.TARGET_ARGS, ...kit.ONCE], env: { ...kit.BASE_ENV, ...env }, prisma: kit.makeDb(kit.seed()), api: client, log: lines });
    return { exit, client, execute, text: lines.text() };
  };

  test('the run\'s own Deal passes', async () => {
    const result = await probe();
    expect(result.exit).toBe(0);
    expect(result.execute).toHaveBeenCalledTimes(1);
  });

  test.each([['another name', 'Asha Rao'], ['no name', undefined]])('a Deal with %s: refused before the stage runs', async (_name, value) => {
    const result = await probe({ deal: kit.makeDeal({ [NAME_FIELD]: value }) });
    expect(result.exit).toBe(1);
    expect(result.execute).not.toHaveBeenCalled();
    expect(result.text).toContain('e2e_deal_patient_name_mismatch');
  });

  test('no run id: refused before any Bitrix call', async () => {
    const result = await probe({ env: { BITRIX_COMMERCIAL_E2E_RUN_ID: '' } });
    expect(result.exit).toBe(1);
    expect(result.client.getDeal).not.toHaveBeenCalled();
    expect(result.text).toContain('e2e_run_id_missing');
  });
});

// ---- normal creation is unchanged ----------------------------------------------------------------------------------------------------------------
describe('records that are not guarded', () => {
  test.each([[S], [W]])('%s: a real patient in configured production is created exactly as before (no lookup, no run id)', async (key) => {
    setUp(key, { patientName: 'Asha Rao' });
    bitrix.list = listed('55'); // would refuse a guarded record
    await run(PRODUCTION);
    expect(sent).toEqual(['crm.deal.add']);
    expect(event.status).toBe('completed');
    expect(prisma.serviceRequest.count).not.toHaveBeenCalled();
  });

  test.each([[S], [W]])('%s: a real patient\'s ambiguous creation of a real Deal is still adopted, after one read', async (key) => {
    setUp(key, { patientName: 'Asha Rao', status: 'ambiguous' });
    bitrix.list = listed('9001');
    bitrix.deal = dealFor(key, { [NAME_FIELD]: 'Asha Rao' });
    await run(PRODUCTION);
    expect(sent).toEqual(['crm.deal.list', 'crm.deal.get']);
    expect(event.status).toBe('completed');
    expect(link.bitrixDealId).toBe('9001');
  });

  test('the Commercial rules do not apply to Private Charter, whatever the name or run id: it is created after its own reference lookup', async () => {
    setUp(PC);
    const { BINDING_ENV, bindingEvents } = require('./helpers/private-charter');
    prisma.requestEvent.findMany.mockImplementation(async () => bindingEvents((await prisma.case.findUnique()).serviceRequest));
    await run({ ...DEV, ...BINDING_ENV, BITRIX_COMMERCIAL_E2E_RUN_ID: undefined, BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true' });
    expect(sent).toEqual(['crm.deal.list', 'crm.deal.add', 'crm.deal.get']); // the last is the read-back
    expect(prisma.serviceRequest.count).not.toHaveBeenCalled();
  });
});

// ---- the other direction: configured production never adopts a development E2E Deal --------------------------------------------------------------
const E2E_NAMES = [['this kind of run name', RUN_NAME], ['the bare marker', 'E2E-TEST'], ['spaces and lower case', '  e2e-test asha  ']];
const UNREADABLE = [
  ['the read times out', () => { bitrix.fail['crm.deal.get'] = 'timeout'; }],
  ['the read errors', () => { bitrix.fail['crm.deal.get'] = 'error'; }],
  ['another Deal is answered', () => { bitrix.deal = { ...bitrix.deal, ID: '5' }; }],
  ['the name is not text', () => { bitrix.deal = { ...bitrix.deal, [NAME_FIELD]: ['E2E-TEST'] }; }],
];

describe.each([[S], [W]])('%s: configured production and a development E2E Deal with the same reference', (key) => {
  const arrange = () => { bitrix.list = listed('9001'); bitrix.deal = dealFor(key, { [NAME_FIELD]: 'Asha Rao' }); };

  describe('reconciliation', () => {
    beforeEach(() => { setUp(key, { patientName: 'Asha Rao', status: 'ambiguous' }); arrange(); });

    test.each(E2E_NAMES)('a Deal with %s goes to manual review and is not adopted', async (_name, value) => {
      bitrix.deal = dealFor(key, { [NAME_FIELD]: value });
      await run(PRODUCTION);
      expect(link.bitrixDealId).toBeNull();
      expect(created()).toBe(0);
      expect(event).toMatchObject({ status: 'ambiguous', lastError: `${realStore.MANUAL_REVIEW_PREFIX}:marked_e2e_deal` });
    });

    test.each(UNREADABLE)('%s: not adopted, looked at again, then manual review', async (_name, breakIt) => {
      breakIt();
      await run(PRODUCTION);
      expect(event).toMatchObject({ status: 'ambiguous', lastError: 'reconciling:deal_unreadable' });
      event.secondsSinceCall = 25 * 60 * 60;
      await run(PRODUCTION);
      expect(event.lastError).toBe(`${realStore.MANUAL_REVIEW_PREFIX}:deal_unreadable_after_waiting_period`);
      expect(link.bitrixDealId).toBeNull();
      expect(created()).toBe(0);
    });

    test('a Deal with no patient name is adopted as before', async () => {
      bitrix.deal = dealFor(key, { [NAME_FIELD]: '' });
      await run(PRODUCTION);
      expect(link.bitrixDealId).toBe('9001');
    });
  });

  describe('Admin adopt_deal', () => {
    beforeEach(() => { setUpAdoption(key, 'Asha Rao'); arrange(); });

    test('a real Deal is linked', async () => {
      expect(await adopt(PRODUCTION)).toMatchObject({ status: 'completed', bitrixDealId: '9001' });
    });

    test.each(E2E_NAMES)('a Deal with %s: 409, nothing written', async (_name, value) => {
      bitrix.deal = dealFor(key, { [NAME_FIELD]: value });
      expect(await refusal(adopt(PRODUCTION))).toBe('409:deal_not_confirmed');
      expect(recoveryPrisma.$transaction).not.toHaveBeenCalled();
      expect(link.bitrixDealId).toBeNull();
    });

    test('one of several matches that is an E2E Deal: 409', async () => {
      bitrix.list = listed('9001', '9002');
      bitrix.deal = dealFor(key);
      expect(await refusal(adopt(PRODUCTION))).toBe('409:deal_not_confirmed');
      expect(link.bitrixDealId).toBeNull();
    });

    test.each(UNREADABLE)('%s: 409, nothing written', async (_name, breakIt) => {
      breakIt();
      expect(await refusal(adopt(PRODUCTION))).toBe('409:deal_not_confirmed');
      expect(recoveryPrisma.$transaction).not.toHaveBeenCalled();
    });
  });
});

test('the production adoption check never applies to development, Private Charter or another service', () => {
  const real = { serviceKey: S, patientName: 'Asha Rao' };
  expect(identity.needsAdoptionCheck(real, PRODUCTION)).toBe(true);
  expect(identity.needsAdoptionCheck(real, DEV)).toBe(false);
  for (const serviceKey of [PC, 'commercialair', 'ground', null]) expect(identity.needsAdoptionCheck({ serviceKey, patientName: 'Asha Rao' }, PRODUCTION)).toBe(false);
});

// ---- live production E2E allowlist (commercial-live-targets.js) ---------------------------------------------------------------------------------
describe('live production E2E allowlist', () => {
  const liveEnv = (over = {}) => ({
    ...DEV,
    BITRIX_COMMERCIAL_E2E_RUN_ID: undefined,
    NODE_ENV: 'production',
    BITRIX_PRODUCTION_DATA_ENABLED: undefined,
    DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_prod',
    BITRIX_COMMERCIAL_LIVE_E2E_TARGETS: '61:12',
    BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ...over,
  });
  const liveRequest = (over = {}) => ({ id: 61, userId: 12, serviceKey: S, patientName: 'Asha Rao', ...over });

  test('an allowlisted Stretcher target passes record, run and deal checks without an E2E run ID or run-name uniqueness count', async () => {
    setUp(S, { patientName: 'Asha Rao', status: 'ambiguous' });
    const env = liveEnv();
    const req = liveRequest();
    expect(identity.isGuardedRecord(req, env)).toBe(true);
    expect(identity.e2eRecordProblem(req, env)).toBeNull();
    expect(await identity.e2eRunProblem(prisma, req, env)).toBeNull();
    expect(prisma.serviceRequest.count).not.toHaveBeenCalled();
    expect(identity.e2eDealProblem({ request: req, reference: REFERENCE, dealId: '9001', deal: dealFor(S, { [NAME_FIELD]: 'Asha Rao' }), env })).toBeNull();

    bitrix.list = listed('9001');
    bitrix.deal = dealFor(S, { [NAME_FIELD]: 'Asha Rao' });
    await run(env);
    expect(sent).toEqual(['crm.deal.list', 'crm.deal.get']);
    expect(event.status).toBe('completed');
    expect(link.bitrixDealId).toBe('9001');
    expect(prisma.serviceRequest.count).not.toHaveBeenCalled();
  });

  test('an allowlisted Stretcher target can be adopted in Admin recovery without an E2E run ID', async () => {
    setUpAdoption(S, 'Asha Rao');
    bitrix.deal = dealFor(S, { [NAME_FIELD]: 'Asha Rao' });
    expect(await adopt(liveEnv())).toMatchObject({ status: 'completed', bitrixDealId: '9001' });
    expect(link.bitrixDealId).toBe('9001');
    expect(recoveryPrisma.serviceRequest.count).not.toHaveBeenCalled();
  });

  test.each([
    ['wrong request ID', { id: 62 }],
    ['wrong owner', { userId: 13 }],
    ['swapped IDs', { id: 12, userId: 61 }],
  ])('%s is refused', async (_name, over) => {
    setUp(S, { patientName: 'Asha Rao' });
    const env = liveEnv();
    const req = liveRequest(over);
    expect(identity.e2eRecordProblem(req, env)).toBe('e2e_run_id_missing');
    expect(await identity.e2eRunProblem(prisma, req, env)).toBe('e2e_run_id_missing');
    expect(identity.e2eDealProblem({ request: req, reference: REFERENCE, dealId: '9001', deal: dealFor(S, { [NAME_FIELD]: 'Asha Rao' }), env })).toBe('e2e_run_id_missing');
  });

  test('an expired target is refused, and expiry is re-evaluated via isLiveTarget without caching', async () => {
    setUp(S, { patientName: 'Asha Rao' });
    const req = liveRequest();
    const expiredEnv = liveEnv({ BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: new Date(Date.now() - 1000).toISOString() });
    expect(identity.e2eRecordProblem(req, expiredEnv)).toBe('e2e_run_id_missing');
    expect(await identity.e2eRunProblem(prisma, req, expiredEnv)).toBe('e2e_run_id_missing');
    expect(identity.e2eDealProblem({ request: req, reference: REFERENCE, dealId: '9001', deal: dealFor(S, { [NAME_FIELD]: 'Asha Rao' }), env: expiredEnv })).toBe('e2e_run_id_missing');

    const t0 = Date.parse('2030-05-01T10:00:00.000Z');
    const slidingEnv = liveEnv({ BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: '2030-05-01T11:00:00.000Z' });
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      expect(identity.e2eRecordProblem(req, slidingEnv)).toBeNull();
      nowSpy.mockReturnValue(Date.parse('2030-05-01T11:00:00.000Z'));
      expect(identity.e2eRecordProblem(req, slidingEnv)).toBe('e2e_run_id_missing');
      expect(await identity.e2eRunProblem(prisma, req, slidingEnv)).toBe('e2e_run_id_missing');
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('Wheelchair and Private Charter are not allowlisted', async () => {
    setUp(W, { patientName: 'Asha Rao' });
    const env = liveEnv();
    const wheelchair = liveRequest({ serviceKey: W });
    const privateCharter = liveRequest({ serviceKey: PC });

    expect(isLiveTarget(wheelchair, env)).toBe(false);
    expect(identity.isGuardedRecord(wheelchair, env)).toBe(true);
    expect(identity.e2eRecordProblem(wheelchair, env)).toBe('e2e_run_id_missing');
    expect(await identity.e2eRunProblem(prisma, wheelchair, env)).toBe('e2e_run_id_missing');
    expect(identity.e2eDealProblem({ request: wheelchair, reference: REFERENCE, dealId: '9001', deal: dealFor(W, { [NAME_FIELD]: 'Asha Rao' }), env })).toBe('e2e_run_id_missing');

    expect(isLiveTarget(privateCharter, env)).toBe(false);
    expect(identity.isGuardedRecord(privateCharter, env)).toBe(false);
  });

  test('a trimmed matching patient name passes', () => {
    const env = liveEnv();
    expect(identity.e2eDealProblem({ request: liveRequest(), reference: REFERENCE, dealId: '9001', deal: dealFor(S, { [NAME_FIELD]: '  Asha Rao  ' }), env })).toBeNull();
    expect(identity.e2eDealProblem({ request: liveRequest({ patientName: ' Asha Rao ' }), reference: REFERENCE, dealId: '9001', deal: dealFor(S, { [NAME_FIELD]: 'Asha Rao' }), env })).toBeNull();
  });

  test.each([
    ['another patient name', 'Priya Nair'],
    ['different case', 'asha rao'],
    ['partial name', 'Asha'],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['missing', undefined],
    ['non-string', ['Asha Rao']],
  ])('a different patient name (%s) fails', (_name, dealName) => {
    const env = liveEnv();
    expect(identity.e2eDealProblem({ request: liveRequest(), reference: REFERENCE, dealId: '9001', deal: dealFor(S, { [NAME_FIELD]: dealName }), env })).toBe('e2e_deal_patient_name_mismatch');
  });

  test.each([
    ['wrong Deal ID', { ID: '9002' }, 'e2e_deal_id_mismatch'],
    ['wrong Category', { CATEGORY_ID: '38' }, 'e2e_category_mismatch'],
    ['wrong reference', { [REFERENCE_FIELD]: 'REQ-9999' }, 'e2e_reference_mismatch'],
    ['wrong Required Service (Wheelchair)', { [SERVICE_FIELD]: [VALUE[W]] }, 'e2e_required_service_mismatch'],
    ['missing Required Service', { [SERVICE_FIELD]: [] }, 'e2e_required_service_mismatch'],
    ['two Required Service values', { [SERVICE_FIELD]: [VALUE[S], VALUE[W]] }, 'e2e_required_service_mismatch'],
  ])('%s still fails for an allowlisted Stretcher target', (_name, over, code) => {
    const env = liveEnv();
    expect(identity.e2eDealProblem({ request: liveRequest(), reference: REFERENCE, dealId: '9001', deal: dealFor(S, { [NAME_FIELD]: 'Asha Rao', ...over }), env })).toBe(code);
  });

  test('ordinary E2E marker records are never loosened by the live allowlist', async () => {
    setUp(S, { patientName: RUN_NAME });
    const req = liveRequest({ patientName: RUN_NAME });
    expect(identity.e2eRecordProblem(req, liveEnv())).toBe('e2e_run_id_missing');
    const envWithRun = liveEnv({ BITRIX_COMMERCIAL_E2E_RUN_ID: RUN_ID });
    expect(identity.e2eRecordProblem(req, envWithRun)).toBeNull();
    expect(await identity.e2eRunProblem(prisma, req, envWithRun)).toBeNull();
    expect(prisma.serviceRequest.count).toHaveBeenCalledTimes(1);
    expect(identity.e2eDealProblem({ request: req, reference: REFERENCE, dealId: '9001', deal: dealFor(S, { [NAME_FIELD]: `  ${RUN_NAME}  ` }), env: envWithRun })).toBe('e2e_deal_patient_name_mismatch');
  });
});
