/* global describe, test, expect, jest, beforeEach */
// Production Commercial WHEELCHAIR medical-report auto-share: configuration, Admin gate, service isolation, eligibility (the REAL commercialCandidates
// where-clause evaluated against synthetic rows), the authorizeShare hand-off and the document-job wiring. No database, no network.
jest.mock('../../src/db/prisma', () => ({ prisma: { $transaction: jest.fn() } }));
jest.mock('../../src/middleware/upload.middleware', () => ({ UPLOAD_DIR: require('os').tmpdir() }));

const fs = require('fs');
const path = require('path');
const { prisma } = require('../../src/db/prisma');
const auto = require('../../src/modules/bitrix/deal-document-auto-share');
const service = require('../../src/modules/bitrix/deal-document.service');

const S = 'commercialair_stretcher';
const W = 'commercialair_wheelchair';
const PC = 'privatecharter';
const SW = 'BITRIX_COMMERCIAL_WHEELCHAIR_DOCUMENT_AUTO_SHARE_ENABLED';
const AD = 'BITRIX_COMMERCIAL_WHEELCHAIR_DOCUMENT_AUTO_SHARE_ADMIN_ID';
const SS = 'BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ENABLED';
const SA = 'BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ADMIN_ID';
const DOCS = 'BITRIX_COMMERCIAL_DOCUMENTS_ENABLED';
const ON = { BITRIX_SYNC_ENABLED: 'true', BITRIX_DEAL_PROFILE: 'actual', BITRIX_COMMERCIAL_E2E_RUN_ID: 'RUN-20261127-001', BITRIX24_WEBHOOK_URL: 'https://portal.invalid/rest/1/not-a-token/', [DOCS]: 'true' };
const WENV = { ...ON, NODE_ENV: 'production', DATABASE_URL: 'mysql://u:p@db.example.com:3306/humancare_prod', [SW]: 'true', [AD]: '2' };
const NOW = new Date('2026-11-26T10:00:00Z');
const W_CUTOFF = 'BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM';
const S_CUTOFF = 'BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM';
const OLD_CUTOFF = '2026-01-01T00:00:00.000Z';

const row = (over = {}) => ({
  id: 31, serviceRequestId: 61, serviceKey: W, patientName: 'E2E-TEST RUN-20261127-001', type: 'Medical Report', scanStatus: 'clean', sha256: 'b'.repeat(64), uploadedByUserId: 12, shares: 0,
  createdAt: new Date('2026-11-20T00:00:00.000Z'), caseStatus: 'submitted', requestStatus: 'submitted', bitrixLeadId: null, link: { profile: 'actual', categoryId: '0', bitrixDealId: '9001' }, ...over,
});

// Evaluates exactly the Prisma where-clause commercialCandidates builds, against flat synthetic rows.
const matches = (r, where) => {
  const link = where.case.is.bitrixDealLink.is;
  const req = where.case.is.serviceRequest.is;
  if (r.type !== where.type || r.scanStatus !== where.scanStatus) return false;
  if (where.sha256.not === null && r.sha256 == null) return false;
  if (where.uploadedByUserId.not === null && r.uploadedByUserId == null) return false;
  if (where.dealShares.none && r.shares > 0) return false;
  if (where.case.is.status.notIn.includes(r.caseStatus)) return false;
  if (!r.link || r.link.profile !== link.profile || r.link.categoryId !== link.categoryId || r.link.bitrixDealId == null) return false;
  // The activation cutoff (production-data mode) arrives either flat (one group) or as OR groups, each with its own serviceKey list and optional createdAt.gte.
  const scope = (req.OR || [req]).find((g) => g.serviceKey.in.includes(r.serviceKey) && (!g.createdAt || r.createdAt.getTime() >= g.createdAt.gte.getTime()));
  if (!scope || req.status.notIn.includes(r.requestStatus) || r.bitrixLeadId !== req.bitrixLeadId) return false;
  if (req.id && !req.id.in.includes(r.serviceRequestId)) return false;
  if (req.patientName && !String(r.patientName || '').startsWith(req.patientName.startsWith)) return false;
  return true;
};

let rows; let admin; let log; let authorize; let db;
beforeEach(() => {
  rows = [row()];
  admin = { id: 2, role: 'admin', status: 'active', disabledAt: null, lockedUntil: null };
  log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  authorize = jest.fn(async ({ documentId }) => ({ alreadyAuthorized: false, share: { id: documentId * 10 } }));
  db = {
    adminUser: { findUnique: jest.fn(async () => (admin ? { ...admin } : null)) },
    requestDocument: { findMany: jest.fn(async () => []) },
    document: {
      findMany: jest.fn(async ({ where }) => rows.filter((r) => matches(r, where)).map((r) => ({ id: r.id, case: { serviceRequestId: r.serviceRequestId } }))),
    },
  };
});
const sweep = (env = WENV, extra = {}) => auto.sweepCommercialWheelchairAutoShare({ prisma: db, env, log, now: () => NOW, authorize, ...extra });
const sweepS = (env, extra = {}) => auto.sweepCommercialStretcherAutoShare({ prisma: db, env, log, now: () => NOW, authorize, ...extra });

