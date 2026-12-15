/* global describe, test, expect, jest, beforeEach, __dirname */
// The Google Review bottom sheet and the card after it (components/review/GoogleReviewSheet.js, components/review/GoogleReviewInvite.js), as
// in the approved "google-review-final-flow" design: (1) the sheet opens by itself once, (2)/(3) closed any way -> the card at the very end of
// Tracking Details AND Request Details, (4) Google opened -> no sheet and no card on either screen.
// The components are RENDERED here: jest runs in plain Node with no React renderer, so a small hook runner keeps state between renders, runs
// effects, and turns JSX into plain { type, props } objects. The store, the rules and the URL table are the real ones. Dummy data only.
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');
const I18N = JSON.parse(fs.readFileSync(path.join(SRC, 'data/i18n.json'), 'utf8'));
const AIR_IN = 'https://g.page/r/Cb8Q8lCQUkM9EBM/review';

// ---- a tiny hook runner -------------------------------------------------------------------------------------------------
const mockRT = { current: null };
const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
const mockHooks = {
  slot(make) { const rt = mockRT.current; const k = rt.i++; if (!rt.slots[k]) rt.slots[k] = make(); return rt.slots[k]; },
  useState(init) {
    const rt = mockRT.current;
    const s = mockHooks.slot(() => ({ v: typeof init === 'function' ? init() : init }));
    return [s.v, (next) => { const v = typeof next === 'function' ? next(s.v) : next; if (Object.is(v, s.v)) return; s.v = v; rt.render(); }];
  },
  useEffect(fn, deps) {
    const rt = mockRT.current;
    const s = mockHooks.slot(() => ({ deps: undefined, cleanup: null, cleanups: true }));
    if (!deps || !same(s.deps, deps)) { s.deps = deps; rt.effects.push({ s, fn }); }
  },
  useMemo(fn, deps) { const s = mockHooks.slot(() => ({ deps: undefined })); if (!same(s.deps, deps)) { s.deps = deps; s.v = fn(); } return s.v; },
  useCallback(fn, deps) { return mockHooks.useMemo(() => fn, deps); },
  useRef(v) { return mockHooks.slot(() => ({ current: v })); },
};
function makeRuntime(Component, props, { focused = true } = {}) {
  const rt = { slots: [], i: 0, effects: [], rendering: false, dirty: false, tree: null, props, focused };
  rt.render = () => {
    if (rt.rendering) { rt.dirty = true; return; }
    rt.rendering = true;
    try {
      do {
        rt.dirty = false; mockRT.current = rt; rt.i = 0; rt.effects = [];
        rt.tree = Component(rt.props);
        const effects = rt.effects;
        for (const { s, fn } of effects) { if (s.cleanup) s.cleanup(); const c = fn(); s.cleanup = typeof c === 'function' ? c : null; }
      } while (rt.dirty);
    } finally { rt.rendering = false; }
  };
  rt.unmount = () => rt.slots.forEach((s) => { if (s && s.cleanups && s.cleanup) s.cleanup(); });
  rt.render();
  return rt;
}
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

const element = (type, props, key) => ({ type, props: props || {}, key });
const findAll = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((n) => findAll(n, pred, out)); return out; }
  if (pred(node)) out.push(node);
  findAll(node.props && node.props.children, pred, out);
  return out;
};
const textOf = (node) => (node == null || node === false ? '' : typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(textOf).join('') : textOf(node.props && node.props.children));
// Calls function components (the sheet body is a pure component) so their content can be searched.
const expand = (node) => {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== 'object') return node;
  if (typeof node.type === 'function') return expand(node.type(node.props));
  return { ...node, props: { ...node.props, children: expand(node.props.children) } };
};
const byId = (tree, id) => findAll(tree, (n) => n.props && n.props.testID === id)[0];

