/* global describe, test, expect, jest */
// The Commercial quotation runner with the REAL sync, scan and publication services on an in-memory database, storage and Deal: only this Case's quotation moves,
// nothing is queued for push, and a second run of any stage changes nothing. No database, no network, no scanner.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const crypto = require('crypto');
const guard = require('../../src/common/safety/commercial-verification-target');
const { stage } = require('../../src/modules/quotations/commercial-quotation-stage');
const { QUOTATION_SYNC_EVENT, QUOTATION_ENTITY_TYPE, quotationFieldsForProfile } = require('../../src/modules/bitrix/quotation-outbox');
const { ACTUAL_PROFILE } = require('../../src/modules/bitrix/bitrix-profiles');
const kit = require('./commercial-verification-kit');

const { BASE_ENV, TARGET_ARGS, ONCE, makeDb, seed, makeDeal, makeLog, unrelatedState } = kit;
const FIELDS = quotationFieldsForProfile(ACTUAL_PROFILE);
const PDF = Buffer.from('%PDF-1.4 fake quotation');
const SHA = crypto.createHash('sha256').update(PDF).digest('hex');
const ENV = {
  ...BASE_ENV, QUOTATION_AUTO_PUBLISH: 'true', QUOTATION_AUTO_PUBLISH_FROM: '2020-01-01T00:00:00Z', QUOTATION_AUTO_PUBLISH_ADMIN_ID: '9',
};

const syncEvent = (id, caseId, entityId) => ({
  id, caseId, entityId, eventType: QUOTATION_SYNC_EVENT, entityType: QUOTATION_ENTITY_TYPE, status: 'pending', idempotencyKey: `q${id}`, lastError: null, payload: { profile: 'actual' },
});
const quotation = (id, caseId, over = {}) => ({
  id, caseId, dealLinkId: caseId === 300 ? 1 : 2, bitrixDealId: caseId === 300 ? '5001' : '7777', versionNumber: 1, status: 'draft', scanStatus: 'pending', scanAttempts: 0, scanNextAttemptAt: null,
  scannedAt: null, revision: 0, storageKey: `quotations/${id}.pdf`, storageProvider: 'local', sha256: SHA, sizeBytes: PDF.length, amount: '1500.000', currency: 'INR', validationError: null,
  bitrixFileId: '65', bitrixAmountRaw: '1500', bitrixCurrencyRaw: 'INR', createdAt: new Date('2030-01-01T00:00:00Z'), liveSlot: null, supersededAt: null, ...over,
});

function world({ quotations = [], deal = makeDeal({ STAGE_ID: 'UC_R55CKV', [FIELDS.FILE]: { id: '65' }, [FIELDS.AMOUNT]: '1500', [FIELDS.CURRENCY]: 'INR' }) } = {}) {
  const data = seed();
  data.caseQuotation = [quotation(41, 301), ...quotations];
  data.integrationOutbox = [syncEvent(30, 300, '5001'), syncEvent(31, 301, '7777'), syncEvent(32, 300, '4444'), { id: 33, caseId: 300, eventType: 'bitrix.deal.create', entityType: 'case', entityId: '300', status: 'pending', idempotencyKey: 'c' }];
  const db = makeDb(data);
  const event = (id) => db.tables.integrationOutbox.find((e) => e.id === id);
  const claimed = [];
  const store = {
    findCandidateIds: jest.fn(async () => [31]),
    findCommercialCandidateIds: jest.fn(async (_db, _limit, scope) => db.tables.integrationOutbox
      .filter((e) => e.eventType === QUOTATION_SYNC_EVENT && e.status === 'pending' && scope.caseIds.includes(e.caseId)).map((e) => e.id)),
    claim: async (_db, { id, workerId }) => { claimed.push(id); event(id).status = 'processing'; return { id, workerId, attempts: 1, caseId: event(id).caseId, dealId: event(id).entityId }; },
    writeResult: async (_db, claim, { status, lastError = null }) => { Object.assign(event(claim.id), { status, lastError }); return 1; },
    recoverExpiredLeases: jest.fn(async () => ({})),
  };
  const api = {
    getDeal: jest.fn(async () => ({ status: 'ok', deal })),
    getDealFileField: jest.fn(async () => ({ status: 'ok', file: { id: '65' } })),
    downloadBitrixFile: jest.fn(async () => ({ bytes: PDF, sha256: SHA, byteCount: PDF.length })),
    updateDealFiles: jest.fn(),
  };
  const storage = {
    provider: 'local', putIfAbsent: jest.fn(async () => ({ provider: 'local' })), hashOf: jest.fn(async () => SHA), pathOf: (key) => `/fake/${key}`, remove: jest.fn(async () => undefined),
  };
  const scanner = jest.fn(async () => ({ status: 'clean' }));
  const deps = { store, storage, scanner, scannerReady: async () => true, now: () => new Date('2030-01-03T00:00:00Z') };
  const run = async (name, extra = [], env = {}) => {
    const log = makeLog();
    const code = await guard.runRunner(stage, { argv: [...TARGET_ARGS, '--stage', name, ...extra], env: { ...ENV, ...env }, prisma: db, api, log, deps });
    return { code, text: log.text() };
  };
  return { db, store, api, storage, scanner, claimed, run };
}
const mine = (db) => db.tables.caseQuotation.filter((q) => q.caseId === 300);
const settled = { scanStatus: 'clean', scannedAt: new Date('2030-01-02T00:00:00Z') };