describe('exported constants', () => {
  test('names are exact', () => {
    expect(auto).toMatchObject({ WHEELCHAIR_SERVICE_KEY: W, PRODUCTION_WHEELCHAIR_SWITCH: SW, PRODUCTION_WHEELCHAIR_ADMIN_ID: AD });
  });
});

describe('configuration', () => {
  test('off by default', () => {
    expect(auto.readProductionWheelchairSettings({})).toEqual({ problem: 'switch_off' });
    expect(auto.readProductionWheelchairSettings({ [AD]: '2' })).toEqual({ problem: 'switch_off' });
  });
  test.each([['TRUE'], ['1'], ['yes'], ['false'], ['']])('switch value %j is rejected', (value) => {
    expect(auto.readProductionWheelchairSettings({ [SW]: value, [AD]: '2' })).toEqual({ problem: 'switch_off' });
  });
  test('the Stretcher switch does not turn Wheelchair on', () => {
    expect(auto.readProductionWheelchairSettings({ [SS]: 'true', [SA]: '2' })).toEqual({ problem: 'switch_off' });
  });
  test('missing Admin id is rejected', () => {
    expect(auto.readProductionWheelchairSettings({ [SW]: 'true' })).toEqual({ problem: 'admin_id_missing_or_invalid' });
  });
  test.each([[''], ['0'], ['-1'], ['2.5'], ['abc'], ['02'], [' 2'], ['12345678901']])('Admin id %j is rejected', (value) => {
    expect(auto.readProductionWheelchairSettings({ [SW]: 'true', [AD]: value })).toEqual({ problem: 'admin_id_missing_or_invalid' });
  });
  test('Admin id 2 is accepted; NODE_ENV and DATABASE_URL are never consulted', () => {
    expect(auto.readProductionWheelchairSettings({ [SW]: 'true', [AD]: '2' })).toEqual({ settings: { adminId: 2 } });
    expect(auto.readProductionWheelchairSettings(WENV)).toEqual({ settings: { adminId: 2 } });
  });
  test('disabled by default through the sweep: nothing queried, nothing authorized', async () => {
    expect(await sweep(ON)).toEqual({ outcome: 'disabled', code: 'switch_off', results: [] });
    expect(db.document.findMany).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
  });
  test('the existing Commercial documents capability, master switch and actual profile still gate it', async () => {
    for (const env of [{ ...WENV, [DOCS]: 'false' }, { ...WENV, BITRIX_SYNC_ENABLED: 'false' }, { ...WENV, BITRIX_DEAL_PROFILE: 'test' }]) {
      expect(await sweep(env)).toMatchObject({ outcome: 'disabled', code: 'documents_share_switched_off' });
    }
    expect(authorize).not.toHaveBeenCalled();
  });
});

describe('designated Admin is revalidated on every sweep', () => {
  test.each([
    ['missing', null, 'admin_not_found'],
    ['wrong role', { role: 'staff' }, 'admin_role_not_admin'],
    ['inactive', { status: 'inactive' }, 'admin_not_active'],
    ['disabled', { disabledAt: new Date('2026-01-01') }, 'admin_disabled'],
    ['locked', { lockedUntil: new Date('2026-11-26T11:00:00Z') }, 'admin_locked'],
  ])('%s Admin is rejected', async (_n, patch, code) => {
    admin = patch === null ? null : { ...admin, ...patch };
    expect(await sweep()).toMatchObject({ outcome: 'disabled', code });
    expect(db.document.findMany).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
  });
  test('an expired lock is accepted, and a valid active Admin is accepted', async () => {
    admin.lockedUntil = new Date('2026-11-26T09:00:00Z');
    expect(await sweep()).toMatchObject({ outcome: 'done' });
    expect(db.adminUser.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 2 } }));
  });
  test('checked again on every run', async () => {
    await sweep(); await sweep();
    expect(db.adminUser.findUnique).toHaveBeenCalledTimes(2);
    admin.status = 'inactive';
    expect(await sweep()).toMatchObject({ code: 'admin_not_active' });
  });
});

