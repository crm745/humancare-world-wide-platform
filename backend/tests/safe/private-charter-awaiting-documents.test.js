/* global describe, test, expect, beforeEach, jest */
// Private Charter requests that have no medical report yet ("awaiting_documents") are listed in the Admin queue; every other service's awaiting_documents row is a draft and is not.
// What listReviewRequests / countReviewRequests ask the database for is checked here (no database, no network: Prisma is mocked). Approval stays blocked: approve-request.test.js.
jest.mock('../../src/db/prisma', () => ({ prisma: { serviceRequest: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0), findFirst: jest.fn(async () => ({ id: 9, serviceKey: 'privatecharter', reviewStatus: 'awaiting_documents', requestDocuments: [], requestEvents: [], case: null })) } } }));
jest.mock('../../src/middleware/upload.middleware', () => ({ UPLOAD_DIR: require('os').tmpdir() }));
jest.mock('../../src/integrations/clamav/clamav', () => ({}));

const { prisma } = require('../../src/db/prisma');
const { listReviewRequests, countReviewRequests, getReviewRequest } = require('../../src/modules/request-review/request-review.service');

const whereOf = async (query) => { await listReviewRequests(query); return prisma.serviceRequest.findMany.mock.calls.at(-1)[0].where; };
const statusClause = (where) => where.AND[0];
beforeEach(() => jest.clearAllMocks());

describe('the Admin queue (several statuses, one of them awaiting_documents)', () => {
  test('lists Private Charter awaiting_documents requests together with the open statuses', async () => {
    const clause = statusClause(await whereOf({ status: 'awaiting_documents,in_review,changes_requested' }));
    expect(clause).toEqual({ OR: [
      { reviewStatus: { in: ['in_review', 'changes_requested'] } },
      { reviewStatus: 'awaiting_documents', serviceKey: 'privatecharter' },
    ] });
  });
  test('awaiting_documents is scoped to Private Charter, so another service\'s draft is never in the queue', async () => {
    const clause = statusClause(await whereOf({ status: 'awaiting_documents,in_review' }));
    expect(clause.OR[0]).toEqual({ reviewStatus: { in: ['in_review'] } }); // no service condition on the other statuses: unchanged for every service
    expect(clause.OR[1].serviceKey).toBe('privatecharter');
  });
  test('the count uses the same filter', async () => {
    await countReviewRequests({ status: 'awaiting_documents,in_review,changes_requested' });
    expect(prisma.serviceRequest.count.mock.calls[0][0].where).toEqual(await whereOf({ status: 'awaiting_documents,in_review,changes_requested' }));
  });
  test('the list rows carry serviceKey, so the portal can tell Private Charter from a draft', async () => {
    await listReviewRequests({});
    expect(prisma.serviceRequest.findMany.mock.calls[0][0].select.serviceKey).toBe(true);
  });
});

describe('everything else is unchanged', () => {
  test('the Drafts page filter (awaiting_documents alone) still lists every awaiting_documents request', async () => {
    expect(statusClause(await whereOf({ status: 'awaiting_documents' }))).toEqual({ reviewStatus: { in: ['awaiting_documents'] } });
  });
  test('the open filter, a single status and the default list are as before', async () => {
    expect(statusClause(await whereOf({ status: 'in_review,changes_requested' }))).toEqual({ reviewStatus: { in: ['in_review', 'changes_requested'] } });
    expect(statusClause(await whereOf({ status: 'approved' }))).toEqual({ reviewStatus: { in: ['approved'] } });
    expect(statusClause(await whereOf({}))).toEqual({ AND: [{ reviewStatus: { not: null } }, { reviewStatus: { not: 'awaiting_documents' } }] });
  });
  test('an unknown status is still refused', async () => {
    await expect(listReviewRequests({ status: 'awaiting_documents,bogus' })).rejects.toMatchObject({ statusCode: 400 });
  });
  test('the search text still applies', async () => {
    const where = await whereOf({ status: 'awaiting_documents,in_review', search: 'Maria' });
    expect(where.AND).toHaveLength(2);
  });
});

describe('the details of a request awaiting documents', () => {
  test('an Admin can open it: it is found by id, with its serviceKey and an empty document summary', async () => {
    const request = await getReviewRequest(9);
    expect(prisma.serviceRequest.findFirst.mock.calls[0][0].where).toEqual({ id: 9, reviewStatus: { not: null } }); // any status in the review workflow, awaiting_documents included
    expect(request).toMatchObject({ serviceKey: 'privatecharter', reviewStatus: 'awaiting_documents' });
    expect(request.documentSummary).toMatchObject({ current: 0, approved: 0 });
  });
});
