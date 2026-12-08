// Cross-process persistent JSON store with atomic file replacement and exclusive lockfile coordination.
// Used by the fake Bitrix and fake Razorpay services so API, worker and E2E driver processes share
// deterministic state on disk without in-memory divergence.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LOCK_TIMEOUT_MS = 10000;
const STALE_LOCK_MS = 30000;
const RETRY_SLEEP_MS = 15;

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  const arr = new Int32Array(buf);
  Atomics.wait(arr, 0, 0, ms);
}

function acquireLockSync(lockFile, timeoutMs = LOCK_TIMEOUT_MS) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      return;
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch { /* lock released concurrently */ }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for persistent fake store lock: ${path.basename(lockFile)}`);
      }
      sleepSync(RETRY_SLEEP_MS);
    }
  }
}

function releaseLockSync(lockFile) {
  try {
    fs.unlinkSync(lockFile);
  } catch { /* already gone */ }
}

function writeJsonAtomicSync(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonOrInitSync(filePath, createInitial) {
  if (!fs.existsSync(filePath)) {
    const initial = createInitial();
    writeJsonAtomicSync(filePath, initial);
    return initial;
  }
  const text = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(text);
}

function createPersistentStore({ stateFile, createInitial }) {
  if (!stateFile) throw new Error('stateFile is required for persistent fake store');
  const resolved = path.resolve(stateFile);
  const lockFile = `${resolved}.lock`;

  const init = () => {
    acquireLockSync(lockFile);
    try {
      return readJsonOrInitSync(resolved, createInitial);
    } finally {
      releaseLockSync(lockFile);
    }
  };

  const read = () => {
    acquireLockSync(lockFile);
    try {
      return readJsonOrInitSync(resolved, createInitial);
    } finally {
      releaseLockSync(lockFile);
    }
  };

  const update = (mutator) => {
    acquireLockSync(lockFile);
    try {
      const state = readJsonOrInitSync(resolved, createInitial);
      const result = mutator(state);
      writeJsonAtomicSync(resolved, state);
      return result;
    } finally {
      releaseLockSync(lockFile);
    }
  };

  return { stateFile: resolved, init, read, update };
}

module.exports = { createPersistentStore, acquireLockSync, releaseLockSync, writeJsonAtomicSync };
