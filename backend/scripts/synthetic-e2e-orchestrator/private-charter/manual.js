// MANUAL Private Charter testing: fake Bitrix, fake Razorpay and the isolated API stay up until Ctrl+C, so a person can use the mobile app.
//
//   (from backend/)  $env:PC_E2E_DATABASE_URL = "<the disposable database>"
//                    node scripts/synthetic-e2e-orchestrator/private-charter/manual.js --phone +91XXXXXXXXXX
//   --phone <E.164>   a Firebase TEST number (repeatable). Default: the numbers in ../phone-pool.local.json
//   --resume <runId>  continue an earlier manual run (same requests, fake Deals, uploads)
//
// Only Private Charter requests that a --phone account creates after the run started are processed. The disposable database is required and is
// proven by where its server keeps its files (under .synthetic-e2e-runs/), not by its name. The only external call is one anonymous GET of
// Google's public Firebase certificates, made before the network is closed.
const fs = require('fs');
const path = require('path');
const https = require('https');
const readline = require('readline');
const { spawn } = require('child_process');
const { createPolicy } = require('../egressPolicy');
const egressGuard = require('../egressGuard');
const processManager = require('../processManager');
const config = require('../config');
const { isLoopbackDatabase } = require('../childEnv');
const { isDevelopmentDatabase } = require('../../../src/common/safety/development-databases');
const { databaseOfUrl } = require('../../../src/common/safety/synthetic-e2e-marker');
const { webhookHost } = require('../../../src/modules/bitrix/bitrix-config');
const { readRunBinding } = require('../../../src/modules/bitrix/private-charter-identity');
const { PRIVATE_CHARTER_KEY } = require('../../../src/common/constants/request.constants');
const { createFakeBitrixServer, deterministicPdfBytes } = require('../fakes/fakeBitrix');
const { createFakeRazorpayServer } = require('../fakes/fakeRazorpay');
const { installFakeServiceBridge } = require('../fakes/fakeServiceBridge');
const { DEFAULT_API_PORT, TEST_RAZORPAY_CREDENTIALS, buildPrivateCharterChildEnv, privateCharterEnvProblems } = require('./env');
const { generatePrivateCharterRunId } = require('./identity');
const { selectDatabase, withDisposableDefaults, scopedInboxStore } = require('./run');
const { FIREBASE_CERT_URL, ENV_CERTS } = require('./manualPreload');

const BACKEND_ROOT = path.resolve(__dirname, '..', '..', '..');
const RUNS_DIR = path.join(BACKEND_ROOT, '.synthetic-e2e-runs');
const PRELOAD = path.join(__dirname, 'manualPreload.js');
const API_ENTRY = path.join(__dirname, 'apiEntry.js');
const PHONE_POOL = path.join(__dirname, '..', 'phone-pool.local.json');
const RUN_ID = /^RUN-\d{8}-[a-f0-9]{6}$/;
const PHONE = /^\+[1-9]\d{6,14}$/;
const QUOTED_STAGE = 'UC_R55CKV'; // the "actual" pipeline profile, which this run always uses
const WON_STAGE = 'WON';
const QUIET_SECONDS = 20; // no approval until the patient has stopped uploading: an approved request takes no more documents
const PASS_EVERY_MS = 4000;

const HELP = [
  'Commands ([request] is an id or REQ-reference; omit it when only one request is tracked):',
  '  status                              the run and every tracked request',
  '  quote [request] [--amount 250000]   Operations adds a quotation (PDF + amount) in fake Bitrix',
  '  pay [request]                       fake Razorpay captures the payment and sends its webhook',
  '  won [request]                       fake Bitrix moves the Deal to WON',
  '  final [request]                     Case, quotation, invoice and payment status',
  '  help, quit (or Ctrl+C)',
].join('\n');

class ManualError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'ManualError';
    this.code = code;
  }
}

// ---- arguments ------------------------------------------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { phones: [], resume: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--phone') out.phones.push(String(argv[++i] || ''));
    else if (argv[i] === '--resume') out.resume = String(argv[++i] || '');
    else throw new ManualError('unknown_option', `Unknown option: ${argv[i]}`);
  }
  if (out.phones.some((p) => !PHONE.test(p))) throw new ManualError('bad_phone', '--phone takes a number like +91XXXXXXXXXX');
  if (out.resume !== null && !RUN_ID.test(out.resume)) throw new ManualError('bad_run_id', '--resume takes a run id like RUN-20260101-abc123');
  return out;
}

function testPhones(opts, { saved = [], poolPath = PHONE_POOL } = {}) {
  let phones = opts.phones.length ? opts.phones : saved;
  if (!phones.length && fs.existsSync(poolPath)) phones = (JSON.parse(fs.readFileSync(poolPath, 'utf8')).numbers || []).filter((p) => PHONE.test(p));
  if (!phones.length) throw new ManualError('no_test_phone', 'Name your Firebase TEST number with --phone (or create ../phone-pool.local.json)');
  return [...new Set(phones)];
}

