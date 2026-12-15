/* global describe, test, expect, jest, __dirname */
// The My Requests screen: what a card shows (from the list API's own fields), that its step agrees with the Tracking
// screen, the header and chips, the states, and that the backend calls and the other screens are as they were.
const fs = require('fs');
const path = require('path');
const { toListItem, serviceKeyFromTitle, toUiStatus: toUiStatusOf } = require('../requestShape');
const { TRACKING_STEPS, trackingPosition, trackingView } = require('../requestTracking');
const { STEP_COUNT, SEGMENT_DONE, SEGMENT_COMPLETED, SEGMENT_TODO, serviceKeyOf, serviceTitleKey, shortPlace, progressOf, cardView, statusCounts } = require('../myRequestsView');
const { badgeBelowFor } = require('../myRequestsLayout');
const { COLORS } = require('../../theme/colors');
const i18n = JSON.parse(fs.readFileSync(path.join(__dirname, '../../data/i18n.json'), 'utf8'));

const read = (relative) => fs.readFileSync(path.join(__dirname, relative), 'utf8');
const NL = String.fromCharCode(10);
const codeOf = (source) => source.split(NL).filter((l) => !l.trim().startsWith('//')).join(NL);
const screen = codeOf(read('../../app/(tabs)/my-requests.js'));
const card = codeOf(read('../../components/requests/RequestCard.js'));
const header = codeOf(read('../../components/requests/RequestsHeader.js'));

// t as the app has it: the language's text, then English, then the key; {{values}} filled
const tIn = (lang) => (key, values) => {
  const text = (i18n[lang] && i18n[lang][key]) ?? i18n.EN[key] ?? key;
  return values ? text.replace(/[{][{]\s*([A-Za-z0-9_.]+)\s*[}][}]/g, (m, name) => (values[name] == null ? '' : String(values[name]))) : text;
};
const t = tIn('EN');

const ROW = (over = {}) => ({
  id: 7, referenceNumber: 'REQ-1064', serviceType: 'Ground Ambulance', serviceKey: 'ground', status: 'submitted', createdAt: '2026-11-13T09:00:00.000Z',
  origin: 'Thane, Maharashtra, India', destination: 'Mumbai, Maharashtra, India', ...over,
});
const item = (over) => toListItem(ROW(over));

describe('toListItem only adds fields', () => {
  test('the six fields the list always had keep their values', () => {
    expect(item()).toMatchObject({ id: 'REQ-1064', rawId: 7, service: 'ground', status: 'submitted', date: '2026-11-13' });
    expect(item().display).toBe('13 Nov 2026');
    expect(item({ status: 'in_progress' }).status).toBe('progress');
    expect(item({ serviceType: 'Not A Real Service', serviceKey: undefined }).service).toBe(serviceKeyFromTitle('Not A Real Service'));
  });
  test('the new fields are the backend\'s own values', () => {
    expect(item({ status: 'in_progress' })).toMatchObject({
      rawStatus: 'in_progress', serviceKey: 'ground', serviceType: 'Ground Ambulance', origin: 'Thane, Maharashtra, India', destination: 'Mumbai, Maharashtra, India', createdAt: '2026-11-13T09:00:00.000Z',
    });
  });
  test('a row with nothing optional still shapes (no undefined)', () => {
    const bare = toListItem({ id: 1, referenceNumber: 'REQ-1001', serviceType: 'x', status: 'submitted', createdAt: null });
    expect(bare).toMatchObject({ serviceKey: null, origin: '', destination: '', createdAt: null, date: '' });
  });
  test('the only other user of the old keys, the filters, still finds service, date and status', () => {
    const { applyFilters, DEFAULT_FILTERS } = require('../filters');
    const list = [item(), item({ referenceNumber: 'REQ-1065', createdAt: '2026-11-10T00:00:00.000Z', serviceType: 'Home Healthcare Services', serviceKey: 'homecare' })];
    expect(applyFilters(list, { ...DEFAULT_FILTERS, service: 'ground' }, '2026-11-13').map((r) => r.id)).toEqual(['REQ-1064']);
    expect(applyFilters(list, DEFAULT_FILTERS, '2026-11-13').map((r) => r.id)).toEqual(['REQ-1064', 'REQ-1065']);
  });
  test('the only screen that uses toListItem is My Requests; the others use other helpers of requestShape, which are unchanged', () => {
    const appDir = path.join(__dirname, '../../app/(tabs)'); // Home and My Requests live in the tab group
    const users = fs.readdirSync(appDir).filter((f) => f.endsWith('.js') && /import \{[^}]*\btoListItem\b[^}]*\} from '..\/..\/lib\/requestShape'/.test(fs.readFileSync(path.join(appDir, f), 'utf8')));
    expect(users).toEqual(['home.js']); // My Requests and Tracking load through lib/myRequestsResource.js, which holds toListItem // Home builds its Active Requests section from the same list items (lib/activeRequests.js)
    expect(read('../../app/(tabs)/corporate-dashboard.js')).toContain("import { toUiStatus, serviceKeyFromTitle } from '../../lib/requestShape';");
    expect(toUiStatusOf('in_progress')).toBe('progress');
  });
});

