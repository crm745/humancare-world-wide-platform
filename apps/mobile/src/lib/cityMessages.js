// The city field's own messages in the person's language, for the forms that ask for them (CityField `localized`: every form with a city field,
// including Private Charter and the other services of app/request/step1.js). A form without `localized` keeps the English texts written in CityField and lib/citySearch.js.

// Nothing matched. `restricted`: only the selected country was searched; `country` is its name on screen, '' when it has none.
// `structured` (Private Charter): the same words as its English message, "Check the spelling, or use what you typed." (the typed text is kept only through "Use …").
export function cityNoMatchText(t, { restricted, country, structured = false }) {
  const suffix = structured ? '_check' : '';
  if (!restricted) return t(`city_no_match${suffix}`);
  return country ? t(`city_no_match_in${suffix}`, { country }) : t(`city_no_match_selected${suffix}`);
}

// A failed search (lib/citySearch.js describeCityError). A kind with no words of its own keeps the message it came with.
const ERROR_KEYS = { invalid: 'city_err_invalid', busy: 'city_err_busy', unavailable: 'city_err_unavailable', failed: 'city_err_failed' };
export function cityErrorText(t, problem) {
  const key = ERROR_KEYS[problem && problem.kind];
  if (key) return t(key);
  // No answer from the server: worded in the app's language; a quiet offline problem (no message: the connection banner already says it) stays silent.
  if (problem && problem.kind === 'network' && problem.message) return t('err_network_short');
  return (problem && problem.message) || '';
}
