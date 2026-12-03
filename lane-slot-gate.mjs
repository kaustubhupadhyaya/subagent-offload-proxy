// Machine-wide lane slot gate. Every lane launcher takes one slot here before it starts a worker
// process. There is no cap: a launcher takes the lowest unused slot number at once.
//
// The only wait is the commit guard (2026-12-02, owner: "All work, not just high priority work,
// start immediately"; "If there is RAM, give the workers as much space as they need"). While
// committed memory is at or above lanes.commitGuardPct (default 95) of the commit limit, no new
// lane starts. The percent comes from lane-slots/room/state.json (written every 2 s by the
// room-maker) when that file's ms is under 10 s old; otherwise this process reads the commit
// itself, at most once per 10 s, and a failed read starts the lane. Waiters go high priority
// first, then in launch order, poll every 2 s with timers only, and write quiet progress.
//
// A slot is a lock file slot-N.lock in ~/.claude/state/lane-slots/, written complete in one step
// (temp file, then a hard link to the lock name, which fails if the name exists). Fields: pid,
// name, token, startedMs, startedIst, priority ("high" or "normal"), session (launching Claude
// session id or null), laneId. A lock owned by a dead PID, unparsable, or older than 180 minutes
// is reclaimed, but never one younger than 10 s. Every acquire and release appends one row to
// lane-slots/log/gate-YYYY-MM-DD.jsonl.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const HOME = os.homedir();
const ROUTER_DIR = process.env.DSWORKER_ROUTER_DIR || path.join(HOME, 'GitHub', 'claude-subagent-router');
const CONFIG_PATH = path.join(ROUTER_DIR, 'router.json');
const SLOT_DIR = process.env.DSWORKER_SLOT_DIR || path.join(HOME, '.claude', 'state', 'lane-slots');
const LOG_DIR = path.join(SLOT_DIR, 'log');
const ROOM_STATE = path.join(SLOT_DIR, 'room', 'state.json');
const STATE_DIR = path.join(HOME, '.claude', 'state');
const LANE_RUNS = path.join(STATE_DIR, 'leader-lane-runs.jsonl');
const PRIORITY_DIR = path.join(STATE_DIR, 'leader-runs', 'priority');
const MAX_AGE_MS = 180 * 60_000;
const MIN_RECLAIM_AGE_MS = 10_000;
const POLL_MS = 2000;
const DEFAULT_GUARD_PCT = 95;
const ROOM_FRESH_MS = 10_000;
const SELF_READ_EVERY_MS = 10_000;
const MARKER_STALE_MS = 60_000;
const PROGRESS_EVERY_MS = 60_000;
const LOG_KEEP_DAYS = 14;

