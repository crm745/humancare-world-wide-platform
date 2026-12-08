// The person's name as the Home greeting shows it in the app's language, and the greeting line itself. Display only: the name in the profile
// and the database is never changed, and nothing here writes it back.
//
//   EN, DE      the Latin name, capitalised when it was typed all in lower case (lib/displayName.js)       Hello, Radhika
//   HI, AR,     the name's spelling in that script from data/localizedNames.js, when every word of the     नमस्ते, राधिका
//   JA, ZH-CN   name has one; otherwise the Latin name as above (never half one script, half another)      こんにちは、ラディカ
// A name already written in another script (राधिका, رادهيكا, さくら, 王芳) is shown exactly as typed: it is never converted again.
import { LOCALIZED_NAMES } from '../data/localizedNames';
import { displayName } from './displayName';

// The words of a localized multi-word name are joined the way each script writes a foreign name: a space in Hindi and Arabic, the katakana
// middle dot in Japanese, the interpunct in Chinese.
const WORD_SEPARATOR = { HI: ' ', AR: ' ', JA: '・', 'ZH-CN': '·' };

// Letters of any script other than Latin: such a name is already in the person's own script.
const NON_LATIN_LETTER = /(?!\p{Script=Latin})\p{L}/u;

const own = (object, key) => (Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined);

export function localizedDisplayName(name, lang) {
  const latin = displayName(name);
  if (!latin) return '';
  const separator = own(WORD_SEPARATOR, lang);
  if (separator === undefined || NON_LATIN_LETTER.test(latin)) return latin;
  const words = latin.split(/\s+/).map((word) => {
    const entry = own(LOCALIZED_NAMES, word.normalize('NFC').toLowerCase());
    return entry ? own(entry, lang) : undefined;
  });
  return words.every((word) => typeof word === 'string' && word !== '') ? words.join(separator) : latin;
}

// "Hello, Radhika" from the dictionary's greeting ("Hello,", "नमस्ते,", "مرحباً،", "こんにちは、", "您好，") and the name. A full-width comma
// (Japanese, Chinese) carries its own spacing, so no space follows it. With no name the greeting loses its trailing comma: "Hello".
export function greetingLine(greeting, name, lang) {
  const shown = localizedDisplayName(name, lang);
  if (!shown) return greeting.replace(/[,،、，]\s*$/, '');
  return `${greeting}${/[、，]$/.test(greeting) ? '' : ' '}${shown}`;
}
