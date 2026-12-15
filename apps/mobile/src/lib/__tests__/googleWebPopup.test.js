/* global describe, test, expect, jest, beforeEach, afterEach, Buffer, __dirname */
// The WEB Google sign-in popup (lib/googleAuth.web.js), run against a FAKE browser: storage, a BroadcastChannel and a window.open whose return
// value the test decides. It proves the app's logic only (real Google in a real browser is a separate, manual check). Above all: the
// "sign-in window was blocked" warning appears ONLY when window.open() returned null, never because of popup.closed or window.opener, and a
// blocked attempt keeps its state and nonce so the popup the person then allows still signs them in.
const { CHANNEL_NAME, PENDING_KEY, POPUP_BLOCKED_MESSAGE, RESULT_KEY, WAIT_MAX_MS } = require('../googleWebFlow');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const tokenWith = (nonce) => `${b64({ alg: 'RS256' })}.${b64({ nonce })}.sig`;

// ---- a fake browser ------------------------------------------------------------------------------------------------
function fakeBrowser() {
  const store = new Map();
  const listeners = new Set();
  const channels = new Set();
  class FakeChannel {
    constructor(name) { this.name = name; this.onmessage = null; this.closed = false; this.sent = []; channels.add(this); }
    postMessage(data) {
      this.sent.push(data);
      for (const other of channels) if (other !== this && other.name === this.name && !other.closed && other.onmessage) other.onmessage({ data });
    }
    close() { this.closed = true; channels.delete(this); }
  }
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const win = {
    localStorage,
    location: { origin: 'http://app.test' },
    open: jest.fn(() => ({ closed: false })),
    addEventListener: (type, fn) => { if (type === 'storage') listeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === 'storage') listeners.delete(fn); },
  };
  // What the popup does when Google sends it back (lib/googleCallback.web.js, matched case): the answer in storage + on the channel.
  // viaChannelOnly: a popup that could not match its answer by itself (it offers it on the channel and closes when told it was received).
  const popupAnswers = (message, { viaStorageOnly = false, viaChannelOnly = false } = {}) => {
    const value = JSON.stringify({ ...message, at: Date.now() });
    if (!viaChannelOnly) {
      localStorage.setItem(RESULT_KEY, value);
      for (const fn of [...listeners]) fn({ key: RESULT_KEY, newValue: value });
    }
    if (!viaStorageOnly) {
      const popup = new FakeChannel(CHANNEL_NAME);
      popup.received = [];
      popup.onmessage = (event) => popup.received.push(event.data);
      popup.postMessage(message);
      return popup;
    }
    return null;
  };
  const pending = () => JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
  return { win, FakeChannel, localStorage, popupAnswers, pending, listenerCount: () => listeners.size, channels };
}

// The hook with React reduced to what it uses (useRef, useCallback), so it runs as plain functions.
function loadHook() {
  let hook;
  jest.isolateModules(() => {
    jest.doMock('react', () => ({ useRef: (v) => ({ current: v }), useCallback: (fn) => fn }));
    jest.doMock('expo/virtual/env', () => ({ env: process.env })); // babel-preset-expo reads EXPO_PUBLIC_* through this module
    hook = require('../googleAuth.web').useGoogleSignIn;
  });
  return hook();
}

let browser;
let google;
beforeEach(() => {
  jest.useFakeTimers();
  browser = fakeBrowser();
  global.window = browser.win;
  global.BroadcastChannel = browser.FakeChannel;
  process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID_WEB = 'test-client-id.apps.googleusercontent.com';
  google = loadHook();
});
afterEach(() => {
  jest.useRealTimers();
  delete global.window;
  delete global.BroadcastChannel;
});

// A promise's state without waiting for it.
const peek = async (promise) => {
  let state = 'pending';
  promise.then((v) => { state = { resolved: v }; }, (e) => { state = { rejected: e.message }; });
  await Promise.resolve(); await Promise.resolve();
  return state;
};