const p2 = (n) => String(n).padStart(2, '0');
const clock = (d = new Date()) => `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
const day = (d = new Date()) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = () => Math.random().toString(36).slice(2, 8);
const openHandles = new Set();

function cleanName(name) {
  return String(name || 'lane').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'lane';
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function guardPct() {
  const n = Number(readJson(CONFIG_PATH)?.lanes?.commitGuardPct);
  return Number.isFinite(n) && n > 0 && n <= 100 ? n : DEFAULT_GUARD_PCT;
}

// RAM floor (owner, 2026-12-02 21:50 IST: "leave 1gb of ram free always while calculating subagent spawning"). A lane starts
// only while free MB minus perLaneMb for every lane that took a lock in the last settleSeconds minus perLaneMb for this
// lane is at least ramFloorMb. Applies to every lane, high priority included. Read from router.json on every poll.
function admission() {
  const a = readJson(CONFIG_PATH)?.lanes?.admission || {};
  const num = (v, d) => (v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  return { ramFloorMb: num(a.ramFloorMb, 1024), perLaneMb: num(a.perLaneMb, 330), settleSeconds: num(a.settleSeconds, 60) };
}

function recentLocks(settleSeconds) {
  let n = 0;
  try {
    for (const name of fs.readdirSync(SLOT_DIR)) {
      if (!/^slot-\d+\.lock$/.test(name)) continue;
      const lock = readJson(path.join(SLOT_DIR, name));
      if (lock && Date.now() - lock.startedMs <= settleSeconds * 1000) n++;
    }
  } catch { /* no slot folder */ }
  return n;
}

const REQUEST_FILE = path.join(SLOT_DIR, 'room', 'request.json');

// request.json: written atomically on every poll while a high lane waits for RAM, deleted when none does.
function updateRequest(queue, adm, availMb, recent) {
  const highs = queue.filter((e) => e.value.priority === 'high' && e.value.ramWaiting === true);
  try {
    if (!highs.length) {
      fs.unlinkSync(REQUEST_FILE);
      return;
    }
    fs.mkdirSync(path.dirname(REQUEST_FILE), { recursive: true });
    const short = Math.max(0, Math.round(adm.ramFloorMb - availMb + adm.perLaneMb * recent));
    const now = new Date();
    const body = { updatedMs: now.getTime(), updatedIst: `${day(now)} ${clock(now)} IST`, highWaiting: highs.length, needMb: adm.perLaneMb * highs.length + short, lanes: highs.map((e) => e.value.name) };
    const tmp = `${REQUEST_FILE}.tmp-${process.pid}-${rand()}`;
    fs.writeFileSync(tmp, JSON.stringify(body) + String.fromCharCode(10));
    fs.renameSync(tmp, REQUEST_FILE);
  } catch { /* nothing to delete, or another waiter replaced it */ }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

// ---- priority at launch
// The launching session is the one in leader-lane-runs.jsonl (latest record for this lane name
// today); it is high when its priority file says active and its sessionPid is alive.
export function resolveLanePriority({ names = [], override = '' } = {}) {
  let session = null;
  try {
    const st = fs.statSync(LANE_RUNS);
    const len = Math.min(st.size, 512 * 1024);
    const fd = fs.openSync(LANE_RUNS, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    const today = day();
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      let r;
      try { r = JSON.parse(lines[i]); } catch { continue; }
      if (r && r.day === today && names.includes(r.name) && typeof r.session === 'string') {
        session = r.session;
        break;
      }
    }
  } catch {
    session = null;
  }
  if (override === 'high' || override === 'normal') return { priority: override, session };
  let priority = 'normal';
  if (session && /^[A-Za-z0-9-]{8,64}$/.test(session)) {
    const rec = readJson(path.join(PRIORITY_DIR, `${session}.json`));
    if (rec && rec.state === 'active' && pidAlive(rec.sessionPid)) priority = 'high';
  }
  return { priority, session };
}

// ---- locks
function stale(file) {
  let mtimeMs;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return false;
  }
  if (Date.now() - mtimeMs < MIN_RECLAIM_AGE_MS) return false;
  const lock = readJson(file);
  if (!lock?.pid || !lock?.startedMs) return true;
  if (Date.now() - lock.startedMs < MIN_RECLAIM_AGE_MS) return false;
  if (Date.now() - lock.startedMs > MAX_AGE_MS) return true;
  return !pidAlive(lock.pid);
}

function reclaim(file) {
  try {
    if (stale(file)) fs.unlinkSync(file);
  } catch {
    /* another launcher may have removed it first */
  }
}

function countLocks() {
  try {
    return fs.readdirSync(SLOT_DIR).filter((n) => /^slot-\d+\.lock$/.test(n)).length;
  } catch {
    return 0;
  }
}

// Writes the whole lock to a temp file, then links it to the lock name. A name that exists makes
// linkSync fail with EEXIST, so a reader never sees a half-written lock and no two lanes share a number.
function tryTakeSlot(handle) {
  const body = `${JSON.stringify(handle.lockBody())}\n`;
  const tmp = path.join(SLOT_DIR, `.tmp-slot-${process.pid}-${rand()}`);
  fs.writeFileSync(tmp, body);
  try {
    for (let k = 1; k < 100000; k++) {
      const file = path.join(SLOT_DIR, `slot-${k}.lock`);
      if (fs.existsSync(file)) {
        reclaim(file);
        if (fs.existsSync(file)) continue;
      }
      try {
        fs.linkSync(tmp, file);
        return { k, file };
      } catch (e) {
        if (e?.code === 'EEXIST') continue;
        // A folder on a filesystem without hard links (D: here answers EISDIR): exclusive create, then fill. The
        // 10 s rule in stale() keeps a half-filled lock from being reclaimed.
        if (!fs.existsSync(file)) {
          try {
            fs.writeFileSync(file, body, { flag: 'wx' });
            return { k, file };
          } catch (e2) {
            if (e2?.code === 'EEXIST') continue;
            throw e2;
          }
        }
        continue;
      }
    }
    return null;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}

// ---- commit guard
let selfRead = { at: 0, pct: null, pending: null };

// GetPerformanceInfo through Python's ctypes: CommitTotal and CommitLimit in pages. Proven 2026-12-02 at 2 to 4 s on a
// loaded machine (PowerShell Get-CimInstance took 20 s to 65 s, and typeperf failed from a node child).
const COMMIT_PY = [
  'import ctypes as c',
  'class P(c.Structure):',
  ' _fields_=[(n,c.c_size_t) for n in "cb CommitTotal CommitLimit CommitPeak PhysicalTotal PhysicalAvailable SystemCache KernelTotal KernelPaged KernelNonpaged PageSize HandleCount ProcessCount ThreadCount".split()]',
  'p=P();p.cb=c.sizeof(p)',
  'c.windll.psapi.GetPerformanceInfo(c.byref(p),p.cb)',
  'print(p.CommitTotal,p.CommitLimit)',
].join(String.fromCharCode(10));
function readCommitSelf() {
  return new Promise((resolve) => {
    execFile('python.exe', ['-I', '-c', COMMIT_PY], { windowsHide: true, timeout: 8000 }, (err, out) => {
      if (err) return resolve(null);
      const [used, limit] = String(out).trim().split(/\s+/).map(Number);
      resolve(limit > 0 && used >= 0 ? (used * 100) / limit : null);
    });
  });
}

// Returns { pct, source }; pct null means unknown, and an unknown commit never holds a lane.
async function commitPct() {
  const room = readJson(ROOM_STATE);
  if (room && Number.isFinite(room.ms) && Date.now() - room.ms <= ROOM_FRESH_MS && Number.isFinite(room.commitPct)) {
    return { pct: room.commitPct, source: 'room' };
  }
  if (Date.now() - selfRead.at < SELF_READ_EVERY_MS) return { pct: selfRead.pct, source: 'self-cached' };
  if (!selfRead.pending) {
    selfRead.at = Date.now();
    selfRead.pending = readCommitSelf().then((pct) => {
      selfRead.pct = pct;
      selfRead.at = Date.now();
      selfRead.pending = null;
      return pct;
    });
  }
  return { pct: await selfRead.pending, source: 'self' };
}

// ---- record, markers, queue
function writeRecord(event, handle, extra = {}) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const row = {
      t: `${day()} ${clock()}`,
      event,
      name: handle.name,
      id: handle.id,
      pid: process.pid,
      slot: handle.slot,
      priority: handle.priority,
      queuedIst: handle.queuedIst,
      waitS: extra.waitS ?? handle.waitS ?? 0,
      slotsInUse: extra.slotsInUse ?? countLocks(),
      guardPct: guardPct(),
      commitPct: handle.lastPct == null ? null : Math.round(handle.lastPct * 10) / 10,
      freeMb: Math.round(os.freemem() / 1048576),
    };
    if (event === 'release') row.heldS = extra.heldS ?? 0;
    fs.appendFileSync(path.join(LOG_DIR, `gate-${day()}.jsonl`), `${JSON.stringify(row)}\n`);
  } catch {
    /* the record is best effort and never stops a lane */
  }
}

function pruneLogs() {
  try {
    const cutoff = day(new Date(Date.now() - LOG_KEEP_DAYS * 86_400_000));
    for (const n of fs.readdirSync(LOG_DIR)) {
      const m = /^gate-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(n);
      if (m && m[1] < cutoff) {
        try { fs.unlinkSync(path.join(LOG_DIR, n)); } catch { /* already gone */ }
      }
    }
  } catch {
    /* no log folder yet */
  }
}

function writeMarker(handle) {
  const body = `${JSON.stringify({ pid: process.pid, name: handle.name, id: handle.id, registeredMs: handle.registeredMs, priority: handle.priority, ramWaiting: handle.ramWaiting === true })}\n`;
  const tmp = `${handle.queueFile}.tmp-${process.pid}-${rand()}`;
  try {
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, handle.queueFile);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* the rename never happened */ }
    return false;
  }
}

function touchMarker(handle) {
  try {
    const now = new Date();
    fs.utimesSync(handle.queueFile, now, now);
    return true;
  } catch {
    return false;
  }
}

function releaseHandleSync(handle) {
  if (!handle || handle.released) return;
  handle.released = true;
  openHandles.delete(handle);
  try { fs.unlinkSync(handle.queueFile); } catch { /* never queued, or already gone */ }
  if (!handle.file) return;
  const file = handle.file;
  handle.file = '';
  try {
    const lock = readJson(file);
    if (lock?.token === handle.token && lock.pid === process.pid) fs.unlinkSync(file);
  } catch {
    /* already gone, or taken over after a reclaim */
  }
  if (!handle.acquiredMs) return;
  writeRecord('release', handle, { heldS: Math.round((Date.now() - handle.acquiredMs) / 1000) });
}

process.on('exit', () => {
  for (const handle of [...openHandles]) releaseHandleSync(handle);
});

// Live waiters: high priority first, then launch order. Only queue-*.json markers of this gate
// (they carry registeredMs); a marker not touched for 60 s, or of a dead PID, is dropped.
function queueMarkers() {
  let names = [];
  try {
    names = fs.readdirSync(SLOT_DIR).filter((n) => /^queue-.*\.json$/.test(n));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const file = path.join(SLOT_DIR, n);
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      continue;
    }
    if (Date.now() - mtimeMs > MARKER_STALE_MS) {
      try { fs.unlinkSync(file); } catch { /* removed first by another */ }
      continue;
    }
    const value = readJson(file);
    if (!value?.registeredMs) continue;
    if (!pidAlive(value.pid)) {
      try { fs.unlinkSync(file); } catch { /* removed first by another */ }
      continue;
    }
    out.push({ file, value });
  }
  const rank = (e) => (e.value.priority === 'high' ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || a.value.registeredMs - b.value.registeredMs || a.file.localeCompare(b.file));
}

function writeQueued(progressFile, position, total, name, pct, limit) {
  if (!progressFile) return;
  const why = pct == null ? '' : `, commit guard ${pct.toFixed(1)}% of the limit, holds at ${limit}%`;
  try {
    fs.appendFileSync(progressFile, `[${clock()}] queued, position ${position} of ${total} (lane ${name})${why}\n`);
  } catch {
    /* progress is best effort */
  }
}

function writeRam(progressFile, availMb, needMb, floorMb) {
  if (!progressFile) return;
  const f = (n) => Math.round(n).toLocaleString('en-US');
  const kept = floorMb === 1024 ? '1 GB' : `${f(floorMb)} MB`;
  try {
    fs.appendFileSync(progressFile, `[${clock()}] waiting for RAM: ${f(availMb)} MB free, needs ${f(needMb)} MB (${kept} kept free)` + String.fromCharCode(10));
  } catch {
    /* progress is best effort */
  }
}

function notifyWait(onWait, payload) {
  if (typeof onWait !== 'function') return;
  try {
    onWait(payload);
  } catch {
    /* a listener's error never stops a lane from acquiring */
  }
}

async function acquireLaneSlot({ name = 'lane', progressFile = '', laneId = '', onWait, priority = 'normal', session = null } = {}) {
  fs.mkdirSync(SLOT_DIR, { recursive: true });
  pruneLogs();
  const laneName = cleanName(name);
  const id = cleanName(laneId || `${laneName}-${process.pid}-${rand()}`);
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const queuedAt = Date.now();
  const handle = {
    file: '',
    token,
    queueFile: path.join(SLOT_DIR, `queue-${id}.json`),
    name: laneName,
    id,
    priority: priority === 'high' ? 'high' : 'normal',
    session: typeof session === 'string' && session ? session : null,
    registeredMs: queuedAt,
    queuedIst: `${day()} ${clock()} IST`,
    slot: 0,
    acquiredMs: 0,
    waitS: 0,
    lastPct: null,
    released: false,
    queued: false,
    ramWaiting: false,
    lockBody() {
      const now = Date.now();
      return {
        pid: process.pid,
        name: laneName,
        token,
        startedMs: now,
        startedIst: `${day()} ${clock()} IST`,
        priority: this.priority,
        session: this.session,
        laneId: id,
      };
    },
  };
  openHandles.add(handle);
  let lastPosition = 0;
  let lastTotal = 0;
  let lastWriteMs = 0;
  let lastRam = false;
  try {
    while (true) {
      const { pct } = await commitPct();
      handle.lastPct = pct;
      const limit = guardPct();
      const adm = admission();
      const recent = recentLocks(adm.settleSeconds);
      const availMb = os.freemem() / 1048576;
      const needMb = adm.ramFloorMb + adm.perLaneMb * (recent + 1);
      const ramBlocked = availMb < needMb;
      const blocked = ramBlocked || (pct != null && pct >= limit);
      handle.ramWaiting = ramBlocked;
      let rank = 0;
      let total = 1;
      if (handle.queued) {
        // Every poll touches the marker; a waiter that finds it gone writes it again with its original time.
        writeMarker(handle); // atomic rename: refreshes the touch time and the ramWaiting flag
      }
      const queue = queueMarkers();
      const mine = queue.findIndex((e) => e.file === handle.queueFile);
      const hi = (p) => (p === 'high' ? 0 : 1);
      const ahead = mine >= 0
        ? mine
        : queue.filter((e) => hi(e.value.priority) < hi(handle.priority) || (hi(e.value.priority) === hi(handle.priority) && e.value.registeredMs <= queuedAt)).length;
      rank = ahead;
      total = Math.max(queue.length + (mine >= 0 ? 0 : 1), 1);
      if (!blocked && rank === 0) {
        const got = tryTakeSlot(handle);
        if (got) {
          handle.file = got.file;
          handle.slot = got.k;
          const lock = readJson(got.file);
          handle.acquiredMs = lock?.startedMs || Date.now();
          handle.waitS = Math.round((handle.acquiredMs - queuedAt) / 1000);
          process.emit('lane-slot-acquired', { file: got.file, slot: got.k, name: laneName, startedIst: lock?.startedIst });
          try { fs.unlinkSync(handle.queueFile); } catch { /* never queued */ }
          updateRequest(queueMarkers(), adm, availMb, recent);
          writeRecord('acquire', handle, { waitS: handle.waitS });
          return {
            slot: got.k,
            acquiredAt: handle.acquiredMs,
            startedIst: lock?.startedIst || `${day()} ${clock()} IST`,
            queuedAt,
            waitMs: handle.acquiredMs - queuedAt,
            priority: handle.priority,
            session: handle.session,
            release: async () => releaseHandleSync(handle),
            releaseSync: () => releaseHandleSync(handle),
          };
        }
      }
      // Not started: join the queue (once) so later lanes and high priority ones order against this one.
      if (!handle.queued) {
        handle.queued = writeMarker(handle) || true;
      }
      const position = rank + 1;
      const now = Date.now();
      if (handle.priority === 'high') updateRequest(queueMarkers(), adm, availMb, recent);
      if (position !== lastPosition || total !== lastTotal || ramBlocked !== lastRam || now - lastWriteMs >= PROGRESS_EVERY_MS) {
        lastPosition = position;
        lastTotal = total;
        lastRam = ramBlocked;
        lastWriteMs = now;
        if (ramBlocked) writeRam(progressFile, availMb, needMb, adm.ramFloorMb);
        else writeQueued(progressFile, position, total, laneName, pct, limit);
        notifyWait(onWait, { position, total, waitedMs: now - queuedAt, commitPct: pct, guardPct: limit });
      }
      await sleep(POLL_MS);
    }
  } catch (e) {
    releaseHandleSync(handle);
    throw e;
  }
}

export function formatIst(date = new Date()) {
  return `${day(date)} ${clock(date)} IST`;
}

export const laneSlots = { admission, SLOT_DIR, CONFIG_PATH, MAX_AGE_MS, POLL_MS, pidAlive, guardPct, resolveLanePriority };
// Bun's require(ESM) loads a .mjs only when the file exports a CommonJS namespace.
// Node's ESM loader ignores this assignment.
export { acquireLaneSlot };
try { module.exports = { acquireLaneSlot, laneSlots, resolveLanePriority }; } catch { /* ESM */ }
