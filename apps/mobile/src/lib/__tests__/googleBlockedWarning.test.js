/* global describe, test, expect, jest, beforeEach, afterEach, Buffer, __dirname */
// The web "sign-in window was blocked" warning on the LOGIN SCREEN, from start to end: the real lib/useSocialAuth.js driving the real
// lib/googleAuth.web.js, against a FAKE browser (storage, BroadcastChannel, focus, a window.open whose answer the test decides) and a fake
// message area that behaves like AppContext's toast / clearToast. It proves the app's logic only; real Google in a real browser is a
// separate, manual check.
//
// The bug: the warning is a message that stays up for several seconds. When the first popup was blocked and the person then got the popup
// open (a second tap, or the browser's own "pop-up blocked" prompt), nothing took the warning away, so it stayed next to Google's chooser.
const { CHANNEL_NAME, PENDING_KEY, POPUP_BLOCKED_MESSAGE, RESULT_KEY, WAIT_MAX_MS } = require('../googleWebFlow');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const tokenWith = (nonce) => `${b64({ alg: 'RS256' })}.${b64({ nonce })}.sig`;
const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

// ---- a fake browser ------------------------------------------------------------------------------------------------
function fakeBrowser() {
  const store = new Map();
  const listeners = { storage: new Set(), blur: new Set() };
  const channels = new Set();
  class FakeChannel {
    constructor(name) { this.name = name; this.onmessage = null; channels.add(this); }
    postMessage(data) { for (const other of channels) if (other !== this && other.name === this.name && other.onmessage) other.onmessage({ data }); }
    close() { channels.delete(this); }
  }
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const win = {
    localStorage,
    location: { origin: 'http://app.test' },
    open: jest.fn(() => ({ closed: true, opener: null })), // as under Google's COOP: looks closed while it is open
    addEventListener: (type, fn) => listeners[type]?.add(fn),
    removeEventListener: (type, fn) => listeners[type]?.delete(fn),
  };
  // the popup (lib/googleCallback.web.js) hands Google's answer back: storage + channel
  const popupAnswers = (message) => {
    const value = JSON.stringify({ ...message, at: Date.now() });
    localStorage.setItem(RESULT_KEY, value);
    for (const fn of [...listeners.storage]) fn({ key: RESULT_KEY, newValue: value });
    new FakeChannel(CHANNEL_NAME).postMessage(message);
  };
  const blur = () => { for (const fn of [...listeners.blur]) fn({ type: 'blur' }); }; // the page loses focus (the popup or the browser's prompt is in front)
  const pending = () => JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
  return { win, FakeChannel, popupAnswers, blur, pending, blurListeners: () => listeners.blur.size };
}

// ---- the message area: AppContext's toast / clearToast, without the timer -------------------------------------------
function fakeScreen() {
  const screen = { shown: null, history: [] };
  screen.toast = jest.fn((msg) => { screen.shown = msg; screen.history.push(msg); });
  screen.clearToast = jest.fn((msg) => { if (screen.shown === msg) screen.shown = null; }); // as AppContext: only if it is still the one showing
  return screen;
}

// ---- the real hook, rendered by a minimal React (hooks kept between renders by call order) --------------------------
function mountLogin({ screen, network, afterSocialLogin, apiPost }) {
  const slots = [];
  let i = 0;
  const slot = (make) => { if (!(i in slots)) slots[i] = make(); return slots[i++]; };
  const react = {
    useRef: (v) => slot(() => ({ current: v })),
    useState: (init) => slot(() => [typeof init === 'function' ? init() : init, () => {}]),
    useCallback: (fn) => fn,
    useEffect: (fn, deps) => {
      const s = slot(() => ({ deps: undefined }));
      if (!s.deps || deps.some((d, k) => d !== s.deps[k])) { s.deps = deps; fn(); }
    },
  };
  let mountHook; // the hook, called by the fake React below (not a component)
  jest.isolateModules(() => {
    jest.doMock('react', () => react);
    jest.doMock('expo/virtual/env', () => ({ env: process.env }));
    jest.doMock('react-native', () => ({ Platform: { OS: 'web' } }));
    jest.doMock('expo-router', () => ({ router: { push: jest.fn() } }));
    jest.doMock('../googleAuth', () => jest.requireActual('../googleAuth.web'), { virtual: true }); // the web build's file (no platform resolution in Jest)
    jest.doMock('../appleAuth', () => ({ signInWithApple: jest.fn() }));
    jest.doMock('../api', () => ({ apiPost }));
    jest.doMock('../session', () => ({ beginSignIn: () => 1 }));
    jest.doMock('../authFlow', () => ({ setAuthStep: jest.fn() }));
    jest.doMock('../../components/SocialMarks', () => ({ GoogleMark: 'G', AppleMark: 'A' }));
    jest.doMock('../../state/NetworkContext', () => ({ useNetwork: () => ({ isOffline: network.offline }) }));
    jest.doMock('../../state/AppContext', () => ({ useApp: () => ({ clearToast: screen.clearToast }) }));
    mountHook = require('../useSocialAuth').useSocialAuth;
  });
  const t = (key) => `t:${key}`;
  const render = () => { i = 0; return mountHook({ toast: screen.toast, afterSocialLogin, t }); };
  const first = render();
  return { tapGoogle: () => first[0].onPress(), rerender: render, t };
}

