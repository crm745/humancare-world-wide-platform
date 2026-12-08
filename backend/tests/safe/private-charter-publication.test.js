/* global describe, test, expect, jest, beforeEach, afterEach */
// Publication safety of a Private Charter quotation: no replacement after acceptance, invoice or payment; the live Bitrix24 Deal, stage, file, amount and
// currency verified before a person's publication; and the races around it. In-memory world (its transaction serialises callers like the Case row lock),
// real stored files, a fake read-only Bitrix. No database, no network, no payment.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const kit = require('./quotation-test-kit');
const admin = require('../../src/modules/quotations/quotations.service');
const patient = require('../../src/modules/quotations/patient-quotations.service');
const { detectAndEnqueueQuotationSync } = require('../../src/modules/bitrix/quotation-outbox');
const { ACTUAL_FIELD, ACTUAL_PROFILE } = require('../../src/modules/bitrix/bitrix-profiles');

const FILE = 'UF_CRM_1795177914';
const ENV = { ...kit.ENV_ON, BITRIX_DEAL_PROFILE: 'actual', NODE_ENV: 'development' };
let rig; let live; let seq;

// The live Deal of the actual pipeline: holds version 2's file (65002) and money unless a test changes `live`.
beforeEach(() => {
  rig = kit.makeRig();
  rig.world.link = { ...rig.world.link, profile: 'actual' };
  rig.world.payments = [];
  seq = 0;
  live = { deal: {}, fileFieldId: null, sha256: null };
  rig.api = {
    getDeal: jest.fn(async () => ({ status: 'ok', deal: dealNow() })),
    getDealFileField: jest.fn(async () => ({ status: 'ok', file: { id: live.fileFieldId || String(dealNow()[FILE].id) } })),
    downloadBitrixFile: jest.fn(async () => ({ sha256: live.sha256 || rig.world.quotations.find((q) => q.bitrixFileId === String(dealNow()[FILE].id)).sha256 })),
  };
});
afterEach(() => rig.cleanup());

const dealNow = () => ({
  ...kit.identityFields(rig.world.request), ID: kit.DEAL, CATEGORY_ID: '0', STAGE_ID: 'UC_R55CKV', [ACTUAL_FIELD.CASE_REFERENCE]: kit.REF,
  [FILE]: { id: 65002 }, OPPORTUNITY: '1000', CURRENCY_ID: 'INR', ...live.deal,
});
const deps = () => ({ prisma: rig.prisma, api: rig.api, storage: rig.storage, env: ENV, now: () => new Date(rig.world.clock), log: rig.log });

async function seed(status, over = {}) {
  seq += 1;
  const bytes = kit.pdf(`pc${seq}`);
  const hash = kit.sha(bytes);
  const key = `quotations/case-3037/evpc${seq}-${hash}.pdf`;
  await rig.storage.putIfAbsent(key, bytes, hash);
  const at = new Date(rig.world.clock - 1000);
  return rig.prisma.caseQuotation.create({
    data: {
      caseId: 3037, dealLinkId: 1173, versionNumber: seq, bitrixDealId: kit.DEAL, bitrixFileId: String(65000 + seq), bitrixAmountRaw: '1000', bitrixCurrencyRaw: 'INR',
      contentFingerprint: hash, storageProvider: 'local', storageKey: key, sizeBytes: bytes.length, sha256: hash, amount: '1000.000', currency: 'INR', validationError: null,
      status, revision: 3, scanStatus: 'clean', workingSlot: status === 'confirmed' ? 1 : null, liveSlot: ['published', 'accepted'].includes(status) ? 1 : null,
      confirmedByAdminId: 7, confirmedAt: at, ...(status === 'confirmed' ? {} : { publishedByAdminId: 7, publishedAt: at }),
      ...(status === 'accepted' ? { decidedByUserId: 55, decidedAt: at } : {}), ...over,
    },
  });
}
// Version 1 as the patient has it, version 2 confirmed and waiting to be published.
const pair = async (firstStatus = 'published') => [await seed(firstStatus), await seed('confirmed')];

