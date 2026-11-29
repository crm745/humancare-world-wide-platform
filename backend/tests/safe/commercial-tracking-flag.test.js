/* global describe, test, expect, jest, beforeEach, afterAll */
// The patient-safe `quotationAccepted` flag of a Commercial Airlines request: a yes/no derived from an ACCEPTED, non-superseded quotation, in the single
// request and in the request list alike, owner-scoped, and with nothing else about any quotation. Every other service is as before. No database, no network:
// the fake client applies the query's own quotation filter to in-memory rows, so what is asked for and what is answered are both checked.
const { toPatientRequest, toPatientRequests } = require('../../src/modules/requests/request-response');

const quotation = (status, over = {}) => ({ id: 155, versionNumber: 1, status, supersededAt: null, amount: '1000.000', currency: 'INR', storageKey: 'quotations/secret.pdf', bitrixFileId: '65', ...over });
const caseOf = (over = {}) => ({ id: 311, referenceNumber: 'REQ-1313', status: 'submitted', bitrixDealLink: { profile: 'actual' }, stageEvents: [], quotations: [], charterStage: 'quotation_ready', ...over });
const request = (over = {}, caseRecord = caseOf()) => ({ id: 313, userId: 216, serviceKey: 'commercialair_stretcher', referenceNumber: 'REQ-1313', status: 'submitted', createdAt: '2030-01-01', case: caseRecord, ...over });
const flagOf = (quotations, over = {}) => toPatientRequest(request(over, caseOf({ quotations }))).quotationAccepted;

describe('how the flag is derived', () => {
  test.each([
    ['no quotation yet', [], false],
    ['published but not accepted', [quotation('published')], false],
    ['rejected', [quotation('rejected')], false],
    ['withdrawn', [quotation('withdrawn')], false],
    ['superseded', [quotation('superseded', { supersededAt: new Date() })], false],
    ['accepted but superseded', [quotation('accepted', { supersededAt: new Date() })], false],
    ['accepted', [quotation('accepted')], true],
    ['a replacement accepted after a rejection', [quotation('rejected'), quotation('accepted', { id: 156, versionNumber: 2 })], true],
  ])('%s', (_name, quotations, expected) => {
    expect(flagOf(quotations)).toBe(expected);
  });

  test.each([['commercialair_stretcher'], ['commercialair_wheelchair'], ['commercialair']])('%s carries it', (serviceKey) => {
    expect(flagOf([quotation('accepted')], { serviceKey })).toBe(true);
  });

  test('it does not depend on invoices, payments, the request status or the Case status', () => {
    for (const status of ['submitted', 'in_progress', 'completed', 'cancelled']) {
      const out = toPatientRequest(request({ status }, caseOf({ status, quotations: [quotation('accepted')], invoices: [], payments: [] })));
      expect([out.quotationAccepted, out.status, out.case.status]).toEqual([true, status, status]);
    }
  });

  test('a request without a Case is false; one whose Case or quotations were not loaded says nothing', () => {
    expect(toPatientRequest(request({}, null)).quotationAccepted).toBe(false);
    const { quotations: _unused, ...unloaded } = caseOf();
    expect(toPatientRequest(request({}, unloaded))).not.toHaveProperty('quotationAccepted');
    const { case: _none, ...bare } = request();
    expect(toPatientRequest(bare)).not.toHaveProperty('quotationAccepted');
  });

  test.each([['privatecharter'], ['ground'], ['air'], ['hospital'], ['mortal_domestic'], [null]])('%s: no such field, in the detail or the list', (serviceKey) => {
    const row = request({ serviceKey }, caseOf({ quotations: [quotation('accepted')] }));
    expect(toPatientRequest(row)).not.toHaveProperty('quotationAccepted');
    expect(toPatientRequests([row])[0]).not.toHaveProperty('quotationAccepted');
  });

  test('nothing about the quotation, the Deal or Bitrix leaves with it', () => {
    const row = request({}, caseOf({ quotations: [quotation('accepted')] }));
    for (const out of [toPatientRequest(row), toPatientRequests([row])[0]]) {
      expect(out.quotationAccepted).toBe(true);
      expect(JSON.stringify(out)).not.toMatch(/quotations|storageKey|secret\.pdf|bitrix|versionNumber|supersededAt|1000\.000|charterStage|quotation_ready|profile/);
    }
  });
});

describe('the request list and the single request agree', () => {
  const ROWS = [
    request({ id: 1 }, caseOf({ quotations: [quotation('published')] })),
    request({ id: 2 }, caseOf({ quotations: [quotation('accepted')] })),
    request({ id: 3 }, caseOf({ quotations: [quotation('rejected'), quotation('accepted', { id: 156 })] })),
    request({ id: 4, status: 'cancelled' }, caseOf({ status: 'cancelled', quotations: [quotation('accepted')] })),
    request({ id: 5 }, caseOf({ quotations: [quotation('superseded', { supersededAt: new Date() })] })),
    request({ id: 6, serviceKey: 'privatecharter', reviewStatus: 'approved' }, caseOf({ quotations: [quotation('accepted')] })),
    request({ id: 7, userId: 999 }, caseOf({ quotations: [quotation('accepted')] })),
  ];
  // What the database would return for a query's quotation selection.
  const withSelection = (row, selection) => ({
    ...row,
    case: { ...row.case, quotations: row.case.quotations.filter((q) => q.status === selection.where.status && q.supersededAt === selection.where.supersededAt).map((q) => Object.fromEntries(Object.keys(selection.select).map((k) => [k, q[k]]))) },
  });
  const calls = [];
  const prisma = {
    serviceRequest: {
      findMany: jest.fn(async (args) => { calls.push(args); return ROWS.filter((r) => r.userId === args.where.userId).map((r) => withSelection(r, args.include.case.select.quotations)); }),
      findFirst: jest.fn(async (args) => {
        calls.push(args);
        const row = ROWS.find((r) => r.id === args.where.id && r.userId === args.where.userId);
        return row ? withSelection(row, args.include.case.include.quotations) : null;
      }),
    },
  };
  let service;
  beforeEach(() => {
    calls.length = 0;
    jest.resetModules();
    jest.doMock('../../src/db/prisma', () => ({ prisma }));
    service = require('../../src/modules/requests/requests.service');
  });
  afterAll(() => jest.dontMock('../../src/db/prisma'));

  test('the same answer for every request of the owner', async () => {
    const list = toPatientRequests(await service.listRequestsForUser(216, {}));
    expect(list.map((r) => [r.id, r.quotationAccepted])).toEqual([[1, false], [2, true], [3, true], [4, true], [5, false], [6, undefined]]);
    for (const row of list) {
      expect(toPatientRequest(await service.getRequestForUser(216, row.id)).quotationAccepted).toBe(row.quotationAccepted);
      expect(row).not.toHaveProperty('case');
    }
  });

  test('both queries ask only for accepted, non-superseded quotations, and stay scoped to the owner', async () => {
    await service.listRequestsForUser(216, {});
    await expect(service.getRequestForUser(216, 7)).rejects.toMatchObject({ statusCode: 404 });
    const selection = { where: { status: 'accepted', supersededAt: null }, select: { status: true, supersededAt: true } };
    expect([calls[0].where.userId, calls[0].include.case.select.quotations]).toEqual([216, selection]);
    expect([calls[1].where, calls[1].include.case.include.quotations]).toEqual([{ id: 7, userId: 216 }, selection]);
  });
});
