const { syncMvtStages } = require('../modules/bitrix/mvt-stage-sync');

module.exports = {
  name: 'bitrix-mvt-stage-sync',
  intervalMs: 60 * 1000,
  run: () => syncMvtStages(),
};