const row = (q) => rig.world.quotations.find((x) => x.id === q.id);
const publish = (q, adminId = 7) => admin.publishQuotation({ quotationId: q.id, revision: 3, adminId, adminRole: 'admin' }, deps());
const accept = (q) => patient.acceptQuotation({ userId: 55, quotationId: q.id }, deps());
const refusal = (promise) => promise.then(() => { throw new Error('was not refused'); }, (err) => err);
// Runs `change` while the live file is being downloaded, that is between the first Deal read and the publication.
const duringCheck = (change) => {
  const download = rig.api.downloadBitrixFile.getMockImplementation();
  rig.api.downloadBitrixFile.mockImplementationOnce(async (...args) => { const answer = await download(...args); await change(); return answer; });
};
const invoiceRow = (quotationId) => ({ id: 90, caseId: 3037, quotationId, status: 'issued', amount: '1000.000', currency: 'INR', allowPartialPayment: false });
const paymentRow = (over) => ({ id: 500, caseId: 3037, invoiceId: 90, kind: 'payment', currency: 'INR', amount: '1000.000', ...over });

async function expectNotPublished(first, next) {
  expect(row(next)).toMatchObject({ status: 'confirmed', publishedAt: null, liveSlot: null });
  if (first) expect(row(first).supersededById ?? null).toBeNull();
  expect(rig.world.notifications).toEqual([]);
  expect(rig.world.deliveries).toEqual([]);
  expect(rig.world.audit.filter((a) => a.action === 'quotation.published' || a.action === 'quotation.superseded')).toEqual([]);
}

describe('publication before acceptance', () => {
  test('a newer version replaces a published, unaccepted one once everything is verified, and the patient is notified once', async () => {
    const [first, next] = await pair();
    await expect(publish(next)).resolves.toMatchObject({ alreadyPublished: false });
    expect(row(first)).toMatchObject({ status: 'superseded', supersededById: next.id });
    expect(row(next)).toMatchObject({ status: 'published', liveSlot: 1 });
    expect(rig.world.notifications).toHaveLength(1);
    expect(rig.api.downloadBitrixFile).toHaveBeenCalledTimes(1);
    expect(rig.api.getDeal).toHaveBeenCalledTimes(2);
  });
});

describe('no replacement after acceptance, an invoice or a payment', () => {
  test.each([
    ['an accepted quotation', 'accepted', null, null, 'accepted_quotation_immutable'],
    ['an existing invoice', 'accepted', true, null, 'case_has_invoice'],
    ['a pending payment', 'accepted', true, { status: 'pending' }, 'case_has_payment'],
    ['a payment in progress at the gateway', 'accepted', true, { status: 'pending', razorpayOrderId: 'order_safeTest1' }, 'case_has_payment'],
    ['a partial payment', 'accepted', true, { status: 'completed', amount: '250.000' }, 'case_has_payment'],
    ['a completed payment', 'accepted', true, { status: 'completed' }, 'case_has_payment'],
    ['a failed attempt on an invoice', 'accepted', true, { status: 'failed' }, 'case_has_invoice'],
    ['an invoice without a live acceptance', 'published', true, null, 'case_has_invoice'],
  ])('%s: refused with an actionable error; the invoice and payments are left as they were', async (_name, firstStatus, invoiced, payment, code) => {
    const [first, next] = await pair(firstStatus);
    if (invoiced) rig.world.invoices.push(invoiceRow(first.id));
    if (payment) rig.world.payments.push(paymentRow(payment));
    const money = JSON.stringify([rig.world.invoices, rig.world.payments]);
    const versions = JSON.stringify(rig.world.quotations);

    const err = await refusal(publish(next));
    expect(err).toMatchObject({ statusCode: 409, publicCode: code });
    expect(err.message).toMatch(/cannot be replaced.*Amendments are not available in the Admin Portal: contact (Finance|Operations)/);
    await expectNotPublished(first, next);
    expect(JSON.stringify(rig.world.quotations)).toBe(versions);
    expect(JSON.stringify([rig.world.invoices, rig.world.payments])).toBe(money);
    expect(rig.api.getDeal).not.toHaveBeenCalled();

    const view = await admin.getQuotation({ quotationId: next.id }, deps());
    expect(view.actions).toMatchObject({ canPublish: false, blockers: [{ code }] });
  });

  test('an invoice that appears while Bitrix is being checked is still found, under the Case lock', async () => {
    const [first, next] = await pair();
    duringCheck(() => rig.world.invoices.push(invoiceRow(first.id)));
    expect(await refusal(publish(next))).toMatchObject({ publicCode: 'case_has_invoice' });
    await expectNotPublished(first, next);
  });
});

