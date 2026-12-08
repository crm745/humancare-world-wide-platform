/* global describe, test, expect, beforeEach, afterEach, jest */
// Commercial Stretcher / Wheelchair: the Deal link and outbox event are saved with the request, no Lead is made, and the Lead retry sweeps leave
// linked records alone. The REAL service and outbox code run on a fake database whose transaction writes vanish when it fails. No database, no network.
jest.mock('../../src/db/prisma', () => {
  const TABLES = ['serviceRequest', 'case', 'caseStageEvent', 'bitrixDealLink', 'integrationOutbox'];
  const state = { rows: {}, failOn: null, nextId: 1 };
  const reset = () => { for (const table of TABLES) state.rows[table] = []; state.failOn = null; state.nextId = 1; };
  reset();
  const client = (staged) => Object.fromEntries(TABLES.map((table) => [table, {
    async create({ data }) {
      if (state.failOn === table) throw new Error(`injected failure in ${table}.create`);
      const row = { id: state.nextId++, ...data };
      staged[table].push(row);
      return { ...row };
    },
    async update({ where, data }) {
      const row = [...staged[table], ...state.rows[table]].find((r) => r.id === where.id);
      Object.assign(row, data);
      return { ...row };
    },
  }]));
  const prisma = {
    async $transaction(callback) {
      const staged = Object.fromEntries(TABLES.map((table) => [table, []]));
      const result = await callback(client(staged));
      for (const table of TABLES) state.rows[table].push(...staged[table]); // commit
      return result;
    },
    serviceRequest: { findMany: jest.fn(), update: jest.fn(async () => ({})), findFirst: jest.fn() },
    case: { findMany: jest.fn(), update: jest.fn(async () => ({})) },
    user: { findUnique: jest.fn(async () => ({ id: 5, name: 'Pat', email: 'p@example.test' })) },
    document: { findMany: jest.fn(async () => []) },
  };
  return { prisma, __state: state, __reset: reset };
});
jest.mock('../../src/modules/bitrix/bitrix.service', () => ({ createLead: jest.fn(async () => 777), sendMedicalReportToBitrix: jest.fn() }));

const { prisma, __state: db, __reset } = require('../../src/db/prisma');
const { createLead } = require('../../src/modules/bitrix/bitrix.service');
const { createRequest } = require('../../src/modules/requests/requests.service');
const { retryFailedBitrixSyncs } = require('../../src/modules/bitrix/bitrix-retry.service');
const { enqueueCommercialDealCreation } = require('../../src/modules/bitrix/deal-outbox');
const { commercialDealEligibilityProblem, findCandidateIds } = require('../../src/modules/bitrix/deal-outbox.store');
const { isCommercialDealKey } = require('../../src/modules/bitrix/bitrix-config');

const STRETCHER = 'commercialair_stretcher';
const WHEELCHAIR = 'commercialair_wheelchair';
const ENV_KEYS = [
  'BITRIX_SYNC_ENABLED', 'BITRIX_DEAL_PROFILE', 'BITRIX_PRIVATE_CHARTER_DEAL_ENABLED', 'PRIVATE_CHARTER_REVIEW_WORKFLOW',
  'BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED', 'BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED',
];
const setEnv = (values = {}) => { for (const key of ENV_KEYS) process.env[key] = values[key] || ''; };
const MASTER = { BITRIX_SYNC_ENABLED: 'true' };
const body = (serviceKey, extra = {}) => ({ serviceType: 'Medical Escort (Commercial Airlines)', serviceKey, patientName: 'Asha Nair', origin: 'Pune', destination: 'Dubai', ...extra });
const counts = () => Object.fromEntries(Object.entries(db.rows).map(([table, rows]) => [table, rows.length]));

beforeEach(() => { __reset(); jest.clearAllMocks(); setEnv(MASTER); });
afterEach(() => { setEnv(); jest.restoreAllMocks(); });

