jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const {
  MVT_ENTITY_TYPE_ID,
  MVT_CATEGORY_ID,
  BitrixSpaCallError,
  toCamelUfKey,
  createSpaItem,
  getSpaItem,
  listSpaItems,
  updateSpaItem,
  findSpaItemsByTitle,
  getSpaFiles,
  updateSpaFiles,
  getSpaFileField,
} = require('../../src/modules/bitrix/bitrix-spa.api');
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { buildMvtSpaFields, mvtSpaEligibilityProblem } = require('../../src/modules/bitrix/mvt-spa');
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { MVT_FIELD, MVT_OPTIONS, MVT_PROFILE, MVT_STAGES, PROFILE_MVT } = require('../../src/modules/bitrix/bitrix-profiles');
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { dealServiceStatus, serviceCapabilityStatus } = require('../../src/modules/bitrix/deal-services');
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { ensureMvtSpaCreation } = require('../../src/modules/bitrix/deal-outbox');
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const {
  shareableDocumentType,
  shareEligibilityProblem,
  dealVerificationProblem,
} = require('../../src/modules/bitrix/deal-document-safeguards');
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { syncMvtStages } = require('../../src/modules/bitrix/mvt-stage-sync');
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { makeHandler } = require('../../src/modules/bitrix/bitrix-inbound.controller');
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { toPatientRequest } = require('../../src/modules/requests/request-response');
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { quotationCaseProblem } = require('../../src/modules/quotations/quotation-eligibility');
const { quotationFieldsForProfile, readQuotationSignature } = require('../../src/modules/bitrix/quotation-outbox');
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { SPECIALTIES } = require('../../src/modules/requests/medical-value-travel.validation');

const ENV_MVT_ON = {
  BITRIX_SYNC_ENABLED: 'true',
  BITRIX_MVT_SPA_ENABLED: 'true',
  BITRIX_MVT_QUOTATION_ENABLED: 'true',
  BITRIX_MVT_STAGE_SYNC_ENABLED: 'true',
  BITRIX24_WEBHOOK_URL: 'https://example.bitrix24.in/rest/1/secret/',
  BITRIX_ALLOWED_PORTAL_HOST: 'example.bitrix24.in',
};

const jsonResponse = (body, status = 200) => ({
  status,
  ok: status >= 200 && status < 300,
  text: async () => JSON.stringify(body),
});

