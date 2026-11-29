// The command of each one-time stage, and how it is started: `node --require egressGuard.preload.js <entry> ...` with a complete environment. The four
// existing runners are used unchanged; Deal creation uses dealStep.js. Nothing here decides to run anything: engine.js asks for approval first.
const path = require('path');
const { spawn } = require('child_process');
const { PRELOAD } = require('../childEnv');
const { redactLine } = require('../processManager');

const BACKEND_ROOT = path.resolve(__dirname, '..', '..', '..');
const RUNNERS = Object.freeze({
  attach: 'src/commercial-document-attach-worker.js',
  detect: 'src/commercial-deal-detect-worker.js',
  sync: 'src/commercial-quotation-worker.js',
  scan: 'src/commercial-quotation-worker.js',
  publish: 'src/commercial-quotation-worker.js',
  webhook: 'src/commercial-webhook-worker.js',
});
const QUOTED_STAGE = 'UC_R55CKV';

const need = (target, names) => {
  const missing = names.filter((name) => !target[name]);
  if (missing.length) throw Object.assign(new Error(`stage target incomplete: ${missing.join(', ')}`), { code: 'target_incomplete' });
};

// `execute` false = the runner's readiness mode (writes nothing, one read-only Bitrix call). `workersChecked` must be true to pass the acknowledgement.
function runnerCommand(stage, target, { execute = false, workersChecked = false } = {}) {
  if (!RUNNERS[stage]) throw Object.assign(new Error(`unknown stage ${stage}`), { code: 'unknown_stage' });
  need(target, ['caseId', 'caseReference', 'requestId', 'patientId', 'travelType', 'dealId', ...(stage === 'webhook' ? ['paymentId', 'invoiceId'] : [])]);
  const args = [
    '--case-id', String(target.caseId), '--case-reference', target.caseReference, '--request-id', String(target.requestId),
    '--patient-id', String(target.patientId), '--travel-type', target.travelType, '--deal-id', String(target.dealId),
  ];
  if (stage === 'detect') args.push('--expect-stage', QUOTED_STAGE);
  if (['sync', 'scan', 'publish'].includes(stage)) args.push('--stage', stage);
  if (stage === 'webhook') args.push('--payment-id', String(target.paymentId), '--invoice-id', String(target.invoiceId));
  if (execute) {
    // The acknowledgement is passed only after the process check. It is still a statement about that moment, not proof.
    if (!workersChecked) throw Object.assign(new Error('the worker check was not made'), { code: 'workers_not_checked' });
    args.push('--once', '--ack-worker-stopped');
  }
  return { entry: RUNNERS[stage], args };
}

function dealCommand(target, { mode, resultFile = null }) {
  if (!['check', 'create', 'resume'].includes(mode)) throw Object.assign(new Error('unknown mode'), { code: 'unknown_mode' });
  need(target, ['eventId', 'caseReference', 'travelType']);
  return {
    entry: 'scripts/synthetic-e2e-orchestrator/commercial/dealStep.js',
    args: ['--mode', mode, '--event-id', String(target.eventId), '--case-reference', target.caseReference, '--travel-type', target.travelType, ...(resultFile ? ['--result-file', resultFile] : [])],
  };
}

// Resolves { code, lines }. Output is redacted; it is never parsed for decisions (the database is read for that).
function spawnStep({ entry, args, env, log = console, spawnImpl = spawn, timeoutMs = 20 * 60 * 1000, nodeArgs = [], onSpawn = null }) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(process.execPath, [...nodeArgs, '--require', PRELOAD, path.join(BACKEND_ROOT, entry), ...args], { cwd: BACKEND_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    if (onSpawn) onSpawn(child);
    const lines = [];
    const onData = (chunk) => {
      for (const raw of chunk.toString().split(/\r?\n/)) {
        if (!raw.trim()) continue;
        const line = redactLine(raw);
        lines.push(line);
        if (lines.length > 60) lines.shift();
        log.log(`[stage] ${line}`);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, timeoutMs);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('exit', (code) => { clearTimeout(timer); resolve({ code: code === null ? -1 : code, lines }); });
  });
}

module.exports = { RUNNERS, QUOTED_STAGE, runnerCommand, dealCommand, spawnStep };
