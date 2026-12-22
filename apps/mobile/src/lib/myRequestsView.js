// What one card on My Requests shows, worked out from the fields the list API already returns. Pure (no React, no
// native modules), so it can be unit-tested.
//
// The step comes from the request's status the same way the Tracking screen does it (trackingPosition in
// requestTracking.js), and the stage names are the Tracking screen's own (TRACKING_STEPS), so the list and Tracking
// always agree. The list has no stage events, so a cancelled request has no step here.
import SERVICES from '../data/services.json';
import { SERVICE_TILES } from '../data/mock';
import { isMortalRequest, serviceKeyFromTitle, storedServiceName } from './requestShape';
import { TRACKING_STEPS, cityName, isCommercialAirRequest, isGroundRequest, isMvtRequest, isHmrRequest, stepsFor, trackingPosition } from './requestTracking';
import { placeDisplay } from './cityNames';
import { ACTUAL_STAGE_KEYS, TRACKING_FLOW_FIVE_STAGE } from './tracking/privateCharterTracking';
import { isNewTeleRequest } from './teleConsultation';
import { corporateText } from './corporateMedical';
import { COLORS } from '../theme/colors';

export const STEP_COUNT = TRACKING_STEPS.length; // 5

// "Active" = submitted + in progress (the list item's status). The ONE definition: the Active filter of My Requests and the Active Requests section of Home both use it, so their counts always agree.
export const ACTIVE_STATUSES = Object.freeze(['submitted', 'progress']);
export const isActiveRequest = (item) => !!item && ACTIVE_STATUSES.includes(item.status);

// The service whose icon and name the request shows: its own service key first (the base before any "_stretcher" /
// "_domestic" suffix), then the title it was saved with (as before), then the generic Air Ambulance.
export function serviceKeyOf(request) {
  const base = String((request && request.serviceKey) || '').split('_')[0];
  if (Object.prototype.hasOwnProperty.call(SERVICES, base)) return base;
  return serviceKeyFromTitle(request && request.serviceType);
}

// The i18n key of that service's name, the same one Home uses (null when there is none).
export function serviceTitleKey(key) {
  if (key === 'air') return 'svc_air';
  const tile = SERVICE_TILES.find((s) => s.key === key);
  return tile ? tile.title : null;
}

// The status pill colours, ONE mapping for Home's Active Requests card and every card of My Requests (keyed by the list item's status): submitted soft blue, in progress amber, completed green,
// cancelled neutral grey. Any other status is grey too.
export const STATUS_BADGE = Object.freeze({
  submitted: Object.freeze({ bg: COLORS.primarySoft, fg: COLORS.primary }),
  progress: Object.freeze({ bg: '#FDF0DA', fg: '#8F4C08' }),
  completed: Object.freeze({ bg: '#E0F5F4', fg: '#0B6564' }),
  cancelled: Object.freeze({ bg: '#EEF1F6', fg: '#5B6B84' }),
});
export const BADGE_OTHER = Object.freeze({ bg: '#EEF1F6', fg: '#5B6B84' });
export const badgeFor = (status) => STATUS_BADGE[status] || BADGE_OTHER;
export const SEGMENT_DONE = COLORS.primary;
export const SEGMENT_COMPLETED = '#0B6564';
export const SEGMENT_TODO = '#E4E9F2';

// "Mumbai" from "Mumbai, Maharashtra, India"; '' for nothing.
export const shortPlace = (place) => cityName(place);

// Where the request stands, as the card draws it.
//   { kind: 'step', step, filled, color, stageKey }   submitted / in progress: "Step n of 5 · <stage>"
//   { kind: 'completed', filled: 5, color }           "Completed"
//   { kind: 'cancelled', filled: 0 }                  "Cancelled", all segments grey
// `tracking` ({ trackingFlow, trackingStage } of the list item) switches a Private Charter request in the five-stage journey to its own five
// stage names (Request Received ... Completed); every other request keeps the generic step names above.
// A Commercial Airlines item has its own steps (lib/requestTracking.js) and says how many with `total`; no other result carries it (STEP_COUNT applies).
export function progressOf(rawStatus, tracking = null) {
  const steps = stepsFor(tracking);
  const count = isCommercialAirRequest(tracking) || isGroundRequest(tracking) || isMvtRequest(tracking) || isHmrRequest(tracking) ? { total: steps.length } : {};
  if (rawStatus === 'cancelled') return { kind: 'cancelled', filled: 0, color: SEGMENT_TODO, ...count };
  const stage = tracking && tracking.trackingFlow === TRACKING_FLOW_FIVE_STAGE ? ACTUAL_STAGE_KEYS.indexOf(tracking.trackingStage) : -1;
  if (tracking && tracking.trackingFlow === TRACKING_FLOW_FIVE_STAGE) {
    // The stage the backend reports; an unknown or missing one reads as the first stage, never as another request's wording.
    const index = stage >= 0 ? stage : 0;
    if (index === ACTUAL_STAGE_KEYS.length - 1 || rawStatus === 'completed') return { kind: 'completed', filled: STEP_COUNT, color: SEGMENT_COMPLETED };
    return { kind: 'step', step: index + 1, filled: index + 1, color: SEGMENT_DONE, stageKey: `acs_${ACTUAL_STAGE_KEYS[index]}` };
  }
  if (rawStatus === 'completed') return { kind: 'completed', filled: steps.length, color: SEGMENT_COMPLETED, ...count };
  const { index } = trackingPosition({
    status: rawStatus,
    serviceKey: tracking?.serviceKey,
    quotationAccepted: tracking?.quotationAccepted,
    reviewStatus: tracking?.reviewStatus,
    hmrTracking: tracking?.hmrTracking,
    homecareTracking: tracking?.homecareTracking,
    mvtTracking: tracking?.mvtTracking,
    case: tracking?.raw?.case || tracking?.case,
  });
  return { kind: 'step', step: index + 1, filled: index + 1, color: SEGMENT_DONE, stageKey: steps[index].title, ...count };
}

