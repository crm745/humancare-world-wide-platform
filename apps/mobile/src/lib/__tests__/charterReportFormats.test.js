// Private Charter Medical Reports: PDF and JPEG only. Pure checks plus source checks of the form wiring (no device).
const fs = require('fs');
const path = require('path');
const {
  charterReportProblem, charterReportVerdict, sniffKind, bytesOfBase64, extensionOf, vetReportFile, CHARTER_REPORT_MIME_TYPES,
} = require('../charterReportFiles');
const { MAX_UPLOAD_BYTES } = require('../fileSize');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', '..', ...parts), 'utf8');
const I18N = require('../../data/i18n.json');
const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37];
const JPG = [0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const WEBP = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]; // .doc
const ZIP = [0x50, 0x4b, 0x03, 0x04]; // .docx

const file = (name, mimeType, size = 1000) => ({ uri: `file:///cache/${name}`, name, mimeType, size });
const MB10 = 10 * 1024 * 1024;

describe('by name and MIME type', () => {
  it.each([
    ['report.pdf', 'application/pdf'], ['photo.jpg', 'image/jpeg'], ['photo.jpeg', 'image/jpeg'],
    ['REPORT.PDF', 'application/pdf'], ['PHOTO.JPG', 'image/jpeg'], ['Photo.JpEg', 'image/jpeg'], ['IMG.JPG', 'IMAGE/JPEG'],
    ['report.pdf', undefined], ['photo.jpg', undefined],
  ])('accepts %s (%s)', (name, mime) => {
    expect(charterReportProblem(file(name, mime))).toBeNull();
  });

  it.each([
    ['scan.png', 'image/png'], ['pic.webp', 'image/webp'], ['letter.doc', 'application/msword'],
    ['letter.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'], ['notes.txt', 'text/plain'], ['a.gif', 'image/gif'], ['a.heic', 'image/heic'],
    ['SCAN.PNG', undefined], ['archive.pdf.exe', undefined],
  ])('rejects %s (%s)', (name, mime) => {
    expect(charterReportProblem(file(name, mime))).toBe('type');
  });

  it('rejects a good extension with the wrong MIME type, and a good MIME type with the wrong extension', () => {
    expect(charterReportProblem(file('scan.pdf', 'image/png'))).toBe('type');
    expect(charterReportProblem(file('photo.jpg', 'application/msword'))).toBe('type');
    expect(charterReportProblem(file('scan.png', 'application/pdf'))).toBe('type');
    expect(charterReportProblem(file('photo.docx', 'image/jpeg'))).toBe('type');
  });
  it('rejects a mismatch between the two accepted kinds (a .pdf that says image/jpeg, a .jpg that says application/pdf)', () => {
    expect(charterReportProblem(file('scan.pdf', 'image/jpeg'))).toBe('type');
    expect(charterReportProblem(file('photo.jpg', 'application/pdf'))).toBe('type');
  });
  it('a file with no extension and no MIME type cannot be shown to be a PDF or a JPEG', () => {
    expect(charterReportProblem({ uri: 'content://x/1', name: 'report' })).toBe('type');
    expect(charterReportProblem({ uri: 'content://x/1', name: 'report', mimeType: 'application/pdf' })).toBeNull();
  });
  it('reads the extension from the address when the name is missing', () => {
    expect(charterReportProblem({ uri: 'file:///a/b/photo.JPG', mimeType: 'image/jpeg' })).toBeNull();
    expect(extensionOf('a.b.PDF')).toBe('pdf');
    expect(extensionOf('noext')).toBe('');
  });
});

