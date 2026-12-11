/* global describe, test, expect, jest, beforeEach */
// HMR (Category 16) stage synchronization: the Activate stage moves a linked Case and its request to in_progress, and nothing else moves a Case. The REAL sweep runs
// against an in-memory prisma and a fake read-only Bitrix. No database, no network, synthetic records only.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/common/audit/business-audit', () => ({ appendAuditLog: jest.fn(async (tx, entry) => { tx.__audit.push(entry); }) }));

const profiles = require('../../src/modules/bitrix/bitrix-profiles');
const { syncHmrStages, applyHmrStage, isHmrStageSyncActive } = require('../../src/modules/bitrix/hmr-stage-sync');
const { toPatientRequest } = require('../../src/modules/requests/request-response');

const { HMR_STAGES, ACTUAL_FIELD, ACTUAL_STAGES } = profiles;
const REF = 'REQ-5001';
const SERVICE_FIELD = 'UF_CRM_6A2FB92FE1881';
const ACTIVATE = 'C16:FINAL_INVOICE';
const WON = 'C16:WON';
const ENV = {
  BITRIX_SYNC_ENABLED: 'true', BITRIX_MORTAL_REMAINS_DEAL_ENABLED: 'true', BITRIX_MORTAL_REMAINS_REQUIRED_SERVICE_OPTION_ID: '2852',
  BITRIX_MORTAL_REMAINS_STAGE_SYNC_ENABLED: 'true', DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev', NODE_ENV: 'development',
};
const GATEWAY = { canStart: () => ({ ok: true }) };
const quiet = { warn: () => {}, error: () => {}, info: () => {} };

let world; let prisma; let calls;

const dealOf = (over = {}) => ({
  ID: '9001', CATEGORY_ID: '16', STAGE_ID: ACTIVATE, DATE_MODIFY: '2030-01-02T10:00:00+00:00', [ACTUAL_FIELD.CASE_REFERENCE]: REF, [SERVICE_FIELD]: ['2852'], ...over,
});

function makeWorld(over = {}) {
  return {
    case: { id: 11, referenceNumber: REF, status: 'scheduled', stageVersion: 3, ...over.case },
    request: { id: 21, serviceKey: 'mortal', referenceNumber: REF, status: 'submitted', patientName: 'E2E-TEST Patient', bitrixLeadId: null, ...over.request },
    link: { id: 31, caseId: 11, bitrixDealId: '9001', profile: 'hmr', categoryId: '16', stageId: 'C16:PREPAYMENT_INVOIC', externalModifiedAt: null, lastSyncedAt: null, lastError: null, updatedAt: 1, ...over.link },
    events: [], audit: [], deal: dealOf(over.deal),
  };
}

function makePrisma() {
  const txApi = {
    __audit: world.audit,
    $queryRaw: jest.fn(async (strings) => (/service_requests/.test(strings[0])
      ? [{ id: world.request.id, status: world.request.status }]
      : [{ id: world.case.id, status: world.case.status, stage_version: world.case.stageVersion }])),
    bitrixDealLink: {
      findUnique: jest.fn(async () => ({ ...world.link })),
      update: jest.fn(async ({ data }) => { Object.assign(world.link, data); return { ...world.link }; }),
    },
    caseStageEvent: {
      findFirst: jest.fn(async ({ where }) => world.events.find((e) => e.caseId === where.caseId && e.idempotencyKey === where.idempotencyKey) || null),
      create: jest.fn(async ({ data }) => { world.events.push({ ...data }); return data; }),
    },
    case: {
      updateMany: jest.fn(async ({ where, data }) => {
        if (world.case.stageVersion !== where.stageVersion) return { count: 0 };
        world.case.status = data.status; if (data.closedAt) world.case.closedAt = data.closedAt; world.case.stageVersion += 1; return { count: 1 };
      }),
    },
    serviceRequest: {
      updateMany: jest.fn(async ({ where, data }) => {
        if (world.beforeRequestWrite) world.beforeRequestWrite(); // a hook for a concurrent writer
        if (where.status.notIn.includes(world.request.status)) return { count: 0 };
        Object.assign(world.request, data); return { count: 1 };
      }),
    },
  };
  return {
    $transaction: jest.fn(async (fn) => {
      const snapshot = JSON.parse(JSON.stringify({ c: world.case, r: world.request, l: world.link, e: world.events, a: world.audit }));
      try { return await fn(txApi); } catch (err) {
        Object.assign(world.case, snapshot.c); Object.assign(world.request, snapshot.r); Object.assign(world.link, snapshot.l);
        if (world.committedElsewhere) Object.assign(world.request, world.committedElsewhere); // another transaction's committed write is not ours to roll back
        world.events.length = snapshot.e.length; world.audit.length = snapshot.a.length; throw err;
      }
    }),
    bitrixDealLink: {
      findMany: jest.fn(async ({ where }) => {
        const ok = world.link.profile === where.profile && world.link.categoryId === where.categoryId && where.case.is.status.in.includes(world.case.status)
          && world.request.serviceKey === where.case.is.serviceRequest.is.serviceKey;
        return ok ? [{ ...world.link, case: { ...world.case, serviceRequest: { ...world.request } } }] : [];
      }),
      update: txApi.bitrixDealLink.update,
    },
  };
}

