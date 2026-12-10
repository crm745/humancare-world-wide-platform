// Background worker: `npm run start:worker`. Runs the scheduled jobs in src/jobs as their
// own process, separate from the API (server.js) and never importing the Express app.
// It must run on the same host as the API for now: the Bitrix retry reads uploaded medical
// reports from backend/uploads. Run exactly one worker — the retry has no claim on a row,
// so two workers could create the same Bitrix lead twice.
//
const {
  createJobRunner,
  safeErrorCode,
  safeErrorCategory,
  formatPrismaDiagnostics,
} = require('./jobs/job-runner');

const DEFAULT_INIT_FAILURE_THRESHOLD = 5;
const MIN_INIT_FAILURE_THRESHOLD = 3;
const MAX_INIT_FAILURE_THRESHOLD = 100;

function resolveInitFailureThreshold(env = process.env) {
  const raw = env && env.WORKER_PRISMA_INIT_FAILURE_THRESHOLD;
  if (raw === undefined || raw === '') return DEFAULT_INIT_FAILURE_THRESHOLD;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) return DEFAULT_INIT_FAILURE_THRESHOLD;
  return Math.min(MAX_INIT_FAILURE_THRESHOLD, Math.max(MIN_INIT_FAILURE_THRESHOLD, parsed));
}

function formatSafeError(err) {
  const code = safeErrorCode(err);
  const category = safeErrorCategory(err);
  return category ? `${code} (${category})` : code;
}

function createShutdown({ runner, prismaClient, logger = console, exit = process.exit }) {
  let shuttingDown = false;
  return async function shutdown(signal, defaultExitCode = 0) {
    if (shuttingDown) {
      logger.error(`[worker] ${signal} received again, exiting without waiting.`);
      exit(1);
      return;
    }
    shuttingDown = true;
    logger.log(`[worker] ${signal} received, waiting for running jobs to finish.`);

    let exitCode = defaultExitCode;
    try {
      await runner.stop();
    } catch (err) {
      exitCode = 1;
      logger.error(`[worker] Error while stopping jobs: ${formatSafeError(err)}`);
    }
    try {
      await prismaClient.$disconnect();
    } catch (err) {
      exitCode = 1;
      logger.error(`[worker] Error while closing the database connection: ${formatSafeError(err)}`);
    }
    logger.log('[worker] Stopped.');
    exit(exitCode);
  };
}

async function startWorker({ prismaClient, runner, jobsList, logger = console, exit = process.exit }) {
  try {
    await prismaClient.$connect();
  } catch (err) {
    logger.error(`[worker] Initial database connection failed: ${formatSafeError(err)}`);
    if (safeErrorCategory(err)) {
      logger.warn(formatPrismaDiagnostics(err));
    }
    await Promise.resolve(prismaClient.$disconnect()).catch(() => undefined);
    exit(1);
    return false;
  }

  try {
    runner.start();
    logger.log(`[worker] Started jobs: ${jobsList.map((job) => job.name).join(', ')}`);
    return true;
  } catch (err) {
    logger.error(`[worker] Could not start: ${formatSafeError(err)}`);
    await Promise.resolve(prismaClient.$disconnect()).catch(() => undefined);
    exit(1);
    return false;
  }
}

if (require.main === module) {
  // dotenv first: some modules read their settings at import time (bitrix.service.js).
  require('dotenv').config();

  // Same check as the API (server.js): the Deal switch needs the master switch and the review workflow.
  {
    const { assertBitrixConfiguration } = require('./modules/bitrix/bitrix-config');
    try {
      assertBitrixConfiguration();
    } catch (err) {
      console.error(`[worker] Could not start: ${formatSafeError(err)} (bitrix-config)`);
      process.exit(1);
    }
    // A bad Commercial Deal switch only disables that service: alerted, never fatal.
    require('./modules/bitrix/deal-services').reportCommercialDealConfiguration();
    require('./modules/bitrix/deal-services').reportMortalDealConfiguration(); // HMR: same rule, its own switch
  }

  const { prisma } = require('./db/prisma');
  const { jobs } = require('./jobs');

  // The same rule as the API (server.js): in production the document storage must be S3 and fully configured.
  if (process.env.NODE_ENV === 'production') {
    try {
      require('./storage').getStorage();
    } catch (err) {
      console.error(`Document storage is not configured: ${formatSafeError(err)} (storage-config)`);
      process.exit(1);
    }
    // Without a quarantine bucket infected files are still refused or kept blocked, so this is a loud warning rather than a stop.
    try {
      require('./storage/config').readQuarantineConfig();
    } catch (err) {
      console.error(`[ALERT] The S3 quarantine is not configured: ${formatSafeError(err)} (quarantine-config)`);
    }
  }

  let shutdown;
  const initFailureThreshold = resolveInitFailureThreshold(process.env);
  const runner = createJobRunner(jobs, {
    initFailureThreshold,
    onFatalInitFailure: ({ consecutiveInitFailures, jobName, code }) => {
      console.error(
        `[worker] Fatal Prisma initialization failure threshold reached (${consecutiveInitFailures}) on "${jobName}": ${code}. Exiting for restart.`
      );
      if (shutdown) shutdown('PRISMA_INIT_FAILURE', 1);
    },
  });

  // SIGTERM (process manager) and SIGINT (Ctrl+C): no new runs, let a run in progress
  // finish, then close the database connection. A second signal exits immediately.
  shutdown = createShutdown({ runner, prismaClient: prisma, logger: console, exit: process.exit });

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  startWorker({ prismaClient: prisma, runner, jobsList: jobs, logger: console, exit: process.exit });
}

module.exports = {
  DEFAULT_INIT_FAILURE_THRESHOLD,
  MIN_INIT_FAILURE_THRESHOLD,
  MAX_INIT_FAILURE_THRESHOLD,
  resolveInitFailureThreshold,
  formatSafeError,
  createShutdown,
  startWorker,
};
