// Notices a quotation on a linked Home Healthcare Deal and queues its synchronization (the existing "bitrix.quotation.sync" event, delivered by bitrix-quotation.job.js).
// HHC only: all rules live in bitrix/hhc-quotation-detect.js. While BITRIX_HOMECARE_QUOTATION_ENABLED (and what it needs) is off, every run returns at once without
// touching the database or Bitrix.
const { detectHomecareQuotations } = require('../modules/bitrix/hhc-quotation-detect');

module.exports = {
  name: 'hhc-quotation-detect',
  intervalMs: 60 * 1000,
  runOnStart: false,
  run: () => detectHomecareQuotations(),
};
