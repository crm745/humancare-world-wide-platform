const multer = require('multer');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const fs = require('fs');

// Two folders. Multer only STAGES an upload as a temporary file in STAGING_DIR; src/storage/ingest.js then checks it, scans it,
// moves it into the storage service (S3 or local, see src/storage) and removes the temporary file.
//
// UPLOAD_DIR is the root of the local storage adapter and the home of files stored before the storage service existed. Everything
// that stores, reads, scans or quarantines a LOCAL file uses this one constant, so changing it moves all of them together.
//   - With STORAGE_PROVIDER=s3, UPLOAD_DIR is only READ (older files stay reachable): it is not created here, and new uploads are
//     staged in a private folder under the operating system's temporary folder, never in it.
//   - Otherwise (local storage) uploads are staged in UPLOAD_DIR, as before.
// How UPLOAD_DIR is chosen:
//   - Test environment (NODE_ENV=test with UPLOAD_DIR set): only backend/.e2e-uploads, the one value the
//     safety guard accepts, so tests never write to, or delete from, the shared development folder.
//   - HC_UPLOAD_DIR (an absolute path is best; a relative one is resolved against the working directory):
//     keeps e.g. an integration session's files apart from the dev server's. Blank counts as unset.
//   - Otherwise backend/uploads.
// The two settings are never combined: a test run that also names HC_UPLOAD_DIR is refused instead of
// letting one silently win (the tests could otherwise write into, or clean, a real session's folder).
const DEFAULT_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads');
const customUploadDir = (process.env.HC_UPLOAD_DIR || '').trim();
const testMode = process.env.NODE_ENV === 'test' && Boolean(process.env.UPLOAD_DIR);
if (testMode && customUploadDir) {
  throw new Error('HC_UPLOAD_DIR must not be set together with UPLOAD_DIR in the test environment.');
}
let UPLOAD_DIR = DEFAULT_UPLOAD_DIR;
if (testMode) UPLOAD_DIR = require('../common/safety/test-database-guard').resolveTestUploadsDir(process.env.UPLOAD_DIR);
else if (customUploadDir) UPLOAD_DIR = path.resolve(customUploadDir);

// S3 mode (never in a test run that names its own UPLOAD_DIR): temporary files go to the operating system's temporary folder.
const s3Mode = !testMode && String(process.env.STORAGE_PROVIDER || '').trim().toLowerCase() === 's3';
const STAGING_DIR = s3Mode ? path.join(os.tmpdir(), 'humancare-upload-staging') : UPLOAD_DIR;
if (s3Mode) {
  fs.mkdirSync(STAGING_DIR, { recursive: true, mode: 0o700 });
  // The temporary folder is shared by every account on the machine: refuse a link, or a folder someone else made under this name.
  const stat = fs.lstatSync(STAGING_DIR);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('The upload staging folder in the temporary directory is not a folder owned by this account.');
  }
} else {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// A staged upload's name: "<milliseconds>-<random>-<safe name>". The random part keeps two uploads of the same name in the same
// millisecond from overwriting each other.
const STAGED_NAME = /^\d{13}-[a-f0-9]{12}-/;
const STALE_STAGED_MS = 60 * 60 * 1000;

// Removes temporary files a crashed or killed process left behind. Only in the dedicated S3 staging folder (never in UPLOAD_DIR,
// which holds stored files), only files this module named, and only once they are too old to belong to a running request.
async function removeStaleStagedUploads({ now = Date.now(), maxAgeMs = STALE_STAGED_MS } = {}) {
  if (STAGING_DIR === UPLOAD_DIR) return 0;
  let removed = 0;
  for (const entry of await fs.promises.readdir(STAGING_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !STAGED_NAME.test(entry.name)) continue;
    const file = path.join(STAGING_DIR, entry.name);
    try {
      if (now - (await fs.promises.stat(file)).mtimeMs < maxAgeMs) continue;
      await fs.promises.rm(file, { force: true });
      removed += 1;
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[upload] a stale temporary file could not be removed (${err.code || 'unknown error'}).`);
    }
  }
  return removed;
}

const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, STAGING_DIR),
  filename: (req, file, cb) => {
    // At most 120 characters of the client's name, keeping the end so the extension survives: it must fit the file system.
    const safeName = file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '_').slice(-120);
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${safeName}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new Error('Unsupported file type. Allowed: PDF, JPG, PNG, WEBP, DOC, DOCX.'));
    }
    cb(null, true);
  },
});

// Patient-facing uploads: PDF, JPEG, PNG and WEBP only (no Word documents). The same policy is enforced again, on the file's real
// content, in src/storage/ingest.js; this filter only refuses the obvious case early.
const PATIENT_MIME_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
const uploadPatient = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!PATIENT_MIME_TYPES.includes(file.mimetype)) return cb(new Error('Unsupported file type. Allowed: PDF, JPG, PNG, WEBP.'));
    return cb(null, true);
  },
});

module.exports = { upload, uploadPatient, UPLOAD_DIR, STAGING_DIR, removeStaleStagedUploads };
