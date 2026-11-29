// ONE-TIME processing of the stored Razorpay Test Mode webhook events of ONE Commercial payment. Readiness by default. Rules: modules/payments/commercial-webhook-verify.js.
//   node src/commercial-webhook-worker.js --case-id <n> --case-reference REQ-<n> --request-id <n> --patient-id <n> --travel-type stretcher|wheelchair --deal-id <n>
//       --payment-id <n> --invoice-id <n> [--once --ack-worker-stopped]
const { main } = require('./common/safety/commercial-verification-target');

const loadStage = () => require('./modules/payments/commercial-webhook-verify').stage;
module.exports = { loadStage };
if (require.main === module) main(loadStage).then((code) => { process.exitCode = code; });
