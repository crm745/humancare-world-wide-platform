/* global describe, test, expect, jest, beforeEach, __dirname */
// Patient feedback on a completed request (lib/feedback.js, app/request-feedback.js, components/feedback/). Dummy data only.
const fs = require('fs');
const path = require('path');

const mockStore = new Map();
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (k) => (mockStore.has(k) ? mockStore.get(k) : null)),
    setItem: jest.fn(async (k, v) => { mockStore.set(k, v); }),
    getAllKeys: jest.fn(async () => [...mockStore.keys()]),
    multiRemove: jest.fn(async (keys) => { keys.forEach((k) => mockStore.delete(k)); }),
  },
}));

const fb = require('../feedback');
const i18n = require('../../data/i18n.json');

const SRC = path.join(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(SRC, ...p), 'utf8').replace(/\r\n/g, '\n');
const tFor = (lang) => (key, vars = {}) => String(i18n[lang][key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, v) => String(vars[v]));
const t = tFor('EN');
const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];

beforeEach(() => { mockStore.clear(); });

describe('where the feedback entry shows: status exactly completed', () => {
  test.each(['completed'])('a request with status %s shows it', (status) => {
    expect(fb.showFeedbackEntry({ id: 'r1', status }, true)).toBe(true);
  });
  test.each(['submitted', 'in_progress', 'cancelled', 'Completed', 'COMPLETED', 'complete', '', undefined, null])('a request with status %p does not', (status) => {
    expect(fb.showFeedbackEntry({ id: 'r1', status }, true)).toBe(false);
  });
  test('a case that is completed while the request is not does not', () => {
    expect(fb.showFeedbackEntry({ id: 'r1', status: 'in_progress', case: { status: 'completed' } }, true)).toBe(false);
  });
  test('a My Requests list item is judged by its rawStatus (the backend value), not its UI status', () => {
    expect(fb.showFeedbackEntry({ status: 'completed', rawStatus: 'completed' }, true)).toBe(true);
    expect(fb.showFeedbackEntry({ status: 'completed', rawStatus: 'in_progress' }, true)).toBe(false);
  });
  test('nothing for no request', () => {
    expect(fb.showFeedbackEntry(null, true)).toBe(false);
    expect(fb.showFeedbackEntry(undefined, true)).toBe(false);
  });
  test('the feature flag off: never, even for a completed request', () => {
    expect(fb.showFeedbackEntry({ status: 'completed' }, false)).toBe(false);
  });
  test('the flag is __DEV__: off outside a development build (and in this test run)', () => {
    expect(read('lib', 'feedback.js')).toContain("export const PATIENT_FEEDBACK_ENABLED = typeof __DEV__ !== 'undefined' && __DEV__ === true;");
    expect(fb.PATIENT_FEEDBACK_ENABLED).toBe(false);
    expect(fb.showFeedbackEntry({ status: 'completed' })).toBe(false);
  });
});

