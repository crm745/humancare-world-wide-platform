/* global describe, test, expect, jest, afterEach, __dirname */
// The refined Tracking Details ticket banner (components/tracking/TrackingTicketBanner.js, lib/trackingTicketBanner.js): every service, the route and no-route
// layouts, the plain route line (no icon on it, none beside a location), the status dot, the spoken summary, right to left, and what is no longer shown. Made-up requests only.
const fs = require('fs');
const path = require('path');
const i18n = require('../../data/i18n.json');
const { translate } = require('../translate');
const TB = require('../trackingTicketBanner');
const { BANNER_SERVICES } = require('../trackingBannerConfig');
const { buildTrackingDetails } = require('../trackingDetailsView');

const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const tr = (lang) => (key, values) => translate(i18n, lang, key, values);
const t = tr('EN');
const read = (relative) => fs.readFileSync(path.join(__dirname, relative), 'utf8').replace(/\r\n/g, '\n');
const banner = read('../../components/tracking/TrackingTicketBanner.js');
const code = banner.replace(/\/\/[^\n]*/g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, ''); // without its comments
const details = read('../../components/tracking/TrackingDetails.js');

const NOW = Date.parse('2026-11-15T02:00:00');
const ev = (stage, occurredAt) => ({ id: 1, caseId: 3, stage, note: 'dummy', occurredAt });
const request = (extra) => ({
  id: 7, referenceNumber: 'REQ-1001', serviceType: 'Ground Ambulance', serviceKey: 'ground', status: 'in_progress', reviewStatus: null,
  createdAt: '2026-11-13T12:07:00', origin: 'Mumbai, Maharashtra, India', destination: 'Delhi, Delhi, India', originCityName: 'Mumbai', destinationCityName: 'Delhi',
  case: { id: 3, status: 'in_progress', stageEvents: [ev('submitted', '2026-11-13T12:07:00'), ev('in_progress', '2026-11-15T01:22:00')], documents: [] }, ...extra,
});
const noRoute = (extra) => request({ origin: 'Andheri West, Mumbai', destination: '', originCityName: null, destinationCityName: null, ...extra });
const view = (r, opts = {}) => TB.ticketBannerView(buildTrackingDetails(r, opts.t || t), { t: opts.t || t, rtl: !!opts.rtl, nowMs: NOW });

describe('every service gets the banner', () => {
  test.each(Object.keys(BANNER_SERVICES))('%s: with a route and without one', (key) => {
    const routed = view(request({ serviceKey: key, serviceType: key }));
    expect(routed).toMatchObject({ route: true, from: 'Mumbai', to: 'Delhi', location: '', showChipLabel: true });
    expect(routed.label).toContain('REQ-1001');
    const place = view(noRoute({ serviceKey: key, serviceType: key }));
    expect(place).toMatchObject({ route: false, location: 'Andheri West, Mumbai', showChipLabel: true });
  });
  test('the component draws the chip and the big icon from the service\'s own icon, in the brand blue', () => {
    expect(banner).toContain('<ServiceIcon serviceKey={d.chipIcon} size={16} color={BRAND} fill={BRAND} fillOpacity={0.12} />');
    expect(banner).toContain('const BRAND = COLORS.primary;');
    // the chip's icon is the only one: no icon on the route line, no icon circle beside a location
    expect((code.match(/<ServiceIcon\b/g) || []).length).toBe(1);
    expect(code).not.toMatch(/IconBubble|BUBBLE|BADGE/);
  });
});

