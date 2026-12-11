/* global describe, test, expect, jest, beforeEach */
// The narrow HMR-only exception to the E2E-TEST marker rule: BITRIX_MORTAL_REMAINS_TEST_CASES="24:REQ-1024". It lifts ONLY the marker, ONLY for the exact Case (id AND
// reference), ONLY on the HMR quotation detection / synchronization and automatic publication paths. HMR DEAL CREATION keeps its original marker protection. No database, no network.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
jest.mock('../../src/integrations/push/expo-push.service', () => ({ sendExpoPush: jest.fn() }));

const fs = require('fs');
const path = require('path');
const allow = require('../../src/common/safety/hmr-test-case-allowlist');
const { detectHmrQuotations } = require('../../src/modules/bitrix/hmr-quotation-detect');
const { processOne, sweepHmrQuotationAutoPublish } = require('../../src/modules/quotations/hmr-quotation-auto-publish.service');
const { findMortalCandidateIds: _unused, findCandidateIds } = require('../../src/modules/bitrix/deal-outbox.store');
const syncStore = require('../../src/modules/bitrix/quotation-sync.store');
const { runDealWorker } = require('../../src/modules/bitrix/deal-worker.service');
const { createDispatcher } = require('../../src/modules/bitrix/queue/dispatcher');
const { testMarkerProblem } = require('../../src/common/safety/test-data-marker');

const VAR = 'BITRIX_MORTAL_REMAINS_TEST_CASES';
// Real production database and real, personally owned account: the marker rule is ON (no BITRIX_PRODUCTION_DATA_ENABLED).
const BASE = { NODE_ENV: 'production', DATABASE_URL: 'mysql://u:p@db.invalid:3306/humancare_prod', BITRIX_SYNC_ENABLED: 'true', BITRIX_MORTAL_REMAINS_DEAL_ENABLED: 'true', BITRIX_MORTAL_REMAINS_REQUIRED_SERVICE_OPTION_ID: '9999', BITRIX_MORTAL_REMAINS_QUOTATION_ENABLED: 'true' };
const ON = { ...BASE, [VAR]: '24:REQ-1024' };
const request = (over = {}) => ({ id: 3, serviceKey: 'mortal', userId: 9, referenceNumber: 'REQ-1024', bitrixLeadId: null, patientName: 'Radhika Real', status: 'submitted', ...over });
const caseOf = (over = {}) => ({ id: 24, referenceNumber: 'REQ-1024', serviceRequestId: 3, status: 'open', serviceRequest: request(), ...over });

describe('the configuration is strict', () => {
  test.each([
    ['one pair', '24:REQ-1024', [{ caseId: 24, reference: 'REQ-1024' }]],
    ['two pairs', '24:REQ-1024,31:REQ-2000', [{ caseId: 24, reference: 'REQ-1024' }, { caseId: 31, reference: 'REQ-2000' }]],
  ])('%s', (_n, value, expected) => expect(allow.hmrTestCases({ [VAR]: value })).toEqual(expected));

  test.each([
    ['absent', undefined], ['empty', ''], ['no reference', '24'], ['no id', ':REQ-1024'], ['spaces', '24: REQ-1024'], ['leading space', ' 24:REQ-1024'], ['trailing comma', '24:REQ-1024,'],
    ['empty entry', '24:REQ-1024,,31:REQ-2'], ['lowercase reference', '24:req-1024'], ['not a REQ reference', '24:HC-1024'], ['zero id', '0:REQ-1'], ['leading zero id', '024:REQ-1024'],
    ['negative id', '-24:REQ-1024'], ['decimal id', '2.4:REQ-1024'], ['word id', 'abc:REQ-1024'], ['duplicate id', '24:REQ-1024,24:REQ-1025'], ['too many entries', '1:REQ-1,2:REQ-2,3:REQ-3,4:REQ-4'],
    ['wildcard', '*'], ['one bad entry spoils all', '24:REQ-1024,oops'], ['number, not text', 24],
  ])('%s allows nothing', (_n, value) => {
    expect(allow.hmrTestCases({ [VAR]: value })).toEqual([]);
    expect(allow.isHmrTestCase(caseOf(), request(), { [VAR]: value })).toBe(false);
    expect(allow.hmrTestCaseSql({ [VAR]: value })).toEqual({ sql: '', params: [] });
  });
});

