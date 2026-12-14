// Records the patient's Home Healthcare tracking milestones (Quoted, Activate, Case Completed) from the linked Category 22 Deal. All rules live in bitrix/hhc-stage-sync.js.
// While BITRIX_HOMECARE_STAGE_SYNC_ENABLED (and what it needs) is off, every run returns at once without touching the database or Bitrix.
const { syncHomecareStages } = require('../modules/bitrix/hhc-stage-sync');

module.exports = {
  name: 'hhc-stage-sync',
  intervalMs: 60 * 1000,
  runOnStart: false,
  run: () => syncHomecareStages(),
};