describe('route and no-route layouts', () => {
  test('a route: FROM / TO labels and both cities', () => {
    expect(banner).toMatch(/\{v\.route \? \(\s*<View>\s*<CityMeasure which="from"/);
    expect(banner).toMatch(/\) : \(\s*\/\/[^\n]*\n\s*<View testID="ticket-route" style=\{\{ gap: 2, opacity: layout\.ready \? 1 : 0 \}\}>/);
    expect(banner).toContain("{t('lbl_from')}");
    expect(banner).toContain("{t('lbl_to')}");
  });
  test('no route: LOCATION over the place, across the full width (no icon circle beside it); a long place wraps', () => {
    expect(banner).toContain("{t('lbl_location')}");
    expect(banner).toContain(`<View testID="ticket-place" style={{ alignItems: 'flex-start', gap: 4 }}>`);
    const long = 'Flat 12, Sunshine Residency, Lokhandwala Complex, Andheri West, Mumbai';
    expect(view(noRoute({ serviceKey: 'homecare', serviceType: 'Home Healthcare Services', origin: long })).location).toBe(long);
  });
  test('no route and no location: the title the banner used before (the service\'s name), the chip shows only its icon', () => {
    const v = view(noRoute({ serviceKey: 'homecare', serviceType: 'Home Healthcare Services', origin: '' }));
    expect(v).toMatchObject({ route: false, location: '', title: 'Home Healthcare', showChipLabel: false });
    expect(banner).toContain('<Text testID="ticket-title"');
  });
  test('one city only is not a route', () => {
    expect(view(request({ destination: '', destinationCityName: null })).route).toBe(false);
  });
});

describe('the route line', () => {
  test('a plain 2px dashed line (white at 45%) between a filled 10px dot at the start and a 10px ring at the end', () => {
    expect(banner).toContain('const DOT = 10;');
    expect(banner).toContain('stroke="rgba(255,255,255,0.45)" strokeWidth={2} strokeDasharray="5 4"');
    expect(banner).toContain(`<View testID="ticket-route-start" style={{ position: 'absolute', top: 0, [from]: 0, width: DOT, height: DOT, borderRadius: DOT / 2, backgroundColor: '#FFFFFF' }} />`);
    expect(banner).toContain(`<View testID="ticket-route-end" style={{ position: 'absolute', top: 0, [to]: 0, width: DOT, height: DOT, borderRadius: DOT / 2, borderWidth: 2, borderColor: '#FFFFFF' }} />`);
  });
  test('no icon and no progress on the line', () => {
    expect(code).not.toMatch(/ticket-route-icon|ticket-route-solid|progress|pct\b/);
    expect(TB.routeProgress).toBeUndefined();
    expect(Object.keys(view(request()))).not.toContain('progress');
    expect(banner).toContain('<RouteLine rtl={isRTL} />');
  });
  test('the line keeps at least 48 of the row', () => {
    expect(banner).toContain("...(stacked ? { alignSelf: 'stretch' } : { flex: 1, flexShrink: 0 }), minWidth: ROUTE_LINE_MIN");
    expect(TB.ROUTE_LINE_MIN).toBe(48);
  });
});

describe('status and updated', () => {
  test('the dot colours', () => {
    expect(TB.statusDotColor('submitted')).toBe('#C9CEF0');
    expect(TB.statusDotColor('in_progress')).toBe('#F2A93B');
    expect(TB.statusDotColor('completed')).toBe('#34D399');
    expect(TB.statusDotColor('cancelled')).toBe('#EEF1F6'); // the light tone of the app's own Cancelled pill
    expect(TB.statusDotColor('something_new')).toBe('#EEF1F6');
  });
  test('the status label and the relative time come from the existing keys', () => {
    const v = view(request());
    expect(v.status).toEqual({ label: 'In Progress', dot: '#F2A93B' });
    expect(v.updated).toBe('38 min ago');
  });
  test('two columns only: STATUS and UPDATED', () => {
    expect(banner).toContain("{t('lbl_status')}");
    expect(banner).toContain("{t('tb_col_updated')}");
    expect(banner).not.toMatch(/tb_col_pickup|tb_col_date/);
  });
});

describe('what the refined banner no longer shows', () => {
  test('no picture, no pickup date, no step', () => {
    expect(code).not.toMatch(/<Image\b|bannerImage|PICTURES|require\(/);
    expect(code).not.toMatch(/serviceDate|pickup|currentTitle|d\.steps|d\.index/i);
    const v = view(request({ preferredDate: '2026-12-10' }));
    expect(JSON.stringify(v)).not.toMatch(/Dec|pickup/i);
  });
});

describe('nothing is cut', () => {
  test('long city names wrap: no text has a line limit, and the cities take the widths and sizes the route layout gives them', () => {
    expect(banner).not.toMatch(/numberOfLines|adjustsFontSizeToFit|ellipsizeMode/);
    expect(banner).toContain('<Text testID="ticket-from" style={cityStyle(layout.from, start)}>{v.from}</Text>');
    expect(banner).toContain('<Text testID="ticket-to" style={cityStyle(layout.to, end)}>{v.to}</Text>');
    expect(banner).toContain("return [CITY, size, { flexShrink: 0, maxWidth: city.maxWidth || '100%', textAlign: align }];");
    const v = view(request({ originCityName: 'Thiruvananthapuram', destinationCityName: 'Visakhapatnam' }));
    expect(v.from).toBe('Thiruvananthapuram');
    expect(v.to).toBe('Visakhapatnam');
  });
  test('large text (130% and up, read from the one-line request number\'s height): the route and the bottom columns are stacked', () => {
    expect(TB.isLargeText(0)).toBe(false); // not measured yet
    expect(TB.isLargeText(18)).toBe(false);
    expect(TB.isLargeText(22)).toBe(false); // about 122%
    expect(TB.isLargeText(18 * 1.3)).toBe(true); // the layout height is not rounded
    expect(TB.isLargeText(36)).toBe(true); // 200%, the largest Android size
    expect(banner).toContain("const layout = routeLayout({ row: size.row, from: measured('from', v.from), to: measured('to', v.to), large });");
    expect(banner).toContain('const stacked = v.route && layout.stacked;');
    expect(banner).toContain('<RouteLine rtl={isRTL} stacked />');
    expect(banner).toContain("flexDirection: large ? 'column' : 'row'");
    // stacked, a city (or the location) is held to the row's width, so even one very long word wraps inside the card
    expect(banner).toContain('<Text testID="ticket-from" style={cityStyle(layout.from, start)}>');
    for (const id of ['ticket-location', 'ticket-title']) expect(banner).toContain(`<Text testID="${id}" style={[PLACE, { maxWidth: '100%', textAlign: start }]}>`);
  });
  test('the request number never shrinks; it goes under the chip when the row does not fit, with no divider before it', () => {
    expect(banner).toContain("flexWrap: 'wrap'");
    expect(banner).toContain('<Text testID="ticket-reference" onLayout={measureReference} style={{ flexShrink: 0');
    expect(banner).toContain('{wrapped ? null : <View testID="ticket-divider"');
    // 296 wide row: a 140 chip + 21 + a 70 number fits; a 240 chip does not
    expect(TB.ticketTopRowWrapped({ row: 296, chip: 140, reference: 70 })).toBe(false);
    expect(TB.ticketTopRowWrapped({ row: 296, chip: 240, reference: 70 })).toBe(true);
    expect(TB.ticketTopRowWrapped({ row: 0, chip: 240, reference: 70 })).toBe(false); // not measured yet
  });
});

describe('right to left', () => {
  test('the texts start on the right; the line box is left to right with its positions mirrored', () => {
    expect(banner).toContain("const start = isRTL ? 'right' : 'left';");
    expect(banner).toMatch(/testID="ticket-route-line" style=\{\{.*minWidth: ROUTE_LINE_MIN, height: DOT, direction: 'ltr' \}\}/);
    expect(banner).toContain("const to = rtl ? 'left' : 'right';");
  });
  test('icons are never mirrored', () => {
    expect(banner).not.toMatch(/scaleX/);
  });
  test('Arabic: the cities and the summary in Arabic', () => {
    const v = view(request(), { t: tr('AR'), rtl: true });
    expect(v.route).toBe(true);
    expect(v.label).toMatch(/[؀-ۿ]/);
  });
});

describe('screen readers and languages', () => {
  test('one summary, icons decorative', () => {
    expect(view(request()).label).toBe('Ground Ambulance, REQ-1001, from Mumbai to Delhi, status In Progress, updated 38 minutes ago');
    expect(banner).toContain('accessible accessibilityRole="summary" accessibilityLabel={v.label}');
    expect(banner).toContain("const hidden = { accessible: false, importantForAccessibility: 'no-hide-descendants', pointerEvents: 'none' };");
  });
  test('no route: the location is spoken', () => {
    expect(view(noRoute({ serviceKey: 'homecare', serviceType: 'Home Healthcare Services', referenceNumber: 'REQ-1051' })).label)
      .toBe('Home Healthcare, REQ-1051, Location: Andheri West, Mumbai, status In Progress, updated 38 minutes ago');
  });
  test.each(LANGS)('%s has every label', (lang) => {
    for (const key of ['lbl_from', 'lbl_to', 'lbl_location', 'lbl_status', 'tb_col_updated', 'tb_a11y_route', 'tb_a11y_status', 'tb_a11y_updated']) {
      expect({ lang, key, ok: typeof i18n[lang][key] === 'string' && i18n[lang][key].length > 0 }).toEqual({ lang, key, ok: true });
    }
  });
});

describe('Tracking Details uses the new banner', () => {
  test('the one line; the old banner is retired (its file is gone and the TODO about it is resolved)', () => {
    expect(details).toContain("import TrackingTicketBanner from './TrackingTicketBanner';");
    expect(details).toContain('<TrackingTicketBanner d={d} />');
    expect(details).not.toMatch(/<TrackingBanner\b|from '\.\/TrackingBanner'/);
    expect(details).not.toMatch(/TODO\(after the merge\)/);
    expect(fs.existsSync(path.join(__dirname, '../../components/tracking/TrackingBanner.js'))).toBe(false);
    // lib/trackingBannerImages.js is kept: the tracking details view still imports it
    expect(read('../trackingDetailsView.js')).toContain("import { bannerImageFor } from './trackingBannerImages';");
  });
});

// Widths measured in the browser (Inter 800 at 24 px; Arabic in the system font), on a 360 dp phone: the route row is 296 wide.
describe('long city names: a word is never broken', () => {
  const ROW = 296;
  const room = ROW - TB.ROUTE_LINE_MIN - TB.ROUTE_GAP * 2;
  // a city never gets less than its longest word (at the size it is shown), so it can only wrap between words
  const wordKeptWhole = (layout, from, to) => {
    for (const [c, m] of [[layout.from, from], [layout.to, to]]) {
      if (c.maxWidth !== null) expect(c.maxWidth).toBeGreaterThanOrEqual(Math.floor(m.word * c.scale));
      else expect(m.word * c.scale).toBeLessThanOrEqual(ROW);
    }
  };
  test('Arabic at 360 dp: "ثيروفانانثابورام" / "لكهنؤ" sit side by side, each on one line, full size', () => {
    const from = { full: 115.4, word: 115.4 };
    const to = { full: 40.1, word: 40.1 };
    const layout = TB.routeLayout({ row: ROW, from, to });
    expect(layout).toMatchObject({ ready: true, stacked: false, from: { scale: 1 }, to: { scale: 1 } });
    expect(layout.from.maxWidth).toBeGreaterThanOrEqual(from.full);
    expect(layout.to.maxWidth).toBeGreaterThanOrEqual(to.full);
    expect(layout.from.maxWidth + layout.to.maxWidth).toBeLessThanOrEqual(room);
  });
  test('English at 360 dp: "Thiruvananthapuram" (one 252 px word) cannot sit beside "Lucknow" even at 85%, so the route is stacked, full size', () => {
    const from = { full: 252, word: 252 };
    const to = { full: 107.9, word: 107.9 };
    expect((from.word + to.word) * TB.CITY_MIN_SCALE).toBeGreaterThan(room);
    const layout = TB.routeLayout({ row: ROW, from, to });
    expect(layout).toMatchObject({ stacked: true, from: { maxWidth: null, scale: 1 }, to: { maxWidth: null, scale: 1 } });
    wordKeptWhole(layout, from, to);
  });
  test('largest font (200%): stacked; the Arabic name fits whole at full size, the English one-word name shrinks just enough to stay whole', () => {
    const ar = TB.routeLayout({ row: ROW, from: { full: 230.8, word: 230.8 }, to: { full: 80.2, word: 80.2 }, large: true });
    expect(ar).toMatchObject({ stacked: true, from: { scale: 1 }, to: { scale: 1 } });
    const en = TB.routeLayout({ row: ROW, from: { full: 504, word: 504 }, to: { full: 215.7, word: 215.7 }, large: true });
    expect(en.stacked).toBe(true);
    expect(en.from.scale).toBeCloseTo((ROW - 2) / 504, 3); // about 58%: below 85% only because one word is wider than the whole row
    expect(en.to.scale).toBe(1);
    wordKeptWhole(en, { word: 504 }, { word: 215.7 });
  });
  test('the longer city gets more of the row (not a fixed half), and wraps between its words only', () => {
    const from = { full: 200, word: 120 }; // two words
    const to = { full: 60, word: 60 };
    const layout = TB.routeLayout({ row: ROW, from, to });
    expect(layout.stacked).toBe(false);
    expect(layout.from.maxWidth).toBeGreaterThan(layout.to.maxWidth);
    expect(layout.from.maxWidth).toBeGreaterThan(room / 2);
    expect(layout.from.maxWidth + layout.to.maxWidth).toBeLessThanOrEqual(room);
    wordKeptWhole(layout, from, to);
  });
  test('before wrapping is not enough, the cities shrink, to 85% at the least', () => {
    const from = { full: 150, word: 150 };
    const to = { full: 110, word: 110 };
    const layout = TB.routeLayout({ row: ROW, from, to });
    expect(layout.stacked).toBe(false);
    expect(layout.from.scale).toBeLessThan(1);
    expect(layout.from.scale).toBeGreaterThanOrEqual(TB.CITY_MIN_SCALE);
    wordKeptWhole(layout, from, to);
  });
  test('any widths: never a word cut, never below 85% side by side, and the line always keeps 48', () => {
    for (let a = 20; a <= 600; a += 23) {
      for (let b = 20; b <= 600; b += 29) {
        const from = { full: a, word: Math.max(20, a * 0.6) };
        const to = { full: b, word: b };
        const layout = TB.routeLayout({ row: ROW, from, to });
        wordKeptWhole(layout, from, to);
        if (!layout.stacked) {
          expect(layout.from.scale).toBeGreaterThanOrEqual(TB.CITY_MIN_SCALE);
          expect(layout.from.maxWidth + layout.to.maxWidth).toBeLessThanOrEqual(room);
        }
      }
    }
  });
  test('not measured yet: nothing decided (the row stays invisible for that moment)', () => {
    expect(TB.routeLayout({ row: 0, from: { full: 0, word: 0 }, to: { full: 0, word: 0 } })).toMatchObject({ ready: false });
    expect(banner).toContain("opacity: layout.ready ? 1 : 0");
  });
  test('the words are split at spaces only, and measured by invisible copies screen readers skip', () => {
    expect(TB.cityWords('  New   Delhi ')).toEqual(['New', 'Delhi']);
    expect(TB.cityWords('ثيروفانانثابورام')).toEqual(['ثيروفانانثابورام']);
    expect(banner).toContain('<View {...hidden} aria-hidden testID="ticket-measure"');
  });
});

// ---- The component itself, rendered (behaviour, not its source text) ----------------------------------------------------------------
// jest here runs in plain Node with no React renderer (jest.config.js), so the banner is rendered by a small hook runner: useState / useMemo / useEffect keep their
// values between renders, a state change renders again, and unmounting runs the effects' clean-ups. JSX becomes plain { type, props } objects, and the native
// pieces (View, Text, the gradient, the SVG) are names. The mocks are scoped to these tests only (jest.isolateModules + jest.doMock).
const mockRuntime = { current: null };
function loadRenderedBanner() {
  let Banner;
  let ServiceIconStub;
  jest.isolateModules(() => {
    const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, n) => Object.is(x, b[n]));
    const slot = (make) => { const rt = mockRuntime.current; const k = rt.i++; if (!rt.slots[k]) rt.slots[k] = make(); return rt.slots[k]; };
    jest.doMock('react', () => ({
      useState: (init) => {
        const s = slot(() => ({ v: typeof init === 'function' ? init() : init }));
        const rt = mockRuntime.current;
        return [s.v, (next) => { const v = typeof next === 'function' ? next(s.v) : next; if (Object.is(v, s.v)) return; s.v = v; if (rt.mounted) rt.render(); }];
      },
      useMemo: (fn, deps) => { const s = slot(() => ({ deps: null })); if (!same(s.deps, deps)) { s.deps = deps; s.v = fn(); } return s.v; },
      useEffect: (fn, deps) => { const s = slot(() => ({ deps: null, first: true })); if (s.first || deps === undefined || !same(s.deps, deps)) { s.first = false; s.deps = deps; mockRuntime.current.effects.push({ s, fn }); } },
    }));
    const element = (type, props, key) => ({ type, props: props || {}, key });
    jest.doMock('nativewind/jsx-runtime', () => ({ jsx: element, jsxs: element, Fragment: 'Fragment' }));
    jest.doMock('nativewind/jsx-dev-runtime', () => ({ jsxDEV: element, Fragment: 'Fragment' }));
    // (babel-preset-expo with jsxImportSource 'nativewind' compiles JSX to react-native-css-interop's runtime)
    jest.doMock('react-native-css-interop/jsx-runtime', () => ({ jsx: element, jsxs: element, Fragment: 'Fragment' }));
    jest.doMock('react-native-css-interop/jsx-dev-runtime', () => ({ jsxDEV: element, Fragment: 'Fragment' }));
    jest.doMock('react-native', () => ({ View: 'View', Text: 'Text', Platform: { OS: 'ios', select: (o) => o.ios ?? o.default } }));
    jest.doMock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
    jest.doMock('react-native-svg', () => ({ __esModule: true, default: 'Svg', Circle: 'Circle', Defs: 'Defs', Line: 'Line', RadialGradient: 'RadialGradient', Stop: 'Stop' }));
    jest.doMock('../../state/AppContext', () => ({ useApp: () => mockRuntime.current.app }));
    ServiceIconStub = function ServiceIcon() { return null; };
    jest.doMock('../../components/home/ServiceIcon', () => ({ ServiceIcon: ServiceIconStub }));
    jest.doMock('../../components/request/DetailsParts', () => ({ FONT: { 400: 'r', 500: 'm', 600: 's', 700: 'b', 800: 'x' } }));
    Banner = require('../../components/tracking/TrackingTicketBanner').default;
  });
  return { Banner, ServiceIconStub };
}

// Mount the banner for `d`: returns the latest tree, how many times it rendered, and unmount().
function mountBanner(d, { lang = 'EN', rtl = false } = {}) {
  const { Banner, ServiceIconStub } = loadRenderedBanner();
  const rt = { slots: [], i: 0, effects: [], renders: 0, mounted: false, tree: null, app: { t: tr(lang), isRTL: rtl, lang } };
  rt.render = () => {
    mockRuntime.current = rt;
    rt.i = 0;
    rt.effects = [];
    rt.tree = Banner({ d });
    rt.renders += 1;
    for (const { s, fn } of rt.effects) { if (typeof s.cleanup === 'function') s.cleanup(); s.cleanup = fn(); }
  };
  rt.render();
  rt.mounted = true;
  rt.unmount = () => { rt.mounted = false; for (const s of rt.slots) if (s && typeof s.cleanup === 'function') { s.cleanup(); s.cleanup = null; } };
  rt.ServiceIcon = ServiceIconStub;
  return rt;
}

// Every piece of text the tree puts on screen (children only: the invisible measuring copies pass their text as a prop, and are not counted).
function textsOf(node, out = []) {
  if (node == null || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
  if (Array.isArray(node)) { node.forEach((n) => textsOf(n, out)); return out; }
  return textsOf(node.props && node.props.children, out);
}
// The first element (depth first) for which `test` holds.
function findNode(node, test) {
  if (node == null || typeof node !== 'object') return null;
  if (Array.isArray(node)) { for (const n of node) { const hit = findNode(n, test); if (hit) return hit; } return null; }
  if (test(node)) return node;
  return findNode(node.props && node.props.children, test);
}
const hasChild = (node, test) => [].concat(node.props.children).some((c) => c && typeof c === 'object' && test(c));
// The chip: the element that holds the service icon.
const chipOf = (rt) => findNode(rt.tree, (n) => n.props && n.props.children !== undefined && hasChild(n, (c) => c.type === rt.ServiceIcon));
const BROKEN = /undefined|null|NaN|\[object /;

describe('the rendered banner: the chip label follows showChipLabel', () => {
  test('a route or a location: the chip shows the service\'s name beside its icon', () => {
    for (const r of [request(), noRoute({ serviceKey: 'homecare', serviceType: 'Home Healthcare Services' })]) {
      const d = buildTrackingDetails(r, t);
      expect(TB.ticketBannerView(d, { t, rtl: false, nowMs: NOW }).showChipLabel).toBe(true);
      const rt = mountBanner(d);
      const chip = chipOf(rt);
      expect(chip).not.toBeNull();
      expect(textsOf(chip)).toEqual([d.chipLabel]);
      rt.unmount();
    }
  });
  test('no route and no location: the service\'s name is the title, the chip keeps only its icon (the name is shown once)', () => {
    const d = buildTrackingDetails(noRoute({ serviceKey: 'homecare', serviceType: 'Home Healthcare Services', origin: '' }), t);
    const v = TB.ticketBannerView(d, { t, rtl: false, nowMs: NOW });
    expect(v.showChipLabel).toBe(false);
    const rt = mountBanner(d);
    const chip = chipOf(rt);
    expect(chip).not.toBeNull();
    expect(textsOf(chip)).toEqual([]);
    expect(hasChild(chip, (c) => c.type === rt.ServiceIcon)).toBe(true);
    expect(textsOf(rt.tree).filter((s) => s === v.title)).toHaveLength(1);
    rt.unmount();
  });
});

describe('the rendered banner: the minute clock', () => {
  afterEach(() => jest.useRealTimers());
  test('mounted, "updated" moves on once a minute; after unmounting the clock stops', () => {
    jest.useFakeTimers({ now: NOW });
    const rt = mountBanner(buildTrackingDetails(request(), t));
    expect(textsOf(rt.tree)).toContain('38 min ago');
    jest.advanceTimersByTime(59 * 1000);
    expect(textsOf(rt.tree)).toContain('38 min ago'); // not before the minute
    jest.advanceTimersByTime(1000);
    expect(textsOf(rt.tree)).toContain('39 min ago');
    jest.advanceTimersByTime(60 * 1000);
    expect(textsOf(rt.tree)).toContain('40 min ago');
    rt.unmount();
    const renders = rt.renders;
    expect(jest.getTimerCount()).toBe(0); // the interval was cleared
    jest.advanceTimersByTime(5 * 60 * 1000);
    expect(rt.renders).toBe(renders);
  });
});

describe('an unknown service', () => {
  const unknown = () => request({ serviceKey: 'nonsense', serviceType: 'Something New' });
  test('the view is built and the spoken label is usable: the request number, the route and the status, nothing broken', () => {
    const v = view(unknown());
    expect(typeof v.label).toBe('string');
    expect(v.label).toContain('REQ-1001');
    expect(v.label).toContain('Mumbai');
    expect(v.label).toContain('In Progress');
    expect(v.label).not.toMatch(BROKEN);
    expect(v.route).toBe(true);
  });
  test('the banner renders with its fallback chip, and nothing on it reads "undefined"', () => {
    const d = buildTrackingDetails(unknown(), t);
    const rt = mountBanner(d);
    expect(chipOf(rt)).not.toBeNull();
    expect(findNode(rt.tree, (n) => n.props && n.props.testID === 'ticket-banner').props.accessibilityLabel).toContain('REQ-1001');
    for (const s of textsOf(rt.tree)) expect({ text: s, broken: BROKEN.test(s) }).toEqual({ text: s, broken: false });
    rt.unmount();
  });
});

describe('missing values are left out, never read as "undefined" or "null"', () => {
  const cases = {
    'no stage events': request({ case: { id: 3, status: 'in_progress', stageEvents: [], documents: [] } }),
    'no case yet': request({ case: null }),
    'no stage events and no update time anywhere': request({ case: { id: 3, status: 'submitted', stageEvents: [], documents: [], updatedAt: null }, updatedAt: null, createdAt: null }),
  };
  test.each(Object.keys(cases))('%s: the spoken label', (name) => {
    for (const lang of LANGS) {
      const v = view(cases[name], { t: tr(lang), rtl: lang === 'AR' });
      expect({ lang, label: v.label, broken: BROKEN.test(v.label) }).toEqual({ lang, label: v.label, broken: false });
      expect(v.label).toContain('REQ-1001');
      expect(v.label).not.toMatch(/,\s*,|,\s*$|^\s*,/); // no empty part left between the commas
    }
  });
  test('no update time at all: "updated" is not read, and the column shows no broken text', () => {
    const v = view(cases['no stage events and no update time anywhere']);
    expect(v.updated).toBe('—'); // the documented placeholder (lib/trackingTicketBanner.js: "'—' when unknown"), never a made-up time
    expect(v.label).not.toMatch(/updated/i);
    expect(v.label).toBe('Ground Ambulance, REQ-1001, from Mumbai to Delhi, status In Progress'); // the status comes from the request; only the time is left out
    const rt = mountBanner(buildTrackingDetails(cases['no stage events and no update time anywhere'], t));
    for (const s of textsOf(rt.tree)) expect({ text: s, broken: BROKEN.test(s) }).toEqual({ text: s, broken: false });
    rt.unmount();
  });
});
