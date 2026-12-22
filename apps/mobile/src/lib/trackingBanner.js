// What the Tracking Details banner says, as plain functions (no React, no native modules), so every rule can be unit-tested.
import { COLORS } from '../theme/colors';
import { formatDate, formatDayMonth, getDateLocale } from './dateFormat';

// ---- the title and the subtitle ----------------------------------------------------------------------------------------------

// With a route: "Mumbai → Delhi" (the arrow points the way the text reads: ← in a right-to-left language), the full service name below it.
// Without one (Home Healthcare, Teleconsultation ...): the short service name, and below it the patient's area / city when there is one, else the full service name.
//   hasRoute   both cities are known
//   shortName  the short service name ('' when the service has none: then the full name is the title)
// A subtitle that only repeats the chip next to the request number ("Ground Ambulance" under a "Ground Ambulance" chip) is left out: the line would say the same thing twice.
const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
// THE SERVICE IS NAMED ONCE. The chip carries its name when the title is the route; when there is no route the title IS the service's name and the chip shows only the service's icon (showChipLabel false).
// The second line is never another name of the service ("Medical Escort" over "Commercial Airlines"): it is the patient's area, or nothing.
export function bannerTexts({ hasRoute, from, to, shortName, serviceName, area, chipLabel }, rtl = false) {
  let title;
  let subtitle;
  let showChipLabel = true;
  if (hasRoute && from && to) { title = `${from} ${rtl ? '←' : '→'} ${to}`; subtitle = ''; } else { title = shortName || serviceName || ''; subtitle = area || ''; showChipLabel = !title; }
  if (subtitle && (same(subtitle, chipLabel) || same(subtitle, title))) subtitle = '';
  return { title, subtitle, showChipLabel };
}

// ---- the blue part ---------------------------------------------------------------------------------------------------------------

// A linear gradient at 135 degrees (top-left to bottom-right), and a soft white glow in the top corner: a radial fade from white 18% to nothing, never a solid shape.
export const GRADIENT = Object.freeze({
  colors: Object.freeze(['#4450B8', COLORS.primary, '#222A6E']), // the brand blue token
  locations: Object.freeze([0, 0.48, 1]),
  start: Object.freeze({ x: 0, y: 0 }),
  end: Object.freeze({ x: 1, y: 1 }),
});
export const GLOW = Object.freeze({ size: 240, opacity: 0.18 });

// ---- the time of the last update ---------------------------------------------------------------------------------------------

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

// The relative time as a small description, or null when there is no (valid) time.
//   { kind: 'now' }                            under a minute (a time slightly in the future, from a clock that is a little off, counts as "just now")
//   { kind: 'min', n }                         under an hour
//   { kind: 'hr', n }                          under a day
//   { kind: 'yesterday' }                      the calendar day before today
//   { kind: 'date', iso, sameYear }            anything older: "19 Nov", with the year when it is another year
export function relativeParts(value, nowMs = Date.now()) {
  if (value === null || value === undefined || value === '') return null;
  const at = new Date(value);
  const ms = at.getTime();
  if (!Number.isFinite(ms) || !Number.isFinite(nowMs)) return null;
  const diff = nowMs - ms;
  if (diff < MIN) return { kind: 'now' };
  if (diff < HOUR) return { kind: 'min', n: Math.floor(diff / MIN) };
  if (diff < 24 * HOUR) return { kind: 'hr', n: Math.floor(diff / HOUR) };
  const now = new Date(nowMs);
  const yesterday = new Date(nowMs);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(at, yesterday)) return { kind: 'yesterday' };
  return { kind: 'date', iso: at.toISOString(), sameYear: at.getFullYear() === now.getFullYear() };
}

// The plural category of a count in the language the app is showing (Intl.PluralRules): 'one', 'two', 'few', 'many', 'other' (or 'zero').
// Arabic uses them all: 1 دقيقة, 2 دقيقتين, 3-10 دقائق, 11-99 دقيقة, 100+ دقيقة. English, German and Hindi use one / other; Japanese and Chinese only other.
const PLURAL_FORMS = ['one', 'two', 'few', 'many'];
export function pluralCategory(n, locale = getDateLocale()) {
  if (typeof Intl === 'undefined' || typeof Intl.PluralRules !== 'function') return fallbackPluralCategory(n, locale);
  try {
    return new Intl.PluralRules(locale || 'en').select(n);
  } catch {
    return fallbackPluralCategory(n, locale);
  }
}

