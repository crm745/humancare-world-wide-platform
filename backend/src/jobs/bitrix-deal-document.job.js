
const { runDealDocumentWorker } = require('../modules/bitrix/deal-document-worker.service');

const {
  sweep: sweepAutoShare,
  sweepCommercialStretcherAutoShare,
  sweepCommercialWheelchairAutoShare,
  sweepPrivateCharterAutoShare,
} = require('../modules/bitrix/deal-document-auto-share');

const { sweepHmrAutoShare } = require('../modules/bitrix/hmr-document-auto-share');
const { sweepHhcAutoShare } = require('../modules/bitrix/hhc-document-auto-share');
const { sweepGroundAutoShare } = require('../modules/bitrix/ga-document-auto-share');
const { sweepMarineAutoShare } = require('../modules/bitrix/marine-document-auto-share');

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
    await sweepHmrAutoShare();
    await sweepHhcAutoShare();
    await sweepGroundAutoShare();
    await sweepMarineAutoShare();

    // Process authorized document attachments and revocations.
    return runDealDocumentWorker();
  },
};
