import test from 'node:test';
import assert from 'node:assert/strict';
import { caseSource, caseStatusLabel, commercialOxygenLabel, commercialSource, documentView, filterCases, linkedRequest, mergeCaseDocuments, mvtSource, pageOf, quotationDocumentView, reviewRequestId, sortStageEvents, sourceDocumentFor, validCaseId } from './caseView.mjs';

const c = (over = {}) => ({ id: 1, referenceNumber: 'CASE-1001', patientName: 'Maria Fernandez', serviceType: 'Private Charter', origin: 'Mumbai', destination: 'Dubai', country: 'AE', corporateId: null, ...over });

test('status labels fall back to a readable form', () => {
  assert.equal(caseStatusLabel('in_progress'), 'In progress');
  assert.equal(caseStatusLabel('on_hold'), 'on hold');
  assert.equal(caseStatusLabel(null), 'Unknown');
});

test('source: corporate name, corporate id, or patient request', () => {
  assert.equal(caseSource(c({ corporateId: 4, corporate: { id: 4, companyName: 'Acme' } })), 'Acme');
  assert.equal(caseSource(c({ corporateId: 4 })), 'Corporate #4');
  assert.equal(caseSource(c()), 'Patient request');
});

test('search matches reference, patient, service, route and source; empty keeps all', () => {
  const list = [c(), c({ id: 2, referenceNumber: 'CASE-1002', patientName: 'John Doe', origin: 'Delhi', corporateId: 4, corporate: { id: 4, companyName: 'Acme' } })];
  assert.equal(filterCases(list, '').length, 2);
  assert.deepEqual(filterCases(list, 'case-1002').map((x) => x.id), [2]);
  assert.deepEqual(filterCases(list, ' maria ').map((x) => x.id), [1]);
  assert.deepEqual(filterCases(list, 'acme').map((x) => x.id), [2]);
  assert.deepEqual(filterCases(list, 'delhi').map((x) => x.id), [2]);
  assert.equal(filterCases(list, 'zzz').length, 0);
});

test('paging slices the list', () => {
  const items = Array.from({ length: 30 }, (_, i) => i);
  assert.equal(pageOf(items, 0).length, 25);
  assert.equal(pageOf(items, 25).length, 5);
});

test('only a numeric id or a CASE- reference is a valid case id', () => {
  assert.equal(validCaseId('12'), '12');
  assert.equal(validCaseId('CASE-1042'), 'CASE-1042');
  assert.equal(validCaseId('../x'), null);
  assert.equal(validCaseId('12abc'), null);
  assert.equal(validCaseId(undefined), null);
});

test('linked request exists only for patient-request Cases', () => {
  assert.deepEqual(linkedRequest({ serviceRequest: { id: 7, referenceNumber: 'REQ-1007', userId: 9 } }), { id: 7, referenceNumber: 'REQ-1007' });
  assert.equal(linkedRequest({ serviceRequest: null }), null);
  assert.equal(linkedRequest({}), null);
});

test('stage events are oldest first', () => {
  const out = sortStageEvents([{ id: 2, occurredAt: '2026-11-02T00:00:00Z' }, { id: 1, occurredAt: '2026-11-03T00:00:00Z' }, { id: 3, occurredAt: '2026-11-02T00:00:00Z' }]);
  assert.deepEqual(out.map((e) => e.id), [2, 3, 1]);
});

test('a document view never carries the stored path', () => {
  const v = documentView({ id: 5, name: 'report.pdf', type: 'Medical Report', fileUrl: '/uploads/secret-key.pdf', fileSizeBytes: 2048, uploadedAt: 'x', storageKey: 'k', checksum: 'abc' });
  assert.deepEqual(Object.keys(v).sort(), ['id', 'name', 'sizeBytes', 'type', 'uploadedAt']);
  assert.ok(!JSON.stringify(v).includes('secret-key'));
});

test('a document is downloadable from its Case only when the server says exactly true', () => {
  assert.equal(documentView({ id: 5, name: 'a.pdf', downloadable: true }).downloadable, true);
  for (const downloadable of [false, 'true', 1, undefined]) assert.ok(!('downloadable' in documentView({ id: 5, name: 'a.pdf', downloadable })));
  const pending = documentView({ id: 6, name: 'b.pdf', downloadable: false, pendingScan: true });
  assert.equal(pending.pendingScan, true);
  assert.ok(!('downloadable' in pending));
  const failed = documentView({ id: 7, name: 'c.pdf', downloadable: false, scanFailed: true });
  assert.equal(failed.scanFailed, true);
});

