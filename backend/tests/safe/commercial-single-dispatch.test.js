/* global describe, test, expect, jest, beforeEach */
// Single-event dispatch of ONE Commercial Stretcher / Wheelchair Deal event. No database, no network: the REAL launcher, Deal worker, candidate query
// and Deal API client run against an in-memory database and a stand-in network.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/modules/bitrix/bitrix.service', () => ({ createLead: jest.fn(), sendMedicalReportToBitrix: jest.fn() }));

const fs = require('fs');
const path = require('path');
const single = require('../../src/modules/bitrix/single-event-dispatch');
const store = require('../../src/modules/bitrix/deal-outbox.store');
const api = require('../../src/modules/bitrix/bitrix-deal.api');
const { runDealWorker } = require('../../src/modules/bitrix/deal-worker.service');
const { createDispatcher } = require('../../src/modules/bitrix/queue/dispatcher');
const { createLead } = require('../../src/modules/bitrix/bitrix.service');

const PC = 'privatecharter';
const S = 'commercialair_stretcher';
const W = 'commercialair_wheelchair';
const FLAG = { [S]: 'BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED', [W]: 'BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED' };
const REQUIRED_SERVICE = { [S]: 2848, [W]: 2850 };
const REFERENCE_FIELD = 'UF_CRM_1795176618';
const RUN_ID = { [S]: 'RUN-20261127-001', [W]: 'RUN-20261127-002' };
const flat = (sql) => sql.replace(/\s+/g, ' ').trim();

// The environment of a Commercial-only dispatch: the Private Charter flag and review workflow are NOT set.
const envFor = (key, over = {}) => ({
  BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual', [FLAG[key]]: 'true', BITRIX_COMMERCIAL_E2E_RUN_ID: RUN_ID[key],
  BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/not-a-token/', DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/humancare_dev', ...over,
});

// ---- the in-memory database ------------------------------------------------------------------------------------------------------------------
let events; let db; let network; let networkLog; let log; let clock;

function addEvent(id, serviceKey, over = {}) {
  const reference = serviceKey === PC ? `CASE-${1000 + id}` : `REQ-${1000 + id}`;
  events.set(id, {
    id, event_type: 'bitrix.deal.create', entity_type: 'case', entity_id: String(id), case_id: id, status: 'pending', attempts: 0, locked_by: null,
    external_call_started_at: null, last_error: null, next_attempt_at: null, idempotency_key: `bitrix.deal.create:case:${id}`, profile: 'actual',
    case_reference: reference, service_request_id: id + 500, payload_request_id: String(id + 500), case_status: 'submitted', request_status: 'submitted',
    request_reference: serviceKey === PC ? `REQ-${1000 + id}` : reference, review_status: serviceKey === PC ? 'approved' : null, service_key: serviceKey,
    bitrix_lead_id: null, patient_name: 'E2E-TEST Asha Rao', link_id: id, link_profile: 'actual', bitrix_deal_id: null, link_category: null, link_stage: null,
    link_sync: 'pending', secondsSinceCall: 10, ...over,
  });
}

function caseOf(e) {
  return {
    id: e.case_id, referenceNumber: e.case_reference, serviceRequestId: e.service_request_id, status: e.case_status,
    serviceRequest: {
      id: e.service_request_id, serviceKey: e.service_key, status: e.request_status, patientName: e.patient_name, patientContact: '+919812345678',
      preferredDate: new Date('2030-03-05T00:00:00Z'), bitrixLeadId: e.bitrix_lead_id, equipOxygen: false,
    },
    bitrixDealLink: e.link_id == null ? null : { caseId: e.case_id, bitrixDealId: e.bitrix_deal_id, profile: e.link_profile, stageId: e.link_stage, syncStatus: e.link_sync },
  };
}