describe('a new Commercial request', () => {
  test.each([[STRETCHER], [WHEELCHAIR]])('%s saves the request, Case, Deal link and pending outbox event together, and no Lead', async (serviceKey) => {
    const request = await createRequest(5, body(serviceKey));
    expect(counts()).toEqual({ serviceRequest: 1, case: 1, caseStageEvent: 1, bitrixDealLink: 1, integrationOutbox: 1 });
    const [newCase] = db.rows.case;
    expect(newCase.serviceRequestId).toBe(request.id);
    expect(newCase.referenceNumber).toBe(request.referenceNumber); // the REQ- copy: no Case numbering base is involved
    expect(newCase.referenceNumber).toMatch(/^REQ-\d+$/);
    expect(db.rows.bitrixDealLink[0]).toMatchObject({ caseId: newCase.id, syncStatus: 'pending', profile: 'actual' });
    expect(db.rows.bitrixDealLink[0]).not.toHaveProperty('bitrixDealId');
    expect(db.rows.integrationOutbox[0]).toMatchObject({
      eventType: 'bitrix.deal.create', entityType: 'case', entityId: String(newCase.id), caseId: newCase.id, status: 'pending',
      idempotencyKey: `bitrix.deal.create:case:${newCase.id}`,
    });
    expect(db.rows.integrationOutbox[0].payload).toEqual({ caseId: newCase.id, serviceRequestId: request.id, profile: 'actual' }); // ids only
    expect(createLead).not.toHaveBeenCalled();
    expect(prisma.serviceRequest.update).not.toHaveBeenCalled(); // no Lead id and no failure to retry
  });

  test.each([
    ['everything off', {}],
    ['both Commercial switches on', { ...MASTER, BITRIX_DEAL_PROFILE: 'actual', BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED: 'true', BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED: 'true' }],
    ['an invalid Commercial switch', { ...MASTER, BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED: 'yes' }],
    ['the test profile configured', { ...MASTER, BITRIX_DEAL_PROFILE: 'test' }],
  ])('is enqueued the same way with %s', async (_name, env) => {
    setEnv(env);
    await createRequest(5, body(STRETCHER));
    expect(db.rows.integrationOutbox).toHaveLength(1);
    expect(db.rows.integrationOutbox[0]).toMatchObject({ status: 'pending', payload: { profile: 'actual' } });
    expect(db.rows.bitrixDealLink[0].profile).toBe('actual');
    expect(createLead).not.toHaveBeenCalled();
  });

  test.each([['bitrixDealLink'], ['integrationOutbox']])('when %s cannot be written, nothing at all is saved', async (table) => {
    db.failOn = table;
    await expect(createRequest(5, body(WHEELCHAIR))).rejects.toThrow(`injected failure in ${table}.create`);
    expect(counts()).toEqual({ serviceRequest: 0, case: 0, caseStageEvent: 0, bitrixDealLink: 0, integrationOutbox: 0 });
    expect(createLead).not.toHaveBeenCalled();
  });

  test.each([['ground'], ['privatecharter'], ['corporate'], ['commercialair'], [undefined]])('%p is unchanged: a Lead and no Deal record', async (serviceKey) => {
    await createRequest(5, body(serviceKey));
    expect(db.rows.bitrixDealLink).toHaveLength(0);
    expect(db.rows.integrationOutbox).toHaveLength(0);
    expect(createLead).toHaveBeenCalledTimes(1);
  });

  test('only the two Commercial keys count', () => {
    expect([STRETCHER, WHEELCHAIR].map(isCommercialDealKey)).toEqual([true, true]);
    for (const key of ['commercialair', 'privatecharter', 'corporate', 'constructor', '', null, undefined]) expect(isCommercialDealKey(key)).toBe(false);
  });

  test.each([
    ['a Corporate Case', { id: 1, serviceRequestId: null }, { id: 2, serviceKey: STRETCHER }],
    ['another request', { id: 1, serviceRequestId: 9 }, { id: 2, serviceKey: STRETCHER }],
    ['another service', { id: 1, serviceRequestId: 2 }, { id: 2, serviceKey: 'privatecharter' }],
    ['a request with a Lead', { id: 1, serviceRequestId: 2 }, { id: 2, serviceKey: STRETCHER, bitrixLeadId: 4 }],
  ])('the enqueue refuses %s and writes nothing', async (_name, caseRecord, request) => {
    const tx = { bitrixDealLink: { create: jest.fn() }, integrationOutbox: { create: jest.fn() } };
    await expect(enqueueCommercialDealCreation(tx, caseRecord, request)).rejects.toThrow('Bitrix Deal creation not recorded');
    expect(tx.bitrixDealLink.create).not.toHaveBeenCalled();
    expect(tx.integrationOutbox.create).not.toHaveBeenCalled();
  });
});

