// Notices a quotation on a linked Human Mortal Remains Deal and queues its synchronization (the existing "bitrix.quotation.sync" event, delivered by bitrix-quotation.job.js).
// HMR only: all rules live in bitrix/hmr-quotation-detect.js. While BITRIX_MORTAL_REMAINS_QUOTATION_ENABLED (and what it needs) is off, every run returns at once without
// touching the database or Bitrix.
const { detectHmrQuotations } = require('../modules/bitrix/hmr-quotation-detect');

module.exports = {
  name: 'hmr-quotation-detect',
  intervalMs: 60 * 1000,
  runOnStart: false,
  run: () => detectHmrQuotations(),
};
