/* global describe, test, expect, __dirname */
const fs = require('fs');
const path = require('path');
const i18n = require('../../data/i18n.json');
const { translate } = require('../translate');
const R = require('../recaptcha');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

// Every route of the app (the files of app/, as in sos.test.js).
function allRoutes() {
  const files = [];
  (function walk(dir, base) {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full, name.startsWith('(') ? base : `${base}/${name}`); // a (group) folder is not part of an address
      else if (name.endsWith('.js') && name !== '_layout.js') files.push(name === 'index.js' ? (base || '/') : `${base}/${name.replace(/\.js$/, '')}`);
    }
  })(path.join(__dirname, '../../app'), '');
  return files.map((route) => route.replace(/\/\[[^\]]+\]$/, '/air'));
}

describe('where the reCAPTCHA badge shows', () => {
  const SIGN_IN = ['/login', '/login-otp', '/choose-login', '/register', '/register-otp', '/forgot-password', '/forgot-password-otp'];
  test.each(SIGN_IN)('%s: shown', (route) => expect(R.recaptchaBadgeVisible(route)).toBe(true));

  test('every other route of the app hides it, every signed-in screen included', () => {
    const others = allRoutes().filter((route) => !SIGN_IN.includes(route));
    expect(others).toEqual(expect.arrayContaining(['/home', '/all-services', '/my-requests', '/profile', '/my-documents', '/notifications', '/request-details', '/request-tracking', '/tracking', '/service/air', '/change-contact-otp', '/request/step1', '/corporate-dashboard']));
    for (const route of others) expect(R.recaptchaBadgeVisible(route)).toBe(false);
  });
  test('a query, a hash and a trailing slash do not change the answer; nothing hides it', () => {
    expect(R.recaptchaBadgeVisible('/login-otp?x=1')).toBe(true);
    expect(R.recaptchaBadgeVisible('/login/')).toBe(true);
    expect(R.recaptchaBadgeVisible('/home?tab=1')).toBe(false);
    expect(R.recaptchaBadgeVisible(undefined)).toBe(false);
    expect(R.recaptchaBadgeVisible('')).toBe(false);
  });
});

describe('the rule that hides it', () => {
  test('visibility is hidden unless the page says it is on a sign-in screen; display is not touched, so the script keeps working', () => {
    expect(R.BADGE_CSS).toBe('html:not([data-recaptcha-badge="visible"]) .grecaptcha-badge { visibility: hidden !important; }');
    expect(R.BADGE_CSS).not.toMatch(/display\s*:/);
  });
  test('the gate is mounted once in the root layout, is web only, renders nothing and sets the attribute from the route', () => {
    const gate = read('../../components/RecaptchaBadgeGate.js');
    expect(read('../../app/_layout.js').match(/<RecaptchaBadgeGate \/>/g)).toHaveLength(1);
    expect(gate).toContain("if (Platform.OS !== 'web' || typeof document === 'undefined') return;");
    expect(gate).toContain("document.documentElement.setAttribute(BADGE_ATTRIBUTE, visible ? 'visible' : 'hidden');");
    expect(gate).toContain('return null;');
  });
  test('how reCAPTCHA works is not changed: the Firebase verifier code is as it was', () => {
    const web = read('../phoneAuth.web.js');
    expect(web).toContain("new RecaptchaVerifier(auth, el, { size: 'invisible' })");
    expect(web).toContain('window.grecaptcha.reset(widgetId)');
    expect(web).not.toMatch(/visibility|grecaptcha-badge|\.clear\(\)/);
  });
});

describe('the notice Google asks for', () => {
  const t = (lang, key, values) => translate(i18n, lang, key, values);
  const NOTICE = {
    EN: 'This site is protected by reCAPTCHA.',
    HI: 'यह साइट reCAPTCHA से सुरक्षित है।',
    AR: 'هذا الموقع محمي بواسطة reCAPTCHA.',
    DE: 'Diese Website ist durch reCAPTCHA geschützt.',
    JA: 'このサイトはreCAPTCHAで保護されています。',
    'ZH-CN': '本网站受 reCAPTCHA 保护。',
  };
  test('the English sentence is the one Google specifies', () => {
    expect(t('EN', 'recaptcha_notice')).toBe('This site is protected by reCAPTCHA.');
  });
  test('it is the plain sentence in all six languages, with no Google Privacy Policy or Terms of Service', () => {
    expect(Object.keys(i18n).sort()).toEqual(Object.keys(NOTICE).sort());
    for (const lang of Object.keys(NOTICE)) {
      expect({ lang, notice: t(lang, 'recaptcha_notice') }).toEqual({ lang, notice: NOTICE[lang] });
      expect(i18n[lang].recaptcha_notice).not.toMatch(/\{\{|Google/);
      expect(i18n[lang]).not.toHaveProperty('recaptcha_privacy');
      expect(i18n[lang]).not.toHaveProperty('recaptcha_terms');
    }
  });
  test('the old Google links are gone, and the component shows only on the web', () => {
    expect(R).not.toHaveProperty('RECAPTCHA_PRIVACY_URL');
    expect(R).not.toHaveProperty('RECAPTCHA_TERMS_URL');
    const notice = read('../../components/RecaptchaNotice.js');
    expect(notice).not.toMatch(/policies\.google\.com|RECAPTCHA_PRIVACY_URL|RECAPTCHA_TERMS_URL|recaptcha_privacy|recaptcha_terms|useOpenLink/);
    expect(notice).toContain("t('recaptcha_notice')");
    expect(notice).toContain("if (Platform.OS !== 'web') return null;");
  });
  test('every screen that sends a code through Firebase shows it, and the corporate code screen (no reCAPTCHA) does not', () => {
    expect(read('../../components/OtpScreen.js')).toContain('{recaptcha ? <RecaptchaNotice /> : null}');
    for (const screen of ['login-otp', 'register-otp', 'forgot-password-otp', 'change-contact-otp', 'delete-account-otp']) {
      const source = read(`../../app/${screen}.js`);
      expect(source).toContain('usePhoneCode(step)');
      expect(source).toMatch(/\brecaptcha\b/);
    }
    expect(read('../../app/corporate-otp.js')).not.toMatch(/recaptcha/);
  });
});