describe('the entry points', () => {
  const myRequests = read('app', '(tabs)', 'my-requests.js');
  const details = read('app', 'request-details.js');
  test('My Requests: completed cards get the feedback row as the card footer', () => {
    expect(myRequests).toContain('footer={showFeedbackEntry(r) ? <FeedbackEntry requestId={r.rawId} reference={r.id} /> : null}');
    // active requests use the Active Requests card: no feedback there
    expect(myRequests).not.toMatch(/<ActiveRequestCard[^\n]*FeedbackEntry/);
  });
  test('Request Details: one button, right under the status (Completed) banner', () => {
    expect(details).toContain('<StatusCard view={view} request={request} t={t} />');
    const after = details.slice(details.indexOf('<StatusCard view={view} request={request} t={t} />'));
    const next = after.split('\n').slice(1, 4).join('\n');
    expect(next).toContain('{showFeedbackEntry(request) ? <FeedbackEntry variant="button" requestId={request.id} reference={request.referenceNumber} /> : null}');
    expect(details.match(/<FeedbackEntry/g)).toHaveLength(1);
  });
  test('Tracking Details has no feedback entry (not for now)', () => {
    expect(read('components', 'tracking', 'TrackingDetails.js')).not.toContain('Feedback');
    expect(read('app', 'request-tracking.js')).not.toContain('Feedback');
  });
  test('the card footer is outside the card button, so it is its own control; without one the card is unchanged', () => {
    const card = read('components', 'requests', 'RequestCard.js');
    expect(card).toContain("backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#E9EEF6', borderRadius: L.radius, paddingTop: L.padTop, paddingHorizontal: L.padSide, paddingBottom: L.padBottom, gap: L.gap");
    expect(card).toContain('if (!footer) return card;');
    const end = card.indexOf('</PressBox>');
    expect(card.indexOf('{footer}')).toBeGreaterThan(end);
  });
  test('the entry says "Rate your experience" or "Feedback submitted", and draws nothing until the saved state is known', () => {
    const entry = read('components', 'feedback', 'FeedbackEntry.js');
    expect(entry).toContain('if (!loaded) return null;');
    expect(entry).toContain("const label = done ? t('fb_entry_submitted') : t('fb_entry_rate');");
    expect(entry).toContain("router.push({ pathname: '/request-feedback', params: { id: requestId } })");
    expect(entry).toContain('accessibilityRole="button"');
  });
});

describe('the rating', () => {
  test('labels 1 to 5', () => {
    expect([1, 2, 3, 4, 5].map((n) => t(fb.ratingLabelKey(n)))).toEqual(['Poor', 'Fair', 'Good', 'Very good', 'Excellent']);
    expect(fb.ratingLabelKey(0)).toBe(null);
    expect(fb.ratingLabelKey(6)).toBe(null);
    expect(fb.ratingLabelKey(2.5)).toBe(null);
  });
  test('the line under the stars: a hint, then "4 of 5 · Very good"', () => {
    expect(fb.ratingLine(0, t)).toEqual({ chosen: false, text: 'Tap a star to rate' });
    expect(fb.ratingLine(4, t)).toEqual({ chosen: true, text: '4 of 5 · Very good' });
    expect(fb.ratingLine(1, t).text).toBe('1 of 5 · Poor');
    expect(fb.ratingLine(5, t).text).toBe('5 of 5 · Excellent');
  });
  test('each star is a radio: "1 star, Poor" ... "5 stars, Excellent"', () => {
    expect([1, 2, 3, 4, 5].map((n) => t(fb.starA11yKey(n)))).toEqual(['1 star, Poor', '2 stars, Fair', '3 stars, Good', '4 stars, Very good', '5 stars, Excellent']);
    const stars = read('components', 'feedback', 'StarRating.js');
    expect(stars).toContain('accessibilityRole="radiogroup"');
    expect(stars).toContain('accessibilityRole="radio" accessibilityLabel={label} accessibilityState={{ checked }}');
  });
  test('40px stars in 48dp touch targets, 10px apart; gold and outline colours', () => {
    const stars = read('components', 'feedback', 'StarRating.js');
    expect(stars).toContain('export const STAR_SIZE = 40;');
    expect(stars).toContain('export const STAR_TARGET = 48;');
    expect(stars).toContain('export const STAR_TARGET_GAP = 2;'); // 4 + 2 + 4 = 10 between the drawn stars
    expect(stars).toContain("export const STAR_GOLD = '#F2A93B';");
    expect(stars).toContain("export const STAR_EMPTY = '#D5DCE7';");
  });
  test('the bounce is off with Reduce Motion', () => {
    const stars = read('components', 'feedback', 'StarRating.js');
    expect(stars).toContain('const reduceMotion = useReducedMotion();');
    expect(stars).toContain('if (!reduceMotion) scale.set(');
  });
});

