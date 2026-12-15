// Phase 2C: the city search messages of Medical Value Travel and Marine, and the specialty on Request Details, in the six languages.
import i18n from '../../data/i18n.json';
import { cityErrorText, cityNoMatchText } from '../cityMessages';
import { describeCityError } from '../citySearch';
import { MVT_SPECIALTIES, MVT_OTHER_SPECIALTY, mvtFromRequest } from '../medicalValueTravel';
import { detailsView } from '../requestDetailsView';

const fs = require('fs');
const path = require('path');
const read = (file) => fs.readFileSync(path.join(__dirname, '../..', file), 'utf8');
const LANGUAGES = Object.keys(i18n);
const translate = (language) => (key, values) => {
  const text = i18n[language][key];
  if (text === undefined) return key;
  return values ? text.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name) => values[name]) : text;
};
const httpError = (status) => Object.assign(new Error('x'), { status });
const ERRORS = [[400, 'city_err_invalid'], [429, 'city_err_busy'], [503, 'city_err_unavailable'], [500, 'city_err_failed']];
const field = read('components/request/CityField.js');
const request = (specialty, extra = {}) => ({ serviceKey: 'medvalue', serviceType: 'Medical Value Travel', transferScope: 'domestic', specialty, description: 'History.', ...extra });

describe.each(LANGUAGES)('%s', (language) => {
  const t = translate(language);
  test('city search: nothing found and each failure', () => {
    expect(cityNoMatchText(t, { restricted: false, country: '' })).toBe(i18n[language].city_no_match);
    expect(cityNoMatchText(t, { restricted: true, country: 'XY' })).toContain('XY');
    expect(cityNoMatchText(t, { restricted: true, country: '' })).toBe(i18n[language].city_no_match_selected);
    for (const [status, key] of ERRORS) expect(cityErrorText(t, describeCityError(httpError(status)))).toBe(i18n[language][key]);
    expect(i18n[language].city_searching).toBeTruthy();
  });
  test('all 24 specialties read in this language on Request Details; the request keeps its English value', () => {
    expect(MVT_SPECIALTIES).toHaveLength(24);
    for (const value of MVT_SPECIALTIES) {
      const sent = request(value, value === MVT_OTHER_SPECIALTY ? { otherSpecialty: 'Sleep medicine' } : {});
      const shown = mvtFromRequest(sent, t).specialty;
      const name = i18n[language][Object.keys(i18n.EN).find((key) => key.startsWith('specialty_') && i18n.EN[key] === value)];
      expect(shown).toBe(value === MVT_OTHER_SPECIALTY ? `${name}: Sleep medicine` : name);
      expect(sent.specialty).toBe(value);
    }
  });
});

describe('Request Details', () => {
  const t = translate('DE');
  test('shows the translated specialty', () => {
    const view = detailsView(request('Oncology'), t);
    expect(view.medical.details.find((row) => row.key === 'specialty').value).toBe('Onkologie');
  });
  test.each([['a value not on the list', request('Sleep medicine')], ['no specialty (an older request)', request(null)]])('%s does not break the page', (_name, old) => {
    expect(mvtFromRequest(old, t)).toBeNull();
    expect(() => detailsView(old, t)).not.toThrow();
  });
});

describe('which forms ask for the translated messages', () => {
  test.each(['MvtStep1', 'MarineStep1'])('%s does, on both city fields', (name) => {
    expect(read(`components/request/${name}.js`).match(/structured=\{false\} localized/g)).toHaveLength(2);
  });
  test('Mortal Remains does too (localization phase 2), on both city fields', () => {
    expect(read('components/request/MortalStep1.js').match(/structured=\{false\} localized/g)).toHaveLength(2);
  });
  test('Private Charter and the other services of app/request/step1.js do too, on both city fields; only the words change', () => {
    const step1 = read('app/request/step1.js');
    expect(step1.match(/structured=\{charter\} localized t=\{t\}/g)).toHaveLength(2);
    // the location picker itself is as it was: the structured choice, the explicit "Use …", the country hold and the Continue match
    expect(step1).toContain('countryIso={draft.countryIso} countryName={draft.country} restrictToCountry');
    expect(step1).toContain('onSelect={(city) => updateDraft({ originCity: city, location: city.label })}');
    expect(step1).toContain('onSelect={(city) => updateDraft({ destCity: city, dest: city.label })}');
    expect(step1).toContain('const patch = await resolveCharterCities(apiGet, draft, toCityChoice);');
    expect(field).toContain("{localized ? t('city_searching') : 'Searching…'}");
    expect(field).toContain('cityNoMatchText(t, { restricted: !!inCountry, country: countryDisplay(countryIso, countryName), structured })');
    expect(field).toContain('{localized ? cityErrorText(t, problem) : problem.message}');
    // the English the search describes is unchanged (it is what a form without `localized` shows)
    expect(describeCityError(httpError(429)).message).toBe('Too many searches. Wait a moment, then try again.');
  });
});

describe.each(LANGUAGES)('Private Charter "nothing found" in %s', (language) => {
  const t = translate(language);
  test('keeps its own advice (check the spelling, or use what you typed), with the country as shown on screen', () => {
    expect(cityNoMatchText(t, { restricted: false, country: '', structured: true })).toBe(i18n[language].city_no_match_check);
    expect(cityNoMatchText(t, { restricted: true, country: 'XY', structured: true })).toBe(i18n[language].city_no_match_in_check.replace('{{country}}', 'XY'));
    expect(cityNoMatchText(t, { restricted: true, country: '', structured: true })).toBe(i18n[language].city_no_match_selected_check);
    // the other forms keep "you can keep what you typed"
    expect(cityNoMatchText(t, { restricted: false, country: '' })).toBe(i18n[language].city_no_match);
  });
  test('English reads exactly as before', () => {
    expect(i18n.EN.city_no_match_check).toBe('No matching city. Check the spelling, or use what you typed.');
    expect(i18n.EN.city_no_match_in_check).toBe('No matching city in {{country}}. Check the spelling, or use what you typed.');
    expect(i18n.EN.city_no_match_selected_check).toBe('No matching city in the selected country. Check the spelling, or use what you typed.');
  });
});

describe('the request form\'s service name is never cut off', () => {
  test('no line limit on the service title (Private Charter in English needs three lines at 320 px)', () => {
    const frame = read('components/request/RequestFrame.js');
    expect(frame).toContain('<Text className="min-w-0 flex-1 font-inter-bold text-[14px] text-navy">{t(tile.title)}</Text>');
  });
});
