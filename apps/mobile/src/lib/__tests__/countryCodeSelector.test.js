/* global describe, test, expect, jest, beforeEach, __dirname */
// The phone number's country code in the request forms (components/NationalityPhone.js): the list shows each country's flag, name and dial code
// ("🇮🇳 India (+91)"), the button shows the chosen country's flag and dial code ("🇮🇳 +91"), and the number stays in its own field.
// The list and the button are RENDERED here: jest runs in plain Node with no React renderer, so a small hook runner keeps useState / useMemo between
// renders and JSX becomes plain { type, props } objects (as trackingTicketBanner.test.js). The country data, the search and the phone rules are the real ones.
const fs = require('fs');
const path = require('path');
const { flagEmoji, setCountryLanguage } = require('../countryNames');
const { dialOf } = require('../phoneCountry');
const { pickRequestPhoneCountry } = require('../requestForm');
const { isValidMobileNumber } = require('../validators');

const LRI = '⁦';
const PDI = '⁩';
const plain = (s) => s.replace(/[⁦⁩]/g, ''); // the left-to-right isolates around a dial code are invisible

// ---- a tiny renderer -----------------------------------------------------------------------------------------------
const mockRuntime = { current: null };
function loadComponents() {
  let mod;
  jest.isolateModules(() => {
    const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, n) => Object.is(x, b[n]));
    const slot = (make) => { const rt = mockRuntime.current; const k = rt.i++; if (!rt.slots[k]) rt.slots[k] = make(); return rt.slots[k]; };
    jest.doMock('react', () => ({
      useState: (init) => {
        const s = slot(() => ({ v: typeof init === 'function' ? init() : init }));
        const rt = mockRuntime.current;
        return [s.v, (next) => { const v = typeof next === 'function' ? next(s.v) : next; if (Object.is(v, s.v)) return; s.v = v; rt.render(); }];
      },
      useMemo: (fn, deps) => { const s = slot(() => ({ deps: null })); if (!same(s.deps, deps)) { s.deps = deps; s.v = fn(); } return s.v; },
    }));
    const element = (type, props, key) => ({ type, props: props || {}, key });
    for (const m of ['nativewind/jsx-runtime', 'react-native-css-interop/jsx-runtime']) jest.doMock(m, () => ({ jsx: element, jsxs: element, Fragment: 'Fragment' }));
    for (const m of ['nativewind/jsx-dev-runtime', 'react-native-css-interop/jsx-dev-runtime']) jest.doMock(m, () => ({ jsxDEV: element, Fragment: 'Fragment' }));
    jest.doMock('react-native', () => ({ FlatList: 'FlatList', Modal: 'Modal', Pressable: 'Pressable', TextInput: 'TextInput', View: 'View', Platform: { OS: 'ios', select: (o) => o.ios ?? o.default } }));
    jest.doMock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
    jest.doMock('lucide-react-native', () => ({ Check: 'Check', ChevronDown: 'ChevronDown', Search: 'Search', X: 'X' }));
    jest.doMock('../../state/AppContext', () => ({ useApp: () => mockRuntime.current.app }));
    jest.doMock('../../components/ui', () => ({ FieldLabel: 'FieldLabel', Input: 'Input', Text: 'Text' }));
    jest.doMock('../../components/inputChrome', () => ({ INPUT_RESET_PROPS: {}, INPUT_RESET_STYLE: {}, focusBorder: () => '', useFocusState: () => ({ focused: false, onFocus() {}, onBlur() {} }) }));
    jest.doMock('../../components/keyboard', () => ({ KeyboardModalView: 'KeyboardModalView', MODAL_EDGE_PROPS: {} }));
    mod = require('../../components/NationalityPhone');
  });
  return mod;
}
const { CountryPicker, PhoneCodeButton } = loadComponents();

function mount(Component, props, { rtl = false } = {}) {
  const rt = { slots: [], i: 0, tree: null, app: { t: (k) => k, isRTL: rtl } };
  rt.render = () => { mockRuntime.current = rt; rt.i = 0; rt.tree = Component(rt.props); };
  rt.props = props;
  rt.render();
  return rt;
}
const find = (node, pred) => {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) { for (const n of node) { const f = find(n, pred); if (f) return f; } return null; }
  if (pred(node)) return node;
  return find(node.props && node.props.children, pred);
};
const findAll = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out; }
  if (pred(node)) out.push(node);
  findAll(node.props && node.props.children, pred, out);
  return out;
};
const textOf = (node) => {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.props && node.props.children);
};

