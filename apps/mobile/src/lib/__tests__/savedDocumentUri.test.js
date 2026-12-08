/* global describe, test, expect, jest, beforeEach, __dirname */
// HC-MOB-02: the preview route's `localUri` can be written by a link. It only names a file of the app's own Documents/Downloads; the address used is the folder's own. The web ignores it.
// The phone's file system is faked the way expo-file-system behaves: `uri` is percent-encoded, `name` is decoded, and the router hands parameters over decoded once.
jest.mock('expo/virtual/env', () => ({ env: process.env }));
jest.mock('react-native', () => ({ Platform: { OS: 'android' } }));
jest.mock('expo-file-system/legacy', () => ({ cacheDirectory: 'file:///cache/' }));
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn(async () => true), shareAsync: jest.fn() }));
jest.mock('../api', () => ({ apiDownload: jest.fn() }));
jest.mock('../download', () => ({ removeDownloadedFile: jest.fn(), removeStaleDownloads: jest.fn(), safeDownloadName: (n) => String(n || 'document') }));

const mockDisk = { folder: 'file:///data/user/0/com.example.app/files/Downloads/', exists: true, files: [], folders: [], broken: false };
jest.mock('expo-file-system', () => {
  class Directory {
    constructor(base, name) { this.uri = name === 'Downloads' ? mockDisk.folder : base; this.name = name; }
    get exists() { return mockDisk.exists; }
    list() {
      if (mockDisk.broken) throw new Error('unreadable');
      return [
        ...mockDisk.files.map((name) => ({ name, uri: `${mockDisk.folder}${encodeURIComponent(name)}` })),
        ...mockDisk.folders.map((name) => new Directory(`${mockDisk.folder}${name}/`, name)),
      ];
    }
  }
  return { Directory, Paths: { document: 'file:///data/user/0/com.example.app/files/' } };
});

const fs = require('fs');
const path = require('path');
const { Platform } = require('react-native');
const Sharing = require('expo-sharing');
const { resolveSavedDocument, savedFileNames, shareDocumentFile } = require('../documentFile');

const FOLDER = mockDisk.folder;
const read = (rel) => fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8').split('\r\n').join('\n');
const fileUri = (name) => `${FOLDER}${encodeURIComponent(name)}`;
const asRouted = (uri) => { try { return decodeURIComponent(uri); } catch { return uri; } }; // what useLocalSearchParams gives the screen

beforeEach(() => {
  jest.clearAllMocks();
  Platform.OS = 'android';
  Object.assign(mockDisk, { folder: FOLDER, exists: true, broken: false, folders: ['inner.pdf'], files: ['scan.png', 'report.pdf', 'My Report (1).pdf', 'रिपोर्ट.pdf', '50% done.pdf', 'a%20b.pdf', 'letter.docx', 'page.html', 'noextension'] });
});

describe('a copy the app really saved is shown, with the address and name from the folder itself', () => {
  test.each(['scan.png', 'report.pdf', 'My Report (1).pdf', 'रिपोर्ट.pdf', '50% done.pdf', 'a%20b.pdf', 'letter.docx'])('%s, as the router hands it over', (name) => {
    expect(resolveSavedDocument(asRouted(fileUri(name)))).toEqual({ uri: fileUri(name), name });
  });
  test('also still encoded, and on iOS', () => {
    expect(resolveSavedDocument(fileUri('My Report (1).pdf'))).toEqual({ uri: fileUri('My Report (1).pdf'), name: 'My Report (1).pdf' });
    Platform.OS = 'ios';
    expect(resolveSavedDocument(fileUri('report.pdf'))).toEqual({ uri: fileUri('report.pdf'), name: 'report.pdf' });
  });
  test('a folder address that is itself encoded (as inside Expo Go) is recognised after the router decoded it', () => {
    mockDisk.folder = 'file:///data/files/ExperienceData/%2540team%252Fapp/Downloads/';
    expect(resolveSavedDocument(asRouted(`${mockDisk.folder}report.pdf`))).toEqual({ uri: `${mockDisk.folder}report.pdf`, name: 'report.pdf' });
  });
});

