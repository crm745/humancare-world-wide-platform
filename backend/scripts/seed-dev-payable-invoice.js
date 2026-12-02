// SEED (development only): one synthetic, payable Private Charter invoice in `humancare_worldwide_dev`, for a Razorpay TEST MODE payment test.
// See docs/RAZORPAY-LOCAL-TESTING.md and the header of scripts/lib/seed-dev-payable-invoice.js, which holds every rule.
//
//   node scripts/seed-dev-payable-invoice.js              DRY RUN (the default): checks everything, prints the seven planned records, WRITES NOTHING
//   node scripts/seed-dev-payable-invoice.js --execute    writes them, in ONE transaction (only after the plan was reviewed and approved)
//
// Refuses unless EVERY guard passes, before anything could be written: backend/.env only (every Bitrix / quotation-publication switch forced off in memory, the file
// is never changed); NODE_ENV neither production nor test; a loopback database named exactly humancare_worldwide_dev, confirmed by the database SERVER; Razorpay
// Test Mode configuration complete. It creates no payment, no Razorpay order, no auth session and no integration row. It prints ids and planned values only: never a
// URL, key, secret or password.
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const runner = require('./lib/dev-payments-runner');
const lib = require('./lib/seed-dev-payable-invoice');

const ENV_FILE = path.resolve(__dirname, '..', '.env');
const code = (err) => (err && typeof err.code === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(err.code) && err.code) || (err && err.name) || 'error';

async function main(argv) {
  const options = lib.parseArgs(argv); // an unknown argument is refused
  if (!fs.existsSync(ENV_FILE)) throw Object.assign(new Error('env'), { code: 'env_file_missing' });
  const env = runner.buildDevPaymentsEnv(dotenv.parse(fs.readFileSync(ENV_FILE)));
  const problems = runner.runnerProblems(env);
  if (problems.length) {
    console.error(`Seed refused: ${problems.join(', ')}. Nothing was read or written.`);
    process.exit(1);
  }
  Object.assign(process.env, env); // before anything that uses Prisma

  const { prisma } = require('../src/db/prisma');
  try {
    const result = await lib.runSeed(prisma, options);
    console.log(`Seed: database ${lib.REQUIRED_DATABASE} confirmed by the server; Bitrix and quotation publication forced off; ${options.execute ? 'EXECUTE' : 'DRY RUN'}.`);
    if (!result.executed) {
      console.log(`Run id: ${result.runId}`);
      console.log(`Planned records (${result.plan.length}, one transaction, INSERT only):`);
      console.log(JSON.stringify(result.plan, null, 2));
      console.log(`integration_outbox rows now: ${result.integrationRows.outbox}; integration_inbox rows now: ${result.integrationRows.inbox} (the seed writes none).`);
      console.log('Dry run: nothing was written. Add --execute to write (after review and approval).');
    } else {
      const c = result.created;
      console.log(`Created (run ${result.runId}): admin ${c.adminId}, patient ${c.userId}, request ${c.requestId}, case ${c.caseId}, deal link ${c.dealLinkId}, quotation ${c.quotationId}, invoice ${c.invoiceId}.`);
      console.log('No payment, Razorpay order, auth session or integration row was created.');
    }
  } finally {
    await prisma.$disconnect();
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`Seed refused: ${code(err)}. Nothing was written.`); // a code only: never a message that could quote data
  process.exit(1);
});
