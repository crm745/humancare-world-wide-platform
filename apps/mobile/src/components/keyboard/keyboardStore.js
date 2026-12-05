import { keyboardTopOf } from '../../lib/keyboardLayout';

// ONE place that listens to the keyboard for the whole app. Everything that needs to know whether it is open, how tall it is and WHERE ITS TOP
// IS (the scroll area, the bar that rides on it, the tab bar and the SOS button that hide) reads this, so there are never several listeners that
// could disagree. `events` is the library's KeyboardEvents, or (in a build without the native module) the stand-in over React Native's own.
//
// state: { open, height, top }  top = the keyboard's top edge in window coordinates (Infinity while it is closed)
//
// BOTH the "will" and the "did" events are heard. On Android the library sometimes corrects itself with the "did" event ALONE (a modal that closed with the
// keyboard up, a permission or share dialog): a store that only heard "will hide" went on believing the keyboard was open.
// isHidden(): the keyboard has FINISHED closing (true before it was ever opened). A bar that rides the keyboard is then put back in its own place.
export function createKeyboardStore(events, screenHeight = () => 0) {
  let state = { open: false, height: 0, top: Infinity };
  let hidden = true;
  const listeners = new Set();
  let attached = false;

  const set = (next, nextHidden = hidden) => {
    if (hidden === nextHidden && state.open === next.open && state.height === next.height && state.top === next.top) return;
    hidden = nextHidden;
    // the same object while nothing in it changed, so a reader of the state is not re-rendered for `hidden` alone
    if (!(state.open === next.open && state.height === next.height && state.top === next.top)) state = next;
    listeners.forEach((listener) => listener());
  };

  // Attached on first use, once.
  const attach = () => {
    if (attached) return;
    attached = true;
    const show = (e) => {
      const height = Math.round((e && e.height) || 0);
      set({ open: true, height, top: keyboardTopOf({ screenY: e && e.screenY, height, screenHeight: screenHeight() }) }, false);
    };
    events.addListener('keyboardWillShow', show);
    events.addListener('keyboardDidShow', show);
    events.addListener('keyboardWillHide', () => set({ open: false, height: 0, top: Infinity }));
    events.addListener('keyboardDidHide', () => set({ open: false, height: 0, top: Infinity }, true));
  };

  return {
    get() { attach(); return state; },
    isHidden() { attach(); return hidden; },
    subscribe(listener) { attach(); listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
