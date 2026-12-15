/* global describe, it, expect, __dirname */
// Air Ambulance (Private Charter) -> Travel type "Organ Transfer": Critical Level and Oxygen Required are not asked and never sent,
// "Medical History" reads "Organ / Transplant Details" and "Medical reports" reads "Supporting Documents" (the same fields, the same
// API names). Patient Transfer keeps every field and label it had. The payload is checked against the REAL backend validator.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  ORGAN_TRANSFER, isOrganTransfer, asksClinicalNeeds, buildPrivateCharterPayload, needsDocument,
} = require('../privateCharter');
const { reviewView } = require('../reviewView');

const i18n = JSON.parse(fs.readFileSync(path.join(__dirname, '../../data/i18n.json'), 'utf8'));
const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n');
const backendDir = path.resolve(__dirname, '..', '..', '..', '..', '..', 'backend');
const LANGS = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const t = (key) => (i18n.EN && i18n.EN[key]) || key;

function validate(body) {
  const script = `
    const { validatePrivateCharterRequest } = require('./src/modules/requests/private-charter.validation');
    const { ROWS } = require('./tests/fixtures/geo-cities');
    const city = (id) => { const c = ROWS.find((r) => r.geonameId === id); return c && { geonameId: c.geonameId, name: c.name, label: c.name, countryCode: c.countryCode, timezone: c.timezone }; };
    const b = JSON.parse(require('fs').readFileSync(0, 'utf8'));
    const ref = (v) => (v && typeof v === 'object' ? city(v.geonameId) : undefined);
    const { fields, data } = validatePrivateCharterRequest(b, { cities: { origin: ref(b.origin), destination: ref(b.destination) } });
    console.log(JSON.stringify({ fields, data }));`;
  const out = spawnSync(process.execPath, ['-e', script], { cwd: backendDir, encoding: 'utf8', input: JSON.stringify(body) });
  if (out.status !== 0) throw new Error(`backend validator failed to run: ${out.stderr}`);
  return JSON.parse(out.stdout);
}

// Dummy data only.
const MUMBAI = { geonameId: 1275339, name: 'Mumbai', label: 'Mumbai, Maharashtra, India', countryCode: 'IN' };
const DUBAI = { geonameId: 292223, name: 'Dubai', label: 'Dubai, United Arab Emirates', countryCode: 'AE' };
const FILE = { uri: 'file:///x/consent.pdf', name: 'consent.pdf', mimeType: 'application/pdf', size: 1024 };
const draft = (over = {}) => ({
  service: 'air', name: 'Test Patient', age: '45', gender: 'Female', location: MUMBAI.label, originCity: MUMBAI,
  dest: DUBAI.label, destCity: DUBAI, country: 'United Arab Emirates', countryIso: 'AE', cc: '+971', phoneCountry: 'AE', phone: '50 123 4567',
  date: '2099-01-01', travelType: 'patient_transfer', desc: 'Post-angioplasty', criticalLevel: ['icu'],
  oxygenRequired: true, oxygenFlowLpm: '4', files: [FILE], ...over,
});
const organ = (over = {}) => draft({ travelType: ORGAN_TRANSFER, desc: 'Kidney; retrieval 06:00, transplant by 14:00', ...over });
const wire = (d) => JSON.parse(JSON.stringify(buildPrivateCharterPayload(d)));

describe('which questions are asked', () => {
  it('Organ Transfer on the Air Ambulance (Private Charter) form does not ask Critical Level or Oxygen', () => {
    expect(isOrganTransfer(organ())).toBe(true);
    expect(asksClinicalNeeds(organ())).toBe(false);
  });
  it('Patient Transfer, and a form with no travel type chosen yet, still ask both', () => {
    expect(isOrganTransfer(draft())).toBe(false);
    expect(asksClinicalNeeds(draft())).toBe(true);
    expect(asksClinicalNeeds(draft({ travelType: '' }))).toBe(true);
  });
  it('no other service is affected', () => {
    for (const service of ['ground', 'commercialair', 'mortal', 'tele']) {
      expect(isOrganTransfer({ service, travelType: ORGAN_TRANSFER })).toBe(false);
      expect(asksClinicalNeeds({ service })).toBe(false);
    }
  });
  it('the supporting document is still required, as the medical report was', () => {
    expect(needsDocument(organ({ files: [] }))).toBe(true);
    expect(needsDocument(organ())).toBe(false);
  });
});

