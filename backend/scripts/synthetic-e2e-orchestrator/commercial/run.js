// The Commercial Airlines (Stretcher / Wheelchair) E2E run, an extension of the synthetic orchestrator. Started by ../run.js when a Commercial option is
// given; without one, ../run.js is the Private Charter run it was.
//
//   node scripts/synthetic-e2e-orchestrator/run.js --travel-type stretcher|wheelchair --gate-only    start the harness processes, check them, stop them
//   node scripts/synthetic-e2e-orchestrator/run.js --travel-type stretcher|wheelchair                the guided run (needs a terminal; headed browser)
//   node scripts/synthetic-e2e-orchestrator/run.js --resume-deal <runId>                             resume an interrupted Deal creation
//   node scripts/synthetic-e2e-orchestrator/run.js --resume-run <runId>                              continue a run that stopped at detect-1 or at a publication step
//   node scripts/synthetic-e2e-orchestrator/run.js --cleanup-record <runId> [--confirm <what>]       record the manual cleanup (no external call)
//
// Every STEP that creates or changes something outside this machine asks for its own typed approval naming the target. Not behind a typed phrase: the DNS
// lookup of the portal host, the web export (unguarded), the Firebase token check and the patient's quotation download from the test bucket.
// No general worker, job or scheduler is ever started.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const engine = require('./engine');
const reportStorage = require('./reportStorage');
const config = require('./config');
const { buildCommercialEnv, apiAllowedHosts } = require('./env');
const { buildSequence, TRAVEL_TYPES } = require('./sequence');
const steps = require('./steps');
const cleanupRecord = require('./cleanupRecord');
const resume = require('./resume');
const processes = require('./processes');
const { assertGate, LIMITS } = require('./gate');
const { replayOwnCapturedEvent } = require('./replay');
const quotationPdf = require('./quotationPdf');
const { MIN_SETTLE_SECONDS } = require('../../../src/modules/quotations/quotation-auto-publish.config');
const { DEVELOPMENT_DATABASES } = require('../../../src/common/safety/development-databases');
const { RESULT_NAME: DEAL_RESULT, readResult: readDealResult } = require('./dealStep');

const BACKEND_ROOT = path.resolve(__dirname, '..', '..', '..');
const PORTAL_ROOT = path.resolve(BACKEND_ROOT, '..', 'apps', 'admin-portal');
const RUN_ID = /^RUN-[A-Za-z0-9][A-Za-z0-9-]{2,39}$/;
const WEBHOOK_WAIT_MS = 10 * 60 * 1000;
// The application's own minimum settle time, plus a margin for the difference between this clock and the database's.
const SETTLE_SECONDS = MIN_SETTLE_SECONDS + 5;
const SETTLE_WAIT_MS = 6 * 60 * 1000;
const INPUT_ATTEMPTS = 3;
const EXPORT_SNAPSHOT_MS = 3000;
// SIGHUP: the console window was closed (Windows ends Node about 10 seconds later). SIGBREAK: Ctrl+Break. Task Manager, power loss and logoff give no signal.
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];
const ORCHESTRATOR_KEEPS = ['DATABASE_URL', 'CLAMAV_HOST', 'CLAMAV_PORT', 'CLAMAV_TIMEOUT_MS', 'CLAMAV_MAX_SIGNATURE_AGE_DAYS'];

const fail = (code, message = code) => Object.assign(new Error(message), { code });
const runDirOf = (runsDir, runId) => {
  if (!RUN_ID.test(runId || '')) throw fail('run_id_invalid');
  return path.join(runsDir, runId);
};

function terminalAsk() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  return (question) => new Promise((resolve) => {
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    prompt.on('SIGINT', () => process.emit('SIGINT')); // while a question is open readline receives Ctrl+C instead of the process
    prompt.question(question, (answer) => { prompt.close(); resolve(answer); });
  });
}

// Everything that must be released exactly once - on success, failure or a stop signal: first what must happen before anything is stopped, then newest first.
function createLifecycle(log = console) {
  const firsts = [];
  const releases = [];
  let running = null;
  return {
    add: (release) => { releases.push(release); },
    first: (release) => { firsts.push(release); },
    shutdown: () => {
      running = (running || Promise.resolve()).then(async () => {
        for (const release of [...firsts.splice(0), ...releases.splice(0).reverse()]) {
          // A closed console must not stop the cleanup: neither the release nor the report of its failure.
          try { await release(); } catch (err) { try { log.error(`[commercial] release failed: ${err.code || err.name}`); } catch { /* no console */ } }
        }
      });
      return running;
    },
  };
}

// Runs the lifecycle on a stop signal, then exits 130. Returns the function that removes the handlers.
function watchSignals(d, lifecycle) {
  const onSignal = () => {
    if (d.signals === process) for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {}); // writing to a closed console
    lifecycle.shutdown().finally(() => d.exit(130));
  };
  for (const signal of STOP_SIGNALS) d.signals.on(signal, onSignal);
  return () => { for (const signal of STOP_SIGNALS) d.signals.removeListener(signal, onSignal); };
}

// Nothing starts while a process of an earlier run is unresolved.
function requireRecovered(recovered, log) {
  const { terminated = [], unresolved = [], unverified = [] } = recovered;
  if (terminated.length || unresolved.length || unverified.length) log.log(`[commercial] orphan recovery: ${JSON.stringify(recovered)}`);
  if (unresolved.length) {
    const named = unresolved.map((u) => `${u.runId}${u.pid ? ` pid ${u.pid}` : ''}: ${u.reason}`).join('; ');
    throw fail('unresolved_processes', `processes of an earlier run are unresolved, so nothing was started: ${named}`);
  }
}

// Stops one child and waits (briefly) until it is gone.
function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    const force = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }, 8000);
    child.once('exit', () => { clearTimeout(force); resolve(); });
    try { child.kill(); } catch { clearTimeout(force); resolve(); }
  });
}

