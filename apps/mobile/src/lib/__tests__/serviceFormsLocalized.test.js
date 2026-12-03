// Phase 2B: the Corporate Medical, Medical Value Travel and Marine Medical Safety forms read in all six languages.
import i18n from '../../data/i18n.json';
import { MVT_SPECIALTIES, MVT_TEXT, mvtText, specialtyName } from '../medicalValueTravel';
import { CORPORATE_TEXT, PROGRAMME_KEYS, corporateText, programmeName } from '../corporateMedical';
import { MARINE_TEXT, marineText } from '../marineMedicalSafety';
import { reviewView } from '../reviewView';

const fs = require('fs');
const path = require('path');
const read = (file) => fs.readFileSync(path.join(__dirname, '../..', file), 'utf8');
const LANGUAGES = Object.keys(i18n);
const translate = (language) => (key, values) => {
  const text = i18n[language][key];
  if (text === undefined) return key;
  return values ? text.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, name) => values[name]) : text;
};

test('the six languages', () => expect(LANGUAGES).toEqual(['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN']));

describe.each(LANGUAGES)('%s', (language) => {
  const t = translate(language);
  test('every word of the three forms comes from this language, not from the English default', () => {
    for (const [table, text] of [[CORPORATE_TEXT, corporateText], [MVT_TEXT, mvtText], [MARINE_TEXT, marineText]]) {
      for (const key of Object.keys(table)) {
        expect(i18n[language][key]).toBeTruthy();
        expect(text(t, key)).toBe(i18n[language][key]);
      }
    }
    for (const key of PROGRAMME_KEYS) expect(programmeName(key, t)).toBe(i18n[language][`corp_programme_${key}`]);
    expect(i18n[language].lbl_done).toBeTruthy();
  });
  test('every specialty has its own name', () => {
    const names = MVT_SPECIALTIES.map((value) => specialtyName(value, t));
    expect(Object.keys(i18n[language]).filter((key) => key.startsWith('specialty_'))).toHaveLength(MVT_SPECIALTIES.length);
    expect(new Set(names).size).toBe(MVT_SPECIALTIES.length);
    if (language === 'EN') expect(names).toEqual(MVT_SPECIALTIES);
    else expect(names.filter((name) => MVT_SPECIALTIES.includes(name))).toEqual([]);
  });
});

describe('the specialty on screen', () => {
  const t = translate('DE');
  const rows = (draft) => reviewView({ service: 'medvalue', files: [], ...draft }, { key: 'medvalue', title: 'Medical Value Travel' }, t).medical.details;
  test('Review shows it translated; what was typed for Other is left as typed', () => {
    expect(rows({ specialty: 'Oncology' }).find((r) => r.key === 'specialty').value).toBe('Onkologie');
    expect(rows({ specialty: 'Other', otherSpecialty: 'Sleep medicine' }).find((r) => r.key === 'specialty').value).toBe('Sonstige: Sleep medicine');
  });
  test('the choices keep their English values; only the labels are translated', () => {
    const step2 = read('components/request/MvtStep2.js');
    expect(step2).toContain('options={MVT_SPECIALTIES} labels={specialtyLabels}');
    expect(specialtyName('Something older', t)).toBe('Something older');
  });
});

describe('no English words typed into the form screens', () => {
  const FORMS = ['CorporateStep1', 'CorporateStep2', 'MvtStep1', 'MvtStep2', 'MvtDateField', 'MarineStep1', 'MarineStep2', 'HomeDateField'];
  test.each(FORMS)('%s', (name) => {
    const source = read(`components/request/${name}.js`).replace(/^\s*\/\/.*$/gm, '');
    expect(source).not.toMatch(/<Text[^>]*>\s*[A-Za-z][A-Za-z ]+\s*<\/Text>/);
    expect(source).not.toMatch(/(label|title|placeholder|accessibilityLabel|hint|clearLabel)=["'][A-Za-z]/);
  });
});
