/* global describe, test, expect, jest, __dirname */
// The Google Review invitation that replaced the in-app star rating and comment (lib/googleReview.js, lib/legacyFeedback.js,
// components/review/GoogleReviewInvite.js, app/request-feedback.js). Dummy data only; no real patient, request or account.
const fs = require('fs');
const path = require('path');
const G = require('../googleReview');
const L = require('../legacyFeedback');
const { openLink } = require('../openLink');

const SRC = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');
const code = (text) => text.replace(/\/\/.*$/gm, ''); // without the comments
const exists = (rel) => fs.existsSync(path.join(SRC, rel));
const I18N = JSON.parse(fs.readFileSync(path.join(SRC, 'data/i18n.json'), 'utf8'));

// The approved pages, exactly as supplied.
const AIR = { IN: 'https://g.page/r/Cb8Q8lCQUkM9EBM/review', AE: 'https://g.page/r/CaTWWtZUlM4JEBM/review', OM: 'https://g.page/r/CVVnkvB9IViPEBM/review', GB: 'https://g.page/r/CSnx5JbUySBvEBM/review', BD: 'https://g.page/r/CZfpTD065BpjEBM/review' };
const MORTAL = { IN: 'https://g.page/r/CTPVJQ15-4uwEBM/review', AE: 'https://g.page/r/CfROuN00kvuBEBM/review' };
const MVT = { IN: 'https://g.page/r/CaAC2wheY-FvEAE/review' };
const HOME = { IN: 'https://g.page/r/Cb8Q8lCQUkM9EBM/review' };
const GROUND = { IN: 'https://g.page/r/Cb8Q8lCQUkM9EBM/review', AE: 'https://g.page/r/CfROuN00kvuBEBM/review' };
const TRAIN_INDIA = 'https://g.page/r/CWpRcyAJkt_vEBM/review';
const NAMES = { IN: 'India', AE: 'United Arab Emirates', OM: 'Oman', GB: 'United Kingdom', BD: 'Bangladesh' };
const ALL = ['IN', 'AE', 'OM', 'GB', 'BD', 'US', 'SA', 'QA', 'DE'];

const expectFor = (keys, table) => {
  for (const key of keys) {
    for (const iso of ALL) {
      const want = table[iso] || null;
      expect({ key, iso, url: G.reviewUrlFor(key, iso) }).toEqual({ key, iso, url: want });
      if (NAMES[iso]) expect({ key, name: NAMES[iso], url: G.reviewUrlFor(key, NAMES[iso]) }).toEqual({ key, name: NAMES[iso], url: want });
    }
  }
};

describe('which Google Review page', () => {
  test('the table holds exactly the approved pages', () => {
    expect(G.REVIEW_URLS).toEqual({ air_ambulance: AIR, mortal: MORTAL, medvalue: MVT, homecare: HOME, ground: GROUND });
  });
  test('Air Ambulance: Private Charter and Commercial Airlines, by country (the Dubai page is the UAE entry)', () => {
    expectFor(['privatecharter', 'commercialair', 'commercialair_stretcher', 'commercialair_wheelchair', 'air'], AIR);
  });
  test('Teleconsultation and Doctor on Call (the house-call visit) use the matching Air Ambulance page', () => {
    expectFor(['tele'], AIR);
  });
  test('Mortal Remains, every key', () => expectFor(['mortal', 'mortal_domestic', 'mortal_international'], MORTAL));
  test('Medical Value Travel', () => expectFor(['medvalue'], MVT));
  test('Home Care', () => expectFor(['homecare'], HOME));
  test('Ground Ambulance', () => expectFor(['ground'], GROUND));
  test('not approved yet, or not a service of the app: never a page', () => {
    for (const key of ['hospital', 'marine', 'corporate', 'train', 'trainambulance', 'unknown', '', null, undefined, 42, '__proto__', 'constructor']) {
      for (const iso of ALL) expect(G.reviewUrlFor(key, iso)).toBeNull();
    }
    expect(JSON.stringify(G.REVIEW_URLS)).not.toContain(TRAIN_INDIA); // Train Ambulance stays unmapped: no such service in the app
  });
  test('unknown or unusable countries: never a page, and never a guess', () => {
    for (const country of ['', '  ', 'Dubai', 'UK', 'Inde', 'ind', 'XX', 'U.A.E', 'India, Mumbai', null, undefined, 91, {}, '__proto__']) {
      expect({ country, url: G.reviewUrlFor('privatecharter', country) }).toEqual({ country, url: null });
    }
    expect(G.reviewUrlFor('privatecharter', ' india ')).toBe(AIR.IN); // the exact name, whatever the case and spaces
    expect(G.reviewUrlFor('privatecharter', 'ae')).toBe(AIR.AE);
  });
  test('the country is the request\'s own (ServiceRequest.country), never the nationality or the phone country', () => {
    const source = read('lib/googleReview.js');
    expect(source).toContain('return reviewUrlFor(r.serviceKey, r.country);');
    expect(code(source)).not.toMatch(/nationality|phoneCountry|countryCode|\bcc\b/);
  });
});