describe('service isolation', () => {
  test('the shared query is asked for commercialair_wheelchair only', async () => {
    await sweep(WENV, { requestIds: [61], limit: 5 });
    const arg = db.document.findMany.mock.calls[0][0];
    expect(arg.where.case.is.serviceRequest.is.serviceKey).toEqual({ in: [W] });
    expect(arg.where.case.is.serviceRequest.is.id).toEqual({ in: [61] });
    expect(arg.take).toBe(5);
  });
  test('default limit is SWEEP_LIMIT', async () => {
    await sweep();
    expect(db.document.findMany.mock.calls[0][0].take).toBe(auto.SWEEP_LIMIT);
  });
  test('Stretcher and Private Charter documents are never selected or authorized; Private Charter tables are never queried', async () => {
    rows = [row({ id: 1, serviceKey: S }), row({ id: 2, serviceKey: PC }), row({ id: 3, serviceKey: W })];
    const result = await sweep();
    expect(result.results.map((r) => r.documentId)).toEqual([3]);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(db.requestDocument.findMany).not.toHaveBeenCalled();
  });
  test('Stretcher sweep never selects Wheelchair documents', async () => {
    rows = [row({ id: 1, serviceKey: S }), row({ id: 3, serviceKey: W })];
    const result = await sweepS({ ...WENV, [SS]: 'true', [SA]: '2' });
    expect(result.results.map((r) => r.documentId)).toEqual([1]);
  });
  test('the switches are independent', async () => {
    rows = [row({ id: 1, serviceKey: S }), row({ id: 3, serviceKey: W })];
    const stretcherOnly = { ...WENV, [SW]: 'false', [SS]: 'true', [SA]: '2' };
    expect(await sweep(stretcherOnly)).toMatchObject({ code: 'switch_off' });
    expect((await sweepS(stretcherOnly)).results.map((r) => r.documentId)).toEqual([1]);
    const wheelchairOnly = { ...WENV, [SS]: 'false' };
    expect(await sweepS(wheelchairOnly)).toMatchObject({ code: 'switch_off' });
    expect((await sweep(wheelchairOnly)).results.map((r) => r.documentId)).toEqual([3]);
  });
  test('both switches on: both isolated sweeps run, each authorizing only its own documents', async () => {
    rows = [row({ id: 1, serviceKey: S }), row({ id: 3, serviceKey: W })];
    const both = { ...WENV, [SS]: 'true', [SA]: '2' };
    await sweepS(both); await sweep(both);
    expect(authorize.mock.calls.map(([a]) => a.documentId)).toEqual([1, 3]);
  });
});

describe('document eligibility (the real where-clause)', () => {
  const ids = async () => (await sweep()).results.map((r) => r.documentId);
  test('a clean Medical Report is eligible', async () => { expect(await ids()).toEqual([31]); });
  test.each([
    ['infected', { scanStatus: 'infected' }],
    ['pending scan', { scanStatus: 'pending' }],
    ['rejected / superseded (scan not clean)', { scanStatus: 'rejected' }],
    ['another document type', { type: 'Passport' }],
    ['missing checksum', { sha256: null }],
    ['no recorded patient upload', { uploadedByUserId: null }],
    ['no Deal link', { link: null }],
    ['wrong Bitrix profile', { link: { profile: 'test', categoryId: '0', bitrixDealId: '9001' } }],
    ['wrong category', { link: { profile: 'actual', categoryId: '38', bitrixDealId: '9001' } }],
    ['missing Bitrix Deal ID', { link: { profile: 'actual', categoryId: '0', bitrixDealId: null } }],
    ['completed Case', { caseStatus: 'completed' }],
    ['cancelled Case', { caseStatus: 'cancelled' }],
    ['completed request', { requestStatus: 'completed' }],
    ['cancelled request', { requestStatus: 'cancelled' }],
    ['an existing share', { shares: 1 }],
    ['a REVOKED share (still a share row)', { shares: 1 }],
    ['a request with a Lead', { bitrixLeadId: 4 }],
  ])('%s is excluded and never authorized', async (_n, patch) => {
    rows = [row(patch)];
    expect(await ids()).toEqual([]);
    expect(authorize).not.toHaveBeenCalled();
  });
  test('the query itself demands every guard', async () => {
    await sweep();
    const { where } = db.document.findMany.mock.calls[0][0];
    expect(where).toMatchObject({ type: 'Medical Report', scanStatus: 'clean', sha256: { not: null }, uploadedByUserId: { not: null }, dealShares: { none: {} } });
    expect(where.case.is.bitrixDealLink.is).toEqual({ profile: 'actual', categoryId: '0', bitrixDealId: { not: null } });
    expect(where.case.is.status).toEqual({ notIn: ['completed', 'cancelled'] });
    expect(where.case.is.serviceRequest.is.status).toEqual({ notIn: ['completed', 'cancelled'] });
  });
});

