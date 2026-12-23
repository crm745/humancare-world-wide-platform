import fs from 'fs';
import path from 'path';
import { CARETAKER_KEYS, CARETAKER_LABEL_KEYS, buildHomePayload, homeCareFromRequest, homeText } from '../homeHealthcare';
import { reviewView } from '../reviewView';
import { detailsView } from '../requestDetailsView';

const t = (key) => {
  if (key === 'caretaker_nurse') return 'Nurse';
  if (key === 'caretaker_caretaker') return 'Caretaker';
  if (key === 'field_caretaker') return 'Nurse / Caretaker';
  if (key === 'home_level_bedridden') return 'Bedridden';
  if (key === 'home_level_moving') return 'Moving';
  if (key === 'care_hours_12') return '12 Hours';
  return key;
};

describe('HomeStep2 Services (Nurse / Caretaker) single-select Select dropdown', () => {
  test('HomeStep2 uses Select with keepSize, single-select state, and no ChoiceChips multiple on caretaker', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../components/request/HomeStep2.js'), 'utf8');
    const caretakerBlock = src.slice(src.indexOf('<Anchor id="caretaker">'), src.indexOf('</Anchor>', src.indexOf('<Anchor id="caretaker">')));
    expect(caretakerBlock).toContain('<Select');
    expect(caretakerBlock).toContain('options={CARETAKER_KEYS}');
    expect(caretakerBlock).toContain('keepSize');
    expect(caretakerBlock).toContain('onChange={(key) => updateDraft({ homeCaretakers: key ? [key] : [] })}');
    expect(caretakerBlock).not.toContain('<ChoiceChips');

    const widgets = fs.readFileSync(path.join(__dirname, '../../components/widgets.js'), 'utf8');
    expect(widgets).toContain('onPress={() => { onChange(o); close(); }}');
    expect(homeText(t, 'home_caretaker_placeholder')).toBe('Select service');
  });

  test('buildHomePayload, reviewView, and detailsView preserve caretakerTypes contract', () => {
    expect(CARETAKER_KEYS).toEqual(['nurse', 'caretaker']);
    expect(Object.keys(CARETAKER_LABEL_KEYS)).toEqual(['nurse', 'caretaker']);

    const payload = buildHomePayload({
      name: 'Asha Nair',
      age: '65',
      gender: 'Female',
      countryIso: 'IN',
      cc: '+91',
      phone: '9876543210',
      homeAddress: 'Flat 4B, Pune',
      date: '2027-01-15',
      homeCaretakers: ['nurse'],
      homeDurationDays: '5',
    });
    expect(payload.caretakerTypes).toEqual(['nurse']);

    const rv = reviewView({
      service: 'homecare',
      name: 'Asha Nair',
      age: '65',
      gender: 'Female',
      country: 'India',
      cc: '+91',
      phone: '9876543210',
      homeAddress: 'Flat 4B, Pune',
      date: '2027-01-15',
      homeCaretakers: ['caretaker'],
      homeDurationDays: '5',
    }, { key: 'homecare', title: 'Home Healthcare Services' }, t);
    expect(rv.medical.details.find((r) => r.key === 'caretaker').value).toBe('Caretaker');

    const care = homeCareFromRequest({
      serviceKey: 'homecare',
      caretakerTypes: 'nurse',
      description: 'Home Healthcare v1 (address 13, history 0)\nComplete home address:\nFlat 4B, Pune',
    }, t);
    expect(care.caretakers).toBe('Nurse');

    const dv = detailsView({
      serviceKey: 'homecare',
      serviceType: 'Home Healthcare Services',
      patientName: 'Asha Nair',
      patientAge: 65,
      patientGender: 'Female',
      country: 'India',
      patientContact: '+919876543210',
      origin: 'Flat 4B, Pune',
      caretakerTypes: 'caretaker',
      description: 'Home Healthcare v1 (address 13, history 0)\nComplete home address:\nFlat 4B, Pune',
    }, t);
    expect(dv.medical.details.find((r) => r.key === 'caretaker').value).toBe('Caretaker');
  });
});
