// Private Charter's Medical Reports accept PDF and JPEG only (.pdf, .jpg, .jpeg). Pure (no React, no native modules): the one place that reads a file's first bytes is injected
// (lib/fileSizeDevice.js readFileHead), so every rule here is unit-tested. Every other service keeps its own list (components/request/fields.js ALLOWED_MIME_TYPES).
//
// A picked file is held to three things, all of which must agree (a failure of any one refuses it, and a refused file never reaches the upload queue):
//   1. its name's extension (any case: "SCAN.PDF", "photo.JPG") is .pdf, .jpg or .jpeg;
//   2. its MIME type, when the picker gave one, is application/pdf or image/jpeg AND belongs to that extension (a .pdf that says image/jpeg is refused);
//   3. its first bytes, when they can be read, are those of a PDF ("%PDF-") or a JPEG (FF D8 FF) AND the same kind as 1 and 2, so a PNG, WEBP or Word file renamed to .pdf / .jpg is refused.
// A value the picker did not give (no MIME type, bytes that cannot be read) is not held against the file: the server checks the real content again whatever the app does.
import { vetPickedFile } from './fileSize';

export const CHARTER_REPORT_MIME_TYPES = ['application/pdf', 'image/jpeg'];
export const CHARTER_REPORT_EXTENSIONS = ['pdf', 'jpg', 'jpeg'];

const KIND_OF_EXTENSION = { pdf: 'pdf', jpg: 'jpeg', jpeg: 'jpeg' };
const KIND_OF_MIME = { 'application/pdf': 'pdf', 'image/jpeg': 'jpeg' };

// The extension of a file name (or of a path / address), lower case, without the dot; '' when there is none.
export function extensionOf(name) {
  const text = String(name == null ? '' : name).split(/[?#]/)[0];
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(text.trim());
  return match ? match[1].toLowerCase() : '';
}

// What the first bytes say: 'pdf', 'jpeg', or null (anything else, including too few bytes). `bytes` is an array-like of numbers.
export function sniffKind(bytes) {
  if (!bytes || typeof bytes.length !== 'number') return null;
  const b = Array.from(bytes);
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return 'pdf'; // %PDF-
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  return null;
}

// The first bytes of a base64 text (the device reads only the start of the file). Returns [] when it is not base64.
export function bytesOfBase64(text) {
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = String(text == null ? '' : text).replace(/[^A-Za-z0-9+/]/g, '');
  const out = [];
  for (let i = 0; i + 1 < clean.length; i += 4) {
    const n = [0, 1, 2, 3].map((k) => (i + k < clean.length ? table.indexOf(clean[i + k]) : -1));
    out.push((n[0] << 2) | (n[1] >> 4));
    if (n[2] >= 0) out.push(((n[1] & 15) << 4) | (n[2] >> 2));
    if (n[3] >= 0) out.push(((n[2] & 3) << 6) | n[3]);
  }
  return out;
}

// Checked from what the picker gave alone (name and MIME type): null when acceptable, 'type' when not.
export function charterReportProblem(file) {
  const ext = extensionOf(file && file.name) || extensionOf(file && file.uri);
  const mime = typeof (file && file.mimeType) === 'string' ? file.mimeType.trim().toLowerCase() : '';
  const byExt = ext ? KIND_OF_EXTENSION[ext] : null;
  if (ext && !byExt) return 'type'; // png, webp, doc, docx, anything else
  if (mime && !KIND_OF_MIME[mime]) return 'type';
  const byMime = mime ? KIND_OF_MIME[mime] : null;
  if (byExt && byMime && byExt !== byMime) return 'type'; // a .pdf saying image/jpeg, or the reverse
  return byExt || byMime ? null : 'type'; // neither an extension nor a MIME type to go on: it cannot be shown to be a PDF or a JPEG
}

// The same, plus the file's own first bytes. `readHead(uri)` -> array-like of bytes, or null / throws when it cannot be read (then the metadata check stands). Resolves 'type' or null.
export async function charterReportVerdict(file, readHead) {
  if (charterReportProblem(file)) return 'type';
  if (typeof readHead !== 'function' || !file || typeof file.uri !== 'string') return null;
  let head = null;
  try { head = await readHead(file.uri); } catch { head = null; }
  if (!head || typeof head.length !== 'number' || head.length === 0) return null; // not readable: the metadata check stands
  const content = sniffKind(head);
  if (!content) return 'type';
  const ext = extensionOf(file.name) || extensionOf(file.uri);
  const mime = typeof file.mimeType === 'string' ? file.mimeType.trim().toLowerCase() : '';
  const claimed = (ext && KIND_OF_EXTENSION[ext]) || (mime && KIND_OF_MIME[mime]) || null;
  return claimed && claimed !== content ? 'type' : null;
}

// One picked file, checked for the report tiles: { file, problem } with problem null (accept), 'charter_type' (Private Charter: not a PDF or JPEG), 'type', 'too_big' or 'empty'.
// `charter` false is exactly the old check for every other service. The format comes FIRST for Private Charter, then the usual 10 MB / empty rules.
export async function vetReportFile(file, { charter = false, readSize, readHead, allowedTypes }) {
  if (charter) {
    if ((await charterReportVerdict(file, readHead)) !== null) return { file, problem: 'charter_type' };
    return vetPickedFile(file, readSize, CHARTER_REPORT_MIME_TYPES);
  }
  return vetPickedFile(file, readSize, allowedTypes);
}
