/* global describe, test, expect, jest, beforeEach, afterEach */
// A Private Charter PDF that changes without its file id, and a file id that changes without the PDF, from end to end: the REAL detection, synchronization,
// scan sweep, publication sweep and Admin services. No revision, status or scan result is set by hand: every one comes from the code under test.
// In-memory world, real stored files, a fake read-only Bitrix whose download returns `rig.state.pdf`. No database, no network.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const kit = require('./quotation-test-kit');
const { detectAndEnqueueQuotationSync } = require('../../src/modules/bitrix/quotation-outbox');
const { runQuotationSync } = require('../../src/modules/bitrix/quotation-sync.service');
const { sweepPendingQuotationScans } = require('../../src/modules/bitrix/quotation-scan.service');
const auto = require('../../src/modules/quotations/quotation-auto-publish.service');
const quotations = require('../../src/modules/quotations/quotations.service');
const patient = require('../../src/modules/quotations/patient-quotations.service');
const { ACTUAL_FIELD, ACTUAL_PROFILE } = require('../../src/modules/bitrix/bitrix-profiles');

const { pdf, sha } = kit;
const FILE_FIELD = 'UF_CRM_1795177914';
const ENV = {
  ...kit.ENV_ON, BITRIX_DEAL_PROFILE: 'actual', NODE_ENV: 'development', DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev',
  QUOTATION_AUTO_PUBLISH: 'true', QUOTATION_AUTO_PUBLISH_FROM: '2029-12-01T00:00:00Z', QUOTATION_AUTO_PUBLISH_ADMIN_ID: '2',
};
const HOLD = 'bitrix_file_replaced_in_place';
let rig;

const dealOf = (over = {}) => ({
  ID: kit.DEAL, CATEGORY_ID: '0', STAGE_ID: 'UC_R55CKV', [ACTUAL_FIELD.CASE_REFERENCE]: kit.REF,
  [FILE_FIELD]: { id: 65001 }, OPPORTUNITY: '1000', CURRENCY_ID: 'INR', ...over,
});

beforeEach(() => {
  rig = kit.makeRig();
  const { world, prisma } = rig;
  world.link = { ...world.link, profile: 'actual', syncStatus: 'synced' };
  world.request = { ...world.request, patientName: 'E2E-TEST Patient' };
  world.payments = [];
  world.admins.push({ id: 2, name: 'Ops Admin', status: 'active', role: 'admin', disabledAt: null, lockedUntil: null });
  kit.attachInvoices(prisma, world);
  prisma.adminUser.findUnique = jest.fn(async ({ where }) => world.admins.find((a) => a.id === where.id) || null);
  prisma.auditLog.findFirst = jest.fn(async ({ where }) => (world.audit.find((a) => kit.matches(a, where)) ? { id: 1 } : null));
  const raw = prisma.$queryRaw;
  prisma.$queryRaw = jest.fn(async (strings, ...values) => {
    const sql = String(strings && strings.join('?'));
    if (sql.includes('DATABASE()')) return [{ db: 'humancare_dev' }];
    if (sql.includes('bitrix_deal_links')) return [{ syncStatus: world.link.syncStatus }];
    return raw(strings, ...values);
  });
  rig.state.deal = dealOf();
  rig.api.getDealFileField = jest.fn(async () => ({ status: 'ok', file: rig.state.deal[FILE_FIELD] ? { id: String(rig.state.deal[FILE_FIELD].id) } : null }));
});
afterEach(() => rig.cleanup());

const now = () => new Date(rig.world.clock);
const deps = (env = ENV) => ({ prisma: rig.prisma, api: rig.api, storage: rig.storage, env, now, log: rig.log, enqueuePush: jest.fn() });
const detect = () => detectAndEnqueueQuotationSync(rig.prisma, rig.world.caseRecord, rig.state.deal, ACTUAL_PROFILE);
const sync = async () => (await runQuotationSync(rig.ctx({ env: ENV }))).results.map((r) => r.outcome);
const scan = (status = 'clean') => sweepPendingQuotationScans({ prisma: rig.prisma, storage: rig.storage, env: ENV, log: rig.log, clock: () => rig.world.clock, health: async () => true, scanner: async () => ({ status }) });
const sweep = async () => (await auto.sweepQuotationAutoPublish(deps())).results.map((r) => r.outcome);
const settle = () => { rig.world.clock += 121 * 1000; };
const head = () => rig.world.quotations[rig.world.quotations.length - 1];
const pending = () => rig.world.events.filter((e) => e.status === 'pending');
const holds = () => rig.world.audit.filter((a) => a.action === 'quotation.auto_publish_blocked' && a.reasonCode === HOLD);
// Upload, detection, download, scan, settle.
async function arrive() {
  expect(await detect()).toMatchObject({ queued: true });
  await sync();
  await scan();
  settle();
}
const upload = (fileId, label, over = {}) => { rig.state.deal = dealOf({ [FILE_FIELD]: { id: fileId }, ...over }); rig.state.pdf = pdf(label); };
const confirm = (extra = {}) => quotations.confirmQuotation({ quotationId: head().id, revision: head().revision, adminId: 7, adminRole: 'admin', ...extra }, deps());
const publish = () => quotations.publishQuotation({ quotationId: head().id, revision: head().revision, adminId: 7, adminRole: 'admin' }, deps());
const nobodyTold = () => expect(rig.world.notifications).toEqual([]);

