/* global describe, test, expect, __dirname */
// The short, service-specific lines under "In Progress" and "Completed" on the tracking timeline (lib/tracking/stageDescriptions.js), as built
// for the Tracking Details screen (lib/trackingDetailsView.js) and the Private Charter timeline (lib/tracking/privateCharterTrackingView.js).
// Dummy requests only.
const fs = require('fs');
const path = require('path');
const S = require('../tracking/stageDescriptions');
const V = require('../trackingDetailsView');
const { TRACKING_STEPS } = require('../requestTracking');

const I18N = JSON.parse(fs.readFileSync(path.join(__dirname, '../../data/i18n.json'), 'utf8'));
const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const tIn = (lang) => (key, values) => {
  const text = (I18N[lang] && I18N[lang][key]) || key;
  return values ? text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, n) => (values[n] == null ? '' : String(values[n]))) : text;
};

// The approved English wording, per service.
const APPROVED = {
  air: ['Air ambulance transfer is in progress.', 'Air ambulance transfer completed successfully.'],
  commercial: ['Airline travel arrangements are in progress.', 'Patient reached the destination successfully.'],
  ground: ['Ground ambulance transfer is in progress.', 'Ground ambulance transfer completed successfully.'],
  mortal: ['Transportation arrangements are in progress.', 'Transportation completed and remains handed over.'],
  homecare: ['Home healthcare services are in progress.', 'Home healthcare services completed successfully.'],
  tele: ['Your consultation is in progress.', 'Your consultation has been completed.'],
  medvalue: ['Medical travel arrangements are in progress.', 'Medical travel assistance completed successfully.'],
  doctor: ['Doctor visit is in progress.', 'Doctor consultation completed successfully.'],
  corporate: ['Corporate medical services are in progress.', 'Corporate medical services completed successfully.'],
  marine: ['Marine medical support is in progress.', 'Marine medical support completed successfully.'],
};
// Each service as the app knows it: its serviceKey (and, for Doctor on Call, the consultation type).
const SERVICES = [
  ['air', { serviceKey: 'privatecharter' }], ['air', { serviceKey: 'air' }],
  ['commercial', { serviceKey: 'commercialair_stretcher' }], ['commercial', { serviceKey: 'commercialair_wheelchair' }], ['commercial', { serviceKey: 'commercialair' }],
  ['ground', { serviceKey: 'ground' }],
  ['mortal', { serviceKey: 'mortal' }], ['mortal', { serviceKey: 'mortal_domestic' }], ['mortal', { serviceKey: 'mortal_international' }],
  ['homecare', { serviceKey: 'homecare' }],
  ['tele', { serviceKey: 'tele', consultationType: 'online' }], ['tele', { serviceKey: 'tele' }],
  ['doctor', { serviceKey: 'tele', consultationType: 'house_call' }],
  ['medvalue', { serviceKey: 'medvalue' }],
  ['corporate', { serviceKey: 'corporate' }],
  ['marine', { serviceKey: 'marine' }],
];

const ev = (stage, at) => ({ id: `${stage}-${at}`, stage, occurredAt: at });
const request = (fields, status) => ({
  id: 7001, referenceNumber: 'REQ-7001', status, origin: 'Mumbai', destination: 'Delhi', createdAt: '2026-12-01T08:00:00.000Z', updatedAt: '2026-12-10T08:00:00.000Z',
  case: { status, stageEvents: [ev('submitted', '2026-12-01T08:00:00.000Z'), ev('in_progress', '2026-12-05T08:00:00.000Z'), ...(status === 'completed' ? [ev('completed', '2026-12-10T08:00:00.000Z')] : [])] },
  ...fields,
});
const lineOf = (d, key) => d.steps.find((s) => s.key === key).description;

describe('which wording a request gets', () => {
  test.each(SERVICES)('%s: %j', (group, fields) => {
    expect(S.stageTextGroupOf(fields)).toBe(group);
    expect(S.stageDescriptionKey(fields, 'progress', 'x')).toBe(`trk_svc_${group}_progress_sub`);
    expect(S.stageDescriptionKey(fields, 'completed', 'x')).toBe(`trk_svc_${group}_completed_sub`);
  });
  test('all ten approved services, and no Train Ambulance or Hospitalisation wording', () => {
    expect(S.STAGE_TEXT_GROUPS).toEqual(['air', 'commercial', 'ground', 'mortal', 'homecare', 'tele', 'doctor', 'medvalue', 'corporate', 'marine']);
    expect(Object.keys(I18N.EN).filter((k) => /^trk_svc_(hospital|train)/.test(k))).toEqual([]);
  });
  test('Hospitalisation, unknown, missing or odd service keys keep the generic line', () => {
    for (const fields of [{ serviceKey: 'hospital' }, { serviceKey: 'train' }, { serviceKey: 'unknown' }, { serviceKey: '' }, { serviceKey: null }, {}, null, undefined, { serviceKey: '__proto__' }, { serviceKey: 'constructor' }, { serviceKey: 42 }]) {
      expect(S.stageTextGroupOf(fields)).toBeNull();
      expect(S.stageDescriptionKey(fields, 'progress', 'trk_progress_sub')).toBe('trk_progress_sub');
      expect(S.stageDescriptionKey(fields, 'completed', 'trk_completed_sub')).toBe('trk_completed_sub');
    }
  });
  test('only In Progress and Completed change: every other step keeps its own line', () => {
    for (const step of ['submitted', 'scheduled', 'payment', 'request_received', 'quotation_ready', 'flight_scheduled', '', undefined]) {
      expect(S.stageDescriptionKey({ serviceKey: 'ground' }, S.stageOfStep(step), 'own')).toBe('own');
    }
    expect(['in_progress', 'service_in_progress', 'mission_in_progress', 'completed'].map(S.stageOfStep)).toEqual(['progress', 'progress', 'progress', 'completed']);
  });
});

