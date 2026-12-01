// Attaches Admin-authorized documents to their Bitrix24 Deals and removes revoked ones. All the rules live in
// bitrix/deal-document-worker.service.js; this only schedules it. While either Bitrix switch (or the review workflow) is off,
// every run returns at once without touching the database or Bitrix.
const { runDealDocumentWorker } = require('../modules/bitrix/deal-document-worker.service');
const { sweep: sweepAutoShare, sweepCommercialStretcherAutoShare } = require('../modules/bitrix/deal-document-auto-share');

module.exports = {
  name: 'bitrix-deal-document',
  intervalMs: 30 * 1000,
  runOnStart: false,
  // Two independent, inert-unless-configured safety nets run before the worker, then it attaches whatever either one authorized:
  //   sweepAutoShare                        development-only (DOCUMENT_AUTO_SHARE); refuses under NODE_ENV=production.
  //   sweepCommercialStretcherAutoShare      production-safe, Commercial Stretcher only; OFF unless its own, separate switch is on.
  // Neither ever throws.
  run: async () => {
    await sweepAutoShare();
    await sweepCommercialStretcherAutoShare();
    return runDealDocumentWorker();
  },
};
