// The processes of one Commercial run: recorded as they start, together with their descendants, and recovered if a run died.
// OWNERSHIP is established only by identity: PID + creation time, for a process that was recorded either
//   * as a ROOT (this tool spawned it: its parent was this orchestrator; its command line still carries every marker), or
//   * as a DESCENDANT, seen while its parent was itself verified alive (parent PID matches and it was created no earlier than that parent; same image name).
// A name or command line alone never makes a process ours: a lookalike is reported and left alone. A run is "recovered" only when every recorded process is
// confirmed gone; anything unresolved stops the next run. A child created and orphaned between two snapshots is not recorded and is never ended.
// A dead orchestrator's children that were never recorded (and their descendants) are UNPROVEN: never ended, kept on record, and unresolved while they live.
// The in-process servers (proxy, static web server, forwarder) are recorded with the orchestrator's own PID and are never terminated separately.
const fs = require('fs');
const path = require('path');

const PID_FILE = 'commercial-pids.json';
const ORCHESTRATOR_RUN = /synthetic-e2e-orchestrator[\\/]run\.js/;
// A harmless node option that makes a child's command line name its run.
const runMarker = (runId) => `--conditions=hc-e2e-${runId}`;

const defaultListProcesses = () => require('../processGuard').listProcesses();
const defaultListProcessesAsync = () => require('../processGuard').listProcessesAsync();
const defaultKill = (pid) => process.kill(pid);

// Never tracked: conhost belongs to a console, not to a run (ending it could close the terminal); the other is this tool's own momentary process listing.
const untracked = (p) => /^conhost\.exe$/i.test(p.name || '') || /Get-CimInstance Win32_Process|Get-NetTCPConnection/.test(p.commandLine || '');
const byPid = (listing) => new Map(listing.map((p) => [p.pid, p]));
const notBefore = (child, parent) => Boolean(child.created && parent.created && BigInt(child.created) >= BigInt(parent.created));
const isOpen = (entry) => !entry.inProcess && !entry.endedAt;
// Positively gone: no process has the PID, or the one that has it was created at another time.
const isGone = (entry, live) => !live || Boolean(entry.created && live.created && entry.created !== live.created);
const sameIdentity = (entry, live) => Boolean(entry.created && live && live.created === entry.created);
function isOwned(entry, live) {
  if (!sameIdentity(entry, live)) return false;
  if (entry.source === 'descendant') return entry.name === live.name;
  return Array.isArray(entry.markers) && entry.markers.length > 0 && entry.markers.every((marker) => (live.commandLine || '').includes(marker));
}
const now = () => new Date().toISOString();

// Marks what is positively gone. Nothing else changes.
function reconcile(entries, listing) {
  const live = byPid(listing);
  for (const entry of entries) if (isOpen(entry) && isGone(entry, live.get(entry.pid))) entry.endedAt = now();
}

// Adds every not-yet-recorded descendant of a verified live process: recorded entries that are still owned, plus `anchors` ({ pid, created, role }).
function discover(entries, anchors, listing) {
  const live = byPid(listing);
  const verified = new Map();
  for (const entry of entries) if (isOpen(entry) && isOwned(entry, live.get(entry.pid))) verified.set(entry.pid, { created: entry.created, role: entry.rootRole || entry.role });
  for (const anchor of anchors) if (sameIdentity(anchor, live.get(anchor.pid))) verified.set(anchor.pid, { created: anchor.created, role: anchor.role });
  for (let added = true; added;) {
    added = false;
    for (const p of listing) {
      if (verified.has(p.pid) || untracked(p)) continue;
      const parent = verified.get(p.parentPid);
      if (!parent || !notBefore(p, parent)) continue;
      if (!entries.some((e) => e.pid === p.pid && e.created === p.created)) {
        entries.push({
          role: `descendant of ${parent.role}`, rootRole: parent.role, source: 'descendant', pid: p.pid, created: p.created, name: p.name, parentPid: p.parentPid, parentCreated: parent.created,
          markers: [], inProcess: false, startedAt: now(), endedAt: null,
        });
      }
      verified.set(p.pid, { created: p.created, role: parent.role });
      added = true;
    }
  }
}

