// ONE-TIME medical-report sharing and attachment for ONE Commercial Stretcher / Wheelchair Case. Readiness by default. Rules: modules/bitrix/commercial-document-attach.js.
//   node src/commercial-document-attach-worker.js --case-id <n> --case-reference REQ-<n> --request-id <n> --patient-id <n> --travel-type stretcher|wheelchair --deal-id <n>
//       [--once --ack-worker-stopped]
const { main } = require('./common/safety/commercial-verification-target');

const loadStage = () => require('./modules/bitrix/commercial-document-attach').stage;
module.exports = { loadStage };
if (require.main === module) main(loadStage).then((code) => { process.exitCode = code; });
