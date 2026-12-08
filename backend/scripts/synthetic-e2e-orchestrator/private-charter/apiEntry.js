// Isolated API entry point for the Private Charter fake E2E workflow.
// Must be launched via node --require scripts/synthetic-e2e-orchestrator/private-charter/preload.js
// Validates egress guard, fake service endpoints, test-only Razorpay credentials, and dev database identity
// before starting the unmodified src/server.js.
const net = require('net');
const fs = require('fs');
const { isDevelopmentDatabase } = require('../../../src/common/safety/development-databases');
const { databaseOfUrl } = require('../../../src/common/safety/synthetic-e2e-marker');
const { validateFakeProcessConfig } = require('../fakes/fakeServiceBridge');
const { DEFAULT_API_PORT, FORBIDDEN_PORTS } = require('./env');

function egressGuardInstalled() {
  return net.Socket.prototype.connect.name === 'guardedConnect';
}

function apiConfigurationProblems(env = process.env) {
  const problems = [];
  if (!egressGuardInstalled()) problems.push('egress_guard_not_installed');
  if (env.HC_EGRESS_ROLE !== 'api') problems.push('egress_role_not_api');
  if (env.NODE_ENV === 'production' || env.NODE_ENV === 'test') problems.push('invalid_node_env');
  const port = Number(env.PORT);
  if (!Number.isInteger(port) || port < 1024 || FORBIDDEN_PORTS.includes(port)) problems.push('port_not_isolated');
  if (env.PRIVATE_CHARTER_REVIEW_WORKFLOW !== 'true') problems.push('review_workflow_not_enabled');
  if (env.BITRIX_SYNC_ENABLED !== 'true') problems.push('bitrix_sync_not_true');
  if (env.BITRIX_PRIVATE_CHARTER_DEAL_ENABLED !== 'true') problems.push('bitrix_deal_not_true');
  if (env.PAYMENTS_ENABLED !== 'true') problems.push('payments_not_true');
  if (env.STORAGE_PROVIDER !== 'local') problems.push('storage_not_local');
  if (env.SYNTHETIC_E2E_AUTO_APPROVE === 'true') problems.push('auto_approve_not_allowed');

  try {
    validateFakeProcessConfig(env);
  } catch (err) {
    problems.push(...(err.problems || ['fake_config_invalid']));
  }
  return problems;
}

async function confirmDatabase(prisma) {
  try {
    const rows = await prisma.$queryRaw`SELECT DATABASE() AS db`;
    return Boolean(rows && rows[0] && isDevelopmentDatabase(rows[0].db));
  } catch {
    return false;
  }
}

async function assertApiSafeToRun(prisma, env = process.env) {
  const problems = apiConfigurationProblems(env);
  if (!problems.length && !(await confirmDatabase(prisma))) problems.push('database_not_development');
  if (problems.length) {
    throw Object.assign(new Error(`Private Charter E2E API refused: ${problems.join(', ')}`), { problems });
  }
}

function note(event) {
  const file = process.env.HC_EGRESS_EVIDENCE;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, role: 'api', ...event })}\n`);
  } catch { /* best effort */ }
}

async function main() {
  if (!process.env.PORT) process.env.PORT = String(DEFAULT_API_PORT);
  const { prisma } = require('../../../src/db/prisma');
  try {
    await assertApiSafeToRun(prisma, process.env);
    note({ kind: 'database_identity_ok', database: databaseOfUrl(process.env.DATABASE_URL) });
  } catch (err) {
    note({ kind: 'identity_failed', problems: err.problems || ['error'] });
    console.error(`[pc-e2e-api] Could not start: ${err.message}`);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(1);
    return;
  }
  const { server } = require('../../../src/server');
  const emitReady = () => {
    note({ kind: 'api_listening', addr: server.address() });
  };
  if (server.listening) emitReady();
  else server.once('listening', emitReady);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[pc-e2e-api] Unexpected error:', err.message);
    process.exit(1);
  });
}

module.exports = { egressGuardInstalled, apiConfigurationProblems, confirmDatabase, assertApiSafeToRun };
