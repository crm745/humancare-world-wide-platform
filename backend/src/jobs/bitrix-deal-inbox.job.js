// Applies stored Bitrix24 Deal-stage events (integration_inbox) to Cases. All the rules live in
// bitrix/deal-inbox.service.js (Private Charter and Commercial, each by its own switches); this only schedules it. While either Bitrix switch (or the review workflow) is
// off, every run returns at once without touching the database or Bitrix.
const { runInboxWorker } = require('../modules/bitrix/deal-inbox.service');
const { waitingEventSummary } = require('../modules/bitrix/deal-review');

// For monitoring: at most once an hour, how many events wait for a Deal to be linked (counts only).
const REPORT_INTERVAL_MS = 60 * 60 * 1000;
let lastReportAt = 0;
async function reportWaiting(now = Date.now(), log = console) {
  if (now - lastReportAt < REPORT_INTERVAL_MS) return;
  lastReportAt = now;
  try {
    const waiting = await waitingEventSummary();
    if (waiting.events) log.warn(`[deal-inbox] ${waiting.events} event(s) of ${waiting.deals} Deal(s) are waiting for a link.`);
  } catch (err) {
    log.warn(`[deal-inbox] waiting events could not be counted (${err && err.name ? err.name : 'error'}).`);
  }
}

module.exports = {
  name: 'bitrix-deal-inbox',
  intervalMs: 10 * 1000,
  runOnStart: false,
  run: async () => {
    const result = await runInboxWorker();
    if (result.active) await reportWaiting();
    return result;
  },
};
