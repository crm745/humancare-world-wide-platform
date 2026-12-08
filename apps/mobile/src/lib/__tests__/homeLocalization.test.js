/* global describe, test, expect, jest, afterEach */
// Everything the Active Request card of Home shows, for every service and language, and the country/location rows of Request Details. A person's name and a city stay as stored.
jest.mock('expo/virtual/env', () => ({ env: process.env }));

const I18N = require('../../data/i18n.json');
const SERVICES = require('../../data/services.json');
const { translate } = require('../translate');
const { activeCardView } = require('../activeRequests');
const { toListItem } = require('../requestShape');
const { countryName, setCountryLanguage } = require('../countryNames');
const { countryLabel, detailsView } = require('../requestDetailsView');

const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const OTHERS = LANGS.slice(1);
const tOf = (lang) => (key, values) => translate(I18N, lang, key, values);
const KEYS = ['air', 'ground', 'hospital', 'commercialair_stretcher', 'commercialair_wheelchair', 'privatecharter', 'mortal', 'homecare', 'tele', 'marine', 'medvalue', 'corporate'];
const request = (serviceKey) => ({
  id: 3, referenceNumber: 'REQ-3', serviceKey, serviceType: (SERVICES[serviceKey.split('_')[0]] || SERVICES.air).title, status: 'submitted', patientName: 'Asha Test',
  origin: 'Mumbai, Maharashtra, India', destination: 'Germany', country: 'India', createdAt: '2026-01-02T10:00:00.000Z',
});

afterEach(() => setCountryLanguage('EN'));

describe('the Home card in every language', () => {
  test.each(OTHERS)('%s: no English service name, status or stage for any service', (lang) => {
    setCountryLanguage(lang);
    for (const key of KEYS) {
      const v = activeCardView(toListItem(request(key)), tOf(lang));
      const words = [v.name, v.variant, v.statusLabel, v.stage].filter(Boolean).join(' | ');
      const english = activeCardView(toListItem(request(key)), tOf('EN'));
      expect([key, v.name === english.name]).toEqual([key, false]);
      expect([key, v.statusLabel === english.statusLabel]).toEqual([key, false]);
      expect(words).not.toMatch(/Ambulance|Transportation|Escort|Healthcare|Submitted|Request received/);
    }
  });
  test('changing the language changes the next drawing: nothing is remembered from the one before', () => {
    const item = toListItem({ ...request('ground'), origin: 'India' });
    for (const lang of [...LANGS, 'HI', 'EN']) {
      setCountryLanguage(lang);
      const v = activeCardView(item, tOf(lang));
      expect(v.name).toBe(I18N[lang].svc_ground);
      expect(v.route).toEqual({ from: lang === 'EN' ? 'India' : countryName('IN', lang), to: lang === 'EN' ? 'Germany' : countryName('DE', lang) });
    }
  });
  test('a city stays as stored', () => {
    setCountryLanguage('HI');
    expect(activeCardView(toListItem(request('ground')), tOf('HI')).route.from).toBe('Mumbai');
  });
});

describe('Request Details', () => {
  test.each(OTHERS)('%s: the country and a country in From / To are in the language; city, region and patient name are not touched', (lang) => {
    setCountryLanguage(lang);
    expect(countryLabel('India')).toBe(countryName('IN', lang));
    const data = request('ground');
    const view = detailsView(data, tOf(lang));
    expect(view.trip.from).toBe(`Mumbai, Maharashtra, ${countryName('IN', lang)}`);
    expect(view.trip.to).toBe(countryName('DE', lang));
    expect(JSON.stringify(view)).toContain('Asha Test');
    expect(data).toEqual(request('ground')); // the request itself is not changed
  });
  test('English, an unknown text and an ISO code read as before', () => {
    expect(countryLabel('India')).toBe('India');
    setCountryLanguage('DE');
    expect(countryLabel('Somewhere else')).toBe('Somewhere else');
    expect(countryLabel('DE')).toBe(countryName('DE', 'DE'));
  });
});