describe('authorization hand-off', () => {
  test('uses authorizeShare with request, document, Admin, automation: true and env', async () => {
    await sweep();
    expect(authorize).toHaveBeenCalledWith({ requestId: 61, documentId: 31, adminId: 2, automation: true, env: WENV });
  });
  test('shared / already shared / revoked outcomes are reported, a revoked one is never recreated here', async () => {
    rows = [row({ id: 1 }), row({ id: 2 }), row({ id: 3 })];
    authorize.mockResolvedValueOnce({ alreadyAuthorized: false, share: { id: 5 } })
      .mockResolvedValueOnce({ alreadyAuthorized: true, revoked: true, share: { id: 6 } })
      .mockResolvedValueOnce({ alreadyAuthorized: true, share: { id: 7 } });
    expect((await sweep()).results).toEqual([
      { documentId: 1, outcome: 'shared', shareId: 5 }, { documentId: 2, outcome: 'revoked_by_admin', shareId: 6 }, { documentId: 3, outcome: 'already_shared', shareId: 7 },
    ]);
  });
  test('refusals and errors are contained per document; later documents still run', async () => {
    rows = [row({ id: 1 }), row({ id: 2 }), row({ id: 3 }), row({ id: 4 })];
    authorize.mockRejectedValueOnce(Object.assign(new Error('x'), { statusCode: 409, publicCode: 'document_not_clean' }))
      .mockRejectedValueOnce(Object.assign(new Error('x'), { statusCode: 409, publicCode: 'no_deal_link' }))
      .mockRejectedValueOnce(new Error('secret-detail'))
      .mockResolvedValueOnce({ alreadyAuthorized: false, share: { id: 9 } });
    const { results } = await sweep();
    expect(results.map((r) => r.outcome)).toEqual(['refused', 'not_ready', 'error', 'shared']);
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('secret-detail');
  });
  test('a database failure never throws', async () => {
    db.document.findMany.mockRejectedValueOnce(new Error('db down'));
    expect(await sweep()).toMatchObject({ outcome: 'error', results: [] });
    db.adminUser.findUnique.mockRejectedValueOnce(new Error('db down'));
    expect(await sweep()).toMatchObject({ outcome: 'error', results: [] });
  });
});

describe('document job wiring', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
  const code = (rel) => read(rel).split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');

  test('source order: development, Stretcher, Wheelchair, then the worker; interval unchanged', () => {
    expect(code('src/jobs/bitrix-deal-document.job.js')).toMatch(/await sweepAutoShare\(\);[\s\S]*await sweepCommercialStretcherAutoShare\(\);[\s\S]*await sweepCommercialWheelchairAutoShare\(\);[\s\S]*return runDealDocumentWorker\(\)/);
  });

  test('the job calls all three sweeps and the worker, and returns the worker result', async () => {
    jest.resetModules();
    const calls = [];
    jest.doMock('../../src/modules/bitrix/deal-document-worker.service', () => ({ runDealDocumentWorker: jest.fn(async () => { calls.push('worker'); return { ok: 1 }; }) }));
    jest.doMock('../../src/modules/bitrix/deal-document-auto-share', () => ({
      sweep: jest.fn(async () => { calls.push('dev'); }),
      sweepCommercialStretcherAutoShare: jest.fn(async () => { calls.push('stretcher'); }),
      sweepCommercialWheelchairAutoShare: jest.fn(async () => { calls.push('wheelchair'); }),
    }));
    const job = require('../../src/jobs/bitrix-deal-document.job');
    expect(job).toMatchObject({ name: 'bitrix-deal-document', intervalMs: 30000, runOnStart: false });
    expect(await job.run()).toEqual({ ok: 1 });
    expect(calls).toEqual(['dev', 'stretcher', 'wheelchair', 'worker']);
    jest.dontMock('../../src/modules/bitrix/deal-document-worker.service');
    jest.dontMock('../../src/modules/bitrix/deal-document-auto-share');
  });

  test('the real sweeps never throw, so a disabled or failing Wheelchair sweep cannot stop the worker', async () => {
    await expect(auto.sweepCommercialWheelchairAutoShare({ prisma: undefined, env: WENV, log })).resolves.toMatchObject({ outcome: 'error' });
    await expect(auto.sweepCommercialWheelchairAutoShare({ prisma: db, env: {}, log })).resolves.toMatchObject({ outcome: 'disabled' });
  });

  test('the module source calls commercialCandidates with an explicit Wheelchair-only list and does not duplicate the query', () => {
    const text = code('src/modules/bitrix/deal-document-auto-share.js');
    expect(text).toMatch(/services: \[WHEELCHAIR_SERVICE_KEY\]/);
    expect((text.match(/prisma\.document\.findMany/g) || []).length).toBe(1);
  });
});

describe('the administrator is revalidated between sweeps', () => {
  test('valid on the first sweep, locked before the second: the second authorizes nothing new', async () => {
    rows = [row({ id: 1 })];
    expect((await sweep()).results.map((r) => r.documentId)).toEqual([1]);
    rows = [row({ id: 2 })]; // a new eligible document arrives
    admin.lockedUntil = new Date('2026-11-26T11:00:00Z'); // locked after NOW
    expect(await sweep()).toMatchObject({ outcome: 'disabled', code: 'admin_locked', results: [] });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize).not.toHaveBeenCalledWith(expect.objectContaining({ documentId: 2 }));
  });
});

