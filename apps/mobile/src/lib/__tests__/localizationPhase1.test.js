/* global describe, test, expect, __dirname */
// Localization remediation, phase 1 (the HIGH findings of the six-language audit): the code screen and its messages, the sign-in / sign-up / account errors, the two consent sentences,
// the notification times, and the German / Hindi text that was cut or ran off the screen. Display only: no request, payload, code or route changes.
const fs = require('fs');
const path = require('path');
const I18N = require('../../data/i18n.json');
const { translate } = require('../translate');
const { classifyOtpError } = require('../otpErrors');
const { authErrorText, AUTH_MESSAGES } = require('../authErrors');
const { errorText } = require('../errorText');
const { sentenceParts } = require('../linkedText');
const { relativeParts, relativeText } = require('../trackingBanner');

const CODES = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const OTHERS = CODES.filter((c) => c !== 'EN');
const SRC = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8');
const tFor = (lang) => (key, values) => translate(I18N, lang, key, values);
const placeholders = (s) => [...String(s).matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]).sort().join(',');

const NEW_KEYS = [
  'otp_resend_btn', 'otp_resend_in', 'otp_resending', 'otp_sending', 'otp_save_resend', 'otp_no_resend',
  'otp_err_invalid', 'otp_err_expired', 'otp_err_locked', 'otp_err_missing', 'otp_err_session',
  'auth_err_id_invalid', 'auth_err_phone_country', 'auth_err_resend_in_app', 'auth_err_no_account', 'auth_err_credentials', 'auth_err_account_not_found', 'auth_err_same_mobile',
  'auth_err_same_email', 'auth_err_in_use', 'auth_err_disposable_email', 'auth_err_name', 'auth_err_full_name', 'auth_err_current_password', 'auth_err_same_password', 'auth_err_consent',
  'auth_err_mobile_exists', 'auth_err_email_exists', 'auth_err_finish_signup', 'auth_err_confirm_delete', 'auth_err_login_throttled', 'auth_err_otp_throttled', 'auth_err_wait_seconds',
  'auth_err_otp_throttled_later', 'auth_err_locked_one', 'auth_err_locked_other', 'auth_err_otp_quota', 'auth_err_sms_country', 'auth_err_sms_unavailable', 'auth_err_code_generic',
  'consent_signup', 'consent_corporate',
];

describe('the new keys exist in all six languages, translated, with the same placeholders', () => {
  test.each(NEW_KEYS)('%s', (key) => {
    for (const lang of CODES) {
      expect(typeof I18N[lang][key]).toBe('string');
      expect(I18N[lang][key].trim()).not.toBe('');
      expect(placeholders(I18N[lang][key])).toBe(placeholders(I18N.EN[key]));
    }
    for (const lang of OTHERS) expect(I18N[lang][key]).not.toBe(I18N.EN[key]);
  });
});

describe('the code screen', () => {
  const otp = read('components/OtpScreen.js');
  test('has no English literal left: Edit, Sending, Save & resend, the countdown, Resend OTP, Resending and "Didn\'t get it?" come from t()', () => {
    for (const literal of ["'Sending…'", "'Save & resend'", '> Edit<', 'Resend OTP in {', "'Resending…'", "'Resend OTP'", "Didn't get it"]) expect(otp).not.toContain(literal);
    for (const key of ['otp_sending', 'otp_save_resend', 'pd_edit', 'otp_resending', 'otp_resend_btn', 'otp_no_resend']) expect(otp).toContain(`t('${key}')`);
    expect(otp).toContain("t('otp_resend_in', { time: formatTime(secondsLeft) })");
  });
  test('the countdown reads naturally in every language', () => {
    for (const lang of CODES) expect(tFor(lang)('otp_resend_in', { time: '00:28' })).toContain('00:28');
  });
  test('wrong, expired, locked, lost and timed-out-step codes are told in the person\'s language; the English fallback and the behaviour stay', () => {
    const err = (code) => Object.assign(new Error('x'), { code });
    const expected = { otp_invalid: 'otp_err_invalid', otp_expired: 'otp_err_expired', otp_locked: 'otp_err_locked', otp_missing: 'otp_err_missing', ticket_invalid: 'otp_err_session' };
    for (const [code, key] of Object.entries(expected)) {
      const view = classifyOtpError(err(code));
      expect(view.key).toBe(key);
      expect(view.literal).toBe(I18N.EN[key]); // the English text is the dictionary's English
    }
    expect(classifyOtpError(err('otp_invalid')).keepCode).toBe(true);
    expect(classifyOtpError(err('otp_expired')).keepCode).toBe(false);
  });
});

