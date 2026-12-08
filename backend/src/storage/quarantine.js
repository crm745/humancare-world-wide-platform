// The private S3 quarantine for files ClamAV found infected. It is a SEPARATE bucket (AWS_S3_QUARANTINE_BUCKET), never the documents bucket.
//
// WRITE ONLY. The application puts an object there and never reads, lists or deletes one: no route, key or URL leads to it, and nothing about it
// is stored in the database. The EC2 role therefore needs only s3:PutObject (and s3:AbortMultipartUpload) on it. Retention (30 days) is a
// lifecycle rule on the bucket, not code: see backend/S3-QUARANTINE.md.
//
// ORDER. For an object in S3: copy to quarantine, check that exactly the scanned bytes arrived, and only then delete the original. Any
// failure before that leaves the original where it is (it stays blocked by its saved "infected" verdict).
// A LOCAL file stored before S3 is copied but never deleted: the quarantine expires after 30 days, and the application does not destroy a
// legacy document. It stays blocked in place for a person to deal with.
//
// Used only when documents live in S3. With local storage (development, tests) the callers keep their local quarantine folders.
const crypto = require('crypto');
const { StorageError } = require('./errors');
const { readQuarantineConfig } = require('./config');
const { createS3Adapter } = require('./s3.adapter');
const { hashStream } = require('./meter');
const { withFileStream } = require('./temp-file');

const PREFIX = 'infected';

let active = null;
let injected = null;

function adapter() {
  if (injected) return injected;
  if (!active) active = createS3Adapter({ config: readQuarantineConfig() });
  return active;
}

// Tests: inject a fake quarantine adapter (or reset with null).
function setQuarantineForTests(fake) {
  injected = fake || null;
  active = null;
}

// Are new documents written to S3 here? (A storage configuration that cannot even be read is judged by the switch itself.)
function isS3Mode() {
  try {
    return require('./index').activeProvider() === 's3';
  } catch {
    return String(process.env.STORAGE_PROVIDER || '').trim().toLowerCase() === 's3';
  }
}

// "infected/<yyyy>/<mm>/<32 hex>": random, with nothing from the user (no name, no extension, no id).
function quarantineKey(now = new Date()) {
  return `${PREFIX}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomBytes(16).toString('hex')}`;
}

const plain = (value, max) => String(value == null ? '' : value).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, max);

// What is recorded with the object, and nothing else: where it came from, the record's id when there is one, when, and the verdict.
function metadataFor({ source, recordId, signature, now }) {
  return {
    source: plain(source, 40), 'detected-at': now.toISOString(), 'scan-result': 'infected', signature: plain(signature || 'unknown', 120),
    ...(recordId != null && { 'record-id': plain(recordId, 20) }),
  };
}

// Puts one stream into quarantine. Resolves { key } only when exactly `sha256` (the bytes that were judged) arrived.
async function put(body, { sha256, source, recordId, signature, now = new Date() }) {
  // Listened to from the start: the upload below may fail (no quarantine bucket) before anything reads the body, whose open() may still fail later.
  if (body && typeof body.on === 'function') body.on('error', () => {});
  try {
    const key = quarantineKey(now);
    const stored = await adapter().upload(key, body, { contentType: 'application/octet-stream', metadata: metadataFor({ source, recordId, signature, now }) });
    if (sha256 && stored.sha256 !== sha256) throw new StorageError('file_changed', 'The quarantined bytes are not the ones that were scanned.');
    return { key };
  } catch (err) {
    if (body && typeof body.destroy === 'function') body.destroy();
    throw new StorageError('quarantine_failed', 'The infected file could not be quarantined.', { cause: (err && (err.code || err.name)) || 'unknown' });
  }
}

// A rejected NEW upload, still only a temporary file. The caller removes that file afterwards, whatever happens here: it is only read, and every
// stream on it is closed before this settles (storage/temp-file.js).
async function quarantineTempFile(file, details) {
  let sha256;
  try {
    sha256 = (await withFileStream(file, (body) => hashStream(body))).sha256;
  } catch (err) {
    throw new StorageError('quarantine_failed', 'The infected file could not be quarantined.', { cause: err && err.code });
  }
  return withFileStream(file, (body) => put(body, { ...details, sha256 }));
}

// An object that is already STORED. `from` reads it; `deleteFrom` (default: `from`) removes it; `keepOriginal` copies without removing.
// `sha256`: the checksum of the bytes that were found infected. Resolves { key, originalRemoved }; rejects, leaving the original
// untouched, when it could not be quarantined.
async function moveToQuarantine({ from, deleteFrom = from, keepOriginal = false, key: originalKey, sha256, ...details }) {
  let object;
  try {
    adapter(); // a missing or wrong quarantine configuration is found before the original is even read
    object = await from.download(originalKey);
  } catch (err) {
    throw new StorageError('quarantine_failed', 'The infected file could not be quarantined.', { cause: (err && (err.code || err.name)) || 'unknown' });
  }
  const { key } = await put(object.stream, { ...details, sha256 });
  let originalRemoved = false;
  if (keepOriginal) return { key, originalRemoved };
  try {
    await deleteFrom.delete(originalKey);
    originalRemoved = true;
    if (deleteFrom.exists && (await deleteFrom.exists(originalKey))) originalRemoved = false; // e.g. a copy in a read-only fallback bucket
  } catch { /* a failed delete leaves originalRemoved false; a failed existence check does not undo a successful delete */ }
  return { key, originalRemoved };
}

module.exports = { quarantineTempFile, moveToQuarantine, isS3Mode, setQuarantineForTests, quarantineKey, PREFIX };
