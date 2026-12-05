// Private Charter medical step: Organ Transfer disables Critical Level and Oxygen, reports are optional, the oxygen heading, and the Medical History focus style.
const fs = require('fs');
const path = require('path');
const {
  isOrganTransfer, asksCriticalAndOxygen, travelTypePatch, buildPrivateCharterPayload, needsDocument, MEDICAL_ANSWERS_CLEARED,
} = require('../privateCharter');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', '..', ...parts), 'utf8');
const i18n = JSON.parse(read('data', 'i18n.json'));

const base = { service: 'privatecharter', name: 'Maria Fernandez', age: '61', gender: 'Female', cc: '971', phone: '501234567', countryIso: 'AE', date: '2099-01-01', files: [] };
const patient = { ...base, travelType: 'patient_transfer', criticalLevel: ['icu'], oxygenRequired: true, oxygenFlowLpm: '4', desc: 'Post MI' };

describe('Travel type decides whether Critical Level and Oxygen are asked', () => {
  it('Patient Transfer asks both (enabled)', () => {
    expect(isOrganTransfer(patient)).toBe(false);
    expect(asksCriticalAndOxygen(patient)).toBe(true);
  });
  it('Organ Transfer does not (disabled)', () => {
    const organ = { ...patient, travelType: 'organ_transfer' };
    expect(isOrganTransfer(organ)).toBe(true);
    expect(asksCriticalAndOxygen(organ)).toBe(false);
  });
  it('only Private Charter is ever Organ Transfer (the generic "air" tile is Private Charter)', () => {
    expect(isOrganTransfer({ service: 'ground', travelType: 'organ_transfer' })).toBe(false);
    expect(isOrganTransfer({ service: 'air', travelType: 'organ_transfer' })).toBe(true);
  });
});

describe('Switching the travel type', () => {
  it('Patient -> Organ clears Critical Level, Oxygen and the flow rate', () => {
    expect(travelTypePatch(patient, 'organ_transfer')).toEqual({ travelType: 'organ_transfer', criticalLevel: [], oxygenRequired: null, oxygenFlowLpm: '' });
  });
  it('Organ -> Patient starts empty: nothing is restored', () => {
    const organ = { ...patient, ...travelTypePatch(patient, 'organ_transfer') };
    const back = { ...organ, ...travelTypePatch(organ, 'patient_transfer') };
    expect(back).toMatchObject({ travelType: 'patient_transfer', criticalLevel: [], oxygenRequired: null, oxygenFlowLpm: '' });
    expect(asksCriticalAndOxygen(back)).toBe(true);
  });
  it('Organ -> Patient clears even an answer that somehow got in meanwhile', () => {
    expect(travelTypePatch({ ...base, travelType: 'organ_transfer', criticalLevel: ['icu'], oxygenRequired: false }, 'patient_transfer')).toEqual({ travelType: 'patient_transfer', ...MEDICAL_ANSWERS_CLEARED });
  });
  it('choosing the same type, or a first Patient Transfer, keeps what was answered', () => {
    expect(travelTypePatch(patient, 'patient_transfer')).toEqual({ travelType: 'patient_transfer' });
    expect(travelTypePatch({ ...base, travelType: '', criticalLevel: ['icu'] }, 'patient_transfer')).toEqual({ travelType: 'patient_transfer' });
  });
});

describe('The request body', () => {
  it('Patient Transfer sends Critical Level and Oxygen as before', () => {
    expect(buildPrivateCharterPayload(patient)).toMatchObject({ travelType: 'patient_transfer', criticalLevel: ['icu'], oxygenRequired: true, oxygenFlowLpm: 4 });
    expect(buildPrivateCharterPayload({ ...patient, oxygenRequired: false })).toMatchObject({ oxygenRequired: false });
    expect(buildPrivateCharterPayload({ ...patient, oxygenRequired: false })).not.toHaveProperty('oxygenFlowLpm', 4);
  });
  it('Organ Transfer sends none of the three keys, even from stale draft values, and invents nothing', () => {
    const body = buildPrivateCharterPayload({ ...patient, travelType: 'organ_transfer' });
    expect(body.travelType).toBe('organ_transfer');
    for (const key of ['criticalLevel', 'oxygenRequired', 'oxygenFlowLpm']) expect(body).not.toHaveProperty(key);
    expect(body.description).toBe('Post MI'); // Medical History is still sent
  });
  it('Organ Transfer after the switch has nothing to send either', () => {
    const organ = { ...patient, ...travelTypePatch(patient, 'organ_transfer') };
    expect(Object.keys(buildPrivateCharterPayload(organ))).not.toEqual(expect.arrayContaining(['criticalLevel']));
  });
});

describe('Medical reports are optional', () => {
  it('Continue and Submit never need one, for Private Charter or anything else', () => {
    for (const service of ['privatecharter', 'air', 'ground', 'commercialair', 'mortal', 'homecare', 'marine', 'medvalue']) expect(needsDocument({ service, files: [] })).toBe(false);
  });
  it('a report that is attached changes nothing about how it is sent: the same upload path and the same file checks', () => {
    const review = read('app', 'request', 'review.js');
    expect(review).toContain('sendWithDocuments(() => buildPrivateCharterPayload(charterDraft))');
    const fields = read('components', 'request', 'fields.js');
    expect(fields).toContain('vetReportFile(file, { charter: charterFormats');
    expect(fields).toContain("toast(t('req_file_type'))");
    expect(fields).toContain("toast(t('req_file_big'))");
  });
  it('the payload is the same with or without a report (files are not part of the body)', () => {
    expect(buildPrivateCharterPayload({ ...patient, files: [{ uri: 'a', name: 'r.pdf' }] })).toEqual(buildPrivateCharterPayload(patient));
  });
});