describe('the Submit button', () => {
  test('disabled until a rating is chosen', () => {
    expect(fb.submitState({ rating: 0, sending: false })).toEqual({ disabled: true, busy: false, labelKey: 'fb_submit' });
    expect(fb.submitState({ rating: 3, sending: false })).toEqual({ disabled: false, busy: false, labelKey: 'fb_submit' });
  });
  test('while sending: busy, "Submitting…", and cannot be pressed again', () => {
    expect(fb.submitState({ rating: 3, sending: true })).toEqual({ disabled: true, busy: true, labelKey: 'fb_submitting' });
    expect(t('fb_submitting')).toBe('Submitting…');
    const screen = read('app', 'request-feedback.js');
    expect(screen).toContain('if (button.disabled) return;');
    expect(screen).toContain('onPress={disabled ? undefined : onPress} disabled={disabled}');
    expect(screen).toContain('{busy ? <Spinner size={18} /> : null}');
    expect(screen).toContain('backgroundColor: disabled && !busy ? COLORS.primaryMuted : BLUE');
    expect(screen).toContain('const BLUE = COLORS.primary;');
  });
  test('a failure keeps the rating and the text, and shows the error with Retry', () => {
    const screen = read('app', 'request-feedback.js');
    const catchBlock = screen.slice(screen.indexOf('} catch {', screen.indexOf('const send = async')), screen.indexOf('return (', screen.indexOf('const send = async')));
    expect(catchBlock).toContain('setFailed(true);');
    expect(catchBlock).toContain('setSending(false);');
    expect(catchBlock).not.toContain('setRating');
    expect(catchBlock).not.toContain('setComment');
    expect(screen).toContain('testID="feedback-retry" accessibilityRole="button" accessibilityLabel={t(\'fb_retry\')} onPress={send}');
    expect(screen).toContain("{t('fb_error')}");
  });
});

describe('the comment: at most 500 characters, with a counter', () => {
  test('the limit and the counter', () => {
    expect(fb.FEEDBACK_MAX_LENGTH).toBe(500);
    expect(fb.counterText('')).toBe('0/500');
    expect(fb.counterText('The team arrived on time and took great care of my father during the journey.')).toBe('77/500');
    expect(fb.limitComment('x'.repeat(650))).toHaveLength(500);
    expect(fb.counterText('x'.repeat(650))).toBe('500/500');
    expect(fb.limitComment(undefined)).toBe('');
  });
  test('the input has maxLength and cuts pasted text', () => {
    const screen = read('app', 'request-feedback.js');
    expect(screen).toContain('onChangeText={(text) => setComment(limitComment(text))} maxLength={FEEDBACK_MAX_LENGTH}');
    expect(screen).toContain("borderColor: focus.focused ? BLUE : '#DCE3EE'");
  });
  test('the input stays above the keyboard (the app\'s keyboard-aware scroll and bar)', () => {
    const screen = read('app', 'request-feedback.js');
    expect(screen).toContain('<KeyboardScroll');
    expect(screen).toContain('footerHeight={barHeight}');
    expect(screen).toContain('<KeyboardBar onLayout=');
    expect(screen).toContain('<MultilineInput');
    expect(screen).toContain('const INPUT_MIN = 63;');
  });
});