const run = (env = ENV) => syncHmrStages({
  prisma, env, log: quiet, gateway: GATEWAY,
  api: { getDeal: jest.fn(async (id) => { calls.push(id); return { status: 'ok', deal: world.deal }; }) },
});

beforeEach(() => { world = makeWorld(); prisma = makePrisma(); calls = []; });

describe('the Category 16 stage table', () => {
  test('only Activate (C16:FINAL_INVOICE) and Case Completed (C16:WON) carry a status; no other category id is accepted', () => {
    expect(HMR_STAGES[ACTIVATE]).toMatchObject({ label: 'Activate', key: 'in_progress', status: 'in_progress' });
    expect(HMR_STAGES[WON]).toMatchObject({ label: 'Case Completed', key: 'completed', status: 'completed' });
    const withStatus = Object.keys(HMR_STAGES).filter((id) => HMR_STAGES[id].status);
    expect(withStatus).toEqual([ACTIVATE, WON]);
    expect(profiles.lookupActualStage('WON', HMR_STAGES)).toMatchObject({ ok: false }); // Private Charter's / Commercial's WON
    expect(profiles.lookupActualStage('UC_HS6O2F', HMR_STAGES)).toMatchObject({ ok: false }); // Private Charter's Activate
    expect(profiles.lookupActualStage('C38:EXECUTING', HMR_STAGES)).toMatchObject({ ok: false });
    expect(ACTUAL_STAGES.UC_HS6O2F.status).toBe('in_progress'); // Private Charter unchanged
  });
});

