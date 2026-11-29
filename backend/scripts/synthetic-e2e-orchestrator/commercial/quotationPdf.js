// The GENUINE Operations quotation PDF of a Commercial E2E run: reading the operator's copy of the file in the Deal's quotation field. Local files only.
//
// THE CONTENT OF THE PDF IS NOT CHECKED, by the harness or by the application: Operations are responsible for what they upload. Here only: it is a readable
// local file that starts as a PDF, and its SHA-256, which is later compared with what HumanCare stored.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 20 * 1024 * 1024;
const fail = (code) => Object.assign(new Error(code), { code });

// The operator's copy of the PDF in the Deal's quotation field: { sourcePath, sha256, sizeBytes }.
function readSource(file) {
  const sourcePath = String(file || '').trim().replace(/^["']|["']$/g, '');
  if (!path.isAbsolute(sourcePath)) throw fail('source_path_not_absolute');
  let stat;
  try { stat = fs.statSync(sourcePath); } catch { throw fail('source_file_missing'); }
  if (!stat.isFile() || !stat.size || stat.size > MAX_BYTES) throw fail('source_file_unusable');
  const bytes = fs.readFileSync(sourcePath);
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw fail('source_file_not_a_pdf');
  return { sourcePath, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length };
}

module.exports = { MAX_BYTES, readSource };
