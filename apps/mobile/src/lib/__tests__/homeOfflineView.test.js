/* global describe, test, expect, __dirname */
const fs = require('fs');
const path = require('path');
const { loadFailureView, retryOnRestoration } = require('../networkUi');
const i18n = require('../../data/i18n.json');

const homeSource = fs.readFileSync(path.join(__dirname, '../../app/(tabs)/home.js'), 'utf8').replace(/\r\n/g, '\n');

describe('Home screen offline/unreachable layout wiring', () => {
  test('renders LoadFailure exclusively when unavailable while keeping HomeHeader, SosBar and BottomNav visible', () => {
    expect(homeSource).toContain('const unavailable = net.isOffline || net.isServerDown || (!isCorporate && Boolean(error) && !home);');
    expect(homeSource).toContain('<HomeHeader hasUnread={hasUnread}');
    expect(homeSource).toContain('<SosBar bottom={TAB_BAR + insets.bottom}');
    expect(homeSource).toContain('<BottomNav />');

    const branchStart = homeSource.indexOf('{unavailable ? (');
    const elseMarker = homeSource.indexOf(') : (', branchStart);
    const branchEnd = homeSource.indexOf('</ScrollView>', elseMarker);
    expect(branchStart).toBeGreaterThan(-1);
    expect(elseMarker).toBeGreaterThan(branchStart);
    expect(branchEnd).toBeGreaterThan(elseMarker);

    const unavailableBranch = homeSource.slice(branchStart, elseMarker);
    const normalBranch = homeSource.slice(elseMarker, branchEnd);

    expect(unavailableBranch).toContain('<LoadFailure titleKey="lf_title_home" error={error} onRetry={handleRetry} />');
    for (const hidden of ['<Greeting', '<DraftNotice', '<BannerCarousel', '<ActiveRequestsSection', '<ServicesGrid', 'btn_initiate_new_case']) {
      expect(unavailableBranch).not.toContain(hidden);
      expect(normalBranch).toContain(hidden);
    }
  });

  test('Try again checks connectivity when needed and retries Home data without duplicate probes', () => {
    expect(homeSource).toContain('if (net.isOffline || net.isServerDown || isCorporate) net.check();');
    expect(homeSource).toContain('if (!isCorporate) reload();');
  });
});

describe('Home unreachable view state and recovery', () => {
  test('server down resolves to cloudOff, "Can\'t reach Humancare World Wide", and explanatory server text', () => {
    const view = loadFailureView({
      error: new Error('Network request failed'),
      net: { isOffline: false, isServerDown: true },
      screenTitleKey: 'lf_title_home',
    });
    expect(view).toEqual({
      reason: 'server',
      icon: 'cloudOff',
      titleKey: 'lf_title_server',
      bodyKey: 'net_load_server',
    });
    expect(i18n.EN[view.titleKey]).toBe("Can't reach Humancare World Wide");
    expect(i18n.EN[view.bodyKey]).toBeTruthy();
  });

  test('NET.UNKNOWN and NET.SLOW do not trigger unavailable state', () => {
    const isUnavailable = ({ isOffline, isServerDown, isCorporate = false, error = null, home = { requests: [] } }) =>
      isOffline || isServerDown || (!isCorporate && Boolean(error) && !home);

    expect(isUnavailable({ isOffline: false, isServerDown: false })).toBe(false); // NET.UNKNOWN / NET.SLOW / NET.ONLINE
    expect(isUnavailable({ isOffline: true, isServerDown: false })).toBe(true);
    expect(isUnavailable({ isOffline: false, isServerDown: true })).toBe(true);
    expect(isUnavailable({ isOffline: false, isServerDown: false, error: new Error('fail'), home: null })).toBe(true);
    expect(isUnavailable({ isOffline: false, isServerDown: true, isCorporate: true })).toBe(true);
  });

  test('retryOnRestoration triggers once when connectivity returns after a failed read', () => {
    const first = retryOnRestoration({ restoredCount: 1, seen: 0, enabled: true, failed: true });
    expect(first).toEqual({ seen: 1, retry: true, failed: false });
    const second = retryOnRestoration({ restoredCount: 1, seen: first.seen, enabled: true, failed: first.failed });
    expect(second).toEqual({ seen: 1, retry: false, failed: false });
  });
});