const maskPhone = (phone) => `${phone.slice(0, 3)}…${phone.slice(-4)}`;

// "quote REQ-1005 --amount 1200" -> { name: 'quote', request: 'REQ-1005', amount: '1200' }
function parseCommand(line) {
  const parts = String(line).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  const command = { name: parts[0].toLowerCase(), request: null, amount: null };
  for (let i = 1; i < parts.length; i += 1) {
    if (parts[i] === '--amount') command.amount = parts[++i] || '';
    else if (!command.request) command.request = parts[i];
    else throw new ManualError('bad_command', `Unexpected "${parts[i]}"`);
  }
  return command;
}

// ---- the disposable database ------------------------------------------------------------------------------------------------------------------

async function assertDisposableDatabase(prisma, runsDir = RUNS_DIR) {
  const rows = await prisma.$queryRaw`SELECT DATABASE() AS db, @@datadir AS datadir`;
  const row = rows && rows[0];
  const text = (value) => (value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value || ''));
  const fold = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (!row || !isDevelopmentDatabase(text(row.db))) throw new ManualError('database_not_development', 'The connected database is not a development database');
  if (!text(row.datadir) || !fold(text(row.datadir)).startsWith(`${fold(runsDir)}${path.sep}`)) {
    throw new ManualError('database_not_disposable', 'The MySQL server does not keep its data under .synthetic-e2e-runs/: not the disposable database');
  }
}

// ---- Firebase public certificates ---------------------------------------------------------------------------------------------------------------

// One anonymous GET of one fixed URL. Nothing is sent: no credential, no token. A redirect is not followed.
function fetchFirebaseCerts({ get = https.get, now = Date.now } = {}) {
  return new Promise((resolve, reject) => {
    const fail = (why) => reject(new ManualError('firebase_certs_unavailable', `Could not download the Firebase public certificates (${why})`));
    const req = get(FIREBASE_CERT_URL, { timeout: 15000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return fail(`HTTP ${res.statusCode}`); }
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
        if (text.length > 65536) req.destroy(new Error('too large'));
      });
      res.on('error', (err) => fail(err.code || err.message));
      res.on('end', () => {
        let certs = null;
        try { certs = JSON.parse(text); } catch { return fail('not JSON'); }
        const values = certs && typeof certs === 'object' ? Object.values(certs) : [];
        if (!values.length || !values.every((v) => typeof v === 'string' && v.startsWith('-----BEGIN CERTIFICATE-----'))) return fail('unexpected content');
        const maxAge = Number((/max-age=(\d+)/.exec(String(res.headers['cache-control'] || '')) || [])[1] || 3600);
        return resolve({ certs, expiresAt: new Date(now() + maxAge * 1000).toISOString() });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => fail(err.code || err.message));
  });
}

// ---- the session: a scoped worker pass and the operator's commands ----------------------------------------------------------------------------