describe('sign-in, sign-up and account errors', () => {
  test('every known message has a key in all six languages', () => {
    for (const key of Object.values(AUTH_MESSAGES)) for (const lang of CODES) expect(typeof I18N[lang][key]).toBe('string');
  });
  test('the new auth keys say in English exactly what the server says, so English is unchanged', () => {
    for (const [message, key] of Object.entries(AUTH_MESSAGES)) if (key.startsWith('auth_err_')) expect(I18N.EN[key]).toBe(message);
  });
  test('a known message is shown in the person\'s language through errorText', () => {
    for (const lang of OTHERS) {
      const t = tFor(lang);
      expect(errorText({ message: 'Invalid credentials' }, t)).toBe(t('auth_err_credentials'));
      expect(errorText({ message: 'No account found for this email. Please sign up first.', code: 'no_account' }, t)).toBe(t('auth_err_no_account'));
      expect(errorText({ message: "This mobile number isn't valid.", code: 'invalid_phone' }, t)).toBe(t('err_valid_mobile'));
    }
  });
  test('the messages with a number keep the number (digits only) and choose singular or plural', () => {
    const hi = tFor('HI');
    expect(authErrorText({ message: 'Please wait 27s before requesting another code.' }, hi)).toBe(hi('auth_err_wait_seconds', { n: 27 }));
    expect(authErrorText({ message: 'Please wait 27s before requesting another code.' }, hi)).toContain('27');
    const en = tFor('EN');
    expect(authErrorText({ message: 'Too many failed attempts. Please try again in 1 minute.' }, en)).toBe('Too many failed attempts. Please try again in 1 minute.');
    expect(authErrorText({ message: 'Too many failed attempts. Please try again in 5 minutes.' }, en)).toBe('Too many failed attempts. Please try again in 5 minutes.');
    expect(authErrorText({ message: 'Please wait abc before requesting another code.' }, en)).toBeNull();
  });
  test('anything else is shown exactly as it arrived', () => {
    const t = tFor('DE');
    expect(authErrorText({ message: 'Invalid mobile or password' }, t)).toBeNull();
    expect(errorText({ message: 'Invalid mobile or password' }, t)).toBe('Invalid mobile or password');
    expect(authErrorText(null, t)).toBeNull();
    expect(authErrorText({ message: 'constructor' }, t)).toBeNull();
  });
});

