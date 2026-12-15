// The Google Review invitation for a COMPLETED request: "Write a Google Review" or "Maybe Later". It replaces the in-app star rating and
// comment (removed). Pure rules and a small store here; the card is components/review/GoogleReviewInvite.js, the device wiring
// lib/googleReviewDevice.js.
//
// WHICH LINK. One approved Google Review page per service group and country (REVIEW_URLS, exactly as supplied; never built or guessed).
// A service or a country without an approved link gives null, and then no invitation is shown at all.
//   Air Ambulance group   Private Charter, Commercial Airlines (Stretcher, Wheelchair, and the key without a mode), the older "air" key,
//                         and Teleconsultation (online and house call, the "Doctor on Call" visit): the Air Ambulance link of the country
//   Mortal Remains        mortal, mortal_domestic, mortal_international
//   Medical Value Travel  medvalue
//   Home Care             homecare
//   Ground Ambulance      ground
// Not mapped (no invitation): Hospitalisation Assistance (hospital), Marine Medical Safety (marine), Corporate Medical Solutions
// (corporate), and Train Ambulance, which is not a service of the app.
//
// WHICH COUNTRY. The request's own `country` (ServiceRequest.country): the patient's country, the backend's term for it (its legacy
// normalisation turns it into an ISO code and says "the patient's country is not their phone's country"). The forms send either the
// ISO code (Private Charter, Marine, Medical Value Travel) or the exact English name from the app's own country list (the other forms);
// both are read here, nothing else: no nationality, no phone country, no partial or fuzzy match. The Air Ambulance "Dubai" page is the
// United Arab Emirates (AE) entry.
//
// WHEN. Only for a request whose own status is exactly 'completed' (never a cancelled one). The first time the patient opens Tracking Details
// or Request Details of that request, the bottom sheet opens by itself (components/review/GoogleReviewSheet.js), once:
//   closed any way (Maybe Later, X, a swipe down, the dimmed area, Android Back)  -> 'dismissed': the sheet never opens by itself again, and the
//                                                                                    "Share your experience" card shows at the very end of BOTH screens
//   "Write a Google Review" opened the page (from the sheet or the card)           -> 'opened': no sheet and no card on either screen, ever
// Opening Google proves nothing was written, so nothing ever says a review was posted. The record is kept per signed-in account
// (hc_review_invite:<userId>:<requestId>) and is NOT removed on sign-out, so signing in again never brings the sheet back. Without a known
// account nothing is stored: no automatic sheet (it could not be remembered), only the card, hidden for this session once opened.
import { COUNTRIES } from '../data/countryList';

export const REVIEW_URLS = Object.freeze({
  air_ambulance: Object.freeze({
    IN: 'https://g.page/r/Cb8Q8lCQUkM9EBM/review',
    AE: 'https://g.page/r/CaTWWtZUlM4JEBM/review', // the Dubai page
    OM: 'https://g.page/r/CVVnkvB9IViPEBM/review',
    GB: 'https://g.page/r/CSnx5JbUySBvEBM/review',
    BD: 'https://g.page/r/CZfpTD065BpjEBM/review',
  }),
  mortal: Object.freeze({
    IN: 'https://g.page/r/CTPVJQ15-4uwEBM/review',
    AE: 'https://g.page/r/CfROuN00kvuBEBM/review',
  }),
  medvalue: Object.freeze({
    IN: 'https://g.page/r/CaAC2wheY-FvEAE/review',
  }),
  homecare: Object.freeze({
    IN: 'https://g.page/r/Cb8Q8lCQUkM9EBM/review',
  }),
  ground: Object.freeze({
    IN: 'https://g.page/r/Cb8Q8lCQUkM9EBM/review',
    AE: 'https://g.page/r/CfROuN00kvuBEBM/review',
  }),
});

export const SERVICE_GROUP = Object.freeze({
  privatecharter: 'air_ambulance',
  commercialair: 'air_ambulance',
  commercialair_stretcher: 'air_ambulance',
  commercialair_wheelchair: 'air_ambulance',
  air: 'air_ambulance',
  tele: 'air_ambulance', // Teleconsultation and Doctor on Call (the house-call visit): the Air Ambulance link
  mortal: 'mortal',
  mortal_domestic: 'mortal',
  mortal_international: 'mortal',
  medvalue: 'medvalue',
  homecare: 'homecare',
  ground: 'ground',
});

const own = (object, key) => (typeof key === 'string' && Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined);

const CODES = new Set(COUNTRIES.map((c) => c.code));
const CODE_BY_NAME = new Map(COUNTRIES.map((c) => [c.name.toLowerCase(), c.code]));

// The ISO code of a saved country: an ISO code as it is, or the exact English name of the app's country list. Anything else is null.
export function countryIsoOf(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^[A-Za-z]{2}$/.test(text) && CODES.has(text.toUpperCase())) return text.toUpperCase();
  return CODE_BY_NAME.get(text.toLowerCase()) || null;
}

