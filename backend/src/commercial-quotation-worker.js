// ONE-TIME quotation sync, scan or publication for ONE Commercial Stretcher / Wheelchair Case. Readiness by default. Rules: modules/quotations/commercial-quotation-stage.js.
//   node src/commercial-quotation-worker.js --case-id <n> --case-reference REQ-<n> --request-id <n> --patient-id <n> --travel-type stretcher|wheelchair --deal-id <n>
//       --stage sync|scan|publish [--once --ack-worker-stopped]
const { main } = require('./common/safety/commercial-verification-target');

const loadStage = () => require('./modules/quotations/commercial-quotation-stage').stage;
module.exports = { loadStage };
if (require.main === module) main(loadStage).then((code) => { process.exitCode = code; });
