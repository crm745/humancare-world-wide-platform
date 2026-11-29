// The safeguarded Deal creation step of the Commercial E2E journey (and its resume). Started only by the orchestrator, after an explicit approval, with a
// complete environment (env.js) under the egress guard. scripts/dispatch-deal-event.js is NOT used.
//
// THE DEAL ID IS RECORDED AT ONCE in --result-file (from the creation response itself, before any readback), with verification "pending". A recorded ID is NOT a
// verified Deal: only a successful readback marks it "verified"; a mismatch marks it "failed".
//
//   --mode check   read-only: the dispatch preflight; nothing is claimed, written or sent
//   --mode create  ONE dispatch of the named pending event through single-event-dispatch.js (its checks, lease and single crm.deal.add), then a readback
//   --mode resume  after an interruption: ONE existing Deal worker pass scoped to that one event. Its lease recovery applies; an event with a started call
//                  is only looked up and, if verified, adopted - never created again. An event that never made a call may make its one creation.
//
// On top of the existing G1 safeguards it REQUIRES: development environment on humancare_dev (confirmed by the server), an HTTPS webhook whose host is
// allowlisted, and the run identity. It does not read backend/.env itself.
const fs = require('fs');
const path = require('path');
const { environmentProblem, portalProblem, shortCode } = require('../../../src/common/safety/commercial-verification-target');
const { confirmDatabase } = require('../../../src/common/safety/single-stage-runner');
const { e2eRecordProblem, e2eDealProblem } = require('../../../src/modules/bitrix/commercial-e2e-identity');
const { TRAVEL_TYPES } = require('./sequence');

const MODES = ['check', 'create', 'resume'];
const RESUMABLE = ['pending', 'processing', 'ambiguous'];
const RESULT_NAME = 'deal-result.json';

const readResult = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
// A recorded ID is never replaced by another one or by nothing; only its verification state is updated.
function writeResult(file, entry) {
  if (!file || !entry.dealId) return;
  const before = readResult(file);
  if (before && before.dealId && String(before.dealId) !== String(entry.dealId)) throw Object.assign(new Error('a different Deal ID is already recorded'), { code: 'deal_id_conflict' });
  const next = { ...before, verification: 'pending', problem: null, ...entry, dealId: String(entry.dealId), recordedAt: (before && before.recordedAt) || new Date().toISOString() };
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}
// 'deal_unreadable' proves nothing either way: it stays pending. Anything else that is wrong is a failed verification.
const verificationOf = (problem) => (!problem ? 'verified' : problem === 'deal_unreadable' ? 'pending' : 'failed');

function parseArgs(argv) {
  const out = {};
  const names = { '--mode': 'mode', '--event-id': 'eventId', '--case-reference': 'caseReference', '--travel-type': 'travelType', '--result-file': 'resultFile' };
  for (let i = 0; i < argv.length; i += 2) {
    const key = names[argv[i]];
    if (!key || argv[i + 1] === undefined || key in out) return null;
    out[key] = argv[i + 1];
  }
  if (!MODES.includes(out.mode) || !/^[1-9]\d{0,9}$/.test(out.eventId || '') || !/^REQ-\d{1,10}$/.test(out.caseReference || '') || !TRAVEL_TYPES[out.travelType]) return null;
  if (out.resultFile !== undefined && !(path.isAbsolute(out.resultFile) && path.basename(out.resultFile) === RESULT_NAME)) return null;
  return { ...out, eventId: Number(out.eventId) };
}

// The one event, its Case, request and link, or a code. Reads only.
async function loadTarget(prisma, env, args) {
  const type = TRAVEL_TYPES[args.travelType];
  const event = await prisma.integrationOutbox.findUnique({ where: { id: args.eventId } });
  if (!event || event.eventType !== 'bitrix.deal.create') return { problem: 'event_not_found' };
  const caseRecord = await prisma.case.findUnique({ where: { id: event.caseId }, include: { serviceRequest: true, bitrixDealLink: true } });
  const request = caseRecord && caseRecord.serviceRequest;
  if (!request) return { problem: 'case_not_found' };
  if (caseRecord.referenceNumber !== args.caseReference || request.referenceNumber !== args.caseReference) return { problem: 'reference_mismatch' };
  if (request.serviceKey !== type.serviceKey) return { problem: 'travel_type_mismatch' };
  const identity = e2eRecordProblem(request, env);
  if (identity) return { problem: identity };
  return { event, caseRecord, request, link: caseRecord.bitrixDealLink };
}

async function readBack({ api, env, target }) {
  const link = target.link;
  if (!link || !link.bitrixDealId) return 'deal_not_linked';
  const read = await api.getDeal(link.bitrixDealId, { env, serviceKey: target.request.serviceKey });
  if (read.status !== 'ok') return 'deal_unreadable';
  return e2eDealProblem({ request: target.request, reference: target.caseRecord.referenceNumber, dealId: link.bitrixDealId, deal: read.deal, env });
}