// ---- the modules, isolated with their mocks -----------------------------------------------------------------------------
const mockEnv = { open: jest.fn(async () => true), store: null, reduceMotion: false, focusCalls: [] };
function load() {
  let mods;
  jest.isolateModules(() => {
    jest.doMock('react', () => mockHooks);
    for (const m of ['nativewind/jsx-runtime', 'react-native-css-interop/jsx-runtime']) jest.doMock(m, () => ({ jsx: element, jsxs: element, Fragment: 'Fragment' }));
    for (const m of ['nativewind/jsx-dev-runtime', 'react-native-css-interop/jsx-dev-runtime']) jest.doMock(m, () => ({ jsxDEV: element, Fragment: 'Fragment' }));
    const value = (v) => ({ v, setValue() {}, stop() {}, start() {} });
    jest.doMock('react-native', () => ({
      Text: 'Text', View: 'View', Modal: 'Modal', Pressable: 'Pressable', Platform: { OS: 'ios', select: (o) => o.ios ?? o.default },
      Animated: { View: 'Animated.View', Value: function V(v) { return value(v); }, timing: () => ({ start() {}, stop() {} }), spring: () => ({ start() {} }), add: (a, b) => ({ add: [a, b] }) },
      PanResponder: { create: (config) => ({ panHandlers: { mock: true }, config }) },
      AccessibilityInfo: { setAccessibilityFocus: (n) => mockEnv.focusCalls.push(n) }, findNodeHandle: () => 77,
    }));
    jest.doMock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 20, left: 0, right: 0 }) }));
    jest.doMock('lucide-react-native', () => ({ ArrowUpRight: 'ArrowUpRight', Check: 'Check', SquarePen: 'SquarePen', X: 'X' }));
    jest.doMock('expo-router', () => ({ useFocusEffect: (cb) => mockHooks.useEffect(() => (mockRT.current.focused ? cb() : undefined), [mockRT.current.focused]) }));
    jest.doMock('../../state/AppContext', () => ({ useApp: () => ({ t: (k) => k, isRTL: !!mockRT.current.rtl }) }));
    jest.doMock('../../lib/useOpenLink', () => ({ useOpenLink: () => mockEnv.open }));
    jest.doMock('../../lib/googleReviewDevice', () => ({ reviewInviteStore: new Proxy({}, { get: (_o, k) => (...a) => mockEnv.store[k](...a) }) }));
    jest.doMock('../../components/SocialMarks', () => ({ GoogleMark: 'GoogleMark' }));
    jest.doMock('../../components/PressBox', () => ({ PressBox: 'PressBox' }));
    jest.doMock('../../components/ui', () => ({ Button: 'Button', Text: 'Text' }));
    jest.doMock('../../components/home/ServiceIcon', () => ({ ServiceIcon: 'ServiceIcon' }));
    jest.doMock('../../components/keyboard', () => ({ MODAL_EDGE_PROPS: {} }));
    jest.doMock('../../components/skeleton/hooks', () => ({ useReduceMotion: () => mockEnv.reduceMotion }));
    jest.doMock('../../components/request/DetailsParts', () => ({ FONT: { 400: 'r', 700: 'b', 800: 'x' }, WRAP: {} }));
    mods = {
      sheet: require('../../components/review/GoogleReviewSheet'),
      invite: require('../../components/review/GoogleReviewInvite'),
      sos: require('../sosOpen'),
      G: require('../googleReview'),
    };
  });
  return mods;
}
const M = load();

const HEAD = { serviceKey: 'ground', name: 'Ground Ambulance', reference: 'REQ-1001', date: '10 Dec 2026' };
const t = (k) => k;

