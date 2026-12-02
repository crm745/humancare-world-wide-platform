/* global describe, test, expect */
// The local payments-only runner (scripts/lib/dev-payments-runner.js and scripts/dev-payments-runner.js). No network, no database, no process is started:
// the rules are pure functions and the entry script is checked as source text. Every URL, key and secret here is fake.
const fs = require('fs');
const path = require('path');
const lib = require('../../scripts/lib/dev-payments-runner');

const FILE = {
  NODE_ENV: 'development', PORT: '4000', DATABASE_URL: 'mysql://user:pass@localhost:3306/humancare_worldwide_dev',
  PAYMENTS_ENABLED: 'true', PAYMENTS_ENVIRONMENT_ID: 'development', RAZORPAY_KEY_ID: 'rzp_test_FAKEKEY123456', RAZORPAY_KEY_SECRET: 'FAKE_KEY_SECRET_ABCDEFGH',
  RAZORPAY_WEBHOOK_SECRET: 'FAKE_WEBHOOK_SECRET_0123456789',
  BITRIX_SYNC_ENABLED: 'true', BITRIX_PRIVATE_CHARTER_DEAL_ENABLED: 'true', BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED: 'true', BITRIX_COMMERCIAL_DOCUMENTS_ENABLED: 'true',
  BITRIX24_WEBHOOK_URL: 'https://fake.invalid/rest/1/secret/', BITRIX_INBOUND_APPLICATION_TOKEN: 'fake-token', QUOTATION_AUTO_PUBLISH: 'true',
};
const build = (over = {}, opts) => lib.buildDevPaymentsEnv({ ...FILE, ...over }, opts);
const problems = (over = {}) => lib.runnerProblems(build(over));

describe('the environment', () => {
  test('a complete local test-mode configuration is ready', () => {
    expect(problems()).toEqual([]);
  });
  test('EVERY Bitrix and quotation-publication switch is forced off, whatever the file says, and the Bitrix URL and token are blanked', () => {
    const env = build();
    for (const [key, value] of Object.entries(lib.FORCED_OFF)) expect(env[key]).toBe(value);
    expect(env.BITRIX_SYNC_ENABLED).toBe('false');
    expect(env.BITRIX24_WEBHOOK_URL).toBe('');
    expect(env.BITRIX_INBOUND_APPLICATION_TOKEN).toBe('');
    expect(env.QUOTATION_AUTO_PUBLISH).toBe('false');
    expect(env.BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED).toBe('false'); // absent from the file: added as off
  });
  test('an override cannot turn a switch back on (the forced values are applied last)', () => {
    expect(build({}, { overrides: { BITRIX_SYNC_ENABLED: 'true', PORT: '4100' } })).toMatchObject({ BITRIX_SYNC_ENABLED: 'false', PORT: '4100' });
  });
  test('the file itself is never modified: the input object is untouched', () => {
    const input = { ...FILE };
    lib.buildDevPaymentsEnv(input);
    expect(input).toEqual(FILE);
  });
});

describe('the database: EXACTLY humancare_worldwide_dev on this machine', () => {
  test.each([
    ['humancare_dev', 'database_not_humancare_worldwide_dev'],
    ['humancare_test', 'database_not_humancare_worldwide_dev'],
    ['humancare_production', 'database_not_humancare_worldwide_dev'],
    ['humancare_worldwide_dev2', 'database_not_humancare_worldwide_dev'],
    ['Humancare_Worldwide_Dev', 'database_not_humancare_worldwide_dev'],
    ['humancare_worldwide_dev%20', 'database_not_humancare_worldwide_dev'],
  ])('%s is refused', (name, code) => {
    expect(problems({ DATABASE_URL: `mysql://u:p@localhost:3306/${name}` })).toContain(code);
  });
  test('a remote host is refused, even with the right name', () => {
    for (const host of ['db.example.com', '10.0.0.5', 'humancare.abc.ap-south-1.rds.amazonaws.com']) {
      expect(problems({ DATABASE_URL: `mysql://u:p@${host}:3306/humancare_worldwide_dev` })).toContain('database_host_not_local');
    }
  });
  test('loopback addresses are accepted', () => {
    for (const host of ['localhost', '127.0.0.1']) expect(problems({ DATABASE_URL: `mysql://u:p@${host}:3306/humancare_worldwide_dev` })).toEqual([]);
  });
  test('a missing, unparseable or non-mysql URL is refused', () => {
    for (const DATABASE_URL of [undefined, '', 'not a url', 'postgres://u:p@localhost/humancare_worldwide_dev']) expect(problems({ DATABASE_URL })).toContain('database_url_invalid');
  });
  test('the database SERVER must name exactly the same database', () => {
    expect(lib.identityOk({ db: 'humancare_worldwide_dev' })).toBe(true);
    for (const row of [{ db: 'humancare_dev' }, { db: 'humancare_production' }, { db: null }, {}, null, undefined]) expect(lib.identityOk(row)).toBe(false);
  });
});