describe('the same file id with other bytes', () => {
  beforeEach(async () => {
    await arrive();
    rig.state.pdf = pdf('replaced in place'); // the file id, amount and currency stay exactly as they were
  });

  test('detection alone cannot see it; the publication check queues a synchronization, whose revision is held for a person', async () => {
    const original = head().sha256;
    expect(await detect()).toEqual({ queued: false, reason: 'unchanged' });
    expect(await sweep()).toEqual(['bitrix_file_changed']);
    expect(pending()).toHaveLength(1);
    expect(pending()[0].payload).toMatchObject({ verifyContent: true, fileId: '65001', profile: 'actual' });

    expect(await sync()).toEqual(['updated']);
    expect(head()).toMatchObject({ status: 'draft', scanStatus: 'pending', bitrixFileId: '65001', sha256: sha(rig.state.pdf) });
    expect(head().sha256).not.toBe(original);
    expect(holds()).toHaveLength(1);

    await scan();
    settle();
    expect(await sweep()).toEqual([]); // not a candidate: never published automatically
    expect(head().status).toBe('draft');
    nobodyTold();

    await confirm();
    await expect(publish()).resolves.toMatchObject({ alreadyPublished: false });
    expect(head()).toMatchObject({ status: 'published', sha256: sha(rig.state.pdf) });
    expect(rig.world.notifications).toHaveLength(1);
  });

  test('a person\'s publication is refused, queues the same synchronization once, and can follow the new revision', async () => {
    await confirm();
    await expect(publish()).rejects.toMatchObject({ publicCode: 'bitrix_content_differs' });
    await expect(publish()).rejects.toMatchObject({ publicCode: 'bitrix_content_differs' });
    expect(pending()).toHaveLength(1);
    nobodyTold();
    expect(await sync()).toEqual(['updated']);
    expect(head()).toMatchObject({ status: 'draft', confirmedByAdminId: null, sha256: sha(rig.state.pdf) });
    await scan();
    await confirm();
    await expect(publish()).resolves.toMatchObject({ alreadyPublished: false });
  });

  test('the replacement is still scanned: an infected one can be neither confirmed nor published', async () => {
    await sweep();
    await sync();
    await scan('infected');
    settle();
    expect(await sweep()).toEqual([]);
    await expect(confirm()).rejects.toMatchObject({ statusCode: 409 });
    nobodyTold();
  });

  test('a replacement that is not a usable PDF is stored nowhere and the version stays held', async () => {
    const before = { ...head() };
    await sweep();
    rig.state.downloadError = new rig.api.BitrixDealCallError('definitive', 'invalid_pdf');
    expect(await sync()).toEqual(['failed']);
    expect(head()).toEqual(before);
    expect(await sweep()).toEqual([]);
    nobodyTold();
  });

  test('the hold stays with those bytes through an amount edit and a re-upload; a new upload with new content releases it', async () => {
    await sweep();
    await sync();
    rig.state.deal = dealOf({ OPPORTUNITY: '1200' });
    await arrive();
    expect(head()).toMatchObject({ versionNumber: 1, bitrixAmountRaw: '1200' });
    expect(await sweep()).toEqual([]);

    rig.state.deal = dealOf({ [FILE_FIELD]: { id: 65002 }, OPPORTUNITY: '1200' }); // the held bytes, uploaded again
    await detect();
    expect(await sync()).toEqual(['reference_updated']);
    await scan();
    settle();
    expect(await sweep()).toEqual([]);
    expect(holds()).toHaveLength(1); // one mark for these bytes, whatever the revision
    nobodyTold();

    upload(65003, 'a corrected quotation', { OPPORTUNITY: '1200' });
    await arrive();
    expect(await sweep()).toEqual(['published']);
  });

  test('withdrawing the held version does not release its bytes: the next version made from them is held too', async () => {
    await sweep();
    await sync();
    await quotations.withdrawQuotation({ quotationId: head().id, revision: head().revision, reason: 'wrong file', adminId: 7 }, deps());
    rig.state.deal = dealOf({ OPPORTUNITY: '1200' });
    await arrive();
    expect(head()).toMatchObject({ versionNumber: 2, status: 'draft' });
    expect(holds()).toHaveLength(2);
    expect(await sweep()).toEqual([]);
    nobodyTold();
  });

  test('with the quotation synchronization off, nothing is queued', async () => {
    const off = { ...ENV, BITRIX_QUOTATION_SYNC_ENABLED: 'false' };
    await quotations.confirmQuotation({ quotationId: head().id, revision: head().revision, adminId: 7 }, deps(off));
    await expect(quotations.publishQuotation({ quotationId: head().id, revision: head().revision, adminId: 7 }, deps(off))).rejects.toMatchObject({ publicCode: 'bitrix_content_differs' });
    expect(pending()).toEqual([]);
  });
});

