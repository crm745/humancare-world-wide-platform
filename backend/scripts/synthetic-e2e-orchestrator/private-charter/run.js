// CLI runner for the isolated Private Charter fake E2E workflow and continuation driver.
// Usage:
//   node scripts/synthetic-e2e-orchestrator/private-charter/run.js --prerequisites
//   node scripts/synthetic-e2e-orchestrator/private-charter/run.js [--patient-name "Aarav Mehta"]
//   node scripts/synthetic-e2e-orchestrator/private-charter/run.js --continue-request <requestId>
//   node scripts/synthetic-e2e-orchestrator/private-charter/run.js --resume <runId>
// The database comes from PC_E2E_DATABASE_URL (a disposable local one). backend/.env's own database is used only with --use-env-database.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createPolicy } = require('../egressPolicy');
const egressGuard = require('../egressGuard');
const processManager = require('../processManager');
const config = require('../config');
const { isDevelopmentDatabase } = require('../../../src/common/safety/development-databases');
const { databaseOfUrl } = require('../../../src/common/safety/synthetic-e2e-marker');
const { webhookHost } = require('../../../src/modules/bitrix/bitrix-config');
const { createFakeBitrixServer } = require('../fakes/fakeBitrix');
const { createFakeRazorpayServer } = require('../fakes/fakeRazorpay');
const { installFakeServiceBridge } = require('../fakes/fakeServiceBridge');
const {
  DEFAULT_API_PORT,
  TEST_RAZORPAY_CREDENTIALS,
  buildPrivateCharterChildEnv,
  privateCharterEnvProblems,
  inspectLocalPrerequisites,
} = require('./env');
const { generatePrivateCharterRunId, assertOrdinaryPatientName } = require('./identity');
const {
  readManifest,
  createInitialManifest,
  prepareContinuationManifest,
  runPrivateCharterWorkflow,
} = require('./driver');

const BACKEND_ROOT = path.resolve(__dirname, '..', '..', '..');
const RUNS_DIR = path.join(BACKEND_ROOT, '.synthetic-e2e-runs');
const PRELOAD = path.join(__dirname, 'preload.js');
const API_ENTRY = path.join(__dirname, 'apiEntry.js');
const DISPOSABLE_CASE_REFERENCE_BASE = '8100000000';

function parseArgs(argv) {
  const out = { prerequisites: false, continueRequest: null, resume: null, patientName: null, userId: null, profile: 'actual', useEnvDatabase: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--prerequisites') out.prerequisites = true;
    else if (a === '--continue-request') out.continueRequest = Number(argv[++i]);
    else if (a === '--resume' || a === '--resume-private-charter') out.resume = argv[++i];
    else if (a === '--patient-name') out.patientName = argv[++i];
    else if (a === '--user-id') out.userId = Number(argv[++i]);
    else if (a === '--profile') out.profile = argv[++i];
    else if (a === '--use-env-database') out.useEnvDatabase = true;
    else if (a === '--private-charter') { /* flag allowed when forwarded from orchestrator */ }
    else throw new Error(`Unknown option: ${a}`);
  }
  return out;
}

// The database of a run. Without an explicit choice nothing runs, so the shared development database is never picked up by default.
function selectDatabase(envFileValues, { useEnvDatabase = false, override = process.env.PC_E2E_DATABASE_URL } = {}) {
  if (useEnvDatabase) return { ...envFileValues };
  if (!override) throw new Error('Set PC_E2E_DATABASE_URL to a disposable local database (or pass --use-env-database to use the database in backend/.env)');
  const identity = (raw) => {
    try {
      const u = new URL(raw);
      return `${u.hostname.replace(/^(127\.0\.0\.1|\[::1\])$/, 'localhost')}:${u.port || '3306'}${u.pathname}`.toLowerCase();
    } catch { return ''; }
  };
  if (identity(override) === identity(envFileValues.DATABASE_URL || '')) {
    throw new Error('PC_E2E_DATABASE_URL is the database in backend/.env, not a disposable one');
  }
  return { ...envFileValues, DATABASE_URL: override };
}