describe('the step agrees with the Tracking screen, for every status', () => {
  test.each(['submitted', 'in_progress', 'completed'])('%s', (status) => {
    const { index } = trackingPosition({ status });
    const p = progressOf(status);
    const view = trackingView({ status });
    if (status === 'completed') {
      expect(p.kind).toBe('completed');
      expect(p.filled).toBe(STEP_COUNT);
      expect(view.index).toBe(STEP_COUNT - 1);
    } else {
      expect(p.kind).toBe('step');
      expect(p.step).toBe(index + 1);
      expect(p.filled).toBe(view.steps.filter((s) => s.state === 'done' || s.state === 'now').length);
      expect(p.stageKey).toBe(TRACKING_STEPS[index].title);
    }
  });
  test('submitted is step 1 "Request received", in progress is step 4 "In Progress", completed is step 5', () => {
    expect(progressOf('submitted')).toMatchObject({ kind: 'step', step: 1, filled: 1, color: SEGMENT_DONE });
    expect(t(progressOf('submitted').stageKey)).toBe('Request received');
    expect(progressOf('in_progress')).toMatchObject({ kind: 'step', step: 4, filled: 4, color: SEGMENT_DONE });
    expect(t(progressOf('in_progress').stageKey)).toBe('In Progress');
    expect(progressOf('completed')).toMatchObject({ kind: 'completed', filled: 5, color: SEGMENT_COMPLETED });
  });
  test('cancelled: no step, every segment grey', () => {
    expect(progressOf('cancelled')).toMatchObject({ kind: 'cancelled', filled: 0, color: SEGMENT_TODO });
  });
  test('the stage names are the Tracking screen\'s own keys, nowhere else', () => {
    expect(TRACKING_STEPS.map((s) => t(s.title))).toEqual(['Request received', 'Medical review cleared', 'Quote approved', 'In Progress', 'Completed']);
    expect(card).not.toMatch(/Team on the mission|Request received|Medical review/);
    expect(codeOf(read('../myRequestsView.js'))).toContain('steps[index].title');
  });
  test('an unknown status never breaks a card: it reads as the first step', () => {
    expect(progressOf('something_new')).toMatchObject({ kind: 'step', step: 1 });
    expect(progressOf(undefined)).toMatchObject({ kind: 'step', step: 1 });
  });
  test('the colours', () => {
    expect([SEGMENT_DONE, SEGMENT_COMPLETED, SEGMENT_TODO]).toEqual([COLORS.primary, '#0B6564', '#E4E9F2']);
    expect(STEP_COUNT).toBe(5);
  });
});

describe('the badge', () => {
  test.each([
    ['submitted', COLORS.primarySoft, COLORS.primary, 'Submitted'], ['in_progress', '#FDF0DA', '#8F4C08', 'In Progress'], ['completed', '#E0F5F4', '#0B6564', 'Completed'],
    ['cancelled', '#EEF1F6', '#5B6B84', 'Cancelled'],
  ])('%s', (status, bg, fg, label) => {
    const v = cardView(item({ status }), t);
    expect(v.badge).toEqual({ bg, fg });
    expect(v.statusLabel).toBe(label);
  });
  test('any other status: grey, shown as it is', () => {
    const v = cardView(item({ status: 'on_hold' }), t);
    expect(v.badge).toEqual({ bg: '#EEF1F6', fg: '#5B6B84' });
    expect(v.statusLabel).toBe('on_hold');
  });
  test('the card draws it uppercase, from the design\'s badge sizes, and it never shrinks', () => {
    expect(card).toContain("paddingVertical: L.badgePadY, paddingHorizontal: L.badgePadX, borderRadius: 999");
    expect(card).toContain("fontSize: L.badgeSize, lineHeight: L.badgeLine, letterSpacing: L.badgeSpacing, textTransform: 'uppercase'");
    expect(card).toContain('flexShrink: 0');
  });
});

describe('the badge beside the name, or under it when there is no room', () => {
  test('beside the name at every normal phone width, from 320 up (the sizes shrink with the width)', () => {
    for (const w of [320, 330, 360, 375, 390, 412, 470, 600]) expect(badgeBelowFor(w, 1)).toBe(false);
  });
  test('under the name only on a very narrow screen', () => {
    for (const w of [200, 240, 270]) expect(badgeBelowFor(w, 1)).toBe(true);
  });
  test('large system text needs more room: the badge goes under the name sooner', () => {
    expect(badgeBelowFor(378, 1)).toBe(false);
    expect(badgeBelowFor(378, 1.5)).toBe(false);
    expect(badgeBelowFor(378, 1.8)).toBe(true);
    expect(badgeBelowFor(320, 1.2)).toBe(false);
    expect(badgeBelowFor(320, 1.4)).toBe(true);
    expect(badgeBelowFor(470, 1.3)).toBe(false);
    expect(badgeBelowFor(470, 2)).toBe(true);
    for (const w of [300, 360, 412, 470]) {
      let last = false;
      for (let f = 1; f <= 2.5; f += 0.1) { const below = badgeBelowFor(w, f); expect(below || !last).toBe(true); last = below; } // never goes back beside the name
    }
  });
  test('a text size under 1 or a missing one counts as 1', () => {
    expect(badgeBelowFor(300, 0.8)).toBe(badgeBelowFor(300, 1));
    expect(badgeBelowFor(300, undefined)).toBe(badgeBelowFor(300, 1));
    expect(badgeBelowFor(300, 0)).toBe(badgeBelowFor(300, 1));
    expect(badgeBelowFor(300, NaN)).toBe(badgeBelowFor(300, 1));
  });
  test('the card draws the one badge in either place, and it never shrinks', () => {
    expect(card).toContain('const badgeBelow = badgeBelowFor(width, fontScale);');
    expect(card).toContain('{badgeBelow ? <View style={{ marginTop: 6 }}>{badge}</View> : null}');
    expect(card).toContain('{badgeBelow ? null : badge}');
    expect(card.split('{v.statusLabel}').length - 1).toBe(2); // the badge, and "Completed" / "Cancelled" in the progress line
    expect(card).toContain('flexShrink: 0');
  });
});

