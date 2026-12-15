// Notices a quotation on a linked Ground Ambulance Deal and queues its synchronization ("bitrix.quotation.sync", delivered by bitrix-quotation.job.js).
// GA only: all rules live in bitrix/ga-quotation-detect.js. Inert while BITRIX_GROUND_AMBULANCE_QUOTATION_ENABLED (and its prerequisites) is off.
const { detectGroundQuotations } = require('../modules/bitrix/ga-quotation-detect');

module.exports = {
  name: 'ga-quotation-detect',
  intervalMs: 30 * 1000,
  runOnStart: false,
  run: () => detectGroundQuotations(),
};