describe('who is allowed', () => {
  test('exactly Case 24 with reference REQ-1024 on a Human Mortal Remains request', () => {
    expect(allow.isHmrTestCase(caseOf(), request(), ON)).toBe(true);
    expect(allow.hmrTestMarkerProblem(caseOf(), request(), ON)).toBeNull();
  });
  test.each([
    ['wrong Case id', caseOf({ id: 25 }), request()],
    ['wrong Case reference', caseOf({ referenceNumber: 'REQ-1025' }), request()],
    ['request reference differs from the Case', caseOf(), request({ referenceNumber: 'REQ-1025' })],
    ['right id, other request reference on both', caseOf({ referenceNumber: 'REQ-1100' }), request({ referenceNumber: 'REQ-1100' })],
    ['another service (Private Charter)', caseOf(), request({ serviceKey: 'privatecharter' })],
    ['another service (Commercial)', caseOf(), request({ serviceKey: 'commercialair_stretcher' })],
    ['no request', caseOf({ serviceRequest: null }), null],
  ])('%s stays blocked', (_n, kase, req) => {
    expect(allow.isHmrTestCase(kase, req, ON)).toBe(false);
    expect(allow.hmrTestMarkerProblem(kase, req, ON)).toBe(req ? 'test_marker_required' : 'test_marker_required');
  });
  test('without the variable the helper is exactly the normal marker rule', () => {
    expect(allow.hmrTestMarkerProblem(caseOf(), request(), BASE)).toBe(testMarkerProblem('Radhika Real', BASE));
    expect(allow.hmrTestMarkerProblem(caseOf(), request({ patientName: 'E2E-TEST Run 1' }), BASE)).toBeNull();
  });
  test('it does not open production data: the global marker rule is still on', () => {
    expect(testMarkerProblem('Radhika Real', ON)).toBe('test_marker_required'); // not weakened
    expect(testMarkerProblem('Another Patient', ON)).toBe('test_marker_required');
  });
});

describe('candidate queries', () => {
  const capture = () => { const calls = []; return { calls, $queryRawUnsafe: jest.fn(async (sql, ...values) => { calls.push({ sql: sql.replace(/\s+/g, ' '), values }); return []; }) }; };
  const placeholders = (sql) => (sql.match(/\?/g) || []).length;

  test('Deal creation is NOT widened: with the variable set the HMR statement is exactly the original', async () => {
    const withVar = capture(); const without = capture();
    await findCandidateIds(withVar, 'pending', 10, null, 'hmr', 'mortal', false, null, [], ON);
    await findCandidateIds(without, 'pending', 10, null, 'hmr', 'mortal', false, null, [], BASE);
    expect(withVar.calls[0]).toEqual(without.calls[0]);
    expect(withVar.calls[0].sql).not.toContain('c.reference_number');
    expect(withVar.calls[0].values).not.toContain('REQ-1024');
    expect(withVar.calls[0].sql).toContain("(o.status = 'ambiguous' OR ? = 1 OR sr.patient_name LIKE ?)");
    expect(placeholders(withVar.calls[0].sql)).toBe(withVar.calls[0].values.length);
  });
  test('quotation synchronization: the HMR finder carries the pair, bound; none without the variable', async () => {
    const a = capture();
    await syncStore.findHmrCandidateIds(a, 10, null, false, ON);
    expect(a.calls[0].sql).toContain('OR (c.id = ? AND c.reference_number = ? AND sr.reference_number = ?)');
    expect(a.calls[0].values).toEqual(expect.arrayContaining([24, 'REQ-1024']));
    expect(placeholders(a.calls[0].sql)).toBe(a.calls[0].values.length);
    const b = capture();
    await syncStore.findHmrCandidateIds(b, 10, null, false, BASE);
    expect(b.calls[0].sql).not.toContain('c.reference_number');
    const c = capture();
    await syncStore.findHmrCandidateIds(c, 10, null, false); // a caller that passes no environment gets no exception
    expect(c.calls[0].sql).not.toContain('c.reference_number');
  });
  test('quotation synchronization: the Commercial finder is not touched', async () => {
    const db = capture();
    await syncStore.findCommercialCandidateIds(db, 10, null, 'commercialair_stretcher', false);
    expect(db.calls[0].sql).not.toContain('c.reference_number = ?');
  });
});

