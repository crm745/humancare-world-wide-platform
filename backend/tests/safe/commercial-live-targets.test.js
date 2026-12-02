/* global describe, test, expect, jest */
// The selection of live production E2E targets (common/safety/commercial-live-targets.js). Pure: no database, no network. Every value is synthetic.
const { liveTargets, isLiveTarget } = require('../../src/common/safety/commercial-live-targets');

const NOW = Date.parse('2030-01-10T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const at = (ms) => new Date(ms).toISOString();
const url = (database) => `mysql://u:p@db.invalid:3306/${database}`;

const ENV = Object.freeze({
  NODE_ENV: 'production',
  DATABASE_URL: url('humancare_prod'),
  BITRIX_COMMERCIAL_LIVE_E2E_TARGETS: '101:7',
  BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: at(NOW + HOUR),
});
const REQUEST = Object.freeze({ id: 101, userId: 7, serviceKey: 'commercialair_stretcher', patientName: 'Asha Rao' });
const TARGET = { requestId: 101, userId: 7 };

const targets = (over = {}, now = NOW) => liveTargets({ ...ENV, ...over }, now);
const isTarget = (request = {}, env = {}, now = NOW) => isLiveTarget({ ...REQUEST, ...request }, { ...ENV, ...env }, now);
const refused = (env) => {
  expect(targets(env)).toEqual([]);
  expect(isTarget({}, env)).toBe(false);
};

describe('a valid configuration', () => {
  test('one pair is a target', () => {
    expect(targets()).toEqual([TARGET]);
    expect(isTarget()).toBe(true);
  });

  test('three pairs, and each request matches its own owner only', () => {
    const env = { BITRIX_COMMERCIAL_LIVE_E2E_TARGETS: '101:7,102:8,103:7' };
    expect(targets(env)).toEqual([TARGET, { requestId: 102, userId: 8 }, { requestId: 103, userId: 7 }]);
    expect(isTarget({ id: 102, userId: 8 }, env)).toBe(true);
    expect(isTarget({ id: 103, userId: 7 }, env)).toBe(true);
    expect(isTarget({ id: 101, userId: 8 }, env)).toBe(false); // both ids are known, but not as one pair
    expect(isTarget({ id: 102, userId: 7 }, env)).toBe(false);
  });

  test.each([[undefined], [''], ['false'], ['TRUE']])('the production data switch at %p is not "true", so the list applies', (value) => {
    expect(targets({ BITRIX_PRODUCTION_DATA_ENABLED: value })).toEqual([TARGET]);
  });

  test('without a time argument the current time is used', () => {
    const env = { ...ENV, BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: at(Date.now() + HOUR) };
    expect(liveTargets(env)).toEqual([TARGET]);
    expect(isLiveTarget(REQUEST, env)).toBe(true);
  });
});

describe('the environment', () => {
  test.each([[undefined], [''], ['development'], ['test'], ['Production'], ['production ']])('NODE_ENV %p gives no target', (value) => {
    refused({ NODE_ENV: value });
  });

  test('the production data switch turns the list off', () => {
    refused({ BITRIX_PRODUCTION_DATA_ENABLED: 'true' });
  });

  test('humancare_production on the confirmed RDS host remains classified as production when configured', () => {
    const rdsEnv = { DATABASE_URL: 'mysql://u:p@humancare-production.cjoqmsqaqtj3.ap-southeast-2.rds.amazonaws.com:3306/humancare_production' };
    expect(targets(rdsEnv)).toEqual([TARGET]);
    expect(isTarget({}, rdsEnv)).toBe(true);
  });

  test.each([
    ['missing', undefined],
    ['empty', ''],
    ['not a URL', 'not a url'],
    ['no database', 'mysql://u:p@db.invalid:3306'],
    ['an empty database name', 'mysql://u:p@db.invalid:3306/'],
    ['a blank database name', url('%20')],
    ['a broken encoding', url('%E0%A4%A')],
    ['more than one path segment', url('humancare_prod/extra')],
    ['another protocol', 'https://db.invalid/humancare_prod'],
    ['no host', 'mysql:humancare_prod'],
    ['the development database', url('humancare_dev')],
    ['the approved local worldwide development database', url('humancare_worldwide_dev')],
    ['the test database', url('humancare_test')],
    ['the development database in capitals', url('HUMANCARE_DEV')],
    ['the worldwide development database in capitals', url('HUMANCARE_WORLDWIDE_DEV')],
    ['the development database, encoded', url('humancare%5Fdev')],
    ['the worldwide development database, encoded', url('humancare%5Fworldwide_dev')],
    ['the development database with a trailing slash', url('humancare_dev/')],
    ['the worldwide development database with a trailing slash', url('humancare_worldwide_dev/')],
    ['the development database with a trailing space', url('humancare_dev%20')],
    ['the worldwide development database with a trailing space', url('humancare_worldwide_dev%20')],
  ])('a database URL that is %s gives no target', (_name, value) => {
    refused({ DATABASE_URL: value });
  });
});

describe('the expiry', () => {
  test.each([
    ['missing', undefined],
    ['empty', ''],
    ['a date only', '2030-01-10'],
    ['without a zone', '2030-01-10T13:00:00'],
    ['with an offset', '2030-01-10T13:00:00+00:00'],
    ['without seconds', '2030-01-10T13:00Z'],
    ['padded', ' 2030-01-10T13:00:00Z'],
    ['a number', String(NOW + HOUR)],
    ['not a time', 'tomorrow'],
    ['an impossible month', '2030-13-10T13:00:00Z'],
    ['an hour that rolls over', '2030-01-10T24:00:00Z'],
  ])('%s gives no target', (_name, value) => {
    refused({ BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: value });
  });

  test('a day that does not exist is refused even though it would roll over into the window', () => {
    const now = Date.parse('2030-03-01T12:00:00Z');
    const env = { BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: '2030-02-30T00:00:00Z' }; // would read as 2 March
    expect(targets(env, now)).toEqual([]);
    expect(targets({ BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: '2030-03-02T00:00:00Z' }, now)).toEqual([TARGET]);
  });

  test.each([['2030-01-10T13:00:00Z'], ['2030-01-10T13:00:00.5Z'], ['2030-01-10T13:00:00.000Z']])('%s is accepted', (value) => {
    expect(targets({ BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: value })).toEqual([TARGET]);
  });

  test.each([
    ['in the past', NOW - 1, []],
    ['exactly now', NOW, []],
    ['one millisecond ahead', NOW + 1, [TARGET]],
    ['exactly 72 hours ahead', NOW + 72 * HOUR, [TARGET]],
    ['one millisecond beyond 72 hours', NOW + 72 * HOUR + 1, []],
    ['a year ahead', NOW + 365 * 24 * HOUR, []],
  ])('%s', (_name, expires, expected) => {
    expect(targets({ BITRIX_COMMERCIAL_LIVE_E2E_EXPIRES: at(expires) })).toEqual(expected);
  });

  test('a target stops being one when its time passes', () => {
    expect(isTarget({}, {}, NOW + HOUR - 1)).toBe(true);
    expect(isTarget({}, {}, NOW + HOUR)).toBe(false);
  });

  test.each([[NaN], [Infinity], [null], ['0'], [new Date(NOW)]])('a current time of %p gives no target', (now) => {
    expect(liveTargets(ENV, now)).toEqual([]);
    expect(isLiveTarget(REQUEST, ENV, now)).toBe(false);
  });
});

describe('the list', () => {
  test.each([
    ['missing', undefined],
    ['empty', ''],
    ['no owner', '101'],
    ['an empty owner', '101:'],
    ['an empty request', ':7'],
    ['three parts', '101:7:9'],
    ['zero request', '0:7'],
    ['zero owner', '101:0'],
    ['negative', '-101:7'],
    ['a decimal', '101.5:7'],
    ['an exponent', '1e2:7'],
    ['a leading zero', '0101:7'],
    ['a reference instead of an id', 'REQ-1101:7'],
    ['spaces', '101 : 7'],
    ['a space after a comma', '101:7, 102:8'],
    ['a semicolon', '101:7;102:8'],
    ['a trailing comma', '101:7,'],
    ['too large an id', '9007199254740993:7'],
    ['too large an owner', '101:9007199254740993'],
    ['one good and one bad entry', '101:7,bad'],
    ['a duplicate', '101:7,101:7'],
    ['a duplicate among three', '101:7,102:8,101:7'],
    ['four entries', '101:7,102:7,103:7,104:7'],
  ])('%s rejects the whole list', (_name, value) => {
    refused({ BITRIX_COMMERCIAL_LIVE_E2E_TARGETS: value });
  });
});

describe('the request', () => {
  test.each([
    ['another request id', { id: 102 }],
    ['another owner', { userId: 8 }],
    ['the two ids swapped', { id: 7, userId: 101 }],
    ['an id as text', { id: '101' }],
    ['an owner as text', { userId: '7' }],
    ['no id', { id: undefined }],
    ['no owner', { userId: null }],
    ['Wheelchair', { serviceKey: 'commercialair_wheelchair' }],
    ['the bare Commercial key', { serviceKey: 'commercialair' }],
    ['Private Charter', { serviceKey: 'privatecharter' }],
    ['no service', { serviceKey: null }],
    ['no name', { patientName: undefined }],
    ['an empty name', { patientName: '' }],
    ['a blank name', { patientName: '   ' }],
    ['a name that is not text', { patientName: 12 }],
    ['an E2E-TEST name', { patientName: 'E2E-TEST RUN-20300110-001' }],
    ['an E2E-TEST name in lower case, padded', { patientName: '  e2e-test asha' }],
    ['a ZZ-SYNTHETIC name', { patientName: 'ZZ-SYNTHETIC 1' }],
    ['a ZZ-SYNTHETIC name in mixed case, padded', { patientName: '\tZz-Synthetic 1' }],
  ])('%s is not a target', (_name, request) => {
    expect(isTarget(request)).toBe(false);
  });

  test('a marker later in the name does not matter', () => {
    expect(isTarget({ patientName: 'Asha E2E-TEST' })).toBe(true);
  });

  test.each([[undefined], [null], ['101:7']])('%p is not a request', (request) => {
    expect(isLiveTarget(request, ENV, NOW)).toBe(false);
  });
});

describe('safety', () => {
  const throwing = (key) => Object.defineProperty({}, key, { get() { throw new Error('unreadable'); } });

  test('an unreadable environment or request fails closed', () => {
    expect(liveTargets(null, NOW)).toEqual([]);
    expect(liveTargets(throwing('NODE_ENV'), NOW)).toEqual([]);
    expect(isLiveTarget(throwing('serviceKey'), ENV, NOW)).toBe(false);
    expect(isLiveTarget(REQUEST, null, NOW)).toBe(false);
  });

  test('nothing is written to the console, whether the answer is yes or no', () => {
    const spies = ['log', 'info', 'warn', 'error', 'debug'].map((method) => jest.spyOn(console, method).mockImplementation(() => undefined));
    isTarget();
    isTarget({}, { DATABASE_URL: 'not a url' });
    isTarget({}, { BITRIX_COMMERCIAL_LIVE_E2E_TARGETS: 'bad' });
    liveTargets(null, NOW);
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});