describe('the sheet: frame 1 content, in order', () => {
  const body = (extra = {}) => M.sheet.GoogleReviewSheetBody({ t, isRTL: false, head: HEAD, onWrite: jest.fn(), onDismiss: jest.fn(), ...extra });
  test('handle, heading with X, the request card, the thank-you heading, the sentence, Write a Google Review, Maybe Later', () => {
    const tree = body();
    expect(tree.props.accessibilityViewIsModal).toBe(true);
    expect(findAll(tree, (n) => n.type === 'Text').map(textOf)).toEqual([
      'gr_sheet_title', 'Ground Ambulance', 'REQ-1001 · 10 Dec 2026', 'status_completed', 'gr_sheet_thanks', 'gr_sheet_text', 'gr_write', 'gr_later',
    ]);
    expect(byId(tree, 'google-review-sheet-title').props.accessibilityRole).toBe('header');
    expect(byId(tree, 'google-review-sheet-close').props.accessibilityLabel).toBe('country_picker_close'); // "Close" in every language
    const write = byId(tree, 'google-review-sheet-write');
    expect(findAll(write, (n) => typeof n.type === 'string' && ['SquarePen', 'ArrowUpRight'].includes(n.type)).map((n) => [n.type, n.props.size])).toEqual([['SquarePen', 18], ['ArrowUpRight', 16]]);
    expect(write.props.accessibilityLabel).toBe('gr_write');
    // nothing of the old feedback
    expect(JSON.stringify(tree)).not.toMatch(/star|rating|comment|submit|chip/i);
  });
  test('the design values', () => {
    const S = M.sheet.SHEET;
    expect(S).toMatchObject({ dim: '#0D234080', radius: 24, padX: 20, padTop: 10, gap: 14, handle: { width: 40, height: 5, radius: 3, color: '#D5DCE7' }, close: { size: 40, bg: '#EEF3FB', icon: '#5B6B84' } });
    expect(S.card).toMatchObject({ bg: '#F8FAFD', border: '#E4E9F2', radius: 16, tile: 42, tileRadius: 12, tileBg: '#EAEBF4' });
    expect(S).toMatchObject({ badge: { height: 26, bg: '#E0F5F4', fg: '#0B6564' }, button: { height: 52, radius: 14 }, later: { height: 48 } });
    const tree = body();
    expect(byId(tree, 'google-review-sheet-write').props.style({ pressed: false })).toMatchObject({ minHeight: 52, borderRadius: 14, backgroundColor: '#303A8F' });
    expect(byId(tree, 'google-review-sheet-later').props.style({ pressed: false }).minHeight).toBe(48);
    expect(byId(tree, 'google-review-sheet-close').props.style({ pressed: false })).toMatchObject({ width: 40, height: 40, borderRadius: 20 });
    expect(byId(tree, 'google-review-sheet-close').props.hitSlop).toBe(4); // 40 + 2 x 4 = a 48pt touch area
    expect(tree.props.style).toMatchObject({ borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 10, maxWidth: 560 });
  });
  test('the Completed badge wraps under the name on a narrow row instead of covering it', () => {
    const row = byId(body(), 'google-review-sheet-request');
    expect(row.props.style).toMatchObject({ flexDirection: 'row', flexWrap: 'wrap' });
    const [left, badge] = row.props.children;
    expect(left.props.style).toMatchObject({ flexGrow: 1, flexShrink: 1, minWidth: 0 });
    expect(badge.props.style).toMatchObject({ height: 26, flexShrink: 0 });
  });
  test('without a completion date: just the request number', () => {
    expect(findAll(body({ head: { ...HEAD, date: '' } }), (n) => n.type === 'Text').map(textOf)).toContain('REQ-1001');
  });
  test('Arabic: the sheet runs right to left and the external arrow is mirrored', () => {
    const rtl = body({ isRTL: true });
    expect(rtl.props.style.direction).toBe('rtl');
    expect(byId(rtl, 'google-review-sheet-arrow').props.style).toEqual({ transform: [{ scaleX: -1 }] });
    expect(byId(body(), 'google-review-sheet-arrow').props.style).toBeNull();
  });
});

