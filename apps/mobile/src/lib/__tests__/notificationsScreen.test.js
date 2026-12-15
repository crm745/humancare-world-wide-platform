/* global describe, test, expect, jest, afterEach, __dirname */
// How the Notifications screen, Home, the push tap handler and the layout are wired to the notification API and link mapping.
// The mobile jest setup tests pure logic only (no renderer), so these read the source, like the other screen tests here.
const fs = require('fs');
const path = require('path');

const read = (relative) => fs.readFileSync(path.join(__dirname, relative), 'utf8');
const screen = read('../../app/notifications.js');
const handler = read('../../components/NotificationTapHandler.js');
const layout = read('../../app/_layout.js');
const home = read('../../app/(tabs)/home.js');
const i18n = JSON.parse(read('../../data/i18n.json'));

describe('the list', () => {
  test('rows are pressable, mark the notification read and open its link; a notification with no link is only marked read', () => {
    expect(screen).toContain('<Card key={n.id} onPress={() => open(n)}');
    expect(screen).toContain('if (!n.readAt) readOne(n.id);');
    expect(screen).toContain('const target = targetFromNotification(n);');
    expect(screen).toContain('if (target) router.push(target);');
  });

  test('read and read-all go through the API and only update the screen after the server accepted them', () => {
    expect(screen).toContain('markNotificationRead(id)');
    expect(screen).toContain('markAllNotificationsRead');
    // the change is applied after `await call()` succeeded; a failure returns before it, with a toast
    const perform = screen.slice(screen.indexOf('const perform = useCallback'), screen.indexOf('const readOne'));
    expect(perform.indexOf('await call();')).toBeGreaterThan(-1);
    expect(perform.indexOf('toast(t(\'notif_action_failed\'))')).toBeGreaterThan(perform.indexOf('await call();'));
    expect(perform.indexOf('return false;')).toBeLessThan(perform.indexOf('const next = change('));
    expect(perform).toContain('if (inFlight.current.has(key)) return false;'); // a repeat tap while one is running is ignored
    expect(perform).toContain("setCached('notifications'"); // the cached list takes the change too
    expect(perform).toContain('reload();'); // and the list is quietly re-read
  });

  test('mark all read is offered only when something is unread', () => {
    expect(screen).toContain('{hasUnread(items) ? (');
    expect(screen).toContain("t('notif_mark_all_read')");
  });

  // The individual Delete action was removed from the cards. The delete API helper (lib/notificationsApi.js), withDeleted
  // (lib/notificationsView.js), the backend route and the notif_delete* strings are kept; only this screen stops using them.
  test('cards have no Delete action: no trash button, no confirmation popup, no delete request', () => {
    expect(screen).not.toContain('Trash');
    expect(screen).not.toContain("t('notif_delete')");
    expect(screen).not.toMatch(/notif_delete_(title|message|confirm)|notif_cancel/);
    expect(screen).not.toMatch(/confirmRemove|\bremove\(/);
    expect(screen).not.toMatch(/deleteNotification|withDeleted/);
    expect(screen).not.toMatch(/Alert\.alert|globalThis\.confirm/);
    expect(screen).not.toMatch(/import \{[^}]*\bAlert\b[^}]*\} from 'react-native'/);
  });

  test('the existing skeleton, pull-to-refresh, failure and fade-in behaviour is kept', () => {
    expect(screen).toContain('<AppRefreshControl refreshing={refreshing} onRefresh={onRefresh} />');
    expect(screen).toContain("onRefreshError: () => toast(t('sk_refresh_failed')),");
    expect(screen).toContain('<Reveal animate={gate.wasShown}');
    expect(screen).not.toContain('<Spinner');
  });

  test('the two preference switches use the saved values and move only after the server saved them', () => {
    expect(screen).toContain('fetchPreferences()');
    expect(screen).toContain("t('notif_pref_in_app')");
    expect(screen).toContain("t('notif_pref_push')");
    expect(screen).toContain("value={prefs.inAppEnabled}");
    expect(screen).toContain("value={prefs.pushEnabled}");
    const change = screen.slice(screen.indexOf('const changePref'), screen.indexOf('return (\n    <Screen>'));
    expect(change).toContain('setPrefs(await updatePreferences({ [key]: value }));'); // set from the server's answer, not optimistically
    expect(change).toContain("toast(t('notif_action_failed'))");
    expect(change).toContain('if (!prefs || savingPref) return;');
  });

  test('it is patient-only: no corporate code is imported', () => {
    expect(screen).not.toMatch(/corporate/i);
  });
});