// Evaluates a Prisma `where` the way MySQL would for the operators the sweeps use.
function matches(row, where) {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return cond.some((w) => matches(row, w));
    if (key === 'AND') return cond.every((w) => matches(row, w));
    const value = row[key] ?? null;
    if (cond === null) return value === null;
    if (typeof cond !== 'object') return value === cond;
    return Object.entries(cond).every(([op, arg]) => {
      if (op === 'is') return arg === null ? value === null : value !== null && matches(value, arg);
      if (value === null) return false; // SQL: NULL never satisfies a comparison
      if (op === 'gt') return value > arg;
      if (op === 'lt') return value < arg;
      if (op === 'not') return value !== arg;
      if (op === 'notIn') return !arg.includes(value);
      throw new Error(`unsupported operator ${op}`);
    });
  });
}

describe('the Lead retry sweeps', () => {
  const failed = { bitrixLeadId: null, bitrixSyncAttempts: 2, bitrixSyncFailedAt: new Date(Date.UTC(2020, 0, 1)) }; // old: age never excludes
  const common = { patientName: 'Asha', origin: 'Pune', destination: 'Dubai', serviceType: 'x' };
  const requestRow = (id, serviceKey, kase) => ({ ...failed, ...common, id, referenceNumber: `REQ-${id}`, serviceKey, user: { name: 'U' }, case: kase });
  const caseRow = (id, serviceRequest, bitrixDealLink) => ({ ...failed, ...common, id, referenceNumber: `CASE-${id}`, serviceRequestId: serviceRequest ? id : null, serviceRequest, bitrixDealLink, documents: [] });
  const LINK = { id: 1 };
  const requests = [
    requestRow(1, STRETCHER, { bitrixDealLink: null }), // historical failed Commercial Leads
    requestRow(2, WHEELCHAIR, null),
    requestRow(3, STRETCHER, { bitrixDealLink: LINK }), // Deal workflow
    requestRow(4, WHEELCHAIR, { bitrixDealLink: LINK }),
    requestRow(5, 'ground', { bitrixDealLink: null }),
    requestRow(6, 'privatecharter', { bitrixDealLink: LINK }),
    requestRow(7, null, null),
  ];
  const cases = [
    caseRow(10, null, null), // Corporate Case
    caseRow(11, { serviceKey: STRETCHER }, null),
    caseRow(12, { serviceKey: STRETCHER }, LINK),
    caseRow(13, { serviceKey: WHEELCHAIR }, LINK),
    caseRow(14, { serviceKey: 'ground' }, null),
    caseRow(15, { serviceKey: null }, null),
  ];
  const run = async (env) => {
    setEnv(env);
    prisma.serviceRequest.findMany.mockImplementation(async ({ where }) => requests.filter((row) => matches(row, where)));
    prisma.case.findMany.mockImplementation(async ({ where }) => cases.filter((row) => matches(row, where)));
    await retryFailedBitrixSyncs();
    return createLead.mock.calls.map(([input]) => input.referenceNumber).sort();
  };

  test('retry historical Commercial failures and Corporate Cases, never a Commercial record with a Deal link', async () => {
    expect(await run(MASTER)).toEqual(['CASE-10', 'CASE-11', 'CASE-14', 'CASE-15', 'REQ-1', 'REQ-2', 'REQ-5', 'REQ-6', 'REQ-7']);
  });

  test('with the Private Charter switch on, both exclusions apply together', async () => {
    expect(await run({ ...MASTER, BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true' })).toEqual(['CASE-10', 'CASE-11', 'CASE-14', 'CASE-15', 'REQ-1', 'REQ-2', 'REQ-5', 'REQ-7']);
  });

  test.each([[{}], [{ BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true' }]])('the real Prisma client accepts both filters (%p)', async (extra) => {
    await run({ ...MASTER, ...extra });
    const [requestWhere, caseWhere] = [prisma.serviceRequest.findMany.mock.calls[0][0].where, prisma.case.findMany.mock.calls[0][0].where];
    const { PrismaClient } = jest.requireActual('@prisma/client');
    const real = new PrismaClient(); // DATABASE_URL is a closed port: the arguments are validated, then the connection fails
    try {
      for (const query of [real.serviceRequest.findMany({ where: requestWhere }), real.case.findMany({ where: caseWhere })]) {
        await expect(query).rejects.toMatchObject({ name: 'PrismaClientInitializationError' });
      }
    } finally {
      await real.$disconnect();
    }
  });
});

describe('Commercial Deal eligibility', () => {
  const request = (extra) => ({ id: 2, serviceKey: STRETCHER, status: 'submitted', patientName: 'Asha Nair', createdAt: new Date(Date.UTC(2020, 0, 1)), ...extra });
  const kase = (extra) => ({ id: 1, serviceRequestId: 2, status: 'submitted', ...extra });

  test.each([['submitted'], ['scheduled'], ['in_progress']])('an open %s Case is eligible however old it is', (status) => {
    expect(commercialDealEligibilityProblem(kase({ status }), request())).toBeNull();
  });

  test.each([
    [kase({ status: 'completed' }), request(), 'case_closed'],
    [kase({ status: 'cancelled' }), request(), 'case_closed'],
    [kase(), request({ status: 'completed' }), 'request_closed'],
    [kase(), request({ status: 'cancelled' }), 'request_closed'],
    [kase(), request({ patientName: 'ZZ-SYNTHETIC Patient' }), 'test_record'],
    [kase(), request({ patientName: 'zz-synthetic patient' }), 'test_record'],
    [kase(), request({ bitrixLeadId: 4 }), 'has_bitrix_lead'],
    [kase(), request({ serviceKey: 'privatecharter' }), 'not_commercial'],
    [kase({ serviceRequestId: null }), request(), 'not_a_request_case'],
    [null, request(), 'case_or_request_missing'],
  ])('%#: excluded', (caseRecord, serviceRequest, code) => {
    expect(commercialDealEligibilityProblem(caseRecord, serviceRequest)).toBe(code);
  });

  test('a synthetic request is still recorded (and never given a Lead); it is excluded at selection', async () => {
    await createRequest(5, body(STRETCHER, { patientName: 'ZZ-SYNTHETIC Patient' }));
    expect(db.rows.integrationOutbox).toHaveLength(1);
    expect(createLead).not.toHaveBeenCalled();
  });

  test('the default candidate query still offers Private Charter events only', async () => {
    const dbSpy = { $queryRaw: jest.fn(async () => []) };
    await findCandidateIds(dbSpy, 'pending', 10, null, 'actual');
    const values = dbSpy.$queryRaw.mock.calls[0].slice(1);
    expect(values).toContain('privatecharter');
    expect(values).not.toContain(STRETCHER);
    expect(values).not.toContain(WHEELCHAIR);
  });
});