// Used only where the engine has no Intl.PluralRules: Hermes's Intl doc (facebook/hermes doc/IntlAPIs.md) lists Collator, NumberFormat and
// DateTimeFormat but not PluralRules, so it is not guaranteed on Android or iOS. Arabic gets its CLDR rule for whole numbers; every other language keeps
// the old behaviour (1 → one, anything else → other).
export function fallbackPluralCategory(n, locale) {
  if (String(locale || '').toLowerCase().split(/[-_]/)[0] === 'ar') {
    const r = n % 100;
    if (n === 0) return 'zero';
    if (n === 1) return 'one';
    if (n === 2) return 'two';
    if (r >= 3 && r <= 10) return 'few';
    if (r >= 11 && r <= 99) return 'many';
    return 'other';
  }
  return n === 1 ? 'one' : 'other';
}
// The key of the relative time for that count. The one / two keys write the number out (Arabic says "منذ دقيقة", "منذ دقيقتين" with no digit); every other
// form has {{n}}. `otherKey` is the form for 'other' (and 'zero', which never comes up: under a minute is "just now").
//   short:  tb_min_ago_one / _two / _few / _many, else tb_min_ago     spoken:  tb_say_min_one / _two / _few / _many / _other
export function pluralKey(base, n, otherKey, locale) {
  const category = pluralCategory(n, locale);
  return PLURAL_FORMS.includes(category) ? `${base}_${category}` : otherKey;
}

// "Just now", "5 min ago", "2 hr ago", "Yesterday", "19 Nov" / "19 Nov 2025": what the banner shows. `locale` picks the plural form (the app's language by default).
export function relativeText(parts, t, locale) {
  if (!parts) return '';
  switch (parts.kind) {
    case 'now': return t('tb_just_now');
    case 'min': return t(pluralKey('tb_min_ago', parts.n, 'tb_min_ago', locale), { n: parts.n });
    case 'hr': return t(pluralKey('tb_hr_ago', parts.n, 'tb_hr_ago', locale), { n: parts.n });
    case 'yesterday': return t('tb_yesterday');
    default: return parts.sameYear ? formatDayMonth(parts.iso) : formatDate(parts.iso);
  }
}

// The same, written out for a screen reader ("5 minutes ago", never "5 min").
export function relativeSpoken(parts, t, locale) {
  if (!parts) return '';
  switch (parts.kind) {
    case 'now': return t('tb_say_just_now');
    case 'min': return t(pluralKey('tb_say_min', parts.n, 'tb_say_min_other', locale), { n: parts.n });
    case 'hr': return t(pluralKey('tb_say_hr', parts.n, 'tb_say_hr_other', locale), { n: parts.n });
    case 'yesterday': return t('tb_say_yesterday');
    default: return t('tb_say_date', { date: parts.sameYear ? formatDayMonth(parts.iso) : formatDate(parts.iso) });
  }
}

// Calls `onTick` once a minute until stopped. The timer functions are injectable so a test can drive it with a fake clock.
export const TICK_MS = MIN;
export function startMinuteTicker(onTick, { setIntervalFn = setInterval, clearIntervalFn = clearInterval, everyMs = TICK_MS } = {}) {
  const id = setIntervalFn(onTick, everyMs);
  return () => clearIntervalFn(id);
}

// ---- the ticket: what the banner shows --------------------------------------------------------------------------------------------

// A city as the banner shows it: each word starts with a capital letter ("mumbai" -> "Mumbai", "new delhi" -> "New Delhi"). Display only: the request keeps the
// name exactly as it was saved. Only Latin letters are changed (Hindi, Arabic, Japanese, Chinese have no capitals), and only the first letter of a word: the
// rest stays as written ("McAllen", "DUBAI"). The case change does not depend on the phone's language (no Turkish dotted İ).
export function displayCity(name) {
  return String(name || '').trim().replace(/(^|\s)(\p{Script=Latin})/gu, (_m, before, letter) => before + letter.toUpperCase());
}

