/* global describe, test, expect, beforeEach, afterAll, jest */
// Case reference numbering (common/safety/case-reference.js) and the two places that make a CASE- reference. No database, no network.
jest.mock('../../src/db/prisma', () => ({
  prisma: { case: { create: jest.fn(), update: jest.fn() }, caseStageEvent: { create: jest.fn() }, $transaction: jest.fn() },
}));
jest.mock('../../src/common/audit/business-audit', () => ({ appendAuditLog: jest.fn() }));
jest.mock('../../src/modules/requests/request-record', () => ({ requestRecordData: () => ({}) }));

const { prisma } = require('../../src/db/prisma');
const { BASE_VARIABLE, caseNumbering, requireCaseNumbering, caseReference } = require('../../src/common/safety/case-reference');
const { createCaseByCorporate } = require('../../src/modules/cases/cases.service');
const { createCaseForRequest, createReviewRequest } = require('../../src/modules/request-review/request-review.service');

const url = (database) => `mysql://u:p@127.0.0.1:1/${database}`;
const PRODUCTION = { NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: url('humancare_production') };
const DEVELOPMENT = { NODE_ENV: 'development', DATABASE_URL: url('humancare_dev'), [BASE_VARIABLE]: '8100000000' };
const referenceIn = (env, id) => caseReference(requireCaseNumbering(env), id);

const savedEnv = { ...process.env };
const useEnv = (env) => {
  for (const key of ['NODE_ENV', 'BITRIX_PRODUCTION_DATA_ENABLED', 'DATABASE_URL', BASE_VARIABLE]) {
    if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
  }
};
afterAll(() => useEnv(savedEnv));

describe('production', () => {
  test('numbers CASE-<1000 + id>, as before', () => {
    expect(referenceIn(PRODUCTION, 1)).toBe('CASE-1001');
    expect(referenceIn(PRODUCTION, 206)).toBe('CASE-1206');
    expect(referenceIn({ ...PRODUCTION, [BASE_VARIABLE]: '' }, 71)).toBe('CASE-1071');
  });

  test.each(['8100000000', 'nonsense', '0'])('refuses a configured non-production base (%s)', (value) => {
    expect(caseNumbering({ ...PRODUCTION, [BASE_VARIABLE]: value })).toEqual({ problem: 'case_reference_base_forbidden_in_production' });
  });

  test.each([
    ['without the production-data switch', { BITRIX_PRODUCTION_DATA_ENABLED: undefined }],
    ['without NODE_ENV=production', { NODE_ENV: undefined }],
  ])('the production database %s gets neither numbering', (_name, over) => {
    for (const base of [undefined, '8100000000']) {
      expect(caseNumbering({ ...PRODUCTION, ...over, [BASE_VARIABLE]: base })).toEqual({ problem: 'case_reference_production_misconfigured' });
    }
  });

  test.each([undefined, 'not a url', 'mysql://u:p@127.0.0.1:1/'])('an unreadable database name (%s) is refused', (value) => {
    expect(caseNumbering({ ...PRODUCTION, DATABASE_URL: value })).toEqual({ problem: 'case_reference_database_unknown' });
  });
});

