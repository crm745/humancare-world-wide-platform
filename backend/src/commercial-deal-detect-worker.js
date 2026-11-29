// ONE-TIME inbound detection for ONE Commercial Stretcher / Wheelchair Deal. Readiness by default. Rules: modules/bitrix/commercial-deal-detect.js.
//   node src/commercial-deal-detect-worker.js --case-id <n> --case-reference REQ-<n> --request-id <n> --patient-id <n> --travel-type stretcher|wheelchair --deal-id <n>
//       --expect-stage UC_R55CKV|UC_9E9NRI|UC_HS6O2F|WON|LOSE [--once --ack-worker-stopped] [--confirm-state-change WON:REQ-<n>|LOSE:REQ-<n>]
const { main } = require('./common/safety/commercial-verification-target');

const loadStage = () => require('./modules/bitrix/commercial-deal-detect').stage;
module.exports = { loadStage };
if (require.main === module) main(loadStage).then((code) => { process.exitCode = code; });
