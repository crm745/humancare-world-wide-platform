// Background worker: `npm run start:worker`. Runs the scheduled jobs in src/jobs as their
// own process, separate from the API (server.js) and never importing the Express app.
// It must run on the same host as the API for now: the Bitrix retry reads uploaded medical
// reports from backend/uploads. Run exactly one worker — the retry has no claim on a row,
// so two workers could create the same Bitrix lead twice.
//
// dotenv first: some modules read their settings at import time (bitrix.service.js).
require('dotenv').config();

// Same check as the API (server.js): the Deal switch needs the master switch and the review workflow.
{
  const { assertBitrixConfiguration } = require('./modules/bitrix/bitrix-config');
  try {
    assertBitrixConfiguration();
  } catch (err) {
    console.error(`[worker] Could not start: ${err.message}`);
    process.exit(1);
  }
  // A bad Commercial Deal switch only disables that service: alerted, never fatal.
  require('./modules/bitrix/deal-services').reportCommercialDealConfiguration();
}

const { prisma } = require('./db/prisma');
const { createJobRunner } = require('./jobs/job-runner');
const { jobs } = require('./jobs');

// The same rule as the API (server.js): in production the document storage must be S3 and fully configured.
if (process.env.NODE_ENV === 'production') {
  try {
    require('./storage').getStorage();
  } catch (err) {
    console.error(`Document storage is not configured: ${err.message}`);
    process.exit(1);
  }
  // Without a quarantine bucket infected files are still refused or kept blocked, so this is a loud warning rather than a stop.
  try {
    require('./storage/config').readQuarantineConfig();
  } catch (err) {
    console.error(`[ALERT] The S3 quarantine is not configured: ${err.message}`);
  }
}

const runner = createJobRunner(jobs);
let shuttingDown = false;

// SIGTERM (process manager) and SIGINT (Ctrl+C): no new runs, let a run in progress
// finish, then close the database connection. A second signal exits immediately.
async function shutdown(signal) {
  if (shuttingDown) {
    console.error(`[worker] ${signal} received again, exiting without waiting.`);
    process.exit(1);
  }
  shuttingDown = true;
  console.log(`[worker] ${signal} received, waiting for running jobs to finish.`);

  let exitCode = 0;
  try {
    await runner.stop();
  } catch (err) {
    exitCode = 1;
    console.error('[worker] Error while stopping jobs:', err.message);
  }
  try {
    await prisma.$disconnect();
  } catch (err) {
    exitCode = 1;
    console.error('[worker] Error while closing the database connection:', err.message);
  }
  console.log('[worker] Stopped.');
  process.exit(exitCode);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

try {
  runner.start();
  console.log(`[worker] Started jobs: ${jobs.map((job) => job.name).join(', ')}`);
} catch (err) {
  console.error('[worker] Could not start:', err.message);
  prisma.$disconnect().finally(() => process.exit(1));
}