describe('the production-data gate: candidate query and real authorization agree', () => {
  const PROD_DATA = { ...WENV, BITRIX_PRODUCTION_DATA_ENABLED: 'true', [W_CUTOFF]: OLD_CUTOFF };
  const DEV = { ...ON, NODE_ENV: 'development', DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev', [SW]: 'true', [AD]: '2' };
  const patient = (name) => [row({ patientName: name })];

  test.each([
    ['production with BITRIX_PRODUCTION_DATA_ENABLED=true: an ordinary synthetic name is a candidate', PROD_DATA, 'Synthetic Patient One', true],
    ['production without the flag: only the marked name', WENV, 'Synthetic Patient One', false],
    ['production with the flag false: only the marked name', { ...WENV, BITRIX_PRODUCTION_DATA_ENABLED: 'false' }, 'Synthetic Patient One', false],
    ['production without the flag: a marked name is a candidate', WENV, 'E2E-TEST RUN-20261127-001', true],
    ['non-production: a marked name is a candidate', DEV, 'E2E-TEST RUN-20261127-001', true],
    ['non-production: an unmarked name is not', DEV, 'Synthetic Patient One', false],
    ['production flag on a development database is not production data', { ...PROD_DATA, DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev' }, 'Synthetic Patient One', false],
  ])('%s', async (_n, env, name, expected) => {
    rows = patient(name);
    expect((await sweep(env)).results.map((r) => r.documentId)).toEqual(expected ? [31] : []);
  });

  test('the query asks for the marker exactly when authorizeShare would (testMarkerProblem)', async () => {
    await sweep(WENV);
    expect(db.document.findMany.mock.calls[0][0].where.case.is.serviceRequest.is.patientName).toEqual({ startsWith: 'E2E-TEST' });
    await sweep(PROD_DATA);
    expect(db.document.findMany.mock.calls[1][0].where.case.is.serviceRequest.is).not.toHaveProperty('patientName');
  });
});

// The REAL authorizeShare (deal-document.service.js) on a small in-memory transaction: no Bitrix client is even imported by this path, and there is no database.
describe('Wheelchair through the REAL authorizeShare (in-memory)', () => {
  const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64, 0x20)]);
  const SHA = 'b'.repeat(64);
  const PROD_DATA = { ...WENV, BITRIX_PRODUCTION_DATA_ENABLED: 'true', [W_CUTOFF]: OLD_CUTOFF };
  let world; let readFile; let realDb;

  const doc = (over = {}) => ({ id: 31, caseId: 7, type: 'Medical Report', name: 'synthetic-report.pdf', fileUrl: 'case-documents/synthetic.pdf', fileSizeBytes: PDF.length, sha256: SHA, scanStatus: 'clean', uploadedByUserId: 12, ...over });
  const build = ({ request = {}, caseRecord = {}, link = {}, documents = [doc()] } = {}) => {
    world = {
      request: { id: 61, userId: 12, serviceKey: W, referenceNumber: 'REQ-1061', status: 'submitted', reviewStatus: null, bitrixLeadId: null, patientName: 'E2E-TEST RUN-20261127-001', ...request },
      caseRecord: { id: 7, referenceNumber: 'REQ-1061', serviceRequestId: 61, status: 'submitted', ...caseRecord },
      link: { id: 5, caseId: 7, bitrixDealId: '9001', categoryId: '0', profile: 'actual', fileLockedBy: null, ...link },
      documents: new Map(documents.map((d) => [d.id, d])), shares: [], events: [], audit: [], requestEvents: [],
    };
  };
  const tx = {
    $queryRaw: async () => [],
    serviceRequest: { findUnique: async () => ({ ...world.request }) },
    case: { findUnique: async () => ({ ...world.caseRecord, serviceRequest: world.request, bitrixDealLink: world.link }) },
    document: { findFirst: async ({ where }) => { const d = world.documents.get(where.id); return d && d.caseId === where.caseId ? { ...d } : null; } },
    bitrixDealDocument: {
      findFirst: async ({ where }) => world.shares.filter((s) => s.sourceCaseDocumentId === where.sourceCaseDocumentId).sort((a, b) => b.generation - a.generation)[0] || null,
      findMany: async ({ where }) => world.shares.filter((s) => s.dealLinkId === where.dealLinkId && (where.sha256 === undefined || s.sha256 === where.sha256)).map((s) => ({ ...s })),
      create: async ({ data }) => { const r = { id: world.shares.length + 1, attempts: 0, requestDocumentId: null, ...data }; world.shares.push(r); return { ...r }; },
    },
    integrationOutbox: { create: async ({ data }) => { if (world.events.some((e) => e.idempotencyKey === data.idempotencyKey)) throw Object.assign(new Error('unique'), { code: 'P2002' }); world.events.push(data); return data; } },
    requestEvent: { create: async ({ data }) => { world.requestEvents.push(data); } },
    auditLog: { create: async ({ data }) => { world.audit.push(data); } },
  };
  const realSweep = (env = WENV, extra = {}) => auto.sweepCommercialWheelchairAutoShare({
    prisma: realDb, env, log, now: () => NOW, authorize: (args) => service.authorizeShare({ ...args, readFile }), ...extra,
  });

  beforeEach(() => {
    build();
    readFile = jest.fn(async () => PDF);
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
    realDb = {
      adminUser: { findUnique: async () => ({ id: 2, role: 'admin', status: 'active', disabledAt: null, lockedUntil: null }) },
      requestDocument: { findMany: jest.fn(async () => []) },
      document: {
        findMany: jest.fn(async ({ where }) => [...world.documents.values()]
          .map((d) => row({ id: d.id, serviceKey: world.request.serviceKey, scanStatus: d.scanStatus, sha256: d.sha256, uploadedByUserId: d.uploadedByUserId, type: d.type, patientName: world.request.patientName,
            shares: world.shares.filter((s) => s.sourceCaseDocumentId === d.id).length, caseStatus: world.caseRecord.status, requestStatus: world.request.status, bitrixLeadId: world.request.bitrixLeadId, link: world.link.bitrixDealId ? world.link : null }))
          .filter((r) => matches(r, where)).map((r) => ({ id: r.id, case: { serviceRequestId: 61 } }))),
      },
    };
  });

  test('a valid report is authorized once as the system under the designated Admin, with outbox and audit rows; the second sweep is idempotent', async () => {
    expect((await realSweep()).results).toEqual([{ documentId: 31, outcome: 'shared', shareId: 1 }]);
    expect(world.shares[0]).toMatchObject({ sourceCaseDocumentId: 31, status: 'authorized', authorizedByAdminId: 2, dealLinkId: 5 });
    expect(world.events).toHaveLength(1);
    expect(world.audit.find((a) => a.action === 'bitrix.deal.document.authorized')).toMatchObject({ actorType: 'system', source: 'document_auto_share' });
    expect((await realSweep()).results).toEqual([]);
    expect(world.shares).toHaveLength(1);
  });

  test('a revoked share is never recreated by the automation; an Admin authorization still can (generation 2)', async () => {
    await realSweep();
    world.shares[0].status = 'revoked';
    expect((await realSweep()).results).toEqual([]);
    expect(world.shares).toHaveLength(1);
    await expect(service.authorizeShare({ requestId: 61, documentId: 31, adminId: 2, automation: true, env: WENV, readFile })).resolves.toMatchObject({ alreadyAuthorized: true, revoked: true });
    expect(world.shares).toHaveLength(1);
    expect((await service.authorizeShare({ requestId: 61, documentId: 31, adminId: 3, env: WENV, readFile })).share.generation).toBe(2);
  });

  test.each([
    ['another patient\'s upload', { documents: [doc({ uploadedByUserId: 99 })] }, 'ownership_unverified'],
    ['an infected report', { documents: [doc({ scanStatus: 'infected' })] }, 'document_not_clean'],
    ['a Deal link of another Case', { link: { caseId: 8 } }, 'ownership_unverified'],
    ['a non-actual Deal link', { link: { profile: 'test' } }, 'not_eligible'],
    ['a closed Case', { caseRecord: { status: 'completed' } }, 'not_eligible'],
  ])('the real safeguards still refuse %s even if it were handed over directly', async (_n, over, code) => {
    build(over);
    await expect(service.authorizeShare({ requestId: 61, documentId: 31, adminId: 2, automation: true, env: WENV, readFile })).rejects.toMatchObject({ publicCode: code });
    expect([world.shares, world.events, world.audit]).toEqual([[], [], []]);
    expect(readFile).not.toHaveBeenCalled();
  });

  test('a document of another request or Case is not found', async () => {
    build({ documents: [doc({ caseId: 8 })] });
    await expect(service.authorizeShare({ requestId: 61, documentId: 31, adminId: 2, automation: true, env: WENV, readFile })).rejects.toMatchObject({ statusCode: 404 });
  });

  test('the Commercial documents switch is re-checked by the real authorization: off means refused with sharing_disabled', async () => {
    await expect(service.authorizeShare({ requestId: 61, documentId: 31, adminId: 2, automation: true, env: { ...WENV, [DOCS]: 'false' }, readFile })).rejects.toMatchObject({ publicCode: 'sharing_disabled' });
  });

  test('authorizeShare is unchanged by the activation cutoff: a pre-cutoff request is still shared by an Admin (manual) and by direct automation, even with no cutoff configured', async () => {
    build({ request: { createdAt: new Date('2000-01-01T00:00:00.000Z') } });
    const env = { ...PROD_DATA, [W_CUTOFF]: undefined };
    const manual = await service.authorizeShare({ requestId: 61, documentId: 31, adminId: 2, automation: false, env, readFile });
    expect(manual).toMatchObject({ alreadyAuthorized: false });
    expect(world.shares).toHaveLength(1);
    build({ request: { createdAt: new Date('2000-01-01T00:00:00.000Z') } });
    const direct = await service.authorizeShare({ requestId: 61, documentId: 31, adminId: 2, automation: true, env, readFile });
    expect(direct).toMatchObject({ alreadyAuthorized: false });
  });

  test('a file that is not a real PDF or image is refused and nothing is written', async () => {
    readFile.mockResolvedValue(Buffer.from('MZ not a document'));
    expect((await realSweep()).results).toEqual([{ documentId: 31, outcome: 'refused', code: 'unsupported_type' }]);
    expect(world.shares).toEqual([]);
  });

  test('production-data gate, end to end: an unmarked name is neither selected nor authorizable without the flag, and shared with it', async () => {
    build({ request: { patientName: 'Synthetic Patient One' } });
    expect((await realSweep(WENV)).results).toEqual([]);
    await expect(service.authorizeShare({ requestId: 61, documentId: 31, adminId: 2, automation: true, env: WENV, readFile })).rejects.toMatchObject({ publicCode: 'test_marker_required' });
    expect((await realSweep(PROD_DATA)).results).toEqual([{ documentId: 31, outcome: 'shared', shareId: 1 }]);
  });

  test('a Stretcher request is never selected by the Wheelchair sweep and a Wheelchair-only switch cannot share it', async () => {
    build({ request: { serviceKey: S } });
    expect((await realSweep()).results).toEqual([]);
    expect(world.shares).toEqual([]);
  });
});

