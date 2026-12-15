/* global describe, test, expect, __dirname */
// The app's type scale (src/theme/typography.js) and the rule that equivalent text uses the same token: Home's two section headings, every
// top bar, every form's group heading, every sheet and dialog title, every button and the bottom tabs. Source checks (no renderer).
const fs = require('fs');
const path = require('path');
const { TYPE, FAMILY } = require('../../theme/typography');

const SRC = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');

describe('the scale', () => {
  test('every role has a token, from the biggest to the smallest', () => {
    expect(Object.keys(TYPE)).toEqual(['display', 'title', 'headerTitle', 'sectionTitle', 'cardTitle', 'groupTitle', 'itemTitle', 'rowTitle', 'bannerTitle', 'lead', 'body', 'bodySmall', 'hint', 'meta', 'value', 'label', 'inputLabel', 'inputLabelLarge', 'input', 'inputLarge', 'overline', 'caption', 'badge', 'button', 'buttonLarge', 'navLabel', 'navLabelActive']);
    const order = ['display', 'title', 'headerTitle', 'sectionTitle', 'cardTitle', 'bodySmall', 'caption'];
    for (let i = 1; i < order.length; i++) expect({ pair: `${order[i - 1]} > ${order[i]}`, ok: TYPE[order[i - 1]].fontSize > TYPE[order[i]].fontSize }).toEqual({ pair: `${order[i - 1]} > ${order[i]}`, ok: true });
  });
  test('the reference sizes: title 22-24, section 16-18, card 15-16, body 14-15, supporting 12-13.5, labels 11-12.5, buttons 14-16, tabs 11-12', () => {
    const within = (k, lo, hi) => expect({ k, size: TYPE[k].fontSize, ok: TYPE[k].fontSize >= lo && TYPE[k].fontSize <= hi }).toMatchObject({ ok: true });
    within('display', 22, 24); within('title', 22, 24); within('sectionTitle', 16, 18); within('cardTitle', 15, 16); within('body', 14, 15);
    within('bodySmall', 12, 13.5); within('caption', 11, 12.5); within('label', 11, 12.5); within('button', 14, 16); within('buttonLarge', 14, 16.5); within('navLabel', 11, 12);
  });
  test('only the Inter weights the app loads, and a line height roomy enough for Devanagari, Arabic, Japanese and Chinese (at least 1.25x)', () => {
    const layout = read('app/_layout.js');
    for (const [weight, family] of Object.entries(FAMILY)) expect({ weight, loaded: layout.includes(family) }).toEqual({ weight, loaded: true });
    for (const [name, t] of Object.entries(TYPE)) {
      expect({ name, family: Object.values(FAMILY).includes(t.fontFamily) }).toEqual({ name, family: true });
      expect({ name, roomy: t.lineHeight >= t.fontSize * 1.25 }).toEqual({ name, roomy: true });
    }
  });
});

describe('equivalent text uses the same token', () => {
  test('Home: "Recent Active Request" and "Our Services" are the same section heading (they were 18 and 15.5)', () => {
    expect(read('components/home/ActiveRequestCard.js')).toContain("style={{ flexShrink: 1, ...TYPE.sectionTitle, color: NAVY }}>{t('home_recent_active_request')}");
    expect(read('components/home/ServicesGrid.js')).toContain("style={{ ...TYPE.sectionTitle, color: NAVY }}>{t('ourServices')}");
    expect(read('components/home/Greeting.js')).toContain('...TYPE.title');
  });
  test('every top bar has the same title size: the shared TopBar and the details screens\' header (they were 16 and 18)', () => {
    expect(read('components/layout.js')).toContain('style={{ flex: 1, ...TYPE.headerTitle, color: \'#0D2340\' }}');
    // DetailsParts writes the same values out (a protected test checks that exact text): they must equal the token
    const parts = read('components/request/DetailsParts.js');
    const { fontSize, lineHeight } = TYPE.headerTitle;
    expect(parts).toContain(`fontFamily: FONT[800], fontSize: ${fontSize}, lineHeight: ${lineHeight}, color: C.navy }}>{title}`);
    expect(TYPE.headerTitle.fontFamily).toBe('Inter_800ExtraBold');
  });
  test('every service form\'s group heading is the section heading', () => {
    for (const f of ['app/request/step1.js', 'components/request/HomeStep1.js', 'components/request/CorporateStep1.js', 'components/request/MarineStep1.js', 'components/request/MortalStep1.js', 'components/request/MvtStep1.js', 'components/request/TeleStep1.js']) {
      const src = read(f);
      expect({ f, token: src.includes('...TYPE.sectionTitle') }).toEqual({ f, token: true });
      expect({ f, oldSize: /font-inter-black text-\[17px\]/.test(src) }).toEqual({ f, oldSize: false });
    }
    expect(read('components/request/ReviewParts.js')).toContain('...TYPE.sectionTitle, color: C.navy');
  });
  test('sheet and dialog titles are the same heading (they were 16 and 15)', () => {
    const w = read('components/widgets.js');
    expect(w.match(/style=\{\{ \.\.\.TYPE\.sectionTitle, color: '#0D2340' \}\}>\{title\}/g)).toHaveLength(2);
  });
  test('every kind of button has the same text size and weight (they were 14, 14.5 and 15), the large ones one size', () => {
    const ui = read('components/ui.js');
    const table = ui.slice(ui.indexOf('const BUTTON = {'), ui.indexOf('};', ui.indexOf('const BUTTON = {')));
    expect(table).not.toMatch(/text-\[[\d.]+px\]/);
    expect(ui).toContain('style={large ? TYPE.buttonLarge : TYPE.button}>{title}</Text>');
    expect(TYPE.button).toMatchObject({ fontFamily: 'Inter_700Bold', fontSize: 15 });
  });
  test('the bottom tabs and the small capital labels use their tokens', () => {
    expect(read('components/layout.js')).toContain('...(on ? TYPE.navLabelActive : TYPE.navLabel)');
    expect(read('components/ui.js')).toContain('style={TYPE.overline}>{children}</Text>');
    expect(read('components/request/DetailsParts.js')).toContain('...TYPE.overline, color: C.muted');
  });
});