describe('the route row', () => {
  test('shows only the part before the first comma', () => {
    expect(shortPlace('Mumbai, Maharashtra, India')).toBe('Mumbai');
    expect(shortPlace('  Thane  ')).toBe('Thane');
    expect(cardView(item(), t).route).toEqual({ from: 'Thane', to: 'Mumbai' });
  });
  test('only an origin, or only a destination, shows just that one', () => {
    expect(cardView(item({ destination: '' }), t).route).toEqual({ from: 'Thane', to: '' });
    expect(cardView(item({ origin: '' }), t).route).toEqual({ from: '', to: 'Mumbai' });
  });
  test('neither hides the row', () => {
    expect(cardView(item({ origin: '', destination: '' }), t).route).toBeNull();
    expect(cardView(item({ origin: '  ', destination: null }), t).route).toBeNull();
    expect(card).toContain('{v.route ? (');
  });
  test('free text without a comma stays whole', () => {
    expect(cardView(item({ origin: 'Kokilaben Hospital', destination: 'Airport' }), t).route).toEqual({ from: 'Kokilaben Hospital', to: 'Airport' });
  });
  test('the card draws the pin, the cities and the arrow from the design\'s sizes, and lets the row wrap', () => {
    expect(card).toContain('<MapPin size={L.pin} color={MUTED} />');
    expect(card).toContain('<ArrowRight size={L.arrow} color="#8A97AB" />');
    expect(card).toContain('fontFamily: FONT[600], fontSize: L.routeSize, lineHeight: L.routeLine, color: INK');
    expect(card).toContain("flexWrap: 'wrap', gap: L.routeGap");
  });
});

