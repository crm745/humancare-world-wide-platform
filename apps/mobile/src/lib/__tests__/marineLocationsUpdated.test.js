import fs from 'fs';
import path from 'path';
import {
  MARINE_TEXT,
  buildMarinePayload,
  cityErrorMessage,
  cityProblems,
  destCountryErrorMessage,
  destCountryProblem,
  marineDestCountryPatch,
  marineOriginCountryPatch,
  marineStep1Problems,
  marineText,
} from '../marineMedicalSafety';
import { draftForService, pickRequestCountry } from '../requestForm';
import { reviewView } from '../reviewView';
import { detailsView } from '../requestDetailsView';

const INITIAL_DRAFT = {
  service: '',
  serviceScope: '',
  name: '',
  age: '',
  gender: '',
  country: '',
  countryIso: '',
  phoneCountry: 'IN',
  cc: '+91',
  phone: '',
  location: '',
  originCity: null,
  marineDestCountry: '',
  marineDestCountryIso: '',
  dest: '',
  destCity: null,
  marineCare: [],
  marineOxygen: '',
  oxygenLpm: '',
  date: '',
  desc: '',
  files: [],
};

const t = (key, values) => {
  if (key === 'req_required') return 'Required';
  if (key === 'field_country') return 'Country';
  if (key === 'lbl_name') return 'Patient Name';
  if (key === 'rd_age') return 'Age';
  if (key === 'field_gender') return 'Gender';
  if (key === 'rd_contact') return 'Contact';
  if (key === 'equip_oxygen') return 'Oxygen';
  if (key === 'answer_no') return 'No';
  return values ? `${key}:${JSON.stringify(values)}` : key;
};

