/* global describe, test, expect, jest, beforeEach, afterEach */
// WHICH Deal fields Commercial Stretcher / Wheelchair use in the actual pipeline (Category 0). The test pipeline (Category 38) has its own codes for the
// same labels; reading those on a Category 0 Deal shows them empty although the Deal is correct. These tests pin the codes so the two cannot be mixed up:
// the creation payload, and the one field the quotation is taken from. The real mapper and quotation services run in memory with a fake, read-only Bitrix.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/integrations/push/expo-push.service', () => ({ sendExpoPush: jest.fn() }));

const kit = require('./quotation-test-kit');
const { buildActualCommercialFields } = require('../../src/modules/bitrix/bitrix-deal-commercial');
const { buildDealFields, FIELD } = require('../../src/modules/bitrix/bitrix-deal');
const { ACTUAL_PROFILE, ACTUAL_FIELD, TEST_PROFILE } = require('../../src/modules/bitrix/bitrix-profiles');
const { detectAndEnqueueQuotationSync } = require('../../src/modules/bitrix/quotation-outbox');
const { runQuotationSync } = require('../../src/modules/bitrix/quotation-sync.service');
const { BitrixDealCallError } = require('../../src/modules/bitrix/bitrix-deal.api');

const REFERENCE = 'UF_CRM_1795176618';
const PATIENT_NAME = 'UF_CRM_1795169868';
const QUOTATION_PDF = 'UF_CRM_1795177914';
const MEDICAL_REPORTS = 'UF_CRM_1795447841';
const TEST_PIPELINE_REFERENCE = 'UF_CRM_1794548440549';
const TEST_PIPELINE_PATIENT_NAME = 'UF_CRM_1775637288921';
const SERVICES = [['commercialair_stretcher', 2848], ['commercialair_wheelchair', 2850]];

describe.each(SERVICES)('%s: the Deal creation payload', (serviceKey) => {
  const caseRecord = { id: 7, referenceNumber: 'REQ-1301', patientName: 'Case Copy Name' };
  const request = { serviceKey, patientName: 'E2E-TEST RUN-20261127-abc123' };

  test('carries the exact Case reference and the request\'s patient name in the actual pipeline\'s fields', () => {
    const fields = buildActualCommercialFields(caseRecord, request);
    expect(fields).toMatchObject({ CATEGORY_ID: 0, TITLE: 'REQ-1301', [REFERENCE]: 'REQ-1301', [PATIENT_NAME]: 'E2E-TEST RUN-20261127-abc123' });
  });

  test('takes the Case\'s patient name only when the request has none', () => {
    expect(buildActualCommercialFields(caseRecord, { serviceKey, patientName: '  ' })[PATIENT_NAME]).toBe('Case Copy Name');
  });

  test('writes neither the test pipeline\'s fields nor any file field', () => {
    const keys = Object.keys(buildActualCommercialFields(caseRecord, request));
    for (const code of [TEST_PIPELINE_REFERENCE, TEST_PIPELINE_PATIENT_NAME, QUOTATION_PDF, MEDICAL_REPORTS, ACTUAL_FIELD.MEDICAL_REPORT]) expect(keys).not.toContain(code);
  });
});

describe('the configured codes', () => {
  test('actual pipeline: reference, patient name, quotation PDF and medical reports are four different, fixed fields', () => {
    expect([ACTUAL_PROFILE.referenceField, ACTUAL_FIELD.PATIENT_NAME, ACTUAL_PROFILE.quotationFields.FILE, ACTUAL_PROFILE.documentsField]).toEqual([REFERENCE, PATIENT_NAME, QUOTATION_PDF, MEDICAL_REPORTS]);
    expect(ACTUAL_PROFILE.quotationFileMultiple).toBe(false);
    expect(ACTUAL_FIELD.MEDICAL_REPORT).not.toBe(QUOTATION_PDF);
  });

  test('the test pipeline keeps its own codes (Private Charter in Category 38 is unchanged)', () => {
    expect([TEST_PROFILE.referenceField, FIELD.PATIENT_NAME]).toEqual([TEST_PIPELINE_REFERENCE, TEST_PIPELINE_PATIENT_NAME]);
    expect(TEST_PROFILE.quotationFields.FILE).not.toBe(QUOTATION_PDF);
    expect(typeof buildDealFields).toBe('function');
  });
});