describe('the sheet: every way to close it is the same "dismiss"', () => {
  const mountSheet = (onDismiss, onWrite = jest.fn()) => makeRuntime(M.sheet.GoogleReviewSheet, { visible: true, t, isRTL: false, head: HEAD, onWrite, onDismiss });
  test('Maybe Later, X, the dimmed area, Android Back and a swipe down', () => {
    const onDismiss = jest.fn();
    const rt = mountSheet(onDismiss);
    const modal = expand(rt.tree);
    expect(modal.type).toBe('Modal');
    expect(modal.props).toMatchObject({ visible: true, transparent: true, animationType: 'fade' });
    modal.props.onRequestClose(); // Android Back
    byId(modal, 'google-review-sheet-backdrop').props.onPress();
    byId(modal, 'google-review-sheet-close').props.onPress();
    byId(modal, 'google-review-sheet-later').props.onPress();
    const sheet = byId(modal, 'google-review-sheet');
    expect(modal.props.children.props.style.backgroundColor).toBe('#0D234080');
    // the drag: a short pull springs back, a long pull or a flick closes
    expect(sheet.props.mock).toBe(true); // the drag handlers are on the sheet itself
    expect(sheet).toBeTruthy();
    expect(onDismiss).toHaveBeenCalledTimes(4);
    const responder = M.sheet && rt.slots.find((s) => s && s.v && s.v.config);
    responder.v.config.onPanResponderRelease({}, { dy: 30, vy: 0.1 });
    expect(onDismiss).toHaveBeenCalledTimes(4);
    responder.v.config.onPanResponderRelease({}, { dy: 120, vy: 0.2 });
    expect(onDismiss).toHaveBeenCalledTimes(5);
  });
  test('Reduce Motion: no slide, only the fade (the source)', () => {
    const src = read('components/review/GoogleReviewSheet.js');
    expect(src).toContain('if (reduceMotion) { enter.setValue(0); return undefined; }');
    expect(src).toContain('animationType="fade"');
  });
  test('the screen reader is moved to the heading when it opens', async () => {
    mockEnv.focusCalls.length = 0;
    jest.useFakeTimers();
    const rt = mountSheet(jest.fn());
    rt.slots.find((x) => x && Object.prototype.hasOwnProperty.call(x, 'current') && x.current === null).current = {}; // the heading, as a renderer would attach it
    jest.advanceTimersByTime(400);
    jest.useRealTimers();
    expect(mockEnv.focusCalls).toEqual([77]);
  });
});

// ---- the whole flow, on two screens sharing one store ------------------------------------------------------------------
const memory = () => { const map = new Map(); return { map, getItem: async (k) => (map.has(k) ? map.get(k) : null), setItem: async (k, v) => { map.set(k, v); } }; };
const REQUEST = (over = {}) => ({ id: 101, referenceNumber: 'REQ-1101', serviceType: 'Ground Ambulance', serviceKey: 'ground', status: 'completed', country: 'India', origin: 'Mumbai', destination: 'Delhi', documents: [], events: [], ...over });
const screen = (request, opts) => makeRuntime(M.invite.GoogleReviewInvite, { request }, opts);
const card = (rt) => findAll(rt.tree, (n) => n.type === M.invite.GoogleReviewCardView)[0] || null;
const sheetEl = (rt) => findAll(rt.tree, (n) => n.type === M.sheet.GoogleReviewSheet)[0];
const sheetUp = (rt) => sheetEl(rt).props.visible === true;