describe('Bitrix SPA 1042 API Adapter (bitrix-spa.api.js)', () => {
  it('converts UF_CRM_6_* and UF_CRM_PHONE_MOBILE to camelCase keys', () => {
    expect(toCamelUfKey('UF_CRM_PHONE_MOBILE')).toBe('ufCrmPhoneMobile');
    expect(toCamelUfKey('UF_CRM_6_1790046997770')).toBe('ufCrm6_1790046997770');
    expect(toCamelUfKey('UF_CRM_1775637288921')).toBe('ufCrm_1775637288921');
  });

  it('sends crm.item.add with entityTypeId 1042 and categoryId 14', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return jsonResponse({ result: { item: { id: 9001, categoryId: 14, stageId: 'DT1042_14:NEW' } } });
    };
    const res = await createSpaItem({ title: 'REQ-1001', UF_CRM_1775637288921: 'Asha' }, { env: ENV_MVT_ON, fetchImpl });
    expect(res.itemId).toBe('9001');
    expect(calls[0].url).toContain('crm.item.add.json');
    expect(calls[0].body.entityTypeId).toBe(MVT_ENTITY_TYPE_ID);
    expect(calls[0].body.fields.categoryId).toBe(MVT_CATEGORY_ID);
  });

  it('supports crm.item.get, crm.item.list, and crm.item.update for entityTypeId 1042', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      if (url.endsWith('crm.item.get.json')) {
        return jsonResponse({ result: { item: { id: 9001, categoryId: 14, title: 'REQ-1001', stageId: 'DT1042_14:NEW' } } });
      }
      if (url.endsWith('crm.item.list.json')) {
        return jsonResponse({ result: { items: [{ id: 9001, categoryId: 14, title: 'REQ-1001', stageId: 'DT1042_14:NEW' }] }, total: 1 });
      }
      return jsonResponse({ result: { item: { id: 9001 } } });
    };
    const got = await getSpaItem('9001', { env: ENV_MVT_ON, fetchImpl });
    expect(got.status).toBe('ok');
    expect(got.item.id).toBe(9001);

    const listed = await listSpaItems({ filter: { '=title': 'REQ-1001' } }, { env: ENV_MVT_ON, fetchImpl });
    expect(listed.status).toBe('ok');
    expect(listed.items).toHaveLength(1);

    const found = await findSpaItemsByTitle('REQ-1001', { env: ENV_MVT_ON, fetchImpl });
    expect(found).toEqual({ status: 'single', itemIds: ['9001'], stageId: 'DT1042_14:NEW' });

    const updated = await updateSpaItem('9001', { title: 'REQ-1001' }, { env: ENV_MVT_ON, fetchImpl });
    expect(updated.ok).toBe(true);
    expect(calls.every((c) => c.body.entityTypeId === 1042)).toBe(true);
  });

  it('classifies Bitrix API errors as definitive and timeouts/5xx as ambiguous', async () => {
    await expect(createSpaItem({ title: 'REQ-1' }, {
      env: ENV_MVT_ON,
      fetchImpl: async () => jsonResponse({ error: 'ERROR_CORE', error_description: 'Invalid field' }, 400),
    })).rejects.toMatchObject({ name: 'BitrixSpaCallError', outcome: 'definitive', code: 'bitrix_error' });

    await expect(createSpaItem({ title: 'REQ-1' }, {
      env: ENV_MVT_ON,
      fetchImpl: async () => jsonResponse({}, 502),
    })).rejects.toMatchObject({ name: 'BitrixSpaCallError', outcome: 'ambiguous', code: 'server_error' });
  });

  it('reads and updates UF_CRM_6_1790046997770 (with underscores) in camelCase', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (url.endsWith('crm.item.get.json')) {
        return jsonResponse({ result: { item: { id: 9001, categoryId: 14, [MVT_FIELD.MEDICAL_REPORTS]: [{ id: 101 }] } } });
      }
      return jsonResponse({ result: { item: { id: 9001 } } });
    };
    const files = await getSpaFiles('9001', { env: ENV_MVT_ON, fetchImpl, documentsField: MVT_FIELD.MEDICAL_REPORTS, documentsMultiple: true });
    expect(files).toEqual({ status: 'ok', ids: ['101'] });

    await updateSpaFiles('9001', [{ id: '101' }, { fileData: ['report.pdf', 'JVBERi0='] }], {
      env: ENV_MVT_ON, fetchImpl, documentsField: MVT_FIELD.MEDICAL_REPORTS, documentsMultiple: true,
    });
    expect(calls[1].useOriginalUfNames).toBe('N');
    expect(calls[1].fields.ufCrm6_1790046997770).toEqual([{ id: 101 }, ['report.pdf', 'JVBERi0=']]);
  });

  it('reads Quotation PDF multiple-file field UF_CRM_6_1790046633394 without leaking urlMachine', async () => {
    const fetchImpl = async () => jsonResponse({
      result: { item: { id: 9001, categoryId: 14, [MVT_FIELD.QUOTATION_PDF]: [{ id: 776, urlMachine: 'https://old' }, { id: 777, urlMachine: 'https://secret-download' }] } },
    });
    const res = await getSpaFileField('9001', MVT_FIELD.QUOTATION_PDF, { env: ENV_MVT_ON, fetchImpl, capability: 'quotation', allowMultiple: true, fileId: '777' });
    expect(res.status).toBe('ok');
    expect(res.file.id).toBe('777');
    expect(res.file.urlMachine).toBe('https://secret-download');
    expect(JSON.stringify(res.file)).not.toContain('secret-download');
  });
});