describe('HMR Deal creation keeps its ORIGINAL marker protection (the allowlist does not apply to it)', () => {
  const run = async (kase, env) => {
    const events = [{ id: 1, caseId: kase.id, status: 'pending', attempts: 0, profile: 'hmr' }];
    const link = { caseId: kase.id, bitrixDealId: null, profile: 'hmr', syncStatus: 'pending' };
    const log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    const tx = { bitrixDealLink: { update: jest.fn(async ({ data }) => Object.assign(link, data)) }, auditLog: { create: jest.fn(async () => undefined) } };
    const prisma = {
      $transaction: jest.fn(async (cb) => cb(tx)),
      case: { findUnique: jest.fn(async () => ({ ...kase, bitrixDealLink: { ...link } })) },
      serviceRequest: { count: jest.fn(async () => 1) }, requestEvent: { findMany: jest.fn(async () => []) },
    };
    const store = {
      MANUAL_REVIEW_PREFIX: require('../../src/modules/bitrix/deal-outbox.store').MANUAL_REVIEW_PREFIX,
      recoverExpiredLeases: jest.fn(async () => undefined),
      findCandidateIds: jest.fn(async (_d, status) => (status === 'pending' ? [1] : [])),
      claim: jest.fn(async (_d, { id, fromStatus }) => (events[0].status === fromStatus ? { id, fromStatus, workerId: 'w', attempts: 1, caseId: kase.id, externalCallStartedAt: null, secondsSinceCall: null, payload: { caseId: kase.id, profile: 'hmr' } } : null)),
      markExternalCallStarted: jest.fn(async () => true),
      writeResult: jest.fn(async () => 1),
      writeRetry: jest.fn(async () => 1),
    };
    const api = {
      createDeal: jest.fn(async () => ({ dealId: '501' })),
      findDealsByReference: jest.fn(async () => ({ status: 'none', dealIds: [] })),
      getDeal: jest.fn(async () => ({ status: 'ok', deal: { ID: '501', CATEGORY_ID: '16', UF_CRM_1795176618: kase.referenceNumber, UF_CRM_6A2FB92FE1881: ['9999'] } })),
    };
    await runDealWorker({ prisma, store, api, env, log, workerId: 'w', reportFailures: async () => 0, gateway: createDispatcher() });
    return { api, log };
  };
  const hmrCase = (over = {}, reqOver = {}) => caseOf({ serviceRequest: { ...request(reqOver), patientAge: 71, patientGender: 'Male', deceasedRelation: 'Father', placeOfDeath: 'Chennai', dateOfDeath: new Date('2030-03-01T00:00:00Z'), transferScope: 'international', transportMode: 'commercial_air_cargo', origin: 'Chennai', destination: 'Dubai', country: 'India', urgency: 'urgent_24h', preferredDate: new Date('2030-03-05T00:00:00Z'), patientContact: '+919812345678' }, ...over });

  test('the allowlisted Case is still refused at Deal creation: no E2E-TEST name, no Deal is created', async () => {
    const { api, log } = await run(hmrCase(), ON);
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('test_marker_required'));
  });
  test('an E2E-TEST record still becomes a Deal, with or without the variable (the original rule is intact)', async () => {
    for (const env of [BASE, ON]) {
      const { api } = await run(hmrCase({}, { patientName: 'E2E-TEST Run 1' }), env);
      expect(api.createDeal).toHaveBeenCalledTimes(1);
    }
  });
  test.each([
    ['without the variable', hmrCase(), BASE],
    ['wrong Case id', hmrCase({ id: 25 }), ON],
    ['wrong reference', hmrCase({ referenceNumber: 'REQ-1025' }, { referenceNumber: 'REQ-1025' }), ON],
    ['malformed variable', hmrCase(), { ...BASE, [VAR]: '24:req-1024' }],
  ])('%s: refused with test_marker_required, nothing sent', async (_n, kase, env) => {
    const { api, log } = await run(kase, env);
    expect(api.createDeal).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('test_marker_required'));
  });
});

describe('HMR quotation detection', () => {
  const GATEWAY = { canStart: () => ({ ok: true }) };
  const sweep = async (kase, env) => {
    const link = { id: 1, caseId: kase.id, bitrixDealId: '23026', profile: 'hmr', categoryId: '16', lastAttemptAt: null, case: kase };
    const prisma = { bitrixDealLink: { findMany: jest.fn(async () => [link]), update: jest.fn(async () => undefined) } };
    const api = { getDeal: jest.fn(async () => ({ status: 'unreadable' })) }; // stops right after the marker check: only "was Bitrix asked at all" matters
    await detectHmrQuotations({ prisma, api, env, gateway: GATEWAY, log: { warn: jest.fn(), error: jest.fn() }, now: () => Date.now() });
    return api;
  };
  const withLink = (over = {}, reqOver = {}) => ({ ...caseOf(over), serviceRequest: request(reqOver), bitrixDealLink: undefined });

  test('the allowlisted Case is read in Bitrix', async () => {
    expect((await sweep(withLink(), ON)).getDeal).toHaveBeenCalledTimes(1);
  });
  test.each([
    ['without the variable', withLink(), BASE],
    ['wrong Case id', withLink({ id: 25 }), ON],
    ['wrong reference', withLink({ referenceNumber: 'REQ-1025' }, { referenceNumber: 'REQ-1025' }), ON],
    ['another real patient', withLink({ id: 40, referenceNumber: 'REQ-1040' }, { referenceNumber: 'REQ-1040', patientName: 'Somebody Else' }), ON],
    ['malformed variable', withLink(), { ...BASE, [VAR]: 'REQ-1024' }],
  ])('%s: Bitrix is never asked', async (_n, kase, env) => {
    expect((await sweep(kase, env)).getDeal).not.toHaveBeenCalled();
  });
});

