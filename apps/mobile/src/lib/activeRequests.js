// The "Active Requests" section of Home and the card for an active request (shared with My Requests). Pure (no React, no native modules), so every rule is unit-tested.
//
// WHICH requests are active is decided in ONE place, isActiveRequest (lib/myRequestsView.js: submitted + in progress, the same rule as the Active filter of My Requests), so the count on Home
// is always the count of that filter. Nothing here invents progress: the steps are the request's own tracking steps (lib/trackingDetailsView.js buildTrackingDetails, the same ones the
// Tracking Details screen draws), and a card with no steps shows no bar and no step text.
import { isActiveRequest, cardView, serviceKeyOf, badgeFor } from './myRequestsView';
import { buildTrackingDetails } from './trackingDetailsView';
import { placeText } from './countryNames';
import { placeDisplay } from './cityNames';
import { isCommercialAirRequest } from './requestTracking';
import { baseServiceName, transferTypeKey } from './requestDetailsView';
import { relativeParts, relativeSpoken, relativeText } from './trackingBanner';

export const HOME_ACTIVE_MAX = 1; // Home shows at most this many cards: the most recently SUBMITTED active request ("Recent Active Request"). The Tracking tab lists them all.

// A request that needs something from the person (the review workflow asks for documents or changes) comes first; then the most recently updated.
const NEEDS_ACTION = new Set(['awaiting_documents', 'changes_requested']);
export const needsAction = (item) => !!item && !!item.raw && NEEDS_ACTION.has(item.raw.reviewStatus);
const stamp = (item) => {
  const ms = Date.parse((item && item.raw && item.raw.updatedAt) || (item && item.createdAt) || '');
  return Number.isFinite(ms) ? ms : 0;
};

// The active requests of a list of list items (lib/requestShape.js toListItem), in the order the cards show them. The list's own order is the tie-break (it comes newest first).
export function activeRequestsOf(items) {
  const active = (Array.isArray(items) ? items : []).filter(isActiveRequest).map((item, index) => ({ item, index }));
  active.sort((a, b) => (Number(needsAction(b.item)) - Number(needsAction(a.item))) || (stamp(b.item) - stamp(a.item)) || (a.index - b.index));
  return active.map((entry) => entry.item);
}