describe('MVT SPA Field Mapping (mvt-spa.js)', () => {
  it('maps all confirmed fields, enums, and shared UF_CRM_PHONE_MOBILE, never UF_CRM_6_1797512824', () => {
    const caseRecord = { id: 10, referenceNumber: 'REQ-1010', patientName: 'Asha Nair', status: 'submitted' };
    const request = {
      id: 10,
      serviceKey: 'medvalue',
      transferScope: 'international',
      patientName: 'Asha Nair',
      patientAge: 61,
      patientGender: 'Female',
      patientContact: '+919876543210',
      relationship: 'Mother',
      country: 'India',
      destinationCountryCode: 'AE',
      preferredDate: new Date('2027-01-15T00:00:00.000Z'),
      specialty: 'Oncology',
      otherSpecialty: null,
      description: 'Knee pain for two years.',
    };
    const fields = buildMvtSpaFields(caseRecord, request);
    expect(fields).not.toHaveProperty('title');
    expect(fields).toMatchObject({
      categoryId: 14,
      stageId: 'DT1042_14:NEW',
      [MVT_FIELD.PATIENT_NAME]: 'Asha Nair',
      [MVT_FIELD.PATIENT_AGE]: 61,
      [MVT_FIELD.PATIENT_GENDER]: 5220,
      [MVT_FIELD.PATIENT_CONTACT]: '+919876543210',
      [MVT_FIELD.RELATIONSHIP]: 7602,
      [MVT_FIELD.TREATMENT_SCOPE]: 7548,
      [MVT_FIELD.DESTINATION_COUNTRY]: 'United Arab Emirates',
      [MVT_FIELD.SPECIALTY_REQUIRED]: 7552,
      [MVT_FIELD.PREFERRED_TREATMENT_DATE]: '2027-01-15',
      [MVT_FIELD.MEDICAL_HISTORY]: 'Knee pain for two years.',
    });
    expect(fields).not.toHaveProperty('UF_CRM_6_1797512824');
    expect(fields).not.toHaveProperty(MVT_FIELD.MEDICAL_REPORTS);
    expect(fields).not.toHaveProperty(MVT_FIELD.QUOTATION_PDF);
  });

  it('covers all 24 approved specialties in MVT_OPTIONS.SPECIALTY_REQUIRED', () => {
    for (const s of SPECIALTIES) {
      expect(MVT_OPTIONS.SPECIALTY_REQUIRED[s]).toBeGreaterThan(0);
    }
    expect(MVT_OPTIONS.GENDER).toEqual({ male: 5218, female: 5220, other: 5222 });
    expect(MVT_OPTIONS.TREATMENT_SCOPE).toEqual({ domestic: 7546, international: 7548 });
    expect(Object.keys(MVT_OPTIONS.RELATIONSHIP)).toHaveLength(10);

    const fields = quotationFieldsForProfile(MVT_PROFILE);
    expect(fields).toEqual({ FILE: MVT_FIELD.QUOTATION_PDF, AMOUNT: 'opportunity', CURRENCY: 'currencyId' });
    expect(readQuotationSignature({
      [MVT_FIELD.QUOTATION_PDF]: [{ id: 777 }],
      opportunity: 250000,
      currencyId: 'INR',
    }, fields, MVT_PROFILE)).toEqual({ fileId: '777', amountRaw: '250000', currencyRaw: 'INR' });
  });
});

