/* global describe, test, expect, __dirname */
// Text inputs show no styling of the platform's own: no browser focus outline (on the web it was drawn as a dark inner box inside the request
// form's description cards, e.g. "Present medical issue"), no Android underline. Focus is shown by the field's (or its card's) border instead.
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(dir, e.name);
  if (e.isDirectory()) return e.name === '__tests__' ? [] : walk(full);
  return e.name.endsWith('.js') ? [full] : [];
});
const code = walk(SRC).map((f) => ({ rel: path.relative(SRC, f).split(path.sep).join('/'), text: fs.readFileSync(f, 'utf8') }));

describe('the shared input chrome', () => {
  const chrome = read('components/inputChrome.js');
  test('the web outline is switched off, inputs may shrink in a row, and the Android underline is transparent', () => {
    expect(chrome).toContain("Platform.OS === 'web' ? { outlineStyle: 'none', minWidth: 0 } : { minWidth: 0 }");
    expect(chrome).toContain("underlineColorAndroid: 'transparent'");
  });
  test('focus is shown with the design system\'s tokens: brand blue when focused, the field border otherwise', () => {
    expect(chrome).toContain("(focused ? 'border-primary' : 'border-field')");
  });
  test('the caller\'s own onFocus and onBlur still run', () => {
    expect(chrome).toContain('onFocus: (e) => { setFocused(true); if (onFocus) onFocus(e); }');
    expect(chrome).toContain('onBlur: (e) => { setFocused(false); if (onBlur) onBlur(e); }');
  });
});

describe('every raw TextInput of the app uses it', () => {
  const raw = code.filter((f) => /<TextInput\b/.test(f.text) && !f.rel.startsWith('components/keyboard/'));
  // The two designed search bars (My Requests, Tracking) already switched the outline off themselves.
  const OWN_RESET = ['components/requests/RequestsHeader.js', 'components/tracking/TrackingSearch.js'];
  test.each(raw.map((f) => [f.rel]))('%s', (rel) => {
    const text = code.find((f) => f.rel === rel).text;
    if (OWN_RESET.includes(rel)) expect(text).toContain("Platform.OS === 'web' ? { outlineStyle: 'none' } : null");
    else expect(/INPUT_RESET_STYLE|useTextAreaInput\(/.test(text)).toBe(true);
  });
});

describe('the request form\'s text areas', () => {
  test('no card is drawn by hand any more: every one is the shared TextAreaCard (so its focus border and the input resets go together)', () => {
    for (const f of code) expect({ file: f.rel, handMade: /rounded-2xl border-\[1\.5px\] border-field bg-white p-3\.5/.test(f.text) }).toEqual({ file: f.rel, handMade: false });
    const cards = code.filter((f) => f.text.includes('<TextAreaCard') && f.rel !== 'components/request/MultilineInput.js').map((f) => f.rel).sort();
    expect(cards).toEqual([
      'app/request/step2.js', 'components/request/CorporateStep1.js', 'components/request/CorporateStep2.js', 'components/request/HomeStep1.js',
      'components/request/HomeStep2.js', 'components/request/MarineStep2.js', 'components/request/MortalStep2.js', 'components/request/MvtStep2.js',
      'components/request/TeleStep1.js', 'components/request/TeleStep2.js',
    ]);
  });
  test('the "Present medical issue" description (step 2) is in a card, and still registered with the form for the keyboard', () => {
    const step2 = read('app/request/step2.js');
    expect(step2).toMatch(/<TextAreaCard>\s*<View className="pt-0\.5"><Activity[^]*?<DescriptionInput[^]*?<\/TextAreaCard>/);
    expect(step2).toContain('const chrome = useTextAreaInput({ onFocus: form.onFocus });');
    expect(step2).toContain('return <TextInput {...form} {...props} {...chrome} />;');
  });
  test('the multiline input keeps the keyboard hook\'s onFocus (the cursor line stays above the keyboard) and reports focus to its card', () => {
    const multiline = read('components/request/MultilineInput.js');
    expect(multiline).toContain('useFormInput({ multiline: true })');
    expect(multiline).toContain('onFocus: (e) => { form.onFocus(e); if (onFocus) onFocus(e); }');
    expect(multiline).toContain('onFocus: (e) => { if (onFocus) onFocus(e); if (card) card.onFocus(e); }');
    expect(multiline).toContain('${focusBorder(focus.focused)} bg-white p-3.5');
  });
});

describe('the shared Input', () => {
  const ui = read('components/ui.js');
  test('keeps track of focus around the field and chains the caller\'s handlers', () => {
    expect(ui).toContain('const focus = useFocusState({ onFocus, onBlur });');
    expect(ui).toContain('<FieldInput {...props} focused={focus.focused} onFocus={focus.onFocus} onBlur={focus.onBlur} />');
  });
  test('the border shows the focus; a bare input (inside its own container) has none', () => {
    expect(ui).toContain("${bare ? '' : `bg-input border-[1.5px] ${focusBorder(focused)} rounded-[10px]`}");
    // the reset first, then the typed text's family and size from the tokens (theme/typography.js), then the caller's own style
    expect(ui).toContain('style={[INPUT_RESET_STYLE, { fontFamily: (large ? TYPE.inputLarge : TYPE.input).fontFamily, fontSize: (large ? TYPE.inputLarge : TYPE.input).fontSize }, style]}');
  });
});

test('the code boxes: the focused box is brand blue, an error stays red', () => {
  const widgets = read('components/widgets.js');
  expect(widgets).toContain("${error ? 'border-danger' : focusBorder(focusedBox === i)}");
  expect(widgets).toContain('onBlur={() => setFocusedBox((at) => (at === i ? -1 : at))}');
});
