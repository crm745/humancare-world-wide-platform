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
  test('Private Charter and Mortal Remains do not: their messages stay as they were', () => {
    expect(read('app/request/step1.js')).not.toContain('localized');
    expect(read('components/request/MortalStep1.js')).not.toContain('localized');
    expect(field).toContain('localized = false');
    expect(field).toContain("{localized ? t('city_searching') : 'Searching…'}");
    expect(field).toContain('`No matching city${inCountry}. Check the spelling, or use what you typed.`');
    expect(field).toContain('{localized ? cityErrorText(t, problem) : problem.message}');
    expect(describeCityError(httpError(429)).message).toBe('Too many searches. Wait a moment, then try again.');
  });
});
