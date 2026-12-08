/* global describe, test, expect, jest, beforeAll, beforeEach, afterEach, afterAll */
// A COMMERCIAL Case with an accepted quotation or an invoice takes no further publication and no new version. Through the REAL application over HTTP, so what
// is shown is that no Admin request gets past it (the Admin Portal only calls these routes). In-memory database, real files in a temp folder, no network:
// the protection refuses before Bitrix would be read. Private Charter has its own protection (private-charter-publication.test.js).
jest.mock('../../src/db/prisma', () => ({ prisma: require('./quotation-route-kit').db }));
jest.mock('../../src/middleware/upload.middleware', () => {
  const pass = () => (_req, _res, next) => next();
  return { UPLOAD_DIR: require('os').tmpdir(), upload: { single: pass, array: pass, fields: pass, any: pass, none: pass }, uploadPatient: { single: pass, array: pass, fields: pass, any: pass, none: pass } };
});
jest.mock('../../src/integrations/clamav/clamav', () => ({}));
jest.mock('../../src/modules/bitrix/bitrix-deal.api', () => ({ ...jest.requireActual('../../src/modules/bitrix/bitrix-deal.api'), getDeal: jest.fn(async () => { throw new Error('Bitrix must not be read'); }) }));

const os = require('os');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { world, db, reset, kit, stubLinkedDeal } = require('./quotation-route-kit');
const { createLocalStorage } = require('../../src/modules/bitrix/quotation-storage');
const bitrixDealApi = require('../../src/modules/bitrix/bitrix-deal.api');
const { app } = require('../../src/app');

const SECRET = 'fake-protection-jwt-secret-0123456789ab';
const ADMIN = jwt.sign({ sub: 7, role: 'admin' }, SECRET, { expiresIn: '5m' });
const SUPERADMIN = jwt.sign({ sub: 8, role: 'admin' }, SECRET, { expiresIn: '5m' });
const storage = createLocalStorage({ root: os.tmpdir() });
const written = [];
let savedEnv; let spies; let seq = 0; let originalLookup;

beforeAll(() => {
  savedEnv = { ...process.env };
  Object.assign(process.env, { JWT_ACCESS_SECRET: SECRET, NODE_ENV: 'test' });
  delete process.env.ADMIN_PASSKEY_ENFORCEMENT;
  spies = ['log', 'info', 'warn', 'error'].map((n) => jest.spyOn(console, n).mockImplementation(() => undefined));
});
afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  spies.forEach((s) => s.mockRestore());
});
afterEach(async () => {
  db.case.findFirst.mockImplementation(originalLookup);
  for (const key of written.splice(0)) await storage.remove(key).catch(() => undefined);
});

function setCase(serviceKey) {
  reset();
  jest.clearAllMocks();
  if (serviceKey === 'privatecharter') return;
  const reference = 'REQ-4672';
  world.caseRecord = { ...world.caseRecord, referenceNumber: reference };
  world.request = { ...world.request, serviceKey, referenceNumber: reference, reviewStatus: null, status: 'submitted', patientName: 'E2E-TEST Patient' };
  world.link = { ...world.link, profile: 'actual', categoryId: '0', syncStatus: 'synced' };
  db.case.findFirst.mockImplementation(async (args) => { const c = await originalLookup(args); return c && { ...c, bitrixDealLink: { ...world.link } }; });
}
beforeEach(() => { originalLookup = originalLookup || db.case.findFirst.getMockImplementation(); setCase('commercialair_stretcher'); });

async function version(versionNumber, over = {}) {
  seq += 1;
  const bytes = kit.pdf(`protect${seq}-${process.pid}`);
  const hash = kit.sha(bytes);
  const key = `quotations/case-3037/evprotect${seq}-${process.pid}-${hash}.pdf`;
  await storage.putIfAbsent(key, bytes, hash);
  written.push(key);
  const status = over.status || 'draft';
  return db.caseQuotation.create({
    data: {
      caseId: world.caseRecord.id, dealLinkId: 1173, versionNumber, bitrixDealId: kit.DEAL, bitrixFileId: String(67000 + seq), bitrixAmountRaw: '1000', bitrixCurrencyRaw: 'INR', bitrixDealStageId: 'UC_R55CKV',
      contentFingerprint: hash, storageProvider: 'local', storageKey: key, sizeBytes: bytes.length, sha256: hash, amount: '1000.000', currency: 'INR', validationError: null,
      status, workingSlot: ['draft', 'confirmed'].includes(status) ? 1 : null, liveSlot: ['published', 'accepted'].includes(status) ? 1 : null, scanStatus: 'clean', revision: 3, lastSeenAt: new Date(), ...over,
    },
  });
}
const accepted = () => version(1, { status: 'accepted', decidedAt: new Date(), decidedByUserId: 55 });
const invoice = (quotationId = null) => world.invoices.push({ id: 90, caseId: world.caseRecord.id, quotationId, status: 'issued' });
const post = (url, auth, body) => request(app).post(url).set('Authorization', `Bearer ${auth}`).send(body);
const list = async () => (await request(app).get(`/admin/cases/${world.caseRecord.id}/quotations`).set('Authorization', `Bearer ${ADMIN}`)).body.quotations;
const row = (id) => ({ ...world.quotations.find((q) => q.id === id) });
const audits = (action) => world.audit.filter((a) => a.action === action);

