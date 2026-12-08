// How a name typed in Latin letters is WRITTEN in the scripts of the app's other languages, for showing it in the Home greeting only
// (lib/localizedName.js). The name stored in the profile and the database is never changed.
//
// Keys are the name in lower case. Each entry gives its spelling per language code of data/languages.js; English and German use the Latin
// name itself, so they have no entry. A name, or a language, that is not here is shown in Latin letters: names are spelled by convention
// (राधिका, ラディカ, 拉迪卡), not by a letter-for-letter rule, so a missing spelling is better than a wrong one.
// To add a name, add its spellings in all four scripts (ideally checked by a native speaker of each language).
export const LOCALIZED_NAMES = Object.freeze({
  radhika: Object.freeze({ HI: 'राधिका', AR: 'راديكا', JA: 'ラディカ', 'ZH-CN': '拉迪卡' }),
});
