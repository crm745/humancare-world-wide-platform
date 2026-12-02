// LOCAL PAYMENTS-ONLY runner: the API plus the Razorpay webhook inbox job and NOTHING else, against `humancare_worldwide_dev`, in Razorpay TEST MODE.
// See docs/RAZORPAY-LOCAL-TESTING.md. All rules live in scripts/lib/dev-payments-runner.js.
//
//   node scripts/dev-payments-runner.js                CHECK (default): validates everything, asks the database server which database it is, starts nothing
//   node scripts/dev-payments-runner.js --run          starts the API on http://localhost:<PORT from .env> and ONLY the razorpay-webhook-inbox job (every 10 s)
//   node scripts/dev-payments-runner.js --run --port N use another local port (so it can run next to the normal development server)
//
// It is NOT src/server.js and NOT src/worker.js (which runs every job, Bitrix included). Every Bitrix / quotation-publication switch is forced off in memory
// (backend/.env is read, never changed). It prints configuration STATUS only (fixed codes): never a key, secret, URL, signature, token or payload.
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const lib = require('./lib/dev-payments-runner');

const ENV_FILE = path.resolve(__dirname, '..', '.env');

function parseArgs(argv) {
  const out = { run: false, port: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--run') out.run = true;
    else if (argv[i] === '--port' && /^[1-9]\d{0,4}$/.test(argv[i + 1] || '') && Number(argv[i + 1]) <= 65535) { out.port = argv[i + 1]; i += 1; } else throw Object.assign(new Error('arguments'), { code: 'unknown_argument' });
  }
  return out;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (!fs.existsSync(ENV_FILE)) throw Object.assign(new Error('env'), { code: 'env_file_missing' });
  const env = lib.buildDevPaymentsEnv(dotenv.parse(fs.readFileSync(ENV_FILE)), args.port ? { overrides: { PORT: args.port } } : {});

  const problems = lib.runnerProblems(env);
  if (problems.length) {
    console.error(`Dev payments runner NOT ready: ${problems.join(', ')}. Nothing was started, read or written.`);
    process.exit(1);
  }
  Object.assign(process.env, env); // before anything that uses Prisma or reads settings

  const { prisma } = require('../src/db/prisma');
  const jobModule = require('../src/jobs/razorpay-webhook-inbox.job');
  if (lib.RUNNER_JOBS.length !== 1 || lib.RUNNER_JOBS[0] !== jobModule.name) throw Object.assign(new Error('job'), { code: 'job_list_mismatch' });

  try {
    const rows = await prisma.$queryRaw`SELECT DATABASE() AS db, @@port AS serverPort`; // read-only
    if (!lib.identityOk(rows && rows[0])) {
      console.error('Dev payments runner NOT ready: database_not_humancare_worldwide_dev (the database server named a different database). Nothing was started or written.');
      await prisma.$disconnect();
      process.exit(1);
    }
    console.log(`Dev payments runner: database ${rows[0].db} confirmed by the server (port ${Number(rows[0].serverPort)}); Bitrix and quotation publication forced off; Razorpay Test Mode configuration complete.`);
    console.log(`Jobs that would run: ${lib.RUNNER_JOBS.join(', ')} (no other job exists in this process).`);
    if (!args.run) {
      console.log('READY (check only). Start it with --run.');
      await prisma.$disconnect();
      return;
    }

    const { app } = require('../src/app');
    const { createJobRunner } = require('../src/jobs/job-runner');
    const port = Number(env.PORT);
    const server = app.listen(port, 'localhost', () => {
      console.log(`Dev payments runner listening on http://localhost:${port}. Webhook: POST /integrations/razorpay/webhook. Worker: ${jobModule.name} every ${jobModule.intervalMs / 1000} s.`);
    });
    server.on('error', (err) => {
      console.error(`Dev payments runner could not listen on port ${port}: ${err.code || err.name}`);
      process.exit(1);
    });
    const jobs = createJobRunner([jobModule]);
    jobs.start();

    let stopping = false;
    const stop = async () => {
      if (stopping) process.exit(1);
      stopping = true;
      try { await jobs.stop(); } catch { /* the runner logs its own safe code */ }
      server.close(async () => {
        try { await prisma.$disconnect(); } finally { process.exit(0); }
      });
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  } catch (err) {
    await prisma.$disconnect().catch(() => {});
    throw err;
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`Dev payments runner refused to start: ${(err && typeof err.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(err.code) && err.code) || (err && err.name) || 'error'}.`); // a code only, never a message
  process.exit(1);
});