test('the Commercial source is used only when the server sent one with a service key', () => {
  const source = { serviceKey: 'commercialair_stretcher', equipOxygen: true, equipOxygenLpm: 2.5 };
  assert.equal(commercialSource({ commercialSource: source }), source);
  for (const c of [null, {}, { commercialSource: null }, { commercialSource: {} }]) assert.equal(commercialSource(c), null);
});

test('the Commercial oxygen answer', () => {
  assert.equal(commercialOxygenLabel({ equipOxygen: true, equipOxygenLpm: 2.5 }), 'Yes, 2.5 LPM');
  assert.equal(commercialOxygenLabel({ equipOxygen: true, equipOxygenLpm: null }), 'Yes');
  assert.equal(commercialOxygenLabel({ equipOxygen: false }), 'No');
  assert.equal(commercialOxygenLabel({ equipOxygen: null }), null);
});

test('a Case document is matched to its source request document by caseDocumentId', () => {
  const rds = [{ id: 1, caseDocumentId: null }, { id: 2, caseDocumentId: 5 }];
  assert.equal(sourceDocumentFor({ id: 5 }, rds).id, 2);
  assert.equal(sourceDocumentFor({ id: 6 }, rds), null);
});

test('mvtSource accepts medvalue with positive integer requestId and skips request review', () => {
  const source = { serviceKey: 'medvalue', requestId: 42 };
  assert.equal(mvtSource({ mvtSource: source }), source);
  assert.equal(mvtSource({ mvtSource: { serviceKey: 'ground', requestId: 42 } }), null);
  assert.equal(mvtSource({ mvtSource: { serviceKey: 'medvalue', requestId: 0 } }), null);
  assert.equal(reviewRequestId({ serviceRequest: { id: 42, referenceNumber: 'REQ-42' }, mvtSource: source }), null);
});

test('quotationDocumentView formats version, status, metadata, and download permission', () => {
  const clean = quotationDocumentView(
    { id: 9, versionNumber: 1, status: 'published', sizeBytes: 4096, createdAt: '2026-12-20T08:00:00Z', actions: { canViewFile: true } },
    'CASE-2001',
  );
  assert.deepEqual(
    { id: clean.id, name: clean.name, type: clean.type, sizeBytes: clean.sizeBytes, uploadedAt: clean.uploadedAt, downloadable: clean.downloadable, isQuotation: clean.isQuotation },
    { id: 'quotation-9', name: 'CASE-2001-quotation-v1.pdf', type: 'Quotation · Version 1 (Published)', sizeBytes: 4096, uploadedAt: '2026-12-20T08:00:00Z', downloadable: true, isQuotation: true },
  );

  const pending = quotationDocumentView(
    { id: 10, versionNumber: 2, status: 'draft', sizeBytes: 2048, createdAt: '2026-12-20T09:00:00Z', actions: { canViewFile: false } },
    'CASE-2001',
  );
  assert.equal(pending.downloadable, false);
  assert.equal(pending.type, 'Quotation · Version 2 (Draft)');
});

test('mergeCaseDocuments includes all quotation versions and prevents duplicates', () => {
  const existing = [
    documentView({ id: 1, name: 'medical-report.pdf', type: 'Medical Report', fileSizeBytes: 1024, uploadedAt: '2026-12-19T10:00:00Z', downloadable: true }),
    documentView({ id: 2, name: 'CASE-2001-quotation-v1.pdf', type: 'Quotation', fileSizeBytes: 4096, uploadedAt: '2026-12-20T08:00:00Z', downloadable: true }),
  ];
  const quotations = [
    { id: 11, versionNumber: 1, status: 'superseded', sizeBytes: 4096, createdAt: '2026-12-20T08:00:00Z', actions: { canViewFile: true } },
    { id: 12, versionNumber: 2, status: 'accepted', sizeBytes: 5120, createdAt: '2026-12-20T09:00:00Z', actions: { canViewFile: true } },
    { id: 12, versionNumber: 2, status: 'accepted', sizeBytes: 5120, createdAt: '2026-12-20T09:00:00Z', actions: { canViewFile: true } },
  ];

  const merged = mergeCaseDocuments(existing, quotations, 'CASE-2001');
  assert.equal(merged.length, 3);
  assert.deepEqual(merged.map((d) => d.name), ['medical-report.pdf', 'CASE-2001-quotation-v1.pdf', 'CASE-2001-quotation-v2.pdf']);
  assert.equal(merged[2].type, 'Quotation · Version 2 (Accepted by the patient)');
  assert.equal(mergeCaseDocuments(existing, [], 'CASE-2001').length, 2);
});
