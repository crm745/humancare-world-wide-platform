/* global describe, test, expect, jest, beforeEach, afterEach */
// Commercial Stretcher / Wheelchair quotations on the existing quotation system: detection, retrieval, scan, automatic publication, the patient's decision,
// the invoice and the payment order. The REAL services run against the quotation test kit (in memory, real files in a temp folder, fake read-only Bitrix).
// No database, no network, synthetic records only. Only Commercial switches are on: no Private Charter switch is set anywhere here.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/integrations/push/expo-push.service', () => ({ sendExpoPush: jest.fn() }));

const kit = require('./quotation-test-kit');
const pay = require('./payments-test-kit');
const { runQuotationSync } = require('../../src/modules/bitrix/quotation-sync.service');
const syncStore = require('../../src/modules/bitrix/quotation-sync.store');
const { sweepPendingQuotationScans } = require('../../src/modules/bitrix/quotation-scan.service');
const { detectAndEnqueueQuotationSync } = require('../../src/modules/bitrix/quotation-outbox');
const { runInboxWorker } = require('../../src/modules/bitrix/deal-inbox.service');
const bitrixDealApi = require('../../src/modules/bitrix/bitrix-deal.api');
const { ACTUAL_PROFILE, ACTUAL_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');
const auto = require('../../src/modules/quotations/quotation-auto-publish.service');
const { readSettings } = require('../../src/modules/quotations/quotation-auto-publish.config');
const quotations = require('../../src/modules/quotations/quotations.service');
const patient = require('../../src/modules/quotations/patient-quotations.service');
const invoices = require('../../src/modules/quotations/quotation-invoice.service');
const orders = require('../../src/modules/payments/payment-orders.service');
const { quotationCaseProblem, quotationServiceKeys } = require('../../src/modules/quotations/quotation-eligibility');

const S = 'commercialair_stretcher';
const W = 'commercialair_wheelchair';
const PC = 'privatecharter';
const VALUE = { [S]: '2848', [W]: '2850' };
const REF = 'REQ-4672';
const FILE_FIELD = 'UF_CRM_1795177914';
const SERVICE_FIELD = 'UF_CRM_6A2FB92FE1881';
const FLAG = 'BITRIX_COMMERCIAL_QUOTATION_ENABLED';
const ENV = {
  BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual', [FLAG]: 'true',
  QUOTATION_AUTO_PUBLISH: 'true', QUOTATION_AUTO_PUBLISH_FROM: '2029-12-01T00:00:00Z', QUOTATION_AUTO_PUBLISH_ADMIN_ID: '2',
  DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev', NODE_ENV: 'development',
};
const PRODUCTION = { NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_prod' };

let rig; let key; let databaseName;

const dealOf = (over = {}) => ({
  ID: kit.DEAL, CATEGORY_ID: '0', STAGE_ID: 'UC_R55CKV', DATE_MODIFY: '2030-01-02T10:00:00+00:00', [ACTUAL_FIELD.CASE_REFERENCE]: REF,
  [SERVICE_FIELD]: [VALUE[key]], [FILE_FIELD]: { id: 65001, showUrl: '/x', downloadUrl: '/y' }, OPPORTUNITY: '1000', CURRENCY_ID: 'INR', ...over,
});
const caseWithLink = () => ({ ...rig.world.caseRecord, serviceRequest: { ...rig.world.request }, bitrixDealLink: { ...rig.world.link } });

function build(serviceKey = S) {
  key = serviceKey;
  rig = kit.makeRig();
  const { world, prisma } = rig;
  world.caseRecord = { ...world.caseRecord, referenceNumber: REF };
  world.request = { ...world.request, serviceKey, referenceNumber: REF, reviewStatus: null, status: 'submitted', patientName: 'E2E-TEST Patient' };
  world.link = { ...world.link, profile: 'actual', categoryId: '0', syncStatus: 'synced' };
  world.admins.push({ id: 2, name: 'Ops Admin', status: 'active', role: 'admin', disabledAt: null, lockedUntil: null });
  kit.attachInvoices(prisma, world);
  // The kit's Case lookup, with the Deal link every Commercial path loads.
  const findFirst = prisma.case.findFirst;
  prisma.case.findFirst = jest.fn(async (args) => { const c = await findFirst(args); return c && { ...c, bitrixDealLink: { ...world.link } }; });
  prisma.bitrixDealLink.findUnique = jest.fn(async () => ({ ...world.link, case: caseWithLink() }));
  prisma.adminUser.findUnique = jest.fn(async ({ where }) => world.admins.find((a) => a.id === where.id) || null);
  prisma.auditLog.findFirst = jest.fn(async ({ where }) => (world.audit.find((a) => kit.matches(a, where)) ? { id: 1 } : null));
  databaseName = 'humancare_dev';
  const raw = prisma.$queryRaw;
  prisma.$queryRaw = jest.fn(async (strings, ...values) => (String(strings && strings[0]).includes('DATABASE()') ? [{ db: databaseName }] : raw(strings, ...values)));
  rig.state.deal = dealOf();
  rig.api.getDealFileField = jest.fn(async () => ({ status: 'ok', file: rig.state.deal[FILE_FIELD] ? { id: String(rig.state.deal[FILE_FIELD].id) } : null }));
  rig.store.findCommercialCandidateIds = jest.fn(async () => world.events.filter((e) => e.status === 'pending').map((e) => e.id));
}
beforeEach(() => build());
afterEach(() => rig.cleanup());

const now = () => new Date(rig.world.clock);
const detect = () => detectAndEnqueueQuotationSync(rig.prisma, rig.world.caseRecord, rig.state.deal, ACTUAL_PROFILE);
const sync = (env = ENV) => runQuotationSync(rig.ctx({ env }));
const scan = (status = 'clean', env = ENV) => sweepPendingQuotationScans({ prisma: rig.prisma, storage: rig.storage, env, log: rig.log, clock: () => rig.world.clock, health: async () => true, scanner: async () => ({ status }) });
const publish = (env = ENV) => auto.sweepQuotationAutoPublish({ prisma: rig.prisma, api: rig.api, storage: rig.storage, env, now, log: rig.log, enqueuePush: jest.fn() });
const rows = () => rig.world.quotations;
const later = () => { rig.world.clock += 121 * 1000; };
// Upload -> detection -> download -> scan -> settle.
async function arrive(env = ENV) {
  await detect();
  await sync(env);
  await scan('clean', env);
  later();
}
async function published() {
  await arrive();
  await publish();
  return rows()[rows().length - 1];
}

// Private Charter takes a new file id onto its unpublished version (private-charter-pdf-revision.test.js). Commercial is deliberately as it was.
test('Commercial: the same PDF under a new file id leaves the draft exactly as it is', async () => {
  await arrive();
  const before = { ...rows()[0] };
  rig.state.deal = dealOf({ [FILE_FIELD]: { id: 65002 } });
  await detect();
  expect((await sync()).results.map((r) => r.code)).toEqual(['unchanged_content']);
  expect(rows()).toEqual([before]);
});

describe.each([[S], [W]])('%s: from the upload to the patient', (serviceKey) => {
  beforeEach(() => { rig.cleanup(); build(serviceKey); });

  test('is retrieved, scanned, published automatically with one notification, accepted, and invoiced once', async () => {
    await arrive();
    expect(rows()).toMatchObject([{ versionNumber: 1, status: 'draft', scanStatus: 'clean', amount: '1000.00', currency: 'INR' }]);
    // every Bitrix read names the service and the quotation capability, so no Private Charter switch is consulted
    for (const call of [rig.api.getDeal.mock.calls[0][1], rig.api.getDealFileField.mock.calls[0][2], rig.api.downloadBitrixFile.mock.calls[0][1]]) {
      expect(call).toMatchObject({ serviceKey, capability: 'quotation' });
    }
    expect((await publish()).results.map((r) => r.outcome)).toEqual(['published']);
    expect(rows()[0]).toMatchObject({ status: 'published', liveSlot: 1, publishedByAdminId: 2 });
    await publish();
    expect(rig.world.notifications).toHaveLength(1);
    expect(rig.world.notifications[0]).toMatchObject({ recipientId: 55, kind: 'quotation_ready', body: quotations.NOTICE_BODY });

    const view = await patient.getActiveQuotation({ userId: 55, requestId: 4672 }, { prisma: rig.prisma, now });
    expect(view.quotation).toMatchObject({ status: 'published', canDecide: true, currency: 'INR' });
    await expect(patient.getActiveQuotation({ userId: 56, requestId: 4672 }, { prisma: rig.prisma, now })).rejects.toMatchObject({ statusCode: 404 });

    const args = { userId: 55, quotationId: rows()[0].id };
    expect((await patient.acceptQuotation(args, { prisma: rig.prisma, now })).quotation.status).toBe('accepted');
    const first = await invoices.ensureInvoiceForQuotation({ quotationId: rows()[0].id, userId: 55 }, { prisma: rig.prisma, now, log: rig.log });
    const again = await invoices.ensureInvoiceForQuotation({ quotationId: rows()[0].id }, { prisma: rig.prisma, now, log: rig.log });
    expect([first.created, again.created]).toEqual([true, false]);
    expect(rig.world.invoices).toHaveLength(1);
    expect(first.invoice).toMatchObject({ invoiceNumber: 'INV-REQ-4672-V1', status: 'issued', currency: 'INR', allowPartialPayment: false });
  });

  test('can be rejected, and is then final', async () => {
    const q = await published();
    await patient.rejectQuotation({ userId: 55, quotationId: q.id, reason: 'Too expensive' }, { prisma: rig.prisma, now });
    expect(rows()[0].status).toBe('rejected');
    await expect(patient.acceptQuotation({ userId: 55, quotationId: q.id }, { prisma: rig.prisma, now })).rejects.toMatchObject({ publicCode: 'quotation_already_decided' });
  });

  test('after acceptance a replacement in Bitrix24 stores no version and no file', async () => {
    const q = await published();
    await patient.acceptQuotation({ userId: 55, quotationId: q.id }, { prisma: rig.prisma, now });
    const accepted = { ...rows()[0] };
    const files = rig.filesOnDisk();
    rig.state.pdf = kit.pdf('two');
    rig.state.deal = dealOf({ [FILE_FIELD]: { id: 65002 }, OPPORTUNITY: '1200' });
    await arrive();
    expect(rows()).toEqual([accepted]);
    expect(rig.filesOnDisk()).toEqual(files);
    expect(rig.world.audit.filter((x) => x.action === 'quotation.sync_blocked_by_protection')).toMatchObject([{ reasonCode: 'code:accepted_quotation_immutable' }]);
  });

  test('a replacement stored before the acceptance can be published by nobody afterwards; the accepted version stays exactly as it was', async () => {
    const q = await published();
    rig.state.pdf = kit.pdf('two');
    rig.state.deal = dealOf({ [FILE_FIELD]: { id: 65002 }, OPPORTUNITY: '1200' });
    await arrive();
    await patient.acceptQuotation({ userId: 55, quotationId: q.id }, { prisma: rig.prisma, now });
    const accepted = { ...rows()[0] };
    expect(rows()).toMatchObject([{ versionNumber: 1, status: 'accepted' }, { versionNumber: 2, status: 'draft', amount: '1200.00' }]);
    // automatically
    expect((await publish()).results.map((r) => r.outcome)).toEqual(['accepted_quotation_live']);
    // and by hand
    const act = { adminId: 2, adminRole: 'admin' };
    const deps = { prisma: rig.prisma, api: rig.api, storage: rig.storage, now, env: ENV, enqueuePush: jest.fn() };
    const draft = rows()[1];
    const confirmed = await quotations.confirmQuotation({ quotationId: draft.id, revision: draft.revision, ...act }, deps);
    await expect(quotations.publishQuotation({ quotationId: draft.id, revision: confirmed.quotation.revision, ...act }, deps)).rejects.toMatchObject({ statusCode: 409, publicCode: 'accepted_quotation_immutable' });
    expect(rows()[0]).toEqual(accepted);
    expect(rows()[1].status).toBe('confirmed');
    expect(rig.world.notifications).toHaveLength(1);
    expect(rig.world.audit.filter((x) => x.action === 'quotation.superseded')).toEqual([]);
    expect((await patient.getActiveQuotation({ userId: 55, requestId: 4672 }, { prisma: rig.prisma, now })).quotation).toMatchObject({ versionNumber: 1, status: 'accepted' });
  });

  test('an invoice alone stops the automatic publication, also when it appears after the checks', async () => {
    await arrive();
    rig.world.invoices.push({ id: 90, caseId: rows()[0].caseId, quotationId: null, status: 'issued' });
    expect((await publish()).results.map((r) => r.outcome)).toEqual(['case_has_invoice']);
    rig.world.invoices.length = 0;
    rig.world.audit.length = 0;
    let reads = 0;
    rig.api.getDeal.mockImplementation(async () => { reads += 1; if (reads === 2) rig.world.invoices.push({ id: 91, caseId: rows()[0].caseId }); return { status: 'ok', deal: rig.state.deal }; });
    expect((await publish()).results.map((r) => r.outcome)).toEqual(['refused:case_has_invoice:confirmed']);
    expect(rows()[0].status).toBe('confirmed');
    expect(rig.world.notifications).toEqual([]);
  });

});

describe('nothing is published when validation or scanning fails', () => {
  const draftStays = async (outcomes) => {
    const result = await publish();
    expect(result.results.map((r) => r.outcome)).toEqual(outcomes);
    expect(rows().every((q) => q.status === 'draft')).toBe(true);
    expect(rig.world.notifications).toEqual([]);
  };

  test.each([['infected'], ['error']])('scan verdict %s', async (status) => {
    await detect(); await sync(); await scan(status); later();
    await draftStays([]);
    expect(rows()[0].scanStatus).not.toBe('clean');
  });

  test.each([
    ['no amount', { OPPORTUNITY: '' }],
    ['no currency', { CURRENCY_ID: '' }],
  ])('%s', async (_name, over) => {
    rig.state.deal = dealOf(over);
    await arrive();
    await draftStays([]);
    expect(rows()[0].validationError).toBeTruthy();
  });

  test.each([
    ['the Deal is not in "Quoted"', { STAGE_ID: 'NEW' }, 'stage_not_quoted'],
    ['the other travel type', { [SERVICE_FIELD]: [VALUE[W]] }, 'travel_type_mismatch'],
    ['no Required Service', { [SERVICE_FIELD]: [] }, 'travel_type_mismatch'],
    ['another Case reference', { [ACTUAL_FIELD.CASE_REFERENCE]: 'REQ-1' }, 'deal_mismatch'],
    ['another pipeline', { CATEGORY_ID: '38' }, 'deal_mismatch'],
    ['another amount than stored', { OPPORTUNITY: '999' }, 'bitrix_content_differs'],
  ])('%s at publication time', async (_name, over, outcome) => {
    await arrive();
    rig.state.deal = dealOf(over);
    await draftStays([outcome]);
  });

  test('a Case under Deal review', async () => {
    await arrive();
    rig.world.link.syncStatus = 'refund_review';
    await draftStays(['case_under_review']);
  });

  test('a record that lost its marker after retrieval', async () => {
    await arrive();
    rig.world.request.patientName = 'Asha Rao';
    expect((await publish()).results).toEqual([]);
    expect(rows()[0].status).toBe('draft');
  });

  test.each([
    ['travel type', { [SERVICE_FIELD]: ['2850'] }, 'travel_type_mismatch'],
    ['Private Charter value', { [SERVICE_FIELD]: ['2844'] }, 'service_value_mismatch'],
    ['Case reference', { [ACTUAL_FIELD.CASE_REFERENCE]: 'REQ-1' }, 'reference_mismatch'],
  ])('a Deal with the wrong %s is not even stored', async (_name, over, code) => {
    await detect();
    rig.state.deal = dealOf(over);
    await sync();
    expect(rig.world.events[0]).toMatchObject({ status: 'failed', lastError: code });
    expect(rows()).toEqual([]);
    expect(rig.api.downloadBitrixFile).not.toHaveBeenCalled();
  });
});

describe('who is eligible', () => {
  const problem = (change) => {
    const record = caseWithLink();
    change(record);
    return quotationCaseProblem(record, record.serviceRequest);
  };

  test('Stretcher and Wheelchair with a linked actual Deal', () => {
    expect(problem(() => {})).toBeNull();
    expect(problem((c) => { c.serviceRequest.serviceKey = W; })).toBeNull();
  });

  test.each([
    ['the legacy "commercialair" key', (c) => { c.serviceRequest.serviceKey = 'commercialair'; }],
    ['a Lead', (c) => { c.serviceRequest.bitrixLeadId = 4; }],
    ['no Deal link', (c) => { c.bitrixDealLink = null; }],
    ['a link with no Deal yet', (c) => { c.bitrixDealLink.bitrixDealId = null; }],
    ['a test-pipeline link', (c) => { c.bitrixDealLink.profile = 'test'; }],
    ['another category', (c) => { c.bitrixDealLink.categoryId = '38'; }],
    ['a different Case reference', (c) => { c.referenceNumber = 'REQ-1'; }],
    ['another request', (c) => { c.serviceRequestId = 1; }],
    ['no patient', (c) => { c.serviceRequest.userId = null; }],
    ['an unrelated service', (c) => { c.serviceRequest.serviceKey = 'ground'; }],
  ])('not with %s', (_name, change) => expect(problem(change)).not.toBeNull());

  test('a Corporate Case has no request and is never eligible', () => {
    expect(quotationCaseProblem({ id: 1, serviceRequestId: null }, null)).not.toBeNull();
  });

  test('an ineligible Case is "not found" to the Admin and the patient', async () => {
    rig.world.request.bitrixLeadId = 4;
    await expect(quotations.listCaseQuotations({ caseId: 3037 }, { prisma: rig.prisma })).rejects.toMatchObject({ statusCode: 404 });
    await expect(patient.getActiveQuotation({ userId: 55, requestId: 4672 }, { prisma: rig.prisma, now })).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('switches', () => {
  test('Commercial quotation processing needs the master switch, the actual profile and its own flag', () => {
    expect(quotationServiceKeys(ENV)).toEqual([S, W]);
    for (const over of [{ [FLAG]: 'false' }, { [FLAG]: 'TRUE' }, { BITRIX_SYNC_ENABLED: 'false' }, { BITRIX_DEAL_PROFILE: 'test' }]) {
      expect(quotationServiceKeys({ ...ENV, ...over })).toEqual([]);
    }
    // the Private Charter quotation flag neither turns Commercial on nor off
    expect(quotationServiceKeys({ ...ENV, [FLAG]: 'false', BITRIX_QUOTATION_SYNC_ENABLED: 'true' })).toEqual([]);
  });

  test('with the flag off the sync, the scan and the publication do nothing', async () => {
    const off = { ...ENV, [FLAG]: 'false' };
    await detect();
    expect(await sync(off)).toEqual({ active: false, claimed: 0 });
    expect(await scan('clean', off)).toEqual({ active: false, checked: 0 });
    expect(await publish(off)).toMatchObject({ active: false, checked: 0 });
    expect(rig.api.getDeal).not.toHaveBeenCalled();
  });

  test.each([
    ['both switches on', ENV, 1],
    ['quotation flag off', { ...ENV, [FLAG]: 'false' }, 0],
    ['stage synchronization off', { ...ENV, BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED: 'false' }, 0],
  ])('inbound detection with %s queues %i event(s)', async (_name, over, queued) => {
    const env = { BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED: 'true', ...over };
    const results = [];
    const tx = { auditLog: { create: async () => {} } };
    const prisma = {
      bitrixDealLink: { findUnique: async () => ({ ...rig.world.link, case: { ...rig.world.caseRecord, serviceRequest: { ...rig.world.request } } }) },
      caseQuotation: { findFirst: async () => null },
      integrationOutbox: { create: jest.fn(async () => {}) },
      $transaction: async (callback) => callback(tx),
    };
    const store = {
      recoverExpiredLeases: async () => {}, findDueIds: async () => [1],
      claim: async () => ({ id: 1, attempts: 1, workerId: 'w', dealId: kit.DEAL }),
      writeResult: async (_db, _claim, result) => { results.push(result); return 1; },
    };
    // an unmapped stage: the event ends right after the point where the quotation is noticed
    const api = { getDeal: async () => ({ status: 'ok', deal: dealOf({ STAGE_ID: 'UC_NOPE' }) }) };
    await runInboxWorker({ prisma, store, api, env, log: rig.log, workerId: 'w' });
    expect(prisma.integrationOutbox.create).toHaveBeenCalledTimes(queued);
  });

  test('the API client reads and downloads for Commercial by the Commercial switches only; Private Charter is checked as before', async () => {
    const calls = [];
    const fetchImpl = async (url) => { calls.push(url); throw new Error('no network'); };
    const env = { ...ENV, BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/not-a-token/' };
    const file = { id: '1', urlMachine: 'https://portal.invalid/file' };
    const download = (options) => bitrixDealApi.downloadBitrixFile(file, { fetchImpl, ...options });
    await expect(download({ env, serviceKey: S, capability: 'quotation' })).rejects.toMatchObject({ code: 'network_error' });
    for (const options of [{ env }, { env: { ...env, [FLAG]: 'false' }, serviceKey: S, capability: 'quotation' }, { env, serviceKey: S, capability: 'payments' }]) {
      await expect(download(options)).rejects.toMatchObject({ code: 'switch_off' });
    }
    expect(calls).toHaveLength(1);
  });

  test('the Commercial queue statement: eligible links only, and the marker unless production', async () => {
    const seen = [];
    const db = { $queryRawUnsafe: jest.fn(async (sql, ...params) => { seen.push({ sql: sql.replace(/\s+/g, ' '), params }); return [{ id: 5n }]; }) };
    expect(await syncStore.findCommercialCandidateIds(db, 5, undefined, S, false)).toEqual([5]);
    await syncStore.findCommercialCandidateIds(db, 5, { caseIds: [3037] }, W, true);
    for (const part of ["l.profile = 'actual'", 'l.bitrix_deal_id IS NOT NULL', 'sr.bitrix_lead_id IS NULL', 'sr.patient_name NOT LIKE ?', '(? = 1 OR sr.patient_name LIKE ?)']) {
      expect(seen[0].sql).toContain(part);
    }
    expect(seen[0].sql).not.toContain('review_status');
    expect(seen[0].params).toEqual(['bitrix.quotation.sync', 'bitrix_deal_quotation', S, 'ZZ-SYNTHETIC%', 0, 'E2E-TEST%', 5]);
    expect(seen[1].params).toEqual(['bitrix.quotation.sync', 'bitrix_deal_quotation', W, 'ZZ-SYNTHETIC%', 1, 'E2E-TEST%', 3037, 5]);
  });

  test('an unmarked record is not retrieved outside production, and its event waits', async () => {
    rig.world.request.patientName = 'Asha Rao';
    await detect();
    expect((await sync()).results[0]).toMatchObject({ outcome: 'test_marker_required' });
    expect(rig.api.getDeal).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });
});

describe('where automatic publication may run', () => {
  const problem = (over) => readSettings({ ...ENV, ...over }).problem;

  test('development, or explicitly configured production; NODE_ENV alone is refused', () => {
    expect(readSettings(ENV).settings).toMatchObject({ serviceKeys: [S, W], developmentOnly: true });
    expect(readSettings({ ...ENV, DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_worldwide_dev' }).settings).toMatchObject({ serviceKeys: [S, W], developmentOnly: true });
    expect(readSettings({ ...ENV, ...PRODUCTION }).settings).toMatchObject({ serviceKeys: [S, W], developmentOnly: false });
    expect(readSettings({ ...ENV, ...PRODUCTION, DATABASE_URL: 'mysql://u:p@production-db.example.invalid:3306/humancare_production' }).settings).toMatchObject({ serviceKeys: [S, W], developmentOnly: false });
    expect(problem({ NODE_ENV: 'production' })).toBe('refused_in_production');
    expect(problem({ ...PRODUCTION, BITRIX_PRODUCTION_DATA_ENABLED: 'false' })).toBe('refused_in_production');
    expect(problem({ ...PRODUCTION, DATABASE_URL: ENV.DATABASE_URL })).toBe('refused_in_production');
    expect(problem({ ...PRODUCTION, DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_worldwide_dev' })).toBe('refused_in_production');
    expect(problem({ DATABASE_URL: 'mysql://u:p@db.example.com:3306/humancare_worldwide_dev' })).toBe('database_host_not_local');
    expect(problem({ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_production' })).toBe('database_not_humancare_dev');
    expect(problem({ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_unknown' })).toBe('database_not_humancare_dev');
    expect(problem({ ...PRODUCTION, [FLAG]: 'false' })).toBe('refused_in_production');
    expect(problem({ QUOTATION_AUTO_PUBLISH: 'false' })).toBe('switch_off');
  });

  test('Private Charter is not added in production without its own production switch', () => {
    const pc = { BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true', BITRIX_QUOTATION_SYNC_ENABLED: 'true' };
    expect(readSettings({ ...ENV, ...pc }).settings.serviceKeys).toEqual([PC, S, W]);
    expect(readSettings({ ...ENV, ...pc, ...PRODUCTION }).settings.serviceKeys).toEqual([S, W]);
  });

  test('configured production publishes a real patient\'s quotation', async () => {
    rig.world.request.patientName = 'Asha Rao';
    const env = { ...ENV, ...PRODUCTION, DATABASE_URL: 'mysql://u:p@production-db.example.invalid:3306/humancare_production' };
    await arrive(env);
    databaseName = 'humancare_production';
    expect((await publish(env)).results.map((r) => r.outcome)).toEqual(['published']);
  });

  test('humancare_worldwide_dev publishes marked E2E quotations in development, while non-dev server DBs are refused', async () => {
    const env = { ...ENV, DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_worldwide_dev' };
    await arrive(env);
    databaseName = 'humancare_worldwide_dev';
    expect((await publish(env)).results.map((r) => r.outcome)).toEqual(['published']);
  });

  test('a development configuration still refuses humancare_production and unknown databases', async () => {
    await arrive();
    for (const db of ['humancare_prod', 'humancare_production', 'humancare_unknown', 'HUMANCARE_WORLDWIDE_DEV']) {
      databaseName = db;
      expect(await publish()).toMatchObject({ code: 'database_not_humancare_dev', checked: 0 });
    }
  });
});

// ---- automatic publication without a person: what is read again, what is recorded -------------------------------------------------------------------
const audits = (action) => rig.world.audit.filter((a) => a.action === action);
// The sweep reads the Deal twice. `change` runs while the SECOND read (immediately before publication) is made, after the version was confirmed.
const beforePublication = (change) => {
  let reads = 0;
  rig.api.getDeal.mockImplementation(async () => { reads += 1; if (reads === 2) change(); return { status: 'ok', deal: rig.state.deal }; });
};
const outcomes = async () => (await publish()).results.map((r) => r.outcome);
const notPublished = () => {
  expect(rows()[0].status).not.toBe('published');
  expect(rig.world.notifications).toEqual([]);
  expect(audits('quotation.published')).toEqual([]);
};

describe('everything is read again immediately before an automatic publication', () => {
  test('the Deal is read twice, and no person views or confirms anything', async () => {
    await arrive();
    rig.api.getDeal.mockClear();
    expect(await outcomes()).toEqual(['published']);
    expect(rig.api.getDeal).toHaveBeenCalledTimes(2);
    expect(audits('quotation.file_viewed')).toEqual([]);
  });

  test.each([
    ['stage', { STAGE_ID: 'NEW' }, 'stage_not_quoted'],
    ['quotation file', { [FILE_FIELD]: { id: 65009 } }, 'bitrix_content_differs'],
    ['removed file', { [FILE_FIELD]: null }, 'bitrix_content_differs'],
    ['amount', { OPPORTUNITY: '1001' }, 'bitrix_content_differs'],
    ['currency', { CURRENCY_ID: 'USD' }, 'bitrix_content_differs'],
    ['travel type', { [SERVICE_FIELD]: ['2850'] }, 'travel_type_mismatch'],
    ['Case reference', { [ACTUAL_FIELD.CASE_REFERENCE]: 'REQ-1' }, 'deal_mismatch'],
  ])('a %s changed after confirmation stops it', async (_name, over, code) => {
    await arrive();
    beforePublication(() => { rig.state.deal = dealOf(over); });
    expect(await outcomes()).toEqual([`refused:${code}:confirmed`]);
    notPublished();
    expect(audits('quotation.auto_publish_blocked')).toMatchObject([{ reasonCode: code, actorType: 'system', source: 'quotation_auto' }]);
  });

  test('a Deal review opened during the last Bitrix read stops it', async () => {
    await arrive();
    beforePublication(() => { rig.world.link.syncStatus = 'lost_review'; });
    expect(await outcomes()).toEqual(['refused:case_under_review:confirmed']);
    notPublished();
  });

  test('the locking read alone is enough, when the transaction\'s plain read is older than the review', async () => {
    await arrive();
    const raw = rig.prisma.$queryRaw.getMockImplementation();
    rig.prisma.$queryRaw.mockImplementation(async (strings, ...values) => (String(strings[0]).includes('bitrix_deal_links') ? [{ syncStatus: 'won_review' }] : raw(strings, ...values)));
    expect(await outcomes()).toEqual(['refused:case_under_review']);
    expect(rows()[0].status).toBe('draft');
    notPublished();
  });

  test('a version that changed after its confirmation is not published with it', async () => {
    await arrive();
    beforePublication(() => { rows()[0].revision += 1; });
    expect(await outcomes()).toEqual(['refused:quotation_changed:confirmed']);
    notPublished();
  });

  test('a stored file that no longer matches its checksum is never published', async () => {
    await arrive();
    beforePublication(() => { require('fs').writeFileSync(rig.storage.pathOf(rows()[0].storageKey), 'tampered'); });
    expect(await outcomes()).toEqual(['refused:file_unverified:confirmed']);
    notPublished();
  });

  test('a file replaced after confirmation: the old verification is dropped and the new file is verified by itself', async () => {
    await arrive();
    beforePublication(() => { rig.state.deal = dealOf({ STAGE_ID: 'NEW' }); });
    await publish();
    const old = { ...rows()[0] };
    expect(old.status).toBe('confirmed');
    rig.api.getDeal.mockImplementation(async () => ({ status: 'ok', deal: rig.state.deal }));
    rig.state.pdf = kit.pdf('replacement');
    rig.state.deal = dealOf({ [FILE_FIELD]: { id: 65002 }, OPPORTUNITY: '1200' });
    expect(await outcomes()).toEqual(['bitrix_content_differs']); // Bitrix already holds the new file, HumanCare not yet
    notPublished();
    await detect(); await sync();
    expect(rows()).toMatchObject([{ status: 'draft', scanStatus: 'pending', confirmedAt: null, bitrixFileId: '65002' }]);
    expect(await outcomes()).toEqual([]); // not scanned
    await scan(); later();
    expect(await outcomes()).toEqual(['published']);
    expect(rows()[0].sha256).not.toBe(old.sha256);
    expect(audits('quotation.published')[0].afterData).toMatchObject({ sha256: rows()[0].sha256, bitrixFileId: '65002', amount: '1200.00' });
  });
});

describe('the audit evidence of a Commercial quotation', () => {
  test.each([[S], [W]])('%s: synchronization, scan, confirmation and publication all name what was verified', async (serviceKey) => {
    rig.cleanup(); build(serviceKey);
    const q = await published();
    const proof = {
      sha256: q.sha256, bitrixFileId: '65001', sizeBytes: q.sizeBytes, amount: '1000.00', currency: 'INR', serviceKey, bitrixDealId: kit.DEAL,
      bitrixStageId: 'UC_R55CKV', dealSyncStatus: 'synced', scanStatus: 'clean',
    };
    expect(audits('quotation.version_created')[0].afterData).toMatchObject({ sha256: q.sha256, bitrixFileId: '65001', validationError: null });
    expect(audits('quotation.scan_clean')).toHaveLength(1);
    for (const action of ['quotation.confirmed', 'quotation.published']) {
      expect(audits(action)).toMatchObject([{ actorType: 'system', source: 'quotation_auto', actorId: '2', afterData: proof }]);
    }
  });

  test('a blocked version is recorded once per reason, however many sweeps run; an unreachable Bitrix is not recorded', async () => {
    await arrive();
    rig.api.getDeal.mockResolvedValueOnce({ status: 'unavailable' });
    expect(await outcomes()).toEqual(['bitrix_unavailable']);
    expect(audits('quotation.auto_publish_blocked')).toEqual([]);
    rig.state.deal = dealOf({ STAGE_ID: 'NEW' });
    await publish(); await publish();
    expect(audits('quotation.auto_publish_blocked')).toMatchObject([{ reasonCode: 'stage_not_quoted', afterData: { sha256: rows()[0].sha256, serviceKey: S } }]);
    expect(rig.log.error).not.toHaveBeenCalledWith(expect.stringContaining('not recorded'));
  });

  test('an Admin may still confirm and publish by hand, with the revision alone; the sweep\'s evidence cannot be claimed', async () => {
    await arrive();
    const person = { adminId: 2, adminRole: 'admin' };
    const deps = { prisma: rig.prisma, api: rig.api, storage: rig.storage, now, env: ENV, enqueuePush: jest.fn() };
    const confirmed = await quotations.confirmQuotation({ quotationId: rows()[0].id, revision: rows()[0].revision, evidence: { bitrixStageId: 'forged' }, ...person }, deps);
    await quotations.publishQuotation({ quotationId: rows()[0].id, revision: confirmed.quotation.revision, ...person }, deps);
    expect(rows()[0].status).toBe('published');
    expect(audits('quotation.published')[0]).toMatchObject({ actorType: 'admin', afterData: { sha256: rows()[0].sha256 } });
    expect(JSON.stringify(rig.world.audit)).not.toContain('forged');
  });
});

describe('a person\'s publication cannot bypass validation or a live Deal check', () => {
  const person = { adminId: 2, adminRole: 'admin' };
  const deps = () => ({ prisma: rig.prisma, api: rig.api, storage: rig.storage, now, env: ENV, enqueuePush: jest.fn() });
  const confirmByHand = async () => (await quotations.confirmQuotation({ quotationId: rows()[0].id, revision: rows()[0].revision, ...person }, deps())).quotation;
  const publishByHand = (q, over = {}) => quotations.publishQuotation({ quotationId: q.id, revision: q.revision, ...person }, { ...deps(), ...over });
  const stillUnpublished = () => {
    expect(rows()[0].status).toBe('confirmed');
    expect(rig.world.notifications).toEqual([]);
  };

  test.each([
    ['stage', { STAGE_ID: 'NEW' }, 'stage_not_quoted'],
    ['quotation file', { [FILE_FIELD]: { id: 65009 } }, 'bitrix_content_differs'],
    ['amount', { OPPORTUNITY: '1001' }, 'bitrix_content_differs'],
    ['currency', { CURRENCY_ID: 'USD' }, 'bitrix_content_differs'],
    ['travel type', { [SERVICE_FIELD]: ['2850'] }, 'travel_type_mismatch'],
    ['Case reference', { [ACTUAL_FIELD.CASE_REFERENCE]: 'REQ-1' }, 'deal_mismatch'],
  ])('refused when the live %s no longer matches', async (_name, over, code) => {
    await arrive();
    const q = await confirmByHand();
    rig.state.deal = dealOf(over);
    await expect(publishByHand(q)).rejects.toMatchObject({ statusCode: 409, publicCode: code });
    stillUnpublished();
  });

  test('refused when Bitrix cannot be read, when the quotation switch is off, and under Deal review', async () => {
    await arrive();
    const q = await confirmByHand();
    await expect(publishByHand(q, { api: { getDeal: async () => ({ status: 'unavailable' }) } })).rejects.toMatchObject({ publicCode: 'bitrix_unavailable' });
    await expect(publishByHand(q, { api: { getDeal: async () => { throw Object.assign(new Error('off'), { code: 'switch_off' }); } } })).rejects.toMatchObject({ publicCode: 'bitrix_unavailable' });
    await expect(publishByHand(q, { env: { ...ENV, BITRIX_DEAL_PROFILE: 'test' } })).rejects.toMatchObject({ statusCode: expect.any(Number) });
    rig.world.link.syncStatus = 'lost_review';
    await expect(publishByHand(q)).rejects.toMatchObject({ publicCode: 'case_under_review' });
    stillUnpublished();
  });

  test('a matching Deal is published, with the verified facts recorded; a repeat needs no further read', async () => {
    await arrive();
    const q = await confirmByHand();
    rig.api.getDeal.mockClear();
    await publishByHand(q);
    expect(audits('quotation.published')).toMatchObject([{ actorType: 'admin', afterData: { bitrixStageId: 'UC_R55CKV', serviceKey: S, dealSyncStatus: 'synced', sha256: rows()[0].sha256 } }]);
    expect(await publishByHand(q)).toMatchObject({ alreadyPublished: true });
    expect(rig.api.getDeal).toHaveBeenCalledTimes(1);
  });

  // The refusal of an "error" link is Private Charter's only: a Commercial publication is decided by the live Deal check, as before.
  test.each([['in "error"', [{ syncStatus: 'error' }]], ['gone', []]])('a Deal link row %s at the locking read does not block a Commercial publication', async (_name, lockedRows) => {
    await arrive();
    const q = await confirmByHand();
    const raw = rig.prisma.$queryRaw.getMockImplementation();
    rig.prisma.$queryRaw.mockImplementation(async (strings, ...values) => (String(strings[0]).includes('bitrix_deal_links') ? lockedRows : raw(strings, ...values)));
    await expect(publishByHand(q)).resolves.toMatchObject({ alreadyPublished: false });
    expect(rows()[0].status).toBe('published');
  });

  test('the scan, amount and stored-file rules still apply', async () => {
    await arrive();
    const q = await confirmByHand();
    require('fs').writeFileSync(rig.storage.pathOf(rows()[0].storageKey), 'tampered');
    await expect(publishByHand(q)).rejects.toMatchObject({ publicCode: 'file_unverified' });
    rows()[0].scanStatus = 'infected';
    await expect(publishByHand(q)).rejects.toMatchObject({ publicCode: 'scan_not_clean' });
    stillUnpublished();
  });
});

describe('permanently blocked drafts do not starve newer quotations', () => {
  // Older versions that are clean and settled, each with its own id: what a backlog of stuck drafts looks like to the sweep's query.
  const backlog = (count, mark, over = {}) => {
    const eligible = rows()[0];
    eligible.id = 100;
    eligible.versionNumber = count + 1;
    const stuck = Array.from({ length: count }, (_x, i) => ({ ...eligible, id: i + 1, versionNumber: i + 1, storageKey: `stuck-${i}`, ...over }));
    rig.world.quotations.unshift(...stuck);
    for (const q of mark ? stuck : []) {
      rig.world.audit.push({ entityType: 'case_quotation', entityId: String(q.id), action: 'quotation.auto_publish_blocked', reasonCode: mark, correlationId: `quotation:${q.id}:r${q.revision}` });
    }
    return stuck;
  };
  const offered = async () => (await publish()).results.map((r) => r.id);

  test.each([['accepted_quotation_live'], ['accepted_quotation_immutable'], ['case_has_invoice']])('%s: 25 older ones take no place, and the newest is published', async (reason) => {
    await arrive();
    backlog(25, reason);
    const result = await publish();
    expect(result.results).toEqual([{ id: 100, outcome: 'published' }]);
  });

  test('a new revision is looked at afresh', async () => {
    await arrive();
    const stuck = backlog(12, 'case_has_invoice');
    stuck[0].revision += 1;
    expect(await offered()).toEqual([1, 100]);
  });

  test.each([['stage_not_quoted'], ['bitrix_content_differs'], ['travel_type_mismatch'], ['deal_mismatch'], ['case_under_review']])('%s is temporary: it is retried, never skipped', async (reason) => {
    await arrive();
    backlog(3, reason);
    expect(await offered()).toEqual([1, 2, 3, 100]);
  });

  test('a refunded Case stays under review for good; confirmations by a person are never carried on by the sweep', async () => {
    await arrive();
    backlog(12, 'case_under_review');
    rig.world.link.syncStatus = 'refund_review';
    expect(await offered()).toEqual([100]);
    rig.world.link.syncStatus = 'synced';
    rig.world.quotations.splice(0, 12);
    rig.world.audit.length = 0;
    backlog(0, null);
    rows()[0].versionNumber = 20;
    rig.world.quotations.unshift(...Array.from({ length: 12 }, (_x, i) => ({ ...rows()[0], id: i + 1, versionNumber: i + 1, status: 'confirmed', storageKey: `person-${i}` })));
    expect(await offered()).toEqual([100]);
  });

  test('the first sweep that finds a permanent block records it once and the next one pages past it', async () => {
    await arrive();
    rig.world.invoices.push({ id: 90, caseId: rows()[0].caseId });
    expect((await publish()).results.map((r) => r.outcome)).toEqual(['case_has_invoice']);
    expect((await publish()).results).toEqual([]);
    expect(rig.world.audit.filter((x) => x.action === 'quotation.auto_publish_blocked')).toHaveLength(1);
  });

  test('a closed Case takes no place and is a candidate again when reopened', async () => {
    await arrive();
    rig.world.caseRecord.status = 'cancelled';
    expect((await publish()).results).toEqual([]);
    rig.world.caseRecord.status = 'in_progress';
    expect((await publish()).results.map((r) => r.outcome)).toEqual(['published']);
  });

  test('repeated sweeps never publish or notify twice', async () => {
    await arrive();
    await publish(); await publish(); await publish();
    expect(rig.world.audit.filter((x) => x.action === 'quotation.published')).toHaveLength(1);
    expect(rig.world.notifications).toHaveLength(1);
  });
});

describe('payment orders for a Commercial invoice', () => {
  const { ENV: PAY_ENV, clock, makeInvoice, makeDb, makeGateway, silentLog, KEY } = pay;
  const commercialCase = (over = {}, request = {}) => ({
    id: 10, status: 'in_progress', closedAt: null, referenceNumber: 'REQ-1061', serviceRequestId: 61,
    bitrixDealLink: { syncStatus: 'synced', profile: 'actual', categoryId: '0', bitrixDealId: '9001' },
    serviceRequest: { id: 61, userId: 7, serviceKey: S, referenceNumber: 'REQ-1061', bitrixLeadId: null, patientName: 'E2E-TEST Asha', ...request },
    ...over,
  });
  const order = async (caseRecord, body = { mode: 'full' }) => {
    clock.t = Date.parse('2026-11-20T10:00:00.000Z');
    const db = makeDb({ invoices: [makeInvoice({ case: caseRecord })] });
    const gateway = makeGateway();
    const result = orders.createPaymentOrder({ userId: 7, invoiceId: '1', idempotencyKey: KEY(1), body, db, env: PAY_ENV, fetchImpl: gateway.fetchImpl, now: () => clock.now(), log: silentLog() });
    return { result, db, gateway };
  };

  test.each([[S], [W]])('%s: a full payment order is created, with the Case locked before the invoice', async (serviceKey) => {
    const { result, db } = await order(commercialCase({}, { serviceKey }));
    expect((await result).created).toBe(true);
    expect(db.state.locks.slice(0, 2).map((l) => l.table)).toEqual(['cases', 'invoices']);
  });

  test('a part payment is refused', async () => {
    const { result, gateway } = await order(commercialCase(), { mode: 'partial', amount: '500.00' });
    await expect(result).rejects.toMatchObject({ publicCode: 'partial_not_authorized' });
    expect(gateway.creates()).toHaveLength(0);
  });

  test.each([
    ['the legacy key', commercialCase({}, { serviceKey: 'commercialair' })],
    ['a Lead', commercialCase({}, { bitrixLeadId: 4 })],
    ['no Deal link', commercialCase({ bitrixDealLink: null })],
    ['an unrelated service', commercialCase({}, { serviceKey: 'ground' })],
    ['a refund review', commercialCase({ bitrixDealLink: { syncStatus: 'refund_review', profile: 'actual', categoryId: '0', bitrixDealId: '9001' } })],
  ])('none with %s', async (_name, caseRecord) => {
    const { result, gateway } = await order(caseRecord);
    await expect(result).rejects.toMatchObject({ publicCode: 'invoice_not_payable' });
    expect(gateway.creates()).toHaveLength(0);
  });
});
