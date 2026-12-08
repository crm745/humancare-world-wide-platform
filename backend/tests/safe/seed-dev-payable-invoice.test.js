/* global describe, test, expect, jest, beforeEach */
// The development seed (scripts/seed-dev-payable-invoice.js and scripts/lib/seed-dev-payable-invoice.js). No database, no network: Prisma, Bitrix and Razorpay are fakes
// or absent. The REAL code is used where the point is to prove behaviour: the Bitrix reconcile sweep, the quotation Deal check and the payment eligibility rules are
// run against the seeded rows, with Bitrix switched ON, to show that a link with no Deal id and a quotation with an empty Deal id cannot reach Bitrix.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const fs = require('fs');
const path = require('path');
const lib = require('../../scripts/lib/seed-dev-payable-invoice');
const orders = require('../../src/modules/payments/payment-orders.service');
const { reconcileDeals } = require('../../src/modules/bitrix/deal-reconcile.service');
const { checkDeal } = require('../../src/modules/quotations/quotation-deal-check');
const { resolveProfile } = require('../../src/modules/bitrix/bitrix-profiles');

const NOW = new Date('2026-12-02T10:00:00.000Z');
const RUN = '20261202-A1B2C3';
const records = () => lib.buildRecords(RUN, NOW);
const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
const code = (rel) => read(rel).replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

// ---- a fake database that behaves like a transaction ----------------------------------------------------------------------------------------
const MODELS = ['adminUser', 'user', 'serviceRequest', 'case', 'bitrixDealLink', 'caseQuotation', 'invoice'];
function fakeDb({ dbName = 'humancare_worldwide_dev', existing = {}, outbox = 0, inbox = 0, triggerOutbox = false, caseOutbox = 0 } = {}) {
  const state = { rows: Object.fromEntries(MODELS.map((m) => [m, []])), order: [], txCalls: 0, outbox, inbox };
  let inTx = false;
  const model = (name) => ({
    create: jest.fn(async ({ data }) => {
      if (!inTx) throw new Error('a write outside the transaction');
      const row = { id: state.rows[name].length + 1, ...data };
      state.rows[name].push(row);
      state.order.push(name);
      if (triggerOutbox && name === 'invoice') state.outbox += 1;
      return { ...row };
    }),
    findFirst: jest.fn(async () => (existing[name] ? { id: 99 } : null)),
  });
  const db = {
    state,
    $queryRaw: jest.fn(async () => [{ db: dbName }]),
    integrationOutbox: { count: jest.fn(async (args) => (args && args.where ? caseOutbox : state.outbox)) },
    integrationInbox: { count: jest.fn(async () => state.inbox) },
    $transaction: jest.fn(async (fn) => {
      state.txCalls += 1;
      const snapshot = JSON.stringify(state.rows);
      inTx = true;
      try { return await fn(db); } catch (err) { state.rows = JSON.parse(snapshot); throw err; } finally { inTx = false; }
    }),
  };
  for (const m of MODELS) db[m] = model(m);
  return db;
}
const writes = (db) => MODELS.reduce((n, m) => n + db[m].create.mock.calls.length, 0);

// What store.loadInvoice returns for the rows the fake database holds.
const depsFor = (db, over = {}) => ({
  loadInvoice: async (_tx, id) => {
    const s = db.state.rows;
    const inv = s.invoice.find((i) => i.id === id);
    const q = s.caseQuotation.find((x) => x.id === inv.quotationId);
    const c = s.case.find((x) => x.id === inv.caseId);
    const r = s.serviceRequest.find((x) => x.id === c.serviceRequestId);
    const l = s.bitrixDealLink.find((x) => x.caseId === c.id);
    return {
      ...inv, quotation: { id: q.id, status: q.status, supersededAt: q.supersededAt, versionNumber: q.versionNumber },
      case: { id: c.id, status: c.status, closedAt: c.closedAt, referenceNumber: c.referenceNumber, serviceRequestId: c.serviceRequestId,
        bitrixDealLink: { syncStatus: l.syncStatus, profile: l.profile, categoryId: l.categoryId, bitrixDealId: l.bitrixDealId },
        serviceRequest: { id: r.id, userId: r.userId, serviceKey: r.serviceKey, referenceNumber: r.referenceNumber, bitrixLeadId: r.bitrixLeadId, patientName: r.patientName } },
    };
  },
  eligibilityProblem: orders.eligibilityProblem,
  ownedBy: orders.ownedBy,
  ...over,
});
const run = (db, options, over = {}) => lib.runSeed(db, options, { now: () => NOW, runId: RUN, deps: depsFor(db, over.deps) });

