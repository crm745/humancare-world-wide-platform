// Records the patient's Marine Medical Safety tracking milestones (Quoted, Activate, Case Completed) from the linked Category 42 Deal.
// While BITRIX_MARINE_STAGE_SYNC_ENABLED (and global/Marine Deal flags) is off, every run returns immediately without touching the DB or Bitrix.
const { syncMarineStages } = require('../modules/bitrix/marine-stage-sync');

module.exports = {
  name: 'marine-stage-sync',
  intervalMs: 60 * 1000,
  runOnStart: false,
  run: () => syncMarineStages(),
};
