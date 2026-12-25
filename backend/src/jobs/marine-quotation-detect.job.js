// Notices a quotation on a linked Marine Medical Safety Deal (Category 42) and queues its synchronization
// ("bitrix.quotation.sync", delivered by bitrix-quotation.job.js). Inert while BITRIX_MARINE_QUOTATION_ENABLED is off.
const { detectMarineQuotations } = require('../modules/bitrix/marine-quotation-detect');

module.exports = {
  name: 'marine-quotation-detect',
  intervalMs: 10 * 1000,
  runOnStart: false,
  run: () => detectMarineQuotations(),
};
