/* global describe, test, expect, __dirname */
// The key highlights of the Service Details page: one list row per highlight (title, subtitle, icon).
// The screen code cannot be rendered here (the Jest setup is pure logic), so the rows are tested as data and the component as source, like the other screens.
const fs = require('fs');
const path = require('path');
const SERVICES = require('../../data/services.json');
const I18N = require('../../data/i18n.json');
const { translate } = require('../translate');
const { localizedServiceContent } = require('../serviceText');
const { isRtlLanguage } = require('../../data/languages');
const { buildHighlightRows, highlightIconName, highlightRowLabel, FALLBACK_ICON, HIGHLIGHT_ICON_RULES } = require('../highlightRows');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8').replace(/\r\n/g, '\n');
const component = read('components/service/KeyHighlights.js');
const page = read('app/service/[key].js');
const t = (lang) => (key, values) => translate(I18N, lang, key, values);

describe('one row per highlight', () => {
  test.each(Object.keys(SERVICES))('%s: a row for each highlight, in order, with its title and subtitle', (key) => {
    const svc = SERVICES[key];
    const rows = buildHighlightRows(svc.stats, svc.stats);
    expect(rows).toHaveLength(svc.stats.length);
    rows.forEach((row, i) => {
      expect(row.title).toBe(svc.stats[i].value);
      expect(row.subtitle).toBe(svc.stats[i].label || '');
      expect(row.icon).toBeTruthy();
    });
  });
  test('services with different numbers of highlights get that many rows', () => {
    const three = [{ value: 'A', label: 'a' }, { value: 'B', label: 'b' }, { value: 'C', label: 'c' }];
    expect(buildHighlightRows([], [])).toHaveLength(0);
    expect(buildHighlightRows(three.slice(0, 1), three)).toHaveLength(1);
    expect(buildHighlightRows(three, three)).toHaveLength(3);
    expect(buildHighlightRows([...three, { value: 'D', label: 'd' }, { value: 'E', label: '' }], three)).toHaveLength(5);
    expect(buildHighlightRows(undefined, undefined)).toEqual([]);
  });
  test('the rows have distinct keys', () => {
    const rows = buildHighlightRows(SERVICES.marine.stats, SERVICES.marine.stats);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });
});

describe('a highlight with no subtitle', () => {
  test('is a row with the title alone (Marine Medical Safety has three)', () => {
    const rows = buildHighlightRows(SERVICES.marine.stats, SERVICES.marine.stats);
    rows.forEach((row) => { expect(row.subtitle).toBe(''); expect(highlightRowLabel(row)).toBe(row.title); });
    expect(buildHighlightRows([{ value: 'Only a title' }], [{ value: 'Only a title' }])[0].subtitle).toBe('');
  });
  test('the component draws the subtitle only when there is one', () => {
    expect(component).toContain('{!!row.subtitle && <Text');
  });
});