describe('the flow, as in the four frames', () => {
  let storage;
  beforeEach(() => {
    storage = memory();
    mockEnv.store = M.G.createInviteStore({ storage, getUserId: async () => 'patient:demo-1', now: () => new Date('2026-12-15T09:30:00.000Z') });
    mockEnv.open = jest.fn(async () => true);
  });

  test('frame 1: a completed request with an approved page opens the sheet by itself, once; no card behind it', async () => {
    const tracking = screen(REQUEST());
    await flush();
    expect(sheetUp(tracking)).toBe(true);
    expect(card(tracking)).toBeNull();
    expect(sheetEl(tracking).props.head).toMatchObject({ serviceKey: 'ground', reference: 'REQ-1101' });
    // the other screen, opened after it in the same session, does not open a second sheet
    const details = screen(REQUEST());
    await flush();
    expect(sheetUp(details)).toBe(false);
  });
  test('no sheet and no card: not completed, cancelled, or no approved page', async () => {
    for (const request of [REQUEST({ status: 'in_progress' }), REQUEST({ status: 'cancelled' }), REQUEST({ serviceKey: 'marine' }), REQUEST({ country: 'United States' })]) {
      const rt = screen(request);
      await flush();
      expect({ id: request.status + request.serviceKey + request.country, sheet: sheetUp(rt), card: card(rt) }).toEqual({ id: request.status + request.serviceKey + request.country, sheet: false, card: null });
    }
  });
  test('frames 2 and 3: closing it shows the card LAST on both screens, and the sheet never opens by itself again', async () => {
    const tracking = screen(REQUEST());
    const details = screen(REQUEST(), { focused: false }); // Request Details underneath, in the stack
    await flush();
    expect(sheetUp(tracking)).toBe(true);
    expect(sheetUp(details)).toBe(false); // never from a screen that is not in front
    await sheetEl(tracking).props.onDismiss();
    await flush();
    expect(sheetUp(tracking)).toBe(false);
    expect(card(tracking)).not.toBeNull();
    expect(card(details)).not.toBeNull(); // the other screen heard it
    expect(JSON.parse(storage.map.get('hc_review_invite:patient:demo-1:101'))).toEqual({ status: 'dismissed', at: '2026-12-15T09:30:00.000Z' });
    // a later visit, even a new app session (a fresh store reading the same phone), shows the card and no sheet
    mockEnv.store = M.G.createInviteStore({ storage, getUserId: async () => 'patient:demo-1' });
    const again = screen(REQUEST());
    await flush();
    expect(sheetUp(again)).toBe(false);
    expect(card(again)).not.toBeNull();
  });
  test('the card has only "Write a Google Review" (no Maybe Later), and keeps its design', () => {
    const view = M.invite.GoogleReviewCardView({ t, onWrite: jest.fn() });
    expect(findAll(view, (n) => n.type === 'Text').map(textOf)).toEqual(['gr_invite_title', 'gr_invite_text']);
    expect(findAll(view, (n) => n.type === 'Button').map((b) => b.props.title)).toEqual(['gr_write']);
    expect(findAll(view, (n) => n.type === 'GoogleMark')).toHaveLength(1);
    expect(JSON.stringify(view)).not.toContain('gr_later');
  });
  test('frame 4: Write a Google Review from the sheet opens the exact page; then no sheet and no card on either screen', async () => {
    const tracking = screen(REQUEST());
    const details = screen(REQUEST(), { focused: false });
    await flush();
    await sheetEl(tracking).props.onWrite();
    await flush();
    expect(mockEnv.open).toHaveBeenCalledWith(AIR_IN);
    expect(sheetUp(tracking)).toBe(false);
    expect([card(tracking), card(details)]).toEqual([null, null]);
    expect(JSON.parse(storage.map.get('hc_review_invite:patient:demo-1:101')).status).toBe('opened');
  });
  test('frame 4 from the card: after a dismissal, Write a Google Review hides the card on both screens', async () => {
    await mockEnv.store.remember(101, 'dismissed');
    const tracking = screen(REQUEST());
    const details = screen(REQUEST());
    await flush();
    expect([!!card(tracking), !!card(details)]).toEqual([true, true]);
    await card(details).props.onWrite();
    await flush();
    expect([card(tracking), card(details)]).toEqual([null, null]);
  });
  test('the page could not open: nothing is marked opened, the sheet stays', async () => {
    mockEnv.open = jest.fn(async () => false);
    const tracking = screen(REQUEST());
    await flush();
    await sheetEl(tracking).props.onWrite();
    await flush();
    expect(sheetUp(tracking)).toBe(true);
    expect(storage.map.has('hc_review_invite:patient:demo-1:101')).toBe(false);
  });
  test('different requests have their own answers', async () => {
    const one = screen(REQUEST());
    await flush();
    await sheetEl(one).props.onDismiss();
    const two = screen(REQUEST({ id: 202, referenceNumber: 'REQ-1202' }));
    await flush();
    expect(sheetUp(two)).toBe(true);
    expect(card(two)).toBeNull();
  });
  test('never on top of an SOS dialog: it waits until SOS closes', async () => {
    const release = M.sos.holdSosOpen();
    const rt = screen(REQUEST());
    await flush();
    expect(sheetUp(rt)).toBe(false);
    release();
    await flush();
    expect(sheetUp(rt)).toBe(true);
  });
});

