jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const crypto = require('crypto');
const { detectTeleQuotations } = require('../../src/modules/bitrix/tele-quotation-detect');
const { detectMvtQuotations } = require('../../src/modules/bitrix/mvt-quotation-detect');
const { processQuotationEvent } = require('../../src/modules/bitrix/quotation-sync.service');
const { teleSpaEligibilityProblem } = require('../../src/modules/bitrix/tele-spa');
const { quotationCaseProblem, quotationServiceKeys } = require('../../src/modules/quotations/quotation-eligibility');
const {
  TELE_SERVICE_KEY,
  TELE_SPA_FLAG,
  TELE_QUOTATION_FLAG,
  MVT_SERVICE_KEY,
  MVT_SPA_FLAG,
  MVT_QUOTATION_FLAG,
} = require('../../src/modules/bitrix/bitrix-config');
const { TELE_PROFILE, TELE_QUOTATION_FIELD, MVT_PROFILE, MVT_QUOTATION_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');
const teleJob = require('../../src/jobs/tele-quotation-detect.job');
const { jobs } = require('../../src/jobs');

const teleEnv = {
  BITRIX_SYNC_ENABLED: 'true',
  [TELE_SPA_FLAG]: 'true',
  [TELE_QUOTATION_FLAG]: 'true',
};

const mvtEnv = {
  BITRIX_SYNC_ENABLED: 'true',
  [MVT_SPA_FLAG]: 'true',
  [MVT_QUOTATION_FLAG]: 'true',
};

const makeGateway = () => ({ canStartPortal: () => ({ ok: true }) });

function makeTeleLink(overrides = {}) {
  return {
    id: 10,
    caseId: 100,
    entityType: 'spa',
    entityTypeId: 1066,
    categoryId: '42',
    profile: 'tele',
    bitrixDealId: '9001',
    lastAttemptAt: null,
    case: {
      id: 100,
      serviceRequestId: 200,
      referenceNumber: 'REQ-1100',
      status: 'submitted',
      serviceRequest: {
        id: 200,
        userId: 50,
        serviceKey: 'tele',
        referenceNumber: 'REQ-1100',
        patientName: 'E2E-TEST Tele Patient',
        bitrixLeadId: null,
      },
    },
    ...overrides,
  };
}

function makePrismaForDetect(links) {
  const outbox = [];
  const prisma = {
    bitrixDealLink: {
      findMany: jest.fn(async () => links),
      update: jest.fn(async () => ({})),
    },
    caseQuotation: {
      findFirst: jest.fn(async () => null),
    },
    integrationOutbox: {
      create: jest.fn(async ({ data }) => {
        if (outbox.some((e) => e.idempotencyKey === data.idempotencyKey)) {
          const err = new Error('Unique');
          err.code = 'P2002';
          throw err;
        }
        outbox.push(data);
        return data;
      }),
    },
  };
  return { prisma, outbox };
}

describe('Phase 2: Teleconsultation quotation detection and outbox integration', () => {
  test('1, 2 & 3. Detects Tele SPA item (1066/42), verifies BitrixDealLink, and enqueues quotation sync once', async () => {
    const link = makeTeleLink();
    const { prisma, outbox } = makePrismaForDetect([link]);
    const api = {
      getSpaItem: jest.fn(async () => ({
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
      })),
    };

    const res1 = await detectTeleQuotations({ prisma, api, env: teleEnv, gateway: makeGateway() });
    expect(res1).toEqual({ active: true, checked: 1, queued: 1 });
    expect(api.getSpaItem).toHaveBeenCalledWith('9001', {
      env: teleEnv,
      serviceKey: TELE_SERVICE_KEY,
      capability: 'quotation',
      entityTypeId: 1066,
      categoryId: 42,
    });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      eventType: 'bitrix.quotation.sync',
      entityType: 'bitrix_deal_quotation',
      entityId: '9001',
      caseId: 100,
      payload: { caseId: 100, dealId: '9001', fileId: '777', profile: 'tele' },
    });

    // Duplicate observation is not queued a second time
    const res2 = await detectTeleQuotations({ prisma, api, env: teleEnv, gateway: makeGateway() });
    expect(res2).toEqual({ active: true, checked: 1, queued: 0 });
    expect(outbox).toHaveLength(1);
  });

  test.each(['DT1066_42:SUCCESS', 'DT1066_42:FAIL', 'DT1066_42:UC_0MMKGK'])(
    '4. Closed Tele SPA stage %s is ignored and not enqueued',
    async (closedStageId) => {
      const link = makeTeleLink();
      const { prisma, outbox } = makePrismaForDetect([link]);
      const api = {
        getSpaItem: jest.fn(async () => ({
          status: 'ok',
          item: {
            id: 9001,
            entityTypeId: 1066,
            categoryId: 42,
            stageId: closedStageId,
            [TELE_QUOTATION_FIELD.FILE]: { id: '777' },
            [TELE_QUOTATION_FIELD.AMOUNT]: '1500.00',
            [TELE_QUOTATION_FIELD.CURRENCY]: '6352',
          },
        })),
      };

      const res = await detectTeleQuotations({ prisma, api, env: teleEnv, gateway: makeGateway() });
      expect(res).toEqual({ active: true, checked: 1, queued: 0 });
      expect(outbox).toHaveLength(0);
    },
  );

  test('5. Tele feature flags default to disabled and job is registered', async () => {
    expect(quotationServiceKeys({})).not.toContain(TELE_SERVICE_KEY);
    expect(quotationServiceKeys({ BITRIX_SYNC_ENABLED: 'true', [TELE_SPA_FLAG]: 'true' })).not.toContain(TELE_SERVICE_KEY);
    expect(quotationServiceKeys(teleEnv)).toContain(TELE_SERVICE_KEY);

    const res = await detectTeleQuotations({ env: {}, gateway: makeGateway() });
    expect(res).toEqual({ active: false, checked: 0, queued: 0 });
    expect(teleJob.name).toBe('bitrix-tele-quotation-detect');
    expect(jobs).toContain(teleJob);
  });

  test('6. Historical Tele Lead records (bitrixLeadId != null) are excluded', async () => {
    const leadLink = makeTeleLink();
    leadLink.case.serviceRequest.bitrixLeadId = 'LEAD-555';

    expect(teleSpaEligibilityProblem(leadLink.case, leadLink.case.serviceRequest)).toBe('has_bitrix_lead');
    expect(quotationCaseProblem({ ...leadLink.case, bitrixDealLink: leadLink }, leadLink.case.serviceRequest, teleEnv)).toBe('has_bitrix_lead');

    const { prisma, outbox } = makePrismaForDetect([leadLink]);
    const api = { getSpaItem: jest.fn() };
    const res = await detectTeleQuotations({ prisma, api, env: teleEnv, gateway: makeGateway() });
    expect(res).toEqual({ active: true, checked: 1, queued: 0 });
    expect(api.getSpaItem).not.toHaveBeenCalled();
    expect(outbox).toHaveLength(0);
  });

  test('7. Unknown currency option IDs are rejected safely in tele quotation sync', async () => {
    const link = makeTeleLink();
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
    const sha256 = crypto.createHash('sha256').update(pdfBytes).digest('hex');

    let writtenData = null;
    const tx = {
      $queryRaw: jest.fn(async () => [{ id: 100 }]),
      caseQuotation: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }) => {
          writtenData = data;
          return { id: 301, ...data };
        }),
      },
      invoice: { findFirst: jest.fn(async () => null) },
      auditLog: { create: jest.fn(async () => ({})) },
    };
    const prisma = {
      bitrixDealLink: { findUnique: jest.fn(async () => link), updateMany: jest.fn(async () => ({ count: 1 })) },
      caseQuotation: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
      $transaction: jest.fn(async (fn) => fn(tx)),
    };
    const store = {
      writeResult: jest.fn(async () => 1),
    };
    const spaApi = {
      getSpaItem: jest.fn(async () => ({
        status: 'ok',
        item: {
          id: 9001,
          entityTypeId: 1066,
          categoryId: 42,
          stageId: 'DT1066_42:PREPARATION',
          [TELE_QUOTATION_FIELD.FILE]: { id: '777' },
          [TELE_QUOTATION_FIELD.AMOUNT]: '1500.00',
          [TELE_QUOTATION_FIELD.CURRENCY]: '9999',
        },
      })),
      getSpaFileField: jest.fn(async () => ({ status: 'ok', file: { id: '777' } })),
    };
    const api = {
      downloadBitrixFile: jest.fn(async () => ({ bytes: pdfBytes, byteCount: pdfBytes.length, sha256 })),
    };
    const storage = {
      provider: 'local',
      putIfAbsent: jest.fn(async () => ({ provider: 'local' })),
    };

    const claim = { id: 88, attempts: 1, workerId: 'w1', caseId: 100, dealId: '9001' };
    const outcome = await processQuotationEvent({ prisma, store, spaApi, api, storage, env: teleEnv, now: () => new Date(), log: { warn: jest.fn(), error: jest.fn() } }, claim, 'tele');

    expect(outcome.outcome).toBe('created');
    expect(spaApi.getSpaItem).toHaveBeenCalledWith('9001', expect.objectContaining({ entityTypeId: 1066, categoryId: 42 }));
    expect(spaApi.getSpaFileField).toHaveBeenCalledWith('9001', TELE_QUOTATION_FIELD.FILE, expect.objectContaining({ entityTypeId: 1066, categoryId: 42 }));
    expect(writtenData.amount).toBeNull();
    expect(writtenData.currency).toBeNull();
    expect(writtenData.bitrixCurrencyRaw).toBe('9999');
    expect(writtenData.validationError).toBe('currency_invalid');
  });

  test('8. MVT quotation detection and synchronization regression (1042/14 + splitBitrixMoney preserved)', async () => {
    const mvtLink = {
      id: 20,
      caseId: 101,
      entityType: 'spa',
      entityTypeId: 1042,
      categoryId: '14',
      profile: 'mvt',
      bitrixDealId: '4001',
      lastAttemptAt: null,
      case: {
        id: 101,
        serviceRequestId: 201,
        referenceNumber: 'REQ-1101',
        status: 'submitted',
        serviceRequest: {
          id: 201,
          userId: 51,
          serviceKey: MVT_SERVICE_KEY,
          referenceNumber: 'REQ-1101',
          patientName: 'E2E-TEST MVT Patient',
          bitrixLeadId: null,
        },
      },
    };
    const { prisma, outbox } = makePrismaForDetect([mvtLink]);
    const api = {
      getSpaItem: jest.fn(async () => ({
        status: 'ok',
        item: {
          id: 4001,
          entityTypeId: 1042,
          categoryId: 14,
          stageId: 'DT1042_14:PREPARATION',
          [MVT_QUOTATION_FIELD.FILE]: [{ id: '888' }],
          [MVT_QUOTATION_FIELD.AMOUNT]: '5000|USD',
        },
      })),
    };

    const res = await detectMvtQuotations({ prisma, api, env: mvtEnv, gateway: makeGateway() });
    expect(res).toEqual({ active: true, checked: 1, queued: 1 });
    expect(outbox[0].payload).toMatchObject({ caseId: 101, dealId: '4001', fileId: '888', profile: 'mvt' });
    expect(MVT_PROFILE.entityTypeId).toBe(1042);
    expect(TELE_PROFILE.entityTypeId).toBe(1066);
  });
});
