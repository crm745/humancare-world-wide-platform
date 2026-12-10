/* global describe, test, expect, jest, beforeEach, __dirname */
// HC-MOB-01: "where to go back to" after a password reset comes from the address, so it is never used as it arrives. Only /login and /corporate-login.
jest.mock('expo-router', () => ({ router: { canDismiss: jest.fn(() => false), dismissAll: jest.fn(), replace: jest.fn(), navigate: jest.fn() } }));

const fs = require('fs');
const path = require('path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8').split('\r\n').join('\n');

let router;
let nav;
beforeEach(() => {
  jest.resetModules(); // a fresh double-tap guard and fresh router calls for every case
  ({ router } = require('expo-router'));
  nav = require('../nav');
  jest.clearAllMocks();
});

const HOSTILE = [
  'https://evil.example/login', 'http://evil.example', 'HTTPS://EVIL.EXAMPLE', '//evil.example', '//evil.example/login', '/\\evil.example', '\\\\evil.example', '///evil.example',
  'javascript:alert(1)', 'javascript://%0aalert(1)', 'data:text/html,hi', 'tel:+911234567890', 'mailto:a@example.invalid', 'intent://scan/#Intent;end', 'humancare://login', 'file:///etc/hosts', 'market://details?id=x',
];

describe('safeResetOrigin', () => {
  test.each(['/login', '/corporate-login'])('%s is kept', (origin) => expect(require('../nav').safeResetOrigin(origin)).toBe(origin));

  test.each(HOSTILE)('%s becomes /login', (origin) => expect(nav.safeResetOrigin(origin)).toBe('/login'));

  test.each([
    '', ' ', ' /login', '/login ', '/Login', 'login', '/login/', '/login?next=https://evil.example', '/login#x', '/corporate-login/../home', '/home', '/corporate-dashboard', '%2Flogin', '/login\n',
  ])('anything that is not exactly an allowed value (%j) becomes /login', (origin) => expect(nav.safeResetOrigin(origin)).toBe('/login'));

  test.each([
    ['missing', undefined], ['null', null], ['a number', 1], ['an object', { pathname: '/corporate-login' }], ['an array of one', ['/corporate-login']],
    ['a repeated parameter', ['/corporate-login', 'https://evil.example']], ['an array that prints as an allowed value', ['/login']],
  ])('%s becomes /login', (_, origin) => expect(nav.safeResetOrigin(origin)).toBe('/login'));
});

describe('navReplace never leaves the app', () => {
  test.each([...HOSTILE, '', undefined, null, {}, { pathname: 'https://evil.example' }, { pathname: '//evil.example' }])('%j goes nowhere', (target) => {
    nav.navReplace(target);
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
    expect(router.dismissAll).not.toHaveBeenCalled();
  });

  test.each(['/', '/login', '/corporate-login', '/home', '/set-password', '/personal-details', '/corporate-dashboard', '/(tabs)/home'])('the app\'s own %s is opened as before', (target) => {
    nav.navReplace(target);
    expect(router.replace).toHaveBeenCalledWith(target);
  });

  test('a route with parameters is opened as before, and a web address inside a parameter does not matter', () => {
    const target = { pathname: '/request/submitted', params: { id: 'REQ-1', service: 'https://example.invalid' } };
    nav.navReplace(target);
    expect(router.replace).toHaveBeenCalledWith(target);
  });
});

describe('the reset screens use it', () => {
  test.each(['app/reset-password.js', 'app/forgot-password.js'])('%s checks the parameter before any use', (file) => {
    const screen = read(file);
    expect(screen).toContain('origin: requestedOrigin } = useLocalSearchParams();');
    expect(screen).toContain('const origin = safeResetOrigin(requestedOrigin);');
    expect(screen.match(/requestedOrigin/g)).toHaveLength(2); // read once, checked once: the raw value reaches nothing else
  });
  test('a successful reset still goes back with navReplace, and the corporate flow still passes its origin on', () => {
    expect(read('app/reset-password.js')).toContain('navReplace(origin);');
    expect(read('app/forgot-password.js')).toContain("const isCorporate = origin === '/corporate-login';");
    expect(read('app/forgot-password.js')).toContain("router.push({ pathname: '/reset-password', params: { identifier: id, origin } });");
    expect(read('app/corporate-login.js')).toContain("router.push({ pathname: '/forgot-password', params: { origin: '/corporate-login' } })");
  });
});