function makeDb() {
  const queries = [];
  const writes = [];
  const find = (id) => events.get(Number(id));
  const dbApi = {
    queries,
    writes,
    $queryRaw: jest.fn(async (strings, ...values) => {
      const sql = flat(strings.join('?'));
      queries.push(sql);
      if (sql.includes('SELECT DATABASE()')) return [{ db: 'humancare_dev' }];
      if (sql.includes('LEFT JOIN cases c') && sql.includes('WHERE o.id =')) return find(values[0]) ? [{ ...find(values[0]) }] : [];
      if (sql.includes('COUNT(*) AS c FROM integration_outbox WHERE case_id')) return [{ c: BigInt([...events.values()].filter((e) => e.case_id === values[0] || e.idempotency_key === values[1]).length) }];
      if (sql.includes('SELECT o.status, o.attempts, o.last_error')) {
        const e = find(values[0]);
        return [{ ...e, bitrix_deal_id: e.bitrix_deal_id, category_id: e.link_category, stage_id: e.link_stage, sync_status: e.link_sync }];
      }
      if (sql.includes('WHERE id <>')) return [{ c: BigInt([...events.values()].filter((e) => e.id !== values[0] && (e.status !== 'pending' || e.attempts > 0)).length) }];
      throw new Error(`unexpected statement: ${sql.slice(0, 90)}`);
    }),
    // The scoped Commercial candidate statement: [event, entity, status, serviceKey, manualReview%, profile, synthetic%, productionData, marker%, productionData,
    // runName, enforceCutoff, cutoff, cutoff, caseId, eventId, limit]. productionData is always 0 in this suite (DATABASE_URL is humancare_dev), so enforceCutoff
    // is always 0 too: the cutoff clause is bound but inert here. The cutoff itself is exercised end to end in commercial-deal-worker.test.js.
    $queryRawUnsafe: jest.fn(async (sql, ...v) => {
      queries.push(flat(sql));
      const [, , status, serviceKey, , profile, , productionData, , , runName, , , , caseId, eventId] = v;
      return [...events.values()].filter((e) => e.status === status && (!e.next_attempt_at || e.next_attempt_at.getTime() <= clock.t) && e.service_key === serviceKey && e.profile === profile && e.case_id === caseId && e.id === eventId
        && (status === 'ambiguous' || productionData === 1 || e.patient_name.startsWith('E2E-TEST'))
        && (productionData === 1 || e.patient_name === runName)
        && !String(e.last_error || '').startsWith('manual_review_required') && !e.patient_name.toUpperCase().startsWith('ZZ-SYNTHETIC') && e.bitrix_lead_id == null
        && (status === 'ambiguous' || !['completed', 'cancelled'].some((s) => s === e.case_status || s === e.request_status))).map((e) => ({ id: BigInt(e.id) }));
    }),
    case: { findUnique: jest.fn(async ({ where }) => { const e = [...events.values()].find((x) => x.case_id === where.id); return e ? caseOf(e) : null; }) },
    $transaction: jest.fn(async (callback) => callback({
      bitrixDealLink: {
        update: jest.fn(async ({ where, data }) => {
          const e = [...events.values()].find((x) => x.case_id === where.caseId);
          writes.push(`link:${e.id}`);
          Object.assign(e, { link_sync: data.syncStatus, ...(data.bitrixDealId && { bitrix_deal_id: data.bitrixDealId, link_category: data.categoryId, link_stage: data.stageId }) });
        }),
      },
      auditLog: { create: jest.fn(async () => undefined) },
    })),
    serviceRequest: { count: jest.fn(async ({ where }) => [...events.values()].filter((e) => e.patient_name === where.patientName).length) },
  };
  return dbApi;
}

