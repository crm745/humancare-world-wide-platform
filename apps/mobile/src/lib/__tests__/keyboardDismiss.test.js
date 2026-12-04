/* global describe, test, expect, jest, __dirname */
// The bar at the bottom of a form goes back to its own place when the keyboard is dismissed (components/keyboard).
const fs = require('fs');
const path = require('path');
const { createKeyboardStore } = require('../../components/keyboard/keyboardStore');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8').split('\r\n').join('\n');
const CLOSED = { open: false, height: 0, top: Infinity };

function setup() {
  const handlers = {};
  const events = { addListener: jest.fn((name, callback) => { handlers[name] = callback; }) };
  const store = createKeyboardStore(events, () => 800);
  const changes = jest.fn();
  const off = store.subscribe(changes);
  const emit = (name, e) => handlers[name](e);
  return { store, events, emit, changes, off };
}
const KEYBOARD = { height: 300, screenY: 500 };

describe('what the store says through a keyboard\'s life', () => {
  test('before any keyboard: closed and hidden', () => {
    const { store } = setup();
    expect(store.get()).toEqual(CLOSED);
    expect(store.isHidden()).toBe(true);
  });
  test('it rides while closing, and is hidden only once the keyboard has finished', () => {
    const { store, emit } = setup();
    emit('keyboardWillShow', KEYBOARD);
    emit('keyboardDidShow', KEYBOARD);
    expect([store.get().open, store.isHidden()]).toEqual([true, false]);
    emit('keyboardWillHide');
    expect([store.get().open, store.isHidden()]).toEqual([false, false]);
    emit('keyboardDidHide');
    expect([store.get(), store.isHidden()]).toEqual([CLOSED, true]);
  });
  test('open and dismissed many times over: the same end every time', () => {
    const { store, emit } = setup();
    for (let i = 0; i < 25; i += 1) {
      emit('keyboardWillShow', KEYBOARD);
      emit('keyboardDidShow', KEYBOARD);
      emit('keyboardWillHide');
      emit('keyboardDidHide');
      expect([store.get(), store.isHidden()]).toEqual([CLOSED, true]);
    }
  });
  test('Android correcting itself with "did hide" ALONE still closes it', () => {
    const { store, emit } = setup();
    emit('keyboardWillShow', KEYBOARD);
    emit('keyboardDidHide');
    expect([store.get(), store.isHidden()]).toEqual([CLOSED, true]);
  });
  test('"did show" alone opens it', () => {
    const { store, emit } = setup();
    emit('keyboardDidShow', KEYBOARD);
    expect([store.get(), store.isHidden()]).toEqual([{ open: true, height: 300, top: 500 }, false]);
  });
  test('four listeners, attached once however many read; readers hear once per change', () => {
    const { store, events, emit, changes, off } = setup();
    store.get(); store.isHidden(); store.subscribe(() => {});
    expect(events.addListener).toHaveBeenCalledTimes(4);
    emit('keyboardWillShow', KEYBOARD);
    emit('keyboardDidShow', KEYBOARD);
    expect(changes).toHaveBeenCalledTimes(1);
    const open = store.get();
    emit('keyboardWillHide');
    const closing = store.get();
    emit('keyboardDidHide');
    expect(store.get()).toBe(closing); // only "hidden" changed: the state object is the same one
    expect(open).not.toBe(closing);
    off();
    emit('keyboardWillShow', KEYBOARD);
    expect(changes).toHaveBeenCalledTimes(3);
  });
});

describe('the bar', () => {
  test('it is switched off once the keyboard is hidden, which the library draws at exactly its closed place', () => {
    expect(read('components/keyboard/index.js')).toContain('<KeyboardStickyView enabled={!hidden} offset={stickyOffset(insets.bottom)}');
    const library = fs.readFileSync(path.join(__dirname, '../../../node_modules/react-native-keyboard-controller/src/components/KeyboardStickyView/index.tsx'), 'utf8');
    expect(library).toContain('translateY: enabled ? height.value + offset : closed');
  });
  test('the build without the native module always writes the transform, 0 included', () => {
    expect(read('components/keyboard/controller.js')).toContain('style={[style, { transform: [{ translateY: shift > 0 ? -shift : 0 }] }]}');
  });
  test('the request form\'s bar is this shared one', () => {
    expect(read('components/request/RequestFrame.js')).toContain('<KeyboardBar onLayout=');
  });
});
