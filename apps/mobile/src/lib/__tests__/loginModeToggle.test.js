/* global describe, test, expect, __dirname */
// The Mobile Login / Email Login switch: each label stays centred inside its own half, in every language.
const fs = require('fs');
const path = require('path');
const I18N = require('../../data/i18n.json');

const login = fs.readFileSync(path.join(__dirname, '../../app/login.js'), 'utf8').split('\r\n').join('\n');
const toggle = login.slice(login.indexOf('function ModeToggle'), login.indexOf('export default function Login'));

describe('the layout of the switch', () => {
  test('two equal halves with a space between them and room inside each', () => {
    expect(toggle).toContain('flex-row gap-1 rounded-full');
    expect(toggle).toContain('min-w-0 flex-1 items-center justify-center rounded-full px-2 py-3.5');
  });
  test('the label is centred, wraps to two lines at most and shrinks rather than spill', () => {
    expect(toggle).toContain('numberOfLines={2} adjustsFontSizeToFit minimumFontScale={0.8} maxFontSizeMultiplier={1.2}');
    expect(toggle).toContain('text-center font-inter-bold ${size}');
    expect(toggle).toContain("useWindowDimensions().width < 360 ? 'text-[13.5px]' : 'text-[15px]'"); // small phones
  });
  test('a hyphenated word ("E-Mail") is not split at the hyphen', () => {
    expect(toggle).toMatch(/label\.replace\(\/-\/g, '\\u2011'\)/); // the source text: a non-breaking hyphen, written as an escape
  });
  test('the blue is the active half\'s own background, not a separate moving layer', () => {
    expect(toggle).toContain("${on ? 'bg-primary' : ''}");
    expect(toggle).not.toMatch(/absolute|translate/);
  });
  test('both modes are still there, as tabs', () => {
    expect(toggle).toContain("tab('phone', t('login_tab_mobile'))");
    expect(toggle).toContain("tab('email', t('login_tab_email'))");
    expect(toggle).toContain('accessibilityState={{ selected: on }}');
  });
});

describe('the labels', () => {
  test.each(['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'])('%s has both', (lang) => {
    for (const key of ['login_tab_mobile', 'login_tab_email']) expect(I18N[lang][key]).toBeTruthy();
  });
});