// The worker's lease operations, in memory (the real SQL is checked in deal-worker.test.js). As in the real query, an event is offered only once due.
const claims = [];
const workerStore = {
  MANUAL_REVIEW_PREFIX: store.MANUAL_REVIEW_PREFIX,
  findCandidateIds: store.findCandidateIds,
  recoverExpiredLeases: jest.fn(async () => undefined),
  claim: jest.fn(async (_db, { id, fromStatus, workerId }) => {
    const e = events.get(id);
    if (e.status !== fromStatus) return null;
    e.status = 'processing'; e.attempts += 1; claims.push(id);
    return { id, fromStatus, workerId, attempts: e.attempts, caseId: e.case_id, externalCallStartedAt: e.external_call_started_at, secondsSinceCall: e.external_call_started_at ? e.secondsSinceCall : null, payload: { profile: e.profile } };
  }),
  markExternalCallStarted: jest.fn(async (_db, c) => { events.get(c.id).external_call_started_at = new Date(clock.t); return true; }),
  writeResult: jest.fn(async (_db, c, { status, lastError = null, delaySeconds = 0 }) => { db.writes.push(`event:${c.id}:${status}`); Object.assign(events.get(c.id), { status, last_error: lastError, next_attempt_at: new Date(clock.t + delaySeconds * 1000) }); return 1; }),
  writeRetry: jest.fn(async (_db, c, { lastError }) => { Object.assign(events.get(c.id), { status: 'pending', last_error: lastError, external_call_started_at: null }); return 1; }),
};

const fetchImpl = async (url, options) => {
  const method = url.split('/').pop().replace('.json', '');
  const body = JSON.parse(options.body);
  networkLog.push({ method, body });
  const answer = network(method, body);
  return { status: 200, ok: true, text: async () => JSON.stringify({ result: answer }) };
};
const dealApi = {
  createDeal: (fields, o) => api.createDeal(fields, { ...o, fetchImpl }),
  findDealsByReference: (reference, o) => api.findDealsByReference(reference, { ...o, fetchImpl }),
  getDeal: (dealId, o) => api.getDeal(dealId, { ...o, fetchImpl }),
};
const runWorker = jest.fn((options) => runDealWorker({ ...options, store: workerStore, api: dealApi }));

beforeEach(() => {
  jest.clearAllMocks();
  claims.length = 0;
  events = new Map();
  // The named event (61 Stretcher, 71 Wheelchair) and other pending events of every service, which must never be touched.
  addEvent(61, S, { patient_name: `E2E-TEST ${RUN_ID[S]}` }); addEvent(62, S); addEvent(71, W, { patient_name: `E2E-TEST ${RUN_ID[W]}` }); addEvent(72, W); addEvent(81, PC);
  db = makeDb();
  networkLog = [];
  network = (method) => (method === 'crm.deal.add' ? 9001 : []);
  log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  clock = { t: 1_000_000 };
});

const ID = { [S]: 61, [W]: 71 };
const dispatch = (key, over = {}) => {
  const id = over.eventId ?? ID[key];
  const reference = `REQ-${1000 + ID[key]}`;
  return single.dispatchSingleEvent({
    prisma: db, env: envFor(key), log, gateway: createDispatcher(), runWorker, eventId: id, caseReference: reference, requestReference: reference,
    now: () => clock.t, sleep: async (ms) => { clock.t += ms; }, ...over,
  });
};
const untouched = (...ids) => ids.forEach((id) => expect(events.get(id)).toMatchObject({ status: 'pending', attempts: 0, external_call_started_at: null, bitrix_deal_id: null }));
const noEffect = () => {
  expect(runWorker).not.toHaveBeenCalled();
  expect(claims).toEqual([]);
  expect(db.writes).toEqual([]);
  expect(networkLog).toEqual([]);
  expect(db.queries.filter((q) => /\b(INSERT|UPDATE|DELETE)\b/i.test(q))).toEqual([]);
};

