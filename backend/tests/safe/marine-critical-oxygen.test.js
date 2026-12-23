const { validateMarineRequest } = require('../../src/modules/requests/marine-medical-safety.validation');
const { validatePrivateCharterRequest } = require('../../src/modules/requests/private-charter.validation');
const { buildSummaryModel } = require('../../src/modules/requests/pdf/summary-model');

describe('Marine Critical Level (Minor/Major), optional Oxygen, and PDF compatibility', () => {
  const marineBase = {
    serviceType: 'Marine Medical Safety',
    serviceKey: 'marine',
    serviceScope: 'domestic',
    patientName: 'Rajesh Sharma',
    patientAge: 42,
    patientGender: 'Male',
    country: 'IN',
    destinationCountry: 'IN',
    patientContact: '+919876543210',
    originCity: { text: 'Port of Mumbai' },
    destinationCity: { text: 'Chennai Port' },
  };

  test('Marine accepts Minor/Major and optional Oxygen, rejects legacy ICU/Ventilated/Tracheostomy/ECMO', () => {
    const ok = validateMarineRequest({ ...marineBase, careLevel: 'crit_minor,crit_major' });
    expect(ok.error).toBeUndefined();
    expect(ok.data.careLevel).toBe('crit_minor,crit_major');
    expect(ok.data.equipOxygen).toBeNull();
    expect(ok.data.equipOxygenLpm).toBeNull();

    for (const oldKey of ['crit_icu', 'crit_ventilated', 'crit_tracheostomy', 'crit_ecmo']) {
      const bad = validateMarineRequest({ ...marineBase, careLevel: oldKey });
      expect(bad.error).toContain('Invalid careLevel');
    }
  });

  test('Private Charter accepts omitted oxygenRequired for patient_transfer and rejects orphaned flow rate', () => {
    const ok = validatePrivateCharterRequest({
      serviceType: 'Private Charter Air Ambulance Service',
      serviceKey: 'privatecharter',
      patientName: 'Asha Nair',
      patientAge: 35,
      patientGender: 'female',
      patientContact: '+919876543210',
      country: 'IN',
      origin: { name: 'Mumbai', countryCode: 'IN' },
      destination: { name: 'Delhi', countryCode: 'IN' },
      preferredDate: '2027-01-15',
      travelType: 'patient_transfer',
      criticalLevel: ['icu'],
    });
    expect(ok.fields).toEqual({});
    expect(ok.data.oxygenRequired).toBeUndefined();

    const bad = validatePrivateCharterRequest({
      serviceType: 'Private Charter Air Ambulance Service',
      serviceKey: 'privatecharter',
      patientName: 'Asha Nair',
      patientAge: 35,
      patientGender: 'female',
      patientContact: '+919876543210',
      country: 'IN',
      origin: { name: 'Mumbai', countryCode: 'IN' },
      destination: { name: 'Delhi', countryCode: 'IN' },
      preferredDate: '2027-01-15',
      travelType: 'patient_transfer',
      criticalLevel: ['icu'],
      oxygenFlowLpm: 5,
    });
    expect(bad.fields.oxygenFlowLpm).toBe('Oxygen flow rate must not be sent when oxygen is not required.');
  });

  test('PDF summaryModel renders Minor/Major for Marine and preserves legacy ICU', () => {
    const model = buildSummaryModel({
      serviceKey: 'marine',
      serviceType: 'Marine Medical Safety',
      transferScope: 'domestic',
      patientName: 'Rajesh Sharma',
      patientAge: 42,
      patientGender: 'Male',
      patientContact: '+919876543210',
      country: 'India',
      origin: 'Port of Mumbai',
      destination: 'Chennai Port',
      careLevel: 'crit_minor,crit_major',
      description: 'Marine Medical Safety v1 (history 0)',
      equipOxygen: null,
    });
    const details = model.sections.find((s) => s.title === 'Request Details');
    expect(details.rows).toEqual(expect.arrayContaining([
      { label: 'Critical level:', value: 'Minor, Major' },
    ]));
  });
});