describe('NODE_ENV and Razorpay test mode', () => {
  test('production and test environments are refused', () => {
    expect(problems({ NODE_ENV: 'production' })).toContain('node_env_production');
    expect(problems({ NODE_ENV: 'test' })).toContain('node_env_test');
  });
  test('an unset NODE_ENV becomes development', () => {
    expect(lib.buildDevPaymentsEnv({ ...FILE, NODE_ENV: undefined }).NODE_ENV).toBe('development');
  });
  test('a live key, the live-mode flag, and missing or reused secrets are refused', () => {
    expect(problems({ RAZORPAY_KEY_ID: 'rzp_live_FAKEKEY123456' })).toEqual(expect.arrayContaining(['key_mode_mismatch']));
    expect(problems({ PAYMENTS_LIVE_MODE: 'true' })).toContain('live_mode_flag_set');
    expect(problems({ PAYMENTS_ENABLED: 'false' })).toContain('payments_disabled');
    expect(problems({ RAZORPAY_WEBHOOK_SECRET: undefined })).toContain('webhook_secret_missing');
    expect(problems({ RAZORPAY_WEBHOOK_SECRET: FILE.RAZORPAY_KEY_SECRET })).toContain('webhook_secret_reused');
    expect(problems({ PAYMENTS_ENVIRONMENT_ID: undefined })).toContain('environment_id_missing');
    expect(problems({ PORT: 'abc' })).toContain('port_invalid');
  });
  test('a problem is a fixed code: no value (URL, key, secret) is ever in the list', () => {
    const all = JSON.stringify(problems({ DATABASE_URL: 'mysql://u:SUPERSECRETPASS@db.example.com/x', RAZORPAY_KEY_ID: 'rzp_live_FAKEKEY123456', RAZORPAY_KEY_SECRET: 'FAKE_KEY_SECRET_ABCDEFGH', NODE_ENV: 'production' }));
    for (const forbidden of ['SUPERSECRETPASS', 'db.example.com', 'FAKEKEY123456', 'FAKE_KEY_SECRET', 'FAKE_WEBHOOK_SECRET']) expect(all).not.toContain(forbidden);
  });
});

describe('only the Razorpay webhook job can run', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
  const code = (rel) => read(rel).replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

  test('the fixed job list is exactly the Razorpay webhook inbox job, and it matches that job module', () => {
    expect(lib.RUNNER_JOBS).toEqual(['razorpay-webhook-inbox']);
    expect(require('../../src/jobs/razorpay-webhook-inbox.job').name).toBe('razorpay-webhook-inbox');
  });
  test('the entry script never loads the worker, the job index or any other job', () => {
    const c = code('scripts/dev-payments-runner.js');
    expect(c).not.toMatch(/require\('\.\.\/src\/worker'\)|require\('\.\.\/src\/jobs'\)|jobs\/index|bitrix-(retry|deal|quotation)|payment-order-recovery|scan-|purge|auto-publish|push-delivery/);
    expect(c.match(/createJobRunner\(\[(.*?)\]\)/)[1]).toBe('jobModule');
    expect(c.match(/require\('\.\.\/src\/jobs\/[^']+'\)/g)).toEqual(["require('../src/jobs/razorpay-webhook-inbox.job')", "require('../src/jobs/job-runner')"]);
  });
  test('it reads the environment file but never writes it, and checks the database server before starting anything', () => {
    const c = code('scripts/dev-payments-runner.js');
    expect(c).not.toMatch(/writeFile|appendFile|unlink|rmSync|renameSync/);
    expect(c.indexOf('SELECT DATABASE()')).toBeGreaterThan(-1);
    expect(c.indexOf('SELECT DATABASE()')).toBeLessThan(c.indexOf('app.listen'));
    expect(c.indexOf('runnerProblems')).toBeLessThan(c.indexOf("require('../src/db/prisma')")); // refused before Prisma is even loaded
  });
  test('it prints no value: no env var, URL or secret is interpolated into any output', () => {
    const c = code('scripts/dev-payments-runner.js');
    expect(c).not.toMatch(/process\.env\.(DATABASE_URL|RAZORPAY_[A-Z_]+|BITRIX[A-Z0-9_]*)|env\.(DATABASE_URL|RAZORPAY_[A-Z_]+)/);
  });
  test('it listens on localhost only', () => {
    expect(code('scripts/dev-payments-runner.js')).toContain("app.listen(port, 'localhost'");
  });
});