// ---- the harness stack: web export (unguarded), filtering proxy, static server, API (guarded), Admin Portal (unguarded), webhook forwarder --------
async function startStack({ runDir, runId, travelType, envFileValues, local, policy, log, registry, onStopper = () => {}, deps = {} }) {
  const childEnv = require('../childEnv');
  const processManager = deps.processManager || require('../processManager');
  const webBuild = deps.webBuild || require('../webBuild');
  const spawn = deps.spawn || require('child_process').spawn;
  const stops = [];
  const stopAll = async () => { for (const stop of stops.splice(0).reverse()) { try { await stop(); } catch { /* keep releasing */ } } };
  onStopper(stopAll); // published at once: an interrupt during start-up still stops what has started
  try {
    const { PORTS } = config;
    await processManager.assertPortsFree(Object.values(PORTS));
    const evidenceFile = path.join(runDir, 'egress-evidence.jsonl');
    fs.writeFileSync(evidenceFile, '');
    const envFor = (role, extra = {}) => buildCommercialEnv({ role, travelType, runId, envFileValues, local, evidenceFile, ...extra });
    const marker = processes.runMarker(runId);
    const track = (role, child, markers) => {
      registry.add(role, child.pid, markers);
      child.once('exit', () => registry.ended(child.pid));
    };
    const listening = (role) => registry.add(role, process.pid, [], { inProcess: true });

    const snapshot = () => { if (registry.snapshot) registry.snapshot(); };
    // The export's own workers come and go: its process tree is recorded while it runs.
    let watching = null;
    let prepared;
    try {
      prepared = await webBuild.prepareBundle({
        runDir, log,
        exporter: (options) => webBuild.runExport({
          ...options,
          onSpawn: (child) => {
            stops.push(() => stopChild(child));
            track('web-export', child, ['export', runId]);
            watching = setInterval(() => { try { snapshot(); } catch { /* the next boundary snapshot reports it */ } }, EXPORT_SNAPSHOT_MS);
          },
        }),
      });
    } finally {
      if (watching) clearInterval(watching);
    }
    const { outDir, bundle } = prepared;
    snapshot();
    const { createEgressProxy } = require('../egressProxy');
    const proxy = createEgressProxy({ policy, evidenceFile });
    const { port: proxyPort } = await proxy.listen();
    stops.push(() => proxy.close());
    listening('proxy');
    const web = await webBuild.serveStatic(outDir, PORTS.web);
    stops.push(() => web.close());
    listening('web-server');

    const apiEnv = envFor('api');
    const api = processManager.startChild({ role: 'api', entry: childEnv.API_ENTRY, env: apiEnv, log, extraArgs: [`--hc-run=${runId}`] });
    stops.push(() => api.stop());
    track('api', api.child, ['egressGuard.preload.js', 'synthetic-e2e-api.js', `--hc-run=${runId}`]);
    await processManager.waitFor(() => {
      if (api.hasExited()) throw fail('api_exited', `the Commercial API exited during start-up: ${api.tail().slice(-6).join(' | ')}`);
      return api.isReady();
    }, { timeoutMs: 90000, label: 'the Commercial API to report ready' });

    const portalEnv = {};
    for (const key of childEnv.SYSTEM_KEYS) if (process.env[key] !== undefined) portalEnv[key] = process.env[key];
    portalEnv.VITE_API_BASE_URL = `http://localhost:${PORTS.api}`;
    const portal = spawn(process.execPath, [marker, path.join(PORTAL_ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(PORTS.portal), '--strictPort'],
      { cwd: PORTAL_ROOT, env: portalEnv, stdio: 'ignore', windowsHide: true });
    stops.push(() => stopChild(portal));
    track('admin-portal', portal, [marker, 'vite.js']);
    await processManager.waitFor(async () => {
      if (portal.exitCode !== null) throw fail('portal_exited', 'the Admin Portal exited during start-up');
      return (await processManager.checkPortFree(PORTS.portal)).free === false;
    }, { timeoutMs: 60000, label: 'the Admin Portal' });

    const { createWebhookForwarder } = require('./webhookForwarder');
    const forwarder = createWebhookForwarder({ port: PORTS.forwarder, upstreamPort: PORTS.api, log: (m) => log.log(`[forwarder] ${m}`) });
    await forwarder.listen();
    stops.push(() => forwarder.close());
    listening('forwarder');
    snapshot(); // the Admin Portal's helpers included

    // The gate asks the address the API is bound to; browsers keep "localhost" (the Admin cookies are SameSite=Strict, and the portal is on localhost).
    const urls = { api: `http://127.0.0.1:${PORTS.api}`, web: `http://127.0.0.1:${PORTS.web}`, portal: `http://localhost:${PORTS.portal}`, forwarder: `http://127.0.0.1:${PORTS.forwarder}` };
    const evidence = require('../egressEvidence');
    return {
      web: { url: `http://localhost:${PORTS.web}` }, portalUrl: urls.portal, forwarder, envFor, stopAll,
      egress: { proxyUrl: `http://127.0.0.1:${proxyPort}`, policy, proxy, blockedHosts: policy.snapshot().blockedHosts },
      gate: {
        evidenceFile, apiEnv, apiPid: api.child.pid, apiPort: PORTS.api, expectedAllowHosts: apiAllowedHosts(envFileValues, local), proxyPort, urls, bundle,
        processes: { api: () => !api.hasExited(), admin_portal: () => portal.exitCode === null && portal.signalCode === null },
        // The Admin Portal's own processes, verified as this run's (PID, creation time, markers), for the listener check.
        portalPort: PORTS.portal, portalProcesses: () => (registry.verifiedTree ? registry.verifiedTree('admin-portal', portal.pid) : null),
      },
      // Anything a guarded process (the API or a stage) was refused during the run.
      violations: () => evidence.summarize(evidence.readAll(evidenceFile), ['api']).violations,
    };
  } catch (err) {
    await stopAll();
    throw err;
  }
}

// ---- what each step does -----------------------------------------------------------------------------------------------------------------------
// The Deal ID goes into the manifest as soon as it exists, whatever happens next. Recorded is NOT verified.
async function absorbDealRecord({ prisma, manifest, runDir }) {
  let result = readDealResult(path.join(runDir, DEAL_RESULT));
  if (!result && prisma && manifest.target.caseId) {
    const link = await prisma.bitrixDealLink.findUnique({ where: { caseId: manifest.target.caseId } });
    if (link && link.bitrixDealId) result = { dealId: String(link.bitrixDealId), source: 'link', verification: 'pending', problem: null };
  }
  if (!result || !result.dealId) return null;
  manifest.target = { ...manifest.target, dealId: String(result.dealId) };
  manifest.deal = { dealId: String(result.dealId), source: result.source, verification: result.verification || 'pending', problem: result.problem || null };
  engine.writeManifest(runDir, manifest);
  return manifest.deal;
}

function buildHandlers(ctx) {
  const { prisma, stack, verify, ask, log, spawnStep, settlement, travelType, identity, phone, pdfPath, runDir } = ctx;
  const remember = (extra) => { ctx.manifest.target = { ...ctx.manifest.target, ...extra }; engine.writeManifest(runDir, ctx.manifest); };
  const addKey = (key) => { ctx.manifest.storageKeys = [...new Set([...(ctx.manifest.storageKeys || []), key])]; };
  const workers = (stepId, when) => engine.assertNoWorkers(stepId, when, ctx.workersRunning);
  const done = async (stepInfo) => {
    workers(stepInfo.id, 'before the manual pause');
    const answer = ask && await ask(`${stepInfo.title}. Type "done" when finished: `);
    workers(stepInfo.id, 'after the manual pause');
    if (String(answer || '').trim() !== 'done') throw new engine.StepError(stepInfo.id, 'not_confirmed');
  };
  // The patient and Admin work in their OWN browser: each action is asked for, confirmed with "done", and proven afterwards from the database where it can be.
  const patientDoes = (id, what) => done({ id, title: `As this run's patient, in your browser at ${stack.web.url}/my-requests, open ${ctx.manifest.target.caseReference} and ${what}` });
  const checkIsolation = (stepId) => {
    if (stack.violations && stack.violations().length) throw new engine.StepError(stepId, 'egress_violation_recorded', 'a guarded process tried a refused destination');
  };
  const requireVerifiedDeal = (stepId) => {
    if (!ctx.manifest.deal || ctx.manifest.deal.verification !== 'verified') throw new engine.StepError(stepId, 'deal_not_verified', 'the recorded Deal ID has not been verified');
  };
  const start = async (stepId, command, role) => {
    const result = await spawnStep({
      ...command, env: stack.envFor(role, role === 'publish' ? { publishFrom: ctx.manifest.startedAt } : {}), log, nodeArgs: ctx.runId ? [processes.runMarker(ctx.runId)] : [],
      onSpawn: (child) => {
        if (!ctx.registry) return;
        ctx.lifecycle.add(() => stopChild(child));
        child.once('exit', () => ctx.registry.ended(child.pid));
        ctx.registry.add(`stage:${role}`, child.pid, [processes.runMarker(ctx.runId), 'egressGuard.preload.js']);
      },
    });
    if (result.code !== 0) throw new engine.StepError(stepId, `exit_${result.code}`, 'the step did not complete; read its output above');
    checkIsolation(stepId);
  };
  // A one-time runner: its readiness pass (approved by the engine), then a separately approved execution.
  const runStage = async (stepInfo) => {
    requireVerifiedDeal(stepInfo.id);
    const target = ctx.manifest.target;
    await start(stepInfo.id, steps.runnerCommand(stepInfo.stage, target), stepInfo.stage);
    workers(stepInfo.id, 'before the execution approval');
    await engine.requireApproval({ step: { id: `${stepInfo.id}-execute`, title: `EXECUTE: ${stepInfo.title}` }, target, ask, log });
    workers(stepInfo.id, 'after the execution approval');
    await start(stepInfo.id, steps.runnerCommand(stepInfo.stage, target, { execute: true, workersChecked: true }), stepInfo.stage);
  };
  const awaitWebhook = async (stepInfo) => {
    const { orderId } = ctx.manifest.target;
    workers(stepInfo.id, 'before the webhook wait');
    await ctx.pollUntil({ intervalMs: 5000, timeoutMs: WEBHOOK_WAIT_MS, check: async () => {
      workers(stepInfo.id, 'during the webhook wait');
      const rows = await verify.storedWebhooks(prisma, orderId, stepInfo.outcome);
      return rows.length ? { done: true, value: rows } : { done: false, diagnostic: `waiting for the ${stepInfo.outcome} webhook` };
    } });
    workers(stepInfo.id, 'after the webhook wait');
  };
  const pay = async (stepInfo) => {
    // The checkout link is valid for 10 minutes and opens once; the return link for 30.
    await patientDoes(stepInfo.id, stepInfo.outcome === 'failed'
      ? 'press Pay Now and make the Razorpay TEST payment FAIL, then close the form'
      : 'press Pay Now and complete a SUCCESSFUL Razorpay TEST payment');
    remember(await verify.openPayment(prisma, ctx.manifest.target));
  };

  // Operations' upload of the REAL quotation PDF. The operator then gives their copy of the file as it is now in the Deal: it must be a PDF file, and for a
  // replacement a different one. Its content is not checked. A wrong path can be corrected at once, so that a typing mistake does not cost the run.
  const quotationUpload = (round) => async (stepInfo) => {
    await done(stepInfo);
    for (let attempt = 1; ; attempt += 1) {
      const file = await ask('Full path of your copy of that PDF, downloaded from the Deal\'s "Quotation PDF - Application" field: ');
      let problem;
      try {
        const source = quotationPdf.readSource(file);
        const earlier = (ctx.manifest.quotations || {})[round - 1];
        if (earlier && earlier.sha256 === source.sha256) throw Object.assign(new Error('same'), { code: 'replacement_is_the_same_file' });
        ctx.manifest.quotations = { ...ctx.manifest.quotations, [round]: { sourcePath: source.sourcePath, sha256: source.sha256, sizeBytes: source.sizeBytes } };
        engine.writeManifest(runDir, ctx.manifest);
        return { sha256: source.sha256 };
      } catch (err) {
        problem = err.code || 'source_file_unusable';
      }
      log.log(`[quotation] not accepted: ${problem}`);
      if (attempt >= INPUT_ATTEMPTS) throw new engine.StepError(stepInfo.id, 'quotation_source_not_accepted', problem);
      workers(stepInfo.id, 'before asking again');
    }
  };
  const sourceOf = (round) => (ctx.manifest.quotations || {})[round];
  const checkSynced = (round) => async () => verify.synced(prisma, ctx.manifest.target, round, (sourceOf(round) || {}).sha256, addKey);
  const checkContent = (round) => async () => verify.content(prisma, ctx.manifest.target, round, { source: sourceOf(round) });
  const waitSettled = async (stepInfo) => {
    workers(stepInfo.id, 'before the settle wait');
    await ctx.pollUntil({ intervalMs: 5000, timeoutMs: SETTLE_WAIT_MS, check: async () => {
      workers(stepInfo.id, 'during the settle wait');
      const remaining = await verify.settleRemaining(prisma, ctx.manifest.target, SETTLE_SECONDS);
      return remaining ? { done: false, diagnostic: `waiting ${Math.ceil(remaining / 1000)} s before the version may be published` } : { done: true, value: true };
    } });
    workers(stepInfo.id, 'after the settle wait');
  };
  const checkPublished = (round) => async () => {
    const v = await verify.published(prisma, ctx.manifest.target, round, { sourceSha256: (sourceOf(round) || {}).sha256, adminId: ctx.autoPublishAdminId });
    addKey(v.storageKey);
    return v;
  };

  return {
    preflight: async () => ({ passed: true }),
    submit: async () => {
      const submitted = await (ctx.manualRequest || require('./manualRequest')).handoff({
        prisma, webUrl: stack.web.url, userId: ctx.patientUserId, patientName: identity.patientName, phone, pdfPath, travelType, ask, log, checkWorkers: (when) => workers('submit', when),
      });
      ctx.manifest.reportSha256 = submitted.reportSha256;
      remember({ requestId: submitted.requestId });
      return { requestId: submitted.requestId, referenceNumber: submitted.referenceNumber };
    },
    'verify-submitted': async () => {
      const { storageKeys, ...target } = await verify.submitted(prisma, { requestId: ctx.manifest.target.requestId, travelType, patientName: identity.patientName, patientUserId: ctx.patientUserId, patientContact: phone, reportSha256: ctx.manifest.reportSha256 });
      // Before any Deal step: the report is where only the harness's isolated app puts it.
      try {
        await start('verify-submitted', reportStorage.command(storageKeys[0]), 'storage');
      } catch (err) {
        if (err.code === 'egress_violation_recorded') throw err;
        throw new engine.StepError('verify-submitted', 'report_not_in_test_bucket', 'the report is not confirmed in the test bucket');
      }
      storageKeys.forEach(addKey);
      remember(target);
    },
    'create-deal': async (s) => {
      const resultFile = path.join(runDir, DEAL_RESULT);
      await start(s.id, steps.dealCommand(ctx.manifest.target, { mode: 'check' }), 'deal');
      try {
        await start(s.id, steps.dealCommand(ctx.manifest.target, { mode: 'create', resultFile }), 'deal');
      } finally {
        // Also when the creation step failed or was interrupted after Bitrix24 answered. The first error is the one reported.
        await absorbDealRecord({ prisma, manifest: ctx.manifest, runDir }).catch((err) => log.error(`[commercial] the Deal record could not be saved: ${err.code || err.name}`));
      }
    },
    'verify-deal': async () => {
      const { dealId } = await verify.deal(prisma, ctx.manifest.target);
      requireVerifiedDeal('verify-deal');
      if (String(dealId) !== String(ctx.manifest.deal.dealId)) throw new engine.StepError('verify-deal', 'recorded_deal_differs_from_link');
    },
    stage: runStage,
    'verify-attached': async () => verify.attached(prisma, ctx.manifest.target),
    'admin-sign-in': async () => done({ id: 'admin-sign-in', title: `In your browser, open ${stack.portalUrl}/cases/${ctx.manifest.target.caseId}, sign in as Admin with your passkey and check it shows ${ctx.manifest.target.caseReference}` }),
    manual: done,
    'quotation-upload-1': quotationUpload(1),
    'quotation-upload-2': quotationUpload(2),
    'verify-synced-1': checkSynced(1),
    'verify-synced-2': checkSynced(2),
    'verify-content-1': checkContent(1),
    'verify-content-2': checkContent(2),
    'quotation-settle-1': waitSettled,
    'quotation-settle-2': waitSettled,
    'verify-published-1': checkPublished(1),
    'verify-published-2': checkPublished(2),
    'patient-sees-1': async () => patientDoes('patient-sees-1', 'view the quotation PDF'),
    'patient-sees-2': async () => patientDoes('patient-sees-2', 'view the new quotation PDF'),
    'patient-reject-1': async () => patientDoes('patient-reject-1', 'REJECT the quotation'),
    'verify-rejected-1': async () => { const { rejectedVersion } = await verify.rejected(prisma, ctx.manifest.target); ctx.manifest.rejectedVersion = rejectedVersion; },
    'patient-accept': async () => patientDoes('patient-accept', 'ACCEPT the quotation'),
    'verify-versions': async () => verify.versions(prisma, ctx.manifest.target, ctx.manifest.rejectedVersion),
    'verify-invoice': async () => remember(await verify.invoice(prisma, ctx.manifest.target)),
    'verify-not-completed': async () => {
      // The refusal itself is recorded by the server: a completion that was never attempted does not count.
      const attempts = await prisma.auditLog.findMany({ where: { caseId: ctx.manifest.target.caseId, action: 'bitrix.deal.completion_review_required' } });
      if (!attempts.length) throw new engine.StepError('verify-not-completed', 'no_refused_completion_recorded');
      return verify.caseStatus(prisma, ctx.manifest.target, 'verify-not-completed', false);
    },
    'pay-fail': pay,
    'pay-success': pay,
    'await-failed-webhook': awaitWebhook,
    'await-captured-webhook': awaitWebhook,
    'verify-unpaid': async () => verify.unpaid(prisma, ctx.manifest.target, settlement),
    'verify-settled': async () => verify.settled(prisma, ctx.manifest.target, settlement),
    'replay-webhook': async () => replayOwnCapturedEvent({ prisma, forwarder: stack.forwarder, target: ctx.manifest.target, secret: ctx.webhookSecret }),
    'verify-completed': async () => verify.caseStatus(prisma, ctx.manifest.target, 'verify-completed', true),
    'final-checks': async (s) => {
      const changed = verify.changedUnrelated(ctx.baseline, await verify.unrelatedSnapshot(prisma));
      const unfinished = await verify.unfinishedEvents(prisma, ctx.manifest.target);
      cleanupRecord.save(runDir, cleanupRecord.loadOrCreate(runDir, ctx.manifest));
      checkIsolation(s.id);
      if (changed.length) throw new engine.StepError(s.id, 'unrelated_records_changed', `unrelated records changed: ${changed.slice(0, 10).join(', ')}`);
      if (unfinished.length) throw new engine.StepError(s.id, 'events_left_unfinished', JSON.stringify(unfinished));
      return { unrelatedChanged: 0, unfinished: 0 };
    },
  };
}

// Said at every start that relies on a waiver (config.backupWaiver). -> what the manifest records, or null.
function announceBackupWaiver(local, log) {
  const waiver = config.backupWaiver(local);
  if (waiver) log.log(`[commercial] WARNING: ${config.WAIVER_WARNING}: ${waiver.backupFile}`);
  return waiver;
}

// ---- the run -----------------------------------------------------------------------------------------------------------------------------------
function defaultDeps() {
  return {
    readEnvFile: () => require('../config').readDotEnvFile(),
    readLocal: () => config.readLocalConfig(),
    // Everything backend/.env holds is blanked in THIS process except what its read-only checks need; the guard then blocks the portal.
    openDatabase: async (envFileValues) => {
      for (const key of Object.keys(envFileValues)) process.env[key] = '';
      for (const key of ORCHESTRATOR_KEEPS) if (envFileValues[key] !== undefined) process.env[key] = envFileValues[key];
      const { prisma } = require('../../../src/db/prisma');
      await require('../config').checkDatabaseIdentity(prisma, { allowedDatabases: DEVELOPMENT_DATABASES });
      return prisma;
    },
    createPolicy: async (envFileValues) => {
      const { webhookHost } = require('../../../src/modules/bitrix/bitrix-config');
      const host = webhookHost(envFileValues.BITRIX24_WEBHOOK_URL);
      const addresses = await require('../run').resolvePortalAddresses(host);
      const policy = require('../egressPolicy').createPolicy({ blockedHosts: host ? [host] : [], blockedIps: addresses });
      const guard = require('../egressGuard').install({ role: 'orchestrator', policy, allowChildProcess: true, allowWorkerThreads: true });
      return { policy, selfTest: guard.selfTestPromise };
    },
    clamavReady: () => require('../../../src/integrations/clamav/clamav').isReady(),
    // What is running NOW, with its identity: [{ pid, commandLine }].
    workersRunning: () => require('../processGuard').backgroundWorkerStatus().matches,
    // Is the application's automatic publication usable for this run? Its own settings rules on the publish process's environment, and its own Admin check.
    // Local reads only. null, or a code.
    publisherProblem: async ({ prisma, envFileValues, local, travelType, runId }) => {
      const env = buildCommercialEnv({ role: 'publish', travelType, runId, envFileValues, local, evidenceFile: '', publishFrom: new Date().toISOString() });
      const { settings, problem } = require('../../../src/modules/quotations/quotation-auto-publish.config').readSettings(env);
      if (problem) return problem;
      if (!settings.serviceKeys.includes(TRAVEL_TYPES[travelType].serviceKey)) return 'service_not_enabled';
      return require('../../../src/modules/quotations/quotation-auto-publish.service').adminProblem({ prisma, now: () => new Date() }, settings.adminId);
    },
    recoverOrphans: (runsDir) => processes.recoverOrphans(runsDir),
    createRegistry: (runDir, runId) => processes.createRegistry(runDir, runId),
    startStack,
    assertGate,
    ask: terminalAsk(),
    registration: () => require('./manualRegistration'),
    manualRequest: () => require('./manualRequest'),
    verify: () => require('./verify'),
    spawnStep: steps.spawnStep,
    pollUntil: (options) => require('../pollUtil').pollUntil(options),
    settlement: (prisma, caseId) => require('../../../src/modules/payments/case-settlement').caseSettlement(prisma, caseId),
    signals: process,
    exit: (code) => process.exit(code),
    log: console,
  };
}

async function orchestrate(opts, base, overrides = {}) {
  const d = { ...defaultDeps(), ...overrides };
  const { travelType } = opts;
  if (!TRAVEL_TYPES[travelType]) throw fail('travel_type_invalid', '--travel-type must be stretcher or wheelchair');
  if (opts.headless) throw fail('headless_refused', 'a Commercial run needs a visible browser (passkey and Razorpay are done by you)');
  const { generateCommercialRunId, buildCommercialIdentity } = require('./identity');
  const runId = generateCommercialRunId();
  const runDir = path.join(base.runsDir, runId);

  // Before anything else, so that nothing (a stale backup, say) can keep a dead run's processes from being recovered. Ends only verified processes of it.
  requireRecovered(d.recoverOrphans(base.runsDir), d.log);
  // ---- preflight: nothing is started and nothing external is touched until all of it passes -------------------------------------------------
  const envFileValues = d.readEnvFile();
  const local = d.readLocal();
  const problems = config.preflightProblems(local, envFileValues);
  if (problems.length) throw fail('preflight_failed', `preflight refused: ${problems.join(', ')}`);
  const backupRestore = announceBackupWaiver(local, d.log);
  engine.assertNoWorkers('preflight', 'at start', d.workersRunning);
  if (!opts.gateOnly && !d.ask) throw fail('approval_unavailable', 'a guided run needs an interactive terminal');

  const lifecycle = createLifecycle(d.log);
  const unwatch = watchSignals(d, lifecycle);
  try {
    const { policy, selfTest } = await d.createPolicy(envFileValues); // the guard is in place before the database client loads
    const prisma = await d.openDatabase(envFileValues);
    lifecycle.add(async () => { if (prisma && prisma.$disconnect) await prisma.$disconnect(); });
    if (!(await d.clamavReady())) throw fail('clamav_not_ready', 'ClamAV is not ready (start it; signatures must be recent)');
    const publisher = await d.publisherProblem({ prisma, envFileValues, local, travelType, runId });
    if (publisher) throw fail('auto_publication_unavailable', `automatic publication cannot run: ${publisher}`);
    fs.mkdirSync(runDir, { recursive: true });
    const registry = d.createRegistry(runDir, runId);
    lifecycle.add(() => registry.close()); // added first, so it runs after everything it records has been stopped
    lifecycle.first(() => registry.terminate()); // before any handle is stopped: the process trees are recorded while their parents are alive
    const stack = await d.startStack({ runDir, runId, travelType, envFileValues, local, policy, log: d.log, registry, onStopper: (stop) => lifecycle.add(stop) });
    lifecycle.add(() => stack.stopAll());

    // ---- the gate: nothing below runs unless every required check PASSED (a skipped or unverifiable one is not a pass) ----------------------
    // A pass is never "isolated": the report and the console keep the required checks and the limitations apart.
    const report = (outcome, checks) => fs.writeFileSync(path.join(runDir, 'gate-report.json'), JSON.stringify({
      runId, outcome, isolation: 'partial', requiredChecks: checks.filter((c) => c.required), informationalLimitations: LIMITS,
    }, null, 2));
    const printGate = (checks) => {
      const line = (c) => d.log.log(`[gate]   ${c.status.toUpperCase()} ${c.name}${c.detail ? `: ${c.detail}` : ''}`);
      d.log.log('[gate] REQUIRED CHECKS');
      checks.filter((c) => c.required).forEach(line);
      d.log.log('[gate] INFORMATIONAL LIMITATIONS (not established; isolation is PARTIAL)');
      LIMITS.forEach(line);
    };
    let gate;
    try {
      gate = await d.assertGate({ ...stack.gate, orchestratorSelfTest: selfTest, workers: d.workersRunning, clamavReady: d.clamavReady });
    } catch (err) {
      report('required_checks_failed', err.checks || []);
      printGate(err.checks || []);
      throw err;
    }
    report('required_checks_passed', gate.checks);
    printGate(gate.checks);
    if (opts.gateOnly) {
      d.log.log('[commercial] required checks passed. Isolation is PARTIAL (see the limitations above). No patient or browser step was run.');
      return { exitCode: 0, runId };
    }

    const manifest = { runId, travelType, bucket: local.testBucket, startedAt: new Date().toISOString(), target: { travelType }, storageKeys: [], steps: {}, ...(backupRestore && { backupRestore }) };
    engine.writeManifest(runDir, manifest);
    const webhookUrl = `${local.tunnel.publicUrl.replace(/\/$/, '')}/integrations/razorpay/webhook`;
    await engine.requireApproval({
      step: { id: 'tunnel', title: `Confirm: the tunnel points at http://127.0.0.1:${config.PORTS.forwarder} (never the API) and the Razorpay TEST webhook is ${webhookUrl}` },
      target: {}, ask: d.ask, log: d.log,
    });
    engine.assertNoWorkers('tunnel', 'after the manual pause', d.workersRunning);

    const pool = base.loadPhonePool();
    const safety = d.safety || require('../safety');
    const registration = d.registration();
    const { phone, lock } = await registration.selectPhone(pool, { prisma, tryLock: (number) => safety.tryAcquirePhoneLock(base.locksDir, number, runId) });
    lifecycle.add(() => safety.releasePhoneLock(lock, runId));
    const identity = buildCommercialIdentity(runId, phone);
    manifest.patientName = identity.patientName;
    const fixtures = d.fixtures || require('../fixtures');
    const pdfPath = await fixtures.generateSyntheticPdf({ runId, outDir: runDir });
    const verify = d.verify();
    const baseline = await verify.unrelatedSnapshot(prisma);
    engine.writeManifest(runDir, manifest);

    await registration.assertNoAccount(prisma, { identity, phone });
    await engine.requireApproval({ step: { id: 'register', title: `You register one NEW E2E-TEST patient by hand in YOUR OWN browser at ${stack.web.url}/register (Firebase test phone)` }, target: {}, ask: d.ask, log: d.log });
    engine.assertNoWorkers('register', 'after the approval', d.workersRunning);
    const checkWorkers = (when) => engine.assertNoWorkers('register', when, d.workersRunning);
    manifest.registration = await registration.handoff({ prisma, webUrl: stack.web.url, identity, phone, ask: d.ask, log: d.log, checkWorkers });
    // Nothing continues from an account that was not verified as this run's.
    const patientUserId = manifest.registration && manifest.registration.userId;
    if (!Number.isInteger(patientUserId)) throw fail('registration_not_verified', 'no account was verified for this run');
    engine.writeManifest(runDir, manifest);

    const ctx = {
      prisma, stack, manifest, runDir, runId, registry, lifecycle, travelType, identity, phone, patientUserId, manualRequest: d.manualRequest(), pdfPath, baseline, verify, ask: d.ask, log: d.log,
      autoPublishAdminId: local.autoPublishAdminId,
      webhookSecret: envFileValues.RAZORPAY_WEBHOOK_SECRET, spawnStep: d.spawnStep, settlement: d.settlement, pollUntil: d.pollUntil, workersRunning: d.workersRunning,
    };
    const onBoundary = () => { if (registry.snapshot) registry.snapshot(); }; // anything started since
    await engine.runSequence({ steps: buildSequence(travelType), handlers: buildHandlers(ctx), runDir, manifest, ask: d.ask, workersRunning: d.workersRunning, log: d.log, onBoundary });
    manifest.outcome = 'passed';
    engine.writeManifest(runDir, manifest);
    d.log.log(`[commercial] passed. Manual cleanup: --cleanup-record ${runId}`);
    return { exitCode: 0, runId };
  } finally {
    await lifecycle.shutdown();
    unwatch();
  }
}

// Only the Deal creation can be resumed (it is the one step no existing tool could continue). Same approval, worker checks, environment, process record,
// signal handling and ownership rules as a run.
async function resumeDeal(opts, base, overrides = {}) {
  const d = { ...defaultDeps(), ...overrides };
  const runDir = runDirOf(base.runsDir, opts.resumeDeal);
  const manifest = engine.readManifest(runDir);
  requireRecovered(d.recoverOrphans(base.runsDir), d.log);
  const envFileValues = d.readEnvFile();
  const local = d.readLocal();
  const problems = [...config.bitrixAndDatabaseProblems(envFileValues), ...config.storageProblems(local, envFileValues)];
  if (problems.length) throw fail('preflight_failed', `preflight refused: ${problems.join(', ')}`);
  engine.assertNoWorkers('resume-deal', 'at start', d.workersRunning);
  const lifecycle = createLifecycle(d.log);
  const unwatch = watchSignals(d, lifecycle);
  try {
    await engine.requireApproval({ step: { id: 'resume-deal', title: 'Resume the interrupted Deal creation (one scoped pass)' }, target: manifest.target, ask: d.ask, log: d.log });
    engine.assertNoWorkers('resume-deal', 'after the approval', d.workersRunning);
    const registry = d.createRegistry(runDir, manifest.runId); // appends to the run's record; earlier entries are kept
    lifecycle.add(() => registry.close());
    lifecycle.first(() => registry.terminate());
    const evidenceFile = path.join(runDir, 'egress-evidence.jsonl');
    const env = buildCommercialEnv({ role: 'deal', travelType: manifest.travelType, runId: manifest.runId, envFileValues, local, evidenceFile });
    const resultFile = path.join(runDir, DEAL_RESULT);
    const onSpawn = (child) => {
      lifecycle.add(() => stopChild(child));
      child.once('exit', () => registry.ended(child.pid));
      registry.add('stage:deal', child.pid, [processes.runMarker(manifest.runId), 'egressGuard.preload.js']);
    };
    let result;
    try {
      result = await d.spawnStep({ ...steps.dealCommand(manifest.target, { mode: 'resume', resultFile }), env, log: d.log, nodeArgs: [processes.runMarker(manifest.runId)], onSpawn });
    } finally {
      await absorbDealRecord({ manifest, runDir });
    }
    return { exitCode: result.code, runId: manifest.runId, deal: manifest.deal || null };
  } finally {
    await lifecycle.shutdown();
    unwatch();
  }
}

// Continues a run that stopped at detect-1 or at a publication step (resume.js says when, how often and from where). Same preflight, orphan recovery, isolated stack, gate, approvals, worker checks and
// signal handling as a run. Nothing of the stopped run is overwritten: the session writes into its own new folder, which also holds copies of the originals.
// Only the steps from the restart point on are handed to the engine, so nothing earlier can be made again.
async function resumeRun(opts, base, overrides = {}) {
  const d = { ...defaultDeps(), ...overrides };
  const runId = opts.resumeRun;
  const runDir = runDirOf(base.runsDir, runId);
  let manifest;
  try { manifest = engine.readManifest(runDir); } catch { throw fail('manifest_unreadable', 'the run has no readable manifest'); }
  const point = resume.publicationPoint(manifest); // null: the detect-1 resume and its own refusals
  resume.refuseOn(point ? resume.publicationManifestProblems(manifest, { runId }, point) : resume.manifestProblems(manifest, { runId }), 'resume_refused');
  const { travelType, target } = manifest;

  const envFileValues = d.readEnvFile();
  const local = d.readLocal();
  const problems = config.preflightProblems(local, envFileValues);
  if (local.testBucket !== manifest.bucket) problems.push('test_bucket_differs_from_the_run');
  if (problems.length) throw fail('preflight_failed', `preflight refused: ${problems.join(', ')}`);
  const backupRestore = announceBackupWaiver(local, d.log);
  engine.assertNoWorkers('resume-run', 'at start', d.workersRunning);
  if (!d.ask) throw fail('approval_unavailable', 'a resumed run needs an interactive terminal');

  const originals = resume.readOriginals(runDir);
  requireRecovered(d.recoverOrphans(base.runsDir), d.log); // also refuses while the run is still active

  const lifecycle = createLifecycle(d.log);
  const unwatch = watchSignals(d, lifecycle);
  try {
    const { policy, selfTest } = await d.createPolicy(envFileValues);
    const prisma = await d.openDatabase(envFileValues);
    lifecycle.add(async () => { if (prisma && prisma.$disconnect) await prisma.$disconnect(); });
    // -> the restart point (publication), or null (detect-1). Refuses when the records are not what the manifest says.
    const checkRecords = async () => {
      if (!point) { resume.refuseOn(await resume.recordProblems(prisma, manifest), 'resume_records_mismatch'); return null; }
      const state = await resume.publicationState(prisma, manifest, { round: point.round, adminId: local.autoPublishAdminId });
      resume.refuseOn(state.problems, 'resume_records_mismatch');
      return state.restartAt;
    };
    const restartAt = await checkRecords();
    if (!(await d.clamavReady())) throw fail('clamav_not_ready', 'ClamAV is not ready (start it; signatures must be recent)');
    const publisher = await d.publisherProblem({ prisma, envFileValues, local, travelType, runId });
    if (publisher) throw fail('auto_publication_unavailable', `automatic publication cannot run: ${publisher}`);
    await engine.requireApproval({ step: { id: 'resume-run', title: `Continue the stopped run ${runId} from ${restartAt || resume.RESUME_FROM} with its existing records (nothing earlier is repeated)` }, target, ask: d.ask, log: d.log });

    const session = resume.createSession(runDir, originals);
    const registry = d.createRegistry(runDir, runId); // appends to the run's record; earlier entries are kept
    lifecycle.add(() => registry.close());
    lifecycle.first(() => registry.terminate());
    const stack = await d.startStack({ runDir: session, runId, travelType, envFileValues, local, policy, log: d.log, registry, onStopper: (stop) => lifecycle.add(stop) });
    lifecycle.add(() => stack.stopAll());

    const report = (outcome, checks) => fs.writeFileSync(path.join(session, 'gate-report.json'), JSON.stringify({
      runId, outcome, isolation: 'partial', requiredChecks: checks.filter((c) => c.required), informationalLimitations: LIMITS,
    }, null, 2));
    const printGate = (checks) => checks.filter((c) => c.required).forEach((c) => d.log.log(`[gate]   ${c.status.toUpperCase()} ${c.name}${c.detail ? `: ${c.detail}` : ''}`));
    let gate;
    try {
      gate = await d.assertGate({ ...stack.gate, orchestratorSelfTest: selfTest, workers: d.workersRunning, clamavReady: d.clamavReady });
    } catch (err) {
      report('required_checks_failed', err.checks || []);
      printGate(err.checks || []);
      throw err;
    }
    report('required_checks_passed', gate.checks);
    printGate(gate.checks);

    const webhookUrl = `${local.tunnel.publicUrl.replace(/\/$/, '')}/integrations/razorpay/webhook`;
    await engine.requireApproval({
      step: { id: 'tunnel', title: `Confirm: the tunnel points at http://127.0.0.1:${config.PORTS.forwarder} (never the API) and the Razorpay TEST webhook is ${webhookUrl}` },
      target: {}, ask: d.ask, log: d.log,
    });
    engine.assertNoWorkers('tunnel', 'after the manual pause', d.workersRunning);

    const verify = d.verify();
    // The stopped session's baseline was never saved: unrelated changes are checked only from here on.
    const baseline = await verify.unrelatedSnapshot(prisma);
    fs.writeFileSync(path.join(session, 'baseline.json'), JSON.stringify(baseline));
    const ctx = {
      prisma, stack, manifest, runDir, runId, registry, lifecycle, travelType, identity: { patientName: manifest.patientName }, patientUserId: target.patientId, baseline, verify, ask: d.ask, log: d.log,
      autoPublishAdminId: local.autoPublishAdminId,
      webhookSecret: envFileValues.RAZORPAY_WEBHOOK_SECRET, spawnStep: d.spawnStep, settlement: d.settlement, pollUntil: d.pollUntil, workersRunning: d.workersRunning,
    };
    const handlers = buildHandlers(ctx);
    await handlers['admin-sign-in'](); // the Admin Portal is a new process: sign in again

    // Read-only, before the one resume is used up: the detection's own readiness pass (one Bitrix read, nothing written). The publication step has its own.
    if (!point) {
    await engine.requireApproval({ step: { id: 'resume-readiness', title: 'Readiness check of detect-1: one read-only Bitrix call, nothing is written' }, target, ask: d.ask, log: d.log });
    await resume.requireReady(() => d.spawnStep({
      ...steps.runnerCommand('detect', target), env: stack.envFor('detect'), log: d.log, nodeArgs: [processes.runMarker(runId)],
      onSpawn: (child) => {
        lifecycle.add(() => stopChild(child));
        child.once('exit', () => registry.ended(child.pid));
        registry.add('stage:detect', child.pid, [processes.runMarker(runId), 'egressGuard.preload.js']);
      },
    }));
    }
    if (stack.violations && stack.violations().length) throw fail('egress_violation_recorded', 'a guarded process tried a refused destination');
    engine.assertNoWorkers('resume-run', 'before resuming', d.workersRunning);
    // again: start-up takes minutes. A state that moved meanwhile is not resumed on the old decision.
    if ((await checkRecords()) !== restartAt) throw fail('resume_state_changed', 'the quotation changed while the harness was starting: nothing was resumed');

    const record = { at: new Date().toISOString(), session: path.basename(session), unrelatedRecordsCheckedFrom: 'this session only', ...(backupRestore && { backupRestore }) };
    let remaining;
    if (!point) {
      manifest.resume = { ...record, fromStep: resume.RESUME_FROM, previousFailure: manifest.steps[resume.RESUME_FROM] };
      remaining = resume.resumeSteps(travelType);
    } else {
      // The original manifest is already in the session folder. Only the publication records that run again are cleared.
      const { steps: after, cleared } = resume.publicationSteps(travelType, restartAt);
      const previousSteps = Object.fromEntries(cleared.filter((id) => manifest.steps[id]).map((id) => [id, manifest.steps[id]]));
      manifest.publicationResumes = { ...manifest.publicationResumes, [point.round]: { ...record, fromStep: restartAt, previousSteps } };
      for (const id of cleared) delete manifest.steps[id];
      remaining = after;
    }
    engine.writeManifest(runDir, manifest);
    const onBoundary = () => { if (registry.snapshot) registry.snapshot(); };
    await engine.runSequence({ steps: remaining, handlers, runDir, manifest, ask: d.ask, workersRunning: d.workersRunning, log: d.log, onBoundary });
    manifest.outcome = 'passed';
    engine.writeManifest(runDir, manifest);
    d.log.log(`[commercial] passed (resumed at ${restartAt || resume.RESUME_FROM}). Manual cleanup: --cleanup-record ${runId}`);
    return { exitCode: 0, runId, session };
  } finally {
    await lifecycle.shutdown();
    unwatch();
  }
}

// No database, no network: the operator's confirmations of the manual cleanup, in the enforced order.
function recordCleanup(opts, base, log = console) {
  const runDir = runDirOf(base.runsDir, opts.cleanupRecord);
  const manifest = engine.readManifest(runDir);
  // A run interrupted between the creation and the manifest write still has the Deal step's own record.
  const saved = readDealResult(path.join(runDir, DEAL_RESULT));
  if (saved && saved.dealId && !(manifest.target && manifest.target.dealId)) {
    manifest.target = { ...manifest.target, dealId: String(saved.dealId) };
    manifest.deal = { dealId: String(saved.dealId), verification: saved.verification || 'pending' };
  }
  let record = cleanupRecord.loadOrCreate(runDir, manifest);
  if (opts.confirm) record = cleanupRecord.confirm(record, opts.confirm);
  cleanupRecord.save(runDir, record);
  log.log(JSON.stringify(record, null, 2));
  return { exitCode: 0, record };
}

async function main(opts, base) {
  if (opts.cleanup || opts.apply || opts.recover) throw fail('option_conflict', '--cleanup, --apply and --recover belong to the Private Charter run');
  if (opts.resumeRun && (opts.travelType || opts.resumeDeal || opts.cleanupRecord || opts.confirm || opts.gateOnly || opts.headless || opts.reuseWebBuild)) {
    throw fail('option_conflict', '--resume-run takes only the run id');
  }
  if (opts.cleanupRecord) return recordCleanup(opts, base).exitCode;
  if (opts.resumeRun) return (await resumeRun(opts, base)).exitCode;
  const result = opts.resumeDeal ? await resumeDeal(opts, base) : await orchestrate(opts, base);
  return result.exitCode;
}

module.exports = { main, orchestrate, resumeRun, resumeDeal, recordCleanup, startStack, buildHandlers, absorbDealRecord, createLifecycle };
