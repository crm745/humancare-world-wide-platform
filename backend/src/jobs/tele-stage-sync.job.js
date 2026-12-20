const { processTeleConfirmEvents, syncTeleStages } = require('../modules/bitrix/tele-stage-sync');

module.exports = {
  name: 'bitrix-tele-stage-sync',
  intervalMs: 60 * 1000,
  run: async () => {
    const confirm = await processTeleConfirmEvents();
    const inbound = await syncTeleStages();
    return { confirm, inbound };
  },
};
