const {
  MVT_ENTITY_TYPE_ID,
  MVT_CATEGORY_ID,
  createSpaItem,
  getSpaItem,
  listSpaItems,
  updateSpaItem,
  findSpaItemsByTitle,
} = require('../../src/modules/bitrix/bitrix-spa.api');
const {
  MVT_PROFILE,
  PROFILE_MVT,
  TELE_PROFILE,
  PROFILE_TELE,
  TELE_STAGES,
  TELE_QUOTED_STAGE_ID,
  TELE_QUOTATION_FIELD,
  TELE_QUOTATION_CURRENCY_OPTIONS,
  ALL_PROFILES,
  referenceFieldOf,
  profileForCategory,
  quotationFieldsForProfile,
} = require('../../src/modules/bitrix/bitrix-profiles');
const {
  MVT_SERVICE_KEY,
  MVT_SPA_FLAG,
  MVT_QUOTATION_FLAG,
  MVT_STAGE_SYNC_FLAG,
  isMvtSpaEnabled,
  TELE_SERVICE_KEY,
  TELE_SPA_FLAG,
  TELE_QUOTATION_FLAG,
  TELE_STAGE_SYNC_FLAG,
  isTeleSpaKey,
  isTeleSpaRequested,
  isTeleSpaEnabled,
} = require('../../src/modules/bitrix/bitrix-config');
const {
  dealServiceFor,
  dealServiceStatus,
  serviceCapabilityStatus,
  OWN_PROFILE_SERVICES,
} = require('../../src/modules/bitrix/deal-services');
const { readQuotationSignature } = require('../../src/modules/bitrix/quotation-outbox');
const { parseQuotationMoney } = require('../../src/modules/bitrix/quotation-money');

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const result = handler(url, body);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ result }),
    };
  };
  return { calls, fetchImpl };
}

const mvtEnv = {
  BITRIX_SYNC_ENABLED: 'true',
  BITRIX_ALLOWED_PORTAL_HOST: 'example.bitrix24.in',
  BITRIX24_WEBHOOK_URL: 'https://example.bitrix24.in/rest/1/token/',
  [MVT_SPA_FLAG]: 'true',
};

const teleEnv = {
  BITRIX_SYNC_ENABLED: 'true',
  BITRIX_ALLOWED_PORTAL_HOST: 'example.bitrix24.in',
  BITRIX24_WEBHOOK_URL: 'https://example.bitrix24.in/rest/1/token/',
  [TELE_SPA_FLAG]: 'true',
};

