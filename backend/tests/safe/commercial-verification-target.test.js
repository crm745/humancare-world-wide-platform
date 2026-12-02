/* global describe, test, expect, jest */
// The shared guard of the Commercial verification runners (common/safety/commercial-verification-target.js): what is refused, what is read, and what the entry files
// can never load. In memory only: no database, no network.
jest.mock('../../src/db/prisma', () => ({ prisma: {} }));

const fs = require('fs');
const path = require('path');
const guard = require('../../src/common/safety/commercial-verification-target');
const kit = require('./commercial-verification-kit');

const { BASE_ENV, TARGET_ARGS, ONCE, makeDb, seed, makeDeal, makeLog } = kit;

function setup({ seedPatch, env = {}, deal = makeDeal(), databaseName, argv = TARGET_ARGS, stagePatch = {} } = {}) {
  const data = seed();
  if (seedPatch) seedPatch(data);
  const db = makeDb(data, { databaseName });
  const api = { getDeal: jest.fn(async () => ({ status: 'ok', deal })) };
  const log = makeLog();
  const stage = {
    label: 'probe', apiMethods: ['getDeal'], capability: () => 'stage_sync', configProblems: () => [], preview: jest.fn(async () => ({ ok: true })),
    execute: jest.fn(async () => ({ report: { done: 1 }, failed: false })), ...stagePatch,
  };
  const run = () => guard.runRunner(stage, { argv: [...argv], env: { ...BASE_ENV, ...env }, prisma: db, api, log });
  return { db, api, log, stage, run };
}

async function expectRefused(options, code) {
  const t = setup(options);
  expect(await t.run()).toBe(1);
  expect(t.log.text()).toContain(code);
  expect(t.db.writes).toEqual([]);
  expect(t.stage.execute).not.toHaveBeenCalled();
  return t;
}

describe('arguments', () => {
  test('readiness is the default; every identifier is required', () => {
    expect(guard.parseArgs([...TARGET_ARGS])).toMatchObject({ execute: false, caseId: 300, caseReference: 'REQ-300', requestId: 900, patientId: 55, serviceKey: 'commercialair_stretcher', dealId: '5001' });
    for (let i = 0; i < TARGET_ARGS.length; i += 2) {
      const without = TARGET_ARGS.filter((_, at) => at !== i && at !== i + 1);
      expect(() => guard.parseArgs(without)).toThrow(/_required$/);
    }
  });
  test.each([
    [['--all'], 'unknown_argument'], [['--case-id', '301'], 'argument_repeated'], [['--once', '--readiness-only'], 'mode_repeated_or_conflicting'],
    [['--once'], 'worker_stopped_acknowledgement_required'],
  ])('%j is refused (%s) before anything is read', async (extra, code) => {
    const t = await expectRefused({ argv: [...TARGET_ARGS, ...extra] }, code);
    expect(t.api.getDeal).not.toHaveBeenCalled();
  });
  test.each([['--case-reference', 'CASE-300'], ['--travel-type', 'private'], ['--case-id', '0'], ['--deal-id', '5x']])('%s %s is refused', (name, value) => {
    const argv = [...TARGET_ARGS];
    argv[argv.indexOf(name) + 1] = value;
    expect(() => guard.parseArgs(argv)).toThrow(/_invalid$/);
  });
});

