/* global describe, test, expect, jest, beforeEach */
// Phase 4 final safety corrections: a refunded Case stays under review, and no Commercial Case completes unpaid, with or without a Deal link. (The third
// correction, the E2E-TEST marker for Commercial Deal creation, is in commercial-deal-worker.test.js.) The REAL stage change, review service and
// settlement rule run against an in-memory fake. No database, no network, synthetic records only.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/integrations/push/expo-push.service', () => ({ sendExpoPush: jest.fn() }));

const { prisma } = require('../../src/db/prisma');
const { updateCaseStage } = require('../../src/modules/cases/cases.service');
const review = require('../../src/modules/bitrix/deal-review');
const { caseSettlement, hasUnresolvedRefund } = require('../../src/modules/payments/case-settlement');

const PC = 'privatecharter';
const COMMERCIAL = ['commercialair', 'commercialair_stretcher', 'commercialair_wheelchair'];
const SUPER = { id: 3, role: 'superadmin' };
const ADMIN = { id: 4, role: 'admin' };
const paid = (kind = 'payment', status = 'completed') => ({ caseId: 7, kind, status, amount: '1500.000' });
const refundFlag = { caseId: 7, action: 'payment.reconciliation_required', reasonCode: 'unknown_refund', afterData: { refundInconsistency: true } };

let world; let log;
// One Case. `request: null` is a Corporate Case. As in production, the Case loaded for the stage change carries only id / userId / referenceNumber of its request.
function build({ serviceKey = 'commercialair_stretcher', link = 'synced', request, invoices = [{ id: 1, amount: '1500.000', payments: [paid()] }], payments = [paid()] } = {}) {
  world = {
    request: request === null ? null : { id: 61, userId: 12, serviceKey, referenceNumber: 'REQ-1061', status: 'submitted', reviewStatus: serviceKey === PC ? 'approved' : null, bitrixLeadId: null },
    caseRecord: { id: 7, referenceNumber: 'REQ-1061', status: 'in_progress', charterStage: null, closedAt: null },
    link: link === null ? null : { id: 5, caseId: 7, bitrixDealId: '9001', stageId: 'UC_VVQPQB', syncStatus: link, externalModifiedAt: null },
    invoices, payments, audit: [], stageEvents: [],
  };
}
const matches = (row, where = {}) => Object.entries(where).every(([key, expected]) => {
  if (expected && typeof expected === 'object') {
    if ('not' in expected) return row[key] !== expected.not;
    if ('in' in expected) return expected.in.includes(row[key]);
    if ('notIn' in expected) return !expected.notIn.includes(row[key]);
  }
  return row[key] === expected;
});
const record = () => ({ ...world.caseRecord, serviceRequestId: world.request && world.request.id, bitrixDealLink: world.link && { ...world.link, case: { ...world.caseRecord } } });
const tx = {
  $queryRaw: async () => [],
  case: {
    findUnique: async ({ include }) => {
      const serviceRequest = world.request && (include && include.stageEvents ? { id: world.request.id, userId: world.request.userId, referenceNumber: world.request.referenceNumber } : { ...world.request });
      return { ...record(), serviceRequest };
    },
    findMany: async ({ where }) => [record()].filter((c) => matches(c, where)).map((c) => ({ ...c, serviceRequest: world.request && { serviceKey: world.request.serviceKey } })),
    update: async ({ data }) => { const { stageVersion, ...rest } = data; Object.assign(world.caseRecord, rest); return { ...world.caseRecord }; },
  },
  caseStageEvent: { create: async ({ data }) => { world.stageEvents.push(data); return { id: world.stageEvents.length, ...data }; } },
  serviceRequest: { update: async ({ data }) => { Object.assign(world.request, data); } },
  bitrixDealLink: {
    findUnique: async () => world.link && { ...world.link },
    findMany: async () => (world.link && review.REVIEW_STATUSES.includes(world.link.syncStatus) && !['completed', 'cancelled'].includes(world.caseRecord.status) ? [{ ...world.link, case: { ...world.caseRecord } }] : []),
    update: async ({ data }) => { Object.assign(world.link, data); },
  },
  invoice: { findMany: async () => world.invoices },
  payment: { findMany: async ({ where }) => world.payments.filter((p) => matches(p, where)) },
  auditLog: {
    create: async ({ data }) => {
      if (data.idempotencyKey && world.audit.some((a) => a.idempotencyKey === data.idempotencyKey && a.entityId === data.entityId)) throw Object.assign(new Error('unique'), { code: 'P2002' });
      world.audit.push(data);
    },
    findMany: async ({ where }) => world.audit.filter((a) => matches(a, where)),
    findFirst: async ({ where }) => world.audit.find((a) => matches(a, where)) || null,
  },
};
Object.assign(prisma, tx, { $transaction: async (callback) => callback(tx), $queryRaw: async () => [{ events: 0n, deals: 0n, oldest: null }] });

