/* global describe, test, expect, __dirname */
// Localization remediation, phase 2 (the MEDIUM findings of the six-language audit): the document upload and review words, the date pickers' Done button, file sizes,
// and the city search messages outside Private Charter. Display only: statuses, keys, stored values, sizes and every request stay as they were.
const fs = require('fs');
const path = require('path');
const I18N = require('../../data/i18n.json');
const { translate } = require('../translate');
const { formatFileSizeText } = require('../fileSizeText');
const { formatSize, historyRows } = require('../documentHistoryView');
const { formatFileSize } = require('../documentsView');
const { documentHistory, reviewPill, reviewBanner, DOCUMENT_STATUS } = require('../requestDocuments');
const DT = require('../documentText');
const { cityErrorText } = require('../cityMessages');
const { describeCityError } = require('../citySearch');
const { setCountryLanguage } = require('../countryNames');

const CODES = ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN'];
const OTHERS = CODES.filter((c) => c !== 'EN');
const SRC = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8');
const tFor = (lang) => (key, values) => translate(I18N, lang, key, values);
const placeholders = (s) => [...String(s).matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]).sort().join(',');

const NEW_KEYS = [
  'rv_pill_awaiting_documents', 'rv_pill_changes_requested', 'rv_pill_in_review', 'rv_pill_approved',
  'rv_banner_awaiting_documents', 'rv_banner_changes_requested', 'rv_banner_in_review', 'rv_banner_approved',
  'doc_status_checking', 'doc_status_awaiting_review', 'doc_status_approved', 'doc_status_rejected', 'doc_status_unsafe', 'doc_status_scan_failed', 'doc_status_rejected_old',
  'doc_guidance_unsafe', 'doc_guidance_scan_failed', 'doc_unnamed', 'dh_replaces', 'dh_replaced_by',
  'ad_upload', 'ad_upload_replacement', 'ad_upload_files_one', 'ad_upload_files_other', 'ad_send_requested_title', 'ad_files', 'ad_new_file', 'ad_approved_send_below', 'ad_requested_on',
  'size_kb', 'size_mb',
];

describe('the new keys exist in all six languages with the same placeholders', () => {
  test.each(NEW_KEYS)('%s', (key) => {
    for (const lang of CODES) {
      expect(typeof I18N[lang][key]).toBe('string');
      expect(placeholders(I18N[lang][key])).toBe(placeholders(I18N.EN[key]));
    }
    // the units are the international symbols in German, Japanese and Chinese; every other new value is really translated
    if (!['size_kb', 'size_mb'].includes(key)) for (const lang of OTHERS) expect(I18N[lang][key]).not.toBe(I18N.EN[key]);
  });
  test('every English text is the same as the English the app already showed (English is unchanged)', () => {
    for (const [status, value] of Object.entries(DOCUMENT_STATUS)) expect(I18N.EN[DT.DOCUMENT_STATUS_KEYS[status]]).toBe(value.label);
    for (const status of ['awaiting_documents', 'changes_requested', 'in_review', 'approved']) {
      const request = { reviewStatus: status, status: 'submitted' };
      expect(I18N.EN[DT.REVIEW_PILL_KEYS[status]]).toBe(reviewPill(request).label);
      expect(I18N.EN[DT.REVIEW_BANNER_KEYS[status]]).toBe(reviewBanner(request).title);
    }
  });
});

