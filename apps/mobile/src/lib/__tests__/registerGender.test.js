/* global describe, test, expect, jest, __dirname */
// Both account-creation flows, Create Account (app/register.js) and the Google/Apple step (app/complete-profile.js), offer Male, Female and Other:
// "Prefer not to say" is not offered there. Personal Details keeps all four options, and the "Prefer not to say" label stays for values already saved.
const fs = require('fs');
const path = require('path');
const i18n = require('../../data/i18n.json');
const { translate } = require('../translate');
const mock = require('../../data/mock');

const read = (relative) => fs.readFileSync(path.join(__dirname, '../..', relative), 'utf8');
const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];

// GenderField rendered without a React renderer: it has no hooks of its own, so calling it gives its element tree. JSX becomes { type, props }.
function loadGenderField() {
  let GenderField;
  let Select;
  jest.isolateModules(() => {
    const element = (type, props, key) => ({ type, props: props || {}, key });
    jest.doMock('react-native-css-interop/jsx-runtime', () => ({ jsx: element, jsxs: element, Fragment: 'Fragment' }));
    jest.doMock('react-native-css-interop/jsx-dev-runtime', () => ({ jsxDEV: element, Fragment: 'Fragment' }));
    jest.doMock('react-native', () => ({ View: 'View' }));
    jest.doMock('../../state/AppContext', () => ({ useApp: () => ({ t: (key, values) => translate(i18n, 'EN', key, values) }) }));
    jest.doMock('../../components/ui', () => ({ FieldLabel: 'FieldLabel', Text: 'Text' }));
    Select = function Select() { return null; };
    jest.doMock('../../components/widgets', () => ({ Select }));
    GenderField = require('../../components/GenderField').GenderField;
  });
  return { GenderField, Select };
}
const findSelect = (node, Select) => {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) { for (const n of node) { const hit = findSelect(n, Select); if (hit) return hit; } return null; }
  if (node.type === Select) return node;
  return findSelect(node.props && node.props.children, Select);
};

describe('the gender lists', () => {
  test('the account-creation list: Male, Female and Other, in that order; no "Prefer not to say"', () => {
    expect(mock.REGISTER_GENDER_OPTIONS).toEqual(['male', 'female', 'other']);
  });
  test('the full list the other screens use is unchanged', () => {
    expect(mock.GENDER_OPTIONS).toEqual(['male', 'female', 'other', 'prefer_not_to_say']);
  });
});

describe('the gender field on each screen', () => {
  test.each(['app/register.js', 'app/complete-profile.js'])('%s (account creation) passes the account-creation list', (file) => {
    const src = read(file);
    expect(src).toContain("import { REGISTER_GENDER_OPTIONS } from '../data/mock';");
    expect(src).toContain('<GenderField value={gender} onChange={setGender} showError={attempted} options={REGISTER_GENDER_OPTIONS} />');
    expect(src.match(/<GenderField /g)).toHaveLength(1); // the only gender field on the screen
  });
  test('Personal Details keeps the full list (unchanged)', () => {
    const src = read('app/personal-details.js');
    expect(src).toContain('options={GENDER_OPTIONS.map(');
    expect(src).not.toContain('REGISTER_GENDER_OPTIONS');
  });
  test('the Google/Apple step still requires a gender before it can continue', () => {
    expect(read('app/complete-profile.js')).toMatch(/const ready = [^;]*&& gender &&/);
  });
  test('with the account-creation list (Create Account, the Google/Apple step): the dropdown offers Male, Female, Other, and picking one gives the value the API stores', () => {
    const { GenderField, Select } = loadGenderField();
    const picked = [];
    const select = findSelect(GenderField({ value: '', onChange: (v) => picked.push(v), showError: false, options: mock.REGISTER_GENDER_OPTIONS }), Select);
    expect(select.props.options).toEqual(['Male', 'Female', 'Other']);
    expect(select.props.options).not.toContain('Prefer not to say');
    for (const label of ['Male', 'Female', 'Other']) select.props.onChange(label);
    expect(picked).toEqual(['male', 'female', 'other']);
  });
  test('with no list given (the field\'s default): all four options, as before', () => {
    const { GenderField, Select } = loadGenderField();
    const picked = [];
    const select = findSelect(GenderField({ value: '', onChange: (v) => picked.push(v), showError: false }), Select);
    expect(select.props.options).toEqual(['Male', 'Female', 'Other', 'Prefer not to say']);
    select.props.onChange('Prefer not to say');
    expect(picked).toEqual(['prefer_not_to_say']);
  });
  test('a chosen value is shown with its label; nothing chosen shows the placeholder', () => {
    const { GenderField, Select } = loadGenderField();
    expect(findSelect(GenderField({ value: 'female', onChange: () => {}, options: mock.REGISTER_GENDER_OPTIONS }), Select).props.value).toBe('Female');
    expect(findSelect(GenderField({ value: '', onChange: () => {}, options: mock.REGISTER_GENDER_OPTIONS }), Select).props.value).toBe('');
  });
});

describe('the translations stay', () => {
  test('every gender label, "Prefer not to say" included, exists in all six languages (still used by the other screens and for saved values)', () => {
    for (const lang of LANGS) for (const g of mock.GENDER_OPTIONS) {
      expect({ lang, g, ok: typeof i18n[lang][`gender_${g}`] === 'string' && i18n[lang][`gender_${g}`].length > 0 }).toEqual({ lang, g, ok: true });
    }
  });
});
