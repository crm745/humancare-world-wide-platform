/* global describe, test, expect, jest */
// The Commercial detection runner with the REAL reconcile pass and the REAL inbox processor on an in-memory database: only the target Deal moves, nothing is queued
// for push, WON and LOSE need their confirmation, and a second run changes nothing. No database, no network.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/integrations/push/expo-push.service', () => ({ sendExpoPush: jest.fn() }));

const guard = require('../../src/common/safety/commercial-verification-target');
const { stage } = require('../../src/modules/bitrix/commercial-deal-detect');
const { suppressedEnqueuePush } = require('../../src/modules/notifications/push-delivery-enqueue');
const inboxService = require('../../src/modules/bitrix/deal-inbox.service');
const kit = require('./commercial-verification-kit');

const { BASE_ENV, TARGET_ARGS, ONCE, makeDb, seed, makeDeal, makeLog, unrelatedState } = kit;

// The inbox lease operations in memory (the real SQL is covered by deal-inbox.test.js).
function memoryStore(db) {
  const row = (id) => db.tables.integrationInbox.find((r) => r.id === id);
  return {
    findDueIds: async () => db.tables.integrationInbox.filter((r) => r.source === 'bitrix24' && r.status === 'received').map((r) => r.id),
    claim: jest.fn(async (_db, { id, workerId }) => {
      const r = row(id);
      if (!r || r.status !== 'received') return null;
      r.status = 'processing'; r.attempts = (r.attempts || 0) + 1;
      return { id, workerId, attempts: r.attempts, dealId: r.entityId };
    }),
    writeResult: async (_db, claim, { status, lastError = null }) => { Object.assign(row(claim.id), { status, lastError }); db.writes.push(`inbox:${claim.id}:${status}`); return 1; },
    recoverExpiredLeases: jest.fn(async () => ({ failed: 1, again: 1 })),
  };
}

function world({ deal = makeDeal() } = {}) {
  const data = seed();
  data.integrationInbox = [
    { id: 10, source: 'bitrix24', externalEventId: 'other', entityId: '7777', status: 'received', attempts: 0, lastError: null },
    { id: 11, source: 'razorpay', externalEventId: 'rzp', entityId: 'order_OTHER', status: 'received', attempts: 0, lastError: null },
    { id: 12, source: 'bitrix24', externalEventId: 'stuck', entityId: '8888', status: 'processing', attempts: 1, lastError: null },
  ];
  data.integrationOutbox = [{ id: 20, caseId: 301, eventType: 'bitrix.deal.create', status: 'pending', idempotencyKey: 'k20' }];
  const db = makeDb(data);
  const store = memoryStore(db);
  const api = { getDeal: jest.fn(async () => ({ status: 'ok', deal })), updateDealFiles: jest.fn() };
  const enqueuePush = [];
  const runInbox = jest.fn((options) => { enqueuePush.push(options.enqueuePush); return inboxService.runInboxWorker(options); });
  const run = async (argv, env = {}) => {
    const log = makeLog();
    const code = await guard.runRunner(stage, { argv, env: { ...BASE_ENV, ...env }, prisma: db, api, log, deps: { store, runInbox } });
    return { code, text: log.text() };
  };
  return { db, store, api, run, runInbox, enqueuePush };
}

const argsFor = (expected, ...extra) => [...TARGET_ARGS, '--expect-stage', expected, ...extra];
const target = (db) => db.tables.case.find((c) => c.id === 300);

describe('readiness', () => {
  test.each(['UC_R55CKV', 'UC_9E9NRI', 'UC_HS6O2F', 'WON', 'LOSE'])('%s is supported, previewed and writes nothing', async (expected) => {
    const w = world({ deal: makeDeal({ STAGE_ID: expected }) });
    const before = JSON.stringify(w.db.tables);
    const result = await w.run(argsFor(expected));
    expect(result.code).toBe(0);
    expect(result.text).toContain('READY');
    expect(w.db.writes).toEqual([]);
    expect(JSON.stringify(w.db.tables)).toBe(before);
    expect(w.api.getDeal).toHaveBeenCalledTimes(1);
  });
  test.each([
    [argsFor('UC_9E9NRI'), { BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED: 'false' }, 'stage_sync_switched_off'],
    [argsFor('UC_R55CKV'), { BITRIX_COMMERCIAL_QUOTATION_ENABLED: 'false' }, 'quotation_switched_off'],
    [argsFor('UC_9E9NRI', '--confirm-state-change', 'WON:REQ-300'), {}, 'confirmation_not_applicable'],
    [argsFor('UC_HS6O2F'), {}, 'expect_stage_mismatch'],
    [argsFor('NEW'), {}, 'expect_stage_invalid'],
  ])('refused: %#', async (argv, env, code) => {
    const w = world();
    const result = await w.run(argv, env);
    expect(result.code).toBe(1);
    expect(result.text).toContain(code);
    expect(w.db.writes).toEqual([]);
  });
});

