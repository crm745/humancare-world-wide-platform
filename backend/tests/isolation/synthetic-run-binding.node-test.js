// The Private Charter synthetic run binds its Run ID before approval (private-charter-identity.js). No database, no network: Prisma is an in-memory stand-in.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = path.join(__dirname, '..', '..', 'scripts', 'synthetic-e2e-orchestrator');
const run = require(path.join(dir, 'run'));
const { checkApprovalConfig } = require(path.join(dir, 'config'));
const { PASS_THROUGH } = require(path.join(dir, 'childEnv'));
const { generateRunId } = require(path.join(dir, 'identity'));
const { createPolicy } = require(path.join(dir, 'egressPolicy'));
const identity = require('../../src/modules/bitrix/private-charter-identity');

const ENV = Object.freeze({
  NODE_ENV: 'development', DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev', [identity.SECRET_VARIABLE]: 's'.repeat(40), NON_PRODUCTION_CASE_REFERENCE_BASE: '8100000000',
});
const REQUEST = Object.freeze({ id: 41, userId: 9, serviceKey: 'privatecharter', referenceNumber: 'REQ-1041', reviewStatus: 'in_review', bitrixLeadId: null, patientName: 'ZZ-SYNTHETIC abc' });

function memoryPrisma() {
  const events = [];
  const requestEvent = {
    findMany: async ({ where }) => events.filter((e) => e.action === where.action && (where.serviceRequestId === undefined || e.serviceRequestId === where.serviceRequestId)),
    create: async ({ data }) => { events.push({ id: events.length + 1, ...data }); },
  };
  const db = { requestEvent, $queryRaw: async () => [], serviceRequest: { findUnique: async () => ({ ...REQUEST }) }, case: { findUnique: async () => null } };
  return { events, requestEvent, $transaction: async (work) => work(db) };
}

test('the binding made for a run is the one approval requires, and the patient name is not touched', async () => {
  const prisma = memoryPrisma();
  assert.strictEqual((await identity.requireRunBinding(prisma, REQUEST, ENV)).code, 'run_binding_required');
  const runId = generateRunId();
  await run.bindRunId({ prisma, requestId: REQUEST.id, ownerId: REQUEST.userId, runId, env: ENV });
  const binding = await identity.requireRunBinding(prisma, REQUEST, ENV);
  assert.deepStrictEqual([binding.status, binding.runId], ['bound', `RUN-${runId}`]);
  assert.strictEqual(prisma.events.length, 1);
});

test('a refused binding stops the run with its code', async () => {
  await assert.rejects(run.bindRunId({ prisma: memoryPrisma(), requestId: REQUEST.id, ownerId: 10, runId: generateRunId(), env: ENV }), /owner_mismatch/);
});

test('the spawned processes get the signing secret', () => {
  assert.ok(PASS_THROUGH.includes(identity.SECRET_VARIABLE));
});

test('preflight refuses before any account when approval could not succeed', () => {
  checkApprovalConfig(ENV);
  assert.throws(() => checkApprovalConfig({ ...ENV, [identity.SECRET_VARIABLE]: 'short' }), /BITRIX_PRIVATE_CHARTER_RUN_SECRET/);
  assert.throws(() => checkApprovalConfig({ ...ENV, NON_PRODUCTION_CASE_REFERENCE_BASE: '' }), /case_reference_base_missing/);
});

test('the run binds after the clean scan and before the marker is issued', async () => {
  const order = [];
  let email;
  const prisma = { serviceRequest: { findUnique: async () => ({ id: 41, userId: 9, user: { email } }) } };
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-bind-'));
  const out = await run.orchestrate(prisma, {}, { policy: createPolicy({}), orchestratorGuard: { ok: true }, envFileValues: {} }, {
    runsDir, locksDir: path.join(runsDir, '.phone-locks'),
    recoverOrphans: () => ({ terminated: [], skipped: [] }),
    runPreflight: async () => ({ database: 'humancare_dev', bitrixHost: null, envFileValues: {} }),
    checkGeneralWorkerAbsent: () => {},
    loadPhonePool: () => ({ testCode: '000000', numbers: ['+917000000001'] }),
    generateSyntheticPdf: async () => null,
    runJourney: async ({ identity: who }) => { email = who.email; return { requestId: 41 }; },
    establishIsolation: async () => ({ web: { url: 'x' }, egress: {}, summary: () => ({ ok: true }), isolationCheck: () => ({ ok: true, problems: [] }), stopAll: async () => {} }),
    safety: { tryAcquirePhoneLock: () => path.join(runsDir, 'lock'), releasePhoneLock: () => {}, assertNotProtected: () => {} },
    waitForCleanScan: async () => { order.push('scan'); return [{}]; },
    resolveEligibleAdminId: async () => 2,
    bindRunId: async (args) => { order.push(`bind:${args.requestId}:${args.ownerId}`); },
    issueMarker: () => { order.push('marker'); throw new Error('stop here'); },
  });
  assert.deepStrictEqual(order, ['scan', 'bind:41:9', 'marker']);
  assert.strictEqual(out.exitCode, 1);
});
