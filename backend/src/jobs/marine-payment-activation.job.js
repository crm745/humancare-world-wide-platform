// Activates Marine Medical Safety Deals (C42:PREPARATION -> C42:EXECUTING) in Bitrix24 after verified payment settlement.
// Inert while BITRIX_MARINE_STAGE_SYNC_ENABLED (and Marine Deal / master switches) is off.
const { processMarineDealActivations } = require('../modules/bitrix/marine-payment-activation');

module.exports = {
  name: 'marine-payment-activation',
  intervalMs: 15 * 1000,
  runOnStart: false,
  run: () => processMarineDealActivations(),
};
