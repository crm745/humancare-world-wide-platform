/* global describe, test, expect, __dirname */
// The relative times ("12 min ago") in the right plural form for the language: Arabic has six categories (Intl.PluralRules 'ar': one, two, few 3-10,
// many 11-99, other 100+), so "منذ 12 دقائق" is wrong and "منذ 12 دقيقة" is right. The short form (the banner, Notifications, the Tracking tab cards) and the spoken form
// (screen readers) both follow it. The other languages show exactly what they showed before. Made-up times only.
const i18n = require('../../data/i18n.json');
const { translate } = require('../translate');
const { fallbackPluralCategory, pluralCategory, relativeSpoken, relativeText } = require('../trackingBanner');

const tr = (lang) => (key, values) => translate(i18n, lang, key, values);
const LOCALE = { EN: 'en', HI: 'hi', AR: 'ar', DE: 'de', JA: 'ja', 'ZH-CN': 'zh-CN' };
const min = (n) => ({ kind: 'min', n });
const hr = (n) => ({ kind: 'hr', n });

describe('Arabic plural categories', () => {
  test('1, 2, 5, 12, 100', () => {
    expect([1, 2, 5, 12, 100].map((n) => pluralCategory(n, 'ar'))).toEqual(['one', 'two', 'few', 'many', 'other']);
  });
});

describe('Arabic minutes: 1, 2, 5, 12 and 100', () => {
  const t = tr('AR');
  const EXPECTED = { 1: 'منذ دقيقة', 2: 'منذ دقيقتين', 5: 'منذ 5 دقائق', 12: 'منذ 12 دقيقة', 100: 'منذ 100 دقيقة' };
  test.each(Object.entries(EXPECTED))('%s minutes: short "%s"', (n, text) => {
    expect(relativeText(min(Number(n)), t, 'ar')).toBe(text);
  });
  test.each(Object.entries(EXPECTED))('%s minutes: spoken "%s"', (n, text) => {
    expect(relativeSpoken(min(Number(n)), t, 'ar')).toBe(text);
  });
  test('never the old forms: the abbreviation "د", or دقائق with 11 and up', () => {
    for (let n = 1; n < 60; n += 1) {
      const short = relativeText(min(n), t, 'ar');
      expect(short).not.toMatch(/ د$/);
      if (n >= 11) expect(short).not.toContain('دقائق');
    }
  });
});

describe('Arabic hours', () => {
  const t = tr('AR');
  test.each([[1, 'منذ ساعة'], [2, 'منذ ساعتين'], [5, 'منذ 5 ساعات'], [12, 'منذ 12 ساعة'], [23, 'منذ 23 ساعة']])('%s hours: "%s", short and spoken', (n, text) => {
    expect(relativeText(hr(n), t, 'ar')).toBe(text);
    expect(relativeSpoken(hr(n), t, 'ar')).toBe(text);
  });
});

describe('the other languages show what they showed before', () => {
  // Before: the short form was tb_min_ago / tb_hr_ago for every count; the spoken form was the _one key for 1 and the _other key otherwise.
  // One deliberate change: Hindi 1 hour is now "1 घंटा पहले" (singular), so hr1 overrides the {{n}} text for Hindi only.
  const BEFORE = {
    EN: { min: '{{n}} min ago', hr: '{{n}} hr ago', sayMin1: '1 minute ago', sayHr1: '1 hour ago' },
    HI: { min: '{{n}} मिनट पहले', hr: '{{n}} घंटे पहले', hr1: '1 घंटा पहले', sayMin1: '1 मिनट पहले', sayHr1: '1 घंटा पहले' },
    DE: { min: 'vor {{n}} Min.', hr: 'vor {{n}} Std.', sayMin1: 'vor 1 Minute', sayHr1: 'vor 1 Stunde' },
    JA: { min: '{{n}}分前', hr: '{{n}}時間前', sayMin1: '1分前', sayHr1: '1時間前' },
    'ZH-CN': { min: '{{n}} 分钟前', hr: '{{n}} 小时前', sayMin1: '1分钟前', sayHr1: '1小时前' },
  };
  const fill = (text, n) => text.replace('{{n}}', String(n));
  test.each(Object.keys(BEFORE))('%s: 1, 2, 5, 12, 100 minutes and 1, 2, 5, 12 hours', (lang) => {
    const t = tr(lang);
    const b = BEFORE[lang];
    for (const n of [1, 2, 5, 12, 100]) {
      expect(relativeText(min(n), t, LOCALE[lang])).toBe(fill(b.min, n));
      expect(relativeSpoken(min(n), t, LOCALE[lang])).toBe(n === 1 ? b.sayMin1 : t('tb_say_min_other', { n }));
    }
    for (const n of [1, 2, 5, 12]) {
      expect(relativeText(hr(n), t, LOCALE[lang])).toBe(n === 1 && b.hr1 ? b.hr1 : fill(b.hr, n));
      expect(relativeSpoken(hr(n), t, LOCALE[lang])).toBe(n === 1 ? b.sayHr1 : t('tb_say_hr_other', { n }));
    }
  });
});

