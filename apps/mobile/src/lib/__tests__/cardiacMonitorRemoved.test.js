/* global describe, test, expect, __dirname */
// The "Cardiac monitor" item of Required on board was removed from the app: it is not offered, not drafted, not sent and not shown. Cardiac MEDICINE (care levels,
// the medical condition text, the Cardiology specialty) is untouched.
const fs = require('fs');
const path = require('path');
const I18N = require('../../data/i18n.json');
const { EQUIPMENT_OPTIONS } = require('../../data/mock');
const { equipmentOptionsFor, draftForService } = require('../requestForm');
const { reviewView, fieldsFor } = require('../reviewView');
const { equipmentView } = require('../requestDetailsView');
const { draftKeysFor, pickAnswers, DRAFT_SERVICES } = require('../draftSchema');
const { MVT_SPECIALTIES } = require('../medicalValueTravel');
const { translate } = require('../translate');

const SRC = path.join(__dirname, '..', '..');
const t = (key, values) => translate(I18N, 'EN', key, values);
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === '__tests__' ? [] : walk(full);
  return /\.(js|json)$/.test(entry.name) ? [full] : [];
});
const TRANSPORT = ['air', 'privatecharter', 'commercialair', 'ground', 'hospital'];

describe('Cardiac monitor is gone', () => {
  test('no app source or data file names the field, its draft key or its translation key', () => {
    // (whole words: the condition example's "continuous cardiac monitoring" is medical text, not the removed item)
    const found = walk(SRC).filter((file) => /equipCardiac|equip_cardiac|\bcardiac monitor\b/i.test(fs.readFileSync(file, 'utf8'))).map((file) => path.relative(SRC, file));
    expect(found).toEqual([]);
  });
  test('no language has its label', () => {
    for (const [lang, words] of Object.entries(I18N)) expect({ lang, has: 'equip_cardiac_monitor' in words }).toEqual({ lang, has: false });
  });
  test('Required on board offers Oxygen and (where it did) the Ventilator only', () => {
    expect(EQUIPMENT_OPTIONS.map(([field, apiField]) => [field, apiField])).toEqual([['equipOxygen', 'equipOxygen'], ['equipVentilator', 'equipVentilator']]);
    for (const service of TRANSPORT) {
      expect(equipmentOptionsFor(service, EQUIPMENT_OPTIONS).map(([field]) => field).filter((f) => !['equipOxygen', 'equipVentilator'].includes(f))).toEqual([]);
    }
    expect(equipmentOptionsFor('commercialair', EQUIPMENT_OPTIONS).map(([field]) => field)).toEqual(['equipOxygen']);
    expect(equipmentOptionsFor('ground', EQUIPMENT_OPTIONS).map(([field]) => field)).toEqual(['equipOxygen']);
  });
  test('no service drafts it or lists it as a collected field; an old saved draft loses it', () => {
    for (const service of DRAFT_SERVICES) expect(draftKeysFor(service)).not.toContain('equipCardiac');
    for (const service of TRANSPORT) expect(fieldsFor(service)).not.toHaveProperty('equipCardiac');
    expect(pickAnswers('air', { equipCardiac: true, equipOxygen: true })).not.toHaveProperty('equipCardiac');
    const swapped = draftForService({ changingService: true, service: 'air', name: 'Asha' }, 'ground', { service: '' });
    expect(swapped).not.toHaveProperty('equipCardiac');
  });
  test('the request body is built without it', () => {
    const review = fs.readFileSync(path.join(SRC, 'app', 'request', 'review.js'), 'utf8');
    expect(review).toContain('equipOxygen: d.equipOxygen,');
    expect(review).not.toMatch(/equipCardiac/);
  });
  test('a value left in a draft or returned for an older request is not shown', () => {
    const draft = { service: 'air', equipOxygen: false, equipCardiac: true, equipVentilator: false, care: [], files: [] };
    expect(reviewView(draft, { key: 'air', title: 'x' }, t).medical.equipment).toBe(null);
    expect(equipmentView({ equipOxygen: true, equipCardiacMonitor: true, equipVentilator: false }, t)).toEqual({ items: ['Oxygen'], none: false });
    expect(equipmentView({ equipCardiacMonitor: true }, t)).toBeNull();
  });
});

describe('cardiac medicine is untouched', () => {
  test('the ECMO critical level, the condition example and the Cardiology specialty are still there', () => {
    for (const words of Object.values(I18N)) {
      expect(words.crit_ecmo).toBeTruthy();
      expect(words.req_condition_placeholder).toBeTruthy();
    }
    expect(I18N.EN.req_condition_placeholder).toMatch(/cardiac monitoring/);
    expect(MVT_SPECIALTIES).toContain('Cardiology and Cardiac Surgery');
  });
});