describe('push tap handling', () => {
  test('uses the same link mapping as the list, listens for taps, handles a cold start and cleans up', () => {
    expect(handler).toContain("import { targetFromPushResponse } from '../lib/notificationLink'");
    expect(handler).toContain('Notifications.addNotificationResponseReceivedListener(handle)');
    expect(handler).toContain('handle(Notifications.getLastNotificationResponse())');
    expect(handler).toContain('Notifications.clearLastNotificationResponse()');
    expect(handler).toContain('if (subscription) subscription.remove();');
    expect(handler).toContain('Notifications.DEFAULT_ACTION_IDENTIFIER');
  });

  test('acts only for a signed-in patient past the splash, and clears an unused tap when signed out or corporate', () => {
    expect(handler).toContain("authStatus === 'authed' && !isCorporate && pastSplash");
    expect(handler).toContain("authStatus === 'anon' || (authStatus === 'authed' && isCorporate)");
    expect(handler).toContain("const pastSplash = pathname !== '/';");
  });

  test('never imports expo-notifications in Expo Go or on the web (same rule as the registration helper)', () => {
    expect(handler).toContain("if (Platform.OS === 'web' || isExpoGo) return undefined;");
    expect(handler).toContain("await import('expo-notifications')");
    expect(handler).not.toMatch(/^import .*expo-notifications/m);
  });

  test('is mounted once, in the app shell', () => {
    expect(layout).toContain("import { NotificationTapHandler } from '../components/NotificationTapHandler';");
    expect(layout.match(/<NotificationTapHandler \/>/g)).toHaveLength(1);
  });
});

describe('Home and registration are as before', () => {
  test('the bell still comes from the unread-only list; Home re-reads it when it comes back into front', () => {
    expect(home).toContain("apiGet('/notifications?unreadOnly=true')");
    expect(home).toContain('hasUnread: unread.status === \'fulfilled\' && unread.value.notifications.length > 0');
    expect(home).toContain('useRefreshOnFocus(reload, { enabled: !isCorporate });');
  });

  // Device registration now lives in lib/deviceRegistry.js (see deviceRegistry.test.js); the legacy call is kept and the
  // Notifications screen and the tap handler stay free of it.
  test('the legacy push-token call is kept; the screen and the tap handler know nothing about devices', () => {
    const reg = read('../pushNotifications.js');
    expect(reg).toContain("apiPost('/auth/push-token', { pushToken })");
    for (const source of [screen, handler]) expect(source).not.toMatch(/unregister|NotificationDevice|deviceId|\/devices/i);
  });
});