describe('Activate -> in_progress', () => {
  test('1. an Activate Deal moves the Case and request to in_progress and records one stage event', async () => {
    expect(await run()).toEqual({ active: true, checked: 1, applied: 1 });
    expect(world.case).toMatchObject({ status: 'in_progress', stageVersion: 4 });
    expect(world.request.status).toBe('in_progress');
    expect(world.events).toHaveLength(1);
    expect(world.events[0]).toMatchObject({ caseId: 11, stage: 'in_progress', previousStage: 'scheduled', source: 'bitrix_poll', reasonCode: `bitrix:${ACTIVATE}` });
    expect(world.link).toMatchObject({ stageId: ACTIVATE, syncStatus: 'synced' });
    expect(world.audit.map((a) => a.action)).toEqual(['bitrix.hmr.stage_synced']);
  });

  test('2. the patient API then returns in_progress (the mobile mapping is covered in apps/mobile hmrTracking.test.js)', async () => {
    await run();
    const sent = toPatientRequest({ ...world.request, case: { ...world.case, stageEvents: world.events.map((e, i) => ({ id: i + 1, stage: e.stage, note: null, occurredAt: new Date('2030-01-02T10:00:00Z') })) } });
    expect(sent.status).toBe('in_progress');
    expect(sent.case.status).toBe('in_progress');
    expect(sent.case.stageEvents.map((e) => e.stage)).toContain('in_progress');
  });

  test('3. a completed Case is returned as completed by the patient API', () => {
    const sent = toPatientRequest({ ...world.request, status: 'completed', case: { ...world.case, status: 'completed', stageEvents: [] } });
    expect(sent.status).toBe('completed');
    expect(sent.case.status).toBe('completed');
  });

  test('Activate alone never completes a Case, and Invoice and the earlier stages change nothing', async () => {
    await run();
    expect(world.case.status).toBe('in_progress');
    for (const stage of ['C16:UC_4S9GXU', 'C16:APOLOGY', 'C16:LOSE', 'C16:PREPAYMENT_INVOIC', 'C16:UC_HE6L52', 'C16:NEW']) {
      world = makeWorld(); prisma = makePrisma();
      world.deal = dealOf({ STAGE_ID: stage });
      expect(await run()).toMatchObject({ checked: 1, applied: 0 });
      expect(world.case.status).toBe('scheduled');
      expect(world.events).toHaveLength(0);
    }
  });

  test('4. a repeated sync does not create a second event, a second version bump or a second audit entry', async () => {
    await run();
    await run(); // the Case is already in_progress: not even selected
    expect(world.events).toHaveLength(1);
    expect(world.case.stageVersion).toBe(4);
    expect(world.audit).toHaveLength(1);
    // the same transition delivered while the Case is still open (a concurrent duplicate): the idempotency key stops it
    world.case.status = 'scheduled'; world.case.stageVersion = 3;
    await run();
    expect(world.events).toHaveLength(1);
    expect(world.audit).toHaveLength(1);
  });

  test('5. a Deal of another category, an unrelated reference or Required Service is never applied', async () => {
    for (const over of [{ CATEGORY_ID: '0' }, { CATEGORY_ID: '38' }, { [ACTUAL_FIELD.CASE_REFERENCE]: 'REQ-OTHER' }, { [SERVICE_FIELD]: ['9999'] }, { ID: '1234' }]) {
      world = makeWorld(); prisma = makePrisma();
      world.deal = dealOf(over);
      expect(await run()).toMatchObject({ applied: 0 });
      expect(world.case.status).toBe('scheduled');
      expect(world.events).toHaveLength(0);
    }
    // a Private Charter / Commercial request or a link of another profile is never selected or read
    for (const [section, over] of [['request', { serviceKey: 'privatecharter' }], ['request', { serviceKey: 'commercialair_stretcher' }], ['link', { profile: 'actual' }], ['link', { categoryId: '0' }]]) {
      world = makeWorld({ [section]: over }); prisma = makePrisma(); calls = [];
      expect(await run()).toMatchObject({ checked: 0, applied: 0 });
      expect(calls).toEqual([]);
      expect(world.case.status).toBe('scheduled');
    }
  });

  test('6. a delayed older Activate can never downgrade a completed or cancelled Case, nor replace a newer state', async () => {
    for (const status of ['completed', 'cancelled']) {
      world = makeWorld({ case: { status }, request: { status } }); prisma = makePrisma();
      // not selected at all, and (second line) refused under the lock even if a stale selection reached it
      expect(await run()).toMatchObject({ checked: 0, applied: 0 });
      const result = await applyHmrStage({ prisma }, { ...world.link }, { ...world.case, serviceRequest: world.request }, world.deal, HMR_STAGES[ACTIVATE], new Date(world.deal.DATE_MODIFY));
      expect(result).toEqual({ result: 'ignored', code: 'case_closed' });
      expect(world.case.status).toBe(status);
      expect(world.request.status).toBe(status);
      expect(world.events).toHaveLength(0);
    }
    // an Activate older than the last state already applied
    world = makeWorld({ link: { externalModifiedAt: new Date('2030-06-01T00:00:00Z') } }); prisma = makePrisma();
    expect(await run()).toMatchObject({ applied: 0 });
    expect(world.case.status).toBe('scheduled');
    expect(world.events).toHaveLength(0);
  });
});

