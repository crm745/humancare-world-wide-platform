// What the Tracking Details ticket banner (components/tracking/TrackingTicketBanner.js) shows, as plain functions (no React, no native modules), so every rule can be
// unit-tested. It reuses the rules of lib/trackingBanner.js (the cities, the title, the relative time) and adds only what the new design needs: the first row,
// the widths of the route row, large text, the colour of the status dot and the one spoken summary. It changes no status, no step and no data: it reads `d`, what
// lib/trackingDetailsView.js buildTrackingDetails returns.
import { badgeFor } from './myRequestsView';
import { toUiStatus } from './requestShape';
import { bannerTexts, displayCity, relativeParts, relativeSpoken, relativeText } from './trackingBanner';

// ---- the first row -------------------------------------------------------------------------------------------------------------

// The request number sits after the chip; when the row does not fit it goes under the chip (it is never cut), with no divider in front of it. Decided from the
// measured widths of the row, the chip and the number alone (the divider and its gaps take 21), so hiding the divider never changes the answer.
export const TOP_ROW_DIVIDER = 1 + 10 + 10;
export function ticketTopRowWrapped({ row, chip, reference }) {
  if (!(row > 0) || !(chip > 0) || !(reference > 0)) return false;
  return chip + TOP_ROW_DIVIDER + reference > row + 0.5;
}

// Large text: the request number is always one line, 18 high at normal size, so its measured height says how much the phone enlarges text. From 130% the
// route and the two bottom columns are stacked. 0 (not measured yet) is normal size.
export const REFERENCE_LINE = 18;
export const LARGE_TEXT_SCALE = 1.3;
export const textScale = (referenceHeight) => (referenceHeight > 0 ? referenceHeight / REFERENCE_LINE : 1);
export const isLargeText = (referenceHeight) => textScale(referenceHeight) >= LARGE_TEXT_SCALE - 0.001;

// ---- the cities -----------------------------------------------------------------------------------------------------------------

// A city is never broken inside a word: Arabic letters join, so a word split in two changes the shapes of its letters (and a split word reads badly in any language).
// The banner measures each city at its normal size, on one line (`full`) and its longest word (`word`), and lays the route out from those widths:
//   1. both cities fit beside the line (48 at least) on one line each: as they are;
//   2. otherwise the row is shared by need, the longer city taking more of it; each still gets at least its longest word, and wraps between words only;
//   3. if the longest words do not fit side by side even then, the cities shrink, to 85% of their size at the least;
//   4. if that is still not enough, the route is stacked (FROM city, the line, TO city), each city with the whole row; a word wider than the row shrinks until it
//      fits (with very large text one long word may need less than 85%: shrinking is the only way to keep it whole).
// With large text (130% and up) the route is always stacked.
export const ROUTE_LINE_MIN = 48;
export const ROUTE_GAP = 8;
export const CITY_MIN_SCALE = 0.85;
const SLACK = 2; // a pixel or two of room, so rounding never pushes a word onto a line of its own

// The words of a city, split at spaces only.
export const cityWords = (city) => String(city || '').trim().split(/\s+/).filter(Boolean);