describe('the popup opens: no blocked warning', () => {
  test('window.open() returns a window: no warning, the attempt waits with its state and nonce', async () => {
    const onBlocked = jest.fn();
    const attempt = google.signIn({ onBlocked });
    expect(browser.win.open).toHaveBeenCalledTimes(1);
    const [url, name, features] = browser.win.open.mock.calls[0];
    expect(name).toBe('hc-google-signin');
    expect(features).toBe('popup=yes,width=500,height=650');
    const params = new URL(url).searchParams;
    expect(params.get('state')).toBe(browser.pending().state);
    expect(params.get('nonce')).toBe(browser.pending().nonce);
    expect(params.get('redirect_uri')).toBe('http://app.test');
    expect(onBlocked).not.toHaveBeenCalled();
    expect(await peek(attempt)).toBe('pending');
  });

  test('popup.closed reads true at once (Google\'s COOP) and window.opener is cut: still no warning, and the answer is still taken', async () => {
    const onBlocked = jest.fn();
    browser.win.open.mockReturnValue({ closed: true, opener: null });
    const attempt = google.signIn({ onBlocked });
    jest.advanceTimersByTime(60 * 1000); // a minute on Google's chooser
    expect(onBlocked).not.toHaveBeenCalled();
    expect(await peek(attempt)).toBe('pending');
    const { state, nonce } = browser.pending();
    browser.popupAnswers({ state, idToken: tokenWith(nonce), error: null });
    await expect(attempt).resolves.toBe(tokenWith(nonce));
    expect(onBlocked).not.toHaveBeenCalled();
  });
});

describe('the browser refuses the popup (window.open() returns null)', () => {
  test('the warning is given once, and the attempt keeps waiting with the same state and nonce', async () => {
    const onBlocked = jest.fn();
    browser.win.open.mockReturnValue(null);
    const attempt = google.signIn({ onBlocked });
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(onBlocked.mock.calls[0][0].message).toBe(POPUP_BLOCKED_MESSAGE);
    expect(browser.pending()).not.toBe(null);
    expect(await peek(attempt)).toBe('pending');
  });

  test('the person then opens the blocked popup from the browser\'s prompt: that popup signs them in (the bug: it used to be refused)', async () => {
    const onBlocked = jest.fn();
    browser.win.open.mockReturnValue(null);
    const attempt = google.signIn({ onBlocked });
    const { state, nonce } = browser.pending();
    browser.popupAnswers({ state, idToken: tokenWith(nonce), error: null });
    await expect(attempt).resolves.toBe(tokenWith(nonce));
    expect(onBlocked).toHaveBeenCalledTimes(1); // no second warning
    expect(browser.pending()).toBe(null); // used, gone
    expect(browser.localStorage.getItem(RESULT_KEY)).toBe(null);
  });

  test('a second tap reopens the popup for the SAME attempt; no new warning when it opens, a new one only if it is refused again', async () => {
    const onBlocked = jest.fn();
    browser.win.open.mockReturnValueOnce(null);
    const attempt = google.signIn({ onBlocked });
    const firstUrl = browser.win.open.mock.calls[0][0];
    google.reopen(); // allowed this time
    expect(browser.win.open).toHaveBeenCalledTimes(2);
    expect(browser.win.open.mock.calls[1][0]).toBe(firstUrl);
    expect(onBlocked).toHaveBeenCalledTimes(1);
    browser.win.open.mockReturnValueOnce(null);
    google.reopen(); // refused again
    expect(onBlocked).toHaveBeenCalledTimes(2);
    const { state, nonce } = browser.pending();
    browser.popupAnswers({ state, idToken: tokenWith(nonce), error: null });
    await expect(attempt).resolves.toBe(tokenWith(nonce));
  });

  test('without onBlocked (any other caller) it rejects with the warning and leaves nothing waiting, as before', async () => {
    browser.win.open.mockReturnValue(null);
    await expect(google.signIn()).rejects.toThrow(POPUP_BLOCKED_MESSAGE);
    expect(browser.pending()).toBe(null);
    expect(browser.listenerCount()).toBe(0);
  });

  test('the login screen shows the warning as its usual message, and the phones\' picker is untouched', () => {
    const fs = require('fs');
    const path = require('path');
    const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
    expect(read('lib/useSocialAuth.js')).toContain('google.signIn({ onBlocked: showBlocked, onUnblocked: hideBlocked })');
    expect(read('lib/googleAuth.native.js')).not.toMatch(/onBlocked/);
    // never inferred from the popup's state
    const web = read('lib/googleAuth.web.js').split(/\r?\n/).filter((l) => !l.trim().startsWith('//')).join('\n');
    expect(web).not.toMatch(/\.closed\b|\.opener\b/);
  });
});