describe('Step 2 wiring', () => {
  const step2 = read('app', 'request', 'step2.js');
  const step1 = read('app', 'request', 'step1.js');
  const fields = read('components', 'request', 'fields.js');

  it('the travel type is chosen through travelTypePatch (which clears the medical answers)', () => {
    expect(step1).toContain('updateDraft(travelTypePatch(draft, travelType))');
  });
  it('Organ Transfer disables both fields, drops their validation and keeps them on the page', () => {
    expect(step2).toContain('const organ = charter && isOrganTransfer(draft);');
    expect(step2).toContain("label={t('req_critical_level')} disabled={organ}");
    expect(step2).toContain("label={t('req_oxygen_require_charter')} disabled={organ}");
    expect(step2).toContain("['critical', !organ && !orderedCriticalLevels(draft.criticalLevel).length]");
    expect(step2).toMatch(/\['oxygen', !organ && \(/);
    expect(step2).toContain('{!organ && draft.oxygenRequired === true && (');
  });
  it('Medical History and the reports are not disabled', () => {
    expect(step2).not.toMatch(/<DescriptionInput[^>]*disabled/);
    expect(step2).not.toMatch(/<ReportTiles[^>]*disabled/);
  });
  it('the Private Charter form no longer has a document problem', () => {
    const start = step2.indexOf('const problems = charter ? [');
    expect(step2.slice(start, step2.indexOf('] : [', start))).not.toContain("'files'");
  });
  it('a disabled ChoiceChips cannot be pressed, looks disabled and says so to screen readers', () => {
    expect(fields).toContain('if (disabled) return;');
    expect(fields).toContain('disabled={disabled}');
    expect(fields).toContain("'border-field bg-input opacity-50'");
    expect(fields).toContain('disabled: !!disabled');
  });
  it('the other services keep the shared Oxygen Required heading', () => {
    expect(step2).toContain("<FieldHeader title={t('req_oxygen_required')} required />");
    expect(step2.match(/req_oxygen_required/g).length).toBe(3);
    expect(step2.split("t('req_oxygen_require_charter')").length - 1).toBe(2);
  });
});

describe('Oxygen Require heading in all six languages', () => {
  const langs = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
  it('exists in every language, is not empty, and leaves the shared key alone', () => {
    const seen = new Set();
    for (const lang of langs) {
      const text = i18n[lang].req_oxygen_require_charter;
      expect({ lang, ok: typeof text === 'string' && text.trim().length > 0 }).toEqual({ lang, ok: true });
      seen.add(text);
      expect(i18n[lang].req_oxygen_required).toBeTruthy();
    }
    expect(seen.size).toBe(6);
    expect(i18n.EN.req_oxygen_require_charter).toBe('Oxygen Require');
    expect(i18n.EN.req_oxygen_required).toBe('Oxygen Required');
  });
});

describe('Medical History focus style', () => {
  const step2 = read('app', 'request', 'step2.js');
  it('removes the browser outline and Safari inset shadow on web only, for the Private Charter field only', () => {
    expect(step2).toContain("outlineStyle: 'none'");
    expect(step2).toContain("WebkitAppearance: 'none'");
    expect(step2).toContain("boxShadow: 'none'");
    expect(step2).toContain("Platform.select({ web:");
    expect(step2).toContain('onFocusChange={charter ? setDescFocused : undefined}');
    expect(step2).toContain('onFocusChange ? BARE_INPUT : null');
  });
  it('keeps a visible focus indicator: the rounded box takes the primary border while focused', () => {
    expect(step2).toContain("charter && descFocused ? 'border-primary' : 'border-field'");
    expect(step2).toContain('rounded-2xl border-[1.5px]');
  });
  it('still goes through the form focus handling, so typing and the keyboard behave as before', () => {
    expect(step2).toContain('useFormInput({ multiline: true, onFocus:');
    expect(step2).toContain("{...form}");
  });
  it('no global focus rule was added', () => {
    expect(read('..', 'global.css')).not.toMatch(/outline|:focus/);
  });
});

describe('The review screen never shows stale medical answers on Organ Transfer', () => {
  const { reviewView } = require('../reviewView');
  const t = (key) => key;
  const svc = { key: 'privatecharter', title: 'Private Charter Air Ambulance Service' };
  const stale = { ...patient, travelType: 'organ_transfer' }; // an older draft: organ transfer, but with answers still in it

  it('Organ Transfer: no Critical Level, no Oxygen, no old flow rate', () => {
    const v = reviewView(stale, svc, t);
    expect(v.medical.criticalLevel).toBe('');
    expect(v.medical.oxygen).toBe('');
    expect(JSON.stringify(v)).not.toMatch(/LPM/);
  });
  it('Organ Transfer still shows Medical History', () => {
    expect(JSON.stringify(reviewView(stale, svc, t))).toContain('Post MI');
  });
  it('Patient Transfer keeps showing both', () => {
    const v = reviewView(patient, svc, t);
    expect(v.medical.criticalLevel).not.toBe('');
    expect(v.medical.oxygen).toMatch(/4 LPM/);
  });
  it('the draft itself is left as saved (backward compatible); it is only never shown or sent', () => {
    expect(stale.criticalLevel).toEqual(['icu']);
    expect(buildPrivateCharterPayload(stale)).not.toHaveProperty('criticalLevel');
  });
});
