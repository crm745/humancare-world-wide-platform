// The temporary file of an upload (made by multer): who may delete it, and how it is read.
//
// OWNER. The flow that holds the upload deletes it, and only through discardTempFile: ingestUpload once it is called, documents/legacy-scan.js
// when it refuses a file, a controller or service for what it turns away before that. Deleting twice is expected and harmless.
// BORROWERS (validation, the scanner, quarantine, the storage adapters) only read it. They never delete it, and they close what they opened before
// they answer, so the owner's delete never runs against an open() still waiting.
const fs = require('fs');

// Removes the file. Resolves true when it is gone, whether or not it was still there (`force` ignores exactly "no such file"). Any other failure is
// logged by its code (never the path or the client's file name) and resolves false: it must not replace the outcome of the upload.
async function discardTempFile(file) {
  try {
    await fs.promises.rm(file, { force: true });
    return true;
  } catch (err) {
    console.error(`[upload] a temporary upload file could NOT be removed (${(err && err.code) || 'unknown error'}); it must be removed by hand.`);
    return false;
  }
}

// Runs `work` on a read stream of the file and settles only after that stream is closed, however `work` ends. The listener is attached at once, so a
// stream that `work` never got to read cannot raise an unhandled error; a read error reaches the caller through `work`, which is consuming it.
async function withFileStream(file, work) {
  const stream = fs.createReadStream(file);
  stream.on('error', () => {});
  const closed = new Promise((resolve) => { stream.once('close', resolve); });
  try {
    return await work(stream);
  } finally {
    stream.destroy();
    await closed;
  }
}

module.exports = { discardTempFile, withFileStream };