// The approved Google Review page for a service and a country, or null.
export function reviewUrlFor(serviceKey, country) {
  const group = own(SERVICE_GROUP, serviceKey);
  const iso = countryIsoOf(country);
  if (!group || !iso) return null;
  return own(REVIEW_URLS[group], iso) || null;
}

// The request's own status: a My Requests item keeps the backend value in rawStatus, a request has it in status.
const statusOf = (request) => {
  if (!request || typeof request !== 'object') return undefined;
  return Object.prototype.hasOwnProperty.call(request, 'rawStatus') ? request.rawStatus : request.status;
};
export const isCompletedRequest = (request) => statusOf(request) === 'completed';

// The page to invite to for this request, or null (not completed, or no approved page).
export function reviewUrlForRequest(request) {
  if (!isCompletedRequest(request)) return null;
  const r = request.raw && typeof request.raw === 'object' ? request.raw : request; // a My Requests item carries the API request in raw
  return reviewUrlFor(r.serviceKey, r.country);
}

// ---- the invitation record ------------------------------------------------------------------------------------------------

export const INVITE_PREFIX = 'hc_review_invite:';
export const INVITE_STATUSES = Object.freeze(['dismissed', 'opened']);
const validId = (value) => (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.trim() !== '');
export const inviteKey = (userId, requestId) => (validId(userId) && validId(requestId) ? `${INVITE_PREFIX}${String(userId).trim()}:${String(requestId).trim()}` : null);

export function parseInvite(text) {
  if (!text) return null;
  try {
    const r = JSON.parse(text);
    return r && INVITE_STATUSES.includes(r.status) ? { status: r.status, at: typeof r.at === 'string' ? r.at : null } : null;
  } catch {
    return null;
  }
}

// What the request's screens show:
//   'none'     nothing: not completed, no approved page, or the page was already opened
//   'loading'  the saved answer is not known yet: nothing is drawn, so nothing flashes
//   'sheet'    the bottom sheet opens by itself (a known account that has not answered for this request yet); no card behind it
//   'card'     the "Share your experience" card at the end of the screen: dismissed before, or no known account (nothing can be remembered)
export function inviteMode({ url, loaded, userId, record }) {
  if (!url) return 'none';
  if (!loaded) return 'loading';
  if (record && record.status === 'opened') return 'none';
  if (record && record.status === 'dismissed') return 'card';
  return validId(userId) ? 'sheet' : 'card';
}

// Reads and writes the invitation record of the signed-in account. `getUserId` resolves the account id (null when there is none).
// Every screen showing the same request listens (subscribe), so an answer given on Tracking Details is at once true on Request Details too.
export function createInviteStore({ storage, getUserId, now = () => new Date() }) {
  const userIdOrNull = async () => {
    try { const id = await getUserId(); return validId(id) ? String(id) : null; } catch { return null; }
  };
  const listeners = new Set();
  const notify = (requestId, record) => listeners.forEach((fn) => { try { fn(String(requestId), record); } catch { /* a listener never breaks saving */ } });
  const session = new Map(); // answers kept only until the app closes: without a known account, or when the phone refused to save
  const claimed = new Set(); // requests whose sheet was already opened by itself in this app session
  const requestKey = (requestId) => (validId(requestId) ? String(requestId).trim() : null);
  return {
    // { userId, record } for this request; never throws.
    async read(requestId) {
      const userId = await userIdOrNull();
      const id = requestKey(requestId);
      const kept = id ? session.get(id) || null : null;
      const key = inviteKey(userId, requestId);
      if (!key) return { userId, record: kept };
      try { return { userId, record: parseInvite(await storage.getItem(key)) || kept }; } catch { return { userId, record: kept }; }
    },
    // Saves 'dismissed' or 'opened' with the time. Without a known account it is kept for this app session only (never a shared, global answer
    // on the phone). Resolves the record (null for a bad status or request); never throws. Every listening screen is told.
    async remember(requestId, status) {
      const id = requestKey(requestId);
      if (!INVITE_STATUSES.includes(status) || !id) return null;
      const record = { status, at: now().toISOString() };
      session.set(id, record);
      const key = inviteKey(await userIdOrNull(), requestId);
      if (key) { try { await storage.setItem(key, JSON.stringify(record)); } catch { /* kept for this session at least */ } }
      notify(id, record);
      return record;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    // True the first time only (per request, per app session): the sheet opens by itself at most once, even if both screens ask.
    claimSheet(requestId) {
      const id = requestKey(requestId);
      if (!id || claimed.has(id)) return false;
      claimed.add(id);
      return true;
    },
  };
}

// "Write a Google Review": opens the page with the app's link opener (which shows the usual "couldn't open" message itself) and, only
// when it opened, remembers 'opened'. Resolves whether it opened.
export async function openReview({ url, requestId, open, store }) {
  const opened = await open(url);
  if (opened === true && store) await store.remember(requestId, 'opened');
  return opened === true;
}
