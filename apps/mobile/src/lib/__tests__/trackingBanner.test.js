/* global describe, test, expect, beforeEach, afterEach, jest, __dirname */
// The Tracking Details banner: its texts, its per-service config (with the icon fallback), the relative time (with a fake clock, and the
// one-minute refresh), the status colours and the spoken label. Made-up requests only.
const fs = require('fs');
const path = require('path');
const i18n = require('../../data/i18n.json');
const { translate } = require('../translate');
const B = require('../trackingBanner');
const { BANNER_SERVICES, BANNER_FALLBACK, bannerConfigFor } = require('../trackingBannerConfig');
const IM = require('../trackingBannerImages');
const { buildTrackingDetails } = require('../trackingDetailsView');

const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const t = (key, values) => translate(i18n, 'EN', key, values);
const read = (relative) => fs.readFileSync(path.join(__dirname, relative), 'utf8');

const ev = (stage, occurredAt) => ({ id: 1, caseId: 3, stage, note: 'a staff note', occurredAt });
const request = (extra) => ({
  id: 7, referenceNumber: 'REQ-1067', serviceType: 'Private Charter Air Ambulance Service', serviceKey: 'privatecharter', status: 'in_progress', reviewStatus: null,
  createdAt: '2026-11-13T12:07:00', origin: 'Mumbai, Maharashtra, India', destination: 'Delhi, Delhi, India', originCityName: 'Mumbai', destinationCityName: 'Delhi',
  case: { id: 3, status: 'in_progress', stageEvents: [ev('submitted', '2026-11-13T12:07:00'), ev('in_progress', '2026-11-15T01:15:00')], documents: [] }, ...extra,
});
const ground = (extra) => request({ serviceType: 'Ground Ambulance', serviceKey: 'ground', origin: 'Pune, Maharashtra, India', destination: 'Mumbai, Maharashtra, India', originCityName: null, destinationCityName: null, ...extra });
const home = (extra) => request({ serviceType: 'Home Healthcare Services', serviceKey: 'homecare', origin: 'Andheri West, Mumbai', destination: '', originCityName: null, destinationCityName: null, case: null, ...extra });

describe('the title and the subtitle', () => {
  test('with a route: "Mumbai → Delhi", and no second line: the service is named once, in the chip', () => {
    const d = buildTrackingDetails(request(), t);
    expect(B.bannerTexts(d)).toEqual({ title: 'Mumbai → Delhi', subtitle: '', showChipLabel: true });
    expect(d.chipLabel).toBe('Private Charter');
  });
  test('right to left: the arrow points the other way', () => {
    const d = buildTrackingDetails(request(), t);
    expect(B.bannerTexts(d, true).title).toBe('Mumbai ← Delhi');
  });
  test('without a route: the service name is the title (once; the chip keeps only its icon), and the area is below it', () => {
    const d = buildTrackingDetails(home(), t);
    expect(d.hasRoute).toBe(false);
    expect(B.bannerTexts(d)).toEqual({ title: 'Home Healthcare', subtitle: 'Andheri West, Mumbai', showChipLabel: false });
  });
  test('without a route and without an area: the service name alone, never a second name for it below', () => {
    const d = buildTrackingDetails(home({ origin: '' }), t);
    expect(B.bannerTexts(d)).toEqual({ title: 'Home Healthcare', subtitle: '', showChipLabel: false });
  });
  test('one city only is not a route: the service titles the banner and the city is the area', () => {
    const d = buildTrackingDetails(ground({ destination: '' }), t);
    expect(d.hasRoute).toBe(false);
    expect(B.bannerTexts(d).title).toBe('Ground Ambulance');
    expect(B.bannerTexts(d).subtitle).toBe('Pune, Maharashtra, India');
  });
  test('a service the config does not know: its full name is the title', () => {
    expect(B.bannerTexts({ hasRoute: false, from: '', to: '', shortName: '', serviceName: 'Some Service', area: '' })).toEqual({ title: 'Some Service', subtitle: '', showChipLabel: false });
  });
  test('a subtitle that only repeats the chip is left out (Ground Ambulance under a Ground Ambulance chip), with a route or without', () => {
    const d = buildTrackingDetails(ground(), t);
    expect(d.chipLabel).toBe('Ground Ambulance');
    expect(d.serviceName).toBe('Ground Ambulance');
    expect(B.bannerTexts(d)).toEqual({ title: 'Pune → Mumbai', subtitle: '', showChipLabel: true });
    expect(B.bannerTexts({ ...d, chipLabel: 'GROUND AMBULANCE ' }).subtitle).toBe('');
    // no route: the title is already the service, so the same name is not repeated below it either
    expect(B.bannerTexts({ hasRoute: false, from: '', to: '', shortName: 'Ground Ambulance', serviceName: 'Ground Ambulance', area: '', chipLabel: 'Ground Ambulance' }).subtitle).toBe('');
    // Private Charter's second line used to be its full name under an "Air Ambulance" chip: now there is none. An area under a service title is kept.
    expect(B.bannerTexts(buildTrackingDetails(request(), t)).subtitle).toBe('');
    expect(B.bannerTexts(buildTrackingDetails(home(), t)).subtitle).toBe('Andheri West, Mumbai');
  });
  test('very long city names are passed whole (the screen cuts them with an ellipsis after two lines)', () => {
    const long = 'Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch';
    const d = buildTrackingDetails(request({ originCityName: long, destinationCityName: long }), t);
    expect(B.bannerTexts(d).title).toBe(`${long} → ${long}`);
  });
});