describe('anything else is ignored', () => {
  test.each([
    'https://evil.example/a.pdf', 'http://192.168.0.9/a.png', '//evil.example/a.png', 'javascript:alert(1)', 'data:text/html;base64,PGI+', 'blob:https://evil.example/1', 'content://com.other/a.pdf', 'ftp://x/a.pdf',
    '/data/user/0/com.example.app/files/Downloads/report.pdf', 'report.pdf', 'file:///etc/hosts', 'file:///sdcard/Download/report.pdf',
    'file:///data/user/0/com.example.app/cache/report.pdf', 'file:///data/user/0/com.example.app/files/report.pdf', 'file:///data/user/0/com.example.app/files/DownloadsEvil/report.pdf',
    'file:///data/user/0/com.other.app/files/Downloads/report.pdf', `https://evil.example/?u=${FOLDER}report.pdf`,
  ])('another place or scheme: %s', (uri) => expect(resolveSavedDocument(uri)).toBeNull());

  test.each([
    '../report.pdf', '../../shared_prefs/SecureStore.xml', '..', '.', '', 'sub/report.pdf', './report.pdf', 'report.pdf/..', '..\\report.pdf',
    '%2e%2e%2freport.pdf', '%2E%2E%2Freport.pdf', '..%2freport.pdf', '..%5creport.pdf', '%252e%252e%252freport.pdf', '%2e%2e', '%252e%252e', 'report.pdf%00.png',
  ])('path traversal, plain or encoded: %j', (tail) => {
    expect(savedFileNames(`${FOLDER}${tail}`, FOLDER)).toEqual([]);
    expect(resolveSavedDocument(`${FOLDER}${tail}`)).toBeNull();
  });

  test('a file that is not there, a folder, or another query on the end', () => {
    for (const tail of ['missing.pdf', 'inner.pdf', 'report.pdf?x=1', 'report.pdf#x', 'REPORT.PDF']) expect(resolveSavedDocument(`${FOLDER}${tail}`)).toBeNull();
  });
  test('the type is judged from the real file, not from what the route says', () => {
    expect(resolveSavedDocument(`${FOLDER}page.html`)).toBeNull();
    expect(resolveSavedDocument(`${FOLDER}noextension`)).toBeNull();
  });
  test.each([['an array', [`${FOLDER}report.pdf`]], ['nothing', undefined], ['empty', ''], ['a number', 7]])('%s', (_, raw) => expect(resolveSavedDocument(raw)).toBeNull());
  test('no folder yet, or one that cannot be read', () => {
    mockDisk.exists = false;
    expect(resolveSavedDocument(fileUri('report.pdf'))).toBeNull();
    mockDisk.exists = true;
    mockDisk.broken = true;
    expect(resolveSavedDocument(fileUri('report.pdf'))).toBeNull();
  });
  test('the web ignores localUri completely, even one that would be right on a phone', () => {
    Platform.OS = 'web';
    for (const uri of [fileUri('report.pdf'), 'https://evil.example/a.pdf', 'blob:http://localhost/1']) expect(resolveSavedDocument(uri)).toBeNull();
  });
});

describe('sharing and viewing take only the app\'s own addresses', () => {
  test('a phone shares a file:// copy with its type, as before', async () => {
    await shareDocumentFile({ uri: fileUri('report.pdf'), name: 'report.pdf' });
    expect(Sharing.shareAsync).toHaveBeenCalledWith(fileUri('report.pdf'), { mimeType: 'application/pdf', dialogTitle: 'report.pdf' });
  });
  test.each(['https://evil.example/a.pdf', 'content://x/a.pdf', 'javascript:alert(1)', '', undefined])('a phone does not share %j', async (uri) => {
    await expect(shareDocumentFile({ uri, name: 'a.pdf' })).rejects.toThrow('cannot be shared');
    expect(Sharing.shareAsync).not.toHaveBeenCalled();
  });
  test.each(['https://evil.example/a.pdf', 'javascript:alert(1)', 'data:text/html,hi', 'file:///etc/hosts'])('the web does not share or navigate to %s', async (uri) => {
    Platform.OS = 'web';
    global.document = { createElement: jest.fn() };
    await expect(shareDocumentFile({ uri, name: 'a.pdf' })).rejects.toThrow('cannot be shared');
    expect(global.document.createElement).not.toHaveBeenCalled();
    delete global.document;
  });
  test('the web still saves its own blob', async () => {
    Platform.OS = 'web';
    const a = { click: jest.fn(), remove: jest.fn() };
    global.document = { createElement: () => a, body: { appendChild: jest.fn() } };
    await shareDocumentFile({ uri: 'blob:http://localhost/1', name: 'a.pdf' });
    expect([a.href, a.download, a.click.mock.calls.length]).toEqual(['blob:http://localhost/1', 'a.pdf', 1]);
    delete global.document;
  });
  test('the PDF viewer opens only the same two kinds of address', () => {
    const viewer = read('components/documents/PdfViewer.js');
    expect(viewer).toContain("const OWN_SCHEME = Platform.OS === 'web' ? 'blob:' : 'file://';");
    expect(viewer).toContain("if (!String(uri || '').startsWith(OWN_SCHEME)) return null;");
  });
});

describe('the preview screen', () => {
  const screen = read('app/document-preview.js');
  test('the route value reaches only the check; the viewer gets the checked file', () => {
    expect(screen.match(/params\.localUri/g)).toHaveLength(1);
    expect(screen.match(/requestedUri/g)).toHaveLength(3); // read, memo call, memo dependency
    expect(screen).toContain('const saved = useMemo(() => resolveSavedDocument(requestedUri), [requestedUri]);');
    expect(screen).toContain("const localUri = saved ? saved.uri : '';");
    expect(screen).toContain("const name = saved ? saved.name : first(params.name) || '';");
  });
});
