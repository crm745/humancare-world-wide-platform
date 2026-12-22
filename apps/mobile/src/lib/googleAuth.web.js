import { useCallback, useRef } from 'react';
import {
  CHANNEL_NAME, PENDING_KEY, POPUP_BLOCKED_MESSAGE, RESULT_KEY, WAIT_MAX_MS, buildGoogleAuthUrl, outcomeOf, randomToken,
} from './googleWebFlow';

// Google sign-in for the WEB build: Google's account chooser in a popup. The phone apps use googleAuth.native.js (Android's / iOS's own account
// picker) instead, because Google blocks this browser-redirect method for Android OAuth clients.
//
// The popup flow is the app's own (see lib/googleWebFlow.js for why expo-auth-session's was replaced: Google's Cross-Origin-Opener-Policy
// cuts window.opener and makes popup.closed read true, so that library gave up while the popup was still open and the popup ran the whole app).
// How it works now:
//   1. signIn() writes what it is waiting for (a random state and nonce) to localStorage and opens Google in a popup. This happens straight
//      from the tap (a browser only allows a popup that starts from one).
//   2. Google sends the popup back to the app's own origin with the answer in the address. The popup (lib/googleCallback.web.js, loaded before
//      anything else) hands the answer to this window through localStorage + a BroadcastChannel, and closes itself.
//   3. This window checks the answer is for THIS sign-in (state, and the nonce inside the token) and resolves with the ID token, which the
//      backend then verifies.
const POPUP_NAME = 'hc-google-signin';
const POPUP_FEATURES = 'popup=yes,width=500,height=650';

export const isGoogleConfigured = Boolean(process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID_WEB);

// Same shape as googleAuth.native.js: `signIn()` resolves to Google's ID token, or null if the person never finished or pressed Cancel;
// it rejects with a readable Error when something is wrong. `reopen()` brings the popup back if the person lost it (a second tap).
//
// A blocked popup. The warning is given ONLY when window.open() returns null, the one sure sign that the browser refused to create the popup
// (popup.closed and window.opener are never read: Google's COOP makes them look closed / cut while the popup is open). With `onBlocked`
// (signIn({ onBlocked })), the attempt is NOT given up: the warning is passed to onBlocked and this sign-in keeps waiting with its own state and
// nonce, because the person can still open the blocked popup from the browser's own "pop-up blocked" prompt, or tap again (reopen) with
// pop-ups allowed, and that popup's answer must still be accepted. Without onBlocked it rejects with the warning, as before.
//
// The warning is withdrawn (`onUnblocked`, signIn({ onBlocked, onUnblocked })) as soon as it is out of date, so it is never on screen next to an
// open popup: when a popup opens (a new attempt, or a second tap), when this page loses focus after a block (the person has gone to the
// browser's own prompt, or the popup it opened is now in front), and when the attempt ends. Only the sign-in that is waiting now (the latest)
// can give or withdraw it: an older attempt that ends later says nothing.
export function useGoogleSignIn() {
  const current = useRef(null); // { url, onBlocked, onUnblocked } of the sign-in that is waiting

  const open = (url) => window.open(url, POPUP_NAME, POPUP_FEATURES);
  const blockedError = () => new Error(POPUP_BLOCKED_MESSAGE);
  const withdraw = (entry) => { if (entry && entry.onUnblocked) entry.onUnblocked(); };

  // Not async before window.open: the popup has to be opened inside the tap.
  const signIn = useCallback((options) => {
    const onBlocked = options && typeof options.onBlocked === 'function' ? options.onBlocked : null;
    const onUnblocked = onBlocked && typeof options.onUnblocked === 'function' ? options.onUnblocked : null;
    const clientId = process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID_WEB;
    const state = randomToken();
    const nonce = randomToken();
    const url = buildGoogleAuthUrl({ clientId, redirectUri: window.location.origin, state, nonce });
    const pending = { state, nonce, at: Date.now() };
    window.localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    window.localStorage.removeItem(RESULT_KEY);
    const entry = { url, onBlocked, onUnblocked };
    current.current = entry;
    const popup = open(url);
    if (popup) withdraw(entry); // the popup is open: any warning still on screen (an earlier attempt's) is out of date
    if (!popup && !onBlocked) {
      window.localStorage.removeItem(PENDING_KEY);
      current.current = null;
      return Promise.reject(blockedError());
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let channel = null;
      let timer = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('blur', onBlur);
        if (channel) channel.close();
        // the answer is used once and does not stay in storage; only this attempt's own (or an unreadable one): a newer attempt's answer stays for it
        try {
          const stored = JSON.parse(window.localStorage.getItem(RESULT_KEY) || 'null');
          if (!stored || stored.state === state) window.localStorage.removeItem(RESULT_KEY);
        } catch { window.localStorage.removeItem(RESULT_KEY); }
        // only this attempt's own note: another tab, or a newer attempt, may have written its own since
        try {
          if (JSON.parse(window.localStorage.getItem(PENDING_KEY) || 'null')?.state === state) window.localStorage.removeItem(PENDING_KEY);
        } catch { window.localStorage.removeItem(PENDING_KEY); }
        if (current.current === entry) { current.current = null; withdraw(entry); } // never forget (or touch the warning of) a newer attempt
        fn(value);
      };
      const onMessage = (message) => {
        const outcome = outcomeOf(message, pending);
        if (outcome.ignore) return;
        // a popup that could not match its answer by itself stays open until the window that was waiting says it has it
        channel?.postMessage({ accepted: state });
        if (outcome.error) finish(reject, outcome.error);
        else finish(resolve, outcome.idToken);
      };
      function onStorage(event) {
        if (event.key !== RESULT_KEY || !event.newValue) return;
        try { onMessage(JSON.parse(event.newValue)); } catch { /* not ours */ }
      }
      // After a block, this page losing focus means the person went to the browser's prompt or the popup it opened is in front: the warning goes.
      function onBlur() { if (current.current === entry) withdraw(entry); }
      window.addEventListener('storage', onStorage);
      try {
        channel = new BroadcastChannel(CHANNEL_NAME);
        channel.onmessage = (event) => onMessage(event.data);
      } catch { /* no BroadcastChannel: the storage event is enough */ }
      // The answer may already be there (it was written before this listener existed).
      try { const stored = window.localStorage.getItem(RESULT_KEY); if (stored) onMessage(JSON.parse(stored)); } catch { /* none */ }
      // Nobody can tell us the person closed the popup (Google cuts the link), so an attempt that is never finished ends on its own, quietly.
      timer = setTimeout(() => finish(resolve, null), WAIT_MAX_MS);
      // The browser refused the popup: say so, and keep waiting for this attempt (see above).
      if (!popup && !settled) {
        onBlocked(blockedError());
        window.addEventListener('blur', onBlur);
      }
    });
  }, []);

  // A second tap while a sign-in waits: the popup again, for the SAME attempt (same state and nonce). Warns only if the browser refuses it again.
  const reopen = useCallback(() => {
    const waiting = current.current;
    if (!waiting) return;
    if (open(waiting.url)) withdraw(waiting); // it opened: the earlier warning goes at once
    else if (waiting.onBlocked) waiting.onBlocked(blockedError());
  }, []);

  return { ready: true, signIn, reopen };
}
