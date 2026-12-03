// The city field's own messages in the person's language, for the forms that ask for them (CityField `localized`: Medical Value Travel and Marine Medical Safety).
// Every other form keeps the English texts written in CityField and lib/citySearch.js.

// Nothing matched. `restricted`: only the selected country was searched; `country` is its name on screen, '' when it has none.
export function cityNoMatchText(t, { restricted, country }) {
  if (!restricted) return t('city_no_match');
  return country ? t('city_no_match_in', { country }) : t('city_no_match_selected');
}

// A failed search (lib/citySearch.js describeCityError). A kind with no words of its own keeps the message it came with.
const ERROR_KEYS = { invalid: 'city_err_invalid', busy: 'city_err_busy', unavailable: 'city_err_unavailable', failed: 'city_err_failed' };
export function cityErrorText(t, problem) {
  const key = ERROR_KEYS[problem && problem.kind];
  return key ? t(key) : (problem && problem.message) || '';
}
