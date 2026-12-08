import { greetingLine, localizedDisplayName } from '../localizedName';
import { LOCALIZED_NAMES } from '../../data/localizedNames';

const I18N = require('../../data/i18n.json');

const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const greet = (lang, name) => greetingLine(I18N[lang].greeting, name, lang);

describe('the name in each language', () => {
  test.each([
    ['EN', 'Radhika'],
    ['HI', 'राधिका'],
    ['AR', 'راديكا'],
    ['DE', 'Radhika'],
    ['JA', 'ラディカ'],
    ['ZH-CN', '拉迪卡'],
  ])('%s: radhika is shown as %s', (lang, expected) => {
    expect(localizedDisplayName('radhika', lang)).toBe(expected);
    expect(localizedDisplayName('Radhika', lang)).toBe(expected);
    // Typed in capitals: the Latin languages keep the casing the person chose (lib/displayName.js); the other scripts have no case.
    expect(localizedDisplayName('  RADHIKA ', lang)).toBe(lang === 'EN' || lang === 'DE' ? 'RADHIKA' : expected);
  });

  test('every spelling in the table is given for all four non-Latin languages', () => {
    for (const [name, spellings] of Object.entries(LOCALIZED_NAMES)) {
      expect(name).toBe(name.toLowerCase());
      expect(Object.keys(spellings).sort()).toEqual(['AR', 'HI', 'JA', 'ZH-CN']);
    }
  });
});

describe('the greeting line in all six languages', () => {
  test.each([
    ['EN', 'Hello, Radhika'],
    ['HI', 'नमस्ते, राधिका'],
    ['AR', 'مرحباً، راديكا'],
    ['DE', 'Hallo, Radhika'],
    ['JA', 'こんにちは、ラディカ'],
    ['ZH-CN', '您好，拉迪卡'],
  ])('%s: %s', (lang, expected) => {
    expect(greet(lang, 'radhika')).toBe(expected);
  });

  test.each([
    ['EN', 'Hello'], ['HI', 'नमस्ते'], ['AR', 'مرحباً'], ['DE', 'Hallo'], ['JA', 'こんにちは'], ['ZH-CN', '您好'],
  ])('%s with no name yet: %s, without the trailing comma', (lang, expected) => {
    for (const none of [undefined, null, '', '   ']) expect(greet(lang, none)).toBe(expected);
  });

  test('exactly one space after a Latin or Arabic comma, none after a full-width one', () => {
    for (const lang of LANGS) {
      const line = greet(lang, 'radhika');
      expect(line).not.toMatch(/\s{2}/);
      expect(line).not.toMatch(/[、，]\s/);
      expect(line).toMatch(lang === 'JA' || lang === 'ZH-CN' ? /[、，]\S/ : /[,،] \S/);
    }
  });
});

describe('names that are not converted', () => {
  test('a name with no known spelling stays in Latin letters, capitalised as before, in every language', () => {
    for (const lang of LANGS) {
      expect(localizedDisplayName('zubin', lang)).toBe('Zubin');
      expect(localizedDisplayName('van der Berg', lang)).toBe('van der Berg');
    }
  });

  test('a name already in Hindi, Arabic, Japanese or Chinese script is shown exactly as typed, in every language', () => {
    for (const name of ['राधिका', 'رادهيكا', 'さくら', 'ラディカ', '王芳', '山田 太郎', 'राधिका singh']) {
      for (const lang of LANGS) expect(localizedDisplayName(name, lang)).toBe(name === 'राधिका singh' ? 'राधिका Singh' : name);
    }
  });

  test('a multi-word name is localized only when every word has a spelling: never half one script, half another', () => {
    expect(localizedDisplayName('radhika singh', 'HI')).toBe('Radhika Singh');
    expect(localizedDisplayName('radhika singh', 'JA')).toBe('Radhika Singh');
  });

  test('an unknown language shows the Latin name', () => {
    expect(localizedDisplayName('radhika', 'FR')).toBe('Radhika');
    expect(localizedDisplayName('radhika', undefined)).toBe('Radhika');
  });

  test('words that are object properties are not names', () => {
    for (const lang of LANGS) {
      expect(localizedDisplayName('constructor', lang)).toBe('Constructor');
      expect(localizedDisplayName('__proto__', lang)).toBe('__proto__');
    }
  });
});

describe('the stored name is never changed', () => {
  test('the profile object and its name are left exactly as they were', () => {
    const profile = Object.freeze({ name: 'radhika' });
    for (const lang of LANGS) greet(lang, profile.name);
    expect(profile.name).toBe('radhika');
  });

  test('the table cannot be modified at run time', () => {
    expect(Object.isFrozen(LOCALIZED_NAMES)).toBe(true);
    expect(Object.isFrozen(LOCALIZED_NAMES.radhika)).toBe(true);
  });
});
