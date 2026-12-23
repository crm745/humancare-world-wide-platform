const { validateMarineRequest } = require('../../src/modules/requests/marine-medical-safety.validation');
const { buildSummaryModel } = require('../../src/modules/requests/pdf/summary-model');

describe('Marine Medical Safety destinationCountry validation & PDF', () => {
  const base = {
    serviceType: 'Marine Medical Safety',
    serviceKey: 'marine',
    serviceScope: 'international',
    patientName: 'Rajesh Sharma',
    patientAge: 42,
    patientGender: 'Male',
    country: 'IN',
    destinationCountry: 'AE',
    patientContact: '+919876543210',
    originCity: { text: 'Port of Mumbai' },
    destinationCity: { text: 'Port Rashid' },
    equipOxygen: false,
  };

  test('accepts international request with different destinationCountry and stores destinationCountryCode', () => {
    const res = validateMarineRequest(base);
    expect(res.error).toBeUndefined();
    expect(res.data.country).toBe('India');
    expect(res.data.destinationCountryCode).toBe('AE');
  });

  test('rejects international request when destinationCountry matches country', () => {
    const res = validateMarineRequest({ ...base, destinationCountry: 'IN' });
    expect(res.error).toBe('destinationCountry must be a different country for an International request');
  });

  test('accepts domestic request when destinationCountry matches country, rejects otherwise', () => {
    const ok = validateMarineRequest({ ...base, serviceScope: 'domestic', destinationCountry: 'IN' });
    expect(ok.error).toBeUndefined();
    expect(ok.data.destinationCountryCode).toBe('IN');

    const bad = validateMarineRequest({ ...base, serviceScope: 'domestic', destinationCountry: 'AE' });
    expect(bad.error).toBe('destinationCountry must match country for a Domestic request');
  });

  test('validates picked destinationCity against destinationCountry', () => {
    const dubai = { geonameId: 292223, name: 'Dubai', label: 'Dubai, AE', countryCode: 'AE' };
    const singapore = { geonameId: 1880252, name: 'Singapore', label: 'Singapore, SG', countryCode: 'SG' };

    const ok = validateMarineRequest(
      { ...base, destinationCity: { geonameId: 292223 } },
      { cities: { destinationCity: dubai } },
    );
    expect(ok.error).toBeUndefined();
    expect(ok.data.destinationCountryCode).toBe('AE');

    const bad = validateMarineRequest(
      { ...base, destinationCity: { geonameId: 1880252 } },
      { cities: { destinationCity: singapore } },
    );
    expect(bad.error).toBe('destinationCity must be in the selected destinationCountry');
  });

  test('PDF summaryModel includes Current Country and Destination Country when present, omits Destination Country for legacy', () => {
    const model = buildSummaryModel({
      serviceKey: 'marine',
      serviceType: 'Marine Medical Safety',
      transferScope: 'international',
      patientName: 'Rajesh Sharma',
      patientAge: 42,
      patientGender: 'Male',
      patientContact: '+919876543210',
      country: 'India',
      destinationCountryCode: 'AE',
      origin: 'Port of Mumbai',
      destination: 'Port Rashid',
      description: 'Marine Medical Safety v1 (history 0)',
      equipOxygen: false,
    });
    const patientSection = model.sections.find((s) => s.title === 'Patient Information');
    expect(patientSection.rows).toEqual(expect.arrayContaining([
      { label: 'Current Country:', value: 'India' },
      { label: 'Destination Country:', value: 'United Arab Emirates' },
    ]));

    const legacy = buildSummaryModel({
      serviceKey: 'marine',
      serviceType: 'Marine Medical Safety',
      transferScope: 'international',
      patientName: 'Rajesh Sharma',
      patientAge: 42,
      patientGender: 'Male',
      patientContact: '+919876543210',
      country: 'India',
      origin: 'Port of Mumbai',
      destination: 'Port Rashid',
      description: 'Marine Medical Safety v1 (history 0)',
      equipOxygen: false,
    });
    const legacyPatientSection = legacy.sections.find((s) => s.title === 'Patient Information');
    expect(legacyPatientSection.rows.map((r) => r.label)).not.toContain('Destination Country:');
  });
});
