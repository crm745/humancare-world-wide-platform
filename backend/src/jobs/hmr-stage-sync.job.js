// Moves a linked Human Mortal Remains Case to in_progress (Activate) or completed (Case Completed, WON) when its Category 16 Deal reaches that stage. HMR only: all rules live in bitrix/hmr-stage-sync.js.
// While BITRIX_MORTAL_REMAINS_STAGE_SYNC_ENABLED (and what it needs) is off, every run returns at once without touching the database or Bitrix.
const { syncHmrStages } = require('../modules/bitrix/hmr-stage-sync');

module.exports = {
  name: 'hmr-stage-sync',
  intervalMs: 60 * 1000,
  runOnStart: false,
  run: () => syncHmrStages(),
};
