require('dotenv').config();
const { app } = require('./app');
const { prisma } = require('./db/prisma');

// In production the document storage must be S3 and fully configured: stop now rather than at the first upload.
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
// Temporary upload files an earlier crash left behind (S3 mode only).
require('./middleware/upload.middleware').removeStaleStagedUploads().catch(() => undefined);

// With Firebase phone verification on, a missing or broken service-account key would only show
// up when the first user asks for an OTP. Check it now and stop with a clear message instead.
const { isFirebasePhoneEnabled, assertFirebaseConfigured } = require('./integrations/firebase/firebase');
if (isFirebasePhoneEnabled()) {
  try {
    assertFirebaseConfigured();
    console.log('Firebase phone verification: service-account credentials loaded.');
  } catch (err) {
    console.error(`Firebase phone verification is enabled (PHONE_OTP_PROVIDER=firebase) but not set up: ${err.message}`);
    process.exit(1);
  }
}

// Private Charter Deal integration needs the master Bitrix switch and the request review workflow. An impossible
// combination stops the process here, with every problem named, instead of leaving Private Charter with neither
// Leads nor Deals.
const { assertBitrixConfiguration } = require('./modules/bitrix/bitrix-config');
try {
  assertBitrixConfiguration();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
// A wrong Case reference numbering refuses new CASE- Cases (common/safety/case-reference.js): alerted at start, never fatal, so everything else keeps running.
const { problem: numberingProblem } = require('./common/safety/case-reference').caseNumbering(process.env);
if (numberingProblem) console.error(`[ALERT] Case creation is refused until the Case reference numbering is fixed: ${numberingProblem}`);
// A bad Commercial Deal switch only disables that service: alerted, never fatal.
require('./modules/bitrix/deal-services').reportCommercialDealConfiguration();
require('./modules/bitrix/deal-services').reportMortalDealConfiguration(); // HMR: same rule, its own switch

// Without these settings every Admin sign-in and session refresh answers 500 (it fails closed). Only the Admin Portal is affected, so
// this is alerted, never fatal: the patient and corporate API keeps running.
if (process.env.NODE_ENV === 'production') {
  const problems = require('./modules/admin/auth/admin-origin.middleware').adminSignInConfigProblems(process.env);
  if (problems.length) console.error(`[ALERT] Admin sign-in is not configured: ${problems.join('; ')}`);
}

// Per-device sessions need the regenerated Prisma client: production refuses to start without it; development warns and keeps issuing legacy tokens.
try {
  require('./modules/auth/session.service').assertSessionsReady(process.env);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

// This process only serves HTTP. Scheduled jobs (Bitrix retry, security-log cleanup) run in
// the separate worker — see worker.js and src/jobs.
const port = process.env.PORT ? Number(process.env.PORT) : 4000;
// A host is given only for the Commercial E2E profile (127.0.0.1, common/net/listen-host.js); every other start listens exactly as before.
const host = require('./common/net/listen-host').resolveListenHost(process.env);
const onListening = () => {
  console.log(`HumanCare backend listening on http://localhost:${port}`);
};
const server = host ? app.listen(port, host, onListening) : app.listen(port, onListening);
// Exported so the Commercial E2E entry can read the address actually bound.
module.exports = { server };

// The city data for Private Charter must be refreshed every 90 days (refused after 180): this logs a
// reminder at start-up when it is due. It never blocks or stops the server.
require('./modules/geo/geo.service').checkDatasetAge({ force: true }).catch(() => {});

server.on('error', (err) => {
  console.error(`HumanCare backend could not listen on port ${port}:`, err.message);
  process.exit(1);
});

// Long enough for an ordinary request (an upload, the summary PDF) to finish, short enough
// that a deploy never hangs on a stuck connection.
const SHUTDOWN_TIMEOUT_MS = 30 * 1000;
let shuttingDown = false;

// SIGTERM (process manager) and SIGINT (Ctrl+C): stop accepting connections, let requests
// already in progress finish, then close the database connection. A second signal exits
// immediately.
function shutdown(signal) {
  if (shuttingDown) {
    console.error(`${signal} received again, exiting without waiting.`);
    process.exit(1);
  }
  shuttingDown = true;
  console.log(`${signal} received, closing the HTTP server.`);

  setTimeout(() => {
    console.error(`Requests still open after ${SHUTDOWN_TIMEOUT_MS / 1000}s, forcing shutdown.`);
    server.closeAllConnections();
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();

  server.close(async (closeErr) => {
    let exitCode = 0;
    if (closeErr) {
      exitCode = 1;
      console.error('Error while closing the HTTP server:', closeErr.message);
    }
    try {
      await prisma.$disconnect();
    } catch (err) {
      exitCode = 1;
      console.error('Error while closing the database connection:', err.message);
    }
    console.log('HumanCare backend stopped.');
    process.exit(exitCode);
  });
  server.closeIdleConnections();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
