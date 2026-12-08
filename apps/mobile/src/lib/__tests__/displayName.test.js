import { displayName } from '../displayName';

describe('displayName (the name in a greeting)', () => {
  test('a name typed in lower case gets a capital first letter', () => {
    expect(displayName('radhika')).toBe('Radhika');
    expect(displayName('  radhika  ')).toBe('Radhika');
  });

  test('every word of an all-lower-case name, and each part of a hyphenated word', () => {
    expect(displayName('radhika singh')).toBe('Radhika Singh');
    expect(displayName('mary-jane watson')).toBe('Mary-Jane Watson');
    expect(displayName("d'souza")).toBe("D'souza");
  });

  test('a name with any capital letter is shown exactly as typed', () => {
    for (const name of ['Radhika', 'van der Berg', 'McDonald', 'DeSouza', 'iPhone User', 'RADHIKA']) expect(displayName(name)).toBe(name);
  });

  test('accented Latin letters are capitalised too', () => {
    expect(displayName('émile')).toBe('Émile');
    expect(displayName('çağla')).toBe('Çağla');
  });

  test('the device language never changes the result (no Turkish dotted İ)', () => {
    expect(displayName('ilker')).toBe('Ilker');
  });

  test('Hindi, Arabic, Japanese and Chinese names are left alone', () => {
    for (const name of ['राधिका', 'राधिका सिंह', 'رادهيكا', 'さくら', '王芳', '山田 太郎']) expect(displayName(name)).toBe(name);
  });

  test('a name mixing scripts only changes its Latin words', () => {
    expect(displayName('राधिका singh')).toBe('राधिका Singh');
  });

  test('no name gives empty text, never a crash', () => {
    for (const name of [undefined, null, '', '   ', 42]) expect(displayName(name)).toBe('');
  });
});