const wonWorld = (over = {}) => { world = makeWorld({ ...over, deal: { STAGE_ID: WON, ...(over.deal || {}) } }); prisma = makePrisma(); calls = []; };

describe('Case Completed (C16:WON) -> completed', () => {
  test('WON completes the Case and the request from scheduled and from in_progress, with one completed event and one audit entry', async () => {
    for (const from of ['scheduled', 'in_progress']) {
      wonWorld({ case: { status: from }, request: { status: from } });
      expect(await run()).toEqual({ active: true, checked: 1, applied: 1 });
      expect(world.case).toMatchObject({ status: 'completed', stageVersion: 4 });
      expect(world.case.closedAt).toBeInstanceOf(Date);
      expect(world.request.status).toBe('completed');
      expect(world.events).toHaveLength(1);
      expect(world.events[0]).toMatchObject({ stage: 'completed', previousStage: from, source: 'bitrix_poll', reasonCode: `bitrix:${WON}` });
      expect(world.audit.map((a) => a.action)).toEqual(['bitrix.hmr.stage_synced']);
      expect(world.audit[0]).toMatchObject({ beforeData: { status: from }, afterData: { status: 'completed', bitrixStageId: WON } });
    }
  });

  test('the patient API returns completed for it', async () => {
    wonWorld();
    await run();
    const sent = toPatientRequest({ ...world.request, case: { ...world.case, stageEvents: [] } });
    expect(sent.status).toBe('completed');
    expect(sent.case.status).toBe('completed');
  });

  test('a repeated sync creates no second event, version bump or audit entry', async () => {
    wonWorld();
    await run();
    await run();
    expect(world.events).toHaveLength(1);
    expect(world.case.stageVersion).toBe(4);
    expect(world.audit).toHaveLength(1);
    // the same transition delivered concurrently to a Case read as open: the idempotency key stops it
    world.case.status = 'scheduled'; world.case.stageVersion = 3; world.request.status = 'submitted';
    await run();
    expect(world.events).toHaveLength(1);
    expect(world.audit).toHaveLength(1);
  });

  test('a cancelled Case or a cancelled request is never completed', async () => {
    wonWorld({ case: { status: 'cancelled' }, request: { status: 'cancelled' } });
    expect(await run()).toMatchObject({ checked: 0, applied: 0 });
    expect(world.case.status).toBe('cancelled');
    // a cancelled request on a Case that still reads open: refused under the lock
    wonWorld({ case: { status: 'scheduled' }, request: { status: 'cancelled' } });
    expect(await run()).toMatchObject({ applied: 0 });
    expect(world.case.status).toBe('scheduled');
    expect(world.request.status).toBe('cancelled');
    expect(world.events).toHaveLength(0);
  });

  test('older events never downgrade or overwrite a completed Case, and a stale WON is not applied', async () => {
    wonWorld();
    await run();
    // a delayed Activate (or any older stage) after completion: the Case is not selected, and refused under the lock if a stale selection reached it
    world.deal = dealOf({ STAGE_ID: ACTIVATE });
    expect(await run()).toMatchObject({ checked: 0, applied: 0 });
    for (const stageId of [ACTIVATE, WON]) {
      const result = await applyHmrStage({ prisma }, { ...world.link }, { ...world.case, serviceRequest: world.request }, dealOf({ STAGE_ID: stageId }), HMR_STAGES[stageId], new Date('2031-01-01T00:00:00Z'));
      expect(result).toEqual({ result: 'ignored', code: 'case_closed' });
    }
    expect(world.case).toMatchObject({ status: 'completed', stageVersion: 4 });
    expect(world.request.status).toBe('completed');
    expect(world.events).toHaveLength(1);
    // a WON older than the last state applied
    wonWorld({ link: { externalModifiedAt: new Date('2030-06-01T00:00:00Z') } });
    expect(await run()).toMatchObject({ applied: 0 });
    expect(world.case.status).toBe('scheduled');
    // Activate never moves an in_progress Case (no downgrade, no second event)
    world = makeWorld({ case: { status: 'in_progress' }, request: { status: 'in_progress' } }); prisma = makePrisma();
    expect(await run()).toMatchObject({ applied: 0 });
    expect(world.events).toHaveLength(0);
    expect(world.case.stageVersion).toBe(3);
  });

  test('a wrong category, case reference, Deal id or Required Service can never complete a Case', async () => {
    for (const over of [{ CATEGORY_ID: '0' }, { CATEGORY_ID: '38' }, { CATEGORY_ID: '17' }, { [ACTUAL_FIELD.CASE_REFERENCE]: 'REQ-OTHER' }, { [ACTUAL_FIELD.CASE_REFERENCE]: undefined }, { [SERVICE_FIELD]: ['9999'] }, { [SERVICE_FIELD]: [] }, { ID: '1234' }]) {
      wonWorld({ deal: over });
      expect(await run()).toMatchObject({ applied: 0 });
      expect(world.case.status).toBe('scheduled');
      expect(world.request.status).toBe('submitted');
      expect(world.events).toHaveLength(0);
    }
    // another service's Case or another profile's link is never read
    for (const [section, over] of [['request', { serviceKey: 'privatecharter' }], ['request', { serviceKey: 'commercialair_wheelchair' }], ['link', { profile: 'actual' }]]) {
      wonWorld({ [section]: over });
      expect(await run()).toMatchObject({ checked: 0, applied: 0 });
      expect(calls).toEqual([]);
    }
  });

  test('the Activate synchronization still works next to it, and Activate then WON walks the Case forward once each', async () => {
    expect(await run()).toMatchObject({ applied: 1 });
    expect(world.case.status).toBe('in_progress');
    world.deal = dealOf({ STAGE_ID: WON, DATE_MODIFY: '2030-01-03T10:00:00+00:00' });
    expect(await run()).toMatchObject({ applied: 1 });
    expect(world.case.status).toBe('completed');
    expect(world.request.status).toBe('completed');
    expect(world.events.map((e) => e.stage)).toEqual(['in_progress', 'completed']);
    expect(world.audit).toHaveLength(2);
  });
});