// The list: its rows as they are drawn.
const listOf = (rt) => find(rt.tree, (n) => n.type === 'FlatList');
const rowsOf = (rt) => { const list = listOf(rt); return list.props.data.map((item) => ({ item, row: list.props.renderItem({ item }) })); };
const rowFor = (rt, iso) => rowsOf(rt).find((r) => r.item.code === iso);
const rowParts = (row) => {
  const texts = findAll(row, (n) => n.type === 'Text');
  return { flag: textOf(texts[0]), label: textOf(texts[1]), a11y: row.props.accessibilityLabel };
};
const typeSearch = (rt, q) => find(rt.tree, (n) => n.type === 'TextInput').props.onChangeText(q);

beforeEach(() => setCountryLanguage('EN'));

describe('the phone code list: flag, country name and dial code', () => {
  const open = (extra) => mount(CountryPicker, { visible: true, title: 'Phone country code', selected: 'IN', onPick: jest.fn(), onClose: jest.fn(), showDial: true, ...extra });

  test.each([
    ['IN', 'India (+91)'],
    ['US', 'United States (+1)'],
    ['GB', 'United Kingdom (+44)'],
    ['AE', 'United Arab Emirates (+971)'],
    ['AU', 'Australia (+61)'],
  ])('%s reads "%s", after its flag', (iso, text) => {
    const { flag, label, a11y } = rowParts(rowFor(open(), iso).row);
    expect(flag).toBe(flagEmoji(iso));
    expect(plain(label)).toBe(text);
    expect(a11y).toBe(`${text.replace(/ \(.*/, '')}, ${dialOf(iso)}`); // a screen reader says the name and the code
  });

  test('every country in the list shows its own dial code, from the app\'s own country data', () => {
    for (const { item, row } of rowsOf(open())) {
      const { label } = rowParts(row);
      expect(plain(label).endsWith(`(${item.dial})`)).toBe(true);
      expect(item.dial).toBe(dialOf(item.code));
    }
  });

  test('countries that share a code are still separate rows with their own flags (+1: United States and Canada)', () => {
    const rt = open();
    expect(rowParts(rowFor(rt, 'US').row).flag).not.toBe(rowParts(rowFor(rt, 'CA').row).flag);
    expect(plain(rowParts(rowFor(rt, 'CA').row).label)).toBe('Canada (+1)');
  });

  test('the dial code reads left to right inside any language ("+971", never "971+" in Arabic)', () => {
    const rt = open({}, {});
    expect(rowParts(rowFor(rt, 'AE').row).label).toContain(`(${LRI}+971${PDI})`);
    const rtl = mount(CountryPicker, { visible: true, title: 'x', selected: 'IN', onPick: jest.fn(), onClose: jest.fn(), showDial: true }, { rtl: true });
    expect(find(rtl.tree, (n) => n.props && n.props.style && n.props.style.direction).props.style.direction).toBe('rtl'); // the list itself mirrors
    expect(rowParts(rowFor(rtl, 'AE').row).label).toContain(`${LRI}+971${PDI}`);
  });

  test('the chosen country is ticked', () => {
    const rt = open({ selected: 'AE' });
    expect(rowFor(rt, 'AE').row.props.accessibilityState).toEqual({ selected: true });
    expect(find(rowFor(rt, 'AE').row, (n) => n.type === 'Check')).toBeTruthy();
    expect(find(rowFor(rt, 'IN').row, (n) => n.type === 'Check')).toBe(null);
  });
});

describe('search, selection and changing country (unchanged behaviour)', () => {
  const open = (onPick = jest.fn()) => mount(CountryPicker, { visible: true, title: 'x', selected: 'IN', onPick, onClose: jest.fn(), showDial: true });

  test('typing a name narrows the list, and the rows still show the code', () => {
    const rt = open();
    typeSearch(rt, 'emir');
    const codes = listOf(rt).props.data.map((c) => c.code);
    expect(codes).toContain('AE');
    expect(codes.length).toBeLessThan(10);
    expect(plain(rowParts(rowFor(rt, 'AE').row).label)).toBe('United Arab Emirates (+971)');
  });

  test('typing a dial code ("971", "+44") finds its countries', () => {
    const rt = open();
    typeSearch(rt, '971');
    expect(listOf(rt).props.data.map((c) => c.code)).toContain('AE');
    typeSearch(rt, '+44');
    const codes = listOf(rt).props.data.map((c) => c.code);
    expect(codes).toContain('GB');
    for (const c of listOf(rt).props.data) expect(c.dial).toBe('+44');
  });

  test('nothing found: the list is empty and says so', () => {
    const rt = open();
    typeSearch(rt, 'zzzzqq');
    expect(listOf(rt).props.data).toEqual([]);
    expect(textOf(listOf(rt).props.ListEmptyComponent)).toBe('country_picker_empty');
  });

  test('picking a row passes its ISO code (the same value as before) and clears the search', () => {
    const onPick = jest.fn();
    const rt = open(onPick);
    typeSearch(rt, 'emir');
    rowFor(rt, 'AE').row.props.onPress();
    expect(onPick).toHaveBeenCalledWith('AE');
    expect(find(rt.tree, (n) => n.type === 'TextInput').props.value).toBe('');
  });

  test('changing the country gives the form the same values as before: the ISO code and its dial code', () => {
    const draft = { countryIso: 'IN', phoneCountry: 'IN', cc: '+91', ccEdited: false, phone: '' };
    expect(pickRequestPhoneCountry(draft, 'AE')).toEqual({ phoneCountry: 'AE', cc: '+971', ccEdited: true });
    expect(pickRequestPhoneCountry(draft, 'US')).toEqual({ phoneCountry: 'US', cc: '+1', ccEdited: true });
  });
});