describe('date pickers: the Done button', () => {
  test.each(['app/request/step1.js', 'components/request/MortalDateField.js', 'components/request/VisitDateField.js'])('%s says t(\'lbl_done\')', (file) => {
    const source = read(file);
    expect(source).toContain("<Text className=\"font-inter-bold text-[15px] text-white\">{t('lbl_done')}</Text>");
    expect(source).not.toMatch(/text-white">Done</);
  });
  test('lbl_done is translated in every language', () => {
    for (const lang of OTHERS) expect(I18N[lang].lbl_done).not.toBe('Done');
  });
});

describe('file sizes', () => {
  test('the same numbers in every language; only the unit and the decimal mark follow it', () => {
    expect(formatFileSizeText(43 * 1024, 'EN')).toBe('43 KB');
    expect(formatFileSizeText(1.44 * 1024 * 1024, 'EN')).toBe('1.4 MB');
    expect(formatFileSizeText(1.44 * 1024 * 1024, 'DE')).toBe('1,4 MB');
    expect(formatFileSizeText(43 * 1024, 'HI')).toBe('43 केबी');
    expect(formatFileSizeText(1.44 * 1024 * 1024, 'AR')).toBe('1.4 م.ب');
    expect(formatFileSizeText(43 * 1024, 'JA')).toBe('43 KB');
    expect(formatFileSizeText(1.44 * 1024 * 1024, 'ZH-CN')).toBe('1.4 MB');
    expect(formatFileSizeText(10, 'EN')).toBe('1 KB');
    for (const bad of [0, -5, NaN, undefined, null, 'x']) expect(formatFileSizeText(bad, 'EN')).toBe('');
  });
  test('every formatter of the app uses it, and follows the language the app shows', () => {
    try {
      setCountryLanguage('DE');
      expect(formatSize(1.44 * 1024 * 1024)).toBe('1,4 MB');
      expect(formatFileSize(1.44 * 1024 * 1024)).toBe('1,4 MB');
      setCountryLanguage('HI');
      expect(formatSize(2048)).toBe('2 केबी');
    } finally {
      setCountryLanguage('EN');
    }
    expect(formatSize(2048)).toBe('2 KB');
    expect(read('components/request/fields.js')).toContain('return formatFileSizeText(bytes);');
    expect(read('app/tracking.js')).toContain('meta={d.fileSizeBytes ? formatFileSizeText(d.fileSizeBytes) : \'\'}');
    expect(read('app/tracking.js')).not.toMatch(/\/ 1024\)\} KB/);
  });
});