describe('strings', () => {
  const KEYS = ['notif_pref_in_app', 'notif_pref_push', 'notif_mark_all_read', 'notif_delete', 'notif_action_failed',
    'notif_delete_title', 'notif_delete_message', 'notif_cancel', 'notif_delete_confirm'];
  test('every new string exists in all six languages', () => {
    for (const lang of ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN']) for (const key of KEYS) expect(typeof i18n[lang][key]).toBe('string');
    for (const lang of ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN']) for (const key of KEYS) expect(i18n[lang][key].length).toBeGreaterThan(['JA', 'ZH-CN'].includes(lang) ? 1 : 2); // a whole word is two characters in Japanese and Chinese
  });
});

// ---- The screen itself, rendered (behaviour, not its source text) ------------------------------------------------------------------
// jest here runs in plain Node with no React renderer (jest.config.js), so the screen is rendered by a small hook runner: useState / useRef keep their values
// between renders, a state change renders again, and effects run after each render. JSX becomes plain { type, props } objects; every child component and
// native piece is a name, so only this screen's own tree is built. The API, the router and the cache are fakes (no network). Dummy data only.
// The mocks are scoped to these tests (jest.isolateModules + jest.doMock).
const mockRuntime = { current: null };

function loadRenderedScreen() {
  const fakes = {
    markNotificationRead: jest.fn(() => Promise.resolve({})),
    markAllNotificationsRead: jest.fn(() => Promise.resolve({})),
    deleteNotification: jest.fn(() => Promise.resolve({})),
    fetchPreferences: jest.fn(() => Promise.resolve({ inAppEnabled: true, pushEnabled: true })),
    updatePreferences: jest.fn((p) => Promise.resolve({ inAppEnabled: true, pushEnabled: true, ...p })),
    push: jest.fn(),
    alert: jest.fn(),
    setCached: jest.fn(),
  };
  let Notifications;
  jest.isolateModules(() => {
    const slot = (make) => { const rt = mockRuntime.current; const k = rt.i++; if (!rt.slots[k]) rt.slots[k] = make(); return rt.slots[k]; };
    const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, n) => Object.is(x, b[n]));
    jest.doMock('react', () => ({
      useState: (init) => {
        const s = slot(() => ({ v: typeof init === 'function' ? init() : init }));
        const rt = mockRuntime.current;
        return [s.v, (next) => { const v = typeof next === 'function' ? next(s.v) : next; if (Object.is(v, s.v)) return; s.v = v; if (rt.mounted) rt.render(); }];
      },
      useRef: (init) => slot(() => ({ current: init })),
      useCallback: (fn) => fn,
      useEffect: (fn, deps) => { const s = slot(() => ({ deps: null, first: true })); if (s.first || deps === undefined || !same(s.deps, deps)) { s.first = false; s.deps = deps; mockRuntime.current.effects.push(fn); } },
    }));
    const element = (type, props, key) => ({ type, props: props || {}, key });
    jest.doMock('react-native-css-interop/jsx-runtime', () => ({ jsx: element, jsxs: element, Fragment: 'Fragment' }));
    jest.doMock('react-native-css-interop/jsx-dev-runtime', () => ({ jsxDEV: element, Fragment: 'Fragment' }));
    jest.doMock('nativewind/jsx-runtime', () => ({ jsx: element, jsxs: element, Fragment: 'Fragment' }));
    jest.doMock('nativewind/jsx-dev-runtime', () => ({ jsxDEV: element, Fragment: 'Fragment' }));
    // Alert is offered so a popup would be caught if the screen ever opened one again.
    jest.doMock('react-native', () => ({ View: 'View', Pressable: 'Pressable', Alert: { alert: fakes.alert }, Platform: { OS: 'ios', select: (o) => o.ios ?? o.default } }));
    jest.doMock('expo-router', () => ({ router: { push: fakes.push } }));
    jest.doMock('lucide-react-native', () => new Proxy({}, { get: (_, name) => (name === '__esModule' ? false : String(name)) }));
    jest.doMock('../../state/AppContext', () => ({ useApp: () => mockRuntime.current.app }));
    jest.doMock('../api', () => ({ apiGet: jest.fn() }));
    jest.doMock('../nav', () => ({ goBack: jest.fn() }));
    jest.doMock('../notificationLink', () => ({ targetFromNotification: (n) => (n.data && n.data.screen) || null }));
    jest.doMock('../notificationsApi', () => ({
      markNotificationRead: fakes.markNotificationRead,
      markAllNotificationsRead: fakes.markAllNotificationsRead,
      deleteNotification: fakes.deleteNotification,
      fetchPreferences: fakes.fetchPreferences,
      updatePreferences: fakes.updatePreferences,
    }));
    jest.doMock('../screenCache', () => ({ setCached: fakes.setCached }));
    jest.doMock('../tracking/palette', () => ({ TRACKING_PALETTE: { brand: '#123456' } }));
    jest.doMock('../trackingBanner', () => ({ relativeParts: () => null, relativeText: () => 'Just now' }));
    jest.doMock('../useResource', () => ({ useResource: () => mockRuntime.current.resource }));
    jest.doMock('../../components/layout', () => ({ Body: 'Body', Screen: 'Screen', TopBar: 'TopBar' }));
    jest.doMock('../../components/ui', () => ({ Button: 'Button', Card: 'Card', Spacer: 'Spacer', Text: 'Text' }));
    jest.doMock('../../components/request/fields', () => ({ SwitchRow: 'SwitchRow' }));
    jest.doMock('../../components/AppRefreshControl', () => ({ AppRefreshControl: 'AppRefreshControl' }));
    jest.doMock('../../components/LoadFailure', () => ({ LoadFailure: 'LoadFailure' }));
    jest.doMock('../../components/network/CachedNote', () => ({ CachedNote: 'CachedNote' }));
    jest.doMock('../../components/skeleton/HighlightFill', () => ({ HighlightFill: 'HighlightFill' }));
    jest.doMock('../../components/skeleton/Reveal', () => ({ Reveal: 'Reveal' }));
    jest.doMock('../../components/skeleton/hooks', () => ({ useSkeletonGate: () => ({ visible: false, wasShown: false }) }));
    jest.doMock('../../components/skeleton/screens', () => ({ RowsSkeleton: 'RowsSkeleton' }));
    jest.doMock('../../theme/colors', () => ({ COLORS: { primary: '#0000AA' } }));
    Notifications = require('../../app/notifications').default;
  });
  return { Notifications, fakes };
}