describe('where it sits, and what it never shares the screen with', () => {
  test('LAST on Request Details: after patient, trip, medical, invoices and documents', () => {
    const src = read('app/request-details.js');
    const reveal = src.slice(src.indexOf('<Reveal'), src.indexOf('</Reveal>'));
    const at = reveal.indexOf('<GoogleReviewInvite request={request} />');
    expect(at).toBeGreaterThan(-1);
    for (const before of ['<StatusCard', 'view.patient.titleKey', "t('rd_trip')", '<Medical ', '<InvoicesSection', '<AdditionalDocuments']) expect({ before, earlier: reveal.indexOf(before) < at }).toEqual({ before, earlier: true });
    expect(reveal.slice(at).replace('<GoogleReviewInvite request={request} />', '').trim()).toBe('');
    expect(src.match(/<GoogleReviewInvite/g)).toHaveLength(1);
  });
  test('LAST on Tracking Details: after the whole tracking content (banner, Progress and the rest)', () => {
    const src = read('app/request-tracking.js');
    const reveal = src.slice(src.indexOf('<Reveal'), src.indexOf('</Reveal>'));
    expect(reveal.indexOf('<TrackingDetails ')).toBeLessThan(reveal.indexOf('<GoogleReviewInvite'));
    expect(reveal.slice(reveal.indexOf('<GoogleReviewInvite')).replace(/<GoogleReviewInvite[^>]*\/>/, '').trim()).toBe('');
  });
  test('SOS is unchanged except for telling others it is open', () => {
    const sos = read('components/sos/SosModal.js');
    expect(sos).toContain('useEffect(() => (visible ? holdSosOpen() : undefined), [visible]);');
    const S = M.sos;
    const a = S.holdSosOpen(); const b = S.holdSosOpen();
    expect(S.isSosOpen()).toBe(true);
    a(); a(); // releasing twice is harmless
    expect(S.isSosOpen()).toBe(true);
    b();
    expect(S.isSosOpen()).toBe(false);
  });
  test('there is no Patient Feedback prompt left to collide with (it was removed; the flag no longer exists)', () => {
    const files = ['app/request-details.js', 'app/request-tracking.js', 'components/review/GoogleReviewInvite.js', 'components/review/GoogleReviewSheet.js'];
    for (const f of files) expect(read(f)).not.toMatch(/PATIENT_FEEDBACK_ENABLED|FeedbackEntry|request-feedback/);
    expect(fs.existsSync(path.join(SRC, 'lib/feedback.js'))).toBe(false);
  });
  test('all six languages have the sheet\'s words', () => {
    for (const lang of ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN']) {
      for (const key of ['gr_sheet_title', 'gr_sheet_thanks', 'gr_sheet_text', 'gr_write', 'gr_later', 'status_completed', 'country_picker_close']) {
        expect({ lang, key, ok: typeof I18N[lang][key] === 'string' && I18N[lang][key].trim() !== '' }).toEqual({ lang, key, ok: true });
      }
    }
  });
});
