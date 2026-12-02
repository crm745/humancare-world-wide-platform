/* global describe, test, expect, __dirname */
// The shared bottom Sheet (components/widgets.js) must sit at the BOTTOM of the screen. It used to rely on the class "justify-end" on KeyboardModalView, which
// renders react-native-keyboard-controller's KeyboardAvoidingView; NativeWind does not convert className for that component, so the class was dropped and the
// sheet appeared at the TOP. This project's Jest runs in node with no renderer, so the guard checks the source of the component (the way the other screens
// are checked): the anchoring must be inline style, which cannot be dropped, and the behaviours around it must still be wired.
const fs = require('fs');
const path = require('path');

const widgets = fs.readFileSync(path.join(__dirname, '../../components/widgets.js'), 'utf8');
const start = widgets.indexOf('export function Sheet(');
const end = widgets.indexOf('// A compact, centered picker');
const sheet = widgets.slice(start, end);

describe('Sheet is anchored to the bottom of the viewport', () => {
  test('the Sheet component was found', () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
  });

  test('the container pushes the sheet to the bottom with INLINE style, not a class that can be dropped', () => {
    expect(sheet).toContain("<KeyboardModalView style={{ justifyContent: 'flex-end'");
    expect(sheet).not.toMatch(/KeyboardModalView[^>]*className/); // the old, dropped "justify-end" class is gone
    expect(sheet).not.toContain('justify-end');
    expect(sheet).not.toMatch(/justifyContent:\s*'(center|flex-start)'/); // no top / centre positioning
  });

  test('it stays flex layout (so the keyboard avoidance padding still lifts it), not an absolute box pinned with bottom: 0', () => {
    const sheetView = sheet.slice(sheet.indexOf('className="bg-white px-5 pt-5"'), sheet.indexOf('className="mb-[18px]'));
    expect(sheetView).not.toMatch(/position:\s*'absolute'/);
  });

  test('full width, rounded top corners only', () => {
    expect(sheet).toContain("width: '100%'");
    expect(sheet).toContain('borderTopLeftRadius: 20');
    expect(sheet).toContain('borderTopRightRadius: 20');
    expect(sheet).not.toMatch(/borderBottom(Left|Right)Radius/);
  });

  test('the dimmed overlay covers the whole screen (inline absolute fill) and closes the sheet', () => {
    expect(sheet).toContain("<Pressable onPress={onClose} style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }} className=\"bg-navy/45\" />");
  });

  test('it slides up from the bottom when it opens', () => {
    expect(sheet).toContain('animationType="slide"');
    expect(sheet).toContain('transparent');
  });

  test('it respects the safe areas and follows the CURRENT window height (rotation, browser resize), not a value read once', () => {
    expect(sheet).toContain('paddingBottom: 24 + insets.bottom');
    expect(sheet).toContain('useWindowDimensions()');
    expect(sheet).toContain('windowHeight - insets.top - insets.bottom');
    expect(sheet).not.toContain('Dimensions.get(');
    expect(sheet).toContain('- keyboardHeight');
  });

  test('closing is unchanged: the hardware back, the backdrop and the X all call onClose; the content and the title are still rendered', () => {
    expect(sheet).toContain('onRequestClose={onClose}');
    expect(sheet).toContain('<Pressable onPress={onClose}');
    expect(sheet).toContain('<IconButton onPress={onClose}');
    expect(sheet).toContain('{title}');
    expect(sheet).toContain('{children}');
    expect(sheet).toContain('{...MODAL_EDGE_PROPS}');
    expect(sheet).toContain("direction: isRTL ? 'rtl' : 'ltr'");
  });

  test('the Sheet signature and its other callers are unchanged', () => {
    expect(sheet).toContain('export function Sheet({ visible, onClose, title, children, fit })');
  });
});