// Dummy notifications: one unread with a link, one unread with no link, one already read with a link.
const DUMMY = () => [
  { id: 101, kind: 'stage_update', title: 'Test update', body: 'Dummy body', readAt: null, createdAt: '2026-01-01T10:00:00.000Z', data: { screen: '/test-target-a' } },
  { id: 102, kind: 'document', title: 'Test document', body: null, readAt: null, createdAt: '2026-01-01T09:00:00.000Z', data: null },
  { id: 103, kind: 'system', title: 'Test notice', body: null, readAt: '2026-01-01T08:30:00.000Z', createdAt: '2026-01-01T08:00:00.000Z', data: { screen: '/test-target-c' } },
];

function mountScreen(list = DUMMY()) {
  const { Notifications, fakes } = loadRenderedScreen();
  const toast = jest.fn();
  const reload = jest.fn();
  const rt = {
    slots: [], i: 0, effects: [], mounted: false, tree: null,
    app: { t: (key) => key, toast },
    resource: { data: list, loading: false, error: null, reload, onRefresh: jest.fn(), refreshing: false, highlight: [] },
  };
  rt.render = () => {
    mockRuntime.current = rt;
    rt.i = 0;
    rt.effects = [];
    rt.tree = Notifications();
    for (const fn of rt.effects) fn();
  };
  rt.render();
  rt.mounted = true;
  return { rt, fakes, toast, reload };
}

const settle = async () => { for (let n = 0; n < 10; n += 1) await Promise.resolve(); };

function findAll(node, test, out = []) {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((child) => findAll(child, test, out)); return out; }
  if (test(node)) out.push(node);
  return findAll(node.props && node.props.children, test, out);
}
const cardsOf = (tree) => findAll(tree, (n) => n.type === 'Card' && typeof n.props.onPress === 'function');
const cardById = (tree, id) => cardsOf(tree).find((c) => c.key === id);
const unreadDotsOf = (node) => findAll(node, (n) => n.props.accessibilityLabel === 'notif_unread');
const markAllButtonOf = (tree) => findAll(tree, (n) => n.type === 'Pressable' && n.props.accessibilityLabel === 'notif_mark_all_read')[0];

