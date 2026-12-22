// The "key highlights" rows of the Service Details page. Pure (no React, no native modules), so it is unit-tested.
//
// A highlight in data/services.json is { value, label }: `value` is its title ("24/7 Access"), `label` its subtitle ("Healthcare Assistance", may be empty).
// It has no icon of its own, so the icon is chosen here from the ENGLISH text of the highlight (the bundled text, not the translated one: a translated
// title must not lose its icon). The first rule that matches wins; anything unmapped gets the neutral fallback.
// The icons are neutral ones on purpose: the app keeps service icons (plane, ambulance, hospital, heart ...) to Home's ServiceIcon (see the "one icon per service" test).
export const FALLBACK_ICON = 'circleCheck';

export const HIGHLIGHT_ICON_RULES = Object.freeze([
  [/24\/7|hours|mobilis/, 'clock'],
  [/online|video|tele/, 'video'],
  [/doorstep|convenient|anywhere/, 'house'],
  [/bed-to-bed/, 'bedDouble'],
  [/hospital|facilit/, 'building'],
  [/emergency/, 'siren'],
  [/maritime|marine|\bsea\b|\bship/, 'anchor'],
  [/corporate|workplace|employee/, 'building'],
  [/safety|crew/, 'shieldPlus'],
  [/professional|trained|skilled|doctor|nurs/, 'userCheck'],
  [/pan-india/, 'mapPin'],
  [/global|countries|international|network|reach|routes/, 'globe'],
  [/years|experience/, 'award'],
  [/critical|transfer/, 'activity'],
  [/end-to-end|coordination|support/, 'clipboardCheck'],
  [/personalis|care|health/, 'handHelping'],
]);

// The icon name for one highlight ({ value, label } in English), or the fallback.
export function highlightIconName(englishHighlight) {
  const text = `${englishHighlight?.value ?? ''} ${englishHighlight?.label ?? ''}`.toLowerCase();
  const rule = HIGHLIGHT_ICON_RULES.find(([pattern]) => pattern.test(text));
  return rule ? rule[1] : FALLBACK_ICON;
}

// One row per highlight, however many the service has. `shown` is what is displayed (translated where a translation exists), `english` the bundled
// highlights, in the same order; the icon comes from `english`. A highlight with no subtitle has `subtitle: ''` (the row then shows the title alone).
export function buildHighlightRows(shown, english) {
  return (shown || []).map((highlight, index) => ({
    key: `${index}`,
    title: String(highlight.value ?? ''),
    subtitle: highlight.label ? String(highlight.label) : '',
    icon: highlightIconName((english || [])[index] || highlight),
  }));
}

// What a screen reader says for a row: "title, subtitle", or the title alone.
export const highlightRowLabel = (row) => (row.subtitle ? `${row.title}, ${row.subtitle}` : row.title);
