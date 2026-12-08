/* global describe, test, expect, __dirname */
// Home's "Recent Active Request": the ONE card is the most recently SUBMITTED request that is still active (createdAt, never updatedAt); the Tracking tab still lists every active request;
// a new submission makes the tab screens load again as soon as they come back into front; the heading in six languages. Made-up requests only (no real patient data).
const fs = require('fs');
const path = require('path');
const I18N = require('../../data/i18n.json');
const { translate } = require('../translate');
const { toListItem } = require('../requestShape');
const A = require('../activeRequests');
const { markRequestsChanged, requestsChangeCount } = require('../requestsChanged');

const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const t = (key, values) => translate(I18N, 'EN', key, values);
const read = (...p) => fs.readFileSync(path.join(__dirname, '..', '..', ...p), 'utf8').replace(/\r\n/g, '\n');

const req = (id, created, extra = {}) => ({
  id, referenceNumber: `REQ-${id}`, serviceType: 'Ground Ambulance', serviceKey: 'ground', status: 'submitted', reviewStatus: null,
  origin: 'Pune, Maharashtra, India', destination: 'Mumbai, Maharashtra, India', createdAt: created, updatedAt: created, ...extra,
});
// The server sends the list newest first (requests.service.js: orderBy createdAt desc); the tests also feed it in other orders.
const home = (list) => A.homeActiveSection(list.map(toListItem));
const shownId = (list) => { const s = home(list); return s.recent ? s.recent.rawId : null; };

describe('1-3. zero, one and several active requests', () => {
  test('zero: the section is not drawn (the screen as before)', () => {
    expect(home([])).toMatchObject({ visible: false, recent: null, shown: [], count: 0 });
    expect(home([req(1, '2026-12-01T09:00:00Z', { status: 'completed' }), req(2, '2026-12-02T09:00:00Z', { status: 'cancelled' })]).visible).toBe(false);
  });
  test('one: that request', () => {
    expect(shownId([req(1, '2026-12-01T09:00:00Z', { status: 'in_progress' })])).toBe(1);
  });
  test('several: the most recently submitted', () => {
    const list = [req(1, '2026-12-01T09:00:00Z'), req(3, '2026-12-05T09:00:00Z', { status: 'in_progress' }), req(2, '2026-12-03T09:00:00Z')];
    expect(shownId(list)).toBe(3);
    expect(home(list).shown).toHaveLength(1);
  });
});

