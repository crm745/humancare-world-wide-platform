/* global describe, test, expect, jest */
// The quotation-pipeline job intervals (performance change) and what must stay as it was. No database, no network.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));
const jobs = require('../../src/jobs');
const pushJob = require('../../src/jobs/push-delivery.job');
const by = (name) => jobs.jobs.find((j) => j.name === name);

describe('quotation pipeline job intervals', () => {
  test.each([
    ['bitrix-deal-inbox', 10000], ['bitrix-quotation', 10000], ['scan-case-quotations', 10000], ['quotation-auto-publish', 10000],
  ])('%s runs every %i ms and not on start', (name, ms) => {
    expect(by(name)).toMatchObject({ intervalMs: ms, runOnStart: false });
  });
  test('push-delivery runs every 5 seconds, not on start', () => {
    expect(pushJob).toMatchObject({ name: 'push-delivery', intervalMs: 5000, runOnStart: false });
  });
  test('Deal-creation, reconciliation and document intervals are unchanged', () => {
    expect(by('bitrix-deal').intervalMs).toBe(60000);
    expect(by('bitrix-deal-reconcile').intervalMs).toBe(600000);
    expect(by('bitrix-deal-document').intervalMs).toBe(30000);
    expect(by('bitrix-retry').intervalMs).toBe(300000);
  });
  test('the 120-second settling period is unchanged', () => {
    expect(require('../../src/modules/quotations/quotation-auto-publish.config').MIN_SETTLE_SECONDS).toBe(120);
  });
});