describe('second pass: equivalent elements across screens', () => {
  test('request cards share one title, one line under it and one pill: Home, My Requests (active) and Tracking', () => {
    const card = read('components/home/ActiveRequestCard.js');
    expect(card.match(/name: \[TYPE\.cardTitle\.fontSize, TYPE\.cardTitle\.lineHeight\], sub: \[TYPE\.meta\.fontSize, TYPE\.meta\.lineHeight\]/g)).toHaveLength(2); // full and compact
    expect(card.match(/size: TYPE\.badge\.fontSize, line: TYPE\.badge\.lineHeight/g)).toHaveLength(2);
    const tracking = read('components/tracking/TrackingRequestCard.js');
    expect(tracking).toContain('...TYPE.cardTitle, color: NAVY');
    expect(tracking.match(/\.\.\.TYPE\.meta, color: MUTED/g)).toHaveLength(3);
    expect(read('components/home/DraftNotice.js')).toContain('...TYPE.cardTitle');
  });
  test('both banners share one title (they were 16 and 16.5)', () => {
    expect(read('components/home/BannerCarousel.js')).toContain('...TYPE.bannerTitle');
    expect(read('app/(tabs)/home.js')).toContain('...TYPE.bannerTitle');
  });
  test('status pills, field labels and typed text use their tokens', () => {
    const ui = read('components/ui.js');
    expect(ui).toContain('style={TYPE.badge}>{t(\'status_\' + status)}');
    expect(ui).toContain('style={large ? TYPE.inputLabelLarge : TYPE.inputLabel}');
    expect(ui).toContain('fontSize: (large ? TYPE.inputLarge : TYPE.input).fontSize');
    expect(ui).not.toMatch(/text-\[11\.5px\]|text-\[14px\]' : 'text-\[12\.5px\]|text-\[16\.5px\] px-3/);
    expect([TYPE.badge.fontSize, TYPE.meta.fontSize, TYPE.bannerTitle.fontSize, TYPE.input.fontSize, TYPE.inputLarge.fontSize, TYPE.inputLabelLarge.fontSize]).toEqual([12, 13, 16, 15, 16.5, 14]);
  });
});

describe('third pass: supporting and descriptive text', () => {
  const has = (file, tok) => expect({ file, tok, used: read(file).includes(`TYPE.${tok}`) }).toEqual({ file, tok, used: true });
  test('every sign-in screen\'s introduction is the same lead (they were 16.5 and 15.5)', () => {
    for (const f of ['app/login.js', 'app/register.js', 'app/forgot-password.js', 'app/reset-password.js', 'app/set-password.js', 'app/complete-profile.js', 'components/OtpScreen.js']) has(f, 'lead');
    expect(read('app/login.js')).not.toMatch(/text-\[16\.5px\] text-muted/);
    expect(TYPE.lead).toMatchObject({ fontSize: 16, lineHeight: 24 });
  });
  test('inline field errors share one size; the "Already have an account?" lines are body text', () => {
    for (const f of ['app/login.js', 'app/forgot-password.js', 'app/change-contact.js', 'app/delete-account.js', 'components/GenderField.js']) has(f, 'caption');
    for (const f of ['app/login.js', 'app/register.js', 'app/forgot-password.js', 'app/set-password.js']) has(f, 'body');
  });
  test('headings inside cards are one group title: Invoices, Quotation, Document history, Personal details', () => {
    for (const f of ['components/request/InvoicesSection.js', 'components/request/QuotationSection.js', 'components/request/DocumentHistory.js', 'app/personal-details.js']) has(f, 'groupTitle');
  });
  test('list items, hints and dates: documents, invoices, quotations, notifications, help questions', () => {
    for (const f of ['components/request/DocumentHistory.js', 'components/request/AdditionalDocuments.js', 'components/request/InvoicesSection.js', 'components/request/QuotationSection.js', 'app/notifications.js', 'app/help-support.js', 'app/my-documents.js']) has(f, 'itemTitle');
    for (const f of ['components/request/DocumentHistory.js', 'components/request/AdditionalDocuments.js', 'components/request/InvoicesSection.js', 'components/request/QuotationSection.js', 'components/request/DetailsBlocks.js', 'app/personal-details.js']) has(f, 'hint');
    expect(read('app/notifications.js')).toContain('...TYPE.caption, flexShrink: 0'); // the time
  });
  test('menu rows are one row title: Profile and All Services (they were 15.5 and 14.5)', () => {
    has('app/(tabs)/profile.js', 'rowTitle');
    has('app/all-services.js', 'rowTitle');
  });
  test('no 11 or 11.5 pill text is left on these screens: every pill is the badge', () => {
    for (const f of ['components/request/InvoicesSection.js', 'components/request/QuotationSection.js', 'app/personal-details.js', 'app/request-details.js']) {
      expect({ f, small: /text-\[11(\.5)?px\]|fontSize: 11(\.5)?\b/.test(read(f)) }).toEqual({ f, small: false });
      has(f, 'badge');
    }
  });
});
