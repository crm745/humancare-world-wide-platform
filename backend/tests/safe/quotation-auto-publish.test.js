/* global describe, test, expect, jest, beforeEach, afterEach */
// Quotation auto-confirmation and auto-publication, rule by rule. In-memory world (the quotation test kit: a fake Prisma whose transaction serialises callers
// like the Case row lock and rolls back on a throw), REAL stored files in a temp folder, a fake read-only Bitrix, fake push-device and delivery tables. No database, no network, no
// worker, no live Bitrix.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/integrations/push/expo-push.service', () => ({ sendExpoPush: jest.fn() })); // the legacy sender: must never be reached from here

const fs = require('fs');
const path = require('path');
const kit = require('./quotation-test-kit');
const quotations = require('../../src/modules/quotations/quotations.service');
const auto = require('../../src/modules/quotations/quotation-auto-publish.service');
const config = require('../../src/modules/quotations/quotation-auto-publish.config');
const { ACTUAL_FIELD } = require('../../src/modules/bitrix/bitrix-profiles');

const { pdf, sha } = kit;
const ACTUAL_FILE_FIELD = 'UF_CRM_1795177914';
const ENV = {
  QUOTATION_AUTO_PUBLISH: 'true', QUOTATION_AUTO_PUBLISH_FROM: '2029-12-01T00:00:00Z', QUOTATION_AUTO_PUBLISH_ADMIN_ID: '2',
  BITRIX_DEAL_PROFILE: 'actual', BITRIX_SYNC_ENABLED: 'true', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true', BITRIX_QUOTATION_SYNC_ENABLED: 'true',
  DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev', NODE_ENV: 'development',
};
let rig; let seq; let dealState; let api; let databaseName; let liveSha;

const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');

beforeEach(() => {
  rig = kit.makeRig();
  rig.world.devices.push({ id: 101, ownerType: 'patient', ownerId: 55, status: 'active', expoPushToken: 'ExponentPushToken[autopublishsecretsecret]', lastRegisteredAt: new Date(rig.world.clock - 3600 * 1000) });
  seq = 0;
  databaseName = 'humancare_dev';
  rig.world.link = { ...rig.world.link, profile: 'actual' };
  rig.world.request = { ...rig.world.request, patientName: 'E2E-TEST Patient' }; // outside production only synthetic records are published automatically
  rig.world.admins.push({ id: 2, name: 'Ops Admin', status: 'active', role: 'admin', disabledAt: null, lockedUntil: null });
  kit.attachInvoices(rig.prisma, rig.world);
  // What the real database offers and the kit does not: the Admin lookup, the audit lookup, and the database name question.
  rig.prisma.adminUser.findUnique = jest.fn(async ({ where }) => { const a = rig.world.admins.find((x) => x.id === where.id); return a ? { disabledAt: null, lockedUntil: null, ...a } : null; });
  rig.prisma.auditLog.findFirst = jest.fn(async ({ where }) => { const a = rig.world.audit.find((x) => kit.matches(x, where)); return a ? { id: 1 } : null; });
  const baseRaw = rig.prisma.$queryRaw;
  rig.prisma.$queryRaw = jest.fn(async (strings, ...values) => (String(strings && strings[0]).includes('DATABASE()') ? [{ db: databaseName }] : baseRaw(strings, ...values)));
  dealState = { deal: null };
  liveSha = null; // null = the live file is exactly what was synchronized
  api = {
    getDeal: jest.fn(async () => ({ status: 'ok', deal: { ...kit.identityFields(rig.world.request), ...dealState.deal } })),
    getDealFileField: jest.fn(async () => ({ status: 'ok', file: { id: String(dealState.deal[ACTUAL_FILE_FIELD].id) } })),
    downloadBitrixFile: jest.fn(async (f) => ({ sha256: liveSha || [...rig.world.quotations].reverse().find((q) => q.bitrixFileId === f.id).sha256 })),
    createDeal: jest.fn(), updateDealFiles: jest.fn(), updateDeal: jest.fn(),
  };
  setDeal();
});
afterEach(() => rig.cleanup());

function setDeal(over = {}) {
  dealState.deal = {
    ID: kit.DEAL, CATEGORY_ID: '0', STAGE_ID: 'UC_R55CKV', [ACTUAL_FIELD.CASE_REFERENCE]: kit.REF,
    [ACTUAL_FILE_FIELD]: { id: 65001, showUrl: '/x', downloadUrl: '/y' }, OPPORTUNITY: '1000', CURRENCY_ID: 'INR', ...over,
  };
}
const ago = (seconds) => new Date(rig.world.clock - seconds * 1000);
const ctx = (extra = {}) => ({ prisma: rig.prisma, api, storage: rig.storage, env: ENV, now: () => new Date(rig.world.clock), log: rig.log, ...extra });
const sweep = (extra = {}) => auto.sweepQuotationAutoPublish(ctx(extra));
const row = (id) => rig.world.quotations.find((q) => q.id === id);
const audits = () => rig.world.audit.filter((a) => a.entityType === 'case_quotation');

// A stored draft with its real file: clean, valid, 1000 INR, scanned 130 s ago (settled), created 10 minutes ago, Bitrix file 65001, amount "1000", currency "INR".
async function seed(over = {}) {
  seq += 1;
  const bytes = over.bytes || pdf(`q${seq}`);
  const hash = sha(bytes);
  const key = `quotations/case-3037/ev${900 + seq}-${hash}.pdf`;
  await rig.storage.putIfAbsent(key, bytes, hash);
  const { bytes: _b, ...rest } = over;
  const status = rest.status || 'draft';
  return rig.prisma.caseQuotation.create({
    data: {
      caseId: 3037, dealLinkId: 1173, versionNumber: seq, bitrixDealId: kit.DEAL, bitrixFileId: '65001', bitrixAmountRaw: '1000', bitrixCurrencyRaw: 'INR',
      bitrixDealStageId: 'UC_R55CKV', contentFingerprint: hash, storageProvider: 'local', storageKey: key, sizeBytes: bytes.length, sha256: hash,
      amount: '1000.000', currency: 'INR', validationError: null, status, workingSlot: ['draft', 'confirmed'].includes(status) ? 1 : null,
      liveSlot: ['published', 'accepted'].includes(status) ? 1 : null, scanStatus: 'clean', scannedAt: ago(130), createdAt: ago(600), revision: 3, lastSeenAt: ago(60), ...rest,
    },
  });
}
const outcomes = (result) => result.results.map((r) => r.outcome);
const untouched = (id, before) => expect(row(id)).toEqual(before);

describe('Private Charter needs no E2E-TEST marker (Commercial does: commercial-quotation.test.js)', () => {
  test('a development record without the marker is published automatically, as before', async () => {
    const quotation = await seed();
    rig.world.request = { ...rig.world.request, patientName: 'Asha Rao' };
    const result = await sweep();
    expect(result.results).toEqual([{ id: quotation.id, outcome: 'published' }]);
    expect(row(quotation.id).status).toBe('published');
  });
});

describe('the happy path', () => {
  test('a clean, settled draft in the stage "Quoted" is confirmed, published and notified once, as the system', async () => {
    const q = await seed();
    const result = await sweep();
    expect(result).toMatchObject({ active: true, checked: 1 });
    expect(outcomes(result)).toEqual(['published']);
    expect(row(q.id)).toMatchObject({ status: 'published', liveSlot: 1, workingSlot: null, confirmedByAdminId: 2, publishedByAdminId: 2 });
    expect(rig.world.notifications).toHaveLength(1);
    expect(rig.world.notifications[0]).toMatchObject({ recipientType: 'patient', recipientId: 55, kind: 'quotation_ready', body: quotations.NOTICE_BODY });
    // the SAME migrated publication path: one push delivery queued for the patient's device, no direct push
    expect(rig.world.deliveries).toEqual([expect.objectContaining({ notificationId: rig.world.notifications[0].id, recipientId: 55, channel: 'push', deviceId: 101, destinationKey: 'device:101' })]);
    expect(require('../../src/integrations/push/expo-push.service').sendExpoPush).not.toHaveBeenCalled();
    const rows = audits();
    expect(rows.map((a) => a.action)).toEqual(['quotation.confirmed', 'quotation.published']);
    for (const a of rows) expect(a).toMatchObject({ actorType: 'system', source: 'quotation_auto', actorId: '2', actorRole: 'admin' });
    expect(rows.map((a) => a.reasonCode)).toEqual(['auto_confirmed', 'auto_published']);
    // Private Charter: two independent checks, each reading the Deal before and after downloading the live file; no Commercial evidence in its audit rows
    expect(api.getDeal).toHaveBeenCalledTimes(4);
    expect(api.downloadBitrixFile).toHaveBeenCalledTimes(2);
    for (const a of rows) for (const key of ['sha256', 'amount', 'serviceKey', 'bitrixStageId']) expect(a.afterData).not.toHaveProperty(key);
  });
  test('it never creates an invoice, a payment or a Bitrix write', async () => {
    await seed();
    await sweep();
    expect(rig.world.invoices).toHaveLength(0);
    for (const write of ['createDeal', 'updateDealFiles', 'updateDeal']) expect(api[write]).not.toHaveBeenCalled();
  });
});