describe('the consent sentences', () => {
  test('each language has the two links exactly once, wherever its word order puts them', () => {
    for (const lang of CODES) {
      for (const key of ['consent_signup', 'consent_corporate']) {
        const parts = sentenceParts(I18N[lang][key], ['terms', 'privacy']);
        expect(parts.filter((p) => p.name === 'terms')).toHaveLength(1);
        expect(parts.filter((p) => p.name === 'privacy')).toHaveLength(1);
        expect(parts.map((p) => p.text || '').join('')).not.toMatch(/\{\{/);
      }
    }
  });
  test('the English wording is unchanged (CONSENT_VERSION needs no bump)', () => {
    const text = (key) => sentenceParts(I18N.EN[key], ['terms', 'privacy']).map((p) => p.text || `[${p.name}]`).join('');
    expect(text('consent_signup')).toBe('By submitting the above information, you agree to our [terms] and [privacy].');
    expect(text('consent_corporate')).toBe('I agree to the [terms] and [privacy]');
  });
  test('sentenceParts: plain text, places, and an unknown place stays text', () => {
    expect(sentenceParts('a {{terms}} b {{privacy}}', ['terms', 'privacy'])).toEqual([{ text: 'a ' }, { name: 'terms' }, { text: ' b ' }, { name: 'privacy' }]);
    expect(sentenceParts('{{terms}}', ['terms'])).toEqual([{ name: 'terms' }]);
    expect(sentenceParts('x {{other}}', ['terms'])).toEqual([{ text: 'x {{other}}' }]);
    expect(sentenceParts(undefined, ['terms'])).toEqual([]);
  });
  test('both screens use the dictionary sentence with the same links and pages as before', () => {
    const signup = read('components/SignupConsents.js');
    expect(signup).not.toContain('By submitting the above information');
    expect(signup).toContain("text={t('consent_signup')}");
    expect(signup).toContain("terms: { label: t('register_terms_link'), path: '/terms' }, privacy: { label: t('privacy_title'), path: '/privacy' }");
    expect(signup).toContain('<Consent on={value} onToggle={() => onChange(!value)}>');
    const corp = read('app/corporate-login.js');
    expect(corp).not.toContain('I agree to the');
    expect(corp).toContain("text={t('consent_corporate')}");
    expect(corp).toContain("terms: { label: t('terms_title'), path: '/terms' }, privacy: { label: t('privacy_title'), path: '/privacy' }");
    expect(corp).toContain('<Consent on={consents[0]} onToggle={() => toggle(0)}>');
    const linked = read('components/LinkedSentence.js');
    expect(linked).toContain('className="font-inter-bold text-primary" onPress={() => router.push(path)}');
  });
});

describe('notification times', () => {
  const screen = read('app/notifications.js');
  test('use the Tracking banner\'s words, not "3m ago"', () => {
    expect(screen).not.toMatch(/m ago`|h ago`|d ago`/);
    expect(screen).toContain('return relativeText(relativeParts(iso), t);');
    expect(screen).toContain('timeAgo(n.createdAt, t)');
  });
  test('three minutes ago, in every language', () => {
    const now = Date.UTC(2026, 11, 7, 10, 0, 0);
    const parts = relativeParts(new Date(now - 3 * 60000).toISOString(), now);
    for (const lang of CODES) {
      const text = relativeText(parts, tFor(lang));
      expect(text).toBe(tFor(lang)('tb_min_ago', { n: 3 }));
      expect(text).toContain('3');
    }
    expect(relativeText(parts, tFor('EN'))).toBe('3 min ago');
  });
});

describe('layout: long translations wrap instead of being cut or running off the screen', () => {
  test('choose-login: the card text takes the room left of the icon and wraps', () => {
    expect(read('app/choose-login.js')).toContain('<View className="min-w-0 flex-1">');
  });
  // The active ticket banner (components/tracking/TrackingTicketBanner.js; the old TrackingBanner.js was retired): STATUS / UPDATED under a tear line. No text on it has a
  // line limit at all, so a longer translation of a column label or value wraps and is never cut; the request number never shrinks (it moves under the chip instead).
  test('Tracking banner: the column labels and values wrap, never cut', () => {
    const banner = read('components/tracking/TrackingTicketBanner.js');
    expect(banner).toContain("<Text style={[LABEL, { textAlign: start }]}>{t('lbl_status')}</Text>");
    expect(banner).toContain("<Text style={[LABEL, { textAlign: start }]}>{t('tb_col_updated')}</Text>");
    expect(banner).toContain('<Text style={[VALUE, { flexShrink: 1, textAlign: start }]}>{v.status.label}</Text>');
    expect(banner).toContain('<Text style={[VALUE, { textAlign: start }]}>{v.updated}</Text>');
    expect(banner).not.toMatch(/numberOfLines|adjustsFontSizeToFit|ellipsizeMode/);
  });
  test('Tracking banner: on a 320 px phone each column is about 78 px wide, so every word of a column label fits on its line (no word broken in two)', () => {
    // 11.5 px bold capitals with 0.06em spacing take about 8.2 px a letter in the Latin script: 9 letters is about 74 px
    for (const lang of ['EN', 'DE']) {
      for (const key of ['lbl_status', 'tb_col_updated', 'tb_col_pickup', 'tb_col_date']) {
        for (const word of I18N[lang][key].split(/\s+/)) expect({ lang, key, word, fits: word.length <= 9 }).toEqual({ lang, key, word, fits: true });
      }
    }
  });
  test('the gender select may wrap its placeholder; every other select is unchanged', () => {
    const widgets = read('components/widgets.js');
    expect(widgets).toContain('numberOfLines={wrap ? 2 : 1}');
    // the shared form of app/request/step1.js wraps too, Private Charter included (its German and English placeholder was cut off at 320-360 px)
    for (const file of ['app/request/step1.js', 'components/request/CorporateStep1.js', 'components/request/HomeStep1.js', 'components/request/MarineStep1.js', 'components/request/MortalStep1.js', 'components/request/MvtStep1.js', 'components/request/TeleStep1.js']) {
      expect(read(file)).toContain("keepSize placeholder={t('gender_placeholder')} wrap />");
    }
    expect(read('app/corporate-new-case.js')).not.toMatch(/\bwrap\b/);
  });
});
