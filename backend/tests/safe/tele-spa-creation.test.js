jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { buildTeleSpaFields, teleSpaEligibilityProblem } = require('../../src/modules/bitrix/tele-spa');
const { buildMvtSpaFields } = require('../../src/modules/bitrix/mvt-spa');
const { ensureTeleSpaCreation, ensureMvtSpaCreation, dealCreateIdempotencyKey } = require('../../src/modules/bitrix/deal-outbox');
const { runDealWorker } = require('../../src/modules/bitrix/deal-worker.service');
const { BitrixSpaCallError } = require('../../src/modules/bitrix/bitrix-spa.api');
const { TELE_FIELD, TELE_OPTIONS } = require('../../src/modules/bitrix/bitrix-profiles');
const { TELE_SPA_FLAG } = require('../../src/modules/bitrix/bitrix-config');

const teleEnv = {
  BITRIX_SYNC_ENABLED: 'true',
  [TELE_SPA_FLAG]: 'true',
};

const baseCase = { id: 100, referenceNumber: 'REQ-1100', patientName: 'E2E-TEST Asha Nair', status: 'submitted', serviceRequestId: 200 };
const baseRequest = {
  id: 200,
  serviceKey: 'tele',
  referenceNumber: 'REQ-1100',
  patientName: 'E2E-TEST Asha Nair',
  patientAge: 61,
  patientGender: 'Female',
  country: 'India',
  patientContact: '+91 98765 43210',
  consultationType: 'house_call',
  transferScope: 'international',
  origin: 'Flat 4B, Rose Villa, ' + 'Long Street '.repeat(25) + 'Pune 411001',
  description: 'Present medical issue:\nHigh fever and cough\n\nAllergic issue:\nPenicillin',
  preferredDate: new Date('2026-12-25T00:00:00.000Z'),
  bitrixLeadId: null,
};