describe.each(SERVICES)('%s: the quotation comes from the quotation PDF field only', (serviceKey, option) => {
  const REF = 'REQ-4672';
  const env = {
    BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual', BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true',
    DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev', NODE_ENV: 'development',
  };
  let rig;
  beforeEach(() => {
    rig = kit.makeRig();
    const { world, prisma } = rig;
    world.caseRecord = { ...world.caseRecord, referenceNumber: REF };
    world.request = { ...world.request, serviceKey, referenceNumber: REF, reviewStatus: null, status: 'submitted', patientName: 'E2E-TEST Patient' };
    world.link = { ...world.link, profile: 'actual', categoryId: '0', syncStatus: 'synced' };
    const caseWithLink = () => ({ ...world.caseRecord, serviceRequest: { ...world.request }, bitrixDealLink: { ...world.link } });
    prisma.bitrixDealLink.findUnique = jest.fn(async () => ({ ...world.link, case: caseWithLink() }));
    rig.state.deal = {
      ID: kit.DEAL, CATEGORY_ID: '0', STAGE_ID: 'UC_R55CKV', [REFERENCE]: REF, UF_CRM_6A2FB92FE1881: [String(option)], OPPORTUNITY: '1000', CURRENCY_ID: 'INR',
      [QUOTATION_PDF]: { id: 65001 }, [MEDICAL_REPORTS]: [{ id: 64000 }], [ACTUAL_FIELD.MEDICAL_REPORT]: { id: 64001 },
    };
    rig.api.getDealFileField = jest.fn(async () => ({ status: 'ok', file: rig.state.deal[QUOTATION_PDF] ? { id: String(rig.state.deal[QUOTATION_PDF].id) } : null }));
    rig.store.findCommercialCandidateIds = jest.fn(async () => world.events.filter((e) => e.status === 'pending').map((e) => e.id));
  });
  afterEach(() => rig.cleanup());

  const detect = () => detectAndEnqueueQuotationSync(rig.prisma, rig.world.caseRecord, rig.state.deal, ACTUAL_PROFILE);
  const sync = () => runQuotationSync(rig.ctx({ env }));

  test('the file of that field becomes version 1 of THIS Case, with its Deal and amount', async () => {
    expect(await detect()).toEqual({ queued: true, reason: 'queued' });
    await sync();
    expect(rig.api.getDealFileField.mock.calls.map((call) => call[1])).toEqual([QUOTATION_PDF]);
    expect(rig.world.quotations).toHaveLength(1);
    expect(rig.world.quotations[0]).toMatchObject({ caseId: rig.world.caseRecord.id, bitrixDealId: kit.DEAL, bitrixFileId: '65001', versionNumber: 1, status: 'draft', scanStatus: 'pending' });
    expect(String(rig.world.quotations[0].amount)).toMatch(/^1000/);
  });

  test('an empty quotation field gives no quotation, even with medical reports on the Deal', async () => {
    rig.state.deal[QUOTATION_PDF] = null;
    expect(await detect()).toEqual({ queued: false, reason: 'unchanged' });
    expect(rig.world.events).toHaveLength(0);
    expect(rig.world.quotations).toHaveLength(0);
    expect(rig.api.getDealFileField).not.toHaveBeenCalled();
  });

  test('a list in the single-file field is not read as a quotation', async () => {
    rig.state.deal[QUOTATION_PDF] = [{ id: 65001 }, { id: 65002 }];
    expect(await detect()).toEqual({ queued: false, reason: 'file_unreadable' });
    expect(rig.world.quotations).toHaveLength(0);
  });

  test('a file that is not a PDF is refused and no version is stored', async () => {
    rig.api.downloadBitrixFile = jest.fn(async () => { throw new BitrixDealCallError('definitive', 'not_pdf_header'); });
    await detect();
    await sync();
    expect(rig.api.downloadBitrixFile).toHaveBeenCalledTimes(1);
    expect(rig.world.quotations).toHaveLength(0);
    expect(rig.world.events[0].status).toBe('failed');
  });

  test('a Deal carrying another Case\'s reference is refused before any file is read', async () => {
    await detect();
    rig.state.deal[REFERENCE] = 'REQ-9999';
    await sync();
    expect(rig.api.getDealFileField).not.toHaveBeenCalled();
    expect(rig.world.quotations).toHaveLength(0);
  });
});
