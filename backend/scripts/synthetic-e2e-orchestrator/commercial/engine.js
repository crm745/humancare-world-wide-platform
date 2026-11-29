// Runs the Commercial sequence: one step at a time, with an explicit approval before every step that reaches outside this machine, a manifest written after
// every step, and a worker check before AND after every step, approval, manual pause and webhook poll. Nothing is retried, nothing is "unstuck" and no found
// process is terminated: the first failure stops the run. A worker that starts and exits between two checks is not seen.
const fs = require('fs');
const path = require('path');
const { redactLine } = require('../processManager');

class StepError extends Error {
  constructor(step, code, message = code) {
    super(`step ${step}: ${message}`);
    this.name = 'StepError';
    this.step = step;
    this.code = code;
  }
}

// ---- manifest ------------------------------------------------------------------------------------------------------------------------------------
// Ids, references, codes and storage keys only: never a password, token, secret or patient detail beyond the synthetic E2E-TEST name.
const manifestPath = (runDir) => path.join(runDir, 'manifest.json');
function writeManifest(runDir, manifest) {
  const tmp = `${manifestPath(runDir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2));
  fs.renameSync(tmp, manifestPath(runDir));
}
const readManifest = (runDir) => JSON.parse(fs.readFileSync(manifestPath(runDir), 'utf8'));

// ---- approval ------------------------------------------------------------------------------------------------------------------------------------
// The operator types the exact phrase, which names the step AND its target. Anything else, an empty answer or no terminal refuses.
const approvalPhrase = (step, target) => `APPROVE ${step.id} ${target.caseReference || 'new-request'} ${target.dealId || 'no-deal'}`;

async function requireApproval({ step, target, ask, log = console }) {
  if (typeof ask !== 'function') throw new StepError(step.id, 'approval_unavailable', 'no interactive terminal: nothing external is run');
  const phrase = approvalPhrase(step, target);
  log.log(`\n[approval] ${step.title}`);
  log.log(`[approval] target: ${JSON.stringify(target)}`);
  const answer = await ask(`Type exactly "${phrase}" to run this one step: `);
  if (String(answer || '').trim() !== phrase) throw new StepError(step.id, 'approval_refused', 'not approved');
}

// `workers` returns what is running now: [{ pid, commandLine }]. The identity is reported; the process is left alone.
function assertNoWorkers(stepId, when, workers) {
  const found = workers();
  if (!found.length) return;
  const named = found.map((p) => (typeof p === 'object' ? `pid ${p.pid} (${redactLine(String(p.commandLine || '')).slice(0, 160)})` : `pid ${p}`));
  throw new StepError(stepId, 'background_worker_running', `another worker or runner is running ${when}: ${named.join('; ')}`);
}

// handlers: { [kind or id]: async (step, state) => data }. A handler for the exact step id wins over the one for its kind.
// `onBoundary` (optional) runs before and after each step: the run uses it to record its process trees.
async function runSequence({ steps, handlers, runDir, manifest, ask, workersRunning, log = console, now = () => new Date(), onBoundary = () => {} }) {
  const state = manifest;
  state.steps = state.steps || {};
  const record = (id, entry) => { state.steps[id] = { ...entry, at: now().toISOString() }; writeManifest(runDir, state); };
  for (const step of steps) {
    if (state.steps[step.id] && state.steps[step.id].status === 'done') continue;
    const handler = handlers[step.id] || handlers[step.kind];
    if (!handler) throw new StepError(step.id, 'no_handler');
    log.log(`[step] ${step.id}: ${step.title}`);
    try {
      assertNoWorkers(step.id, 'before the step', workersRunning);
      onBoundary();
      if (step.external) {
        await requireApproval({ step, target: state.target || {}, ask, log });
        assertNoWorkers(step.id, 'after the approval', workersRunning);
      }
      record(step.id, { status: 'started' });
      const data = await handler(step, state);
      onBoundary();
      assertNoWorkers(step.id, 'after the step', workersRunning);
      record(step.id, { status: 'done', ...(data && { data }) });
    } catch (err) {
      // 'started' stays visible for a step that ran: after an interruption the operator knows it may be partly applied.
      record(step.id, { status: state.steps[step.id] && state.steps[step.id].status === 'started' ? 'failed_after_start' : 'not_run', code: err.code || err.name });
      throw err;
    }
  }
  return state;
}

module.exports = { StepError, assertNoWorkers, runSequence, requireApproval, approvalPhrase, writeManifest, readManifest, manifestPath };