describe('MVT Routing, Reliability, Documents, Stages & Quotations', () => {
  it('activates MVT service only when BITRIX_SYNC_ENABLED and BITRIX_MVT_SPA_ENABLED are true', () => {
    expect(dealServiceStatus('medvalue', {}).active).toBe(false);
    expect(dealServiceStatus('medvalue', ENV_MVT_ON).active).toBe(true);
    expect(serviceCapabilityStatus('medvalue', 'quotation', ENV_MVT_ON).allowed).toBe(true);
    expect(serviceCapabilityStatus('medvalue', 'stage_sync', ENV_MVT_ON).allowed).toBe(true);
  });

  it('creates entity-type-aware BitrixDealLink and idempotent IntegrationOutbox row via ensureMvtSpaCreation', async () => {
    const created = [];
    const tx = {
      bitrixDealLink: {
        findUnique: async () => null,
        create: async ({ data }) => { created.push({ link: data }); return { id: 1, ...data }; },
      },
      integrationOutbox: {
        findUnique: async () => null,
        create: async ({ data }) => { created.push({ event: data }); return { id: 2, ...data }; },
      },
    };
    const res = await ensureMvtSpaCreation(tx, { id: 55, serviceRequestId: 55, status: 'submitted' }, { id: 55, serviceKey: 'medvalue', bitrixLeadId: null });
    expect(res.linkCreated).toBe(true);
    expect(res.eventCreated).toBe(true);
    expect(created[0].link).toMatchObject({ entityType: 'spa', entityTypeId: 1042, categoryId: '14', profile: PROFILE_MVT });
    expect(created[1].event.payload).toMatchObject({ profile: PROFILE_MVT, entityType: 'spa', entityTypeId: 1042 });
  });

  it('enforces Medical Report sharing safeguards and SPA 1042 verification', () => {
    expect(shareableDocumentType('medvalue')).toBe('Medical Report');
    const caseRecord = { id: 55, serviceRequestId: 55, referenceNumber: 'REQ-1055', status: 'submitted', serviceRequest: { id: 55, userId: 9, serviceKey: 'medvalue', bitrixLeadId: null } };
    const link = { id: 1, caseId: 55, entityType: 'spa', entityTypeId: 1042, categoryId: '14', profile: 'mvt', bitrixDealId: '9001', syncStatus: 'synced' };

    expect(shareEligibilityProblem({ caseRecord, link, document: { scanStatus: 'pending', sha256: 'abc' } })).toBe('document_not_clean');
    expect(shareEligibilityProblem({ caseRecord, link, document: { scanStatus: 'clean', sha256: 'abc' } })).toBeNull();
    expect(dealVerificationProblem({ caseRecord, link, deal: { id: 9001, entityTypeId: 1042, categoryId: 14, title: 'HWW/26-27/263' } })).toBeNull();
    expect(dealVerificationProblem({ caseRecord, link, deal: { id: 9001, entityTypeId: 1042, categoryId: 16, title: 'HWW/26-27/263' } })).toBe('category_mismatch');
    expect(dealVerificationProblem({ caseRecord, link: { ...link, entityType: 'deal' }, deal: { id: 9001, entityTypeId: 1042, categoryId: 14 } })).toBe('entity_type_mismatch');
    expect(dealVerificationProblem({ caseRecord, link, deal: { id: 9001, entityTypeId: 2, categoryId: 14 } })).toBe('entity_type_mismatch');
  });

  it('maps only the 5 approved patient-facing stages, uses entity association (not title), and ignores internal stages in mvt-stage-sync', async () => {
    expect(Object.keys(MVT_STAGES)).toEqual(['DT1042_14:NEW', 'DT1042_14:PREPARATION', 'DT1042_14:UC_C4JUHW', 'DT1042_14:CLIENT', 'DT1042_14:SUCCESS']);

    const updates = [];
    const prismaMock = {
      bitrixDealLink: {
        findMany: async () => [{
          id: 1, caseId: 55, bitrixDealId: '9001', entityType: 'spa', entityTypeId: 1042, profile: 'mvt', categoryId: '14', stageId: 'DT1042_14:NEW',
          case: { id: 55, referenceNumber: 'REQ-1055', status: 'submitted', serviceRequest: { id: 55, serviceKey: 'medvalue', status: 'submitted' } },
        }],
      },
      $transaction: async (fn) => fn({
        $queryRaw: async () => [{ id: 55, status: 'submitted', stage_version: 1 }],
        bitrixDealLink: { findUnique: async () => ({ stageId: 'DT1042_14:NEW' }), update: async (args) => { updates.push(args); } },
        caseStageEvent: { findFirst: async () => null, create: async (args) => { updates.push({ event: args.data }); } },
        case: { updateMany: async () => ({ count: 1 }) },
        serviceRequest: { updateMany: async () => ({ count: 1 }) },
        auditLog: { create: async () => ({}) },
      }),
    };
    // Invalid SPA association (wrong entityTypeId / categoryId) must be skipped
    const badEntityRes = await syncMvtStages({
      prisma: prismaMock,
      env: ENV_MVT_ON,
      api: { getSpaItem: async () => ({ status: 'ok', item: { id: 9001, entityTypeId: 2, categoryId: 14, title: 'HWW/26-27/263', stageId: 'DT1042_14:UC_C4JUHW', updatedTime: '2026-12-17T10:00:00Z' } }) },
    });
    expect(badEntityRes.applied).toBe(0);

    // Internal stage should be ignored
    const internalRes = await syncMvtStages({
      prisma: prismaMock,
      env: ENV_MVT_ON,
      api: { getSpaItem: async () => ({ status: 'ok', item: { id: 9001, entityTypeId: 1042, categoryId: 14, title: 'HWW/26-27/263', stageId: 'DT1042_14:LOSE', updatedTime: '2026-12-17T10:00:00Z' } }) },
    });
    expect(internalRes.applied).toBe(0);

    // Approved stage DT1042_14:UC_C4JUHW -> in_progress (even when Bitrix title is auto-generated Reference ID HWW/26-27/263)
    const validRes = await syncMvtStages({
      prisma: prismaMock,
      env: ENV_MVT_ON,
      api: { getSpaItem: async () => ({ status: 'ok', item: { id: 9001, entityTypeId: 1042, categoryId: 14, title: 'HWW/26-27/263', stageId: 'DT1042_14:UC_C4JUHW', updatedTime: '2026-12-17T10:05:00Z' } }) },
    });
    expect(validRes.applied).toBe(1);
    expect(updates.some((u) => u.event && u.event.reasonCode === 'bitrix:DT1042_14:UC_C4JUHW')).toBe(true);
  });

  it('accepts ONCRMDYNAMICITEMUPDATE for entityTypeId 1042 in inbound webhook controller', async () => {
    const stored = [];
    const handler = makeHandler({
      db: { integrationInbox: { create: async ({ data }) => { stored.push(data); return data; } } },
      env: { BITRIX_INBOUND_APPLICATION_TOKEN: 'a_very_secure_inbound_token_1234' },
    });
    const res = { status: (code) => ({ json: (body) => ({ code, body }) }) };
    await handler({
      body: {
        auth: { application_token: 'a_very_secure_inbound_token_1234' },
        event: 'ONCRMDYNAMICITEMUPDATE',
        ts: '1797512000',
        data: { FIELDS: { ID: '9001', ENTITY_TYPE_ID: '1042' } },
      },
    }, res);
    expect(stored[0]).toMatchObject({ entityType: 'spa', entityId: '9001', eventType: 'ONCRMDYNAMICITEMUPDATE', status: 'received' });
  });

  it('builds mvtTracking in toPatientRequest and validates quotationCaseProblem for MVT', () => {
    const out = toPatientRequest({
      id: 55,
      serviceKey: 'medvalue',
      status: 'in_progress',
      case: {
        id: 55,
        status: 'in_progress',
        stageEvents: [{ id: 1, stage: 'in_progress', reasonCode: 'bitrix:DT1042_14:CLIENT', occurredAt: new Date() }],
        quotations: [{ status: 'accepted', supersededAt: null }],
      },
    });
    expect(out.mvtTracking).toEqual({
      currentStage: 'confirm',
      quotationAccepted: true,
      stages: ['enquiry', 'quotation', 'in_progress', 'confirm', 'completed'],
    });

    const caseRecord = {
      id: 55,
      serviceRequestId: 55,
      referenceNumber: 'REQ-1055',
      status: 'submitted',
      bitrixDealLink: { bitrixDealId: '9001', profile: PROFILE_MVT, categoryId: '14' },
    };
    const request = { id: 55, userId: 9, serviceKey: 'medvalue', referenceNumber: 'REQ-1055', bitrixLeadId: null };
    expect(quotationCaseProblem(caseRecord, request, ENV_MVT_ON)).toBeNull();
    expect(mvtSpaEligibilityProblem(caseRecord, request)).toBeNull();
  });
});