describe('scan and validity gates (nothing is acted on)', () => {
  test.each([['pending'], ['error'], ['infected']])('a %s scan is never confirmed or published', async (scanStatus) => {
    const q = await seed({ scanStatus, scannedAt: scanStatus === 'pending' ? null : ago(500) });
    const before = { ...row(q.id) };
    const result = await sweep();
    expect(result.checked).toBe(0); // not even a candidate
    const direct = await auto.processOne(ctx(), { from: new Date('2029-12-01T00:00:00Z'), adminId: 2, settleSeconds: 120, profile: require('../../src/modules/bitrix/bitrix-profiles').ACTUAL_PROFILE }, q.id);
    expect(direct.outcome).toBe('scan_not_clean');
    untouched(q.id, before);
    expect(rig.world.audit).toHaveLength(0);
    expect(rig.world.notifications).toHaveLength(0);
    expect(api.getDeal).not.toHaveBeenCalled();
  });
  test('a version with a missing or invalid amount or currency is never acted on', async () => {
    const a = await seed({ amount: null, currency: null, bitrixAmountRaw: null });
    const before = { ...row(a.id) };
    expect((await sweep()).checked).toBe(0);
    untouched(a.id, before);
    const b = await seed({ validationError: 'amount_invalid' });
    expect((await sweep()).checked).toBe(0);
    expect(row(b.id).status).toBe('draft');
    expect(rig.world.notifications).toHaveLength(0);
  });
  test('only the HEAD version, only after the cutoff', async () => {
    const old = await seed();
    await seed({ status: 'withdrawn', workingSlot: null, withdrawnAt: ago(5), withdrawnByAdminId: 7, withdrawReason: 'Superseded by hand' });
    const result = await sweep();
    expect(outcomes(result)).toEqual(['not_head_version']);
    expect(row(old.id).status).toBe('draft');
    const early = await seed({ createdAt: new Date('2029-11-01T00:00:00Z') });
    expect(outcomes(await sweep())).not.toContain('published');
    expect(row(early.id).status).toBe('draft');
  });
});

describe('the designated Admin is verified on every sweep', () => {
  test.each([
    ['disabled', { status: 'disabled' }, 'admin_not_active'],
    ['invited', { status: 'invited' }, 'admin_not_active'],
    ['soft-disabled', { disabledAt: new Date(0) }, 'admin_disabled'],
    ['locked', { lockedUntil: new Date('2031-01-01T00:00:00Z') }, 'admin_locked'],
    ['a superadmin', { role: 'superadmin' }, 'admin_role_not_admin'],
  ])('%s: nothing is read from Bitrix or written', async (_name, patch, code) => {
    const q = await seed();
    const before = { ...row(q.id) };
    Object.assign(rig.world.admins.find((a) => a.id === 2), patch);
    const result = await sweep();
    expect(result).toMatchObject({ code, checked: 0 });
    untouched(q.id, before);
    expect(api.getDeal).not.toHaveBeenCalled();
    expect(rig.world.audit).toHaveLength(0);
    expect(rig.world.notifications).toHaveLength(0);
  });
  test('a missing account stops the sweep, and an Admin disabled mid-sweep stops it before the next action', async () => {
    const q = await seed();
    rig.world.admins.splice(rig.world.admins.findIndex((a) => a.id === 2), 1);
    expect((await sweep()).code).toBe('admin_not_found');
    rig.world.admins.push({ id: 2, name: 'Ops Admin', status: 'active', role: 'admin' });
    const spy = jest.spyOn(quotations, 'confirmQuotation').mockImplementationOnce(async (...args) => {
      const result = await jest.requireActual('../../src/modules/quotations/quotations.service').confirmQuotation(...args);
      rig.world.admins.find((a) => a.id === 2).status = 'disabled'; // disabled right after the confirmation
      return result;
    });
    const result = await sweep();
    spy.mockRestore();
    expect(outcomes(result)).toEqual(['admin_unusable']);
    expect(row(q.id).status).toBe('confirmed'); // never published
    expect(rig.world.notifications).toHaveLength(0);
  });
});

describe('the Bitrix stage and content (read only)', () => {
  test.each([['C38:NEW'], ['UC_OTHER'], ['NEW'], ['WON'], [undefined]])('stage %s is not "Quoted"', async (stage) => {
    const q = await seed();
    setDeal({ STAGE_ID: stage });
    expect(outcomes(await sweep())).toEqual(['stage_not_quoted']);
    expect(row(q.id).status).toBe('draft');
    expect(rig.world.audit).toHaveLength(0);
  });
  test('a Deal of another pipeline, another Case, or with different content is refused', async () => {
    const q = await seed();
    setDeal({ CATEGORY_ID: '38' });
    expect(outcomes(await sweep())).toEqual(['deal_mismatch']);
    setDeal({ [ACTUAL_FIELD.CASE_REFERENCE]: 'CASE-9999' });
    expect(outcomes(await sweep())).toEqual(['deal_mismatch']);
    setDeal({ OPPORTUNITY: '1200' });
    expect(outcomes(await sweep())).toEqual(['bitrix_content_differs']);
    setDeal({ CURRENCY_ID: 'USD' });
    expect(outcomes(await sweep())).toEqual(['bitrix_content_differs']);
    setDeal({ [ACTUAL_FILE_FIELD]: { id: 70000 } });
    expect(outcomes(await sweep())).toEqual(['bitrix_content_differs']);
    setDeal({ [ACTUAL_FILE_FIELD]: null });
    expect(outcomes(await sweep())).toEqual(['bitrix_content_differs']);
    expect(row(q.id).status).toBe('draft');
    expect(rig.world.notifications).toHaveLength(0);
  });
  test('Bitrix being unreachable or the link of another profile means no action', async () => {
    const q = await seed();
    api.getDeal.mockResolvedValueOnce({ status: 'uncertain', reason: 'timeout' });
    expect(outcomes(await sweep())).toEqual(['bitrix_unavailable']);
    rig.world.link = { ...rig.world.link, profile: 'test' };
    expect(outcomes(await sweep())).toEqual(['deal_profile_mismatch']);
    expect(row(q.id).status).toBe('draft');
  });
});

describe('the settle delay (120 seconds)', () => {
  test('a version scanned 119 s ago waits; at 120 s it is acted on', async () => {
    const q = await seed({ scannedAt: ago(119) });
    expect((await sweep()).checked).toBe(0);
    expect(row(q.id).status).toBe('draft');
    rig.world.clock += 1000; // now exactly 120 s
    expect(outcomes(await sweep())).toEqual(['published']);
  });
  test('a replaced file resets the scan, so a changed version cannot be published from an old scan', async () => {
    const q = await seed();
    Object.assign(row(q.id), { scanStatus: 'pending', scannedAt: null, revision: 4 }); // what the sync does when the PDF or amount changes
    expect((await sweep()).checked).toBe(0);
    expect(row(q.id).status).toBe('draft');
  });
  test('the settle period can only be raised, never lowered below 120', () => {
    expect(config.readSettings({ ...ENV, QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS: '300' }).settings.settleSeconds).toBe(300);
    expect(config.readSettings(ENV).settings.settleSeconds).toBe(120);
    for (const bad of ['119', '0', '-5', '120.5', 'abc', '90000']) expect(config.readSettings({ ...ENV, QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS: bad }).problem).toBe('settle_invalid');
  });
});

describe('cases that need a person', () => {
  test('an accepted live quotation is never replaced', async () => {
    const accepted = await seed({ status: 'accepted', confirmedByAdminId: 7, confirmedAt: ago(900), publishedByAdminId: 7, publishedAt: ago(800), decidedByUserId: 55, decidedAt: ago(700), scannedAt: ago(900) });
    const draft = await seed();
    expect(outcomes(await sweep())).toEqual(['accepted_quotation_live']);
    expect(row(draft.id).status).toBe('draft');
    expect(row(accepted.id).status).toBe('accepted');
    expect(row(accepted.id).supersededAt == null).toBe(true);
    expect(rig.world.notifications).toHaveLength(0);
  });
  test('a Case that already has an invoice is skipped', async () => {
    const q = await seed();
    rig.world.invoices.push({ id: 1, caseId: 3037, quotationId: null, status: 'issued', amount: '1000.000', currency: 'INR' });
    expect(outcomes(await sweep())).toEqual(['case_has_invoice']);
    expect(row(q.id).status).toBe('draft');
  });
  test('a closed or ineligible Case is skipped', async () => {
    const q = await seed();
    rig.world.caseRecord.status = 'cancelled';
    expect(outcomes(await sweep())).toEqual([]); // takes no place in the batch
    expect((await auto.processOne(ctx(), config.readSettings(ENV).settings, q.id)).outcome).toBe('case_closed');
    rig.world.caseRecord.status = 'in_progress';
    rig.world.request.bitrixLeadId = 99;
    expect(outcomes(await sweep())).toEqual(['case_not_eligible']);
    expect(row(q.id).status).toBe('draft');
  });
  test('a confirmation made by a person is never carried on; the sweep\'s own is', async () => {
    const byPerson = await seed({ status: 'confirmed', confirmedByAdminId: 7, confirmedAt: ago(500), revision: 4 });
    expect(outcomes(await sweep())).toEqual([]); // takes no place in the batch
    expect((await auto.processOne(ctx(), config.readSettings(ENV).settings, byPerson.id)).outcome).toBe('confirmed_by_person');
    expect(row(byPerson.id).status).toBe('confirmed');
    expect(rig.world.notifications).toHaveLength(0);
  });
  test('a confirmation the sweep made but could not follow with publication is completed on the next sweep', async () => {
    const q = await seed();
    const actual = jest.requireActual('../../src/modules/quotations/quotations.service');
    const spy = jest.spyOn(quotations, 'publishQuotation').mockRejectedValueOnce(Object.assign(new Error('x'), { statusCode: 409, publicCode: 'quotation_changed' }));
    const first = await sweep();
    spy.mockRestore();
    expect(outcomes(first)).toEqual(['refused:quotation_changed:confirmed']);
    expect(row(q.id).status).toBe('confirmed');
    expect(actual.publishQuotation).toBeDefined();
    expect(outcomes(await sweep())).toEqual(['published']);
    expect(rig.world.notifications).toHaveLength(1);
  });
});