describe('the screen, rendered', () => {
  afterEach(() => { delete globalThis.confirm; });

  test('every card is shown, with no Delete (trash) button on any of them', async () => {
    const { rt } = mountScreen();
    await settle();
    const cards = cardsOf(rt.tree);
    expect(cards.map((c) => c.key)).toEqual([101, 102, 103]);
    for (const card of cards) {
      expect(findAll(card, (n) => n.type === 'Pressable')).toHaveLength(0); // the card itself is the only thing to press
      expect(findAll(card, (n) => n.type === 'Trash')).toHaveLength(0);
    }
    expect(findAll(rt.tree, (n) => n.props.accessibilityLabel === 'notif_delete')).toHaveLength(0);
    expect(findAll(rt.tree, (n) => n.type === 'Trash')).toHaveLength(0);
  });

  test('no delete confirmation popup appears and no delete request is sent, whatever is pressed', async () => {
    globalThis.confirm = jest.fn(() => true);
    const { rt, fakes } = mountScreen();
    await settle();
    for (const card of cardsOf(rt.tree)) card.props.onPress();
    await settle();
    const markAll = markAllButtonOf(rt.tree);
    if (markAll) markAll.props.onPress();
    await settle();
    expect(fakes.alert).not.toHaveBeenCalled();
    expect(globalThis.confirm).not.toHaveBeenCalled();
    expect(fakes.deleteNotification).not.toHaveBeenCalled();
    expect(cardsOf(rt.tree)).toHaveLength(3); // nothing was taken off the list
  });

  test('opening an unread notification marks it read and goes to its linked screen', async () => {
    const { rt, fakes, reload } = mountScreen();
    await settle();
    expect(unreadDotsOf(cardById(rt.tree, 101))).toHaveLength(1);
    cardById(rt.tree, 101).props.onPress();
    expect(fakes.push).toHaveBeenCalledWith('/test-target-a');
    expect(fakes.markNotificationRead).toHaveBeenCalledWith(101);
    await settle();
    expect(unreadDotsOf(cardById(rt.tree, 101))).toHaveLength(0); // read once the server accepted it
    expect(fakes.setCached).toHaveBeenCalledWith('notifications', expect.any(Array));
    expect(reload).toHaveBeenCalled();
  });

  test('a notification with no link is only marked read; an already read one only opens', async () => {
    const { rt, fakes } = mountScreen();
    await settle();
    cardById(rt.tree, 102).props.onPress();
    expect(fakes.markNotificationRead).toHaveBeenCalledWith(102);
    expect(fakes.push).not.toHaveBeenCalled();
    await settle();
    expect(unreadDotsOf(cardById(rt.tree, 102))).toHaveLength(0);
    fakes.markNotificationRead.mockClear();
    cardById(rt.tree, 103).props.onPress();
    expect(fakes.push).toHaveBeenCalledWith('/test-target-c');
    expect(fakes.markNotificationRead).not.toHaveBeenCalled();
  });

  test('if marking read fails, the card stays unread and the patient is told', async () => {
    const { rt, fakes, toast } = mountScreen();
    fakes.markNotificationRead.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    await settle();
    cardById(rt.tree, 101).props.onPress();
    await settle();
    expect(toast).toHaveBeenCalledWith('notif_action_failed');
    expect(unreadDotsOf(cardById(rt.tree, 101))).toHaveLength(1);
  });

  test('Mark all read is shown while something is unread, marks everything read, then goes away', async () => {
    const { rt, fakes } = mountScreen();
    await settle();
    expect(unreadDotsOf(rt.tree)).toHaveLength(2);
    const markAll = markAllButtonOf(rt.tree);
    expect(markAll).toBeTruthy();
    markAll.props.onPress();
    expect(fakes.markAllNotificationsRead).toHaveBeenCalledTimes(1);
    await settle();
    expect(unreadDotsOf(rt.tree)).toHaveLength(0);
    expect(markAllButtonOf(rt.tree)).toBeUndefined();
    expect(cardsOf(rt.tree)).toHaveLength(3);
  });

  test('with nothing unread there is no Mark all read; with no notifications the empty message shows', async () => {
    const read = mountScreen(DUMMY().map((n) => ({ ...n, readAt: n.readAt || '2026-01-01T11:00:00.000Z' })));
    await settle();
    expect(markAllButtonOf(read.rt.tree)).toBeUndefined();
    const none = mountScreen([]);
    await settle();
    expect(cardsOf(none.rt.tree)).toHaveLength(0);
    expect(findAll(none.rt.tree, (n) => n.type === 'Text' && n.props.children === 'notif_empty')).toHaveLength(1);
  });

  test('the two preference switches still load and save', async () => {
    const { rt, fakes } = mountScreen();
    await settle();
    expect(fakes.fetchPreferences).toHaveBeenCalledTimes(1);
    const switches = findAll(rt.tree, (n) => n.type === 'SwitchRow');
    expect(switches.map((s) => s.props.label)).toEqual(['notif_pref_in_app', 'notif_pref_push']);
    switches[1].props.onChange(false);
    await settle();
    expect(fakes.updatePreferences).toHaveBeenCalledWith({ pushEnabled: false });
  });
});
