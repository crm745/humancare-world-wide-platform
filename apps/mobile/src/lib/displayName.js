// How a person's name is shown in a greeting ("नमस्ते, Radhika", not "नमस्ते, radhika").
//
// Only a name typed ALL in lower case is changed: each word (and each part of a hyphenated word) gets a capital first letter when that letter
// is a Latin one: "radhika" -> "Radhika", "mary-jane d'souza" -> "Mary-Jane D'souza". A name with any capital letter is shown exactly as
// typed, because the person chose that casing ("van der Berg", "McDonald", "DeSouza"). Letters of scripts with no upper case (Devanagari,
// Arabic, Japanese, Chinese) are never touched, and the case change ignores the device's language (no Turkish dotted İ).
const LATIN_LOWER_START = /(^|[\s-])(\p{Script=Latin})/gu;
const HAS_UPPER = /\p{Lu}/u;

export function displayName(name) {
  if (typeof name !== 'string') return '';
  const trimmed = name.trim();
  if (!trimmed || HAS_UPPER.test(trimmed)) return trimmed;
  return trimmed.replace(LATIN_LOWER_START, (_match, before, letter) => before + letter.toUpperCase());
}