describe('races, revisions and idempotency', () => {
  test('a version changed by the sync between confirmation and publication is not published', async () => {
    const q = await seed();
    const actual = jest.requireActual('../../src/modules/quotations/quotations.service');
    const spy = jest.spyOn(quotations, 'confirmQuotation').mockImplementationOnce(async (...args) => {
      const result = await actual.confirmQuotation(...args);
      // The sync replaces the PDF in place: back to draft, confirmation cleared, scan reset, revision up.
      Object.assign(row(q.id), { status: 'draft', confirmedByAdminId: null, confirmedAt: null, scanStatus: 'pending', scannedAt: null, revision: row(q.id).revision + 1 });
      return result;
    });
    const result = await sweep();
    spy.mockRestore();
    expect(outcomes(result)[0]).toMatch(/^refused:/);
    expect(row(q.id).status).toBe('draft');
    expect(rig.world.notifications).toHaveLength(0);
    expect(audits().map((a) => a.action)).not.toContain('quotation.published');
  });
  test('running it again changes nothing: one notification, one confirmation, one publication', async () => {
    const q = await seed();
    await sweep();
    const snapshot = JSON.stringify(rig.world.audit);
    const again = await sweep();
    expect(again.checked).toBe(0);
    expect(JSON.stringify(rig.world.audit)).toBe(snapshot);
    expect((await auto.processOne(ctx(), config.readSettings(ENV).settings, q.id)).outcome).toBe('not_working_version');
    expect(rig.world.notifications).toHaveLength(1);
    expect(rig.world.deliveries).toHaveLength(1);
  });
  test('two processes at once: exactly one notification, one audit row per action', async () => {
    const q = await seed();
    const settings = config.readSettings(ENV).settings;
    const results = await Promise.all([auto.processOne(ctx(), settings, q.id), auto.processOne(ctx(), settings, q.id)]);
    expect(results.map((r) => r.outcome).sort()).toEqual(expect.arrayContaining(['published']));
    expect(rig.world.notifications).toHaveLength(1);
    expect(audits().filter((a) => a.action === 'quotation.confirmed')).toHaveLength(1);
    expect(audits().filter((a) => a.action === 'quotation.published')).toHaveLength(1);
    expect(row(q.id).status).toBe('published');
  });
  test('two sweeps in one process: the second does nothing', async () => {
    await seed();
    const [a, b] = await Promise.all([sweep(), sweep()]);
    expect([a, b].filter((r) => r.skipped === 'already_running')).toHaveLength(1);
    expect(rig.world.notifications).toHaveLength(1);
  });
  test('a newer version replaces the previous live PUBLISHED one through the existing supersession', async () => {
    const live = await seed({ status: 'published', confirmedByAdminId: 7, confirmedAt: ago(900), publishedByAdminId: 7, publishedAt: ago(800), scannedAt: ago(900) });
    const next = await seed({ bitrixFileId: '65001' });
    expect(outcomes(await sweep())).toEqual(['published']);
    expect(row(live.id)).toMatchObject({ status: 'superseded', liveSlot: null, supersededById: next.id });
    expect(row(next.id)).toMatchObject({ status: 'published', liveSlot: 1 });
  });
});