describe('what comes back from Google', () => {
  test('success: the token returns to THIS window, the popup is told it was received, everything is cleaned up', async () => {
    const attempt = google.signIn({ onBlocked: jest.fn() });
    const { state, nonce } = browser.pending();
    const popup = browser.popupAnswers({ state, idToken: tokenWith(nonce), error: null }, { viaChannelOnly: true });
    await expect(attempt).resolves.toBe(tokenWith(nonce));
    // the waiting window acknowledges on the channel: a popup that could not match its answer by itself closes on exactly this (googleCallback.web.js)
    expect(popup.received).toContainEqual({ accepted: state });
    expect(browser.pending()).toBe(null);
    expect(browser.localStorage.getItem(RESULT_KEY)).toBe(null);
    expect(browser.listenerCount()).toBe(0);
  });

  test('success through storage alone (no BroadcastChannel delivery) works too', async () => {
    const attempt = google.signIn({ onBlocked: jest.fn() });
    const { state, nonce } = browser.pending();
    browser.popupAnswers({ state, idToken: tokenWith(nonce), error: null }, { viaStorageOnly: true });
    await expect(attempt).resolves.toBe(tokenWith(nonce));
  });

  test('the person presses Cancel at Google: a quiet end (null), no warning', async () => {
    const onBlocked = jest.fn();
    const attempt = google.signIn({ onBlocked });
    browser.popupAnswers({ state: browser.pending().state, idToken: null, error: 'access_denied' });
    await expect(attempt).resolves.toBe(null);
    expect(onBlocked).not.toHaveBeenCalled();
  });

  test('Google returns another OAuth error: a readable error, not the blocked warning', async () => {
    const attempt = google.signIn({ onBlocked: jest.fn() });
    browser.popupAnswers({ state: browser.pending().state, idToken: null, error: 'server_error' });
    await expect(attempt).rejects.toThrow('Google sign-in failed. Please try again.');
  });

  test('nothing comes back: after the wait the attempt ends quietly (null) and nothing is left waiting', async () => {
    const onBlocked = jest.fn();
    const attempt = google.signIn({ onBlocked });
    jest.advanceTimersByTime(WAIT_MAX_MS - 1);
    expect(await peek(attempt)).toBe('pending');
    jest.advanceTimersByTime(1);
    await expect(attempt).resolves.toBe(null);
    expect(onBlocked).not.toHaveBeenCalled();
    expect(browser.pending()).toBe(null);
    expect(browser.listenerCount()).toBe(0);
  });
});

describe('several attempts, and stale answers', () => {
  test('an answer for another state is ignored; a token with the wrong nonce is refused', async () => {
    const attempt = google.signIn({ onBlocked: jest.fn() });
    const { state } = browser.pending();
    browser.popupAnswers({ state: 'SOMEONE-ELSES-STATE', idToken: tokenWith('x'), error: null });
    expect(await peek(attempt)).toBe('pending');
    browser.popupAnswers({ state, idToken: tokenWith('NOT-OUR-NONCE'), error: null });
    await expect(attempt).rejects.toThrow('could not be verified');
  });

  test('a new attempt gets a new state and nonce; the old attempt\'s answer cannot sign it in', async () => {
    const first = google.signIn({ onBlocked: jest.fn() });
    const old = browser.pending();
    jest.advanceTimersByTime(WAIT_MAX_MS); // the first attempt ends
    await expect(first).resolves.toBe(null);
    const second = google.signIn({ onBlocked: jest.fn() });
    const now = browser.pending();
    expect(now.state).not.toBe(old.state);
    expect(now.nonce).not.toBe(old.nonce);
    browser.popupAnswers({ state: old.state, idToken: tokenWith(old.nonce), error: null }); // the old popup answers late
    expect(await peek(second)).toBe('pending');
    browser.popupAnswers({ state: now.state, idToken: tokenWith(now.nonce), error: null });
    await expect(second).resolves.toBe(tokenWith(now.nonce));
  });

  test('an older attempt that ends later never deletes a newer attempt\'s waiting note or answer', async () => {
    const hookA = google;
    const hookB = loadHook(); // e.g. a second tab or screen
    const a = hookA.signIn({ onBlocked: jest.fn() });
    jest.advanceTimersByTime(1000);
    const b = hookB.signIn({ onBlocked: jest.fn() }); // replaces the waiting note
    const forB = browser.pending();
    browser.localStorage.setItem(RESULT_KEY, JSON.stringify({ state: forB.state, idToken: tokenWith(forB.nonce), at: Date.now() }));
    jest.advanceTimersByTime(WAIT_MAX_MS - 1000); // A times out first
    await expect(a).resolves.toBe(null);
    expect(browser.pending()).toEqual(forB);
    expect(JSON.parse(browser.localStorage.getItem(RESULT_KEY)).state).toBe(forB.state);
    jest.advanceTimersByTime(1000);
    await expect(b).resolves.toBe(null);
  });
});
