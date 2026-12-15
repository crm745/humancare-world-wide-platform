// Moves a linked Ground Ambulance Case to in_progress (Activate, only when payment is confirmed) or completed (Case Completed, WON) when its Category 18 Deal reaches that stage.
// While BITRIX_GROUND_AMBULANCE_STAGE_SYNC_ENABLED (and what it needs) is off, every run returns at once without touching the database or Bitrix.
const { syncGroundStages } = require('../modules/bitrix/ga-stage-sync');

module.exports = {
  name: 'ga-stage-sync',
  intervalMs: 60 * 1000,
  runOnStart: false,
  run: () => syncGroundStages(),
};