describe('what is sent', () => {
  it('Organ Transfer sends no Critical Level or Oxygen, even when the draft still holds Patient Transfer answers', () => {
    const body = wire(organ({ criticalLevel: ['icu', 'ward'], oxygenRequired: true, oxygenFlowLpm: '6' }));
    for (const gone of ['criticalLevel', 'oxygenRequired', 'oxygenFlowLpm']) expect(body).not.toHaveProperty(gone);
    // The details keep their API name.
    expect(body).toMatchObject({ travelType: 'organ_transfer', description: 'Kidney; retrieval 06:00, transplant by 14:00', serviceKey: 'privatecharter' });
  });
  it('the backend accepts an Organ Transfer without them and stores none', () => {
    const { fields, data } = validate(wire(organ({ criticalLevel: [], oxygenRequired: null, oxygenFlowLpm: '' })));
    expect(fields).toEqual({});
    expect(data.description).toBe('Kidney; retrieval 06:00, transplant by 14:00');
    for (const gone of ['criticalLevel', 'oxygenRequired', 'oxygenFlowLpm']) expect(data).not.toHaveProperty(gone);
  });
  it('Patient Transfer sends exactly what it did, and the backend still requires both', () => {
    expect(wire(draft())).toMatchObject({ travelType: 'patient_transfer', description: 'Post-angioplasty', criticalLevel: ['icu'], oxygenRequired: true, oxygenFlowLpm: 4 });
    expect(validate(wire(draft())).fields).toEqual({});
    const { fields } = validate(wire(draft({ criticalLevel: [], oxygenRequired: null })));
    expect(fields.criticalLevel).toBeTruthy();
    expect(fields.oxygenRequired).toBeTruthy();
  });
});