describe('request protection', () => {
  test('Activate never takes a completed request back to in_progress, whatever the Case says', async () => {
    for (const caseStatus of ['submitted', 'scheduled', 'in_progress']) {
      world = makeWorld({ case: { status: caseStatus }, request: { status: 'completed' } }); prisma = makePrisma();
      expect(await run()).toMatchObject({ checked: 1, applied: 0 });
      expect(world.request.status).toBe('completed');
      expect(world.case).toMatchObject({ status: caseStatus, stageVersion: 3 });
      expect(world.events).toHaveLength(0);
      expect(world.audit).toHaveLength(0);
    }
  });

  test('WON may reconcile an open Case to completed when its request is already completed (the request stays completed)', async () => {
    wonWorld({ case: { status: 'in_progress' }, request: { status: 'completed' } });
    expect(await run()).toMatchObject({ applied: 1 });
    expect(world.case.status).toBe('completed');
    expect(world.request.status).toBe('completed');
    expect(world.events.map((e) => e.stage)).toEqual(['completed']);
  });

  test('the request row is locked in the same transaction, after the Case row', async () => {
    const order = [];
    const original = prisma.$transaction;
    prisma.$transaction = jest.fn(async (fn) => original(async (tx) => {
      const raw = tx.$queryRaw;
      tx.$queryRaw = jest.fn(async (strings, ...v) => { order.push(/service_requests/.test(strings[0]) ? 'request' : 'case'); return raw(strings, ...v); });
      return fn(tx);
    }));
    await run();
    expect(order).toEqual(['case', 'request']);
    expect(world.request.status).toBe('in_progress');
  });

  test('a cancellation that lands between the lock check and the write is never overwritten: the whole change rolls back', async () => {
    for (const make of [() => makeWorld(), () => { wonWorld(); return world; }]) {
      world = make(); prisma = makePrisma(); calls = [];
      world.beforeRequestWrite = () => { world.request.status = 'cancelled'; world.committedElsewhere = { status: 'cancelled' }; }; // the concurrent writer, committed on its own
      const before = { status: world.case.status, version: world.case.stageVersion, link: { ...world.link } };
      expect(await run()).toMatchObject({ checked: 1, applied: 0 });
      expect(world.request.status).toBe('cancelled');
      expect(world.case).toMatchObject({ status: before.status, stageVersion: before.version });
      expect(world.events).toHaveLength(0);
      expect(world.audit).toHaveLength(0);
      expect(world.link.stageId).toBe(before.link.stageId);
    }
  });

  test('a request already cancelled when the lock is taken is refused for both stages and nothing is written', async () => {
    for (const stage of [ACTIVATE, WON]) {
      world = makeWorld({ case: { status: 'scheduled' }, request: { status: 'cancelled' }, deal: { STAGE_ID: stage } }); prisma = makePrisma();
      expect(await run()).toMatchObject({ applied: 0 });
      expect(world.request.status).toBe('cancelled');
      expect(world.case.status).toBe('scheduled');
      expect(world.events).toHaveLength(0);
    }
  });
});