describe('Phase 1: Teleconsultation SPA profile, flags, capability, and API generalization', () => {
  test('1. MVT default SPA entity (1042) and category (14) behavior is unchanged', async () => {
    expect(MVT_ENTITY_TYPE_ID).toBe(1042);
    expect(MVT_CATEGORY_ID).toBe(14);

    const { calls, fetchImpl } = mockFetch((url, body) => {
      if (url.endsWith('crm.item.add.json')) return { item: { id: 501, categoryId: body.fields.categoryId } };
      if (url.endsWith('crm.item.get.json')) return { item: { id: 501, categoryId: 14, stageId: 'DT1042_14:NEW' } };
      if (url.endsWith('crm.item.list.json')) return { items: [{ id: 501, categoryId: 14, stageId: 'DT1042_14:NEW', title: 'REQ-1001' }] };
      if (url.endsWith('crm.item.update.json')) return { item: { id: 501, stageId: 'DT1042_14:CLIENT' } };
      return {};
    });

    await createSpaItem({ title: 'REQ-1001' }, { env: mvtEnv, fetchImpl, serviceKey: MVT_SERVICE_KEY });
    await getSpaItem('501', { env: mvtEnv, fetchImpl, serviceKey: MVT_SERVICE_KEY });
    await listSpaItems({ filter: { '=title': 'REQ-1001' } }, { env: mvtEnv, fetchImpl, serviceKey: MVT_SERVICE_KEY });
    await updateSpaItem('501', { stageId: 'DT1042_14:CLIENT' }, { env: mvtEnv, fetchImpl, serviceKey: MVT_SERVICE_KEY });
    const found = await findSpaItemsByTitle('REQ-1001', { env: mvtEnv, fetchImpl, serviceKey: MVT_SERVICE_KEY });

    expect(found.status).toBe('single');
    expect(calls[0].body.entityTypeId).toBe(1042);
    expect(calls[0].body.fields.categoryId).toBe(14);
    expect(calls[1].body.entityTypeId).toBe(1042);
    expect(calls[2].body.entityTypeId).toBe(1042);
    expect(calls[2].body.filter.categoryId).toBe(14);
    expect(calls[3].body.entityTypeId).toBe(1042);
  });

  test('2. Teleconsultation uses entity 1066 and category 42 across profile, service, and SPA API', async () => {
    expect(TELE_PROFILE.name).toBe(PROFILE_TELE);
    expect(TELE_PROFILE.entityType).toBe('spa');
    expect(TELE_PROFILE.entityTypeId).toBe(1066);
    expect(TELE_PROFILE.categoryId).toBe(42);
    expect(TELE_PROFILE.newStageId).toBe('DT1066_42:NEW');
    expect(TELE_QUOTED_STAGE_ID).toBe('DT1066_42:PREPARATION');
    expect(Object.keys(TELE_STAGES)).toEqual([
      'DT1066_42:NEW',
      'DT1066_42:PREPARATION',
      'DT1066_42:CLIENT',
      'DT1066_42:UC_IHTE5U',
      'DT1066_42:SUCCESS',
    ]);
    expect(ALL_PROFILES[PROFILE_TELE]).toBe(TELE_PROFILE);
    expect(referenceFieldOf(TELE_PROFILE)).toBe('title');
    expect(profileForCategory(42)).toBe(TELE_PROFILE);
    expect(profileForCategory(14)).toBe(MVT_PROFILE);

    const teleService = dealServiceFor(TELE_SERVICE_KEY);
    expect(OWN_PROFILE_SERVICES[TELE_SERVICE_KEY]).toBe(teleService);
    expect(teleService.entityType).toBe('spa');
    expect(teleService.entityTypeId).toBe(1066);
    expect(teleService.pipeline.fixedProfile).toBe(TELE_PROFILE);

    const { calls, fetchImpl } = mockFetch((url, body) => {
      if (url.endsWith('crm.item.add.json')) return { item: { id: 901, categoryId: body.fields.categoryId } };
      if (url.endsWith('crm.item.get.json')) return { item: { id: 901, categoryId: 42, stageId: 'DT1066_42:NEW' } };
      if (url.endsWith('crm.item.list.json')) return { items: [{ id: 901, categoryId: 42, stageId: 'DT1066_42:NEW', title: 'REQ-2001' }] };
      if (url.endsWith('crm.item.update.json')) return { item: { id: 901, stageId: 'DT1066_42:CLIENT' } };
      return {};
    });

    const opts = { env: teleEnv, fetchImpl, serviceKey: TELE_SERVICE_KEY, entityTypeId: 1066, categoryId: 42 };
    await createSpaItem({ title: 'REQ-2001' }, opts);
    await getSpaItem('901', opts);
    await listSpaItems({ filter: { '=title': 'REQ-2001' } }, opts);
    await updateSpaItem('901', { stageId: 'DT1066_42:CLIENT' }, opts);
    const found = await findSpaItemsByTitle('REQ-2001', opts);

    expect(found.status).toBe('single');
    expect(calls[0].body.entityTypeId).toBe(1066);
    expect(calls[0].body.fields.categoryId).toBe(42);
    expect(calls[1].body.entityTypeId).toBe(1066);
    expect(calls[2].body.entityTypeId).toBe(1066);
    expect(calls[2].body.filter.categoryId).toBe(42);
    expect(calls[3].body.entityTypeId).toBe(1066);
  });

  test('3. Tele profile contains exact quotation field IDs and single-file configuration', () => {
    expect(TELE_QUOTATION_FIELD).toEqual({
      FILE: 'UF_CRM_10_1796454373618',
      AMOUNT: 'UF_CRM_10_1796454332307',
      CURRENCY: 'UF_CRM_10_1796455049166',
    });
    expect(TELE_PROFILE.quotationFields).toEqual(TELE_QUOTATION_FIELD);
    expect(TELE_PROFILE.quotationFileMultiple).toBe(false);
    expect(quotationFieldsForProfile(TELE_PROFILE)).toEqual(TELE_QUOTATION_FIELD);
  });

  test('4. Currency mapping returns USD, INR, EUR, and GBP correctly', () => {
    expect(TELE_QUOTATION_CURRENCY_OPTIONS).toEqual({
      6352: 'USD',
      7734: 'INR',
      7736: 'EUR',
      7738: 'GBP',
    });

    for (const [optionId, iso] of [
      ['6352', 'USD'],
      ['7734', 'INR'],
      ['7736', 'EUR'],
      ['7738', 'GBP'],
    ]) {
      const sig = readQuotationSignature({
        [TELE_QUOTATION_FIELD.FILE]: { id: '12345' },
        [TELE_QUOTATION_FIELD.AMOUNT]: '2500.50',
        [TELE_QUOTATION_FIELD.CURRENCY]: optionId,
      }, TELE_QUOTATION_FIELD, TELE_PROFILE);
      expect(sig).toEqual({ fileId: '12345', amountRaw: '2500.50', currencyRaw: iso });
      expect(parseQuotationMoney(sig.amountRaw, sig.currencyRaw)).toEqual({
        amount: '2500.50',
        currency: iso,
        error: null,
        amountRaw: '2500.50',
        currencyRaw: iso,
      });
    }
  });

  test('5. Unknown currency option IDs are rejected', () => {
    const sig = readQuotationSignature({
      [TELE_QUOTATION_FIELD.FILE]: { id: '12345' },
      [TELE_QUOTATION_FIELD.AMOUNT]: '2500.50',
      [TELE_QUOTATION_FIELD.CURRENCY]: '9999',
    }, TELE_QUOTATION_FIELD, TELE_PROFILE);
    expect(sig.currencyRaw).toBe('9999');
    expect(parseQuotationMoney(sig.amountRaw, sig.currencyRaw)).toEqual({
      amount: null,
      currency: null,
      error: 'currency_invalid',
      amountRaw: '2500.50',
      currencyRaw: '9999',
    });
  });

  test('6. Tele feature flags and capabilities default to disabled', () => {
    expect(isTeleSpaKey('tele')).toBe(true);
    expect(isTeleSpaKey('medvalue')).toBe(false);
    expect(TELE_SPA_FLAG).toBe('BITRIX_TELE_SPA_ENABLED');
    expect(TELE_QUOTATION_FLAG).toBe('BITRIX_TELE_QUOTATION_ENABLED');
    expect(TELE_STAGE_SYNC_FLAG).toBe('BITRIX_TELE_STAGE_SYNC_ENABLED');

    expect(isTeleSpaRequested({})).toBe(false);
    expect(isTeleSpaEnabled({})).toBe(false);
    expect(isTeleSpaEnabled({ [TELE_SPA_FLAG]: 'true' })).toBe(false);
    expect(isTeleSpaEnabled({ BITRIX_SYNC_ENABLED: 'true', [TELE_SPA_FLAG]: 'true' })).toBe(true);

    expect(dealServiceStatus(TELE_SERVICE_KEY, {}).active).toBe(false);
    expect(serviceCapabilityStatus(TELE_SERVICE_KEY, 'deal', {}).allowed).toBe(false);
    expect(serviceCapabilityStatus(TELE_SERVICE_KEY, 'quotation', {}).allowed).toBe(false);
    expect(serviceCapabilityStatus(TELE_SERVICE_KEY, 'stage_sync', {}).allowed).toBe(false);
    expect(serviceCapabilityStatus(TELE_SERVICE_KEY, 'documents_share', teleEnv).reason).toBe('capability_not_supported');

    expect(serviceCapabilityStatus(TELE_SERVICE_KEY, 'quotation', { ...teleEnv, [TELE_QUOTATION_FLAG]: 'true' }).allowed).toBe(true);
    expect(serviceCapabilityStatus(TELE_SERVICE_KEY, 'stage_sync', { ...teleEnv, [TELE_STAGE_SYNC_FLAG]: 'true' }).allowed).toBe(true);
  });

  test('7. Existing MVT feature flags remain unchanged', () => {
    expect(MVT_SERVICE_KEY).toBe('medvalue');
    expect(MVT_SPA_FLAG).toBe('BITRIX_MVT_SPA_ENABLED');
    expect(MVT_QUOTATION_FLAG).toBe('BITRIX_MVT_QUOTATION_ENABLED');
    expect(MVT_STAGE_SYNC_FLAG).toBe('BITRIX_MVT_STAGE_SYNC_ENABLED');
    expect(isMvtSpaEnabled({})).toBe(false);
    expect(isMvtSpaEnabled(mvtEnv)).toBe(true);
    expect(MVT_PROFILE.entityTypeId).toBe(1042);
    expect(MVT_PROFILE.categoryId).toBe(14);
    expect(PROFILE_MVT).toBe('mvt');
  });
});