describe('the words, in all six languages', () => {
  test('the approved English, exactly', () => {
    for (const [group, [progress, completed]] of Object.entries(APPROVED)) {
      expect([I18N.EN[`trk_svc_${group}_progress_sub`], I18N.EN[`trk_svc_${group}_completed_sub`]]).toEqual([progress, completed]);
    }
  });
  test('every key in every language, translated (not a copy of English)', () => {
    for (const group of S.STAGE_TEXT_GROUPS) {
      for (const stage of S.STAGES) {
        const key = S.stageTextKey(group, stage);
        for (const lang of LANGS) {
          expect({ lang, key, ok: typeof I18N[lang][key] === 'string' && I18N[lang][key].trim() !== '' }).toEqual({ lang, key, ok: true });
          if (lang !== 'EN') expect({ lang, key, same: I18N[lang][key] === I18N.EN[key] }).toEqual({ lang, key, same: false });
        }
      }
    }
  });
});

describe('Tracking Details shows them', () => {
  const generic = SERVICES.filter(([group]) => group !== 'air'); // Air Ambulance (Private Charter) has its own timeline model: below
  test.each(generic)('%s: In Progress and Completed read the service line, in every language', (group, fields) => {
    for (const lang of LANGS) {
      const t = tIn(lang);
      const going = V.buildTrackingDetails(request(fields, 'in_progress'), t);
      const done = V.buildTrackingDetails(request(fields, 'completed'), t);
      expect([lineOf(going, 'in_progress'), lineOf(done, 'completed')]).toEqual([t(`trk_svc_${group}_progress_sub`), t(`trk_svc_${group}_completed_sub`)]);
      // nothing else on the timeline changed
      const others = TRACKING_STEPS.filter((s) => !['in_progress', 'completed'].includes(s.key) && going.steps.some((x) => x.key === s.key));
      for (const s of others) expect(lineOf(going, s.key)).toBe(t(s.sub));
    }
    expect(lineOf(V.buildTrackingDetails(request(fields, 'in_progress'), tIn('EN')), 'in_progress')).toBe(APPROVED[group][0]);
  });
  test('Hospitalisation keeps the generic lines; a cancelled step still says it was cancelled', () => {
    const t = tIn('EN');
    const hospital = V.buildTrackingDetails(request({ serviceKey: 'hospital' }, 'completed'), t);
    expect([lineOf(hospital, 'in_progress'), lineOf(hospital, 'completed')]).toEqual([t('trk_progress_sub'), t('trk_completed_sub')]);
    const cancelled = V.buildTrackingDetails(request({ serviceKey: 'ground' }, 'cancelled'), t);
    expect(cancelled.steps.filter((s) => s.stopped).map((s) => s.description)).toEqual([t('trk_cancelled_sub')]);
  });
  test('the step order, titles, states and times are the same as before', () => {
    const t = tIn('EN');
    const d = V.buildTrackingDetails(request({ serviceKey: 'ground' }, 'in_progress'), t);
    expect(d.steps.map((s) => s.key)).toEqual(TRACKING_STEPS.map((s) => s.key));
    expect(d.steps.map((s) => s.title)).toEqual(TRACKING_STEPS.map((s) => t(s.title)));
    expect(d.steps.map((s) => s.state)).toEqual(['done', 'done', 'done', 'current', 'pending']);
  });
  test('Air Ambulance (Private Charter): its timeline\'s In Progress / Completed rows read the Air Ambulance line', () => {
    const src = fs.readFileSync(path.join(__dirname, '../tracking/privateCharterTrackingView.js'), 'utf8');
    expect(src).toContain("stageOfStep(m.key) ? stageTextKey('air', stageOfStep(m.key)) : m.subKey");
    const view = fs.readFileSync(path.join(__dirname, '../trackingDetailsView.js'), 'utf8');
    expect(view).toContain("description: t(stop ? 'tcp_cancelled_sub' : stageDescriptionKey(request, stageOfStep(m.key), m.subKey))");
  });
});