describe('HMR automatic publication', () => {
  const AUTO = { ...ON, BITRIX_MORTAL_REMAINS_QUOTATION_AUTO_PUBLISH_ENABLED: 'true', BITRIX_MORTAL_REMAINS_QUOTATION_AUTO_PUBLISH_ADMIN_ID: '7', BITRIX_MORTAL_REMAINS_QUOTATION_AUTO_PUBLISH_FROM: '2026-12-11T08:00:00Z' };
  const NOW = new Date('2026-12-11T10:00:00Z');
  const quote = (over = {}) => ({ id: 5, caseId: 24, versionNumber: 2, status: 'draft', revision: 0, scanStatus: 'clean', createdAt: new Date('2026-12-11T08:30:00Z'), scannedAt: new Date('2026-12-11T09:00:00Z'), amount: '100', currency: 'INR', validationError: null, ...over });
  const rig = (kase, q = quote(), env = AUTO) => {
    let row = { ...q };
    const link = { profile: 'hmr', categoryId: '16', bitrixDealId: '23026', syncStatus: 'synced' };
    const prisma = {
      caseQuotation: { findUnique: jest.fn(async () => row), findFirst: jest.fn(async ({ where }) => (where && where.liveSlot === 1 ? null : { id: row.id })), findMany: jest.fn(async () => [{ id: row.id }]) },
      case: { findFirst: jest.fn(async () => ({ ...kase, bitrixDealLink: link })) }, invoice: { findFirst: jest.fn(async () => null) },
      adminUser: { findUnique: jest.fn(async () => ({ id: 7, role: 'admin', status: 'active', disabledAt: null, lockedUntil: null })) }, auditLog: { findFirst: jest.fn(async () => null) },
    };
    const svc = {
      confirmQuotation: jest.fn(async ({ revision }) => { row = { ...row, status: 'confirmed', revision: revision + 1 }; return { alreadyConfirmed: false, quotation: row }; }),
      publishQuotation: jest.fn(async () => { row = { ...row, status: 'published' }; return { alreadyPublished: false, quotation: row }; }),
    };
    const checkDeal = jest.fn(async () => ({ facts: {} }));
    return { ctx: { prisma, svc, checkDeal, env, now: () => NOW, log: { error: jest.fn(), warn: jest.fn() }, enqueuePush: jest.fn() }, svc, checkDeal };
  };
  const hmr = (over = {}, reqOver = {}) => caseOf({ ...over, serviceRequest: request(reqOver) });

  test('a NEW version of the allowlisted Case (created after activation) is published without an E2E-TEST name', async () => {
    const t = rig(hmr());
    expect(await processOne(t.ctx, 7, 5)).toEqual({ id: 5, outcome: 'published' });
    expect(t.checkDeal).toHaveBeenCalledTimes(2); // the live Deal check still runs before and after the confirmation
  });
  test('REQ-1024 Version 1 (created before activation) stays untouched: the cutoff still applies to the allowlisted Case', async () => {
    const t = rig(hmr(), quote({ versionNumber: 1, createdAt: new Date('2026-12-05T08:30:00Z') }));
    for (let i = 0; i < 3; i += 1) expect(await processOne(t.ctx, 7, 5)).toEqual({ id: 5, outcome: 'before_cutoff' });
    expect(t.svc.confirmQuotation).not.toHaveBeenCalled();
    expect(t.svc.publishQuotation).not.toHaveBeenCalled();
  });
  test('the allowlisted Case still needs the clean scan, amount, currency and a live Deal that passes', async () => {
    for (const [over, outcome] of [[{ scanStatus: 'pending' }, 'scan_not_clean'], [{ amount: null }, 'quotation_invalid'], [{ currency: null }, 'quotation_invalid']]) {
      const t = rig(hmr(), quote(over));
      expect(await processOne(t.ctx, 7, 5)).toEqual({ id: 5, outcome });
      expect(t.svc.confirmQuotation).not.toHaveBeenCalled();
    }
    const t = rig(hmr()); t.checkDeal.mockResolvedValueOnce({ problem: 'stage_not_quoted' });
    expect(await processOne(t.ctx, 7, 5)).toEqual({ id: 5, outcome: 'stage_not_quoted' });
    expect(t.svc.confirmQuotation).not.toHaveBeenCalled();
  });
  test.each([
    ['wrong Case id', hmr({ id: 25 }), AUTO],
    ['wrong reference', hmr({ referenceNumber: 'REQ-1025' }, { referenceNumber: 'REQ-1025' }), AUTO],
    ['another real patient', hmr({ id: 40, referenceNumber: 'REQ-1040' }, { referenceNumber: 'REQ-1040', patientName: 'Somebody Else' }), AUTO],
    ['no allowlist configured', hmr(), { ...AUTO, [VAR]: undefined }],
    ['malformed allowlist', hmr(), { ...AUTO, [VAR]: '24:' }],
  ])('%s: never confirmed or published', async (_n, kase, env) => {
    const t = rig(kase, quote(), env);
    expect((await processOne(t.ctx, 7, 5)).outcome).toMatch(/test_marker_required|case_not_eligible|case_not_found/);
    expect(t.svc.confirmQuotation).not.toHaveBeenCalled();
    expect(t.svc.publishQuotation).not.toHaveBeenCalled();
  });
  test('the allowlist alone does not switch automatic publication on', async () => {
    const t = rig(hmr(), quote(), ON); // the allowlist, but not the auto-publish switch
    expect(await sweepHmrQuotationAutoPublish(t.ctx)).toMatchObject({ active: false, code: 'switch_off' });
    expect(t.svc.confirmQuotation).not.toHaveBeenCalled();
  });
});

