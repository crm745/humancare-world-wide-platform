// The app's type scale: ONE place that says how big and how heavy each KIND of text is, so equivalent text looks the same on every
// screen (two section headings on Home, every top bar, every button). Use a token for any new text instead of a hand-written size.
// CommonJS on purpose, like ./colors.js. Colours stay with the text (they carry meaning: navy titles, grey supporting text...);
// these tokens are size, line height, weight and letter spacing only.
//
// Inter is the only family; the app loads these weights (app/_layout.js): 400 Regular, 500 Medium, 600 SemiBold, 700 Bold, 800 ExtraBold.
// Line heights are set for every token, roomy enough for Devanagari, Arabic, Japanese and Chinese, and text always wraps (no fixed height),
// so the phone's larger text setting grows the text instead of cutting it.
const FAMILY = Object.freeze({ 400: 'Inter_400Regular', 500: 'Inter_500Medium', 600: 'Inter_600SemiBold', 700: 'Inter_700Bold', 800: 'Inter_800ExtraBold' });

const token = (weight, fontSize, lineHeight, extra) => Object.freeze({ fontFamily: FAMILY[weight], fontSize, lineHeight, ...(extra || {}) });

const TYPE = Object.freeze({
  display: token(800, 24, 30), // the one big title of a result page (Request Submitted)
  title: token(800, 22, 28), // a page's own title inside the content (Home's greeting, a state page, a sheet's big title)
  headerTitle: token(800, 18, 24), // the title in the top bar of every screen
  sectionTitle: token(800, 17, 22), // a section heading inside a screen (Recent Active Request, Our Services, a form's group of fields)
  cardTitle: token(800, 15.5, 21), // the title of a card (every request card: Home, My Requests, Tracking; the saved-draft card)
  groupTitle: token(800, 14.5, 20), // a heading inside a card (Invoices, Quotation, Document history, a Personal details group)
  itemTitle: token(700, 14, 19), // the title of one item in a list or card (a document, an invoice, a notification, a question)
  rowTitle: token(600, 15, 21), // the label of a tappable menu row (Profile's rows, All Services)
  bannerTitle: token(800, 16, 21), // the title on a coloured banner (Home's carousel, the corporate "new case" banner)
  lead: token(400, 16, 24), // the introduction under a sign-in screen's big title
  body: token(400, 15, 22), // running text
  bodySmall: token(400, 13.5, 19), // supporting text under a title
  hint: token(400, 12.5, 18), // a status, help or error line under an item (an invoice's state, a document's reason)
  meta: token(400, 13, 18), // the short line under a card title: the request number, the service variant, the step
  value: token(700, 15, 21), // a filled-in value (Request Details' fields)
  label: token(600, 12.5, 16), // the name of a shown value
  inputLabel: token(700, 12.5, 17), // the label above a form field
  inputLabelLarge: token(700, 14, 19), // the label above a large field (sign-in, account and profile screens)
  input: token(400, 15, 20), // the text typed in a field (and a picker's chosen value)
  inputLarge: token(400, 16.5, 22), // the text typed in a large field
  overline: token(800, 12, 16, { letterSpacing: 0.96, textTransform: 'uppercase' }), // the small capital label above a group (PATIENT, PROGRESS)
  caption: token(400, 12, 16), // the smallest supporting text (times, counters, footers)
  badge: token(800, 12, 16), // the text of a status pill (Submitted, In progress, Completed...)
  button: token(700, 15, 20), // every button's text
  buttonLarge: token(700, 16, 22), // the text of a large button
  navLabel: token(600, 12, 16), // the bottom tabs
  navLabelActive: token(800, 12, 16), // the selected tab
});

module.exports = { TYPE, FAMILY };
