
const { runDealDocumentWorker } = require('../modules/bitrix/deal-document-worker.service');

const {
  sweep: sweepAutoShare,
  sweepCommercialStretcherAutoShare,
  sweepCommercialWheelchairAutoShare,
  sweepPrivateCharterAutoShare,
} = require('../modules/bitrix/deal-document-auto-share');

module.exports = {
  name: 'bitrix-deal-document',
  intervalMs: 30 * 1000,
  runOnStart: false,

  run: async () => {
    // Development-only automatic sharing.
    await sweepAutoShare();

    // Production-safe, independently configured service sweeps.
    await sweepCommercialStretcherAutoShare();
    await sweepCommercialWheelchairAutoShare();
    await sweepPrivateCharterAutoShare();

    // Process authorized document attachments and revocations.
    return runDealDocumentWorker();
  },
};
