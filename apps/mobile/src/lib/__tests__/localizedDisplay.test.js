/* global describe, test, expect, jest, afterEach, __dirname */
// What the confirmation screen, Home and Tracking show in the person's language, and the colour of the switches. DISPLAY ONLY: stored and sent values stay English.
jest.mock('expo/virtual/env', () => ({ env: process.env }));

const fs = require('fs');
const path = require('path');
const I18N = require('../../data/i18n.json');
const SERVICES = require('../../data/services.json');
const { translate } = require('../translate');
const { AIRLINE_MODE_LABELS, requestService } = require('../../data/mock');
const { serviceDisplayName } = require('../serviceText');
const { countryName, placeText, setCountryLanguage } = require('../countryNames');
const { localCityName } = require('../cityNames');
const { activeCardView, matchesTrackingQuery, trackingCardView } = require('../activeRequests');
const { buildTrackingDetails } = require('../trackingDetailsView');
const { TRACKING_STEPS, stageTitleKey } = require('../requestTracking');
const { toListItem } = require('../requestShape');

const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const OTHERS = LANGS.slice(1);
const tOf = (lang) => (key, values) => translate(I18N, lang, key, values);
const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8').split('\r\n').join('\n');

afterEach(() => setCountryLanguage('EN'));

// Every name a request can be submitted under.
const SENT = [
  ...Object.keys(SERVICES).map((service) => requestService({ service }, SERVICES).title),
  ...Object.keys(AIRLINE_MODE_LABELS).map((airlineMode) => requestService({ service: 'commercialair', airlineMode }, SERVICES).title),
];