describe('the document review words', () => {
  const docs = [
    { id: 1, originalName: 'old.pdf', scanStatus: 'clean', reviewStatus: 'rejected', uploadedAt: '2026-11-01T10:00:00Z', supersededAt: '2026-11-02T10:00:00Z', sizeBytes: 2048 },
    { id: 2, originalName: 'new.pdf', replacesId: 1, scanStatus: 'infected', uploadedAt: '2026-11-02T10:00:00Z', sizeBytes: 4096 },
    { id: 3, scanStatus: 'pending', uploadedAt: '2026-11-03T10:00:00Z' },
  ];
  test('without t the rows are exactly as before (English)', () => {
    const rows = historyRows(docs);
    expect(rows.map((r) => r.statusLabel)).toEqual(['Rejected', "Couldn't be accepted", 'Being checked']);
    expect(rows[0].notes).toEqual(['Replaced by new.pdf']);
    expect(rows[1].notes).toEqual(['Replaces old.pdf']);
    expect(rows[2].name).toBe('Document');
  });
  test('with t every app-owned word is in the person\'s language; file names stay as written', () => {
    for (const lang of OTHERS) {
      const t = tFor(lang);
      const rows = historyRows(docs, t);
      expect(rows[0].statusLabel).toBe(t('doc_status_rejected_old'));
      expect(rows[1].statusLabel).toBe(t('doc_status_unsafe'));
      expect(rows[1].guidance).toBe(t('doc_guidance_unsafe'));
      expect(rows[2].statusLabel).toBe(t('doc_status_checking'));
      expect(rows[0].notes).toEqual([t('dh_replaced_by', { name: 'new.pdf' })]);
      expect(rows[1].notes).toEqual([t('dh_replaces', { name: 'old.pdf' })]);
      expect(rows[0].name).toBe('old.pdf');
      expect(rows[2].name).toBe(t('doc_unnamed'));
    }
  });
  test('the Admin\'s rejection reason is never translated or replaced', () => {
    const rejected = documentHistory([{ id: 9, originalName: 'a.pdf', scanStatus: 'clean', reviewStatus: 'rejected', rejectionReason: 'Blurry, please rescan' }])[0];
    expect(rejected.rejectionReason).toBe('Blurry, please rescan');
    expect(DT.documentGuidanceText(rejected.status, tFor('JA'), rejected.guidance)).toBeNull();
  });
  test('the chip and the banner of a workflow request', () => {
    const t = tFor('AR');
    expect(DT.reviewPillText(reviewPill({ reviewStatus: 'in_review', status: 'submitted' }), t)).toBe(I18N.AR.rv_pill_in_review);
    expect(DT.reviewBannerText(reviewBanner({ reviewStatus: 'awaiting_documents', status: 'submitted' }), t)).toBe(I18N.AR.rv_banner_awaiting_documents);
    expect(DT.reviewPillText({ key: 'unknown', label: 'Something' }, t)).toBe('Something'); // an unknown key keeps its English
    expect(DT.reviewPillText(null, t)).toBe('');
  });
  test('the screens draw these words through t', () => {
    expect(read('components/request/RequestStatusPill.js')).toContain('{reviewPillText(pill, t)}');
    expect(read('components/request/ReviewBanner.js')).toContain('title={reviewBannerText(banner, t)}');
    expect(read('components/request/DocumentHistory.js')).toContain('historyRows(request.requestDocuments, t)');
    const details = read('lib/requestDetailsView.js');
    expect(details).toContain('statusLabel: documentStatusText(d.status, t, d.statusLabel)');
    expect(details).toContain('reason: d.rejectionReason || documentGuidanceText(d.status, t, d.guidance) || null');
  });
  test('Additional Documents has no English literal left', () => {
    const add = read('components/request/AdditionalDocuments.js');
    for (const literal of ["'Upload replacement'", '`Upload ${', "'Upload'", "'Send requested documents'", "'Add documents'", "'New file'", "'Files'", 'Your request is approved.', '`Requested ${']) expect(add).not.toContain(literal);
    for (const key of ['ad_upload_replacement', 'ad_upload_files_one', 'ad_upload_files_other', 'ad_upload', 'ad_send_requested_title', 'ad_new_file', 'ad_files', 'ad_approved_send_below', 'ad_requested_on']) expect(add).toContain(`'${key}'`);
    // the Admin's description and reason of a document request are shown as written
    expect(add).toContain('{item.description}</Text>');
    expect(add).toContain('{item.reason}</Text>');
  });
  test('one file and several files', () => {
    expect(tFor('EN')('ad_upload_files_one', { n: 1 })).toBe('Upload 1 file');
    expect(tFor('EN')('ad_upload_files_other', { n: 3 })).toBe('Upload 3 files');
    expect(tFor('DE')('ad_upload_files_other', { n: 3 })).toBe('3 Dateien hochladen');
  });
});

describe('city search messages', () => {
  test('Mortal Remains, and (since the remaining-localization fixes) app/request/step1.js with Private Charter, word their city messages in the app\'s language', () => {
    const step1 = read('app/request/step1.js');
    expect(step1).toContain('testID="origin-city" structured={charter} localized t={t}');
    expect(step1).toContain('testID="destination-city" structured={charter} localized t={t}');
    const mortal = read('components/request/MortalStep1.js');
    expect(mortal).toContain('testID="origin-city" structured={false} localized');
    expect(mortal).toContain('testID="destination-city" structured={false} localized');
  });
  test('a failed search with no answer is worded; a quiet offline problem stays silent', () => {
    const t = tFor('HI');
    expect(cityErrorText(t, describeCityError(new TypeError('Network request failed')))).toBe(I18N.HI.err_network_short);
    expect(cityErrorText(t, { kind: 'network', retry: true, message: '' })).toBe('');
  });
});