describe('by the file\'s first bytes (a renamed file is caught)', () => {
  it('reads PDF and JPEG signatures only', () => {
    expect(sniffKind(PDF)).toBe('pdf');
    expect(sniffKind(JPG)).toBe('jpeg');
    for (const bytes of [PNG, WEBP, OLE, ZIP, [], [0x25, 0x50]]) expect(sniffKind(bytes)).toBeNull();
  });
  it('decodes the start of a base64 text', () => {
    expect(bytesOfBase64('JVBERi0xLjc=').slice(0, 8)).toEqual(PDF.slice(0, 8));
    expect(bytesOfBase64('/9j/4AAQSkZJ').slice(0, 4)).toEqual([0xff, 0xd8, 0xff, 0xe0]);
  });
  const head = (bytes) => async () => bytes;

  it('accepts a real PDF and a real JPEG', async () => {
    expect(await charterReportVerdict(file('a.pdf', 'application/pdf'), head(PDF))).toBeNull();
    expect(await charterReportVerdict(file('a.JPG', 'image/jpeg'), head(JPG))).toBeNull();
  });
  it.each([['PNG', PNG], ['WEBP', WEBP], ['DOC', OLE], ['DOCX', ZIP]])('rejects a %s renamed to .pdf and to .jpg', async (_, bytes) => {
    expect(await charterReportVerdict(file('renamed.pdf', 'application/pdf'), head(bytes))).toBe('type');
    expect(await charterReportVerdict(file('renamed.jpg', 'image/jpeg'), head(bytes))).toBe('type');
  });
  it('rejects a JPEG named .pdf and a PDF named .jpg even when the MIME type is missing', async () => {
    expect(await charterReportVerdict(file('x.pdf', undefined), head(JPG))).toBe('type');
    expect(await charterReportVerdict(file('x.jpg', undefined), head(PDF))).toBe('type');
  });
  it('an unreadable file falls back to the name and MIME type (the server checks the real content again)', async () => {
    expect(await charterReportVerdict(file('a.pdf', 'application/pdf'), async () => null)).toBeNull();
    expect(await charterReportVerdict(file('a.pdf', 'application/pdf'), async () => { throw new Error('no'); })).toBeNull();
    expect(await charterReportVerdict(file('a.png', 'image/png'), async () => null)).toBe('type');
  });
});

describe('vetReportFile: what reaches the form (and so the upload queue)', () => {
  const readSize = async (uri) => (uri.includes('big') ? MB10 + 1 : uri.includes('/e.pdf') ? 0 : uri.includes('/ok.pdf') ? MB10 : 1000);
  const run = (f, bytes) => vetReportFile(f, { charter: true, readSize, readHead: async () => bytes, allowedTypes: [] });

  it('accepts a valid PDF, JPG and JPEG', async () => {
    expect((await run(file('a.pdf', 'application/pdf'), PDF)).problem).toBeNull();
    expect((await run(file('a.jpg', 'image/jpeg'), JPG)).problem).toBeNull();
    expect((await run(file('a.jpeg', 'image/jpeg'), JPG)).problem).toBeNull();
    expect((await run(file('A.PDF', 'application/pdf'), PDF)).problem).toBeNull();
    expect((await run(file('A.JPG', 'image/jpeg'), JPG)).problem).toBeNull();
  });
  it.each([['a.png', 'image/png', PNG], ['a.webp', 'image/webp', WEBP], ['a.doc', 'application/msword', OLE], ['a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ZIP]])('refuses %s', async (name, mime, bytes) => {
    expect((await run(file(name, mime), bytes)).problem).toBe('charter_type');
  });
  it('still refuses a file over 10 MB, accepts exactly 10 MB, and refuses an empty one', async () => {
    expect((await run(file('big.pdf', 'application/pdf', MB10 + 1), PDF)).problem).toBe('too_big');
    expect((await run(file('ok.pdf', 'application/pdf', MB10), PDF)).problem).toBeNull();
    expect((await run(file('e.pdf', 'application/pdf', 0), PDF)).problem).toBe('empty');
    expect(MAX_UPLOAD_BYTES).toBe(MB10);
  });
  it('a refused file never reaches the upload function: only accepted files are added to the form', async () => {
    const upload = jest.fn();
    const picked = [[file('a.pdf', 'application/pdf'), PDF], [file('b.png', 'image/png'), PNG], [file('c.jpg', 'image/jpeg'), JPG], [file('d.docx', 'application/octet-stream'), ZIP], [file('e.webp', 'image/webp'), WEBP]];
    const queue = [];
    for (const [f, bytes] of picked) { const { file: out, problem } = await run(f, bytes); if (!problem) queue.push(out); }
    queue.forEach((f) => upload(f));
    expect(upload.mock.calls.map(([f]) => f.name)).toEqual(['a.pdf', 'c.jpg']);
  });
  it('without charter, nothing changes: every other service keeps its own list', async () => {
    const types = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'application/msword'];
    const other = (f) => vetReportFile(f, { charter: false, readSize, readHead: async () => PNG, allowedTypes: types });
    expect((await other(file('a.png', 'image/png'))).problem).toBeNull();
    expect((await other(file('a.webp', 'image/webp'))).problem).toBeNull();
    expect((await other(file('a.doc', 'application/msword'))).problem).toBeNull();
    expect((await other(file('a.gif', 'image/gif'))).problem).toBe('type');
  });
});