// A disposable database needs no edit of backend/.env: whatever it lacks for this workflow is supplied here. The run secret is kept in the run directory for --resume.
function withDisposableDefaults(values, runDir) {
  const out = { ...values };
  if (!out.NON_PRODUCTION_CASE_REFERENCE_BASE) out.NON_PRODUCTION_CASE_REFERENCE_BASE = DISPOSABLE_CASE_REFERENCE_BASE;
  if (!out.BITRIX_PRIVATE_CHARTER_RUN_SECRET) {
    const file = path.join(runDir, 'run-secret');
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'));
    out.BITRIX_PRIVATE_CHARTER_RUN_SECRET = fs.readFileSync(file, 'utf8').trim();
  }
  return out;
}

// The inbound Bitrix and Razorpay workers have no scope option of their own: they are given a store that only offers this run's Deal / order, and that leaves
// every other expired lease alone.
function scopedInboxStore(base, prisma, source, entityIds) {
  const ids = entityIds.map(String);
  if (!ids.length || ids.some((id) => !id || id === 'undefined' || id === 'null')) throw new Error(`scopedInboxStore: no ${source} entity to scope to`);
  return {
    ...base,
    recoverExpiredLeases: async () => ({ failed: 0, again: 0 }),
    findDueIds: async () => (await prisma.integrationInbox.findMany({
      where: { source, status: 'received', entityId: { in: ids } },
      orderBy: { id: 'asc' },
      select: { id: true },
    })).map((row) => Number(row.id)),
  };
}