describe('the live Bitrix24 quotation is verified before a person publishes', () => {
  test.each([
    ['the amount differs', () => { live.deal = { OPPORTUNITY: '1200' }; }, 'bitrix_content_differs'],
    ['the currency differs', () => { live.deal = { CURRENCY_ID: 'USD' }; }, 'bitrix_content_differs'],
    ['another file is on the Deal', () => { live.deal = { [FILE]: { id: 70000 } }; }, 'bitrix_content_differs'],
    ['the file was removed', () => { live.deal = { [FILE]: null }; live.fileFieldId = 'none'; }, 'bitrix_content_differs'],
    ['the file field names another file', () => { live.fileFieldId = '70000'; }, 'bitrix_content_differs'],
    ['the same file id holds other bytes', () => { live.sha256 = 'f'.repeat(64); }, 'bitrix_content_differs'],
    ['the file cannot be downloaded', () => rig.api.downloadBitrixFile.mockRejectedValue(new Error('timeout')), 'bitrix_unavailable'],
    ['the Deal cannot be read', () => rig.api.getDeal.mockResolvedValue({ status: 'uncertain' }), 'bitrix_unavailable'],
    ['the Deal is another patient\'s', () => { live.deal = { [ACTUAL_FIELD.PATIENT_NAME]: 'Priya Nair' }; }, 'deal_identity_mismatch'],
    ['the Deal has another Case reference', () => { live.deal = { [ACTUAL_FIELD.CASE_REFERENCE]: 'CASE-9999' }; }, 'deal_identity_mismatch'],
    ['the Deal is won', () => { live.deal = { STAGE_ID: 'WON' }; }, 'deal_closed'],
    ['the Deal is lost', () => { live.deal = { STAGE_ID: 'LOSE' }; }, 'deal_closed'],
    ['the Deal is junk', () => { live.deal = { STAGE_ID: 'UC_CFXC9U' }; }, 'stage_not_quoted'],
    ['the Deal is a duplicate', () => { live.deal = { STAGE_ID: 'UC_ZSJGIL' }; }, 'stage_not_quoted'],
    ['the Deal is still an enquiry', () => { live.deal = { STAGE_ID: 'NEW' }; }, 'stage_not_quoted'],
    ['the Deal is already confirmed', () => { live.deal = { STAGE_ID: 'UC_9E9NRI' }; }, 'stage_not_quoted'],
  ])('%s: nothing is published or notified', async (_name, arrange, code) => {
    const [first, next] = await pair();
    arrange();
    const err = await refusal(publish(next));
    expect(err).toMatchObject({ statusCode: 409, publicCode: code });
    await expectNotPublished(first, next);
  });

  test.each([['C38:WON', 'deal_closed'], ['C38:LOSE', 'deal_closed'], ['C38:1', 'stage_not_eligible'], ['C38:APOLOGY', 'stage_not_eligible']])('test pipeline, stage %s: refused (%s)', async (stage, code) => {
    const q = await seed('confirmed');
    rig.world.link = { ...rig.world.link, profile: 'test' };
    rig.api.getDeal.mockResolvedValue({ status: 'ok', deal: { ...kit.identityFields(rig.world.request), ...kit.dealBody({ stage }) } });
    const err = await refusal(admin.publishQuotation({ quotationId: q.id, revision: 3, adminId: 7 }, { ...deps(), env: { ...kit.ENV_ON, NODE_ENV: 'development' } }));
    expect(err.publicCode).toBe(code);
    await expectNotPublished(null, q);
  });
});