function createManualSession({
  runId, startedAt, phones, prisma, env, services, fakeBitrix, fakeRazorpay, apiUrl, adminId,
  isolationCheck = () => ({ ok: true, problems: [] }), fetchImpl = (...args) => fetch(...args), now = () => new Date(), log = console, quietSeconds = QUIET_SECONDS,
}) {
  const since = new Date(new Date(startedAt).getTime() - 5000);
  const notes = new Map(); // request id -> what it is waiting for
  const quiet = { log: () => {}, info: () => {}, warn: (m) => log.log(`  ${m}`), error: (m) => log.log(`  ${m}`) };
  let queue = Promise.resolve();
  // A pass and a command never run at the same time.
  const serialized = (fn) => {
    const next = queue.then(fn);
    queue = next.catch(() => undefined);
    return next;
  };

  function assertIsolated() {
    const result = isolationCheck();
    if (!result.ok) throw new ManualError('isolation_lost', `Stopped: a connection outside this machine was attempted and blocked (${result.problems.join(', ') || 'API stopped'}). Restart the run.`);
  }

  function note(request, text) {
    if (notes.get(request.id) === text) return;
    notes.set(request.id, text);
    if (text) log.log(`  ${request.referenceNumber}: ${text}`);
  }

  async function trackedRequests() {
    const users = await prisma.user.findMany({ where: { mobile: { in: phones } }, select: { id: true } });
    if (!users.length) return [];
    return prisma.serviceRequest.findMany({
      where: { userId: { in: users.map((u) => u.id) }, serviceKey: PRIVATE_CHARTER_KEY, createdAt: { gte: since } },
      orderBy: { id: 'asc' },
    });
  }

  const documentsOf = (requestId) => prisma.requestDocument.findMany({ where: { serviceRequestId: requestId, supersededAt: null }, orderBy: { id: 'asc' } });
  const caseOf = (requestId) => prisma.case.findUnique({ where: { serviceRequestId: requestId }, include: { bitrixDealLink: true } });
  const dealIdOf = (caseRecord) => (caseRecord && caseRecord.bitrixDealLink && caseRecord.bitrixDealLink.bitrixDealId ? String(caseRecord.bitrixDealLink.bitrixDealId) : null);
  const latestQuotation = (caseId) => prisma.caseQuotation.findFirst({ where: { caseId }, orderBy: { versionNumber: 'desc' } });
  const invoiceOf = (caseId) => prisma.invoice.findFirst({ where: { caseId, status: { not: 'void' } } });
  const paymentsOf = (invoiceId) => prisma.payment.findMany({ where: { invoiceId, kind: 'payment' }, orderBy: { id: 'asc' } });
  const paidTotal = (payments) => payments.filter((p) => p.status === 'completed').reduce((sum, p) => sum + Number(p.amount), 0);

  async function advanceApproval(request) {
    let documents = await documentsOf(request.id);
    const due = documents.filter((d) => ['pending', 'error'].includes(d.scanStatus) && !(d.scanNextAttemptAt && new Date(d.scanNextAttemptAt) > now()));
    if (due.length) {
      await services.scanRequestDocuments({ requestId: request.id });
      documents = await documentsOf(request.id);
    }
    if (!documents.length) return note(request, 'waiting for a document upload');
    if (documents.some((d) => d.scanStatus !== 'clean')) return note(request, `waiting for a clean scan (${documents.map((d) => d.scanStatus).join(', ')})`);
    const newest = Math.max(...documents.map((d) => new Date(d.uploadedAt || d.createdAt || 0).getTime()));
    if (now().getTime() - newest < quietSeconds * 1000) return note(request, `approving ${quietSeconds}s after the last upload`);

    const binding = await readRunBinding(prisma, request, env);
    if (binding.status === 'invalid') return note(request, `held: ${binding.code}`);
    if (binding.status === 'none') {
      const bound = await services.bindRunId({ requestId: request.id, ownerId: request.userId, runId: `${runId}-R${request.id}`, env, prisma });
      if (!bound || !bound.ok) return note(request, `held: run binding refused (${(bound && bound.code) || 'unknown'})`);
    }
    const result = await services.autoApprove({ requestId: request.id });
    if (!result || result.outcome !== 'approved') return note(request, `held by auto-approval: ${(result && (result.code || result.outcome)) || 'unknown'}`);
    return note(request, 'approved automatically');
  }

  async function advanceCase(request) {
    let caseRecord = await caseOf(request.id);
    if (!caseRecord) return note(request, 'approved, but it has no Case');
    const scope = { caseIds: [caseRecord.id] };
    if (!dealIdOf(caseRecord)) {
      await services.runDealWorker({ prisma, env, scope, log: quiet });
      caseRecord = await caseOf(request.id);
    }
    const dealId = dealIdOf(caseRecord);
    if (!dealId) return note(request, 'waiting for the fake Bitrix Deal');

    const documents = (await documentsOf(request.id)).filter((d) => d.scanStatus === 'clean' && d.reviewStatus === 'approved');
    let unattached = false;
    for (const document of documents) {
      let share = await prisma.bitrixDealDocument.findFirst({ where: { dealLinkId: caseRecord.bitrixDealLink.id, requestDocumentId: document.id }, orderBy: { generation: 'desc' } });
      if (!share) ({ share } = await services.authorizeShare({ requestId: request.id, documentId: document.id, adminId }));
      if (!['attached', 'revoked'].includes(share.status)) unattached = true;
    }
    if (unattached) await services.runDocumentWorker({ prisma, env, scope, log: quiet });

    const inbound = await prisma.integrationInbox.findMany({ where: { source: 'bitrix24', status: 'received', entityId: { in: [dealId] } } });
    if (inbound.length) await services.runInboxWorker({ prisma, env, log: quiet, scope: { dealIds: [dealId] } });
    await services.runQuotationSync({ prisma, env, log: quiet, scope });

    let quotation = await latestQuotation(caseRecord.id);
    if (quotation && ['pending', 'error'].includes(quotation.scanStatus)) {
      await services.scanQuotation({ caseIds: [caseRecord.id], quotationIds: [quotation.id], env, prisma, log: quiet });
      quotation = await latestQuotation(caseRecord.id);
    }
    let publishing = null;
    if (quotation && ['draft', 'confirmed'].includes(quotation.status) && quotation.scanStatus === 'clean') {
      await services.autoPublishQuotation({ caseId: caseRecord.id, quotationId: quotation.id, scannedAt: quotation.scannedAt });
      quotation = await latestQuotation(caseRecord.id);
      if (['draft', 'confirmed'].includes(quotation.status)) publishing = `quotation v${quotation.versionNumber} publishes about 2 minutes after its scan`;
    }

    const invoice = await invoiceOf(caseRecord.id);
    if (invoice) {
      const orderIds = (await paymentsOf(invoice.id)).map((p) => p.razorpayOrderId).filter(Boolean);
      if (orderIds.length) {
        const events = await prisma.integrationInbox.findMany({ where: { source: 'razorpay', status: 'received', entityId: { in: orderIds } } });
        if (events.length) await services.runRazorpayWebhookWorker({ db: prisma, env, logger: quiet, scope: { orderIds } });
      }
    }

    if (publishing) return note(request, publishing);
    if (!quotation) return note(request, `Deal created in fake Bitrix; type "quote ${request.referenceNumber}"`);
    return note(request, `quotation v${quotation.versionNumber} is ${quotation.status}`);
  }

  async function pass() {
    assertIsolated();
    for (const request of await trackedRequests()) {
      try {
        if (request.reviewStatus === 'approved') await advanceCase(request);
        else if (['awaiting_documents', 'in_review', 'changes_requested'].includes(request.reviewStatus)) await advanceApproval(request);
        else note(request, `request is ${request.reviewStatus}; nothing to do`);
      } catch (err) {
        note(request, `step failed: ${err.publicCode || err.code || err.name}`);
      }
    }
  }

  async function pick(value) {
    const requests = await trackedRequests();
    if (!requests.length) throw new ManualError('no_request', 'No tracked request yet: submit one in the app with a test number');
    if (!value) {
      if (requests.length > 1) throw new ManualError('which_request', `Name the request: ${requests.map((r) => r.referenceNumber).join(', ')}`);
      return requests[0];
    }
    const found = requests.find((r) => String(r.id) === value || String(r.referenceNumber).toUpperCase() === value.toUpperCase());
    if (!found) throw new ManualError('request_not_tracked', `${value} is not a request of this run`);
    return found;
  }

  async function dealOf(value) {
    const request = await pick(value);
    const caseRecord = await caseOf(request.id);
    const dealId = dealIdOf(caseRecord);
    if (!dealId) throw new ManualError('no_deal', `${request.referenceNumber} has no Deal yet (see "status")`);
    return { request, caseRecord, dealId };
  }

  async function deliverBitrix(dealId) {
    const res = await fakeBitrix.store.deliverWebhook({ targetUrl: `${apiUrl}/integrations/bitrix/deal-stage`, dealId, applicationToken: env.BITRIX_INBOUND_APPLICATION_TOKEN, fetchImpl });
    if (res.status !== 200) throw new ManualError('bitrix_webhook_rejected', `The API answered ${res.status} to the fake Bitrix webhook`);
    await services.runInboxWorker({ prisma, env, log: quiet, scope: { dealIds: [dealId] } });
  }

  async function quote({ request: value = null, amount = null } = {}) {
    assertIsolated();
    const price = amount === null ? '250000' : amount;
    if (!/^\d{1,9}(\.\d{1,2})?$/.test(price) || Number(price) <= 0) throw new ManualError('bad_amount', '--amount takes a positive number such as 250000');
    const { request, caseRecord, dealId } = await dealOf(value);
    const existing = await latestQuotation(caseRecord.id);
    if ((existing && existing.status === 'accepted') || (await invoiceOf(caseRecord.id))) throw new ManualError('already_accepted', 'The patient already accepted a quotation for this Case');
    const stamp = now().getTime();
    fakeBitrix.store.setQuotation(dealId, {
      profile: 'actual',
      pdfBytes: deterministicPdfBytes(`quotation-${caseRecord.referenceNumber}-${stamp}`),
      fileName: `${caseRecord.referenceNumber}-quotation-${stamp}.pdf`,
      amount: price,
      currency: 'INR',
      stageId: QUOTED_STAGE,
    });
    await deliverBitrix(dealId);
    await pass();
    return `${request.referenceNumber}: quotation of INR ${price} added in fake Bitrix`;
  }

  async function pay({ request: value = null } = {}) {
    assertIsolated();
    const { request, caseRecord } = await dealOf(value);
    const invoice = await invoiceOf(caseRecord.id);
    if (!invoice) throw new ManualError('no_invoice', 'No invoice yet: accept the quotation in the app and open the invoice');
    const payments = await paymentsOf(invoice.id);
    if (paidTotal(payments) >= Number(invoice.amount)) throw new ManualError('already_paid', 'The invoice is already paid');
    if (payments.some((p) => p.status === 'pending' && !p.razorpayOrderId)) {
      throw new ManualError('ambiguous_payment', 'A pending payment has no Razorpay order; it is not retried. Inspect it before going on');
    }
    let payment = payments.find((p) => p.status === 'pending' && p.razorpayOrderId);
    if (!payment) {
      const out = await services.createPaymentOrder({
        userId: request.userId, invoiceId: String(invoice.id), idempotencyKey: `pc-manual-${runId}-${invoice.id}-${payments.length}`, body: { mode: 'full' }, env, db: prisma,
      });
      if (!out || out.outcome !== 'ok') throw new ManualError('ambiguous_payment', 'The payment order outcome is uncertain; it is not retried');
      payment = { id: out.payload.paymentId, razorpayOrderId: out.payload.razorpay.orderId };
    }
    const orderId = payment.razorpayOrderId;
    const gateway = fakeRazorpay.store.getState();
    if (!gateway.orders[orderId]) throw new ManualError('order_not_from_this_run', 'The payment order is not in this run’s fake Razorpay (use --resume with the run that created it)');
    const captured = Object.values(gateway.payments).find((p) => p.order_id === orderId && p.status === 'captured');
    const paymentId = captured ? captured.id : fakeRazorpay.store.captureTestPayment(orderId).payment.id;
    const delivery = await fakeRazorpay.store.deliverWebhook({ targetUrl: `${apiUrl}/integrations/razorpay/webhook`, event: 'payment.captured', orderId, paymentId, fetchImpl });
    if (delivery.status !== 200) throw new ManualError('razorpay_webhook_rejected', `The API answered ${delivery.status} to the fake Razorpay webhook`);
    await services.runRazorpayWebhookWorker({ db: prisma, env, logger: quiet, scope: { orderIds: [orderId] } });
    const fresh = await prisma.payment.findUnique({ where: { id: payment.id } });
    if (!fresh || fresh.status !== 'completed') throw new ManualError('payment_not_completed', `The webhook was delivered but the payment is ${fresh ? fresh.status : 'missing'}`);
    return `${request.referenceNumber}: simulated payment of ${invoice.currency} ${Number(fresh.amount)} completed (no money moved)`;
  }

  async function won({ request: value = null } = {}) {
    assertIsolated();
    const { request, caseRecord, dealId } = await dealOf(value);
    if (caseRecord.status === 'completed') return `${request.referenceNumber}: the Case is already completed`;
    const invoice = await invoiceOf(caseRecord.id);
    if (!invoice || paidTotal(await paymentsOf(invoice.id)) < Number(invoice.amount)) throw new ManualError('not_paid', 'Simulate the payment first ("pay")');
    fakeBitrix.store.updateDealStage(dealId, WON_STAGE);
    await deliverBitrix(dealId);
    const after = await caseOf(request.id);
    return `${request.referenceNumber}: Deal moved to WON; the Case is ${after.status}`;
  }

  async function describe(request) {
    const documents = await documentsOf(request.id);
    const caseRecord = await caseOf(request.id);
    const quotation = caseRecord && (await latestQuotation(caseRecord.id));
    const invoice = caseRecord && (await invoiceOf(caseRecord.id));
    const payments = invoice ? await paymentsOf(invoice.id) : [];
    return [
      `${request.referenceNumber} (id ${request.id}): request ${request.status}, review ${request.reviewStatus}`,
      `  documents  ${documents.length ? documents.map((d) => `${d.scanStatus}/${d.reviewStatus}`).join(', ') : 'none'}`,
      `  case       ${caseRecord ? `${caseRecord.referenceNumber} ${caseRecord.status}, Deal ${dealIdOf(caseRecord) || 'not created'}` : 'none'}`,
      `  quotation  ${quotation ? `v${quotation.versionNumber} ${quotation.status}, scan ${quotation.scanStatus}, ${quotation.currency} ${Number(quotation.amount)}` : 'none'}`,
      `  invoice    ${invoice ? `${invoice.invoiceNumber} ${invoice.status}, ${invoice.currency} ${Number(invoice.amount)}, paid ${paidTotal(payments)}` : 'none'}`,
      `  payments   ${payments.length ? payments.map((p) => p.status).join(', ') : 'none'}`,
    ].join('\n');
  }

  async function status() {
    const requests = await trackedRequests();
    const isolation = isolationCheck();
    const lines = [`Run ${runId}, started ${new Date(startedAt).toISOString()}, test numbers ${phones.map(maskPhone).join(', ')}, isolation ${isolation.ok ? 'held' : 'LOST'}`];
    if (!requests.length) lines.push('No tracked request yet.');
    for (const request of requests) {
      lines.push(await describe(request));
      if (notes.get(request.id)) lines.push(`  waiting    ${notes.get(request.id)}`);
    }
    return lines.join('\n');
  }

  const final = async ({ request: value = null } = {}) => describe(await pick(value));

  return {
    trackedRequests,
    tick: () => serialized(pass),
    status: () => serialized(status),
    quote: (options) => serialized(() => quote(options)),
    pay: (options) => serialized(() => pay(options)),
    won: (options) => serialized(() => won(options)),
    final: (options) => serialized(() => final(options)),
    idle: () => queue,
  };
}