const stage = (value, actor = SUPER) => updateCaseStage(7, value, null, { actor, log, enqueuePush: jest.fn() });
const resolve = (action) => review.resolveDealReview({ caseId: 7, actor: SUPER, action, reasonCode: 'payment_verified', prisma });
const reviews = async () => (await review.listDealReviews({ prisma })).reviews;
const records = () => JSON.stringify([world.invoices, world.payments]);

beforeEach(() => {
  log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  build();
});

describe('a refund is not settlement', () => {
  test.each([
    ['a completed refund', [paid(), paid('refund')], []],
    ['a pending refund', [paid(), paid('refund', 'pending')], []],
    ['a refund in any state the gateway did not report as failed', [paid(), paid('refund', 'cancelled')], []],
    ['a refund event with no local refund row', [paid()], [refundFlag]],
  ])('%s holds the Case, although the invoice shows full payment', async (_name, payments, audit) => {
    world.payments = payments;
    world.audit.push(...audit);
    expect(await hasUnresolvedRefund(prisma, 7)).toBe(true);
    expect(await caseSettlement(prisma, 7)).toEqual({ settled: false, code: 'refunded' });
  });

  test('a cleanly failed refund, and a flag that is not about a refund, do not', async () => {
    world.payments = [paid(), paid('refund', 'failed')];
    world.audit.push({ ...refundFlag, afterData: { overpayment: true } });
    expect(await caseSettlement(prisma, 7)).toEqual({ settled: true, code: 'paid' });
  });
});

describe('a refunded Case stays under review', () => {
  const refunded = (over) => build({ payments: [paid(), paid('refund')], ...over });

  test.each([['refund_review'], ['won_review'], ['lost_review']])('%s: it can be neither resumed nor completed, and nothing changes', async (status) => {
    refunded({ link: status });
    const before = records();
    for (const action of ['resume', 'complete']) await expect(resolve(action)).rejects.toMatchObject({ statusCode: 409, publicCode: 'refund_unresolved' });
    await expect(stage('completed')).rejects.toMatchObject({ publicCode: 'payment_not_settled' });
    expect(world.link.syncStatus).toBe(status);
    expect(world.caseRecord.status).toBe('in_progress');
    expect(records()).toBe(before);
  });

  test('its quarantined events cannot be dismissed', async () => {
    refunded({ link: 'refund_review' });
    world.audit.push({ action: 'bitrix.deal.inbound_quarantined', entityType: 'integration_inbox', entityId: '4', caseId: 7 });
    await expect(review.dismissQuarantinedEvent({ inboxEventId: 4, actor: SUPER, reasonCode: 'reviewed_no_action', prisma })).rejects.toMatchObject({ publicCode: 'refund_unresolved' });
    expect(world.audit).toHaveLength(1);
  });

  test('cancelling stays possible but does not end the review, which is still listed', async () => {
    refunded({ link: 'refund_review' });
    await expect(stage('cancelled', ADMIN)).rejects.toMatchObject({ statusCode: 403 });
    await stage('cancelled');
    expect(world.link.syncStatus).toBe('refund_review');
    expect(await reviews()).toMatchObject([{ type: 'refund_review', caseId: 7, caseStatus: 'cancelled', settlement: 'refunded', actions: [] }]);
  });

  test.each([['synced'], [null]])('a refund recorded with no stored review (link %s) is listed and cannot be completed', async (link) => {
    refunded({ link });
    expect(await reviews()).toMatchObject([{ type: 'refund_review', caseId: 7, settlement: 'refunded', actions: ['cancel_case'] }]);
    await expect(resolve('resume')).rejects.toMatchObject({ publicCode: 'refund_unresolved' });
    await expect(stage('completed')).rejects.toMatchObject({ publicCode: 'payment_not_settled' });
  });

  test('a refund review is listed once, with no resume or complete', async () => {
    refunded({ link: 'won_review' });
    expect(await reviews()).toMatchObject([{ type: 'won_review', actions: ['cancel_case'] }]);
    expect(await reviews()).toHaveLength(1);
  });

  test('when the refund records cannot be read, the review is retained', async () => {
    refunded({ link: 'refund_review' });
    const broken = { ...tx, payment: { findMany: async () => { throw new Error('db down'); } } };
    await expect(review.resolveDealReview({ caseId: 7, actor: SUPER, reasonCode: 'payment_verified', prisma: { $transaction: async (cb) => cb(broken) } })).rejects.toThrow('db down');
    expect(world.link.syncStatus).toBe('refund_review');
  });
});