describe.each([['commercialair_stretcher'], ['commercialair_wheelchair']])('%s with an accepted quotation', (serviceKey) => {
  beforeEach(() => { db.case.findFirst.mockImplementation(originalLookup); setCase(serviceKey); });

  test.each([['Admin', ADMIN], ['Superadmin', SUPERADMIN]])('an %s cannot publish a replacement; the accepted version is untouched', async (_who, auth) => {
    const first = await accepted();
    const before = row(first.id);
    const next = await version(2, { status: 'confirmed' });
    const res = await post(`/admin/quotations/${next.id}/publish`, auth, { revision: 3 });
    expect([res.status, res.body.code]).toEqual([409, 'accepted_quotation_immutable']);
    expect(row(first.id)).toEqual(before);
    expect(row(next.id).status).toBe('confirmed');
    expect(audits('quotation.superseded')).toEqual([]);
    expect(audits('quotation.published')).toEqual([]);
    expect(world.notifications).toEqual([]);
    expect(bitrixDealApi.getDeal).not.toHaveBeenCalled();
  });

  test('publication and new version are reported unavailable, and a new version is refused without storing anything', async () => {
    const first = await accepted();
    const before = JSON.stringify(world.quotations);
    let [head] = await list();
    expect(head.actions.canCreateVersion).toBe(false);
    const res = await post(`/admin/quotations/${first.id}/new-version`, ADMIN, { revision: 3 });
    expect([res.status, res.body.code]).toEqual([409, 'accepted_quotation_immutable']);
    expect(JSON.stringify(world.quotations)).toBe(before);
    await version(2, { status: 'confirmed' });
    [head] = await list();
    expect(head.actions).toMatchObject({ canPublish: false, canCreateVersion: false });
    expect(head.actions.blockers.map((b) => b.code)).toEqual(['accepted_quotation_immutable']);
  });
});

describe('a Commercial Case with an invoice (and no accepted quotation)', () => {
  test('manual publication is refused and reported unavailable', async () => {
    const q = await version(1, { status: 'confirmed' });
    invoice();
    const [head] = await list();
    expect(head.actions.canPublish).toBe(false);
    expect(head.actions.blockers.map((b) => b.code)).toEqual(['case_has_invoice']);
    const res = await post(`/admin/quotations/${q.id}/publish`, ADMIN, { revision: 3 });
    expect([res.status, res.body.code]).toEqual([409, 'case_has_invoice']);
    expect(row(q.id).status).toBe('confirmed');
    expect(world.notifications).toEqual([]);
  });

  test.each([['rejected'], ['withdrawn'], ['superseded']])('no new version from a %s head, and none is offered', async (status) => {
    const q = await version(1, { status });
    let [head] = await list();
    expect(head.actions.canCreateVersion).toBe(true);
    invoice();
    [head] = await list();
    expect(head.actions.canCreateVersion).toBe(false);
    const res = await post(`/admin/quotations/${q.id}/new-version`, SUPERADMIN, { revision: 3 });
    expect([res.status, res.body.code]).toEqual([409, 'case_has_invoice']);
    expect(world.quotations).toHaveLength(1);
  });
});

describe('Private Charter is protected too', () => {
  beforeEach(() => { db.case.findFirst.mockImplementation(originalLookup); setCase('privatecharter'); stubLinkedDeal(); });

  test('over HTTP: neither a replacement nor a new version, with a message the Admin can act on, and Bitrix is not read', async () => {
    const first = await accepted();
    invoice(first.id);
    const next = await version(2, { status: 'confirmed' });
    expect((await list())[0].actions.canPublish).toBe(false);
    const res = await post(`/admin/quotations/${next.id}/publish`, ADMIN, { revision: 3 });
    expect([res.status, res.body.code]).toEqual([409, 'case_has_invoice']);
    expect(res.body.error).toMatch(/cannot be replaced.*contact Finance/);
    expect(row(first.id)).toMatchObject({ status: 'accepted', liveSlot: 1 });
    const again = await post(`/admin/quotations/${first.id}/new-version`, ADMIN, { revision: 3 });
    expect([again.status, again.body.code]).toEqual([409, 'case_has_invoice']);
    expect(world.notifications).toEqual([]);
    expect(bitrixDealApi.getDeal).not.toHaveBeenCalled();
  });
});