describe('one pass', () => {
  test('applies the verified stage to the target only; no push, no lease recovery, other events untouched; a second run changes nothing', async () => {
    const w = world();
    const others = unrelatedState(w.db);
    const otherInbox = JSON.stringify(w.db.tables.integrationInbox);

    const first = await w.run(argsFor('UC_9E9NRI', ...ONCE));
    expect(first.text).not.toContain('ALERT');
    expect(first.code).toBe(0);
    expect(target(w.db).stageVersion).toBe(1);
    expect(first.text).toContain('"othersUnchanged":true');
    expect(unrelatedState(w.db)).toBe(others);
    expect(JSON.stringify(w.db.tables.integrationInbox.filter((r) => r.entityId !== '5001'))).toBe(otherInbox);
    expect(w.enqueuePush).toEqual([suppressedEnqueuePush]);
    expect(w.store.recoverExpiredLeases).not.toHaveBeenCalled();
    expect(w.store.claim.mock.calls.map((c) => c[1].id)).not.toEqual(expect.arrayContaining([10]));
    expect(w.api.getDeal).toHaveBeenCalledTimes(1); // the verified snapshot is what was applied
    expect(w.api.updateDealFiles).not.toHaveBeenCalled();

    const writes = w.db.writes.length;
    const events = w.db.tables.caseStageEvent.length;
    const notices = w.db.tables.notification.length;
    const second = await w.run(argsFor('UC_9E9NRI', ...ONCE));
    expect(second.code).toBe(0);
    expect(second.text).toContain('nothingToApply');
    expect(w.db.writes.length).toBe(writes);
    expect(w.db.tables.caseStageEvent.length).toBe(events);
    expect(w.db.tables.notification.length).toBe(notices);
  });

  test.each(['WON', 'LOSE'])('%s needs its exact confirmation and shows the preview first', async (expected) => {
    for (const extra of [[], ['--confirm-state-change', `${expected}:REQ-301`], ['--confirm-state-change', `${expected === 'WON' ? 'LOSE' : 'WON'}:REQ-300`]]) {
      const w = world({ deal: makeDeal({ STAGE_ID: expected }) });
      const result = await w.run(argsFor(expected, ...ONCE, ...extra));
      expect(result.code).toBe(1);
      expect(result.text).toContain('PREVIEW');
      expect(result.text).toContain('state_change_confirmation_required');
      expect(w.db.writes).toEqual([]);
    }
  });

  test.each([['WON', 'opens_won_review', 'won_review'], ['LOSE', 'opens_lost_review', 'lost_review']])('confirmed %s puts the unpaid or lost Case under review without completing or cancelling it', async (expected, effect, syncStatus) => {
    const w = world({ deal: makeDeal({ STAGE_ID: expected }) });
    const others = unrelatedState(w.db);
    const result = await w.run(argsFor(expected, ...ONCE, '--confirm-state-change', `${expected}:REQ-300`));
    expect(result.code).toBe(0);
    expect(result.text).toContain(effect);
    expect(target(w.db).status).toBe('submitted');
    expect(w.db.tables.bitrixDealLink[0].syncStatus).toContain(syncStatus.split('_')[0]);
    expect(unrelatedState(w.db)).toBe(others);
  });

  test('a change to anything else is reported and exits 2', async () => {
    const w = world();
    w.runInbox.mockImplementationOnce(async () => { w.db.tables.integrationOutbox[0].status = 'completed'; return { active: true, claimed: 0 }; });
    const result = await w.run(argsFor('UC_9E9NRI', ...ONCE));
    expect(result.code).toBe(2);
    expect(result.text).toContain('"othersUnchanged":false');
  });
});