// ---- the real services, each limited to the ids the session gives it -----------------------------------------------------------------------------

// Required only after the sanitized environment is in place: these modules read it when they load.
function buildServices({ prisma, env }) {
  const requestReview = require('../../../src/modules/request-review/request-review.service');
  const { createAutoApproval } = require('../../../src/modules/request-review/auto-approval');
  const { run: bindRun } = require('../../private-charter-run-bind');
  const { runDealWorker } = require('../../../src/modules/bitrix/deal-worker.service');
  const { runDealDocumentWorker } = require('../../../src/modules/bitrix/deal-document-worker.service');
  const { authorizeShare } = require('../../../src/modules/bitrix/deal-document.service');
  const { runInboxWorker } = require('../../../src/modules/bitrix/deal-inbox.service');
  const bitrixInbox = require('../../../src/modules/bitrix/deal-inbox.store');
  const razorpayInbox = require('../../../src/modules/payments/razorpay-webhook.inbox.store');
  const { runQuotationSync } = require('../../../src/modules/bitrix/quotation-sync.service');
  const { sweepPendingQuotationScans } = require('../../../src/modules/bitrix/quotation-scan.service');
  const { createQuotationStorage } = require('../../../src/modules/bitrix/quotation-storage');
  const { sweepQuotationAutoPublish } = require('../../../src/modules/quotations/quotation-auto-publish.service');
  const { createPaymentOrder } = require('../../../src/modules/payments/payment-orders.service');
  const { runRazorpayWebhookWorker } = require('../../../src/modules/payments/razorpay-webhook.worker');
  const autoApproval = createAutoApproval({ prisma, env });
  const storage = createQuotationStorage();

  return {
    scanRequestDocuments: async ({ requestId }) => {
      const documents = await prisma.requestDocument.findMany({ where: { serviceRequestId: requestId, supersededAt: null, scanStatus: { in: ['pending', 'error'] } }, select: { id: true } });
      for (const { id } of documents) await requestReview.scanRequestDocument(id);
    },
    bindRunId: ({ requestId, ownerId, runId, env: runEnv, prisma: db }) => bindRun({
      argv: [String(requestId), '--owner-id', String(ownerId), '--run-id', runId], env: { ...runEnv, ALLOW_PRIVATE_CHARTER_RUN_BINDING: 'true' }, prisma: db,
    }),
    autoApprove: ({ requestId }) => autoApproval.processRequest(requestId),
    runDealWorker,
    authorizeShare,
    runDocumentWorker: runDealDocumentWorker,
    runInboxWorker: ({ scope, ...rest }) => runInboxWorker({ ...rest, store: scopedInboxStore(bitrixInbox, prisma, bitrixInbox.SOURCE, scope.dealIds) }),
    runQuotationSync,
    scanQuotation: sweepPendingQuotationScans,
    autoPublishQuotation: ({ caseId, quotationId }) => sweepQuotationAutoPublish({ prisma, storage, env, caseIds: [caseId], quotationIds: [quotationId] }),
    createPaymentOrder,
    runRazorpayWebhookWorker: ({ scope, ...rest }) => runRazorpayWebhookWorker({ ...rest, deps: { inbox: scopedInboxStore(razorpayInbox, prisma, 'razorpay', scope.orderIds) } }),
  };
}

