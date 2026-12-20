jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const crypto = require('crypto');
const { readSettings } = require('../../src/modules/quotations/quotation-auto-publish.config');
const { processOne } = require('../../src/modules/quotations/quotation-auto-publish.service');
const { TELE_SPA_FLAG, TELE_QUOTATION_FLAG } = require('../../src/modules/bitrix/bitrix-config');
const { TELE_QUOTATION_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');
const bitrixSpaApi = require('../../src/modules/bitrix/bitrix-spa.api');
const bitrixDealApi = require('../../src/modules/bitrix/bitrix-deal.api');

const teleAutoEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'mysql://user:pass@localhost:3306/humancare_dev',
  QUOTATION_AUTO_PUBLISH: 'true',
  QUOTATION_AUTO_PUBLISH_FROM: '2026-01-01T00:00:00.000Z',
  QUOTATION_AUTO_PUBLISH_ADMIN_ID: '1',
  BITRIX_SYNC_ENABLED: 'true',
  [TELE_SPA_FLAG]: 'true',
  [TELE_QUOTATION_FLAG]: 'true',
};

describe('Phase 5 Step 2: Teleconsultation automatic quotation publication', () => {
  afterEach(() => jest.restoreAllMocks());

  test('1. Tele auto-publish config is independent of MVT and defaults to disabled', () => {
    expect(readSettings({}).problem).toBe('switch_off');
    expect(readSettings({ ...teleAutoEnv, [TELE_QUOTATION_FLAG]: 'false' }).problem).toBe('quotation_sync_inactive');

    const { settings, problem } = readSettings(teleAutoEnv);
    expect(problem).toBeUndefined();
    expect(settings.serviceKeys).toEqual(['tele']);
  });

  test('2. Clean settled Tele quotation is auto-confirmed and auto-published with notification + push', async () => {
    const prevEnv = { ...process.env };
    Object.assign(process.env, teleAutoEnv);
    try {
    const { settings } = readSettings(teleAutoEnv);
    const pdfBytes = Buffer.from('%PDF-1.4\n%%EOF');
    const sha256 = crypto.createHash('sha256').update(pdfBytes).digest('hex');

    let qRow = {
      id: 301,
      caseId: 100,
      versionNumber: 1,
      status: 'draft',
      revision: 0,
      scanStatus: 'clean',
      amount: '1500.000',
      currency: 'INR',
      bitrixDealId: '9001',
      bitrixFileId: '777',
      bitrixAmountRaw: '1500.00',
      bitrixCurrencyRaw: 'INR',
      validationError: null,
      storageKey: 'quotations/100/q.pdf',
      storageProvider: 'local',
      sha256,
      sizeBytes: pdfBytes.length,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
      scannedAt: new Date('2026-12-01T00:05:00.000Z'),
    };
    const caseRecord = {
      id: 100,
      serviceRequestId: 200,
      referenceNumber: 'REQ-1100',
      status: 'submitted',
      bitrixDealLink: { entityType: 'spa', entityTypeId: 1066, profile: 'tele', categoryId: '42', bitrixDealId: '9001', syncStatus: 'synced' },
      serviceRequest: { id: 200, userId: 50, serviceKey: 'tele', referenceNumber: 'REQ-1100', patientName: 'Asha Nair', bitrixLeadId: null },
    };

    jest.spyOn(bitrixSpaApi, 'getSpaItem').mockResolvedValue({
      status: 'ok',
      item: {
        id: 9001,
        entityTypeId: 1066,
        categoryId: 42,
        stageId: 'DT1066_42:PREPARATION',
        [TELE_QUOTATION_FIELD.FILE]: { id: '777' },
        [TELE_QUOTATION_FIELD.AMOUNT]: '1500.00',
        [TELE_QUOTATION_FIELD.CURRENCY]: '7734',
      },
    });
    jest.spyOn(bitrixSpaApi, 'getSpaFileField').mockResolvedValue({ status: 'ok', file: { id: '777' } });
    jest.spyOn(bitrixDealApi, 'downloadBitrixFile').mockResolvedValue({ sha256 });

    const notifications = [];
    const enqueuePush = jest.fn(async () => ({ queued: 1 }));
    const prisma = {
      adminUser: { findUnique: jest.fn(async () => ({ id: 1, role: 'admin', status: 'active', disabledAt: null, lockedUntil: null })), findMany: jest.fn(async () => [{ id: 1, name: 'Admin' }]) },
      case: { findFirst: jest.fn(async () => caseRecord), findUnique: jest.fn(async () => caseRecord) },
      serviceRequest: { findUnique: jest.fn(async () => ({ id: 200, userId: 50 })) },
      caseQuotation: {
        findUnique: jest.fn(async () => ({ ...qRow })),
        findFirst: jest.fn(async ({ where }) => (where && where.status === 'accepted' ? null : where && where.liveSlot === 1 ? null : { ...qRow })),
        findMany: jest.fn(async () => [{ ...qRow }]),
        updateMany: jest.fn(async ({ data }) => {
          const { revision: _r, ...rest } = data;
          qRow = { ...qRow, ...rest, revision: qRow.revision + 1 };
          return { count: 1 };
        }),
      },
      invoice: { findFirst: jest.fn(async () => null) },
      bitrixDealLink: { findUnique: jest.fn(async () => caseRecord.bitrixDealLink) },
      user: { findUnique: jest.fn(async () => ({ id: 50 })) },
      notification: {
        findUnique: jest.fn(async () => null),
        create: jest.fn(async ({ data }) => {
          const n = { id: 1, ...data };
          notifications.push(n);
          return n;
        }),
      },
      auditLog: { create: jest.fn(async () => ({})), findFirst: jest.fn(async () => null) },
      $queryRaw: jest.fn(async () => [{ id: 100 }]),
      $transaction: jest.fn(async (fn) => fn(prisma)),
    };
    const storage = { readVerified: jest.fn(async () => pdfBytes), hashOf: jest.fn(async () => sha256) };
    const ctx = {
      prisma,
      storage,
      enqueuePush,
      env: { ...teleAutoEnv, NODE_ENV: 'development' },
      now: () => new Date('2026-12-01T00:10:00.000Z'),
      log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    };

    const res = await processOne(ctx, settings, 301);
    expect(res).toEqual({ id: 301, outcome: 'published' });
    expect(qRow.status).toBe('published');
    expect(notifications).toHaveLength(1);
    expect(notifications[0].kind).toBe('quotation_ready');
    expect(enqueuePush).toHaveBeenCalledTimes(1);

    // Duplicate sweep on already-published version does nothing
    const res2 = await processOne(ctx, settings, 301);
    expect(res2).toEqual({ id: 301, outcome: 'not_working_version' });
    expect(enqueuePush).toHaveBeenCalledTimes(1);
    } finally {
      process.env = prevEnv;
    }
  });

  test.each([
    ['pending', '1500.000', 'INR', null, 'scan_not_clean'],
    ['infected', '1500.000', 'INR', null, 'scan_not_clean'],
    ['error', '1500.000', 'INR', null, 'scan_not_clean'],
    ['clean', null, 'INR', 'amount_missing', 'quotation_invalid'],
    ['clean', null, null, 'currency_invalid', 'quotation_invalid'],
  ])('3. Blocks draft when scan=%s, amount=%s, currency=%s, err=%s -> %s', async (scanStatus, amount, currency, validationError, expectedOutcome) => {
    const { settings } = readSettings(teleAutoEnv);
    const qRow = {
      id: 302,
      caseId: 100,
      versionNumber: 1,
      status: 'draft',
      revision: 0,
      scanStatus,
      amount,
      currency,
      validationError,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
      scannedAt: new Date('2026-12-01T00:05:00.000Z'),
    };
    const prisma = {
      caseQuotation: {
        findUnique: jest.fn(async () => qRow),
        findFirst: jest.fn(async () => qRow),
      },
    };
    const res = await processOne({ prisma, env: teleAutoEnv, now: () => new Date('2026-12-01T00:10:00.000Z'), log: { warn: jest.fn(), error: jest.fn() } }, settings, 302);
    expect(res).toEqual({ id: 302, outcome: expectedOutcome });
  });
});