describe('Marine Medical Safety location fields update', () => {
  test('MarineStep1 renders location fields in the exact required order', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../components/request/MarineStep1.js'), 'utf8');
    const idxCountry = src.indexOf('<Anchor id="country">');
    const idxOrigin = src.indexOf('<Anchor id="location">');
    const idxDestCountry = src.indexOf('<Anchor id="destCountry">');
    const idxDest = src.indexOf('<Anchor id="dest">');
    expect(idxCountry).toBeGreaterThan(-1);
    expect(idxOrigin).toBeGreaterThan(idxCountry);
    expect(idxDestCountry).toBeGreaterThan(idxOrigin);
    expect(idxDest).toBeGreaterThan(idxDestCountry);
    expect(src).toContain("countryIso={draft.countryIso} countryName={draft.country} restrictToCountry");
    expect(src).toContain("countryIso={draft.marineDestCountryIso} countryName={draft.marineDestCountry} restrictToCountry");

    const appCtx = fs.readFileSync(path.join(__dirname, '../../state/AppContext.js'), 'utf8');
    expect(appCtx).toContain("marineDestCountry: ''");
    expect(appCtx).toContain("marineDestCountryIso: ''");
  });

  test('labels match Current Country, Current Location / Port, Destination Country, Destination Location / Port', () => {
    expect(MARINE_TEXT.marine_current_country).toBe('Current Country');
    expect(MARINE_TEXT.marine_origin).toBe('Current Location / Port');
    expect(MARINE_TEXT.marine_dest_country).toBe('Destination Country');
    expect(MARINE_TEXT.marine_destination).toBe('Destination Location / Port');
    expect(marineText(t, 'marine_current_country')).toBe('Current Country');
    expect(marineText(t, 'marine_dest_country')).toBe('Destination Country');
  });

  test('changing Current Country clears origin location when it no longer belongs to the new country', () => {
    const mumbai = { geonameId: 1275339, name: 'Mumbai', label: 'Mumbai, IN', countryCode: 'IN' };
    const draft = { ...INITIAL_DRAFT, country: 'India', countryIso: 'IN', location: 'Mumbai, IN', originCity: mumbai };
    const patchSame = marineOriginCountryPatch(draft, 'IN', pickRequestCountry(draft, 'IN'));
    expect(patchSame.location).toBeUndefined();
    expect(patchSame.originCity).toBeUndefined();

    const patchOther = marineOriginCountryPatch(draft, 'AE', pickRequestCountry(draft, 'AE'));
    expect(patchOther.countryIso).toBe('AE');
    expect(patchOther.location).toBe('');
    expect(patchOther.originCity).toBeNull();
  });

  test('changing Destination Country clears destination location when it no longer belongs to the new country', () => {
    const dubai = { geonameId: 292223, name: 'Dubai', label: 'Dubai, AE', countryCode: 'AE' };
    const draft = { ...INITIAL_DRAFT, marineDestCountry: 'United Arab Emirates', marineDestCountryIso: 'AE', dest: 'Dubai, AE', destCity: dubai };
    const patchSame = marineDestCountryPatch(draft, 'AE', 'United Arab Emirates');
    expect(patchSame.dest).toBeUndefined();
    expect(patchSame.destCity).toBeUndefined();

    const patchOther = marineDestCountryPatch(draft, 'SG', 'Singapore');
    expect(patchOther.marineDestCountryIso).toBe('SG');
    expect(patchOther.dest).toBe('');
    expect(patchOther.destCity).toBeNull();
  });

  test('destCountryProblem and cityProblems enforce Domestic and International country association', () => {
    expect(destCountryProblem({ scope: 'domestic', countryIso: 'IN', destCountryIso: '' })).toBe('required');
    expect(destCountryProblem({ scope: 'domestic', countryIso: 'IN', destCountryIso: 'AE' })).toBe('wrong_country');
    expect(destCountryProblem({ scope: 'domestic', countryIso: 'IN', destCountryIso: 'IN' })).toBeNull();
    expect(destCountryProblem({ scope: 'international', countryIso: 'IN', destCountryIso: 'IN' })).toBe('same_country');
    expect(destCountryProblem({ scope: 'international', countryIso: 'IN', destCountryIso: 'AE' })).toBeNull();

    const dubai = { geonameId: 292223, name: 'Dubai', label: 'Dubai, AE', countryCode: 'AE' };
    const singapore = { geonameId: 1880252, name: 'Singapore', label: 'Singapore, SG', countryCode: 'SG' };
    const problems = cityProblems({
      scope: 'international',
      countryIso: 'IN',
      destCountryIso: 'AE',
      location: 'Mumbai',
      originCity: { geonameId: 1275339, name: 'Mumbai', label: 'Mumbai, IN', countryCode: 'IN' },
      dest: 'Singapore, SG',
      destCity: singapore,
    });
    expect(problems).toEqual({ location: null, dest: 'wrong_dest_country' });
    expect(cityErrorMessage(problems.dest, 'dest', t, { attempted: true, countryName: 'United Arab Emirates' })).toContain('United Arab Emirates');

    const okProblems = cityProblems({
      scope: 'international',
      countryIso: 'IN',
      destCountryIso: 'AE',
      location: 'Port of Mumbai',
      originCity: null,
      dest: 'Dubai, AE',
      destCity: dubai,
    });
    expect(okProblems).toEqual({ location: null, dest: null });
    expect(destCountryErrorMessage('required', t, { attempted: true, countryName: 'India' })).toBe('Required');
  });

  test('marineStep1Problems includes destCountry in page order and buildMarinePayload includes destinationCountry', () => {
    const emptyProblems = marineStep1Problems({ ...INITIAL_DRAFT, service: 'marine' });
    expect(emptyProblems.map(([id]) => id)).toEqual(['scope', 'name', 'age', 'phone', 'country', 'location', 'destCountry', 'dest']);

    const validDraft = {
      ...INITIAL_DRAFT,
      service: 'marine',
      serviceScope: 'international',
      name: 'Rajesh Sharma',
      age: '42',
      gender: 'Male',
      country: 'India',
      countryIso: 'IN',
      phoneCountry: 'IN',
      cc: '+91',
      phone: '9876543210',
      location: 'Port of Mumbai',
      originCity: null,
      marineDestCountry: 'United Arab Emirates',
      marineDestCountryIso: 'AE',
      dest: 'Port Rashid',
      destCity: null,
      marineOxygen: 'no',
    };
    const issues = marineStep1Problems(validDraft).filter(([, bad]) => bad);
    expect(issues).toEqual([]);

    const payload = buildMarinePayload(validDraft, new Date('2026-06-01T10:00:00Z'));
    expect(payload.country).toBe('IN');
    expect(payload.destinationCountry).toBe('AE');
    expect(payload.originCity).toEqual({ text: 'Port of Mumbai' });
    expect(payload.destinationCity).toEqual({ text: 'Port Rashid' });

    const switched = draftForService({ ...validDraft, changingService: true }, 'air', INITIAL_DRAFT);
    expect(switched.marineDestCountry).toBe('');
    expect(switched.marineDestCountryIso).toBe('');
  });

  test('reviewView and requestDetailsView display Current Country and Destination Country for Marine', () => {
    const review = reviewView({
      ...INITIAL_DRAFT,
      service: 'marine',
      serviceScope: 'international',
      name: 'Rajesh Sharma',
      age: '42',
      gender: 'Male',
      country: 'India',
      countryIso: 'IN',
      marineDestCountry: 'United Arab Emirates',
      marineDestCountryIso: 'AE',
      cc: '+91',
      phone: '9876543210',
      location: 'Mumbai',
      dest: 'Dubai',
      marineOxygen: 'no',
    }, { key: 'marine', title: 'Marine Medical Safety' }, t);
    const keys = review.patient.fields.map((f) => f.key);
    expect(keys).toContain('country');
    expect(keys).toContain('destCountry');

    const details = detailsView({
      serviceKey: 'marine',
      serviceType: 'Marine Medical Safety',
      transferScope: 'international',
      patientName: 'Rajesh Sharma',
      patientAge: 42,
      patientGender: 'Male',
      country: 'India',
      destinationCountryCode: 'AE',
      patientContact: '+919876543210',
      origin: 'Mumbai',
      destination: 'Dubai',
      description: 'Marine Medical Safety v1 (history 0)',
      equipOxygen: false,
    }, t);
    const detailKeys = details.patient.fields.map((f) => f.key);
    expect(detailKeys).toContain('country');
    expect(detailKeys).toContain('destCountry');
  });
});