describe('configuration: everything OFF by default, fail closed, development database only', () => {
  const prismaThatMustNotBeUsed = new Proxy({}, { get() { throw new Error('the database must not be touched'); } });
  test('with no environment, or the switch not exactly "true", nothing is touched', async () => {
    for (const env of [{}, { ...ENV, QUOTATION_AUTO_PUBLISH: 'TRUE' }, { ...ENV, QUOTATION_AUTO_PUBLISH: '1' }, { ...ENV, QUOTATION_AUTO_PUBLISH: 'false' }, { ...ENV, QUOTATION_AUTO_PUBLISH: undefined }]) {
      const result = await auto.sweepQuotationAutoPublish({ prisma: prismaThatMustNotBeUsed, api, env, log: rig.log });
      expect(result).toMatchObject({ active: false, code: 'switch_off' });
    }
    expect(api.getDeal).not.toHaveBeenCalled();
  });
  test.each([
    [{ NODE_ENV: 'production' }, 'refused_in_production'],
    [{ QUOTATION_AUTO_PUBLISH_FROM: undefined }, 'cutoff_missing_or_invalid'],
    [{ QUOTATION_AUTO_PUBLISH_FROM: '2029-12-01' }, 'cutoff_missing_or_invalid'],
    [{ QUOTATION_AUTO_PUBLISH_ADMIN_ID: undefined }, 'admin_id_missing_or_invalid'],
    [{ QUOTATION_AUTO_PUBLISH_ADMIN_ID: '0' }, 'admin_id_missing_or_invalid'],
    [{ QUOTATION_AUTO_PUBLISH_ADMIN_ID: '2 ' }, 'admin_id_missing_or_invalid'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_test' }, 'database_not_humancare_dev'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_production' }, 'database_not_humancare_dev'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_unknown' }, 'database_not_humancare_dev'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/HUMANCARE_WORLDWIDE_DEV' }, 'database_not_humancare_dev'],
    [{ DATABASE_URL: 'mysql://u:p@db.example.com:3306/humancare_dev' }, 'database_host_not_local'],
    [{ DATABASE_URL: 'mysql://u:p@db.example.com:3306/humancare_worldwide_dev' }, 'database_host_not_local'],
    [{ NODE_ENV: 'production', DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_worldwide_dev' }, 'refused_in_production'],
    [{ DATABASE_URL: undefined }, 'database_url_invalid'],
    [{ BITRIX_DEAL_PROFILE: 'test' }, 'profile_not_actual'],
    [{ BITRIX_DEAL_PROFILE: undefined }, 'profile_not_actual'],
    [{ BITRIX_QUOTATION_SYNC_ENABLED: 'false' }, 'quotation_sync_inactive'],
  ])('%j is refused (%s)', async (patch, code) => {
    const env = { ...ENV, ...patch };
    const result = await auto.sweepQuotationAutoPublish({ prisma: prismaThatMustNotBeUsed, api, env, log: rig.log });
    expect(result).toMatchObject({ active: false, code });
  });
  test('humancare_worldwide_dev is accepted under development conditions (both URL and SELECT DATABASE())', async () => {
    const q = await seed();
    databaseName = 'humancare_worldwide_dev';
    const env = { ...ENV, DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_worldwide_dev' };
    expect(outcomes(await auto.sweepQuotationAutoPublish({ prisma: rig.prisma, api, storage: rig.storage, env, now: () => new Date(rig.world.clock), log: rig.log }))).toEqual(['published']);
    expect(row(q.id).status).toBe('published');
  });
  test('the database SERVER must confirm an approved development database, not only the URL', async () => {
    const q = await seed();
    for (const db of ['humancare_test', 'humancare_production', 'humancare_unknown', 'HUMANCARE_WORLDWIDE_DEV']) {
      databaseName = db;
      expect(await sweep()).toMatchObject({ active: false, code: 'database_not_humancare_dev' });
    }
    expect(row(q.id).status).toBe('draft');
    expect(api.getDeal).not.toHaveBeenCalled();
  });
  test('the required stage is fixed and Category 0 is required', () => {
    expect(config.REQUIRED_STAGE_ID).toBe('UC_R55CKV');
    expect(config.readSettings(ENV).settings.profile).toMatchObject({ name: 'actual', categoryId: 0 });
  });
});

describe('Private Charter: Bitrix changing between the first check and the publication', () => {
  test.each([
    ['the amount changes', { OPPORTUNITY: '1200' }, 'bitrix_content_differs'],
    ['the file is replaced', { [ACTUAL_FILE_FIELD]: { id: 65002 } }, 'bitrix_content_differs'],
    ['the Deal is lost', { STAGE_ID: 'LOSE' }, 'stage_not_quoted'],
  ])('%s: confirmed at most, never published or notified', async (_name, change, code) => {
    const q = await seed();
    const before = { ...dealState.deal };
    let reads = 0; // reads 1 and 2 are the check before confirming; from read 3 (before publishing) Bitrix has changed
    api.getDeal.mockImplementation(async () => { reads += 1; return { status: 'ok', deal: { ...kit.identityFields(rig.world.request), ...before, ...(reads > 2 && change) } }; });
    expect(outcomes(await sweep())).toEqual([`refused:${code}:confirmed`]);
    expect(row(q.id)).toMatchObject({ status: 'confirmed', publishedAt: null });
    expect(rig.world.notifications).toHaveLength(0);
  });
});

describe('manual confirmation and publication are unchanged', () => {
  const deps = () => ({ prisma: rig.prisma, api, storage: rig.storage, now: () => new Date(rig.world.clock), env: ENV, log: rig.log });
  test('an Admin action is still recorded as that Admin from the Admin Portal', async () => {
    const q = await seed({ scannedAt: ago(5) });
    api.getDealFileField.mockResolvedValue({ status: 'ok', file: { id: '65001' } });
    api.downloadBitrixFile.mockResolvedValue({ sha256: q.sha256 });
    const confirmed = await quotations.confirmQuotation({ quotationId: q.id, revision: q.revision, adminId: 7, adminRole: 'admin' }, deps());
    await quotations.publishQuotation({ quotationId: q.id, revision: confirmed.quotation.revision, adminId: 7, adminRole: 'admin' }, deps());
    expect(audits().map((a) => [a.action, a.actorType, a.source, a.reasonCode])).toEqual([
      ['quotation.confirmed', 'admin', 'admin_portal', 'admin_confirmed'], ['quotation.published', 'admin', 'admin_portal', 'admin_published'],
    ]);
  });
  test('only a strict boolean true marks the system; anything else is an ordinary Admin action', async () => {
    for (const automation of ['true', 1, 'quotation_auto', {}]) {
      const q = await seed({ scannedAt: ago(5) });
      await quotations.confirmQuotation({ quotationId: q.id, revision: q.revision, adminId: 7, adminRole: 'admin', automation }, deps());
    }
    expect(audits().every((a) => a.actorType === 'admin' && a.source === 'admin_portal')).toBe(true);
  });
  test('the HTTP layer never forwards the marker from a request body', () => {
    const controller = read('src/modules/quotations/quotations.controller.js');
    expect(controller).not.toMatch(/automation/);
  });
  test('the existing safeguards still apply to the sweep: a non-clean scan is refused by the service itself', async () => {
    const q = await seed({ scanStatus: 'pending', scannedAt: null });
    const err = await quotations.confirmQuotation({ quotationId: q.id, revision: q.revision, adminId: 2, adminRole: 'admin', automation: true }, deps()).then(() => null, (e) => e);
    expect(err).toMatchObject({ statusCode: 409, publicCode: 'scan_not_clean' });
  });
});

describe('wiring and what this feature must never do', () => {
  test('the job is registered, named and scheduled like the others, and is inert by default', async () => {
    const job = require('../../src/jobs/quotation-auto-publish.job');
    expect(job).toMatchObject({ name: 'quotation-auto-publish', intervalMs: 10000, runOnStart: false });
    expect(require('../../src/jobs/index').jobs.map((j) => j.name)).toContain('quotation-auto-publish');
    const saved = process.env.QUOTATION_AUTO_PUBLISH;
    delete process.env.QUOTATION_AUTO_PUBLISH;
    try { expect(await job.run()).toMatchObject({ active: false, code: 'switch_off' }); } finally { if (saved !== undefined) process.env.QUOTATION_AUTO_PUBLISH = saved; }
  });
  test('the sources never create an invoice or payment, charge anyone, or write to Bitrix', () => {
    const code = ['src/modules/quotations/quotation-auto-publish.service.js', 'src/modules/quotations/quotation-auto-publish.config.js', 'src/modules/quotations/quotation-deal-check.js', 'src/jobs/quotation-auto-publish.job.js']
      .map((rel) => read(rel).split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n')).join('\n');
    for (const forbidden of [/ensureInvoice/, /invoice\.create/, /createPaymentOrder/, /payment\.create/, /razorpay/i, /createDeal/, /updateDeal/, /crm\.deal\.(add|update)/, /dotenv/, /writeFile|appendFile|require\('fs'\)/]) expect(code).not.toMatch(forbidden);
    expect(code).toMatch(/getDeal/); // the one Bitrix call, a read
  });
});

describe('Private Charter identity before publication', () => {
  const deps = () => ({ prisma: rig.prisma, api, storage: rig.storage, now: () => new Date(rig.world.clock), env: ENV, log: rig.log });
  const WRONG = [
    ['another patient', () => setDeal({ [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }), 'deal_identity_mismatch'],
    ['another phone', () => setDeal({ [ACTUAL_FIELD.CONTACT_NUMBER]: '+971509999999' }), 'deal_identity_mismatch'],
    ['an unreadable Deal', () => api.getDeal.mockResolvedValue({ status: 'uncertain', reason: 'timeout' }), 'bitrix_unavailable'],
  ];
  const unpublished = (id) => {
    expect(row(id).publishedAt).toBeNull();
    expect(row(id).status).not.toBe('published');
    expect(rig.world.notifications).toEqual([]);
    expect(rig.world.deliveries).toEqual([]);
  };

  test.each(WRONG)('automatic, %s: nothing is confirmed, published or notified', async (_name, arrange, reason) => {
    const q = await seed();
    arrange();
    const result = await sweep();
    expect(JSON.stringify(result.results)).toContain(reason);
    expect(row(q.id).status).toBe('draft');
    unpublished(q.id);
  });

  test.each(WRONG)('by a person, %s: refused, still confirmed, nobody notified', async (_name, arrange, reason) => {
    const q = await seed({ scannedAt: ago(5) });
    const confirmed = await quotations.confirmQuotation({ quotationId: q.id, revision: q.revision, adminId: 7, adminRole: 'admin' }, deps());
    arrange();
    await expect(quotations.publishQuotation({ quotationId: q.id, revision: confirmed.quotation.revision, adminId: 7, adminRole: 'admin' }, deps())).rejects.toMatchObject({ publicCode: reason });
    expect(row(q.id).status).toBe('confirmed');
    unpublished(q.id);
  });
});

// What production Private Charter also needs: the webhook and the one portal that may be contacted (invented names).
const PORTAL = { BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/not-a-real-token/', BITRIX_ALLOWED_PORTAL_HOST: 'portal.invalid' };

describe('Private Charter in production: its own opt-in, fail closed', () => {
  const FLAG = 'BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED';
  const PRODUCTION = {
    ...ENV, ...PORTAL, NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_production', [FLAG]: 'true',
    BITRIX_PRODUCTION_DATABASE_NAME: 'humancare_production', BITRIX_PRODUCTION_DATABASE_HOST: 'db.invalid',
    BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: '2029-12-01T00:00:00Z',
  };
  const COMMERCIAL = { BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true' };
  const PC = 'privatecharter';
  const BOTH_COMMERCIAL = ['commercialair_stretcher', 'commercialair_wheelchair'];
  const settingsFor = (patch = {}) => config.readSettings({ ...PRODUCTION, ...patch });
  const run = (patch = {}) => sweep({ env: { ...PRODUCTION, ...patch } });
  beforeEach(() => {
    databaseName = 'humancare_production';
    rig.world.request = { ...rig.world.request, patientName: 'Asha Rao' }; // an ordinary name: no marker
  });

  test('every gate passing publishes, with no E2E-TEST name', async () => {
    const q = await seed();
    expect(settingsFor().settings).toMatchObject({ serviceKeys: [PC], developmentOnly: false, adminId: 2, settleSeconds: 120 });
    expect(outcomes(await run())).toEqual(['published']);
    expect(row(q.id).status).toBe('published');
    expect(rig.world.request.patientName).toBe('Asha Rao');
  });

  test.each([[undefined], [''], ['false'], ['TRUE'], ['1'], [' true']])('switch %j: off, nothing is touched', async (value) => {
    expect(settingsFor({ [FLAG]: value }).problem).toBe('refused_in_production');
    expect(settingsFor({ [FLAG]: value, ...COMMERCIAL }).settings.serviceKeys).toEqual(BOTH_COMMERCIAL);
    const q = await seed();
    expect(await run({ [FLAG]: value })).toMatchObject({ active: false });
    expect(row(q.id).status).toBe('draft');
    expect(api.getDeal).not.toHaveBeenCalled();
  });

  test.each([
    [{ QUOTATION_AUTO_PUBLISH: 'false' }, 'switch_off'],
    [{ BITRIX_PRODUCTION_DATA_ENABLED: 'false' }, 'refused_in_production'],
    [{ BITRIX_PRODUCTION_DATA_ENABLED: undefined }, 'refused_in_production'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev' }, 'refused_in_production'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_worldwide_dev' }, 'refused_in_production'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_test' }, 'refused_in_production'],
    [{ DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_staging' }, 'private_charter_database_not_production'],
    [{ DATABASE_URL: 'mysql://u:p@db.invalid:3306/Humancare_Stage' }, 'private_charter_database_not_production'],
    [{ DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_qa' }, 'private_charter_database_not_production'],
    [{ DATABASE_URL: undefined }, 'private_charter_database_not_production'],
    [{ DATABASE_URL: 'not a url' }, 'private_charter_database_not_production'],
    [{ DATABASE_URL: 'mysql://u:p@db.invalid:3306/' }, 'private_charter_database_not_production'],
    [{ DATABASE_URL: 'postgres://u:p@db.invalid:5432/humancare_production' }, 'private_charter_database_not_production'],
    [{ BITRIX_SYNC_ENABLED: 'false' }, 'quotation_sync_inactive'],
    [{ BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'false' }, 'quotation_sync_inactive'],
    [{ PRIVATE_CHARTER_REVIEW_WORKFLOW: 'false' }, 'quotation_sync_inactive'],
    [{ BITRIX_QUOTATION_SYNC_ENABLED: 'false' }, 'quotation_sync_inactive'],
    [{ BITRIX_DEAL_PROFILE: 'test' }, 'profile_not_actual'],
    [{ BITRIX_DEAL_PROFILE: undefined }, 'profile_not_actual'],
    [{ QUOTATION_AUTO_PUBLISH_ADMIN_ID: undefined }, 'admin_id_missing_or_invalid'],
    [{ QUOTATION_AUTO_PUBLISH_ADMIN_ID: '-2' }, 'admin_id_missing_or_invalid'],
    [{ BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: undefined }, 'private_charter_cutoff_missing_or_invalid'],
    [{ BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: '' }, 'private_charter_cutoff_missing_or_invalid'],
    [{ BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: '2029-12-01' }, 'private_charter_cutoff_missing_or_invalid'],
    [{ BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: '2029-12-01T00:00:00' }, 'private_charter_cutoff_missing_or_invalid'],
    [{ BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: '2029-12-01T00:00:00+05:30' }, 'private_charter_cutoff_missing_or_invalid'],
    [{ BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: ' 2029-12-01T00:00:00Z' }, 'private_charter_cutoff_missing_or_invalid'],
    [{ BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: '2029-02-30T00:00:00Z' }, 'private_charter_cutoff_missing_or_invalid'],
    [{ BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: '2029-13-01T00:00:00Z' }, 'private_charter_cutoff_missing_or_invalid'],
    [{ BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: '2029-12-01T24:00:00Z' }, 'private_charter_cutoff_missing_or_invalid'],
    [{ QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS: '119' }, 'settle_invalid'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: undefined }, 'private_charter_portal_allowlist_required'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: '' }, 'private_charter_portal_allowlist_required'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: '   ' }, 'private_charter_portal_allowlist_required'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: 'https://portal.invalid' }, 'private_charter_allowlist_invalid'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: 'portal.invalid/rest' }, 'private_charter_allowlist_invalid'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: '*.invalid' }, 'private_charter_allowlist_invalid'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: 'portal.invalid,other.invalid' }, 'private_charter_allowlist_invalid'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: 'other.invalid' }, 'private_charter_host_not_allowed'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: 'sub.portal.invalid' }, 'private_charter_host_not_allowed'],
    [{ BITRIX24_WEBHOOK_URL: 'https://other.invalid/rest/1/x/' }, 'private_charter_host_not_allowed'],
    [{ BITRIX24_WEBHOOK_URL: undefined }, 'private_charter_webhook_host_invalid'],
    [{ BITRIX24_WEBHOOK_URL: 'not a url' }, 'private_charter_webhook_host_invalid'],
  ])('%j is refused (%s) before the database or Bitrix is touched', async (patch, code) => {
    const untouchable = new Proxy({}, { get() { throw new Error('the database must not be touched'); } });
    expect(await auto.sweepQuotationAutoPublish({ prisma: untouchable, api, env: { ...PRODUCTION, ...patch }, log: rig.log })).toMatchObject({ active: false, code });
    expect(api.getDeal).not.toHaveBeenCalled();
  });

  test('the database server must be on the configured production database', async () => {
    const q = await seed();
    for (const db of ['humancare_dev', 'humancare_staging', 'another_database', null]) {
      databaseName = db;
      expect(await run()).toMatchObject({ active: false, code: 'private_charter_database_not_production' });
    }
    rig.prisma.$queryRaw.mockRejectedValueOnce(new Error('gone'));
    expect(await run()).toMatchObject({ active: false, code: 'private_charter_database_not_production' });
    expect(row(q.id).status).toBe('draft');
    expect(api.getDeal).not.toHaveBeenCalled();
  });

  test('independent of Commercial: either, both or neither', () => {
    expect(settingsFor().settings.serviceKeys).toEqual([PC]);
    expect(settingsFor(COMMERCIAL).settings.serviceKeys).toEqual([PC, ...BOTH_COMMERCIAL]);
    // a Private Charter problem never removes Commercial
    for (const patch of [{ [FLAG]: 'false' }, { BITRIX_QUOTATION_SYNC_ENABLED: 'false' }, { DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_staging' }]) {
      expect(settingsFor({ ...COMMERCIAL, ...patch }).settings.serviceKeys).toEqual(BOTH_COMMERCIAL);
    }
    expect(settingsFor({ [FLAG]: 'false' }).problem).toBe('refused_in_production');
  });

  test('a portal allowlist problem removes only Private Charter; the host is compared without regard to letter case', () => {
    expect(settingsFor({ ...COMMERCIAL, BITRIX_ALLOWED_PORTAL_HOST: undefined }).settings.serviceKeys).toEqual(BOTH_COMMERCIAL);
    expect(settingsFor({ BITRIX_ALLOWED_PORTAL_HOST: 'PORTAL.invalid' }).settings.serviceKeys).toEqual([PC]);
  });

  test('outside production no portal allowlist is needed, as before', () => {
    expect(config.readSettings({ ...ENV, BITRIX_ALLOWED_PORTAL_HOST: undefined, BITRIX24_WEBHOOK_URL: undefined }).settings.serviceKeys).toEqual([PC]);
  });

  test('outside production the new switch changes nothing', () => {
    for (const value of [undefined, 'false', 'true']) {
      expect(config.readSettings({ ...ENV, [FLAG]: value }).settings).toMatchObject({ serviceKeys: [PC], developmentOnly: true });
      expect(config.readSettings({ ...ENV, [FLAG]: value, NODE_ENV: 'staging', DATABASE_URL: PRODUCTION.DATABASE_URL }).problem).toBe('database_host_not_local');
    }
  });

  test.each([
    ['the Deal is in Category 38', () => setDeal({ CATEGORY_ID: '38' }), 'deal_mismatch'],
    ['the Deal is another patient\'s', () => setDeal({ [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }), 'deal_identity_mismatch'],
    ['the stored link is of the test pipeline', () => { rig.world.link = { ...rig.world.link, profile: 'test' }; }, 'deal_profile_mismatch'],
    ['the designated Admin is a superadmin', () => { rig.world.admins.find((a) => a.id === 2).role = 'superadmin'; }, null],
  ])('%s: not published', async (_name, arrange, outcome) => {
    const q = await seed();
    arrange();
    const result = await run();
    expect(outcomes(result)).toEqual(outcome ? [outcome] : []);
    expect(row(q.id).status).toBe('draft');
    expect(rig.world.notifications).toEqual([]);
  });

  test('publication creates no invoice or payment, starts no Razorpay charge and decides nothing for the patient', async () => {
    const razorpay = require('../../src/modules/payments/razorpay.api');
    const calls = Object.keys(razorpay).filter((k) => typeof razorpay[k] === 'function' && !/^[A-Z]/.test(k)).map((k) => jest.spyOn(razorpay, k));
    const orders = require('../../src/modules/payments/payment-orders.service');
    calls.push(...Object.keys(orders).filter((k) => typeof orders[k] === 'function' && !/^[A-Z]/.test(k)).map((k) => jest.spyOn(orders, k)));
    const fetch = jest.spyOn(global, 'fetch');
    const paymentCreate = jest.fn();
    rig.prisma.payment = { ...rig.prisma.payment, create: paymentCreate };
    const q = await seed();
    expect(outcomes(await run({ PAYMENTS_ENABLED: 'true' }))).toEqual(['published']);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of [...calls, fetch, paymentCreate]) expect(call).not.toHaveBeenCalled();
    expect(rig.world.invoices).toEqual([]);
    expect(row(q.id)).toMatchObject({ status: 'published' });
    expect(row(q.id).decidedAt ?? null).toBeNull();
    jest.restoreAllMocks();
  });
});

describe('Private Charter in production: the database identity is stated independently of DATABASE_URL', () => {
  const NAME = 'BITRIX_PRODUCTION_DATABASE_NAME';
  const PRODUCTION = {
    ...ENV, ...PORTAL, NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_production',
    BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED: 'true', BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: '2029-12-01T00:00:00Z', [NAME]: 'humancare_production',
    BITRIX_PRODUCTION_DATABASE_HOST: 'db.invalid',
  };
  const COMMERCIAL = { BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true' };
  const BOTH = ['commercialair_stretcher', 'commercialair_wheelchair'];
  const BAD_NAME = 'private_charter_database_name_missing_or_invalid';
  const NOT_PRODUCTION = 'private_charter_database_not_production';
  const url = (name) => `mysql://u:p@db.invalid:3306/${name}`;
  const untouchable = new Proxy({}, { get() { throw new Error('the database must not be touched'); } });
  // Refused from the configuration alone; with Commercial on, only Private Charter is removed.
  const refused = async (patch, code) => {
    const env = { ...PRODUCTION, ...patch };
    expect(config.readSettings(env)).toEqual({ problem: code });
    expect(config.readSettings({ ...env, ...COMMERCIAL }).settings.serviceKeys).toEqual(BOTH);
    expect(await auto.sweepQuotationAutoPublish({ prisma: untouchable, api, env, log: rig.log })).toMatchObject({ active: false, code });
    expect(api.getDeal).not.toHaveBeenCalled();
  };
  beforeEach(() => {
    databaseName = 'humancare_production';
    rig.world.request = { ...rig.world.request, patientName: 'Asha Rao' };
  });

  test.each([['humancare_production'], ['HumanCare-Production'], ['hcww_live'], ['humancare_democratic']])('%s configured, in DATABASE_URL and on the server: published', async (name) => {
    databaseName = name;
    const q = await seed();
    expect(outcomes(await sweep({ env: { ...PRODUCTION, [NAME]: name, DATABASE_URL: url(name) } }))).toEqual(['published']);
    expect(row(q.id).status).toBe('published');
    expect(rig.world.notifications).toHaveLength(1);
  });

  test('a missing name is refused: there is no default and nothing is taken from DATABASE_URL', async () => {
    await refused({ [NAME]: undefined }, BAD_NAME);
  });

  test.each([
    [''], ['   '], [' humancare_production'], ['humancare_production '], ['humancare_production\n'], ['"humancare_production"'], ['humancare production'],
    ['humancare_production;'], ['humancare.production'], ['db/humancare_production'], ['humancare%5Fproduction'], ['*'], ['_production'], ['1production'],
    [`h${'a'.repeat(64)}`],
  ])('the configured name %j is refused', async (name) => {
    await refused({ [NAME]: name }, BAD_NAME);
  });

  test.each([
    ['humancare_uat'], ['HumanCare_UAT'], ['humancare_preprod'], ['humancare-pre-prod'], ['humancare_pre_production'], ['humancare_preproduction'],
    ['humancare_staging'], ['humancare_test'], ['humancare_dev'], ['humancare_worldwide_dev'], ['humancare_sandbox'], ['humancare_demo'], ['demo2_humancare'],
  ])('%s is refused, whether only DATABASE_URL names it or the configuration does too', async (name) => {
    const env = { ...PRODUCTION, DATABASE_URL: url(name) };
    expect(config.readSettings(env).settings).toBeUndefined();
    expect(config.readSettings({ ...env, [NAME]: name }).settings).toBeUndefined();
    databaseName = name;
    const q = await seed();
    for (const patch of [{}, { [NAME]: name }]) expect(await sweep({ env: { ...env, ...patch } })).toMatchObject({ active: false });
    expect(row(q.id).status).toBe('draft');
    expect(api.getDeal).not.toHaveBeenCalled();
  });

  test.each([
    ['another production-looking database', url('another_production')],
    ['other letter case', url('HumanCare_Production')],
    ['a longer name', url('humancare_production_copy')],
    ['a shorter name', url('humancare')],
    ['a trailing slash', url('humancare_production/')],
    ['an extra path segment', url('humancare_production/other')],
    ['a broken percent escape', url('humancare%E0production')],
    ['no database', url('')],
    ['another protocol', 'postgres://u:p@db.invalid:5432/humancare_production'],
    ['not a URL', 'humancare_production'],
    ['missing', undefined],
  ])('DATABASE_URL with %s is refused', async (_name, databaseUrl) => {
    await refused({ DATABASE_URL: databaseUrl }, NOT_PRODUCTION);
  });

  test.each([
    ['another database', 'another_production'], ['the name in other letter case', 'HUMANCARE_PRODUCTION'], ['the name with a space', 'humancare_production '],
    ['null', null], ['an empty name', ''], ['a non-text value', 1],
  ])('SELECT DATABASE() giving %s: nothing is published', async (_name, answer) => {
    const q = await seed();
    databaseName = answer;
    expect(await sweep({ env: PRODUCTION })).toMatchObject({ active: false, code: NOT_PRODUCTION });
    expect(row(q.id).status).toBe('draft');
    expect(api.getDeal).not.toHaveBeenCalled();
  });

  test.each([
    ['fails', () => rig.prisma.$queryRaw.mockRejectedValueOnce(new Error('gone'))],
    ['returns no row', () => rig.prisma.$queryRaw.mockResolvedValueOnce([])],
    ['returns nothing', () => rig.prisma.$queryRaw.mockResolvedValueOnce(undefined)],
  ])('SELECT DATABASE() %s: nothing is published', async (_name, arrange) => {
    const q = await seed();
    arrange();
    expect(await sweep({ env: PRODUCTION })).toMatchObject({ active: false, code: NOT_PRODUCTION });
    expect(row(q.id).status).toBe('draft');
    expect(api.getDeal).not.toHaveBeenCalled();
  });

  test.each([[undefined], [''], ['humancare_uat'], ['another_production']])('outside production the name %j changes nothing', async (name) => {
    expect(config.readSettings({ ...ENV, [NAME]: name }).settings).toMatchObject({ serviceKeys: ['privatecharter'], developmentOnly: true });
    databaseName = 'humancare_dev';
    await seed();
    expect(outcomes(await sweep({ env: { ...ENV, [NAME]: name } }))).toEqual(['published']);
  });

  test('Commercial settings do not depend on the name', () => {
    const commercialOnly = { ...PRODUCTION, ...COMMERCIAL, BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED: 'false' };
    for (const name of [undefined, '', 'another_production', 'humancare_production']) {
      expect(config.readSettings({ ...commercialOnly, [NAME]: name }).settings).toMatchObject({ serviceKeys: BOTH, developmentOnly: false });
    }
  });
});

describe('Private Charter in production: the database host is stated independently of DATABASE_URL', () => {
  const HOST = 'BITRIX_PRODUCTION_DATABASE_HOST';
  // A reserved fake host with the shape of a managed database's: instance, account, region, domain.
  const RDS = 'production-db.account-one.region-one.example.invalid';
  const url = (host, query = '') => `mysql://u:p@${host}:3306/humancare_production${query}`;
  const PRODUCTION = {
    ...ENV, ...PORTAL, NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: url(RDS), [HOST]: RDS,
    BITRIX_PRODUCTION_DATABASE_NAME: 'humancare_production', BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED: 'true',
    BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM: '2029-12-01T00:00:00Z',
  };
  const COMMERCIAL = { BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true' };
  const BOTH = ['commercialair_stretcher', 'commercialair_wheelchair'];
  const BAD_HOST = 'private_charter_database_host_missing_or_invalid';
  const MISMATCH = 'private_charter_database_host_mismatch';
  const SERVER = 'private_charter_database_not_production';
  const untouchable = new Proxy({}, { get() { throw new Error('the database must not be touched'); } });
  const logged = () => rig.log.error.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('Private Charter automatic publication refused'));
  const line = (code) => `[quotation-auto-publish] Private Charter automatic publication refused: ${code}`;
  const refused = async (patch, code) => {
    const env = { ...PRODUCTION, ...patch };
    expect(config.readSettings(env)).toEqual({ problem: code });
    expect(config.readSettings({ ...env, ...COMMERCIAL }).settings.serviceKeys).toEqual(BOTH);
    expect(await auto.sweepQuotationAutoPublish({ prisma: untouchable, api, env, log: rig.log })).toMatchObject({ active: false, code });
    expect(logged()).toEqual([line(code)]); // the code alone: no host, URL or credential
    expect(api.getDeal).not.toHaveBeenCalled();
  };
  beforeEach(() => {
    databaseName = 'humancare_production';
    rig.world.request = { ...rig.world.request, patientName: 'Asha Rao' };
  });

  test.each([
    ['the expected endpoint in both', RDS, RDS],
    ['other letter case in the setting', RDS.toUpperCase(), RDS],
    ['other letter case in DATABASE_URL', RDS, 'Production-DB.ACCOUNT-ONE.region-one.Example.INVALID'],
  ])('%s: published, and nothing is logged as refused', async (_name, expected, actual) => {
    const q = await seed();
    expect(outcomes(await sweep({ env: { ...PRODUCTION, [HOST]: expected, DATABASE_URL: url(actual) } }))).toEqual(['published']);
    expect(row(q.id).status).toBe('published');
    expect(logged()).toEqual([]);
  });

  test.each([
    ['missing', undefined], ['empty', ''], ['blank', '   '], ['with a leading space', ` ${RDS}`], ['with a trailing space', `${RDS} `], ['with a newline', `${RDS}\n`],
    ['with a space inside', 'humancare production.example.com'], ['a mysql URL', url(RDS)], ['with a scheme only', `mysql://${RDS}`], ['an https URL', `https://${RDS}`],
    ['with a path', `${RDS}/humancare_production`], ['with a trailing slash', `${RDS}/`], ['with credentials', `user:pass@${RDS}`], ['with a user', `user@${RDS}`],
    ['with a port', `${RDS}:3306`], ['with a query', `${RDS}?ssl=true`], ['an IPv4 address', '10.0.0.5'], ['a hexadecimal address', '0x7f.0x0.0x0.0x1'],
    ['an IPv6 address', '::1'], ['a bracketed IPv6 address', '[2001:db8::1]'], ['a single label', 'localhost'], ['with a trailing dot', `${RDS}.`],
    ['with an empty label', 'production-db..example.invalid'], ['with a leading dot', `.${RDS}`], ['with an underscore', 'production_db.example.invalid'],
    ['with a leading hyphen', '-production-db.example.invalid'], ['with a trailing hyphen', 'production-db-.example.invalid'], ['a wildcard', '*.example.invalid'],
    ['percent encoded', 'humancare%2Dproduction.example.com'], ['not ASCII', 'humancare-productio\u0144.example.com'], ['a list', `${RDS},other.example.com`],
    ['with a label too long', `${'a'.repeat(64)}.example.com`], ['too long', `${'a.'.repeat(127)}com`],
  ])('an expected host that is %s is refused', async (_name, host) => {
    await refused({ [HOST]: host }, BAD_HOST);
  });

  test.each([
    ['another RDS instance', 'uat-db.account-one.region-one.example.invalid'],
    ['another account suffix', 'production-db.account-two.region-one.example.invalid'],
    ['another region', 'production-db.account-one.region-two.example.invalid'],
    ['a read replica', 'production-db-replica.account-one.region-one.example.invalid'],
    ['one character missing', 'production-d.account-one.region-one.example.invalid'],
    ['a subdomain of the expected host', `replica.${RDS}`],
    ['the expected host as a prefix', `${RDS}.attacker.example`],
    ['only the suffix', 'account-one.region-one.example.invalid'],
    ['a trailing dot', `${RDS}.`],
    ['localhost', 'localhost'],
    ['an IP address', '10.0.0.5'],
  ])('DATABASE_URL on %s is refused', async (_name, actual) => {
    await refused({ DATABASE_URL: url(actual) }, MISMATCH);
  });

  test('the host is taken from DATABASE_URL\'s host alone, and a socket parameter, which would replace it, is refused', async () => {
    await refused({ DATABASE_URL: `mysql://${RDS}:p@other.example.com:3306/humancare_production` }, MISMATCH);
    rig.log.error.mockClear();
    const env = { ...PRODUCTION, DATABASE_URL: url(RDS, '?socket=/tmp/mysql.sock') };
    expect(config.readSettings(env)).toEqual({ problem: MISMATCH });
    expect(config.readSettings({ ...PRODUCTION, DATABASE_URL: url(RDS, '?connection_limit=20&sslaccept=strict') }).settings.serviceKeys).toEqual(['privatecharter']);
  });

  test('a matching host does not make up for a wrong database name on the server', async () => {
    const q = await seed();
    databaseName = 'humancare_uat';
    expect(await sweep({ env: PRODUCTION })).toMatchObject({ active: false, code: SERVER });
    expect(logged()).toEqual([line(SERVER)]);
    expect(row(q.id).status).toBe('draft');
  });

  test.each([
    ['a wrong host', { [HOST]: 'other.example.com' }, MISMATCH, 'humancare_production'],
    ['a wrong database on the server', {}, SERVER, 'another_database'],
  ])('with Commercial on, %s still leaves Private Charter out visibly', async (_name, patch, code, onServer) => {
    const q = await seed();
    databaseName = onServer;
    const result = await sweep({ env: { ...PRODUCTION, ...COMMERCIAL, ...patch } });
    expect(result).toMatchObject({ active: true, checked: 0 });
    expect(logged()).toEqual([line(code)]);
    expect(row(q.id).status).toBe('draft');
  });

  test('a refusal that stays is logged once and then hourly; a new reason, or a return after success, is logged at once', async () => {
    const wrong = { env: { ...PRODUCTION, [HOST]: 'other.example.com' } };
    for (let i = 0; i < 3; i += 1) await sweep(wrong);
    expect(logged()).toHaveLength(1);
    rig.world.clock += 60 * 60 * 1000;
    await sweep(wrong);
    expect(logged()).toHaveLength(2);
    await sweep({ env: { ...PRODUCTION, [HOST]: undefined } });
    await sweep({ env: PRODUCTION });
    await sweep({ env: { ...PRODUCTION, [HOST]: undefined } });
    expect(logged()).toEqual([MISMATCH, MISMATCH, BAD_HOST, BAD_HOST].map(line));
  });

  test('a shared setting that stops the whole sweep is reported for Private Charter too', async () => {
    await sweep({ env: { ...PRODUCTION, QUOTATION_AUTO_PUBLISH_ADMIN_ID: undefined } });
    expect(logged()).toEqual([line('admin_id_missing_or_invalid')]);
  });

  test('nothing is logged while Private Charter publication is not asked for, and Commercial does not depend on the host', async () => {
    for (const patch of [{ BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED: 'false' }, { QUOTATION_AUTO_PUBLISH: 'false' }]) {
      for (const host of [undefined, 'other.example.com', RDS]) {
        const env = { ...PRODUCTION, ...patch, [HOST]: host };
        await sweep({ env });
        await sweep({ env: { ...env, ...COMMERCIAL } });
      }
    }
    expect(logged()).toEqual([]);
    const commercialOnly = { ...PRODUCTION, ...COMMERCIAL, BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED: 'false', [HOST]: undefined };
    expect(config.readSettings(commercialOnly).settings).toMatchObject({ serviceKeys: BOTH, developmentOnly: false });
  });

  test.each([[undefined], [''], ['not a host'], [RDS]])('outside production the host setting %j changes and logs nothing', async (host) => {
    databaseName = 'humancare_dev';
    await seed();
    expect(outcomes(await sweep({ env: { ...ENV, [HOST]: host, BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED: 'true' } }))).toEqual(['published']);
    expect(logged()).toEqual([]);
  });

  test('the gate reads the datasource the application connects with', () => {
    const client = read('src/db/prisma.js');
    expect(client.match(/new PrismaClient\(/g)).toHaveLength(1);
    expect(client).not.toMatch(/datasources|datasourceUrl|adapter/);
    const datasource = read('prisma/schema.prisma').match(/datasource db \{[^}]*\}/)[0];
    expect(datasource).toMatch(/url\s*=\s*env\("DATABASE_URL"\)/);
    expect(datasource).not.toMatch(/directUrl/);
    // the scheduled job passes no client or environment of its own: the sweep uses that client and process.env
    expect(read('src/jobs/quotation-auto-publish.job.js')).toContain('run: () => sweepQuotationAutoPublish(),');
  });
});

describe('Private Charter cutoff is its own in production', () => {
  const PRODUCTION = {
    ...ENV, ...PORTAL, NODE_ENV: 'production', BITRIX_PRODUCTION_DATA_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_production',
    BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED: 'true', BITRIX_PRODUCTION_DATABASE_NAME: 'humancare_production',
    BITRIX_PRODUCTION_DATABASE_HOST: 'db.invalid',
  };
  const OWN = 'BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM';
  const COMMERCIAL = { BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'true' };
  const BOTH = ['commercialair_stretcher', 'commercialair_wheelchair'];
  const read = (patch) => config.readSettings({ ...PRODUCTION, ...patch });
  beforeEach(() => { databaseName = 'humancare_production'; });

  test('no fallback: without its own cutoff Private Charter is off, whatever the shared one says', () => {
    expect(read({}).problem).toBe('private_charter_cutoff_missing_or_invalid');
    expect(read(COMMERCIAL).settings.serviceKeys).toEqual(BOTH);
  });

  test('it needs no shared cutoff, and a missing shared cutoff still keeps Commercial off', () => {
    const patch = { [OWN]: '2029-12-01T00:00:00.5Z', QUOTATION_AUTO_PUBLISH_FROM: undefined };
    expect(read(patch).settings).toMatchObject({ serviceKeys: ['privatecharter'], from: null });
    expect(read({ ...patch, ...COMMERCIAL }).settings.serviceKeys).toEqual(['privatecharter']);
    expect(read({ ...COMMERCIAL, QUOTATION_AUTO_PUBLISH_FROM: undefined }).problem).toBe('cutoff_missing_or_invalid');
  });

  test('two independent dates; Commercial keeps the shared one whether Private Charter is on or off', () => {
    const on = read({ ...COMMERCIAL, [OWN]: '2029-12-20T00:00:00Z' }).settings;
    const off = read({ ...COMMERCIAL, BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED: 'false', [OWN]: '2000-01-01T00:00:00Z' }).settings;
    for (const settings of [on, off]) {
      for (const key of BOTH) expect(config.cutoffFor(settings, key).toISOString()).toBe('2029-12-01T00:00:00.000Z');
    }
    expect(config.cutoffFor(on, 'privatecharter').toISOString()).toBe('2029-12-20T00:00:00.000Z');
    expect(off.serviceKeys).toEqual(BOTH);
  });

  test('a draft older than the Private Charter cutoff is left alone, even though the shared cutoff would take it', async () => {
    const q = await seed({ createdAt: new Date('2029-12-15T00:00:00Z') });
    const env = { ...PRODUCTION, [OWN]: '2029-12-20T00:00:00Z' };
    expect((await sweep({ env })).checked).toBe(0);
    expect((await auto.processOne(ctx({ env }), config.readSettings(env).settings, q.id)).outcome).toBe('before_cutoff');
    expect(row(q.id).status).toBe('draft');
    expect(outcomes(await sweep({ env: { ...PRODUCTION, [OWN]: '2029-12-10T00:00:00Z' } }))).toEqual(['published']);
  });

  test('outside production the new variable is ignored: Private Charter uses the shared cutoff, as before', () => {
    const settings = config.readSettings({ ...ENV, [OWN]: 'nonsense' }).settings;
    expect(config.cutoffFor(settings, 'privatecharter').toISOString()).toBe('2029-12-01T00:00:00.000Z');
    expect(config.readSettings({ ...ENV, QUOTATION_AUTO_PUBLISH_FROM: undefined, [OWN]: '2029-12-01T00:00:00Z' }).problem).toBe('cutoff_missing_or_invalid');
  });
});

describe('Private Charter: the live PDF content is verified before automatic publication', () => {
  const blockedRows = () => audits().filter((a) => a.action === 'quotation.auto_publish_blocked').map((a) => a.reasonCode);
  const alerts = () => rig.log.error.mock.calls.filter(([line]) => String(line).includes('needs manual review'));
  const unpublished = (q) => {
    expect(row(q.id).publishedAt).toBeNull();
    expect(rig.world.notifications).toEqual([]);
    expect(rig.world.invoices).toEqual([]);
  };

  test('unchanged content is published, after being downloaded for both checks', async () => {
    const q = await seed();
    expect(outcomes(await sweep())).toEqual(['published']);
    expect(api.downloadBitrixFile).toHaveBeenCalledTimes(2);
    expect(row(q.id).status).toBe('published');
  });

  test('same file id, other bytes: held for manual review, recorded and alerted once, never downloaded again at this revision', async () => {
    const q = await seed();
    liveSha = 'f'.repeat(64);
    expect(outcomes(await sweep())).toEqual(['bitrix_file_changed']);
    expect(row(q.id).status).toBe('draft');
    expect((await sweep()).checked).toBe(0);
    expect(blockedRows()).toEqual(['bitrix_file_changed']);
    expect(alerts()).toHaveLength(1);
    expect(api.downloadBitrixFile).toHaveBeenCalledTimes(1);
    unpublished(q);
    // a synchronization of the live file was queued (private-charter-pdf-revision.test.js runs it); here it is finished and the version given a new revision
    expect(rig.world.events.map((e) => e.payload.verifyContent)).toEqual([true]);
    rig.world.events[0].status = 'completed';
    // a new revision is looked at afresh
    liveSha = null;
    row(q.id).revision += 1;
    expect(outcomes(await sweep())).toEqual(['published']);
  });

  test.each([
    ['the download fails', () => api.downloadBitrixFile.mockRejectedValue(Object.assign(new Error('x'), { outcome: 'definitive', code: 'http_error' }))],
    ['the download times out', () => api.downloadBitrixFile.mockRejectedValue(Object.assign(new Error('x'), { outcome: 'ambiguous', code: 'timeout' }))],
    ['the file field cannot be read', () => api.getDealFileField.mockResolvedValue({ status: 'uncertain' })],
  ])('%s: nothing is published; recorded once, and retried until it can be verified', async (_name, arrange) => {
    const q = await seed();
    const working = { download: api.downloadBitrixFile.getMockImplementation(), field: api.getDealFileField.getMockImplementation() };
    arrange();
    for (let i = 0; i < 3; i += 1) expect(outcomes(await sweep())).toEqual(['bitrix_file_unverified']);
    expect(blockedRows()).toEqual(['bitrix_file_unverified']);
    expect(alerts()).toHaveLength(1);
    expect(row(q.id).status).toBe('draft');
    unpublished(q);
    api.downloadBitrixFile.mockImplementation(working.download);
    api.getDealFileField.mockImplementation(working.field);
    expect(outcomes(await sweep())).toEqual(['published']);
  });

  test('content changing between confirmation and publication: confirmed only, then held', async () => {
    const q = await seed();
    const good = api.downloadBitrixFile.getMockImplementation();
    api.downloadBitrixFile.mockImplementationOnce(good).mockResolvedValue({ sha256: 'f'.repeat(64) });
    expect(outcomes(await sweep())).toEqual(['refused:bitrix_file_changed:confirmed']);
    expect((await sweep()).checked).toBe(0);
    expect(row(q.id).status).toBe('confirmed');
    unpublished(q);
  });

  test('the Deal changing while the file is downloaded is seen by the read that follows', async () => {
    const q = await seed();
    const good = api.downloadBitrixFile.getMockImplementation();
    api.downloadBitrixFile.mockImplementationOnce(async (f) => { const answer = await good(f); setDeal({ OPPORTUNITY: '1200' }); return answer; });
    expect(outcomes(await sweep())).toEqual(['bitrix_content_differs']);
    unpublished(q);
  });

  test('a signed Run binding the Deal does not carry is refused before any file is read', async () => {
    const q = await seed();
    rig.world.runEvents = [{ id: 1, detail: { v: 1, runId: 'RUN-20301201-001', sig: 'a'.repeat(64) } }];
    expect(outcomes(await sweep())).toEqual(['deal_identity_mismatch']);
    expect(api.downloadBitrixFile).not.toHaveBeenCalled();
    unpublished(q);
  });

  test.each([['lost_review', 'case_under_review'], ['won_review', 'case_under_review'], ['refund_review', 'case_under_review'], ['error', 'deal_link_unresolved']])('a Deal link in %s holds the quotation', async (syncStatus, code) => {
    const q = await seed();
    rig.world.link = { ...rig.world.link, syncStatus };
    expect(outcomes(await sweep())).toEqual([code]);
    expect(row(q.id).status).toBe('draft');
    expect(api.downloadBitrixFile).not.toHaveBeenCalled();
    unpublished(q);
    // a refund review never ends, so it also gives up its place; the others are retried
    expect((await sweep()).checked).toBe(syncStatus === 'refund_review' ? 0 : 1);
  });

  test('a review opening just before the publication is caught under the Case lock', async () => {
    const q = await seed();
    const base = rig.prisma.$queryRaw.getMockImplementation();
    let locked = 0;
    rig.prisma.$queryRaw.mockImplementation(async (strings, ...values) => {
      if (!String(strings[0]).includes('sync_status')) return base(strings, ...values);
      locked += 1;
      return [{ syncStatus: locked > 1 ? 'lost_review' : 'synced' }];
    });
    expect(outcomes(await sweep())).toEqual(['refused:case_under_review:confirmed']);
    unpublished(q);
  });
});

describe('Private Charter: blocked versions do not starve newer ones', () => {
  // `count` older Cases, each with its own clean, settled draft and Deal, followed by the one real Case of the rig (the newest candidate).
  async function backlog(count) {
    const extra = Array.from({ length: count }, (_x, i) => 4001 + i);
    const caseOf = (id) => ({ ...rig.world.caseRecord, id, serviceRequest: { ...rig.world.request } });
    const findCase = rig.prisma.case.findFirst.getMockImplementation();
    const findUnique = rig.prisma.case.findUnique.getMockImplementation();
    rig.prisma.case.findFirst.mockImplementation(async (args) => (extra.includes(args.where.id) ? caseOf(args.where.id) : findCase(args)));
    rig.prisma.case.findUnique.mockImplementation(async (args) => (extra.includes(args.where.id) ? caseOf(args.where.id) : findUnique(args)));
    const older = [];
    for (const caseId of extra) older.push(await seed({ caseId }));
    const newest = await seed();
    return { older: older.map((q) => q.id), newest: newest.id };
  }
  const ids = (result) => result.results.map((r) => r.id);

  test('12 older versions blocked for good: the newer one is published and the blocked ones take no further place', async () => {
    const { older, newest } = await backlog(12);
    rig.world.invoices.push(...older.map((id, i) => ({ id: 900 + i, caseId: 4001 + i, status: 'issued' })));
    const seen = [...ids(await sweep()), ...ids(await sweep())];
    expect(seen).toEqual(expect.arrayContaining([...older, newest]));
    expect(row(newest).status).toBe('published');
    expect((await sweep()).checked).toBe(0);
    for (const id of older) expect(row(id).status).toBe('draft'); // kept, not discarded
    expect(audits().filter((a) => a.reasonCode === 'case_has_invoice')).toHaveLength(12);
  });

  test('12 older versions failing for a passing reason: the newer one still gets its turn, and they are all retried until they succeed', async () => {
    const { older, newest } = await backlog(12);
    const linkOf = rig.prisma.bitrixDealLink.findUnique.getMockImplementation();
    let down = true;
    // the older Cases' Deals cannot be linked up for now (data that is not there yet)
    rig.prisma.bitrixDealLink.findUnique.mockImplementation(async (args) => (args.where.caseId >= 4001 ? (down ? null : { id: 1, caseId: args.where.caseId, bitrixDealId: kit.DEAL, profile: 'actual' }) : linkOf(args)));
    const first = await sweep();
    expect(first.checked).toBe(10);
    const second = await sweep();
    expect(row(newest).status).toBe('published');
    expect([...ids(first), ...ids(second)]).toEqual(expect.arrayContaining(older));
    expect(second.results.filter((r) => r.id !== newest).every((r) => r.outcome === 'deal_not_linked')).toBe(true);
    const later = [...ids(await sweep()), ...ids(await sweep())];
    expect(later).toEqual(expect.arrayContaining(older)); // still retried
    expect(audits().filter((a) => a.action === 'quotation.auto_publish_blocked')).toHaveLength(0);
    down = false;
    expect((await auto.processOne(ctx(), config.readSettings(ENV).settings, older[0])).outcome).not.toBe('deal_not_linked');
  });

  test('a Bitrix timeout is never recorded as a block, and the version is published once Bitrix answers', async () => {
    const q = await seed();
    const answer = api.getDeal.getMockImplementation();
    api.getDeal.mockResolvedValue({ status: 'uncertain', reason: 'timeout' });
    for (let i = 0; i < 3; i += 1) expect(outcomes(await sweep())).toEqual(['bitrix_unavailable']);
    expect(audits()).toEqual([]);
    api.getDeal.mockImplementation(answer);
    expect(outcomes(await sweep())).toEqual(['published']);
    expect(row(q.id).status).toBe('published');
    expect((await sweep()).checked).toBe(0);
    expect(rig.world.notifications).toHaveLength(1);
  });
});
