import { CHANNEL_NAME, PENDING_KEY, RESULT_KEY, isOurCallback, parseCallbackHash } from './googleWebFlow';

// The WEB popup, back from Google. This module is the FIRST thing the app loads (app/_layout.js imports it before everything else), so it
// runs before any screen and before any redirect: if this window was opened for a Google sign-in and Google has just sent it back, it hands the
// answer to the window that is waiting (same-origin storage + BroadcastChannel, which work even when Google's Cross-Origin-Opener-Policy has cut
// window.opener), takes the answer out of the address, and tries to close itself. The app is NOT started in this window: _layout shows a
// "Signing you in" note instead, so the popup never walks through the splash and Getting Started.
//
// That holds for EVERY window that carries Google's answer in its address, also one whose answer does not match what storage says is waiting (the attempt ran
// out of time, or another tab or a newer tap replaced it): the app only ever uses Google in a popup, so such a window is never a place to start the app.
// Its answer is offered on the BroadcastChannel only (never written to storage); the window that waits for that state still checks the state and the
// nonce itself (googleWebFlow outcomeOf) and answers that it has it, which closes this window. If nobody waits for it, the window stays with a note.
function read() {
  if (typeof window === 'undefined') return null;
  try {
    const callback = parseCallbackHash(window.location.hash);
    if (!callback) return null;
    let matched = false;
    try {
      const pending = JSON.parse(window.localStorage.getItem(PENDING_KEY) || 'null');
      matched = isOurCallback(callback, pending, Date.now());
    } catch { /* storage unreadable: not matched */ }
    return { ...callback, matched };
  } catch {
    return null;
  }
}

export const googleCallback = read();

function hand(callback) {
  const message = { state: callback.state, idToken: callback.idToken, error: callback.error };
  try { window.history.replaceState(null, '', window.location.pathname + window.location.search); } catch { /* the address keeps its fragment: harmless */ }
  if (callback.matched) {
    try { window.localStorage.setItem(RESULT_KEY, JSON.stringify({ ...message, at: Date.now() })); } catch { /* storage blocked: the channel below may still reach it */ }
  }
  try {
    const channel = new BroadcastChannel(CHANNEL_NAME);
    if (callback.matched) {
      channel.postMessage(message);
      channel.close();
    } else {
      channel.onmessage = (event) => {
        if (event.data?.accepted !== callback.state) return;
        channel.close();
        window.close();
      };
      channel.postMessage(message);
    }
  } catch { /* no BroadcastChannel: the storage event reaches the other window */ }
  if (!callback.matched) return; // closed only by the answer above; otherwise its note can be read
  try { window.close(); } catch { /* a window the browser will not let us close stays, saying that it can be closed */ }
}

if (googleCallback) hand(googleCallback);