describe.each([[S, W], [W, S]])('single-event dispatch of %s', (key, otherKey) => {
  const id = ID[key];

  test('DRY RUN is the default: ready, and nothing is claimed, written or sent', async () => {
    const result = await dispatch(key);
    expect(result).toMatchObject({ outcome: 'dry_run', ready: true, environmentProblems: [], target: { serviceKey: key, eventId: id, caseReference: `REQ-${1000 + id}`, profile: 'actual' } });
    noEffect();
  });

  test('EXECUTE sends only the named event, with this service\'s mapping, to Category 0 / NEW; the Private Charter flag is off', async () => {
    const result = await dispatch(key, { execute: true });
    expect(result).toMatchObject({ outcome: 'completed', passes: 1, otherEventsTouchedAfter: 0, state: { dealId: '9001', categoryId: '0', stageId: 'NEW', syncStatus: 'synced' } });
    expect(claims).toEqual([id]);
    expect(runWorker.mock.calls[0][0].scope).toEqual({ caseIds: [id], eventIds: [id], serviceKey: key });
    expect(networkLog.map((c) => c.method)).toEqual(['crm.deal.list', 'crm.deal.add']); // the reference is looked up before the one creation
    expect(networkLog[1].body.fields).toMatchObject({
      CATEGORY_ID: 0, STAGE_ID: 'NEW', TITLE: `REQ-${1000 + id}`, [REFERENCE_FIELD]: `REQ-${1000 + id}`, UF_CRM_6A2FB92FE1881: [REQUIRED_SERVICE[key]],
    });
    untouched(...[61, 62, 71, 72, 81].filter((n) => n !== id));
    expect(createLead).not.toHaveBeenCalled();
  });

  test('a second dispatch of the same event is "already dispatched": no second creation', async () => {
    await dispatch(key, { execute: true });
    runWorker.mockClear(); claims.length = 0;
    expect(await dispatch(key, { execute: true })).toMatchObject({ outcome: 'already_dispatched', problems: ['already_dispatched'] });
    expect(runWorker).not.toHaveBeenCalled();
    expect(networkLog.filter((c) => c.method === 'crm.deal.add')).toHaveLength(1);
  });

  test.each([
    ['a link that already holds a Deal', { bitrix_deal_id: '555' }, 'already_dispatched'],
    ['a completed event', { status: 'completed' }, 'already_dispatched'],
  ])('%s is not sent', async (_name, over, problem) => {
    Object.assign(events.get(id), over);
    expect(await dispatch(key, { execute: true })).toMatchObject({ outcome: 'already_dispatched', problems: [problem] });
    noEffect();
  });

  test.each([
    ['a completed Case', { case_status: 'completed' }, 'case_closed'],
    ['a cancelled Case', { case_status: 'cancelled' }, 'case_closed'],
    ['a completed request', { request_status: 'completed' }, 'request_closed'],
    ['a cancelled request', { request_status: 'cancelled' }, 'request_closed'],
    ['a patient without the E2E-TEST marker outside production', { patient_name: 'Asha Rao' }, 'test_marker_required'],
    ['a test record', { patient_name: 'ZZ-SYNTHETIC Run' }, 'synthetic_identity'],
    ['a test record in lower case', { patient_name: 'zz-synthetic run' }, 'synthetic_identity'],
    ['a request with a Lead', { bitrix_lead_id: 4 }, 'request_has_lead'],
    ['an event of the test profile', { profile: 'test' }, 'event_profile_not_actual'],
    ['an unstamped event', { profile: null }, 'event_profile_not_actual'],
    ['a link of the test pipeline', { link_profile: 'test' }, 'link_profile_not_actual'],
    ['a Case with no Deal link', { link_id: null }, 'deal_link_missing'],
    ['an ambiguous event', { status: 'ambiguous', attempts: 1, external_call_started_at: new Date() }, 'event_not_pending'],
    ['an event in manual review', { status: 'ambiguous', last_error: 'manual_review_required:multiple_matching_deals' }, 'event_not_pending'],
    ['a failed event', { status: 'failed' }, 'event_not_pending'],
    ['an event being processed', { status: 'processing' }, 'event_not_pending'],
    ['a pending event already attempted', { attempts: 1 }, 'event_already_attempted'],
    ['a locked event', { locked_by: 'worker-A' }, 'event_locked'],
    ['a pending event with call evidence', { external_call_started_at: new Date() }, 'call_already_started'],
    ['a payload naming another request', { payload_request_id: '999' }, 'event_request_mismatch'],
    ['a Case reference that is not the request\'s', { request_reference: 'REQ-9999' }, 'request_reference_mismatch'],
    ['an event of another type', { event_type: 'bitrix.quotation.sync' }, 'event_type_mismatch'],
    ['an entity that is not the Case', { entity_id: '5' }, 'entity_mismatch'],
    ['an unsupported service key', { service_key: 'commercialair' }, 'not_private_charter'],
  ])('EXECUTE refuses %s: nothing is claimed or sent', async (_name, over, problem) => {
    Object.assign(events.get(id), over);
    const result = await dispatch(key, { execute: true });
    expect(result.outcome).toBe('refused');
    expect(result.problems).toContain(problem);
    noEffect();
  });

  test('EXECUTE refuses a missing event, another event id, and references that do not match', async () => {
    expect(await dispatch(key, { execute: true, eventId: 999 })).toMatchObject({ outcome: 'refused', problems: ['event_not_found'] });
    expect((await dispatch(key, { execute: true, eventId: id + 1 })).problems).toContain('case_reference_mismatch'); // a neighbour of the same service
    expect((await dispatch(key, { execute: true, eventId: ID[otherKey] })).problems).toContain('case_reference_mismatch'); // the other service's event
    expect((await dispatch(key, { execute: true, caseReference: 'REQ-1', requestReference: 'REQ-1' })).problems).toEqual(['case_reference_mismatch', 'request_reference_mismatch']);
    noEffect();
  });

  test('EXECUTE refuses a Case with another outbox event', async () => {
    addEvent(99, key, { case_id: id, idempotency_key: `bitrix.deal.create:case:${id}:recovery:1` });
    expect((await dispatch(key, { execute: true })).problems).toEqual(['case_has_other_events']);
    noEffect();
  });

  test.each([
    ['the master switch off', { BITRIX_SYNC_ENABLED: 'false' }, 'bitrix_master_switch_not_true'],
    ['its flag off', { [FLAG[key]]: 'false' }, 'commercial_deal_switch_not_true'],
    ['its flag invalid', { [FLAG[key]]: 'TRUE' }, 'commercial_deal_switch_not_true'],
    ['only the other service\'s flag', { [FLAG[key]]: '', [FLAG[otherKey]]: 'true' }, 'commercial_deal_switch_not_true'],
    ['only the Private Charter flag', { [FLAG[key]]: '', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true' }, 'commercial_deal_switch_not_true'],
    ['the test profile', { BITRIX_DEAL_PROFILE: 'test' }, 'bitrix_deal_profile_not_actual'],
    ['no profile', { BITRIX_DEAL_PROFILE: '' }, 'bitrix_deal_profile_not_actual'],
    ['quotation synchronization on', { BITRIX_QUOTATION_SYNC_ENABLED: 'true' }, 'quotation_sync_must_be_off'],
    ['production', { NODE_ENV: 'production' }, 'production_refused'],
    ['no webhook', { BITRIX24_WEBHOOK_URL: '' }, 'webhook_not_configured'],
  ])('with %s: a dry run says it is not ready, and EXECUTE refuses', async (_name, over, problem) => {
    const env = envFor(key, over);
    const preview = await dispatch(key, { env });
    expect(preview).toMatchObject({ outcome: 'dry_run', ready: false });
    expect(preview.environmentProblems).toContain(problem);
    const executed = await dispatch(key, { env, execute: true });
    expect(executed.outcome).toBe('refused');
    expect(executed.problems).toContain(problem);
    noEffect();
  });

  test('a database that is not an approved local development database is refused', async () => {
    const result = await dispatch(key, { execute: true, env: envFor(key, { DATABASE_URL: 'mysql://u:p@db.example.com/humancare_dev' }) });
    expect(result.problems).toEqual(['database_not_loopback']);
    const remoteWorldwide = await dispatch(key, { execute: true, env: envFor(key, { DATABASE_URL: 'mysql://u:p@db.example.com/humancare_worldwide_dev' }) });
    expect(remoteWorldwide.problems).toEqual(['database_not_loopback']);
    noEffect();
  });

  // ---- an outcome that is not known: lookup only --------------------------------------------------------------------------------------------
  // The lookup BEFORE the creation finds nothing; the creation's answer is lost; later lookups find `matches`. A Deal read back carries this run's identity.
  const loseTheResponse = (matches) => {
    let attempted = false;
    network = (method) => {
      if (method === 'crm.deal.add') { attempted = true; throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }
      if (method === 'crm.deal.get') {
        return { ID: '9001', CATEGORY_ID: '0', [REFERENCE_FIELD]: events.get(id).case_reference, UF_CRM_6A2FB92FE1881: [REQUIRED_SERVICE[key]], UF_CRM_1795169868: events.get(id).patient_name };
      }
      return attempted ? matches(events.get(id).case_reference) : [];
    };
  };

  test('a lost response is followed by lookups only; one exact match is adopted, with no second creation', async () => {
    loseTheResponse((reference) => [{ ID: '9001', CATEGORY_ID: '0', STAGE_ID: 'NEW', [REFERENCE_FIELD]: reference }]);
    const result = await dispatch(key, { execute: true });
    expect(result).toMatchObject({ outcome: 'completed', passes: 2, state: { dealId: '9001' } }); // the second pass, once the event is due again
    expect(networkLog.map((c) => c.method)).toEqual(['crm.deal.list', 'crm.deal.add', 'crm.deal.list', 'crm.deal.get']); // look up, create once, look up, read back
    expect(networkLog[2].body.filter).toEqual({ CATEGORY_ID: 0, [`=${REFERENCE_FIELD}`]: `REQ-${1000 + id}` });
  });

  test('with no match the dispatch ends incomplete, still ambiguous, after exactly one creation call', async () => {
    loseTheResponse(() => []);
    const result = await dispatch(key, { execute: true });
    expect(result.outcome).toBe('incomplete');
    expect(events.get(id)).toMatchObject({ status: 'ambiguous', bitrix_deal_id: null });
    expect(networkLog.filter((c) => c.method === 'crm.deal.add')).toHaveLength(1);
    // and a later dispatch of the ambiguous event is refused: only the worker's reconciliation or a person may continue it
    expect((await dispatch(key, { execute: true })).problems).toContain('event_not_pending');
    expect(networkLog.filter((c) => c.method === 'crm.deal.add')).toHaveLength(1);
  });

  test('several matches go to manual review, and nothing is adopted', async () => {
    loseTheResponse((reference) => ['1', '2'].map((ID_) => ({ ID: ID_, CATEGORY_ID: '0', [REFERENCE_FIELD]: reference })));
    expect((await dispatch(key, { execute: true })).outcome).toBe('manual_review');
    expect(events.get(id).bitrix_deal_id).toBeNull();
  });

  test('a Case closed between the check and the pass is not sent', async () => {
    const result = await dispatch(key, {
      execute: true, maxMinutes: 1,
      runWorker: (options) => { events.get(id).case_status = 'cancelled'; return runWorker(options); },
    });
    expect(result.outcome).toBe('incomplete');
    expect(claims).toEqual([]);
    expect(networkLog).toEqual([]);
  });
});

// ---- the scope -------------------------------------------------------------------------------------------------------------------------------
describe('a scoped pass serves one service', () => {
  const pass = (scope, env = { ...envFor(S), [FLAG[W]]: 'true', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true' }) => runDealWorker({ prisma: db, store: workerStore, api: dealApi, env, log, scope, gateway: createDispatcher(), reportFailures: async () => 0 });

  test.each([
    ['a Stretcher scope naming a Wheelchair event', { caseIds: [71], eventIds: [71], serviceKey: S }],
    ['a Wheelchair scope naming a Stretcher event', { caseIds: [61], eventIds: [61], serviceKey: W }],
    ['a Commercial scope naming a Private Charter event', { caseIds: [81], eventIds: [81], serviceKey: S }],
    ['an event id of another Case', { caseIds: [61], eventIds: [62], serviceKey: S }],
  ])('%s claims nothing', async (_name, scope) => {
    expect(await pass(scope)).toEqual({ active: true, claimed: 0 });
    expect(claims).toEqual([]);
    expect(networkLog).toEqual([]);
  });

  test.each([
    ['no event ids', { caseIds: [61], serviceKey: S }],
    ['the Private Charter key', { caseIds: [81], eventIds: [81], serviceKey: PC }],
    ['an unknown key', { caseIds: [61], eventIds: [61], serviceKey: 'ground' }],
  ])('a service scope with %s serves nothing and recovers nothing', async (_name, scope) => {
    expect(await pass(scope)).toEqual({ active: false, claimed: 0 });
    expect(workerStore.recoverExpiredLeases).not.toHaveBeenCalled();
  });

  test('the lease recovery of a Commercial pass is limited to the same Case and event', async () => {
    await pass({ caseIds: [61], eventIds: [61], serviceKey: S });
    expect(workerStore.recoverExpiredLeases).toHaveBeenCalledWith(db, expect.objectContaining({ caseIds: [61], eventIds: [61] }));
  });

  test('a Private Charter scope (no serviceKey) is never offered a Commercial event', async () => {
    const spy = jest.fn(async () => []);
    await runDealWorker({ prisma: db, store: { ...workerStore, findCandidateIds: spy }, env: { ...envFor(S), BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true' }, log, scope: { caseIds: [61], eventIds: [61] }, gateway: createDispatcher(), reportFailures: async () => 0 });
    expect(spy.mock.calls.map((c) => c[5])).toEqual([PC, PC]);
  });

  test('the store: both Case and event ids are required, and the scoped statement is the unscoped one plus those two filters', async () => {
    const queried = [];
    const fake = { $queryRawUnsafe: jest.fn(async () => []), $queryRaw: jest.fn(async (strings) => { queried.push(flat(strings.join('?'))); return []; }) };
    expect(await store.findCandidateIds(fake, 'pending', 5, { caseIds: [61] }, 'actual', S)).toEqual([]);
    expect(await store.findCandidateIds(fake, 'pending', 5, {}, 'actual', S)).toEqual([]);
    expect(fake.$queryRawUnsafe).not.toHaveBeenCalled();
    await expect(store.findCandidateIds(fake, 'pending', 5, { caseIds: [61], eventIds: [] }, 'actual', S)).rejects.toThrow(/event scope needs/);
    await expect(store.findCandidateIds(fake, 'pending', 5, { eventIds: [61] }, 'actual', S)).rejects.toThrow(/only valid together/);

    await store.findCandidateIds(fake, 'pending', 5, undefined, 'actual', S);
    expect(flat(store.COMMERCIAL_SCOPED_CANDIDATES_SQL).replace(' AND o.case_id IN (%CASES%) AND o.id IN (%EVENTS%)', '')).toBe(queried[0]);
    await store.findCandidateIds(fake, 'pending', 5, { caseIds: [61], eventIds: [61] }, 'actual', S);
    const [sql, ...params] = fake.$queryRawUnsafe.mock.calls[0];
    expect(flat(sql)).toContain('AND o.case_id IN (?) AND o.id IN (?) ORDER BY o.id');
    expect(params).toEqual(['bitrix.deal.create', 'case', 'pending', S, 'manual_review_required%', 'actual', 'ZZ-SYNTHETIC%', 0, 'E2E-TEST%', 0, null, 0, null, null, 61, 61, 5]);
  });
});

// ---- Private Charter and Corporate -----------------------------------------------------------------------------------------------------------
describe('Private Charter keeps its rules', () => {
  const ENV_PC = {
    BITRIX_SYNC_ENABLED: 'true', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true', BITRIX_DEAL_PROFILE: 'actual',
    BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/not-a-token/', DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/humancare_dev',
  };
  const inspect = (over) => single.inspectTarget({ prisma: db, env: ENV_PC, eventId: 81, caseReference: 'CASE-1081', requestReference: 'REQ-1081', ...over });

  test('its target and scope carry no serviceKey, and its environment check is unchanged', async () => {
    const result = await inspect();
    expect(result).toMatchObject({ ok: true, problems: [] });
    expect(result.target).not.toHaveProperty('serviceKey');
    expect(single.environmentProblems(ENV_PC)).toEqual([]);
    expect(single.environmentProblems(envFor(S))).toEqual(expect.arrayContaining(['bitrix_switches_not_both_true', 'review_workflow_not_true']));
    const spy = jest.fn(async () => { events.get(81).status = 'completed'; return {}; });
    await single.dispatchSingleEvent({ prisma: db, env: ENV_PC, log, gateway: createDispatcher(), runWorker: spy, execute: true, eventId: 81, caseReference: 'CASE-1081', requestReference: 'REQ-1081' });
    expect(spy.mock.calls[0][0].scope).toEqual({ caseIds: [81], eventIds: [81] });
  });

  test('a REQ-n is not accepted as its Case reference, even when the stored Case carries one', async () => {
    expect((await inspect({ caseReference: 'REQ-1081' })).problems).toEqual(['case_reference_mismatch']);
    events.get(81).case_reference = 'REQ-1081';
    expect((await inspect({ caseReference: 'REQ-1081' })).problems).toEqual(['case_reference_mismatch']);
  });

  test('the arguments: a REQ-n Case reference is accepted only when it is the request reference itself', () => {
    const args = (caseReference, requestReference) => single.parseArgs(['--event-id', '61', '--case-reference', caseReference, '--request-reference', requestReference]);
    expect(args('REQ-1061', 'REQ-1061')).toEqual({ eventId: 61, caseReference: 'REQ-1061', requestReference: 'REQ-1061', execute: false, maxMinutes: 6 });
    expect(args('CASE-1081', 'REQ-1081')).toMatchObject({ execute: false });
    expect(args('REQ-1061', 'REQ-1062')).toEqual({ error: 'case_reference_required' });
    expect(args('req-1061', 'req-1061')).toEqual({ error: 'case_reference_required' });
  });
});

describe('Corporate Cases keep their Lead workflow', () => {
  test('a Case with no service request is refused by the dispatch and offered to no scoped query', async () => {
    addEvent(90, S, { service_key: null, service_request_id: null, request_reference: null, payload_request_id: null, case_reference: 'CASE-1090', link_id: null });
    const result = await single.dispatchSingleEvent({ prisma: db, env: envFor(S), log, gateway: createDispatcher(), runWorker, execute: true, eventId: 90, caseReference: 'CASE-1090', requestReference: 'REQ-1090' });
    expect(result.outcome).toBe('refused');
    expect(result.problems).toEqual(expect.arrayContaining(['not_private_charter', 'request_reference_mismatch', 'deal_link_missing']));
    noEffect();
    expect(createLead).not.toHaveBeenCalled();
  });

  test('neither the launcher nor the Deal worker can create a Lead', () => {
    for (const file of ['single-event-dispatch.js', 'deal-worker.service.js', 'deal-outbox.store.js']) {
      const source = fs.readFileSync(path.join(__dirname, '../../src/modules/bitrix', file), 'utf8');
      expect(source).not.toMatch(/createLead|bitrix\.service|bitrix-lead|crm\.lead/);
    }
  });
});
