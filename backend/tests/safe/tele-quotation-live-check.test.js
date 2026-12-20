jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const { checkTeleSpaNow, checkMvtSpaNow } = require('../../src/modules/quotations/quotation-deal-check');
const { TELE_QUOTATION_FIELD, MVT_QUOTATION_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');
const { TELE_SPA_FLAG, TELE_QUOTATION_FLAG, MVT_SPA_FLAG, MVT_QUOTATION_FLAG } = require('../../src/modules/bitrix/bitrix-config');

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

const baseQuotation = {
  id: 301,
  caseId: 100,
  bitrixDealId: '9001',
  bitrixFileId: '777',
  bitrixAmountRaw: '1500.00',
  bitrixCurrencyRaw: 'INR',
  sha256: 'abc123sha',
};

const baseCase = {
  id: 100,
  serviceRequestId: 200,
  referenceNumber: 'REQ-1100',
  status: 'submitted',
  bitrixDealLink: {
    entityType: 'spa',
    entityTypeId: 1066,
    profile: 'tele',
    categoryId: '42',
    bitrixDealId: '9001',
  },
  serviceRequest: {
    id: 200,
    userId: 50,
    serviceKey: 'tele',
    referenceNumber: 'REQ-1100',
    bitrixLeadId: null,
  },
};

function makeSpaMock(itemOverrides = {}, fileOverrides = {}) {
  const item = {
    id: 9001,
    entityTypeId: 1066,
    categoryId: 42,
    stageId: 'DT1066_42:PREPARATION',
    [TELE_QUOTATION_FIELD.FILE]: { id: '777' },
    [TELE_QUOTATION_FIELD.AMOUNT]: '1500.00',
    [TELE_QUOTATION_FIELD.CURRENCY]: '7734',
    ...itemOverrides,
  };
  return {
    getSpaItem: jest.fn(async () => ({ status: 'ok', item })),
    getSpaFileField: jest.fn(async () => ({ status: 'ok', file: { id: '777' }, ...fileOverrides })),
  };
}

describe('Phase 5 Step 1: checkTeleSpaNow live SPA verification', () => {
  test('1. Valid Tele SPA quotation passes with single-file check (no allowMultiple)', async () => {
    const spaApi = makeSpaMock();
    const api = { downloadBitrixFile: jest.fn(async () => ({ sha256: 'abc123sha' })) };

    const res = await checkTeleSpaNow({ env: teleEnv, spaApi, api }, baseQuotation, baseCase);
    expect(res).toEqual({ problem: null });
    expect(spaApi.getSpaFileField).toHaveBeenCalledWith(
      '9001',
      TELE_QUOTATION_FIELD.FILE,
      expect.not.objectContaining({ allowMultiple: true }),
    );
  });

  test('2. Wrong entity type or category is rejected', async () => {
    const spaApi = makeSpaMock({ entityTypeId: 1042, categoryId: 14 });
    const api = { downloadBitrixFile: jest.fn() };

    const res = await checkTeleSpaNow({ env: teleEnv, spaApi, api }, baseQuotation, baseCase);
    expect(res).toEqual({ problem: 'deal_mismatch' });
  });

  test('3. Wrong SPA item or mismatched reference is rejected', async () => {
    const spaApi = makeSpaMock({ id: 9999 });
    const api = { downloadBitrixFile: jest.fn() };
    expect(await checkTeleSpaNow({ env: teleEnv, spaApi, api }, baseQuotation, baseCase)).toEqual({ problem: 'deal_mismatch' });

    const wrongRefCase = { ...baseCase, referenceNumber: 'REQ-9999' };
    expect(await checkTeleSpaNow({ env: teleEnv, spaApi: makeSpaMock(), api }, baseQuotation, wrongRefCase)).toEqual({ problem: 'reference_mismatch' });
  });

  test('4. Invalid stage or closed SPA stage is rejected', async () => {
    const api = { downloadBitrixFile: jest.fn() };
    expect(await checkTeleSpaNow({ env: teleEnv, spaApi: makeSpaMock({ stageId: 'DT1066_42:NEW' }), api }, baseQuotation, baseCase)).toEqual({ problem: 'deal_stage_changed' });
    expect(await checkTeleSpaNow({ env: teleEnv, spaApi: makeSpaMock({ stageId: 'DT1066_42:FAIL' }), api }, baseQuotation, baseCase)).toEqual({ problem: 'deal_closed' });
  });

  test('5. Missing quotation file is rejected', async () => {
    const spaApi = makeSpaMock({ [TELE_QUOTATION_FIELD.FILE]: null });
    const api = { downloadBitrixFile: jest.fn() };
    expect(await checkTeleSpaNow({ env: teleEnv, spaApi, api }, baseQuotation, baseCase)).toEqual({ problem: 'bitrix_content_differs' });
  });

  test('6. File integrity (SHA-256) mismatch is rejected', async () => {
    const spaApi = makeSpaMock();
    const api = { downloadBitrixFile: jest.fn(async () => ({ sha256: 'tampered_sha' })) };
    expect(await checkTeleSpaNow({ env: teleEnv, spaApi, api }, baseQuotation, baseCase)).toEqual({ problem: 'bitrix_file_changed' });
  });

  test('7. Closed case / historical Lead is rejected', async () => {
    const leadCase = { ...baseCase, serviceRequest: { ...baseCase.serviceRequest, bitrixLeadId: 'LEAD-1' } };
    expect(await checkTeleSpaNow({ env: teleEnv, spaApi: makeSpaMock(), api: {} }, baseQuotation, leadCase)).toEqual({ problem: 'has_bitrix_lead' });
  });

  test('8. Existing MVT checkMvtSpaNow regression remains intact', async () => {
    const bitrixSpaApi = require('../../src/modules/bitrix/bitrix-spa.api');
    const bitrixDealApi = require('../../src/modules/bitrix/bitrix-deal.api');
    const spyItem = jest.spyOn(bitrixSpaApi, 'getSpaItem').mockResolvedValue({
      status: 'ok',
      item: {
        id: 4001,
        categoryId: 14,
        stageId: 'DT1042_14:PREPARATION',
        [MVT_QUOTATION_FIELD.FILE]: [{ id: '888' }],
        [MVT_QUOTATION_FIELD.AMOUNT]: '5000|USD',
      },
    });
    const spyFile = jest.spyOn(bitrixSpaApi, 'getSpaFileField').mockResolvedValue({ status: 'ok', file: { id: '888' } });
    const spyDl = jest.spyOn(bitrixDealApi, 'downloadBitrixFile').mockResolvedValue({ sha256: 'mvtsha' });

    const mvtCase = {
      id: 101,
      serviceRequestId: 201,
      referenceNumber: 'REQ-1101',
      status: 'submitted',
      serviceRequest: { id: 201, userId: 51, serviceKey: 'medvalue', referenceNumber: 'REQ-1101', bitrixLeadId: null },
    };
    const mvtQ = { bitrixDealId: '4001', bitrixFileId: '888', bitrixAmountRaw: '5000', bitrixCurrencyRaw: 'USD', sha256: 'mvtsha' };
    const res = await checkMvtSpaNow({ env: mvtEnv }, mvtQ, mvtCase);
    expect(res).toEqual({ problem: null });

    spyItem.mockRestore();
    spyFile.mockRestore();
    spyDl.mockRestore();
  });
});
