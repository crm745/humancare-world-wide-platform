// Confirms and publishes a Human Mortal Remains quotation by itself after a clean scan and a live Bitrix24 Deal check. HMR only: all rules live in
// quotations/hmr-quotation-auto-publish.service.js (which reuses the existing confirm and publish). While BITRIX_MORTAL_REMAINS_QUOTATION_AUTO_PUBLISH_ENABLED is not
// exactly "true" (or anything it needs is off) every run returns at once without touching the database or Bitrix.
const { sweepHmrQuotationAutoPublish } = require('../modules/quotations/hmr-quotation-auto-publish.service');

module.exports = {
  name: 'hmr-quotation-auto-publish',
  intervalMs: 30 * 1000,
  runOnStart: false,
  run: () => sweepHmrQuotationAutoPublish(),
};
