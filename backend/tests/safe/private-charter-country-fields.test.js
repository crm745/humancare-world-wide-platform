// Private Charter: the patient `country` IS the Origin Country; Destination Country is independent.
// Pure: no database, no network (see jest.safe.config.js).
const { validatePrivateCharterRequest } = require('../../src/modules/requests/private-charter.validation');
const { requestRecordData } = require('../../src/modules/requests/request-record');

const CITIES = {
  origin: { geonameId: 1273294, name: 'Delhi', label: 'Delhi, Delhi, India', countryCode: 'IN', timezone: 'Asia/Kolkata' },
  destination: { geonameId: 1811103, name: 'Deyang', label: 'Deyang, Sichuan, China', countryCode: 'CN', timezone: 'Asia/Shanghai' },
};
// Origin India (the request's `country`), destination China.
const newBody = (over = {}) => ({
  serviceKey: 'privatecharter', serviceType: 'Private Charter Air Ambulance Service',
  patientName: 'Maria Fernandez', patientAge: 61, patientGender: 'female', patientContact: '+971501234567', country: 'IN',
  origin: { geonameId: 1273294 }, destinationCountry: 'CN', destination: { geonameId: 1811103 },
  preferredDate: '2099-01-01', travelType: 'patient_transfer', criticalLevel: ['icu'], oxygenRequired: false, ...over,
});
const run = (body, cities = CITIES) => validatePrivateCharterRequest(body, { cities });

describe('newer format: country is the origin country, destinationCountry is independent', () => {
  it('accepts it and stores each city from its verified record', () => {
    const { fields, data } = run(newBody());
    expect(fields).toEqual({});
    expect(data).toMatchObject({
      country: 'IN', origin: 'Delhi, Delhi, India', originGeonameId: 1273294, originCityName: 'Delhi', originCountryCode: 'IN', originTimezone: 'Asia/Kolkata',
      destination: 'Deyang, Sichuan, China', destinationGeonameId: 1811103, destinationCityName: 'Deyang', destinationCountryCode: 'CN',
    });
    expect(data).not.toHaveProperty('originCountry');
    expect(data).not.toHaveProperty('destinationCountry');
  });

  it('the stored record uses only the existing columns', () => {
    expect(requestRecordData(1, run(newBody()).data)).toMatchObject({ country: 'IN', originCountryCode: 'IN', destinationCountryCode: 'CN' });
  });

  it('a separate originCountry is no longer accepted', () => {
    const { fields } = run(newBody({ originCountry: 'IN' }));
    expect(fields.originCountry).toBe('This field is not accepted for Private Charter requests.');
  });

  it.each([undefined])('destinationCountry absent keeps the older format', () => {
    expect(run(newBody({ destinationCountry: undefined })).fields).toEqual({});
  });
  it.each([null, ''])('destinationCountry %p is refused as required', (value) => {
    expect(run(newBody({ destinationCountry: value })).fields.destinationCountry).toBe('Destination country is required.');
  });
  it.each(['in', 'IND', 'ZZ', 1, true, ['IN'], {}])('refuses the destination country %p', (value) => {
    expect(run(newBody({ destinationCountry: value })).fields.destinationCountry).toMatch(/two-letter ISO 3166-1 code/);
  });

  it('refuses an origin city that is not in `country`, and only that', () => {
    const { fields } = run(newBody({ country: 'CN' }));
    expect(fields.origin).toMatch(/^Origin city is not in the selected country/);
    expect(fields).not.toHaveProperty('destination');
  });

  it('refuses a destination city that is not in destinationCountry, and only that', () => {
    const { fields } = run(newBody({ destinationCountry: 'IN' }));
    expect(fields.destination).toMatch(/^Destination city is not in the selected country/);
    expect(fields).not.toHaveProperty('origin');
  });

  it('swapping the two countries fails both cities', () => {
    expect(Object.keys(run(newBody({ country: 'CN', destinationCountry: 'IN' })).fields).sort()).toEqual(['destination', 'origin']);
  });

  it('a same-country transfer is accepted', () => {
    const cities = { ...CITIES, destination: { geonameId: 1275339, name: 'Mumbai', label: 'Mumbai, Maharashtra, India', countryCode: 'IN', timezone: 'Asia/Kolkata' } };
    expect(run(newBody({ destinationCountry: 'IN', destination: { geonameId: 1275339 } }), cities).fields).toEqual({});
  });

  it('an invalid `country` is still reported, with no misleading origin-city error', () => {
    const { fields } = run(newBody({ country: 'ZZ' }));
    expect(fields.country).toMatch(/ISO 3166-1/);
  });
});

describe('newer format: a manually typed city', () => {
  it('origin takes `country`, destination its own country; neither has a GeoNames id', () => {
    const { fields, data } = run(newBody({ origin: { name: 'Smallville' }, destination: { name: 'Karachi' }, destinationCountry: 'PK' }));
    expect(fields).toEqual({});
    expect(data).toMatchObject({
      origin: 'Smallville, India', originCountryCode: 'IN', destination: 'Karachi, Pakistan', destinationCountryCode: 'PK',
    });
    expect(data).not.toHaveProperty('originGeonameId');
    expect(data).not.toHaveProperty('destinationGeonameId');
  });

  it('a country sent with a typed city that differs from its field\'s country is refused, not replaced', () => {
    expect(run(newBody({ destination: { name: 'Karachi', countryCode: 'IN' }, destinationCountry: 'PK' })).fields.destination).toBe('Destination city must be in the selected country.');
    expect(run(newBody({ origin: { name: 'Smallville', countryCode: 'PK' } })).fields.origin).toBe('Origin city must be in the selected country.');
  });

  it('a typed origin still gets the "no past date" check', () => {
    expect(run(newBody({ origin: { name: 'Smallville' }, preferredDate: '2000-01-01' })).fields.preferredDate).toBe('Preferred date cannot be in the past.');
  });
});

describe('older app builds (no destinationCountry) keep the earlier rules', () => {
  const legacy = (over = {}) => { const b = newBody(over); delete b.destinationCountry; return b; };
  it('accepts a picked origin in any country, as before', () => {
    const { fields, data } = run(legacy({ country: 'AE' }));
    expect(fields).toEqual({});
    expect(data).toMatchObject({ country: 'AE', originCountryCode: 'IN', destinationCountryCode: 'CN' });
  });
  it('a typed origin falls back to the patient country, a typed destination to none', () => {
    expect(run(legacy({ country: 'AE', origin: { name: 'Smallville' }, destination: { name: 'Karachi' } })).data)
      .toMatchObject({ origin: 'Smallville, United Arab Emirates', originCountryCode: 'AE', destination: 'Karachi', destinationCountryCode: null });
  });
  it('the country is still required', () => {
    expect(run(newBody({ country: undefined })).fields.country).toBe('Country is required.');
  });
});