let browser;
let screen;
let network;
let login;
let afterSocialLogin;
let apiPost;
beforeEach(() => {
  jest.useFakeTimers();
  browser = fakeBrowser();
  global.window = browser.win;
  global.BroadcastChannel = browser.FakeChannel;
  process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID_WEB = 'test-client-id.apps.googleusercontent.com';
  screen = fakeScreen();
  network = { offline: false };
  afterSocialLogin = jest.fn(async () => {});
  apiPost = jest.fn(async () => ({ token: 'dummy-session', user: { id: 'u1' } }));
  login = mountLogin({ screen, network, afterSocialLogin, apiPost });
});
afterEach(() => {
  jest.useRealTimers();
  delete global.window;
  delete global.BroadcastChannel;
});

const answerWithToken = () => {
  const { state, nonce } = browser.pending();
  browser.popupAnswers({ state, idToken: tokenWith(nonce), error: null });
  return tokenWith(nonce);
};

describe('the blocked warning on the login screen', () => {
  test('1. the first popup is blocked: the warning appears', async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    expect(screen.shown).toBe(POPUP_BLOCKED_MESSAGE);
    expect(browser.pending()).not.toBe(null); // the attempt keeps waiting
  });

  test('2. the person taps again and the popup opens: the warning disappears at once (the screenshot bug)', async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    expect(screen.shown).toBe(POPUP_BLOCKED_MESSAGE);
    login.tapGoogle(); // allowed this time
    expect(browser.win.open).toHaveBeenCalledTimes(2);
    expect(screen.shown).toBe(null); // synchronously, in the same tap: never next to the open chooser
  });

  test('2b. the person opens the blocked popup from the browser\'s own prompt: the warning goes when the page loses focus to it', async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    expect(screen.shown).toBe(POPUP_BLOCKED_MESSAGE);
    browser.blur(); // the prompt / the popup it opened is now in front
    expect(screen.shown).toBe(null);
    const token = answerWithToken(); // and that popup still signs them in (same state and nonce)
    await flush();
    expect(apiPost).toHaveBeenCalledWith('/auth/google', { idToken: token });
  });

  test('3. the popup stays open (a minute on the chooser, focus moving back and forth): the warning stays hidden', async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    login.tapGoogle(); // opens
    for (let k = 0; k < 6; k += 1) { jest.advanceTimersByTime(10 * 1000); browser.blur(); await flush(); }
    expect(screen.shown).toBe(null);
    expect(screen.history.filter((m) => m === POPUP_BLOCKED_MESSAGE)).toHaveLength(1); // shown once, never again
  });

  test('a popup that opens on the first tap never shows the warning (popup.closed reading true changes nothing)', async () => {
    login.tapGoogle();
    jest.advanceTimersByTime(30 * 1000);
    browser.blur();
    await flush();
    expect(screen.history).toEqual([]);
    expect(browser.blurListeners()).toBe(0); // focus is watched only after a block
  });
});

describe('4. the popup finishes: the right result shows', () => {
  test('sign-in succeeds after a blocked first try: no warning, the token goes to the backend, the person is signed in', async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    login.tapGoogle();
    const token = answerWithToken();
    await flush();
    expect(apiPost).toHaveBeenCalledWith('/auth/google', { idToken: token });
    expect(afterSocialLogin).toHaveBeenCalledTimes(1);
    expect(screen.shown).toBe(null);
    expect(browser.pending()).toBe(null);
  });

  test('the answer arrives while the warning is still up (no blur seen): the warning is taken away when the attempt ends', async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    expect(screen.shown).toBe(POPUP_BLOCKED_MESSAGE);
    answerWithToken();
    await flush();
    expect(screen.shown).toBe(null);
    expect(afterSocialLogin).toHaveBeenCalledTimes(1);
  });

  test('the person presses Cancel at Google: a quiet end, no warning left', async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    browser.popupAnswers({ state: browser.pending().state, idToken: null, error: 'access_denied' });
    await flush();
    expect(screen.shown).toBe(null);
    expect(apiPost).not.toHaveBeenCalled();
  });

  test('Google returns an error: that error shows, not the warning', async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    browser.popupAnswers({ state: browser.pending().state, idToken: null, error: 'server_error' });
    await flush();
    expect(screen.shown).toBe('Google sign-in failed. Please try again.');
  });

  test('nothing comes back for 3 minutes: the attempt ends quietly and the warning is not left behind', async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    jest.advanceTimersByTime(WAIT_MAX_MS);
    await flush();
    expect(screen.shown).toBe(null);
  });

  test('a newer message is never removed: only the warning itself is taken away', async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    screen.toast('Some other message'); // e.g. from elsewhere on the screen
    login.tapGoogle(); // opens
    expect(screen.shown).toBe('Some other message');
  });
});

