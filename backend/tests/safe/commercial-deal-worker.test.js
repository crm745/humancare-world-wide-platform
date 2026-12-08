/* global describe, test, expect, jest, beforeEach */
// The Deal worker with three Deal services (Private Charter, Commercial Stretcher, Commercial Wheelchair): which events are served, fairness between
// the services, and reconciliation of ambiguous creations. No database, no network. The REAL candidate query function is used against a stand-in that
// applies a filter only when its condition is in the statement, so removing a condition fails a test here.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/modules/bitrix/bitrix.service', () => ({ createLead: jest.fn(), sendMedicalReportToBitrix: jest.fn() }));

const worker = require('../../src/modules/bitrix/deal-worker.service');
const realStore = require('../../src/modules/bitrix/deal-outbox.store');
const { createLead } = require('../../src/modules/bitrix/bitrix.service');
const { BitrixDealCallError } = require('../../src/modules/bitrix/bitrix-deal.api');
const { createDispatcher } = require('../../src/modules/bitrix/queue/dispatcher');
const { ACTUAL_PROFILE, ACTUAL_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');

const { runDealWorker, BATCH_SIZE, MAX_CONSECUTIVE_LOOKUP_FAILURES, RECONCILIATION_WINDOW_SECONDS } = worker;

const PC = 'privatecharter';
const S = 'commercialair_stretcher';
const W = 'commercialair_wheelchair';
const S_FLAG = 'BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED';
const W_FLAG = 'BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED';
const CUTOFF_VAR = 'BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM';
const WHEELCHAIR_CUTOFF_VAR = 'BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM';
// Unless a test says otherwise this is explicitly configured production with real patient names: the NORMAL (non-E2E) behaviour, many events at once. The E2E rules
// (one run, one record) are in commercial-e2e-identity.test.js.
// Both Commercial activation cutoffs (commercial-activation-cutoff.js) are set here, well before every fixture's default createdAt (2029-01-01), so existing
// tests that are not about the cutoffs themselves keep exercising "a Commercial request is eligible" unchanged. Each cutoff's own rules are in the dedicated
// describe blocks below.
const NORMAL_PRODUCTION = {
  NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_prod',
  BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM: '2020-01-01T00:00:00.000Z',
  BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM: '2020-01-01T00:00:00.000Z',
};
const BASE = { BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual', ...NORMAL_PRODUCTION };
const PC_ON = { BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true' };
const ALL_ON = { ...BASE, ...PC_ON, [S_FLAG]: 'true', [W_FLAG]: 'true' };
const REQUIRED_SERVICE = 'UF_CRM_6A2FB92FE1881';
const REFERENCE_FIELD = 'UF_CRM_1795176618';

// ---- in-memory world -------------------------------------------------------------------------------------------------------------------------
let events; let cases; let log; let prisma; let store; let api; let queries; let made;

const refOf = (id) => `HC-${id}`;
// One event with its Case, request and link. Event id = Case id = request id.
function add(id, serviceKey, over = {}) {
  const { status = 'pending', caseStatus = 'submitted', requestStatus = 'submitted', patientName = 'Asha Rao', callStartedAt = null, profile = 'actual', createdAt = new Date('2029-01-01'), request = {} } = over;
  events.push({ id, caseId: id, status, attempts: 0, lastError: null, callStartedAt, profile });
  const serviceRequest = {
    id, userId: 100 + id, serviceKey, status: requestStatus, patientName, patientContact: '+919812345678', preferredDate: new Date('2030-03-05T00:00:00Z'), bitrixLeadId: null, createdAt,
    ...(serviceKey === PC && { reviewStatus: 'approved', patientAge: 54, patientGender: 'female', travelType: 'patient_transfer', origin: 'Mumbai', destination: 'Delhi', criticalLevel: 'icu', oxygenRequired: false, country: 'IN' }),
    ...request,
  };
  cases.set(id, { id, referenceNumber: refOf(id), serviceRequestId: id, status: caseStatus, serviceRequest, link: { caseId: id, bitrixDealId: null, profile: 'actual', syncStatus: 'pending' } });
}
const eventOf = (id) => events.find((e) => e.id === id);

// Applies the candidate statement the way the database would, condition by condition.
async function queryRaw(strings, ...values) {
  const sql = strings.join('?').replace(/\s+/g, ' ');
  queries.push({ sql, values });
  const [, , status] = values;
  const serviceKey = values[3];
  const limit = values[values.length - 1];
  const marker = sql.includes('? = 1 OR sr.patient_name LIKE ?'); // the Commercial statement only
  const oneRun = sql.includes('? = 1 OR BINARY sr.patient_name = ?'); // the Commercial statement's run-name condition
  // The Commercial statement carries three more trailing parameters than before (the Stretcher activation cutoff: enforceCutoff, cutoff, cutoff), so
  // every position counted from the end shifts by 3 for it; Private Charter's statement is unchanged.
  const profile = values[values.length - (marker ? 10 : 3)];
  const closed = ['completed', 'cancelled'];
  return events.filter((e) => {
    const kase = cases.get(e.caseId);
    const request = kase.serviceRequest;
    if (e.status !== status || request.serviceKey !== serviceKey || (e.profile || 'test') !== profile) return false;
    const exempt = sql.includes("o.status = 'ambiguous' OR (") && status === 'ambiguous';
    if (!exempt && sql.includes("c.status NOT IN ('completed', 'cancelled')") && closed.includes(kase.status)) return false;
    if (!exempt && sql.includes("sr.status NOT IN ('completed', 'cancelled')") && closed.includes(request.status)) return false;
    if (sql.includes('sr.patient_name NOT LIKE ?') && request.patientName.startsWith('ZZ-SYNTHETIC')) return false;
    if (marker && status !== 'ambiguous' && values[values.length - 8] !== 1 && !request.patientName.startsWith('E2E-TEST')) return false;
    if (oneRun && values[values.length - 6] !== 1 && request.patientName !== values[values.length - 5]) return false; // exact, as BINARY compares
    if (marker && status !== 'ambiguous') {
      const enforceCutoff = values[values.length - 4];
      const cutoff = values[values.length - 3]; // bound twice (values.length - 3 and values.length - 2); same value
      if (enforceCutoff === 1 && (!(cutoff instanceof Date) || new Date(request.createdAt).getTime() < cutoff.getTime())) return false;
    }
    if (sql.includes("sr.review_status = 'approved'") && status === 'pending' && request.reviewStatus !== 'approved') return false;
    return !String(e.lastError || '').startsWith(realStore.MANUAL_REVIEW_PREFIX);
  }).slice(0, limit).map((e) => ({ id: BigInt(e.id) }));
}

async function queryRawUnsafe(sqlText, ...values) {
  const sql = sqlText.replace(/\s+/g, ' ');
  queries.push({ sql, values });
  const [eventType, entityType, status, serviceKey, manualReviewPrefix, profile, syntheticPrefix, markerPrefix] = values;
  const limit = values[values.length - 1];
  const pairValues = values.slice(8, -1);
  const pairs = [];
  for (let i = 0; i < pairValues.length; i += 2) pairs.push({ requestId: pairValues[i], userId: pairValues[i + 1] });
  const closed = ['completed', 'cancelled'];
  return events.filter((e) => {
    if (eventType !== 'bitrix.deal.create' || entityType !== 'case') return false;
    const kase = cases.get(e.caseId);
    const request = kase.serviceRequest;
    if (e.status !== status || request.serviceKey !== serviceKey || (e.profile || 'test') !== profile) return false;
    if (String(e.lastError || '').startsWith(manualReviewPrefix.replace(/%$/, ''))) return false;
    if (request.bitrixLeadId != null) return false;
    if (status !== 'ambiguous' && (closed.includes(kase.status) || closed.includes(request.status))) return false;
    if (typeof request.patientName !== 'string') return false;
    const trimmed = request.patientName.trim();
    if (sql.includes("TRIM(sr.patient_name) <> ''") && trimmed === '') return false;
    if (sql.includes('UPPER(TRIM(sr.patient_name)) NOT LIKE ?')) {
      const upper = trimmed.toUpperCase();
      if (upper.startsWith(syntheticPrefix.replace(/%$/, '')) || upper.startsWith(markerPrefix.replace(/%$/, ''))) return false;
    }
    return pairs.some((p) => p.requestId === request.id && p.userId === request.userId);
  }).sort((a, b) => a.id - b.id).slice(0, limit).map((e) => ({ id: BigInt(e.id) }));
}

beforeEach(() => {
  jest.clearAllMocks();
  events = []; cases = new Map(); queries = [];
  log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  const tx = {
    bitrixDealLink: { update: jest.fn(async ({ where, data }) => { const link = cases.get(where.caseId).link; if (link) Object.assign(link, data); }) },
    auditLog: { create: jest.fn(async () => undefined) },
  };
  prisma = {
    $queryRaw: jest.fn(queryRaw),
    $queryRawUnsafe: jest.fn(queryRawUnsafe),
    $transaction: jest.fn(async (cb) => cb(tx)),
    case: {
      findUnique: jest.fn(async ({ where }) => {
        const c = cases.get(where.id);
        return c ? { ...c, serviceRequest: c.serviceRequest ? { ...c.serviceRequest } : null, bitrixDealLink: c.link ? { ...c.link } : null } : null;
      }),
    },
    serviceRequest: { count: jest.fn(async ({ where }) => [...cases.values()].filter((c) => c.serviceRequest.patientName === where.patientName).length) },
    requestEvent: { findMany: jest.fn(async () => []) }, // no Run ID binding: configured production needs none
  };
  store = {
    MANUAL_REVIEW_PREFIX: realStore.MANUAL_REVIEW_PREFIX,
    recoverExpiredLeases: jest.fn(async () => undefined),
    findCandidateIds: jest.fn(realStore.findCandidateIds),
    claim: jest.fn(async (_db, { id, fromStatus, workerId }) => {
      const e = eventOf(id);
      if (e.status !== fromStatus) return null;
      e.status = 'processing'; e.attempts += 1;
      return { id, fromStatus, workerId, attempts: e.attempts, caseId: e.caseId, externalCallStartedAt: e.callStartedAt, secondsSinceCall: e.callStartedAt == null ? null : e.secondsSinceCall ?? 10, payload: { caseId: e.caseId, profile: e.profile } };
    }),
    markExternalCallStarted: jest.fn(async (_db, c) => { eventOf(c.id).callStartedAt = 1; return true; }),
    writeResult: jest.fn(async (_db, c, { status, lastError = null }) => { Object.assign(eventOf(c.id), { status, lastError }); return 1; }),
    writeRetry: jest.fn(async (_db, c, { lastError }) => { Object.assign(eventOf(c.id), { status: 'pending', lastError, callStartedAt: null }); return 1; }),
  };
  let dealId = 500;
  made = new Map(); // dealId -> the fields sent, which is what a read-back returns
  api = {
    createDeal: jest.fn(async (fields) => { dealId += 1; made.set(String(dealId), fields); return { dealId: String(dealId) }; }),
    findDealsByReference: jest.fn(async () => ({ status: 'none', dealIds: [] })),
    getDeal: jest.fn(async (dealId) => ({ status: 'ok', deal: { ...made.get(String(dealId)), ID: String(dealId) } })), // read before a real production patient's Deal is adopted
  };
});

const run = (env = ALL_ON, extra = {}) => runDealWorker({ prisma, store, api, env, log, workerId: 'w', reportFailures: async () => 0, gateway: createDispatcher(), ...extra });
const sentReferences = () => api.createDeal.mock.calls.map(([fields]) => fields[REFERENCE_FIELD]);
const claimedIds = () => store.claim.mock.calls.map(([, c]) => c.id);
const oneOfEach = () => { add(1, PC); add(2, S); add(3, W); };

// ---- eligibility -----------------------------------------------------------------------------------------------------------------------------
describe('which services are served', () => {
  test.each([
    ['all three on', ALL_ON, [1, 2, 3]],
    ['Stretcher flag off', { ...ALL_ON, [S_FLAG]: 'false' }, [1, 3]],
    ['Wheelchair flag off', { ...ALL_ON, [W_FLAG]: '' }, [1, 2]],
    ['only Stretcher on', { ...BASE, [S_FLAG]: 'true' }, [2]],
    ['only Wheelchair on', { ...BASE, [W_FLAG]: 'true' }, [3]],
    ['only Private Charter on', { ...BASE, ...PC_ON }, [1]],
    ['an invalid Stretcher value disables Stretcher only', { ...ALL_ON, [S_FLAG]: 'TRUE' }, [1, 3]],
    ['an invalid Wheelchair value disables Wheelchair only', { ...ALL_ON, [W_FLAG]: 'yes' }, [1, 2]],
  ])('%s', async (_name, env, expected) => {
    oneOfEach();
    expect(await run(env)).toEqual({ active: true, claimed: expected.length });
    expect(claimedIds()).toEqual(expected);
    expect(sentReferences()).toEqual(expected.map(refOf));
    for (const id of [1, 2, 3].filter((n) => !expected.includes(n))) {
      expect(eventOf(id)).toMatchObject({ status: 'pending', attempts: 0, lastError: null, callStartedAt: null });
    }
  });

  test.each([
    ['the master switch off', { ...ALL_ON, BITRIX_SYNC_ENABLED: 'false' }],
    ['every service flag off', BASE],
  ])('%s: nothing is selected, claimed or sent', async (_name, env) => {
    oneOfEach();
    expect(await run(env)).toEqual({ active: false, claimed: 0 });
    expect(store.findCandidateIds).not.toHaveBeenCalled();
    expect(store.recoverExpiredLeases).not.toHaveBeenCalled();
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(events.map((e) => e.status)).toEqual(['pending', 'pending', 'pending']);
  });

  test.each([['test'], [''], ['unknown']])('the runtime profile "%s": no Commercial event is selected, claimed or sent', async (profile) => {
    add(2, S); add(3, W);
    expect(await run({ ...ALL_ON, BITRIX_DEAL_PROFILE: profile })).toMatchObject({ claimed: 0 });
    expect(queries.some((q) => q.values.includes(S) || q.values.includes(W))).toBe(false);
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(events.map((e) => e.status)).toEqual(['pending', 'pending']);
  });

  test('a disabled service becomes eligible later and is then sent once', async () => {
    add(2, S);
    await run({ ...ALL_ON, [S_FLAG]: 'false' });
    await run();
    await run();
    expect(sentReferences()).toEqual([refOf(2)]);
    expect(eventOf(2).status).toBe('completed');
  });

  test('a scoped pass (test tooling) serves Private Charter only', async () => {
    store.findCandidateIds = jest.fn(async () => []);
    await run(ALL_ON, { scope: { caseIds: [2] } });
    expect(store.findCandidateIds.mock.calls.map((c) => c[5])).toEqual([PC, PC]);
    expect(await run({ ...BASE, [S_FLAG]: 'true' }, { scope: { caseIds: [2] } })).toEqual({ active: false, claimed: 0 });
  });

  test('a Commercial Deal is built with the Commercial mapping, in Category 0 / NEW, and no Lead is made', async () => {
    add(2, S); add(3, W);
    await run();
    const [stretcher, wheelchair] = api.createDeal.mock.calls.map(([fields]) => fields);
    expect(stretcher).toMatchObject({ CATEGORY_ID: 0, STAGE_ID: 'NEW', TITLE: refOf(2), [REFERENCE_FIELD]: refOf(2), [REQUIRED_SERVICE]: [2848] });
    expect(wheelchair).toMatchObject({ CATEGORY_ID: 0, STAGE_ID: 'NEW', [REFERENCE_FIELD]: refOf(3), [REQUIRED_SERVICE]: [2850] });
    expect(cases.get(2).link).toMatchObject({ categoryId: '0', profile: 'actual', stageId: 'NEW', syncStatus: 'synced' });
    expect(createLead).not.toHaveBeenCalled();
  });
});

// ---- the backlog -----------------------------------------------------------------------------------------------------------------------------
describe('the Commercial backlog', () => {
  test('an old pending Wheelchair request on/after its own cutoff is still offered: age is never a reason, and Stretcher\'s cutoff never blocks it', async () => {
    add(3, W, { createdAt: new Date('2020-06-01') });
    await run({ ...ALL_ON, [CUTOFF_VAR]: '2029-06-01T00:00:00.000Z', [WHEELCHAIR_CUTOFF_VAR]: '2020-01-01T00:00:00.000Z' });
    expect(sentReferences()).toEqual([refOf(3)]);
    // Wheelchair binds its own BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM cutoff in production-data mode and is unaffected by BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM.
    expect(queries.find((q) => q.values.includes(W)).values.slice(-4, -1)).toEqual([1, new Date('2020-01-01T00:00:00.000Z'), new Date('2020-01-01T00:00:00.000Z')]);
  });

  const CLOSED = [
    ['a completed Case', { caseStatus: 'completed' }],
    ['a cancelled Case', { caseStatus: 'cancelled' }],
    ['a completed request', { requestStatus: 'completed' }],
    ['a cancelled request', { requestStatus: 'cancelled' }],
  ];

  test.each(CLOSED)('%s: a pending event is never claimed or sent', async (_name, over) => {
    add(2, S, over);
    add(3, W, over);
    expect(await run()).toEqual({ active: true, claimed: 0 });
    expect(api.createDeal).not.toHaveBeenCalled();
    expect([eventOf(2).status, eventOf(3).status]).toEqual(['pending', 'pending']);
  });

  test.each(CLOSED)('%s: an ambiguous event is still looked up, and one exact match is adopted without touching the Case', async (_name, over) => {
    add(2, S, { ...over, status: 'ambiguous', callStartedAt: 1 });
    add(3, W, { ...over, status: 'ambiguous', callStartedAt: 1 });
    const before = [2, 3].map((id) => [cases.get(id).status, cases.get(id).serviceRequest.status]);
    api.findDealsByReference.mockImplementation(async (reference) => ({ status: 'single', dealIds: [`90${reference.slice(3)}`], stageId: 'NEW' }));
    await run();
    expect([eventOf(2).status, eventOf(3).status]).toEqual(['completed', 'completed']);
    expect([cases.get(2).link.bitrixDealId, cases.get(3).link.bitrixDealId]).toEqual(['902', '903']);
    expect([2, 3].map((id) => [cases.get(id).status, cases.get(id).serviceRequest.status])).toEqual(before);
    expect(api.createDeal).not.toHaveBeenCalled();
  });

  test.each(CLOSED)('%s: an ambiguous event with no match after 24 hours, or several matches, goes to manual review', async (_name, over) => {
    add(2, S, { ...over, status: 'ambiguous', callStartedAt: 1 });
    add(3, W, { ...over, status: 'ambiguous', callStartedAt: 1 });
    eventOf(2).secondsSinceCall = RECONCILIATION_WINDOW_SECONDS;
    api.findDealsByReference.mockImplementation(async (reference) => (reference === refOf(2) ? { status: 'none', dealIds: [] } : { status: 'multiple', dealIds: ['1', '2'] }));
    await run();
    expect(eventOf(2).lastError).toBe('manual_review_required:no_match_after_waiting_period');
    expect(eventOf(3).lastError).toBe('manual_review_required:multiple_matching_deals');
    expect(api.createDeal).not.toHaveBeenCalled();
  });

  test.each([
    ['a test record', { patientName: 'ZZ-SYNTHETIC Patient' }],
    ['a closed test record', { patientName: 'ZZ-SYNTHETIC Patient', caseStatus: 'cancelled' }],
    ['an event stamped for the test pipeline', { profile: 'test' }],
  ])('%s is never claimed, in either status', async (_name, over) => {
    add(2, S, over);
    add(3, W, { ...over, status: 'ambiguous', callStartedAt: 1 });
    expect(await run()).toEqual({ active: true, claimed: 0 });
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(api.findDealsByReference).not.toHaveBeenCalled();
    expect([eventOf(2).status, eventOf(3).status]).toEqual(['pending', 'ambiguous']);
  });

  test.each([['commercialair'], ['commercialair_other'], ['ground'], [null], ['__proto__']])('the service key %p gets no query and no event', async (serviceKey) => {
    const db = { $queryRaw: jest.fn(), $queryRawUnsafe: jest.fn() };
    expect(await realStore.findCandidateIds(db, 'pending', 5, undefined, 'actual', serviceKey)).toEqual([]);
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  test('the Commercial statement: same lease, due, manual-review, profile, Lead and test-record conditions; no review step', async () => {
    const db = { $queryRaw: jest.fn(queryRaw) };
    await realStore.findCandidateIds(db, 'pending', 5, undefined, 'actual', W);
    const { sql, values } = queries[0];
    for (const part of ['o.next_attempt_at <= UTC_TIMESTAMP(3)', 'o.locked_until IS NULL', 'sr.bitrix_lead_id IS NULL', 'o.last_error NOT LIKE ?', "'$.profile')), 'test') = ?", 'sr.patient_name NOT LIKE ?']) {
      expect(sql).toContain(part);
    }
    expect(sql).not.toContain('review_status');
    // Last three before the limit are the Commercial activation cutoff (enforceCutoff, cutoff, cutoff); 0/null/null here because productionData defaults
    // to false, so no cutoff is enforced outside production-data mode regardless of what is configured.
    expect(values).toEqual(['bitrix.deal.create', 'case', 'pending', W, 'manual_review_required%', 'actual', 'ZZ-SYNTHETIC%', 0, 'E2E-TEST%', 0, null, 0, null, null, 5]);
  });

  test.each([
    ['given a Lead after it was selected', (c) => { c.serviceRequest.bitrixLeadId = 4; }],
    ['marked as a test and closed after an ambiguous selection', (c) => { c.serviceRequest.patientName = 'ZZ-SYNTHETIC X'; c.status = 'cancelled'; }, 'ambiguous'],
    ['closed after it was selected', (c) => { c.status = 'cancelled'; }],
    ['marked as a test record after it was selected', (c) => { c.serviceRequest.patientName = 'ZZ-SYNTHETIC X'; }],
    ['changed to the other Commercial service', (c) => { c.serviceRequest.serviceKey = W; }],
  ])('a Case %s is not sent, looked up, failed or completed', async (_name, change, status = 'pending') => {
    add(2, S, { status, callStartedAt: status === 'ambiguous' ? 1 : null });
    const original = store.claim.getMockImplementation();
    store.claim.mockImplementation(async (db, options) => { const claim = await original(db, options); change(cases.get(2)); return claim; });
    await run();
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(api.findDealsByReference).not.toHaveBeenCalled();
    expect(store.markExternalCallStarted).not.toHaveBeenCalled();
    expect(store.writeResult).not.toHaveBeenCalled();
  });
});

// ---- the Commercial Stretcher activation cutoff (Stretcher only; Wheelchair and Private Charter are unaffected) -------------------------------
describe('the Commercial Stretcher activation cutoff', () => {
  const noCutoff = { ...ALL_ON, [CUTOFF_VAR]: undefined };

  test('missing cutoff: a production-data Stretcher pending event fails closed; Wheelchair is unaffected', async () => {
    add(2, S); add(3, W);
    expect(await run(noCutoff)).toEqual({ active: true, claimed: 1 });
    expect(claimedIds()).toEqual([3]); // the Stretcher event is never even claimed: the candidate query already excludes it
    expect(sentReferences()).toEqual([refOf(3)]);
    expect(eventOf(2)).toMatchObject({ status: 'pending', attempts: 0, lastError: null, callStartedAt: null });
  });

  test('an invalid cutoff value (not an exact ISO UTC instant with milliseconds) fails closed the same as a missing one', async () => {
    add(2, S);
    await run({ ...ALL_ON, [CUTOFF_VAR]: '2020-01-01' }); // no time of day: rejected by the exact format
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(eventOf(2)).toMatchObject({ status: 'pending', attempts: 0 });
  });

  test('a request created before the cutoff is not offered; the same request on/after the cutoff is offered', async () => {
    const env = { ...ALL_ON, [CUTOFF_VAR]: '2025-06-01T00:00:00.000Z' };
    add(2, S, { createdAt: new Date('2025-05-31T23:59:59.999Z') });
    expect(await run(env)).toEqual({ active: true, claimed: 0 }); // never even claimed: the candidate query already excludes it
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(eventOf(2)).toMatchObject({ status: 'pending', attempts: 0 });

    events = []; cases = new Map();
    add(2, S, { createdAt: new Date('2025-06-01T00:00:00.000Z') }); // exactly the cutoff instant: on/after, so eligible
    await run(env);
    expect(sentReferences()).toEqual([refOf(2)]);
  });

  test('an ambiguous Stretcher event is still looked up and reconciled, cutoff configured or not', async () => {
    add(2, S, { status: 'ambiguous', callStartedAt: 1, createdAt: new Date('2000-01-01') });
    api.findDealsByReference.mockImplementation(async (reference) => ({ status: 'single', dealIds: [`90${reference.slice(3)}`], stageId: 'NEW' }));
    await run(noCutoff);
    expect(eventOf(2).status).toBe('completed');
    expect(cases.get(2).link.bitrixDealId).toBe('902');
    expect(api.createDeal).not.toHaveBeenCalled();
  });

  test('outside production-data mode the cutoff is never enforced, missing or not: the existing E2E-TEST rules are unchanged', async () => {
    add(2, S, { patientName: 'E2E-TEST RUN-20261127-001', createdAt: new Date('2000-01-01') });
    const dev = { ...BASE, [S_FLAG]: 'true', NODE_ENV: undefined, BITRIX_PRODUCTION_DATA_ENABLED: undefined, DATABASE_URL: undefined, [CUTOFF_VAR]: undefined, BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-001' };
    await run(dev);
    expect(sentReferences()).toEqual([refOf(2)]);
  });

  test('the scoped (single-event dispatch) candidate statement carries the same cutoff clause and parameters as the normal one', async () => {
    const db = { $queryRawUnsafe: jest.fn(async () => []) };
    await realStore.findCandidateIds(db, 'pending', 5, { caseIds: [2], eventIds: [2] }, 'actual', S, true, null, [], { [CUTOFF_VAR]: '2025-06-01T00:00:00.000Z' });
    const [sql, ...values] = db.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain("AND (o.status = 'ambiguous' OR ? = 0 OR (? IS NOT NULL AND sr.created_at >= ?))");
    expect(values.slice(11, 14)).toEqual([1, new Date('2025-06-01T00:00:00.000Z'), new Date('2025-06-01T00:00:00.000Z')]);
  });

  test('createFlow revalidates the cutoff before crm.deal.add even if an ineligible event is somehow claimed (defence in depth)', async () => {
    add(2, S, { createdAt: new Date('2000-01-01') }); // older than any cutoff that will be configured
    store.findCandidateIds = jest.fn(async (_db, status, _limit, _scope, _profile, serviceKey) => (status === 'pending' && serviceKey === S ? [2] : []));
    expect(await run({ ...ALL_ON, [CUTOFF_VAR]: '2025-06-01T00:00:00.000Z' })).toEqual({ active: true, claimed: 1 });
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(store.markExternalCallStarted).not.toHaveBeenCalled();
    // Claimed (the lease is taken) but nothing is sent or written: the event is left as it is, so it returns to pending once the lease expires.
    expect(eventOf(2)).toMatchObject({ status: 'processing', attempts: 1 });
    expect(log.warn.mock.calls.some((c) => c[0].includes('commercial_stretcher'))).toBe(true);
  });
});

// ---- the Commercial Wheelchair activation cutoff (Wheelchair only; Stretcher and Private Charter are unaffected) ----------------------------
describe('the Commercial Wheelchair activation cutoff', () => {
  const noWheelchairCutoff = { ...ALL_ON, [WHEELCHAIR_CUTOFF_VAR]: undefined };

  test('missing cutoff: a production-data Wheelchair pending event fails closed; Stretcher is unaffected', async () => {
    add(2, S); add(3, W);
    expect(await run(noWheelchairCutoff)).toEqual({ active: true, claimed: 1 });
    expect(claimedIds()).toEqual([2]); // the Wheelchair event is never even claimed: the candidate query already excludes it
    expect(sentReferences()).toEqual([refOf(2)]);
    expect(eventOf(3)).toMatchObject({ status: 'pending', attempts: 0, lastError: null, callStartedAt: null });
  });

  test.each([
    [''],
    ['2020-01-01'],
    ['2020-01-01T00:00:00Z'],
  ])('an invalid cutoff value (%j) fails closed the same as a missing one', async (badValue) => {
    add(3, W);
    await run({ ...ALL_ON, [WHEELCHAIR_CUTOFF_VAR]: badValue });
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(eventOf(3)).toMatchObject({ status: 'pending', attempts: 0 });
  });

  test('a Wheelchair request created before the cutoff is blocked; requests at or after the cutoff are eligible', async () => {
    const env = { ...ALL_ON, [WHEELCHAIR_CUTOFF_VAR]: '2025-06-01T00:00:00.000Z' };
    add(3, W, { createdAt: new Date('2025-05-31T23:59:59.999Z') });
    expect(await run(env)).toEqual({ active: true, claimed: 0 });
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(eventOf(3)).toMatchObject({ status: 'pending', attempts: 0 });

    events = []; cases = new Map();
    add(3, W, { createdAt: new Date('2025-06-01T00:00:00.000Z') }); // exactly at cutoff
    await run(env);
    expect(sentReferences()).toEqual([refOf(3)]);

    events = []; cases = new Map();
    api.createDeal.mockClear();
    add(4, W, { createdAt: new Date('2025-06-01T00:00:00.001Z') }); // after cutoff
    await run(env);
    expect(sentReferences()).toEqual([refOf(4)]);
  });

  test('an ambiguous Wheelchair event remains reconciliation-only, cutoff configured or not and even if pre-cutoff', async () => {
    add(3, W, { status: 'ambiguous', callStartedAt: 1, createdAt: new Date('2000-01-01') });
    api.findDealsByReference.mockImplementation(async (reference) => ({ status: 'single', dealIds: [`90${reference.slice(3)}`], stageId: 'NEW' }));
    await run(noWheelchairCutoff);
    expect(eventOf(3).status).toBe('completed');
    expect(cases.get(3).link.bitrixDealId).toBe('903');
    expect(api.createDeal).not.toHaveBeenCalled();
  });

  test('outside production-data mode the Wheelchair cutoff is never enforced, missing or not: non-production E2E behavior is unchanged', async () => {
    add(3, W, { patientName: 'E2E-TEST RUN-20261127-001', createdAt: new Date('2000-01-01') });
    const dev = { ...BASE, [W_FLAG]: 'true', NODE_ENV: undefined, BITRIX_PRODUCTION_DATA_ENABLED: undefined, DATABASE_URL: undefined, [WHEELCHAIR_CUTOFF_VAR]: undefined, BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-001' };
    await run(dev);
    expect(sentReferences()).toEqual([refOf(3)]);
    expect(queries.find((q) => q.values.includes(W)).values.slice(-4, -1)).toEqual([0, null, null]);
  });

  test('the scoped (single-event dispatch) candidate statement for Wheelchair carries the same cutoff clause and parameters', async () => {
    const db = { $queryRawUnsafe: jest.fn(async () => []) };
    await realStore.findCandidateIds(db, 'pending', 5, { caseIds: [3], eventIds: [3] }, 'actual', W, true, null, [], { [WHEELCHAIR_CUTOFF_VAR]: '2025-06-01T00:00:00.000Z' });
    const [sql, ...values] = db.$queryRawUnsafe.mock.calls[0];
    expect(sql).toContain("AND (o.status = 'ambiguous' OR ? = 0 OR (? IS NOT NULL AND sr.created_at >= ?))");
    expect(values.slice(11, 14)).toEqual([1, new Date('2025-06-01T00:00:00.000Z'), new Date('2025-06-01T00:00:00.000Z')]);
  });

  test('createFlow revalidates the Wheelchair cutoff before crm.deal.add even if a pre-cutoff event is somehow claimed (defence in depth)', async () => {
    add(3, W, { createdAt: new Date('2000-01-01') });
    store.findCandidateIds = jest.fn(async (_db, status, _limit, _scope, _profile, serviceKey) => (status === 'pending' && serviceKey === W ? [3] : []));
    expect(await run({ ...ALL_ON, [WHEELCHAIR_CUTOFF_VAR]: '2025-06-01T00:00:00.000Z' })).toEqual({ active: true, claimed: 1 });
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(store.markExternalCallStarted).not.toHaveBeenCalled();
    expect(store.writeResult).not.toHaveBeenCalled();
    expect(eventOf(3)).toMatchObject({ status: 'processing', attempts: 1 });
    expect(log.warn.mock.calls.some((c) => c[0].includes('commercial_wheelchair'))).toBe(true);
  });
});

// ---- the REAL Deal API client, with a stand-in network: the switch checked is the one of the service that is calling ---------------------------
describe('the real Deal API client', () => {
  const realApi = jest.requireActual('../../src/modules/bitrix/bitrix-deal.api');
  const WEBHOOK = { BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/not-a-token/' };
  const flagOf = { [S]: S_FLAG, [W]: W_FLAG };
  let sent;
  const network = (result) => async (url, options) => {
    const method = url.split('/').pop();
    sent.push(method);
    return { status: 200, ok: true, text: async () => JSON.stringify({ result: result(method, JSON.parse(options.body)) }) };
  };
  const withNetwork = (fetchImpl) => ({
    createDeal: (fields, options) => realApi.createDeal(fields, { ...options, fetchImpl }),
    findDealsByReference: (reference, options) => realApi.findDealsByReference(reference, { ...options, fetchImpl }),
    getDeal: (dealId, options) => realApi.getDeal(dealId, { ...options, fetchImpl }),
  });
  const found = (method, body) => {
    if (method === 'crm.deal.add.json') return 777;
    if (method === 'crm.deal.get.json') return { ID: '9001' };
    return [{ ID: '9001', CATEGORY_ID: '0', STAGE_ID: 'NEW', [REFERENCE_FIELD]: body.filter[`=${REFERENCE_FIELD}`] }];
  };
  beforeEach(() => { sent = []; });

  test.each([[S], [W]])('%s: creation works with the Private Charter flag OFF and its own flag ON', async (key) => {
    add(2, key);
    api = withNetwork(network(found));
    await run({ ...BASE, ...WEBHOOK, [flagOf[key]]: 'true' });
    expect(sent).toEqual(['crm.deal.add.json']);
    expect(eventOf(2)).toMatchObject({ status: 'completed', lastError: null });
    expect(cases.get(2).link.bitrixDealId).toBe('777');
  });

  test.each([[S], [W]])('%s: the lookup of an ambiguous event works with the Private Charter flag OFF', async (key) => {
    add(2, key, { status: 'ambiguous', callStartedAt: 1 });
    api = withNetwork(network(found));
    await run({ ...BASE, ...WEBHOOK, [flagOf[key]]: 'true' });
    expect(sent).toEqual(['crm.deal.list.json', 'crm.deal.get.json']); // configured production reads the Deal before adopting it
    expect(eventOf(2).status).toBe('completed');
    expect(cases.get(2).link.bitrixDealId).toBe('9001');
  });

  const options = (env, serviceKey) => ({ env: { ...WEBHOOK, ...env }, fetchImpl: network(() => 5), ...(serviceKey !== undefined && { serviceKey }) });
  const PC_FLAG_ONLY = { BITRIX_SYNC_ENABLED: 'true', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true' };

  test.each([
    ['the other service\'s flag only', { ...BASE, [W_FLAG]: 'true' }, S],
    ['the Private Charter flag only', { ...BASE, ...PC_ON }, S],
    ['an invalid flag value', { ...BASE, [S_FLAG]: 'TRUE' }, S],
    ['the master switch off', { ...ALL_ON, BITRIX_SYNC_ENABLED: 'false' }, S],
    ['the test profile', { ...ALL_ON, BITRIX_DEAL_PROFILE: 'test' }, W],
    ['no profile', { ...ALL_ON, BITRIX_DEAL_PROFILE: '' }, W],
    ['an unknown service key', ALL_ON, 'commercialair'],
    ['only Commercial flags, for Private Charter named', { ...BASE, [S_FLAG]: 'true', [W_FLAG]: 'true' }, PC],
    ['only Commercial flags, for a call naming no service', { ...BASE, [S_FLAG]: 'true', [W_FLAG]: 'true' }, undefined],
  ])('refused before anything is sent: %s', async (_name, env, serviceKey) => {
    await expect(realApi.createDeal({}, options(env, serviceKey))).rejects.toMatchObject({ outcome: 'definitive', code: 'switch_off' });
    expect(await realApi.findDealsByReference('HC-1', { ...options(env, serviceKey), profile: ACTUAL_PROFILE })).toEqual({ status: 'uncertain', dealIds: [], reason: 'switch_off' });
    expect(sent).toEqual([]);
  });

  test.each([[undefined], [PC]])('Private Charter (serviceKey %p) is checked as before: master switch and its own flag, whatever the profile', async (serviceKey) => {
    expect(await realApi.createDeal({}, options(PC_FLAG_ONLY, serviceKey))).toEqual({ dealId: '5' });
    expect(sent).toEqual(['crm.deal.add.json']);
  });
});

// ---- fairness and isolation ------------------------------------------------------------------------------------------------------------------
describe('fair processing', () => {
  test.each([[PC, 5], [S, 3]])('%s: how many failed lookups in a row one pass makes (only Commercial stops early)', async (key, lookups) => {
    for (let id = 1; id <= 5; id += 1) {
      add(id, key);
      Object.assign(eventOf(id), { status: 'ambiguous', attempts: 1, callStarted: Date.now() });
    }
    api.findDealsByReference.mockResolvedValue({ status: 'uncertain', dealIds: [], reason: 'timeout' });
    await run();
    expect(api.findDealsByReference).toHaveBeenCalledTimes(lookups);
  });

  test('a large Commercial backlog takes nothing from Private Charter: each service has its own batch, Private Charter first', async () => {
    for (let id = 1; id <= 40; id += 1) add(id, S);
    for (let id = 41; id <= 60; id += 1) add(id, W);
    for (let id = 61; id <= 68; id += 1) add(id, PC);
    expect(await run()).toEqual({ active: true, claimed: 3 * BATCH_SIZE });
    expect(claimedIds()).toEqual([61, 62, 63, 64, 65, 1, 2, 3, 4, 5, 41, 42, 43, 44, 45]);
    expect(BATCH_SIZE).toBe(5); // the Private Charter batch is what it was
    expect(store.findCandidateIds.mock.calls.map((c) => [c[1], c[2], c[5]])).toEqual(
      [PC, S, W].flatMap((key) => [['pending', BATCH_SIZE, key], ['ambiguous', BATCH_SIZE, key]]),
    );
  });

  test.each([[PC], [S], [W]])('a failing candidate query for %s does not stop the other two', async (broken) => {
    oneOfEach();
    store.findCandidateIds.mockImplementation(async (...args) => { if (args[5] === broken) throw new Error('db'); return realStore.findCandidateIds(...args); });
    if (broken === PC) await expect(run()).rejects.toThrow('db'); // Private Charter's failure still fails the pass, as before
    else expect(await run()).toEqual({ active: true, claimed: 2 });
    expect(api.createDeal).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining(`${broken}: unexpected Error`));
  });

  test.each([
    ['a mapping problem', () => { cases.get(2).serviceRequest.patientContact = '98765'; }],
    ['a definitive refusal', () => { api.createDeal.mockImplementation(async (fields) => { if (fields[REFERENCE_FIELD] === refOf(2)) throw new BitrixDealCallError('definitive', 'bitrix_error', 'x'); made.set(fields[REFERENCE_FIELD].slice(3), fields); return { dealId: fields[REFERENCE_FIELD].slice(3) }; }); }],
    ['an unexpected error', () => { const find = prisma.case.findUnique.getMockImplementation(); prisma.case.findUnique.mockImplementation(async (q) => { if (q.where.id === 2) throw new Error('db'); return find(q); }); }],
  ])('%s in Stretcher leaves Private Charter and Wheelchair processing', async (_name, arrange) => {
    oneOfEach();
    arrange();
    await run();
    expect(eventOf(1).status).toBe('completed');
    expect(eventOf(3).status).toBe('completed');
    expect(eventOf(2).status).not.toBe('completed');
  });

  test('the circuit breaker is shared: once it opens, nothing more is claimed for any service', async () => {
    oneOfEach();
    const gateway = createDispatcher();
    api.createDeal.mockImplementation(async () => { gateway.report('blocking'); gateway.report('blocking'); return { dealId: '9' }; });
    expect(await run(ALL_ON, { gateway })).toEqual({ active: true, claimed: 1, paused: 'circuit_open' });
    expect([eventOf(2).status, eventOf(3).status]).toEqual(['pending', 'pending']);
  });
});

// ---- reconciliation of ambiguous creations ---------------------------------------------------------------------------------------------------
describe('Commercial reconciliation', () => {
  const ambiguous = (id, key, over = {}) => add(id, key, { status: 'ambiguous', callStartedAt: 1, ...over });

  test.each([[S], [W]])('%s: exactly one match, searched in Category 0 by the Case reference field, is adopted', async (key) => {
    ambiguous(2, key);
    api.findDealsByReference.mockResolvedValue({ status: 'single', dealIds: ['9001'], stageId: 'NEW' });
    await run();
    expect(api.findDealsByReference).toHaveBeenCalledWith(refOf(2), { env: ALL_ON, serviceKey: key, profile: ACTUAL_PROFILE });
    expect(ACTUAL_PROFILE).toMatchObject({ categoryId: 0, referenceField: REFERENCE_FIELD });
    expect(eventOf(2).status).toBe('completed');
    expect(cases.get(2).link).toMatchObject({ bitrixDealId: '9001', syncStatus: 'synced' });
    expect(api.createDeal).not.toHaveBeenCalled();
  });

  test('several matches go to manual review', async () => {
    ambiguous(2, S);
    api.findDealsByReference.mockResolvedValue({ status: 'multiple', dealIds: ['1', '2'] });
    await run();
    expect(eventOf(2)).toMatchObject({ status: 'ambiguous', lastError: 'manual_review_required:multiple_matching_deals' });
    expect(api.createDeal).not.toHaveBeenCalled();
  });

  test.each([['none'], ['uncertain']])('"%s" inside the 24 hours: look again later; past them: manual review; never another Deal', async (status) => {
    expect(RECONCILIATION_WINDOW_SECONDS).toBe(24 * 60 * 60);
    ambiguous(2, S);
    api.findDealsByReference.mockResolvedValue({ status, dealIds: [] });
    eventOf(2).secondsSinceCall = RECONCILIATION_WINDOW_SECONDS - 1;
    await run();
    expect(eventOf(2).lastError).toMatch(/^reconciling:/);
    eventOf(2).secondsSinceCall = RECONCILIATION_WINDOW_SECONDS;
    await run();
    expect(eventOf(2).lastError).toMatch(/^manual_review_required:.*_after_waiting_period$/);
    await run();
    expect(api.findDealsByReference).toHaveBeenCalledTimes(2);
    expect(api.createDeal).not.toHaveBeenCalled();
  });

  test('a lost response is followed by a lookup only, never a second creation', async () => {
    add(2, S);
    api.createDeal.mockRejectedValue(new BitrixDealCallError('ambiguous', 'timeout', 'x'));
    await run();
    await run();
    expect(api.createDeal).toHaveBeenCalledTimes(1);
    expect(api.findDealsByReference).toHaveBeenCalled();
  });

  test.each([
    ['the service flag is off', { ...ALL_ON, [S_FLAG]: 'false' }],
    ['the profile is not actual', { ...ALL_ON, BITRIX_DEAL_PROFILE: 'test' }],
    ['the master switch is off', { ...ALL_ON, BITRIX_SYNC_ENABLED: 'false' }],
  ])('nothing is reconciled while %s', async (_name, env) => {
    ambiguous(2, S);
    await run(env);
    expect(api.findDealsByReference).not.toHaveBeenCalled();
    expect(eventOf(2)).toMatchObject({ status: 'ambiguous', attempts: 0 });
  });

  test.each([
    ['uncertain answers', () => ({ status: 'uncertain', dealIds: [], reason: 'timeout' })],
    ['errors', () => { throw new Error('down'); }],
  ])('failures are counted per service: %s stop that service only', async (_name, failure) => {
    for (let id = 1; id <= 5; id += 1) ambiguous(id, PC);
    for (let id = 11; id <= 15; id += 1) ambiguous(id, S);
    ambiguous(21, W);
    api.findDealsByReference.mockImplementation(async (reference) => {
      const id = Number(reference.slice(3));
      return id >= 11 && id <= 15 ? failure() : { status: 'single', dealIds: [String(1000 + id)], stageId: 'NEW' };
    });
    await run();
    expect(MAX_CONSECUTIVE_LOOKUP_FAILURES).toBe(3);
    expect(claimedIds()).toEqual([1, 2, 3, 4, 5, 11, 12, 13, 21]);
    expect(eventOf(21).status).toBe('completed');
    expect(eventOf(14)).toMatchObject({ status: 'ambiguous', attempts: 0 });
  });

  test('a Commercial service that keeps failing does not shorten Private Charter reconciliation, and a clean answer resets the count', async () => {
    for (let id = 1; id <= 5; id += 1) ambiguous(id, PC);
    for (let id = 11; id <= 15; id += 1) ambiguous(id, W);
    const uncertain = new Set([1, 2, 4, 5]);
    api.findDealsByReference.mockImplementation(async (reference) => {
      const id = Number(reference.slice(3));
      return id > 10 || uncertain.has(id) ? { status: 'uncertain', dealIds: [] } : { status: 'none', dealIds: [] };
    });
    await run();
    expect(claimedIds()).toEqual([1, 2, 3, 4, 5, 11, 12, 13]); // Private Charter: never three failures in a row, so all five
  });
});

// ---- the E2E-TEST marker for Commercial Deal creation --------------------------------------------------------------------------------------
describe('Commercial Deal creation outside explicitly configured production needs the E2E-TEST marker', () => {
  const REAL = 'Asha Rao';
  const PRODUCTION = {
    NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_prod',
    BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM: '2020-01-01T00:00:00.000Z',
    BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM: '2020-01-01T00:00:00.000Z',
  };
  const real = (id, key, over = {}) => add(id, key, { patientName: REAL, ...over });
  // A development environment (no production settings) with the server-side identity of one E2E run, and the record that carries it.
  const RUN_NAME = 'E2E-TEST RUN-20261127-001';
  const DEV = { NODE_ENV: undefined, BITRIX_PRODUCTION_DATA_ENABLED: undefined, DATABASE_URL: undefined, BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-001' };
  const inDevelopment = (env = {}) => run({ ...ALL_ON, ...DEV, ...env });
  const marked = (id, key) => add(id, key, { patientName: RUN_NAME });

  test.each([
    ['development', {}],
    ['NODE_ENV production alone', { NODE_ENV: 'production', DATABASE_URL: PRODUCTION.DATABASE_URL }],
    ['the production switch alone', { BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: PRODUCTION.DATABASE_URL }],
    ['both, on a development database', { ...PRODUCTION, DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/humancare_dev' }],
    ['both, on humancare_worldwide_dev', { ...PRODUCTION, DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/humancare_worldwide_dev' }],
  ])('%s: a real patient is neither claimed nor sent; the marked record is', async (_name, env) => {
    real(2, S); real(3, W); marked(4, S);
    await inDevelopment(env);
    expect(claimedIds()).toEqual([4]);
    expect(sentReferences()).toEqual([refOf(4)]);
    for (const id of [2, 3]) expect(eventOf(id)).toMatchObject({ status: 'pending', attempts: 0, lastError: null, callStartedAt: null });
  });

  test('configured production sends eligible real patients, still only for a switched-on service', async () => {
    real(2, S); real(3, W);
    await run({ ...ALL_ON, ...PRODUCTION, [W_FLAG]: 'false' });
    expect(sentReferences()).toEqual([refOf(2)]);
    await run({ ...ALL_ON, ...PRODUCTION, BITRIX_SYNC_ENABLED: 'false' });
    expect(api.createDeal).toHaveBeenCalledTimes(1);
    expect(eventOf(3)).toMatchObject({ status: 'pending', attempts: 0 });
  });

  test('unmarked records do not fill the batch ahead of a marked one', async () => {
    for (let id = 1; id <= BATCH_SIZE + 1; id += 1) real(id, S);
    marked(50, S);
    await inDevelopment();
    expect(claimedIds()).toEqual([50]);
  });

  test('a record whose marker is gone after selection is not sent, failed or completed', async () => {
    marked(2, S);
    const original = store.claim.getMockImplementation();
    store.claim.mockImplementation(async (db, options) => { const claim = await original(db, options); cases.get(2).serviceRequest.patientName = 'e2e-test lower case'; return claim; });
    await inDevelopment();
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(store.markExternalCallStarted).not.toHaveBeenCalled();
    expect(store.writeResult).not.toHaveBeenCalled();
    expect(log.warn.mock.calls.some((c) => c[0].includes('test_marker_required'))).toBe(true);
  });

  test('in development an ambiguous creation of a record that is not this run\'s is not even claimed', async () => {
    real(2, S, { status: 'ambiguous', callStartedAt: 1 });
    await inDevelopment();
    expect(claimedIds()).toEqual([]);
    expect(api.findDealsByReference).not.toHaveBeenCalled();
    expect(api.createDeal).not.toHaveBeenCalled();
  });

  // One run among older E2E records of both travel types, pending and ambiguous: only the exact name is ever offered.
  const crowd = () => {
    const others = [
      'E2E-TEST Asha Rao', 'E2E-TEST RUN-20261127-002', 'E2E-TEST RUN-20261127-0010', 'e2e-test run-20261127-001', 'E2E-TEST RUN-20261127-001 ', 'E2E-TEST',
    ];
    others.forEach((patientName, i) => add(i + 1, i % 2 ? W : S, { patientName })); // older ids: ahead of the run's record in the batch
    add(20, S, { patientName: 'E2E-TEST Asha Rao', status: 'ambiguous', callStartedAt: 1 });
    real(21, W, { status: 'ambiguous', callStartedAt: 1 });
    marked(50, S);
    return [1, 2, 3, 4, 5, 6, 20, 21];
  };
  const untouchedRecords = (ids) => ids.forEach((id) => expect(eventOf(id)).toMatchObject({ attempts: 0, lastError: null, status: id >= 20 ? 'ambiguous' : 'pending' }));

  test('only the current run\'s exact patient name is claimed; every other record keeps its attempts, lease and status, pass after pass', async () => {
    const others = crowd();
    for (let pass = 0; pass < 12; pass += 1) await inDevelopment(); // more passes than the claim limit that would have failed them
    expect(claimedIds()).toEqual([50]);
    expect(sentReferences()).toEqual([refOf(50)]);
    expect(api.findDealsByReference).toHaveBeenCalledTimes(1); // the look-up before the one creation
    untouchedRecords(others);
  });

  test.each([[undefined], [''], ['Asha Rao']])('with the run id %p nothing at all is claimed', async (runId) => {
    const others = crowd();
    await inDevelopment({ BITRIX_COMMERCIAL_E2E_RUN_ID: runId });
    expect(claimedIds()).toEqual([]);
    untouchedRecords([...others]);
    expect(eventOf(50)).toMatchObject({ status: 'pending', attempts: 0 });
  });

  test('the statement carries the exact name (BINARY) in development, and switches the condition off in configured production', async () => {
    marked(2, S);
    await inDevelopment();
    const development = queries.find((q) => q.values.includes(S));
    expect(development.sql).toContain('(? = 1 OR BINARY sr.patient_name = ?)');
    expect(development.values.slice(-6, -4)).toEqual([0, RUN_NAME]);
    queries.length = 0;
    await run({ ...ALL_ON, ...PRODUCTION });
    expect(queries.find((q) => q.values.includes(S)).values.slice(-6, -4)).toEqual([1, null]);
  });

  test('Private Charter creation is unchanged', async () => {
    real(1, PC);
    await run();
    expect(sentReferences()).toEqual([refOf(1)]);
  });
});

// ---- Commercial Stretcher live production E2E allowlist (Step 3) ------------------------------------------------------------------------------
describe('Commercial Stretcher live production E2E allowlist', () => {
  const LIVE_ENV = (over = {}) => ({
    ...ALL_ON,
    BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'false',
    BITRIX_COMMERCIAL_E2E_RUN_ID: undefined,
    NODE_ENV: 'production',
    BITRIX_PRODUCTION_DATA_ENABLED: undefined,
    DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_prod',
    BITRIX_COMMERCIAL_LIVE_E2E_TARGETS: '2:102',
    BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ...over,
  });

  test('candidate SQL uses parameterised pair matching, collation-safe marker exclusions, and never runs for scoped/PC/Wheelchair/productionData', async () => {
    add(2, S, { patientName: 'Asha Rao' });
    add(3, W, { patientName: 'Asha Rao', request: { id: 2, userId: 102 } });
    add(4, PC, { patientName: 'Asha Rao', request: { id: 2, userId: 102 } });
    const targets = [{ requestId: 2, userId: 102 }];

    expect(await realStore.findCandidateIds(prisma, 'pending', 5, undefined, 'actual', S, false, null, targets)).toEqual([2]);
    const unsafeCall = queries.find((q) => q.sql.includes('UPPER(TRIM(sr.patient_name)) NOT LIKE ?'));
    expect(unsafeCall).toBeDefined();
    expect(unsafeCall.sql).toContain("TRIM(sr.patient_name) <> ''");
    expect(unsafeCall.sql).toContain('(sr.id = ? AND sr.user_id = ?)');
    expect(unsafeCall.sql).not.toContain('102');
    expect(unsafeCall.values).toEqual([
      'bitrix.deal.create', 'case', 'pending', S, 'manual_review_required%', 'actual', 'ZZ-SYNTHETIC%', 'E2E-TEST%', 2, 102, 5,
    ]);

    prisma.$queryRawUnsafe.mockClear();
    expect(await realStore.findCandidateIds(prisma, 'pending', 5, { caseIds: [2], eventIds: [2] }, 'actual', S, false, null, targets)).toEqual([]);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1); // only findScopedCommercialCandidateIds, not live-target
    prisma.$queryRawUnsafe.mockClear();

    await realStore.findCandidateIds(prisma, 'pending', 5, undefined, 'actual', W, false, null, targets);
    await realStore.findCandidateIds(prisma, 'pending', 5, undefined, 'actual', PC, false, null, targets);
    await realStore.findCandidateIds(prisma, 'pending', 5, undefined, 'actual', S, true, null, targets);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  test.each([
    ['empty array', []],
    ['more than 3 targets', [{ requestId: 1, userId: 1 }, { requestId: 2, userId: 2 }, { requestId: 3, userId: 3 }, { requestId: 4, userId: 4 }]],
    ['duplicate pairs', [{ requestId: 2, userId: 102 }, { requestId: 2, userId: 102 }]],
    ['zero requestId', [{ requestId: 0, userId: 102 }]],
    ['negative userId', [{ requestId: 2, userId: -1 }]],
    ['non-integer requestId', [{ requestId: 2.5, userId: 102 }]],
    ['string userId', [{ requestId: 2, userId: '102' }]],
    ['null entry', [null]],
  ])('rejects malformed live targets (%s) without querying $queryRawUnsafe', async (_name, badTargets) => {
    add(2, S, { patientName: 'Asha Rao' });
    expect(await realStore.findCandidateIds(prisma, 'pending', 5, undefined, 'actual', S, false, null, badTargets)).toEqual([]);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  test('a live target is still selected when ordinary E2E candidates fill the batch', async () => {
    const RUN_NAME = 'E2E-TEST RUN-20261127-001';
    for (let id = 1; id <= BATCH_SIZE; id += 1) add(id, S, { patientName: RUN_NAME });
    add(50, S, { patientName: 'Asha Rao' });
    const ids = await realStore.findCandidateIds(prisma, 'pending', BATCH_SIZE, undefined, 'actual', S, false, RUN_NAME, [{ requestId: 50, userId: 150 }]);
    expect(ids).toHaveLength(BATCH_SIZE);
    expect(ids).toContain(50);
    expect(ids[0]).toBe(50);
  });

  test('exact allowlisted Stretcher target creates one Deal without BITRIX_COMMERCIAL_E2E_RUN_ID, and non-targets are untouched', async () => {
    add(2, S, { patientName: 'Asha Rao' }); // target 2:102
    add(3, S, { patientName: 'Priya Nair' }); // wrong request
    add(4, S, { patientName: 'Asha Rao', request: { id: 2, userId: 999 } }); // wrong owner
    add(5, S, { patientName: 'Asha Rao', request: { id: 102, userId: 2 } }); // swapped IDs
    add(6, S, { patientName: '  e2e-test asha', request: { id: 2, userId: 102 } }); // lowercase padded E2E marker
    add(7, S, { patientName: '  zz-synthetic 1', request: { id: 2, userId: 102 } }); // lowercase padded ZZ-SYNTHETIC
    add(8, S, { patientName: '   ', request: { id: 2, userId: 102 } }); // blank name
    add(9, W, { patientName: 'Asha Rao', request: { id: 2, userId: 102 } }); // Wheelchair
    add(10, PC, { patientName: 'Asha Rao', request: { id: 2, userId: 102 } }); // Private Charter

    let inTx = false;
    const origTx = prisma.$transaction.getMockImplementation();
    prisma.$transaction.mockImplementation(async (cb) => { inTx = true; try { return await origTx(cb); } finally { inTx = false; } });
    api.findDealsByReference.mockImplementation(async () => { expect(inTx).toBe(false); return { status: 'none', dealIds: [] }; });
    api.createDeal.mockImplementation(async () => { expect(inTx).toBe(false); return { dealId: '501' }; });

    const res = await run(LIVE_ENV());
    expect(res).toEqual({ active: true, claimed: 1 });
    expect(claimedIds()).toEqual([2]);
    expect(api.findDealsByReference).toHaveBeenCalledTimes(1);
    expect(store.markExternalCallStarted).toHaveBeenCalledTimes(1);
    expect(api.createDeal).toHaveBeenCalledTimes(1);
    expect(eventOf(2)).toMatchObject({ status: 'completed', lastError: null });
    expect(cases.get(2).link).toMatchObject({ bitrixDealId: '501', categoryId: '0', stageId: 'NEW', syncStatus: 'synced' });
    for (const id of [3, 4, 5, 6, 7, 8, 9, 10]) expect(eventOf(id)).toMatchObject({ status: 'pending', attempts: 0, callStartedAt: null });
  });

  test('an expired allowlist target is neither claimed nor sent', async () => {
    add(2, S, { patientName: 'Asha Rao' });
    await run(LIVE_ENV({ BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: new Date(Date.now() - 1000).toISOString() }));
    expect(claimedIds()).toEqual([]);
    expect(api.createDeal).not.toHaveBeenCalled();
  });

  test('an ambiguous allowlisted Stretcher event remains lookup-only and never creates a second Deal', async () => {
    add(2, S, { patientName: 'Asha Rao', status: 'ambiguous', callStartedAt: 1 });
    api.findDealsByReference.mockResolvedValue({ status: 'single', dealIds: ['9001'], stageId: 'NEW' });
    api.getDeal.mockResolvedValue({
      status: 'ok',
      deal: { ID: '9001', CATEGORY_ID: '0', STAGE_ID: 'NEW', [REFERENCE_FIELD]: refOf(2), [REQUIRED_SERVICE]: ['2848'], [ACTUAL_FIELD.PATIENT_NAME]: '  Asha Rao  ' },
    });
    await run(LIVE_ENV());
    expect(api.findDealsByReference).toHaveBeenCalledTimes(1);
    expect(api.getDeal).toHaveBeenCalledTimes(1);
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(eventOf(2).status).toBe('completed');
    expect(cases.get(2).link.bitrixDealId).toBe('9001');
  });

  describe('fresh database revalidation after preCreateProblem', () => {
    beforeEach(() => {
      add(2, S, { patientName: 'Asha Rao' });
    });

    test.each([
      ['patientName changed to another patient', (c) => { c.serviceRequest.patientName = 'Priya Nair'; }, {}],
      ['patientName changed to E2E marker even with RUN_ID', (c) => { c.serviceRequest.patientName = 'E2E-TEST RUN-1'; }, { BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-001' }],
      ['owner userId changed to another allowlisted owner', (c) => { c.serviceRequest.userId = 103; }, { BITRIX_COMMERCIAL_LIVE_E2E_TARGETS: '2:102,2:103' }],
      ['serviceKey changed to Wheelchair', (c) => { c.serviceRequest.serviceKey = W; }, {}],
      ['Case serviceRequestId changed', (c) => { c.serviceRequestId = 99; }, {}],
      ['request id changed', (c) => { c.serviceRequest.id = 99; }, {}],
      ['Case referenceNumber changed', (c) => { c.referenceNumber = 'HC-999'; }, {}],
      ['Case closed', (c) => { c.status = 'cancelled'; }, {}],
      ['request closed', (c) => { c.serviceRequest.status = 'completed'; }, {}],
      ['bitrixLeadId added', (c) => { c.serviceRequest.bitrixLeadId = 77; }, {}],
    ])('refuses without marking external call or calling createDeal when %s during preCreateProblem', async (_name, mutate, envOver) => {
      api.findDealsByReference.mockImplementationOnce(async () => {
        mutate(cases.get(2));
        return { status: 'none', dealIds: [] };
      });
      await run(LIVE_ENV(envOver));
      expect(store.markExternalCallStarted).not.toHaveBeenCalled();
      expect(api.createDeal).not.toHaveBeenCalled();
      expect(store.writeResult).not.toHaveBeenCalled();
      expect(cases.get(2).link.bitrixDealId).toBeNull();
    });

    test('refuses deterministically when allowlist expires during preCreateProblem (Date.now spy)', async () => {
      const t0 = Date.parse('2030-05-01T10:59:59.000Z');
      const expires = '2030-05-01T11:00:00.000Z';
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(t0);
      try {
        api.findDealsByReference.mockImplementationOnce(async () => {
          nowSpy.mockReturnValue(Date.parse(expires));
          return { status: 'none', dealIds: [] };
        });
        await run(LIVE_ENV({ BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: expires }));
        expect(store.markExternalCallStarted).not.toHaveBeenCalled();
        expect(api.createDeal).not.toHaveBeenCalled();
        expect(store.writeResult).not.toHaveBeenCalled();
      } finally {
        nowSpy.mockRestore();
      }
    });

    test('completes using existing bitrixDealId if Deal link was populated during preCreateProblem', async () => {
      api.findDealsByReference.mockImplementationOnce(async () => {
        Object.assign(cases.get(2).link, { bitrixDealId: '888', stageId: 'PREPARATION' });
        return { status: 'none', dealIds: [] };
      });
      await run(LIVE_ENV());
      expect(store.markExternalCallStarted).not.toHaveBeenCalled();
      expect(api.createDeal).not.toHaveBeenCalled();
      expect(eventOf(2)).toMatchObject({ status: 'completed', lastError: null });
      expect(cases.get(2).link).toMatchObject({ bitrixDealId: '888', syncStatus: 'synced' });
    });

    test('fails definitively with deal_link_missing if Deal link is removed during preCreateProblem', async () => {
      api.findDealsByReference.mockImplementationOnce(async () => {
        cases.get(2).link = null;
        return { status: 'none', dealIds: [] };
      });
      await run(LIVE_ENV());
      expect(store.markExternalCallStarted).not.toHaveBeenCalled();
      expect(api.createDeal).not.toHaveBeenCalled();
      expect(eventOf(2)).toMatchObject({ status: 'failed', lastError: 'deal_link_missing' });
    });

    test('refuses safely if Deal link profile changed to test during preCreateProblem', async () => {
      api.findDealsByReference.mockImplementationOnce(async () => {
        cases.get(2).link.profile = 'test';
        return { status: 'none', dealIds: [] };
      });
      await run(LIVE_ENV());
      expect(store.markExternalCallStarted).not.toHaveBeenCalled();
      expect(api.createDeal).not.toHaveBeenCalled();
      expect(store.writeResult).not.toHaveBeenCalled();
      expect(cases.get(2).link.profile).toBe('test');
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('link_profile_mismatch'));
    });

    test('rebuilds Deal fields from refreshed non-identity fields before createDeal', async () => {
      api.findDealsByReference.mockImplementationOnce(async () => {
        Object.assign(cases.get(2).serviceRequest, { patientContact: '+919899999999', origin: 'Pune', equipOxygen: true, equipOxygenLpm: 4 });
        return { status: 'none', dealIds: [] };
      });
      await run(LIVE_ENV());
      expect(store.markExternalCallStarted).toHaveBeenCalledTimes(1);
      expect(api.createDeal).toHaveBeenCalledTimes(1);
      expect(api.createDeal.mock.calls[0][0]).toMatchObject({
        [ACTUAL_FIELD.CONTACT_NUMBER]: '+919899999999',
        [ACTUAL_FIELD.ORIGIN_CITY]: 'Pune',
        UF_CRM_1794830302: [6006],
        UF_CRM_1795615823: 4,
      });
    });

    test('fails definitively before markExternalCallStarted when refreshed fields fail mapping', async () => {
      api.findDealsByReference.mockImplementationOnce(async () => {
        cases.get(2).serviceRequest.patientContact = '98765';
        return { status: 'none', dealIds: [] };
      });
      await run(LIVE_ENV());
      expect(store.markExternalCallStarted).not.toHaveBeenCalled();
      expect(api.createDeal).not.toHaveBeenCalled();
      expect(eventOf(2)).toMatchObject({ status: 'failed', lastError: 'mapping:mobile_not_e164' });
    });
  });
});