describe('non-production', () => {
  test('numbers CASE-<base + id>, in the same CASE-<digits> format', () => {
    expect(referenceIn(DEVELOPMENT, 1)).toBe('CASE-8100000001');
    expect(referenceIn(DEVELOPMENT, 206)).toBe('CASE-8100000206');
    expect(referenceIn(DEVELOPMENT, 99_999_999)).toBe('CASE-8199999999');
    expect(referenceIn({ ...DEVELOPMENT, [BASE_VARIABLE]: '9900000000' }, 99_999_999)).toMatch(/^CASE-\d{10}$/);
  });

  test.each([
    'humancare_dev', 'humancare_worldwide_dev', 'humancare_test', 'HumanCare_Dev', 'humancare_staging', 'humancare_test2', 'humancare-qa', 'blocked_by_safe_tests',
  ])('the database %s never numbers like production, even when the environment claims to be production', (database) => {
    const env = { ...PRODUCTION, DATABASE_URL: url(database) };
    expect(caseNumbering(env)).toEqual({ problem: 'case_reference_base_missing' });
    expect(referenceIn({ ...env, [BASE_VARIABLE]: '8100000000' }, 5)).toBe('CASE-8100000005');
  });

  test.each([
    ['NODE_ENV unset', { NODE_ENV: undefined }], ['NODE_ENV misspelled', { NODE_ENV: 'prod' }], ['the switch unset', { BITRIX_PRODUCTION_DATA_ENABLED: undefined }],
  ])('another database with %s is not production', (_name, over) => {
    expect(caseNumbering({ ...PRODUCTION, DATABASE_URL: url('humancare_other'), ...over })).toEqual({ problem: 'case_reference_base_missing' });
  });

  test.each([undefined, '', '   '])('a missing base (%p) is refused', (value) => {
    expect(caseNumbering({ ...DEVELOPMENT, [BASE_VARIABLE]: value })).toEqual({ problem: 'case_reference_base_missing' });
  });

  test.each([
    '0', '1000', '-8100000000', '+8100000000', '8100000000.5', '8.1e9', '0x1E2CC3100', ' 8100000000', '8100000000 ', '08100000000', 'abc',
    '900000000', // below the first block
    '8100000005', // not a block boundary: it would overlap 8100000000
    '10000000000', '99999999999999999999', // more than 10 digits
  ])('an invalid base (%p) is refused', (value) => {
    expect(caseNumbering({ ...DEVELOPMENT, [BASE_VARIABLE]: value })).toEqual({ problem: 'case_reference_base_invalid' });
  });

  test.each([0, -1, 1.5, NaN, 100_000_000, Number.MAX_SAFE_INTEGER + 1, '5'])('a Case id outside the block (%p) is refused', (id) => {
    expect(() => referenceIn(DEVELOPMENT, id)).toThrow(expect.objectContaining({ statusCode: 503, publicCode: 'case_reference_out_of_range' }));
  });

  test('different bases can never give the same reference, nor a production one', () => {
    const other = { ...DEVELOPMENT, [BASE_VARIABLE]: '8200000000' };
    // The blocks do not overlap: the highest reference of one is below the lowest of the next, and production is below the first.
    const digits = (env, id) => Number(referenceIn(env, id).slice(5));
    expect(digits(DEVELOPMENT, 99_999_999)).toBeLessThan(digits(other, 1));
    expect(digits(PRODUCTION, 99_999_999)).toBeLessThan(digits({ ...DEVELOPMENT, [BASE_VARIABLE]: '1000000000' }, 1));
  });
});

describe('the places that make a CASE- reference', () => {
  const DATA = { patientName: 'Corporate Patient', serviceType: 'Ground Ambulance (GA)', origin: 'Pune', destination: 'Mumbai' };
  const REQUEST = { id: 61, referenceNumber: 'REQ-1061', patientName: 'P', serviceType: 'Private Charter', origin: 'A', destination: 'B' };
  const tx = () => ({
    case: { create: jest.fn().mockResolvedValue({ id: 71 }), update: jest.fn(async ({ data }) => ({ id: 71, ...data })) },
    caseStageEvent: { create: jest.fn() },
  });
  const make = (db) => createCaseForRequest(db, REQUEST, { actorType: 'admin', actorId: 1, note: 'n' });

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.case.create.mockResolvedValue({ id: 31 });
    prisma.case.update.mockImplementation(async ({ data }) => ({ id: 31, ...data }));
  });

  test.each([['production', PRODUCTION, 'CASE-1031', 'CASE-1071'], ['development', DEVELOPMENT, 'CASE-8100000031', 'CASE-8100000071']])(
    'in %s: a corporate Case and a Private Charter Case',
    async (_name, env, corporate, charter) => {
      useEnv(env);
      await expect(createCaseByCorporate(9, DATA)).resolves.toMatchObject({ referenceNumber: corporate });
      await expect(make(tx())).resolves.toMatchObject({ referenceNumber: charter });
    },
  );

  test.each([
    ['without a base', { ...DEVELOPMENT, [BASE_VARIABLE]: undefined }, 'case_reference_base_missing'],
    ['with an invalid base', { ...DEVELOPMENT, [BASE_VARIABLE]: '-1' }, 'case_reference_base_invalid'],
    ['in production with a base', { ...PRODUCTION, [BASE_VARIABLE]: '8100000000' }, 'case_reference_base_forbidden_in_production'],
  ])('%s, neither writes anything', async (_name, env, code) => {
    useEnv(env);
    const db = tx();
    await expect(createCaseByCorporate(9, DATA)).rejects.toMatchObject({ statusCode: 503, publicCode: code });
    await expect(make(db)).rejects.toMatchObject({ statusCode: 503, publicCode: code });
    expect(prisma.case.create).not.toHaveBeenCalled();
    expect(prisma.caseStageEvent.create).not.toHaveBeenCalled();
    expect(db.case.create).not.toHaveBeenCalled();
  });

  test.each([['production', PRODUCTION], ['development with a base', DEVELOPMENT], ['development without one', { ...DEVELOPMENT, [BASE_VARIABLE]: undefined }]])(
    'REQ- references are unchanged in %s',
    async (_name, env) => {
      useEnv(env);
      const db = {
        serviceRequest: { create: jest.fn().mockResolvedValue({ id: 61 }), update: jest.fn(async ({ data }) => ({ id: 61, ...data })) },
        requestEvent: { create: jest.fn() },
      };
      prisma.$transaction.mockImplementation(async (work) => work(db));
      await expect(createReviewRequest(5, {})).resolves.toMatchObject({ referenceNumber: 'REQ-1061' });
    },
  );
});
