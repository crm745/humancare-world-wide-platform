// A count of the times this person's request list changed on the phone (a request was just submitted). The tab screens remember the count they last loaded at
// (lib/useTabRefresh.js useRefreshOnFocus): when it has moved on, they load again as soon as they come back into front, however recently they last loaded, so
// Home's "Recent Active Request" and the Tracking tab show a new request at once. A screen can also listen (Home shows its card's skeleton from the moment of the
// submission until that load is done, so the previous request is never shown as the "recent" one). Nothing is stored: it only lives while the app runs.
let count = 0;
const listeners = new Set();
export const requestsChangeCount = () => count;
export function markRequestsChanged() {
  count += 1;
  listeners.forEach((fn) => fn(count));
}
// Calls `fn` on every change; returns the function that stops it.
export function onRequestsChanged(fn) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
