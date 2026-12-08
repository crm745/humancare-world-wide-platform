// Binds a Run ID to ONE Private Charter request, so that only the Deal carrying that signed Run ID is ever accepted for it (see
// src/modules/bitrix/private-charter-identity.js). The patient name is never read from the command line, changed or printed.
//
//   ALLOW_PRIVATE_CHARTER_RUN_BINDING=true node scripts/private-charter-run-bind.js <requestId> --owner-id <userId> --run-id RUN-20261207-001
//
// Run it BEFORE the request is approved. Operator-only: not an API endpoint and the server never imports it. It writes one append-only request_events row,
// signed with BITRIX_PRIVATE_CHARTER_RUN_SECRET (32 characters or more). The Deal worker and the API need the SAME secret and database name. Refuses unless:
//   - the opt-in is exactly "true", the secret is set and DATABASE_URL names a database;
//   - the request exists, is Private Charter, is awaiting_documents, in_review or changes_requested, and belongs to --owner-id;
//   - it has no Bitrix lead, no Deal and no Bitrix call that was ever started;
//   - the request has no binding yet, and no other request holds the Run ID.
// Output: the request id and the outcome, or a short fixed refusal code. Never patient details or secrets.
const path = require('path');
const { RUN_ACTION, RUN_ID, secretOf, databaseOf, buildRunBinding } = require('../src/modules/bitrix/private-charter-identity');
const { PRIVATE_CHARTER_KEY } = require('../src/common/constants/request.constants');

const OPT_IN = 'ALLOW_PRIVATE_CHARTER_RUN_BINDING';
const BINDABLE = new Set(['awaiting_documents', 'in_review', 'changes_requested']);
const ID = /^[1-9]\d{0,9}$/;
const refuse = (code) => ({ ok: false, exitCode: 2, code });

function parseArgs(argv) {
  const args = argv.slice();
  const named = {};
  const positional = [];
  while (args.length) {
    const arg = args.shift();
    if (arg && arg.startsWith('--')) {
      if (arg !== '--owner-id' && arg !== '--run-id') return { error: 'unknown_option' };
      named[arg] = args.shift();
    } else positional.push(arg);
  }
  if (positional.length !== 1 || !ID.test(String(positional[0]))) return { error: 'request_id_required' };
  if (!ID.test(String(named['--owner-id']))) return { error: 'owner_id_required' };
  if (!RUN_ID.test(String(named['--run-id']))) return { error: 'run_id_required' };
  return { requestId: Number(positional[0]), ownerId: Number(named['--owner-id']), runId: named['--run-id'] };
}

async function run({ argv, env, prisma }) {
  if (env[OPT_IN] !== 'true') return refuse('opt_in_missing');
  if (!secretOf(env)) return refuse('secret_missing');
  if (!databaseOf(env)) return refuse('database_not_identified');
  const parsed = parseArgs(argv);
  if (parsed.error) return refuse(parsed.error);
  const { requestId, ownerId, runId } = parsed;

  return prisma.$transaction(async (tx) => {
    // The same row lock the approval takes, so the request cannot be approved while it is being bound.
    await tx.$queryRaw`SELECT id FROM service_requests WHERE id = ${requestId} FOR UPDATE`;
    const request = await tx.serviceRequest.findUnique({ where: { id: requestId } });
    if (!request) return refuse('request_not_found');
    if (request.serviceKey !== PRIVATE_CHARTER_KEY) return refuse('not_private_charter');
    if (!BINDABLE.has(request.reviewStatus)) return refuse(request.reviewStatus === 'approved' ? 'already_approved' : 'not_pending_review');
    if (request.userId !== ownerId) return refuse('owner_mismatch');
    if (request.bitrixLeadId != null) return refuse('has_bitrix_footprint');
    const caseRecord = await tx.case.findUnique({ where: { serviceRequestId: requestId } });
    if (caseRecord) {
      const link = await tx.bitrixDealLink.findUnique({ where: { caseId: caseRecord.id } });
      if (link && link.bitrixDealId) return refuse('has_bitrix_footprint');
      if ((await tx.integrationOutbox.count({ where: { caseId: caseRecord.id, externalCallStartedAt: { not: null } } })) > 0) return refuse('has_bitrix_footprint');
    }
    const bindings = await tx.requestEvent.findMany({ where: { action: RUN_ACTION } });
    if (bindings.some((event) => event.serviceRequestId === requestId)) return refuse('already_bound');
    if (bindings.some((event) => event.detail && event.detail.runId === runId)) return refuse('run_id_in_use');

    await tx.requestEvent.create({ data: { serviceRequestId: requestId, action: RUN_ACTION, actorType: 'system', actorId: null, detail: buildRunBinding({ env, request, runId }) } });
    return { ok: true, exitCode: 0, requestId, outcome: 'bound' };
  }, { timeout: 15000, maxWait: 10000 });
}

const describe = (result, requestId) => (result.ok
  ? `Private Charter request ${result.requestId}: ${result.outcome}`
  : `run binding refused${requestId ? ` for request ${requestId}` : ''}: ${result.code}`);

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const argv = process.argv.slice(2);
  const parsed = parseArgs(argv);
  let prisma = null;
  let result;
  try {
    if (process.env[OPT_IN] === 'true' && !parsed.error && secretOf(process.env)) ({ prisma } = require('../src/db/prisma'));
    result = await run({ argv, env: process.env, prisma });
  } catch {
    result = { ok: false, exitCode: 1, code: 'unexpected_error' };
  } finally {
    if (prisma) await prisma.$disconnect().catch(() => undefined);
  }
  console.log(describe(result, parsed.requestId));
  process.exit(result.exitCode);
}

if (require.main === module) main();

module.exports = { run, parseArgs, describe, OPT_IN };
