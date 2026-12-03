/* global describe, test, expect, __dirname */
// The splash tagline ("Excellence in Saving Lives / Through Humancare World Wide"): it is there in every language, in the app's splash and in the browser's boot overlay that stands in
// front of it while the app downloads (public/index.html), with the agreed style.
const fs = require('fs');
const path = require('path');
const I18N = require('../../data/i18n.json');
const { LANGUAGE_REGISTRY, isSupportedLanguage } = require('../../data/languages');
const { translate } = require('../translate');
const { keepBrandTogether } = require('../splash');

const root = path.join(__dirname, '..', '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const splash = read('src/app/index.js');
const html = read('public/index.html');
const LANGS = Object.keys(LANGUAGE_REGISTRY).filter(isSupportedLanguage);
const NBSP = ' ';

describe('the tagline text, in every supported language', () => {
  test('there are six supported languages and each has a tagline', () => {
    expect(LANGS.sort()).toEqual(['AR', 'DE', 'EN', 'HI', 'JA', 'ZH-CN']);
  });
  test.each(LANGS)('%s: the splash text is not empty, has two lines and keeps the brand name together', (lang) => {
    const text = keepBrandTogether(translate(I18N, lang, 'splash_tagline'));
    expect(text.trim().length).toBeGreaterThan(10);
    expect(text).not.toBe('splash_tagline'); // never the key itself
    const lines = text.split('\n');
    expect(lines).toHaveLength(2);
    lines.forEach((line) => expect(line.trim().length).toBeGreaterThan(0));
    expect(text).toContain(`Humancare${NBSP}World${NBSP}Wide`); // never split across lines
    expect(text).not.toContain('Humancare World Wide'); // no breaking space left inside the name
  });
  test('English reads exactly as agreed', () => {
    expect(translate(I18N, 'EN', 'splash_tagline')).toBe('Excellence in Saving Lives\nThrough Humancare World Wide');
  });
});

describe('the app splash (src/app/index.js)', () => {
  test('draws the tagline between the logo and the loading line, from the translated text', () => {
    const logo = splash.indexOf('<Image source={LOGO}');
    const tag = splash.indexOf("keepBrandTogether(t('splash_tagline'))");
    const track = splash.indexOf("width: '50%', maxWidth: 200, marginTop: 44");
    expect(logo).toBeGreaterThan(-1);
    expect(tag).toBeGreaterThan(logo);
    expect(track).toBeGreaterThan(tag);
  });
  test('16 / 23, the same serif font and colour, 28 below the logo, 44 above the loading line', () => {
    expect(splash).toContain("const TAGLINE_STYLE = { marginTop: 28, paddingHorizontal: 24, textAlign: 'center', color: '#0D2340', fontSize: 16, lineHeight: 23, fontFamily: SERIF };");
    expect(splash).toContain("<Text style={TAGLINE_STYLE} maxFontSizeMultiplier={1.3}>");
  });
  test('the fade-in ends fully visible (opacity 1) and the text has no hiding style of its own', () => {
    expect(splash).toMatch(/Animated\.timing\(intro, \{ toValue: 1,/);
    expect(splash).toContain('opacity: intro');
    expect(splash).not.toMatch(/TAGLINE_STYLE = \{[^}]*(opacity|display: 'none'|height: 0|overflow)/);
  });
});

describe('the browser boot overlay (public/index.html)', () => {
  const tagline = /var TAGLINES = (\{.*\});/.exec(html);
  test('it carries the tagline texts, equal to the app\'s splash_tagline in every language (they cannot drift apart)', () => {
    expect(tagline).not.toBeNull();
    const map = JSON.parse(tagline[1]);
    expect(Object.keys(map).sort()).toEqual([...LANGS].sort());
    for (const lang of LANGS) expect(map[lang]).toBe(I18N[lang].splash_tagline);
  });
  test('the text is filled in and shown by the script (saved language, then the browser\'s, then English) and keeps the brand name together', () => {
    expect(html).toContain("window.localStorage.getItem('humancare_language')"); // the app's own storage key
    expect(html).toContain("tag.style.visibility = 'visible'");
    expect(html).toContain("'Humancare\\u00A0World\\u00A0Wide'");
    expect(html).toContain('id="boot-tag"');
  });
  test('the agreed style: 16 / 23, the splash colour, 28 below the logo, 44 above the loading line', () => {
    expect(html).toMatch(/#boot \.tag \{ margin-top: 28px; padding: 0 24px; text-align: center; color: #0D2340; font: 16px\/23px Georgia/);
    expect(html).toMatch(/#boot \.track \{[^}]*margin-top: 44px/);
  });
  test('the storage key it reads is the one the app writes', () => {
    expect(require('../languagePreference').LANGUAGE_STORAGE_KEY).toBe('humancare_language');
  });
});