describe('the icons', () => {
  test('an unmapped highlight gets the fallback icon', () => {
    expect(highlightIconName({ value: 'Zebra Crossing', label: 'Xylophone' })).toBe(FALLBACK_ICON);
    expect(highlightIconName({})).toBe(FALLBACK_ICON);
    expect(highlightIconName(undefined)).toBe(FALLBACK_ICON);
    expect(buildHighlightRows([{ value: 'Zebra', label: 'Xylophone' }], [{ value: 'Zebra', label: 'Xylophone' }])[0].icon).toBe(FALLBACK_ICON);
  });
  test('the examples that were asked for', () => {
    expect(highlightIconName({ value: '24/7 Access', label: 'Healthcare Assistance' })).toBe('clock');
    expect(highlightIconName({ value: 'Online Consultation', label: 'Remote Medical Support' })).toBe('video');
    expect(highlightIconName({ value: 'Convenient Care', label: 'From Anywhere' })).toBe('house');
  });
  test('the mapping of every highlight of every service (for review)', () => {
    const table = {};
    for (const [key, svc] of Object.entries(SERVICES)) table[key] = svc.stats.map((s) => `${s.value} -> ${highlightIconName(s)}`);
    expect(table).toEqual({
      air: ['20+ -> award', '3,500+ -> activity', '24/7 -> clock'],
      ground: ['24/7 Availability -> clock', 'Trained Professionals -> userCheck', 'Bed-to-Bed -> bedDouble'],
      hospital: ['11,000+ -> building', '21+ -> award', '24/7 -> clock'],
      commercialair: ['Global Reach -> globe', '24/7 Support -> clock', 'Bed-to-Bed -> bedDouble'],
      privatecharter: ['Minimum 6 Hours -> clock', '90+ Countries -> globe', '22+ Years -> award'],
      mortal: ['Global Network -> globe', '24/7 Assistance -> clock', 'End-to-End Support -> clipboardCheck'],
      homecare: ['At Your Doorstep -> house', 'Skilled Professionals -> userCheck', '24/7 Coordination -> clock'],
      tele: ['24/7 Access -> clock', 'Online Consultation -> video', 'Convenient Care -> house'],
      marine: ['Maritime Medical Support -> anchor', 'Emergency Response -> siren', 'Crew Health & Safety -> shieldPlus'],
      medvalue: ['Global Network -> globe', 'End-to-End Support -> clipboardCheck', 'Personalised Care -> handHelping'],
      corporate: ['Corporate Healthcare -> building', 'Workplace Wellness -> building', 'Pan-India Support -> mapPin'],
    });
  });
  test('every icon name the rules (and the fallback) can give is drawn by the component', () => {
    for (const [, name] of HIGHLIGHT_ICON_RULES) expect(component).toMatch(new RegExp(`\\b${name}:`));
    expect(component).toContain('[FALLBACK_ICON]: CircleCheck'); // the neutral fallback is a check-circle
    expect(FALLBACK_ICON).toBe('circleCheck');
  });
  test('a translated title keeps its icon (it comes from the English text)', () => {
    for (const lang of ['HI', 'MR', 'GU', 'TE', 'AR']) {
      for (const key of ['air', 'hospital']) {
        const svc = SERVICES[key];
        const shown = localizedServiceContent(svc, key, t(lang)).stats;
        expect(buildHighlightRows(shown, svc.stats).map((r) => r.icon)).toEqual(buildHighlightRows(svc.stats, svc.stats).map((r) => r.icon));
      }
    }
  });
  test('the icons are decorative: hidden from screen readers', () => {
    expect(component).toContain('aria-hidden');
    expect(component).toContain('accessibilityElementsHidden');
    expect(component).toContain('importantForAccessibility="no-hide-descendants"');
  });
});