describe('the per-service config: chip label, chip icon', () => {
  const iconSource = read('../../components/home/ServiceIcon.js');
  const tileKeys = [...iconSource.matchAll(/^ {2}(\w+): \[COLORS|^ {2}(\w+): \['#/gm)].map((m) => m[1] || m[2]);
  test('every service that has an icon (the Home "Our Services" tiles) has an entry that uses that same icon', () => {
    expect(tileKeys.length).toBeGreaterThanOrEqual(10);
    for (const key of tileKeys) expect(BANNER_SERVICES[key]).toMatchObject({ icon: key });
    expect(Object.keys(BANNER_SERVICES).sort()).toEqual([...tileKeys].sort());
  });
  test('the approved chip labels', () => {
    const chip = (key) => t(bannerConfigFor(key).chipKey);
    expect(chip('privatecharter')).toBe('Air Ambulance');
    expect(chip('commercialair')).toBe('Medical Escort');
    expect(chip('ground')).toBe('Ground Ambulance');
    expect(chip('homecare')).toBe('Home Care');
    expect(chip('hospital')).toBe('Hospital');
    expect(chip('tele')).toBe('Teleconsult');
    expect(chip('mortal')).toBe('Repatriation');
    expect(chip('marine')).toBe('Marine');
    expect(chip('medvalue')).toBe('Medical Travel');
    expect(chip('corporate')).toBe('Corporate');
  });
  test('the config names no photo, circle or icon stand-in: just the chip', () => {
    for (const cfg of [...Object.values(BANNER_SERVICES), BANNER_FALLBACK]) expect(Object.keys(cfg).sort()).toEqual(['chipKey', 'icon', 'shortKey']);
  });
  test('the view carries the config for the request\'s own service', () => {
    const d = buildTrackingDetails(request(), t);
    expect(d).toMatchObject({ chipLabel: 'Private Charter', chipIcon: 'privatecharter', bannerImage: IM.BANNER_IMAGES.privatecharter, shortName: 'Private Charter' });
    const g = buildTrackingDetails(ground(), t);
    expect(g).toMatchObject({ chipLabel: 'Ground Ambulance', chipIcon: 'ground', bannerImage: IM.BANNER_IMAGES.ground, shortName: 'Ground Ambulance' });
    // an older record with only a title still finds its service (the app's own resolver), and so its chip
    const byTitle = buildTrackingDetails(ground({ serviceKey: '', serviceType: 'Ground Ambulance' }), t);
    expect(byTitle.chipIcon).toBe('ground');
  });
});

describe('the time of the last update', () => {
  // A fixed "now": 21 Nov 2026, 12:00 in the phone's own time zone.
  const NOW = new Date(2026, 10, 21, 12, 0, 0).getTime();
  const ago = (ms) => new Date(NOW - ms).toISOString();
  const text = (value) => B.relativeText(B.relativeParts(value, NOW), t);
  const S = 1000;
  const MIN = 60 * S;
  const HOUR = 60 * MIN;

  test('under a minute: "Just now" (a clock slightly ahead counts as just now too)', () => {
    expect(text(ago(0))).toBe('Just now');
    expect(text(ago(59 * S))).toBe('Just now');
    expect(text(ago(-30 * S))).toBe('Just now');
  });
  test('under an hour: "N min ago"', () => {
    expect(text(ago(60 * S))).toBe('1 min ago');
    expect(text(ago(2 * MIN + 10 * S))).toBe('2 min ago');
    expect(text(ago(59 * MIN + 59 * S))).toBe('59 min ago');
  });
  test('under a day: "N hr ago"', () => {
    expect(text(ago(HOUR))).toBe('1 hr ago');
    expect(text(ago(5 * HOUR + 40 * MIN))).toBe('5 hr ago');
    expect(text(ago(23 * HOUR + 59 * MIN))).toBe('23 hr ago');
  });
  test('the day before: "Yesterday"', () => {
    expect(text(new Date(2026, 10, 20, 8, 0).toISOString())).toBe('Yesterday');
    expect(text(new Date(2026, 10, 20, 0, 5).toISOString())).toBe('Yesterday');
  });
  test('older: "19 Nov", and with the year when it is another year', () => {
    expect(text(new Date(2026, 10, 19, 12, 53).toISOString())).toBe('19 Nov');
    expect(text(new Date(2026, 9, 5, 9, 0).toISOString())).toBe('05 Oct');
    expect(text(new Date(2025, 10, 19, 12, 53).toISOString())).toBe('19 Nov 2025');
  });
  test('nothing for a missing or invalid time', () => {
    for (const bad of [null, undefined, '', 'nonsense']) expect(B.relativeParts(bad, NOW)).toBeNull();
    expect(text(null)).toBe('');
  });
  test('the minute boundary moves the text: 59 s is "Just now", 60 s is "1 min ago"', () => {
    const at = ago(59 * S);
    expect(B.relativeText(B.relativeParts(at, NOW), t)).toBe('Just now');
    expect(B.relativeText(B.relativeParts(at, NOW + 1000), t)).toBe('1 min ago');
  });
  test('read aloud it is written out, with the right plural', () => {
    const say = (ms) => B.relativeSpoken(B.relativeParts(ago(ms), NOW), t);
    expect(say(10 * S)).toBe('just now');
    expect(say(MIN)).toBe('1 minute ago');
    expect(say(2 * MIN)).toBe('2 minutes ago');
    expect(say(HOUR)).toBe('1 hour ago');
    expect(say(3 * HOUR)).toBe('3 hours ago');
    expect(B.relativeSpoken(B.relativeParts(new Date(2026, 10, 20, 8, 0).toISOString(), NOW), t)).toBe('yesterday');
    expect(B.relativeSpoken(B.relativeParts(new Date(2026, 10, 19, 12, 53).toISOString(), NOW), t)).toBe('on 19 Nov');
    expect(B.relativeSpoken(null, t)).toBe('');
  });
  test('every language words every form', () => {
    for (const lang of LANGS) {
      const tl = (key, values) => translate(i18n, lang, key, values);
      for (const parts of [{ kind: 'now' }, { kind: 'min', n: 5 }, { kind: 'hr', n: 3 }, { kind: 'yesterday' }]) {
        expect(B.relativeText(parts, tl)).not.toMatch(/tb_|\{\{/);
        expect(B.relativeSpoken(parts, tl)).not.toMatch(/tb_|\{\{/);
        expect(B.relativeText(parts, tl)).not.toBe('');
      }
      expect(B.relativeText({ kind: 'min', n: 5 }, tl)).toContain('5');
    }
  });
});

describe('the one-minute refresh (a fake clock)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('it ticks once a minute, and not before', () => {
    const onTick = jest.fn();
    const stop = B.startMinuteTicker(onTick);
    jest.advanceTimersByTime(59 * 1000);
    expect(onTick).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1000);
    expect(onTick).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(3 * 60 * 1000);
    expect(onTick).toHaveBeenCalledTimes(4);
    stop();
  });
  test('stopping it (the screen closes) ends the ticking', () => {
    const onTick = jest.fn();
    const stop = B.startMinuteTicker(onTick);
    stop();
    jest.advanceTimersByTime(10 * 60 * 1000);
    expect(onTick).not.toHaveBeenCalled();
  });
  test('the text follows the clock: "Just now" becomes "1 min ago", then "2 min ago", minute by minute', () => {
    jest.setSystemTime(new Date(2026, 10, 21, 12, 0, 0));
    const at = new Date(2026, 10, 21, 11, 59, 30).toISOString(); // 30 s before the start
    const shown = [];
    const show = () => shown.push(B.relativeText(B.relativeParts(at, Date.now()), t));
    show();
    const stop = B.startMinuteTicker(show);
    jest.advanceTimersByTime(60 * 1000);
    jest.advanceTimersByTime(60 * 1000);
    stop();
    expect(shown).toEqual(['Just now', '1 min ago', '2 min ago']);
  });
  test('the screen starts it on mount and stops it on unmount', () => {
    const banner = read('../../components/tracking/TrackingBanner.js');
    expect(banner).toContain('useEffect(() => startMinuteTicker(() => setNow(Date.now())), []);'); // the effect returns the stopper
  });
});

describe('the drawn picture of every service', () => {
  const TABLE = {
    privatecharter: ['banner-private-charter', 168, 63],
    commercialair: ['banner-medical-escort', 170, 54],
    ground: ['banner-ground-ambulance', 146, 74],
    hospital: ['banner-hospital', 124, 98],
    homecare: ['banner-home-healthcare', 132, 98],
    tele: ['banner-teleconsultation', 104, 106],
    mortal: ['banner-repatriation', 100, 106],
    marine: ['banner-marine', 156, 72],
    medvalue: ['banner-medical-travel', 104, 102],
    corporate: ['banner-corporate', 100, 104],
  };
  test('every service in the table gets its image and the drawing\'s own size (nothing else: the banner fits it in its box)', () => {
    expect(Object.keys(IM.BANNER_IMAGES).sort()).toEqual(Object.keys(TABLE).sort());
    for (const [key, [image, width, height]] of Object.entries(TABLE)) expect(IM.bannerImageFor(key)).toEqual({ image, width, height });
  });
  test('every service that has a chip has a picture, and the other way round', () => {
    expect(Object.keys(BANNER_SERVICES).sort()).toEqual(Object.keys(IM.BANNER_IMAGES).sort());
  });
  test('the request gets its own service\'s picture (the view carries it)', () => {
    expect(buildTrackingDetails(request(), t).bannerImage.image).toBe('banner-private-charter');
    expect(buildTrackingDetails(ground(), t).bannerImage.image).toBe('banner-ground-ambulance');
    expect(buildTrackingDetails(home(), t).bannerImage.image).toBe('banner-home-healthcare');
    expect(buildTrackingDetails(request({ serviceKey: 'commercialair_stretcher', serviceType: 'Commercial Airlines — Stretcher (CAS)' }), t).bannerImage.image).toBe('banner-medical-escort');
  });
  test('the generic "air" service has the Private Charter\'s picture; an unknown service gets none', () => {
    expect(IM.bannerImageFor('air')).toBe(IM.BANNER_IMAGES.privatecharter);
    for (const key of ['nonsense', '', undefined, null, 'constructor', 'toString', 42, {}]) expect(IM.bannerImageFor(key)).toBeNull();
  });
  test('every picture file is bundled with the app, is the file\'s own shape, and is required by the banner', () => {
    const banner = read('../../components/tracking/TrackingBanner.js');
    for (const [, [image, width, height]] of Object.entries(TABLE)) {
      const file = path.join(__dirname, '../../../assets/images/banner', image + '.png');
      expect(fs.existsSync(file)).toBe(true);
      const bytes = fs.readFileSync(file);
      expect(bytes.readUInt32BE(16) / bytes.readUInt32BE(20)).toBeCloseTo(width / height, 1);
      expect(banner).toContain(`'${image}': require('../../../assets/images/banner/${image}.png')`);
    }
  });
  test('the old placement helpers are gone', () => {
    for (const name of ['placeImage', 'textWidths', 'scaleFor', 'SHORT_TITLE', 'TEXT_GAP', 'DESIGN_WIDTH']) expect(IM[name]).toBeUndefined();
  });
});

describe('the blue part', () => {
  test('a 135-degree gradient #4450B8 -> #303A8F at 48% -> #222A6E, and a soft radial corner glow (white 18% to nothing)', () => {
    expect([...B.GRADIENT.colors]).toEqual(['#4450B8', '#303A8F', '#222A6E']);
    expect([...B.GRADIENT.locations]).toEqual([0, 0.48, 1]);
    expect(B.GRADIENT.start).toEqual({ x: 0, y: 0 });
    expect(B.GRADIENT.end).toEqual({ x: 1, y: 1 });
    expect(B.GLOW.opacity).toBe(0.18);
  });
  test('no photo, fade, shade or status-colour helper is left in the banner code', () => {
    for (const name of ['FADE', 'SHADE', 'PHOTO_WIDTH', 'BLUE', 'TEXT_MAX', 'textMaxWidth', 'statusColorOf', 'STATUS_COLOR']) expect(B[name]).toBeUndefined();
  });
});

// ---- the ticket ------------------------------------------------------------------------------------------------------------------------
// A fixed clock: 8 Dec 2026, 12:00 UTC. The service date is a date with no time (midnight UTC). Made-up requests only.
const NOW = Date.UTC(2026, 11, 8, 12, 0);
const ago = (min) => new Date(NOW - min * 60 * 1000).toISOString();
const PICKUP = '2026-12-10T00:00:00.000Z';
const view = (req, { lang = 'EN', rtl = false } = {}) => {
  const tl = (key, values) => translate(i18n, lang, key, values);
  return B.ticketView(buildTrackingDetails(req, tl), { t: tl, rtl, nowMs: NOW, locale: 'en-GB' });
};
const ROUTE_SERVICES = {
  privatecharter: 'Private Charter Air Ambulance Service',
  commercialair: 'Commercial Airlines',
  ground: 'Ground Ambulance',
  marine: 'Marine Ambulance',
  mortal: 'Mortal Remains Repatriation',
  medvalue: 'Medical Value Travel',
};
const PLACE_SERVICES = { homecare: 'Home Healthcare Services', tele: 'Teleconsultation', hospital: 'Hospital', corporate: 'Corporate Medical Solutions' };
const TRANSPORT = ['privatecharter', 'commercialair', 'ground'];

describe('the ticket: it is built for every service', () => {
  test('every service with a chip gives a full ticket: a chip, the facts and one spoken label, in all six languages', () => {
    for (const lang of LANGS) {
      for (const key of Object.keys(BANNER_SERVICES)) {
        const v = view(request({ serviceKey: key, serviceType: key, preferredDate: PICKUP, updatedAt: ago(38), case: null, status: 'submitted' }), { lang });
        expect(v.facts.length).toBe(3);
        for (const f of v.facts) {
          expect(f.label.trim()).not.toBe('');
          expect(f.value.trim()).not.toBe('');
          expect(f.label).not.toMatch(/undefined|\{\{/);
        }
        expect(v.label).not.toMatch(/undefined|\{\{|null/);
        expect(v.label).toContain('REQ-1067');
      }
    }
  });
  test('an unknown service still gives a ticket (the fallback chip), never a crash', () => {
    const v = view(request({ serviceKey: 'nonsense', serviceType: 'Something New' }));
    expect(v.facts.length).toBeGreaterThanOrEqual(2);
    expect(typeof v.label).toBe('string');
  });
});

describe('the ticket: route and no route', () => {
  test('with a route: FROM and TO cities, no title row', () => {
    for (const [key, serviceType] of Object.entries(ROUTE_SERVICES)) {
      const v = view(request({ serviceKey: key, serviceType }));
      expect({ key, route: v.route, from: v.from, to: v.to, subtitle: v.subtitle }).toEqual({ key, route: true, from: 'Mumbai', to: 'Delhi', subtitle: '' });
      expect(v.showChipLabel).toBe(true);
    }
  });
  test('without a route: the service is the title, the area below it, and the chip keeps only its icon', () => {
    const v = view(home());
    expect(v.route).toBe(false);
    expect(v.from).toBe('');
    expect(v.to).toBe('');
    expect(v.title).toBe('Home Healthcare');
    expect(v.subtitle).toBe('Andheri West, Mumbai');
    expect(v.showChipLabel).toBe(false);
  });
  test('a route with one end missing falls back to the title layout', () => {
    const v = view(request({ destination: '', destinationCityName: null }));
    expect(v.route).toBe(false);
    expect(v.title.trim()).not.toBe('');
  });
});

describe('the ticket: STATUS / UPDATED / PICKUP or DATE', () => {
  test('a patient transport says PICKUP; the date is "10 Dec" (date only, no time)', () => {
    for (const key of TRANSPORT) {
      const v = view(request({ serviceKey: key, serviceType: ROUTE_SERVICES[key], preferredDate: PICKUP, updatedAt: ago(38), case: null, status: 'submitted' }));
      expect(v.facts.map((f) => f.key)).toEqual(['status', 'updated', 'pickup']);
      expect(v.facts.map((f) => f.label)).toEqual(['Status', 'Updated', 'Pickup']);
      expect(v.facts[0].value).toBe('Submitted');
      expect(v.facts[2].value).toBe('10 Dec');
    }
  });
  test('any other service says DATE', () => {
    for (const [key, serviceType] of Object.entries({ ...PLACE_SERVICES, marine: ROUTE_SERVICES.marine, mortal: ROUTE_SERVICES.mortal })) {
      const v = view(request({ serviceKey: key, serviceType, preferredDate: PICKUP }));
      expect({ key, last: v.facts[2].key, label: v.facts[2].label }).toEqual({ key, last: 'date', label: 'Date' });
    }
  });
  test('with no date, or a broken one, there are two columns', () => {
    for (const preferredDate of [undefined, null, '', 'not a date']) {
      const v = view(ground({ preferredDate }));
      expect(v.facts.map((f) => f.key)).toEqual(['status', 'updated']);
      expect(v.label).not.toMatch(/, pickup |, date /);
    }
  });
  test('the date is the day that was picked in every time zone (read in UTC), with the year when it is not this year', () => {
    expect(B.bannerDate('2026-12-10T00:00:00.000Z', NOW, 'en-GB')).toBe('10 Dec');
    expect(B.bannerDate('2027-01-03T00:00:00.000Z', NOW, 'en-GB')).toBe('03 Jan 2027');
    expect(B.bannerDateSpoken('2026-12-10T00:00:00.000Z', NOW, 'en-GB')).toBe('10 December');
    expect(B.bannerDate('', NOW)).toBe('');
  });
});

describe('the ticket: the city names', () => {
  test('each word starts with a capital, for Latin letters only; the rest is kept as written', () => {
    expect(B.displayCity('mumbai')).toBe('Mumbai');
    expect(B.displayCity('new delhi')).toBe('New Delhi');
    expect(B.displayCity('  são paulo ')).toBe('São Paulo');
    expect(B.displayCity('McAllen')).toBe('McAllen');
    expect(B.displayCity('DUBAI')).toBe('DUBAI');
    expect(B.displayCity('मुंबई')).toBe('मुंबई');
    expect(B.displayCity('دبي')).toBe('دبي');
    expect(B.displayCity('東京')).toBe('東京');
    expect(B.displayCity(null)).toBe('');
  });
  test('the casing is for display only: the request keeps the name as it was saved', () => {
    const req = request({ originCityName: 'mumbai', destinationCityName: 'new delhi' });
    const before = JSON.stringify(req);
    const v = view(req);
    expect(v.from).toBe('Mumbai');
    expect(v.to).toBe('New Delhi');
    expect(JSON.stringify(req)).toBe(before);
  });
  test('a long city name is kept whole (never shortened with "...")', () => {
    const long = 'Thiruvananthapuram International Airport Area';
    const v = view(request({ originCityName: long, destinationCityName: 'Visakhapatnam' }));
    expect(v.from).toBe(long);
    expect(v.to).toBe('Visakhapatnam');
    expect(v.label).toContain(long);
  });
  test('in the component, the cities, the title and the fact values have no line limit (they wrap); only the chip and the REQ number are one line', () => {
    const src = read('../../components/tracking/TrackingBanner.js');
    expect((src.match(/numberOfLines/g) || []).length).toBe(2);
    expect(src).toContain('<Text style={[BIG, { textAlign: start }]}>{v.from}</Text>');
    expect(src).toContain('<Text style={[BIG, { textAlign: end }]}>{v.to}</Text>');
    expect(src).toContain('<Text style={[FACT_VALUE, { textAlign: start }]}>{f.value}</Text>');
    expect(src).not.toMatch(/ellipsizeMode|adjustsFontSizeToFit/);
  });
  test('each city takes at most 38%; the picture gives way first, down to 64 wide, and fits 96 x 52 (contain)', () => {
    const src = read('../../components/tracking/TrackingBanner.js');
    expect((src.match(/maxWidth: '38%'/g) || []).length).toBe(2);
    expect(src).toContain("flex: 1, minWidth: 64, height: 52");
    expect(src).toContain("width: '100%', maxWidth: 96, height: 52");
    expect(src).toContain('style={{ width: 104, height: 64 }}');
    expect(src).toContain('resizeMode="contain"');
  });
});

describe('the ticket: right to left (Arabic)', () => {
  test('the arrow of the title turns, the cities stay in their own words, and the words are Arabic', () => {
    const v = view(request({ preferredDate: PICKUP }), { lang: 'AR', rtl: true });
    expect(v.route).toBe(true);
    expect(v.from).toBe('Mumbai');
    expect(v.facts.map((f) => f.label)).toEqual([i18n.AR.lbl_status, i18n.AR.tb_col_updated, i18n.AR.tb_col_pickup]);
    expect(v.label).toContain(translate(i18n, 'AR', 'tb_a11y_route', { from: 'Mumbai', to: 'Delhi' }));
  });
  test('the text is aligned to the start and end of the reading direction, and the picture is not mirrored', () => {
    const src = read('../../components/tracking/TrackingBanner.js');
    expect(src).toContain("const start = isRTL ? 'right' : 'left';");
    expect(src).toContain("const end = isRTL ? 'left' : 'right';");
    expect(src).not.toMatch(/scaleX|transform:/);
  });
});

describe('the spoken label of the card', () => {
  test('"Ground Ambulance, REQ-1067, from Pune to Mumbai, status Submitted, updated 38 minutes ago, pickup 10 December"', () => {
    const v = view(ground({ preferredDate: PICKUP, updatedAt: ago(38), case: null, status: 'submitted' }));
    expect(v.label).toBe('Ground Ambulance, REQ-1067, from Pune to Mumbai, status Submitted, updated 38 minutes ago, pickup 10 December');
  });
  test('without a route: the service name once, then the status, the time and the date', () => {
    const d = buildTrackingDetails(home({ status: 'completed' }), t);
    expect(B.bannerAccessibilityLabel({ ...d, status: d.badge.label, whenSpoken: 'yesterday', dateKind: 'date', dateSpoken: '10 December' }, t))
      .toBe('Home Healthcare, REQ-1067, status Completed, updated yesterday, date 10 December');
  });
  test('a missing time, status or date is left out, not read as "undefined"', () => {
    expect(B.bannerAccessibilityLabel({ reference: 'REQ-1', hasRoute: false, shortName: '', serviceName: 'Some Service' }, t)).toBe('Some Service, REQ-1');
  });
  test('the card is read as one item; the picture, the glow and the tear line are skipped', () => {
    const src = read('../../components/tracking/TrackingBanner.js');
    expect(src).toContain('accessible accessibilityRole="summary" accessibilityLabel={v.label}');
    expect(src).toContain('<Image source={source} accessible={false} importantForAccessibility="no"');
    expect((src.match(/importantForAccessibility="no-hide-descendants"/g) || []).length).toBe(2);
  });
});

describe('the words', () => {
  const KEYS = Object.values(BANNER_SERVICES).flatMap((c) => [c.chipKey, c.shortKey]).concat([BANNER_FALLBACK.chipKey])
    .concat(['lbl_from', 'lbl_to', 'lbl_status', 'tb_col_updated', 'tb_col_pickup', 'tb_col_date', 'tb_just_now', 'tb_min_ago', 'tb_hr_ago', 'tb_yesterday',
      'tb_say_just_now', 'tb_say_min_one', 'tb_say_min_other', 'tb_say_hr_one', 'tb_say_hr_other', 'tb_say_yesterday', 'tb_say_date',
      'tb_a11y_route', 'tb_a11y_status', 'tb_a11y_updated', 'tb_a11y_pickup', 'tb_a11y_date']);
  test('every banner string exists, filled in, in all six languages', () => {
    for (const lang of LANGS) for (const key of KEYS) expect({ lang, key, type: typeof i18n[lang][key] }).toEqual({ lang, key, type: 'string' });
    for (const lang of LANGS) for (const key of KEYS) expect(i18n[lang][key].trim()).not.toBe('');
  });
  test('the placeholders are kept in every language', () => {
    for (const lang of LANGS) {
      expect(i18n[lang].tb_a11y_route).toContain('{{from}}');
      expect(i18n[lang].tb_a11y_route).toContain('{{to}}');
      expect(i18n[lang].tb_a11y_pickup).toContain('{{date}}');
      expect(i18n[lang].tb_a11y_date).toContain('{{date}}');
    }
  });
  test('the labels read as asked in English', () => {
    expect([i18n.EN.lbl_from, i18n.EN.lbl_to, i18n.EN.lbl_status, i18n.EN.tb_col_updated, i18n.EN.tb_col_pickup, i18n.EN.tb_col_date].map((s) => s.toUpperCase()))
      .toEqual(['FROM', 'TO', 'STATUS', 'UPDATED', 'PICKUP', 'DATE']);
  });
  test('the other languages are translated, not copied from English', () => {
    for (const lang of LANGS.filter((l) => l !== 'EN')) for (const key of ['tb_col_updated', 'tb_col_pickup', 'tb_col_date', 'tb_a11y_route', 'tb_just_now', 'tb_yesterday', 'tb_chip_charter', 'tb_chip_ground']) expect({ lang, key, same: i18n[lang][key] === i18n.EN[key] }).toEqual({ lang, key, same: false });
  });
  test('the old strip\'s words are gone', () => {
    for (const lang of LANGS) for (const key of ['tb_status_label', 'tb_updated_label', 'tb_a11y_request']) expect(i18n[lang][key]).toBeUndefined();
  });
});

describe('the loading skeleton has the banner\'s shape', () => {
  test('a tall dark block on top (158), a white row with two cells below, in one rounded card', () => {
    const skeleton = read('../../components/skeleton/screens.js');
    const body = skeleton.slice(skeleton.indexOf('export function TrackingSkeleton'));
    expect(body).toContain("minHeight: 158, padding: 16, backgroundColor: COLORS.primary");
    expect(body).toContain("borderRadius: 20, overflow: 'hidden'");
    expect(body).toContain("width: 1, alignSelf: 'stretch', backgroundColor: '#E4E9F2'");
    expect(body.match(/<SkeletonCircle size=\{38\}/g)).toHaveLength(2);
  });
});

describe('the end of the scroll clears the floating SOS button', () => {
  const { fabClearance, scrollPadFor } = require('../sos');
  const layout = read('../../components/layout.js');
  const screen = read('../../app/request-tracking.js');
  // what Body computes with clearSos: the shared rule, with a floor of 96
  const pad = ({ visible, insetBottom = 0, ownBase = 32 }) => scrollPadFor({ ownPad: Math.max(ownBase + insetBottom, 96), visible, clearance: fabClearance({ edge: 0, insetBottom }) });
  test('Tracking Details asks for it', () => {
    expect(screen).toContain('<Body clearSos refreshControl=');
  });
  test('Body: the larger of the screen\'s own padding (never under 96) and the SOS clearance, by the shared rule, only when asked', () => {
    expect(layout).toContain('export const SOS_MIN_PAD = 96;');
    expect(layout).toContain('scrollPadFor({ ownPad: Math.max(ownPadding, SOS_MIN_PAD), visible: sosVisible, clearance: fabClearance({ edge: bottomEdge, insetBottom: insets.bottom }) })');
    expect(layout).toContain(': ownPadding;'); // every other screen is untouched
    expect(layout).toContain('contentContainerStyle={{ paddingBottom }}');
  });
  test('with the button showing, the padding is at least 96 and at least the button\'s clearance, so the last row ends above it', () => {
    for (const insetBottom of [0, 16, 34]) {
      const p = pad({ visible: true, insetBottom });
      expect(p).toBeGreaterThanOrEqual(96);
      expect(p).toBeGreaterThanOrEqual(fabClearance({ edge: 0, insetBottom }));
      expect(p).toBe(Math.max(96, 32 + insetBottom, fabClearance({ edge: 0, insetBottom }))); // the larger, never the two added together
    }
  });
  test('without the button (signed out, a corporate account) the padding is still at least 96', () => {
    expect(pad({ visible: false })).toBe(96);
    expect(pad({ visible: false, insetBottom: 80 })).toBe(112);
  });
});

describe('the banner modules agree with each other (a name imported from one must be exported by it)', () => {
  // A missing export is not an error at import time: the name is just undefined, and the first call fails ("photoKeyFor is not a function"). So every named import
  // of the banner modules, in the code that uses them, is checked against what the module really exports.
  const MODULES = { trackingBanner: '../trackingBanner', trackingBannerConfig: '../trackingBannerConfig', trackingBannerImages: '../trackingBannerImages' };
  const CONSUMERS = ['../trackingDetailsView.js', '../../components/tracking/TrackingBanner.js', '../../components/tracking/TrackingDetails.js'];
  test('every named import of a banner module exists, as a function or a value, in that module', () => {
    let checked = 0;
    for (const file of CONSUMERS) {
      const source = read(file);
      for (const match of source.matchAll(/import\s*\{([^}]+)\}\s*from\s*'((?:\.\.?\/)+(?:lib\/)?(trackingBanner|trackingBannerConfig|trackingBannerImages))'/g)) {
        const mod = require(MODULES[match[3]]);
        for (const name of match[1].split(',').map((n) => n.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
          expect({ file, module: match[3], name, exported: mod[name] !== undefined }).toEqual({ file, module: match[3], name, exported: true });
          checked += 1;
        }
      }
    }
    expect(checked).toBe(6); // the scan really found the imports (1 + 1 in the view, 4 in the banner)
  });
  test('the removed photo helpers are not used anywhere any more', () => {
    for (const file of [...CONSUMERS, '../trackingBannerConfig.js', '../trackingBanner.js', '../trackingBannerImages.js']) expect(read(file)).not.toMatch(/photoKeyFor|photoKey\b/);
    expect(typeof require('../trackingBannerConfig').photoKeyFor).toBe('undefined');
  });
  test('building the tracking details works end to end for every service, each with its own picture', () => {
    for (const key of Object.keys(IM.BANNER_IMAGES)) {
      const d = buildTrackingDetails(request({ serviceKey: key, serviceType: key }), t);
      expect(d).not.toBeNull();
      expect(d.bannerImage === null || typeof d.bannerImage.image === 'string').toBe(true);
    }
    expect(buildTrackingDetails(request(), t).bannerImage).toBe(IM.BANNER_IMAGES.privatecharter);
  });
});