//   row         the width of the route row
//   from, to    { full, word }: the one-line width and the longest word's width, at the normal size (0 when not measured yet)
//   large       large text
// Returns { ready, stacked, from: { maxWidth, scale }, to: { maxWidth, scale } }; maxWidth null means "the whole row" (stacked) or "not measured yet".
export function routeLayout({ row, from, to, large = false }) {
  const measured = row > 0 && from && to && from.full > 0 && to.full > 0 && from.word > 0 && to.word > 0;
  const loose = { maxWidth: null, scale: 1 };
  if (!measured) return { ready: false, stacked: !!large, from: loose, to: loose };
  const stackedCity = (c) => ({ maxWidth: null, scale: Math.min(1, (row - SLACK) / c.word) });
  if (large) return { ready: true, stacked: true, from: stackedCity(from), to: stackedCity(to) };
  const room = row - ROUTE_LINE_MIN - ROUTE_GAP * 2 - SLACK;
  // 1. one line each
  if (from.full + to.full <= room) return { ready: true, stacked: false, from: { maxWidth: Math.ceil(from.full) + 1, scale: 1 }, to: { maxWidth: Math.ceil(to.full) + 1, scale: 1 } };
  // 2. share the row by need: each gets its longest word at least, the rest in proportion to how long it is
  const share = (scale) => {
    const minA = from.word * scale;
    const minB = to.word * scale;
    const fullA = from.full * scale;
    const fullB = to.full * scale;
    let a = Math.max(minA, Math.min(fullA, room * (fullA / (fullA + fullB))));
    let b = room - a;
    if (b < minB) { b = minB; a = room - b; }
    if (b > fullB) { b = fullB; a = Math.min(fullA, room - b); }
    return { from: { maxWidth: Math.floor(a), scale }, to: { maxWidth: Math.floor(b), scale } };
  };
  if (from.word + to.word <= room) return { ready: true, stacked: false, ...share(1) };
  // 3. shrink, to 85% at the least
  const scale = room / (from.word + to.word);
  if (scale >= CITY_MIN_SCALE) return { ready: true, stacked: false, ...share(Math.floor(scale * 1000) / 1000) };
  // 4. stack
  return { ready: true, stacked: true, from: stackedCity(from), to: stackedCity(to) };
}

// ---- the status dot ------------------------------------------------------------------------------------------------------------

// Submitted, In Progress and Completed have their own dot on the blue card. Any other status (Cancelled, or one the app does not know) uses the colour the
// app already gives it: the light tone of its status pill (lib/myRequestsView.js badgeFor), which shows on the dark blue.
export const STATUS_DOT = Object.freeze({ submitted: '#C9CEF0', progress: '#F2A93B', completed: '#34D399' });
export function statusDotColor(status) {
  const ui = toUiStatus(status);
  return STATUS_DOT[ui] || badgeFor(ui).bg;
}

// ---- the whole banner --------------------------------------------------------------------------------------------------------------

// Everything the banner shows, from `d`:
//   route          true: FROM city / dashed line / TO city. false: LOCATION (or the service's title when there is no location) across the full width.
//   from, to       the cities as shown ('' without a route); they wrap, never cut
//   location       the patient's place for a service without a route ('' when unknown)
//   title          without a route and without a location: the title the banner used before (the service's name)
//   showChipLabel  the chip names the service unless the title already does (the service is named once)
//   status         { label, dot }
//   updated        "38 min ago" ('—' when unknown)
//   label          the one spoken summary: "Ground Ambulance, REQ-1001, from Mumbai to Delhi, status In Progress, updated 38 minutes ago"
//   locale         picks the plural form of the relative time (the app's language by default)
export function ticketBannerView(d, { t, rtl = false, nowMs = Date.now(), locale } = {}) {
  const route = !!(d.hasRoute && d.from && d.to);
  const from = route ? displayCity(d.from) : '';
  const to = route ? displayCity(d.to) : '';
  const location = route ? '' : String(d.area || '').trim();
  const texts = bannerTexts({ ...d, from, to, area: '' }, rtl);
  // With a route or a location the big text is not the service's name, so the chip names it; otherwise the title is the name and the chip shows only its icon.
  const title = route || location ? '' : texts.title;
  const showChipLabel = route || location ? true : texts.showChipLabel;
  const parts = relativeParts(d.updatedAt, nowMs);
  const statusLabel = (d.badge && d.badge.label) || '';
  const spoken = [
    d.shortName || d.serviceName,
    d.reference || '',
    route ? t('tb_a11y_route', { from, to }) : location ? `${t('lbl_location')}: ${location}` : '',
    statusLabel ? t('tb_a11y_status', { status: statusLabel }) : '',
    parts ? t('tb_a11y_updated', { when: relativeSpoken(parts, t, locale) }) : '',
  ].filter(Boolean).join(', ');
  return {
    route,
    from,
    to,
    location,
    title,
    showChipLabel,
    status: { label: statusLabel || '—', dot: statusDotColor(d.status) },
    updated: relativeText(parts, t, locale) || '—',
    label: spoken,
  };
}