describe('the app language picks the form when no locale is given', () => {
  test('relativeText follows the locale the app set for dates', () => {
    const { setDateLocale, getDateLocale } = require('../dateFormat');
    const before = getDateLocale();
    try {
      setDateLocale('ar');
      expect(relativeText(min(12), tr('AR'))).toBe('منذ 12 دقيقة');
      expect(relativeText(min(2), tr('AR'))).toBe('منذ دقيقتين');
    } finally {
      setDateLocale(before);
    }
  });
});

describe('Hindi: singular घंटा for 1 hour, plural घंटे from 2; मिनट is the same word for both', () => {
  const t = tr('HI');
  test.each([[1, '1 घंटा पहले'], [2, '2 घंटे पहले'], [5, '5 घंटे पहले'], [12, '12 घंटे पहले'], [23, '23 घंटे पहले']])('%s hours: short "%s"', (n, text) => {
    expect(relativeText(hr(n), t, 'hi')).toBe(text);
  });
  test('1 hour: the spoken form matches the short one', () => {
    expect(relativeSpoken(hr(1), t, 'hi')).toBe('1 घंटा पहले');
    expect(relativeSpoken(hr(2), t, 'hi')).toBe('2 घंटे पहले');
  });
  test.each([[1, '1 मिनट पहले'], [2, '2 मिनट पहले'], [5, '5 मिनट पहले'], [12, '12 मिनट पहले'], [59, '59 मिनट पहले']])('%s minutes: short and spoken "%s"', (n, text) => {
    expect(relativeText(min(n), t, 'hi')).toBe(text);
    expect(relativeSpoken(min(n), t, 'hi')).toBe(text);
  });
});

describe('without Intl.PluralRules (not guaranteed on Hermes)', () => {
  const original = Intl.PluralRules;
  const withoutPluralRules = (fn) => {
    delete Intl.PluralRules;
    try {
      expect(Intl.PluralRules).toBeUndefined();
      fn();
    } finally {
      Intl.PluralRules = original;
    }
  };

  test('Arabic uses the manual rule: 1, 2, 3-10, 11-99, other', () => {
    withoutPluralRules(() => {
      expect([1, 2, 3, 5, 10, 11, 12, 99, 100, 101, 102, 103, 111].map((n) => pluralCategory(n, 'ar')))
        .toEqual(['one', 'two', 'few', 'few', 'few', 'many', 'many', 'many', 'other', 'other', 'other', 'few', 'many']);
    });
  });
  test('the manual rule agrees with Intl.PluralRules for Arabic from 1 to 300', () => {
    const intl = new Intl.PluralRules('ar');
    for (let n = 1; n <= 300; n += 1) expect(fallbackPluralCategory(n, 'ar')).toBe(intl.select(n));
    expect(fallbackPluralCategory(5, 'ar-EG')).toBe('few');
  });
  test('Arabic texts are the same as with Intl.PluralRules', () => {
    const t = tr('AR');
    withoutPluralRules(() => {
      expect([1, 2, 5, 12, 100].map((n) => relativeText(min(n), t, 'ar'))).toEqual(['منذ دقيقة', 'منذ دقيقتين', 'منذ 5 دقائق', 'منذ 12 دقيقة', 'منذ 100 دقيقة']);
      expect([1, 2, 5, 12].map((n) => relativeSpoken(hr(n), t, 'ar'))).toEqual(['منذ ساعة', 'منذ ساعتين', 'منذ 5 ساعات', 'منذ 12 ساعة']);
    });
  });
  test('the other languages keep the existing behaviour: 1 → one, else other', () => {
    withoutPluralRules(() => {
      for (const lang of ['en', 'hi', 'de', 'ja', 'zh-CN']) {
        expect([1, 2, 5, 12, 100].map((n) => pluralCategory(n, lang))).toEqual(['one', 'other', 'other', 'other', 'other']);
      }
      expect(relativeText(hr(1), tr('HI'), 'hi')).toBe('1 घंटा पहले');
      expect(relativeText(hr(2), tr('HI'), 'hi')).toBe('2 घंटे पहले');
      expect(relativeText(min(5), tr('EN'), 'en')).toBe('5 min ago');
      expect(relativeSpoken(min(1), tr('EN'), 'en')).toBe('1 minute ago');
    });
  });
  test('Intl.PluralRules is back afterwards', () => {
    expect(typeof Intl.PluralRules).toBe('function');
  });
});

describe('Notifications: the time stays on one line next to a long title', () => {
  test('the title shrinks and wraps, the time does not shrink', () => {
    const screen = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'notifications.js'), 'utf8');
    expect(screen).toContain('<Text className="font-inter-bold text-[14px]" style={{ flexShrink: 1 }}>{n.title}</Text>');
    expect(screen).toContain('<Text className="text-[11.5px] text-faint" style={{ flexShrink: 0 }}>{timeAgo(n.createdAt, t)}</Text>');
  });
});