describe('the same PDF and amount under a new file id', () => {
  beforeEach(arrive);
  const reupload = (fileId = 65002) => { rig.state.deal = dealOf({ [FILE_FIELD]: { id: fileId } }); };

  test('the unpublished version takes the new id, keeps its clean scan and is published', async () => {
    const { revision, sha256, storageKey } = head();
    reupload();
    expect(await sweep()).toEqual(['bitrix_content_differs']); // before the synchronization
    expect(await detect()).toMatchObject({ queued: true });
    expect(await sync()).toEqual(['reference_updated']);
    expect(rig.world.quotations).toHaveLength(1);
    expect(head()).toMatchObject({ status: 'draft', bitrixFileId: '65002', sha256, storageKey, scanStatus: 'clean', revision: revision + 1 });
    expect(rig.filesOnDisk()).toHaveLength(1);
    expect(await detect()).toEqual({ queued: false, reason: 'unchanged' });
    expect(await sweep()).toEqual(['published']);
  });

  test('an amount rewritten without changing its value is taken too, however often it goes back and forth', async () => {
    for (const OPPORTUNITY of ['1000.00', '1000', '1000.00', '1000']) {
      rig.state.deal = dealOf({ OPPORTUNITY });
      expect(await detect()).toMatchObject({ queued: true });
      expect(await sync()).toEqual(['reference_updated']);
      expect(head().bitrixAmountRaw).toBe(OPPORTUNITY);
    }
    expect(await sweep()).toEqual(['published']);
  });

  test('the sweep\'s own confirmation goes back to draft and is made again', async () => {
    await confirm({ adminId: 2, automation: true });
    reupload();
    await detect();
    await sync();
    expect(head()).toMatchObject({ status: 'draft', confirmedByAdminId: null, bitrixFileId: '65002' });
    expect(await sweep()).toEqual(['published']);
  });

  test('a person\'s confirmation stays: the sweep still leaves it alone, and the person can publish', async () => {
    await confirm();
    reupload();
    await detect();
    await sync();
    expect(head()).toMatchObject({ status: 'confirmed', confirmedByAdminId: 7, bitrixFileId: '65002' });
    expect(await sweep()).toEqual([]);
    nobodyTold();
    await expect(publish()).resolves.toMatchObject({ alreadyPublished: false });
  });

  test.each([
    ['the Deal carries another patient', () => { rig.state.deal = { ...rig.state.deal, [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }; }],
    ['the new file is not a usable PDF', () => { rig.state.downloadError = new rig.api.BitrixDealCallError('definitive', 'invalid_pdf'); }],
    ['the Deal has another Case reference', () => { rig.state.deal = { ...rig.state.deal, [ACTUAL_FIELD.CASE_REFERENCE]: 'CASE-9999' }; }],
  ])('%s: the id is not taken and nothing is published', async (_name, arrange) => {
    const before = { ...head() };
    reupload();
    arrange();
    await detect();
    expect(await sync()).toEqual(['failed']);
    expect(head()).toEqual(before);
    expect(await sweep()).not.toContain('published');
    nobodyTold();
  });

  test('the publication checks stay: an invoice still blocks the version that took the new id', async () => {
    rig.world.invoices.push({ id: 90, caseId: 3037, quotationId: null, status: 'void', amount: '1000.000', currency: 'INR' });
    reupload();
    await detect();
    await sync();
    expect(await sweep()).toEqual(['case_has_invoice']);
    await confirm();
    await expect(publish()).rejects.toMatchObject({ publicCode: 'case_has_invoice' });
    nobodyTold();
  });

  test.each([['published'], ['accepted']])('a %s version is never touched', async (status) => {
    await sweep();
    if (status === 'accepted') await patient.acceptQuotation({ userId: 55, quotationId: head().id }, deps());
    const before = { ...head() };
    expect(before.status).toBe(status);
    reupload();
    await detect();
    expect(await sync()).toEqual(['unchanged']);
    expect(head()).toEqual(before);
    expect(rig.world.quotations).toHaveLength(1);
  });
});

describe('after acceptance, replaced bytes become a separate held draft', () => {
  test('the accepted version and the invoice are as they were, and the draft cannot be published', async () => {
    await arrive();
    await sweep();
    await patient.acceptQuotation({ userId: 55, quotationId: head().id }, deps());
    const accepted = { ...head() };
    const invoices = JSON.stringify(rig.world.invoices);
    upload(65001, 'replaced after acceptance', { OPPORTUNITY: '1200' }); // same file id, other bytes, seen because the amount changed
    await arrive();
    expect(rig.world.quotations).toHaveLength(2);
    expect(rig.world.quotations[0]).toEqual(accepted);
    expect(head()).toMatchObject({ status: 'draft', versionNumber: 2 });
    expect(holds()).toHaveLength(1);
    expect(await sweep()).toEqual([]);
    await confirm();
    await expect(publish()).rejects.toMatchObject({ statusCode: 409 });
    expect(JSON.stringify(rig.world.invoices)).toBe(invoices);
    expect(rig.world.notifications).toHaveLength(1);
  });
});