describe('only a completed request', () => {
  const done = { id: 101, status: 'completed', serviceKey: 'homecare', country: 'India' };
  test('status exactly completed', () => {
    expect(G.reviewUrlForRequest(done)).toBe(HOME.IN);
    for (const status of ['submitted', 'in_progress', 'cancelled', 'Completed', 'completed ', '', null, undefined]) {
      expect(G.reviewUrlForRequest({ ...done, status })).toBeNull();
    }
    expect(G.reviewUrlForRequest(null)).toBeNull();
  });
  test('a My Requests item: its rawStatus and the request in raw', () => {
    const item = { id: 'REQ-1101', rawId: 101, status: 'completed', rawStatus: 'completed', raw: { serviceKey: 'mortal_international', country: 'AE' } };
    expect(G.reviewUrlForRequest(item)).toBe(MORTAL.AE);
    expect(G.reviewUrlForRequest({ ...item, rawStatus: 'in_progress' })).toBeNull();
  });
});

describe('what the screens show', () => {
  test('nothing without a page; nothing while loading; the sheet first; the card after a dismissal; nothing after opening', () => {
    expect(G.inviteMode({ url: null, loaded: true, userId: '7', record: null })).toBe('none');
    expect(G.inviteMode({ url: AIR.IN, loaded: false, userId: '7', record: null })).toBe('loading');
    expect(G.inviteMode({ url: AIR.IN, loaded: true, userId: '7', record: null })).toBe('sheet');
    expect(G.inviteMode({ url: AIR.IN, loaded: true, userId: '7', record: { status: 'dismissed' } })).toBe('card');
    expect(G.inviteMode({ url: AIR.IN, loaded: true, userId: '7', record: { status: 'opened' } })).toBe('none');
  });
  test('without a known account: never the automatic sheet (nothing could be remembered), only the card', () => {
    for (const userId of [null, undefined, '', '  ']) expect(G.inviteMode({ url: AIR.IN, loaded: true, userId, record: null })).toBe('card');
    expect(G.inviteMode({ url: AIR.IN, loaded: true, userId: null, record: { status: 'opened' } })).toBe('none');
  });
  test('cancelled or unfinished requests have no page, so no sheet and no card', () => {
    for (const status of ['cancelled', 'submitted', 'in_progress']) {
      const url = G.reviewUrlForRequest({ id: 1, status, serviceKey: 'privatecharter', country: 'IN' });
      expect(G.inviteMode({ url, loaded: true, userId: '7', record: null })).toBe('none');
    }
  });
});