describe('Private Charter refunds: no review and no completion block, as before', () => {
  test('a refunded Private Charter Case is not listed for review and can be completed', async () => {
    build({ serviceKey: PC, payments: [paid(), paid('refund')] });
    expect(await reviews()).toEqual([]);
    await stage('completed', ADMIN);
    expect(world.caseRecord.status).toBe('completed');
    expect(world.link.syncStatus).toBe('synced');
    expect(world.audit).toEqual([]);
  });
});

describe('no Commercial Case completes unpaid, linked or not (through the real stage change)', () => {
  const unpaid = (serviceKey, link = null) => build({ serviceKey, link, invoices: [], payments: [] });

  describe.each(COMMERCIAL)('%s', (serviceKey) => {
    test.each([[null], ['synced']])('Deal link %s: blocked for every Admin, and recorded for review once', async (link) => {
      unpaid(serviceKey, link);
      for (const actor of [ADMIN, SUPER]) await expect(stage('completed', actor)).rejects.toMatchObject({ statusCode: 409, publicCode: 'payment_not_settled' });
      expect(world.caseRecord.status).toBe('in_progress');
      expect(world.stageEvents).toEqual([]);
      expect(world.audit.map((a) => [a.action, a.reasonCode])).toEqual([['bitrix.deal.completion_review_required', 'no_invoice']]);
      expect(world.invoices).toEqual([]);
      expect(world.payments).toEqual([]);
      expect(await reviews()).toMatchObject([{ type: 'completion_review', caseId: 7, settlement: 'no_invoice', actions: ['cancel_case'] }]);
    });
  });

  test('other stages are changed as before, and a cancelled Case leaves the list', async () => {
    unpaid('commercialair');
    await expect(stage('completed')).rejects.toBeDefined();
    await stage('cancelled', ADMIN);
    expect(world.caseRecord.status).toBe('cancelled');
    expect(await reviews()).toEqual([]);
  });

  test('a review record that cannot be written leaves the Case blocked and raises an alert', async () => {
    unpaid('commercialair');
    const create = tx.auditLog.create;
    tx.auditLog.create = async () => { throw new Error('audit down'); };
    try {
      await expect(stage('completed')).rejects.toMatchObject({ publicCode: 'payment_not_settled' });
    } finally {
      tx.auditLog.create = create;
    }
    expect(world.caseRecord.status).toBe('in_progress');
    expect(log.error.mock.calls[0][0]).toContain('[ALERT]');
  });

  test.each([['synced'], [null]])('Private Charter (Deal link %s) completes unpaid, as before: no refusal, no record', async (link) => {
    unpaid(PC, link);
    await stage('completed', ADMIN);
    expect(world.caseRecord.status).toBe('completed');
    expect(world.audit).toEqual([]);
  });

  test.each([
    ['a Corporate Case', { request: null }],
    ['an unrelated service', { serviceKey: 'ground' }],
    ['another unrelated service', { serviceKey: 'homecare' }],
    ['a legacy Private Charter Lead with no Deal', { request: undefined, serviceKey: PC }],
  ])('%s completes as before', async (name, over) => {
    build({ ...over, link: null, invoices: [], payments: [] });
    if (name.startsWith('a legacy')) Object.assign(world.request, { reviewStatus: null, bitrixLeadId: 4 });
    await stage('completed', ADMIN);
    expect(world.caseRecord.status).toBe('completed');
    expect(world.audit).toEqual([]);
  });
});