// When a request was SUBMITTED: the time the server saved it (createdAt; the request is created by the submission), else the review's submittedAt. null when neither is a real time.
// Never updatedAt: a status change or a document on an OLDER request must not move it in front of a newer one.
export function submittedAtOf(item) {
  const raw = (item && item.raw) || {};
  for (const value of [item && item.createdAt, raw.createdAt, raw.submittedAt]) {
    const ms = typeof value === 'string' || value instanceof Date ? new Date(value).getTime() : NaN;
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}
const idOf = (item) => {
  const n = Number(item && item.rawId);
  return Number.isFinite(n) ? n : null;
};
// a before b when a was submitted later. Missing times go last; equal (or missing) times fall back to the request id (the server numbers requests in the order they are saved),
// then to the list's own order (the server sends it newest first).
const newerFirst = (a, b) => {
  const ta = submittedAtOf(a.item);
  const tb = submittedAtOf(b.item);
  if (ta !== tb) return ta === null ? 1 : tb === null ? -1 : tb - ta;
  const ia = idOf(a.item);
  const ib = idOf(b.item);
  if (ia !== ib) return ia === null ? 1 : ib === null ? -1 : ib - ia;
  return a.index - b.index;
};

// The most recently submitted request that is still active (the same rule as everywhere: isActiveRequest), or null. When it is completed or cancelled it is no longer active, so the next most
// recently submitted active request is the answer.
export function recentActiveRequest(items) {
  const active = (Array.isArray(items) ? items : []).map((item, index) => ({ item, index })).filter((entry) => isActiveRequest(entry.item));
  if (!active.length) return null;
  return active.sort(newerFirst)[0].item;
}

// What Home shows under "Recent Active Request": nothing for 0 (the screen as before); otherwise ONE card, the most recently submitted active request. `active` is every active request in the
// Tracking tab's order and `count` how many there are; `recent` is the request on the card.
export function homeActiveSection(items) {
  const active = activeRequestsOf(items);
  const recent = recentActiveRequest(items);
  return { active, count: active.length, visible: !!recent, recent, shown: recent ? [recent] : [] };
}

const norm = (text) => String(text || '').trim().toLowerCase();

// The service name (shown once) and, where the request has one, its variant: Air Ambulance / Private Charter, Medical Escort / Commercial Airlines, Mortal Remains / its transfer type. A variant that
// is already part of the name is dropped.
export function nameAndVariant(item, t) {
  const key = serviceKeyOf(item);
  let name;
  let variant = '';
  if (key === 'privatecharter' || key === 'air') {
    name = t('svc_air');
    variant = key === 'privatecharter' ? t('tb_short_charter') : '';
  } else if (key === 'commercialair') {
    name = t('tb_chip_commercial');
    variant = t('tb_short_commercial');
  } else {
    name = baseServiceName(item, t);
    const transfer = transferTypeKey(item);
    variant = transfer ? t(transfer) : '';
  }
  if (variant && norm(name).includes(norm(variant))) variant = '';
  return { name, variant };
}

// The progress of THIS request's own workflow: { total, step, stage } for the step it is on, or null when it has no steps (then no bar and no step text are drawn).
export function progressOfRequest(item, t) {
  const details = item && item.raw ? buildTrackingDetails(item.raw, t) : null;
  const steps = details && Array.isArray(details.steps) ? details.steps : [];
  let at = steps.findIndex((s) => s.state === 'current');
  // Commercial with an accepted quotation and nothing under way yet: no step is "current", and the card shows how far it got.
  if (at < 0 && item && isCommercialAirRequest(item.raw) && details.steps[details.index].state === 'done') at = details.index;
  if (!steps.length || at < 0) return null;
  return { total: steps.length, step: at + 1, stage: steps[at].title };
}

// Everything one card draws. `item` is a list item with its `raw` request; `t` is the app's translate function.
export function activeCardView(item, t) {
  const base = cardView(item, t); // the status text, the route (cities only, none for services without one)
  const { name, variant } = nameAndVariant(item, t);
  const progress = progressOfRequest(item, t);
  const stage = progress && norm(progress.stage) !== norm(base.statusLabel) ? progress.stage : ''; // the stage is not repeated when it is the status
  const badge = badgeFor(item.status); // the same mapping as every card of My Requests
  const route = base.route && base.route.from && base.route.to ? { from: placeText(base.route.from), to: placeText(base.route.to) } : null; // a country in the person's language; cities as stored
  const reference = item.id;
  const stepPhrase = progress ? t('mr_a11y_step', { n: progress.step, total: progress.total }) : '';
  const routePhrase = route ? t('mr_a11y_route', { from: route.from, to: route.to }) : '';
  return {
    key: base.key, id: item.rawId, name, variant, reference, statusLabel: base.statusLabel, badge,
    route,
    progress, stage,
    label: [name, variant, reference, base.statusLabel, stepPhrase, stage, routePhrase].filter(Boolean).join(', '),
  };
}

// The Tracking tab's card (components/tracking/TrackingRequestCard.js): shorter than the Home card, no status pill, focused on the current stage. `nowMs` is the clock (the screen moves it on once a minute).
//   stage     the current stage name, or the status label when the stage is not available
//   stepText  "Step 1 of 5", '' when the steps are missing
//   updated   "2 min ago" ('' when the request has no last-updated time: the one the tracking details banner uses)
export function trackingCardView(item, t, nowMs = Date.now()) {
  const base = activeCardView(item, t);
  const details = item && item.raw ? buildTrackingDetails(item.raw, t) : null;
  const parts = relativeParts(details && details.updatedAt, nowMs);
  const progress = base.progress;
  const stage = (progress && progress.stage) || base.statusLabel;
  const stepText = progress ? t('mr_step_of', { n: progress.step, total: progress.total }) : '';
  const updated = relativeText(parts, t);
  const updatedSpoken = relativeSpoken(parts, t);
  const subline = [stepText, updated ? t('rd_updated', { when: updated }) : ''].filter(Boolean).join(' · ');
  const label = [
    base.name, base.variant, base.reference, stage,
    progress ? t('mr_a11y_step', { n: progress.step, total: progress.total }) : '',
    updatedSpoken ? t('rd_updated', { when: updatedSpoken }) : '',
  ].filter(Boolean).join(', ');
  return { id: base.id, key: base.key, name: base.name, variant: base.variant, reference: base.reference, route: base.route, progress, stage, stepText, updated, subline, label };
}

// The Tracking tab's search: a request matches when the trimmed, lower-cased text is part of its reference, its displayed service name, its raw service type, its variant, its origin city or its
// destination city (any of them may be missing). An empty search matches everything. Local only: it filters the list that is already loaded.
export function matchesTrackingQuery(item, query, t) {
  const q = String(query == null ? '' : query).trim().toLowerCase();
  if (!q) return true;
  if (!item) return false;
  const { name, variant } = nameAndVariant(item, t);
  const route = cardView(item, t).route || {};
  const fields = [item.id, name, item.serviceType, variant, item.origin, item.destination, route.from, route.to, placeText(route.from), placeText(route.to), placeDisplay(item.origin), placeDisplay(item.destination)];
  return fields.some((f) => typeof f === 'string' && f.toLowerCase().includes(q));
}
