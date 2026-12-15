// How Home lays out its service tiles. Pure (no React, no native modules), so it can be unit-tested.
//
// ALWAYS three columns, whatever the screen width: the eight services and the "More" tile make three full rows of three.
// The padding (Home's own 18), the gap between columns (6) and between rows (18) are the same everywhere. A name wraps
// onto as many lines as it needs (never cut off); every name reserves two lines, so the rows line up.
//
// The name is 12/16 wherever the longest single word of the CURRENT language fits the tile at 12 (so a word is never
// broken in the middle); on a narrower screen it steps down to the largest of 11.5, 11, 10.5 and 10 at which it fits.
export const COLUMNS = 3;
export const HOME_SIDE_PADDING = 18; // Home's own horizontal padding (header, banner, cards)
export const HOME_MAX_WIDTH = 720; // Home's content column
export const COLUMN_GAP = 6;
export const ROW_GAP = 18;
export const LABEL_SIZES = [12, 11.5, 11, 10.5, 10];
// The width, in ems, of the longest single word among the service names (and "More") in each language, in Inter
// SemiBold (the names' font; Hindi and Arabic fall back to the system font, so they carry extra room). Japanese and
// Chinese wrap between any two characters, so one character is their longest "word". Measured in Chrome:
// "Teleconsultation" 8.04, "Medizintourismus" 8.68, "टेली-परामर्श" 4.84, "للشركات" 2.77.
export const LONGEST_WORD_EM = Object.freeze({ EN: 8.1, DE: 8.75, HI: 6, AR: 3.5, JA: 1.1, 'ZH-CN': 1.1 });
const WIDEST_WORD_EM = Math.max(...Object.values(LONGEST_WORD_EM)); // a language this table does not know
export const WORD_MARGIN = 1.5;

export const longestWordEm = (lang) => LONGEST_WORD_EM[lang] || WIDEST_WORD_EM;
export const lineHeightFor = (size) => Math.round((size * 4) / 3); // 12/16

// The grid for a screen of this width, in this language.
//   pad       the space left and right of the tiles (Home's own 18)
//   gap       the space between two columns; rowGap between two rows
//   bleed     how far the grid reaches into Home's own padding (18 - pad), as a negative margin
//   cell      the width of one tile
//   labelSize, lineHeight   the name's text
export function gridFor(screenWidth, lang) {
  const width = Number.isFinite(screenWidth) && screenWidth > 0 ? screenWidth : 390;
  const content = Math.min(width, HOME_MAX_WIDTH);
  const pad = HOME_SIDE_PADDING;
  const gap = COLUMN_GAP;
  const cell = (content - 2 * pad - gap * (COLUMNS - 1)) / COLUMNS;
  const em = longestWordEm(lang);
  const labelSize = LABEL_SIZES.find((size) => em * size + WORD_MARGIN <= cell) || LABEL_SIZES[LABEL_SIZES.length - 1];
  return { columns: COLUMNS, pad, gap, rowGap: ROW_GAP, bleed: HOME_SIDE_PADDING - pad, cell, labelSize, lineHeight: lineHeightFor(labelSize) };
}