describe('which view the screen shows', () => {
  const done = { id: 'r1', status: 'completed' };
  test('flag off: back out', () => {
    expect(fb.feedbackMode({ enabled: false, request: done, feedbackLoaded: true, feedback: null })).toBe('off');
  });
  test('loading until both the request and the saved feedback are known', () => {
    expect(fb.feedbackMode({ enabled: true, request: null, feedbackLoaded: true, feedback: null })).toBe('loading');
    expect(fb.feedbackMode({ enabled: true, request: done, feedbackLoaded: false, feedback: null })).toBe('loading');
  });
  test('not completed: no form', () => {
    expect(fb.feedbackMode({ enabled: true, request: { status: 'in_progress' }, feedbackLoaded: true, feedback: null })).toBe('unavailable');
  });
  test('completed with no feedback: the form', () => {
    expect(fb.feedbackMode({ enabled: true, request: done, feedbackLoaded: true, feedback: null })).toBe('form');
  });
  test('already submitted: the thank-you view, never the form', () => {
    expect(fb.feedbackMode({ enabled: true, request: done, feedbackLoaded: true, feedback: { rating: 4, comment: '', submittedAt: null } })).toBe('thanks');
    const screen = read('app', 'request-feedback.js');
    expect(screen).toContain("{mode === 'thanks'\n        ? <FeedbackThanks");
    expect(screen).toContain("const title = mode === 'thanks' ? t('fb_feedback_title') : t('fb_rate_title');");
  });
  test('the thank-you view: the comment in quotes, hidden when empty; Back to My Requests', () => {
    const screen = read('app', 'request-feedback.js');
    expect(screen).toContain('{feedback.comment ? (');
    expect(screen).toContain('{quoted(feedback.comment, lang)}');
    expect(fb.quoted('Dummy', 'EN')).toBe('"Dummy"');
    expect(fb.quoted('Dummy', 'DE')).toBe('„Dummy“');
    expect(fb.quoted('Dummy', 'AR')).toBe('«Dummy»');
    expect(fb.quoted('Dummy', 'JA')).toBe('「Dummy」');
    expect(fb.quoted('Dummy', 'ZH-CN')).toBe('“Dummy”');
    expect(fb.quoted('Dummy', 'XX')).toBe('"Dummy"');
    expect(screen).toContain("label={t('fb_back_to_requests')} onPress={() => router.dismissTo('/my-requests')}");
  });
});

describe('sending and saving (local until the API exists)', () => {
  test('a successful submit saves the record per request and tells the screens (the thank-you view follows)', async () => {
    const seen = [];
    const off = fb.onFeedbackChanged((id, rec) => seen.push([id, rec]));
    const rec = await fb.submitFeedback('req-dummy-1', { rating: 4, comment: '  Dummy comment.  ' }, { now: () => new Date('2026-12-12T10:00:00Z') });
    off();
    expect(rec).toEqual({ rating: 4, comment: 'Dummy comment.', submittedAt: '2026-12-12T10:00:00.000Z' });
    expect(JSON.parse(mockStore.get('hc_feedback:req-dummy-1'))).toEqual(rec);
    expect(seen).toEqual([['req-dummy-1', rec]]);
    expect(await fb.getFeedback('req-dummy-1')).toEqual(rec);
    expect(fb.feedbackMode({ enabled: true, request: { status: 'completed' }, feedbackLoaded: true, feedback: rec })).toBe('thanks');
  });
  test('a numeric id and its string are the same request', async () => {
    const seen = [];
    const off = fb.onFeedbackChanged((id) => seen.push(id));
    await fb.submitFeedback(42, { rating: 5 });
    off();
    expect(seen).toEqual(['42']);
    expect(await fb.getFeedback('42')).toMatchObject({ rating: 5, comment: '' });
  });
  test('no rating: refused, nothing saved', async () => {
    await expect(fb.submitFeedback('req-dummy-2', { rating: 0, comment: 'x' })).rejects.toThrow('feedback_no_rating');
    expect(mockStore.size).toBe(0);
  });
  test('a failure to save rejects (the screen shows the error and keeps the form)', async () => {
    const broken = { setItem: jest.fn(async () => { throw new Error('disk full'); }) };
    await expect(fb.submitFeedback('req-dummy-3', { rating: 2 }, { storage: broken })).rejects.toThrow('disk full');
  });
  test('the comment is cut to 500 characters when saved', async () => {
    const rec = await fb.submitFeedback('req-dummy-4', { rating: 3, comment: 'y'.repeat(800) });
    expect(rec.comment).toHaveLength(500);
  });
  test('a saved record that is not ours reads as none', async () => {
    mockStore.set('hc_feedback:bad1', '{not json');
    mockStore.set('hc_feedback:bad2', JSON.stringify({ rating: 9 }));
    expect(await fb.getFeedback('bad1')).toBe(null);
    expect(await fb.getFeedback('bad2')).toBe(null);
    expect(await fb.getFeedback('none')).toBe(null);
    expect(await fb.getFeedback('')).toBe(null);
  });
  test('the one place that sends has the TODO for the future API', () => {
    expect(read('lib', 'feedback.js')).toContain('TODO(feedback API)');
  });
});