describe('arguments: a dry run is the default and --execute is the only switch', () => {
  test('no argument is a dry run; --execute asks for a write; anything else is refused', () => {
    expect(lib.parseArgs([])).toEqual({ execute: false });
    expect(lib.parseArgs(['--execute'])).toEqual({ execute: true });
    for (const bad of [['--run'], ['--execute', '--execute'], ['execute'], ['--execute=true'], ['--force']]) expect(() => lib.parseArgs(bad)).toThrow(expect.objectContaining({ name: 'SeedRefused' }));
  });
  test('the run id has a fixed, unique-per-run shape', () => {
    expect(lib.newRunId(NOW, Buffer.from([0xa1, 0xb2, 0xc3]))).toBe(RUN);
    expect(() => lib.buildRecords('bad id', NOW)).toThrow(expect.objectContaining({ code: 'run_id_invalid' }));
  });
});

describe('the planned records (exact fields)', () => {
  const r = records();

  test('synthetic admin: disabled, no password, unverified, reserved email, marked', () => {
    expect(r.admin).toEqual({
      name: 'SEED-PAYTEST Admin 20261202-A1B2C3', email: 'seed-paytest-admin-20261202-a1b2c3@example.invalid', passwordHash: null, role: 'admin', corporateReview: false,
      status: 'disabled', disabledAt: NOW, disabledReason: 'SEED-PAYTEST synthetic record: cannot sign in', disabledBy: null, emailVerifiedAt: null,
    });
  });
  test('synthetic patient: reserved email, no password, no phone, no social id', () => {
    expect(r.user).toEqual({ name: 'SEED-PAYTEST Patient 20261202-A1B2C3', email: 'seed-paytest-20261202-a1b2c3@example.invalid', isVerified: true, passwordHash: null, mobile: null, googleId: null, appleId: null, emailVerifiedAt: null });
  });
  test('request: Private Charter, reviewStatus NULL, no Lead, the SEED-PAYTEST marker and NOT the E2E-TEST one', () => {
    expect(r.request(7)).toEqual({
      userId: 7, serviceType: 'Private Charter Air Ambulance Service', serviceKey: 'privatecharter', patientName: 'SEED-PAYTEST 20261202-A1B2C3', origin: 'Mumbai, Maharashtra, India',
      destination: 'Delhi, Delhi, India', referenceNumber: 'SEED-20261202-A1B2C3', status: 'submitted', reviewStatus: null, bitrixLeadId: null, clientRequestId: null,
    });
    expect(r.request(7).patientName.startsWith('E2E-TEST')).toBe(false);
  });
  test('case copies the request and is open', () => {
    expect(r.kase(8)).toEqual({
      serviceRequestId: 8, referenceNumber: 'SEED-20261202-A1B2C3', patientName: 'SEED-PAYTEST 20261202-A1B2C3', serviceType: 'Private Charter Air Ambulance Service',
      origin: 'Mumbai, Maharashtra, India', destination: 'Delhi, Delhi, India', status: 'submitted', charterStage: null, closedAt: null,
    });
  });
  test('deal link: NO Deal id, profile test, sync status pending, nothing else', () => {
    expect(r.link(9)).toEqual({ caseId: 9, bitrixDealId: null, categoryId: null, profile: 'test', stageId: null, syncStatus: 'pending' });
  });
  test('quotation: accepted, live, clean, INR 1500.00, an EMPTY Deal id, confirmed / published by the synthetic admin and accepted by the synthetic patient', () => {
    const q = r.quotation({ caseId: 9, dealLinkId: 10, adminId: 2, userId: 3 });
    expect(q).toMatchObject({
      caseId: 9, dealLinkId: 10, bitrixDealId: '', versionNumber: 1, bitrixFileId: 'SEED-NO-FILE', storageKey: 'SEED-20261202-A1B2C3-KEY', sizeBytes: 100, scanStatus: 'clean',
      amount: '1500.00', currency: 'INR', status: 'accepted', workingSlot: null, liveSlot: 1, confirmedByAdminId: 2, publishedByAdminId: 2, decidedByUserId: 3, validUntil: null, supersededAt: null,
    });
    expect(q.contentFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(q.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect([NOW.getTime() - q.confirmedAt.getTime(), NOW.getTime() - q.publishedAt.getTime(), NOW.getTime() - q.decidedAt.getTime()]).toEqual([3000, 2000, 1000]); // confirmed < published < decided < now
  });
  test('invoice: issued, source quotation, INR 1500.00, due in 30 days, full payment only', () => {
    const i = r.invoice({ caseId: 9, quotationId: 11 });
    expect(i).toMatchObject({ caseId: 9, quotationId: 11, source: 'quotation', status: 'issued', amount: '1500.00', currency: 'INR', invoiceNumber: 'INV-SEED-20261202-A1B2C3', idempotencyKey: 'SEED-20261202-A1B2C3-INV', allowPartialPayment: false, partialPaymentAuthorizedByAdminId: null, partialPaymentAuthorizedAt: null });
    expect(i.issueDate).toEqual(NOW);
    expect(i.dueDate.getTime() - NOW.getTime()).toBe(30 * 86400000);
  });
  test('the dry-run description lists exactly seven INSERTs in dependency order', () => {
    const plan = lib.describePlan(r);
    expect(plan.map((p) => p.table)).toEqual(['admin_users', 'users', 'service_requests', 'cases', 'bitrix_deal_links', 'case_quotations', 'invoices']);
    expect(plan.map((p) => p.order)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});

describe('planned-data safety checks', () => {
  test('the real plan passes; every kind of unsafe change is refused with its own code', () => {
    expect(lib.plannedProblem(records())).toBeNull();
    const mutate = (fn) => { const r = records(); return lib.plannedProblem(fn(r)); };
    const patchUser = (patch) => (r) => ({ ...r, user: { ...r.user, ...patch } });
    expect(mutate((r) => ({ ...r, link: () => ({ ...r.link(1), bitrixDealId: '12345' }) }))).toBe('link_not_inert');
    expect(mutate((r) => ({ ...r, link: () => ({ ...r.link(1), syncStatus: 'synced' }) }))).toBe('link_not_inert');
    expect(mutate((r) => ({ ...r, link: () => ({ ...r.link(1), profile: 'actual' }) }))).toBe('link_not_inert');
    expect(mutate((r) => ({ ...r, quotation: (x) => ({ ...r.quotation(x), bitrixDealId: '12345' }) }))).toBe('quotation_deal_id_not_inert');
    expect(mutate((r) => ({ ...r, quotation: (x) => ({ ...r.quotation(x), bitrixDealId: 'SEED-X' }) }))).toBe('quotation_deal_id_not_inert');
    expect(mutate(patchUser({ name: 'E2E-TEST Patient' }))).toBe('marker_missing_or_bitrix_shareable');
    expect(mutate(patchUser({ name: 'Patient' }))).toBe('marker_missing_or_bitrix_shareable');
    expect(mutate(patchUser({ email: 'someone@gmail.com' }))).toBe('email_not_reserved_domain');
    expect(mutate(patchUser({ passwordHash: 'x' }))).toBe('patient_can_sign_in');
    expect(mutate(patchUser({ mobile: '+919999999999' }))).toBe('patient_can_sign_in');
    expect(mutate((r) => ({ ...r, admin: { ...r.admin, status: 'active' } }))).toBe('admin_can_sign_in');
    expect(mutate((r) => ({ ...r, admin: { ...r.admin, passwordHash: 'x' } }))).toBe('admin_can_sign_in');
    expect(mutate((r) => ({ ...r, request: (id) => ({ ...r.request(id), reviewStatus: 'approved' }) }))).toBe('request_matches_a_bitrix_job');
    expect(mutate((r) => ({ ...r, request: (id) => ({ ...r.request(id), bitrixLeadId: 5 }) }))).toBe('request_matches_a_bitrix_job');
    expect(mutate((r) => ({ ...r, invoice: (x) => ({ ...r.invoice(x), allowPartialPayment: true }) }))).toBe('invoice_shape_wrong');
    expect(mutate((r) => ({ ...r, invoice: (x) => ({ ...r.invoice(x), amount: '1.00' }) }))).toBe('invoice_quotation_mismatch');
  });
  test('the planned invoice passes the REAL payment eligibility rules, and each broken rule would be caught', () => {
    const sim = lib.simulatedInvoice(records(), NOW);
    expect(orders.ownedBy(sim, 1)).toBe(true);
    expect(orders.eligibilityProblem(sim, NOW)).toBeNull();
    // the same rules, broken one at a time: the plan would be refused
    expect(orders.eligibilityProblem({ ...sim, status: 'draft' }, NOW)).toBe('invoice_not_payable');
    expect(orders.eligibilityProblem({ ...sim, quotation: { ...sim.quotation, status: 'published' } }, NOW)).toBe('quotation_not_active');
    expect(orders.eligibilityProblem({ ...sim, quotation: { ...sim.quotation, supersededAt: NOW } }, NOW)).toBe('quotation_not_active');
    expect(orders.eligibilityProblem({ ...sim, currency: 'JPY' }, NOW)).toBe('currency_unsupported');
    expect(orders.eligibilityProblem({ ...sim, dueDate: new Date('2026-11-01') }, NOW)).toBe('invoice_overdue');
    expect(orders.eligibilityProblem({ ...sim, case: { ...sim.case, closedAt: NOW } }, NOW)).toBe('invoice_not_payable');
  });
});

describe('PROOF: the seeded Bitrix link and the empty quotation Deal id cannot trigger any Bitrix sync, reconciliation or inbound processing', () => {
  // A tiny evaluator for the Prisma `where` operators the sweep uses, so the REAL query is run against rows instead of being re-implemented here.
  const isObject = (v) => v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v);
  function matches(row, where) {
    return Object.entries(where).every(([key, cond]) => {
      if (key === 'AND') return cond.every((c) => matches(row, c));
      if (key === 'OR') return cond.some((c) => matches(row, c));
      return valueMatches(row ? row[key] : undefined, cond);
    });
  }
  function valueMatches(value, cond) {
    if (cond === null) return value === null || value === undefined;
    if (isObject(cond)) {
      if ('is' in cond) return value != null && matches(value, cond.is);
      if ('not' in cond) return cond.not === null ? !(value === null || value === undefined) : value !== cond.not;
      if ('in' in cond) return cond.in.includes(value);
      if ('notIn' in cond) return !cond.notIn.includes(value);
      if ('lt' in cond) return value != null && value < cond.lt;
      return value != null && matches(value, cond);
    }
    return value === cond;
  }

  const ENV_ON = { BITRIX_DEAL_PROFILE: 'test', BITRIX_SYNC_ENABLED: 'true', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', PRIVATE_CHARTER_REVIEW_WORKFLOW: 'true' }; // Bitrix switched ON
  const REF_FIELD = 'UF_CRM_1794548440549';

  // The seeded link as the database would hold it, with its Case and request (case 101).
  const seededLink = (requestOver = {}) => ({
    id: 1, caseId: 101, ...records().link(101), lastSyncedAt: null, lastAttemptAt: null, externalModifiedAt: null,
    case: { id: 101, referenceNumber: 'SEED-20261202-A1B2C3', status: 'submitted', serviceRequestId: 1, serviceRequest: { id: 1, serviceKey: 'privatecharter', reviewStatus: null, bitrixLeadId: null, ...requestOver } },
  });
  // A control: a REAL linked Deal, which the sweep must still look at (so the evaluator is not vacuous).
  const controlLink = () => ({
    id: 2, caseId: 102, bitrixDealId: '5002', profile: 'test', stageId: 'C38:NEW', externalModifiedAt: new Date('2026-11-01T00:00:00Z'), lastAttemptAt: null,
    case: { id: 102, referenceNumber: 'HC-PC-2', status: 'submitted', serviceRequestId: 2, serviceRequest: { id: 2, serviceKey: 'privatecharter', reviewStatus: 'in_review', bitrixLeadId: null, patientName: 'Asha Rao' } },
  });

  let table; let prisma; let api; let log; let queriedWhere;
  const sweep = () => reconcileDeals({ prisma, api, env: ENV_ON, log, now: () => NOW.getTime() });
  beforeEach(() => {
    table = []; queriedWhere = [];
    prisma = {
      requestEvent: { findMany: async () => [] },
      bitrixDealLink: { findMany: jest.fn(async ({ where }) => { queriedWhere.push(where); return table.filter((row) => matches(row, where)); }), update: jest.fn(async () => ({})) },
      integrationInbox: { create: jest.fn(async () => ({})) },
    };
    log = { warn: jest.fn(), error: jest.fn() };
    api = { getDeal: jest.fn(async (id) => ({ status: 'ok', deal: { ID: id, CATEGORY_ID: '38', STAGE_ID: 'C38:EXECUTING', DATE_MODIFY: '2026-12-01T10:00:00+00:00', [REF_FIELD]: 'HC-PC-2', UF_CRM_1775637288921: 'Asha Rao' } })) };
  });

  test('control: with Bitrix ON the sweep DOES read a link that has a Deal id (the evaluator is not vacuous)', async () => {
    table = [controlLink()];
    await sweep();
    expect(api.getDeal).toHaveBeenCalledTimes(1);
    expect(api.getDeal).toHaveBeenCalledWith('5002', expect.anything());
  });
  test('the reconcile sweep never selects the seeded link: no Bitrix read, no link update, no inbox event (Bitrix ON)', async () => {
    table = [seededLink()];
    expect(await sweep()).toEqual({ active: true, checked: 0, queued: 0 });
    expect(api.getDeal).not.toHaveBeenCalled();
    expect(prisma.bitrixDealLink.update).not.toHaveBeenCalled();
    expect(prisma.integrationInbox.create).not.toHaveBeenCalled();
    expect(queriedWhere.length).toBeGreaterThan(0); // the real query ran
    for (const where of queriedWhere) expect(where.bitrixDealId).toEqual({ not: null });
  });
  test('even in the WORST case (a request in the review workflow, so every other condition matches) the NULL Deal id alone keeps the link out of the sweep', async () => {
    table = [seededLink({ reviewStatus: 'in_review' })];
    expect(await sweep()).toEqual({ active: true, checked: 0, queued: 0 });
    expect(api.getDeal).not.toHaveBeenCalled();
  });
  test('next to a real linked Deal, only the real one is read', async () => {
    table = [seededLink({ reviewStatus: 'in_review' }), controlLink()];
    await sweep();
    expect(api.getDeal.mock.calls.map((c) => c[0])).toEqual(['5002']);
    expect(prisma.integrationInbox.create.mock.calls.every(([arg]) => arg.data.entityId === '5002')).toBe(true);
  });

  test('the quotation Deal check (the only place a quotation\'s Deal id could reach Bitrix) stops at "deal_not_linked" before any call, for the seeded rows', async () => {
    const q = records().quotation({ caseId: 101, dealLinkId: 1, adminId: 1, userId: 1 });
    const link = seededLink();
    const getDeal = jest.fn();
    const deps = { prisma: { bitrixDealLink: { findUnique: jest.fn(async () => link) } }, api: { getDeal }, env: ENV_ON };
    const profile = resolveProfile(ENV_ON);
    for (const serviceKey of ['privatecharter', 'commercialair_stretcher']) {
      expect(await checkDeal(deps, profile, { ...q, caseId: 101 }, { caseRecord: link.case, serviceKey, commercial: serviceKey !== 'privatecharter' })).toEqual({ problem: 'deal_not_linked' });
    }
    expect(getDeal).not.toHaveBeenCalled();
    // a link that DID have an id would still not match the empty snapshot
    const other = { prisma: { bitrixDealLink: { findUnique: async () => ({ ...link, bitrixDealId: '5002' }) } }, api: { getDeal }, env: ENV_ON };
    expect(await checkDeal(other, profile, q, { caseRecord: link.case, serviceKey: 'privatecharter', commercial: false })).toEqual({ problem: 'deal_not_linked' });
    expect(getDeal).not.toHaveBeenCalled();
  });

  test('inbound: an event can only name a Deal id of 1 to 18 digits, so it can never name the empty snapshot, and a link is found only BY a non-null Deal id', () => {
    const literal = /const DEAL_ID = (\/.+\/);/.exec(read('src/modules/bitrix/bitrix-inbound.controller.js'));
    expect(literal).not.toBeNull();
    const pattern = new Function(`return ${literal[1]}`)(); // eslint-disable-line no-new-func
    expect(pattern.test('')).toBe(false);
    expect(pattern.test('0')).toBe(false);
    expect(pattern.test('5002')).toBe(true);
    expect(lib.DEAL_ID.test('')).toBe(false);
    expect(code('src/modules/bitrix/deal-inbox.service.js')).toMatch(/bitrixDealLink\.findUnique\(\{\s*where:\s*\{\s*bitrixDealId:\s*claim\.dealId\s*\}/); // looked up BY the event's Deal id
    // the unlinked-events counters join on equality (NULL never equals anything), never on a NULL-safe comparison
    for (const f of ['src/modules/bitrix/deal-inbox.store.js', 'src/modules/bitrix/deal-review.js']) expect(read(f)).toContain('l.bitrix_deal_id = i.entity_id');
    for (const f of ['src/modules/bitrix/deal-inbox.store.js', 'src/modules/bitrix/deal-review.js']) expect(code(f)).not.toMatch(/bitrix_deal_id\s*<=>/);
  });

  test('a Deal is only ever CREATED from an integration_outbox event, and the seed writes none', () => {
    expect(code('scripts/lib/seed-dev-payable-invoice.js')).not.toMatch(/integrationOutbox\.(create|update|upsert|delete)|integrationInbox\.(create|update|upsert|delete)/);
  });
});

describe('runSeed: a dry run writes nothing', () => {
  test('it checks, prints the plan and the (read-only) integration counts, and touches no table', async () => {
    const db = fakeDb({ outbox: 3, inbox: 5 });
    const result = await run(db, { execute: false });
    expect(result).toMatchObject({ executed: false, runId: RUN, integrationRows: { outbox: 3, inbox: 5 } });
    expect(result.plan).toHaveLength(7);
    expect(writes(db)).toBe(0);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe('runSeed: refusals write nothing', () => {
  test.each([
    ['the database is not humancare_worldwide_dev', { dbName: 'humancare_dev' }, 'database_not_humancare_worldwide_dev'],
    ['the database is the test database', { dbName: 'humancare_test' }, 'database_not_humancare_worldwide_dev'],
    ['the database is production', { dbName: 'humancare_production' }, 'database_not_humancare_worldwide_dev'],
    ['a seed admin already exists', { existing: { adminUser: true } }, 'seed_records_already_exist'],
    ['a seed patient already exists', { existing: { user: true } }, 'seed_records_already_exist'],
    ['a seed request already exists', { existing: { serviceRequest: true } }, 'seed_records_already_exist'],
  ])('%s', async (_name, opts, expected) => {
    for (const execute of [false, true]) {
      const db = fakeDb(opts);
      await expect(run(db, { execute })).rejects.toMatchObject({ name: 'SeedRefused', code: expected });
      expect(writes(db)).toBe(0);
      expect(db.$transaction).not.toHaveBeenCalled();
    }
  });
  test('the database identity is unreadable: refused', async () => {
    const db = fakeDb();
    db.$queryRaw.mockRejectedValue(new Error('connection lost'));
    await expect(run(db, { execute: true })).rejects.toMatchObject({ code: 'database_identity_unreadable' });
    expect(writes(db)).toBe(0);
  });
  test('a plan the REAL payment rules would refuse is refused before anything is read or written', async () => {
    const db = fakeDb();
    await expect(run(db, { execute: true }, { deps: { eligibilityProblem: () => 'invoice_overdue' } })).rejects.toMatchObject({ code: 'planned_invoice_not_payable_invoice_overdue' });
    expect(writes(db)).toBe(0);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

describe('runSeed --execute: ONE transaction, seven INSERTs in order, then self-checks', () => {
  test('success: exactly one transaction, the seven creates in dependency order, ids only, correct foreign keys', async () => {
    const db = fakeDb();
    const result = await run(db, { execute: true });
    expect(db.state.txCalls).toBe(1);
    expect(db.state.order).toEqual(MODELS);
    expect(writes(db)).toBe(7);
    expect(result.executed).toBe(true);
    expect(result.created).toEqual({ adminId: 1, userId: 1, requestId: 1, caseId: 1, dealLinkId: 1, quotationId: 1, invoiceId: 1 });
    const rows = db.state.rows;
    expect(rows.serviceRequest[0].userId).toBe(rows.user[0].id);
    expect(rows.case[0].serviceRequestId).toBe(rows.serviceRequest[0].id);
    expect(rows.bitrixDealLink[0]).toMatchObject({ caseId: rows.case[0].id, bitrixDealId: null, profile: 'test', syncStatus: 'pending' });
    expect(rows.caseQuotation[0]).toMatchObject({ caseId: rows.case[0].id, dealLinkId: rows.bitrixDealLink[0].id, bitrixDealId: '', confirmedByAdminId: rows.adminUser[0].id, decidedByUserId: rows.user[0].id });
    expect(rows.invoice[0]).toMatchObject({ caseId: rows.case[0].id, quotationId: rows.caseQuotation[0].id });
  });
  test('it never creates anything outside the seven models and never updates or deletes (the fake database has no such methods)', async () => {
    const db = fakeDb();
    await run(db, { execute: true });
    for (const m of MODELS) for (const method of ['update', 'updateMany', 'upsert', 'delete', 'deleteMany']) expect(db[m][method]).toBeUndefined();
    expect(db.integrationOutbox.create).toBeUndefined();
    expect(db.integrationInbox.create).toBeUndefined();
  });
  test('the stored invoice failing the real rules rolls ALL seven rows back and reports a code only', async () => {
    const db = fakeDb();
    let calls = 0;
    const eligibilityProblem = (inv, now) => { calls += 1; return calls === 1 ? orders.eligibilityProblem(inv, now) : 'invoice_overdue'; }; // 1st call = the plan, 2nd = the stored invoice
    await expect(run(db, { execute: true }, { deps: { eligibilityProblem } })).rejects.toMatchObject({ code: 'invoice_not_payable_invoice_overdue' });
    expect(MODELS.map((m) => db.state.rows[m].length)).toEqual([0, 0, 0, 0, 0, 0, 0]); // rolled back
  });
  test('an invoice that does not belong to the patient rolls everything back', async () => {
    const db = fakeDb();
    let calls = 0;
    const ownedBy = (inv, userId) => { calls += 1; return calls === 1 ? orders.ownedBy(inv, userId) : false; }; // 1st = the plan, 2nd = the stored invoice
    await expect(run(db, { execute: true }, { deps: { ownedBy } })).rejects.toMatchObject({ code: 'invoice_not_owned_by_patient' });
    expect(MODELS.map((m) => db.state.rows[m].length)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });
  test('any integration_outbox / integration_inbox row appearing because of the seed rolls everything back', async () => {
    const db = fakeDb({ triggerOutbox: true });
    await expect(run(db, { execute: true })).rejects.toMatchObject({ code: 'integration_rows_created' });
    expect(MODELS.map((m) => db.state.rows[m].length)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    const db2 = fakeDb({ caseOutbox: 1 });
    await expect(run(db2, { execute: true })).rejects.toMatchObject({ code: 'integration_rows_created' });
  });
  test('the checks are repeated under the transaction: a record that appeared in between is refused and nothing is written', async () => {
    const db = fakeDb();
    let reads = 0;
    db.user.findFirst.mockImplementation(async () => { reads += 1; return reads >= 2 ? { id: 5 } : null; }); // absent for the first read, present inside the transaction
    await expect(run(db, { execute: true })).rejects.toMatchObject({ code: 'seed_records_already_exist' });
    expect(writes(db)).toBe(0);
  });
});

describe('static checks of the seed source', () => {
  const lt = code('scripts/lib/seed-dev-payable-invoice.js');
  const entry = code('scripts/seed-dev-payable-invoice.js');

  test('the library creates exactly the seven models, in order, and nothing else', () => {
    expect([...lt.matchAll(/tx\.(\w+)\.create\(/g)].map((m) => m[1])).toEqual(MODELS);
    expect(lt).not.toMatch(/\b(db|tx)\.\w+\.(update|updateMany|upsert|delete|deleteMany)\(|\$executeRaw|\$queryRawUnsafe|\$executeRawUnsafe/); // (crypto's hash.update is not a database write)
    expect(lt.match(/\$queryRaw`[^`]*`/g)).toEqual(['$queryRaw`SELECT DATABASE() AS db`']); // the only raw SQL, and it is a read
  });
  test('it never touches payments, audit logs, sessions, integration tables (beyond COUNTs), Razorpay, Bitrix or the network', () => {
    expect(lt).not.toMatch(/\.(payment|auditLog|authSession|session|corporateSession|integrationOutbox|integrationInbox)\.(create|update|upsert|delete)/);
    expect(lt).not.toMatch(/fetch\(|require\('https?'\)|razorpay|createSession|signAccessToken|jsonwebtoken|\bjwt\b/i);
    expect(lt).not.toMatch(/require\('[^']*(bitrix[^']*api|bitrix-deal|razorpay\.api|auth\.service|session\.service)/);
    expect(lt.match(/integrationOutbox\.\w+|integrationInbox\.\w+/g).sort()).toEqual(['integrationInbox.count', 'integrationOutbox.count', 'integrationOutbox.count']);
  });
  test('writes happen only inside db.$transaction', () => {
    expect((lt.match(/\$transaction\(/g) || []).length).toBe(1);
    const beforeTx = lt.slice(0, lt.indexOf('$transaction('));
    expect(beforeTx).not.toMatch(/\.create\(/);
  });
  test('the entry script: dry run unless --execute, dev runner guards first, no job or worker, no printed value, never writes the env file', () => {
    expect(entry).toContain('lib.parseArgs(argv)');
    expect(entry.indexOf('runner.runnerProblems(env)')).toBeLessThan(entry.indexOf("require('../src/db/prisma')")); // refused before Prisma is even loaded
    expect(entry).toContain('runner.buildDevPaymentsEnv');
    expect(entry).not.toMatch(/src\/worker|src\/jobs|job-runner|require\('\.\.\/src\/app'\)|app\.listen/);
    expect(entry).not.toMatch(/writeFile|appendFile|unlink|rmSync|renameSync/);
    expect(entry).not.toMatch(/process\.env\.(DATABASE_URL|RAZORPAY_[A-Z_]+|JWT_[A-Z_]+|BITRIX[A-Z0-9_]*)|env\.(DATABASE_URL|RAZORPAY_[A-Z_]+|JWT_[A-Z_]+)/);
  });
  test('the dev runner rules it reuses still pin the database to humancare_worldwide_dev and force Bitrix off', () => {
    expect(lib.REQUIRED_DATABASE).toBe('humancare_worldwide_dev');
    const runner = require('../../scripts/lib/dev-payments-runner');
    const env = runner.buildDevPaymentsEnv({ BITRIX_SYNC_ENABLED: 'true', QUOTATION_AUTO_PUBLISH: 'true', BITRIX24_WEBHOOK_URL: 'https://fake.invalid/' });
    expect(env).toMatchObject({ BITRIX_SYNC_ENABLED: 'false', QUOTATION_AUTO_PUBLISH: 'false', BITRIX24_WEBHOOK_URL: '' });
  });
});
