jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { clearTeleMedicalReview, MEDICAL_REVIEW_CLEARED_STAGE } = require('../../src/modules/cases/tele-medical-review.service');
const { syncTeleStages } = require('../../src/modules/bitrix/tele-stage-sync');
const { toPatientRequest } = require('../../src/modules/requests/request-response');
const { TELE_SPA_FLAG, TELE_STAGE_SYNC_FLAG } = require('../../src/modules/bitrix/bitrix-config');

const teleStageEnv = {
  BITRIX_SYNC_ENABLED: 'true',
  [TELE_SPA_FLAG]: 'true',
  [TELE_STAGE_SYNC_FLAG]: 'true',
};

describe('Phase 5 Step 4: Admin medical review, inbound stage sync & 5-milestone tracking', () => {
  afterEach(() => jest.restoreAllMocks());

  test('4A. clearTeleMedicalReview enforces role, tele service, open status, and idempotency', async () => {
    let stageEvent = null;
    const audits = [];
    const caseRecord = {
      id: 100,
      referenceNumber: 'REQ-1100',
      status: 'submitted',
      serviceRequest: { id: 200, serviceKey: 'tele' },
    };
    const prisma = {
      $queryRaw: jest.fn(async () => [{ id: 100, status: caseRecord.status }]),
      case: { findUnique: jest.fn(async () => caseRecord) },
      caseStageEvent: {
        findFirst: jest.fn(async () => stageEvent),
        create: jest.fn(async ({ data }) => {
          stageEvent = { id: 1, ...data, occurredAt: new Date('2026-12-20T10:00:00.000Z') };
          return stageEvent;
        }),
      },
      auditLog: {
        create: jest.fn(async ({ data }) => {
          audits.push(data);
          return data;
        }),
      },
      $transaction: jest.fn(async (fn) => fn(prisma)),
    };

    // Unauthorized roles rejected
    await expect(clearTeleMedicalReview({ caseId: 100, adminId: 1, adminRole: 'patient' }, { prisma })).rejects.toMatchObject({ statusCode: 403 });
    await expect(clearTeleMedicalReview({ caseId: 100, adminId: null, adminRole: 'admin' }, { prisma })).rejects.toMatchObject({ statusCode: 401 });

    // Non-tele rejected
    caseRecord.serviceRequest.serviceKey = 'medvalue';
    await expect(clearTeleMedicalReview({ caseId: 100, adminId: 7, adminRole: 'admin' }, { prisma })).rejects.toMatchObject({ statusCode: 400, publicCode: 'not_teleconsultation' });
    caseRecord.serviceRequest.serviceKey = 'tele';

    // Closed case rejected
    caseRecord.status = 'completed';
    await expect(clearTeleMedicalReview({ caseId: 100, adminId: 7, adminRole: 'admin' }, { prisma })).rejects.toMatchObject({ statusCode: 409, publicCode: 'case_closed' });
    caseRecord.status = 'submitted';

    // First valid clearance records event + audit
    const res1 = await clearTeleMedicalReview({ caseId: 100, adminId: 7, adminRole: 'admin' }, { prisma });
    expect(res1).toEqual({
      alreadyCleared: false,
      caseId: 100,
      stage: MEDICAL_REVIEW_CLEARED_STAGE,
      clearedAt: '2026-12-20T10:00:00.000Z',
      clearedByAdminId: '7',
    });
    expect(audits).toHaveLength(1);

    // Duplicate clearance is idempotent and preserves original actor/timestamp
    const res2 = await clearTeleMedicalReview({ caseId: 100, adminId: 99, adminRole: 'superadmin' }, { prisma });
    expect(res2).toEqual({
      alreadyCleared: true,
      caseId: 100,
      stage: MEDICAL_REVIEW_CLEARED_STAGE,
      clearedAt: '2026-12-20T10:00:00.000Z',
      clearedByAdminId: '7',
    });
    expect(prisma.caseStageEvent.create).toHaveBeenCalledTimes(1);
    expect(audits).toHaveLength(1);
  });

  test('4B. syncTeleStages maps Activate->in_progress, Case Completed->completed, and ignores Quoted/Invoice/Deal lost/Junk', async () => {
    const baseLink = {
      id: 1,
      caseId: 100,
      entityType: 'spa',
      entityTypeId: 1066,
      categoryId: '42',
      profile: 'tele',
      bitrixDealId: '9001',
      externalModifiedAt: null,
      case: {
        id: 100,
        referenceNumber: 'REQ-1100',
        status: 'submitted',
        stageVersion: 0,
        serviceRequest: { id: 200, serviceKey: 'tele', status: 'submitted' },
      },
    };

    const makePrisma = () => {
      const stageEvents = [];
      const tx = {
        $queryRaw: jest.fn(async (strings) => {
          const sql = strings.join('');
          if (sql.includes('FROM cases')) return [{ id: 100, status: baseLink.case.status, stage_version: baseLink.case.stageVersion }];
          return [{ id: 200, status: baseLink.case.serviceRequest.status }];
        }),
        bitrixDealLink: { findUnique: jest.fn(async () => baseLink), update: jest.fn(async () => ({})) },
        caseStageEvent: {
          findFirst: jest.fn(async () => null),
          create: jest.fn(async ({ data }) => { stageEvents.push(data); return data; }),
        },
        case: { updateMany: jest.fn(async () => ({ count: 1 })) },
        serviceRequest: { updateMany: jest.fn(async () => ({ count: 1 })) },
        auditLog: { create: jest.fn(async () => ({})) },
      };
      return {
        stageEvents,
        prisma: {
          bitrixDealLink: { findMany: jest.fn(async () => [baseLink]) },
          $transaction: jest.fn(async (fn) => fn(tx)),
        },
      };
    };

    // Quoted, Invoice, Deal lost, Junk are ignored
    for (const ignoredStage of ['DT1066_42:PREPARATION', 'DT1066_42:CLIENT', 'DT1066_42:UC_OBR1A5', 'DT1066_42:FAIL', 'DT1066_42:UC_0MMKGK']) {
      const { prisma, stageEvents } = makePrisma();
      const api = {
        getSpaItem: jest.fn(async () => ({
          status: 'ok',
          item: { id: 9001, entityTypeId: 1066, categoryId: 42, stageId: ignoredStage, updatedTime: '2026-12-20T12:00:00Z' },
        })),
      };
      const res = await syncTeleStages({ prisma, api, env: teleStageEnv, gateway: { canStartPortal: () => ({ ok: true }) } });
      expect(res).toEqual({ active: true, checked: 1, applied: 0 });
      expect(stageEvents).toHaveLength(0);
    }

    // Activate -> in_progress
    {
      const { prisma, stageEvents } = makePrisma();
      const api = {
        getSpaItem: jest.fn(async () => ({
          status: 'ok',
          item: { id: 9001, entityTypeId: 1066, categoryId: 42, stageId: 'DT1066_42:UC_IHTE5U', updatedTime: '2026-12-20T12:05:00Z' },
        })),
      };
      const res = await syncTeleStages({ prisma, api, env: teleStageEnv, gateway: { canStartPortal: () => ({ ok: true }) } });
      expect(res).toEqual({ active: true, checked: 1, applied: 1 });
      expect(stageEvents[0].stage).toBe('in_progress');
    }

    // Case Completed -> completed
    {
      const { prisma, stageEvents } = makePrisma();
      const api = {
        getSpaItem: jest.fn(async () => ({
          status: 'ok',
          item: { id: 9001, entityTypeId: 1066, categoryId: 42, stageId: 'DT1066_42:SUCCESS', updatedTime: '2026-12-20T12:10:00Z' },
        })),
      };
      const res = await syncTeleStages({ prisma, api, env: teleStageEnv, gateway: { canStartPortal: () => ({ ok: true }) } });
      expect(res).toEqual({ active: true, checked: 1, applied: 1 });
      expect(stageEvents[0].stage).toBe('completed');
    }
  });

  test('4C. toPatientRequest builds 5-milestone teleTracking strictly from approved sources', () => {
    const baseReq = {
      id: 200,
      serviceKey: 'tele',
      status: 'submitted',
      case: {
        id: 100,
        status: 'submitted',
        stageEvents: [{ id: 1, stage: 'submitted', occurredAt: '2026-12-20T09:00:00Z' }],
        quotations: [{ id: 301, status: 'published', supersededAt: null }],
      },
    };

    // Published quotation alone does NOT mark Quote approved or Medical review cleared
    const s1 = toPatientRequest(baseReq).teleTracking;
    expect(s1.currentStage).toBe('request_received');
    expect(s1.medicalReviewCleared).toBe(false);
    expect(s1.quotationAccepted).toBe(false);
    expect(s1.stages).toEqual(['request_received', 'medical_review_cleared', 'quote_approved', 'in_progress', 'completed']);

    // Admin medical review cleared -> milestone 2
    const s2 = toPatientRequest({
      ...baseReq,
      case: {
        ...baseReq.case,
        stageEvents: [...baseReq.case.stageEvents, { id: 2, stage: 'medical_review_cleared', occurredAt: '2026-12-20T10:00:00Z' }],
      },
    }).teleTracking;
    expect(s2.currentStage).toBe('medical_review_cleared');
    expect(s2.medicalReviewCleared).toBe(true);

    // Patient accepted quotation -> milestone 3
    const s3 = toPatientRequest({
      ...baseReq,
      case: {
        ...baseReq.case,
        stageEvents: [...baseReq.case.stageEvents, { id: 2, stage: 'medical_review_cleared', occurredAt: '2026-12-20T10:00:00Z' }],
        quotations: [{ id: 301, status: 'accepted', decidedAt: '2026-12-20T11:00:00Z', supersededAt: null }],
      },
    }).teleTracking;
    expect(s3.currentStage).toBe('quote_approved');
    expect(s3.quotationAccepted).toBe(true);

    // Bitrix Activate -> milestone 4
    const s4 = toPatientRequest({
      ...baseReq,
      status: 'in_progress',
      case: { ...baseReq.case, status: 'in_progress' },
    }).teleTracking;
    expect(s4.currentStage).toBe('in_progress');

    // Bitrix Case Completed -> milestone 5
    const s5 = toPatientRequest({
      ...baseReq,
      status: 'completed',
      case: { ...baseReq.case, status: 'completed' },
    }).teleTracking;
    expect(s5.currentStage).toBe('completed');
  });
});