describe('queue rotation', () => {
  test('a Deal that is looked at but refused (cancelled request, completed request, stale) is rotated, not left at the front of the queue', async () => {
    for (const [over, code] of [
      [{ request: { status: 'cancelled' } }, 'ignored_request_closed'],
      [{ request: { status: 'completed' } }, 'ignored_request_completed'],
      [{ link: { externalModifiedAt: new Date('2030-06-01T00:00:00Z') } }, 'ignored_stale'],
    ]) {
      world = makeWorld({ case: { status: 'scheduled' }, ...over }); prisma = makePrisma();
      await run();
      expect(world.link.lastError).toBe(code);
      expect(world.case.status).toBe('scheduled');
    }
  });

  test('a failure inside the transaction (a deadlock, a lost compare-and-swap) rolls back, is logged, rotates the link and is retried by a later pass', async () => {
    const warn = jest.fn();
    const original = prisma.$transaction;
    let failOnce = true;
    prisma.$transaction = jest.fn(async (fn) => {
      if (failOnce) { failOnce = false; return original(async (tx) => { await fn(tx); throw Object.assign(new Error('deadlock'), { name: 'PrismaClientKnownRequestError', code: 'P2034' }); }); }
      return original(fn);
    });
    const api = { getDeal: jest.fn(async () => ({ status: 'ok', deal: world.deal })) };
    const sweep = () => syncHmrStages({ prisma, env: ENV, log: { ...quiet, warn }, gateway: GATEWAY, api });
    expect(await sweep()).toMatchObject({ checked: 1, applied: 0 }); // the whole change rolled back, the job did not throw
    expect(world.case).toMatchObject({ status: 'scheduled', stageVersion: 3 });
    expect(world.request.status).toBe('submitted');
    expect(world.events).toHaveLength(0);
    expect(world.audit).toHaveLength(0);
    expect(world.link.lastError).toBe('apply_failed');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await sweep()).toMatchObject({ checked: 1, applied: 1 }); // the next pass applies it, exactly once
    expect(world.case.status).toBe('in_progress');
    expect(world.events).toHaveLength(1);
  });
});

describe('switches', () => {
  test('the sweep is off unless its own switch AND the HMR Deal prerequisites are on, and then reads nothing', async () => {
    for (const env of [
      { ...ENV, BITRIX_MORTAL_REMAINS_STAGE_SYNC_ENABLED: 'false' },
      { ...ENV, BITRIX_MORTAL_REMAINS_STAGE_SYNC_ENABLED: 'yes' },
      { ...ENV, BITRIX_MORTAL_REMAINS_DEAL_ENABLED: 'false' },
      { ...ENV, BITRIX_SYNC_ENABLED: 'false' },
      { ...ENV, BITRIX_MORTAL_REMAINS_REQUIRED_SERVICE_OPTION_ID: '' },
    ]) {
      expect(isHmrStageSyncActive(env)).toBe(false);
      expect(await run(env)).toEqual({ active: false, checked: 0, applied: 0 });
    }
    expect(calls).toEqual([]);
    expect(world.case.status).toBe('scheduled');
  });
});