describe('the layout is as specified, and nothing is cut', () => {
  test('no truncation or fixed heights on the texts or rows', () => {
    expect(component).not.toMatch(/numberOfLines|ellipsizeMode|adjustsFontSizeToFit|minimumFontScale/);
    expect(component).not.toMatch(/\bheight: (?!40)\d/); // the only fixed height is the 40 x 40 icon tile
    expect(component).not.toMatch(/maxHeight|overflow: 'hidden'/);
    expect(component).not.toMatch(/allowFontScaling=\{false\}|maxFontSizeMultiplier/); // text follows the largest system font size
  });
  test('the card, rows, tile and text styles', () => {
    expect(component).toContain("borderWidth: 1, borderColor: '#E4E9F2', borderRadius: 16, paddingHorizontal: 16");
    expect(component).toContain("paddingVertical: 12, borderTopWidth: index === 0 ? 0 : 1, borderTopColor: '#EEF1F6'");
    expect(component).toContain("gap: 12");
    expect(component).toContain("width: 40, height: 40, borderRadius: 12, backgroundColor: COLORS.primarySoft");
    expect(component).toContain('size={20} color={COLORS.primary}');
    expect(component).toContain("fontSize: 15, lineHeight: 20, color: '#0D2340'");
    expect(component).toContain("fontSize: 13, lineHeight: 18, color: '#5B6B84'");
    expect(component).toContain("marginTop: 16");
    expect(require('../../theme/colors').COLORS.primarySoft).toBe('#EAEBF4');
    expect(require('../../theme/colors').COLORS.primary).toBe('#303A8F');
  });
  test('every title has the same style: no special large "24/7"', () => {
    expect(component.match(/fontSize: 15/g)).toHaveLength(1);
    expect(component).not.toMatch(/text-\[12px\]|length > 12/);
    expect(page).not.toMatch(/st\.value\.length/);
  });
  test('the old three-box layout and its styles are gone from the page', () => {
    expect(page).not.toContain('content.stats.map');
    expect(page).not.toContain('px-1.5 py-3');
    expect(page).not.toContain('flex-1 items-center justify-center');
  });
  test('the highlights sit after the description and before "We provide", 16 above and below', () => {
    const at = (s) => page.indexOf(s);
    expect(at('{desc}')).toBeGreaterThan(-1);
    expect(at('<KeyHighlights')).toBeGreaterThan(at('{desc}'));
    expect(at("t('we_provide_label')")).toBeGreaterThan(at('<KeyHighlights'));
    expect(page).toContain('<Card className="mt-4">');
  });
});

describe('languages and accessibility', () => {
  test('the section is a list and each row reads "title, subtitle"', () => {
    expect(component).toContain('accessibilityRole="list"');
    expect(component).toContain('accessibilityRole="listitem"');
    expect(component).toContain('accessibilityLabel={highlightRowLabel(row)}');
    expect(highlightRowLabel({ title: '24/7 Access', subtitle: 'Healthcare Assistance' })).toBe('24/7 Access, Healthcare Assistance');
    expect(highlightRowLabel({ title: 'Emergency Response', subtitle: '' })).toBe('Emergency Response');
  });
  test('RTL: the rows are a plain flex row that follows the app direction, with no fixed side', () => {
    expect(isRtlLanguage('AR')).toBe(true);
    expect(isRtlLanguage('EN')).toBe(false);
    expect(component).toContain("flexDirection: 'row'"); // the root view sets direction: rtl for Arabic (app/_layout.js), so the icon goes to the right
    expect(component).not.toMatch(/direction:|marginLeft|marginRight|paddingLeft|paddingRight|left:|right:|row-reverse/);
    // the text is aligned by the app direction (not by the language of its own words: English text in the Arabic layout is right-aligned too)
    expect(component).toContain("const { isRTL } = useApp();");
    expect(component).toContain("const align = isRTL ? 'right' : 'left';");
    expect(component.match(/textAlign: align/g)).toHaveLength(2); // the title and the subtitle
  });
  test.each(['EN', 'HI', 'MR', 'GU', 'TE', 'AR'])('%s: every service gives a row for each of its highlights, translated where a translation exists', (lang) => {
    for (const [key, svc] of Object.entries(SERVICES)) {
      const shown = localizedServiceContent(svc, key, t(lang)).stats;
      const rows = buildHighlightRows(shown, svc.stats);
      expect(rows).toHaveLength(svc.stats.length);
      rows.forEach((row) => expect(row.title).toBeTruthy());
    }
  });
});

describe('the description paragraph', () => {
  test('is justified, with no other change to its style, and no forced direction (each text keeps its own: Arabic text right, English text left)', () => {
    expect(page).toContain('<Text className="mt-2.5 text-[14px] leading-[22px] text-muted" style={{ textAlign: \'justify\' }}>{desc}</Text>');
    expect(page).not.toMatch(/writingDirection|text-justify|textAlign: isRTL/);
  });
  test('the title is not justified', () => {
    expect(page).toContain('<Heading className="text-[20.5px]">{title}</Heading>');
  });
});