describe('a Case under review or with an unresolved Deal link is not published', () => {
  const UNRESOLVED = [['lost_review', 'case_under_review'], ['won_review', 'case_under_review'], ['refund_review', 'case_under_review'], ['error', 'deal_link_unresolved']];
  const setLink = (syncStatus) => { rig.world.link = { ...rig.world.link, syncStatus }; };
  const noBitrixCall = () => {
    expect(rig.api.getDeal).not.toHaveBeenCalled();
    expect(rig.api.getDealFileField).not.toHaveBeenCalled();
    expect(rig.api.downloadBitrixFile).not.toHaveBeenCalled();
  };
  // The kit's $queryRaw answers only the Case lock; the locking read of the Deal link answers from the world's link.
  beforeEach(() => {
    rig.prisma.$queryRaw.mockImplementation(async (sql) => (sql.join('?').includes('bitrix_deal_links')
      ? (rig.world.link ? [{ syncStatus: rig.world.link.syncStatus }] : []) : [{ id: rig.world.caseRecord.id }]));
  });

  test('manual publication of a Case under review is refused without a call to Bitrix24', async () => {
    const [first, next] = await pair();
    rig.world.caseRecord.bitrixDealLink = { syncStatus: 'lost_review' };
    expect(await refusal(publish(next))).toMatchObject({ statusCode: 409, publicCode: 'case_under_review' });
    await expectNotPublished(first, next);
    noBitrixCall();
  });

  test.each(UNRESOLVED)('manual publication with a Deal link in %s is refused (%s) without a call to Bitrix24', async (syncStatus, code) => {
    const [first, next] = await pair();
    setLink(syncStatus);
    expect(await refusal(publish(next))).toMatchObject({ statusCode: 409, publicCode: code });
    await expectNotPublished(first, next);
    noBitrixCall();
  });

  test.each(UNRESOLVED)('the link turns %s while the file is being downloaded: refused (%s), no further Deal read', async (syncStatus, code) => {
    const [first, next] = await pair();
    duringCheck(() => setLink(syncStatus));
    expect(await refusal(publish(next))).toMatchObject({ publicCode: code });
    await expectNotPublished(first, next);
    expect(rig.api.getDeal).toHaveBeenCalledTimes(1);
  });

  // After the last Deal read nothing but the locked read inside the publication transaction can see the change.
  const afterLiveCheck = (change) => {
    const read = rig.api.getDeal.getMockImplementation();
    rig.api.getDeal.mockImplementationOnce(read).mockImplementationOnce(async (...args) => { const answer = await read(...args); change(); return answer; });
  };

  test.each(UNRESOLVED)('the link turns %s after the live check: the locked read refuses it (%s)', async (syncStatus, code) => {
    const [first, next] = await pair();
    afterLiveCheck(() => setLink(syncStatus));
    expect(await refusal(publish(next))).toMatchObject({ publicCode: code });
    await expectNotPublished(first, next);
    expect(rig.api.getDeal).toHaveBeenCalledTimes(2);
  });

  test.each([['manual', false], ['automatic', true]])('%s publication: the link row is gone at the locking read: refused (deal_link_unresolved)', async (_name, automation) => {
    const [first, next] = await pair();
    const remove = () => { rig.world.link = null; };
    if (automation) remove(); else afterLiveCheck(remove); // the sweep's own live check happens before this service is called
    const publication = admin.publishQuotation({ quotationId: next.id, revision: 3, adminId: 7, automation }, deps());
    expect(await refusal(publication)).toMatchObject({ statusCode: 409, publicCode: 'deal_link_unresolved' });
    await expectNotPublished(first, next);
    expect(rig.api.getDeal).toHaveBeenCalledTimes(automation ? 0 : 2);
  });

  test('a Case under review whose link row is gone is still refused as under review', async () => {
    const [first, next] = await pair();
    afterLiveCheck(() => { rig.world.link = null; rig.world.caseRecord.bitrixDealLink = { syncStatus: 'refund_review' }; });
    expect(await refusal(publish(next))).toMatchObject({ publicCode: 'case_under_review' });
    await expectNotPublished(first, next);
  });

  test('a review that shows on the Case record after the live check is refused under the lock', async () => {
    const [first, next] = await pair();
    afterLiveCheck(() => { rig.world.caseRecord.bitrixDealLink = { syncStatus: 'won_review' }; });
    expect(await refusal(publish(next))).toMatchObject({ publicCode: 'case_under_review' });
    await expectNotPublished(first, next);
  });

  test.each(UNRESOLVED)('automatic publication with a Deal link in %s is refused under the lock (%s)', async (syncStatus, code) => {
    const [first, next] = await pair();
    setLink(syncStatus);
    const automatic = admin.publishQuotation({ quotationId: next.id, revision: 3, adminId: 7, automation: true }, deps());
    expect(await refusal(automatic)).toMatchObject({ publicCode: code });
    await expectNotPublished(first, next);
  });

  test('a verified manual publication of a synchronized link still goes through, with the locking read', async () => {
    const [first, next] = await pair();
    setLink('synced');
    await expect(publish(next)).resolves.toMatchObject({ alreadyPublished: false });
    expect(row(first)).toMatchObject({ status: 'superseded', supersededById: next.id });
    expect(row(next)).toMatchObject({ status: 'published', liveSlot: 1 });
    expect(rig.world.notifications).toHaveLength(1);
    const locked = rig.prisma.$queryRaw.mock.calls.map(([sql]) => sql.join('?')).filter((sql) => sql.includes('bitrix_deal_links'));
    expect(locked).toEqual([expect.stringContaining('FOR UPDATE')]);
  });
});

