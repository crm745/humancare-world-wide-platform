/* global describe, test, expect */
// The words of the Corporate Medical Solutions, Medical Value Travel and Marine Medical Safety forms (corp_ / mvt_ / marine_) are in all six dictionaries, translated,
// with the same placeholders as English. The lists come from the forms' own English default tables, so a word added to a form later without a translation fails here.
const I18N = require('../../data/i18n.json');
const { translate } = require('../translate');
const { CORPORATE_TEXT, PROGRAMME_KEYS, PROGRAMME_LABELS, corporateText, programmeName } = require('../corporateMedical');
const { MVT_TEXT, mvtText } = require('../medicalValueTravel');
const { MARINE_TEXT, marineText } = require('../marineMedicalSafety');

const CODES = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const OTHERS = CODES.filter((c) => c !== 'EN');
const PROGRAMME_TEXT = Object.fromEntries(PROGRAMME_KEYS.map((k) => [`corp_programme_${k}`, PROGRAMME_LABELS[k]]));
const ENGLISH = { ...CORPORATE_TEXT, ...PROGRAMME_TEXT, ...MVT_TEXT, ...MARINE_TEXT };
const KEYS = Object.keys(ENGLISH);
// "International" is also the German word.
const GERMAN_SAME = ['mvt_scope_international', 'marine_scope_international'];
const SCRIPT = { HI: /[ऀ-ॿ]/, AR: /[؀-ۿ]/, JA: /[぀-ヿ一-鿿]/, 'ZH-CN': /[一-鿿]/ };
const placeholders = (text) => [...String(text).matchAll(/\{\{\s*([\w.]+)\s*\}\}|\{(\w+)\}/g)].map((m) => m[1] || m[2]).sort();
const tFor = (lang) => (key, values) => translate(I18N, lang, key, values);

describe('corp_, mvt_ and marine_ words in the six dictionaries', () => {
  test('the expected number of words: 31 form + 7 programme (corp_), 24 mvt_, 21 marine_', () => {
    expect([Object.keys(CORPORATE_TEXT).length, Object.keys(PROGRAMME_TEXT).length, Object.keys(MVT_TEXT).length, Object.keys(MARINE_TEXT).length]).toEqual([31, 7, 24, 21]);
    expect(KEYS).toHaveLength(83);
  });
  test('English in the dictionary is exactly the form\'s own English', () => {
    for (const key of KEYS) expect({ key, text: I18N.EN[key] }).toEqual({ key, text: ENGLISH[key] });
  });
  test.each(CODES)('%s: every word is there and not empty', (lang) => {
    expect(KEYS.filter((k) => typeof I18N[lang][k] !== 'string' || I18N[lang][k].trim() === '')).toEqual([]);
  });
  test.each(OTHERS)('%s: the same placeholders as English', (lang) => {
    for (const key of KEYS) expect({ key, names: placeholders(I18N[lang][key]) }).toEqual({ key, names: placeholders(ENGLISH[key]) });
  });
  test.each(OTHERS)('%s: no English text left in place', (lang) => {
    expect(KEYS.filter((k) => I18N[lang][k] === ENGLISH[k])).toEqual(lang === 'DE' ? GERMAN_SAME : []);
  });
  test.each(Object.keys(SCRIPT))('%s: every word is written in the language\'s own script', (lang) => {
    expect(KEYS.filter((k) => !SCRIPT[lang].test(I18N[lang][k]))).toEqual([]);
  });
  test.each(CODES)('%s: the forms show the dictionary\'s words, with the values filled in', (lang) => {
    const t = tFor(lang);
    const values = { min: 1, max: 129, country: 'India' };
    for (const [table, read] of [[CORPORATE_TEXT, corporateText], [MVT_TEXT, mvtText], [MARINE_TEXT, marineText]]) {
      for (const key of Object.keys(table)) {
        const shown = read(t, key, values);
        expect({ key, shown }).toEqual({ key, shown: translate(I18N, lang, key, values) });
        expect(shown).not.toMatch(/\{\{|\}\}/);
        for (const name of placeholders(table[key])) expect(shown).toContain(String(values[name]));
      }
    }
    for (const key of PROGRAMME_KEYS) expect(programmeName(key, t)).toBe(I18N[lang][`corp_programme_${key}`]);
  });
  test('a word a dictionary lacks still falls back to English, with the values filled in', () => {
    const noWords = { EN: I18N.EN, HI: {} };
    expect(mvtText((key, values) => translate(noWords, 'HI', key, values), 'mvt_err_age', { max: 129 })).toBe('Enter an age from 0 to 129.');
    const keyOnly = (key) => key;
    expect(corporateText(keyOnly, 'corp_err_employees', { min: 1, max: 10000 })).toBe('Enter a whole number from 1 to 10000.');
    expect(marineText(keyOnly, 'marine_err_origin_country', { country: 'India' })).toBe('This city is not in India. Pick a city in India, or change the country.');
    expect(programmeName('doctor', keyOnly)).toBe('Doctor');
  });
});