describe('remembering the answer, per account and per request', () => {
  const memory = () => {
    const map = new Map();
    return { map, getItem: async (k) => (map.has(k) ? map.get(k) : null), setItem: async (k, v) => { map.set(k, v); } };
  };
  const NOW = () => new Date('2026-12-15T09:30:00.000Z');
  test('a dismissal is stored as dismissed, with the time, under hc_review_invite:<account>:<request>', async () => {
    const storage = memory();
    const store = G.createInviteStore({ storage, getUserId: async () => 'patient:demo-1', now: NOW });
    expect(await store.read(101)).toEqual({ userId: 'patient:demo-1', record: null });
    expect(await store.remember(101, 'dismissed')).toEqual({ status: 'dismissed', at: '2026-12-15T09:30:00.000Z' });
    expect([...storage.map.keys()]).toEqual(['hc_review_invite:patient:demo-1:101']);
    expect(G.inviteMode({ url: AIR.IN, loaded: true, ...(await store.read(101)) })).toBe('card'); // never the sheet again
  });
  test('opened: no sheet and no card any more', async () => {
    const store = G.createInviteStore({ storage: memory(), getUserId: async () => 'patient:demo-1', now: NOW });
    await store.remember(101, 'opened');
    expect(G.inviteMode({ url: AIR.IN, loaded: true, ...(await store.read(101)) })).toBe('none');
  });
  test('another request, or another account on the same phone, has its own answer', async () => {
    const storage = memory();
    const one = G.createInviteStore({ storage, getUserId: async () => 'patient:demo-1', now: NOW });
    const two = G.createInviteStore({ storage, getUserId: async () => 'patient:demo-2', now: NOW });
    await one.remember(101, 'dismissed');
    expect((await one.read(102)).record).toBeNull();
    expect((await two.read(101)).record).toBeNull();
  });
  test('every listening screen hears an answer at once (Tracking Details and Request Details stay in step)', async () => {
    const store = G.createInviteStore({ storage: memory(), getUserId: async () => 'patient:demo-1', now: NOW });
    const heard = [];
    const off = store.subscribe((id, record) => heard.push([id, record.status]));
    await store.remember(101, 'dismissed');
    await store.remember('102', 'opened');
    off();
    await store.remember(103, 'opened');
    expect(heard).toEqual([['101', 'dismissed'], ['102', 'opened']]);
  });
  test('the sheet is claimed once per request per app session, even if both screens ask', () => {
    const store = G.createInviteStore({ storage: memory(), getUserId: async () => 'patient:demo-1' });
    expect(store.claimSheet(101)).toBe(true);
    expect(store.claimSheet('101')).toBe(false);
    expect(store.claimSheet(102)).toBe(true);
    for (const bad of [null, undefined, '', '  ']) expect(store.claimSheet(bad)).toBe(false);
  });
  test('without an account nothing is written to the phone (never a shared, global answer): it holds for this session only', async () => {
    for (const getUserId of [async () => null, async () => '', async () => { throw new Error('no token'); }]) {
      const storage = memory();
      const store = G.createInviteStore({ storage, getUserId, now: NOW });
      expect(await store.remember(101, 'opened')).toEqual({ status: 'opened', at: '2026-12-15T09:30:00.000Z' });
      expect(storage.map.size).toBe(0);
      expect(await store.read(101)).toEqual({ userId: null, record: { status: 'opened', at: '2026-12-15T09:30:00.000Z' } });
      expect((await store.read(102)).record).toBeNull();
    }
  });
  test('only dismissed and opened are stored; a missing request id stores nothing; failing storage never throws', async () => {
    const storage = memory();
    const store = G.createInviteStore({ storage, getUserId: async () => 'patient:demo-1', now: NOW });
    expect(await store.remember(101, 'reviewed')).toBeNull();
    for (const bad of [null, undefined, '']) expect(await store.remember(bad, 'dismissed')).toBeNull();
    expect(storage.map.size).toBe(0);
    storage.map.set('hc_review_invite:patient:demo-1:101', 'not json');
    expect((await store.read(101)).record).toBeNull();
    const broken = G.createInviteStore({ storage: { getItem: async () => { throw new Error('x'); }, setItem: async () => { throw new Error('x'); } }, getUserId: async () => 'patient:demo-1' });
    await expect(broken.read(101)).resolves.toEqual({ userId: 'patient:demo-1', record: null });
    await expect(broken.remember(101, 'opened')).resolves.toMatchObject({ status: 'opened' }); // kept for this session at least
  });
  test('the answers survive sign-out (approved): the clean-up removes only hc_feedback:* keys', async () => {
    const map = new Map([['hc_review_invite:patient:demo-1:101', '{"status":"opened","at":"2026-12-15T09:30:00.000Z"}'], ['hc_feedback:101', '{"rating":5}'], ['humancare_language', 'HI']]);
    const storage = { getAllKeys: async () => [...map.keys()], multiRemove: async (keys) => keys.forEach((k) => map.delete(k)), getItem: async (k) => map.get(k) ?? null, setItem: async (k, v) => map.set(k, v) };
    expect(await L.removeLegacyFeedback({ storage })).toBe(1);
    expect([...map.keys()].sort()).toEqual(['hc_review_invite:patient:demo-1:101', 'humancare_language']);
    expect(read('lib/signOut.js')).toContain('await removeLegacyFeedback({ storage: AsyncStorage });');
    expect(read('lib/signOut.js')).not.toMatch(/INVITE_PREFIX|googleReview|\.clear\(\)|removeItem/);
  });
  test('the phone wiring keys the record by the signed-in account (the session token\'s user id)', () => {
    expect(read('lib/googleReviewDevice.js')).toContain('createInviteStore({ storage: AsyncStorage, getUserId: currentAccountId })');
  });
});