// The live children of a DEAD orchestrator that are not on record, with their descendants, plus those found by an earlier recovery that are still the same
// process. Nothing proves they are this run's, so they are never ended; nothing proves they are not, so the run is not recovered while one lives.
function unprovenProcesses(data, listing, currentPid) {
  const live = byPid(listing);
  const holder = live.get(data.ownerPid); // a later process that was given the dead orchestrator's PID: what it started is its own
  const before = (a, b) => Boolean(a && b && BigInt(a) < BigInt(b));
  // The same process by identity; without both creation times, only an entry still open (it is already unresolved) stands for the PID.
  const onRecord = (p) => data.processes.some((e) => !e.inProcess && e.pid === p.pid && (e.created && p.created ? e.created === p.created : isOpen(e)));
  const found = new Map();
  for (const earlier of data.unproven || []) {
    const p = live.get(earlier.pid);
    if (p && !isGone(earlier, p)) found.set(p.pid, p);
  }
  for (let added = true; added;) {
    added = false;
    for (const p of listing) {
      if (p.pid === currentPid || found.has(p.pid) || onRecord(p) || untracked(p)) continue;
      const parent = found.get(p.parentPid);
      const ofDead = p.parentPid === data.ownerPid && !before(p.created, data.ownerCreated) && !(holder && holder.created && p.created && !before(p.created, holder.created));
      if (ofDead || (parent && !before(p.created, parent.created))) { found.set(p.pid, p); added = true; }
    }
  }
  return [...found.values()];
}

// Descendants (newest recorded first, so the deepest go first), then the roots.
const killOrder = (entries) => {
  const open = entries.filter(isOpen);
  return [...open.filter((e) => e.source === 'descendant').reverse(), ...open.filter((e) => e.source !== 'descendant')];
};

function readState(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || !Array.isArray(data.processes)) throw new Error('not a process record');
  return data;
}

// The registry of the current orchestrator for one run. An existing record of the run (a resume) is kept and appended to.
function createRegistry(runDir, runId, { ownerPid = process.pid, listProcesses = defaultListProcesses, listProcessesAsync = defaultListProcessesAsync, kill = defaultKill } = {}) {
  const file = path.join(runDir, PID_FILE);
  let earlier = [];
  if (fs.existsSync(file)) {
    try { earlier = readState(file).processes; } catch { throw Object.assign(new Error('the process record of this run cannot be read'), { code: 'pid_file_unreadable' }); }
  }
  const owner = listProcesses().find((p) => p.pid === ownerPid);
  const state = { runId, ownerPid, ownerCreated: (owner && owner.created) || '', recovered: false, processes: earlier };
  const save = () => { fs.writeFileSync(file, JSON.stringify(state, null, 2)); };
  const anchors = () => (state.ownerCreated ? [{ pid: ownerPid, created: state.ownerCreated, role: 'orchestrator' }] : []);
  const snapshot = () => {
    const listing = listProcesses();
    reconcile(state.processes, listing);
    discover(state.processes, anchors(), listing);
    save();
    return listing;
  };
  save();
  let closed = false;
  let observing = false;
  return {
    // A snapshot that does not block the event loop (periodic, during registration). It only ADDS descendants: its listing may already be old, so it never
    // marks anything gone. Does nothing once the record is being closed.
    observe: async () => {
      if (closed || observing) return false;
      observing = true;
      try {
        const listing = await listProcessesAsync();
        if (closed) return false;
        discover(state.processes, anchors(), listing);
        save();
        return true;
      } finally {
        observing = false;
      }
    },
    // The PIDs of one recorded root and its recorded descendants, all verified alive NOW; null when the root cannot be verified as this run's.
    verifiedTree: (role, pid) => {
      const live = byPid(snapshot());
      const root = state.processes.find((e) => e.role === role && e.source === 'root' && e.pid === pid && isOpen(e));
      if (!root || !isOwned(root, live.get(pid))) return null;
      return [pid, ...state.processes.filter((e) => isOpen(e) && e.source === 'descendant' && e.rootRole === role && isOwned(e, live.get(e.pid))).map((e) => e.pid)];
    },
    add: (role, pid, markers = [], { inProcess = false } = {}) => {
      const entry = { role, source: 'root', pid, created: '', name: '', parentPid: ownerPid, parentCreated: state.ownerCreated, markers, inProcess, startedAt: now(), endedAt: null };
      const record = (identity) => {
        const known = identity && state.processes.findIndex((e) => e.pid === pid && e.created === identity.created);
        if (identity) Object.assign(entry, { created: identity.created, name: identity.name });
        if (identity && known >= 0) state.processes[known] = entry; else state.processes.push(entry);
        save();
      };
      if (inProcess) { record(null); return; }
      let listing;
      try { listing = listProcesses(); } catch (err) { record(null); throw err; } // on record without an identity: never ended, never counted as recovered while alive
      // Its identity is taken only from a process whose parent is this orchestrator.
      record(listing.find((p) => p.pid === pid && p.parentPid === ownerPid) || null);
    },
    // The child process object reported its exit.
    ended: (pid) => {
      for (const entry of state.processes) if (entry.pid === pid && entry.source === 'root' && isOpen(entry)) entry.endedAt = now();
      save();
    },
    snapshot,
    // Records the trees while their parents are alive, then ends every process that is verifiably this run's. Fast: used on shutdown and console closure.
    terminate: () => {
      const live = byPid(snapshot());
      const killed = [];
      for (const entry of killOrder(state.processes)) {
        if (!isOwned(entry, live.get(entry.pid))) continue;
        try { kill(entry.pid); killed.push(entry.pid); } catch { /* close() and the next run's recovery decide whether it is gone */ }
      }
      return killed;
    },
    // Recovered only when every recorded process is confirmed gone.
    close: () => {
      closed = true;
      state.recovered = false;
      snapshot();
      state.recovered = !state.processes.some(isOpen);
      save();
      return state.recovered;
    },
    list: () => state.processes.map((p) => ({ ...p })),
  };
}