describe('environment and portal: refused before the database or Bitrix is used', () => {
  test.each([
    [{ NODE_ENV: 'production' }, 'refused_in_production'], [{ NODE_ENV: 'test' }, 'node_env_test'], [{ NODE_ENV: 'staging' }, 'node_env_ambiguous'],
    [{ NODE_ENV: 'production', DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_worldwide_dev' }, 'refused_in_production'],
    [{ BITRIX_PRODUCTION_DATA_ENABLED: 'true' }, 'production_data_switch_set'], [{ HUMANCARE_INTEGRATION_RUN: 'true' }, 'test_run_flag_set'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_test' }, 'database_not_humancare_dev'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_production' }, 'database_not_humancare_dev'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_unknown' }, 'database_not_humancare_dev'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/HUMANCARE_WORLDWIDE_DEV' }, 'database_not_humancare_dev'],
    [{ DATABASE_URL: 'mysql://u:p@db.example.com:3306/humancare_dev' }, 'database_host_not_local'],
    [{ DATABASE_URL: 'mysql://u:p@db.example.com:3306/humancare_worldwide_dev' }, 'database_host_not_local'],
    [{ DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_dev?socket=/tmp/other.sock' }, 'database_url_ambiguous'], [{ DATABASE_URL: '' }, 'database_url_invalid'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: '' }, 'portal_allowlist_required'], [{ BITRIX_ALLOWED_PORTAL_HOST: 'other.invalid' }, 'host_not_allowed'],
    [{ BITRIX_ALLOWED_PORTAL_HOST: '*.invalid' }, 'allowlist_invalid'], [{ BITRIX24_WEBHOOK_URL: '' }, 'webhook_host_invalid'],
    [{ BITRIX24_WEBHOOK_URL: 'http://portal.invalid/rest/1/x/' }, 'webhook_not_https'],
  ])('%j is refused (%s)', async (env, code) => {
    const t = await expectRefused({ env }, code);
    expect(t.api.getDeal).not.toHaveBeenCalled();
  });
  test('humancare_worldwide_dev is accepted under development conditions (both URL and SELECT DATABASE())', async () => {
    const t = setup({ env: { DATABASE_URL: 'mysql://u:p@localhost:3306/humancare_worldwide_dev' }, databaseName: 'humancare_worldwide_dev' });
    expect(await t.run()).toBe(0);
    expect(t.api.getDeal).toHaveBeenCalledTimes(1);
  });
  test('the database SERVER must say an approved development database, whatever the URL says', async () => {
    for (const databaseName of ['humancare_test', 'humancare_production', 'humancare_unknown', 'HUMANCARE_WORLDWIDE_DEV']) {
      const t = await expectRefused({ databaseName }, 'database_not_humancare_dev');
      expect(t.api.getDeal).not.toHaveBeenCalled();
    }
  });
});

describe('the target', () => {
  const request = (patch) => (data) => Object.assign(data.serviceRequest[0], patch);
  const record = (patch) => (data) => Object.assign(data.case[0], patch);
  const link = (patch) => (data) => Object.assign(data.bitrixDealLink[0], patch);

  test.each([
    ['Private Charter', request({ serviceKey: 'privatecharter' }), 'service_not_commercial'],
    ['legacy commercialair', request({ serviceKey: 'commercialair' }), 'service_not_commercial'],
    ['the other travel type', request({ serviceKey: 'commercialair_wheelchair' }), 'travel_type_mismatch'],
    ['Corporate', record({ corporateId: 4 }), 'corporate_case'],
    ['no request', record({ serviceRequestId: null }), 'case_has_no_request'],
    ['another reference', record({ referenceNumber: 'REQ-999' }), 'case_reference_mismatch'],
    ['another request reference', request({ referenceNumber: 'REQ-999' }), 'request_reference_mismatch'],
    ['another patient', request({ userId: 99 }), 'patient_mismatch'],
    ['a Lead on the request', request({ bitrixLeadId: 8 }), 'has_bitrix_lead'],
    ['a Lead on the Case', record({ bitrixLeadId: 8 }), 'has_bitrix_lead'],
    ['an unmarked patient', request({ patientName: 'Asha Rao' }), 'test_marker_required'],
    ['a closed Case', record({ status: 'completed' }), 'case_closed'],
    ['no Deal link', (data) => data.bitrixDealLink.shift(), 'deal_not_linked'],
    ['another Deal', link({ bitrixDealId: '5002' }), 'deal_link_mismatch'],
    ['a test-pipeline link', link({ profile: 'test' }), 'deal_link_not_actual'],
    ['another category', link({ categoryId: '38' }), 'link_category_mismatch'],
    ['no category', link({ categoryId: null }), 'link_category_mismatch'],
  ])('%s is refused, with no Bitrix call', async (_name, seedPatch, code) => {
    const t = await expectRefused({ seedPatch }, code);
    expect(t.api.getDeal).not.toHaveBeenCalled();
  });

  const required = require('../../src/modules/bitrix/bitrix-deal').FIELD.REQUIRED_SERVICE;
  test.each([
    [{ ID: '5002' }, 'deal_id_mismatch'], [{ CATEGORY_ID: '38' }, 'deal_category_mismatch'],
    [{ [require('../../src/modules/bitrix/bitrix-profiles').ACTUAL_FIELD.CASE_REFERENCE]: 'REQ-301' }, 'deal_'],
    [{ [required]: '2850' }, 'required_service_mismatch'], [{ [required]: '2844' }, 'required_service_mismatch'], [{ [required]: '' }, 'required_service_mismatch'],
    [{ [required]: ['2848', '9999'] }, 'required_service_mismatch'],
  ])('a live Deal with %j is refused', async (patch, code) => {
    const t = await expectRefused({ deal: makeDeal(patch) }, code);
    expect(t.api.getDeal).toHaveBeenCalledTimes(1);
  });
  test('wheelchair accepts 2850 only', async () => {
    const argv = [...TARGET_ARGS];
    argv[argv.indexOf('--travel-type') + 1] = 'wheelchair';
    const seedPatch = request({ serviceKey: 'commercialair_wheelchair' });
    expect(await setup({ argv, seedPatch, deal: makeDeal({ [required]: '2850' }) }).run()).toBe(0);
    await expectRefused({ argv, seedPatch, deal: makeDeal({ [required]: '2848' }) }, 'required_service_mismatch');
  });
});

describe('modes and output', () => {
  test('readiness writes nothing, runs nothing, makes one read and says the acknowledgement is unverified', async () => {
    const t = setup();
    expect(await t.run()).toBe(0);
    expect(t.db.writes).toEqual([]);
    expect(t.stage.execute).not.toHaveBeenCalled();
    expect(t.api.getDeal).toHaveBeenCalledTimes(1);
    expect(t.log.text()).toContain('READY');
    expect(t.log.text()).toContain('cannot check whether the full worker');
  });
  test('--once runs the stage exactly once; a failed pass or a thrown error exits 2', async () => {
    const ok = setup({ argv: [...TARGET_ARGS, ...ONCE] });
    expect(await ok.run()).toBe(0);
    expect(ok.stage.execute).toHaveBeenCalledTimes(1);
    expect(await setup({ argv: [...TARGET_ARGS, ...ONCE], stagePatch: { execute: async () => ({ report: {}, failed: true }) } }).run()).toBe(2);
    const thrown = setup({ argv: [...TARGET_ARGS, ...ONCE], stagePatch: { execute: async () => { throw new Error(`boom ${BASE_ENV.DATABASE_URL}`); } } });
    expect(await thrown.run()).toBe(2);
    expect(thrown.log.text()).not.toContain('DbPassw0rdSecret');
  });
  test('secrets and URLs never reach the console, also through a service log line or a report', async () => {
    const stagePatch = {
      execute: async ({ log }) => {
        log.error(`failed at ${BASE_ENV.BITRIX24_WEBHOOK_URL}crm.deal.get with DbPassw0rdSecret and ${BASE_ENV.DATABASE_URL}`, new Error('not-a-real-token'), { token: 'not-a-real-token' });
        return { report: { note: BASE_ENV.BITRIX24_WEBHOOK_URL, patient: 'E2E-TEST Asha Rao' }, failed: false };
      },
    };
    const t = setup({ argv: [...TARGET_ARGS, ...ONCE], stagePatch });
    expect(await t.run()).toBe(0);
    for (const secret of ['not-a-real-token', 'DbPassw0rdSecret', 'mysql://', 'https://', 'Asha']) expect(t.log.text()).not.toContain(secret);
  });
  test('the scoped Bitrix client reaches one Deal and only the methods named', async () => {
    const real = { getDeal: jest.fn(async () => ({ status: 'ok' })), updateDealFiles: jest.fn(), downloadBitrixFile: jest.fn(), getDealFileField: jest.fn(async () => ({ status: 'ok', file: { id: '4' } })) };
    const scoped = guard.scopedDealApi(real, '5001', ['getDeal', 'updateDealFiles', 'getDealFileField', 'downloadBitrixFile']);
    expect(await scoped.getDeal('7777')).toEqual({ status: 'uncertain', reason: 'out_of_scope' });
    await expect(scoped.updateDealFiles('7777', [])).rejects.toMatchObject({ code: 'out_of_scope' });
    await expect(scoped.downloadBitrixFile({ id: '4' })).rejects.toMatchObject({ code: 'out_of_scope' });
    await scoped.getDealFileField('5001', 'F');
    await scoped.downloadBitrixFile({ id: '4' });
    expect(real.getDeal).not.toHaveBeenCalled();
    expect(real.updateDealFiles).not.toHaveBeenCalled();
    expect(real.downloadBitrixFile).toHaveBeenCalledTimes(1);
    expect(Object.keys(guard.scopedDealApi(real, '5001', ['getDeal']))).toEqual(['getDeal']);
  });
});

describe('what the entry files can load', () => {
  const SRC = path.resolve(__dirname, '..', '..', 'src');
  const ENTRIES = ['commercial-deal-detect-worker.js', 'commercial-document-attach-worker.js', 'commercial-quotation-worker.js', 'commercial-webhook-worker.js'];
  // Every file reachable through a relative require(), lazy ones included.
  function graph(entry) {
    const seen = new Set();
    const queue = [path.join(SRC, entry)];
    while (queue.length) {
      const file = queue.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      if (!file.endsWith('.js')) continue;
      for (const [, request] of fs.readFileSync(file, 'utf8').matchAll(/require\('(\.{1,2}\/[^']+)'\)/g)) queue.push(require.resolve(path.resolve(path.dirname(file), request)));
    }
    return [...seen].map((file) => path.relative(SRC, file).replace(/\\/g, '/'));
  }
  test.each(ENTRIES)('%s never reaches worker.js, a job or the Razorpay API client', (entry) => {
    const files = graph(entry);
    expect(files.length).toBeGreaterThan(3);
    expect(files.filter((f) => f === 'worker.js' || f.startsWith('jobs/') || f === 'modules/payments/razorpay.api.js')).toEqual([]);
  });
  test.each(ENTRIES)('%s only exports its stage when required, and starts no timer', (entry) => {
    const interval = jest.spyOn(global, 'setInterval');
    const timeout = jest.spyOn(global, 'setTimeout');
    const stage = require(path.join(SRC, entry)).loadStage();
    expect(stage.label).toMatch(/^commercial-/);
    expect(typeof stage.execute).toBe('function');
    expect(interval).not.toHaveBeenCalled();
    expect(timeout).not.toHaveBeenCalled();
    interval.mockRestore();
    timeout.mockRestore();
  });
});
