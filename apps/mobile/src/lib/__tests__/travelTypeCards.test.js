/* global describe, test, expect, jest, __dirname */
// Commercial Airlines, step 2 "Travel type": two selectable cards (components/request/TravelTypeCards.js) instead of the Stretcher / Wheelchair pills.
// The cards are RENDERED here with a tiny runner (jest runs in plain Node with no React renderer): JSX becomes plain { type, props } objects and
// function components are expanded. The value, the required check and the draft schema are the real ones.
const fs = require('fs');
const path = require('path');
const I18N = require('../../data/i18n.json');
const { AIRLINE_MODES } = require('../../data/mock');
const { FIELD_VALIDATORS, pickAnswers } = require('../draftSchema');
const { COLORS } = require('../../theme/colors');

const SRC = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

const mockApp = { current: { t: (k) => k, isRTL: false } };
function loadCards() {
  let mod;
  jest.isolateModules(() => {
    const element = (type, props, key) => ({ type, props: props || {}, key });
    for (const m of ['nativewind/jsx-runtime', 'react-native-css-interop/jsx-runtime']) jest.doMock(m, () => ({ jsx: element, jsxs: element, Fragment: 'Fragment' }));
    for (const m of ['nativewind/jsx-dev-runtime', 'react-native-css-interop/jsx-dev-runtime']) jest.doMock(m, () => ({ jsxDEV: element, Fragment: 'Fragment' }));
    jest.doMock('react-native', () => ({ View: 'View' }));
    jest.doMock('lucide-react-native', () => ({ Accessibility: 'Accessibility', Bed: 'Bed', Check: 'Check' }));
    jest.doMock('../../state/AppContext', () => ({ useApp: () => mockApp.current }));
    jest.doMock('../../components/ui', () => ({ Text: 'Text' }));
    jest.doMock('../../components/PressBox', () => ({ PressBox: 'PressBox' }));
    mod = require('../../components/request/TravelTypeCards');
  });
  return mod;
}
const { TravelTypeCards } = loadCards();

// Expand function components so the tree holds only host elements.
const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== 'object') return node;
  if (typeof node.type === 'function') return expand(node.type(node.props));
  return { ...node, props: { ...node.props, children: expand(node.props.children) } };
};
const findAll = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out; }
  if (pred(node)) out.push(node);
  findAll(node.props && node.props.children, pred, out);
  return out;
};
const flat = (style) => (Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : style || {});

// A form in miniature: the draft value, the "attempted" flag and the same required rule step 2 uses.
function form({ lang = 'EN', rtl = false, value = '' } = {}) {
  const f = { draft: { airlineMode: value }, attempted: false };
  const t = (k) => I18N[lang][k] ?? k;
  f.render = () => {
    mockApp.current = { t, isRTL: rtl };
    f.tree = expand(TravelTypeCards({ label: t('field_airline_mode'), value: f.draft.airlineMode, onChange: (airlineMode) => { f.draft = { ...f.draft, airlineMode }; } }));
    f.cards = findAll(f.tree, (n) => n.props.accessibilityRole === 'radio');
    return f;
  };
  f.press = (i) => { f.cards[i].props.onPress(); return f.render(); };
  f.next = () => { f.attempted = true; f.error = f.attempted && !f.draft.airlineMode ? t('req_required') : null; return f; };
  return f.render();
}
const cardStyle = (card, pressed = false) => card.props.style({ pressed });