// Before a new run: ends what a dead run left behind and is verifiably its own. Returns { terminated, unresolved, unverified }; a caller must not start while
// `unresolved` is not empty. `unverified` is reported only. `listProcesses` throws on an untrustworthy listing: nothing is ended then.
function recoverOrphans(runsDir, { listProcesses = defaultListProcesses, kill = defaultKill, ownerPid = process.pid } = {}) {
  const terminated = [];
  const unresolved = [];
  const unverified = [];
  let runDirs = [];
  try { runDirs = fs.readdirSync(runsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (err) {
    if (err.code === 'ENOENT') return { terminated, unresolved, unverified };
    throw err;
  }
  for (const runId of runDirs) {
    const file = path.join(runsDir, runId, PID_FILE);
    if (!fs.existsSync(file)) continue;
    let data;
    try { data = readState(file); } catch { unresolved.push({ runId, reason: `unreadable ${PID_FILE}` }); continue; }
    if (data.recovered && !data.processes.some(isOpen)) continue;
    let listing = listProcesses();
    let live = byPid(listing);
    const owner = live.get(data.ownerPid);
    if (owner && (data.ownerCreated ? owner.created === data.ownerCreated : ORCHESTRATOR_RUN.test(owner.commandLine))) {
      if (data.ownerPid !== ownerPid) unresolved.push({ runId, pid: data.ownerPid, reason: 'that run is still active' });
      continue;
    }
    discover(data.processes, [], listing);
    fs.writeFileSync(file, JSON.stringify(data, null, 2)); // the trees are on record before anything is ended
    reconcile(data.processes, listing);
    const attempted = [];
    for (const entry of killOrder(data.processes)) {
      const current = live.get(entry.pid);
      if (!isOwned(entry, current)) {
        unresolved.push({ runId, role: entry.role, pid: entry.pid, reason: entry.created && current.created ? 'not verifiably a process this run started' : 'its identity cannot be verified' });
        continue;
      }
      let error = null;
      try { kill(entry.pid); } catch (err) { error = err.code || err.message; }
      attempted.push({ entry, error });
    }
    if (attempted.length) {
      listing = listProcesses(); // confirmed, not assumed
      live = byPid(listing);
      for (const { entry, error } of attempted) {
        const item = { runId, role: entry.role, pid: entry.pid };
        if (isGone(entry, live.get(entry.pid))) { entry.endedAt = now(); terminated.push(item); } else unresolved.push({ ...item, reason: error || 'still running after the attempt to end it' });
      }
    }
    const unproven = unprovenProcesses(data, listing, ownerPid);
    data.unproven = unproven.map((p) => ({ pid: p.pid, created: p.created, name: p.name }));
    for (const p of unproven) unresolved.push({ runId, pid: p.pid, name: p.name, reason: 'an unrecorded child of the dead orchestrator: ownership cannot be proven, so it is not touched' });
    // Lookalikes: they name this run or were started under one of its process ids, but were never recorded. Reported, never ended, never counted.
    const recorded = new Set(data.processes.map((e) => `${e.pid}:${e.created}`));
    for (const p of listing) {
      if (p.pid === ownerPid || recorded.has(`${p.pid}:${p.created}`) || untracked(p) || unproven.includes(p)) continue;
      const childOfRecorded = data.processes.some((e) => !e.inProcess && e.pid === p.parentPid && notBefore(p, e));
      if (childOfRecorded || (p.commandLine || '').includes(runId)) unverified.push({ runId, pid: p.pid, name: p.name, reason: 'looks related but was never recorded: not touched' });
    }
    data.recovered = !data.processes.some(isOpen) && !unproven.length;
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  }
  return { terminated, unresolved, unverified };
}

module.exports = { PID_FILE, runMarker, createRegistry, recoverOrphans };