describe('5. an older attempt cannot bring a warning back, or take a new one away', () => {
  // The only way an attempt is left behind on this screen: the connection drops while it waits (the screen gives up on it; the
  // attempt itself ends quietly only after its 3 minutes).
  const leaveFirstAttemptBehind = async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    expect(screen.shown).toBe(POPUP_BLOCKED_MESSAGE);
    network.offline = true; login.rerender(); await flush(); // watch.abort(): the offline sentence replaces the warning
    expect(screen.shown).toBe(login.t('net_google_offline'));
    network.offline = false; login.rerender(); await flush();
  };

  test('a new attempt opens: the old attempt\'s focus watcher and its late end show nothing', async () => {
    await leaveFirstAttemptBehind();
    screen.shown = null; // the offline sentence has gone by
    login.tapGoogle(); // a new attempt, popup opens
    expect(browser.win.open).toHaveBeenCalledTimes(2);
    browser.blur();
    jest.advanceTimersByTime(WAIT_MAX_MS); // the old attempt ends now (and the new one too: nothing came back)
    await flush();
    expect(screen.history.filter((m) => m === POPUP_BLOCKED_MESSAGE)).toHaveLength(1); // only the first, real block
    expect(screen.shown).toBe(null);
  });

  test('the new attempt is genuinely blocked: the old attempt\'s focus watcher cannot hide the new warning', async () => {
    await leaveFirstAttemptBehind();
    jest.advanceTimersByTime(10 * 1000);
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle(); // new attempt, blocked too
    await flush();
    expect(screen.shown).toBe(POPUP_BLOCKED_MESSAGE);
    expect(screen.history.filter((m) => m === POPUP_BLOCKED_MESSAGE)).toHaveLength(2);
    expect(browser.blurListeners()).toBe(2); // one per waiting attempt
    // the old attempt's 3 minutes run out while the new one still waits: the new warning is not its to remove
    jest.advanceTimersByTime(WAIT_MAX_MS - 10 * 1000);
    await flush();
    expect(browser.blurListeners()).toBe(1); // the old attempt is over
    expect(screen.shown).toBe(POPUP_BLOCKED_MESSAGE);
    expect(browser.pending()).not.toBe(null); // the new attempt still waits with its own state and nonce
  });
});

describe('6. a genuine block still warns', () => {
  test('blocked, and blocked again on the second tap: the warning shows each time and stays up while nothing opened', async () => {
    browser.win.open.mockReturnValue(null);
    login.tapGoogle();
    await flush();
    expect(screen.shown).toBe(POPUP_BLOCKED_MESSAGE);
    jest.advanceTimersByTime(5000);
    expect(screen.shown).toBe(POPUP_BLOCKED_MESSAGE); // nothing here takes it away (the message area's own timer does, later)
    login.tapGoogle();
    expect(screen.toast).toHaveBeenCalledTimes(2);
    expect(screen.shown).toBe(POPUP_BLOCKED_MESSAGE);
  });

  test('blocked again after the warning was taken away: it comes back for the new refusal', async () => {
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle();
    await flush();
    browser.blur();
    expect(screen.shown).toBe(null);
    browser.win.open.mockReturnValueOnce(null);
    login.tapGoogle(); // the second tap is refused too
    expect(screen.shown).toBe(POPUP_BLOCKED_MESSAGE);
  });
});

describe('the wiring', () => {
  const fs = require('fs');
  const path = require('path');
  const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');

  test('the message area removes a message early only if it is still the one showing', () => {
    expect(read('state/AppContext.js')).toContain('setToastMsg((shown) => (shown === msg ? null : shown));');
  });

  test('the phones\' Google picker is untouched (no blocked warning there)', () => {
    expect(read('lib/googleAuth.native.js')).not.toMatch(/onBlocked|onUnblocked/);
  });
});
