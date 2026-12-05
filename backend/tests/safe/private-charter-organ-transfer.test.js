// Private Charter: Critical Level and Oxygen are required for Patient Transfer, optional (never defaulted) for Organ Transfer.
// Pure: no database, no network (see jest.safe.config.js).
const { validatePrivateCharterRequest } = require('../../src/modules/requests/private-charter.validation');
const { requestRecordData } = require('../../src/modules/requests/request-record');

const CITIES = {
  origin: { geonameId: 1273294, name: 'Delhi', label: 'Delhi, Delhi, India', countryCode: 'IN', timezone: 'Asia/Kolkata' },
  destination: { geonameId: 1811103, name: 'Deyang', label: 'Deyang, Sichuan, China', countryCode: 'CN', timezone: 'Asia/Shanghai' },
};
const body = (over = {}) => ({
  serviceKey: 'privatecharter', serviceType: 'Private Charter Air Ambulance Service',
  patientName: 'Maria Fernandez', patientAge: 61, patientGender: 'female', patientContact: '+971501234567', country: 'IN',
  origin: { geonameId: 1273294 }, destinationCountry: 'CN', destination: { geonameId: 1811103 },
  preferredDate: '2099-01-01', travelType: 'patient_transfer', criticalLevel: ['icu'], oxygenRequired: false, ...over,
});
const run = (over) => {
  const b = body(over);
  for (const key of Object.keys(b)) if (b[key] === undefined) delete b[key];
  return validatePrivateCharterRequest(b, { cities: CITIES });
};

describe('Patient Transfer keeps the existing rules', () => {
  it('is valid with Critical Level and Oxygen', () => {
    expect(run().fields).toEqual({});
  });
  it.each([undefined, [], ''])('requires Critical Level (%p)', (value) => {
    expect(run({ criticalLevel: value }).fields.criticalLevel).toBe('Select at least one critical level.');
  });
  it.each([undefined, null])('requires the Oxygen boolean (%p)', (value) => {
    expect(run({ oxygenRequired: value }).fields.oxygenRequired).toBe('Oxygen required is required.');
  });
  it('requires the flow rate with Oxygen Yes', () => {
    expect(run({ oxygenRequired: true }).fields.oxygenFlowLpm).toMatch(/required when oxygen is required/);
  });
});

describe('Organ Transfer', () => {
  const organ = { travelType: 'organ_transfer', criticalLevel: undefined, oxygenRequired: undefined };

  it('accepts a missing Critical Level and a missing Oxygen value', () => {
    expect(run(organ).fields).toEqual({});
  });
  it('accepts an empty Critical Level list', () => {
    expect(run({ ...organ, criticalLevel: [] }).fields).toEqual({});
  });
  it('stores no fabricated defaults', () => {
    const { data } = run(organ);
    expect(data).not.toHaveProperty('criticalLevel');
    expect(data).not.toHaveProperty('oxygenRequired');
    expect(data).not.toHaveProperty('oxygenFlowLpm');
    const record = requestRecordData(1, data);
    expect(record.criticalLevel).toBeNull();
    expect(record.oxygenRequired).toBeNull(); // not false: "no answer" is not "no oxygen"
    expect(record.oxygenFlowLpm).toBeNull();
  });
  it('still checks Critical Level and Oxygen when they are sent', () => {
    expect(run({ ...organ, criticalLevel: ['nope'] }).fields.criticalLevel).toMatch(/must only contain/);
    expect(run({ ...organ, oxygenRequired: 'yes' }).fields.oxygenRequired).toBe('Oxygen required must be true or false.');
    expect(run({ ...organ, oxygenRequired: true }).fields.oxygenFlowLpm).toMatch(/required when oxygen is required/);
  });
  it('refuses a flow rate with no oxygen answer', () => {
    expect(run({ ...organ, oxygenFlowLpm: 5 }).fields.oxygenFlowLpm).toMatch(/must not be sent/);
  });
  it('the other fields stay required', () => {
    expect(run({ ...organ, patientName: undefined }).fields.patientName).toBe('Patient name is required.');
  });
});

describe('any other travel type keeps the existing rules', () => {
  it.each([undefined, '', 'tourism'])('travel type %p still requires Critical Level and Oxygen', (travelType) => {
    const { fields } = run({ travelType, criticalLevel: undefined, oxygenRequired: undefined });
    expect(fields.criticalLevel).toBe('Select at least one critical level.');
    expect(fields.oxygenRequired).toBe('Oxygen required is required.');
  });
});