describe('Step 2 of the form', () => {
  const src = read('app/request/step2.js');
  it('Critical Level and Oxygen Required are drawn only when asked (no disabled or empty version)', () => {
    expect(src).toMatch(/\{clinical && \(\n\s*<Anchor id="critical">/);
    expect(src).toMatch(/\{clinical && \(\n\s*<Anchor id="oxygen">/);
    expect(src).not.toMatch(/\{charter && \(\n\s*<Anchor id="(critical|oxygen)">/);
    expect(src).toContain('const clinical = asksClinicalNeeds(draft);');
  });
  it('neither blocks Next on an Organ Transfer', () => {
    expect(src).toContain("['critical', clinical && !orderedCriticalLevels(draft.criticalLevel).length]");
    expect(src).toMatch(/\['oxygen', clinical && \(/);
  });
  it('the details and the upload keep their fields, with the Organ Transfer labels', () => {
    expect(src).toContain("organ ? 'req_organ_details' : charter ? 'req_medical_history'");
    expect(src).toContain("organ ? 'req_organ_details_placeholder' : charter ? 'req_medical_history_charter_placeholder'");
    expect(src).toContain("t(mortal ? 'req_documents' : organ ? 'req_supporting_documents' : 'req_reports')");
    expect(src).toContain('value={draft.desc} onChangeText={(desc) => updateDraft({ desc })}');
    expect(src).toContain('files={draft.files} onChange={(files) => updateDraft({ files })}');
  });
});

describe('the review step', () => {
  const svc = { key: 'privatecharter', title: 'Private Charter Air Ambulance Service' };
  it('Organ Transfer: the details under "Organ / Transplant Details", no Critical Level or Oxygen, files as Supporting document', () => {
    const v = reviewView(organ({ criticalLevel: ['icu'], oxygenRequired: true, oxygenFlowLpm: '4' }), svc, t);
    expect(v.medical.conditionLabel).toBe('Organ / Transplant Details');
    expect(v.medical.condition).toBe('Kidney; retrieval 06:00, transplant by 14:00');
    expect(v.medical.criticalLevel).toBe('');
    expect(v.medical.oxygen).toBe('');
    expect(v.documents[0].meta).toMatch(/^Supporting document · PDF/);
  });
  it('Patient Transfer is unchanged', () => {
    const v = reviewView(draft(), svc, t);
    expect(v.medical.conditionLabel).toBe('Medical History');
    expect(v.medical.criticalLevel).toBe('ICU');
    expect(v.medical.oxygen).toBe('Yes, 4 LPM');
    expect(v.documents[0].meta).toMatch(/^Medical report · PDF/);
  });
});

describe('translations', () => {
  const KEYS = ['req_organ_details', 'req_organ_details_placeholder', 'req_supporting_documents'];
  it('every language has the three texts', () => {
    expect(Object.keys(i18n)).toEqual(expect.arrayContaining(LANGS));
    for (const lang of LANGS) for (const key of KEYS) expect({ lang, key, ok: typeof i18n[lang][key] === 'string' && i18n[lang][key].trim().length > 0 }).toEqual({ lang, key, ok: true });
  });
  it('English reads as approved', () => {
    expect(i18n.EN.req_organ_details).toBe('Organ / Transplant Details');
    expect(i18n.EN.req_supporting_documents).toBe('Supporting Documents');
  });
  it('the other languages are translated, not English copies', () => {
    for (const lang of LANGS.filter((l) => l !== 'EN')) for (const key of KEYS) expect({ lang, key, same: i18n[lang][key] === i18n.EN[key] }).toEqual({ lang, key, same: false });
  });
  it('Arabic is written in Arabic script (laid out right to left like the rest of the form)', () => {
    for (const key of KEYS) expect(i18n.AR[key]).toMatch(/[؀-ۿ]/);
  });
  it('the Patient Transfer labels are unchanged', () => {
    expect(i18n.EN.req_medical_history).toBe('Medical History');
    expect(i18n.EN.req_reports).toBe('Medical reports');
    expect(i18n.EN.req_critical_level).toBe('Critical Level');
  });
});

describe('the submitted request details', () => {
  const V = require('../requestDetailsView');
  const { translate } = require('../translate');
  const tr = (lang) => (key, values) => translate(i18n, lang, key, values);
  // Made-up requests, in the shapes the API returns.
  const submitted = {
    id: 7, referenceNumber: 'REQ-2001', serviceType: 'Private Charter Air Ambulance Service', serviceKey: 'privatecharter', status: 'submitted',
    patientName: 'Test Patient', patientAge: 45, patientGender: 'female', patientContact: '+971501234567', country: 'AE',
    origin: 'Mumbai, India', destination: 'Dubai, United Arab Emirates', preferredDate: '2099-01-01T00:00:00.000Z', createdAt: '2026-12-12T09:30:00.000Z',
    travelType: 'patient_transfer', description: 'Post-angioplasty', criticalLevel: ['icu'], oxygenRequired: true, oxygenFlowLpm: 4,
    urgency: null, mobility: null, equipOxygen: null, equipVentilator: null, careLevel: null, case: null,
  };
  const withCaseDocs = (request) => ({ ...request, case: { id: 3, status: 'submitted', stageEvents: [], documents: [
    { id: 1, type: 'Medical Report', name: 'consent.pdf', fileSizeBytes: 1258291, uploadedAt: '2026-12-12T09:30:00.000Z' },
    { id: 2, type: null, name: 'crossmatch.png', fileSizeBytes: 655360, uploadedAt: '2026-12-12T09:31:00.000Z' },
  ] } });
  const withReviewDocs = (request) => ({ ...request, reviewStatus: 'changes_requested', requestDocuments: [
    { id: 5, originalName: 'consent.pdf', sizeBytes: 2048, uploadedAt: '2026-12-12T08:00:00.000Z', replacesId: null, supersededAt: null, scanStatus: 'clean', reviewStatus: 'rejected', rejectionReason: 'Blurred' },
  ] });
  const organSubmitted = { ...submitted, travelType: 'organ_transfer', description: 'Kidney; retrieval 06:00', criticalLevel: null, oxygenRequired: null, oxygenFlowLpm: null };

  it('Organ Transfer: "Organ / Transplant Details" with the stored text', () => {
    const v = V.detailsView(organSubmitted, tr('EN'));
    expect(v.medical.conditionLabel).toBe('Organ / Transplant Details');
    expect(v.medical.condition).toBe('Kidney; retrieval 06:00');
    expect(v.medical.criticalLevel).toBe('');
    expect(v.medical.oxygen).toBe('');
  });
  it('Patient Transfer keeps "Medical History" and its answers', () => {
    const v = V.detailsView(submitted, tr('EN'));
    expect(v.medical.conditionLabel).toBe('Medical History');
    expect(v.medical.criticalLevel).toBe('ICU');
    expect(v.medical.oxygen).toBe('Yes, 4 LPM');
  });
  it('an older Organ Transfer that still holds Critical Level and Oxygen shows them as stored, under the new label', () => {
    const v = V.detailsView({ ...organSubmitted, criticalLevel: ['icu', 'ward'], oxygenRequired: false }, tr('EN'));
    expect(v.medical.conditionLabel).toBe('Organ / Transplant Details');
    expect(v.medical.criticalLevel).toBe('ICU, Ward');
    expect(v.medical.oxygen).toBe('No');
  });
  it('Organ Transfer files read "Supporting document" and still open, with the same rows, sizes and dates', () => {
    const rows = V.documentRows(withCaseDocs(organSubmitted), tr('EN'));
    expect(rows.map((r) => [r.id, r.openable, r.meta])).toEqual([
      [1, true, 'Supporting document · PDF · 1.2 MB · 12 Dec'],
      [2, true, 'Supporting document · PNG · 640 KB · 12 Dec'],
    ]);
    const review = V.documentRows(withReviewDocs(organSubmitted), tr('EN'));
    expect(review[0]).toMatchObject({ id: 5, openable: false, status: 'rejected', reason: 'Blurred' });
    expect(review[0].meta).toMatch(/^Supporting document · PDF/);
  });
  it('Patient Transfer files keep "Medical report" and open exactly as before', () => {
    const rows = V.documentRows(withCaseDocs(submitted), tr('EN'));
    expect(rows.map((r) => [r.id, r.openable, r.meta])).toEqual([
      [1, true, 'Medical report · PDF · 1.2 MB · 12 Dec'],
      [2, true, 'Medical report · PNG · 640 KB · 12 Dec'],
    ]);
    expect(V.documentRows(withReviewDocs(submitted), tr('EN'))[0].meta).toMatch(/^Medical report · PDF/);
  });
  it('only a Private Charter request is an Organ Transfer, and another document type keeps its own label', () => {
    expect(V.isOrganTransferRequest(organSubmitted)).toBe(true);
    expect(V.isOrganTransferRequest(submitted)).toBe(false);
    expect(V.isOrganTransferRequest({ ...organSubmitted, serviceKey: 'ground' })).toBe(false);
    expect(V.isOrganTransferRequest(null)).toBe(false);
    const cert = { ...organSubmitted, case: { id: 3, status: 'submitted', stageEvents: [], documents: [{ id: 9, type: 'Death Certificate', name: 'x.pdf' }] } };
    expect(V.documentRows(cert, tr('EN'))[0].meta).toMatch(/^Death certificate/);
  });
  it('the labels are translated in all six languages (the keys the form already uses)', () => {
    for (const lang of LANGS) {
      const v = V.detailsView(withCaseDocs(organSubmitted), tr(lang));
      expect(v.medical.conditionLabel).toBe(i18n[lang].req_organ_details);
      expect(v.documents[0].meta.startsWith(i18n[lang].lbl_supporting_document)).toBe(true);
      expect(typeof i18n[lang].lbl_supporting_document === 'string' && i18n[lang].lbl_supporting_document.length > 0).toBe(true);
    }
  });
});