describe('readiness and refusals', () => {
  test.each(['sync', 'scan', 'publish'])('%s readiness writes and runs nothing', async (name) => {
    const w = world({ quotations: [quotation(40, 300, settled)] });
    const before = JSON.stringify(w.db.tables);
    const result = await w.run(name);
    expect(result.text).toContain('READY');
    expect(result.code).toBe(0);
    expect(JSON.stringify(w.db.tables)).toBe(before);
    expect(w.scanner).not.toHaveBeenCalled();
    expect(w.api.getDealFileField).not.toHaveBeenCalled();
  });
  test.each([
    ['sync', { BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'false' }, 'quotation_switched_off'],
    ['publish', { QUOTATION_AUTO_PUBLISH: 'false' }, 'quotation_auto_publish_switched_off'],
    ['publish', { QUOTATION_AUTO_PUBLISH_ADMIN_ID: '404' }, 'admin_not_found'],
    ['all', {}, 'stage_invalid'],
  ])('%s %j is refused (%s)', async (name, env, code) => {
    const w = world();
    const result = await w.run(name, [...ONCE], env);
    expect(result.code).toBe(1);
    expect(result.text).toContain(code);
    expect(w.db.writes).toEqual([]);
  });
});

describe('one pass per stage', () => {
  test('sync delivers only this Case\'s event for this Deal; a second run stores no second version', async () => {
    const w = world();
    const others = unrelatedState(w.db);
    const left = () => JSON.stringify(w.db.tables.integrationOutbox.filter((e) => e.id !== 30));
    const outbox = left();
    const first = await w.run('sync', [...ONCE]);
    expect(first.text).not.toContain('ALERT');
    expect(first.code).toBe(0);
    expect(w.claimed).toEqual([30]);
    expect(w.store.findCandidateIds).not.toHaveBeenCalled();
    expect(mine(w.db)).toHaveLength(1);
    expect(mine(w.db)[0]).toMatchObject({ status: 'draft', scanStatus: 'pending' });
    expect(left()).toBe(outbox);
    expect(unrelatedState(w.db)).toBe(others);
    const second = await w.run('sync', [...ONCE]);
    expect(second.code).toBe(0);
    expect(w.claimed).toEqual([30]);
    expect(mine(w.db)).toHaveLength(1);
    expect(w.api.updateDealFiles).not.toHaveBeenCalled();
  });

  test('scan scans only this Case\'s quotation, once', async () => {
    const w = world({ quotations: [quotation(40, 300)] });
    const others = unrelatedState(w.db);
    expect((await w.run('scan', [...ONCE])).code).toBe(0);
    expect(mine(w.db)[0].scanStatus).toBe('clean');
    expect((await w.run('scan', [...ONCE])).code).toBe(0);
    expect(w.scanner).toHaveBeenCalledTimes(1);
    expect(unrelatedState(w.db)).toBe(others);
  });

  test('publish publishes once, writes one notification and no push delivery; a second run changes nothing', async () => {
    const w = world({ quotations: [quotation(40, 300, settled)] });
    w.db.tables.caseQuotation[0] = quotation(41, 301, settled); // another Case's publishable draft
    const others = unrelatedState(w.db);
    const first = await w.run('publish', [...ONCE]);
    expect(first.text).toContain('published');
    expect(first.code).toBe(0);
    expect(mine(w.db)[0].status).toBe('published');
    expect(w.db.tables.notification).toHaveLength(1);
    expect(w.db.writes.some((write) => write.startsWith('notificationDelivery'))).toBe(false);
    expect(w.db.writes.some((write) => /^(invoice|payment)\./.test(write))).toBe(false);
    expect(unrelatedState(w.db)).toBe(others);
    const writes = w.db.writes.length;
    expect((await w.run('publish', [...ONCE])).code).toBe(0);
    expect(w.db.writes.length).toBe(writes);
    expect(w.db.tables.notification).toHaveLength(1);
  });

  test('publish hands the sweep the explicit "queue nothing" push dependency and this Case only', async () => {
    const w = world({ quotations: [quotation(40, 300, settled)] });
    const runPublish = jest.fn(async () => ({ active: true, checked: 0, results: [] }));
    const { suppressedEnqueuePush } = require('../../src/modules/notifications/push-delivery-enqueue');
    await stage.execute({ prisma: w.db, env: ENV, log: makeLog(), api: w.api, args: { stage: 'publish', caseId: 300 }, deps: { runPublish } });
    expect(runPublish.mock.calls[0][0]).toMatchObject({ caseIds: [300] });
    expect(runPublish.mock.calls[0][0].enqueuePush).toBe(suppressedEnqueuePush);
  });
});