describe('opening the Google page', () => {
  test('opened: the exact approved address goes to the link opener, and "opened" is remembered', async () => {
    const opened = [];
    const store = { remember: jest.fn(async () => ({ status: 'opened' })) };
    expect(await G.openReview({ url: AIR.GB, requestId: 101, open: async (u) => { opened.push(u); return true; }, store })).toBe(true);
    expect(opened).toEqual([AIR.GB]);
    expect(store.remember).toHaveBeenCalledWith(101, 'opened');
  });
  test('it could not open: nothing is remembered, and the usual message is shown by the link opener', async () => {
    const store = { remember: jest.fn() };
    expect(await G.openReview({ url: AIR.GB, requestId: 101, open: async () => false, store })).toBe(false);
    expect(store.remember).not.toHaveBeenCalled();
    const onError = jest.fn();
    expect(await openLink(AIR.GB, { open: async () => { throw new Error('no browser'); }, onError })).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(read('lib/useOpenLink.js')).toContain("toast(failureMessage || t('link_open_failed'))");
  });
});

describe('the old feedback is gone', () => {
  test('no star rating, comment form, 500-character limit or feedback entry anywhere in the app', () => {
    for (const gone of ['components/feedback', 'lib/feedback.js']) expect(exists(gone)).toBe(false);
    const files = [];
    const walk = (dir) => fs.readdirSync(path.join(SRC, dir), { withFileTypes: true }).forEach((e) => {
      const rel = path.join(dir, e.name).replace(/\\/g, '/');
      if (e.isDirectory()) { if (e.name !== '__tests__') walk(rel); } else if (rel.endsWith('.js')) files.push(rel);
    });
    ['app', 'components', 'lib', 'state'].forEach(walk);
    const hits = files.filter((f) => /StarRating|FeedbackEntry|useFeedback|showFeedbackEntry|submitFeedback|PATIENT_FEEDBACK_ENABLED|FEEDBACK_MAX_LENGTH|t\('fb_|\/feedback\//.test(read(f)));
    expect(hits).toEqual([]);
    for (const lang of Object.keys(I18N)) expect(Object.keys(I18N[lang]).filter((k) => k.startsWith('fb_'))).toEqual([]);
  });
  test('an old /request-feedback link opens that request\'s Request Details (or My Requests without a usable id)', () => {
    expect(L.legacyFeedbackTarget('101')).toEqual({ pathname: '/request-details', params: { id: '101' } });
    expect(L.legacyFeedbackTarget(101)).toEqual({ pathname: '/request-details', params: { id: '101' } });
    expect(L.legacyFeedbackTarget(['205', '1'])).toEqual({ pathname: '/request-details', params: { id: '205' } });
    for (const bad of [undefined, null, '', 'abc', '0', '-3', '1.5', '../x', 'REQ-1101', {}]) expect(L.legacyFeedbackTarget(bad)).toBe('/my-requests');
    const screen = read('app/request-feedback.js');
    expect(screen).toContain('<Redirect href={legacyFeedbackTarget(id)} />');
    expect(code(screen)).not.toMatch(/TextInput|MultilineInput|Star|rating/i);
  });
});

describe('the one-time clean-up of old feedback records', () => {
  const device = (entries) => {
    const map = new Map(entries);
    return { map, getAllKeys: jest.fn(async () => [...map.keys()]), multiRemove: jest.fn(async (keys) => keys.forEach((k) => map.delete(k))), getItem: async (k) => map.get(k) ?? null, setItem: async (k, v) => { map.set(k, v); } };
  };
  test('removes only hc_feedback:* keys, once per phone', async () => {
    const storage = device([['hc_feedback:101', '{}'], ['hc_feedback:102', '{}'], ['hc_feedback_note', 'x'], ['hc_review_invite:demo-1:101', '{}'], ['humancare_language', 'AR']]);
    expect(await L.cleanupLegacyFeedbackOnce({ storage })).toBe(2);
    expect([...storage.map.keys()].sort()).toEqual(['hc_feedback_cleanup_v1', 'hc_feedback_note', 'hc_review_invite:demo-1:101', 'humancare_language']);
    storage.map.set('hc_feedback:999', '{}');
    expect(await L.cleanupLegacyFeedbackOnce({ storage })).toBe(0); // already done: not run again
    expect(storage.map.has('hc_feedback:999')).toBe(true);
  });
  test('never throws', async () => {
    const storage = { getItem: async () => { throw new Error('x'); } };
    await expect(L.cleanupLegacyFeedbackOnce({ storage })).resolves.toBe(0);
    await expect(L.removeLegacyFeedback({ storage: { getAllKeys: async () => { throw new Error('x'); } } })).resolves.toBe(0);
  });
  test('it runs at start-up', () => {
    expect(read('app/_layout.js')).toContain('useEffect(() => { cleanupLegacyFeedbackOnce({ storage: AsyncStorage }); }, []);');
  });
});

describe('the words', () => {
  const KEYS = ['gr_invite_title', 'gr_invite_text', 'gr_write', 'gr_later', 'gr_opens_google', 'gr_sheet_title', 'gr_sheet_thanks', 'gr_sheet_text'];
  test('every key in all six languages, translated', () => {
    expect(Object.keys(I18N)).toEqual(['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN']);
    for (const lang of Object.keys(I18N)) {
      for (const key of KEYS) {
        expect(typeof I18N[lang][key]).toBe('string');
        expect(I18N[lang][key].trim()).not.toBe('');
        if (lang !== 'EN') expect({ lang, key, same: I18N[lang][key] === I18N.EN[key] }).toEqual({ lang, key, same: false });
      }
    }
  });
  test('neutral and optional: the approved English wording; no rating, no request for a good review, no claim that one was written', () => {
    expect(I18N.EN.gr_invite_text).toBe('Would you like to share your experience with us on Google? Your feedback is optional and helps us improve our services.');
    expect([I18N.EN.gr_write, I18N.EN.gr_later]).toEqual(['Write a Google Review', 'Maybe Later']);
    expect([I18N.EN.gr_sheet_title, I18N.EN.gr_sheet_thanks, I18N.EN.gr_sheet_text]).toEqual(['How was your experience?', 'Thank you for choosing Humancare World Wide!', "We hope your experience with our team was smooth and reassuring. We'd appreciate it if you could share your experience with us on Google."]);
    for (const lang of Object.keys(I18N)) expect(I18N[lang].gr_link).toBeUndefined(); // the quiet link is gone
    const all = KEYS.map((k) => I18N.EN[k]).join(' ');
    expect(all).not.toMatch(/star|positive|5|excellent|thank you for your review|reviewed/i);
  });
});
