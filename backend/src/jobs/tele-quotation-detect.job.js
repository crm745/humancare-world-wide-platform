const { detectTeleQuotations } = require('../modules/bitrix/tele-quotation-detect');

module.exports = {
  name: 'bitrix-tele-quotation-detect',
  intervalMs: 60 * 1000,
  run: () => detectTeleQuotations(),
};