// Everything a card needs. `item` is a list item from toListItem (lib/requestShape.js); `t` is the app's translate function.
export function cardView(item, t) {
  const key = serviceKeyOf(item);
  const titleKey = serviceTitleKey(key);
  const name = titleKey ? t(titleKey) : storedServiceName(item.serviceType);
  const statusKey = `status_${item.status}`;
  const statusLabel = t(statusKey) === statusKey ? String(item.status || '') : t(statusKey);
  const { bg: badgeBg, fg: badgeFg } = badgeFor(item.status);
  const progress = progressOf(item.rawStatus || item.status, item);
  // A new-format Teleconsultation has an address and no destination: no route is drawn on its card.
  // A new-format Home Healthcare request has a home address, not a trip: no route either (item.homeFormat is set by toListItem).
  // A new-format Corporate Medical Solutions request has an Office Address in its origin, not a trip: no route either (item.corporateCompany is set by toListItem for it).
  const tele = isNewTeleRequest(item) || item.homeFormat === true || typeof item.corporateCompany === 'string';
  const raw = item.raw || {};
  const from = tele ? '' : placeDisplay(shortPlace(item.origin), { countryCode: raw.originCountryCode });
  const to = tele ? '' : placeDisplay(shortPlace(item.destination), { countryCode: raw.destinationCountryCode });
  const fullFrom = tele ? '' : placeDisplay(String(item.origin || '').trim(), { countryCode: raw.originCountryCode });
  const fullTo = tele ? '' : placeDisplay(String(item.destination || '').trim(), { countryCode: raw.destinationCountryCode });
  const sub = [item.id, item.display].filter(Boolean).join(' · ');
  // Mortal Remains: the card shows the service name, the Deceased Person's Name and the request number (in `sub`). No other service has this line.
  const personName = isMortalRequest(item) ? String(item.patientName || '').trim() : '';
  // A new-format Corporate Medical Solutions request: the card names the company (item.corporateCompany is set by toListItem); it has no route.
  const company = typeof item.corporateCompany === 'string' && item.corporateCompany.trim() !== '' ? { label: corporateText(t, 'corp_company'), name: item.corporateCompany.trim() } : null;
  const person = personName ? { label: t('lbl_deceased_name'), name: personName } : company;

  // For a screen reader: everything, with the full place names.
  const total = progress.total || STEP_COUNT;
  const stepPhrase = progress.kind === 'cancelled' ? '' : t('mr_a11y_step', { n: progress.kind === 'completed' ? total : progress.step, total });
  let route = '';
  if (fullFrom && fullTo) route = t('mr_a11y_route', { from: fullFrom, to: fullTo });
  else route = fullFrom || fullTo;
  const label = [name, person ? `${person.label}: ${person.name}` : '', item.id, statusLabel, stepPhrase, route].filter(Boolean).join(', ');

  return {
    key, name, sub, person, statusLabel, badge: { bg: badgeBg, fg: badgeFg },
    route: from || to ? { from, to } : null,
    progress, label,
  };
}

// The counts on the chips, from the whole loaded list (not from the search or the filter).
export function statusCounts(items) {
  const counts = { all: items.length, active: 0, submitted: 0, progress: 0, completed: 0, cancelled: 0 };
  for (const item of items) {
    if (Object.prototype.hasOwnProperty.call(counts, item.status) && item.status !== 'all' && item.status !== 'active') counts[item.status] += 1;
    if (isActiveRequest(item)) counts.active += 1;
  }
  return counts;
}