describe('4-5. a new submission while others are active', () => {
  test('the new request is the one on Home, whatever order the list comes in', () => {
    const before = [req(2, '2026-12-03T09:00:00Z', { status: 'in_progress' }), req(1, '2026-12-01T09:00:00Z')];
    expect(shownId(before)).toBe(2);
    const fresh = req(3, '2026-12-08T10:15:00Z');
    expect(shownId([fresh, ...before])).toBe(3);
    expect(shownId([...before, fresh])).toBe(3);
  });
  test('a submission bumps the change count, and the tab screens load again on their next focus because of it, however soon', () => {
    const before = requestsChangeCount();
    markRequestsChanged();
    expect(requestsChangeCount()).toBe(before + 1);
    const hook = read('lib', 'useTabRefresh.js');
    expect(hook).toContain('const changed = requestsChangeCount() !== seenChanges.current;');
    expect(hook).toContain('if (changed || shouldRefreshOnFocus(');
    const review = read('app', 'request', 'review.js');
    expect(review).toContain("import { markRequestsChanged } from '../../lib/requestsChanged';");
    expect(review.match(/markRequestsChanged\(\);/g)).toHaveLength(2); // a new save, and an earlier send the server already had
    expect(read('app', '(tabs)', 'home.js')).toContain('useRefreshOnFocus(reload, { enabled: !isCorporate });');
  });
  test('the submission and navigation are otherwise unchanged (the Submitted screen, then Home in place)', () => {
    const review = read('app', 'request', 'review.js');
    expect(review.match(/navReplace\(\{ pathname: '\/request\/submitted'/g).length).toBeGreaterThanOrEqual(3);
    expect(read('app', 'request', 'submitted.js')).toContain("navReplace('/home')");
  });
});

describe('6. an update to an older request does not move it in front', () => {
  test('updatedAt is ignored: the newer submission stays on Home', () => {
    const older = req(1, '2026-12-01T09:00:00Z', { status: 'in_progress', updatedAt: '2026-12-08T11:59:00Z', reviewStatus: 'changes_requested' });
    const newer = req(2, '2026-12-04T09:00:00Z', { updatedAt: '2026-12-04T09:00:00Z' });
    expect(shownId([older, newer])).toBe(2);
    // the Tracking tab's own order is unchanged (action required first, then the last update)
    expect(home([older, newer]).active.map((i) => i.rawId)).toEqual([1, 2]);
  });
  test('the selection reads createdAt (or the review\'s submittedAt), never updatedAt', () => {
    const src = read('lib', 'activeRequests.js');
    const fn = src.slice(src.indexOf('export function submittedAtOf'), src.indexOf('const idOf'));
    expect(fn).toContain('raw.createdAt, raw.submittedAt');
    expect(fn.replace(/\/\/.*$/gm, '')).not.toContain('updatedAt');
  });
});

describe('7-8. the most recent one is completed or cancelled', () => {
  test('the next most recently submitted active request takes its place', () => {
    const a = req(1, '2026-12-01T09:00:00Z');
    const b = req(2, '2026-12-03T09:00:00Z', { status: 'in_progress' });
    const c = req(3, '2026-12-05T09:00:00Z');
    expect(shownId([c, b, a])).toBe(3);
    expect(shownId([{ ...c, status: 'completed' }, b, a])).toBe(2);
    expect(shownId([{ ...c, status: 'cancelled' }, { ...b, status: 'completed' }, a])).toBe(1);
    expect(shownId([{ ...c, status: 'cancelled' }, { ...b, status: 'completed' }, { ...a, status: 'completed' }])).toBeNull();
  });
});

describe('missing and equal times', () => {
  test('a request without a (valid) time goes after every request that has one', () => {
    expect(shownId([req(9, null), req(1, '2026-12-01T09:00:00Z')])).toBe(1);
    expect(shownId([req(9, 'not a date'), req(1, '2026-12-01T09:00:00Z')])).toBe(1);
    expect(shownId([req(9, undefined, { submittedAt: '2026-12-06T09:00:00Z' }), req(1, '2026-12-01T09:00:00Z')])).toBe(9); // the review's time when createdAt is missing
  });
  test('equal or missing times: the higher request id (saved later) wins, then the list\'s own order; never a crash', () => {
    expect(shownId([req(4, '2026-12-01T09:00:00Z'), req(7, '2026-12-01T09:00:00Z')])).toBe(7);
    expect(shownId([req(4, null), req(7, null)])).toBe(7);
    const noId = (ref, created) => ({ ...req(0, created), id: undefined, referenceNumber: ref });
    expect(home([noId('REQ-A', null), noId('REQ-B', null)]).recent.id).toBe('REQ-A');
    for (const bad of [null, undefined, 'x', 42, {}]) expect(A.recentActiveRequest(bad)).toBeNull();
  });
});

describe('9. the Tracking tab still lists every active request', () => {
  test('`active` holds them all, in the Tracking order; the Tracking screen uses activeRequestsOf, not the Home selection', () => {
    const list = Array.from({ length: 7 }, (_, i) => req(i + 1, `2026-12-0${i + 1}T09:00:00Z`));
    const s = home(list);
    expect(s.active).toHaveLength(7);
    expect(s.shown).toHaveLength(1);
    const tracking = read('app', '(tabs)', 'active-tracking.js');
    expect(tracking).toContain('const active = activeRequestsOf(rows || []);');
    expect(tracking).not.toMatch(/homeActiveSection|recentActiveRequest/);
  });
  test('Track Request opens THAT request\'s Tracking Details', () => {
    expect(read('app', '(tabs)', 'home.js')).toContain("onTrack={(item) => router.push({ pathname: '/request-tracking', params: { id: item.rawId } })}");
    expect(read('components', 'home', 'ActiveRequestCard.js')).toContain('onTrack={() => onTrack(item)}');
  });
});

describe('the card', () => {
  test('service, request id, route, status and Track Request; no "Submitted" date line', () => {
    const v = A.activeCardView(toListItem(req(5, '2026-12-05T09:00:00Z')), t);
    expect(v.name).toBe('Ground Ambulance');
    expect(v.reference).toBe('REQ-5');
    expect(v.route).toEqual({ from: 'Pune', to: 'Mumbai' });
    expect(v.statusLabel.trim()).not.toBe('');
    expect(v.submitted).toBeUndefined();
    expect(v.label).not.toMatch(/Submitted \d/);
    const component = read('components', 'home', 'ActiveRequestCard.js');
    expect(component).not.toMatch(/showSubmitted|sub_submitted_on|\{submitted/);
    expect(component).toContain("export function ActiveRequestCard({ item, onOpen, onTrack, isNew, variant = 'full' })");
    // Home's card shows the progress bar but no "Step 1 of 4 · Request received" line; only the compact card (My Requests) draws StepLine, beside its button
    const progress = component.slice(component.indexOf('function Progress('), component.indexOf('export function ActiveRequestCard'));
    expect(progress).not.toContain('<StepLine');
    expect(component.match(/<StepLine /g)).toHaveLength(1);
  });
});

describe('10. the heading in six languages', () => {
  test('"Recent Active Request", translated in every language, the same keys everywhere', () => {
    expect(I18N.EN.home_recent_active_request).toBe('Recent Active Request');
    for (const lang of LANGS) {
      expect(typeof I18N[lang].home_recent_active_request).toBe('string');
      expect(I18N[lang].home_recent_active_request.trim()).not.toBe('');
      if (lang !== 'EN') expect(I18N[lang].home_recent_active_request).not.toBe(I18N.EN.home_recent_active_request);
    }
    const keys = Object.keys(I18N.EN).sort();
    for (const lang of LANGS) expect(Object.keys(I18N[lang]).sort()).toEqual(keys);
    expect(read('components', 'home', 'ActiveRequestCard.js')).toContain("{t('home_recent_active_request')}");
    expect(JSON.stringify(I18N)).not.toMatch(/Latest Request|Your Recent Request/);
  });
});

describe('the "View all (N)" link', () => {
  const component = read('components', 'home', 'ActiveRequestCard.js');
  test('shown for 2 or more active requests (with the real count), hidden for 1', () => {
    expect(component).toContain('const viewAll = section.count >= 2 && onViewAll;');
    const one = home([req(1, '2026-12-01T09:00:00Z')]);
    const three = home([req(1, '2026-12-01T09:00:00Z'), req(2, '2026-12-02T09:00:00Z', { status: 'in_progress' }), req(3, '2026-12-03T09:00:00Z')]);
    expect(one.count >= 2).toBe(false);
    expect(three.count >= 2).toBe(true);
    expect(three.count).toBe(3);
    expect(translate(I18N, 'EN', 'home_view_all_active', { count: three.count })).toBe('View all (3)');
  });
  test('it sits at the end of the heading row and opens the Tracking tab', () => {
    expect(component).toContain("justifyContent: 'space-between', gap: 12");
    expect(component).toContain("{t('home_view_all_active', { count: section.count })}");
    expect(component).toContain("accessibilityLabel={t('home_view_all_active_a11y', { count: section.count })}");
    expect(read('app', '(tabs)', 'home.js')).toContain("onViewAll={() => switchTab('/active-tracking')}");
  });
  test('both strings in every supported language, with the count kept', () => {
    for (const lang of LANGS) {
      for (const key of ['home_view_all_active', 'home_view_all_active_a11y']) {
        expect(I18N[lang][key]).toContain('{{count}}');
        if (lang !== 'EN') expect(I18N[lang][key]).not.toBe(I18N.EN[key]);
      }
    }
  });
});

describe('after a submission Home shows the skeleton, not the previous card, until it has loaded again', () => {
  test('a listener hears every change and can stop listening', () => {
    const { onRequestsChanged } = require('../requestsChanged');
    const heard = [];
    const stop = onRequestsChanged((n) => heard.push(n));
    markRequestsChanged();
    markRequestsChanged();
    stop();
    markRequestsChanged();
    expect(heard).toHaveLength(2);
    expect(heard[1]).toBe(heard[0] + 1);
  });
  test('Home turns the skeleton on at the submission and off when a load completes (whatever its result)', () => {
    const src = read('app', '(tabs)', 'home.js');
    expect(src).toContain('useEffect(() => (isCorporate ? undefined : onRequestsChanged(() => setAwaitingNew(true))), [isCorporate]);');
    expect(src).toContain('const reload = useCallback(() => Promise.resolve(load()).finally(() => setAwaitingNew(false)), [load]);');
    expect(src).toContain("{awaitingNew ? <ActiveRequestSkeleton label={t('sk_loading_requests')} />");
  });
});
