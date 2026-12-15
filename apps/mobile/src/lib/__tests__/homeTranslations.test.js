// Every label on the Home screen comes from the dictionary in all six languages, and the Hindi service names are Hindi words rather than
// English ones written in Devanagari ("एयर एम्बुलेंस", "टेलीकंसल्टेशन").
const I18N = require('../../data/i18n.json');
const { HOME_SERVICES, AIR_OPTIONS } = require('../../data/mock');

const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const SERVICE_KEYS = [...HOME_SERVICES, ...AIR_OPTIONS].flatMap((s) => [s.title, s.sub]);
const HOME_KEYS = [
  ...SERVICE_KEYS, 'greeting', 'greetingSub', 'ourServices', 'home_more', 'home_notifications', 'notif_unread', 'sos_title', 'sos_sub', 'home_sos_a11y',
  'home_request_now', 'home_request_now_label', 'home_active_requests', 'home_track_request', 'lf_title_home',
  ...[1, 2, 3].flatMap((n) => [`home_banner_${n}_title`, `home_banner_${n}_body`, `home_banner_${n}_alt`]),
];

test('all six dictionaries have exactly the same keys', () => {
  const english = Object.keys(I18N.EN).sort();
  for (const lang of LANGS) expect(Object.keys(I18N[lang]).sort()).toEqual(english);
});

test.each(LANGS.filter((l) => l !== 'EN'))('every Home label has its own %s text', (lang) => {
  for (const key of HOME_KEYS) {
    expect(typeof I18N[lang][key]).toBe('string');
    expect(I18N[lang][key].trim()).not.toBe('');
    expect({ key, text: I18N[lang][key] }).not.toEqual({ key, text: I18N.EN[key] });
  }
});

test('Hindi service names are not English words written in Devanagari', () => {
  const ENGLISH_IN_DEVANAGARI = ['एयर', 'ग्राउंड', 'टेलीकंसल्ट', 'हेल्थकेयर', 'हेल्थ केयर', 'मरीन', 'वैल्यू', 'कमर्शियल', 'प्राइवेट', 'हाउस-कॉल', 'बेसिक', 'एडवांस्ड', 'सेफ्टी', 'होम '];
  for (const key of SERVICE_KEYS) {
    for (const word of ENGLISH_IN_DEVANAGARI) expect({ key, has: I18N.HI[key].includes(word) }).toEqual({ key, has: false });
  }
});