describe('the service name on the confirmation screen', () => {
  test('English reads exactly as it is sent', () => {
    for (const name of SENT) expect(serviceDisplayName(name, tOf('EN'))).toBe(name);
  });
  test.each(OTHERS)('%s: every name that can be sent is translated', (lang) => {
    for (const name of SENT) {
      const shown = serviceDisplayName(name, tOf(lang));
      expect(shown).not.toBe(name);
      expect(shown).not.toMatch(/Medical Escort|Wheelchair \(|Stretcher \(|\bsd_|\brd_/);
    }
  });
  test('Hindi, the reported one', () => {
    expect(serviceDisplayName('Medical Escort (Commercial Airlines) — Wheelchair (CAW)', tOf('HI')))
      .toBe(`${I18N.HI.sd_commercialair_title} — ${I18N.HI.rd_travel_wheelchair} (CAW)`);
  });
  test('anything that is not exactly a known name is shown as it is, and nothing is nothing', () => {
    for (const name of ['Something else', 'Medical Escort (Commercial Airlines) — My own words', 'Mortal Remains — Within India — x']) expect(serviceDisplayName(name, tOf('HI'))).toBe(name);
    expect(serviceDisplayName(undefined, tOf('HI'))).toBe('');
  });
  test('the screen shows it through the helper; what is sent is still the English name', () => {
    expect(read('app/request/submitted.js')).toContain('{serviceDisplayName(service, t)}</Text>');
    expect(read('app/request/review.js')).toContain('serviceType: serviceTitle,');
    expect(read('app/request/review.js')).not.toContain('serviceDisplayName');
  });
});

const REQUEST = {
  id: 7, referenceNumber: 'REQ-7', serviceKey: 'ground', serviceType: 'Ground Ambulance', status: 'submitted', patientName: 'Test Person',
  origin: 'India', destination: 'Berlin, Germany', createdAt: '2026-01-02T10:00:00.000Z',
};

describe('places on Home and Tracking', () => {
  test.each(OTHERS)('%s: a country is shown in the language, the city as stored', (lang) => {
    expect(countryName('IN', lang)).toBeTruthy();
    expect(placeText('India', lang)).toBe(countryName('IN', lang));
    expect(placeText('Berlin, Germany', lang)).toBe(`Berlin, ${countryName('DE', lang)}`);
  });
  test('typed text, cities, and the US state of Georgia are left alone; English changes nothing', () => {
    for (const place of ['Nahur West', 'Mumbai', 'near India Gate', 'India Gate, Delhi', 'Atlanta, Georgia', '', 'Destination']) expect(placeText(place, 'HI')).toBe(place);
    expect(placeText('Berlin, Germany', 'EN')).toBe('Berlin, Germany');
  });
  test.each(LANGS)('%s: the Home card, the Tracking card and Tracking Details', (lang) => {
    setCountryLanguage(lang);
    const t = tOf(lang);
    const item = toListItem(REQUEST);
    const india = lang === 'EN' ? 'India' : countryName('IN', lang);
    const berlin = localCityName('Berlin', { countryCode: 'DE', lang }) || 'Berlin'; // a city in the person's language where GeoNames has a name for it (lib/cityNames.js)
    const home = activeCardView(item, t);
    expect(home.route).toEqual({ from: india, to: berlin });
    expect(home.name).toBe(I18N[lang].svc_ground);
    expect(home.stage || home.statusLabel).toBeTruthy();
    expect(home.label).toContain(india);
    expect(trackingCardView(item, t).route).toEqual(home.route);
    const details = buildTrackingDetails(REQUEST, t);
    expect([details.from, details.to]).toEqual([india, berlin]);
    expect(matchesTrackingQuery(item, india, t)).toBe(true);
    expect(matchesTrackingQuery(item, 'India', t)).toBe(true); // the stored name still finds it
  });
  test('the request itself is not changed', () => {
    setCountryLanguage('HI');
    const copy = { ...REQUEST };
    activeCardView(toListItem(copy), tOf('HI'));
    buildTrackingDetails(copy, tOf('HI'));
    expect(copy).toEqual(REQUEST);
  });
});

describe('the labels', () => {
  const KEYS = ['field_location', 'field_destination', 'lbl_from', 'lbl_to', 'lbl_status', 'lbl_service', 'tracking_details_title', 'td_progress', 'tb_col_updated', 'tb_col_pickup', 'tb_col_date',
    'home_active_requests', 'home_track_request', 'tr_track', 'notif_unread', 'rd_travel_wheelchair', 'rd_travel_stretcher', ...TRACKING_STEPS.map((s) => s.title), 'trk_chip_cancelled'];
  test.each(OTHERS)('%s has each of them in its own words', (lang) => {
    for (const key of KEYS) {
      expect([key, !!I18N[lang][key]]).toEqual([key, true]);
      if (!(lang === 'DE' && key === 'lbl_status')) expect([key, I18N[lang][key] === I18N.EN[key]]).toEqual([key, false]); // German says "Status" too
    }
  });
  test('a stored stage key becomes a step title; an unknown one has none and is shown as stored', () => {
    for (const step of TRACKING_STEPS) expect(stageTitleKey(step.key)).toBe(step.title);
    expect(stageTitleKey('cancelled')).toBe('trk_chip_cancelled');
    expect(stageTitleKey('something_new')).toBe('');
    expect(stageTitleKey(undefined)).toBe('');
  });
  test('the older Tracking screen and the Home header use them', () => {
    const tracking = read('app/tracking.js');
    expect(tracking).toContain('titleKey: stageTitleKey(ev.stage)');
    expect(tracking).toContain('row.titleKey ? t(row.titleKey) : row.title');
    expect(read('components/home/HomeHeader.js')).toContain("`${t('home_notifications')}, ${t('notif_unread')}`");
  });
});

describe('the switches are the brand blue', () => {
  const fields = read('components/request/fields.js');
  const line = fields.split('\n').find((l) => l.includes('<Switch '));
  test('on: the brand blue track and a white thumb, in the browser as on the phone', () => {
    expect(line).toContain("trackColor={{ false: '#E1E7F0', true: COLORS.primary }}");
    expect(line).toContain('thumbColor="#FFFFFF"');
    expect(line).toContain('activeThumbColor="#FFFFFF"');
  });
  test('off stays neutral, and Notifications uses this switch', () => {
    expect(line).toContain('ios_backgroundColor="#E1E7F0"');
    expect(read('app/notifications.js')).toContain('<SwitchRow ');
    expect(read('app/notifications.js')).not.toContain('<Switch ');
  });
});