describe('the service: its icon and its name, as on Home', () => {
  test('the service key first, with a suffix such as _stretcher or _domestic ignored', () => {
    expect(serviceKeyOf({ serviceKey: 'commercialair_stretcher', serviceType: 'Anything' })).toBe('commercialair');
    expect(serviceKeyOf({ serviceKey: 'mortal_domestic', serviceType: 'Anything' })).toBe('mortal');
    expect(serviceKeyOf({ serviceKey: 'privatecharter', serviceType: 'Anything' })).toBe('privatecharter');
    expect(serviceKeyOf({ serviceKey: 'tele' })).toBe('tele');
  });
  test('then the title it was saved with, then the generic Air Ambulance', () => {
    expect(serviceKeyOf({ serviceKey: null, serviceType: 'Ground Ambulance' })).toBe('ground');
    expect(serviceKeyOf({ serviceKey: 'unknown_key', serviceType: 'Home Healthcare Services' })).toBe('homecare');
    expect(serviceKeyOf({ serviceType: 'A service nobody has heard of' })).toBe('air');
    expect(serviceKeyOf({})).toBe('air');
    expect(serviceKeyOf(null)).toBe('air');
  });
  test('prototype names are not service keys', () => {
    expect(serviceKeyOf({ serviceKey: 'constructor', serviceType: 'Ground Ambulance' })).toBe('ground');
    expect(serviceKeyOf({ serviceKey: '__proto__' })).toBe('air');
  });
  test('the name is the same text Home shows, in the language of the app; unknown services show their own text', () => {
    expect(cardView(item(), t).name).toBe('Ground Ambulance');
    expect(cardView(item({ serviceKey: 'commercialair_stretcher' }), t).name).toBe('Commercial Airlines');
    expect(cardView(item({ serviceKey: 'privatecharter' }), t).name).toBe('Private Charter Air Ambulance Service');
    expect(cardView(item({ serviceKey: 'tele' }), tIn('HI')).name).toBe(i18n.HI.svc_tele);
    expect(serviceTitleKey('nothing')).toBeNull();
  });
  test('every service a request can have has a name in all six languages', () => {
    for (const key of ['air', 'privatecharter', 'commercialair', 'ground', 'hospital', 'mortal', 'homecare', 'tele', 'corporate']) {
      const titleKey = serviceTitleKey(key);
      expect(titleKey).toBeTruthy();
      for (const lang of Object.keys(i18n)) expect(i18n[lang][titleKey]).toBeTruthy();
    }
  });
  test('the card uses Home\'s own ServiceIcon, unchanged, in the design\'s 22 icon and 46 tile, with Home\'s colours', () => {
    expect(card).toContain("import { ServiceIcon } from '../home/ServiceIcon';");
    expect(card).toContain('<ServiceIcon serviceKey={v.key} size={L.icon} color={NAVY} fill={NAVY} fillOpacity={0.12} />');
    expect(card).toContain("width: L.tile, height: L.tile, borderRadius: L.tileRadius, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E4E9F2'");
    expect(card).not.toMatch(/lucide-react-native'.*(Plane|Truck|Ambulance)/);
  });
});

describe('the card text', () => {
  test('"REQ-1064 · 13 Nov 2026" in the existing date format; just the number without a date', () => {
    expect(cardView(item(), t).sub).toBe('REQ-1064 · 13 Nov 2026');
    expect(cardView(item({ createdAt: null }), t).sub).toBe('REQ-1064');
  });
  test('the name, date, step and button are drawn from the design\'s sizes and weights', () => {
    expect(card).toContain('fontFamily: FONT[800], fontSize: L.nameSize, lineHeight: L.nameLine, color: NAVY');
    expect(card).toContain('fontFamily: FONT[400], fontSize: L.subSize, lineHeight: L.subLine, color: MUTED');
    expect(card).toContain('fontFamily: FONT[700], color: INK');
    expect(card).toContain('fontFamily: FONT[500], color: MUTED');
    expect(card).toContain("fontFamily: FONT[700], fontSize: L.detailsSize, color: COLORS.primary");
    expect(card).toContain('minHeight: L.detailsMinHeight');
    expect(card).toContain('<ChevronRight size={L.detailsChevron} color={COLORS.primary} strokeWidth={2.2} />');
  });
  test('the card is white with a 1px #E9EEF6 border, the design\'s radius, padding and gap, and a faint shadow', () => {
    expect(card).toContain("backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E9EEF6', borderRadius: L.radius, paddingTop: L.padTop, paddingHorizontal: L.padSide, paddingBottom: L.padBottom, gap: L.gap");
    expect(card).toContain("shadowColor: '#0D2340', shadowOpacity: 0.04, shadowRadius: 2, shadowOffset: { width: 0, height: 1 }");
  });
  test('the progress block: a 1px #EEF1F6 top border, five segments from the design\'s sizes', () => {
    expect(card).toContain("borderTopWidth: 1, borderTopColor: '#EEF1F6', paddingTop: L.progressPad, gap: L.progressGap");
    expect(card).toContain("flexDirection: 'row', gap: L.segGap");
    expect(card).toContain('height: L.segHeight, borderRadius: L.segRadius');
    expect(card).toContain('Array.from({ length: progress.total || STEP_COUNT }');
  });
  test('Step n of 5, then the Tracking stage name; "Completed" or "Cancelled" alone for those two', () => {
    expect(t('mr_step_of', { n: 4, total: 5 })).toBe('Step 4 of 5');
    expect(card).toContain("t('mr_step_of', { n: progress.step, total: progress.total || STEP_COUNT })");
    expect(card).toContain('` · ${t(progress.stageKey)}`');
    expect(card).toContain("progress.kind === 'cancelled' ? MUTED : INK");
    expect(card).not.toContain('updatedAt');
  });
});

describe('the accessibility label of a card', () => {
  test('service, reference, status and step', () => {
    const v = cardView(item({ origin: '', destination: '' }), t);
    expect(v.label).toBe('Ground Ambulance, REQ-1064, Submitted, step 1 of 5');
  });
  test('in progress is step 4; completed says step 5; cancelled has no step', () => {
    expect(cardView(item({ status: 'in_progress', origin: '', destination: '' }), t).label).toBe('Ground Ambulance, REQ-1064, In Progress, step 4 of 5');
    expect(cardView(item({ status: 'completed', origin: '', destination: '' }), t).label).toBe('Ground Ambulance, REQ-1064, Completed, step 5 of 5');
    expect(cardView(item({ status: 'cancelled', origin: '', destination: '' }), t).label).toBe('Ground Ambulance, REQ-1064, Cancelled');
  });
  test('the full place names go into the label, even though the card shows only the cities', () => {
    expect(cardView(item(), t).label).toBe('Ground Ambulance, REQ-1064, Submitted, step 1 of 5, Thane, Maharashtra, India to Mumbai, Maharashtra, India');
    expect(cardView(item({ destination: '' }), t).label).toContain('Thane, Maharashtra, India');
    expect(cardView(item({ destination: '' }), t).label).not.toContain(' to ');
  });
  test('it is said in the language of the app', () => {
    const hi = cardView(item(), tIn('HI')).label;
    expect(hi).toContain(i18n.HI.svc_ground);
    expect(hi).toContain('चरण 1 / 5');
    expect(hi).toContain('से Mumbai, Maharashtra, India');
  });
  test('the card is one button with that label and the "View details" hint; the button text is not a second button', () => {
    expect(card).toContain('accessibilityRole="button"');
    expect(card).toContain("accessibilityLabel={`${v.label}. ${t('mr_view_details')}`}");
    expect(card.split('accessibilityRole="button"').length - 1).toBe(1);
    expect(card.split('<PressBox').length - 1).toBe(1);
  });
});

describe('the status chips', () => {
  const LIST = [item(), item({ status: 'in_progress' }), item({ status: 'in_progress' }), item({ status: 'completed' }), item({ status: 'cancelled' }), item({ status: 'on_hold' })];
  test('counts come from the whole loaded list', () => {
    expect(statusCounts(LIST)).toEqual({ all: 6, active: 3, submitted: 1, progress: 2, completed: 1, cancelled: 1 });
    expect(statusCounts([])).toEqual({ all: 0, active: 0, submitted: 0, progress: 0, completed: 0, cancelled: 0 });
  });
  test('All, Submitted, In progress, Completed and, last, Cancelled', () => {
    expect(screen).toContain("const STATUSES = ['all', 'active', 'submitted', 'progress', 'completed', 'cancelled'];");
    expect(screen).toContain("t(s === 'all' ? 'chip_all' : s === 'active' ? 'lbl_active' : s === 'progress' ? 'mr_chip_progress' : 'status_' + s)");
    expect([t('chip_all'), t('status_submitted'), t('mr_chip_progress'), t('status_completed'), t('status_cancelled')]).toEqual(['All', 'Submitted', 'In progress', 'Completed', 'Cancelled']);
  });
  test('the counts follow the service and date filters (a chip shows what tapping it lists), but not the search', () => {
    expect(screen).toContain('const filtered = applyFilters(requests, filters, today);');
    expect(screen).toContain('const counts = statusCounts(filtered);');
    expect(screen).not.toContain('statusCounts(requests)');
    const { applyFilters, DEFAULT_FILTERS } = require('../filters');
    const items = [
      { id: 'REQ-1', service: 'homecare', status: 'submitted', date: '2026-11-13' },
      { id: 'REQ-2', service: 'homecare', status: 'submitted', date: '2026-11-13' },
      { id: 'REQ-3', service: 'tele', status: 'completed', date: '2026-11-13' },
    ];
    expect(statusCounts(applyFilters(items, DEFAULT_FILTERS, '2026-11-14'))).toMatchObject({ all: 3, submitted: 2, completed: 1 });
    expect(statusCounts(applyFilters(items, { ...DEFAULT_FILTERS, service: 'ground' }, '2026-11-14'))).toEqual({ all: 0, active: 0, submitted: 0, progress: 0, completed: 0, cancelled: 0 });
    expect(statusCounts(applyFilters(items, { ...DEFAULT_FILTERS, service: 'homecare' }, '2026-11-14'))).toMatchObject({ all: 2, submitted: 2, completed: 0 });
  });
  test('the filter sheet does not scroll: it is given all the room the screen leaves, the other sheets keep their 70% limit', () => {
    const widgets = read('../../components/widgets.js');
    expect(read('../../components/FilterSheet.js')).toContain('<Sheet visible={visible} onClose={onClose} title={title} fit>');
    expect(widgets).toContain("fit ? Math.max(200, Dimensions.get('window').height - insets.top - insets.bottom - 20 - 48 - 24 - 16) : Dimensions.get('window').height * 0.7");
  });
  test('each chip is drawn from the design\'s chip sizes, with a count bubble', () => {
    expect(header).toContain('height: L.chipHeight, borderRadius: 999, paddingLeft: L.chipPadLeft, paddingRight: L.chipPadRight');
    expect(header).toContain("flexDirection: 'row', alignItems: 'center', gap: L.chipGap");
    expect(header).toContain('fontFamily: FONT[700], fontSize: L.chipFont');
    expect(header).toContain('minWidth: L.bubbleMin, paddingVertical: L.bubblePadY, paddingHorizontal: L.bubblePadX, borderRadius: 999');
    expect(header).toContain('fontFamily: FONT[800], fontSize: L.bubbleFont');
  });
  test('selected: the brand blue with white text and a rgba(255,255,255,0.18) bubble; not selected: white, a 1px #E4E9F2 border, #17233D text, a #EEF1F6 bubble with #5B6B84 text', () => {
    expect(header).toContain("backgroundColor: on ? COLORS.primary : '#FFFFFF', borderWidth: on ? 0 : 1, borderColor: LINE");
    expect(header).toContain("color: on ? '#FFFFFF' : INK");
    expect(header).toContain("backgroundColor: on ? 'rgba(255,255,255,0.18)' : '#EEF1F6'");
    expect(header).toContain("color: on ? '#FFFFFF' : MUTED");
  });
  test('they scroll sideways with the design\'s gap; a chip is a button with a selected state and a 44-point touch area', () => {
    expect(header).toContain('<ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: L.chipsGap }}>');
    expect(header).toContain('accessibilityState={{ selected: on }}');
    expect(header).toContain('hitSlop={{ top: L.chipHitSlop, bottom: L.chipHitSlop }}');
  });
});

describe('the header', () => {
  test('white, with a 1px #E4E9F2 bottom border and the design\'s padding and row gap', () => {
    expect(header).toContain("backgroundColor: '#FFFFFF', borderBottomWidth: 1, borderBottomColor: LINE, paddingTop: L.padTop, paddingHorizontal: L.padSide, paddingBottom: L.padBottom, gap: L.gap");
  });
  test('the back button, the chevron and the title are drawn from the design\'s sizes', () => {
    expect(header).toContain('width: L.back, height: L.back, borderRadius: L.backRadius, backgroundColor: SOFT');
    expect(header).toContain('<ChevronLeft size={L.chevron} strokeWidth={2.2} color={NAVY} />');
    expect(header).toContain("flexDirection: 'row', alignItems: 'center', gap: L.titleGap");
    expect(header).toContain('fontFamily: FONT[800], fontSize: L.titleSize, lineHeight: L.titleLine, color: NAVY');
  });
  test('the search field is drawn from the design\'s sizes: #F5F8FC, a 1px #E4E9F2 border', () => {
    expect(header).toContain("height: L.searchHeight, flexDirection: 'row', alignItems: 'center', gap: L.searchGap, paddingHorizontal: L.searchPadX, borderRadius: L.searchRadius, backgroundColor: '#F5F8FC', borderWidth: 1, borderColor: LINE");
    expect(header).toContain('<Search size={L.searchIcon} color={MUTED} />');
    expect(header).toContain("fontFamily: 'Inter_400Regular', fontSize: L.searchFont");
  });
  test('the filter button is drawn from the design\'s sizes, with the row gap before it', () => {
    expect(header).toContain('width: L.filter, height: L.filter, borderRadius: L.searchRadius, backgroundColor: SOFT');
    expect(header).toContain('<SlidersHorizontal size={L.filterIcon} color={NAVY} />');
    expect(header).toContain("flexDirection: 'row', alignItems: 'center', gap: L.rowGap");
  });
  test('built inside My Requests: the shared TopBar and SearchHeader are not used, and not changed', () => {
    expect(screen).not.toMatch(/TopBar|SearchHeader/);
    expect(read('../../components/SearchHeader.js')).toContain('export function SearchHeader(');
    expect(read('../../app/(tabs)/corporate-dashboard.js')).toContain('<SearchHeader');
  });
  test('the back button keeps its behaviour (goBack), and flips in right-to-left', () => {
    expect(screen).toContain('onBack={goBack}');
    expect(header).toContain('transform: [{ scaleX: -1 }]');
  });
  test('the placeholder, the filter and back labels come from i18n', () => {
    expect(screen).toContain("searchPlaceholder={t('mr_search_ph')}");
    expect(screen).toContain("filterLabel={t('filter_requests_title')}");
    expect(screen).toContain("backLabel={t('home_back')}");
    expect(t('mr_search_ph')).toBe('Search by request ID or service');
  });
});

describe('the list and its states', () => {
  test('the list is padded and spaced from the design\'s sizes; newest first (the filters sort)', () => {
    expect(screen).toContain('paddingTop: L.listPadTop, paddingHorizontal: L.listPadSide, paddingBottom, gap: CARD_GAP');
    expect(screen).toContain('useFabScrollPad({ ownPad: L.listPadBottom, edge: TAB_BAR + insets.bottom })');
    expect(screen).toContain('applyFilters(requests, filters, today)');
    expect(screen).toContain('const L = cardSpec(scaleFor(width));');
    expect(screen).toContain('width={width}');
  });
  test('the same request, and a card opens the same details screen as before', () => {
    expect(read('../myRequestsResource.js')).toContain("apiGet('/requests/me')");
    expect(screen).toContain('fetcher: fetchMyRequests,');
    expect(screen).not.toContain('apiGet(');
    expect(screen).toContain("router.push({ pathname: '/request-details', params: { id: r.rawId } })");
    expect(screen).not.toMatch(/apiPost|apiPatch|apiUpload|fetch\(/);
  });
  test('pull to refresh: the system spinner, the same request, a failed refresh keeps the list and says so', () => {
    expect(screen).toContain('refreshControl={<AppRefreshControl refreshing={refreshing} onRefresh={onRefresh} />}');
    expect(read('../myRequestsResource.js')).toContain("apiGet('/requests/me').then(({ requests }) => requests.map(toListItem))");
    expect(screen).toContain("onRefreshError: () => toast(t('sk_refresh_failed')),");
  });
  test('the first load shows the shimmer skeleton (never a spinner), a failed first load shows Try again, and what arrives fades in', () => {
    expect(screen).toContain("{loading && gate.visible && <RequestsSkeleton label={t('sk_loading_requests')} />}");
    expect(screen).toContain('{error && !rows && <LoadFailure titleKey="lf_title_requests" error={error} onRetry={reload} />}');
    expect(screen).toContain('<Reveal animate={gate.wasShown}');
    expect(screen).not.toContain('LoadingState');
  });
  test('a request that is new after a pull is highlighted', () => {
    expect(screen).toContain('isNew={highlight.includes(r.rawId)}');
    expect(screen).toContain('idsOf: idsOfRequests,');
    expect(read('../myRequestsResource.js')).toContain('list.map((r) => r.rawId)');
    expect(card).toContain('{isNew ? <HighlightFill radius={L.radius} /> : null}');
  });
  test('an empty list shows one message, chosen from the total and what is left (lib/myRequestsControls.js), in the screen\'s empty-state look', () => {
    expect(screen).toContain('const empty = emptyMessageOf(requests.length, items.length);');
    expect(screen).toContain('{empty ? <EmptyMessage L={L} title={t(empty.titleKey)} sub={t(empty.subKey)} /> : null}');
    expect(screen).toContain("<Text style={{ marginBottom: 6, fontFamily: 'Inter_700Bold', fontSize: L.emptyTitle, color: '#5B6B84', textAlign: 'center' }}>{title}</Text>");
    expect(screen).toContain("<Text style={{ fontFamily: 'Inter_400Regular', fontSize: L.emptySub, color: '#97A4B8', textAlign: 'center' }}>{sub}</Text>");
    // drawn only once the list has loaded: the skeleton and "Couldn't load" are as they were
    expect(screen.indexOf('{!loading && rows && (')).toBeLessThan(screen.indexOf('{empty ? <EmptyMessage'));
    expect(screen).toContain('{loading && gate.visible && <RequestsSkeleton');
    expect(screen).toContain('{error && !rows && <LoadFailure titleKey="lf_title_requests" error={error} onRetry={reload} />}');
  });
  test('search finds a request by number, by the service name shown, or by the service type it was saved with', () => {
    expect(screen).toContain('r.id.toLowerCase().includes(q)');
    expect(screen).toContain('cardView(r, t).name.toLowerCase().includes(q)');
    expect(screen).toContain('r.serviceType.toLowerCase().includes(q)');
  });
  test('the status param from the Profile overview still works', () => {
    expect(screen).toContain("useState(params.status || 'all')");
    expect(screen).toContain("(status === 'active' ? isActiveRequest(r) : r.status === status)"); // the ONE definition of "active" (lib/myRequestsView.js)
  });
  test('the bottom navigation and the filter sheet are as they were (the sheet cannot open while the controls are hidden)', () => {
    expect(screen).toContain('<BottomNav />');
    expect(screen).toContain('<FilterSheet visible={sheet && controls} onClose={() => setSheet(false)} title={t(\'filter_requests_title\')} services={FILTER_SERVICES} value={filters} onApply={setFilters} />');
  });
});

describe('translations of the new labels', () => {
  const KEYS = ['mr_search_ph', 'mr_chip_progress', 'mr_no_match', 'mr_step_of', 'mr_a11y_step', 'mr_a11y_route', 'mr_view_details'];
  test('every key exists in all six languages, and the other five are translated', () => {
    expect(Object.keys(i18n)).toHaveLength(6);
    for (const lang of Object.keys(i18n)) for (const key of KEYS) expect(i18n[lang][key]).toBeTruthy();
    for (const lang of ['HI', 'AR', 'DE', 'JA', 'ZH-CN']) for (const key of KEYS) expect(i18n[lang][key]).not.toBe(i18n.EN[key]);
  });
  test('the {{placeholders}} are the same in every language', () => {
    const names = (s) => (s.match(/[{][{][a-z]+[}][}]/g) || []).sort().join();
    for (const key of ['mr_step_of', 'mr_a11y_step', 'mr_a11y_route']) for (const lang of Object.keys(i18n)) expect(names(i18n[lang][key])).toBe(names(i18n.EN[key]));
  });
});

describe('what was not touched', () => {
  test('Home\'s ServiceIcon is used as it is: this change adds no prop to it', () => {
    expect(codeOf(read('../../components/home/ServiceIcon.js'))).toContain('export function ServiceIcon({ serviceKey, size = 24, color = SERVICE_LOOK.color, fill, fillOpacity = SERVICE_LOOK.fillOpacity })');
  });
  test('no other screen was edited for this: Request details, tracking and the shared Card/Pill still exist as they were', () => {
    expect(read('../../components/ui.js')).toContain('export function Pill(');
    expect(read('../../app/request-details.js')).toContain("apiGet(`/requests/me/${id}`)");
    expect(read('../../app/request-tracking.js')).toContain('/requests/me/${id}');
  });
});

// ---- No requests at all: no search, no filter button, no status chips ----------------------------------------------------------------
describe('the search bar, the filter button and the status chips follow the TOTAL number of requests', () => {
  const { emptyMessageOf, showRequestControls } = require('../myRequestsControls');
  const { DEFAULT_FILTERS, applyFilters } = require('../filters');
  const TODAY = '2026-11-20';
  const rows = [toListItem(ROW()), toListItem(ROW({ id: 8, referenceNumber: 'REQ-1065', status: 'in_progress' }))];

  // RequestsHeader drawn without a React renderer (it has no hooks): JSX becomes { type, props }, the native pieces are names.
  function renderHeader(props) {
    let RequestsHeader;
    jest.isolateModules(() => {
      const element = (type, p, key) => ({ type, props: p || {}, key });
      jest.doMock('react-native-css-interop/jsx-runtime', () => ({ jsx: element, jsxs: element, Fragment: 'Fragment' }));
      jest.doMock('react-native-css-interop/jsx-dev-runtime', () => ({ jsxDEV: element, Fragment: 'Fragment' }));
      jest.doMock('react-native', () => ({ Platform: { OS: 'ios' }, Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', TextInput: 'TextInput', View: 'View' }));
      jest.doMock('lucide-react-native', () => ({ ChevronLeft: 'ChevronLeft', Search: 'Search', SlidersHorizontal: 'SlidersHorizontal' }));
      jest.doMock('../../components/PressBox', () => ({ PressBox: 'PressBox' }));
      jest.doMock('../../components/network/ConnectionBanner', () => ({ ConnectionBanner: 'ConnectionBanner' }));
      RequestsHeader = require('../../components/requests/RequestsHeader').RequestsHeader;
    });
    const chips = ['all', 'active', 'submitted', 'progress', 'completed', 'cancelled'].map((value) => ({ value, label: value, count: 0 }));
    return RequestsHeader({
      width: 390, title: 'My Requests', backLabel: 'Back', searchPlaceholder: 'Search requests', filterLabel: 'Filter requests', query: '', onQuery: () => {},
      onBack: () => {}, onFilters: () => {}, chips, value: 'all', onChange: () => {}, isRTL: false, ...props,
    });
  }
  const all = (node, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { node.forEach((n) => all(n, out)); return out; }
    out.push(node);
    all(node.props && node.props.children, out);
    return out;
  };
  const parts = (tree) => {
    const nodes = all(tree);
    return {
      title: nodes.some((n) => n.type === 'Text' && n.props.accessibilityRole === 'header' && n.props.children === 'My Requests'),
      back: nodes.some((n) => n.type === 'PressBox' && n.props.accessibilityLabel === 'Back'),
      search: nodes.some((n) => n.type === 'TextInput'),
      filter: nodes.some((n) => n.type === 'PressBox' && n.props.accessibilityLabel === 'Filter requests'),
      chips: nodes.filter((n) => typeof n.type === 'function' && n.type.name === 'Chip').length,
      banner: nodes.some((n) => n.type === 'ConnectionBanner'),
    };
  };

  test('zero requests (loaded): the controls are hidden', () => {
    expect(showRequestControls({ rows: [], loading: false })).toBe(false);
  });
  test('requests available: the controls are shown', () => {
    expect(showRequestControls({ rows, loading: false })).toBe(true);
    expect(showRequestControls({ rows: rows.slice(0, 1), loading: false })).toBe(true);
  });
  test('still loading, or a first load that failed: nothing is known yet, so the controls stay', () => {
    expect(showRequestControls({ rows: undefined, loading: true })).toBe(true);
    expect(showRequestControls({ rows: undefined, loading: false })).toBe(true); // the first load failed ("Couldn't load", Try again)
    expect(showRequestControls({ rows: [], loading: true })).toBe(true);
    expect(showRequestControls()).toBe(true);
  });
  test('filters that match nothing: the controls stay (the total decides, not the filtered list), and the message is "No requests match your filters"', () => {
    const filtered = applyFilters(rows, { ...DEFAULT_FILTERS, service: 'hospital' }, TODAY);
    expect(filtered).toHaveLength(0); // the filters leave nothing
    expect(showRequestControls({ rows, loading: false })).toBe(true); // ...but the person has requests
    const m = emptyMessageOf(rows.length, filtered.length);
    expect([t(m.titleKey), t(m.subKey)]).toEqual(['No requests match your filters', 'Try changing or resetting the filters.']);
  });
  test('the screen decides from the loaded rows (the total) and passes it to the header', () => {
    expect(screen).toContain("import { emptyMessageOf, showRequestControls } from '../../lib/myRequestsControls';");
    expect(screen).toContain('const controls = showRequestControls({ rows, loading });');
    expect(screen).toContain('showControls={controls}');
    expect(screen).not.toMatch(/showRequestControls\(\{[^}]*(items|filtered)/);
  });
  test('the header with no requests: the back button, the title and the connection banner only', () => {
    expect(parts(renderHeader({ showControls: false }))).toEqual({ title: true, back: true, search: false, filter: false, chips: 0, banner: true });
  });
  test('the header with requests (and by default): the search field, the filter button and all six status chips, as before', () => {
    expect(parts(renderHeader({ showControls: true }))).toEqual({ title: true, back: true, search: true, filter: true, chips: 6, banner: true });
    expect(parts(renderHeader({}))).toEqual({ title: true, back: true, search: true, filter: true, chips: 6, banner: true });
  });
  test('the empty screen keeps the header, the bottom navigation and the SOS clearance', () => {
    expect(screen).toContain('<RequestsHeader');
    expect(screen).toContain('<BottomNav />');
    expect(screen).toContain('useFabScrollPad({ ownPad: L.listPadBottom, edge: TAB_BAR + insets.bottom })');
  });
});

// ---- The two empty states ------------------------------------------------------------------------------------------------------------
describe('the empty states: "No requests yet" and "No requests match your filters"', () => {
  const { emptyMessageOf, showRequestControls } = require('../myRequestsControls');
  const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
  const NONE = { titleKey: 'mr_none_title', subKey: 'mr_none_sub' };
  const NO_MATCH = { titleKey: 'mr_empty_title', subKey: 'mr_empty_sub' };

  test('zero requests: "No requests yet" / "You haven\'t submitted any requests yet.", and the controls are hidden', () => {
    expect(emptyMessageOf(0, 0)).toEqual(NONE);
    expect([t(NONE.titleKey), t(NONE.subKey)]).toEqual(['No requests yet', "You haven't submitted any requests yet."]);
    expect(showRequestControls({ rows: [], loading: false })).toBe(false);
  });
  test('zero requests never says "No requests match your filters", in any language', () => {
    for (const lang of LANGS) {
      const m = emptyMessageOf(0, 0);
      expect({ lang, title: tIn(lang)(m.titleKey) }).not.toEqual({ lang, title: tIn(lang)('mr_empty_title') });
      expect({ lang, sub: tIn(lang)(m.subKey) }).not.toEqual({ lang, sub: tIn(lang)('mr_empty_sub') });
    }
  });
  test('requests exist but nothing is left on screen: "No requests match your filters" / "Try changing or resetting the filters.", controls shown', () => {
    expect(emptyMessageOf(3, 0)).toEqual(NO_MATCH);
    expect(emptyMessageOf(1, 0)).toEqual(NO_MATCH);
    expect([t(NO_MATCH.titleKey), t(NO_MATCH.subKey)]).toEqual(['No requests match your filters', 'Try changing or resetting the filters.']);
  });
  test('requests on screen: no message', () => {
    expect(emptyMessageOf(3, 3)).toBeNull();
    expect(emptyMessageOf(3, 1)).toBeNull();
  });
  test('the new words exist in all six languages, are translated (not copied from English), and the filter words are unchanged', () => {
    const EXPECTED = {
      EN: ['No requests yet', "You haven't submitted any requests yet."],
      HI: ['अभी कोई अनुरोध नहीं', 'आपने अभी तक कोई अनुरोध सबमिट नहीं किया है।'],
      AR: ['لا توجد طلبات بعد', 'لم ترسل أي طلبات بعد.'],
      DE: ['Noch keine Anfragen', 'Sie haben noch keine Anfragen gesendet.'],
      JA: ['リクエストはまだありません', 'まだリクエストを送信していません。'],
      'ZH-CN': ['暂无申请', '您还没有提交任何申请。'],
    };
    expect(Object.keys(i18n).sort()).toEqual([...LANGS].sort());
    for (const lang of LANGS) {
      expect({ lang, words: [i18n[lang].mr_none_title, i18n[lang].mr_none_sub] }).toEqual({ lang, words: EXPECTED[lang] });
      for (const key of ['mr_empty_title', 'mr_empty_sub']) expect({ lang, key, ok: typeof i18n[lang][key] === 'string' && i18n[lang][key].length > 0 }).toEqual({ lang, key, ok: true });
    }
    for (const lang of LANGS.filter((l) => l !== 'EN')) for (const key of ['mr_none_title', 'mr_none_sub']) expect({ lang, key, copy: i18n[lang][key] === i18n.EN[key] }).toEqual({ lang, key, copy: false });
    expect(i18n.EN.mr_empty_title).toBe('No requests match your filters');
    expect(i18n.EN.mr_empty_sub).toBe('Try changing or resetting the filters.');
  });
});