function startIsolatedApi({ env, log = console }) {
  const child = spawn(process.execPath, ['--require', PRELOAD, API_ENTRY], {
    cwd: BACKEND_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const lines = [];
  let ready = false;
  const capture = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line) continue;
      lines.push(line);
      if (lines.length > 60) lines.shift();
      if (/listening on/i.test(line)) ready = true;
    }
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  return {
    child,
    isReady: () => ready,
    hasExited: () => child.exitCode !== null || child.signalCode !== null,
    tail: () => [...lines],
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
      try { child.kill(); } catch { clearTimeout(t); resolve(); }
    }),
  };
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const fileValues = config.readDotEnvFile();
  let envFileValues = selectDatabase(fileValues, opts.prerequisites && !process.env.PC_E2E_DATABASE_URL ? { useEnvDatabase: true } : opts);
  const dbName = databaseOfUrl(envFileValues.DATABASE_URL || '');

  if (opts.prerequisites) {
    const clamav = require('../../../src/integrations/clamav/clamav');
    const report = await inspectLocalPrerequisites({
      envFileValues,
      clamavProbe: () => clamav.isReady().catch(() => false),
    });
    console.log(JSON.stringify(report, null, 2));
    return report.missing.length ? 1 : 0;
  }

  if (!isDevelopmentDatabase(dbName)) {
    throw new Error(`Refusing to run against non-development database "${dbName || 'unknown'}"`);
  }
  config.checkGeneralWorkerAbsent();
  await processManager.assertPortsFree([DEFAULT_API_PORT]);

  let runId;
  let runDir;
  let existingManifest = null;
  if (opts.resume) {
    runId = opts.resume;
    runDir = path.join(RUNS_DIR, runId);
    existingManifest = readManifest(runDir);
  } else {
    runId = generatePrivateCharterRunId();
    runDir = path.join(RUNS_DIR, runId);
    fs.mkdirSync(runDir, { recursive: true });
  }
  if (!opts.useEnvDatabase) envFileValues = withDisposableDefaults(envFileValues, runDir);
  // A later run must not repeat an earlier run's fake ids in the same database. A resumed run keeps the ids already in its state files.
  const idSeed = Math.floor(Date.now() / 1000) - 1_700_000_000;

  const fakeBitrixStateFile = (existingManifest && existingManifest.fakes && existingManifest.fakes.bitrixStateFile)
    || path.join(runDir, 'fake-bitrix-state.json');
  const fakeRazorpayStateFile = (existingManifest && existingManifest.fakes && existingManifest.fakes.razorpayStateFile)
    || path.join(runDir, 'fake-razorpay-state.json');

  const fakeBitrixServer = createFakeBitrixServer({ stateFile: fakeBitrixStateFile, firstDealId: 9_000_000_000 + idSeed * 10, firstFileId: 7_000_000_000 + idSeed * 100 });
  const fakeRazorpayServer = createFakeRazorpayServer({
    stateFile: fakeRazorpayStateFile,
    keyId: TEST_RAZORPAY_CREDENTIALS.keyId,
    keySecret: TEST_RAZORPAY_CREDENTIALS.keySecret,
    webhookSecret: TEST_RAZORPAY_CREDENTIALS.webhookSecret,
    firstSeq: idSeed,
  });

  const bitrixListen = await fakeBitrixServer.listen();
  const razorpayListen = await fakeRazorpayServer.listen();
  const fakeBitrixOrigin = `http://${bitrixListen.host}:${bitrixListen.port}`;
  const fakeRazorpayOrigin = `http://${razorpayListen.host}:${razorpayListen.port}`;

  const realPortalHost = webhookHost(envFileValues.BITRIX24_WEBHOOK_URL);
  const evidenceFile = path.join(runDir, 'egress-evidence.jsonl');
  fs.writeFileSync(evidenceFile, '');

  const baseDriverEnv = buildPrivateCharterChildEnv({
    role: 'driver',
    runId,
    apiPort: DEFAULT_API_PORT,
    fakeBitrixOrigin,
    fakeRazorpayOrigin,
    bitrixProfile: opts.profile,
    envFileValues,
    evidenceFile,
    blockedHosts: realPortalHost ? [realPortalHost] : [],
  });

  // Apply sanitized driver env before installing egressGuard + bridge in this process
  for (const key of Object.keys(envFileValues)) process.env[key] = '';
  Object.assign(process.env, baseDriverEnv);

  const policy = createPolicy({
    blockedHosts: realPortalHost ? [realPortalHost] : [],
    allowOnlyHosts: ['127.0.0.1', 'localhost', '::1'],
  });
  egressGuard.install({ role: 'driver', policy, evidenceFile, allowChildProcess: true, allowWorkerThreads: false });
  installFakeServiceBridge({ env: baseDriverEnv });

  const { prisma } = require('../../../src/db/prisma');
  const autoPublishAdmin = await prisma.adminUser.findFirst({
    where: { status: 'active', disabledAt: null, role: 'admin' },
    orderBy: { id: 'asc' },
    select: { id: true },
  });
  if (!autoPublishAdmin) {
    throw new Error('No active non-superadmin admin user (role: admin) found for QUOTATION_AUTO_PUBLISH_ADMIN_ID');
  }

  const apiEnv = buildPrivateCharterChildEnv({
    role: 'api',
    runId,
    apiPort: DEFAULT_API_PORT,
    fakeBitrixOrigin,
    fakeRazorpayOrigin,
    bitrixProfile: opts.profile,
    envFileValues,
    evidenceFile,
    blockedHosts: realPortalHost ? [realPortalHost] : [],
    autoPublishAdminId: autoPublishAdmin.id,
  });
  const driverEnv = buildPrivateCharterChildEnv({
    role: 'driver',
    runId,
    apiPort: DEFAULT_API_PORT,
    fakeBitrixOrigin,
    fakeRazorpayOrigin,
    bitrixProfile: opts.profile,
    envFileValues,
    evidenceFile,
    blockedHosts: realPortalHost ? [realPortalHost] : [],
    autoPublishAdminId: autoPublishAdmin.id,
  });

  const envProblems = [...privateCharterEnvProblems(apiEnv, 'api'), ...privateCharterEnvProblems(driverEnv, 'driver')];
  if (envProblems.length) throw new Error(`Unsafe child environment: ${envProblems.join(', ')}`);
  Object.assign(process.env, driverEnv);

  const api = startIsolatedApi({ env: apiEnv });

  try {
    await processManager.waitFor(() => {
      if (api.hasExited()) throw new Error(`Isolated API exited: ${api.tail().slice(-5).join(' | ')}`);
      return api.isReady();
    }, { timeoutMs: 60000, label: 'isolated Private Charter API to listen' });

    const apiUrl = `http://127.0.0.1:${DEFAULT_API_PORT}`;
    const fakes = { bitrixStateFile: fakeBitrixStateFile, razorpayStateFile: fakeRazorpayStateFile };
    const manifest = existingManifest
      || (opts.continueRequest
        ? await prepareContinuationManifest({ runId, runDir, requestId: opts.continueRequest, prisma, env: driverEnv, fakes })
        : createInitialManifest({
          runId,
          mode: 'private-charter-full',
          patientName: assertOrdinaryPatientName(opts.patientName || 'Aarav Mehta'),
          fakes,
        }));

    const { resolveEligibleAdminId } = require('../adminResolver');
    const adminId = await resolveEligibleAdminId(prisma);
    const { buildPrivateCharterIdentity } = require('./identity');
    let patientUserId = opts.userId || (manifest.target && manifest.target.userId) || null;
    if (!patientUserId && !opts.continueRequest) {
      const identity = buildPrivateCharterIdentity({
        runId,
        phone: '+917000099001',
        patientName: manifest.patientName || opts.patientName || 'Aarav Mehta',
      });
      const existingUser = await prisma.user.findUnique({ where: { email: identity.email } });
      const user = existingUser || await prisma.user.create({
        data: {
          name: identity.patientName,
          firstName: identity.firstName,
          lastName: identity.lastName,
          email: identity.email,
          mobile: `+9170${String(Date.now()).slice(-8)}`,
          countryCode: '+91',
          gender: 'male',
          nationality: 'IN',
          phoneCountry: 'IN',
          isVerified: true,
        },
      });
      patientUserId = user.id;
    }
    const requestReviewSvc = require('../../../src/modules/request-review/request-review.service');
    const { validatePrivateCharterRequest } = require('../../../src/modules/requests/private-charter.validation');
    const { resolveCityRefs } = require('../../../src/modules/geo/geo.service');
    const { createAutoApproval } = require('../../../src/modules/request-review/auto-approval');
    const { run: bindRun } = require('../../private-charter-run-bind');
    const { runDealWorker } = require('../../../src/modules/bitrix/deal-worker.service');
    const { runDealDocumentWorker } = require('../../../src/modules/bitrix/deal-document-worker.service');
    const { authorizeShare } = require('../../../src/modules/bitrix/deal-document.service');
    const { runInboxWorker } = require('../../../src/modules/bitrix/deal-inbox.service');
    const bitrixInboxStore = require('../../../src/modules/bitrix/deal-inbox.store');
    const razorpayInboxStore = require('../../../src/modules/payments/razorpay-webhook.inbox.store');
    const { runQuotationSync } = require('../../../src/modules/bitrix/quotation-sync.service');
    const { sweepPendingQuotationScans } = require('../../../src/modules/bitrix/quotation-scan.service');
    const { createQuotationStorage } = require('../../../src/modules/bitrix/quotation-storage');
    const { sweepQuotationAutoPublish } = require('../../../src/modules/quotations/quotation-auto-publish.service');
    const patientQuotationsSvc = require('../../../src/modules/quotations/patient-quotations.service');
    const invoiceSvc = require('../../../src/modules/quotations/quotation-invoice.service');
    const paymentOrdersSvc = require('../../../src/modules/payments/payment-orders.service');
    const { runRazorpayWebhookWorker } = require('../../../src/modules/payments/razorpay-webhook.worker');
    const autoApprovalEngine = createAutoApproval({ prisma, env: driverEnv });
    const quotationStorage = createQuotationStorage();

    const result = await runPrivateCharterWorkflow({
      runDir,
      manifest,
      prisma,
      env: driverEnv,
      apiUrl,
      fakeBitrix: { origin: fakeBitrixOrigin, store: fakeBitrixServer.store },
      fakeRazorpay: { origin: fakeRazorpayOrigin, store: fakeRazorpayServer.store },
      adminId,
      patientInput: { userId: patientUserId, patientName: manifest.patientName },
      services: {
        // The same validation the API controller applies before it creates the request.
        createReviewRequest: async (userId, body, options) => {
          const { fields, data } = validatePrivateCharterRequest(body, { cities: await resolveCityRefs(body) });
          if (Object.keys(fields).length) throw new Error(`Request refused by validation: ${JSON.stringify(fields)}`);
          return requestReviewSvc.createReviewRequest(userId, data, options);
        },
        uploadRequestDocument: async ({ userId, requestId, bytes, originalName, clientUploadId }) => {
          const tmpFile = path.join(runDir, `${Date.now()}-${originalName}`);
          fs.writeFileSync(tmpFile, bytes);
          return requestReviewSvc.addPatientDocument({
            userId,
            requestId,
            file: { path: tmpFile, originalname: originalName, mimetype: 'application/pdf', size: bytes.length },
            clientUploadId,
          });
        },
        // sweepPendingScans cannot be limited to one request, so this request's documents are scanned one by one.
        scanRequestDocuments: async ({ requestId }) => {
          const docs = await prisma.requestDocument.findMany({ where: { serviceRequestId: requestId, supersededAt: null, scanStatus: { in: ['pending', 'error'] } }, select: { id: true } });
          for (const { id } of docs) await requestReviewSvc.scanRequestDocument(id);
        },
        bindRunId: ({ requestId, ownerId, runId: rid, env: e, prisma: p }) => bindRun({
          argv: [String(requestId), '--owner-id', String(ownerId), '--run-id', rid],
          env: { ...e, ALLOW_PRIVATE_CHARTER_RUN_BINDING: 'true' },
          prisma: p,
        }),
        autoApprove: ({ requestId }) => autoApprovalEngine.processRequest(requestId),
        runDealWorker,
        authorizeShare,
        runDocumentWorker: runDealDocumentWorker,
        runInboxWorker: ({ scope, ...rest }) => runInboxWorker({ ...rest, store: scopedInboxStore(bitrixInboxStore, prisma, bitrixInboxStore.SOURCE, scope.dealIds) }),
        runQuotationSync,
        scanQuotation: sweepPendingQuotationScans,
        autoPublishQuotation: ({ caseId, quotationId, scannedAt }) => {
          const baseMs = scannedAt ? new Date(scannedAt).getTime() : Date.now();
          return sweepQuotationAutoPublish({
            prisma,
            storage: quotationStorage,
            env: driverEnv,
            caseIds: [caseId],
            quotationIds: [quotationId],
            now: () => new Date(Math.max(Date.now(), baseMs + 125000)),
          });
        },
        viewQuotation: ({ userId, requestId }) => patientQuotationsSvc.getActiveQuotation({ userId, requestId }),
        acceptQuotation: patientQuotationsSvc.acceptQuotation,
        ensureInvoiceForPatient: invoiceSvc.ensureInvoiceForPatient,
        createPaymentOrder: paymentOrdersSvc.createPaymentOrder,
        runRazorpayWebhookWorker: ({ scope, ...rest }) => runRazorpayWebhookWorker({ ...rest, deps: { inbox: scopedInboxStore(razorpayInboxStore, prisma, 'razorpay', scope.orderIds) } }),
      },
      isolationCheck: () => {
        const lines = fs.readFileSync(evidenceFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
        const violations = lines.filter((e) => e.kind && e.kind.startsWith('blocked_'));
        return { ok: violations.length === 0 && !api.hasExited(), problems: violations.map((v) => v.destination || v.kind) };
      },
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } finally {
    await api.stop();
    await fakeBitrixServer.close();
    await fakeRazorpayServer.close();
    await prisma.$disconnect().catch(() => undefined);
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    console.error(`fatal: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { parseArgs, main, selectDatabase, withDisposableDefaults, scopedInboxStore };