describe('the form wiring', () => {
  const fields = read('components', 'request', 'fields.js');
  it('the picker is told PDF and JPEG only, the hint says so, and the user-facing message is shown', () => {
    expect(CHARTER_REPORT_MIME_TYPES).toEqual(['application/pdf', 'image/jpeg']);
    expect(fields).toContain('type: charterFormats ? CHARTER_REPORT_MIME_TYPES : ALLOWED_MIME_TYPES');
    expect(fields).toContain("t(charterFormats ? 'upload_hint_charter' : 'upload_hint')");
    expect(fields).toContain("if (problem === 'charter_type') { toast(t('req_file_type_charter')); continue; }");
  });
  it('the camera and the picker still share the one vetted add()', () => {
    expect(fields).toContain('const add = async (pickedFiles) => {');
    expect(fields).toContain('await add(result.assets.map(');
    expect(fields).toContain('await add([{ uri: a.uri, name: a.fileName');
  });
  it('only Private Charter is restricted: the request form and the add-documents panel pass charterFormats; no other screen does', () => {
    expect(read('app', 'request', 'step2.js')).toContain('charterFormats={charter}');
    expect(read('components', 'request', 'AdditionalDocuments.js')).toContain('charterFormats={isPrivateCharter(request.serviceKey)}');
    for (const f of ['HomeStep2', 'MarineStep2', 'MortalStep2', 'MvtStep2']) expect(read('components', 'request', `${f}.js`)).not.toContain('charterFormats');
  });
  it('attached files can still be removed, and another chosen', () => {
    expect(fields).toContain('const remove = (uri) => onChange(files.filter((f) => f.uri !== uri));');
  });
  it('the message and hint exist in all six languages; English is the exact required text', () => {
    expect(I18N.EN.req_file_type_charter).toBe('Only PDF and JPEG files are allowed. Please select a supported file.');
    for (const lang of ['EN', 'HI', 'AR', 'DE', 'JA', 'ZH-CN']) {
      for (const key of ['req_file_type_charter', 'upload_hint_charter']) expect({ lang, key, ok: typeof I18N[lang][key] === 'string' && I18N[lang][key].trim() !== '' }).toEqual({ lang, key, ok: true });
      expect(I18N[lang].req_file_type_charter).not.toBe(I18N[lang].req_file_type);
      expect(I18N[lang].req_file_type).toBeTruthy(); // the shared message is untouched
    }
    expect(I18N.EN.req_file_type).toBe('Unsupported file type. Allowed: PDF, JPG, PNG, WEBP, DOC, DOCX.');
  });
  it('the upload path itself is untouched', () => {
    expect(read('app', 'request', 'review.js')).toContain('sendWithDocuments(() => buildPrivateCharterPayload(charterDraft))');
  });
});
