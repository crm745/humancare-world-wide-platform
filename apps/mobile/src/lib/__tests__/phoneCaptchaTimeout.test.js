/* global test, expect, beforeEach, afterEach, jest */
// Web phone verification: the person's reCAPTCHA time is not part of the send's time limit, and nothing is sent twice or without a token. Firebase is a stub.
const mockVerify = jest.fn();
const mockSend = jest.fn();

// babel-preset-expo reads EXPO_PUBLIC_* through this module, which the plain node test environment cannot parse.
jest.mock('expo/virtual/env', () => ({ env: process.env }));
jest.mock('firebase/app', () => ({ initializeApp: () => ({}), getApps: () => [] }));
jest.mock('firebase/auth', () => ({
  getAuth: () => ({}), getIdToken: jest.fn(), signOut: jest.fn(),
  RecaptchaVerifier: class { async render() { return 1; } verify() { return mockVerify(); } },
  signInWithPhoneNumber: (...args) => mockSend(...args),
}));

let web;
let limits;
beforeEach(() => {
  jest.resetModules();
  jest.useFakeTimers();
  mockVerify.mockReset();
  mockSend.mockReset();
  process.env.EXPO_PUBLIC_FIREBASE_API_KEY = 'test-key';
  process.env.EXPO_PUBLIC_FIREBASE_APP_ID = 'test-app';
  global.document = { createElement: () => ({}), body: { appendChild: () => {} } };
  global.window = global.window || {};
  web = require('../phoneAuth.web');
  limits = require('../phoneAuthTimeout');
});
afterEach(() => jest.useRealTimers());

const later = (ms, value) => new Promise((resolve) => setTimeout(resolve, ms, value));
const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));

test('a challenge solved long after the send limit still sends, once', async () => {
  mockVerify.mockImplementation(() => later(limits.PHONE_SEND_TIMEOUT_MS * 3, 'token'));
  mockSend.mockImplementation(() => later(1000, 'handle'));
  const result = outcome(web.sendPhoneCode('+917000000002'));
  await jest.advanceTimersByTimeAsync(limits.PHONE_SEND_TIMEOUT_MS + 5000);
  expect(mockSend).not.toHaveBeenCalled(); // still solving: nothing sent, nothing failed
  await jest.advanceTimersByTimeAsync(limits.PHONE_SEND_TIMEOUT_MS * 2 + 2000);
  expect(await result).toEqual({ value: 'handle' });
  expect(mockSend).toHaveBeenCalledTimes(1);
});

test('a challenge nobody finishes ends with the resend message, and its late token sends nothing', async () => {
  let solve;
  mockVerify.mockImplementation(() => new Promise((resolve) => { solve = resolve; }));
  const result = outcome(web.sendPhoneCode('+917000000002'));
  await jest.advanceTimersByTimeAsync(limits.PHONE_CAPTCHA_TIMEOUT_MS + 10);
  const { error } = await result;
  expect([error.code, error.messageKey]).toEqual([limits.PHONE_TIMEOUT_CODE, limits.SEND_TIMEOUT_KEY]);
  solve('too-late');
  await jest.advanceTimersByTimeAsync(60000);
  expect(mockSend).not.toHaveBeenCalled();
});

test('after the token, the send itself is still limited, and a Firebase refusal keeps its code', async () => {
  mockVerify.mockResolvedValue('token');
  mockSend.mockImplementation(() => new Promise(() => {}));
  const hung = outcome(web.sendPhoneCode('+917000000002'));
  await jest.advanceTimersByTimeAsync(limits.PHONE_SEND_TIMEOUT_MS + 10);
  expect((await hung).error.code).toBe(limits.PHONE_TIMEOUT_CODE);

  const log = jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockSend.mockRejectedValue(Object.assign(new Error('x'), { code: 'auth/too-many-requests' }));
  const refused = outcome(web.sendPhoneCode('+917000000002'));
  await jest.advanceTimersByTimeAsync(10);
  expect((await refused).error.code).toBe('otp_throttled');
  log.mockRestore();
});

test('verification is never switched off or skipped', () => {
  const source = require('fs').readFileSync(require.resolve('../phoneAuth.web'), 'utf8');
  expect(source).not.toMatch(/appVerificationDisabledForTesting|verify:\s*\(\)\s*=>/);
  expect(source).toMatch(/await withCaptchaTimeout\(recaptcha\.verify\(\)\);[\s\S]*signInWithPhoneNumber\(auth, phoneNumber, recaptcha\)/);
  expect(limits.PHONE_SEND_TIMEOUT_MS).toBe(25000);
});