describe('races', () => {
  test('the patient accepts while the Admin publication is checking Bitrix: the acceptance stands', async () => {
    const [first, next] = await pair();
    duringCheck(() => accept(first));
    expect(await refusal(publish(next))).toMatchObject({ publicCode: 'accepted_quotation_immutable' });
    expect(row(first)).toMatchObject({ status: 'accepted', liveSlot: 1 });
    await expectNotPublished(first, next);
  });

  test('acceptance and publication at the same moment: exactly one of them wins', async () => {
    const [first, next] = await pair();
    const [a, p] = await Promise.allSettled([accept(first), publish(next)]);
    expect([a.status, p.status].sort()).toEqual(['fulfilled', 'rejected']);
    if (a.status === 'fulfilled') {
      expect(p.reason.publicCode).toBe('accepted_quotation_immutable');
      expect(row(next).status).toBe('confirmed');
    } else {
      expect(a.reason.publicCode).toBe('quotation_superseded');
      expect(row(next).status).toBe('published');
    }
  });

  test.each([
    ['the amount', { OPPORTUNITY: '1200' }, 'bitrix_content_differs'],
    ['the file', { [FILE]: { id: 70000 } }, 'bitrix_content_differs'],
    ['the stage', { STAGE_ID: 'LOSE' }, 'deal_closed'],
  ])('Bitrix changes %s while the file is being downloaded: the second read sees it', async (_name, change, code) => {
    const [first, next] = await pair();
    duringCheck(() => { live.deal = change; });
    expect(await refusal(publish(next))).toMatchObject({ publicCode: code });
    await expectNotPublished(first, next);
  });

  test('a Bitrix change reported but not yet synchronized blocks the publication; a finished one does not', async () => {
    const [first, next] = await pair();
    duringCheck(() => detectAndEnqueueQuotationSync(rig.prisma, rig.world.caseRecord, { ...dealNow(), OPPORTUNITY: '1200' }, ACTUAL_PROFILE));
    expect(await refusal(publish(next))).toMatchObject({ publicCode: 'quotation_sync_pending' });
    await expectNotPublished(first, next);
    rig.world.events[0].status = 'completed';
    await expect(publish(next)).resolves.toMatchObject({ alreadyPublished: false });
  });

  test('the synchronization updates the version during the check: the revision no longer matches', async () => {
    const [first, next] = await pair();
    duringCheck(() => Object.assign(row(next), { revision: 4, status: 'draft', bitrixAmountRaw: '1200' }));
    expect(await refusal(publish(next))).toMatchObject({ publicCode: 'quotation_not_confirmed' });
    expect(row(first).status).toBe('published');
    expect(rig.world.notifications).toEqual([]);
  });

  test('two Admins publish at once: one publication, one notification', async () => {
    const [, next] = await pair();
    const results = await Promise.all([publish(next, 7), publish(next, 8)]);
    expect(results.map((r) => r.alreadyPublished).sort()).toEqual([false, true]);
    expect(rig.world.notifications).toHaveLength(1);
  });

  test('the version is withdrawn while the publication is checking Bitrix: it stays withdrawn', async () => {
    const [first, next] = await pair();
    duringCheck(() => admin.withdrawQuotation({ quotationId: next.id, revision: 3, reason: 'wrong price', adminId: 8 }, deps()));
    expect(await refusal(publish(next))).toMatchObject({ publicCode: 'quotation_not_publishable' });
    expect(row(next).status).toBe('withdrawn');
    expect(row(first).status).toBe('published');
    expect(rig.world.notifications).toEqual([]);
  });
});