describe('the real document job with the real sweeps', () => {
  const KEYS = [SW, AD, SS, SA, DOCS, 'BITRIX_SYNC_ENABLED', 'BITRIX_DEAL_PROFILE', 'BITRIX_COMMERCIAL_E2E_RUN_ID', 'BITRIX24_WEBHOOK_URL', 'DOCUMENT_AUTO_SHARE'];
  let saved; let errorSpy;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    errorSpy.mockRestore();
    jest.dontMock('../../src/modules/bitrix/deal-document-worker.service');
    jest.resetModules();
  });

  test('with both switches on and a broken database, each sweep logs its own error code, resolves, and the worker still runs', async () => {
    Object.assign(process.env, ON, { [SW]: 'true', [AD]: '2', [SS]: 'true', [SA]: '2' });
    jest.resetModules();
    const worker = jest.fn(async () => ({ worker: 'ran' }));
    jest.doMock('../../src/modules/bitrix/deal-document-worker.service', () => ({ runDealDocumentWorker: worker }));
    const job = require('../../src/jobs/bitrix-deal-document.job'); // the real auto-share module; its default prisma is the empty stand-in, so each sweep fails inside its own try/catch
    expect(await job.run()).toEqual({ worker: 'ran' });
    expect(worker).toHaveBeenCalledTimes(1);
    const lines = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('commercial-stretcher-production sweep'))).toBe(true);
    expect(lines.some((l) => l.includes('commercial-wheelchair-production sweep'))).toBe(true);
  });

  test('with only the Stretcher switch on, the Wheelchair sweep stays silent and the worker still runs (and the reverse)', async () => {
    jest.resetModules();
    const worker = jest.fn(async () => 'ok');
    jest.doMock('../../src/modules/bitrix/deal-document-worker.service', () => ({ runDealDocumentWorker: worker }));
    const job = require('../../src/jobs/bitrix-deal-document.job');
    Object.assign(process.env, ON, { [SS]: 'true', [SA]: '2' }); delete process.env[SW]; delete process.env[AD];
    await job.run();
    let lines = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('wheelchair'))).toBe(false);
    expect(lines.some((l) => l.includes('stretcher'))).toBe(true);
    errorSpy.mockClear();
    Object.assign(process.env, { [SW]: 'true', [AD]: '2' }); delete process.env[SS]; delete process.env[SA];
    await job.run();
    lines = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('stretcher'))).toBe(false);
    expect(lines.some((l) => l.includes('wheelchair'))).toBe(true);
    expect(worker).toHaveBeenCalledTimes(2);
  });
});