describe('the Nationality / Country lists are unchanged: flag and name only', () => {
  test('without showDial no row shows or reads a dial code', () => {
    const rt = mount(CountryPicker, { visible: true, title: 'Nationality', selected: 'IN', onPick: jest.fn(), onClose: jest.fn() });
    for (const { item, row } of rowsOf(rt).slice(0, 40)) {
      const { label, a11y } = rowParts(row);
      expect(label).not.toContain('(+');
      expect(a11y).not.toContain('+');
      expect(label.length).toBeGreaterThan(0);
      expect(item.code).toMatch(/^[A-Z]{2}$/);
    }
  });
});

describe('the code button: the chosen country\'s flag and dial code; the number has its own field', () => {
  const press = jest.fn();
  const button = (iso, dial) => mount(PhoneCodeButton, { iso, dial, label: 'Phone country code', onPress: press }).tree;

  test('India: 🇮🇳 +91, read as the field, the country and the code', () => {
    const b = button('IN', '+91');
    const [flag, code] = findAll(b, (n) => n.type === 'Text');
    expect(textOf(flag)).toBe(flagEmoji('IN'));
    expect(flag.props.accessible).toBe(false); // the flag is not read out on its own
    expect(textOf(code)).toBe(`${LRI}+91${PDI}`);
    expect(b.props.accessibilityLabel).toBe('Phone country code, India +91');
    expect(b.props.accessibilityRole).toBe('button');
    expect(find(b, (n) => n.type === 'ChevronDown')).toBeTruthy();
    b.props.onPress();
    expect(press).toHaveBeenCalled();
  });

  test('after changing to the United Arab Emirates it shows 🇦🇪 +971 (the draft\'s own code, as sent)', () => {
    const next = pickRequestPhoneCountry({ countryIso: 'IN', phoneCountry: 'IN', cc: '+91', ccEdited: false }, 'AE');
    const b = button(next.phoneCountry, next.cc);
    expect(plain(textOf(b))).toBe(`${flagEmoji('AE')}+971`);
  });

  test('a country with no flag symbol (an unknown code) still shows its dial code', () => {
    const b = button('', '+999');
    expect(findAll(b, (n) => n.type === 'Text')).toHaveLength(1);
    expect(plain(textOf(b))).toBe('+999');
  });

  test('the phone number rules are the same: the number is checked against the chosen code', () => {
    expect(isValidMobileNumber('9876543210', '+91')).toBe(true);
    expect(isValidMobileNumber('12', '+91')).toBe(false);
  });
});

describe('every request form uses the ONE shared button and list', () => {
  const SRC = path.join(__dirname, '../..');
  const FORMS = ['app/request/step1.js', 'components/request/CorporateStep1.js', 'components/request/HomeStep1.js', 'components/request/MarineStep1.js', 'components/request/MortalStep1.js', 'components/request/MvtStep1.js', 'components/request/TeleStep1.js'];
  test.each(FORMS)('%s: the shared code button, the phone list with codes, the number field and its check unchanged', (f) => {
    const src = fs.readFileSync(path.join(SRC, f), 'utf8');
    expect(src).toContain("<PhoneCodeButton iso={draft.phoneCountry} dial={draft.cc} label={t('phone_country_code_label')} onPress={() => setPicking('phone')} />");
    expect(src).toContain("visible={picking === 'phone'} title={t('phone_country_code_label')} selected={draft.phoneCountry} showDial");
    expect(src).toContain('updateDraft(pickRequestPhoneCountry(draft, code))');
    expect(src).toContain('keyboardType="phone-pad" value={draft.phone} onChangeText={(phone) => updateDraft({ phone })}');
    expect(src).toContain('isValidMobileNumber(draft.phone, draft.cc)');
    expect(src).not.toContain('{draft.phoneCountry} {draft.cc}'); // no copy of its own any more
    expect(src.match(/showDial/g)).toHaveLength(1); // the Country list of the form shows no codes
  });
});
