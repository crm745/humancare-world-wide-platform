const { detectMvtQuotations } = require('../modules/bitrix/mvt-quotation-detect');

module.exports = {
  name: 'bitrix-mvt-quotation-detect',
  intervalMs: 60 * 1000,
  run: () => detectMvtQuotations(),
};