describe('what it must not touch', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n');
  const code = (rel) => read(rel).split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
  test.each([
    'src/modules/bitrix/deal-outbox.store.js', 'src/modules/bitrix/deal-worker.service.js', 'src/modules/bitrix/hmr-deal.js', 'src/modules/bitrix/deal-document-worker.service.js', 'src/modules/bitrix/deal-document.service.js', 'src/modules/bitrix/deal-document-auto-share.js', 'src/modules/bitrix/hmr-document-auto-share.js',
    'src/modules/bitrix/deal-inbox.service.js', 'src/modules/quotations/quotation-auto-publish.service.js', 'src/modules/quotations/quotation-auto-publish.config.js', 'src/modules/quotations/quotations.service.js',
    'src/modules/bitrix/commercial-e2e-identity.js', 'src/modules/bitrix/private-charter-identity.js', 'src/common/safety/test-data-marker.js',
  ])('%s does not read the allowlist', (file) => {
    expect(code(file)).not.toMatch(/hmr-test-case-allowlist|BITRIX_MORTAL_REMAINS_TEST_CASES|hmrTestMarkerProblem/);
  });
  test('Deal creation keeps the plain marker rule for HMR and Commercial; the synchronization keeps it for Commercial', () => {
    expect(code('src/modules/bitrix/deal-worker.service.js')).toMatch(/isCommercialDealKey\(claim\.serviceKey\) && testMarkerProblem\(/);
    expect(code('src/modules/bitrix/deal-worker.service.js')).toMatch(/isMortalDealKey\(claim\.serviceKey\) && testMarkerProblem\(request\.patientName, ctx\.env\)/);
    expect(code('src/modules/bitrix/quotation-sync.service.js')).toMatch(/mortalLane \? hmrTestMarkerProblem\(caseRecord, request, ctx\.env\) : testMarkerProblem\(/);
  });
  test('only the HMR quotation detection, stage synchronization, quotation synchronization and automatic-publication paths use it (never Deal creation)', () => {
    const users = [];
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return walk(p);
      if (p.endsWith('.js') && /hmr-test-case-allowlist/.test(fs.readFileSync(p, 'utf8')) && !p.endsWith('hmr-test-case-allowlist.js')) users.push(path.relative(path.join(__dirname, '../../src'), p).split(path.sep).join('/'));
      return undefined;
    });
    walk(path.join(__dirname, '../../src'));
    expect(users.sort()).toEqual([
      'modules/bitrix/hmr-quotation-detect.js', 'modules/bitrix/hmr-stage-sync.js', 'modules/bitrix/quotation-sync.service.js', 'modules/bitrix/quotation-sync.store.js', 'modules/quotations/hmr-quotation-auto-publish.service.js',
    ]);
  });
  test('the example environment file documents it, commented out', () => {
    expect(read('.env.example')).toMatch(/^# BITRIX_MORTAL_REMAINS_TEST_CASES=$/m);
  });
});
