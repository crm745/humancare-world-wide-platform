// Oxygen is asked as Yes / No everywhere. Commercial Airlines, Ground and the older "air" key used a switch before.
import { draftForService, oxygenLpmProblem } from '../requestForm';
import { validateAnswers } from '../draftSchema';

const fs = require('fs');
const path = require('path');
const read = (file) => fs.readFileSync(path.join(__dirname, '../..', file), 'utf8');
const step2 = read('app/request/step2.js');

describe('the question on Step 2', () => {
  test('is a required Yes / No, not a switch', () => {
    expect(step2).toContain("<FieldHeader title={t('req_oxygen_required')} required />");
    expect(step2).toContain("options={[{ value: 'yes', label: t('req_yes') }, { value: 'no', label: t('req_no') }]}");
    expect(step2).toContain("const onBoard = equipment.filter(([field]) => field !== 'equipOxygen');"); // only the Ventilator stays a switch
  });
  test('Continue is stopped until it is answered, for patient transport only', () => {
    expect(step2).toContain("['equipment', transport && typeof draft.equipOxygen !== 'boolean'],");
  });
});

describe('the answer', () => {
  test('starts unanswered', () => {
    expect(read('state/AppContext.js')).toContain('equipOxygen: null,');
  });
  test('the flow rate is asked only with Yes', () => {
    for (const equipOxygen of [null, false]) expect(oxygenLpmProblem({ service: 'ground', equipOxygen, oxygenLpm: '' })).toBeNull();
    expect(oxygenLpmProblem({ service: 'ground', equipOxygen: true, oxygenLpm: '' })).toBe('required');
  });
  test.each([[null], [true], [false]])('a saved draft holding %p restores', (equipOxygen) => {
    expect(validateAnswers('ground', { equipOxygen }, {})).toMatchObject({ ok: true, values: { equipOxygen } });
  });
  test('is kept when the service is changed between transport services', () => {
    const swapped = draftForService({ changingService: true, service: 'ground', equipOxygen: true, oxygenLpm: '' }, 'commercialair', {});
    expect(swapped.equipOxygen).toBe(true);
  });
});