describe('Phase 3: Teleconsultation SPA creation and request integration', () => {
  test('1, 2, 3 & 4. Maps all 11 fields, enums, full address, medical/allergy notes, and omits Scope/Date for online', () => {
    const houseCallFields = buildTeleSpaFields(baseCase, baseRequest);
    expect(houseCallFields).toEqual({
      title: 'REQ-1100',
      categoryId: 42,
      stageId: 'DT1066_42:NEW',
      [TELE_FIELD.CONSULTATION_TYPE]: TELE_OPTIONS.CONSULTATION_TYPE.house_call, // 7728
      [TELE_FIELD.CONSULTATION_SCOPE]: TELE_OPTIONS.CONSULTATION_SCOPE.international, // 7732
      [TELE_FIELD.PATIENT_NAME]: 'E2E-TEST Asha Nair',
      [TELE_FIELD.PATIENT_AGE]: 61,
      [TELE_FIELD.PATIENT_GENDER]: TELE_OPTIONS.GENDER.female, // 6334
      [TELE_FIELD.COUNTRY]: 'India',
      [TELE_FIELD.CONTACT_NUMBER]: '+919876543210',
      [TELE_FIELD.CURRENT_ADDRESS]: baseRequest.origin,
      [TELE_FIELD.PRESENT_MEDICAL_ISSUE]: 'High fever and cough',
      [TELE_FIELD.ALLERGY_DETAILS]: 'Penicillin',
      [TELE_FIELD.PREFERRED_VISIT_DATE]: '2026-12-25',
    });
    expect(houseCallFields[TELE_FIELD.CURRENT_ADDRESS].length).toBeGreaterThan(191);

    const onlineFields = buildTeleSpaFields(baseCase, {
      ...baseRequest,
      consultationType: 'online',
      transferScope: 'domestic', // even if stale scope is present, omit for online
      preferredDate: new Date('2026-12-25T00:00:00.000Z'), // omit for online
      patientGender: 'Male',
    });
    expect(onlineFields[TELE_FIELD.CONSULTATION_TYPE]).toBe(6340);
    expect(onlineFields[TELE_FIELD.PATIENT_GENDER]).toBe(6332);
    expect(onlineFields).not.toHaveProperty(TELE_FIELD.CONSULTATION_SCOPE);
    expect(onlineFields).not.toHaveProperty(TELE_FIELD.PREFERRED_VISIT_DATE);

    const domesticOther = buildTeleSpaFields(baseCase, {
      ...baseRequest,
      transferScope: 'domestic',
      patientGender: 'Other',
    });
    expect(domesticOther[TELE_FIELD.CONSULTATION_SCOPE]).toBe(7730);
    expect(domesticOther[TELE_FIELD.PATIENT_GENDER]).toBe(6336);
  });

  test('5. ensureTeleSpaCreation persists BitrixDealLink (spa/tele/42) and outbox event idempotently', async () => {
    let linkRow = null;
    let eventRow = null;
    const tx = {
      bitrixDealLink: {
        findUnique: jest.fn(async () => linkRow),
        create: jest.fn(async ({ data }) => {
          linkRow = { id: 1, bitrixDealId: null, ...data };
          return linkRow;
        }),
      },
      integrationOutbox: {
        findUnique: jest.fn(async () => eventRow),
        create: jest.fn(async ({ data }) => {
          eventRow = { id: 55, ...data };
          return eventRow;
        }),
      },
    };

    const first = await ensureTeleSpaCreation(tx, baseCase, baseRequest);
    expect(first.linkCreated).toBe(true);
    expect(first.eventCreated).toBe(true);
    expect(first.link).toMatchObject({ entityType: 'spa', entityTypeId: 1066, categoryId: '42', profile: 'tele', syncStatus: 'pending' });
    expect(first.event).toMatchObject({
      eventType: 'bitrix.deal.create',
      idempotencyKey: dealCreateIdempotencyKey(100),
      payload: { caseId: 100, serviceRequestId: 200, profile: 'tele', entityType: 'spa', entityTypeId: 1066 },
    });

    // Idempotent second call creates nothing
    const second = await ensureTeleSpaCreation(tx, baseCase, baseRequest);
    expect(second.linkCreated).toBe(false);
    expect(second.eventCreated).toBe(false);
    expect(tx.bitrixDealLink.create).toHaveBeenCalledTimes(1);
    expect(tx.integrationOutbox.create).toHaveBeenCalledTimes(1);
  });

  test('6. Worker creates Tele SPA item (1066/42), links bitrixDealId, and handles retries', async () => {
    const link = { id: 1, caseId: 100, entityType: 'spa', entityTypeId: 1066, categoryId: '42', profile: 'tele', bitrixDealId: null, syncStatus: 'pending' };
    const caseWithRel = { ...baseCase, serviceRequest: baseRequest, bitrixDealLink: link };
    const recorded = [];

    const store = {
      MANUAL_REVIEW_PREFIX: 'manual_review_required',
      recoverExpiredLeases: jest.fn(async () => ({ failed: 0, pending: 0 })),
      findCandidateIds: jest.fn(async (db, status, limit, scope, profile, serviceKey) => (serviceKey === 'tele' && status === 'pending' ? [55] : [])),
      claim: jest.fn(async () => ({ id: 55, fromStatus: 'pending', attempts: 1, workerId: 'w1', caseId: 100, externalCallStartedAt: null, payload: { profile: 'tele' } })),
      markExternalCallStarted: jest.fn(async () => true),
      writeResult: jest.fn(async (tx, claim, data) => { recorded.push(data); return 1; }),
      writeRetry: jest.fn(async () => 1),
    };
    const prisma = {
      case: { findUnique: jest.fn(async () => caseWithRel) },
      bitrixDealLink: { update: jest.fn(async () => ({})) },
      auditLog: { create: jest.fn(async () => ({})), findMany: jest.fn(async () => []) },
      integrationOutbox: { findMany: jest.fn(async () => []) },
      $transaction: jest.fn(async (fn) => fn(prisma)),
    };
    const spaApi = {
      findSpaItemsByTitle: jest.fn(async () => ({ status: 'none', itemIds: [] })),
      createSpaItem: jest.fn(async () => ({ itemId: '9876', item: { id: 9876 } })),
    };

    const res = await runDealWorker({
      prisma,
      store,
      spaApi,
      env: teleEnv,
      gateway: { canStartPortal: () => ({ ok: true }) },
      log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });

    expect(res.claimed).toBe(1);
    expect(spaApi.findSpaItemsByTitle).toHaveBeenCalledWith('REQ-1100', expect.objectContaining({ serviceKey: 'tele', entityTypeId: 1066, categoryId: 42 }));
    expect(spaApi.createSpaItem).toHaveBeenCalledWith(
      expect.objectContaining({ categoryId: 42, stageId: 'DT1066_42:NEW', [TELE_FIELD.CONSULTATION_TYPE]: 7728 }),
      expect.objectContaining({ serviceKey: 'tele', entityTypeId: 1066, categoryId: 42 }),
    );
    expect(recorded[0]).toMatchObject({ status: 'completed' });
    expect(prisma.bitrixDealLink.update).toHaveBeenCalledWith({
      where: { caseId: 100 },
      data: expect.objectContaining({ syncStatus: 'synced', bitrixDealId: '9876', stageId: 'DT1066_42:NEW' }),
    });

    // Transient blocking error triggers retryLater
    const err = Object.assign(new BitrixSpaCallError('definitive', 'bitrix_error', 'rate limit'), { bitrixCode: 'QUERY_LIMIT_EXCEEDED' });
    spaApi.createSpaItem.mockRejectedValueOnce(err);
    await runDealWorker({
      prisma,
      store,
      spaApi,
      env: teleEnv,
      gateway: { canStartPortal: () => ({ ok: true }) },
      log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    expect(store.writeRetry).toHaveBeenCalledTimes(1);
  });

  test('7. Historical Tele Lead records are excluded from SPA creation', async () => {
    const leadReq = { ...baseRequest, bitrixLeadId: 'LEAD-42' };
    expect(teleSpaEligibilityProblem(baseCase, leadReq)).toBe('has_bitrix_lead');
    await expect(ensureTeleSpaCreation({}, baseCase, leadReq)).rejects.toThrow('has_bitrix_lead');
  });

  test('8. MVT SPA mapping and outbox creation regression remain intact', async () => {
    const mvtCase = { id: 101, referenceNumber: 'REQ-1101', patientName: 'E2E-TEST MVT', status: 'submitted', serviceRequestId: 201 };
    const mvtReq = { id: 201, serviceKey: 'medvalue', referenceNumber: 'REQ-1101', patientName: 'E2E-TEST MVT', patientGender: 'Male', bitrixLeadId: null };
    const mvtFields = buildMvtSpaFields(mvtCase, mvtReq);
    expect(mvtFields.categoryId).toBe(14);
    expect(mvtFields.stageId).toBe('DT1042_14:NEW');

    const tx = {
      bitrixDealLink: { findUnique: jest.fn(async () => null), create: jest.fn(async ({ data }) => ({ id: 2, ...data })) },
      integrationOutbox: { findUnique: jest.fn(async () => null), create: jest.fn(async ({ data }) => ({ id: 56, ...data })) },
    };
    const mvtOutbox = await ensureMvtSpaCreation(tx, mvtCase, mvtReq);
    expect(mvtOutbox.link).toMatchObject({ entityType: 'spa', entityTypeId: 1042, categoryId: '14', profile: 'mvt' });
  });
});
