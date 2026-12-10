import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { apiDownload } from './api';
import { removeDownloadedFile, removeStaleDownloads, safeDownloadName } from './download';
import { extensionOf, mimeTypeFor } from './documentPreview';

// Getting a document's file for the preview, and sharing it when (and only when) the person taps Share.
//
// Security: the file is fetched from GET /documents/:id/file with the person's sign-in (apiDownload renews an expired session once and sends the
// Authorization header), so the BACKEND decides who may read it, exactly as before. There is no link in the page to a private file, nothing is
// put in a public place, and no address or token is ever logged. On a phone the file is a temporary copy in the app's cache (named hcdoc-<time>-<name>,
// the only shape download.js ever deletes) that is removed when the preview closes; on the web it is an in-memory blob that is released.

// -> { uri, blob?, dispose() }. Throws what apiDownload throws (the screen turns it into a message of ours with downloadErrorInfo).
export async function fetchDocumentFile(id, name, onProgress) {
  const path = `/documents/${id}/file`;
  if (Platform.OS === 'web') {
    const { blob } = await apiDownload(path, { onProgress });
    const type = mimeTypeFor(name);
    const shown = type !== 'application/octet-stream' && blob.type !== type ? new Blob([blob], { type }) : blob;
    const uri = window.URL.createObjectURL(shown);
    return { uri, blob: shown, dispose: () => window.URL.revokeObjectURL(uri) };
  }
  if (!FileSystem.cacheDirectory) throw new Error('Download failed. Please try again.');
  await removeStaleDownloads(); // copies an earlier run left behind
  const destination = `${FileSystem.cacheDirectory}hcdoc-${Date.now()}-${safeDownloadName(name)}`;
  const { uri } = await apiDownload(path, { destination, onProgress });
  return { uri, dispose: () => { removeDownloadedFile(uri); } };
}

// ---- a copy the app saved itself -----------------------------------------------------------------------------------------------------
// "Download" keeps a copy in the app's own Documents/Downloads folder where there is no public one (lib/documentSave.js), and Open shows that copy. Its address travels in the route, which a link can
// also write, so it is NEVER used as an address: it only says WHICH file of that folder is meant, and the file's address and name are then taken from the folder's own listing.
export const SAVED_EXTENSIONS = ['pdf', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'doc', 'docx'];

const decoded = (text) => { try { return decodeURIComponent(text); } catch { return text; } };
// One name, directly in the folder: nothing that is, or decodes to, a step to somewhere else.
const isPlainName = (name) => name !== '' && name !== '.' && name !== '..' && !/[/\\\u0000]/.test(name);

// The names `raw` can stand for, when it is a file directly inside `folderUri` (else none). The router decodes parameters, the file system encodes addresses, so both forms are understood. Pure.
export function savedFileNames(raw, folderUri) {
  if (typeof raw !== 'string' || typeof folderUri !== 'string' || !folderUri.startsWith('file://')) return [];
  const folder = folderUri.endsWith('/') ? folderUri : `${folderUri}/`;
  const prefix = [folder, decoded(folder), decoded(decoded(folder))].find((p) => raw.startsWith(p));
  if (!prefix) return [];
  const rest = raw.slice(prefix.length);
  const forms = [rest, decoded(rest), decoded(decoded(rest))];
  return forms.every(isPlainName) ? [...new Set(forms.slice(0, 2))] : [];
}

// -> { uri, name } of a file that really is in the app's own Documents/Downloads, or null (the web, anything else, a file that is not there, a type the app does not keep).
export function resolveSavedDocument(raw) {
  if (Platform.OS === 'web' || typeof raw !== 'string' || !raw) return null;
  try {
    const { Directory, Paths } = require('expo-file-system');
    const folder = new Directory(Paths.document, 'Downloads');
    const wanted = savedFileNames(raw, folder.uri);
    if (!wanted.length || !folder.exists) return null;
    const files = folder.list().filter((entry) => !(entry instanceof Directory));
    for (const name of wanted) {
      const found = files.find((entry) => entry.name === name);
      if (found) return SAVED_EXTENSIONS.includes(extensionOf(found.name)) ? { uri: found.uri, name: found.name } : null;
    }
  } catch { /* no file system, or a folder that cannot be read: there is no saved copy to show */ }
  return null;
}

// The Share button. Explicit only: nothing else in the app calls this.
//   phone: the phone's share sheet, for the file that is already downloaded
//   web:   the browser's share (when it can share files), otherwise the file is saved
// Only what this app made is shared: its own blob in the browser, a file on the phone. Never a web address.
export async function shareDocumentFile({ uri, blob, name }) {
  if (!String(uri || '').startsWith(Platform.OS === 'web' ? 'blob:' : 'file://')) throw new Error('This file cannot be shared.');
  const type = mimeTypeFor(name);
  if (Platform.OS === 'web') {
    const file = blob && typeof File !== 'undefined' ? new File([blob], safeDownloadName(name), { type: blob.type || type }) : null;
    if (file && typeof navigator !== 'undefined' && navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: safeDownloadName(name) });
      return;
    }
    const a = document.createElement('a');
    a.href = uri;
    a.download = safeDownloadName(name);
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }
  if (!(await Sharing.isAvailableAsync())) {
    throw Object.assign(new Error('Sharing is not available on this device.'), { code: 'share_unavailable' });
  }
  await Sharing.shareAsync(uri, { mimeType: type, dialogTitle: safeDownloadName(name) });
}