// ---- processes --------------------------------------------------------------------------------------------------------------------------------

function buildManualEnv({ role, uploadDir, certsFile, ...options }) {
  const env = buildPrivateCharterChildEnv({ ...options, role });
  env.HC_UPLOAD_DIR = uploadDir;
  env.PHONE_OTP_PROVIDER = 'firebase';
  if (role === 'api') {
    env.HC_MANUAL_API = 'true';
    env[ENV_CERTS] = certsFile;
  }
  return env;
}

function startApi({ env, logFile, log = console }) {
  const child = spawn(process.execPath, ['--require', PRELOAD, API_ENTRY], { cwd: BACKEND_ROOT, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  let ready = false;
  const capture = (chunk) => {
    for (const raw of String(chunk).split(/\r?\n/)) {
      if (!raw.trim()) continue;
      const line = processManager.redactLine(raw);
      fs.appendFileSync(logFile, `${line}\n`);
      if (/listening on/i.test(line)) ready = true;
      else if (/error|refus|fail/i.test(line)) log.log(`  [api] ${line}`);
    }
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  const hasExited = () => child.exitCode !== null || child.signalCode !== null;
  return {
    child,
    isReady: () => ready,
    hasExited,
    stop: () => new Promise((resolve) => {
      if (hasExited()) return resolve();
      const force = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(force); resolve(); });
      try { child.send({ type: 'shutdown' }); } catch { try { child.kill(); } catch { /* gone */ } }
      return undefined;
    }),
  };
}

function isolationFromEvidence(evidenceFile) {
  let lines;
  try {
    lines = fs.readFileSync(evidenceFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return { ok: false, problems: ['evidence_unreadable'] };
  }
  const blocked = lines.filter((e) => String(e.kind).startsWith('blocked_'));
  return { ok: !blocked.length, problems: [...new Set(blocked.map((e) => e.destination || e.kind))] };
}

const closeFake = async (fake) => {
  if (!fake) return;
  const closing = fake.close();
  fake.server.closeAllConnections?.();
  await closing;
};

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const envFile = config.readDotEnvFile();
  let values = selectDatabase(envFile);
  if (!isDevelopmentDatabase(databaseOfUrl(values.DATABASE_URL)) || !isLoopbackDatabase(values.DATABASE_URL)) {
    throw new ManualError('database_refused', 'PC_E2E_DATABASE_URL must be the disposable database on this machine');
  }

  const runId = opts.resume || generatePrivateCharterRunId();
  const runDir = path.join(RUNS_DIR, runId);
  const stateFile = path.join(runDir, 'manual.json');
  if (opts.resume && !fs.existsSync(stateFile)) throw new ManualError('unknown_run', `${runId} is not an earlier manual run`);
  const state = opts.resume ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { runId, startedAt: new Date().toISOString(), phones: [] };
  state.phones = testPhones(opts, { saved: state.phones });
  config.checkGeneralWorkerAbsent();
  await processManager.assertPortsFree([DEFAULT_API_PORT]);

  const uploadDir = path.join(runDir, 'uploads');
  const certsFile = path.join(runDir, 'firebase-public-certs.json');
  const evidenceFile = path.join(runDir, 'egress-evidence.jsonl');
  fs.mkdirSync(uploadDir, { recursive: true });
  values = withDisposableDefaults(values, runDir);
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  fs.writeFileSync(evidenceFile, '');

  console.log('Downloading the Firebase public certificates (the only external request of this run)...');
  const firebase = await fetchFirebaseCerts();
  fs.writeFileSync(certsFile, JSON.stringify(firebase));

  let api = null;
  let prisma = null;
  let fakeBitrix = null;
  let fakeRazorpay = null;
  let timer = null;
  let rl = null;
  try {
    const idSeed = Math.floor(Date.now() / 1000) - 1_700_000_000;
    fakeBitrix = createFakeBitrixServer({ stateFile: path.join(runDir, 'fake-bitrix-state.json'), firstDealId: 9_000_000_000 + idSeed * 10, firstFileId: 7_000_000_000 + idSeed * 100 });
    fakeRazorpay = createFakeRazorpayServer({
      stateFile: path.join(runDir, 'fake-razorpay-state.json'),
      keyId: TEST_RAZORPAY_CREDENTIALS.keyId, keySecret: TEST_RAZORPAY_CREDENTIALS.keySecret, webhookSecret: TEST_RAZORPAY_CREDENTIALS.webhookSecret,
      firstSeq: idSeed,
    });
    const bitrix = await fakeBitrix.listen();
    const razorpay = await fakeRazorpay.listen();
    const realPortal = webhookHost(envFile.BITRIX24_WEBHOOK_URL);
    const shared = {
      runId, apiPort: DEFAULT_API_PORT, envFileValues: values, evidenceFile, uploadDir, certsFile,
      fakeBitrixOrigin: `http://${bitrix.host}:${bitrix.port}`, fakeRazorpayOrigin: `http://${razorpay.host}:${razorpay.port}`,
      blockedHosts: realPortal ? [realPortal] : [],
    };

    // This process: the same sanitized environment, loopback only.
    const first = buildManualEnv({ ...shared, role: 'driver' });
    for (const key of Object.keys(values)) process.env[key] = '';
    Object.assign(process.env, first);
    const guard = egressGuard.install({ role: 'driver', policy: createPolicy({ blockedHosts: shared.blockedHosts, allowOnlyHosts: ['127.0.0.1', 'localhost', '::1'] }), evidenceFile, allowChildProcess: true });
    const selfTest = await guard.selfTestPromise;
    if (selfTest && !selfTest.ok) throw new ManualError('egress_self_test_failed', 'The network guard did not pass its self-test');
    installFakeServiceBridge({ env: first });

    ({ prisma } = require('../../../src/db/prisma'));
    await assertDisposableDatabase(prisma);
    if (!(await require('../../../src/integrations/clamav/clamav').isReady().catch(() => false))) throw new ManualError('clamav_unreachable', 'Start ClamAV first');
    const publisher = await prisma.adminUser.findFirst({ where: { status: 'active', disabledAt: null, role: 'admin' }, orderBy: { id: 'asc' }, select: { id: true } });
    if (!publisher) throw new ManualError('no_admin', 'The disposable database has no active admin (role "admin")');
    const cities = await prisma.geonamesCity.count();

    const apiEnv = buildManualEnv({ ...shared, role: 'api', autoPublishAdminId: publisher.id });
    const env = buildManualEnv({ ...shared, role: 'driver', autoPublishAdminId: publisher.id });
    const problems = [...privateCharterEnvProblems(apiEnv, 'api'), ...privateCharterEnvProblems(env, 'driver')];
    if (problems.length) throw new ManualError('unsafe_environment', `Unsafe environment: ${problems.join(', ')}`);
    Object.assign(process.env, env);

    api = startApi({ env: apiEnv, logFile: path.join(runDir, 'api.log') });
    await processManager.waitFor(() => {
      if (api.hasExited()) throw new ManualError('api_exited', `The API stopped while starting; see ${path.join(runDir, 'api.log')}`);
      return api.isReady();
    }, { timeoutMs: 60000, label: 'isolated API to listen' });

    const apiUrl = `http://127.0.0.1:${DEFAULT_API_PORT}`;
    const session = createManualSession({
      runId, startedAt: state.startedAt, phones: state.phones, prisma, env, services: buildServices({ prisma, env }), fakeBitrix, fakeRazorpay, apiUrl, adminId: publisher.id,
      isolationCheck: () => {
        const result = isolationFromEvidence(evidenceFile);
        return api.hasExited() ? { ok: false, problems: [...result.problems, 'api_exited'] } : result;
      },
    });

    console.log([
      '',
      `Manual run ${runId} is up. API ${apiUrl} (this machine only). Files: ${runDir}`,
      `Processing Private Charter requests of ${state.phones.map(maskPhone).join(', ')} created from now on${opts.resume ? ' and earlier in this run' : ''}.`,
      cities ? '' : 'The city table is empty: in the app, type a city and choose "Use ...".',
      '',
      'Mobile app, in another terminal (apps\\mobile):',
      `  $env:EXPO_PUBLIC_API_URL = "http://10.0.2.2:${DEFAULT_API_PORT}"     # USB phone: http://127.0.0.1:${DEFAULT_API_PORT} + adb reverse tcp:${DEFAULT_API_PORT} tcp:${DEFAULT_API_PORT}`,
      '  npx expo start --dev-client --clear',
      '',
      HELP,
    ].filter((line, i, all) => line || all[i - 1]).join('\n'));

    await new Promise((resolve) => {
      let stopping = false;
      let halted = false;
      let lastFailure = null;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        resolve();
      };
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(signal, stop);
      rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'manual> ' });
      rl.on('SIGINT', stop);
      rl.on('close', stop);
      api.child.once('exit', () => { if (!stopping) console.log('\nThe API process stopped; see api.log. Press Ctrl+C.'); });

      const loop = async () => {
        if (stopping || halted) return;
        try {
          await session.tick();
        } catch (err) {
          if (err.code === 'isolation_lost') halted = true;
          const failure = err.name === 'ManualError' ? err.message : `Worker pass failed: ${err.code || err.name}`;
          if (failure !== lastFailure) console.log(`\n${failure}`);
          lastFailure = failure;
        }
        if (!stopping && !halted) timer = setTimeout(loop, PASS_EVERY_MS);
      };

      rl.on('line', async (line) => {
        try {
          const command = parseCommand(line);
          if (command) {
            if (command.name === 'quit' || command.name === 'exit') return stop();
            if (command.name === 'help') console.log(HELP);
            else if (['status', 'quote', 'pay', 'won', 'final'].includes(command.name)) console.log(await session[command.name](command));
            else console.log(`Unknown command "${command.name}". Type help.`);
          }
        } catch (err) {
          console.log(err.name === 'ManualError' ? err.message : `Failed: ${err.publicCode || err.code || err.name}`);
        }
        if (!stopping) rl.prompt();
        return undefined;
      });
      rl.prompt();
      loop();
    });

    console.log('\nStopping...');
    clearTimeout(timer);
    // Let a pass or command that is already running finish before anything is taken away from it.
    await Promise.race([session.idle(), new Promise((r) => setTimeout(r, 20000).unref())]);
    return 0;
  } finally {
    clearTimeout(timer);
    if (rl) rl.close();
    if (api) await api.stop();
    await closeFake(fakeBitrix);
    await closeFake(fakeRazorpay);
    if (prisma) await prisma.$disconnect().catch(() => undefined);
    console.log(`Stopped. To continue this run: node scripts/synthetic-e2e-orchestrator/private-charter/manual.js --resume ${runId}`);
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    console.error(`fatal: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  ManualError, HELP, parseArgs, parseCommand, testPhones, maskPhone, assertDisposableDatabase, fetchFirebaseCerts,
  createManualSession, buildServices, buildManualEnv, startApi, isolationFromEvidence, main,
};