describe('sign-out clears saved feedback: only hc_feedback:* keys', () => {
  test('clearSavedFeedback removes the feedback keys and nothing else', async () => {
    mockStore.set('hc_feedback:a', '{}');
    mockStore.set('hc_feedback:b', '{}');
    mockStore.set('hc_payment_attempt:inv1', '{}');
    mockStore.set('humancare_language', 'AR');
    mockStore.set('feedback_other', 'keep');
    const seen = [];
    const off = fb.onFeedbackChanged((id) => seen.push(id));
    expect(await fb.clearSavedFeedback()).toBe(2);
    off();
    expect([...mockStore.keys()].sort()).toEqual(['feedback_other', 'hc_payment_attempt:inv1', 'humancare_language']);
    expect(seen).toEqual([null]); // the screens drop what they showed
  });
  test('never throws', async () => {
    const broken = { getAllKeys: jest.fn(async () => { throw new Error('nope'); }) };
    await expect(fb.clearSavedFeedback({ storage: broken })).resolves.toBe(0);
  });
});

describe('six languages and RTL', () => {
  const keys = Object.keys(i18n.EN).filter((k) => k.startsWith('fb_'));
  test('every fb_ key exists, non-empty, in all six languages, with the same placeholders', () => {
    expect(keys.length).toBeGreaterThanOrEqual(35);
    for (const lang of LANGS) {
      for (const k of keys) {
        expect(typeof i18n[lang][k]).toBe('string');
        expect(i18n[lang][k].trim()).not.toBe('');
        const ph = (s) => (s.match(/\{\{\w+\}\}/g) || []).sort().join();
        expect([lang, k, ph(i18n[lang][k])]).toEqual([lang, k, ph(i18n.EN[k])]);
      }
    }
  });
  test('no hard-coded words in the screens', () => {
    for (const f of [['app', 'request-feedback.js'], ['components', 'feedback', 'FeedbackEntry.js'], ['components', 'feedback', 'FeedbackRequestCard.js'], ['components', 'feedback', 'StarRating.js']]) {
      const s = read(...f);
      expect(s).not.toMatch(/>\s*[A-Za-z][a-z]+ [a-z]+[^<{]*</); // no literal sentence as a Text child
      expect(s).not.toMatch(/(label|placeholder)="[A-Za-z]/);
    }
  });
  test('Arabic: the rating line and labels are Arabic', () => {
    const ar = tFor('AR');
    expect(fb.ratingLine(4, ar).text).toBe('4 من 5 · جيد جدًا');
    expect(ar('fb_rate_title')).toBe('قيّم تجربتك');
  });
  test('RTL: rows follow the app direction (stars fill from the right), no physical left/right or start/end in the new parts', () => {
    const stars = read('components', 'feedback', 'StarRating.js');
    expect(stars).toContain("flexDirection: 'row', justifyContent: 'center'");
    expect(stars).not.toContain('row-reverse');
    for (const f of [['app', 'request-feedback.js'], ['components', 'feedback', 'StarRating.js'], ['components', 'feedback', 'FeedbackEntry.js'], ['components', 'feedback', 'FeedbackRequestCard.js']]) {
      expect(read(...f)).not.toMatch(/\b(marginLeft|marginRight|paddingLeft|paddingRight|left|right|marginStart|marginEnd|paddingStart|paddingEnd|start|end):/);
    }
    // the typed text follows the language
    expect(read('app', 'request-feedback.js')).toContain("textAlign: isRTL ? 'right' : 'left'");
  });
});