// ---- the production-data activation cutoff, applied in the shared candidate selection (commercialCandidates) ------------------------------------------------
describe('the production-data activation cutoff (per service, shared candidate selection)', () => {
  const T0 = '2026-11-10T00:00:00.000Z';
  const before = new Date('2026-11-09T23:59:59.999Z');
  const at = new Date(T0);
  const after = new Date('2026-11-10T00:00:00.001Z');
  const PD = { ...WENV, BITRIX_PRODUCTION_DATA_ENABLED: 'true' };
  const WC = { ...PD, [W_CUTOFF]: T0 };
  const ids = async (env = WC) => (await sweep(env)).results.map((r) => r.documentId);

  test('a pre-cutoff Wheelchair document is excluded and never authorized', async () => {
    rows = [row({ id: 1, createdAt: before })];
    expect(await ids()).toEqual([]);
    expect(authorize).not.toHaveBeenCalled();
  });
  test('at-cutoff (inclusive) and post-cutoff Wheelchair documents are eligible; the pre-cutoff one beside them is not', async () => {
    rows = [row({ id: 1, createdAt: before }), row({ id: 2, createdAt: at }), row({ id: 3, createdAt: after })];
    expect(await ids()).toEqual([2, 3]);
    expect(authorize.mock.calls.map(([a]) => a.documentId)).toEqual([2, 3]);
  });
  test('the query is anchored on the request created_at with a Date, and keeps every other guard', async () => {
    await sweep(WC);
    const { where } = db.document.findMany.mock.calls[0][0];
    expect(where.case.is.serviceRequest.is).toMatchObject({ serviceKey: { in: [W] }, createdAt: { gte: new Date(T0) }, bitrixLeadId: null });
    expect(where).toMatchObject({ type: 'Medical Report', scanStatus: 'clean', dealShares: { none: {} } });
    expect(where.case.is.bitrixDealLink.is).toEqual({ profile: 'actual', categoryId: '0', bitrixDealId: { not: null } });
  });
  test.each([
    ['missing', undefined], ['empty', ''], ['date only', '2026-11-10'], ['no milliseconds', '2026-11-10T00:00:00Z'], ['offset instead of Z', '2026-11-10T05:30:00.000+05:30'],
    ['impossible date', '2026-02-30T00:00:00.000Z'], ['trailing space', '2026-11-10T00:00:00.000Z '], ['not a string', 12345],
  ])('a %s Wheelchair cutoff fails closed: nothing is queried or authorized', async (_n, value) => {
    rows = [row({ id: 1, createdAt: after })];
    const result = await sweep({ ...PD, [W_CUTOFF]: value });
    expect(result).toEqual({ outcome: 'done', results: [] });
    expect(db.document.findMany).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
  });
  test('the Stretcher cutoff is not a Wheelchair cutoff (and the reverse): each service is gated only by its own variable', async () => {
    rows = [row({ id: 1, serviceKey: W, createdAt: after }), row({ id: 2, serviceKey: S, createdAt: after })];
    const onlyS = { ...PD, [SS]: 'true', [SA]: '2', [S_CUTOFF]: T0 };
    expect((await sweep(onlyS)).results).toEqual([]);
    expect((await sweepS(onlyS)).results.map((r) => r.documentId)).toEqual([2]);
    const onlyW = { ...PD, [SS]: 'true', [SA]: '2', [W_CUTOFF]: T0 };
    expect((await sweepS(onlyW)).results).toEqual([]);
    expect((await sweep(onlyW)).results.map((r) => r.documentId)).toEqual([1]);
  });
  test('the cutoffs are independent: the same request time can be eligible for one service and not the other', async () => {
    const mid = new Date('2026-11-15T00:00:00.000Z');
    rows = [row({ id: 1, serviceKey: W, createdAt: mid }), row({ id: 2, serviceKey: S, createdAt: mid })];
    const env = { ...PD, [SS]: 'true', [SA]: '2', [W_CUTOFF]: T0, [S_CUTOFF]: '2026-11-20T00:00:00.000Z' };
    expect((await sweep(env)).results.map((r) => r.documentId)).toEqual([1]);
    expect((await sweepS(env)).results).toEqual([]);
  });
  test('Stretcher production sweep: pre-cutoff excluded, at-cutoff eligible, missing cutoff fails closed', async () => {
    rows = [row({ id: 1, serviceKey: S, createdAt: before }), row({ id: 2, serviceKey: S, createdAt: at })];
    const env = { ...PD, [SS]: 'true', [SA]: '2' };
    expect((await sweepS({ ...env, [S_CUTOFF]: T0 })).results.map((r) => r.documentId)).toEqual([2]);
    authorize.mockClear(); db.document.findMany.mockClear();
    expect((await sweepS(env)).results).toEqual([]);
    expect(db.document.findMany).not.toHaveBeenCalled();
  });
  test('outside production-data mode nothing changes: no cutoff needed, old requests stay eligible, the query shape is the old one', async () => {
    rows = [row({ id: 1, createdAt: new Date('2000-01-01T00:00:00.000Z') })];
    for (const env of [WENV, { ...WENV, BITRIX_PRODUCTION_DATA_ENABLED: 'false' }, { ...WENV, [W_CUTOFF]: 'garbage' }]) {
      db.document.findMany.mockClear();
      expect((await sweep(env)).results.map((r) => r.documentId)).toEqual([1]);
      const is = db.document.findMany.mock.calls[0][0].where.case.is.serviceRequest.is;
      expect(is.serviceKey).toEqual({ in: [W] });
      expect(is).not.toHaveProperty('createdAt');
      expect(is).not.toHaveProperty('OR');
    }
  });
  test('the development-only sweep (Private Charter path) is untouched: it never reads a Commercial cutoff', async () => {
    const dev = { ...ON, NODE_ENV: 'development', DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev', DOCUMENT_AUTO_SHARE: 'true', DOCUMENT_AUTO_SHARE_ADMIN_ID: '2' };
    rows = [row({ id: 1, createdAt: new Date('2000-01-01T00:00:00.000Z') })];
    const prismaStub = { ...db, $queryRaw: jest.fn(async () => [{ db: 'humancare_dev' }]) };
    const result = await auto.sweep({ prisma: prismaStub, env: dev, log, now: () => NOW, authorize });
    expect(result.results.map((r) => r.documentId)).toEqual([1]);
    const is = db.document.findMany.mock.calls.at(-1)[0].where.case.is.serviceRequest.is;
    expect(is).not.toHaveProperty('createdAt');
  });
});