// -> exit code 0 done, 1 refused, 2 failed. Dependencies are injected for the tests.
async function run({ argv, env, prisma, deps, log = console }) {
  const say = (outcome, extra = {}) => log.log(`[deal-step] ${JSON.stringify({ outcome, ...extra })}`);
  const args = parseArgs(argv);
  if (!args) { say('refused', { problem: 'arguments_invalid' }); return 1; }
  const refused = environmentProblem(env) || portalProblem(env) || (env.BITRIX_COMMERCIAL_E2E_RUN_ID ? null : 'e2e_run_id_missing');
  if (refused) { say('refused', { problem: refused }); return 1; }
  if (!(await confirmDatabase(prisma))) { say('refused', { problem: 'database_not_humancare_dev' }); return 1; }
  const target = await loadTarget(prisma, env, args);
  if (target.problem) { say('refused', { problem: target.problem }); return 1; }

  const record = deps.writeResult || writeResult;
  // Read the linked Deal back, with the ID already on record whatever the outcome.
  const verifyLinked = async (current, source) => {
    const dealId = current.link && current.link.bitrixDealId;
    if (!dealId) { say('readback_failed', { problem: 'deal_not_linked' }); return 2; }
    record(args.resultFile, { dealId, source });
    let problem;
    try { problem = await readBack({ api: deps.api, env, target: current }); } catch { problem = 'deal_unreadable'; }
    record(args.resultFile, { dealId, source, verification: verificationOf(problem), problem: problem || null });
    say(problem ? 'readback_failed' : 'verified', { dealId, ...(problem && { problem }) });
    return problem ? 2 : 0;
  };
  // The worker's own API client, which records the ID the moment Bitrix24 answers a creation.
  const recordingApi = {
    ...deps.api,
    createDeal: async (...createArgs) => {
      const created = await deps.api.createDeal(...createArgs);
      // A record that cannot be written must never look like a failed creation to the worker (the Deal exists). The link and the orchestrator remain as a second record.
      try { record(args.resultFile, { dealId: created && created.dealId, source: 'create_response' }); } catch (err) { say('record_failed', { problem: shortCode(err.code || err.name), dealId: created && created.dealId }); }
      return created;
    },
  };
  const runWorker = (options) => deps.runWorker({ ...options, api: recordingApi });

  if (args.mode === 'resume') {
    // The Deal may already exist (the interruption was after the creation): record and verify it, create nothing.
    if (target.link && target.link.bitrixDealId) return verifyLinked(target, 'already_linked');
    if (!RESUMABLE.includes(target.event.status)) { say('refused', { problem: `event_${shortCode(target.event.status)}` }); return 1; }
    const pass = await runWorker({
      prisma, env, log, reportFailures: async () => 0, gateway: deps.gateway(),
      scope: { caseIds: [target.caseRecord.id], eventIds: [args.eventId], serviceKey: target.request.serviceKey },
    });
    const after = await loadTarget(prisma, env, args);
    // Nothing claimed usually means the earlier lease has not expired yet.
    say(after.event.status === 'completed' ? 'completed' : 'not_completed', { claimed: pass.claimed, status: after.event.status, lastError: shortCode(after.event.lastError) });
    if (after.link && after.link.bitrixDealId) {
      const code = await verifyLinked(after, 'resumed');
      return after.event.status === 'completed' ? code : 2;
    }
    return 2;
  }

  const result = await deps.dispatch({
    prisma, env, log, gateway: deps.gateway(), runWorker, execute: args.mode === 'create',
    eventId: args.eventId, caseReference: args.caseReference, requestReference: args.caseReference,
  });
  say(result.outcome, { ...(result.problems && { problems: result.problems }), ...(result.environmentProblems && { environmentProblems: result.environmentProblems }),
    ...(result.state && { status: result.state.status, lastError: shortCode(result.state.lastError), dealId: result.state.dealId }) });
  if (args.mode === 'check') return result.outcome === 'dry_run' && result.ready ? 0 : 1;
  if (result.state && result.state.dealId) record(args.resultFile, { dealId: result.state.dealId, source: 'link' });
  if (result.outcome !== 'completed') return result.outcome === 'refused' ? 1 : 2;
  const after = await loadTarget(prisma, env, args);
  if (after.problem) { say('readback_failed', { problem: after.problem }); return 2; }
  return verifyLinked(after, 'created');
}

async function main(argv = process.argv.slice(2)) {
  const { prisma } = require('../../../src/db/prisma');
  const deps = {
    api: require('../../../src/modules/bitrix/bitrix-deal.api'),
    runWorker: require('../../../src/modules/bitrix/deal-worker.service').runDealWorker,
    dispatch: require('../../../src/modules/bitrix/single-event-dispatch').dispatchSingleEvent,
    gateway: require('../../../src/modules/bitrix/queue/dispatcher').sharedDispatcher,
  };
  try {
    return await run({ argv, env: process.env, prisma, deps });
  } catch (err) {
    console.error(`[deal-step] failed: ${shortCode(err && (err.code || err.name))}`);
    return 2;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { RESULT_NAME, parseArgs, loadTarget, readBack, readResult, writeResult, verificationOf, run };
