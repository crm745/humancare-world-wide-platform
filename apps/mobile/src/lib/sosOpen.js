// Whether an SOS dialog (components/sos/SosModal.js) is on screen right now. Both the floating SOS button and Home's red SOS bar mount
// their own dialog, so this counts the open ones instead of keeping one flag that a closed instance could reset. Used only so that another
// dialog (the Google Review sheet, components/review/GoogleReviewSheet.js) never opens on top of SOS. It changes nothing about SOS itself.
let openCount = 0;
const listeners = new Set();
const notify = () => listeners.forEach((fn) => { try { fn(openCount > 0); } catch { /* a listener never breaks SOS */ } });

export const isSosOpen = () => openCount > 0;

// Called when an SOS dialog shows; returns the function to call when it hides (safe to call twice).
export function holdSosOpen() {
  openCount += 1;
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openCount = Math.max(0, openCount - 1);
    notify();
  };
}

export function onSosOpenChange(fn) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
