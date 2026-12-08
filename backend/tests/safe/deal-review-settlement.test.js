/* global describe, test, expect, jest, beforeEach */
// Step 10 Phase 4 corrections: WON needs full settlement; reviews are settled by a Superadmin only; payments are serialized with reviews and never lost.
// No database, no network, synthetic records only. The REAL inbox processor, review service, order service, capture store and stage change run against
// in-memory fakes whose transactions run one at a time (standing in for the Case row lock).
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/integrations/push/expo-push.service', () => ({ sendExpoPush: jest.fn() }));

const { runInboxWorker } = require('../../src/modules/bitrix/deal-inbox.service');
const review = require('../../src/modules/bitrix/deal-review');
const { caseSettlement } = require('../../src/modules/payments/case-settlement');
const orders = require('../../src/modules/payments/payment-orders.service');
const captures = require('../../src/modules/payments/razorpay-payment.store');
const { requireSuperAdmin } = require('../../src/common/middleware/auth.middleware');
const kit = require('./payments-test-kit');

const PC = 'privatecharter';
const S = 'commercialair_stretcher';
const W = 'commercialair_wheelchair';
const SUPER = { id: 3, role: 'superadmin' };
const ADMIN = { id: 4, role: 'admin' };
const VALUE = { [PC]: '2844', [S]: '2848', [W]: '2850' };
const DEAL = '9001';
const BASE = { BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual' };
const envFor = (key) => (key === PC
  ? { ...BASE, BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true' }
  : { ...BASE, BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED: 'true' });
const paid = (amount, kind = 'payment', status = 'completed') => ({ kind, status, amount });

// ---- one Case with its Deal link, invoice and inbox ------------------------------------------------------------------------------------------
let world; let log;
function build(key = S) {
  const reference = key === PC ? 'CASE-1007' : 'REQ-1061';
  world = {
    request: { id: 61, userId: 12, serviceKey: key, referenceNumber: 'REQ-1061', status: 'submitted', reviewStatus: key === PC ? 'approved' : null, bitrixLeadId: null, patientName: 'E2E-TEST Asha', patientContact: '+971501234567' },
    caseRecord: { id: 7, referenceNumber: reference, serviceRequestId: 61, status: 'in_progress', charterStage: 'invoice', stageVersion: 2, closedAt: null },
    link: { id: 5, caseId: 7, bitrixDealId: DEAL, categoryId: '0', profile: 'actual', stageId: 'UC_VVQPQB', externalModifiedAt: null, syncStatus: 'synced' },
    deal: { ID: DEAL, CATEGORY_ID: '0', UF_CRM_1795176618: reference, UF_CRM_6A2FB92FE1881: [VALUE[key]], STAGE_ID: 'WON', DATE_MODIFY: '2030-01-02T10:00:00Z' },
    invoices: [{ id: 1, amount: '1500.000', payments: [] }], minute: 0, inbox: [], stageEvents: [], audit: [], notifications: [],
  };
}
const withRelations = () => ({ ...world.caseRecord, serviceRequest: { ...world.request }, bitrixDealLink: { ...world.link } });
const tx = {
  $queryRaw: async () => [{ id: 7, status: world.caseRecord.status, charter_stage: world.caseRecord.charterStage, stage_version: world.caseRecord.stageVersion }],
  bitrixDealLink: { findUnique: async () => ({ ...world.link }), update: async ({ data }) => { Object.assign(world.link, data); } },
  case: {
    findUnique: async () => withRelations(),
    findMany: async () => [withRelations()],
    update: async ({ data }) => { const { stageVersion, ...rest } = data; Object.assign(world.caseRecord, rest); if (stageVersion) world.caseRecord.stageVersion += 1; },
    updateMany: async ({ data }) => { const c = world.caseRecord; c.charterStage = data.charterStage; c.status = data.status; c.stageVersion += 1; if (data.closedAt) c.closedAt = data.closedAt; return { count: 1 }; },
  },
  caseStageEvent: {
    findFirst: async ({ where }) => world.stageEvents.find((e) => e.idempotencyKey === where.idempotencyKey) || null,
    create: async ({ data }) => { const row = { id: world.stageEvents.length + 1, ...data }; world.stageEvents.push(row); return { ...row }; },
  },
  serviceRequest: { update: async ({ data }) => { Object.assign(world.request, data); } },
  invoice: { findMany: async () => world.invoices },
  payment: { findMany: async () => [] }, // no refund on the Case; refunds are covered in phase4-safety-corrections.test.js
  notification: { create: jest.fn() },
  auditLog: {
    create: async ({ data }) => { world.audit.push(data); },
    findMany: async () => [],
    findFirst: async ({ where }) => world.audit.find((a) => a.action === where.action && a.entityId === where.entityId) || null,
  },
};
let chain = Promise.resolve();
const db = {
  requestEvent: { findMany: async () => [] },
  $transaction: (callback) => { const run = chain.then(() => callback(tx)); chain = run.then(() => undefined, () => undefined); return run; },
  bitrixDealLink: { findUnique: async () => ({ ...world.link, case: withRelations() }) },
  auditLog: tx.auditLog,
  case: tx.case,
  payment: tx.payment,
};
const store = {
  recoverExpiredLeases: async () => {},
  findDueIds: async () => world.inbox.filter((e) => e.status === 'received').map((e) => e.id),
  claim: async (_db, { id, workerId }) => { const e = world.inbox[id - 1]; e.status = 'processing'; e.attempts += 1; return { id, workerId, attempts: e.attempts, dealId: DEAL }; },
  writeResult: async (_db, claim, { status, lastError = null }) => { Object.assign(world.inbox[claim.id - 1], { status, lastError }); return 1; },
};
const api = { getDeal: async () => ({ status: 'ok', deal: { UF_CRM_1795169868: world.request.patientName, UF_CRM_1795171315: world.request.patientContact, ...world.deal } }) };
const last = () => world.inbox[world.inbox.length - 1];
async function move(stageId) {
  world.minute += 1;
  Object.assign(world.deal, { STAGE_ID: stageId, DATE_MODIFY: `2030-01-02T10:${String(world.minute).padStart(2, '0')}:00Z` });
  world.inbox.push({ id: world.inbox.length + 1, status: 'received', attempts: 0, lastError: null });
  await runInboxWorker({ prisma: db, store, api, env: envFor(world.request.serviceKey), log, workerId: 'w', enqueuePush: jest.fn() });
  return last();
}
const resolve = (over = {}) => review.resolveDealReview({ caseId: 7, actor: SUPER, reasonCode: 'payment_verified', prisma: db, ...over });
const audits = (action) => world.audit.filter((a) => a.action === action);
const settle = () => { world.invoices[0].payments = [paid('1500.000')]; };

beforeEach(() => {
  log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  chain = Promise.resolve();
  build();
});

describe('full settlement, from HumanCare payment records only', () => {
  // The Case-wide refund reads, answered from the same rows.
  const noFlags = { findMany: async () => [] };
  const check = (invoices) => caseSettlement({
    invoice: { findMany: jest.fn(async () => invoices) },
    payment: { findMany: async () => invoices.flatMap((i) => i.payments).filter((p) => p.kind === 'refund' && p.status !== 'failed') },
    auditLog: noFlags,
  }, 7);
  const invoice = (...payments) => ({ id: 1, amount: '1500.000', payments });

  test.each([
    ['no invoice', [], 'no_invoice'],
    ['nothing paid', [invoice()], 'unpaid'],
    ['a pending order', [invoice(paid('1500.000', 'payment', 'pending'))], 'unpaid'],
    ['a part payment', [invoice(paid('500.000'))], 'partially_paid'],
    ['a refund, even after full payment', [invoice(paid('1500.000'), paid('1500.000', 'refund'))], 'refunded'],
    ['a second invoice still open', [invoice(paid('1500.000')), invoice()], 'unpaid'],
  ])('%s is not settled', async (_name, invoices, code) => {
    expect(await check(invoices)).toEqual({ settled: false, code });
  });

  test('the whole amount, in one payment or several, settles it', async () => {
    expect(await check([invoice(paid('1500.000'))])).toEqual({ settled: true, code: 'paid' });
    expect(await check([invoice(paid('500.000'), paid('1000.000'))])).toEqual({ settled: true, code: 'paid' });
  });

  test('only issued invoices of the accepted, current quotation count', async () => {
    const prisma = { invoice: { findMany: jest.fn(async () => []) }, payment: { findMany: async () => [] }, auditLog: { findMany: async () => [] } };
    await caseSettlement(prisma, 7);
    expect(prisma.invoice.findMany.mock.calls[0][0].where).toEqual({ caseId: 7, source: 'quotation', status: 'issued', quotation: { is: { status: 'accepted', supersededAt: null } } });
  });
});

describe.each([[PC], [S], [W]])('%s: WON', (key) => {
  beforeEach(() => build(key));

  test('with full settlement completes the Case', async () => {
    settle();
    expect((await move('WON')).status).toBe('processed');
    expect(world.caseRecord).toMatchObject({ status: 'completed', charterStage: 'completed' });
    expect(world.link.syncStatus).toBe('synced');
  });

  test('without it: Commercial stays open under review (one record and alert, invoices untouched, no notification); Private Charter completes as before', async () => {
    if (key === PC) {
      await move('WON');
      expect(world.caseRecord).toMatchObject({ status: 'completed', charterStage: 'completed' });
      expect(world.link.syncStatus).toBe('synced');
      expect(audits('bitrix.deal.won_review_required')).toEqual([]);
      return;
    }
    const invoices = JSON.stringify(world.invoices);
    await move('WON');
    expect(world.caseRecord).toMatchObject({ status: 'in_progress', charterStage: 'invoice', closedAt: null });
    expect(world.link).toMatchObject({ syncStatus: 'won_review', stageId: 'WON' });
    expect(audits('bitrix.deal.won_review_required')).toMatchObject([{ caseId: 7, reasonCode: 'unpaid' }]);
    expect(log.error.mock.calls.filter((c) => c[0].includes('WON without full payment'))).toHaveLength(1);
    expect(JSON.stringify(world.invoices)).toBe(invoices);
    expect(world.stageEvents).toEqual([]);
    expect(tx.notification.create).not.toHaveBeenCalled();
    expect(await move('WON')).toMatchObject({ lastError: 'quarantined:completed_during_won_review' });
    expect(audits('bitrix.deal.won_review_required')).toHaveLength(1);
  });
});

describe('a WON review', () => {
  test('a part payment, authorized or not, does not complete the Case', async () => {
    world.invoices[0].payments = [paid('500.000')];
    await move('WON');
    expect(audits('bitrix.deal.won_review_required')[0].reasonCode).toBe('partially_paid');
    expect(world.caseRecord.status).toBe('in_progress');
  });

  test('is not completed automatically even after the payment arrives; a Superadmin completes it', async () => {
    await move('WON');
    await expect(resolve({ action: 'complete' })).rejects.toMatchObject({ statusCode: 409, publicCode: 'payment_not_settled' });
    settle();
    expect(await move('WON')).toMatchObject({ lastError: 'quarantined:completed_during_won_review' });
    expect(world.caseRecord.status).toBe('in_progress');
    expect(await resolve({ action: 'complete' })).toEqual({ caseId: 7, resolved: true, action: 'complete' });
    expect(world.caseRecord).toMatchObject({ status: 'completed', charterStage: 'completed' });
    expect(world.caseRecord.closedAt).toBeInstanceOf(Date);
    expect(world.stageEvents).toMatchObject([{ stage: 'completed', source: 'admin_review', actorId: '3' }]);
    expect(audits('bitrix.deal.review_resolved')[0]).toMatchObject({ actorType: 'admin', actorId: '3', actorRole: 'superadmin', reasonCode: 'payment_verified', afterData: { mode: 'complete' } });
    expect(tx.notification.create).not.toHaveBeenCalled();
  });

  test('resumed while unpaid, the same held WON asks nothing again; once paid, the next WON completes', async () => {
    await move('WON');
    await resolve({ reasonCode: 'awaiting_payment' });
    expect(world.link.syncStatus).toBe('synced');
    expect(world.caseRecord.status).toBe('in_progress');
    expect(await move('WON')).toMatchObject({ lastError: 'ignored:no_change' });
    expect(audits('bitrix.deal.won_review_required')).toHaveLength(1);
    settle();
    await move('WON');
    expect(world.caseRecord.status).toBe('completed');
  });

  test('a move to Lost turns it into a Lost review, which "complete" never settles', async () => {
    await move('WON');
    await move('LOSE');
    expect(world.link.syncStatus).toBe('lost_review');
    expect(audits('bitrix.deal.lost_review_required')).toHaveLength(1);
    settle();
    expect(await move('WON')).toMatchObject({ lastError: 'quarantined:completed_during_lost_review' });
    await expect(resolve({ action: 'complete' })).rejects.toMatchObject({ publicCode: 'action_not_allowed' });
  });
});

describe('only a Superadmin settles or dismisses', () => {
  test.each([[ADMIN], [{ id: 4, role: undefined }], [null], [{ id: 'x', role: 'superadmin' }]])('actor %p is refused before anything is read', async (actor) => {
    const untouchable = { $transaction: jest.fn(), auditLog: { findFirst: jest.fn() } };
    await expect(review.resolveDealReview({ caseId: 7, actor, reasonCode: 'awaiting_payment', prisma: untouchable })).rejects.toMatchObject({ statusCode: 403 });
    await expect(review.dismissQuarantinedEvent({ inboxEventId: 1, actor, reasonCode: 'reviewed_no_action', prisma: untouchable })).rejects.toMatchObject({ statusCode: 403 });
    expect(untouchable.$transaction).not.toHaveBeenCalled();
    expect(untouchable.auditLog.findFirst).not.toHaveBeenCalled();
  });

  test('a reason code is required', async () => {
    await expect(resolve({ reasonCode: undefined })).rejects.toMatchObject({ publicCode: 'reason_required' });
    await expect(resolve({ reasonCode: 'free text about a patient' })).rejects.toMatchObject({ publicCode: 'reason_required' });
  });

  test('the routes carry the Superadmin check; viewing does not', () => {
    const { adminRouter } = require('../../src/modules/admin/admin.routes');
    const handlers = (path) => adminRouter.stack.find((layer) => layer.route && layer.route.path === path).route.stack.map((s) => s.handle);
    expect(handlers('/cases/:id/deal-review/resolve')[0]).toBe(requireSuperAdmin);
    expect(handlers('/deal-reviews/quarantined/:id/dismiss')[0]).toBe(requireSuperAdmin);
    expect(handlers('/deal-reviews')).not.toContain(requireSuperAdmin);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    requireSuperAdmin({ user: { adminRole: 'admin' } }, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('dismissing a quarantined event records who, why and when, once', async () => {
    world.audit.push({ action: 'bitrix.deal.inbound_quarantined', entityId: '4', caseId: 7 });
    expect(await review.dismissQuarantinedEvent({ inboxEventId: 4, actor: SUPER, reasonCode: 'reviewed_no_action', prisma: db })).toEqual({ inboxEventId: 4, dismissed: true });
    expect(audits('bitrix.deal.review_dismissed')[0]).toMatchObject({ actorId: '3', actorRole: 'superadmin', reasonCode: 'reviewed_no_action', entityId: '4' });
    await expect(review.dismissQuarantinedEvent({ inboxEventId: 99, actor: SUPER, reasonCode: 'reviewed_no_action', prisma: db })).rejects.toMatchObject({ statusCode: 404 });
  });

  const change = (stage, actor) => review.assertStageChangeAllowed(tx, { caseId: 7, stage, actor });

  test('the existing stage change cannot be used by an Admin to get around a review', async () => {
    await move('LOSE');
    for (const stage of ['in_progress', 'completed', 'cancelled']) await expect(change(stage, ADMIN)).rejects.toMatchObject({ statusCode: 403 });
    await expect(change('cancelled', undefined)).rejects.toMatchObject({ statusCode: 403 });
    await expect(change('completed', SUPER)).rejects.toMatchObject({ publicCode: 'payment_not_settled' });
    expect(world.link.syncStatus).toBe('lost_review');
    await change('cancelled', SUPER);
    expect(world.link.syncStatus).toBe('synced');
    expect(audits('bitrix.deal.review_stage_changed')).toMatchObject([{ actorId: '3', reasonCode: 'stage:cancelled' }]);
  });

  test('without a review any Admin changes other stages as before', async () => {
    for (const stage of ['scheduled', 'in_progress', 'cancelled']) await expect(change(stage, ADMIN)).resolves.toBeUndefined();
    expect(world.audit).toEqual([]);
  });
});

describe('a stage change never completes a payable Case without full settlement', () => {
  const complete = (actor) => review.assertStageChangeAllowed(tx, { caseId: 7, stage: 'completed', actor, request: world.request });

  test('Private Charter: an unpaid Case is completed by any Admin, as before', async () => {
    build(PC);
    world.invoices = [];
    for (const actor of [ADMIN, SUPER, undefined]) await expect(complete(actor)).resolves.toBeUndefined();
    expect(world.audit).toEqual([]);
  });

  test.each([[S], [W]])('%s: refused for an Admin and a Superadmin alike until it is fully paid', async (key) => {
    build(key);
    for (const actor of [ADMIN, SUPER, undefined]) await expect(complete(actor)).rejects.toMatchObject({ statusCode: 409, publicCode: 'payment_not_settled' });
    world.invoices[0].payments = [paid('1499.999')];
    await expect(complete(ADMIN)).rejects.toMatchObject({ publicCode: 'payment_not_settled' });
    settle();
    await expect(complete(ADMIN)).resolves.toBeUndefined();
  });

  test.each([[S], [W]])('%s: with no quotation or invoice it cannot be completed', async (key) => {
    build(key);
    world.invoices = [];
    await expect(complete(SUPER)).rejects.toMatchObject({ message: expect.stringContaining('no_invoice') });
  });

  test.each([['lost_review'], ['won_review']])('resuming a %s removes no safeguard', async (status) => {
    world.link.syncStatus = status;
    await resolve({ reasonCode: 'customer_continuing' });
    await expect(complete(ADMIN)).rejects.toMatchObject({ publicCode: 'payment_not_settled' });
    await expect(complete(SUPER)).rejects.toMatchObject({ publicCode: 'payment_not_settled' });
  });

  test('which Cases are payable: Commercial only', () => {
    for (const serviceKey of ['commercialair', S, W]) expect(review.requiresSettlement({ serviceKey })).toBe(true);
    for (const serviceKey of [PC, 'ground', 'mortal', 'homecare']) expect(review.requiresSettlement({ serviceKey })).toBe(false);
    expect(review.requiresSettlement(null)).toBe(false);
  });
});

// A Commercial Case as the payment modules load it, complete enough to be payable.
const commercialCase = (syncStatus = 'synced') => ({
  case: {
    id: 10, status: 'in_progress', closedAt: null, referenceNumber: 'REQ-1061', serviceRequestId: 61,
    bitrixDealLink: { syncStatus, profile: 'actual', categoryId: '0', bitrixDealId: DEAL },
    serviceRequest: { id: 61, userId: 7, serviceKey: S, referenceNumber: 'REQ-1061', bitrixLeadId: null, patientName: 'E2E-TEST Asha' },
  },
});

describe('part payment needs an Operations authority, and none exists (the real module)', () => {
  const authority = require('../../src/modules/payments/partial-payment-authority');
  const { invoiceView } = require('../../src/modules/payments/patient-invoices.service');
  const { createCheckoutSession } = require('../../src/modules/payments/checkout-session.service');
  const { authorizePartialPayment } = require('../../src/modules/quotations/quotation-invoice.service');
  const { ENV, clock, makeInvoice, makeDb, makeGateway, silentLog, KEY } = kit;
  const record = { allowPartialPayment: true, partialPaymentAuthorizedByAdminId: 2 };
  const authorized = () => makeInvoice({ ...record, ...commercialCase() });

  test('Private Charter: the Admin authorization counts, as before', () => {
    expect(authority.partialPaymentAllowed(makeInvoice(record))).toBe(true);
    expect(invoiceView(makeInvoice(record), [], { env: ENV }).allowPartialPayment).toBe(true);
    expect(authority.partialPaymentAllowed(makeInvoice())).toBe(false);
  });

  test('an invoice loaded without its service fails closed', () => {
    expect(authority.partialPaymentAllowed(makeInvoice({ ...record, case: { id: 10 } }))).toBe(false);
  });

  test('an existing Admin authorization does not count', () => {
    expect(authority.operationsAuthorizationAvailable()).toBe(false);
    expect(authority.partialPaymentAllowed(authorized())).toBe(false);
    expect(invoiceView(authorized(), [], { env: ENV }).allowPartialPayment).toBe(false);
  });

  test('no part order is created or handed out again, the full amount still is, and the record is not changed', async () => {
    const orderDb = makeDb({ invoices: [authorized()] });
    const gateway = makeGateway();
    const create = (body, key) => orders.createPaymentOrder({ userId: 7, invoiceId: '1', idempotencyKey: key, body, db: orderDb, env: ENV, fetchImpl: gateway.fetchImpl, now: () => clock.now(), log: silentLog() });
    await expect(create({ mode: 'partial', amount: '500.00' }, KEY(1))).rejects.toMatchObject({ publicCode: 'partial_not_authorized' });
    expect(gateway.creates()).toHaveLength(0);
    expect((await create({ mode: 'full' }, KEY(2))).created).toBe(true);
    expect(orderDb.state.invoices.get(1)).toMatchObject({ allowPartialPayment: true, partialPaymentAuthorizedByAdminId: 2 });
  });

  test('a part order left open from before gets no checkout', async () => {
    const orderDb = makeDb({
      invoices: [authorized()],
      payments: [{ id: 1, invoiceId: 1, caseId: 10, currency: 'INR', kind: 'payment', amount: '500.00', status: 'pending', method: 'razorpay', razorpayOrderId: 'order_OLD1', externalReference: null }],
    });
    await expect(createCheckoutSession({ userId: 7, invoiceId: '1', db: orderDb, env: ENV, now: () => clock.now() })).rejects.toMatchObject({ publicCode: 'partial_not_authorized' });
  });

  test('Commercial: an Admin cannot record an authorization: nothing is written', async () => {
    const tx = {
      $queryRaw: jest.fn(async () => []),
      invoice: { findUnique: jest.fn(async () => ({ id: 1, caseId: 10, source: 'quotation', status: 'issued', allowPartialPayment: false })), updateMany: jest.fn() },
      case: { findFirst: jest.fn(async () => commercialCase().case) },
      auditLog: { create: jest.fn() },
    };
    const prisma = { invoice: tx.invoice, $transaction: async (callback) => callback(tx) };
    await expect(authorizePartialPayment({ invoiceId: '1', adminId: 2, adminRole: 'superadmin' }, { prisma })).rejects.toMatchObject({ publicCode: 'operations_authority_unavailable' });
    expect(tx.invoice.updateMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });
});

// ---- orders -------------------------------------------------------------------------------------------------------------------------------------
describe('payment orders: partial authorization and review', () => {
  const { ENV, clock, makeInvoice, makeDb, makeGateway, silentLog, KEY } = kit;
  let orderDb; let gateway;
  const setup = (over = {}) => {
    orderDb = makeDb({ invoices: [makeInvoice({ ...commercialCase(), ...over })] });
    gateway = makeGateway();
  };
  const create = (body = { mode: 'full' }, key = KEY(1)) => orders.createPaymentOrder({
    userId: 7, invoiceId: '1', idempotencyKey: key, body, db: orderDb, env: ENV, fetchImpl: gateway.fetchImpl, now: () => clock.now(), log: silentLog(),
  });
  const reviewed = (syncStatus) => commercialCase(syncStatus);
  beforeEach(() => { clock.t = Date.parse('2026-11-20T10:00:00.000Z'); });

  test('Commercial: a part payment is refused with or without the old authorization flag', async () => {
    for (const over of [{}, { allowPartialPayment: true }]) {
      setup(over);
      await expect(create({ mode: 'partial', amount: '500.00' })).rejects.toMatchObject({ publicCode: 'partial_not_authorized' });
      expect(gateway.creates()).toHaveLength(0);
    }
  });

  test('Private Charter: an authorized part payment creates an order, and an unauthorized one does not', async () => {
    orderDb = makeDb({ invoices: [makeInvoice({ allowPartialPayment: true })] });
    gateway = makeGateway();
    expect((await create({ mode: 'partial', amount: '500.00' })).created).toBe(true);
    orderDb = makeDb({ invoices: [makeInvoice()] });
    await expect(create({ mode: 'partial', amount: '500.00' }, KEY(2))).rejects.toMatchObject({ publicCode: 'partial_not_authorized' });
  });

  test.each([['lost_review'], ['won_review']])('under %s no order is created and Razorpay is not called', async (syncStatus) => {
    setup(reviewed(syncStatus));
    await expect(create()).rejects.toMatchObject({ publicCode: 'invoice_not_payable' });
    expect(gateway.creates()).toHaveLength(0);
    expect(orderDb.state.payments).toEqual([]);
  });

  test('every order transaction takes the Case lock before the invoice, as the review does', async () => {
    setup();
    await create();
    const byTx = {};
    for (const lock of orderDb.state.locks) (byTx[lock.tx] = byTx[lock.tx] || []).push(lock.table);
    for (const tables of Object.values(byTx)) expect(tables.slice(0, 2)).toEqual(['cases', 'invoices']);
  });

  test('a review that opens while the order is being created cancels it', async () => {
    setup();
    gateway.hooks.beforeCreateReply = () => { Object.assign(orderDb.state.invoices.get(1), reviewed('lost_review')); };
    await expect(create()).rejects.toMatchObject({ publicCode: 'invoice_not_payable' });
    expect(orderDb.state.payments.map((p) => [p.status, p.razorpayOrderId])).toEqual([['cancelled', null]]);
  });

  test('an order made before the review is not handed out again during it, and is after it ends', async () => {
    setup();
    await create();
    Object.assign(orderDb.state.invoices.get(1), reviewed('lost_review'));
    await expect(create()).rejects.toMatchObject({ publicCode: 'invoice_not_payable' });
    Object.assign(orderDb.state.invoices.get(1), reviewed('synced'));
    expect((await create()).outcome).toBe('ok');
    expect(gateway.creates()).toHaveLength(1);
  });
});

// ---- captures -----------------------------------------------------------------------------------------------------------------------------------
describe('a successful Razorpay payment is always recorded, review or not', () => {
  let money;
  const makeMoney = (reviewStatus = 'synced') => {
    const state = {
      reviewStatus, locks: [], audits: [], caseWrites: 0,
      payment: { id: 100, invoiceId: 1, caseId: 10, currency: 'INR', kind: 'payment', refundOfPaymentId: null, amount: '1500.000', status: 'pending', method: 'razorpay', externalReference: null, transactedAt: null, razorpayOrderId: 'order_ABC1' },
    };
    let queue = Promise.resolve();
    const client = {
      $queryRaw: async (strings) => {
        const sql = strings.join('?').replace(/\s+/g, ' ').trim();
        if (/FROM bitrix_deal_links/.test(sql)) return [{ syncStatus: state.reviewStatus }];
        if (/^SELECT id FROM (\w+)/.test(sql)) { state.locks.push(/FROM (\w+)/.exec(sql)[1]); if (state.onCaseLock && /FROM cases/.test(sql)) state.onCaseLock(); return []; }
        if (/FROM invoices/.test(sql)) return [{ id: 1, caseId: 10, status: 'issued', amount: '1500.000', currency: 'INR' }];
        if (/WHERE id = \?/.test(sql)) return [{ ...state.payment }];
        return state.payment.status === 'completed' ? [{ kind: 'payment', amount: state.payment.amount }] : [];
      },
      payment: {
        findUnique: async () => ({ ...state.payment }),
        updateMany: async ({ where, data }) => { if (state.payment.status !== where.status) return { count: 0 }; Object.assign(state.payment, data); return { count: 1 }; },
      },
      case: { update: async () => { state.caseWrites += 1; } },
      invoice: { findUnique: async () => ({ id: 1, caseId: 10, case: { serviceRequest: { serviceKey: S } } }) }, // a Commercial invoice
      bitrixDealLink: { update: async () => { state.caseWrites += 1; } },
      auditLog: {
        create: async ({ data }) => {
          if (data.idempotencyKey && state.audits.some((a) => a.entityId === data.entityId && a.idempotencyKey === data.idempotencyKey)) throw Object.assign(new Error('unique'), { code: 'P2002' });
          state.audits.push(data);
        },
      },
    };
    return {
      state,
      db: { ...client, $transaction: (fn) => { const run = queue.then(() => fn(client)); queue = run.then(() => undefined, () => undefined); return run; } },
    };
  };
  const capture = () => captures.completePaymentFromCapture(money.db, {
    razorpayOrderId: 'order_ABC1', razorpayPaymentId: 'pay_P1', amountMinor: 150000, currency: 'INR', transactedAt: new Date('2026-11-20T10:00:00Z'), eventType: 'payment.captured',
  });
  const flags = () => money.state.audits.filter((a) => a.action === 'payment.received_during_review');

  test('before any review: completed, no review indication', async () => {
    money = makeMoney('synced');
    expect(await capture()).toMatchObject({ outcome: 'completed', flagged: false });
    expect(flags()).toEqual([]);
    expect(money.state.locks).toEqual(['cases', 'invoices', 'payments']);
  });

  test.each([['lost_review'], ['won_review']])('during %s: completed and flagged; the review and the Case are not touched', async (status) => {
    money = makeMoney(status);
    expect(await capture()).toMatchObject({ outcome: 'completed', flagged: true });
    expect(money.state.payment).toMatchObject({ status: 'completed', externalReference: 'pay_P1' });
    expect(flags()).toMatchObject([{ caseId: 10, reasonCode: status, afterData: { paymentId: 100, invoiceId: 1, reconciliationRequired: true } }]);
    expect(money.state.reviewStatus).toBe(status);
    expect(money.state.caseWrites).toBe(0);
  });

  test('after the review is settled: completed with no indication', async () => {
    money = makeMoney('lost_review');
    money.state.reviewStatus = 'synced';
    await capture();
    expect(flags()).toEqual([]);
  });

  test('duplicate and simultaneous deliveries complete it once and flag it once', async () => {
    money = makeMoney('lost_review');
    const results = await Promise.all([capture(), capture(), capture()]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['completed', 'duplicate_capture', 'duplicate_capture']);
    expect(flags()).toHaveLength(1);
    expect(money.state.audits.filter((a) => a.action === 'payment.completed')).toHaveLength(1);
  });

  test('a review committed while the payment waited for the Case lock is seen', async () => {
    money = makeMoney('synced');
    money.state.onCaseLock = () => { money.state.reviewStatus = 'lost_review'; };
    await capture();
    expect(flags()).toHaveLength(1);
  });
});

describe('a payment and a WON arriving together', () => {
  test.each([['payment first'], ['WON first']])('%s: never completed without the money, never lost', async (order) => {
    // Both take the Case lock, so one runs entirely before the other.
    const pay = () => db.$transaction(async () => { settle(); });
    if (order === 'payment first') {
      await pay();
      await move('WON');
      expect(world.caseRecord.status).toBe('completed');
    } else {
      await move('WON');
      await pay();
      expect(world.caseRecord.status).toBe('in_progress');
      expect(world.link.syncStatus).toBe('won_review');
      expect(world.invoices[0].payments).toHaveLength(1);
    }
  });
});

describe('Corporate Cases', () => {
  test('have no service request, so the stage-change guard (Commercial only) is never applied to them', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '../../src/modules/cases/cases.service.js'), 'utf8');
    expect(source).toContain('if (commercial) await require(\'../bitrix/deal-review\').assertStageChangeAllowed');
    expect(source).toContain('caseRecord.serviceRequest ? await prisma.case.findUnique');
  });
});