// The service date (a date with no time of day, saved as midnight UTC): read in UTC so it is always the day that was picked, never the day before.
// "10 Dec" this year, "10 Dec 2027" in another; '' when there is no (valid) date. The spoken form writes the month out ("10 December").
function dateOnly(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}
function formatServiceDate(value, nowMs, locale, month) {
  const date = dateOnly(value);
  if (!date) return '';
  const sameYear = date.getUTCFullYear() === new Date(nowMs).getUTCFullYear();
  const options = { day: month === 'long' ? 'numeric' : '2-digit', month, timeZone: 'UTC', ...(sameYear ? {} : { year: 'numeric' }) };
  try {
    return new Intl.DateTimeFormat(locale || getDateLocale(), options).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-GB', options).format(date);
  }
}
export const bannerDate = (value, nowMs = Date.now(), locale) => formatServiceDate(value, nowMs, locale, 'short');
export const bannerDateSpoken = (value, nowMs = Date.now(), locale) => formatServiceDate(value, nowMs, locale, 'long');

// One label for the whole card, the service named once: "Ground Ambulance, REQ-1001, from Mumbai to Delhi, status Submitted, updated 38 minutes ago, pickup 10 December".
//   dateKind  'pickup' (a patient transport) or 'date' (any other service); dateSpoken '' leaves the date out
export function bannerAccessibilityLabel({ reference, hasRoute, from, to, shortName, serviceName, status, whenSpoken, dateKind, dateSpoken }, t) {
  return [
    shortName || serviceName,
    reference || '',
    hasRoute && from && to ? t('tb_a11y_route', { from, to }) : '',
    status ? t('tb_a11y_status', { status }) : '',
    whenSpoken ? t('tb_a11y_updated', { when: whenSpoken }) : '',
    dateSpoken ? t(dateKind === 'pickup' ? 'tb_a11y_pickup' : 'tb_a11y_date', { date: dateSpoken }) : '',
  ].filter(Boolean).join(', ');
}

// Everything the ticket banner shows, from `d` (what buildTrackingDetails returns), as plain data:
//   route         true: FROM city / picture / TO city. false: the title (the service's name, the patient's area below it when known) beside the picture.
//   from, to      the cities as shown (displayCity); '' without a route
//   title, subtitle, showChipLabel   the same title rules as before (bannerTexts): without a route the title IS the service, so the chip shows only its icon
//   facts         the columns under the tear line: STATUS, UPDATED and, when the request has a service date, PICKUP (a transport) or DATE (any other service).
//                 Two columns when there is no date.
//   label         the one spoken summary of the card
export function ticketView(d, { t, rtl = false, nowMs = Date.now(), locale } = {}) {
  const route = !!(d.hasRoute && d.from && d.to);
  const from = route ? displayCity(d.from) : '';
  const to = route ? displayCity(d.to) : '';
  const texts = bannerTexts({ ...d, from, to }, rtl);
  const parts = relativeParts(d.updatedAt, nowMs);
  const status = (d.badge && d.badge.label) || '';
  const date = bannerDate(d.serviceDate, nowMs, locale);
  const dateKind = d.transport ? 'pickup' : 'date';
  const facts = [
    { key: 'status', label: t('lbl_status'), value: status || '—' },
    { key: 'updated', label: t('tb_col_updated'), value: relativeText(parts, t) || '—' },
    ...(date ? [{ key: dateKind, label: t(dateKind === 'pickup' ? 'tb_col_pickup' : 'tb_col_date'), value: date }] : []),
  ];
  const label = bannerAccessibilityLabel({
    ...d, hasRoute: route, from, to, status, whenSpoken: relativeSpoken(parts, t), dateKind, dateSpoken: bannerDateSpoken(d.serviceDate, nowMs, locale),
  }, t);
  return { route, from, to, title: texts.title, subtitle: route ? '' : texts.subtitle, showChipLabel: texts.showChipLabel, facts, label };
}