describe('Travel type cards', () => {
  test('step 2 shows the cards under the same "Travel type *" label, with the same value and required message', () => {
    const step2 = read('app/request/step2.js');
    expect(step2).toMatch(/<Anchor id="travel">\s*<FieldHeader title=\{t\('field_airline_mode'\)\} required \/>[\s\S]*?<TravelTypeCards label=\{t\('field_airline_mode'\)\} value=\{draft\.airlineMode\} onChange=\{\(airlineMode\) => updateDraft\(\{ airlineMode \}\)\} \/>\s*<FieldError>\{attempted && !draft\.airlineMode \? t\('req_required'\) : null\}<\/FieldError>/);
    expect(step2).toContain("['travel', askTravel && !draft.airlineMode],");
    expect(step2).not.toMatch(/AIRLINE_MODES\.map/);
  });

  test('a radio group of two radios, Stretcher then Wheelchair', () => {
    const f = form();
    const group = findAll(f.tree, (n) => n.props.accessibilityRole === 'radiogroup');
    expect(group).toHaveLength(1);
    expect(group[0].props.accessibilityLabel).toBe('Travel type');
    expect(f.cards).toHaveLength(2);
    expect(f.cards.map((c) => c.props.accessibilityLabel)).toEqual([
      "Stretcher. Lies flat on an ICU-grade stretcher during the flight. Best if: Can't sit up for the whole flight",
      'Wheelchair. Sits in a business-class seat, with wheelchair help at both airports. Best if: Can sit for the whole flight',
    ]);
    expect(f.cards.map((c) => findAll(c, (n) => n.type === 'Bed' || n.type === 'Accessibility')[0].type)).toEqual(['Bed', 'Accessibility']);
  });

  test.each([[0, 'stretcher'], [1, 'wheelchair']])('picking card %i sets airlineMode to "%s" (the value the pills gave)', (i, value) => {
    const f = form().press(i);
    expect(f.draft.airlineMode).toBe(value);
    expect(AIRLINE_MODES[i]).toBe(value);
  });

  test('only one card is chosen at a time', () => {
    const f = form().press(0).press(1);
    expect(f.draft.airlineMode).toBe('wheelchair');
    expect(f.cards.map((c) => c.props.accessibilityState.checked)).toEqual([false, true]);
  });

  test('required: nothing chosen shows the required message; choosing a card clears it', () => {
    const f = form().next();
    expect(f.error).toBe('This field is required.');
    f.press(0).next();
    expect(f.error).toBeNull();
  });

  test('the chosen card shows the check badge, the 2px brand border and a white icon tile, and is announced as checked', () => {
    const f = form({ value: 'stretcher' });
    const [on, off] = f.cards;
    expect(on.props.accessibilityState).toMatchObject({ checked: true });
    expect([on.props['aria-checked'], off.props['aria-checked']]).toEqual([true, false]); // the web reads aria-checked
    expect(off.props.accessibilityState).toMatchObject({ checked: false });
    expect(findAll(on, (n) => n.props.testID === 'travel-check-stretcher')).toHaveLength(1);
    expect(findAll(off, (n) => /^travel-check/.test(n.props.testID || ''))).toHaveLength(0);
    expect(cardStyle(on)).toMatchObject({ borderWidth: 2, borderColor: COLORS.primary, backgroundColor: '#F3F4FB', borderRadius: 16 });
    expect(cardStyle(off)).toMatchObject({ borderWidth: 1, borderColor: '#E4E9F2', backgroundColor: '#FFFFFF', padding: 14 });
    const tile = (card) => flat(findAll(card, (n) => flat(n.props.style).width === 40)[0].props.style);
    expect(tile(on).backgroundColor).toBe('#FFFFFF');
    expect(tile(off).backgroundColor).toBe(COLORS.primarySoft);
  });

  test('pressing gives a light background, with no animation (so Reduce Motion needs nothing extra); the target is at least 48dp', () => {
    const [card] = form().cards;
    expect(cardStyle(card, true).backgroundColor).toBe('#F7F8FC');
    expect(cardStyle(card).minHeight).toBeGreaterThanOrEqual(48);
    expect(read('components/request/TravelTypeCards.js')).not.toMatch(/Animated|withTiming|withSpring/);
  });

  test('the text keeps clear of the badge, on the right in English and on the left in Arabic', () => {
    for (const [rtl, side, room] of [[false, 'right', 'paddingRight'], [true, 'left', 'paddingLeft']]) {
      const f = form({ lang: rtl ? 'AR' : 'EN', rtl, value: 'wheelchair' });
      const badge = flat(findAll(f.tree, (n) => n.props.testID === 'travel-check-wheelchair')[0].props.style);
      expect(badge).toMatchObject({ position: 'absolute', [side]: 10, width: 20, height: 20 });
      expect(badge[side === 'left' ? 'right' : 'left']).toBeUndefined();
      for (const card of f.cards) {
        const column = flat(findAll(card, (n) => flat(n.props.style).flex === 1)[0].props.style);
        // the badge reaches 30px in from the card's edge; the text column stops further in than that
        expect(14 + column[room]).toBeGreaterThan(30);
      }
    }
  });

  test('Arabic reads the cards in Arabic', () => {
    const f = form({ lang: 'AR', rtl: true });
    expect(f.cards[0].props.accessibilityLabel).toBe(`${I18N.AR.rd_travel_stretcher}. ${I18N.AR.rd_travel_stretcher_desc} ${I18N.AR.rd_travel_stretcher_best}`);
  });

  test('the draft keeps the chosen travel type', () => {
    for (const mode of AIRLINE_MODES) {
      expect(FIELD_VALIDATORS.airlineMode(mode)).toBe(true);
      expect(pickAnswers('commercialair', { airlineMode: mode, name: 'Demo' }).airlineMode).toBe(mode);
    }
  });

  test('every card text is translated in all six languages', () => {
    const keys = AIRLINE_MODES.flatMap((m) => [`rd_travel_${m}_desc`, `rd_travel_${m}_best`]);
    expect(Object.keys(I18N)).toEqual(['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN']);
    for (const lang of Object.keys(I18N)) {
      for (const key of keys) {
        expect(typeof I18N[lang][key]).toBe('string');
        expect(I18N[lang][key].trim()).not.toBe('');
        if (lang !== 'EN') expect(I18N[lang][key]).not.toBe(I18N.EN[key]);
      }
    }
    expect(I18N.EN.rd_travel_stretcher_desc).toBe('Lies flat on an ICU-grade stretcher during the flight.');
    expect(I18N.EN.rd_travel_wheelchair_desc).toBe('Sits in a business-class seat, with wheelchair help at both airports.');
  });
});
