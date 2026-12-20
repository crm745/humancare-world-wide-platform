jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { getActiveQuotation, acceptQuotation, rejectQuotation } = require('../../src/modules/quotations/patient-quotations.service');
const { ensureInvoiceForQuotation } = require('../../src/modules/quotations/quotation-invoice.service');
const { processTeleConfirmEvents, TELE_CONFIRM_EVENT, TELE_CONFIRMED_STAGE_ID } = require('../../src/modules/bitrix/tele-stage-sync');
const { TELE_SPA_FLAG, TELE_QUOTATION_FLAG } = require('../../src/modules/bitrix/bitrix-config');
const { BitrixSpaCallError } = require('../../src/modules/bitrix/bitrix-spa.api');

const teleEnv = {
  BITRIX_SYNC_ENABLED: 'true',
  [TELE_SPA_FLAG]: 'true',
  [TELE_QUOTATION_FLAG]: 'true',
};

describe('Phase 5 Step 3: Teleconsultation patient acceptance, Bitrix Confirmed sync & invoice', () => {
  let prevEnv;
  beforeEach(() => {
    prevEnv = { ...process.env };
    Object.assign(process.env, teleEnv);
  });
  afterEach(() => {
    process.env = prevEnv;
    jest.restoreAllMocks();
  });

  test('1–5. Retrieval, acceptance enqueues Confirmed once, unauthorized blocked, rejection never enqueues Confirmed', async () => {
    const outbox = [];
    let qRow = {
      id: 301,
      caseId: 100,
      versionNumber: 1,
      status: 'published',
      revision: 1,
      liveSlot: 1,
      scanStatus: 'clean',
      amount: '2450.500',
      currency: 'EUR',
      validUntil: null,
      publishedAt: new Date('2026-12-01T00:00:00.000Z'),
      decidedAt: null,
      decidedByUserId: null,
      rejectionReason: null,
      supersededAt: null,
      supersededById: null,
      validationError: null,
      sizeBytes: 1200,
    };
    const caseRecord = {
      id: 100,
      serviceRequestId: 200,
      referenceNumber: 'REQ-1100',
      status: 'submitted',
      bitrixDealLink: { entityType: 'spa', entityTypeId: 1066, profile: 'tele', categoryId: '42', bitrixDealId: '9001', syncStatus: 'synced' },
      serviceRequest: { id: 200, userId: 50, serviceKey: 'tele', referenceNumber: 'REQ-1100', bitrixLeadId: null },
    };

    const prisma = {
      case: {
        findFirst: jest.fn(async ({ where }) => {
          const reqUser = where?.serviceRequest?.userId;
          if (reqUser != null && reqUser !== 50) return null;
          return caseRecord;
        }),
      },
      caseQuotation: {
        findFirst: jest.fn(async () => qRow),
        findUnique: jest.fn(async () => ({ ...qRow })),
        updateMany: jest.fn(async ({ data }) => {
          const { revision: _r, ...rest } = data;
          qRow = { ...qRow, ...rest, revision: qRow.revision + 1 };
          return { count: 1 };
        }),
      },
      auditLog: { create: jest.fn(async () => ({})) },
      integrationOutbox: {
        findUnique: jest.fn(async ({ where }) => outbox.find((e) => e.idempotencyKey === where.idempotencyKey) || null),
        create: jest.fn(async ({ data }) => {
          outbox.push({ id: outbox.length + 1, ...data });
          return data;
        }),
      },
      $queryRaw: jest.fn(async () => [{ id: 100 }]),
      $transaction: jest.fn(async (fn) => fn(prisma)),
    };

    // 1. Retrieval
    const active = await getActiveQuotation({ userId: 50, requestId: 200 }, { prisma });
    expect(active.quotation).toMatchObject({ id: 301, amount: '2450.500', currency: 'EUR', canDecide: true });

    // 2. Unauthorized patient blocked
    await expect(getActiveQuotation({ userId: 999, requestId: 200 }, { prisma })).rejects.toMatchObject({ statusCode: 404 });
    await expect(acceptQuotation({ userId: 999, quotationId: 301 }, { prisma })).rejects.toMatchObject({ statusCode: 404 });

    // 3. Acceptance enqueues Confirmed stage event once
    const acc1 = await acceptQuotation({ userId: 50, quotationId: 301 }, { prisma });
    expect(acc1.alreadyAccepted).toBe(false);
    expect(acc1.quotation.status).toBe('accepted');
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      eventType: TELE_CONFIRM_EVENT,
      entityId: '9001',
      caseId: 100,
      payload: { caseId: 100, quotationId: 301, bitrixDealId: '9001', stageId: TELE_CONFIRMED_STAGE_ID, profile: 'tele' },
    });

    // 4. Duplicate acceptance is idempotent and adds no second outbox event
    const acc2 = await acceptQuotation({ userId: 50, quotationId: 301 }, { prisma });
    expect(acc2.alreadyAccepted).toBe(true);
    expect(outbox).toHaveLength(1);

    // 5. Rejection never enqueues Confirmed
    qRow = { ...qRow, id: 302, status: 'published', decidedAt: null, decidedByUserId: null };
    const rej = await rejectQuotation({ userId: 50, quotationId: 302, reason: 'Too expensive' }, { prisma });
    expect(rej.alreadyRejected).toBe(false);
    expect(outbox).toHaveLength(1);
  });

  test('6. processTeleConfirmEvents updates Bitrix to Confirmed and retries transient failures', async () => {
    let eventRow = {
      id: 1,
      eventType: TELE_CONFIRM_EVENT,
      entityType: 'bitrix_tele_stage',
      entityId: '9001',
      caseId: 100,
      attempts: 0,
      status: 'pending',
      payload: { caseId: 100, quotationId: 301, bitrixDealId: '9001', stageId: TELE_CONFIRMED_STAGE_ID },
    };
    const prisma = {
      integrationOutbox: {
        findMany: jest.fn(async () => (eventRow.status === 'pending' ? [eventRow] : [])),
        updateMany: jest.fn(async ({ data }) => {
          eventRow = { ...eventRow, ...data, ...(data.attempts?.increment ? { attempts: eventRow.attempts + 1 } : {}) };
          return { count: 1 };
        }),
      },
      bitrixDealLink: { updateMany: jest.fn(async () => ({ count: 1 })) },
      auditLog: { create: jest.fn(async () => ({})) },
      $transaction: jest.fn(async (fn) => fn(prisma)),
    };

    const api = {
      updateSpaItem: jest.fn()
        .mockRejectedValueOnce(new BitrixSpaCallError('ambiguous', 'timeout'))
        .mockResolvedValueOnce({ ok: true, item: { id: 9001, stageId: TELE_CONFIRMED_STAGE_ID } }),
    };

    // First attempt fails transiently -> back to pending for retry
    const pass1 = await processTeleConfirmEvents({ prisma, api, env: teleEnv, gateway: { canStartPortal: () => ({ ok: true }) } });
    expect(pass1).toEqual({ active: true, processed: 1, completed: 0, failed: 0 });
    expect(eventRow.status).toBe('pending');

    // Second attempt succeeds
    const pass2 = await processTeleConfirmEvents({ prisma, api, env: teleEnv, gateway: { canStartPortal: () => ({ ok: true }) } });
    expect(pass2).toEqual({ active: true, processed: 1, completed: 1, failed: 0 });
    expect(api.updateSpaItem).toHaveBeenLastCalledWith(
      '9001',
      { stageId: TELE_CONFIRMED_STAGE_ID },
      expect.objectContaining({ entityTypeId: 1066, categoryId: 42, serviceKey: 'tele' }),
    );
    expect(eventRow.status).toBe('completed');
  });

  test('7. Invoice generation uses exact accepted CaseQuotation amount and currency and prevents duplicates', async () => {
    const qRow = {
      id: 301,
      caseId: 100,
      versionNumber: 1,
      status: 'accepted',
      scanStatus: 'clean',
      amount: '2450.500',
      currency: 'EUR',
      publishedAt: new Date('2026-12-01T00:00:00.000Z'),
      decidedAt: new Date('2026-12-02T00:00:00.000Z'),
      decidedByUserId: 50,
      supersededAt: null,
      supersededById: null,
      validationError: null,
    };
    const caseRecord = {
      id: 100,
      serviceRequestId: 200,
      referenceNumber: 'REQ-1100',
      status: 'submitted',
      bitrixDealLink: { entityType: 'spa', entityTypeId: 1066, profile: 'tele', categoryId: '42', bitrixDealId: '9001' },
      serviceRequest: { id: 200, userId: 50, serviceKey: 'tele', referenceNumber: 'REQ-1100', bitrixLeadId: null },
    };
    let invoiceRow = null;
    const prisma = {
      caseQuotation: { findUnique: jest.fn(async () => qRow) },
      case: { findFirst: jest.fn(async () => caseRecord) },
      invoice: {
        findFirst: jest.fn(async () => invoiceRow),
        create: jest.fn(async ({ data }) => {
          invoiceRow = { id: 700, ...data };
          return invoiceRow;
        }),
      },
      auditLog: { create: jest.fn(async () => ({})) },
      $queryRaw: jest.fn(async () => [{ id: 100 }]),
      $transaction: jest.fn(async (fn) => fn(prisma)),
    };

    const inv1 = await ensureInvoiceForQuotation({ quotationId: 301, userId: 50 }, { prisma });
    expect(inv1.created).toBe(true);
    expect(inv1.invoice).toMatchObject({ amount: '2450.500', currency: 'EUR', invoiceNumber: 'INV-REQ-1100-V1' });

    const inv2 = await ensureInvoiceForQuotation({ quotationId: 301, userId: 50 }, { prisma });
    expect(inv2.created).toBe(false);
    expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
  });
});
