// Sends ONE synthetic, signed Razorpay webhook event to a LOCAL receiver or a Cloudflare quick tunnel (TEST MODE only), to exercise the webhook path without a
// real payment. Dry run by default: nothing is sent without --send. See docs/RAZORPAY-LOCAL-TESTING.md. All rules live in scripts/lib/send-test-razorpay-webhook.js.
//
//   node scripts/send-test-razorpay-webhook.js --url http://localhost:5000 --event payment.captured --order-id order_X --payment-id pay_X --amount-minor 10000
//        [--currency INR] [--event-id evt_test_1] [--bad-signature] [--twice] [--send]
//
// It reads RAZORPAY_WEBHOOK_SECRET, RAZORPAY_KEY_ID, PAYMENTS_ENABLED and NODE_ENV from backend/.env and prints fixed words and HTTP statuses only. Never a secret.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const lib = require('./lib/send-test-razorpay-webhook');

(async () => {
  let args;
  try { args = lib.parseArgs(process.argv.slice(2)); } catch (err) { console.error(`Refused: ${err && err.code ? err.code : 'bad_arguments'}`); process.exit(2); return; }
  const result = await lib.run(args, { env: process.env });
  if (result.status === 'refused') { console.error(`Refused: ${result.code}`); process.exit(2); return; }
  console.log(JSON.stringify(result, null, 2));
  if (result.status === 'dry_run') console.log('Dry run: nothing was sent. Add --send to post it.');
})();
