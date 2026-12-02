#!/usr/bin/env node
/**
 * forge — state CLI for the Forge plugin (v0)
 *
 * The single writer for Forge project state. Work items, verification
 * records, attempts, baseline, decisions and discoveries all change
 * through this tool so that the rules the orchestrator must follow are
 * enforced by code, not memory.
 *
 * No dependencies. Node >= 18.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

// ---------------------------------------------------------------------------
// paths & io
// ---------------------------------------------------------------------------

const PROJECT = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const FORGE = path.join(PROJECT, 'forge');
const STATE = path.join(FORGE, 'state');
const CONFIG_FILE = path.join(FORGE, 'config.json');
const WORK_FILE = path.join(STATE, 'work.json');
const PREFLIGHT_FILE = path.join(STATE, 'preflight.json');
const BASELINE_FILE = path.join(STATE, 'baseline.json');
const DECISIONS_FILE = path.join(FORGE, 'decisions.md');
const DISCOVERIES_FILE = path.join(FORGE, 'discoveries.md');
const SESSION_FILE = path.join(STATE, 'session.json');
const TRACE_FILE = path.join(STATE, 'trace.jsonl');
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const LOCK_TTL_MS = 15 * 60 * 1000; // an orchestrator that hasn't written in 15min is presumed gone
const DEBUG = process.env.FORGE_DEBUG === '1';
let VERSION = '?';
try { VERSION = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version; } catch (_) { }

function ts() { return new Date().toISOString(); }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e.code === 'ENOENT') return fallback;
    die(`State file ${path.relative(PROJECT, file)} is unreadable or corrupt: ${e.message}\n` +
        `Do not overwrite it. Inspect it, recover from git history if needed.`);
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file); // atomic-ish transaction
}

function appendMd(file, header, block) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, header + '\n');
  fs.appendFileSync(file, block + '\n');
}

function die(msg, code = 1) {
  traceEvent({ outcome: 'refused', exit: code, refusal: String(msg).split('\n')[0].slice(0, 240) });
  process.stderr.write(msg + '\n'); process.exit(code);
}

// -- trace (v0.7): always-on flight recorder; FORGE_DEBUG=1 adds payloads -----
const T0 = Date.now();
let TRACED = false;
function traceWrite(obj) {
  try {
    // never create forge/ as a side effect in an uninitialized directory
    if (!fs.existsSync(FORGE) && (process.argv[2] || '') !== 'init') return;
    fs.mkdirSync(STATE, { recursive: true });
    try { if (fs.statSync(TRACE_FILE).size > 2 * 1024 * 1024) fs.renameSync(TRACE_FILE, TRACE_FILE + '.old'); } catch (_) { }
    fs.appendFileSync(TRACE_FILE, JSON.stringify(obj) + '\n');
  } catch (_) { /* tracing never breaks the CLI */ }
}
function traceEvent(fields) {
  if (TRACED) return; TRACED = true;
  traceWrite(Object.assign(
    { ts: new Date().toISOString(), v: VERSION, cmd: process.argv.slice(2).join(' ').slice(0, 300), ms: Date.now() - T0 },
    fields));
}
let REGEN_AT_EXIT = false; // v0.33: see regenDashboard
process.on('exit', (code) => {
  traceEvent({ outcome: code === 0 ? 'ok' : 'exit', exit: code });
  if (REGEN_AT_EXIT) { REGEN_AT_EXIT = false; regenNow(); }
});
function out(msg) { process.stdout.write(msg + '\n'); }
// v0.19: piping into head/less and quitting early is normal, not a crash
process.stdout.on('error', e => { if (e && e.code === 'EPIPE') process.exit(0); });

// v0.24: the EFFECTIVE configuration (Forge defaults → profile → machine → project, see configLayers);
// a project that has not adopted the layers is read as it is. Writers use loadProjectConfig().
function loadConfig() {
  const raw = readJson(CONFIG_FILE, null);
  if (!raw || !raw.defaults) return raw;
  return Object.assign({}, raw, { options: effectiveOptions(configLayers(raw)) });
}
// Same, but throws on a missing or unreadable file instead of exiting — for hooks and doctor, which catch it.
function loadConfigStrict() {
  const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  if (!raw || !raw.defaults) return raw;
  return Object.assign({}, raw, { options: effectiveOptions(configLayers(raw)) });
}
function loadWork() { if (MUTATING) acquireWorkLock(); return readJson(WORK_FILE, { schema: 1, items: {}, order: [] }); }
function saveWork(w) { ensureMilestones(w); writeJson(WORK_FILE, w); regenDashboard(); }

// -- state-write lock (v0.12): serialise load→mutate→save across processes ---
// Two concurrent forge invocations doing read-modify-write on work.json would
// silently lose one update (writeJson is atomic per write, not per transaction).
// Mutating commands take this lock at first loadWork() and hold it to exit.
const WORK_LOCK = path.join(STATE, 'work.lock');
const LOCK_WAIT_MS = parseInt(process.env.FORGE_LOCK_WAIT_MS || '', 10) || 5000;
const LOCK_STALE_MS = parseInt(process.env.FORGE_LOCK_STALE_MS || '', 10) || 10 * 60 * 1000;
let LOCK_HELD = false;
const MUTATING = (() => {
  const c = process.argv[2] || '', s = process.argv[3] || '';
  if (c === 'init') return true;
  if (c === 'task') return !['list', 'show', 'next', ''].includes(s);
  if (c === 'milestone') return ['security', 'approve', 'reopen', 'add', 'update', 'move', 'remove', 'ship', 'verify'].includes(s) && !(s === 'security' && process.argv.includes('--brief'));
  if (c === 'dispatch') return true;
  if (c === 'release') return ['add', 'update', 'move', 'remove', 'freeze', 'tag', 'harden'].includes(s);
  if (c === 'audit') return s === 'triage'; // v0.27
  if (c === 'component') return ['add', 'update'].includes(s);
  if (c === 'arch') return ['add', 'update', 'link', 'unlink', 'confirm', 'remove', 'lanes'].includes(s) || (s === 'scan' && process.argv.includes('--write'));
  if (c === 'screen') return ['add', 'update', 'assign'].includes(s);
  if (c === 'upgrade') return ['apply', 'accept'].includes(s);
  if (c === 'defect') return s === 'add';
  if (c === 'config') return s === 'profile' && process.argv.includes('--now');
  if (c === 'autopilot') return ['on', 'off'].includes(s);
  if (c === 'question') return s === 'answer'; // v0.25
  if (c === 'note') return ['add', 'drop'].includes(s); // v0.25
  return false;
})();
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch (_) { const end = Date.now() + ms; while (Date.now() < end) { /* spin fallback */ } }
}
function acquireWorkLock() {
  if (LOCK_HELD) return;
  try { fs.mkdirSync(STATE, { recursive: true }); } catch (_) { }
  const deadline = Date.now() + LOCK_WAIT_MS;
  const claim = JSON.stringify({ pid: process.pid, ts: ts(), cmd: process.argv.slice(2).join(' ').slice(0, 160) });
  for (;;) {
    try {
      // v0.22: the lock file appears WITH its contents. `wx` creates an empty file first and writes
      // after; a contender reading in that gap saw an unreadable holder, "broke" the fresh lock and
      // both proceeded — 1–5 of 12 concurrent writes were lost on macOS. A hard link from a private
      // temp file is atomic: the lock either exists complete or not at all.
      const tmp = WORK_LOCK + '.' + process.pid + '.' + crypto.randomBytes(3).toString('hex');
      let linked = false;
      try { fs.writeFileSync(tmp, claim); fs.linkSync(tmp, WORK_LOCK); linked = true; }
      catch (le) { if (le.code !== 'EEXIST') { try { fs.unlinkSync(tmp); } catch (_) { } fs.writeFileSync(WORK_LOCK, claim, { flag: 'wx' }); linked = true; } }
      finally { try { fs.unlinkSync(tmp); } catch (_) { } }
      if (!linked) { const err = new Error('EEXIST'); err.code = 'EEXIST'; throw err; }
      LOCK_HELD = true; return;
    } catch (e) {
      if (e.code !== 'EEXIST') { LOCK_HELD = true; return; } // fs oddity — fail open; never brick the CLI on its own guard
      let holder = null; try { holder = JSON.parse(fs.readFileSync(WORK_LOCK, 'utf8')); } catch (_) { }
      // a lock that exists but cannot be read yet is young and held, not stale — never break it inside its first seconds
      if (!holder) {
        let mt = null; try { mt = fs.statSync(WORK_LOCK).mtimeMs; } catch (se) { if (se.code === 'ENOENT') continue; }
        if (mt != null && Date.now() - mt < 5000) {
          if (Date.now() >= deadline) die(`Refused: forge state is write-locked by another forge process (lock being written).\nWait for it to finish and retry.`);
          sleepMs(50); continue;
        }
      }
      const age = holder && Number.isFinite(Date.parse(holder.ts)) ? Date.now() - Date.parse(holder.ts) : Infinity;
      if (!holder || holder.released || !pidAlive(holder.pid) || age > LOCK_STALE_MS) {
        if (!holder || !holder.released) traceWrite({ ts: new Date().toISOString(), v: VERSION, cmd: process.argv.slice(2).join(' ').slice(0, 300),
          outcome: 'lock-break', holder: holder || 'unreadable' });
        try { fs.unlinkSync(WORK_LOCK); continue; } catch (u) {
          if (u.code === 'ENOENT') continue;
          // v0.19.1: a filesystem that refuses deletes (some sandboxes / mounted folders) must not
          // spin here forever — claim the free lock in place and confirm the claim is ours
          const mine = { pid: process.pid, ts: ts(), cmd: process.argv.slice(2).join(' ').slice(0, 160), nonce: crypto.randomBytes(6).toString('hex') };
          try {
            fs.writeFileSync(WORK_LOCK, JSON.stringify(mine));
            const back = JSON.parse(fs.readFileSync(WORK_LOCK, 'utf8'));
            if (back.nonce === mine.nonce) { LOCK_HELD = true; LOCK_INPLACE = true; return; }
          } catch (_) { }
          die(`Refused: the state lock ${path.relative(PROJECT, WORK_LOCK)} is stale (holder pid ${(holder || {}).pid || '?'}) but cannot be removed or claimed (${u.code}).\nRemove the file by hand, then retry.`);
        }
      }
      if (Date.now() >= deadline)
        die(`Refused: forge state is write-locked by another forge process (pid ${holder.pid}: '${holder.cmd}', since ${holder.ts}).\n` +
            `Two concurrent state writes would silently lose one — this refusal is the alternative.\n` +
            `Wait for it to finish and retry. (A dead process's lock breaks automatically; stale ceiling: ${Math.round(LOCK_STALE_MS / 60000)}min.)`);
      sleepMs(100);
    }
  }
}
let LOCK_INPLACE = false;
function releaseWorkLock() {
  if (!LOCK_HELD) return;
  try { fs.unlinkSync(WORK_LOCK); }
  catch (_) { try { fs.writeFileSync(WORK_LOCK, JSON.stringify({ released: true, pid: process.pid, ts: ts() })); } catch (_) { } } // v0.19.1: no-delete filesystems
  LOCK_HELD = false;
}
process.on('exit', releaseWorkLock);
// v0.21 (C6): verifies run one at a time. They share the project's local database, auth
// server and ports, so two at once corrupt each other's results. Unlike the state lock
// (held for milliseconds) a verify can run for minutes: a second verify WAITS, visibly,
// and the state lock is NOT held while checks run, so parallel workers can still record
// starts and dispatches. Same no-delete-filesystem fallbacks as the state lock.
const VERIFY_LOCK = path.join(STATE, 'verify.lock');
const VERIFY_WAIT_MS = parseInt(process.env.FORGE_VERIFY_WAIT_MS || '', 10) || 30 * 60 * 1000;
const VERIFY_STALE_MS = parseInt(process.env.FORGE_VERIFY_STALE_MS || '', 10) || 2 * 60 * 60 * 1000;
let VERIFY_HELD = false;
function acquireVerifyLock(itemId, noWait) {
  if (VERIFY_HELD) return;
  const deadline = Date.now() + VERIFY_WAIT_MS;
  let told = false;
  for (;;) {
    const mine = { pid: process.pid, ts: ts(), item: itemId, nonce: crypto.randomBytes(6).toString('hex') };
    try { fs.writeFileSync(VERIFY_LOCK, JSON.stringify(mine), { flag: 'wx' }); VERIFY_HELD = true; return; }
    catch (e) {
      if (e.code !== 'EEXIST') { VERIFY_HELD = true; return; } // fs oddity — fail open, like the state lock
      let h = null; try { h = JSON.parse(fs.readFileSync(VERIFY_LOCK, 'utf8')); } catch (_) { }
      const age = h && Number.isFinite(Date.parse(h.ts)) ? Date.now() - Date.parse(h.ts) : Infinity;
      if (!h || h.released || !pidAlive(h.pid) || age > VERIFY_STALE_MS) {
        try { fs.unlinkSync(VERIFY_LOCK); continue; } catch (u) {
          if (u.code === 'ENOENT') continue;
          try { fs.writeFileSync(VERIFY_LOCK, JSON.stringify(mine)); if (JSON.parse(fs.readFileSync(VERIFY_LOCK, 'utf8')).nonce === mine.nonce) { VERIFY_HELD = true; return; } } catch (_) { }
          die(`Refused: the verify lock is stale but cannot be removed or claimed (${u.code}). Remove ${path.relative(PROJECT, VERIFY_LOCK)} by hand, then retry.`);
        }
      }
      if (noWait) die(`Refused: another verify is running (${h.item || '?'}, pid ${h.pid}, since ${h.ts}). Verifies run one at a time — they share the local database and servers. Retry when it finishes, or drop --no-wait to queue behind it.`);
      if (!told) { out(`Waiting for the verify of ${h.item || '?'} to finish (pid ${h.pid}, since ${String(h.ts).slice(11, 19)}) — verifies run one at a time because they share the local database and servers.`); told = true; }
      if (Date.now() >= deadline) die(`Refused: waited ${Math.round(VERIFY_WAIT_MS / 60000)}min for the verify of ${h.item || '?'} (pid ${h.pid}). If it is hung, stop it; a dead process's lock breaks by itself.`);
      sleepMs(250);
    }
  }
}
function releaseVerifyLock() {
  if (!VERIFY_HELD) return;
  try { fs.unlinkSync(VERIFY_LOCK); } catch (_) { try { fs.writeFileSync(VERIFY_LOCK, JSON.stringify({ released: true, pid: process.pid, ts: ts() })); } catch (_) { } }
  VERIFY_HELD = false;
}
process.on('exit', releaseVerifyLock);


// -- orchestrator session lock (v0.5): one active orchestrator per project ----
function loadLock() { try { return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')); } catch (_) { return null; } }
function saveLock(l) { try { fs.mkdirSync(STATE, { recursive: true }); fs.writeFileSync(SESSION_FILE, JSON.stringify(l, null, 2) + '\n'); } catch (_) { /* hooks never crash */ } }
function lockFresh(l) {
  if (!l || l.released) return false;
  const beat = Date.parse(l.lastBeat || 0);
  return Number.isFinite(beat) && (Date.now() - beat) < LOCK_TTL_MS;
}
function lockAge(l) {
  const beat = Date.parse((l || {}).lastBeat || 0);
  if (!Number.isFinite(beat)) return '?';
  const s = Math.round((Date.now() - beat) / 1000);
  return s < 120 ? `${s}s ago` : `${Math.round(s / 60)}min ago`;
}

function run(cmd, opts = {}) {
  const t0 = Date.now();
  const r = spawnSync(cmd, { shell: true, cwd: PROJECT, encoding: 'utf8',
    timeout: opts.timeout || 600000, maxBuffer: 16 * 1024 * 1024 });
  const outText = ((r.stdout || '') + (r.stderr || '')).trim();
  const res = {
    cmd,
    exit: r.status === null ? -1 : r.status,
    tail: outText.split('\n').slice(-40).join('\n'),
    ms: Date.now() - t0 // v0.13: verification time becomes observable in evidence records
  };
  // v0.23.4: a command killed by the timeout says so — it is not a code failure and has no failure list
  if (res.exit === -1) { res.timedOut = true; res.note = `timed out after ${Math.round((opts.timeout || 600000) / 1000)} s — killed by Forge, not failed by the code${opts.timeoutKey ? ` (${opts.timeoutKey})` : ''}`; }
  // v0.23: a failed Playwright run names its failing spec files — kept so a retry re-runs exactly those
  if (opts.specs && res.exit !== 0) { const f = failedSpecFiles(outText); if (f.length) res.failedSpecs = f; }
  return res;
}

function failedSpecFiles(text) {
  const set = new Set();
  // only failure lines: the summary's "  1) [chromium] › e2e/a.spec.ts:12:3 › …" and the list reporter's ✘ lines —
  // passing lines name spec files too, and a retry of everything would be no retry
  for (const m of String(text || '').matchAll(/^\s*(?:\d+\)|✘|×|FAILED:)\s[^\n]*?((?:[\w@.-]+\/)*[\w@.-]+\.(?:spec|test)\.[cm]?[jt]sx?):\d+/gm)) set.add(m[1]); // v0.23.5: FAILED: (a failed-list reporter)
  return [...set].slice(0, 200);
}
// v0.13: the first milestone with unfinished items — warnings target it, not the backlog
function activeMilestone(w) {
  for (const m of milestoneSeq(w)) if (!milestoneComplete(w, m)) return m;
  return null;
}

// ---------------------------------------------------------------------------
// dashboard (generated projection — never authoritative; state always wins)
// ---------------------------------------------------------------------------

const DASHBOARD_FILE = path.join(FORGE, 'dashboard.html');
// v0.14: Forge wordmark for the dashboard sidebar (white, embedded — the generated file stays self-contained)
const LOGO_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAGUAAAA4CAYAAADkbDbmAAAP7UlEQVR42u1ce7BdVXn/vrXOOfdFDEEkJIHII0QLKETK4KiYIgyPIhUqNBYsUJRiCh0QanUglNoCRaftCDLoEOVhKGCUWK0d5ZEGBKGUV+Q9aCrvCIFwyb3nsff6fuvXP87a9+6c3NzcSxLAy90ze86956zz7b2/x+/7fd9a64hspYOkkqx0vOdl8nhrjrLy165tzM6y7PinnnqqK33mSLpJLb15xhhSOMmamZ0FYJAkzeyxEMLhpbEVkjqpta0LVUPREUL4FIDHSBLAw2a2iEBIxvlhq7Xu/ZOQ9ibljSzL9jWz/2L7yMzsdJJzSR5GcjbJxekzmtkikr2TkLaV8gbJ9wC4tFA4gH8juSvJ0wHcQ3I5gJ/keb5fnuf7Abgvjfs/M1tQljkJaZufNypmdhqAtUnJPyP5QYZwOMnbAFxDcraIiJktIPkAgEvr9fpOZnZykW8A/CTL+IHiGitWrKhMavoN5A2Sh5rZwyk4fh1COIzkPAA/AnBbnucfLif14hXAPwJ4nOTnBgYGpgP4RhFhIYSLSG5Tut4kpI0Fqlqt1p4AbkoenpnZwlartQfJfwXwIMlTSt+rFnDUIWMPADcBWJ7n+QFZlu1N8o4k82mz7IRJSBtb3tg2hPDPpbxxRaPRmE3yrwA8QvIikj0lRfqNyKyUWRrJ+0leQXI6yeNIvpaIwG0k955kaevnDV/AiJmdAuB3bWtwRZ7n+4cQDgNwO4Hvk9xtPJ5dlr906VJPchHBlWb2+UQaLipB2qWDg4M7vmMhrZPi5nk+H8C9ST8vhhCOzrJsL5LXAbgzBB68OcVg2YDNZnM3kssSjB1Acg+SN5MkDGvN7OR3HKR1QNVuCLi+VFN8qdls7k7yH0g+QPJzm6Og8vhORwghHAHgPgDXDg4Ozkg1zvMJMn/JnAe8oyCN5LvM7HwASEr4Hsm5NJ5I8h4AXyc5ZWtASZndJXhbRHKlmZ3R39+/nZmdX8pnlw8ODs6Y8FTXzE40s+fSc99N8g/zPJ9P4BYAPyS5x5b00HRdHYkIlBjbzgCuB3A3yQObzeYuAH6aDLMuz/OvrF69um9jsn6vjzzPr07GWGNmx5OcC2AxgF+QPHwkirulHGIsuY3kwQDuILm4Xq/PDCEcDuB5ALeQnJYia2IZJeThEQAv1ev1mSRPA/CgmZ3V4b1uMw3gxyujs2A1sy8BeCKEcOzq1av7JnQuMbOHzOxRknPMbBXJ7UvYvtVa7GOV29Ha2YXk/iIiF1xwwcRtZFoIv0pG2RfAD94IVG2MhRXeDuBaM1tYLi47ZybHyRAnLCVuK0VVRYTprKUHhqpyrN6uqhhJiaoKkvs6506MMQ6kj5yqhpKi41iulWS59HecqEYpQp9tu4gIaUlBOhZYUVWqKkMIR5Kc1eHF7dcYjxYRArghvY88zz9O8vBkTL+pZF3qAmipE+BGOLWcwzZ1lul9cY1NjR+jfL8R+aNdQ9fLKQAeZZbtA+DGsdDeUk1RA/DtVGSeU6a1xQngCQAvk+wqbtQMP0+Mb2HHQ76psPR2hMFKcudI0uUivlKKnlEepKKqxgFOF5F/d84dHGO8cmBg4LtJ6WgjjEaS71PV95O8SlUzkjWSJiKnxRiXOOeuADBHVc8RFWGkT9/vhMAjReSMGGOeIpxCqqh6UqgqlqD32kqlcqOZLVLV+SSzYfRTEZEoFCcqPsb4dVX9bzM7QVVPJJm39aEUEdcWq5FC51U1AF+t1Wr3kqyEEM7z3n9MRFqFfJKiWryIOucuUdU7zexMVT1CKG3IFlJEnIqSMgTfzszO7erqWllEygNpTn1eKdG70SIky7J5JFclb1/U6XlFEjezs1Nj8ZOd9JpkL8Efp2LwxnKXubOrXMjZ1GFm55rZZ8c4ttHf3z/NzC4Y23i8SrLXzM4Yo/x1JKcCWDyW8fV6/ajhSFEdDmOOGiFOVUHjAvGyJLaPo6vV6o9HSNgxyf50jLF/7dq1txfvpwjyItIUJ8eIyGXOudNjjDuT/LSq/i5dK5ZyW1NEEBEDhU+r6rrk8VHakU7vfTfJpyqusreIRBhaovIbVW2IiBMKnXeIMe4klJnOuZ6pU6f2iMigiACGoKq/obAuIr7t9RQVnUXhdBWdKiJdqjpDRCKAlqquItlSURUdiuAdRXRH7/0UEdlGRF4VEQDIRGSViLRUJCVuLZ6wVq1WXyrnlAfSbOC8Uk5xnQZJY88kGYvxnXMk5bGNRmNngjZSniqocik3nZ0iZhWbzV1LybGIlL8uOdVHR8NkhHAJSVoIAyTfu0EUG/8udZ9bg4ODM8zsnDQ+ZFn2gc7CFcCF6d4GSU41s/NK/+9WGl8titz2x2iQ3AEhfC1FTj/J6WOjxMPeqCLiR6C7Q2xMVfdM+PmUqj6UxsSO73gRiT09PX8sIp7gsvR+Z1JlwQDN7OlKpRJEZKZ0d/d13NfQ3wmwdyD57nQdExEZGBhwU6ZMEVV9RZxzQ0y/JUX95ETEpXxWSIx9fX0lKq+s1WqxxEyL/GjpbtulQxQOa0nKOgoiIt77b4rIDc45LyJrxLmuIqnleT6DZD4wIJUpU4ZQyYlIS1XXDRmlUH6e51LxvlqqC1hiJzFFwBdijHXv/RdJ3iYif6aqa1esWFE56KCDrAxdMcZPiUjw3t+eZMVOJauqmdl53vsLReQpM1vQ1dX16BBUDkchRUQiYlDVq0Qko1BUNIpI7Ovrq8UYfy0iHy2USIq2pCU92kOSBfWnman3vriHYfqv65UJukHpoEmJLv3flllE+nyJ8e+jiEVERyFU1Dnvjiv0QbK74iu3RsS8t5caY9vPnHPdZnaziBxP0g3llFRvqHQUcUWOSK8kqd77s83sFe/9RTHG20gepaovJKMxKXNajPGPhHKXqr5cyhFCsmBmHgHXOu9OjDHe4Zxb0NXV9VLBuEasqVSi827bEeM+Rp8GpnwmIImSUXU9ZplgFgC990JSIuJNAOoAnIo6GEhyekSkqHS3ZfhkRB0yHoBdvfefGIEd9cYYYxG8zrvtRywY1e22Hny1o0GlShLDDyGboMQXm9la7/23Yoy/SIZ5nGQthfF851yPiNxQgo+YDEKS74kxXucq7tAY49XOuYWJMo9kEPHex0RXKxFxWWT8rROn4iQ45zTGWCX5cvsJXaF5VdVKirYCvgSA64jYIQhy3u2xoa2jOOcEwJo2zMSqiCsipch7z4nI8ojYEpU5IrJ7ioKhG1IRmNn1zrmXRaSanAPOuRqFTyY9sTIcBVSp1URjjJtodVBELBnm22b2mvf+xhjjQ41GY266OcYYFzjnoojcXEBXiS5PiTHe75ybLSKLvPcXFYl9JIOUvdt550MIl9Rqtfs2do+FEkVEuru7X1NV62jANpJADgwIe3uHjCIAlovIayLSI+QR6jQmorTOe3+wqmZEO6Gzbei1Sf7ydAppZ4j4b8IQxAlFYmwP1axWrZ48CsGVMiWOIsJ2Thlbj1BVC8N8n+RrIvJZM6snWJoaY/xkjPFe7/2zBXSVoiSPMd5C8o5KpXJdWnyH0fpZAFzKA1KtVqck71yv0BSRiqq20nNFEakAONXMXkyR4kXEVPXAIr+0k61vJ5xI8eY/rz36dDLen4voElWtxBi3IXkMySeixeici9qWeQqNz4uIEy8VAIhRP1Ggvoioc64oGivRwpfRpsjRe08A3osXCCp5nv+st7f3mfWSaK1Wk5iyzzgM41T1FhG5peSJB1Yqlb6iEC2gq5SfMhE5tUSTx9T8TIoumqXGtpXL1X/xZ1e6pnrvL9mIkaP3vltEXMopFBVKt2yT7qmiqjeEEAadc1eT3C6RkUtTdnNs6+3iEhOTwnEiEP2wh7vCScT7S7xsON6LF5LHisgzbmMUdRyGiaUmW7UN6e5IEVEz+3mZjY3Q6veqOiaDxBiHFG1mGwvnmJZEfTfG+NtUTI440HvvzOx7qbDbJjHWrlLHO5CsVavV/xSRZd57hSETkW1DCEsAPOO9794A7dPlnPcuWlwsIi/HGKe11dKmxiM4SDsovM+HmYPZgxTp8d6fEBEX+Yr/0zJbGkdzz6lqzPN8f+fcB733V5UZ3FgbhOXxxf/1en1Wb2/vnBBCGBwcfGzatGnrRpJdGj+zVqvNJZlXq9X1Z1pDUBFBrVb7HxER1rlTqIadJYRY7e19JHUApFRb7SIiO4VGaK3pX/PorFmzGoODgzP6+vrmhBBM1u8XxqJOq9Vq94iINJvNOd77HduqNl+pVNjBBqOIaLVafVxV+wu4WQngSZIfArBstN7X261ru5GJNbeV73GrynelDmccvfM1vpse76xiZ120sRnMzhnOkcYXpKI0fsSzc65mlKW2jqRfunSp31z5mzi13GZhquhZqVT85npCgr0tOjNY6gj4cRgX47jfcX2+JeWPNvNIVa2ISEhC3lZLQxMpoKpaMtCE3TPpCvRKiaZfRD5Ech9VDarKt3oDTwEDqoq0GO+KZrM5pzDORJ2nl5CHxwG8SnL3EMIRaYnq5QMDAzuMtJLkzTjS8iFfos9fBfCYmX2h1WrtaWZfzuv1/SbkQrxEEa9I2xyyNMM308zOA7DSzP62c7HA1mZfHQu+jyVxL8nLms3mrjQ7CUCxh+UHL7zwQu+EM0yh5FardYyZFdusnwshHEpyVwBXA7g7hHBEuSG5NZTQwVjmAvgpgJvZ3sD64bTin2b2TJZln5nQ2yFKjcKamS0EsCYZ53aS80h+BMDNAH5Ecs8tDWkdy316AHwDwP+a2XGNRmM2gKtK897nFyv/J/xRVvDrr7/+7pCmMNNxZdqfclLagv0vJKeW4MZtCagi+RcA7id5caPRmG1mpwOw5CBLW63WH7xVOe4tjZgy2yI5BxjePETynKSs8wHcb2ZffKP5pqzUPM/3R3vLxbIsy/ZJW/dWJWP8iuQhWxs6fy+M06G0+SlCCODFEMLRzLg3gCUA7iJ52FiV1rGKcXsA3wFwL0P4kyzL9gLwH8X+E7P8zNIP7fjJLdyy/oZRERHLsr8c2pBK3kVyXgjhEAC3Alg6Wr4ZYVvDmYndnUvyvQD+qbRT61v1en3mOw6qxptvCu/u7+/fLoRwcQnSFrPFuSRPAbASwGUkt00F3wbbt0MIh5C8i+BVJN9nZp8huabYpp3n+cfe8VD1RslAq9Wai4Abh5cD8qxUcX8tRcDflL87MDAwneS1AO5i4KHpN1ruTMZYbWYnjeQEk8cbYEx5nn8cwC/T4rZn0w8W7AngyrTd+yiSZxF4iMaFzWZzFwKXl6Dqwv7+/mkjQdzksZn5JsuyUwGsLuqbPM/3Izmf5K0AvkNyLzOeklYNMjGtyV+U2Nr55hW+8q6OhH1N+tGCjwB4OL33ZAjhyEmoegvyTQhhSXlFOYDM8vwrzz77bE9nFT95vIn1DZkfAGA5Qrim0WjMnoSqt1G+maS44zv+H2wwnOCik0PKAAAAAElFTkSuQmCC';
const COMPONENTS_FILE = path.join(STATE, 'components.json');

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseLog(file, limit) {
  try {
    const entries = fs.readFileSync(file, 'utf8').split('\n### ').slice(1)
      .map(b => { const lines = b.split('\n'); return { title: lines[0].trim(), body: lines.slice(1).filter(l => l.trim()).join('\n') }; });
    return entries.slice(-limit).reverse();
  } catch (_) { return []; }
}


// ---------------------------------------------------------------------------
// v0.15.2: incremental usage aggregation.
// Session transcripts are append-only JSONL, so we remember a byte offset per
// file and parse only the tail since last time. That turns a full re-scan
// (hundreds of MB on a long project) into milliseconds, which is what makes it
// safe to refresh the token panel automatically on every dashboard regen
// instead of waiting for the user to remember `forge usage --write`.
// Work is bounded by a time/chunk budget and RESUMES on the next call, so no
// single CLI command can ever hang on a large backlog.
// ---------------------------------------------------------------------------
const USAGE_FILE = path.join(STATE, 'usage.json');
const USAGE_CACHE = path.join(STATE, 'usage-cache.json');
const USAGE_AUTO_MS = 2 * 60 * 1000;   // at most one background scan every 2 minutes
const USAGE_CHUNK = 8 * 1024 * 1024;   // bytes read from one file per pass

function readHead(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const len = Math.min(fs.fstatSync(fd).size, bytes);
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, 0);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

function usageDirs(cached) {
  const projectsRoot = process.env.FORGE_CLAUDE_PROJECTS || path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(projectsRoot)) return null;
  // a previously resolved folder is reused — the fallback scan below is the
  // expensive path and must not run on every dashboard regen
  if (cached && cached.length && cached.every(d => fs.existsSync(d))) return cached;
  const sanitized = PROJECT.replace(/[^a-zA-Z0-9]/g, '-');
  const dirs = [path.join(projectsRoot, sanitized)].filter(fs.existsSync);
  if (dirs.length) return dirs;
  try {
    for (const d of fs.readdirSync(projectsRoot)) {
      const full = path.join(projectsRoot, d);
      try {
        const f = fs.readdirSync(full).find(x => x.endsWith('.jsonl'));
        if (!f) continue;
        if (readHead(path.join(full, f), 64 * 1024).includes(`"cwd":${JSON.stringify(PROJECT)}`)) return [full];
      } catch (_) { /* skip */ }
    }
  } catch (_) { /* unreadable root */ }
  return null;
}

function usageFiles(dirs) {
  const files = [];
  for (const dir2 of dirs) {
    let entries = []; try { entries = fs.readdirSync(dir2); } catch (_) { continue; }
    for (const entry of entries) {
      const full = path.join(dir2, entry);
      if (entry.endsWith('.jsonl')) { files.push({ f: full, side: false, session: true }); continue; }
      const sub = path.join(full, 'subagents');
      try {
        if (fs.statSync(full).isDirectory() && fs.existsSync(sub))
          for (const wf of fs.readdirSync(sub).filter(x => x.endsWith('.jsonl')))
            files.push({ f: path.join(sub, wf), side: true, session: false });
      } catch (_) { /* skip */ }
    }
  }
  return files;
}

function emptyUsageCache() {
  return { v: 8, files: {}, models: {}, byType: {}, perItem: {}, perItemType: {}, byDay: {}, itemMain: {}, mainUnattributed: { calls: 0, ctx: 0, out: 0 },
           dispatches: 0, tied: 0, firstTs: null, lastTs: null, bytes: 0, total: 0, complete: false };
}

// Reads the complete lines available after `off`, at most USAGE_CHUNK bytes.
function readTail(file, off) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= off) return { text: '', next: off, size };
    const len = Math.min(size - off, USAGE_CHUNK);
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, off);
    let text = buf.toString('utf8');
    const cut = text.lastIndexOf('\n');            // never consume a half-written line
    if (cut < 0) return { text: '', next: off, size };
    text = text.slice(0, cut + 1);
    return { text, next: off + Buffer.byteLength(text, 'utf8'), size };
  } finally { fs.closeSync(fd); }
}

// v0.22.2: per-model token counters ({calls, in, out, cc, cr}) kept on each worker transcript and on each
// task's orchestrator share, so the dashboard can show one milestone's tokens by model without estimating.
function bump(map, model, calls, inTok, outTok, cc, cr) {
  const b = (map[model] = map[model] || { calls: 0, in: 0, out: 0, cc: 0, cr: 0 });
  b.calls += calls; b.in += inTok; b.out += outTok; b.cc += cc; b.cr += cr;
}
// Folds one chunk of JSONL into an aggregate. Pure accumulation, so the same
// function serves the persistent cache and the throwaway tail view.
function consumeUsage(agg, text, side, knownIdRe, rec) {
  // v0.21 (C0): Claude Code writes one JSONL line per content block (thinking, text,
  // tool_use …), each repeating the SAME message.id and usage. Counting lines counted one
  // API call 2–7 times (measured: 497 lines for 229 calls in one transcript). A repeated id
  // replaces the previous line's usage (the last line wins) and is not a new call.
  const holder = rec || {};
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let d; try { d = JSON.parse(line); } catch (_) { continue; }
    const tsv = d.timestamp;
    if (tsv) {
      if (!agg.firstTs || tsv < agg.firstTs) agg.firstTs = tsv;
      if (!agg.lastTs || tsv > agg.lastTs) agg.lastTs = tsv;
    }
    // v0.16: tie a worker transcript to its work item. The dispatch prompt's first
    // line is the brief header, so the item id is in the worker's own file.
    if (rec && !rec.item) {
      const mh = line.match(/Work brief (?:—|\\u2014) ([A-Za-z0-9][\w.-]*):/) || line.match(/briefs?\\?\/([A-Za-z0-9][\w.-]*?)\.md/i);
      if (mh) rec.item = mh[1];
    }
    // v0.17: a TOP-LEVEL transcript whose first user message is a Forge brief is a
    // worker, not the orchestrator. Field evidence: 48 reviewer runs stored as top-level
    // files were counted as orchestrator calls, hiding that they ran on an old model.
    // v0.17.1: sessions started by a program through the Agent SDK (entrypoint sdk-*)
    // are neither the orchestrator nor Forge's workers. Field evidence: 48 SDK-driven
    // security-review sessions from a separate tool were counted as orchestrator calls.
    if (rec && !side && rec.entrypoint === undefined && d.entrypoint) {
      rec.entrypoint = String(d.entrypoint);
      if (/^sdk/i.test(rec.entrypoint)) rec.external = true;
    }
    if (rec && !side && rec.firstUser === undefined && d.type === 'user' && d.message) {
      const c0 = d.message.content;
      const txt = typeof c0 === 'string' ? c0 : (Array.isArray(c0) ? c0.filter(x => x && x.type === 'text').map(x => x.text).join('\n') : '');
      rec.firstUser = true;
      if (/^\s*#\s*(Work|Review|Security|Explore|Test|Design) brief (—|-)/.test(txt)) rec.workerTop = true;
    }
    if (d.type !== 'assistant' || !d.message) continue;
    const model = d.message.model || 'unknown';
    if (model === '<synthetic>') continue;
    const u = d.message.usage || {};
    const cur = { in: u.input_tokens || 0, out: u.output_tokens || 0, cc: u.cache_creation_input_tokens || 0, cr: u.cache_read_input_tokens || 0 };
    const mid = d.message.id || null;
    const prev = holder.lastMsg;
    if (mid && prev && prev.id === mid && agg.models[prev.model] && agg.models[prev.model][prev.thread]) {
      const tp = agg.models[prev.model][prev.thread];
      tp.in += cur.in - prev.in; tp.out += cur.out - prev.out; tp.cacheCreate += cur.cc - prev.cc; tp.cacheRead += cur.cr - prev.cr;
      if (prev.day) agg.byDay[prev.day] = (agg.byDay[prev.day] || 0) + cur.out - prev.out;
      // v0.22: the same correction on the per-transcript and per-item accumulators
      const dctx = (cur.cc + cur.cr + cur.in) - (prev.cc + prev.cr + prev.in), dout = cur.out - prev.out;
      const dIn = cur.in - prev.in, dCc = cur.cc - prev.cc, dCr = cur.cr - prev.cr;
      if (rec) { rec.ctx = (rec.ctx || 0) + dctx; rec.out = (rec.out || 0) + dout; bump(rec.byModel = rec.byModel || {}, prev.model, 0, dIn, dout, dCc, dCr); }
      if (prev.items && prev.items.length) for (const id of prev.items) { const im = agg.itemMain[id]; if (im) { im.ctx += dctx / prev.items.length; im.out += dout / prev.items.length; bump(im.byModel = im.byModel || {}, prev.model, 0, dIn / prev.items.length, dout / prev.items.length, dCc / prev.items.length, dCr / prev.items.length); } }
      else if (prev.thread === 'main' && agg.mainUnattributed) { agg.mainUnattributed.ctx += dctx; agg.mainUnattributed.out += dout; }
      holder.lastMsg = Object.assign({}, prev, cur);
    } else {
    const ctx1 = cur.cc + cur.cr + cur.in;
    if (rec) { rec.calls = (rec.calls || 0) + 1; rec.model = model; rec.ctx = (rec.ctx || 0) + ctx1; rec.out = (rec.out || 0) + cur.out; bump(rec.byModel = rec.byModel || {}, model, 1, cur.in, cur.out, cur.cc, cur.cr); }
    const external = rec ? !!rec.external : (/^sdk/i.test(String(d.entrypoint || '')) && !side);
    const thread = external ? 'external' : (side || d.isSidechain || (rec && rec.workerTop)) ? 'side' : 'main';
    const m = (agg.models[model] = agg.models[model] || {});
    const t = (m[thread] = m[thread] || { calls: 0, in: 0, out: 0, cacheCreate: 0, cacheRead: 0 });
    t.calls++; t.in += cur.in; t.out += cur.out; t.cacheCreate += cur.cc; t.cacheRead += cur.cr;
    const day = tsv ? tsv.slice(0, 10) : null;
    if (day) agg.byDay[day] = (agg.byDay[day] || 0) + cur.out;
    // v0.22: an orchestrator call belongs to the task(s) in progress at that moment (split evenly when
    // several run); calls between tasks (briefs, planning, gates) stay unattributed and are reported as such
    let items = null;
    if (thread === 'main' && tsv && agg.intervals && agg.intervals.length) {
      const x = Date.parse(tsv);
      items = agg.intervals.filter(iv => x >= iv.start && x < iv.end).map(iv => iv.id);
      agg.itemMain = agg.itemMain || {};
      if (items.length) for (const id of items) { const im = (agg.itemMain[id] = agg.itemMain[id] || { calls: 0, ctx: 0, out: 0, byModel: {} }); const sh = 1 / items.length; im.calls += sh; im.ctx += ctx1 * sh; im.out += cur.out * sh; bump(im.byModel = im.byModel || {}, model, sh, cur.in * sh, cur.out * sh, cur.cc * sh, cur.cr * sh); }
      else { agg.mainUnattributed = agg.mainUnattributed || { calls: 0, ctx: 0, out: 0 }; agg.mainUnattributed.calls++; agg.mainUnattributed.ctx += ctx1; agg.mainUnattributed.out += cur.out; }
    }
    holder.lastMsg = mid ? Object.assign({ id: mid, model, thread, day, items }, cur) : null;
    }
    for (const ct of (Array.isArray(d.message.content) ? d.message.content : [])) {
      if (!ct || ct.type !== 'tool_use' || (ct.name !== 'Task' && ct.name !== 'Agent')) continue;
      const pr = (ct.input || {}).prompt || '';
      // tie dispatch → work item, most confident signal first
      let itemId = null;
      const m2 = pr.match(/Work brief — (\S+?):/); if (m2) itemId = m2[1];
      if (!itemId) { const m3 = pr.match(/[Bb]riefs?\/([A-Za-z0-9][\w.-]*?)\.md\b/); if (m3) itemId = m3[1]; }
      if (!itemId && knownIdRe) { const m4 = pr.match(knownIdRe); if (m4) itemId = m4[1]; }
      const ty = (ct.input || {}).subagent_type || 'unknown';
      agg.dispatches++; agg.byType[ty] = (agg.byType[ty] || 0) + 1;
      if (itemId) { agg.tied++; agg.perItem[itemId] = (agg.perItem[itemId] || 0) + 1; const pt = ((agg.perItemType = agg.perItemType || {})[itemId] = agg.perItemType[itemId] || {}); pt[ty] = (pt[ty] || 0) + 1; }
    }
  }
}

function collectUsage(opts = {}) {
  const budgetMs = opts.budgetMs || 0;
  const t0 = Date.now();
  let c = opts.rescan ? null : readJson(USAGE_CACHE, null);
  if (!c || c.v !== 8) c = emptyUsageCache(); // v0.17.1: v4 separates external sessions · v0.21: v5 counts one call per message id · v0.22: v6 attributes calls to tasks · v0.22.1: v7 keeps the orchestrator model per task · v0.22.2: v8 keeps per-model tokens per transcript and per task (the milestone view)
  const dirs = usageDirs(opts.rescan ? null : c.dirs);
  if (!dirs) return null;
  c.dirs = dirs;
  let knownIdRe = null;
  try {
    const ids = Object.keys(readJson(WORK_FILE, { items: {} }).items || {})
      .filter(id => /^[A-Za-z0-9][\w.-]*$/.test(id))
      .sort((a, b) => b.length - a.length);   // longest first: T20f before T20
    if (ids.length) knownIdRe = new RegExp(`\\b(${ids.map(id => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`);
  } catch (_) { /* no work graph → inline/path matching only */ }
  // v0.22: when each task was in progress — orchestrator calls inside a window belong to that task.
  // Not persisted: rebuilt from work.json on every scan (a task still running has an open end).
  c.intervals = [];
  try {
    const wI = readJson(WORK_FILE, { items: {}, order: [] });
    for (const id of wI.order) {
      const at = wI.items[id].attempts || [];
      for (let i = 0; i < at.length; i++) {
        if (at[i].outcome !== 'started') continue;
        const start = Date.parse(at[i].ts); if (!Number.isFinite(start)) continue;
        const endA = at.slice(i + 1).find(a => a.outcome !== 'started');
        const end = endA ? Date.parse(endA.ts) : (wI.items[id].status === 'IN_PROGRESS' || wI.items[id].status === 'BLOCKED' ? Infinity : Date.parse(wI.items[id].updated || 0) || Infinity);
        c.intervals.push({ id, start, end: Number.isFinite(end) ? end : Infinity });
      }
    }
  } catch (_) { }

  const files = usageFiles(dirs);
  // The running aggregate is a single total, so one rotated or rewritten file
  // poisons all of it — there is no way to subtract just that file's old
  // contribution. Detect the shrink and rebuild from scratch instead.
  for (const { f } of files) {
    const rec = c.files[f];
    if (!rec) continue;
    let size = 0; try { size = fs.statSync(f).size; } catch (_) { continue; }
    if (size < rec.off) { c = emptyUsageCache(); c.dirs = dirs; break; }
  }
  let total = 0, pending = false;
  for (const { f, side, session } of files) {
    let size = 0; try { size = fs.statSync(f).size; } catch (_) { continue; }
    total += size;
    let rec = c.files[f];
    if (!rec) rec = c.files[f] = { off: 0, size, side, session };
    rec.size = size; rec.side = side; rec.session = session;
    while (rec.off < size) {
      if (budgetMs && Date.now() - t0 > budgetMs) { pending = true; break; }
      const { text, next } = readTail(f, rec.off);
      if (next === rec.off) break;              // only an incomplete line is left
      consumeUsage(c, text, side, knownIdRe, rec);
      if (rec.workerTop) rec.side = true;
      rec.off = next;
    }
    if (pending) break;
  }
  let scanned = 0;
  for (const k of Object.keys(c.files)) scanned += c.files[k].off;
  c.bytes = scanned; c.total = Math.max(total, scanned);
  c.complete = !pending;
  c.sessions = Object.values(c.files).filter(x => x.session).length;
  try { const iv = c.intervals; delete c.intervals; writeJson(USAGE_CACHE, c); c.intervals = iv; } catch (_) { /* cache is an optimisation, not state */ }

  // A file's last line may have no trailing newline — either it is still being
  // written, or the writer simply never emits one. The persistent aggregate
  // stays newline-aligned; that remainder is re-read on every pass and merged
  // into the RETURNED view only, so it is never counted twice.
  let view = c;
  let cloned = false;
  for (const { f, side } of files) {
    const rec = c.files[f];
    if (!rec || rec.off >= rec.size) continue;
    let tail = '';
    try {
      const fd = fs.openSync(f, 'r');
      try {
        const len = Math.min(rec.size - rec.off, USAGE_CHUNK);
        const buf = Buffer.allocUnsafe(len);
        fs.readSync(fd, buf, 0, len, rec.off);
        tail = buf.toString('utf8');
      } finally { fs.closeSync(fd); }
    } catch (_) { continue; }
    if (!tail.trim()) continue;
    if (!cloned) { const iv = c.intervals; delete c.intervals; view = JSON.parse(JSON.stringify(c)); c.intervals = iv; view.intervals = iv; cloned = true; }
    consumeUsage(view, tail, side || !!(rec && rec.workerTop), knownIdRe, null);
    view.bytes += Buffer.byteLength(tail, 'utf8');
  }
  view.dirs = dirs;
  view.total = Math.max(view.total, view.bytes);
  return view;
}

const USAGE_BASELINE = path.join(STATE, 'usage-baseline.json');

// v0.16: the numbers that actually track cost and speed.
// Field finding (a 21-item project): 1.33 BILLION cache-read tokens against 3.94M
// generated — a 339:1 ratio. Output tokens are noise for quota; context re-read
// per call is the bill. So the headline metrics are per-item context and per-item
// model calls, not token share by model.
// v0.17: model family (opus / sonnet / haiku / …) and a sortable version key, so an
// OLDER version running beside a newer one is visible instead of blending in.
function modelFamily(name) { const m = String(name).match(/claude-([a-z]+)/); return m ? m[1] : null; }
function modelVersionKey(name) {
  const m = String(name).match(/claude-[a-z]+-(\d+)(?:-(\d+))?(?:-(\d{8}))?/);
  return m ? [parseInt(m[1], 10), m[2] && m[2].length < 3 ? parseInt(m[2], 10) : 0] : [0, 0];
}
function olderVersions(names) {
  const byFam = {};
  for (const n of names) { const f = modelFamily(n); if (f) (byFam[f] = byFam[f] || []).push(n); }
  const res = [];
  for (const [f, ns] of Object.entries(byFam)) {
    if (ns.length < 2) continue;
    const sorted = ns.slice().sort((a, b) => { const x = modelVersionKey(a), y = modelVersionKey(b); return y[0] - x[0] || y[1] - x[1]; });
    res.push({ family: f, newest: sorted[0], older: sorted.slice(1) });
  }
  return res;
}

function usageMetrics(c, doneCount) {
  let calls = 0, cacheRead = 0, cacheCreate = 0, inTok = 0, outTok = 0, mainCalls = 0, sideCalls = 0;
  const external = { calls: 0, context: 0, out: 0, byModel: {} };
  for (const [name0, threads] of Object.entries(c.models || {}))
    for (const [th, t] of Object.entries(threads)) {
      if (th === 'external') { // v0.17.1: not Forge's loop — reported, never counted in its cost
        const cx = (t.cacheRead || 0) + (t.cacheCreate || 0) + (t.in || 0);
        external.calls += t.calls || 0; external.context += cx; external.out += t.out || 0;
        external.byModel[name0] = (external.byModel[name0] || 0) + (t.calls || 0);
        continue;
      }
      calls += t.calls || 0; cacheRead += t.cacheRead || 0; cacheCreate += t.cacheCreate || 0;
      inTok += t.in || 0; outTok += t.out || 0;
      if (th === 'main') mainCalls += t.calls || 0; else sideCalls += t.calls || 0;
    }
  const context = cacheRead + cacheCreate + inTok;
  // v0.16.1: per-model totals, so a segment that spans a model change can still
  // be attributed. Cost lives in context re-read, so that is carried per model.
  const byModel = {};
  for (const [name, threads] of Object.entries(c.models || {})) {
    const b = { calls: 0, context: 0, out: 0, mainCalls: 0, sideCalls: 0 };
    for (const [th, t] of Object.entries(threads)) {
      if (th === 'external') continue;
      b.calls += t.calls || 0;
      b.context += (t.cacheRead || 0) + (t.cacheCreate || 0) + (t.in || 0);
      b.out += t.out || 0;
      if (th === 'main') b.mainCalls += t.calls || 0; else b.sideCalls += t.calls || 0;
    }
    if (b.calls) byModel[name] = b;
  }
  // one worker transcript ≈ one dispatch
  const wf = Object.values(c.files || {}).filter(f => f.side && (f.calls || 0) > 0);
  const per = wf.map(f => f.calls).sort((a, b) => a - b);
  const q = (arr, p2) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p2))] : null;
  const worst = wf.slice().sort((a, b) => b.calls - a.calls).slice(0, 5)
    .map(f => `${f.item || '(untied)'}×${f.calls}`);
  return {
    calls, mainCalls, sideCalls, cacheRead, cacheCreate, inTok, outTok, context,
    dispatches: wf.length,
    callsPerDispatch: { median: q(per, 0.5), p90: q(per, 0.9), max: per.length ? per[per.length - 1] : null },
    worstDispatches: worst,
    done: doneCount,
    byModel,
    external,
    defs: 3, // v0.17.1: external sessions excluded · v0.21: one call per message id (C0)
    perItem: doneCount ? { calls: calls / doneCount, context: context / doneCount, out: outTok / doneCount } : null
  };
}

function fmtBig(n) {
  if (n == null) return '—';
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return Math.round(n / 1e3) + 'k';
  return String(Math.round(n));
}

// Work done SINCE a recorded baseline — this is what makes a change measurable
// on one project: totals are cumulative, so the delta is the new regime alone.
function usageSince(m, base) {
  if (!base) return null;
  const done = (m.done || 0) - (base.done || 0);
  if (done <= 0) return null;
  const d = {
    done,
    calls: (m.calls - (base.calls || 0)) / done,
    context: (m.context - (base.context || 0)) / done,
    out: (m.outTok - (base.outTok || 0)) / done,
    label: base.label || null, ts: base.ts
  };
  // A baseline recorded before v0.16.1 carries no per-model counters. Diffing
  // against absent data would report the whole project as this segment, so the
  // breakdown is withheld rather than guessed.
  if (m.external) {
    const be = base.external || { calls: 0, context: 0, out: 0 };
    d.external = { calls: m.external.calls - (be.calls || 0), context: m.external.context - (be.context || 0), out: m.external.out - (be.out || 0) };
  }
  if ((base.defs || 1) !== (m.defs || 1)) d.defsChanged = true;
  if (!base.byModel) d.byModelUnavailable = true;
  else {
    const bm = {};
    for (const n of new Set([...Object.keys(m.byModel || {}), ...Object.keys(base.byModel || {})])) {
      const z = { calls: 0, context: 0, out: 0, mainCalls: 0, sideCalls: 0 };
      const cur = (m.byModel || {})[n] || z, was = (base.byModel || {})[n] || z;
      const e = { calls: cur.calls - was.calls, context: cur.context - was.context,
                  out: cur.out - was.out, mainCalls: cur.mainCalls - was.mainCalls,
                  sideCalls: cur.sideCalls - was.sideCalls };
      if (e.calls > 0 || e.context > 0 || e.out > 0) bm[n] = e;
    }
    if (Object.keys(bm).length) {
      d.byModel = bm;
      // Two orchestrator models in one segment means a code change and a model
      // change are entangled: the delta above cannot be credited to either.
      d.mixedMain = Object.values(bm).filter(e => e.mainCalls > 0).length > 1;
    }
  }
  if (base.perItem) {
    d.vs = {
      calls: base.perItem.calls ? Math.round(100 * (d.calls / base.perItem.calls - 1)) : null,
      context: base.perItem.context ? Math.round(100 * (d.context / base.perItem.context - 1)) : null,
      out: base.perItem.out ? Math.round(100 * (d.out / base.perItem.out - 1)) : null
    };
  }
  return d;
}

// a byModel entry is a count (cache v7) or a counter object (v8)
function modelCalls(b) { return typeof b === 'number' ? b : ((b || {}).calls || 0); }
// v0.22.2: the token panel per milestone. A worker transcript is tied to a task, so to the task's
// milestone; the orchestrator's calls while a task was in progress belong to that milestone too.
// Everything else — briefs, planning, gates, worker transcripts with no task tie — is outside every
// milestone and reported as such, never spread.
function usageByMilestone(c, w) {
  const items = (w || {}).items || {};
  const msOf = id => (items[id] ? (items[id].milestone || '(none)') : null);
  const groups = {};
  const slot = m => (groups[m] = groups[m] || { models: {}, mainOut: 0, sideOut: 0, mainCalls: 0, sideCalls: 0, ctx: 0, byType: {}, dispatches: [], items: 0, done: 0 });
  const addM = (g, model, thread, b) => {
    const mm = (g.models[model] = g.models[model] || {}); const t = (mm[thread] = mm[thread] || { calls: 0, in: 0, out: 0, ctx: 0 });
    const cx = (b.in || 0) + (b.cc || 0) + (b.cr || 0);
    t.calls += b.calls || 0; t.in += b.in || 0; t.out += b.out || 0; t.ctx += cx; g.ctx += cx;
    if (thread === 'main') { g.mainOut += b.out || 0; g.mainCalls += b.calls || 0; } else { g.sideOut += b.out || 0; g.sideCalls += b.calls || 0; }
  };
  const outside = { workerFiles: 0, workerCalls: 0, workerOut: 0, mainCalls: Math.round(((c || {}).mainUnattributed || {}).calls || 0), mainCtx: ((c || {}).mainUnattributed || {}).ctx || 0 };
  for (const rec of Object.values((c || {}).files || {})) {
    if (rec.external || !(rec.side || rec.workerTop) || !(rec.calls > 0)) continue;
    const m = rec.item ? msOf(rec.item) : null;
    if (!m) { outside.workerFiles++; outside.workerCalls += rec.calls || 0; outside.workerOut += rec.out || 0; continue; }
    const g = slot(m); g.dispatches.push(rec.calls);
    if (rec.byModel) for (const [model, b] of Object.entries(rec.byModel)) addM(g, model, 'side', b);
    else addM(g, rec.model || 'unknown', 'side', { calls: rec.calls, in: rec.ctx || 0, out: rec.out || 0 }); // v7 record: context as one figure
  }
  for (const [id, im] of Object.entries((c || {}).itemMain || {})) {
    const m = msOf(id); if (!m) continue; const g = slot(m);
    for (const [model, b] of Object.entries(im.byModel || {})) addM(g, model, 'main', typeof b === 'number' ? { calls: b } : b);
  }
  for (const [id, byT] of Object.entries((c || {}).perItemType || {})) { const m = msOf(id); if (!m) continue; const g = slot(m); for (const [ty, n] of Object.entries(byT)) g.byType[ty] = (g.byType[ty] || 0) + n; }
  for (const id of ((w || {}).order || [])) { const g = slot(msOf(id)); g.items++; if (items[id].status === 'DONE') g.done++; }
  const q = (arr, p2) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p2))] : null;
  for (const g of Object.values(groups)) {
    const per = g.dispatches.sort((a, b) => a - b);
    g.callsPerDispatch = { median: q(per, 0.5), p90: q(per, 0.9), max: per.length ? per[per.length - 1] : null, n: per.length };
    delete g.dispatches;
    g.calls = g.mainCalls + g.sideCalls; g.out = g.mainOut + g.sideOut;
    g.perDone = g.done ? { calls: g.calls / g.done, ctx: g.ctx / g.done, out: g.out / g.done } : null;
  }
  return { groups, outside };
}
// v0.22: per-task cost (worker transcripts tied to the task + orchestrator calls made while it was in
// progress) rolled up by Forge version, orchestrator model, milestone and in total. Each DONE item is
// stamped at close (item.closed: forgeVersion, model) so the groups need no transcript archaeology.
function usageRollup(c, w) {
  const perItem = {};
  const slot = id => (perItem[id] = perItem[id] || { worker: { calls: 0, ctx: 0, out: 0 }, main: { calls: 0, ctx: 0, out: 0 } });
  for (const rec of Object.values((c || {}).files || {})) {
    if (!rec.item || rec.external || !(rec.side || rec.workerTop)) continue;
    const p = slot(rec.item).worker; p.calls += rec.calls || 0; p.ctx += rec.ctx || 0; p.out += rec.out || 0;
  }
  for (const [id, im] of Object.entries((c || {}).itemMain || {})) { const p = slot(id).main; p.calls += im.calls || 0; p.ctx += im.ctx || 0; p.out += im.out || 0;
    const bm = Object.entries(im.byModel || {}).sort((a, b) => modelCalls(b[1]) - modelCalls(a[1])); if (bm.length) perItem[id].observedModel = bm[0][0]; }
  const groups = { version: {}, model: {}, milestone: {}, total: {} };
  const add = (g, k, t, p) => {
    const r = (groups[g][k] = groups[g][k] || { items: 0, fp: 0, calls: 0, ctx: 0, out: 0, mainCalls: 0, costed: 0, models: {}, versions: {} });
    r.items++; if (firstPass(t)) r.fp++;
    if (p) { r.costed++; r.calls += p.worker.calls + p.main.calls; r.ctx += p.worker.ctx + p.main.ctx; r.out += p.worker.out + p.main.out; r.mainCalls += p.main.calls; }
    const mm = (t.closed || {}).model; if (mm) r.models[mm] = (r.models[mm] || 0) + 1;
    const vv = (t.closed || {}).forgeVersion; if (vv) r.versions[vv] = (r.versions[vv] || 0) + 1;
  };
  for (const id of ((w || {}).order || [])) {
    const t = w.items[id]; if (!t || t.status !== 'DONE') continue;
    const p = perItem[id] || null;
    add('version', (t.closed || {}).forgeVersion || 'pre-0.22', t, p);
    // stamped at close since v0.22; older tasks take the orchestrator model observed during their window
    add('model', (t.closed || {}).model || (p && p.observedModel ? p.observedModel + ' (observed)' : 'unknown'), t, p);
    add('milestone', t.milestone || '(none)', t, p);
    add('total', 'all', t, p);
  }
  return { groups, unattributed: (c || {}).mainUnattributed || null };
}
function rollupRow(r) {
  const n = r.costed || 0;
  return { items: r.items, fp: r.items ? Math.round(100 * r.fp / r.items) : null, calls: n ? Math.round(r.calls / n) : null, ctx: n ? r.ctx / n : null, out: n ? r.out / n : null,
    orchShare: r.calls ? Math.round(100 * r.mainCalls / r.calls) : null, mixed: Object.keys(r.models).length > 1, models: r.models, versions: r.versions, costed: n };
}
function M0ext(c) { return Object.values(c.models || {}).some(th => th.external); }
function usageSnapshot(c) {
  let mainOut = 0, sideOut = 0;
  for (const threads of Object.values(c.models || {}))
    for (const [th, t] of Object.entries(threads)) { if (th === 'main') mainOut += t.out; else if (th === 'side') sideOut += t.out; }
  const doneCount = (() => {
    try { const w2 = readJson(WORK_FILE, { items: {}, order: [] });
      return w2.order.filter(id => w2.items[id].status === 'DONE').length; } catch (_) { return 0; }
  })();
  const metrics = usageMetrics(c, doneCount);
  let rollup = null, byMilestone = null;
  try { const wS = readJson(WORK_FILE, { items: {}, order: [] }); rollup = usageRollup(c, wS); byMilestone = usageByMilestone(c, wS); } catch (_) { }
  return { ts: ts(), models: c.models, dispatches: c.dispatches, byType: c.byType,
           mainOut, sideOut, complete: !!c.complete,
           scanPct: c.total ? Math.round(100 * c.bytes / c.total) : 100,
           metrics, since: usageSince(metrics, readJson(USAGE_BASELINE, null)), rollup, byMilestone };
}

// Called from the dashboard generator: keeps the token panel current without
// the user ever running a command. Bounded, resumable, and never fatal.
function usageAutoRefresh(cfg) {
  try {
    if ((((cfg || {}).options) || {}).usageAuto === false) return;
    const snap = readJson(USAGE_FILE, null);
    if (snap && snap.complete && Date.now() - Date.parse(snap.ts) < USAGE_AUTO_MS) return;
    if (snap && !snap.complete && Date.now() - Date.parse(snap.ts) < 5000) return;
    const c = collectUsage({ budgetMs: parseInt(process.env.FORGE_USAGE_BUDGET_MS || '', 10) || 700 });
    if (!c) return;
    writeJson(USAGE_FILE, usageSnapshot(c));
  } catch (_) { /* telemetry must never block a state operation */ }
}

// ============================================================================
// v0.19: architecture, screens and tags — components.json schema 2
// ----------------------------------------------------------------------------
// Until v0.18 one registry held everything an item could be tagged with: screens
// (with mocks), runtime parts, and plain topic tags. Field state: 131 entries, 114
// of them screens, none of them able to say what talks to what. Schema 2 splits it:
//   components  — the runtime parts the system is made of (the architecture)
//   edges       — who talks to whom, labelled, optionally planned
//   screens     — UI screens and their mocks, each belonging to an app component
//   tags        — everything else an item can be tagged with (Security, Harness…)
// Items keep ONE tag field (item.component) that may point at any of the three;
// work tagged to a screen rolls up to the screen's app in the architecture view.
// ============================================================================
const ARCH_KIND_RANK = { frontend: 0, hosting: 1, auth: 2, backend: 2, job: 3, queue: 3, db: 4, storage: 4, cache: 4, integration: 6 };
const ARCH_KINDS = Object.keys(ARCH_KIND_RANK);
const EXTERNAL_LANE = 'External services';
function emptyComps() { return { schema: 2, components: {}, edges: [], screens: {}, tags: {}, lanes: null }; }
// Pure: schema-1 registry → schema-2 split. Never loses an entry.
function migrateComps(c1) {
  const c = emptyComps();
  const moved = { screens: [], components: [], tags: [] };
  for (const [id, e0] of Object.entries((c1 && c1.components) || {})) {
    const e = Object.assign({}, e0, { id });
    const kind = String(e.kind || 'unspecified');
    if (e.mock || e.route || kind === 'frontend' || kind === 'screen') {
      c.screens[id] = { id, name: e.name || id, app: null, mock: e.mock || null, route: e.route || null, doc: e.doc || null,
        created: e.created || ts(), updated: ts(), legacyKind: kind };
      moved.screens.push(id);
    } else if (ARCH_KINDS.includes(kind)) {
      c.components[id] = { id, name: e.name || id, kind, runsOn: null, summary: null, evidence: [], confirmed: false,
        source: 'legacy', doc: e.doc || null, created: e.created || ts(), updated: ts() };
      moved.components.push(id);
    } else {
      c.tags[id] = { id, name: e.name || id, kind, doc: e.doc || null, created: e.created || ts() };
      moved.tags.push(id);
    }
  }
  return { comps: c, moved };
}
function normalizeComps(raw) {
  let c = raw;
  if (!c || (c.schema || 1) < 2) c = migrateComps(c || {}).comps;
  for (const k of ['components', 'screens', 'tags']) if (!c[k] || typeof c[k] !== 'object') c[k] = {};
  if (!Array.isArray(c.edges)) c.edges = [];
  if (!Array.isArray(c.lanes)) c.lanes = null;
  return c;
}
function loadComps() { return normalizeComps(readJson(COMPONENTS_FILE, null)); }
function saveComps(c) { c.schema = 2; writeJson(COMPONENTS_FILE, c); }
function compsFileSchema() { const r = readJson(COMPONENTS_FILE, null); return r ? (r.schema || 1) : 0; }
// what an item tag points at
function tagRef(c, id) {
  if (!id) return null;
  if (c.components[id]) return { type: 'component', rec: c.components[id] };
  if (c.screens[id]) return { type: 'screen', rec: c.screens[id] };
  if (c.tags[id]) return { type: 'tag', rec: c.tags[id] };
  return null;
}
// the architecture component an item tag rolls up to (null for tags / unassigned screens)
function archOfTag(c, id) {
  const r = tagRef(c, id);
  if (!r) return null;
  if (r.type === 'component') return id;
  if (r.type === 'screen') return r.rec.app && c.components[r.rec.app] ? r.rec.app : null;
  return null;
}
function laneOrder(c) {
  const lanes = [...new Set(Object.values(c.components).map(x => x.runsOn || 'Unplaced'))];
  if (c.lanes && c.lanes.length) {
    const pinned = c.lanes.filter(l => lanes.includes(l));
    return [...pinned, ...lanes.filter(l => !pinned.includes(l))];
  }
  const rank = l => {
    if (l === 'Browser') return -1;
    if (l === EXTERNAL_LANE) return 99;
    if (l === 'Unplaced') return 100;
    const ks = Object.values(c.components).filter(x => (x.runsOn || 'Unplaced') === l).map(x => ARCH_KIND_RANK[x.kind] == null ? 5 : ARCH_KIND_RANK[x.kind]);
    return Math.min(...ks);
  };
  return lanes.map((l, i) => ({ l, r: rank(l), i })).sort((a, b) => a.r - b.r || a.i - b.i).map(x => x.l);
}
function slugId(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x'; }
function titleCase(s) { return String(s).toLowerCase().replace(/(^|[\s_-])([a-z])/g, (m, a, b) => (a === '_' || a === '-' ? ' ' : a) + b.toUpperCase()); }

// ----------------------------------------------------------------------------
// forge arch scan — deterministic architecture evidence from the repo. Zero
// tokens: reads manifests, platform config, function folders, env var NAMES
// (never values) and known SDK imports. It proposes; it never confirms. Naming
// and splitting (e.g. three apps in one src/) is the agent's job, confirmation
// is the human's.
// ----------------------------------------------------------------------------
const SCAN_SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', 'coverage', 'forge',
  'vendor', '.venv', 'venv', '__pycache__', 'test-results', 'playwright-report', '.turbo', '.cache', 'graphify-out', 'target', '.vercel', '.wrangler', 'tmp']);
// [match against a dependency / import specifier, id, display name, kind]
const SDK_TABLE = [
  [/^(stripe|@stripe\/)/, 'stripe', 'Stripe', 'integration'],
  [/^(@sendgrid\/)/, 'sendgrid', 'SendGrid', 'integration'],
  [/^resend$/, 'resend', 'Resend', 'integration'],
  [/^(postmark)$/, 'postmark', 'Postmark', 'integration'],
  [/^(mailgun(\.js)?|mailgun-js)$/, 'mailgun', 'Mailgun', 'integration'],
  [/^nodemailer$/, 'smtp', 'SMTP email', 'integration'],
  [/^twilio$/, 'twilio', 'Twilio', 'integration'],
  [/^(openai)$/, 'openai', 'OpenAI', 'integration'],
  [/^(@anthropic-ai\/sdk|anthropic)$/, 'anthropic', 'Anthropic', 'integration'],
  [/^(@sentry\/)/, 'sentry', 'Sentry', 'integration'],
  [/^(posthog-js|posthog-node|posthog)$/, 'posthog', 'PostHog', 'integration'],
  [/^(mixpanel|mixpanel-browser)$/, 'mixpanel', 'Mixpanel', 'integration'],
  [/^(algoliasearch)$/, 'algolia', 'Algolia', 'integration'],
  [/^(mapbox-gl|@mapbox\/)/, 'mapbox', 'Mapbox', 'integration'],
  [/^(@googlemaps\/|@react-google-maps\/)/, 'google-maps', 'Google Maps', 'integration'],
  [/^(googleapis|google-spreadsheet)$/, 'google-apis', 'Google APIs', 'integration'],
  [/^(@aws-sdk\/client-s3|aws-sdk|boto3)$/, 'aws', 'AWS', 'integration'],
  [/^(cloudinary)$/, 'cloudinary', 'Cloudinary', 'integration'],
  [/^(pusher|pusher-js|ably)$/, 'realtime', 'Realtime service', 'integration'],
  [/^(@clerk\/)/, 'clerk', 'Clerk', 'auth'],
  [/^(auth0|@auth0\/)/, 'auth0', 'Auth0', 'auth'],
  [/^(firebase|firebase-admin)$/, 'firebase', 'Firebase', 'integration'],
  [/^(paypal-rest-sdk|@paypal\/)/, 'paypal', 'PayPal', 'integration'],
  [/^(mollie|@mollie\/)/, 'mollie', 'Mollie', 'integration'],
  [/^(@upstash\/)/, 'upstash', 'Upstash', 'cache'],
];
const FRONTEND_DEPS = /^(react|react-dom|vue|svelte|@sveltejs\/kit|next|nuxt|@angular\/core|solid-js|astro|preact|@remix-run\/react)$/;
const SERVER_DEPS = /^(express|fastify|koa|@nestjs\/core|hono|@hapi\/hapi|restify)$/;
const PY_SERVER = /^(fastapi|django|flask|starlette|sanic|aiohttp)$/i;
const GENERIC_ENV_PREFIX = new Set(['SUPABASE', 'VITE', 'NEXT', 'PUBLIC', 'DATABASE', 'DB', 'APP', 'NODE', 'PORT', 'JWT', 'SITE', 'BASE', 'API', 'SERVICE',
  'SECRET', 'PG', 'POSTGRES', 'REDIS', 'HOST', 'URL', 'LOG', 'DEBUG', 'ENV', 'CI', 'GITHUB', 'TEST', 'E2E', 'PLAYWRIGHT', 'VERCEL', 'NETLIFY', 'CF', 'CLOUDFLARE',
  'DENO', 'EXPO', 'REACT', 'SENTRY', 'AUTH', 'SESSION', 'COOKIE', 'CORS', 'ALLOWED', 'DEFAULT', 'MAX', 'MIN', 'ENABLE', 'DISABLE', 'FEATURE', 'ADMIN', 'FRONTEND', 'BACKEND', 'WEB']);

// example env files: .env.example, .env.provider.example, .env.sample, .dev.vars.example, env.example …
const ENV_EXAMPLE_RE = /^\.?(env|dev\.vars)(\.[\w-]+)*\.(example|sample|template)$|^\.env\.example\.[\w-]+$/;
function scanWalk(root, maxFiles = 6000) {
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 7 || files.length >= maxFiles) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (files.length >= maxFiles) return;
      if (e.name.startsWith('.') && e.name !== '.github' && !ENV_EXAMPLE_RE.test(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SCAN_SKIP.has(e.name)) walk(abs, depth + 1); }
      else if (e.isFile()) files.push(path.relative(root, abs).split(path.sep).join('/'));
    }
  };
  walk(root, 0);
  return files;
}
function readSmall(root, rel, max = 256 * 1024) {
  try { const abs = path.join(root, rel); if (fs.statSync(abs).size > max) return ''; return fs.readFileSync(abs, 'utf8'); } catch (_) { return ''; }
}
function archScan(root) {
  const files = scanWalk(root);
  const fileSet = new Set(files);
  const comps = {};   // id → {id,name,kind,runsOn,evidence:[{path,why}],confidence}
  const edges = [];   // {from,to,label,confidence}
  const notes = [];
  const envNames = new Set(); // 'NAME\u0000where' — names only, never values
  const add = (id, name, kind, runsOn, ev, confidence = 'high') => {
    const c = comps[id] = comps[id] || { id, name, kind, runsOn, evidence: [], confidence };
    if (ev && !c.evidence.some(x => x.path === ev.path && x.why === ev.why)) c.evidence.push(ev);
    if (confidence === 'high') c.confidence = 'high';
    return c;
  };
  const edge = (from, to, label, confidence = 'high') => {
    if (!from || !to || from === to) return;
    if (!edges.some(e => e.from === from && e.to === to)) edges.push({ from, to, label, confidence });
  };
  const usedBy = {}; // provider id → Set(component ids using it)
  const use = (prov, by) => { (usedBy[prov] = usedBy[prov] || new Set()).add(by); };

  // -- hosting / platform config ---------------------------------------------
  let host = null; // {lane, id}
  const wr = files.find(f => /(^|\/)wrangler\.(toml|json|jsonc)$/.test(f));
  if (wr) {
    const t = readSmall(root, wr);
    if (/pages_build_output_dir/.test(t) || !/^\s*main\s*=|"main"\s*:/m.test(t)) {
      add('frontend-hosting', 'Frontend hosting', 'hosting', 'Cloudflare', { path: wr, why: 'Cloudflare Pages config' });
      host = { lane: 'Cloudflare', id: 'frontend-hosting' };
    } else {
      add('worker', 'Worker', 'backend', 'Cloudflare', { path: wr, why: 'Cloudflare Worker (main entry)' });
    }
  }
  for (const [file, lane, why] of [['vercel.json', 'Vercel', 'Vercel project config'], ['netlify.toml', 'Netlify', 'Netlify config'],
    ['firebase.json', 'Firebase', 'Firebase hosting config'], ['amplify.yml', 'AWS Amplify', 'Amplify build config'], ['render.yaml', 'Render', 'Render blueprint']]) {
    if (fileSet.has(file) && !host) { add('frontend-hosting', 'Frontend hosting', 'hosting', lane, { path: file, why }); host = { lane, id: 'frontend-hosting' }; }
  }
  const redirects = ['_redirects', 'public/_redirects', 'static/_redirects'].find(f => fileSet.has(f));
  if (redirects && host) comps[host.id].evidence.push({ path: redirects, why: 'static-host redirects file' });
  else if (redirects && !host) {
    // a _redirects file is the Cloudflare Pages / Netlify convention; docs usually name which one
    const txt = files.filter(f => ENV_EXAMPLE_RE.test(path.posix.basename(f)) || /^(README|CLAUDE|CONTRIBUTING)\.md$/i.test(f)).map(f => readSmall(root, f)).join('\n');
    const cnt = { Cloudflare: (txt.match(/cloudflare pages|\bpages (preview|production)|wrangler/gi) || []).length, Netlify: (txt.match(/netlify/gi) || []).length };
    const lane = cnt.Cloudflare > cnt.Netlify ? 'Cloudflare' : cnt.Netlify ? 'Netlify' : 'Static hosting';
    add('frontend-hosting', 'Frontend hosting', 'hosting', lane, { path: redirects, why: `static-host redirects file${lane !== 'Static hosting' ? ` · docs mention ${lane} ${cnt[lane]}×` : ''}` }, lane === 'Static hosting' ? 'low' : 'medium');
    host = { lane, id: 'frontend-hosting' };
  }
  // deploy steps in CI name the target even when the config file is elsewhere
  for (const f of files.filter(x => /^\.github\/workflows\/.+\.ya?ml$/.test(x))) {
    const t = readSmall(root, f);
    const hit = [[/wrangler(-action)?[\s\S]{0,80}pages|pages deploy/i, 'Cloudflare'], [/vercel (deploy|--prod)|amondnet\/vercel-action/i, 'Vercel'],
      [/netlify deploy/i, 'Netlify'], [/flyctl deploy|fly deploy/i, 'Fly.io'], [/az webapp|azure\/webapps-deploy/i, 'Azure'], [/gcloud (run|app) deploy/i, 'Google Cloud']]
      .find(([re]) => re.test(t));
    if (hit) {
      if (!host) { add('frontend-hosting', 'Frontend hosting', 'hosting', hit[1], { path: f, why: 'deploy step in CI' }, 'medium'); host = { lane: hit[1], id: 'frontend-hosting' }; }
      else if (host.lane === hit[1]) comps[host.id].evidence.push({ path: f, why: 'deploy step in CI' });
    }
    if (/supabase functions deploy/i.test(t)) notes.push(`${f}: deploys Supabase edge functions`);
  }
  if (fileSet.has('fly.toml')) add('app-server', 'App server', 'backend', 'Fly.io', { path: 'fly.toml', why: 'Fly app config' });

  // -- docker compose: every service is a part --------------------------------
  const compose = files.find(f => /^(docker-)?compose(\.[\w-]+)?\.ya?ml$/.test(f));
  if (compose) {
    const t = readSmall(root, compose);
    const svc = t.split('\n');
    let inServices = false, cur = null;
    for (const line of svc) {
      if (/^services:\s*$/.test(line)) { inServices = true; continue; }
      if (inServices && /^\S/.test(line)) inServices = false;
      if (!inServices) continue;
      const m = line.match(/^ {2}([A-Za-z0-9_.-]+):\s*$/);
      if (m) { cur = m[1]; add(slugId(cur), cur, 'backend', 'Docker Compose', { path: compose, why: `compose service '${cur}'` }); continue; }
      const im = cur && line.match(/^\s+image:\s*["']?([^\s"':]+)/);
      if (im) {
        const img = im[1].split('/').pop();
        const k = /postgres|mysql|mariadb|mongo/.test(img) ? 'db' : /redis|memcached|valkey/.test(img) ? 'cache' : /nginx|caddy|traefik/.test(img) ? 'hosting' : /rabbitmq|kafka|nats/.test(img) ? 'queue' : null;
        if (k) comps[slugId(cur)].kind = k;
      }
    }
  }

  // -- Supabase ----------------------------------------------------------------
  const sbCfg = fileSet.has('supabase/config.toml');
  const sbFns = [...new Set(files.filter(f => /^supabase\/functions\/[^/_][^/]*\/index\.(ts|js|tsx)$/.test(f)).map(f => f.split('/')[2]))];
  const sbMig = files.filter(f => /^supabase\/migrations\/.+\.sql$/.test(f)).length;
  const srcText = (() => { // bounded sample of app source for SDK usage
    let t = ''; let n = 0;
    for (const f of files) {
      if (!/^(src|app|apps|packages|lib|pages|components)\//.test(f) || !/\.(ts|tsx|js|jsx|vue|svelte|mjs)$/.test(f)) continue;
      if (/\.(test|spec)\./.test(f)) continue;
      t += readSmall(root, f, 64 * 1024) + '\n'; if (++n >= 400 || t.length > 4e6) break;
    }
    return t;
  })();
  if (sbCfg || sbMig || sbFns.length) {
    const cfgT = sbCfg ? readSmall(root, 'supabase/config.toml') : '';
    add('postgres', 'Postgres', 'db', 'Supabase', sbMig ? { path: 'supabase/migrations/', why: `${sbMig} migration(s)` } : { path: 'supabase/config.toml', why: 'Supabase project' });
    if (/supabase\.auth\.|\.auth\.(signIn|signUp|getUser|getSession|onAuthStateChange)/.test(srcText) || /^\[auth\]/m.test(cfgT))
      add('auth', 'Auth', 'auth', 'Supabase', { path: sbCfg ? 'supabase/config.toml' : 'src/', why: 'Supabase Auth in use' });
    if (/\.storage\s*\.from\(/.test(srcText)) add('storage', 'Storage', 'storage', 'Supabase', { path: 'src/', why: 'supabase.storage.from(...) in app code' });
    if (sbFns.length) add('edge-functions', 'Edge functions', 'backend', 'Supabase', { path: 'supabase/functions/', why: `${sbFns.length} function(s): ${sbFns.slice(0, 6).join(', ')}${sbFns.length > 6 ? '…' : ''}` });
    if (sbFns.length && comps.postgres) edge('edge-functions', 'postgres', 'service role');
    // deno imports inside functions name the providers they talk to
    for (const fn of sbFns) {
      const dirFiles = files.filter(f => f.startsWith(`supabase/functions/${fn}/`) && /\.(ts|js|tsx)$/.test(f));
      const txt = dirFiles.map(f => readSmall(root, f)).join('\n');
      for (const m of txt.matchAll(/from\s+["'](?:npm:|https:\/\/esm\.sh\/|jsr:)?(@?[\w.-]+(?:\/[\w.-]+)?)/g)) {
        const spec = m[1].replace(/@[\d^~.x-]+$/, '');
        for (const [re, id, name, kind] of SDK_TABLE) if (re.test(spec)) { add(id, name, kind, EXTERNAL_LANE, { path: `supabase/functions/${fn}/`, why: `imports ${spec}` }); use(id, 'edge-functions'); }
      }
      for (const m of txt.matchAll(/Deno\.env\.get\(\s*["']([A-Z0-9_]+)["']/g)) envNames.add(m[1] + '\u0000' + `supabase/functions/${fn}/`);
    }
    // webhook functions: the provider calls in
    for (const fn of sbFns.filter(f => /webhook|callback|hook$/i.test(f))) notes.push(`webhook function: supabase/functions/${fn}`);
  }

  // -- manifests: apps, servers, SDKs --------------------------------------------
  const pkgs = files.filter(f => /(^|\/)package\.json$/.test(f));
  for (const p of pkgs) {
    let j; try { j = JSON.parse(readSmall(root, p)); } catch (_) { continue; }
    const deps = Object.assign({}, j.dependencies || {}, j.devDependencies || {});
    const names = Object.keys(deps);
    const dir = path.posix.dirname(p);
    const isRoot = dir === '.';
    const fe = names.filter(n => FRONTEND_DEPS.test(n));
    const sv = names.filter(n => SERVER_DEPS.test(n));
    let appId = null;
    if (fe.length && (names.includes('react-dom') || !names.includes('react') || names.some(n => /^(vite|next|nuxt|@sveltejs\/kit|astro)$/.test(n)))) {
      appId = isRoot ? 'web-app' : slugId(path.posix.basename(dir)) + '-app';
      add(appId, isRoot ? 'Web app' : titleCase(path.posix.basename(dir)) + ' app', 'frontend', 'Browser', { path: p, why: `depends on ${fe.slice(0, 3).join(', ')}` });
      if (names.includes('next') || names.includes('nuxt') || names.includes('@sveltejs/kit') || names.includes('@remix-run/react'))
        notes.push(`${p}: a full-stack framework (${fe.join(', ')}) — part of this app also runs on the server`);
      if (host) edge(host.id, appId, 'serves the app');
    }
    if (sv.length) {
      const sid = isRoot ? 'api-server' : slugId(path.posix.basename(dir)) + '-server';
      add(sid, isRoot ? 'API server' : titleCase(path.posix.basename(dir)) + ' server', 'backend', host && host.lane === 'Fly.io' ? 'Fly.io' : 'Server', { path: p, why: `depends on ${sv.join(', ')}` });
      if (appId) edge(appId, sid, 'HTTP', 'medium');
      appId = appId || sid;
    }
    if (names.includes('@supabase/supabase-js') && appId && comps.postgres) {
      edge(appId, 'postgres', 'supabase-js');
      if (comps.auth) edge(appId, 'auth', 'sign-in');
      if (comps.storage) edge(appId, 'storage', 'files');
      if (comps['edge-functions']) edge(appId, 'edge-functions', 'invoke', 'medium');
    }
    if (names.some(n => /^(@prisma\/client|prisma|pg|postgres|mysql2|mongodb|mongoose|drizzle-orm|knex|typeorm|sequelize)$/.test(n)) && !comps.postgres) {
      const dbn = names.find(n => /^(mysql2)$/.test(n)) ? 'MySQL' : names.find(n => /^(mongodb|mongoose)$/.test(n)) ? 'MongoDB' : 'Database';
      add('database', dbn, 'db', 'Server', { path: p, why: `depends on ${names.filter(n => /prisma|pg|postgres|mysql|mongo|drizzle|knex|typeorm|sequelize/.test(n)).join(', ')}` }, 'medium');
      if (appId) edge(appId, 'database', 'queries');
    }
    if (names.some(n => /^(bullmq|bull|bee-queue|agenda|node-cron)$/.test(n))) add('jobs', 'Background jobs', 'job', 'Server', { path: p, why: 'queue / scheduler dependency' }, 'medium');
    for (const n of names) for (const [re, id, name, kind] of SDK_TABLE) if (re.test(n)) {
      add(id, name, kind, EXTERNAL_LANE, { path: p, why: `depends on ${n}` });
      if (appId) use(id, appId);
    }
  }
  // Python services
  for (const f of files.filter(x => /(^|\/)(requirements[\w-]*\.txt|pyproject\.toml)$/.test(x))) {
    const t = readSmall(root, f);
    const deps = [...t.matchAll(/^\s*["']?([A-Za-z0-9_.-]+)/gm)].map(m => m[1].toLowerCase());
    const dir = path.posix.dirname(f);
    const sid = dir === '.' ? 'api-server' : slugId(path.posix.basename(dir)) + '-server';
    const srv = deps.find(d => PY_SERVER.test(d));
    if (srv) add(sid, dir === '.' ? 'API server' : titleCase(path.posix.basename(dir)) + ' server', 'backend', 'Server', { path: f, why: `depends on ${srv}` });
    if (deps.includes('celery') || deps.includes('rq')) add('jobs', 'Background jobs', 'job', 'Server', { path: f, why: 'celery / rq' });
    if (deps.some(d => /^(psycopg2?|psycopg2-binary|asyncpg|sqlalchemy)$/.test(d)) && !comps.postgres && !comps.database) {
      add('database', 'Postgres', 'db', 'Server', { path: f, why: 'Postgres driver / SQLAlchemy' }, 'medium');
      if (srv) edge(sid, 'database', 'queries');
    }
    for (const d of deps) for (const [re, id, name, kind] of SDK_TABLE) if (re.test(d)) { add(id, name, kind, EXTERNAL_LANE, { path: f, why: `depends on ${d}` }); if (srv) use(id, sid); }
  }
  // -- env var NAMES: known providers, and unknown ones as low-confidence hints -
  for (const f of files.filter(x => ENV_EXAMPLE_RE.test(path.posix.basename(x)))) {
    for (const m of readSmall(root, f).matchAll(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]+)\s*=/gm)) envNames.add(m[1] + '\u0000' + f);
  }
  for (const m of srcText.matchAll(/(?:import\.meta\.env|process\.env)\.([A-Z][A-Z0-9_]+)/g)) envNames.add(m[1] + '\u0000src/');
  const envByPrefix = {};
  for (const e of envNames) {
    const [name, where] = e.split('\u0000');
    const bare = name.replace(/^(VITE_|NEXT_PUBLIC_|PUBLIC_|REACT_APP_|EXPO_PUBLIC_|NUXT_PUBLIC_)/, '');
    const prefix = bare.split('_')[0];
    if (!prefix || prefix.length < 3) continue;
    (envByPrefix[prefix] = envByPrefix[prefix] || { names: new Set(), where: new Set() }).names.add(name);
    envByPrefix[prefix].where.add(where);
  }
  for (const [prefix, v] of Object.entries(envByPrefix)) {
    const known = SDK_TABLE.find(([re, id]) => id.toUpperCase().replace(/-/g, '_') === prefix || id.toUpperCase() === prefix);
    const names = [...v.names];
    if (known) { const c = comps[known[1]]; if (c) c.evidence.push({ path: [...v.where][0], why: `env ${names.slice(0, 3).join(', ')}` }); else add(known[1], known[2], known[3], EXTERNAL_LANE, { path: [...v.where][0], why: `env ${names.slice(0, 3).join(', ')}` }, 'medium'); continue; }
    if (GENERIC_ENV_PREFIX.has(prefix)) continue;
    if (!names.some(n => /(KEY|SECRET|TOKEN|API|WEBHOOK|CLIENT_ID|MERCHANT)/.test(n))) continue;
    const id = slugId(prefix);
    if (comps[id]) { comps[id].evidence.push({ path: [...v.where][0], why: `env ${names.slice(0, 3).join(', ')}` }); continue; }
    add(id, titleCase(prefix), 'integration', EXTERNAL_LANE, { path: [...v.where][0], why: `credentials in env: ${names.slice(0, 3).join(', ')}` }, 'low');
    for (const w2 of v.where) if (String(w2).startsWith('supabase/functions/')) use(id, 'edge-functions');
  }
  // webhooks: provider → the function that receives it
  for (const fn of sbFns.filter(f => /webhook|callback/i.test(f))) {
    const prov = Object.keys(comps).find(id => comps[id].runsOn === EXTERNAL_LANE && fn.toLowerCase().includes(id.replace(/-/g, '')));
    if (prov) edge(prov, 'edge-functions', 'webhook');
  }
  // provider usage edges (caller → provider), unless the provider only calls in
  for (const [prov, by] of Object.entries(usedBy)) for (const b of by) if (comps[b] && comps[prov] && !edges.some(e => e.from === prov && e.to === b)) edge(b, prov, 'API', 'medium');
  return { components: Object.values(comps), edges, notes, scanned: files.length };
}

// ============================================================================
// v0.19: forge upgrade — bring an existing plan to the installed Forge's standards
// ----------------------------------------------------------------------------
// Two kinds of step. AUTOMATIC steps are mechanical and deterministic (a data
// shape a newer Forge expects); 'upgrade apply' runs them with a backup first.
// JUDGEMENT steps (milestones named after features, releases, the architecture)
// cannot be scripted generically: an agent writes a reviewable change script in
// forge/changes/, 'upgrade dry-run' runs it on a throwaway copy and shows the
// before/after, and 'upgrade run' applies it with a backup ('upgrade revert'
// restores). Every change goes through the normal CLI, so the plan's own rules —
// dependencies, frozen labels, started work — hold during an upgrade too.
// Steps are DETECTED from state, never trusted from a stored level.
// ============================================================================
const UPGRADE_FILE = path.join(STATE, 'upgrade.json');     // dry-run records (generated)
const BACKUP_DIR = path.join(STATE, 'backups');
const VERSION_PREFIX_RE = /^V\d+(\.\d+)*\s*[·:\-–—|]\s*/;
function sha(s) { return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16); }
function fileSha(f) { try { return sha(fs.readFileSync(f)); } catch (_) { return 'absent'; } }
// the plan's content hash — the upgrade bookkeeping itself is excluded, so recording an upgrade does not change it
function stateSha() { const w = readJson(WORK_FILE, null); if (w) delete w.upgrade; return sha(JSON.stringify(w) + '|' + fileSha(COMPONENTS_FILE)); }
function normalizeWorkForShape(w) { ensureMilestones(w); return w; }
const UPGRADE_STEPS = [
  { id: 'milestone-records', since: '0.16.2', kind: 'auto', title: 'Milestones have their own records (name, demo) and an explicit order',
    check(ctx) { const w = ctx.raw; return { done: !!w.milestones && Array.isArray(w.milestoneOrder) && (w.order || []).every(id => !w.items[id].milestone || w.milestones[w.items[id].milestone]), findings: [] }; },
    apply(ctx) { ensureMilestones(ctx.w); } },
  { id: 'plan-order', since: '0.18.0', kind: 'auto', title: 'Releases above milestones and an explicit task order inside each milestone',
    check(ctx) { const w = ctx.raw; const ms = Object.values(w.milestones || {}); return { done: !!w.releases && Array.isArray(w.releaseOrder) && ms.every(m => Array.isArray(m.taskOrder)), findings: [] }; },
    apply(ctx) { ensureMilestones(ctx.w); } },
  { id: 'components-split', since: '0.19.0', kind: 'auto', title: 'The component registry is split into architecture parts, screens and tags',
    check() {
      const s = compsFileSchema();
      if (s !== 1) return { done: true, findings: [] };
      const m = migrateComps(readJson(COMPONENTS_FILE, {})).moved;
      return { done: false, findings: [`${m.screens.length} screen(s), ${m.components.length} architecture part(s), ${m.tags.length} tag(s) — item tags are unchanged`] };
    },
    apply() { if (compsFileSchema() === 1) saveComps(migrateComps(readJson(COMPONENTS_FILE, {})).comps); } },
  { id: 'feature-milestones', since: '0.18.0', kind: 'review', title: 'Milestones are named after the feature they enable and grouped into releases',
    how: 'forge-roadmap-review skill, upgrade mode: re-name/re-cut unstarted milestones, create releases and assign every milestone',
    check(ctx) {
      const w = ctx.raw, f = [];
      const seq = w.milestoneOrder || Object.keys(w.milestones || {});
      const open = m => (w.order || []).some(id => w.items[id].milestone === m && !['DONE', 'CANCELLED'].includes(w.items[id].status));
      for (const m of seq) {
        const r = (w.milestones || {})[m] || {};
        if (!r.name && open(m)) f.push(`${m}: unnamed — name it after the feature it enables`);
        else if (r.name && LAYER_NAME_RE.test(String(r.name).trim()) && open(m)) f.push(`${m}: "${r.name}" names a layer, not a feature`);
        if (r.name && VERSION_PREFIX_RE.test(r.name)) f.push(`${m}: "${r.name}" carries a version prefix — the release carries that now`);
      }
      const rels = w.releaseOrder || [];
      if (!rels.length && seq.length > 1) f.push(`no releases — group the ${seq.length} milestones into releases (MVP, V1, …)`);
      else { const loose = seq.filter(m => !((w.milestones || {})[m] || {}).release); if (rels.length && loose.length) f.push(`${loose.length} milestone(s) in no release: ${loose.slice(0, 6).join(', ')}${loose.length > 6 ? '…' : ''}`); }
      return { done: !f.length, findings: f };
    } },
  { id: 'model-map', since: '0.22.0', kind: 'review', title: 'Every worker role is pinned to a model id (options.modelRouting fixed + options.models)',
    how: 'forge config set options.modelRouting fixed, then one forge config set options.models.<role> <model-id> per role (forge doctor lists them); change the map only at a milestone boundary',
    check() {
      const c = loadConfig() || {}; const f = [];
      if (modelRouting(c) !== 'fixed') f.push(`options.modelRouting is ${modelRouting(c)} — workers run on whatever an alias resolves to`);
      else { const map = (c.options || {}).models || {}; const miss = MODEL_ROLES.filter(r => !map[r]); if (miss.length) f.push(`options.models missing: ${miss.join(', ')} (defaults apply)`); }
      return { done: !f.length, findings: f };
    } },
  { id: 'verify-tiers', since: '0.22.1', kind: 'review', title: 'Slow suites (e2e, database) run at the milestone gate (gate.*), not on every task (verify.*)',
    how: 'for each lane named: forge config set gate.<lane> "<cmd>" then forge config unset verify.<lane>; afterwards forge baseline capture (the baseline covers the gate tier) and forge config set options.fullVerifyEvery 3',
    check(ctx) {
      const c = loadConfig() || {}; const f = [];
      if (c.phase !== 'build') return { done: true, findings: [] };
      for (const sl of slowLanes(c, ctx.raw)) f.push(slowLaneLine(c, sl));
      if (Object.keys(gateCmds(c)).length && !fullVerifyEvery(c)) f.push('gate.* is set but options.fullVerifyEvery is 0 — a cross-task regression is only caught at the gate: forge config set options.fullVerifyEvery 3');
      return { done: !f.length, findings: f };
    } },
  // v0.23: projects created before v0.21 never got the team-delegation switches — field (cisc, 12 Oct): workerExplore
  // off (briefs told workers not to read, so the orchestrator pre-solved), itemShape warn, requireDispatch off.
  { id: 'delegation-on', since: '0.23.0', kind: 'review', title: 'The team-delegation switches are on: workers investigate, every task is dispatched, oversized tasks are refused',
    how: 'run the listed forge config set commands (one at a time if you want to measure each: forge usage --baseline --label <switch> first)',
    check() {
      const c = loadConfig() || {}; const f = [];
      if (c.phase !== 'build') return { done: true, findings: [] };
      for (const [k, v] of Object.entries(SWITCH_ON)) {
        const cur = sw(c, k);
        if (cur !== v && String(cur) !== String(v)) f.push(`options.${k} is ${cur === false ? 'off' : cur} — forge config set options.${k} ${v}`);
      }
      return { done: !f.length, findings: f };
    } },
  // v0.24: forge/config.json keeps only the project's own choices; Forge's defaults, the profile and this
  // machine's defaults are layers. A project created before v0.24 adopts them by command, after a preview.
  { id: 'layered-config', since: '0.24.0', kind: 'review', direct: true, title: 'The project follows Forge\'s layered defaults (config.json keeps only its own choices)',
    how: 'forge config adopt --dry-run (what changes), then forge config adopt',
    check() {
      const raw = loadProjectConfig();
      if (!raw || raw.defaults) return { done: true, findings: [] };
      return { done: false, findings: ['created before v0.24: every option is read from forge/config.json as it is; newer Forge defaults and the fast/thorough profiles never reach it'] };
    } },
  { id: 'architecture', since: '0.19.0', kind: 'review', title: 'The architecture is drafted from the repo, screens belong to their app, and you confirmed it',
    how: 'forge-brownfield skill, "Architecture draft": forge arch scan --write, a forge-explorer pass to name/split/link parts and assign screens, then your confirmation',
    check() {
      const c = loadComps(), f = [];
      const parts = Object.values(c.components);
      if (!parts.length) f.push('no architecture recorded — forge arch scan');
      const draft = parts.filter(x => !x.confirmed).length + c.edges.filter(e => !e.confirmed).length;
      if (draft) f.push(`${draft} draft part(s)/link(s) not confirmed yet`);
      const unplaced = parts.filter(x => !x.runsOn).length;
      if (unplaced) f.push(`${unplaced} part(s) with no 'runs on'`);
      const loose = Object.values(c.screens).filter(s => !s.app && !s.standalone).length;
      if (parts.length && loose) f.push(`${loose} screen(s) not assigned to an app (forge screen assign <app> …, or 'none' for standalone pages)`);
      return { done: !f.length, findings: f };
    } },
];
// v0.24: what an upgrade means for this project's configuration — the newer defaults waiting for the next
// milestone's first start, and the project's own values that differ from the recommendation (never changed for you).
function configUpgradeLines() {
  const raw = loadProjectConfig();
  if (!raw || !raw.defaults) return [];
  const L = [];
  if (cmpVer(raw.defaults.version, VERSION) < 0) {
    const was = flatOptions(effectiveOptions(configLayers(raw))), will = flatOptions(effectiveOptions(configLayers(raw, { version: VERSION })));
    const ch = [...new Set([...Object.keys(was), ...Object.keys(will)])].sort().filter(k => !sameVal(was[k], will[k]));
    L.push(`\n# Configuration — Forge v${VERSION} defaults apply at the next milestone's first task start${ch.length ? ':' : ' (no value changes for this project)'}`);
    for (const k of ch) L.push(`  - options.${k}: ${was[k] === undefined ? '(unset)' : was[k]} → ${will[k] === undefined ? '(unset)' : will[k]}`);
  }
  const src = optionSources(raw) || {};
  const diff = Object.keys(src).filter(k => src[k].differs).sort();
  if (diff.length) {
    L.push(`\n# Your own values that differ from the recommendation (kept — an upgrade never changes them)`);
    for (const k of diff) L.push(`  - options.${k} = ${src[k].value} (${src[k].label}) · recommended ${src[k].recommended}`);
    L.push(`  Follow the recommendation: forge config reset options.<key> · all of them: forge config reset --all`);
  }
  return L;
}
function upgradeStatus() {
  const raw = readJson(WORK_FILE, { items: {}, order: [] });
  const accepted = (raw.upgrade || {}).accepted || {};
  return UPGRADE_STEPS.map(s => {
    const r = s.check({ raw });
    const acc = accepted[s.id];
    return { id: s.id, since: s.since, kind: s.kind, title: s.title, how: s.how || null,
      done: r.done || !!acc, accepted: acc || null, findings: r.done ? [] : r.findings };
  });
}
function backupState(label) {
  const d = path.join(BACKUP_DIR, `${ts().replace(/[:.]/g, '-')}-${slugId(label)}`);
  fs.mkdirSync(d, { recursive: true });
  for (const f of [WORK_FILE, COMPONENTS_FILE, CONFIG_FILE]) if (fs.existsSync(f)) fs.copyFileSync(f, path.join(d, path.basename(f)));
  return path.relative(PROJECT, d).split(path.sep).join('/');
}
// the plan as a comparable shape: labels, names, releases, statuses
function planShape(w, c) {
  const L = computeLabels(w);
  const ms = {}; for (const m of (w.milestoneOrder || [])) ms[m] = { label: L.milestone[m] || null, name: ((w.milestones || {})[m] || {}).name || null, release: ((w.milestones || {})[m] || {}).release || null };
  const it = {}; for (const id of w.order) { const t = w.items[id]; it[id] = { label: L.item[id] || null, status: t.status, milestone: t.milestone || null, attempts: (t.attempts || []).length, title: t.title }; }
  const rel = {}; for (const r of (w.releaseOrder || [])) rel[r] = { label: L.releaseLabel[r], name: (w.releases[r] || {}).name };
  return { ms, it, rel, arch: c ? Object.keys(c.components).length : 0, edges: c ? c.edges.length : 0, screensAssigned: c ? Object.values(c.screens).filter(s => s.app).length : 0 };
}
function diffShape(a, b) {
  const lines = [], danger = [];
  for (const r of Object.keys(b.rel)) if (!a.rel[r]) lines.push(`+ release ${b.rel[r].label} ${r} "${b.rel[r].name}"`);
  for (const r of Object.keys(a.rel)) if (!b.rel[r]) lines.push(`- release ${r}`);
  for (const m of new Set([...Object.keys(a.ms), ...Object.keys(b.ms)])) {
    const x = a.ms[m], y = b.ms[m];
    if (!x) { lines.push(`+ milestone ${y.label || ''} ${m} "${y.name || ''}"`); continue; }
    if (!y) { lines.push(`- milestone ${m}`); continue; }
    const ch = [];
    if (x.label !== y.label) ch.push(`${x.label || '—'} → ${y.label || '—'}`);
    if (x.name !== y.name) ch.push(`"${x.name || ''}" → "${y.name || ''}"`);
    if (x.release !== y.release) ch.push(`release ${x.release || 'none'} → ${y.release || 'none'}`);
    if (ch.length) lines.push(`~ ${m}: ${ch.join(' · ')}`);
  }
  let relabel = 0; const moved = [];
  for (const id of Object.keys(a.it)) {
    const x = a.it[id], y = b.it[id];
    if (!y) { danger.push(`${id} disappeared`); continue; }
    if (x.status !== y.status && !(x.status === 'TODO' && y.status === 'CANCELLED')) danger.push(`${id} status ${x.status} → ${y.status}`);
    if (x.attempts !== y.attempts) danger.push(`${id} attempt history changed`);
    if (x.label !== y.label) relabel++;
    if (x.milestone !== y.milestone) moved.push(`${id} ${x.milestone || '—'} → ${y.milestone || '—'}`);
  }
  const added = Object.keys(b.it).filter(id => !a.it[id]);
  if (added.length) lines.push(`+ ${added.length} task(s): ${added.slice(0, 8).join(', ')}${added.length > 8 ? '…' : ''}`);
  if (moved.length) lines.push(`~ ${moved.length} task(s) re-homed: ${moved.slice(0, 6).join(' · ')}${moved.length > 6 ? '…' : ''}`);
  if (relabel) lines.push(`~ ${relabel} task label(s) change`);
  if (a.arch !== b.arch || a.edges !== b.edges) lines.push(`~ architecture: ${a.arch} → ${b.arch} part(s), ${a.edges} → ${b.edges} link(s)`);
  if (a.screensAssigned !== b.screensAssigned) lines.push(`~ screens assigned to an app: ${a.screensAssigned} → ${b.screensAssigned}`);
  return { lines, danger };
}
function runChangeScript(script, cwd) {
  const r = spawnSync('bash', [script], { cwd, encoding: 'utf8', timeout: 10 * 60 * 1000,
    env: Object.assign({}, process.env, { FORGE_JS: __filename, CLAUDE_PROJECT_DIR: cwd, FORGE_UPGRADE: '1', FORGE_SCAN_ROOT: PROJECT, FORGE_DEFER_REGEN: '1' }) });
  return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim() };
}

// ============================================================================
// v0.20: autopilot — keep building between tasks of a milestone, stop only for a human
// ----------------------------------------------------------------------------
// A session cannot clear its own context (no hook or model action triggers /clear),
// and it does not need to: every task already runs in fresh worker contexts, the
// orchestrator's thread is compacted by Claude Code when it fills, and Forge's state
// lives on disk. What stops the loop today is the turn ending after each task. With
// autopilot on, the Stop hook refuses that ending while the next task of the SAME
// milestone is ready, and lets the turn end only for a human: the milestone is ready
// for testing, a task is blocked on a question, a task needs escalation, nothing is
// startable, a run limit is reached, or no progress was made since the last nudge.
// ============================================================================
const AUTOPILOT_FILE = path.join(STATE, 'autopilot.json'); // run state (generated, not committed)
function autopilotCfg(cfg) {
  const o = ((cfg || {}).options) || {};
  return { on: o.autopilot === 'on', maxItems: parseInt(o.autopilotMaxItems, 10) || 0, maxHours: parseFloat(o.autopilotMaxHours) || 0 };
}
function progressKey(w) {
  return sha(w.order.map(id => { const t = w.items[id]; return `${id}:${t.status}:${(t.attempts || []).length}:${(t.verifications || []).length}`; }).join('|'));
}
function doneCount(w) { return w.order.filter(id => w.items[id].status === 'DONE').length; }
// what autopilot does now: { go:true, next } or { go:false, kind, reason, ask }
function autopilotDecision(w, cfg, run) {
  const ap = autopilotCfg(cfg);
  const L = (() => { try { return computeLabels(w); } catch (_) { return { item: {}, milestone: {} }; } })();
  const lab = id => `${L.item[id] ? L.item[id] + ' ' : ''}${id}`;
  const blocked = w.order.filter(id => w.items[id].status === 'BLOCKED');
  // v0.23: a question blocks its task, not the run. Field evidence (cisc, 12 Oct): 1.1 h of the orchestrator's
  // 7.8 h was waiting on the owner while independent tasks were ready. Only `question: …` blocks qualify (a pause
  // or any other block still stops the run); escalations, gates and run limits are checked first, as before.
  // options.autopilotQuestions continue (default) | stop.
  const qContinue = blocked.length && String((((cfg || {}).options) || {}).autopilotQuestions || 'continue') !== 'stop' && blocked.every(id => isQuestionBlock(w.items[id]));
  const qKey = t => `${t.id}::${t.blockReason || ''}`;
  const questionStop = () => { const t = w.items[blocked[0]];
    return { go: false, kind: 'question', reason: `${lab(t.id)} is blocked: ${t.blockReason || 'no reason recorded'}`,
      ask: `Ask the user the exact question behind ${t.id} (one question, the options you see, your recommendation). When they answer: forge question answer ${t.id} --choice <key> (or --note), then continue.` }; };
  if (blocked.length && !qContinue) {
    const t = w.items[blocked[0]];
    return { go: false, kind: 'question', reason: `${lab(t.id)} is blocked: ${t.blockReason || 'no reason recorded'}`,
      ask: `Ask the user the exact question behind ${t.id} (one question, the options you see, your recommendation). When they answer: forge question answer ${t.id} --choice <key> (or --note), then continue.` };
  }
  const esc = w.order.filter(id => { const t = w.items[id]; return t.status === 'TODO' && (t.attempts || []).filter(a => a.outcome === 'failed').length >= 2; });
  if (esc.length) return { go: false, kind: 'escalation', reason: `${lab(esc[0])} failed twice — a third attempt needs an escalation decision`,
    ask: `Tell the user what failed twice and the escalation you propose (stronger model, split the item, change the approach); wait for their go.` };
  // a finished milestone whose gate is not approved yet is where the human comes in — check it before looking ahead
  for (const m of milestoneSeq(w)) {
    if ((((w.gates || {})[m]) || {}).approved) continue;
    if (milestoneComplete(w, m)) return { go: false, kind: 'gate', reason: `milestone ${L.milestone[m] ? L.milestone[m] + ' ' : ''}${m} is complete and waiting for your testing`,
      ask: `${Object.keys(gateCmds(cfg)).length ? (gateAt(cfg) === 'ship' ? `Do the security pass (the full run goes in the background by itself — forge milestone verify ${m} --background if forge status shows none; do not wait for it); then t` : `Run the gate verification first (forge milestone verify ${m}) and the security pass; then t`) : 'T'}ell the user the milestone is ready to test: how to run or see it, what to try, and what you need back (approve / change requests). Do not start the next milestone.` };
    break;
  }
  const actM = activeMilestone(w);
  if (!actM) return { go: false, kind: 'done', reason: 'every planned milestone is complete', ask: 'Tell the user all planned work is done and offer the next step (a bounded change or a new destination).' };
  if (milestoneComplete(w, actM)) {
    return { go: false, kind: 'gate', reason: `milestone ${L.milestone[actM] ? L.milestone[actM] + ' ' : ''}${actM} is complete and waiting for your testing`,
      ask: `Tell the user the milestone is ready to test: how to run or see it, what to try, and what you need back (approve / change requests). Do not start the next milestone.` };
  }
  if (run && run.since) {
    const did = doneCount(w) - (run.startDone || 0);
    if (ap.maxItems && did >= ap.maxItems) return { go: false, kind: 'limit', reason: `run limit reached: ${did} task(s) done this run (max ${ap.maxItems})`, ask: 'Report what this run finished and what is next; the user restarts autopilot when they are ready.' };
    if (ap.maxHours && Date.now() - Date.parse(run.since) >= ap.maxHours * 3600000) return { go: false, kind: 'limit', reason: `run limit reached: ${ap.maxHours}h since autopilot started`, ask: 'Report what this run finished and what is next; the user restarts autopilot when they are ready.' };
  }
  const nx = nextReady(w, cfg);
  if (qContinue) {
    if (!nx || (nx.milestone || null) !== actM) return questionStop();
    const asked = (run || {}).askedQuestions || [];
    const open = blocked.map(id => w.items[id]).find(t => !asked.includes(qKey(t))) || w.items[blocked[0]];
    return { go: true, next: nx, label: lab(nx.id), question: { id: open.id, key: qKey(open), label: lab(open.id), reason: open.blockReason || 'no reason recorded', asked: asked.includes(qKey(open)) } };
  }
  // a thin task (no criteria or file scope yet) whose dependencies are done is the next piece of
  // work, not a dead end: the orchestrator fleshes it out from the spec, then starts it.
  // v0.32: the active milestone comes first — also when a later milestone has a startable task (cisc, 26 Nov:
  // autopilot stopped at "the next task belongs to another milestone" while 6 tasks of the active one waited for scope)
  if (!nx || (nx.milestone || null) !== actM) {
    const thin = milestoneDisplayOrder(w, actM).map(id => w.items[id]).find(t => t && t.status === 'TODO' &&
      (t.deps || []).every(d => !w.items[d] || w.items[d].status === 'DONE') &&
      (!(t.criteria || []).length || !((t.scope || {}).allowed || []).length));
    if (thin) return { go: true, next: thin, label: lab(thin.id), prepare: true };
    const waiting = w.order.filter(id => w.items[id].status === 'IN_PROGRESS' && (nx ? w.items[id].milestone === actM : true));
    if (waiting.length) return { go: false, kind: 'waiting', reason: `the rest of ${actM} waits on ${waiting.join(', ')}`, ask: 'Report what is in flight.' };
  }
  if (!nx) return { go: false, kind: 'stuck', reason: `nothing in ${actM} is startable (unmet dependencies, or tasks without criteria / file scope)`,
    ask: 'Say which tasks are not startable and why, and what you need (criteria, scope, a dependency decision).' };
  if ((nx.milestone || null) !== actM) {
    // v0.32: say why the active milestone's own tasks cannot start, not only where the next one is
    const open = milestoneDisplayOrder(w, actM).map(id => w.items[id]).filter(t => t && ['TODO', 'BLOCKED'].includes(t.status));
    const why = {};
    for (const t of open) {
      const unmet = (t.deps || []).filter(d => w.items[d] && w.items[d].status !== 'DONE');
      const k = t.status === 'BLOCKED' ? 'blocked' : unmet.length ? `waiting on ${unmet.slice(0, 2).join(', ')}${unmet.length > 2 ? ' …' : ''}` : 'not ready (no criteria or file scope)';
      why[k] = (why[k] || 0) + 1;
    }
    const whyText = Object.entries(why).map(([k, n]) => `${n} ${k}`).join(', ');
    return { go: false, kind: 'boundary', reason: `${actM} has ${open.length} task(s) that cannot start yet${whyText ? ` (${whyText})` : ''}; the next task that can, ${lab(nx.id)}, is in milestone ${nx.milestone || '(none)'}`, ask: 'Report the milestone boundary and wait for the user.' };
  }
  return { go: true, next: nx, label: lab(nx.id) };
}

// ============================================================================
// v0.20.1: Graphify status — "use" means a built, current, ignored graph the agents are told about
// ----------------------------------------------------------------------------
// Field finding: two projects had options.graphify "use" and the CLI installed, but no graph was
// ever built, so every "query Graphify first" fell through to grep. The CLI's presence proves
// nothing; the graph file, its age, and the Claude Code integration are what make it used.
// ============================================================================
function graphifyStatus(cfg) {
  const choice = (((cfg || {}).options) || {}).graphify || 'unset';
  const gj = path.join(PROJECT, 'graphify-out', 'graph.json');
  let st = null; try { st = fs.statSync(gj); } catch (_) { }
  let lastCommitMs = null;
  try { const r = spawnSync('git', ['log', '-1', '--format=%ct'], { cwd: PROJECT, encoding: 'utf8', timeout: 5000 }); if (r.status === 0 && r.stdout.trim()) lastCommitMs = parseInt(r.stdout.trim(), 10) * 1000; } catch (_) { }
  let ignored = null;
  try { const r = spawnSync('git', ['check-ignore', '-q', 'graphify-out/graph.json'], { cwd: PROJECT, timeout: 5000 }); ignored = r.status === 0 ? true : r.status === 1 ? false : null; } catch (_) { }
  const read = f => { try { return fs.readFileSync(path.join(PROJECT, f), 'utf8'); } catch (_) { return ''; } };
  const claudeMd = /^##\s+graphify\b/m.test(read('CLAUDE.md'));
  const claudeHook = /graphify/.test(read('.claude/settings.json'));
  // --git-path hooks honours core.hooksPath (e.g. a tracked .githooks/), not only .git/hooks
  let gitHook = false; try { const hd = spawnSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: PROJECT, encoding: 'utf8', timeout: 5000 }).stdout.trim(); gitHook = !!hd && /graphify-hook-start/.test(fs.readFileSync(path.resolve(PROJECT, hd, 'post-commit'), 'utf8')); } catch (_) { }
  return { choice, built: !!st, builtMs: st ? st.mtimeMs : null, sizeKB: st ? Math.round(st.size / 1024) : null,
    stale: !!(st && lastCommitMs && lastCommitMs > st.mtimeMs + 60000), ignored, claudeMd, claudeHook, gitHook };
}
function graphifyProblems(g) {
  if (g.choice !== 'use') return [];
  const p = [];
  if (!g.built) p.push({ what: 'no graph built — agents fall back to grep', fix: 'graphify update .' });
  else if (g.stale) p.push({ what: 'graph is older than the last commit', fix: 'graphify update .   (and graphify hook install to keep it current)' });
  if (g.ignored === false) p.push({ what: 'graphify-out/ is not git-ignored — the rebuild after each commit leaves the tree dirty and collides with task commits', fix: "printf 'graphify-out/\\n' >> .gitignore" });
  if (!g.claudeMd || !g.claudeHook) p.push({ what: 'Claude Code is not told to use the graph (no CLAUDE.md section / PreToolUse hooks)', fix: 'graphify claude install' });
  if (!g.gitHook) p.push({ what: 'graph is not rebuilt after commits', fix: 'graphify hook install' });
  return p;
}

// ============================================================================
// v0.20.1: what every setting means and how to change it — one registry feeds the dashboard
// ============================================================================
const CONFIG_DOCS = [
  { key: 'options.hardening', def: 'on (new projects)', group: 'Hardening', what: 'v0.27: on: every release ends with a hardening milestone (forge release harden <R>) — read-only audits per track, findings you triage into fix tasks; release tag refuses without it.', change: 'forge config set options.hardening off', why: 'Reviews that depend on someone remembering them do not happen; the release gate makes them part of the work.', risk: 'low' },
  { key: 'options.hardeningTracks', def: 'derived', group: 'Hardening', what: 'v0.27: which audits run: cleanup, security, modern-web, seo, ui. Unset: cleanup and security always, modern-web and ui for a frontend, seo for a public site. Security always runs before the first tagged release.', change: 'forge config set options.hardeningTracks "cleanup,security,seo"', why: 'Only the audits that fit the project.', risk: 'low' },
  { key: 'options.hardeningFloor', def: 'medium (fast: high)', group: 'Hardening', what: 'v0.27: forge audit triage --accept floor accepts every undecided finding at or above this impact (critical|high|medium|low).', change: 'forge config set options.hardeningFloor high', why: 'Your attention goes to the findings that matter.', risk: 'low' },
  { key: 'options.hardeningCap', def: '25 (fast: 10)', group: 'Hardening', what: 'v0.27: at most this many fix tasks per hardening milestone; the rest is deferred or needs --over-cap --reason.', change: 'forge config set options.hardeningCap 15', why: 'Keeps the hardening milestone from becoming the next slow milestone.', risk: 'low' },
  { key: 'options.itemShape', def: 'warn', group: 'Delegation', what: 'refuse: task start refuses a task with more than 6 criteria unless --reason (oversized tasks rarely pass first time). warn: only warns.', change: 'forge config set options.itemShape refuse', why: 'Big tasks are where first-pass collapses; refusing them forces a side-by-side split before a worker burns an attempt.', risk: 'test first' },
  { key: 'options.workerExplore', def: 'off', group: 'Delegation', what: 'bounded: workers investigate inside their scope (plus a small read budget outside it) and decide HOW; the brief says WHAT. off: the brief pre-solves and forbids exploring.', change: 'forge config set options.workerExplore bounded', why: 'The CTO stops pre-solving: briefs get shorter and the worker, closest to the code, picks the approach.', risk: 'test first' },
  { key: 'options.workerReadBudget', def: '10', group: 'Delegation', what: 'With workerExplore=bounded: how many files outside its scope a worker may read (it lists them).', change: 'forge config set options.workerReadBudget 10', why: 'Raise it when bounded workers report they ran out of reads on legitimate cross-cutting work.', risk: 'low' },
  { key: 'options.contextPack', def: 'false', group: 'Delegation', what: 'true: a cheap explorer assembles each task\'s context (files, patterns, invariants, spec, decisions, rules) into forge/context/<id>.md instead of the CTO reading it.', change: 'forge config set options.contextPack true', why: 'Moves context gathering off the expensive session model to a cheap explorer; pairs with workerExplore.', risk: 'test first' },
  { key: 'options.briefLimit', def: 'off', group: 'Delegation', what: 'on: briefs warn above 12 KB and are refused above 20 KB — split the task or move detail into the context pack.', change: 'forge config set options.briefLimit on', why: 'Keeps briefs from growing into fix lists; a brief over the limit usually means the task should be split.', risk: 'low' },
  { key: 'options.retryFromReview', def: 'false', group: 'Delegation', what: 'true: a retry brief is the original brief plus only the latest review findings (task fail --from-review) — never stacked passes.', change: 'forge config set options.retryFromReview true', why: 'Retries stop accumulating stale instructions; the worker sees one clear set of findings.', risk: 'low' },
  { key: 'options.requireDispatch', def: 'false', group: 'Delegation', what: 'true: task done refuses without a recorded implementer/tester launch; trivial self-closes need --self --reason and are counted.', change: 'forge config set options.requireDispatch true', why: 'Keeps the CTO from quietly doing the work itself, and makes every worker run visible in the record.', risk: 'low' },
  { key: 'options.requireTester', def: 'false', group: 'Delegation', what: 'high-risk: auth/data/payments/migrations/security tasks get a tester in parallel; done refuses without one. warn: warns when most criteria are tests.', change: 'forge config set options.requireTester high-risk', why: 'Independent tests written from the criteria catch what the implementer\'s own tests miss on risky code.', risk: 'test first' },
  { key: 'options.architectPrepass', def: 'false', group: 'Delegation', what: 'high-risk: before the first worker on a high-risk task, the architect (Opus) writes a short design note the brief carries.', change: 'forge config set options.architectPrepass high-risk', why: 'Gets the strongest model\'s thinking on failure classes before the first attempt, not after two failures.', risk: 'test first' },
  { key: 'options.delegateSpecSync', def: 'false', group: 'Delegation', what: 'true: at close the CTO decides what changed in the spec; a Haiku worker makes the edit.', change: 'forge config set options.delegateSpecSync true', why: 'Spec edits are mechanical once decided; a cheap worker makes them while the CTO decides what changed.', risk: 'low' },
  { key: 'options.modelRouting', def: 'auto (existing) · fixed (new)', group: 'Models', what: 'fixed: every worker role runs on the model id in options.models — dispatch records refuse another, the PreToolUse hook denies an Agent call on another, briefs name it. auto: the agent files\' aliases and the contract\'s tiering decide (older behaviour). The orchestrator is always the session model.', change: 'forge config set options.modelRouting fixed', why: 'No silent old model versions; one place to change which model does what.', risk: 'low' },
  { key: 'options.models.<role>', def: 'implementer/tester/reviewer: claude-sonnet-5-5 · explorer: claude-haiku-4-5-20251001 · architect/security: claude-opus-5-5', group: 'Models', what: 'The model id for each worker role (implementer, tester, reviewer, explorer, architect, security). Used when options.modelRouting is fixed. Full ids, not aliases — an alias can resolve to an older version.', change: 'forge config set options.models.explorer claude-sonnet-5-5', why: 'Change a role\'s model in one place — at a milestone boundary, so the segment\'s numbers stay comparable.', risk: 'low' },
  { key: 'options.workerMaxMinutes', def: '90', group: 'Build loop', what: 'How long a dispatched worker counts as live. While a worker is live on an in-progress task, the Stop hook lets the turn end quietly and the dashboard shows the worker, not a stop.', change: 'forge config set options.workerMaxMinutes 120', why: 'Raise it for projects whose e2e lanes or long tasks regularly run past 90 minutes.', risk: 'low' },
  { key: 'options.autopilotMode', def: 'session', group: 'Build loop', what: 'session: one Claude session takes task after task (the Stop hook keeps it going). runner: forge autopilot run starts a fresh claude -p process per task — context resets every task, no compaction; the in-session Stop hook never nudges on.', change: 'forge config set options.autopilotMode runner', why: 'A session carried across many tasks re-sends an ever-larger window on every call (measured: 975k tokens on the last call of a 541-call session).', risk: 'test first' },
  { key: 'options.runnerArgs', def: '--permission-mode acceptEdits', group: 'Build loop', what: 'Extra arguments forge autopilot run passes to each claude -p process (permissions, model, allowed tools). Space-separated.', change: 'forge config set options.runnerArgs "--permission-mode acceptEdits --permission-prompts none"', why: 'An unattended process must not wait on a prompt: pre-approve what the build loop needs, deny the rest.', risk: 'low' },
  { key: 'phase', def: 'spec', group: 'Project', what: 'Where the project is: spec (shaping the product, no building) or build (the build loop runs).', change: 'forge config set phase build', why: 'Move to build once the spec has gated and the plan is cut.', risk: 'none' },
  { key: 'specDir', def: '—', group: 'Project', what: 'Folder holding the spec layers; the Specs page lists it and briefs cite it.', change: 'forge config set specDir spec', why: 'Point it at the folder holding the application spec, so briefs and the Specs page find it.', risk: 'none' },
  { key: 'verify.*', def: '—', group: 'Verification', what: 'Commands every task verification runs (test, lint, typecheck, security, build, e2e …). A task is DONE only when all pass on the current tree.', change: 'forge config set verify.test "npm test"', why: 'Without them nothing is machine-checked; set at least test and lint before building.', risk: 'none' },
  { key: 'gate.*', def: '—', group: 'Verification', what: 'The slow lanes (the whole e2e suite, the database suite). Not run on every task: at the milestone gate (forge milestone verify), on forge task verify --full, after a high-risk task, and every options.fullVerifyEvery-th task. The baseline covers them too.', change: 'forge config set gate.e2e "npm run test:e2e"   ·   forge config unset verify.e2e', why: 'A suite that takes minutes ran on every task — most of a session\'s wall-clock — and failed on specs that were not the task\'s own. Keep verify.* fast; let CI run the suite on every push.', risk: 'low' },
  { key: 'options.fullVerifyEvery', def: '0 (gate only; v0.22–v0.30 projects: 3)', group: 'Verification', what: 'Run the gate lanes inside task verify every Nth task closed in the milestone (plus after any high-risk task).', change: 'forge config set options.fullVerifyEvery 3', why: 'Catch a cross-task regression before the gate without paying the suite on every task. Lower it for tightly coupled milestones.', risk: 'low' },
  { key: 'options.fullVerifyHighRisk', def: 'true', group: 'Verification', what: 'A task tagged auth/data/payments/migrations/security runs the gate lanes in its verify.', change: 'forge config set options.fullVerifyHighRisk false', why: 'Turn off only when the gate lanes are irrelevant to the risky domains.', risk: 'low' },
  { key: 'options.slowLaneSec', def: '120', group: 'Verification', what: 'A verify.* lane averaging more than this many seconds over its last runs is reported (preflight, doctor, forge upgrade step verify-tiers) as belonging in gate.*.', change: 'forge config set options.slowLaneSec 60', why: 'Tighten when tasks are small and even a one-minute suite per task is too much; loosen for a slow but essential unit suite.', risk: 'none' },
  { key: 'options.redFirstTimeoutSec', def: '120', group: 'Verification', what: 'Cap for each criterion check run at task start (the red-first proof). A check cut by the cap is recorded as not run, never as green.', change: 'forge config set options.redFirstTimeoutSec 60', why: 'A criterion that is a whole test lane took minutes before any work started.', risk: 'low' },
  { key: 'options.redFirst', def: 'smart', group: 'Verification', what: 'v0.23: which criterion checks run at task start. smart skips regression guards ("… stay green") and specs the worker has not written yet; all runs every one.', change: 'forge config set options.redFirst all', why: 'Guards are expected green and a missing spec cannot run — they cost minutes per start and raised false "already passes" warnings.', risk: 'low' },
  { key: 'options.gateRetry', def: 'on', group: 'Verification', what: 'v0.23: after a failed full verify, the next verifies re-run only the gate lanes that failed until they pass (Playwright: the spec files that failed in the full run; gateRetry.<lane> sets the command); the pass counts as the full. task verify --full or --all-lanes runs everything.', change: 'forge config set gateRetry.e2e off   ·   forge config set options.gateRetry false', why: 'One task ran three 13-minute full verifies in a row; 5 of 11 fulls in a day failed and were re-run whole.', risk: 'medium' },
  { key: 'options.gateCovers', def: 'on', group: 'Verification', what: 'v0.23: a criterion that is a bare `playwright test <files>` is covered by an e2e gate lane that ran and passed in the same verify — not run twice.', change: 'forge config set options.gateCovers false', why: 'Regression-guard criteria re-ran parts of the suite the full lane had just run.', risk: 'low' },
  { key: 'options.gateAt', def: 'ship (new projects) · approve', group: 'Verification', what: 'v0.31: where the milestone\'s one full run (every verify.* and gate.* lane) is required. ship: it runs in the background while the owner reviews — started by itself when the last task closes and again after approve if the code changed — and milestone ship refuses until it is green on the code being shipped. approve: the pre-v0.31 rule, approve refuses without it.', change: 'forge config set options.gateAt ship', why: 'The full run before the demo kept the owner waiting; run during the review, it costs no waiting.', risk: 'low' },
  { key: 'options.gateAuto', def: 'on', group: 'Verification', what: 'v0.31 (gateAt ship): start the full run in the background at hand-over and after approve when the code has none. off: run it yourself — forge milestone verify <M> --background.', change: 'forge config set options.gateAuto off', why: 'Nobody has to remember to start it, and nobody waits for it.', risk: 'none' },
  { key: 'options.parallelChecks', def: 'on (new projects) · off', group: 'Verification', what: 'v0.31: the quick lanes (verify.*) run at once instead of one after another. Criteria and gate lanes stay one at a time (they share the database and the app server).', change: 'forge config set options.parallelChecks on', why: 'A verify waited for the sum of the quick lanes; at once it waits for the slowest.', risk: 'low' },
  { key: 'options.flakyRerun', def: 'on (new projects) · off', group: 'Verification', what: 'v0.31: a criterion check or a gate lane in a task verify that fails is re-run once (Playwright: only the failed spec files); a pass is recorded as flaky on the result. The milestone\'s full run does not re-run on its own — a red run re-runs only what failed next time.', change: 'forge config set options.flakyRerun off', why: 'A spec that fails only under load sent a task back for nothing; the record keeps the flake visible for the hardening milestone.', risk: 'medium' },
  { key: 'options.reuseResults', def: 'on', group: 'Verification', what: 'v0.30: a check that passed on exactly the same code (by content) in the last options.reuseHours (12) is not run again — a repeated verify, the milestone gate right after the last full verify. Only runs that left the code as they found it count. --fresh on a verify runs everything.', change: 'forge config set options.reuseResults off', why: 'The gate re-ran the whole suite minutes after the last task\'s full verify, on the same code.', risk: 'none' },
  { key: 'options.affectedTests', def: 'on (new projects) · off', group: 'Verification', what: 'v0.30: off a full verify, a Vitest or Jest fast lane runs only the tests the change affects (vitest related / jest --findRelatedTests). Needs gate lanes and options.fullVerifyEvery: the whole lane runs at every full verify and at the gate. Whole lane when the change touches package, lock, config, setup, env or non-code files. affected.<lane> sets the command ({files}) or off.', change: 'forge config set options.affectedTests on   ·   forge config set affected.unit "npx vitest related --run {files}"', why: 'Every verify ran the whole fast suite, review re-verifies included, for a change to a few files.', risk: 'low' },
  { key: 'options.push', def: 'auto', group: 'Git flow', what: 'v0.30: when a task commit is pushed. auto: per task only when no workflow runs on pushes to the milestone branch (or options.fullTier is ci); otherwise milestone ship pushes once. task / milestone force either. forge ci runs shows what a milestone costs in CI runs.', change: 'forge config set options.push milestone', why: 'A workflow on milestone/** ran CI once per task push and burned the Actions minutes.', risk: 'low' },
  { key: 'options.fullTier', def: 'local', group: 'Verification', what: 'v0.23: ci makes the milestone branch\'s latest CI run the periodic full tier: a red run fails the verify, a green one counts as the full, a pending one is checked again next time. --full and high-risk tasks still run locally.', change: 'forge config set options.fullTier ci', why: 'CI already runs the whole suite on every push; the local periodic run repeats it.', risk: 'medium' },
  { key: 'options.planCheck', def: 'refuse', group: 'Planning', what: 'v0.23: one surface per task (options.maxSurfaces, 1) and at most options.maxCriteria (6) criteria — checked at a milestone\'s first start for every TODO task, and at each later start for that task; criterion-add past the limit is refused. forge milestone check <m> [--brief].', change: 'forge config set options.planCheck warn', why: 'Milestones cut one task per group of pages grew 19 → 36 and 24 → 78 tasks while running, mostly late splits.', risk: 'medium' },
  { key: 'options.autopilotQuestions', def: 'continue', group: 'Running unattended', what: 'v0.23: a question blocks its task, not the run — autopilot asks it once and carries on with independent tasks; it stops only when nothing independent is ready. stop restores the pre-v0.23 stop at the first question.', change: 'forge config set options.autopilotQuestions stop', why: '1.1 h of a 7.8 h day was the run waiting on the owner while independent tasks were ready.', risk: 'medium' },
  { key: 'options.gateTimeoutSec', def: '1800', group: 'Verification', what: 'v0.23.4: time limit for each gate lane (whole e2e, db). A lane killed by it is reported as timed out — not as a code failure — and a lane past 75% of it is flagged.', change: 'forge config set options.gateTimeoutSec 2400', why: 'The e2e suite outgrew the fixed 600 s command limit; every full verify failed and its retry hit the same wall.', risk: 'low' },
  { key: 'options.forcedFull', def: 'reason', group: 'Verification', what: 'v0.23.3: task verify --full needs --reason when no full is due (the tier runs by itself every Nth task, after high-risk tasks and when the milestone is red). free: --full always allowed.', change: 'forge config set options.forcedFull free', why: '7 of 10 verifies in one morning were forced full by habit, ~8 min each.', risk: 'medium' },
  { key: 'options.briefCheck', def: 'on', group: 'Delegation', what: 'v0.23.3: an implementer launch needs forge/briefs/<id>.md; a brief that tells the worker to run serial Playwright, a whole gate lane or its own criterion specs is refused (--brief-reason to override); other tasks\' specs are warned.', change: 'forge config set options.briefCheck off', why: 'Workers spent half their time in Playwright running checks verify runs anyway.', risk: 'medium' },
  { key: 'options.handsOff', def: 'refuse', group: 'Delegation', what: 'v0.23: the orchestrator (main thread) may not edit project source, sed -i source or run Playwright; armed once Forge has seen a worker\'s agent_id. forge/, the spec, docs/ and *.md stay open.', change: 'forge config set options.handsOff warn', why: 'The orchestrator ran 28 min of Playwright itself and fixed code by sed outside any dispatch.', risk: 'medium' },
  { key: 'options.verifyVerbose', def: 'false', group: 'Verification', what: 'Print every check\'s full output on verify (default: one line per passing check; the full tail is always kept in state).', change: 'forge config set options.verifyVerbose true', why: 'When you are debugging a check and want its full output on screen.', risk: 'none' },
  { key: 'options.security', def: 'on', group: 'Verification', what: 'Security gate before a milestone is approved and a preflight warning when no verify.security scanner is set. "off" disables both.', change: 'forge config set options.security off', why: 'Leave on; turn off only for throwaway prototypes.', risk: 'none' },
  { key: 'options.gates', def: 'per-milestone', group: 'Gates', what: 'per-milestone: each milestone waits for your approval before the next starts. end-only: one review at the end.', change: 'forge config set options.gates end-only', why: 'end-only for short or low-stakes projects where a review per milestone is overhead.', risk: 'low' },
  { key: 'options.protect', def: '—', group: 'Gates', what: 'Comma-separated paths no task may edit (generated code, migrations …). Edits there are blocked by the hook.', change: 'forge config set options.protect "src/generated/,supabase/migrations/"', why: 'Paths a worker must never touch: generated code, applied migrations, vendored files.', risk: 'none' },
  { key: 'options.scopeExempt', def: 'forge/,spec/,docs/', group: 'Gates', what: 'Folders exempt from a task\'s file-scope guard (orchestrator housekeeping). *.md is always exempt.', change: 'forge config set options.scopeExempt "forge/,spec/,docs/"', why: 'Add folders the orchestrator edits as housekeeping, outside any task\'s scope.', risk: 'low' },
  { key: 'options.concurrency', def: '4 (new) · 1 (unset)', group: 'Build loop', what: 'Most tasks in progress at once. Parallel tasks must have disjoint file scopes; start refuses an overlap.', change: 'forge config set options.concurrency 4', why: 'More than one worker at a time when tasks have disjoint scopes; verifies still run one at a time.', risk: 'test first' },
  { key: 'options.autopilot', def: 'off', group: 'Build loop', what: 'on: keep taking the next task of the milestone; stop only for you (milestone ready to test, a question, an escalation, nothing startable, a run limit).', change: 'forge autopilot on   ·   forge autopilot off', why: 'Leave a milestone running unattended; it still stops for you at every human decision.', risk: 'low' },
  { key: 'options.autopilotMaxItems', def: '0 (no limit)', group: 'Build loop', what: 'Autopilot stops after this many tasks in one run.', change: 'forge autopilot on --max-items 8', why: 'Cap an unattended run so you review in batches.', risk: 'none' },
  { key: 'options.autopilotMaxHours', def: '0 (no limit)', group: 'Build loop', what: 'Autopilot stops after this many hours in one run.', change: 'forge autopilot on --hours 6', why: 'Cap an unattended run by time.', risk: 'none' },
  { key: 'options.graphify', def: 'unset', group: 'Build loop', what: 'use: agents orient with the code graph (graphify-out/) instead of grep — needs a built graph and the Claude Code integration (see the Graphify card). skip: proceed without.', change: 'forge config set options.graphify use', why: 'Agents answer structural questions from the graph instead of reading files — fewer tokens per task.', risk: 'low' },
  { key: 'options.web', def: 'false', group: 'Build loop', what: 'The project has a web UI: preflight checks Playwright so E2E criteria can be machine-verified.', change: 'forge config set options.web true', why: 'The application has a browser UI and criteria that need E2E checks.', risk: 'none' },
  { key: 'options.integration', def: 'per-milestone', group: 'Git flow', what: 'per-milestone: one branch per milestone, one commit per task (task done), one PR per milestone (milestone ship). manual: Forge runs no git (needs a recorded reason).', change: 'forge config set options.integration manual --reason "…"', why: 'Keep per-milestone; manual only when another tool owns git.', risk: 'low' },
  { key: 'options.baseBranch', def: '—', group: 'Git flow', what: 'Integration branch milestone branches start from and merge into (staging, develop). Production branches are refused.', change: 'forge config set options.baseBranch staging', why: 'Set it to the branch milestones should merge into.', risk: 'none' },
  { key: 'options.branchPattern', def: 'milestone/<id>', group: 'Git flow', what: 'Name of each milestone branch.', change: 'forge config set options.branchPattern "milestone/<id>"', why: 'Match your team\'s branch naming.', risk: 'none' },
  { key: 'options.mergeMethod', def: 'merge', group: 'Git flow', what: 'How a milestone PR is merged (merge, squash, rebase).', change: 'forge config set options.mergeMethod squash', why: 'Match how your repository merges PRs.', risk: 'none' },
  { key: 'options.environments', def: '—', group: 'Git flow', what: 'v0.34: the branches a milestone travels through, in order, as label=branch pairs. The dashboard shows which milestones are on each. The label is what you call the place; the branch is its real name (a bare name is both). Forge reads your local view of each branch and never fetches.', change: 'forge config set options.environments "staging=staging, demo=demo-663d25ba, production=main"', why: 'Set it when the project is promoted through more than one branch.', risk: 'none' },
  { key: 'options.remote', def: 'origin', group: 'Git flow', what: 'Git remote that task commits are pushed to.', change: 'forge config set options.remote origin', why: 'When pushes go somewhere other than origin.', risk: 'none' },
  { key: 'options.gateSteps', def: '—', group: 'Git flow', what: 'Manual steps shown at milestone ship and confirmed with --steps-done ("step one || step two").', change: 'forge config set options.gateSteps "db push || deploy staging"', why: 'Manual release steps you want confirmed at every ship.', risk: 'none' },
  { key: 'options.versionStart', def: '0', group: 'Versions', what: 'Number of the first release: V0 = MVP; an existing product may start at 2.', change: 'forge config set options.versionStart 0', why: 'An existing product that already shipped versions.', risk: 'none' },
  { key: 'options.usageAuto', def: 'true', group: 'Telemetry', what: 'Refresh the token snapshot from session logs on every state change. false: only when you run forge usage.', change: 'forge config set options.usageAuto false', why: 'Turn off if refreshing usage on every command is slow on a large log.', risk: 'none' },
  { key: 'providers.*', def: '—', group: 'Telemetry', what: 'API workers (forge worker run): model, url (default OpenRouter), keyEnv, maxTurns.', change: 'forge config set providers.model "<id>"', why: 'Run some workers on an API model outside the session.', risk: 'test first' },
];
const COMMAND_DOCS = [
  { group: 'Start and status', items: [
    ['forge init', 'Create forge/ state in a project (idempotent).'],
    ['forge release harden <R> [--tracks a,b]', 'v0.27: add the release\'s hardening milestone — one read-only audit per track (cleanup, security, modern-web, seo, ui).'],
    ['forge audit list <R> [--json] | triage <R> --accept <keys>|floor --defer … --dismiss … --reason …', 'v0.27: the audit findings; your decision on each (accepted ones become fix tasks).'],
    ['forge ci runs [--json]', 'v0.30: which workflows run on task pushes, at ship and after the merge — what a milestone costs in CI runs.'],
    ['forge ci checks [--write [--release-branch main]]', 'v0.26: which machine checks CI runs (secrets, dependency audit, findings); write the missing ones as their own workflow.'],
    ['forge status [--json]', 'Phase, counts, what is in progress or blocked, what needs you (--json: one machine-readable snapshot, v0.25).'],
    ['forge dashboard', 'Regenerate this page (it also refreshes on every change).'],
    ['forge preflight [--full]', 'Check git, verify commands, Graphify, Playwright before building.'],
    ['forge doctor', 'Self-check of the install and the project state.'] ] },
  { group: 'Tasks', items: [
    ['forge task next', 'The next task in plan order.'],
    ['forge task start [<id>]', 'Start the next task (or a named one); refuses unmet criteria, scope, deps, concurrency.'],
    ['forge task add --id … --title … --milestone …', 'Add a task (criteria and scope can come later).'],
    ['forge task update <id> --criterion-add "d::cmd" --allowed …', 'Flesh out a task: criteria, scope, deps.'],
    ['forge task verify <id>', 'Run the project and criterion checks; records evidence.'],
    ['forge task done <id>', 'Close a verified task (commits it under the git flow).'],
    ['forge task block <id> --question "…" --option a="…" --option b="…" [--recommend a]', 'v0.25: park a task on a question for you, with its options and the recommendation.'],
    ['forge question list [--json] | answer <id> --choice <key> [--note "…"]', 'v0.25: the open questions; record your answer (the task resumes).'],
    ['forge note add "…" [--for <id>|next] | list | drop <n>', 'v0.25: a note from you for the next task\'s brief (read at the task boundary).'],
    ['forge task unblock <id> [--note "answer"]', 'Resume a blocked task; one blocked mid-work keeps its attempt and verification.'],
    ['forge task fail <id> --note …', 'Record a failed attempt with its diagnosis.'],
    ['forge task move <id> --before|--after <id>', 'Reorder unstarted tasks (dependency-checked).'],
    ['forge brief <id> --save', 'Write the worker brief for a task.'],
    ['forge brief <id> --context', 'Print the explorer prompt that assembles the task\'s context pack (contextPack).'],
    ['forge context save <id> [--section design-note]', 'Record a context pack or design note (explorer / architect, from stdin).'],
    ['forge task add|update <id> --domain api,auth', 'Tag domains: the brief carries their rules; auth/data/payments/migrations/security are high-risk.'],
    ['forge task verify <id> --full', 'v0.22.1: the gate lanes too (gate.*), on demand.'],
    ['forge task verify <id> --fresh', 'v0.30: run every check, even those the same code already passed.'],
    ['forge milestone verify <M>', 'v0.22.1: every lane over the finished milestone, recorded on the gate; approve needs it when gate.* is set (v0.31, options.gateAt ship: ship needs it). After a red run, only what failed re-runs (--all-lanes: everything).'],
    ['forge milestone verify <M> --background', 'v0.31: start the full run detached and return; forge status shows it, ship waits for it.'],
    ['forge config unset <path>', 'v0.22.1: remove a config key (e.g. move verify.e2e to gate.e2e).'],
    ['forge config set options.<key> <value> --global', 'v0.22.2: a per-machine default every future forge init starts with (~/.config/forge/defaults.json; get/unset --global too).'],
    ['forge task fail <id> --from-review <file>', 'Fail with the reviewer\'s findings (kind review); the retry brief carries only the latest.'],
    ['forge task dispatch <id> --kind message --findings --note "…"', 'v0.22: review findings sent to a running worker — the attempt no longer counts as first-pass.'],
    ['forge task add … --origin split|review|discovery|human --parent <id>', 'v0.22: where a task came from; a review fix or a split names its parent and sits right after it.'],
    ['forge task done <id> --self --reason …', 'Close a trivial task without a worker (requireDispatch), counted in stats.'],
    ['forge task verify <id> [--no-wait]', 'Verifies run one at a time; a second waits (or refuses with --no-wait).'] ] },
  { group: 'Milestones and releases', items: [
    ['forge milestone list', 'Milestones in order with labels and gates.'],
    ['forge milestone add <id> --name … --release <R>', 'Add a milestone named after the feature it enables.'],
    ['forge milestone move <id> --before|--after <M> --reason …', 'Reorder (refuses breaking dependencies or started work).'],
    ['forge milestone approve <id>', 'Your approval at the gate.'],
    ['forge milestone ship <id>', 'Open the milestone PR (git flow).'],
    ['forge env [--json] | env refresh', 'v0.34: which milestones are on each branch named in options.environments, read from the local repository. refresh fetches those branches first: the one time Forge goes to the network for this, and only when you run it.'],
    ['forge milestone security <id> --brief', 'Print the security-pass prompt for a fresh reviewer.'],
    ['forge release list | add | move | tag', 'Releases (V0 = MVP, V1 …) above milestones.'] ] },
  { group: 'Architecture and screens', items: [
    ['forge arch scan [--write]', 'Draft the architecture from the repo (zero tokens).'],
    ['forge arch list | add | update | link | confirm', 'Runtime parts and who talks to whom.'],
    ['forge screen list | add | assign <app> --match …', 'Screens and mocks, per app.'] ] },
  { group: 'Running unattended', items: [
    ['forge autopilot on [--max-items N] [--hours H]', 'Keep building; stop only for you.'],
    ['forge autopilot run [--max-items N] [--dry-run]', 'v0.22: one fresh claude -p process per task (options.autopilotMode runner) — context resets every task; stops where autopilot stops.'],
    ['forge autopilot status | off', 'See the run; turn it off.'] ] },
  { group: 'Keeping the plan current', items: [
    ['forge upgrade', 'Which standards of the installed Forge this plan meets.'],
    ['forge upgrade apply', 'Automatic steps, with a backup.'],
    ['forge upgrade dry-run|run <script>', 'Reviewed change scripts for judgement steps.'],
    ['forge upgrade revert', 'Restore the last upgrade\'s backup.'] ] },
  { group: 'Journal and settings', items: [
    ['forge decision add "title" --decision … --why …', 'Record a product or process decision.'],
    ['forge discovery add "title" --evidence … --impact …', 'Record something the plan did not know.'],
    ['forge config get [path] | set <path> <value>', 'Read or change a setting (see the Configuration page).'] ] },
  { group: 'Measuring', items: [
    ['forge stats', 'Outcomes: first-pass, clean-run, per-milestone health.'],
    ['forge usage [--baseline --label …]', 'Observed tokens and calls; baseline to measure a change.'],
    ['forge trace [--refusals]', 'Flight recorder of every command and hook decision.'],
    ['forge clock [--since <iso>] [--samples]', 'v0.23: where the wall-clock went — model, tools, waiting on workers, tests or you.'] ] },
];

// ============================================================================
// v0.21: team-delegation switches (docs/IMPL-team-delegation.md). Every behaviour change
// sits behind one options.* switch: ON for projects created by this version (forge init
// writes them), OFF — today's behaviour — when the key is absent, so existing projects
// change nothing until the user turns a switch on (one per measured segment).
// ============================================================================
const SWITCH_ON = { itemShape: 'refuse', workerExplore: 'bounded', contextPack: true, briefLimit: 'on', retryFromReview: true,
  requireDispatch: true, requireTester: 'high-risk', architectPrepass: 'high-risk', delegateSpecSync: true };
const SWITCH_OFF = { itemShape: 'warn', workerExplore: 'off', contextPack: false, briefLimit: 'off', retryFromReview: false,
  requireDispatch: false, requireTester: false, architectPrepass: false, delegateSpecSync: false };
function sw(cfg, k) {
  const v = (((cfg || {}).options) || {})[k];
  if (v === undefined || v === null || v === '') return SWITCH_OFF[k];
  if (v === 'false' || v === false) return false;
  if (v === 'true' || v === true) return true;
  return v;
}
// ============================================================================
// v0.22: where a task came from, which model each role runs on, whether a worker
// is live, and what "first pass" means — shared by the CLI, the hooks and the dashboard
// ============================================================================
// Origin: plan (cut at planning), split (a planned item carved thinner — not new scope),
// review (a reviewer's non-blocking finding), discovery (a fact found while building),
// human (the product owner asked). The dashboard shows planned vs discovered from this.
const ORIGINS = ['plan', 'split', 'review', 'discovery', 'human', 'audit']; // v0.27: audit = the release's hardening milestone
const DISCOVERED_ORIGINS = ['review', 'discovery', 'human', 'audit'];
function originOf(item) { return (item && item.origin) || 'plan'; }
// Model roles: one entry per worker role; the orchestrator is the session model and has no entry.
const MODEL_ROLES = ['implementer', 'tester', 'reviewer', 'explorer', 'architect', 'security', 'planner']; // v0.23: planner
const MODEL_DEFAULTS = { implementer: 'claude-sonnet-5-5', tester: 'claude-sonnet-5-5', reviewer: 'claude-sonnet-5-5',
  explorer: 'claude-haiku-4-5-20251001', architect: 'claude-opus-5-5', security: 'claude-opus-5-5', planner: 'claude-sonnet-5-5' };
function modelRouting(cfg) { const v = (((cfg || {}).options) || {}).modelRouting; return v === 'fixed' ? 'fixed' : 'auto'; }
// ============================================================================
// v0.24: layered configuration. forge/config.json keeps only what was chosen for THIS project;
// every other option is read, at run time, from layers (the higher one wins):
//   1. Forge's built-in defaults, as of the Forge version the project follows (defaults.version)
//   2. the profile (fast | thorough) — the real speed-vs-validation trade-offs, nothing else
//   3. this machine's defaults (~/.config/forge/defaults.json, forge config set ... --global)
//   4. the project's own values (forge config set)
// A project created before v0.24 has no `defaults` record and reads exactly as before until it adopts
// the layers by command (forge config adopt — an unset option there means the old behaviour). A newer
// Forge's defaults and a profile change take effect at a milestone's first task start — one milestone
// runs under one configuration, so its numbers compare with the next one's.
// ============================================================================
// Each change to a built-in default is one entry: the version it ships in, the values, and why.
const DEFAULT_CHANGES = [
  { since: '0.24.0', options: (() => { const o = initOptions(); delete o.graphify; delete o.web;
      return Object.assign(o, { fullVerifyHighRisk: true, redFirst: 'smart' }); })(), // the last two: the code's own fallbacks, made visible
    why: 'the options forge init wrote into every new project from v0.20 to v0.23 (delegation switches v0.21, model map v0.22, verification tiers v0.22.2)' },
  { since: '0.27.0', options: { hardening: 'on', hardeningFloor: 'medium', hardeningCap: 25 },
    why: 'every release ends with a hardening milestone: audits per track, findings the owner triages into fix tasks' },
  { since: '0.30.0', options: { affectedTests: 'on' },
    why: 'a task verify runs the fast tests its change affects; the whole lane runs at every full verify and at the gate' },
  { since: '0.31.0', options: { fullVerifyEvery: 0, fullVerifyHighRisk: false, gateAt: 'ship', gateAuto: 'on', parallelChecks: 'on', flakyRerun: 'on' },
    why: 'the testing budget: a task closes on its own checks, the full suite runs once per milestone in the background while the owner reviews and ship needs it green, a red run re-runs only what failed, the quick lanes run at once, a check that passes on one re-run is recorded as flaky' },
];
// What the code does when an option is not set at all (a project created before v0.24) — so adopting
// reports only real behaviour changes. Keys not listed here have no known fallback (reported as a change).
function codeDefault(k, raw) {
  if (k in SWITCH_OFF) return SWITCH_OFF[k];
  if (k.startsWith('models.')) { const r = k.slice(7), map = ((raw || {}).options || {}).models || {};
    return r === 'planner' && map.implementer ? map.implementer : MODEL_DEFAULTS[r]; }
  return { concurrency: 1, fullVerifyEvery: 0, fullVerifyHighRisk: true, redFirst: 'smart', redFirstTimeoutSec: 120, slowLaneSec: 120,
    gateTimeoutSec: 1800, modelRouting: 'auto', autopilotMode: 'session', hardening: 'off', hardeningFloor: 'medium', hardeningCap: 25,
    affectedTests: 'off', reuseResults: 'on', reuseHours: 12, push: 'auto', gateAt: 'approve', gateAuto: 'on', parallelChecks: 'off', flakyRerun: 'off' }[k];
}
const PROFILES = {
  fast: { what: 'speed and tokens first: the full suite every 10th task, no extra tester or design note on high-risk work, Sonnet reviews, red-first only where it proves something',
    options: { fullVerifyEvery: 10, fullVerifyHighRisk: false, requireTester: false, architectPrepass: false, redFirst: 'smart', models: { reviewer: MODEL_DEFAULTS.reviewer }, hardeningFloor: 'high', hardeningCap: 10 } },
  thorough: { what: 'validation first: the full suite every 3rd task and after every high-risk task, an independent tester and an architect design note on high-risk work, Opus reviews, every red-first check',
    options: { fullVerifyEvery: 3, fullVerifyHighRisk: true, requireTester: 'high-risk', architectPrepass: 'high-risk', redFirst: 'all', models: { reviewer: MODEL_DEFAULTS.architect }, hardeningFloor: 'medium', hardeningCap: 25 } },
};
function cmpVer(a, b) {
  const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0), pb = String(b || '0').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  return 0;
}
function mergeOptions(into, from) {
  for (const [k, v] of Object.entries(from || {})) {
    if (k === 'models' && v && typeof v === 'object' && !Array.isArray(v)) into.models = Object.assign({}, into.models || {}, v);
    else into[k] = v;
  }
  return into;
}
function builtinDefaults(version) {
  const o = {};
  for (const c of DEFAULT_CHANGES) if (cmpVer(c.since, version) <= 0) mergeOptions(o, JSON.parse(JSON.stringify(c.options)));
  return o;
}
function loadProjectConfig() { return readJson(CONFIG_FILE, null); }
// The layers of an adopted project, lowest first; null for a project that has not adopted them.
function configLayers(raw, over) {
  if (!raw || !raw.defaults) return null;
  const d = Object.assign({}, raw.defaults, over || {});
  if (!/^\d+\.\d+\.\d+$/.test(String(d.version || ''))) d.version = VERSION; // a damaged record never turns the defaults off
  const ud = loadUserDefaults();
  const prof = d.profile && PROFILES[d.profile];
  return [
    { layer: 'forge', label: `Forge ${d.version} default`, options: builtinDefaults(d.version) },
    { layer: 'profile', label: `profile ${d.profile}`, options: prof ? JSON.parse(JSON.stringify(prof.options)) : {} },
    { layer: 'machine', label: 'machine default', options: (ud && ud.options) || {} },
    { layer: 'project', label: 'this project', options: raw.options || {} },
  ];
}
function effectiveOptions(layers) { const o = {}; for (const l of layers) mergeOptions(o, JSON.parse(JSON.stringify(l.options || {}))); return o; }
// Flatten options into dotted keys (models.<role> are separate keys).
function flatOptions(o) {
  const f = {};
  for (const [k, v] of Object.entries(o || {})) {
    if (k === 'models' && v && typeof v === 'object' && !Array.isArray(v)) for (const [r, m] of Object.entries(v)) f[`models.${r}`] = m;
    else f[k] = v;
  }
  return f;
}
const sameVal = (a, b) => String(a) === String(b);
// Where each effective option comes from: { key: { value, layer, label, recommended, recommendedFrom } }.
// recommended = what Forge's defaults + the profile give (machine and project values are your own choices).
function optionSources(raw, over) {
  const L = configLayers(raw, over); if (!L) return null;
  const rec = flatOptions(effectiveOptions(L.slice(0, 2)));
  const res = {};
  for (const l of L) for (const [k, v] of Object.entries(flatOptions(l.options))) res[k] = { value: v, layer: l.layer, label: l.label };
  for (const [k, s] of Object.entries(res)) if (k in rec) { s.recommended = rec[k]; s.differs = !sameVal(rec[k], s.value) && (s.layer === 'project' || s.layer === 'machine'); }
  return res;
}
// The milestone boundary (a milestone's first task start): a layered project follows the installed Forge's
// defaults and the milestone's profile from here on. Writes forge/config.json, records the snapshot on
// the milestone and returns the option changes it caused, as lines.
// A project created before v0.24 is left as it is until it adopts the layers by command (forge config adopt):
// in such a project an unset option means the old behaviour, and adopting turns those on.
// Returns { lines, previous } — previous is the file as it was, so a start refused after this point can put it back.
function applyBoundary(w, m) {
  const raw = loadProjectConfig(); if (!raw || !raw.defaults) return { lines: [], previous: null };
  const previous = JSON.parse(JSON.stringify(raw));
  const before = flatOptions((loadConfig() || {}).options);
  const lines = [];
  const ms = (m && (w.milestones || {})[m]) || {};
  const prof = ms.profile !== undefined && ms.profile !== null ? (ms.profile === 'none' ? null : ms.profile) : (raw.profile || null);
  const was = raw.defaults;
  raw.defaults = { version: VERSION, profile: prof, milestone: m, ts: ts() };
  writeJson(CONFIG_FILE, raw);
  const after = flatOptions((loadConfig() || {}).options);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const src = optionSources(raw) || {};
  for (const k of [...keys].sort()) if (!sameVal(before[k], after[k]))
    lines.push(`options.${k}: ${before[k] === undefined ? '(code default)' : before[k]} → ${after[k] === undefined ? '(code default)' : after[k]} (${(src[k] || {}).label || 'removed'})`);
  if (was && cmpVer(was.version, VERSION) !== 0) lines.unshift(`Forge defaults: v${was.version} → v${VERSION}`);
  if ((was ? was.profile || null : null) !== prof) lines.unshift(`profile: ${was && was.profile ? was.profile : 'none'} → ${prof || 'none'}`);
  if (m && w.milestones[m]) w.milestones[m].config = { profile: prof, defaultsVersion: VERSION, ts: ts() };
  return { lines, previous };
}
// One-time move of a pre-v0.24 project onto the layers: values equal to what Forge's defaults give are
// dropped (the project follows the default from now on); every other value stays as the project's own,
// marked "set before v0.24". Mutates raw (caller writes). Returns what it did, as lines.
function adoptLayers(raw) {
  const out1 = [];
  raw.defaults = { version: VERSION, profile: raw.profile || null, ts: ts() };
  const L = configLayers(raw);
  // only Forge's defaults and the profile: a value equal to a MACHINE default is still the project's own —
  // init copied machine defaults into projects until v0.24, and another machine reads this file without them
  const lower = flatOptions(effectiveOptions(L.slice(0, 2)));
  const own = raw.options || {};
  const dropped = [], kept = [];
  for (const [k, v] of Object.entries(flatOptions(own))) {
    if (!(k in lower)) continue; // project facts (graphify, integration, baseBranch …) have no default: they stay
    if (sameVal(lower[k], v)) {
      if (k.startsWith('models.')) { const r = k.slice(7); delete own.models[r]; if (!Object.keys(own.models).length) delete own.models; }
      else delete own[k];
      dropped.push(k);
    } else kept.push(k);
  }
  raw.provenance = raw.provenance || {};
  for (const k of kept) if (!raw.provenance[`options.${k}`]) raw.provenance[`options.${k}`] = { origin: 'set before v0.24', ts: ts() };
  if (dropped.length) out1.push(`${dropped.length} value(s) equal to the default now follow it: ${dropped.join(', ')}`);
  if (kept.length) out1.push(`${kept.length} value(s) kept as this project's own: ${kept.join(', ')}`);
  return out1;
}
// Which role an agent plays. forge-reviewer is 'security' on the milestone security pass, 'reviewer' otherwise.
function roleOf(agent, purposeOrPrompt) {
  const a = String(agent || '').replace(/^forge:/, '').toLowerCase();
  const p = String(purposeOrPrompt || '').toLowerCase();
  if (/implementer/.test(a)) return 'implementer';
  if (/tester/.test(a)) return 'tester';
  if (/explorer/.test(a)) return 'explorer';
  if (/architect/.test(a)) return 'architect';
  if (/planner/.test(a)) return 'planner';
  if (/reviewer/.test(a)) return (p === 'security' || /^\s*#\s*security brief/.test(p)) ? 'security' : 'reviewer';
  return null;
}
function modelFor(cfg, role) {
  if (!role) return null;
  const map = (((cfg || {}).options) || {}).models || {};
  // v0.23: a project whose map predates the planner role runs it on the implementer's model
  if (role === 'planner' && !map.planner && map.implementer) return map.implementer;
  return map[role] || MODEL_DEFAULTS[role] || null;
}
// A worker is live on an in-progress task when its last dispatch (launch or message) is newer than
// the task's last verification and younger than options.workerMaxMinutes (default 90). The Stop hook
// and the dashboard use this: an ended turn while a worker runs is waiting, not "no progress".
function workerMaxMs(cfg) { const m = parseFloat((((cfg || {}).options) || {}).workerMaxMinutes); return (m > 0 ? m : 90) * 60 * 1000; }
function liveWorkers(w, cfg, now) {
  const res = []; const t0 = now || Date.now();
  for (const id of (w.order || [])) {
    const t = w.items[id]; if (!t || t.status !== 'IN_PROGRESS') continue;
    const ts2 = (t.dispatches || []).map(d => Date.parse(d.ts));
    for (const d of (w.dispatchLog || [])) if (d.item === id) ts2.push(Date.parse(d.ts)); // a review or exploration about this task counts too
    const last = ts2.filter(Number.isFinite).sort((a, b) => a - b).pop();
    if (!last) continue;
    const lastVer = (t.verifications || []).map(v => Date.parse(v.ts)).filter(Number.isFinite).sort((a, b) => a - b).pop() || 0;
    if (last > lastVer && t0 - last < workerMaxMs(cfg)) {
      const lastLaunch = (t.dispatches || []).filter(d => d.kind !== 'message').pop();
      const lastLog = (w.dispatchLog || []).filter(d => d.item === id).pop();
      const agent = (lastLog && (!lastLaunch || Date.parse(lastLog.ts) > Date.parse(lastLaunch.ts))) ? lastLog.agent : (lastLaunch || {}).agent;
      res.push({ id, since: last, agent: agent || null });
    }
  }
  return res;
}
// A question for the user is a block whose reason starts with "question:"; a dependency wait is not.
function isQuestionBlock(item) { return !!item && item.status === 'BLOCKED' && /^\s*question\s*:/i.test(String(item.blockReason || '')); }
// v0.25: a question to the owner carries its options and the CTO's recommendation as data, so the dashboard and
// the cockpit can show the choice instead of a sentence. Options are key=label pairs; the key is what an answer picks.
function parseQuestion(text, rawOpts, recommend) {
  const t = String(text || '').replace(/^\s*question\s*:\s*/i, '').trim();
  if (!t) die('--question needs the question itself: --question "Checkout add-ons: mock or spec?"');
  const options = [];
  for (const r of rawOpts) {
    const m = /^([a-z0-9][a-z0-9_-]{0,23})=([\s\S]+)$/i.exec(String(r));
    if (!m || !m[2].trim()) die(`--option must be key="label" (key: letters, digits, - or _, up to 24 characters), got: ${r}`);
    const key = m[1].toLowerCase();
    if (options.some(o => o.key === key)) die(`--option key '${key}' is given twice.`);
    options.push({ key, label: m[2].trim() });
  }
  if (options.length === 1) die('A question with options needs at least two of them (or none, for an open answer).');
  let rec = null;
  if (recommend) {
    rec = String(recommend).toLowerCase();
    if (!options.some(o => o.key === rec)) die(`--recommend '${recommend}' is not one of the options (${options.map(o => o.key).join(', ') || 'none given'}).`);
  }
  return { text: t, options, recommend: rec };
}
// The open questions, as the CLI, the dashboard and the cockpit show them. A pre-v0.25 block ("question: …"
// with no structured record) is still a question: it just has no options.
function openQuestions(w) {
  return (w.order || []).filter(id => isQuestionBlock(w.items[id])).map(id => {
    const t = w.items[id], q = t.question || null;
    return { id, title: t.title, milestone: t.milestone || null,
      question: q ? q.text : String(t.blockReason || '').replace(/^\s*question\s*:\s*/i, ''),
      options: q ? q.options.map(o => ({ key: o.key, label: o.label, recommended: o.key === q.recommend })) : [],
      recommend: q ? q.recommend : null, since: t.blockedAt || (q && q.ts) || t.updated || null,
      blockedFrom: t.blockedFrom || null };
  });
}
// The way back from any block (task unblock, question answer): an item blocked mid-attempt resumes that attempt.
function unblockItem(w, item, answer, choice) {
  if (item.status !== 'BLOCKED') die(`'${item.id}' is ${item.status}, not BLOCKED.`);
  const back = item.blockedFrom === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'TODO';
  if (back === 'IN_PROGRESS') {
    const cfgU = loadConfig() || {};
    const conc = parseInt(((cfgU.options || {}).concurrency), 10) || 1;
    const running = w.order.filter(id2 => w.items[id2].status === 'IN_PROGRESS').length;
    if (running >= conc) die(`Refused: ${running} task(s) already IN_PROGRESS (options.concurrency ${conc}). Settle one first.`);
  }
  const rec = { ts: ts(), reason: item.blockReason, answer: answer || null, to: back };
  if (choice) rec.choice = choice;
  if (item.question) rec.question = item.question;
  (item.unblocks = item.unblocks || []).push(rec);
  item.status = back;
  delete item.blockReason; delete item.blockedFrom; delete item.question; delete item.blockedAt;
  item.updated = ts();
  saveWork(w);
  return back;
}
// v0.25: which Claude Code session is waiting on the owner, and for what — written by the Notification hook,
// cleared when that session moves on (a prompt, a main-thread tool call, session end). Generated, not committed.
const ATTENTION_FILE = path.join(STATE, 'attention.json');
function readAttention() { try { const a = JSON.parse(fs.readFileSync(ATTENTION_FILE, 'utf8')); a.sessions = a.sessions || {}; return a; } catch (_) { return { sessions: {} }; } }
function writeAttention(a) {
  const tmp = ATTENTION_FILE + '.' + process.pid + '.tmp'; // hooks of several sessions may write at once
  fs.writeFileSync(tmp, JSON.stringify(a, null, 2) + '\n'); fs.renameSync(tmp, ATTENTION_FILE);
}
function setAttention(sid, rec) { const a = readAttention(); a.sessions[sid || 'unknown'] = rec; writeAttention(a); attentionChanged(); }
function clearAttention(sid) {
  if (!fs.existsSync(ATTENTION_FILE)) return;
  const a = readAttention(); const k = sid || 'unknown';
  if (!a.sessions[k]) return;
  delete a.sessions[k]; writeAttention(a); attentionChanged();
}
// v0.29: the dashboard shows which session waits on you — so a change there redraws it (the page only; never the usage scan)
function attentionChanged() { if (process.env.FORGE_DEFER_REGEN === '1') return; try { generateDashboard(); } catch (_) { } }
// v0.26: machine checks in CI — deterministic, zero cost to Forge's own loop. Two classes block a merge (a leaked
// secret, a critical vulnerable dependency); the rest is report-only and feeds the release's hardening milestone
// as the `forge-findings` artifact. Forge does not own a project's CI: it reads the workflows, says what is
// missing, and writes a separate .github/workflows/forge-checks.yml holding only the missing jobs.
const FRONTEND_DEP_RE = /^(react|vue|svelte|solid-js|preact|lit|@angular\/core|astro|next|nuxt)$/;
const CI_PINS = { gitleaks: '8.30.1', knip: '6.47.0', mwg: '1.0.1' };
const CI_RE = {
  secrets: /gitleaks|trufflehog|detect-secrets/i,
  audit: /\b(npm|pnpm) audit\b|\byarn (npm )?audit\b|osv-scanner|pip-audit|snyk test/i,
  findings: /forge-findings/,
};
function ciChecksState(root) {
  const wfDir = path.join(root, '.github', 'workflows');
  let wf = [];
  try { wf = fs.readdirSync(wfDir).filter(f => /\.ya?ml$/.test(f)).map(f => ({ file: `.github/workflows/${f}`, text: fs.readFileSync(path.join(wfDir, f), 'utf8') })); } catch (_) { }
  const where = re => wf.filter(x => re.test(x.text)).map(x => x.file);
  let pkg = null; try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch (_) { }
  const deps = pkg ? Object.keys(Object.assign({}, pkg.dependencies, pkg.devDependencies)) : [];
  const has = f => fs.existsSync(path.join(root, f));
  const stack = {
    node: !!pkg,
    npmLock: has('package-lock.json'),
    otherLock: ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'].find(has) || null,
    frontend: deps.some(d => FRONTEND_DEP_RE.test(d)) || has('index.html'),
  };
  const st = { workflows: wf.map(x => x.file), stack,
    secrets: where(CI_RE.secrets), audit: where(CI_RE.audit), findings: where(CI_RE.findings) };
  st.missing = ['secrets', 'audit', 'findings'].filter(k => !st[k].length && !(k === 'audit' && !stack.node) && !(k === 'findings' && !stack.node));
  st.unsupported = [];
  if (!st.audit.length && !stack.node) st.unsupported.push('dependency audit: Forge writes one for npm projects only — add your stack\'s (osv-scanner, pip-audit) by hand');
  if (!st.audit.length && stack.node && stack.otherLock) st.unsupported.push(`dependency audit: ${stack.otherLock} found — Forge writes npm audit only; add your package manager's audit by hand`);
  if (!st.findings.length && !stack.node) st.unsupported.push('findings: Forge writes them for Node projects only (knip, legacy-scan)');
  if (stack.otherLock) st.missing = st.missing.filter(k => k !== 'audit');
  return st;
}
function ciReleaseBranch() {
  if (opt('release-branch')) return opt('release-branch');
  for (const b of ['main', 'master']) if (branchExists(b)) return b;
  return 'main';
}
function ciChecksYaml(st, release) {
  const L = [
    'name: Forge checks',
    `# Written by \`forge ci checks --write\` (Forge v${VERSION}). Holds only the checks the other workflows did not have.`,
    '# Blocking: a leaked secret, a critical vulnerable production dependency.',
    `# Report-only: dead code (knip) and legacy web patterns (modern-web-guidance), on release PRs into ${release} and pushes to it;`,
    '# uploaded as the `forge-findings` artifact for the release\'s hardening milestone. They never fail the build.',
    '# Versions are pinned; change them deliberately.',
    'on:', '  push:', `    branches: [${release}]`, '  pull_request:', '',
    'permissions:', '  contents: read', '',
    'concurrency:', '  group: forge-checks-${{ github.ref }}', '  cancel-in-progress: true', '',
    'jobs:'];
  const install = st.stack.npmLock ? 'npm ci --ignore-scripts' : 'npm install --ignore-scripts --no-audit --no-fund';
  if (st.missing.includes('secrets')) L.push(
    '  secrets:', '    runs-on: ubuntu-latest', '    timeout-minutes: 10', '    steps:',
    '      - uses: actions/checkout@v7', '        with:', '          fetch-depth: 0          # the whole history: a secret removed later is still leaked', '          persist-credentials: false',
    '      - name: gitleaks (pinned binary, checksum-verified; no action licence needed)',
    '        run: |',
    `          V=${CI_PINS.gitleaks}`,
    '          base="https://github.com/gitleaks/gitleaks/releases/download/v${V}"',
    '          curl -sSfL -o "gitleaks_${V}_linux_x64.tar.gz" "$base/gitleaks_${V}_linux_x64.tar.gz"',
    '          curl -sSfL -o sums.txt "$base/gitleaks_${V}_checksums.txt"',
    '          grep " gitleaks_${V}_linux_x64.tar.gz$" sums.txt | sha256sum -c -',
    '          tar -xzf "gitleaks_${V}_linux_x64.tar.gz" gitleaks',
    '          ./gitleaks git --redact --no-banner .', '');
  if (st.missing.includes('audit')) L.push(
    '  audit:', '    runs-on: ubuntu-latest', '    timeout-minutes: 10', '    steps:',
    '      - uses: actions/checkout@v7', '        with:', '          persist-credentials: false',
    '      - uses: actions/setup-node@v7', '        with:', '          node-version: lts/*',
    `      - run: ${install}`,
    '      - run: npm audit --omit=dev --audit-level=critical', '');
  if (st.missing.includes('findings')) L.push(
    '  findings:', `    if: github.event_name == 'push' || github.base_ref == '${release}'`,
    '    runs-on: ubuntu-latest', '    timeout-minutes: 15', '    continue-on-error: true   # report-only: never blocks a merge', '    steps:',
    '      - uses: actions/checkout@v7', '        with:', '          persist-credentials: false',
    '      - uses: actions/setup-node@v7', '        with:', '          node-version: lts/*',
    `      - run: ${install}`,
    '      - run: mkdir -p forge-findings',
    `      - run: npx --yes knip@${CI_PINS.knip} --reporter json > forge-findings/knip.json || true`,
    ...(st.stack.frontend ? [`      - run: npx --yes modern-web-guidance@${CI_PINS.mwg} legacy-scan . --json > forge-findings/legacy-scan.json || true`] : []),
    '      - uses: actions/upload-artifact@v7', '        with:', '          name: forge-findings', '          path: forge-findings/', '          retention-days: 30', '');
  return L.join('\n');
}
function ciChecksLine(st) {
  const part = (k, label) => st[k].length ? `${label}: ${st[k].join(', ')}` : `${label}: none`;
  return [part('secrets', 'secrets'), part('audit', 'dependency audit'), part('findings', 'findings')].join(' · ');
}

// ============================================================================
// v0.27: the hardening milestone. Every release ends with one: a read-only audit per track (one task each),
// findings written as JSON, the owner's triage turning chosen findings into fix tasks (cleanup first, since
// it reshapes the code the other fixes touch), one full verify at the gate. release tag refuses without it.
// ============================================================================
const HARDEN_TRACKS = ['cleanup', 'security', 'modern-web', 'seo', 'ui']; // also the order fixes are worked in
const HARDEN_LABEL = { cleanup: 'code cleanup and reuse', security: 'security', 'modern-web': 'modern web platform practice', seo: 'SEO and AI-engine visibility', ui: 'UI that looks designed, not generated' };
const IMPACTS = ['critical', 'high', 'medium', 'low'];
function hardeningOn(cfg) { return String((((cfg || {}).options) || {}).hardening || 'off') === 'on'; }
function hardenId(r) { return `harden-${r}`; }
function projectTraits() {
  let pkg = null; try { pkg = JSON.parse(fs.readFileSync(path.join(PROJECT, 'package.json'), 'utf8')); } catch (_) { }
  const deps = pkg ? Object.keys(Object.assign({}, pkg.dependencies, pkg.devDependencies)) : [];
  const has = f => fs.existsSync(path.join(PROJECT, f));
  const frontend = deps.some(d => FRONTEND_DEP_RE.test(d)) || has('index.html');
  const publicWeb = deps.some(d => /^(next|nuxt|astro|gatsby)$/.test(d)) ||
    (frontend && ['robots.txt', 'public/robots.txt', 'sitemap.xml', 'public/sitemap.xml', 'llms.txt', 'public/llms.txt'].some(has));
  return { frontend, publicWeb };
}
function parseTracks(raw, where) {
  const t = String(raw).split(',').map(x => x.trim()).filter(Boolean);
  const bad = t.filter(x => !HARDEN_TRACKS.includes(x));
  if (bad.length || !t.length) die(`${where}: unknown track(s) ${bad.join(', ') || '(none given)'} — known: ${HARDEN_TRACKS.join(', ')}.`);
  return t;
}
function hardeningTracks(cfg, firstRelease, given) {
  let t;
  if (given) t = parseTracks(given, '--tracks');
  else if ((((cfg || {}).options) || {}).hardeningTracks) t = parseTracks(cfg.options.hardeningTracks, 'options.hardeningTracks');
  else { const tr = projectTraits(); t = ['cleanup', 'security', ...(tr.frontend ? ['modern-web', 'ui'] : []), ...(tr.publicWeb ? ['seo'] : [])]; }
  if (firstRelease && !t.includes('security')) {
    if (given) die('Refused: this is the first release to be tagged — the security audit cannot be left out of its hardening milestone.');
    t.push('security');
  }
  return HARDEN_TRACKS.filter(x => t.includes(x));
}
function releaseBaseTag(w, r) {
  const ord = w.releaseOrder || [];
  for (let i = ord.indexOf(r) - 1; i >= 0; i--) { const t = (w.releases[ord[i]] || {}).tag; if (t) return t; }
  return null;
}
function auditFile(r, track) { return `forge/audits/${r}/${track}.json`; }
// The machine check of an audit task: its findings file exists and every finding has an id, an issue and an impact.
// Inline, so it does not depend on where the plugin is installed.
function auditCheckCmd(r, track) {
  const js = "const a=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));const L=Array.isArray(a)?a:a.findings;" +
    "if(!Array.isArray(L))throw Error('findings must be an array');const I=['critical','high','medium','low'],s=new Set();" +
    "for(const x of L){if(!x||!x.id||s.has(x.id))throw Error('every finding needs a unique id');s.add(x.id);" +
    "if(!x.issue||!I.includes(x.impact))throw Error(x.id+': needs issue and impact '+I.join('|'))}";
  return `node -e "${js}" ${auditFile(r, track)}`;
}
const AUDIT_FOCUS = {
  cleanup: ['Dead code, unused files, exports and dependencies (knip finds most: start from the CI artifact if there is one).',
    'Logic re-implemented where a shared module already exists, and copies that should become one shared helper (jscpd finds exact copies; look for near-copies too).',
    'Test-harness duplication: helpers redefined per test file instead of shared support code.',
    'Oversized modules and functions that hide several responsibilities; inconsistent patterns for the same job.',
    'Every fix you suggest must preserve behaviour: the existing test suite is its proof. No style nits, no rewrites for taste.'],
  security: ['Authentication and authorization on every entry point: role checks, row-level security, functions running with elevated rights, data a visitor can read.',
    'Injection (SQL, command, HTML), unsafe URLs and redirects, SSRF, file handling, deserialization.',
    'Secrets: in the repo, in logs, in error messages returned to callers. Webhooks: signature verified, replay handled.',
    'Payments and money paths: amounts computed server-side, idempotency, state that cannot be forged by the client.',
    'Headers, CORS, cookies, CSRF; dependency risk (the CI audit artifact or npm audit).',
    'PRODUCTION CONFIGURATION the repo cannot prove (auth settings, rate limits, CDN/WAF/bot rules, environment variables, backups): record each as a finding with impact and the exact thing to check, so the owner can confirm it.'],
  'modern-web': ['Run `npx modern-web-guidance@1.0.1 legacy-scan . --json` (or read the CI artifact) for the deterministic part.',
    'Then `npx modern-web-guidance@1.0.1 list`, pick the guides that fit this product, `retrieve` each and review the code against it.',
    'Keep only findings with user-facing impact: accessibility, forms and autofill, responsive layout, performance, browser compatibility. Drop pure style modernisation.'],
  seo: ['Can a fetch without JavaScript read each public page: its title, description and key facts in the HTML?',
    'Titles and descriptions per page (not one per section); canonical URLs; hreflang where there are languages.',
    'Structured data per entity (product, offer, event, local business, FAQ) and that it validates.',
    'sitemap.xml generated from the real pages (none missing, none broken); robots.txt; llms.txt describing what the product is and how it works.',
    'Content AI engines quote: clear answers to the questions customers ask (FAQ), plain facts (prices, places, policies) in text, not only in images.',
    'Core Web Vitals on mobile (Lighthouse if available).'],
  ui: ['Audit only: change nothing. Review each user-facing screen against the design system and the approved mocks.',
    'Look for what makes an interface look generated: uniform rounded cards, gradient heroes, emoji, generic copy, inconsistent spacing, decoration without purpose.',
    'If the unslop skill is installed, use its audit mode; never its fix passes here.',
    'First finding (id ui-direction): the design direction you would propose, in a few lines, so the owner can accept or redirect it before any screen is fixed. Then one finding per screen.'],
};
function auditBriefLines(item, cfg, w) {
  const { release: r, track } = item.audit;
  const base = releaseBaseTag(w, r);
  const mdl = modelRouting(cfg) === 'fixed' ? modelFor(cfg, track === 'security' ? 'security' : 'reviewer') : (track === 'security' ? 'opus' : 'sonnet');
  return [
    `# Audit brief — ${item.id}: ${HARDEN_LABEL[track]} (release ${r})`, '',
    `## Objective`,
    `Find what should be fixed in ${HARDEN_LABEL[track]} before this release ships, and record it as findings. READ-ONLY: change no code; the owner decides which findings become fix tasks.`, '',
    `## Scope`,
    base ? `What changed since the last release: \`git diff --stat ${base}..HEAD\` (and the code it touches). Older code only where a change depends on it.`
      : `The whole codebase: this release has no tagged release before it.`,
    `CI artifact, if the project's CI uploads one (forge ci checks): \`gh run download --name forge-findings --dir forge/audits/${r}/ci\` — use it as the deterministic starting point.`, '',
    `## What to look for`, ...AUDIT_FOCUS[track].map(l => `- ${l}`), '',
    `## Output — the only file you write`,
    `\`${auditFile(r, track)}\`: a JSON array (an empty array is a clean audit). Each finding:`,
    '```json',
    `{ "id": "${track}-1", "file": "src/…", "line": 42, "issue": "what is wrong, in one sentence", "impact": "critical|high|medium|low", "effort": "S|M|L", "fix": "the change you suggest" }`,
    '```',
    `- impact = what it costs a user or the business if it ships: critical (data loss, money, a breach), high (a real user-facing failure), medium (degraded, noticeable), low (minor).`,
    `- One finding per distinct problem; group repeats of the same pattern into one finding naming the files. At most 40 findings, most impactful first.`,
    `- \`file\`/\`line\` may be omitted only for a finding that is not in the code (production configuration, missing content).`, '',
    `Check: \`${auditCheckCmd(r, track)}\` must pass.`, '',
    `_Orchestrator: dispatch a fresh forge-reviewer${track === 'security' ? ' on the security model' : ''} (${mdl}) — not the agent that built the release — and record it (forge task dispatch ${item.id} --agent forge-reviewer --model ${mdl}). Do not edit the findings; the owner triages them: forge audit list ${r}._`,
  ];
}
function auditFindings(w, r) {
  const hm = (w.milestones || {})[hardenId(r)];
  const tracks = ((hm || {}).hardening || {}).tracks || [];
  const all = [];
  for (const t of tracks) {
    let L = null;
    try { const a = JSON.parse(fs.readFileSync(path.join(PROJECT, auditFile(r, t)), 'utf8')); L = Array.isArray(a) ? a : a.findings; } catch (_) { }
    for (const x of (Array.isArray(L) ? L : [])) if (x && x.id && x.issue)
      all.push({ key: `${t}:${x.id}`, track: t, id: x.id, file: x.file || null, line: (x.line !== null && x.line !== undefined && x.line !== '' && Number.isFinite(+x.line)) ? +x.line : null,
        issue: String(x.issue), impact: IMPACTS.includes(x.impact) ? x.impact : 'low', effort: x.effort || null, fix: x.fix || null });
  }
  // the same spot flagged by two tracks is one finding: same file and lines within 3, or the same issue text in the same file
  const groups = [];
  for (const f of all) {
    const g = groups.find(g0 => g0.file && f.file && g0.file === f.file &&
      ((g0.line !== null && f.line !== null && Math.abs(g0.line - f.line) <= 3) || g0.issue.toLowerCase() === f.issue.toLowerCase()));
    if (g) { g.keys.push(f.key); if (!g.tracks.includes(f.track)) g.tracks.push(f.track); if (IMPACTS.indexOf(f.impact) < IMPACTS.indexOf(g.impact)) Object.assign(g, { impact: f.impact, issue: f.issue, fix: f.fix || g.fix }); }
    else groups.push(Object.assign({}, f, { keys: [f.key], tracks: [f.track] }));
  }
  const dec = (((w.audits || {})[r]) || {}).decisions || {};
  for (const g of groups) g.decision = dec[g.key] || null;
  groups.sort((a, b) => IMPACTS.indexOf(a.impact) - IMPACTS.indexOf(b.impact) || HARDEN_TRACKS.indexOf(a.track) - HARDEN_TRACKS.indexOf(b.track));
  return groups;
}
function hardenAuditsDone(w, r) {
  const ids = w.order.filter(id => w.items[id].audit && w.items[id].audit.release === r);
  return ids.length > 0 && ids.every(id => ['DONE', 'CANCELLED'].includes(w.items[id].status));
}
// Releases whose every other milestone is approved but that have no hardening milestone yet.
function hardeningDue(w, cfg) {
  if (!hardeningOn(cfg)) return [];
  return (w.releaseOrder || []).filter(r => {
    if ((w.releases[r] || {}).tag || (w.milestones || {})[hardenId(r)]) return false;
    const ms = milestoneSeq(w).filter(m => releaseOf(w, m) === r);
    return ms.length && ms.every(m => ((w.gates || {})[m] || {}).approved);
  });
}
function newWorkItem(fields) {
  return Object.assign({ title: '', objective: '', milestone: null, deps: [], criteria: [], scope: { allowed: [], forbidden: [] },
    component: null, mock: null, status: 'TODO', attempts: [], verifications: [], history: [], preState: null, startTree: null,
    blockReason: null, cancelReason: null, created: ts(), updated: ts() }, fields);
}

// ============================================================================
// v0.29: the dashboard as the place to manage Forge, drawn from statusSnapshot() (the same data the cockpit
// reads). The dashboard ADVISES on Claude and never drives it: every card says where to act and what to type,
// and what it offers to copy is built only from Forge's own ids and keys. Text that came from elsewhere (a
// Claude Code notification, a question's wording) is shown as quoted context, never as the thing to type.
// v0.33: reorganized around what the owner does, and every fact is said once. Five destinations: Home (the
// state in a sentence, what needs you, what is in flight, the milestone on its way out, what just happened),
// Plan (releases → milestones → tasks; a task opens beside the list), Insights (quality, forecast, scope, time,
// tokens), Product (specs, screens, architecture, journal) and Setup (configuration, commands, health).
// The page no longer reloads: it reads its own newer copy in a hidden frame and patches only what changed
// (dashClient), so the scroll, an open task and a typed filter stay where they are.
// ============================================================================
const STAGE_ORDER = ['todo', 'brief', 'cto', 'prepare', 'implement', 'test', 'verify', 'review', 'done', 'blocked'];
const STAGE_NAME = { todo: 'To do', brief: 'Brief', cto: 'CTO', prepare: 'Prepare', implement: 'Implement', test: 'Test',
  verify: 'Verify', review: 'Review', done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' };
// v0.33: one hue — planned is neutral, added is the accent (see ORIGINS for the order)
function copyCmd(cmd) { return `<code class="copyable">${esc(cmd)}</code>`; }
function sayIt(text) { return `<code class="copyable say">${esc(text)}</code>`; }
function needsCard(n, snap) {
  const q = n.kind === 'question' ? (snap.questions || []).find(x => x.id === n.item) : null;
  if (q) {
    return `<div class="ncard" data-key="q:${esc(q.id)}"><h3><span class="nk">Question</span> <a href="#/plan/${encodeURIComponent(q.id)}">${esc(q.id)}</a> <span class="mut">— ${esc(q.title)}</span></h3>
      <blockquote>${esc(q.question)}</blockquote>
      ${q.options.length ? `<div class="nopts">${q.options.map(o => `<div class="nopt${o.recommended ? ' rec' : ''}"><span class="nlab"><b>${esc(o.key)}</b> ${esc(o.label)}${o.recommended ? ' <span class="pill" data-t="rec">recommended</span>' : ''}</span><span class="nsay">${sayIt(`${q.id}: ${o.key}`)}</span>
        <div class="nalt">or in a terminal ${copyCmd(`forge question answer ${q.id} --choice ${o.key}`)}</div></div>`).join('')}</div><div class="footnote">Type the highlighted answer in the Claude session — click it to copy.</div>`
        : `<div class="nhow"><span>Answer it in the Claude session, or in a terminal:</span> ${copyCmd(`forge question answer ${q.id} --note "<your answer>"`)}</div>`}
      ${q.since ? `<div class="mut">asked <span data-since="${esc(q.since)}" data-post=" ago"></span></div>` : ''}</div>`;
  }
  if (n.kind === 'claude') {
    const what = n.type === 'permission_prompt' ? 'is asking for a permission — approve or deny it in that terminal'
      : n.type === 'idle_prompt' ? 'is waiting for your reply in that terminal'
      : n.type === 'elicitation_dialog' || n.type === 'elicitation_url_dialog' ? 'is asking you something in a dialog in that terminal'
      : n.type === 'agent_needs_input' ? 'has a worker that needs your input in that terminal' : 'is waiting for you in that terminal';
    return `<div class="ncard claude" data-key="s:${esc(String(n.session || ''))}"><h3><span class="nk">Claude Code</span> session <code>${esc(String(n.session || '').slice(0, 8))}</code> ${esc(what)}</h3>
      ${n.text ? `<blockquote>${esc(n.text)}</blockquote>` : ''}
      <div class="mut">The dashboard cannot answer it for you — go to that terminal.${n.since ? ` Waiting <span data-since="${esc(n.since)}" data-post=""></span>.` : ''}</div></div>`;
  }
  if (n.kind === 'milestone-review') {
    return `<div class="ncard" data-key="r:${esc(n.milestone)}"><h3><span class="nk">Your review</span> milestone <a href="#/plan/${encodeURIComponent(n.milestone)}">${esc(n.milestone)}</a></h3>
      <div>It is finished. Try it, then tell the Claude session your verdict and any changes. To approve it as it is, type ${sayIt(`approve ${n.milestone}`)}</div>
      ${n.autopilotStopped ? '<div class="mut">Autopilot stopped here: it does not start the next milestone before your verdict.</div>' : ''}</div>`;
  }
  if (n.kind === 'hardening-due') {
    return `<div class="ncard" data-key="h:${esc(n.release)}"><h3><span class="nk">Release</span> ${esc(n.release)} is ready to be hardened</h3>
      <div>Every feature milestone is approved. Before it ships, add its hardening milestone: type ${sayIt(`harden release ${n.release}`)} in the Claude session, or in a terminal ${copyCmd(`forge release harden ${n.release}`)}</div></div>`;
  }
  if (n.kind === 'audit-triage') {
    return `<div class="ncard" data-key="a:${esc(n.release)}"><h3><span class="nk">Audit triage</span> release ${esc(n.release)} — ${esc(n.count)} finding(s)</h3>
      <div>See them: ${copyCmd(`forge audit list ${n.release}`)} · then decide: ${copyCmd(`forge audit triage ${n.release} --accept floor`)} (and <code>--defer</code> / <code>--dismiss … --reason</code> for the rest)</div></div>`;
  }
  return `<div class="ncard" data-key="k:${esc(n.kind)}"><h3><span class="nk">${esc(n.kind)}</span></h3><blockquote>${esc(n.text)}</blockquote><div class="mut">Reply in the Claude session.</div></div>`;
}
// The blocks the pages are assembled from. Every block is plain HTML: the page works with scripts off.
function cockpitPages(snap) {
  const none = { ok: false, count: 0, needs: '', steer: '', flow: '', flowHead: '', scope: '', scopeHead: '', recent: '', gate: '', stages: {} };
  if (!snap || !snap.schema) return none;
  const need = snap.needsYou || [];
  const ap = snap.autopilot || {};
  const needs = `<div class="needs" id="needs">${need.length
    ? `<h2 class="tl">Needs you <span class="cnt">${need.length}</span></h2><div class="nlist">${need.map(n => needsCard(n, snap)).join('\n')}</div>`
    : '<div class="nempty"><b>Nothing needs you right now.</b><span class="mut">Questions, reviews and sessions waiting on you appear here the moment they happen.</span></div>'}</div>`;
  // Steer: the two things the owner can do without being asked — start or stop autopilot, leave a note
  const steer = `<div class="panel" id="autopilot"><h3>Autopilot <span class="mut">— ${ap.on ? (ap.stop ? `stopped: ${esc(ap.stop.reason)}` : `running${ap.next ? `, next ${esc(ap.next)}` : ''}`) : 'off'}</span><i class="sw${ap.on && !ap.stop ? ' on' : ''}" aria-hidden="true"></i></h3>
    <div class="nhow">${ap.on ? `<span>Stop it after the current task:</span> ${copyCmd('forge autopilot off --reason "stopped from the dashboard"')}` : `<span>Start it: type</span> ${sayIt('autopilot on')} <span>in the Claude session</span>`}</div>
    <div class="nhow"><span>Leave a note for the next task's brief:</span> ${copyCmd('forge note add "<your note>"')}</div>
    ${(snap.notes || []).length ? `<ul class="notes">${snap.notes.map(x => `<li>${esc(x.text)}</li>`).join('')}</ul>` : ''}</div>`;
  // The active milestone as one bar: how many of its tasks stand at each step of the loop
  const tasks = snap.tasks || [];
  const stagesById = {}; for (const t of tasks) stagesById[t.id] = t.stage;
  const per = {}; for (const t of tasks) per[t.stage] = (per[t.stage] || 0) + 1;
  const stages = ['done', 'review', 'verify', 'test', 'implement', 'prepare', 'cto', 'brief', 'blocked', 'todo'].filter(s => per[s]);
  const flowHead = `${snap.milestone ? `milestone ${esc(snap.milestone.id)} — ${esc(snap.milestone.counts.DONE || 0)}/${esc(snap.milestone.total - (snap.milestone.counts.CANCELLED || 0))} done` : 'no active milestone'}${snap.verify && snap.verify.item ? ` · verify running on ${esc(snap.verify.item)}` : ''}`;
  // one ring, cut by step: how much is done, how much is moving, how much has not started, what is stuck
  const RC = 2 * Math.PI * 52, gap = stages.length > 1 ? 3 : 0;
  let off = 0;
  const arcs = stages.map(s => { const len = RC * per[s] / tasks.length; const a = `<circle class="f-${esc(s)}" cx="64" cy="64" r="52" stroke-dasharray="${Math.max(1, len - gap).toFixed(1)} ${(RC - Math.max(1, len - gap)).toFixed(1)}" stroke-dashoffset="${(-off).toFixed(1)}"><title>${esc(STAGE_NAME[s] || s)} ${per[s]}</title></circle>`; off += len; return a; }).join('');
  const flow = tasks.length ? `<div class="flow" id="flow"><svg class="ring" viewBox="0 0 128 128" role="img" aria-label="${esc(stages.map(s => `${per[s]} ${STAGE_NAME[s] || s}`).join(', '))}"><g transform="rotate(-90 64 64)">${arcs}</g><text class="rn" x="64" y="66" text-anchor="middle">${esc(per.done || 0)}</text><text class="rl" x="64" y="84" text-anchor="middle">of ${esc(tasks.length)} done</text></svg>
    <ul class="flowkey">${stages.map(s => `<li><span class="f-${esc(s)}"><i></i><b class="num">${per[s]}</b> ${esc((STAGE_NAME[s] || s).toLowerCase())}</span></li>`).join('')}</ul></div>` : '';
  // Scope: every milestone, how many of its tasks were planned and how many were added while building
  const ms = snap.milestones || [];
  const total = ms.reduce((n, m) => n + m.total, 0), planned = ms.reduce((n, m) => n + (m.origins.plan || 0), 0);
  const scopeHead = `${esc(ms.length)} milestones · ${esc(total)} tasks · ${esc(total - planned)} added after planning (${total ? Math.round(100 * (total - planned) / total) : 0}%) · ${esc(ms.filter(m => m.approved).length)} approved`;
  const scope = ms.length ? `<div class="panel" id="scope">
  <div class="prows">${ms.map(m => { const added = ORIGINS.filter(o => o !== 'plan' && m.origins[o]); return `<a class="prow${snap.milestone && snap.milestone.id === m.id ? ' cur' : ''}" href="#/plan/${encodeURIComponent(m.id)}" data-key="m:${esc(m.id)}"><div class="plab"><b>${m.approved ? '✓ ' : ''}${esc(m.id)}</b>${m.release ? ` <span class="mut">${esc(m.release)}</span>` : ''}${m.hardening ? ' <span class="pill" data-t="hard">hardening</span>' : ''}<div class="mut">${esc(m.name || '')}</div></div>
    <div class="pstack"><div class="pbar">${ORIGINS.filter(o => m.origins[o]).map(o => `<i class="o-${o}" title="${esc(o)} ${esc(m.origins[o])}" style="flex:${m.origins[o]}"></i>`).join('')}</div><span class="mut">${esc(m.origins.plan || 0)} planned${added.length ? ` · <b class="grew">+${added.reduce((n, o) => n + m.origins[o], 0)}</b> ${added.map(o => `${esc(o)} ${esc(m.origins[o])}`).join(', ')}` : ''}</span></div>
    <div class="num pv"${m.counts.CANCELLED ? ` title="${esc(m.counts.CANCELLED)} cancelled, not counted"` : ''}>${esc(m.counts.DONE || 0)}/${esc(m.total - (m.counts.CANCELLED || 0))}</div></a>`; }).join('\n')}</div>
  </div>` : '';
  // Home: the last things that happened, newest first
  const ev = (snap.recent || []).slice().reverse().slice(0, 7);
  const recent = `<div class="panel" id="recent"><h3>What happened</h3>
    ${ev.length ? `<ul class="feed">${ev.map(e => `<li class="t-${esc(e.tone || 'info')}"><i></i><span>${esc(e.text)}</span><time data-since="${esc(e.ts)}" data-post=" ago"></time></li>`).join('')}</ul>` : '<p class="mut">Nothing yet — events appear as tasks start, pass and close.</p>'}</div>`;
  // Home: what stands between the active milestone and shipped
  const g = snap.gate;
  let gate = '';
  if (g) {
    const step = (state, label, note) => `<li class="g-${state}"><i>${state === 'ok' ? '✓' : state === 'bad' ? '✕' : ''}</i><b>${label}</b><span>${note}</span></li>`;
    const fr = g.fullRun;
    const steps = [step(g.complete ? 'ok' : 'now', 'Tasks', `${esc(g.done)}/${esc(g.total)} closed`)];
    if (g.hasGate) steps.push(!fr || fr.state === 'none' ? step('wait', 'Full test run', g.complete ? 'not started' : 'starts when the last task closes')
      : fr.state === 'running' ? step('run', 'Full test run', `running <span data-since="${esc(fr.since || '')}" data-post=""></span>`)
      : fr.state === 'green' ? step(fr.changedSince ? 'warn' : 'ok', 'Full test run', fr.changedSince ? 'green, but code changed since' : `green${fr.retry ? ' after one re-run' : ''}`)
      : step('bad', 'Full test run', `red${(fr.failed || []).length ? ` — ${fr.failed.map(esc).join(', ')}` : ''}`));
    if (!g.securityOff) steps.push(g.security ? step('ok', 'Security pass', `recorded by ${esc(g.security.agent || 'worker')}`) : step('wait', 'Security pass', 'not recorded yet'));
    steps.push(g.approved ? step('ok', 'Your review', 'approved') : step(g.complete ? 'you' : 'wait', 'Your review', g.complete ? 'waiting for you' : 'after the tasks close'));
    if (g.perMilestone) steps.push(g.ship ? step('ok', 'Ship', g.ship.pr ? `<a href="${esc(g.ship.pr)}">pull request opened</a>` : 'shipped') : step('wait', 'Ship', 'one pull request, after your review'));
    gate = `<ol class="gsteps" id="gate" aria-label="What stands between ${esc(g.milestone)} and shipped">${steps.join('')}</ol>`;
  }
  return { ok: true, count: need.length, gateFor: snap.gate ? snap.gate.milestone : null, needs, steer, flow, flowHead, scope, scopeHead, recent, gate, stages: stagesById };
}

// v0.33: the look — panes of dark glass over a dim, softly lit ground. One surface is solid: the thing that waits
// on the owner, and the button that answers it (white in the dark theme, near-black in the light one). "Selected"
// and "you are here" are raised glass, never solid. Amber says someone has to look; coral says it failed. Colours
// v0.34 adds five state colours (green done, blue running, amber waits on a person, red failed, grey idle). Colours
// are variables only: a block that hard-codes one stops following the theme. The few icons are drawn here (no
// icon font, no network: the file stays self-contained).
const DASH_ICONS = {
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8',
  copy: 'M11.5 9h6a2.5 2.5 0 0 1 2.5 2.5v6a2.5 2.5 0 0 1-2.5 2.5h-6A2.5 2.5 0 0 1 9 17.500v-6A2.5 2.5 0 0 1 11.5 9zM5 15V6.500A2.5 2.5 0 0 1 7.5 4H15',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  down: 'M6 9l6 6 6-6',
};
function dashIcon(d) {
  return `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.9' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='${d}'/%3E%3C/svg%3E")`;
}
const DASH_DARK = 'color-scheme:dark;--bg:#1b1a18;--glow-a:rgba(214,170,120,.4);--glow-b:rgba(96,124,156,.5);--glow-c:rgba(70,84,104,.62);' +
  '--ink:rgba(255,255,255,.96);--ink2:rgba(255,255,255,.86);--ink3:rgba(255,255,255,.78);--ink4:rgba(255,255,255,.5);' +
  '--pane:rgba(0,0,0,.3);--paneshadow:.5px .5px 1px 0 rgba(255,255,255,.4) inset,-.5px -.5px 1px 0 rgba(255,255,255,.1) inset,0 1px 2px 0 rgba(0,0,0,.1);' +
  '--well:rgba(255,255,255,.1);--chip:rgba(255,255,255,.12);--raised:rgba(255,255,255,.2);--raisering:inset 0 0 0 1px rgba(255,255,255,.45);' +
  '--line:rgba(255,255,255,.12);--line2:rgba(255,255,255,.1);--line3:rgba(255,255,255,.3);--track:rgba(255,255,255,.16);' +
  '--hover:rgba(255,255,255,.06);--hover2:rgba(255,255,255,.14);--scrim:rgba(0,0,0,.5);--sheet:rgba(30,29,27,.86);--card:#2b2a28;' +
  '--c-lit:rgba(244,244,241,.95);--c-onlit:#1a1917;--c-onlit2:#55524d;--c-litchip:rgba(26,25,23,.07);--c-litline:rgba(26,25,23,.12);--c-litline3:rgba(26,25,23,.3);--c-litacc:#8a4a12;' +
  '--litshadow:0 0 0 .5px rgba(255,255,255,.9) inset,0 18px 50px -18px rgba(255,236,205,.5);' +
  '--accent:#ffcf8f;--accsoft:rgba(255,207,143,.16);--danger:#ffb0a1;--ondanger:#1a1917;' +
  '--shadow3:0 30px 80px -24px rgba(0,0,0,.8);--logo:none;' +
  '--ok:#8fe0a8;--okbg:rgba(125,220,154,.16);--oks:#5fcf86;--run:#9ccbff;--runbg:rgba(142,197,255,.16);--runs:#6fb1ff;--you:#ffcf8f;--youbg:rgba(255,207,143,.16);--yous:#ffb957;--bad:#ffb0a1;--badbg:rgba(255,176,161,.16);--bads:#ff8f7a;--on:#10160f;';
const DASH_LIGHT = 'color-scheme:light;--bg:#e9ebee;--glow-a:rgba(255,226,190,.85);--glow-b:rgba(150,172,200,.55);--glow-c:rgba(176,188,206,.6);' +
  '--ink:#17181b;--ink2:#34373d;--ink3:#4d5158;--ink4:rgba(23,24,27,.5);' +
  '--pane:rgba(255,255,255,.56);--paneshadow:inset 0 1px 0 #fff,inset 0 0 0 .5px rgba(255,255,255,.9),0 22px 44px -30px rgba(40,52,74,.5);' +
  '--well:rgba(23,24,27,.06);--chip:rgba(23,24,27,.07);--raised:#fff;--raisering:inset 0 0 0 1px rgba(23,24,27,.1),0 12px 26px -16px rgba(40,52,74,.6);' +
  '--line:rgba(23,24,27,.12);--line2:rgba(23,24,27,.08);--line3:rgba(23,24,27,.3);--track:rgba(23,24,27,.12);' +
  '--hover:rgba(23,24,27,.04);--hover2:rgba(23,24,27,.08);--scrim:rgba(23,24,27,.26);--sheet:rgba(246,247,249,.9);--card:#ffffff;' +
  '--c-lit:rgba(23,24,27,.96);--c-onlit:#f5f5f3;--c-onlit2:rgba(255,255,255,.78);--c-litchip:rgba(255,255,255,.12);--c-litline:rgba(255,255,255,.16);--c-litline3:rgba(255,255,255,.34);--c-litacc:#ffcf8f;' +
  '--litshadow:inset 0 1px 0 rgba(255,255,255,.18),0 18px 40px -18px rgba(23,24,27,.55);' +
  '--accent:#8a4a12;--accsoft:rgba(138,74,18,.1);--danger:#a93226;--ondanger:#ffffff;' +
  '--shadow3:0 30px 80px -30px rgba(40,52,74,.5);--logo:invert(1);' +
  '--ok:#17663a;--okbg:#d7f0e0;--oks:#1b7a40;--run:#1d5fae;--runbg:#dbe8fa;--runs:#2f7fe0;--you:#8a4a12;--youbg:#fae6cb;--yous:#d98a1f;--bad:#a93226;--badbg:#f9dbd6;--bads:#cf4a3b;--on:#ffffff;';

const DASH_CSS = `/* Forge dashboard. Panes of glass over a dim, softly lit ground; a status rail on the left, a dock at the bottom.
   ONE surface is solid: what waits on the owner and the button that answers it. Selected and "you are here" are
   raised glass. Amber: someone has to look. Coral: it failed. Controls are at least 44px tall, text at least 13px. */
:root{--font:"Outfit",system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;--mono:"DM Mono",ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
--r:20px;--r2:16px;--r3:12px;--ease:cubic-bezier(.2,.8,.2,1);
@@DARK@@}
:root[data-theme="light"]{@@LIGHT@@}
@media (prefers-color-scheme:light){:root[data-theme="auto"]{@@LIGHT@@}}
/* five states, five colours, the same meaning on every page: green done, blue being built, amber waits on a person, red failed, grey idle */
:root{--done:var(--ok);--readyc:var(--ink2);--progc:var(--run);--blockc:var(--bad);--awaitc:var(--you);--link:var(--ink);
--solid:var(--c-lit);--onsolid:var(--c-onlit)}
*{box-sizing:border-box;margin:0;padding:0}
html{scroll-behavior:smooth;scroll-padding-top:40px}
body{font-family:var(--font);background:var(--bg);color:var(--ink);line-height:1.4;font-size:15px;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;min-height:100vh}
.bg{position:fixed;inset:0;z-index:-1;pointer-events:none;background:radial-gradient(900px 620px at 8% 0,var(--glow-a),transparent 70%),radial-gradient(820px 700px at 96% 220px,var(--glow-b),transparent 70%),radial-gradient(1000px 640px at 55% 100%,var(--glow-c),transparent 70%),var(--bg)}
h1,h2,h3,h4{font-weight:500;letter-spacing:-.01em;line-height:1.25}
h2{font-size:22px;font-weight:400} h3{font-size:17px;margin:0}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.skip{position:fixed;left:16px;top:-80px;z-index:100;background:var(--solid);color:var(--onsolid);padding:12px 18px;border-radius:var(--r3);font-weight:500;text-decoration:none;transition:top .15s}
.skip:focus{top:16px}
.mut{color:var(--ink3);font-size:13px;font-weight:400;letter-spacing:0}
.num{font-variant-numeric:tabular-nums}
code{font-family:var(--mono);font-size:13px;background:var(--chip);border-radius:7px;padding:1px 6px}
a{color:inherit;text-decoration:underline;text-decoration-color:var(--line3);text-underline-offset:3px;text-decoration-thickness:1px}
a:hover{text-decoration-color:currentColor}
button{font:inherit;color:inherit;letter-spacing:inherit}
:focus-visible{outline:2px solid var(--ink);outline-offset:2px;border-radius:8px}
main:focus{outline:0}
::selection{background:var(--hover2)}
[hidden]{display:none!important}
/* ---- the pane ---- */
.side,.panel,.ncard,.nempty,.tile>a,details.sec.sub,.tblwrap,.syscard,.jcol,.pacestrip,.scard,.archcard,.empty,.filter,.seg,.ghost,#snav{border-radius:var(--r);background:var(--pane);box-shadow:var(--paneshadow);-webkit-backdrop-filter:blur(20px);backdrop-filter:blur(20px)}
/* inside a solid surface every nested rule keeps working: the scale it draws from is turned over */
.ncard:not(.claude),.t-you>a,details.icd[data-q="1"]>summary.irow,.railneed,.cnt,.toast{--ink:var(--c-onlit);--ink2:var(--c-onlit);--ink3:var(--c-onlit2);--ink4:var(--c-onlit2);--line:var(--c-litline);--line2:var(--c-litline);--line3:var(--c-litline3);--chip:var(--c-litchip);--well:var(--c-litchip);--hover:var(--c-litchip);--hover2:var(--c-litchip);--track:var(--c-litline);--accent:var(--c-litacc);--solid:var(--c-onlit);--onsolid:var(--c-lit);background:var(--c-lit);color:var(--c-onlit);box-shadow:var(--litshadow);-webkit-backdrop-filter:none;backdrop-filter:none}
/* ---- shell: the rail says where things stand, the stage holds the page, the dock moves between pages ---- */
.shell{display:flex;align-items:flex-start;gap:24px;padding:28px;max-width:1720px;margin:0 auto}
.side{position:sticky;top:28px;flex:none;width:292px;max-height:calc(100vh - 56px);border-radius:28px;display:flex;overflow:hidden}
.sidein{flex:1;min-width:0;overflow-y:auto;scrollbar-width:none;padding:22px 22px 14px;display:flex;flex-direction:column;gap:20px}
.sidein::-webkit-scrollbar{display:none}
.railtop{display:flex;align-items:center;justify-content:space-between;gap:12px}
.brand{display:block;border-radius:8px}
.brand img{height:30px;display:block;filter:var(--logo)}
.ver{font-family:var(--mono);font-size:13px;padding:0 10px;line-height:24px;border-radius:99px;background:var(--chip);color:var(--ink2);white-space:nowrap}
.proj,.railsub{font-size:15px;color:var(--ink3);overflow-wrap:anywhere}
.railnum{font-size:64px;font-weight:300;letter-spacing:-.03em;line-height:1.05;white-space:nowrap}
.railnum b{font-weight:300}
.railneed{display:flex;align-items:center;gap:12px;min-height:44px;padding:12px 14px;border-radius:var(--r2);text-decoration:none}
.railneed b{display:block;font-weight:500}
.railneed span span{font-size:13px;color:var(--ink3)}
.phases{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.phase{display:flex;flex-direction:column;padding:12px 14px;border-radius:var(--r2);background:var(--well);font-size:17px;font-weight:500;text-transform:capitalize;min-width:0;overflow:hidden;text-overflow:ellipsis}
.phase::before{content:attr(data-k);font-size:13px;font-weight:400;color:var(--ink3);text-transform:none}
.phase.apstop{color:var(--you)}.phase.ap{color:var(--ok)}
.railsec{display:flex;flex-direction:column;gap:8px}
.railsec h2{font-size:17px;font-weight:500;letter-spacing:0}
.railfoot{margin-top:auto;display:flex;align-items:center;gap:8px}
.railtop{position:relative}.railtop .ver{margin-left:auto}
.keyd>summary{list-style:none;cursor:pointer;user-select:none;position:relative;width:32px;height:32px;border-radius:50%;display:grid;place-items:center;font-size:15px;font-weight:500;color:var(--ink);background:var(--well)}
.keyd>summary::-webkit-details-marker{display:none}.keyd>summary::after{content:"";position:absolute;inset:-6px}.keyd>summary:hover{background:var(--hover2)}
.keyd[open]>summary{background:var(--raised);box-shadow:var(--raisering)}
.keypop{position:absolute;left:0;right:0;top:calc(100% + 12px);z-index:6;padding:16px 16px 14px;border-radius:var(--r2);background:var(--card);box-shadow:var(--paneshadow),var(--shadow3);display:flex;flex-direction:column;gap:10px;font-size:14px;color:var(--ink2)}
.keypop h2{font-size:15px;font-weight:500;letter-spacing:0;color:var(--ink)}.keypop h2~h2{margin-top:6px}.keypop b{font-weight:500;color:var(--ink)}.keypop p{font-size:13px;color:var(--ink3)}.keypop code{font-size:12px}
.keyl{list-style:none;display:flex;flex-direction:column;gap:7px}.keyl li{display:flex;align-items:center;gap:10px;min-width:0}.keyl li>span:last-child{min-width:0;overflow-wrap:anywhere}.keyl .menv{flex:none}
.livebox{flex:1;display:flex;align-items:center;gap:12px;min-height:44px;padding:0 6px;border-radius:var(--r3);cursor:pointer;color:var(--ink2);user-select:none;white-space:nowrap}
.livebox input{position:absolute;opacity:0;pointer-events:none}
.livebox i{width:9px;height:9px;border-radius:50%;background:var(--ink4);flex:none}
.livebox input:checked+i{background:var(--oks);box-shadow:0 0 0 5px var(--okbg)}
.livebox.beat input:checked+i{animation:beat .9s ease}
.livebox:has(input:focus-visible){outline:2px solid var(--ink);outline-offset:2px}
@keyframes beat{30%{transform:scale(1.7)}}
@keyframes pulse{50%{opacity:.3}}
.iconbtn{width:44px;height:44px;border-radius:50%;border:0;background:var(--well);cursor:pointer;display:grid;place-items:center;color:var(--ink);flex:none}
.iconbtn:hover{background:var(--hover2)}
.iconbtn::before{content:"";width:18px;height:18px;background:currentColor;-webkit-mask:var(--ic-theme) center/contain no-repeat;mask:var(--ic-theme) center/contain no-repeat}
.stage{flex:1;min-width:0;display:flex;flex-direction:column;min-height:calc(100vh - 56px)}
/* the page ends at the dock: what scrolls behind it fades into the ground over the last stretch above it and is not
   seen under or below it. The fade is the ground itself, painted from the window like .bg, so there is no seam. */
.dockwrap{position:sticky;bottom:var(--dockb,20px);z-index:20;margin-top:64px}
.dockwrap::before{content:"";position:absolute;left:-14px;right:-14px;top:-64px;bottom:calc(-1 * var(--dockb,20px));z-index:-1;pointer-events:none;background:radial-gradient(900px 620px at 8% 0,var(--glow-a),transparent 70%),radial-gradient(820px 700px at 96% 220px,var(--glow-b),transparent 70%),radial-gradient(1000px 640px at 55% 100%,var(--glow-c),transparent 70%),var(--bg);background-attachment:fixed;-webkit-mask:linear-gradient(to bottom,transparent,#000 50px) no-repeat;mask:linear-gradient(to bottom,transparent,#000 50px) no-repeat}
.cut-down{-webkit-mask:linear-gradient(to bottom,#000 calc(100% - 84px),transparent calc(100% - 14px));mask:linear-gradient(to bottom,#000 calc(100% - 84px),transparent calc(100% - 14px))}
#snav{display:flex;gap:4px;padding:6px;border-radius:22px;background:var(--sheet)}
/* where something is cut off, a pair of arrows at its bottom edge says so and moves it a screen at a time */
.cues{position:absolute;left:0;right:0;bottom:12px;z-index:3;display:flex;justify-content:center;gap:8px;pointer-events:none}
.dockwrap>.cues{bottom:calc(100% + 10px)}
.cues button{pointer-events:auto;width:44px;height:44px;border-radius:50%;border:0;cursor:pointer;display:grid;place-items:center;color:var(--ink);background:var(--sheet);box-shadow:var(--paneshadow),0 10px 24px -12px rgba(0,0,0,.5);-webkit-backdrop-filter:blur(20px);backdrop-filter:blur(20px)}
.cues button:hover{filter:brightness(1.12)}
.cues button::before{content:"";width:18px;height:18px;background:currentColor;-webkit-mask:var(--ic-down) center/contain no-repeat;mask:var(--ic-down) center/contain no-repeat}
.cues button[data-cue="up"]::before{transform:rotate(180deg)}
#snav>*{flex:1 1 0;min-width:0;min-height:44px;display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:0 8px;border:0;border-radius:var(--r2);background:none;font-size:15px;color:var(--ink);text-decoration:none;white-space:nowrap;cursor:pointer;transition:background .15s}
#snav>*:hover{background:var(--hover2)}
#snav a.on{background:var(--raised);box-shadow:var(--raisering);font-weight:500}
.searchbtn{color:var(--ink3)}
.searchbtn::before{content:"";flex:none;width:17px;height:17px;background:currentColor;-webkit-mask:var(--ic-search) center/contain no-repeat;mask:var(--ic-search) center/contain no-repeat}
.searchbtn kbd{display:none}
kbd{font-family:var(--font);font-size:13px;color:var(--ink3);background:var(--chip);border-radius:7px;padding:2px 7px}
.k{font-size:13px;font-weight:400;font-variant-numeric:tabular-nums;color:var(--ink3)}
.k:empty{display:none}
.k.warnk,.warnk{color:var(--accent)}
#snav a[data-g="home"] .k.warnk{color:var(--c-onlit);background:var(--c-lit);border-radius:99px;min-width:22px;padding:0 6px;line-height:22px;text-align:center}
.tabs{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 20px}
.tabs a{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:0 16px;border-radius:var(--r3);color:var(--ink);text-decoration:none;white-space:nowrap;transition:background .15s}
.tabs a:hover{background:var(--hover2)}
.tabs a.on{background:var(--raised);box-shadow:var(--raisering);font-weight:500}
main.wrap{flex:1}
.foot{margin:40px 4px 0;font-size:13px;color:var(--ink3)}
.foot b{font-weight:500;color:var(--ink2)}
section.page[hidden]{display:none}
section.page{animation:pagein .22s var(--ease)}
@keyframes pagein{from{opacity:0;transform:translateY(6px)}}
.phead{display:flex;align-items:baseline;gap:6px 14px;flex-wrap:wrap;margin:0 4px 16px}
.phead h2{font-size:36px;font-weight:300;letter-spacing:-.02em;line-height:1.15}
.phead .mut{font-size:15px}
/* under tabs the tab already names the page: the heading stays for screen readers, the sentence leads */
.tabs:not([hidden])~main .phead h2{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.h3s{margin:28px 4px 14px;font-size:22px;font-weight:400} .phead+.h3s{margin-top:8px}
.h3s .mut{font-size:13px;margin-left:6px}
.tl{font-size:22px;font-weight:400;margin:0 4px;display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.tl a{text-decoration:none} .tl a:hover{text-decoration:underline}
/* ---- surfaces ---- */
.panel{padding:22px;display:flex;flex-direction:column;gap:14px}
.panel>h3{font-size:13px;font-weight:400;color:var(--ink3);letter-spacing:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.panel>h3 a{text-decoration:none;color:var(--ink)} .panel>h3 a:hover{text-decoration:underline}
.panel h4{font-size:13px;font-weight:400;color:var(--ink3);margin:4px 0 -6px;letter-spacing:0}
.footnote{font-size:13px;color:var(--ink3)}
.pill{display:inline-flex;align-items:center;font-size:13px;border-radius:99px;padding:0 10px;line-height:24px;white-space:nowrap;color:var(--ink2);background:var(--chip);vertical-align:1px}
.pill[data-t="you"]{color:var(--c-onlit);background:var(--c-lit)}
.pill[data-t="rec"]{background:none;padding:0;color:var(--ink3)}
.pill.ok,.bdg.ok{color:var(--ok);background:var(--okbg)}.pill.run{color:var(--run);background:var(--runbg)}.pill.you,.bdg.warn{color:var(--you);background:var(--youbg)}.pill.bad,.bdg.bad{color:var(--bad);background:var(--badbg)}.pill.off{color:var(--ink3)}
.pill.ok::before,.pill.run::before,.pill.you::before,.pill.bad::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor;margin-right:7px}
.c-ok{color:var(--ok)}.c-run{color:var(--run)}.c-you{color:var(--you)}.c-bad{color:var(--bad)}
.dotc{width:9px;height:9px;border-radius:50%;flex:none;align-self:center;background:var(--ink4)}.dotc.ok{background:var(--oks)}.dotc.run{background:var(--runs)}.dotc.you{background:var(--yous)}.dotc.bad{background:var(--bads)}
.ok{color:var(--ink3)} .warn{color:var(--accent)} .bad{color:var(--danger)}
.pbar{height:6px;border-radius:99px;background:var(--track);overflow:hidden;display:block}
.pbar i{display:block;height:100%;border-radius:99px;background:var(--oks)}
/* the same bar split by state: closed, running, waiting on you, failed, the rest */
.sbar{display:flex;gap:2px;height:6px;border-radius:99px;overflow:hidden;background:var(--track)}.sbar i{display:block;height:100%}
.sbar .ok{background:var(--oks)}.sbar .run{background:var(--runs)}.sbar .you{background:var(--yous)}.sbar .bad{background:var(--bads)}
.side .railsub~.sbar{margin-top:10px}.railbrk{font-size:13px;color:var(--ink3);margin-top:6px}
.envrow{display:flex;align-items:baseline;gap:8px;min-height:28px;font-size:14px}.envrow b{font-weight:500;flex:0 0 88px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.envrow a{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-decoration:none;font-family:var(--mono);font-size:13px}
/* ---- home ---- */
.hero{margin:0 4px 20px}
.needsyou .glyph{display:none}
.needsyou h3{font-size:clamp(28px,3vw,40px);font-weight:300;letter-spacing:-.02em;line-height:1.1}
.needsyou p{font-size:16px;color:var(--ink3);margin-top:10px;max-width:72ch}
.needs{display:flex;flex-direction:column;gap:14px}
.cnt{display:inline-block;min-width:22px;text-align:center;font-size:13px;font-weight:500;border-radius:99px;padding:0 6px;line-height:22px;align-self:center}
.nlist{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(400px,100%),1fr));gap:14px;align-items:start}
.ncard{padding:24px;display:flex;flex-direction:column;gap:14px}
.ncard h3{font-size:13px;font-weight:400;color:var(--ink3);letter-spacing:0;line-height:1.6;display:flex;align-items:center;gap:4px 8px;flex-wrap:wrap}
.ncard h3 a{font-family:var(--mono);color:var(--ink);text-decoration:none;background:var(--chip);border-radius:7px;padding:1px 8px}
.ncard h3 .mut{color:var(--ink3)}
.nk{font-weight:500;color:var(--ink)}
.ncard.claude .nk{display:inline-flex;align-items:center;gap:10px;color:var(--accent)}
.ncard.claude .nk::before{content:"";width:9px;height:9px;border-radius:50%;background:var(--accent)}
.ncard blockquote{font-size:24px;font-weight:500;letter-spacing:-.02em;line-height:1.2;max-width:34ch;text-wrap:pretty}
.ncard.claude blockquote{font-size:20px}
.ncard>div:not([class]){font-size:15px;line-height:2.2}
.nopts{display:flex;flex-direction:column;gap:10px}
.nopt{display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px}
.nlab{flex:1 1 200px;min-width:0} .nlab b{font-weight:500;margin-right:2px}
.nsay{margin-left:auto}
.nalt{flex-basis:100%;font-size:13px;color:var(--ink3);min-width:0}
.nalt code.copyable{display:inline;white-space:normal;overflow-wrap:anywhere;box-shadow:none;background:none;color:var(--ink3);padding:0 4px;line-height:32px;text-decoration:underline;text-decoration-color:var(--line3);text-underline-offset:3px}
.nalt code.copyable::before{display:none}
.nalt code.copyable:hover{color:var(--ink)}
.nhow{font-size:15px;color:var(--ink2);display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px}
.nempty{display:flex;flex-direction:column;gap:4px;padding:22px 24px}
.nempty b{font-size:19px;font-weight:500;display:flex;align-items:center;gap:12px}
.nempty b::before{content:"";width:18px;height:18px;flex:none;background:currentColor;-webkit-mask:var(--ic-check) center/contain no-repeat;mask:var(--ic-check) center/contain no-repeat}
.notes{list-style:none;display:flex;flex-direction:column;gap:6px;font-size:13px;color:var(--ink2)}
.notes li{padding:10px 14px;border-radius:var(--r3);background:var(--well)}
.notes li::before{content:"Queued for the next brief";display:block;color:var(--ink3)}
/* anything you can copy is a button: the text, a copy mark, a tick once it is on the clipboard */
code.copyable{display:inline-flex;align-items:center;gap:10px;flex-direction:row-reverse;min-height:44px;max-width:100%;cursor:pointer;border-radius:var(--r3);background:var(--chip);color:var(--ink);padding:2px 14px;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;vertical-align:middle;transition:background .15s}
code.copyable::before{content:"";flex:none;width:15px;height:15px;background:currentColor;-webkit-mask:var(--ic-copy) center/contain no-repeat;mask:var(--ic-copy) center/contain no-repeat}
code.copyable:hover{background:var(--hover2)}
code.copyable.say,.nopt.rec code.copyable.say{background:var(--solid);color:var(--onsolid);font-weight:500}
.ncard:not(.claude) .nopt:not(.rec) code.copyable.say{background:var(--chip);color:var(--ink);font-weight:400}
code.copyable.say:hover{filter:brightness(.94)}
code.copyable.copied::before{-webkit-mask-image:var(--ic-check);mask-image:var(--ic-check)}
code.copyable.copied{box-shadow:var(--raisering)}
code.copyable.cmd{white-space:pre-wrap;word-break:break-word;overflow:visible;padding-top:8px;padding-bottom:8px}
/* the active milestone, one tile per task: the solid one is yours */
.msec{display:flex;flex-direction:column;gap:14px;margin-top:28px}
.tiles{list-style:none;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(168px,100%),1fr));gap:14px}
.tile>a{min-height:124px;height:100%;padding:16px;display:flex;flex-direction:column;gap:2px;text-decoration:none;color:var(--ink);transition:filter .15s}
.tile>a:hover{filter:brightness(1.12)}
.tn{margin-top:auto;padding-top:14px;font-weight:500;line-height:1.25;overflow-wrap:anywhere}
.ts{font-size:13px;color:var(--ink3)} .ts b{font-family:var(--mono);font-weight:400;margin-right:6px} .ts i{font-style:normal}
.mk,.stripe{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;flex:none;border:1.5px solid var(--ink4)}
.mk::after,.stripe::after{content:"";display:block}
.t-run>a{background:linear-gradient(var(--well),var(--well)),var(--pane)}
.t-run .mk,details.icd[data-s="IN_PROGRESS"] .stripe{border-color:var(--runs)}
.t-run .mk::after,details.icd[data-s="IN_PROGRESS"] .stripe::after{width:8px;height:8px;border-radius:50%;background:var(--runs);animation:pulse 2s ease-in-out infinite}
.t-you .mk,.railneed .mk,details.icd[data-q="1"] .stripe{border:0;background:var(--ink)}
.t-you .mk::after,.railneed .mk::after,details.icd[data-q="1"] .stripe::after{width:8px;height:8px;border-radius:50%;background:var(--onsolid)}
.t-done>a{color:var(--ink3)}
.t-wait .mk,details.icd[data-s="BLOCKED"]:not([data-q="1"]) .stripe,details.icd[data-s="CANCELLED"] .stripe{border:0;background:var(--chip)}
.t-done .mk,details.icd[data-s="DONE"] .stripe{border:0;background:var(--okbg);color:var(--ok)}
.t-bad .mk,details.icd[data-f="1"]:not([data-q="1"]) .stripe{border:0;background:var(--badbg);color:var(--bad)}
.t-bad .mk::after,details.icd[data-f="1"]:not([data-q="1"]) .stripe::after{content:"!";width:auto;height:auto;border:0;font-size:14px;font-weight:600;line-height:1}
.t-bad .ts{color:var(--bad)}
.tile>a{position:relative}.tp{position:absolute;top:17px;right:14px}
.t-done .mk::after,details.icd[data-s="DONE"] .stripe::after{width:14px;height:14px;background:currentColor;-webkit-mask:var(--ic-check) center/contain no-repeat;mask:var(--ic-check) center/contain no-repeat}
.t-wait .mk::after,details.icd[data-s="BLOCKED"]:not([data-q="1"]) .stripe::after{width:6px;height:10px;border-left:2px solid currentColor;border-right:2px solid currentColor}
details.icd[data-s="CANCELLED"] .stripe::after{width:10px;border-top:2px solid currentColor}
.t-more>a{background:none;box-shadow:inset 0 0 0 1px var(--line);-webkit-backdrop-filter:none;backdrop-filter:none}
.ovgrid{display:grid;grid-template-columns:minmax(0,1.7fr) minmax(0,1fr);gap:14px;align-items:start;margin-top:28px}
.ovgrid>*,.panel{min-width:0}
.duo{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr));gap:14px;align-items:stretch}
.feed{list-style:none;display:flex;flex-direction:column}
.feed li{display:grid;grid-template-columns:8px minmax(0,1fr) auto;gap:14px;align-items:baseline;padding:11px 0;border-bottom:1px solid var(--line2)}
.feed li:last-child{border-bottom:0;padding-bottom:0} .feed li:first-child{padding-top:0}
.feed i{width:7px;height:7px;border-radius:50%;background:var(--ink4);transform:translateY(-2px);justify-self:center}
.feed .t-good{font-weight:500} .feed .t-good i{background:var(--oks)}
.feed .t-bad i{background:var(--bads)} .feed .t-warn i{background:var(--yous)}
.feed time{font-size:13px;color:var(--ink3);font-variant-numeric:tabular-nums;white-space:nowrap}
.sw{margin-left:auto;width:9px;height:9px;border-radius:50%;background:var(--ink4)}
.sw.on{background:var(--ink);box-shadow:0 0 0 5px var(--track);animation:pulse 2s ease-in-out infinite}
/* before it ships: the gate, step by step */
.gsteps{list-style:none;display:flex;flex-direction:column;gap:8px}
.gsteps li{display:grid;grid-template-columns:26px minmax(0,1fr);gap:0 12px;align-items:center;padding:10px 14px;border-radius:var(--r2);background:var(--well)}
.gsteps i{grid-row:1/3;width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-style:normal;font-size:12px;border:1.5px solid var(--ink4);color:transparent}
.gsteps b{font-weight:500} .gsteps span{color:var(--ink3);font-size:13px;min-width:0}
.gsteps .g-ok i{border:0;background:var(--okbg);color:var(--ok);font-size:0}
.gsteps .g-bad i{border:0;background:var(--danger);color:var(--ondanger)} .gsteps .g-bad span{color:var(--danger)}
.gsteps .g-now i,.gsteps .g-run i{border-color:var(--runs)}
.gsteps .g-now i::after,.gsteps .g-run i::after,.gsteps .g-you i::after,.gsteps .g-warn i::after{content:"";width:8px;height:8px;border-radius:50%;background:var(--runs)}
.gsteps .g-you i::after,.gsteps .g-warn i::after{background:var(--yous)}
.gsteps .g-run i::after{animation:pulse 1.6s ease-in-out infinite}
.gsteps .g-you i,.gsteps .g-warn i{border:0;background:var(--youbg)} .gsteps .g-you span,.gsteps .g-warn span{color:var(--you)}
.gsteps .g-ok i{position:relative}
.gsteps .g-ok i::before{content:"";position:absolute;inset:0;margin:auto;width:14px;height:14px;background:currentColor;-webkit-mask:var(--ic-check) center/contain no-repeat;mask:var(--ic-check) center/contain no-repeat}
/* in the rail the gate is one line per step */
.side .gsteps{gap:0}.side .gsteps li{grid-template-columns:26px auto minmax(0,1fr);gap:0 10px;padding:4px 0;background:none;border-radius:0}.side .gsteps i{grid-row:auto}.side .gsteps span{text-align:right}
/* ---- charts ---- */
#milestone>h3 a{font-size:19px;font-weight:500;letter-spacing:-.01em}
.flow{display:flex;flex-wrap:wrap;align-items:center;gap:24px}
.ring{width:136px;height:136px;flex:none}
.ring circle{fill:none;stroke-width:10;stroke-linecap:round;stroke:var(--track)}
.ring .f-done{stroke:var(--oks)}
.ring .f-review,.ring .f-verify,.ring .f-test,.ring .f-implement,.ring .f-prepare,.ring .f-cto,.ring .f-brief{stroke:var(--runs)}
.ring .f-blocked{stroke:var(--yous)}
.ring .rn{font-size:38px;font-weight:300;letter-spacing:-.03em;fill:var(--ink);font-variant-numeric:tabular-nums}
.ring .rl{font-size:12px;fill:var(--ink3)}
.flowkey{list-style:none;display:flex;flex-direction:column;gap:7px;font-size:14px;min-width:0}
.flowkey span{display:inline-flex;align-items:center;gap:10px;white-space:nowrap}
.flowkey i{width:9px;height:9px;border-radius:50%;display:block;background:var(--runs)}
.flowkey b{font-weight:500}
.flowkey .f-done i{background:var(--oks)} .flowkey .f-blocked i{background:var(--yous)} .flowkey .f-todo i{background:var(--track)}
.msfacts{display:flex;flex-direction:column;gap:12px;border-top:1px solid var(--line2);padding-top:14px}
.msfacts>div{display:grid;grid-template-columns:104px minmax(0,1fr);gap:12px;font-size:14px}
.msfacts dt{color:var(--ink3);font-size:13px} .msfacts dd b{font-weight:500}
.msfacts .pbar,.msfacts .sbar{margin-top:8px}
.actnum{display:flex;align-items:center;gap:14px;font-size:13px;color:var(--ink3)}
.actnum .pill{margin-left:auto}
.actnum b{font-size:44px;font-weight:300;letter-spacing:-.03em;line-height:1;color:var(--ink)}
.bars{display:flex;align-items:flex-end;gap:5px;height:76px;margin-top:auto}
.bars i{flex:1;height:var(--h);min-height:5px;border-radius:99px;background:var(--oks);opacity:.55}
.bars i.z{background:var(--track);opacity:1} .bars i.now{opacity:1}
.barsx{display:flex;justify-content:space-between;font-size:13px;color:var(--ink3)}
/* ---- plan ---- */
.workbar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:0 0 12px}
.filter{flex:1;min-width:200px;max-width:460px;font:inherit;height:52px;padding:0 16px;border:0;border-radius:var(--r2);color:var(--ink);outline:none}
.filter::placeholder{color:var(--ink3)}
.filter:focus{box-shadow:var(--paneshadow),inset 0 0 0 1.5px var(--ink3)}
.seg{display:flex;flex-wrap:wrap;gap:4px;padding:4px;border-radius:var(--r2)}
.seg button{min-height:44px;padding:0 16px;border:0;border-radius:var(--r3);background:none;color:var(--ink);cursor:pointer;white-space:nowrap;transition:background .15s}
.seg button:hover{background:var(--hover2)}
.seg button.on{background:var(--raised);box-shadow:var(--raisering);font-weight:500}
.seg button[data-f="needs"]::before,.seg button[data-f="active"]::before,.seg button[data-f="done"]::before{content:"";display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:8px;background:var(--yous)}
.seg button[data-f="active"]::before{background:var(--runs)}.seg button[data-f="done"]::before{background:var(--oks)}
#wgenv button::before{content:"";display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:8px;border:1.5px solid var(--ink4);box-sizing:border-box}#wgenv button.on::before{border:0;background:var(--oks)}
.wbreak{flex-basis:100%;height:0;margin-top:-10px}
.seg button .n{font-size:13px;font-weight:400;color:var(--ink3);margin-left:8px;font-variant-numeric:tabular-nums}
.ghost{min-height:52px;padding:0 18px;border:0;border-radius:var(--r2);color:var(--ink);cursor:pointer;margin-left:auto;white-space:nowrap}
.ghost[aria-pressed="true"]{background:var(--raised);box-shadow:var(--raisering);font-weight:500}
.compfilter{display:inline-flex;align-items:center;gap:6px;font-size:13px;background:var(--chip);border-radius:var(--r3);padding:0 6px 0 14px;height:44px}
.compfilter button{border:0;background:none;color:inherit;cursor:pointer;width:36px;height:36px;border-radius:8px}
.noresult{color:var(--ink3);padding:24px 4px}
.relh{margin:24px 4px 12px;font-size:15px;font-weight:500;display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;letter-spacing:0}
.relh .mut{font-size:15px}
.vtag{display:inline-block;font-size:13px;font-weight:400;color:var(--ink3);font-family:var(--mono)}
.vlab{font-weight:400;color:var(--ink3);margin-right:8px} .vlab i{font-style:normal}
details.sec{margin:14px 0 0;scroll-margin-top:40px}
details.sec>summary{cursor:pointer;user-select:none;list-style:none;display:flex;align-items:baseline;gap:10px}
details.sec>summary::-webkit-details-marker{display:none}
details.sec>summary::before{content:"";flex:none;width:7px;height:7px;border-right:1.6px solid var(--ink2);border-bottom:1.6px solid var(--ink2);transform:rotate(-45deg);transition:transform .2s var(--ease);align-self:center;margin:0 4px}
details.sec[open]>summary::before{transform:rotate(45deg) translate(-2px,-2px)}
details.sec.sub{margin:12px 0 0;overflow:hidden}
/* a milestone header reads across in fixed columns, so a page of them reads down as a table */
details.sec.sub>summary,.mhead{display:grid;grid-template-columns:16px 46px minmax(0,1fr) 184px auto 62px 88px 176px;gap:0 14px;align-items:center}
details.sec.sub>summary{min-height:60px;padding:8px 20px;color:var(--ink3)}
details.sec.sub>summary>*{grid-row:1}
details.sec.sub>summary::before{grid-column:1;margin:0 4px}
.mhead{padding:0 20px;margin:12px 0 -4px;font-size:13px;color:var(--ink3)}.mhead>:nth-child(1){grid-column:3}.mhead>:nth-child(4),.mhead>:last-child{text-align:right}
.vtag{grid-column:2}.mname{grid-column:3;min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;line-height:1.3}
.mname code{background:none;padding:0;color:var(--ink3);margin-right:8px}.mname b{font-weight:500;color:var(--ink);font-size:16px}
.mstat{grid-column:4;display:flex;align-items:center;gap:8px;flex-wrap:wrap}.mopen{font-size:13px;color:var(--you);white-space:nowrap}
.menv{grid-column:5;display:inline-flex;gap:4px}.menv i{width:24px;height:24px;border-radius:50%;display:grid;place-items:center;font-style:normal;font-size:11px;font-weight:600;border:1.5px solid var(--ink4);color:var(--ink3)}.menv i.on{border:0;background:var(--oks);color:var(--on)}.menv i.unk{border-style:dashed}
.mpr{grid-column:7;font-family:var(--mono);font-size:13px;color:var(--ink2);background:var(--chip);border-radius:99px;padding:0 10px;line-height:24px;text-decoration:none;white-space:nowrap;justify-self:start}.mpr:hover{background:var(--hover2)}
.mpr.ok{color:var(--ok);background:var(--okbg)}.mpr.ok::before{content:"";display:inline-block;width:11px;height:11px;margin-right:5px;vertical-align:-1px;background:currentColor;-webkit-mask:var(--ic-check) center/contain no-repeat;mask:var(--ic-check) center/contain no-repeat}
.mcount{grid-column:3;grid-row:2!important}.mcount:empty{display:none}
details.sec.sub>summary>.mut[title^="git log"]{display:none}
.mprog{grid-column:8;display:flex;align-items:center;justify-content:flex-end;gap:14px}
.mprog .pbar,.mprog .sbar{width:90px;flex:none} .mprog .mut{min-width:64px;text-align:right}
.grow{grid-column:6;text-align:right;white-space:nowrap}
.mcount{font-size:13px;color:var(--ink3)}
.mgb{padding:0 6px 6px;display:flex;flex-direction:column}
summary.irow{display:grid;grid-template-columns:26px 84px minmax(0,1fr) auto;gap:0 14px;align-items:center;padding:6px 14px;cursor:pointer;user-select:none;list-style:none;min-height:52px;border-radius:14px;transition:background .12s}
summary.irow::-webkit-details-marker{display:none}
summary.irow:hover{background:var(--hover)}
details.icd.cur:not([data-q="1"])>summary.irow,details.icd[open]:not([data-q="1"])>summary.irow{background:var(--raised);box-shadow:var(--raisering)}
details.icd[data-q="1"].cur>summary.irow{outline:2px solid var(--c-lit);outline-offset:2px}
details.icd[data-q="1"]>summary.irow:hover{filter:brightness(.97)}
details.icd[data-s="DONE"] .tt,details.icd[data-s="CANCELLED"] .tt{color:var(--ink3);font-weight:400}
details.icd[data-s="CANCELLED"] .tt{text-decoration:line-through}
.iid{font-family:var(--mono);font-size:13px;color:var(--ink3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
summary.irow .iid .vlab{display:none}
.itt{padding:4px 0;display:flex;align-items:center;gap:2px 8px;flex-wrap:wrap;min-width:0}
.tt{font-weight:500}
.itt .sub,.itt .warnv,.warnv{font-size:13px;color:var(--ink3);flex-basis:100%}
.itt .warnv,.warnv{color:var(--accent)}
.dot-open{display:none}
.imeta{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--ink3);justify-content:flex-end;font-variant-numeric:tabular-nums;white-space:nowrap}
summary.irow .imeta .st{display:none}
.imeta .stg{font-weight:400}
details.icd[data-s="IN_PROGRESS"] .imeta .stg{color:var(--run);background:var(--runbg);border-radius:99px;padding:0 10px;line-height:24px}
details.icd[data-f="1"]:not([data-q="1"]) .imeta .stg{color:var(--bad)}
.st{font-size:13px;border-radius:99px;padding:0 10px;line-height:24px;white-space:nowrap;background:var(--chip);color:var(--ink2);text-transform:lowercase}
.st.s-block{color:var(--accent)}
.cchip{display:inline-flex;align-items:center;gap:5px;font-size:13px;font-weight:400;border-radius:7px;padding:0 8px;line-height:24px;background:var(--chip);color:var(--ink3);white-space:nowrap}
button.cchip{border:0;cursor:pointer}
button.cchip:hover{color:var(--ink)}
.docopen{cursor:pointer}
.icdb{margin:4px 0 8px;border-radius:var(--r2);background:var(--well);padding:18px 20px;font-size:14px;color:var(--ink2)}
.icdb h4,.docbody.task h4{font-size:13px;font-weight:400;color:var(--ink3);margin:0 0 8px;letter-spacing:0}
.icdb h4+h4,.dgrid h4:not(:first-child){margin-top:18px}
.dgrid{display:grid;grid-template-columns:1.25fr 1fr;gap:24px}
.crit{list-style:none;display:flex;flex-direction:column;gap:8px;font-size:15px}
.crit li{display:flex;gap:12px;align-items:center;padding:10px 14px;border-radius:var(--r2);background:var(--well)}
.crit .ck{flex:none;width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-size:12px;border:1.5px solid var(--ink4);color:transparent}
.ck.ok{border:0;background:var(--chip);color:var(--ink)} .ck.no{border:0;background:var(--danger);color:var(--ondanger)}
.kv{display:flex;flex-direction:column;gap:8px;font-size:14px}
.kv .row{display:flex;gap:14px}
.kv .k{flex:none;width:104px;color:var(--ink3);font-size:13px;padding-top:1px}
.kv .vl{min-width:0;word-break:break-word}
.dsp{list-style:none;display:flex;flex-direction:column;gap:6px;font-size:14px}
.dsp li{display:flex;gap:12px;align-items:baseline}
.dsp .t{color:var(--ink3);font-size:13px;flex:none;width:92px;font-family:var(--mono)}
.briefbtn{display:inline-flex;align-items:center;gap:8px;margin-top:18px;min-height:44px;font-weight:500;color:var(--ink);border:0;background:var(--chip);border-radius:var(--r3);padding:0 16px;cursor:pointer;text-align:left}
.briefbtn:hover{background:var(--hover2)}
.obj{margin-top:14px} .obj b{font-weight:400;font-size:13px;color:var(--ink3);margin-right:8px}
.design{margin-bottom:16px} .design>h4{margin-bottom:10px}
.dpair{display:grid;grid-template-columns:1fr 1fr;gap:12px;max-width:640px}
.dpair a{display:block} .dpair img{width:100%;max-height:170px;object-fit:cover;object-position:top;border-radius:12px;background:#fff;display:block}
.dpair span{display:block;font-size:13px;color:var(--ink3);margin-top:6px}
.dmiss{border:1px dashed var(--line3);border-radius:12px;display:grid;place-items:center;min-height:80px;font-size:13px;color:var(--ink3);padding:10px;text-align:center}
details.icd.flash>summary,details.sec.sub.flash>summary,.flash{animation:flash 1.6s ease}
@keyframes flash{0%,40%{background:var(--hover2)}100%{background:transparent}}
/* ---- side panels: a task, a document ---- */
.docscrim{position:fixed;inset:0;background:var(--scrim);opacity:0;pointer-events:none;transition:opacity .2s;z-index:40}
.docscrim.on{opacity:1;pointer-events:auto}
#docscrim{z-index:44}
.docpanel{position:fixed;top:28px;right:28px;bottom:28px;width:min(760px,calc(100vw - 56px));background:var(--sheet);border-radius:28px;box-shadow:var(--paneshadow),var(--shadow3);-webkit-backdrop-filter:blur(30px);backdrop-filter:blur(30px);transform:translateX(calc(100% + 56px));transition:transform .28s var(--ease),visibility .28s;z-index:41;display:flex;flex-direction:column;overflow:hidden;visibility:hidden}
.docpanel.on{transform:none;visibility:visible}
#taskpanel{width:min(420px,calc(100vw - 56px))} #docpanel{z-index:45}
/* on a wide screen a task opens beside the list, which moves over and stays usable: click another row to switch */
@media (min-width:941px){#taskscrim{display:none}}
@media (min-width:1181px){.shell:has(~ #taskpanel.on) .stage{padding-right:444px}}
.dochead{flex:none;padding:22px 22px 14px;display:flex;flex-direction:column-reverse;gap:14px}
.dochead>div:first-child{min-width:0}
.dochead h3{font-size:24px;font-weight:500;letter-spacing:-.02em;line-height:1.2}
.dochead .p{font-family:var(--mono);font-size:13px;color:var(--ink3);margin-top:6px;word-break:break-all}
#taskmeta{font-family:var(--font);word-break:normal;display:flex;gap:4px 10px;align-items:center;flex-wrap:wrap;font-variant-numeric:tabular-nums}
.docacts{display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:flex-end}
.docbtn{display:inline-flex;align-items:center;justify-content:center;min-width:44px;height:44px;font-size:14px;color:var(--ink);background:var(--well);border:0;border-radius:22px;padding:0 14px;cursor:pointer;text-decoration:none;white-space:nowrap}
.docbtn:hover{background:var(--hover2)}
.docbtn:disabled{opacity:.35;cursor:default}
.docbody{flex:1;overflow-y:auto;padding:8px 24px 76px;font-size:15px;line-height:1.6;color:var(--ink2)}
.docbody h1{font-size:22px;margin:0 0 12px;color:var(--ink)}
.docbody h2{font-size:19px;font-weight:500;margin:26px 0 8px;color:var(--ink)}
.docbody h3{font-size:16px;margin:20px 0 6px;color:var(--ink)}
.docbody h4{font-size:15px;margin:16px 0 6px}
.docbody p{margin:10px 0}
.docbody ul,.docbody ol{margin:10px 0 10px 22px}
.docbody li{margin:4px 0}
.docbody pre,.gcard pre{background:var(--well);border-radius:var(--r3);padding:14px 16px;overflow-x:auto;margin:12px 0}
.docbody pre code,.gcard pre code{background:none;padding:0;line-height:1.6}
.docbody blockquote{border-left:2px solid var(--line3);margin:12px 0;padding:2px 0 2px 16px}
.docbody hr{border:0;border-top:1px solid var(--line);margin:20px 0}
.docbody table{margin:12px 0;font-size:14px}
.docbody a{word-break:break-word}
/* a task read on its own: what it is for first, then the checks, then the record */
.docbody.task{font-size:14px;line-height:1.45}
.docbody.task .icdb{background:none;margin:0;padding:0;display:flex;flex-direction:column;gap:22px}
.docbody.task .obj{order:-1;margin:0;font-size:16px;color:var(--ink)}
.docbody.task .obj b{display:block;margin:0 0 4px}
.docbody.task .dgrid{grid-template-columns:minmax(0,1fr);gap:22px}
.docbody.task ul{margin:0} .docbody.task li{margin:0} .docbody.task p{margin:0}
.docbody.task .tsub{padding:12px 14px;border-radius:var(--r2);background:var(--accsoft);color:var(--ink);font-size:15px;margin-bottom:18px}
.docmiss{color:var(--ink3)}
/* ---- search ---- */
.pal{position:fixed;inset:0;z-index:60;background:var(--scrim);display:flex;justify-content:center;align-items:flex-start;padding:12vh 16px 0}
.palbox{width:min(680px,100%);background:var(--sheet);border-radius:24px;box-shadow:var(--paneshadow),var(--shadow3);-webkit-backdrop-filter:blur(30px);backdrop-filter:blur(30px);overflow:hidden;animation:pagein .18s var(--ease)}
#palq{width:100%;border:0;outline:0;background:none;font:inherit;font-size:17px;color:var(--ink);padding:0 20px;height:60px;border-bottom:1px solid var(--line)}
#palq::placeholder{color:var(--ink3)}
#pallist{list-style:none;max-height:min(52vh,460px);overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:2px}
#pallist li{display:grid;grid-template-columns:84px minmax(0,1fr) auto;gap:14px;align-items:center;min-height:52px;padding:0 14px;border-radius:14px;cursor:pointer}
#pallist li.on{background:var(--raised);box-shadow:var(--raisering)}
#pallist li>i{font-style:normal;font-size:13px;color:var(--ink3)}
#pallist li>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pallist li>span code{margin-right:10px;background:none;padding:0;color:var(--ink3)}
#pallist li>em{font-style:normal;font-size:13px;color:var(--ink3);white-space:nowrap;text-transform:lowercase}
#pallist .palnone{display:block;color:var(--ink3);cursor:default;padding:16px 14px}
.palfoot{padding:12px 20px;border-top:1px solid var(--line);font-size:13px;color:var(--ink3);display:flex;gap:6px 20px;flex-wrap:wrap}
.toast{position:fixed;left:50%;bottom:92px;transform:translate(-50%,20px);opacity:0;pointer-events:none;z-index:70;font-weight:500;padding:0 20px;line-height:44px;border-radius:99px;transition:opacity .2s,transform .2s var(--ease);max-width:min(560px,90vw);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.toast.on{opacity:1;transform:translate(-50%,0)}
/* ---- insights ---- */
.pacestrip{padding:22px;display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:24px 28px;align-items:start}
.pacestrip+.pacestrip{margin-top:14px}
.pacestrip>div{min-width:0}
.pk{font-size:13px;color:var(--ink3);text-transform:lowercase;margin-bottom:4px}
.pk::first-letter{text-transform:uppercase}
.pacestrip .pv{font-weight:300;font-size:36px;line-height:1.15;letter-spacing:-.03em;font-variant-numeric:tabular-nums;text-align:left;color:var(--ink)!important}
.pacestrip .pv.good{color:var(--ok)!important}.pacestrip .pv.watch{color:var(--you)!important}.pacestrip .pv.low{color:var(--bad)!important}
.pacestrip .pv small{display:block;font-size:13px;line-height:1.4;color:var(--ink3);font-weight:400;letter-spacing:0;margin-top:4px}
.pacestrip .pv i{font-style:normal;color:var(--ink3)}
.pacestrip .pv span[style]{font-size:13px!important;font-weight:400;letter-spacing:0;color:var(--ink2);line-height:1.5;display:block}
.pdiv{display:none}
.pnote{grid-column:1/-1;font-size:13px;color:var(--ink3);line-height:1.6;max-width:none!important;padding-top:14px;border-top:1px solid var(--line2);margin:0!important}
.insec{margin-top:14px}
details.pnote>summary{cursor:pointer;list-style:none;color:var(--ink2);min-height:44px;display:flex;align-items:center}
details.pnote>summary::-webkit-details-marker{display:none}
details.pnote>summary::before{content:"+";display:inline-block;width:16px;color:var(--ink3)}
details.pnote[open]>summary::before{content:"–"}
.prows{display:flex;flex-direction:column;margin:-6px 0}
.prow{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,2fr) 56px;gap:16px;align-items:center;padding:12px 10px;margin:0 -10px;border-bottom:1px solid var(--line2);border-radius:14px;text-decoration:none}
.prow:last-child{border-bottom:0}
.prow:hover{background:var(--hover)}
.plab b{font-weight:400;font-family:var(--mono);font-size:13px;color:var(--ink3)}
.plab .mut{color:var(--ink);font-size:15px}
.pstack{display:flex;flex-direction:column;gap:6px;min-width:0}
.prow .pbar{display:flex;gap:3px;height:8px;border-radius:0;background:none;overflow:visible}
.prow .pbar i{border-radius:99px;min-width:4px;background:var(--accent)}
.prow .pbar .o-plan{background:var(--ink4)}
.grew{color:var(--accent);font-weight:500}
.pv{text-align:right;font-weight:500}
.telgrid{display:grid;grid-template-columns:1.15fr 1fr;gap:14px;align-items:start}
.telgrid.one{grid-template-columns:1fr}
.hbar{display:grid;grid-template-columns:160px 1fr 110px;gap:14px;align-items:center}
.hbar .lab{font-family:var(--mono);font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hbar .tr{height:8px;border-radius:99px;background:var(--track);position:relative;overflow:hidden}
.hbar .tr i{position:absolute;top:0;bottom:0;background:var(--ink4)}
.hbar .tr i+i{background:var(--ink)}
.hbar .vv{font-size:13px;color:var(--ink3);text-align:right;font-variant-numeric:tabular-nums}
.legend{display:flex;gap:6px 18px;font-size:13px;color:var(--ink3);flex-wrap:wrap}
.legend i{width:9px;height:9px;border-radius:50%;display:inline-block;margin-right:8px;background:var(--ink4)}
.legend span+span i{background:var(--ink)}
.tokrow{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:12px;padding:10px 0;border-bottom:1px solid var(--line2);align-items:baseline}
.tokrow:last-child{border-bottom:0}
.tokrow b{font-variant-numeric:tabular-nums;font-weight:500} .tokrow .n{color:var(--ink3);font-size:13px}
.tokrow .m{color:var(--ink2);overflow:hidden;text-overflow:ellipsis}
.tokrow .m i{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:10px;background:var(--ink)!important}
.tokrow+.tokrow .m i{background:var(--ink4)!important}
.donutwrap{display:flex;gap:24px;align-items:center;flex-wrap:wrap}
.donutwrap svg text{fill:var(--ink)} .donutwrap svg text+text{fill:var(--ink3)}
.donutwrap svg circle:first-of-type{stroke:var(--ink)} .donutwrap svg circle:nth-of-type(2){stroke:var(--ink4)}
.usfilter{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:0 0 14px;font-size:13px}
.usfilter label{color:var(--ink3)}
.usfilter select{font:inherit;height:44px;padding:0 12px;border:0;border-radius:var(--r3);background:var(--chip);color:var(--ink)}
.usview+.usview,.usview>.panel+.panel,.usview>.pacestrip,.usview>.panel+.pacestrip{margin-top:14px}
tr[data-ms].sel td{background:var(--hover2)}
/* ---- product: architecture, screens, journal ---- */
.draftnote{color:var(--ink);background:var(--accsoft);border-radius:var(--r2);padding:12px 18px;margin-bottom:14px}
.archwrap{overflow-x:auto;border-radius:var(--r)}
.archcard{position:relative;padding:12px;display:flex;flex-direction:column;gap:34px;min-width:760px}
.archsvg{position:absolute;left:0;top:0;pointer-events:none;z-index:2;overflow:visible}
.lane{display:grid;grid-template-columns:110px minmax(0,1fr);gap:14px;align-items:center;background:var(--well);border-radius:var(--r2);padding:14px}
.lane.ext{background:none;border:1.5px dashed var(--line3)}
.lanehead b{display:block;font-size:13px;font-weight:400;color:var(--ink3);text-transform:lowercase} .lanehead b::first-letter{text-transform:uppercase}
.lanehead span{display:block;font-size:13px;color:var(--ink3);margin-top:2px}
.lanebody{display:grid;gap:18px 22px;align-items:stretch}
.acard{position:relative;z-index:3;text-align:left;background:var(--card);border:0;box-shadow:inset 0 0 0 1px var(--line);border-radius:var(--r2);padding:12px 14px;display:flex;flex-direction:column;gap:2px;cursor:pointer;width:100%;max-width:240px;justify-self:center;min-width:0;min-height:44px}
.acard:hover{box-shadow:inset 0 0 0 1px var(--line3)}
.acard.sel{box-shadow:inset 0 0 0 1.5px var(--ink)}
.acard.draft{box-shadow:none;outline:1.5px dashed var(--yous);outline-offset:-1.5px}
.acard b::after{content:"confirmed";float:right;margin-left:8px;font-size:12px;font-weight:400;border-radius:99px;padding:0 8px;line-height:20px;color:var(--ok);background:var(--okbg)}
.acard.draft b::after{content:"draft";color:var(--you);background:var(--youbg)}
.acard b{font-size:15px;font-weight:500;color:var(--ink)}
.acard .as{font-size:13px;color:var(--ink3);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.acard .ap{font-size:13px;color:var(--ink3);font-variant-numeric:tabular-nums}
.acard .ap em{font-style:normal;color:var(--ink)} .acard .ap i{font-style:normal;color:var(--accent)}
.aedge path{stroke:var(--ink4);stroke-width:1.2}
.aedge.planned path{stroke-dasharray:5 4}
.aedge.hl path{stroke:var(--ink);stroke-width:1.8}
.aedge text{font-size:12px;fill:var(--ink2);font-family:inherit}
.aedge.hl text{fill:var(--ink);font-weight:500}
.aedge .lbg{fill:var(--card)}
#archsvg marker path{fill:var(--ink4)}
.archfoot{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);gap:14px;margin-top:14px;align-items:start}
.archfoot h4{margin-bottom:8px}
.alink{font-weight:500;border:0;background:none;cursor:pointer;color:var(--ink);padding:0;text-align:left;min-height:24px}
.alink:hover{text-decoration:underline}
.selbtn{margin-top:14px;align-self:flex-start}
.sgroup{margin-top:24px}
.sgroup h3{display:flex;align-items:baseline;gap:12px;margin:0 4px 14px;font-size:22px;font-weight:400}
.sgroup h3 a{font-size:13px;color:var(--ink3)}
.sgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px}
.scard{overflow:hidden;display:flex;flex-direction:column}
.sthumb{display:block;height:120px;background:var(--well);overflow:hidden}
.sthumb img{width:100%;height:100%;object-fit:cover;object-position:top;display:block}
.sthumb.none{display:grid;place-items:center;font-size:13px;color:var(--ink3)}
.sb{padding:14px 16px;display:flex;flex-direction:column;gap:2px;min-width:0}
.sb b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sb b::after{content:"mock";margin-left:8px;font-size:12px;font-weight:400;border-radius:99px;padding:1px 8px;color:var(--ok);background:var(--okbg)}
.scard:has(.sthumb.none) .sb b::after{content:"no mock";color:var(--ink3);background:var(--chip)}
.sb .mut{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sp{font-size:13px;color:var(--ink3)}
.jgrid{display:grid;grid-template-columns:1fr 1fr;gap:14px;align-items:start}
.jcol{padding:22px}
.jcol h3{margin-bottom:18px;font-size:13px;font-weight:400;color:var(--ink3);letter-spacing:0}
.jitem{position:relative;padding:0 0 18px 23px}
.jitem:last-child{padding-bottom:0}
.jitem::before{content:"";position:absolute;left:0;top:6px;width:9px;height:9px;border-radius:50%;border:1.5px solid var(--ink4)}
.jitem.human::before{border:0;background:var(--ink)}
.jitem.disc::before{border:0;background:var(--yous)}.tag.d{color:var(--you);background:var(--youbg)}
.jitem b{display:block;font-weight:500}
.jitem p{font-size:14px;color:var(--ink2);margin-top:2px}
.jitem .ts{font-size:13px;color:var(--ink3);font-variant-numeric:tabular-nums}
.tag{font-size:13px;font-weight:400;border-radius:99px;padding:0 10px;line-height:24px;display:inline-block;margin-left:8px;background:var(--chip);color:var(--ink2)}
/* ---- setup ---- */
.syscard{overflow:hidden;display:flex;flex-direction:column;padding:6px 20px}
.sysrow{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 14px;padding:12px 0;border-bottom:1px solid var(--line2)}
.syscard>.sysrow:has(.bdg.ok){order:1}
.sysrow .bdg{display:inline-flex;justify-content:center;font-size:13px;min-width:66px;flex:none;text-transform:lowercase;border-radius:99px;padding:0 10px;line-height:24px;background:var(--chip)}
.sysrow .bdg.ok{background:var(--okbg)}.sysrow .bdg.warn{background:var(--youbg)}.sysrow .bdg.bad{background:var(--badbg)}
.sysrow .n{width:190px;flex:none;font-weight:500}
.sysrow .d{color:var(--ink3);font-size:13px;min-width:0;overflow-wrap:anywhere;flex:1 1 240px}
.metmore{order:2} .metmore>summary{cursor:pointer;list-style:none;color:var(--ink2);min-height:48px;display:flex;align-items:center}
.metmore>summary::-webkit-details-marker{display:none}
.metmore>summary::before{content:"+";display:inline-block;width:18px;color:var(--ink3)}
.metmore[open]>summary::before{content:"–"}
.syscard>:last-child,.metmore>.sysrow:last-child{border-bottom:0}
.empty{padding:22px 24px;max-width:760px}
.empty h3{margin-bottom:6px;font-size:19px} .empty p{font-size:13px;color:var(--ink3);margin-top:4px}
.cfgintro p{font-size:14px;color:var(--ink2);max-width:92ch}
.gcard{margin:14px 0 0}
.tblwrap{overflow-x:auto;padding:6px 20px}
table{width:100%;border-collapse:collapse}
th{font-size:13px;color:var(--ink3);text-align:left;padding:12px 16px 12px 0;border-bottom:1px solid var(--line);font-weight:400}
td{padding:12px 16px 12px 0;border-bottom:1px solid var(--line2);vertical-align:top} tr:last-child td{border-bottom:none}
td .docopen{display:inline-flex;align-items:center;min-height:24px}
details.hint{gap:10px;padding:8px 22px} details.hint>summary{cursor:pointer;list-style:none;font-weight:500;min-height:44px;display:flex;align-items:center;flex-wrap:wrap;gap:0 8px} details.hint>summary::-webkit-details-marker{display:none}
details.hint>summary::before{content:"+";display:inline-block;width:14px;color:var(--ink3)}
details.hint[open]>summary::before{content:"–"}
/* a setting reads as a card: what it is, what it does, what it is now, how to change it */
table.cfgt,table.cfgt tbody{display:block;width:100%} table.cfgt colgroup,table.cfgt thead{display:none}
table.cfgt tr{display:grid;grid-template-columns:minmax(0,240px) minmax(0,1fr) minmax(0,320px);grid-template-areas:"key what now" "def why chg" "def why risk";gap:4px 28px;padding:18px 0;border-bottom:1px solid var(--line2);align-items:start}
table.cfgt tr:last-child{border-bottom:0}
table.cfgt td{display:block;padding:0;border:0;overflow-wrap:anywhere;min-width:0} table.cfgt td div{margin:1px 0}
table.cfgt td code{white-space:normal;word-break:break-word}
table.cfgt td:nth-child(1){grid-area:key} table.cfgt td:nth-child(1) code{background:none;padding:0;font-size:15px;font-weight:500;color:var(--ink)}
table.cfgt td:nth-child(2){grid-area:now;font-size:14px} table.cfgt td:nth-child(2)::before{content:"Now";display:block;font-size:13px;color:var(--ink3);margin-bottom:2px}
table.cfgt .src{font-size:13px;color:var(--ink3)}
table.cfgt td:nth-child(3){grid-area:def;font-size:13px;color:var(--ink3)} table.cfgt td:nth-child(3)::before{content:"Default: "}
table.cfgt td:nth-child(4){grid-area:what;max-width:72ch}
table.cfgt td:nth-child(5){grid-area:why;color:var(--ink3);font-size:13px;max-width:72ch} table.cfgt td:nth-child(5)::before{content:"Change it when: ";color:var(--ink2)}
table.cfgt td:nth-child(6){grid-area:risk;font-size:13px;color:var(--ink3)} table.cfgt td:nth-child(6)::before{content:"Risk: "}
table.cfgt td:nth-child(7){grid-area:chg;margin-top:6px}
.risk{display:inline-block;font-size:13px;color:var(--ink2);background:var(--chip);border-radius:99px;padding:0 10px;line-height:24px;white-space:nowrap}
.risk-testfirst,.risk-medium{color:var(--you);background:var(--youbg)}.risk-high{color:var(--bad);background:var(--badbg)}
table.cfgt tr[data-mine="1"] td:nth-child(1)::after{content:"changed here";display:inline-block;margin-top:8px;font-size:13px;border-radius:99px;padding:0 10px;line-height:24px;color:var(--run);background:var(--runbg)}
table.cmdt td:first-child{width:44%}
.cmdgroup{margin-top:14px}
/* ---- narrower screens: the rail becomes a card on top, the dock stays under the thumb ---- */
@media (max-width:1180px){.side{width:248px} .sidein{padding:18px 16px 10px} .railnum{font-size:52px}}
@media (max-width:940px){
  .shell{flex-direction:column;align-items:stretch;padding:16px;gap:16px}
  .side{position:relative;top:0;width:auto;max-height:none} .railsec{display:none} .stage{min-height:0}
  .side,.sidein{overflow:visible} .side{z-index:6} .keyl .menv{display:inline-flex}
  .ovgrid,.telgrid,.jgrid,.dgrid,.dpair,.archfoot{grid-template-columns:minmax(0,1fr)}
  .lane{grid-template-columns:1fr}
  summary.irow{grid-template-columns:26px minmax(0,1fr) auto} .iid{display:none}
  .prow{grid-template-columns:minmax(0,1fr) 56px} .prow .pstack{grid-column:1/-1;grid-row:2}
  details.sec.sub>summary{grid-template-columns:16px minmax(0,1fr) auto;row-gap:6px} .mhead,details.sec.sub>summary>.vtag,.menv,.grow,.mpr{display:none} .mname{grid-column:2} .mstat{grid-column:2;grid-row:2!important} .mprog{grid-column:3} .mprog .pbar,.mprog .sbar{width:56px}
  table.cfgt tr{grid-template-columns:minmax(0,1fr);grid-template-areas:"key" "what" "why" "now" "def" "chg" "risk"}
  .docpanel{top:0;right:0;bottom:0;width:100vw!important;border-radius:0}
  .dockwrap{--dockb:12px}
}
@media (max-width:640px){
  #snav{gap:0} #snav>*{font-size:13px;padding:0 2px;gap:4px} #snav .k:not(.warnk),.searchbtn span{display:none} .searchbtn{flex:0 0 44px!important}
  .panel,.ncard,.jcol,.pacestrip{padding:18px} .ncard blockquote{font-size:21px}
  .imeta>span:not(.st){display:none} .ghost{margin-left:0}
  .hbar{grid-template-columns:96px 1fr 72px}
  .msfacts>div{grid-template-columns:minmax(0,1fr);gap:2px}
}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{transition:none!important;animation:none!important}}
@media print{.side,.dockwrap,.tabs,.bg,.skip{display:none}}`;
function dashCss() {
  const ic = `--ic-search:${dashIcon(DASH_ICONS.search)};--ic-copy:${dashIcon(DASH_ICONS.copy)};--ic-check:${dashIcon(DASH_ICONS.check)};--ic-down:${dashIcon(DASH_ICONS.down)};`;
  return DASH_CSS.replace('@@DARK@@', () => DASH_DARK + ic + `--ic-theme:${dashIcon(DASH_ICONS.sun)}`)
    .replace(/@@LIGHT@@/g, () => DASH_LIGHT + `--ic-theme:${dashIcon(DASH_ICONS.moon)}`);
}

// v0.33: everything the dashboard does in the browser. It is a real function (checked with the rest of this file)
// and is written into the page as text. Every handler is delegated from the document and every lookup is made
// when it is needed, because a live update may replace any node under #app.
function dashClient() {
  'use strict';
  var D = document, W = window, app = D.getElementById('app');
  if (!app) return;
  /* This copy was loaded in a hidden frame by an open dashboard asking "anything new?". Hand the content over
     when it differs from what the asker already shows, and do nothing else. */
  var asked = /[?&]forgelive=([^&#]*)/.exec(location.search);
  if (asked && W.parent !== W) {
    var mine = D.body.getAttribute('data-stamp') || '';
    try { W.parent.postMessage({ forge: 'live', stamp: mine, html: mine === decodeURIComponent(asked[1]) ? null : app.innerHTML }, '*'); } catch (_) { }
    return;
  }
  var PREV = app.cloneNode(true); /* what Forge wrote, before anything here touches it — the base of the next patch */
  var stamp = D.body.getAttribute('data-stamp') || '';
  function $(id) { return D.getElementById(id); }
  function all(sel, root) { return [].slice.call((root || D).querySelectorAll(sel)); }
  function up(el, sel) { return el && el.closest ? el.closest(sel) : null; }
  function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (_) { } return null; }
  function cssEsc(s) { return W.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&'); }
  var toastT = null;
  function toast(msg) { var t = $('toast'); if (!t) return; t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(function () { t.classList.remove('on'); }, 2200); }

  /* ---- durations are computed here from embedded timestamps, so an open page keeps telling the truth ---- */
  function human(ms) {
    if (ms < 0) ms = 0; var s = ms / 1000;
    if (s < 90) return Math.round(s) + 's';
    var m = s / 60; if (m < 90) return Math.round(m) + 'm';
    var h = m / 60; if (h < 36) return (h < 10 ? h.toFixed(1) : Math.round(h)) + 'h';
    var d = h / 24; return (d < 10 ? d.toFixed(1) : Math.round(d)) + ' days';
  }
  function tick() {
    var now = Date.now();
    all('[data-since]').forEach(function (el) {
      var t = Date.parse(el.getAttribute('data-since'));
      if (!isFinite(t)) return;
      var txt = (el.getAttribute('data-pre') || '') + human(now - t) + (el.getAttribute('data-post') || '');
      if (el.textContent !== txt) el.textContent = txt;
      if (!el.title) el.title = new Date(t).toLocaleString();
    });
  }
  tick(); setInterval(tick,30000);

  /* ---- Plan: one filter made of the search box, the quick filter and a part ---- */
  var mode = 'all', comp = null, folded = false, envSel = null;
  /* "Live on" narrows the plan to the milestones that are on one branch; it hides milestones, never single tasks */
  function envOn(d) { return envSel === null || (' ' + (d.getAttribute('data-on') || '') + ' ').indexOf(' ' + envSel + ' ') >= 0; }
  var EMPTY = {
    needs: 'Nothing needs you right now — no item is blocked on a question for you and no milestone is waiting for your review.',
    active: 'No work is in flight — nothing is in progress and nothing is open in the current milestone.',
    done: 'Nothing is finished yet.',
    all: 'No work items yet.'
  };
  /* "Needs me" is the owner's queue: an item blocked on your answer, and every item of a milestone whose gate
     waits for your review — the gate IS the thing that needs you. "Active" is work in flight plus what is still
     open in the milestone being built. */
  function matches(r, gate, m) {
    var s = r.getAttribute('data-s') || '';
    if (m === 'all') return true;
    if (m === 'needs') return (s === 'BLOCKED' && r.getAttribute('data-q') === '1') || gate==='awaiting';
    if (m === 'active') return s === 'IN_PROGRESS' || s === 'READY' || (r.getAttribute('data-act') === '1' && s !== 'DONE' && s !== 'CANCELLED');
    if (m === 'done') return s === 'DONE';
    return true;
  }
  function applyFilter() {
    var i = $('wgfilter'); if (!i) return;
    var q = i.value.toLowerCase(), narrowed = !!q || mode !== 'all' || !!comp, total = 0;
    var groups = all('details.sec.sub');
    groups.forEach(function (d) {
      var gate = d.getAttribute('data-gate') || '', n = 0;
      if (!envOn(d)) { d.style.display = 'none'; var c0 = d.querySelector('.mcount'); if (c0) c0.textContent = ''; return; }
      all('details.icd', d).forEach(function (r) {
        var hit = matches(r, gate, mode) && (!q || r.textContent.toLowerCase().indexOf(q) >= 0) &&
          (!comp || r.getAttribute('data-comp') === comp || r.getAttribute('data-arch') === comp);
        r.style.display = hit ? '' : 'none'; if (hit) n++;
      });
      total += n;
      var c = d.querySelector('.mcount');
      if (c) c.textContent = narrowed && n ? ('· ' + n + ' shown') : '';
      if (narrowed) { if (d.dataset.wasOpen === undefined) d.dataset.wasOpen = d.open ? '1' : '0'; d.open = n > 0 && !folded; d.style.display = n ? '' : 'none'; }
      else { d.style.display = ''; if (d.dataset.wasOpen !== undefined) { d.open = d.dataset.wasOpen === '1'; delete d.dataset.wasOpen; } }
    });
    /* a release heading stays only while a milestone under it is still shown */
    all('.relh').forEach(function (h) {
      var showH = !narrowed;
      if (showH && envSel !== null) { showH = false; for (var e = h.nextElementSibling; e && !e.classList.contains('relh'); e = e.nextElementSibling) if (e.style.display !== 'none') { showH = true; break; } }
      h.style.display = showH ? '' : 'none';
    });
    var none = $('wgnone'), envBtn = envSel === null ? null : document.querySelector('#wgenv button[data-e="' + envSel + '"]');
    if (none) {
      var show = (narrowed || envSel !== null) && !total;
      none.hidden = !show;
      none.textContent = show ? (q ? ('Nothing matches “' + i.value + '”.') : comp ? ('No work is tagged to ' + comp + '.')
        : envBtn && mode === 'all' ? ('No milestone is on ' + envBtn.firstChild.textContent + ' yet, as far as your local checkout shows.') : EMPTY[mode]) : '';
    }
    /* counts use the same predicate the filter uses, so a button can never promise items the filter would not show */
    all('#wgseg button').forEach(function (b) {
      var m = b.getAttribute('data-f'), n = 0;
      groups.forEach(function (d) { if (!envOn(d)) return; var gate = d.getAttribute('data-gate') || ''; all('details.icd', d).forEach(function (r) { if (matches(r, gate, m)) n++; }); });
      var sp = b.querySelector('.n'); if (sp && sp.textContent !== String(n)) sp.textContent = n;
      b.classList.toggle('on', m === mode);
    });
    /* a branch button counts the milestones on it, and says whether it is the one chosen */
    all('#wgenv button').forEach(function (b) {
      var e = b.getAttribute('data-e'), n = 0;
      groups.forEach(function (d) { if ((' ' + (d.getAttribute('data-on') || '') + ' ').indexOf(' ' + e + ' ') >= 0) n++; });
      var sp = b.querySelector('.n'); if (sp && sp.textContent !== String(n)) sp.textContent = n;
      b.classList.toggle('on', e === envSel); b.setAttribute('aria-pressed', e === envSel ? 'true' : 'false');
    });
    var chip = $('wgcomp');
    if (chip) { chip.hidden = !comp; var cb = chip.querySelector('b'); if (cb) cb.textContent = comp || ''; }
  }
  function setComp(id) { comp = id || null; applyFilter(); }
  /* "Milestones only" folds every milestone: the plan read as a roadmap. Pressed again, the milestone being built opens. */
  function setFold(on) {
    folded = on;
    all('#work details.sec.sub').forEach(function (d) {
      delete d.dataset.wasOpen;
      if (on) { d.dataset.fold0 = d.open ? '1' : '0'; d.open = false; }
      else if (d.dataset.fold0 !== undefined) { d.open = d.dataset.fold0 === '1'; delete d.dataset.fold0; }
    });
    var b = $('wgfold'); if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false');
    applyFilter();
  }
  W.forgePlan = { setComp: setComp };
  function filterList(groupSel, rowSel, value) {
    var q = String(value || '').toLowerCase();
    all(groupSel).forEach(function (g) {
      var n = 0;
      all(rowSel, g).forEach(function (r) { var hit = !q || (r.getAttribute('data-q') || '').indexOf(q) >= 0; r.style.display = hit ? '' : 'none'; if (hit) n++; });
      g.style.display = n ? '' : 'none';
    });
  }

  /* ---- Configuration: find a setting by any word on its row, or show only what this project changed ---- */
  var cfgMode = null; /* decided on first use: what this project changed, when it changed anything */
  function cfgFilter() {
    var f = $('cfgfilter'); if (!f) return;
    if (cfgMode === null) cfgMode = D.querySelector('table.cfgt tr[data-mine="1"]') ? 'mine' : 'all';
    var q = f.value.toLowerCase(), total = 0, mine = 0;
    all('table.cfgt').forEach(function (tb) {
      var n = 0;
      all('tbody tr', tb).forEach(function (r) {
        var own = r.getAttribute('data-mine') === '1'; if (own) mine++;
        var hit = q ? r.textContent.toLowerCase().indexOf(q) >= 0 : (cfgMode === 'all' || own); /* a search looks at every setting */
        r.style.display = hit ? '' : 'none'; if (hit) n++;
      });
      total += n;
      var wrap = up(tb, '.tblwrap'); if (wrap) { wrap.style.display = n ? '' : 'none'; var h = wrap.previousElementSibling; if (h && h.classList.contains('h3s')) h.style.display = n ? '' : 'none'; }
    });
    all('#cfgseg button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-f') === cfgMode); var sp = b.querySelector('.n'); if (sp && sp.textContent !== String(mine)) sp.textContent = mine; });
    var none = $('cfgnone'); if (none) none.hidden = total > 0;
  }

  /* ---- documents: briefs and spec files are embedded (a page opened from disk cannot fetch its siblings) ---- */
  var DOCS = {};
  function readDocs() { DOCS = {}; var el = $('docdata'); if (!el) return; try { DOCS = JSON.parse(el.textContent || '{}'); } catch (_) { } }
  function esc(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function inline(t) {
    return t
      .replace(/`([^`]+)`/g, function (m, c) { return '<code>' + c + '</code>'; })
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<i>$2</i>')
      .replace(/(^|[\s(])_([^_\n]+)_/g, '$1<i>$2</i>')
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (m, label, href) { return /^(https?:|mailto:|#|\.{0,2}\/|[\w.-]+(\/|$))/i.test(href) ? '<a href="' + href.replace(/"/g, '&quot;') + '">' + label + '</a>' : m; });
  }
  function md(src) {
    var lines = esc(src).split('\n'), out = [], k = 0, fence = null, list = null;
    function endList() { if (list) { out.push('</' + list + '>'); list = null; } }
    for (; k < lines.length; k++) {
      var l = lines[k];
      if (/^\s*```/.test(l)) {
        if (fence === null) { endList(); fence = ''; out.push('<pre><code>'); } else { out.push('</code></pre>'); fence = null; }
        continue;
      }
      if (fence !== null) { out.push(l + '\n'); continue; }
      if (/^\s*$/.test(l)) { endList(); continue; }
      if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(l)) { endList(); out.push('<hr>'); continue; }
      var h = l.match(/^(#{1,6})\s+(.*)$/);
      if (h) { endList(); var n = Math.min(h[1].length, 4); out.push('<h' + n + '>' + inline(h[2]) + '</h' + n + '>'); continue; }
      var q = l.match(/^\s*&gt;\s?(.*)$/);
      if (q) { endList(); out.push('<blockquote>' + inline(q[1]) + '</blockquote>'); continue; }
      var ul = l.match(/^\s*[-*+]\s+(.*)$/);
      if (ul) { if (list !== 'ul') { endList(); out.push('<ul>'); list = 'ul'; } out.push('<li>' + inline(ul[1]) + '</li>'); continue; }
      var ol = l.match(/^\s*\d+[.)]\s+(.*)$/);
      if (ol) { if (list !== 'ol') { endList(); out.push('<ol>'); list = 'ol'; } out.push('<li>' + inline(ol[1]) + '</li>'); continue; }
      endList(); out.push('<p>' + inline(l) + '</p>');
    }
    if (fence !== null) out.push('</code></pre>');
    endList();
    return out.join('');
  }
  var docFocus = null, taskFocus = null, curDoc = null, curTask = null;
  function isOpen(id) { var p = $(id); return !!p && p.classList.contains('on'); }
  function setPanel(id, scrimId, on) {
    var p = $(id), s = $(scrimId); if (!p) return;
    p.classList.toggle('on', on); if (s) s.classList.toggle('on', on);
    p.setAttribute('aria-hidden', on ? 'false' : 'true');
    setTimeout(cues, 320);
  }
  function openDoc(key, fileHref) {
    var d = DOCS[key]; if (!d) return;
    if (!isOpen('docpanel')) docFocus = D.activeElement;
    curDoc = key;
    $('doctitle').textContent = d.title || key;
    $('docpath').textContent = d.rel || '';
    var href = fileHref || ('../' + d.rel), dl = $('docdownload');
    $('docopenfile').href = href; dl.href = href;
    dl.setAttribute('download', (d.rel || 'document').split('/').pop());
    $('docfolder').href = href.replace(/[^/]+$/, '');
    var body = $('docbody');
    body.innerHTML = d.text == null
      ? '<p class="docmiss">This file is ' + Math.round((d.size || 0) / 1024) + ' KB — too large to embed in the dashboard. Open it directly with the buttons above.</p>'
      : md(d.text);
    body.scrollTop = 0;
    setPanel('docpanel', 'docscrim', true);
    body.focus();
  }
  function closeDoc() {
    if (!isOpen('docpanel')) return;
    setPanel('docpanel', 'docscrim', false); curDoc = null;
    if (docFocus && docFocus.focus && D.contains(docFocus)) docFocus.focus();
  }

  /* ---- a task opens beside the list instead of pushing the rows below it down ---- */
  function taskEl(id) { var el = id ? $('it-' + id) : null; return el && el.classList.contains('icd') ? el : null; }
  function renderTask() {
    var el = taskEl(curTask); if (!el) return false;
    var sum = el.querySelector('summary.irow'), src = el.querySelector('.icdb'), body = $('taskbody');
    var tt = el.querySelector('.tt');
    $('tasktitle').textContent = tt ? tt.textContent : (el.getAttribute('data-id') || '');
    var meta = $('taskmeta'); meta.textContent = '';
    all('.iid, .imeta .st, .imeta > span:not(.st), .itt > .cchip', sum).forEach(function (n) { var c = n.cloneNode(true); c.removeAttribute('style'); meta.appendChild(c); });
    var keep = body.scrollTop;
    body.textContent = '';
    all('.itt > .sub, .itt > .warnv', sum).forEach(function (n) {
      var p = D.createElement('p'); p.className = 'tsub'; p.textContent = n.textContent; body.appendChild(p);
      if (el.getAttribute('data-q') === '1') { var l = D.createElement('a'); l.href = '#/needs'; l.textContent = 'Answer it on Home'; p.appendChild(D.createTextNode(' ')); p.appendChild(l); }
    });
    if (src) body.appendChild(src.cloneNode(true));
    body.scrollTop = keep;
    all('details.icd.cur').forEach(function (r) { if (r !== el) r.classList.remove('cur'); });
    el.classList.add('cur');
    var rows = visibleRows(), i = rows.indexOf(el);
    $('taskprev').disabled = i <= 0; $('tasknext').disabled = i < 0 || i >= rows.length - 1;
    return true;
  }
  function visibleRows() { return all('#work details.icd').filter(function (r) { return r.style.display !== 'none' && r.parentElement && r.parentElement.parentElement && r.parentElement.parentElement.style.display !== 'none'; }); }
  /* The panel takes room from the list, so titles wrap again and every row below moves. A row that was on screen
     stays exactly where it was; one that was not is brought to the middle. */
  function holdPlace(el, y) {
    var r = el.getBoundingClientRect();
    if (y === null) { if (r.top < 80 || r.bottom > W.innerHeight - 140) el.scrollIntoView({ block: 'center', behavior: 'instant' }); return; }
    if (Math.abs(r.top - y) > 1) W.scrollBy({ top: r.top - y, behavior: 'instant' });
  }
  function openTask(id) {
    var el = taskEl(id); if (!el) return false;
    if (!isOpen('taskpanel')) taskFocus = D.activeElement;
    var fresh = curTask !== id; curTask = id;
    var g = up(el, 'details.sec.sub'), wasShut = g && !g.open; if (wasShut) g.open = true;
    var y0 = el.getBoundingClientRect().top, seen = !wasShut && y0 >= 60 && y0 <= W.innerHeight - 140;
    renderTask();
    if (fresh) $('taskbody').scrollTop = 0;
    setPanel('taskpanel', 'taskscrim', true);
    holdPlace(el, seen ? y0 : null);
    return true;
  }
  function closeTask(keepHash) {
    if (!curTask && !isOpen('taskpanel')) return;
    var was = curTask ? taskEl(curTask) : null, y0 = was ? was.getBoundingClientRect().top : 0, seen = was && !up(was, 'section[hidden]') && y0 >= 0 && y0 <= W.innerHeight;
    setPanel('taskpanel', 'taskscrim', false); curTask = null;
    if (seen) holdPlace(was, y0);
    all('details.icd.cur').forEach(function (r) { r.classList.remove('cur'); });
    if (!keepHash && /^#\/plan\/./.test(location.hash) && location.hash.indexOf('#/plan/c:') !== 0) history.replaceState(null, '', '#/plan');
    if (taskFocus && taskFocus.focus && D.contains(taskFocus)) taskFocus.focus();
  }
  function stepTask(by) {
    var rows = visibleRows(), i = rows.indexOf(taskEl(curTask)), n = rows[i + by];
    if (i < 0 || !n) return;
    location.hash = '#/plan/' + encodeURIComponent(n.getAttribute('data-id'));
  }

  /* ---- one page at a time; the hash is the address (#/plan/<task or milestone>, #/plan/c:<part or screen>,
     #/architecture/<part>), so links, the back button and bookmarks work. Addresses from before v0.33 still land. ---- */
  var LEGACY = { overview: 'overview', milestones: 'plan', work: 'plan', map: 'architecture', telemetry: 'insights', journal: 'journal', system: 'system' };
  var ALIAS = { home: 'overview', needs: 'overview', loop: 'plan', tasks: 'plan', roadmap: 'plan', project: 'plan', usage: 'insights', product: 'specs', setup: 'configuration', health: 'system' };
  var curPage = null, lastTab = {};
  function groupOf(name) { var t = D.querySelector('.tabs a[data-p="' + name + '"]'); if (t) return t.parentElement.getAttribute('data-g'); var a = D.querySelector('#snav a[data-p="' + name + '"]'); return a ? a.getAttribute('data-g') : null; }
  function show(name) {
    var pages = all('section.page'), hit = pages.some(function (p) { return p.getAttribute('data-page') === name; });
    if (!hit) name = 'overview';
    pages.forEach(function (p) { p.hidden = p.getAttribute('data-page') !== name; });
    var g = groupOf(name);
    all('#snav a').forEach(function (a) { var on = a.getAttribute('data-g') === g; a.classList.toggle('on', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    all('.tabs').forEach(function (t) { t.hidden = t.getAttribute('data-g') !== g; });
    var cur = D.querySelector('.tabs a[data-p="' + name + '"]') || D.querySelector('#snav a[data-p="' + name + '"]'), brand = D.querySelector('.proj');
    if (cur) D.title = (cur.firstChild && cur.firstChild.nodeType === 3 ? cur.firstChild.nodeValue.trim() : name) + ' — ' + (brand ? brand.textContent : '') + ' — Forge';
    all('.tabs a').forEach(function (a) { var on = a.getAttribute('data-p') === name; a.classList.toggle('on', on); if (on) { a.setAttribute('aria-current', 'page'); lastTab[g] = a.getAttribute('href'); } else a.removeAttribute('aria-current'); });
    return name;
  }
  function focusEl(el) {
    if (!el) return;
    var d = el; while (d) { if (d.tagName === 'DETAILS') d.open = true; d = d.parentElement; }
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
    setTimeout(function () { el.scrollIntoView({ block: 'start' }); }, 30);
  }
  function route() {
    var h = location.hash || '', m = h.match(/^#\/([\w-]+)(?:\/(.*))?$/), page, arg = null;
    if (m) { page = m[1]; if (m[2]) { try { arg = decodeURIComponent(m[2]); } catch (_) { arg = m[2]; } } }
    else page = LEGACY[h.replace(/^#/, '')] || 'overview';
    var wanted = page; page = ALIAS[page] || page;
    var before = curPage; curPage = show(page);
    if (curPage === 'plan') {
      var part = arg && arg.indexOf('c:') === 0 ? arg.slice(2) : null;
      if (part !== comp) setComp(part);
      if (arg && !part) {
        if (openTask(arg)) return;
        closeTask(true);
        var g = D.querySelector('details.sec.sub[data-m="' + cssEsc(arg) + '"]');
        if (g) { focusEl(g); return; }
      } else closeTask(true);
    } else closeTask(true);
    if (curPage === 'architecture' && W.forgeArch) { W.forgeArch.draw(); if (arg) W.forgeArch.select(arg); }
    if (wanted === 'needs') { focusEl($('needs')); return; }
    if (curPage === 'plan' && !arg && before !== curPage) { landPlan(); return; }
    if (curPage === 'insights' && (arg || wanted === 'usage')) { var sec = $('in-' + (arg || 'tokens')); if (sec) { setTimeout(function () { sec.scrollIntoView({ block: 'start' }); }, 30); return; } }
    if (before !== curPage) W.scrollTo(0, 0);
  }
  /* Plan opens where the work is: at the first milestone that is not approved yet, with the row before it still in
     sight so it is plain there is more above. A plan that fits, or one that is all approved, opens at the top. */
  function landPlan() {
    W.scrollTo({ top: 0, behavior: 'instant' });
    setTimeout(function () {
      if (curPage !== 'plan' || curTask) return;
      var g = all('#work details.sec.sub').filter(function (d) { var s = d.getAttribute('data-gate'); return (s === 'awaiting' || s === 'pending') && d.style.display !== 'none'; })[0];
      if (!g) return;
      var y = g.getBoundingClientRect().top;
      if (y > W.innerHeight * 0.55) W.scrollTo({ top: Math.max(0, Math.round(y + W.pageYOffset - 150)), behavior: 'instant' });
      cuesSoon();
    }, 30);
  }
  W.addEventListener('hashchange', route);

  /* ---- Usage: the whole project or one milestone; the per-milestone row is highlighted ---- */
  function usageScope(save) {
    var sel = $('usms'); if (!sel) return;
    if (!save) { var saved = store('forge.usage.scope'); if (saved && [].some.call(sel.options, function (o) { return o.value === saved; })) sel.value = saved; }
    var v = sel.value;
    all('.usview').forEach(function (el) { el.hidden = el.getAttribute('data-ms') !== v; });
    all('tr[data-ms]').forEach(function (tr) { tr.classList.toggle('sel', tr.getAttribute('data-ms') === v); });
    if (save) store('forge.usage.scope', v);
  }

  /* ---- architecture: the generator lays the cards out; here they are measured and joined with arrows ---- */
  var ARCH = {}, archSel = null, NS = 'http://www.w3.org/2000/svg';
  function readArch() { ARCH = {}; var el = $('archdata'); if (!el) return; try { ARCH = JSON.parse(el.textContent || '{}'); } catch (_) { } }
  function mk(tag, attrs) { var n = D.createElementNS(NS, tag); for (var k in attrs) n.setAttribute(k, attrs[k]); return n; }
  function archDraw() {
    var box = $('archbox'), svg = $('archsvg');
    if (!box || !svg || box.offsetParent === null) return;
    var B = box.getBoundingClientRect();
    svg.setAttribute('width', B.width); svg.setAttribute('height', B.height);
    svg.textContent = '';
    var defs = mk('defs', {}), mar = mk('marker', { id: 'ah', viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' });
    mar.appendChild(mk('path', { d: 'M0,0 L10,5 L0,10 z' })); defs.appendChild(mar); svg.appendChild(defs);
    var R = {}; all('.acard', box).forEach(function (c) { var r = c.getBoundingClientRect(); R[c.getAttribute('data-c')] = { x: r.left - B.left, y: r.top - B.top, w: r.width, h: r.height }; });
    /* spread arrow ports along each side so parallel arrows do not overlap */
    var edges = (ARCH.edges || []).map(function (e) { var c = {}; for (var k in e) c[k] = e[k]; return c; }), ports = {};
    edges.forEach(function (e) {
      var a = R[e.from], b = R[e.to]; if (!a || !b) return;
      var down = b.y > a.y + a.h / 2, upw = b.y + b.h < a.y + a.h / 2;
      e._sa = down ? 'b' : upw ? 't' : 'b'; e._sb = down ? 't' : upw ? 'b' : 'b';
      (ports[e.from + e._sa] = ports[e.from + e._sa] || []).push({ e: e, end: 'a', o: b });
      (ports[e.to + e._sb] = ports[e.to + e._sb] || []).push({ e: e, end: 'b', o: a });
    });
    Object.keys(ports).forEach(function (k) {
      var ps = ports[k]; ps.sort(function (p, q) { return (p.o.x + p.o.w / 2) - (q.o.x + q.o.w / 2) || (p.o.y - q.o.y); });
      ps.forEach(function (p, i) { p.e['_f' + p.end] = (i + 1) / (ps.length + 1); });
    });
    /* lane rects give each gap's top and bottom; arrows in a gap get evenly spaced tracks */
    var L = {}; all('.lane', box).forEach(function (l) { var r = l.getBoundingClientRect(); L[l.getAttribute('data-li')] = { top: r.top - B.top, bottom: r.bottom - B.top }; });
    function pt(r, side, f) {
      f = f == null ? .5 : (.3 + .4 * f);
      if (side === 'b') return [r.x + r.w * f, r.y + r.h]; if (side === 't') return [r.x + r.w * f, r.y];
      if (side === 'r') return [r.x + r.w, r.y + r.h * f]; return [r.x, r.y + r.h * f];
    }
    var byGap = {};
    edges.forEach(function (e) { var a = R[e.from], b = R[e.to]; if (!a || !b) return; e._s = pt(a, e._sa, e._fa); e._t = pt(b, e._sb, e._fb); if (e.g != null) (byGap[e.g] = byGap[e.g] || []).push(e); });
    Object.keys(byGap).forEach(function (g) {
      var es = byGap[g], top = (L[g] || {}).bottom, bot = (L[+g + 1] || {}).top; if (top == null || bot == null) return;
      es.sort(function (p, q) { return Math.min(p._s[0], p._t[0]) - Math.min(q._s[0], q._t[0]); });
      var step = es.length > 1 ? (bot - top - 20) / (es.length - 1) : 0;
      es.forEach(function (e, i) { e._y = es.length > 1 ? top + 10 + i * step : (top + bot) / 2; });
    });
    var seen = {};
    edges.forEach(function (e) {
      if (!e._s) return;
      var s = e._s, t = e._t, d, lx, ly, anchor = 'middle';
      if (e._y != null) {
        if (Math.abs(s[0] - t[0]) < 3) { d = 'M' + s[0] + ',' + s[1] + ' L' + t[0] + ',' + t[1]; lx = s[0] + 5; ly = e._y + 4; anchor = 'start'; }
        else { d = 'M' + s[0] + ',' + s[1] + ' L' + s[0] + ',' + e._y + ' L' + t[0] + ',' + e._y + ' L' + t[0] + ',' + t[1]; lx = (s[0] + t[0]) / 2; ly = e._y - 3; }
      } else { /* same lane: under the cards, in the lane's bottom padding */
        var yy = Math.max(s[1], t[1]) + 16; d = 'M' + s[0] + ',' + s[1] + ' L' + s[0] + ',' + yy + ' L' + t[0] + ',' + yy + ' L' + t[0] + ',' + t[1]; lx = (s[0] + t[0]) / 2; ly = yy - 3;
      }
      var g = mk('g', { 'class': 'aedge' + (e.planned ? ' planned' : '') + (e.confirmed ? '' : ' draft'), 'data-from': e.from, 'data-to': e.to });
      g.appendChild(mk('path', { d: d, fill: 'none', 'marker-end': 'url(#ah)' }));
      /* one label per meaning: the same label into the same part, or out of the same part, is said once */
      var k1 = e.to + '|' + e.label, k2 = e.from + '|' + e.label;
      if (e.label && !seen[k1] && !seen[k2]) {
        seen[k1] = seen[k2] = 1;
        var tx = mk('text', { x: lx, y: ly, 'text-anchor': anchor }); tx.textContent = e.label;
        g.appendChild(tx);
      }
      svg.appendChild(g);
    });
    /* label halos after layout so text stays readable over lines */
    all('text', svg).forEach(function (tx) { try { var bb = tx.getBBox(); tx.parentNode.insertBefore(mk('rect', { x: bb.x - 4, y: bb.y - 1, width: bb.width + 8, height: bb.height + 2, rx: 4, 'class': 'lbg' }), tx); } catch (_) { } });
    if (archSel) archMark(archSel);
  }
  function archMark(id) {
    all('#archbox .acard').forEach(function (c) { c.classList.toggle('sel', c.getAttribute('data-c') === id); });
    all('#archsvg .aedge').forEach(function (g) { g.classList.toggle('hl', g.getAttribute('data-from') === id || g.getAttribute('data-to') === id); });
  }
  function archSelect(id) {
    var P = ARCH.parts || {}, p = P[id], sel = $('archsel'); if (!p || !sel) return;
    archSel = id; archMark(id);
    var E = ARCH.edges || [];
    var outs = E.filter(function (e) { return e.from === id; }).map(function (e) { return esc((P[e.to] || {}).name || e.to) + (e.label ? ' <span class="mut">(' + esc(e.label) + ')</span>' : '') + (e.planned ? ' <span class="mut">· planned</span>' : ''); });
    var ins = E.filter(function (e) { return e.to === id; }).map(function (e) { return esc((P[e.from] || {}).name || e.from) + (e.label ? ' <span class="mut">(' + esc(e.label) + ')</span>' : ''); });
    var ev = (p.evidence || []).map(function (v) { return '<code>' + esc(v.path) + '</code>' + (v.why ? ' <span class="mut">' + esc(v.why) + '</span>' : ''); });
    sel.innerHTML = '<h4>Selected · ' + esc(p.name) + (p.confirmed ? '' : ' <span class="warn">draft</span>') + '</h4>' +
      '<div class="kv">' +
      '<div class="row"><span class="k">Runs on</span><span class="vl">' + esc(p.runsOn) + ' · ' + esc(p.kind) + '</span></div>' +
      (p.summary ? '<div class="row"><span class="k">What</span><span class="vl">' + esc(p.summary) + '</span></div>' : '') +
      '<div class="row"><span class="k">Talks to</span><span class="vl">' + (outs.join(', ') || '<span class="mut">—</span>') + '</span></div>' +
      '<div class="row"><span class="k">Called by</span><span class="vl">' + (ins.join(', ') || '<span class="mut">—</span>') + '</span></div>' +
      '<div class="row"><span class="k">Items</span><span class="vl">' + esc(p.done) + '/' + esc(p.live) + ' done' + (p.run ? ' · ' + esc(p.run) + ' running' : '') + '</span></div>' +
      (p.next ? '<div class="row"><span class="k">Next</span><span class="vl"><a href="#/plan/' + encodeURIComponent(p.next) + '">' + esc(p.next) + '</a></span></div>' : '') +
      (p.screens ? '<div class="row"><span class="k">Screens</span><span class="vl"><a href="#/screens" data-scr="' + esc(id).replace(/"/g, '&quot;') + '">' + esc(p.screens) + ' screen(s)</a></span></div>' : '') +
      (ev.length ? '<div class="row"><span class="k">Evidence</span><span class="vl">' + ev.join('<br>') + '</span></div>' : '') +
      '</div>' + (p.live ? '<a class="docbtn selbtn" href="#/plan/c:' + encodeURIComponent(id) + '">Show its work items</a>' : '');
  }
  W.forgeArch = { draw: archDraw, select: archSelect };
  var rsT = null; W.addEventListener('resize', function () { clearTimeout(rsT); rsT = setTimeout(archDraw, 120); });

  /* ---- copying: what the dashboard offers to copy is built from Forge's own ids — it advises, you act ---- */
  function copyText(txt, c, say) {
    var done = function () { if (c) { c.classList.add('copied'); setTimeout(function () { c.classList.remove('copied'); }, 1400); } toast(say ? 'Copied — paste it in your Claude session' : 'Copied — paste it in a terminal, or ask the Claude session to run it'); };
    var fallback = function () {
      try {
        var ta = D.createElement('textarea'); ta.value = txt; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;left:-999px;top:0'; D.body.appendChild(ta);
        ta.select(); D.execCommand('copy'); D.body.removeChild(ta); done();
      } catch (_) { toast('Could not copy — select the text and copy it'); }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, fallback); else fallback();
  }

  /* ---- search: tasks, milestones, pages, commands, settings, documents and parts, from one box ---- */
  var PAL = null, palShown = [], palAt = 0, palFocus = null;
  function palIndex() {
    var it = [];
    all('#snav a[data-p], .tabs a').forEach(function (a) { var t = (a.firstChild && a.firstChild.nodeType === 3 ? a.firstChild.nodeValue : a.textContent).trim(); it.push({ k: 'Page', t: t, h: a.getAttribute('href'), page: 1 }); });
    all('#work details.icd').forEach(function (r) {
      var id = r.getAttribute('data-id') || '', tt = r.querySelector('.tt'), st = r.querySelector('.imeta .st');
      it.push({ k: 'Task', c: id, t: tt ? tt.textContent : '', e: st ? st.textContent : '', h: '#/plan/' + encodeURIComponent(id), live: r.getAttribute('data-s') === 'IN_PROGRESS' || r.getAttribute('data-q') === '1' });
    });
    all('#work details.sec.sub').forEach(function (d) { var m = d.getAttribute('data-m') || '', b = d.querySelector('summary > b'); if (m && m.charAt(0) !== '(') it.push({ k: 'Milestone', c: m, t: b ? b.textContent : '', h: '#/plan/' + encodeURIComponent(m) }); });
    all('.acard').forEach(function (c) { var b = c.querySelector('b'); it.push({ k: 'Part', t: b ? b.textContent : c.getAttribute('data-c'), h: '#/architecture/' + encodeURIComponent(c.getAttribute('data-c')) }); });
    Object.keys(DOCS).forEach(function (key) { var d = DOCS[key]; it.push({ k: d.kind === 'brief' ? 'Brief' : d.kind === 'spec' ? 'Spec' : 'File', t: d.title || key, e: d.rel || '', doc: key }); });
    all('table.cmdt tr[data-q]').forEach(function (r) { var c = r.querySelector('code.cmd'), d = r.cells[1]; if (c) it.push({ k: 'Command', t: c.textContent, e: d ? d.textContent : '', copy: c.textContent, mono: 1 }); });
    all('table.cfgt tbody tr').forEach(function (r) { var c = r.querySelector('td code'); if (c) it.push({ k: 'Setting', t: c.textContent, e: r.cells[3] ? r.cells[3].textContent : '', h: '#/configuration', el: r, mono: 1 }); });
    it.forEach(function (x) { x.s = ((x.c || '') + ' ' + x.t + ' ' + x.k + ' ' + (x.e || '')).toLowerCase(); });
    return it;
  }
  function palRender() {
    var q = ($('palq').value || '').toLowerCase().trim(), words = q.split(/\s+/).filter(Boolean), list = $('pallist');
    if (!PAL) PAL = palIndex();
    var hits = !words.length ? PAL.filter(function (x) { return x.page || x.live; })
      : PAL.filter(function (x) { return words.every(function (w) { return x.s.indexOf(w) >= 0; }); });
    if (words.length) {
      var rank = function (x) { var c = (x.c || '').toLowerCase(), t = x.t.toLowerCase(); return c === q ? 0 : c.indexOf(q) === 0 ? 1 : t.indexOf(q) === 0 ? 2 : (c + ' ' + t).indexOf(q) >= 0 ? 3 : 4; };
      hits = hits.map(function (x, i) { return { x: x, r: rank(x), i: i }; }).sort(function (a, b) { return a.r - b.r || a.i - b.i; }).map(function (o) { return o.x; });
    }
    palShown = hits.slice(0, 50); palAt = Math.min(palAt, Math.max(0, palShown.length - 1));
    list.textContent = '';
    if (!palShown.length) { var none = D.createElement('li'); none.className = 'palnone'; none.textContent = 'Nothing matches “' + $('palq').value + '”.'; list.appendChild(none); return; }
    palShown.forEach(function (x, i) {
      var li = D.createElement('li'); li.setAttribute('role', 'option'); li.setAttribute('data-i', i); if (i === palAt) { li.className = 'on'; li.setAttribute('aria-selected', 'true'); }
      var k = D.createElement('i'); k.textContent = x.k; li.appendChild(k);
      var s = D.createElement('span');
      if (x.c) { var c = D.createElement('code'); c.textContent = x.c; s.appendChild(c); }
      if (x.mono) { var m = D.createElement('code'); m.textContent = x.t; s.appendChild(m); } else s.appendChild(D.createTextNode(x.t));
      li.appendChild(s);
      var e = D.createElement('em'); e.textContent = x.copy ? 'copy' : x.k === 'Task' ? (x.e || '') : x.doc ? 'read' : ''; li.appendChild(e);
      list.appendChild(li);
    });
    var on = list.querySelector('li.on'); if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest' });
  }
  function palOpen() { var p = $('pal'); if (!p || !p.hidden) return; palFocus = D.activeElement; PAL = null; palAt = 0; p.hidden = false; var q = $('palq'); q.value = ''; palRender(); q.focus(); }
  function palClose() { var p = $('pal'); if (!p || p.hidden) return; p.hidden = true; if (palFocus && palFocus.focus && D.contains(palFocus)) palFocus.focus(); }
  function palRun(i) {
    var x = palShown[i]; if (!x) return;
    palClose();
    if (x.doc) { openDoc(x.doc); return; }
    if (x.copy) { copyText(x.copy, null, false); return; }
    if (x.h) {
      if (location.hash === x.h) route(); else location.hash = x.h;
      if (x.el) setTimeout(function () { var cf = $('cfgfilter'); if (cf && (cf.value || cfgMode !== 'all')) { cf.value = ''; cfgMode = 'all'; cfgFilter(); } if (D.contains(x.el)) { x.el.scrollIntoView({ block: 'center' }); x.el.classList.remove('flash'); void x.el.offsetWidth; x.el.classList.add('flash'); } }, 80);
    }
  }

  /* ---- dark and light: dark unless you choose light; Shift-click follows the system ---- */
  function themeNow() { var t = D.documentElement.getAttribute('data-theme'); return t === 'auto' ? (W.matchMedia && W.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : (t || 'dark'); }
  function setTheme(t) { D.documentElement.setAttribute('data-theme', t); store('forge.theme', t); }

  /* ---- one listener for every click ---- */
  D.addEventListener('click', function (e) {
    var cueB = up(e.target, '[data-cue]'); if (cueB) { cueGo(cueB); return; }
    var t = e.target, x;
    /* the colour key closes when you click anywhere else */
    var kd = $('keyd'); if (kd && kd.open && !up(t, '#keyd')) kd.open = false;
    if ((x = t && t.closest ? t.closest('code.copyable') : null)) { e.preventDefault(); copyText(x.textContent, x, x.classList.contains('say')); return; }
    if ((x = up(t, '.docopen'))) { e.preventDefault(); e.stopPropagation(); openDoc(x.getAttribute('data-doc'), x.getAttribute('data-file') || null); return; }
    if ((x = up(t, '#pallist li[data-i]'))) { palRun(+x.getAttribute('data-i')); return; }
    if (t && t.id === 'pal') { palClose(); return; }
    if ((x = up(t, 'summary.irow'))) {
      if (up(t, 'a')) return;
      e.preventDefault();
      var id = x.parentElement.getAttribute('data-id'), want = '#/plan/' + encodeURIComponent(id);
      if (curTask === id) closeTask(); else if (location.hash === want) route(); else location.hash = want;
      return;
    }
    if ((x = up(t, '#wgseg button'))) { mode = x.getAttribute('data-f'); applyFilter(); if (curTask) renderTask(); return; }
    if ((x = up(t, '#wgenv button'))) { var ev = x.getAttribute('data-e'); envSel = envSel === ev ? null : ev; applyFilter(); cuesSoon(); return; }
    if (up(t, '#wgfold')) { setFold(!folded); return; }
    if ((x = up(t, '#snav a[data-g]'))) { var lg = lastTab[x.getAttribute('data-g')]; if (lg && !x.classList.contains('on')) { e.preventDefault(); location.hash = lg; return; } }
    if ((x = up(t, '#wgcomp button'))) { location.hash = '#/plan'; return; }
    if ((x = up(t, '#cfgseg button'))) { cfgMode = x.getAttribute('data-f'); cfgFilter(); return; }
    if ((x = up(t, '.acard,.alink'))) { var cid = x.getAttribute('data-c'); if (location.hash !== '#/architecture/' + encodeURIComponent(cid)) history.replaceState(null, '', '#/architecture/' + encodeURIComponent(cid)); archSelect(cid); return; }
    if ((x = up(t, 'a[data-scr]'))) { e.preventDefault(); var sid = x.getAttribute('data-scr'); location.hash = '#/screens'; setTimeout(function () { var g = $('scr-' + sid); if (g) g.scrollIntoView({ block: 'start' }); }, 40); return; }
    if ((x = up(t, '#archseg button'))) {
      var v = x.getAttribute('data-v'), wrapEl = $('archdiagram'), list = $('archlist');
      all('#archseg button').forEach(function (b) { b.classList.toggle('on', b === x); });
      if (wrapEl) wrapEl.hidden = v !== 'diagram'; if (list) list.hidden = v !== 'list'; if (v === 'diagram') archDraw();
      return;
    }
    if (up(t, '#searchbtn')) { palOpen(); return; }
    if (up(t, '#themebtn')) { if (e.shiftKey) { setTheme('auto'); toast('Theme follows the system'); } else setTheme(themeNow() === 'dark' ? 'light' : 'dark'); archDraw(); return; }
    if (up(t, '#taskclose') || (t && t.id === 'taskscrim')) { closeTask(); return; }
    if (up(t, '#taskprev')) { stepTask(-1); return; }
    if (up(t, '#tasknext')) { stepTask(1); return; }
    if (up(t, '#docclose') || (t && t.id === 'docscrim')) { closeDoc(); return; }
  });
  D.addEventListener('input', function (e) {
    var t = e.target; if (!t) return;
    if (t.id === 'wgfilter') { applyFilter(); if (curTask) renderTask(); }
    else if (t.id === 'cfgfilter') cfgFilter();
    else if (t.id === 'cmdfilter') filterList('.cmdgroup', 'tr[data-q]', t.value);
    else if (t.id === 'scrfilter') filterList('.sgroup', '.scard', t.value);
    else if (t.id === 'palq') { palAt = 0; palRender(); }
  });
  D.addEventListener('change', function (e) {
    var t = e.target; if (!t) return;
    if (t.id === 'usms') usageScope(true);
    else if (t.id === 'forgeLive') { store('forgeLive', t.checked ? 'on' : 'off'); liveLabel(); if (t.checked) poll(); }
  });
  D.addEventListener('keydown', function (e) {
    var typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '') || (e.target && e.target.isContentEditable);
    var pal = $('pal'), palOn = pal && !pal.hidden;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); if (palOn) palClose(); else palOpen(); return; }
    if (palOn) {
      if (e.key === 'Escape') { e.preventDefault(); palClose(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (palShown.length) { palAt = (palAt + (e.key === 'ArrowDown' ? 1 : -1) + palShown.length) % palShown.length; palRender(); } }
      else if (e.key === 'Enter') { e.preventDefault(); palRun(palAt); }
      return;
    }
    if (e.key === 'Escape') {
      var kd = $('keyd');
      if (kd && kd.open) { kd.open = false; var ks = kd.querySelector('summary'); if (ks) ks.focus(); }
      else if (isOpen('docpanel')) closeDoc(); else if (isOpen('taskpanel')) closeTask(); else if (typing && e.target.blur) e.target.blur();
      return;
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.matches && e.target.matches('code.copyable')) { e.preventDefault(); copyText(e.target.textContent, e.target, e.target.classList.contains('say')); return; }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '/') { e.preventDefault(); palOpen(); return; }
    if (isOpen('taskpanel') && !isOpen('docpanel')) {
      if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); stepTask(1); }
      else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); stepTask(-1); }
    }
  });

  /* ---- live: no reload. Every few seconds, while this tab is visible, the page loads its own file again in a
     hidden frame; that copy answers with its content only when Forge has written something newer. The answer is
     compared with what Forge wrote last time and only the difference is applied to what is on screen — a row
     that did not change is not touched, so nothing moves, closes or loses its place. ---- */
  var frame = null, unanswered = 0;
  function key(n) {
    if (n.nodeType !== 1) return null;
    var k = n.id || n.getAttribute('data-key') || n.getAttribute('data-id') || n.getAttribute('data-m') || n.getAttribute('data-page') || n.getAttribute('data-p') || n.getAttribute('data-c') || n.getAttribute('data-ms');
    return k ? n.nodeName + '#' + k : null;
  }
  function sameKind(a, b) { return a.nodeType === b.nodeType && a.nodeName === b.nodeName; }
  function patchKids(live, prev, next) {
    var L = [].slice.call(live.childNodes), P = [].slice.call(prev.childNodes), N = [].slice.call(next.childNodes), i;
    if (L.length !== P.length) { live.textContent = ''; N.forEach(function (n) { live.appendChild(D.importNode(n, true)); }); return; }
    var byKey = {}, loose = [], used = [];
    P.forEach(function (p, j) { var k = key(p); if (k) (byKey[k] = byKey[k] || []).push(j); else loose.push(j); });
    var at = 0, out = N.map(function (n) {
      var k = key(n), j = -1;
      if (k) { if (byKey[k] && byKey[k].length) j = byKey[k].shift(); }
      else if (at < loose.length && sameKind(P[loose[at]], n)) j = loose[at++];
      if (j < 0 || !sameKind(P[j], n)) return D.importNode(n, true);
      used[j] = true; patch(L[j], P[j], n); return L[j];
    });
    for (i = 0; i < L.length; i++) if (!used[i] && L[i].parentNode === live) live.removeChild(L[i]);
    for (i = 0; i < out.length; i++) if (live.childNodes[i] !== out[i]) live.insertBefore(out[i], live.childNodes[i] || null);
  }
  function patch(live, prev, next) {
    if (prev.isEqualNode(next)) return;
    if (live.nodeType !== 1) { if (live.nodeValue !== next.nodeValue) live.nodeValue = next.nodeValue; return; }
    var pa = prev.attributes, na = next.attributes, i;
    for (i = pa.length - 1; i >= 0; i--) if (!next.hasAttribute(pa[i].name)) live.removeAttribute(pa[i].name);
    for (i = 0; i < na.length; i++) if (prev.getAttribute(na[i].name) !== na[i].value) live.setAttribute(na[i].name, na[i].value);
    if (live.hasAttribute('data-client')) return; /* drawn here, not by Forge */
    patchKids(live, prev, next);
  }
  function controls() {
    all('code.copyable').forEach(function (c) { if (c.getAttribute('role')) return; c.setAttribute('role', 'button'); c.setAttribute('tabindex', '0'); c.setAttribute('aria-label', 'Copy: ' + c.textContent); });
  }
  function refresh() {
    readDocs(); readArch(); PAL = null; controls();
    if (curPage) show(curPage);
    applyFilter(); cfgFilter(); usageScope(false); tick(); cuesSoon();
    var cf = $('cmdfilter'); if (cf && cf.value) filterList('.cmdgroup', 'tr[data-q]', cf.value);
    var sf = $('scrfilter'); if (sf && sf.value) filterList('.sgroup', '.scard', sf.value);
    if (curTask && !renderTask()) closeTask();
    if (curDoc && !DOCS[curDoc]) closeDoc();
    var live = $('forgeLive'); if (live) live.checked = store('forgeLive') !== 'off';
    liveLabel(); archDraw(); if (archSel) archSelect(archSel);
  }
  function applyLive(html, st) {
    var tpl = D.createElement('template'); tpl.innerHTML = html;
    var next = D.createElement('div'); next.appendChild(tpl.content);
    try { patchKids(app, PREV, next); } catch (_) { app.innerHTML = html; }
    PREV = next; stamp = st; D.body.setAttribute('data-stamp', st);
    refresh();
  }
  function liveLabel() {
    var box = $('forgeLive'), txt = $('livetxt'); if (!box || !txt) return;
    var stale = box.checked && unanswered > 5;
    var say = !box.checked ? 'Paused' : stale ? 'Not updating' : 'Live';
    if (txt.textContent !== say) txt.textContent = say;
    var lb = up(box, '.livebox'); if (lb) lb.title = !box.checked ? 'Updates are paused. Turn it on to follow Forge as it works.' : stale ? 'This browser did not let the page read its own file again. Reload the page to see changes.' : 'This page follows Forge as it works: only what changed is updated, nothing reloads.';
  }
  function poll() {
    var box = $('forgeLive'); if (!box || !box.checked || D.visibilityState !== 'visible') return;
    /* a new frame each time: navigating one frame again and again would fill the Back button with its history */
    if (frame && frame.parentNode) frame.parentNode.removeChild(frame);
    frame = D.createElement('iframe'); frame.setAttribute('aria-hidden', 'true'); frame.setAttribute('tabindex', '-1'); frame.title = 'Forge live update';
    frame.style.cssText = 'display:none';
    unanswered++;
    try { frame.src = location.href.split('#')[0].split('?')[0] + '?forgelive=' + encodeURIComponent(stamp) + '&t=' + Date.now(); D.body.appendChild(frame); } catch (_) { }
    liveLabel();
  }
  W.addEventListener('message', function (e) {
    var d = e.data; if (!frame || e.source !== frame.contentWindow || !d || d.forge !== 'live') return;
    unanswered = 0;
    var lb = up($('forgeLive'), '.livebox'); if (lb) { lb.classList.remove('beat'); void lb.offsetWidth; lb.classList.add('beat'); }
    liveLabel();
    if (typeof d.html === 'string' && d.stamp && d.stamp !== stamp) applyLive(d.html, String(d.stamp));
  });
  D.addEventListener('visibilitychange', function () { if (D.visibilityState === 'visible') { tick(); poll(); } });
  setInterval(poll, 3000);

  /* ---- scroll cues: wherever something is cut off, a pair of arrows says so and moves it a screen at a time ---- */
  function cueEl(box) { var id = box.getAttribute('data-for'); return id === 'page' ? (D.scrollingElement || D.documentElement) : $(id); }
  function cues() {
    all('.cues').forEach(function (box) {
      var el = cueEl(box); if (!el) return;
      var top = el.scrollTop, room = el.scrollHeight - el.clientHeight - top;
      box.querySelector('[data-cue="up"]').hidden = top < 8;
      box.querySelector('[data-cue="down"]').hidden = room < 8;
      /* a box with more below fades out at its bottom edge, so the arrow sits on the fade and not on text */
      if (box.getAttribute('data-for') !== 'page') el.classList.toggle('cut-down', room >= 8);
    });
  }
  function cueGo(btn) {
    var el = cueEl(btn.parentElement); if (!el) return;
    var calm = W.matchMedia && W.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollBy({ top: (btn.getAttribute('data-cue') === 'up' ? -1 : 1) * Math.round(el.clientHeight * 0.8), behavior: calm ? 'auto' : 'smooth' });
  }
  var cueT = null; function cuesSoon() { clearTimeout(cueT); cueT = setTimeout(cues, 60); }
  W.addEventListener('scroll', cuesSoon, { passive: true }); W.addEventListener('resize', cuesSoon);
  ['side', 'taskbody', 'docbody'].forEach(function (id) { var el = $(id); if (el) el.addEventListener('scroll', cuesSoon, { passive: true }); });
  /* ---- start ---- */
  refresh();
  if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', route); else route();
  W.addEventListener('load', function () { archDraw(); var fc = D.querySelector('#archbox .acard'); if (fc && !archSel) archSelect(fc.getAttribute('data-c')); });
}

// v0.25: one compact, machine-readable picture of the project for the dashboard, the cockpit and scripts
// (forge status --json). Read-only: it takes no lock and writes nothing. schema bumps on breaking changes.
// v0.32: the last things that happened, in plain words, from the tail of the trace — the cockpit's "What happened"
function recentEvents(n) {
  let txt = '';
  try {
    const fd = fs.openSync(TRACE_FILE, 'r'); const st = fs.fstatSync(fd); const len = Math.min(st.size, 131072);
    const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, st.size - len); fs.closeSync(fd); txt = b.toString('utf8');
  } catch (_) { return []; }
  const res = [];
  for (const line of txt.split('\n').slice(1)) { let e; try { e = JSON.parse(line); } catch (_) { continue; } const x = eventText(e); if (x) res.push(Object.assign({ ts: e.ts }, x)); }
  return res.slice(-n);
}
function eventText(e) {
  const a = String(e.cmd || '').split(/\s+/); const ok = e.outcome === 'ok'; const failed = e.outcome === 'exit' && e.exit === 1;
  const id = a[2] || ''; const flagIn = f => a.includes(f);
  if (a[0] === 'task') {
    if (a[1] === 'start' && ok) return { text: `${id || 'the next task'} started`, tone: 'info' };
    if (a[1] === 'done' && ok) return { text: `${id} closed`, tone: 'good' };
    if (a[1] === 'verify' && ok) return { text: `${id} passed its checks`, tone: 'good' };
    if (a[1] === 'verify' && failed) return { text: `${id} failed its checks`, tone: 'bad' };
    if (a[1] === 'fail' && ok) return { text: `${id}: an attempt failed — it is retried with a new brief`, tone: 'bad' };
    if (a[1] === 'block' && ok) return { text: `${id} is waiting${flagIn('--question') ? ' on your answer to a question' : ''}`, tone: 'warn' };
    if (a[1] === 'unblock' && ok) return { text: `${id} can continue`, tone: 'info' };
    if (a[1] === 'cancel' && ok) return { text: `${id} cancelled`, tone: 'info' };
    if (a[1] === 'add' && ok) { const i = a.indexOf('--id'); return { text: `task ${i >= 0 ? a[i + 1] + ' ' : ''}added`, tone: 'info' }; }
  }
  if (a[0] === 'question' && a[1] === 'answer' && ok) return { text: `question ${id} answered`, tone: 'good' };
  if (a[0] === 'milestone') {
    if (a[1] === 'verify' && flagIn('--background') && ok) return { text: `full test run of ${id} started`, tone: 'info' };
    if (a[1] === 'verify' && ok) return { text: `full test run of ${id} passed`, tone: 'good' };
    if (a[1] === 'verify' && failed) return { text: `full test run of ${id} failed`, tone: 'bad' };
    if (a[1] === 'approve' && ok) return { text: `milestone ${id} approved`, tone: 'good' };
    if (a[1] === 'ship' && ok) return { text: `milestone ${id} shipped: pull request opened`, tone: 'good' };
    if (a[1] === 'security' && ok && !flagIn('--brief')) return { text: `security pass of ${id} recorded`, tone: 'good' };
  }
  if (a[0] === 'autopilot' && ok && (a[1] === 'on' || a[1] === 'off')) return { text: `autopilot ${a[1]}`, tone: 'info' };
  if (a[0] === 'note' && a[1] === 'add' && ok) return { text: 'a note was queued for the next task', tone: 'info' };
  return null;
}
function statusSnapshot() {
  const cfg = loadConfig();
  if (!cfg) return { schema: 1, forge: VERSION, initialized: false };
  const w = readJson(WORK_FILE, { schema: 1, items: {}, order: [] });
  const counts = {}; STATUSES.forEach(st => counts[st] = 0);
  let ready = 0;
  for (const id of w.order) {
    const t = w.items[id]; counts[t.status]++;
    if (t.status === 'TODO' && depsSatisfied(w, t).length === 0 && t.criteria.length > 0) ready++;
  }
  counts.READY = ready;
  const am = activeMilestone(w);
  let milestone = null;
  if (am) {
    const mc = {}; STATUSES.forEach(st => mc[st] = 0);
    const ids = w.order.filter(id => w.items[id].milestone === am);
    ids.forEach(id => mc[w.items[id].status]++);
    milestone = { id: am, name: milestoneName(w, am) || null, total: ids.length, counts: mc };
  }
  const awaitingReview = milestoneSeq(w).filter(m => milestoneComplete(w, m) && !(((w.gates || {})[m]) || {}).approved);
  const live = liveWorkers(w, cfg);
  const inProgress = w.order.filter(id => w.items[id].status === 'IN_PROGRESS').map(id => {
    const t = w.items[id], lw = live.find(x => x.id === id);
    return { id, title: t.title, milestone: t.milestone || null, failedAttempts: failedAttempts(t),
      worker: lw ? { agent: lw.agent, since: new Date(lw.since).toISOString() } : null };
  });
  let verify = null;
  try {
    const v = JSON.parse(fs.readFileSync(VERIFY_LOCK, 'utf8'));
    if (!v.released) verify = { item: v.item || null, since: v.ts || null, alive: v.pid ? pidAlive(v.pid) : null };
  } catch (_) { }
  // v0.32: how long this check took last time — the cockpit's progress bar
  if (verify && verify.item) {
    const mm = String(verify.item).startsWith('milestone:') ? String(verify.item).slice(10) : null;
    const prev = mm ? (((w.gates || {})[mm] || {}).verify || null) : (w.items[verify.item] ? lastVerification(w.items[verify.item]) : null);
    verify.expectedMs = prev ? (prev.wallMs || prev.durationMs || null) : null;
  }
  const ap = autopilotCfg(cfg);
  let autopilot = { on: !!ap.on };
  if (ap.on) {
    const run = readJson(AUTOPILOT_FILE, {});
    let d = null; try { d = autopilotDecision(w, cfg, run); } catch (_) { }
    autopilot = { on: true, since: run.since || null,
      next: d && d.go ? (d.next ? d.next.id : null) : null,
      stop: d && !d.go ? { kind: d.kind, reason: d.reason, ask: d.ask || null } : null };
  }
  const questions = openQuestions(w);
  const notes = (w.notes || []).filter(x => !x.consumedBy);
  const att = readAttention();
  const attention = Object.keys(att.sessions).map(sid => Object.assign({ session: sid }, att.sessions[sid]));
  // v0.34: autopilot stopping at a finished milestone and that milestone waiting for review are one thing to do
  const apGate = autopilot.stop && autopilot.stop.kind === 'gate' ? (awaitingReview.find(m => String(autopilot.stop.reason || '').includes(` ${m} is complete`)) || null) : null;
  const needsYou = [
    ...questions.map(q => ({ kind: 'question', item: q.id, text: q.question })),
    ...awaitingReview.map(m => Object.assign({ kind: 'milestone-review', milestone: m, text: `milestone ${m} is complete and waits for your review` }, m === apGate ? { autopilotStopped: true } : {})),
    ...(autopilot.stop && !['waiting', 'question'].includes(autopilot.stop.kind) && !apGate ? [{ kind: 'autopilot', text: autopilot.stop.reason }] : []),
    ...attention.map(a => ({ kind: 'claude', session: a.session, type: a.type || null, text: a.message || a.title || 'Claude Code is waiting for you', since: a.ts || null })),
    ...hardeningDue(w, cfg).map(r => ({ kind: 'hardening-due', release: r, text: `release ${r} is complete: add its hardening milestone (forge release harden ${r})` })),
    ...Object.keys(w.milestones || {}).filter(m => (w.milestones[m].hardening || {}).release).map(m => w.milestones[m].hardening.release)
      .filter(r => hardenAuditsDone(w, r)).map(r => ({ r, n: auditFindings(w, r).filter(g => !g.decision).length })).filter(x => x.n)
      .map(x => ({ kind: 'audit-triage', release: x.r, count: x.n, text: `${x.n} audit finding(s) of release ${x.r} wait for your triage (forge audit list ${x.r})` })),
  ];
  // v0.28: what the cockpit draws — the active milestone's tasks with the step each is at, every milestone's
  // shape (how it grew), and the switches with their meaning. Still read-only and still one call.
  const stageOf = (id, t) => {
    if (t.status !== 'IN_PROGRESS') return t.status === 'DONE' ? 'done' : t.status === 'BLOCKED' ? 'blocked' : t.status === 'CANCELLED' ? 'cancelled' : 'todo';
    if (verify && verify.item === id) return 'verify';
    const lw = live.find(x => x.id === id);
    if (lw) return /review|security/i.test(lw.agent || '') ? 'review' : /tester/i.test(lw.agent || '') ? 'test' : /explor|architect|planner/i.test(lw.agent || '') ? 'prepare' : 'implement';
    return fs.existsSync(path.join(FORGE, 'briefs', `${id}.md`)) ? 'cto' : 'brief';
  };
  const tasks = am ? ensureTaskOrder(w, am).filter(id => w.items[id]).map(id => {
    const t = w.items[id], lv = lastVerification(t);
    return { id, title: t.title, status: t.status, stage: stageOf(id, t), origin: originOf(t), criteria: (t.criteria || []).length,
      starts: (t.attempts || []).filter(a => a.outcome === 'started').length, failedAttempts: failedAttempts(t),
      lastVerify: lv ? { passed: !!lv.passed, ts: lv.ts } : null, blockReason: t.blockReason || null,
      worker: (live.find(x => x.id === id) || {}).agent || null };
  }) : [];
  const milestones = (w.milestoneOrder || []).filter(m => w.order.some(id => w.items[id].milestone === m)).map(m => {
    const ids = w.order.filter(id => w.items[id].milestone === m);
    const by = {}; STATUSES.forEach(st => by[st] = 0); ids.forEach(id => by[w.items[id].status]++);
    const origins = {}; ids.forEach(id => { const o = originOf(w.items[id]); origins[o] = (origins[o] || 0) + 1; });
    return { id: m, name: milestoneName(w, m) || null, release: releaseOf(w, m), total: ids.length, counts: by, origins,
      approved: !!(((w.gates || {})[m]) || {}).approved, hardening: !!(w.milestones[m] || {}).hardening };
  });
  const flat = flatOptions(cfg.options || {});
  const config = CONFIG_DOCS.filter(d => /^options\.[A-Za-z]+$/.test(d.key)).map(d => {
    const k = d.key.slice(8);
    return { key: k, value: flat[k] === undefined ? null : flat[k], default: d.def, group: d.group, what: d.what, change: d.change, risk: d.risk };
  });
  // v0.32: the Gate board — the milestone on its way out (the first one waiting for review, else the active one)
  let gate = null;
  const gm = awaitingReview.find(m => !((((w.gates || {})[m]) || {}).ship)) || am;
  if (gm) {
    const g = (w.gates || {})[gm] || {};
    const ids = w.order.filter(id => w.items[id].milestone === gm);
    const hasGate = Object.keys(gateCmds(cfg)).length > 0;
    const gv = g.verify || null; const runG = hasGate ? gateRunning(gm) : null;
    // the code changed after the last green run when a task closed after it (cheap: no tree hashing on a poll)
    const closedAfter = gv ? ids.some(id => { const a = [...(w.items[id].attempts || [])].reverse().find(x => x.outcome === 'passed'); return a && a.ts > gv.ts; }) : false;
    gate = { milestone: gm, name: milestoneName(w, gm) || null, total: ids.length,
      done: ids.filter(id => ['DONE', 'CANCELLED'].includes(w.items[id].status)).length, complete: milestoneComplete(w, gm),
      gateAt: gateAt(cfg), hasGate,
      fullRun: !hasGate ? null : runG ? { state: 'running', since: runG.since, expectedMs: gv ? (gv.durationMs || null) : null }
        : gv ? { state: gv.passed ? 'green' : 'red', ts: gv.ts, retry: !!gv.retry, changedSince: !!(gv.passed && closedAfter),
                 failed: (gv.results || []).filter(r => r.exit !== 0).map(r => r.kind) } : { state: 'none' },
      security: g.security ? { agent: g.security.agent, ts: g.security.ts } : null,
      securityOff: String(((cfg.options || {}).security) || '') === 'off',
      approved: !!g.approved, ship: g.ship ? { pr: g.ship.pr || null, ts: g.ship.ts } : null, perMilestone: perMilestone(cfg) };
  }
  return { schema: 2, forge: VERSION, ts: ts(), project: cfg.project || path.basename(PROJECT), phase: cfg.phase || null,
    counts, milestone, awaitingReview, inProgress, verify, autopilot, questions, notes, attention, needsYou, tasks, milestones, config,
    gate, recent: recentEvents(12) };
}
// First pass: done with no failed attempt AND no attempt corrected mid-flight by review findings.
// Clean run (unchanged): one start, no failed attempt, no failed verify run.
function firstPass(item) {
  const at = item.attempts || [];
  return !at.some(a => a.outcome === 'failed') && !at.some(a => a.corrected);
}
// The kind of a failed attempt. Records older than v0.22 carry no kind; their diagnosis note says
// whether a reviewer rejected green checks ("Review (opus) REJECT", "fresh-context review: request-changes").
function failKind(a) {
  if (a.kind) return a.kind;
  return /\breview(er|s)?\b[^\n]{0,80}\b(reject|request[- ]changes|block)/i.test(String(a.note || '')) ? 'review' : 'worker';
}
// Review tier an item went through, from recorded review dispatches: 'none', or the model family of the reviewer.
function reviewTier(w, item) {
  const models = [];
  for (const d of ((w || {}).dispatchLog || [])) if (d.item === item.id && d.purpose === 'review') models.push(String(d.model || 'unrecorded'));
  for (const d of (item.dispatches || [])) if (d.kind !== 'message' && /reviewer/i.test(String(d.agent || ''))) models.push(String(d.model || 'unrecorded'));
  if (!models.length) return 'none';
  const fams = [...new Set(models.map(m => modelFamily(m) || (/^(opus|sonnet|haiku)$/.test(m) ? m : null)).filter(Boolean))];
  return fams.includes('opus') ? 'opus' : fams.includes('sonnet') ? 'sonnet' : fams.includes('haiku') ? 'haiku' : 'unrecorded';
}
function autopilotMode(cfg) { return (((cfg || {}).options) || {}).autopilotMode === 'runner' ? 'runner' : 'session'; }
// v0.22.1: two verification tiers. verify.* runs on every task; gate.* (the slow lanes — the whole
// e2e suite, the database suite) runs at the milestone gate, on demand with task verify --full,
// after a high-risk task, and every options.fullVerifyEvery-th task. Field evidence (cisc, 4 Oct):
// the e2e suite in verify.* ran nine times in two hours — 67 of 131 minutes — and three of those
// runs failed on specs that were not the task's own.
function gateCmds(cfg) { return ((cfg || {}).gate) || {}; }
function fullVerifyEvery(cfg) { const n = parseInt((((cfg || {}).options) || {}).fullVerifyEvery, 10); return n > 0 ? n : 0; }
// v0.23: which criterion checks red-first skips (options.redFirst: smart — default — | all).
// 'guard': the criterion says it keeps something green (stay/keep/still … green/pass, unchanged, regression).
// 'new-spec': the check names a spec/test file that does not exist yet — the worker writes it.
const GUARD_RE = /\b(stays?|remains?|still|keeps?)\b[^.;]{0,40}\b(green|passing)\b|\bkeeps? (its|their)\b[^.;]{0,40}\blook\b/i;
function redFirstSkip(cfg, c) {
  if (String((((cfg || {}).options) || {}).redFirst || 'smart') === 'all') return null;
  if (c.guard === true || GUARD_RE.test(String(c.desc || ''))) return 'guard';
  // v0.23.3: a check made only of the project's own lane commands (e.g. npm run check && npm run test:e2e) is a suite guard
  { const lanes = new Set([...Object.values((cfg || {}).verify || {}), ...Object.values(gateCmds(cfg))].map(x => String(x).trim()));
    const ok = list => list.every(x => lanes.has(x.seg) || (x.inner && ok(x.inner)));
    const segs = lanes.size && !/[;|]|\$\(|`/.test(String(c.check || '')) ? expandSegments(c.check) : [];
    const gatesSet = new Set(Object.values(gateCmds(cfg)).map(x => String(x).trim()));
    const flat = list => list.flatMap(x => [x.seg, ...(x.inner ? flat(x.inner) : [])]);
    if (segs.length && ok(segs) && flat(segs).some(x => gatesSet.has(x))) return 'guard'; }
  const files = String(c.check || '').split(/\s+/).filter(t => /\.(spec|test)\.[cm]?[jt]sx?$/.test(t) && !/[*?]/.test(t));
  if (files.length && files.some(f => !fs.existsSync(path.resolve(PROJECT, f)))) return 'new-spec';
  return null;
}
// v0.23.4: gate lanes (the whole e2e / db suites) get their own timeout. Field (cisc, 13–14 Oct): the e2e suite grew
// to 530–600 s and Forge's fixed 600 s command timeout killed it — every full verify "failed", the retry had no
// failed-spec list and re-ran the whole lane into the same wall. Default 1800 s; a lane past 75% of it is flagged.
function gateTimeoutMs(cfg) { const n = parseFloat((((cfg || {}).options) || {}).gateTimeoutSec); return (n > 0 ? n : 1800) * 1000; }
function slowGateNote(cfg, lane, r) {
  if (r.timedOut) { out(`GATE LANE TIMED OUT: gate.${lane} was killed after ${Math.round(gateTimeoutMs(cfg) / 1000)} s — the suite outgrew the limit, nothing in it failed. Speed the suite up, or raise the limit: forge config set options.gateTimeoutSec <seconds>`); return; }
  if (r.ms > 0.75 * gateTimeoutMs(cfg)) out(`SLOW GATE LANE: gate.${lane} took ${Math.round(r.ms / 1000)} s of its ${Math.round(gateTimeoutMs(cfg) / 1000)} s limit (options.gateTimeoutSec).`);
}
function redFirstTimeoutMs(cfg) { const n = parseFloat((((cfg || {}).options) || {}).redFirstTimeoutSec); return (n > 0 ? n : 120) * 1000; }
// v0.22.2: the options every NEW project started with. The verification tiers are a default now, not a
// per-project setup step: fast lanes per task, a full run every third task, the red-first proof capped.
// v0.24: these are Forge's built-in defaults as of 0.24.0 (DEFAULT_CHANGES). Do not edit them to change a
// default — add a DEFAULT_CHANGES entry with the version and the evidence, so projects pinned to an older
// version keep theirs until their next milestone's first start.
function initOptions() {
  return Object.assign({ graphify: 'unset', web: 'unset', concurrency: 4 }, SWITCH_ON, // v0.20: 4 in parallel · v0.21: delegation switches on for new projects
    { modelRouting: 'fixed', models: Object.assign({}, MODEL_DEFAULTS), autopilotMode: 'session' }, // v0.22: every worker role pinned to a model id; the orchestrator is the session model
    { fullVerifyEvery: 3, redFirstTimeoutSec: 120, slowLaneSec: 120 }); // v0.22.2: verification tiers on by default
}
// v0.22.2: one defaults file per machine (options only) — so a model map or a verification setting chosen
// once applies to every project without a command. v0.24: read live as a layer (configLayers), not copied at init.
function userDefaultsFile() {
  return process.env.FORGE_DEFAULTS || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'forge', 'defaults.json');
}
let UD_WARNED = false;
function loadUserDefaults() {
  // v0.24: read on every config load (a live layer) — a broken file is reported once and ignored, never fatal (hooks read it too)
  let d = null;
  try { d = JSON.parse(fs.readFileSync(userDefaultsFile(), 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT' && !UD_WARNED) { UD_WARNED = true; process.stderr.write(`forge: machine defaults ${userDefaultsFile()} is unreadable (${e.message}) — ignored.\n`); } return null; }
  return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
}
// v0.22.2: a verify.* lane that keeps taking longer than options.slowLaneSec (default 120 s) belongs in
// gate.*. Measured from the recorded verifications (each check carries its ms), last ten runs of the lane.
const SLOW_LANE_NAME_RE = /^(e2e|db|database|integration|browser|playwright|cypress|acceptance|smoke)$/i;
function slowLaneSec(cfg) { const n = parseFloat((((cfg || {}).options) || {}).slowLaneSec); return n > 0 ? n : 120; }
function slowLanes(cfg, w) {
  const lim = slowLaneSec(cfg) * 1000, res = [];
  for (const [k, cmd] of Object.entries((cfg || {}).verify || {})) {
    const obs = [];
    for (const id of ((w || {}).order || [])) for (const v of ((w.items[id] || {}).verifications || [])) for (const r of (v.results || [])) if (r.kind === `project:${k}` && r.ms > 0 && !r.affected) obs.push({ ts: v.ts, ms: r.ms });
    const last = obs.sort((a, b) => String(a.ts).localeCompare(String(b.ts))).slice(-10);
    if (!last.length) { if (SLOW_LANE_NAME_RE.test(k)) res.push({ lane: k, cmd, runs: 0, avgMs: null, byName: true }); continue; }
    const avg = last.reduce((a, b) => a + b.ms, 0) / last.length;
    if (avg > lim) res.push({ lane: k, cmd, runs: last.length, avgMs: avg, byName: false });
  }
  return res;
}
function slowLaneLine(cfg, sl) {
  const move = `forge config set gate.${sl.lane} ${JSON.stringify(sl.cmd)} && forge config unset verify.${sl.lane}`;
  return sl.byName
    ? `verify.${sl.lane} is named like a slow suite and has no recorded run yet — gate tier unless it finishes under ${slowLaneSec(cfg)} s: ${move}`
    : `verify.${sl.lane} averages ${Math.round(sl.avgMs / 1000)} s over its last ${sl.runs} run(s) (limit options.slowLaneSec ${slowLaneSec(cfg)}) — it runs on every task: ${move}`;
}
// Why this verify should run the gate tier too — null when it should not.
function fullVerifyReason(w, cfg, item, forced) {
  if (!Object.keys(gateCmds(cfg)).length) return null;
  if (forced) return 'requested (--full)';
  if (isHighRisk(item) && (((cfg || {}).options) || {}).fullVerifyHighRisk !== false) return `high-risk task (${itemDomains(item).filter(d => HIGH_RISK_DOMAINS.includes(d)).join(', ')})`;
  const n = fullVerifyEvery(cfg);
  if (!n) return null;
  // tasks of this milestone closed since the last full verification
  const since = [];
  let lastFull = 0;
  for (const id of w.order) { const t = w.items[id]; for (const v of (t.verifications || [])) if (v.full && v.passed) { const x = Date.parse(v.ts); if (x > lastFull) lastFull = x; } }
  for (const id of w.order) { const t = w.items[id]; if (t.milestone !== item.milestone || t.status !== 'DONE') continue; const pz = [...(t.attempts || [])].reverse().find(a => a.outcome === 'passed'); if (pz && Date.parse(pz.ts) > lastFull) since.push(id); }
  return since.length >= n ? `${since.length} task(s) closed since the last full verification (options.fullVerifyEvery ${n})` : null;
}
// v0.23: the verification plan for gate lanes.
//  - forced (--full) or high-risk → every gate lane, locally
//  - the milestone's latest verification was a FAILED full and no full has passed since → retry: only the
//    gate lanes that failed (Playwright: the failed spec files; cfg.gateRetry.<lane> replaces the command);
//    a passing retry counts as the full (the other lanes passed on the failed run's tree and CI runs the
//    whole suite on every push). Field evidence: 4b ran three ~13-min fulls in a row; 5 of 11 fulls failed.
//  - every-Nth with options.fullTier ci → no local gate lanes; the milestone branch's latest CI run decides
//  - otherwise every gate lane when fullWhy says so
function lastMilestoneVerification(w, item) {
  let best = null;
  for (const id of w.order) { const t = w.items[id]; if (!t || t.milestone !== item.milestone) continue;
    for (const v of (t.verifications || [])) if (!best || v.ts > best.ts) best = v; }
  return best;
}
function fullPlan(w, cfg, item, fullWhy, forced, allLanes) {
  const gates = Object.keys(gateCmds(cfg));
  const o = (cfg || {}).options || {};
  if (!gates.length) return { why: fullWhy, lanes: [], full: false, retry: false };
  const highRisk = isHighRisk(item) && o.fullVerifyHighRisk !== false;
  // a failed full leaves the milestone red: every following verify re-runs the failed lanes until they pass
  // (--full and --all-lanes run every lane; a high-risk task always does)
  if (!forced && !allLanes && !highRisk && o.gateRetry !== false && o.gateRetry !== 'false') {
    const lv = lastMilestoneVerification(w, item);
    if (lv && lv.full && !lv.passed && !lv.ciTier) {
      const bad = (lv.results || []).filter(r => r.exit !== 0 && /^(gate|baseline):/.test(r.kind));
      const lanes = [...new Set(bad.map(r => r.kind.replace(/^(gate|baseline):/, '')).filter(k => gates.includes(k)))];
      const failedSpecs = {};
      for (const r of bad) if (r.failedSpecs && String(r.kind).startsWith('gate:')) failedSpecs[r.kind.slice(5)] = r.failedSpecs;
      // a lane that only timed out did not fail: there is nothing narrower to retry, so this is a full run again
      if (bad.filter(r => String(r.kind).startsWith('gate:')).every(r => r.timedOut || r.exit === -1)) return { why: fullWhy || `the last full verification (${lv.ts.slice(11, 16)}) timed out — re-running the gate lanes`, lanes: gates, full: true, retry: false };
      if (lanes.length) return { why: `retry of the failed full verification (${lv.ts.slice(11, 16)}): only ${lanes.join(', ')} — options.gateRetry (every lane: --all-lanes)`, lanes, full: true, retry: true, failedSpecs };
    }
  }
  if (!fullWhy) return { why: null, lanes: [], full: false, retry: false };
  // CI as the periodic tier. A fix task (origin discovery/review) runs locally: CI cannot turn green before its
  // own commit is pushed, and pushing needs a passing verify. Only a run on the branch's pushed tip counts; no run,
  // no gh, or a branch that is not pushed → the local full run (the tier is never silently off).
  if (!forced && !highRisk && String(o.fullTier || 'local') === 'ci' && !['discovery', 'review'].includes(item.origin || '')) {
    const br = milestoneBranch(cfg, item.milestone);
    const c = ciStatus(br, o.ciWorkflow || null);
    const tip = (() => { const gc = gitCfg(cfg); const r = git(['rev-parse', '--verify', '--quiet', `refs/remotes/${gc.remote}/${br}`]); return r.code === 0 ? r.out : null; })();
    const onTip = c && !c.none && (!tip || !c.sha || c.sha === tip);
    if (onTip && c.status === 'completed') {
      const ok = c.conclusion === 'success';
      return { why: `${fullWhy} — CI on ${br} is the full tier (options.fullTier ci)`, lanes: [], full: ok, retry: false,
        ci: { kind: 'gate:ci', cmd: `gh run list --branch ${br}`, exit: ok ? 0 : 1, ms: 0, note: `CI ${c.conclusion} on ${String(c.sha || '').slice(0, 7)}`, tail: ok ? '' : `CI ${c.conclusion} on ${br} (${c.url || ''}). A pushed task broke the full suite: record a discovery and open the fix under the task that broke it (--origin discovery --parent <task>) — a fix task verifies locally. To verify this task locally instead: forge task verify ${item.id} --full` } };
    }
    if (onTip) return { why: null, lanes: [], full: false, retry: false, ci: { kind: 'gate:ci', cmd: `gh run list --branch ${br}`, exit: 0, ms: 0, note: `CI ${c.status} on ${br} — checked again at the next verify` } };
    // no run on the pushed tip, gh unavailable, or not pushed: the local full run
  }
  return { why: fullWhy, lanes: gates, full: true, retry: false };
}
// 'direct' when the lane ends in an UNFILTERED `playwright test`, 'npm' when it is `npm run <script>` whose script
// does; null otherwise (filtered lanes — --project, --grep, paths — are not "the whole suite")
function lanePlaywright(cfg, cmd, anyArgs) {
  const whole = /(^|&&|;)\s*(npx\s+)?playwright\s+test\s*$/;
  const c = String(cmd || '');
  if (whole.test(c)) return 'direct';
  if (anyArgs && /(^|&&|;)\s*(npx\s+)?playwright\s+test\b[^&;|]*$/.test(c)) return 'direct';
  // v0.23.5: `npm run <script> -- <args>` (e.g. a --shard) is still the Playwright lane for failure parsing and
  // retries (anyArgs), but not "the whole suite" for criterion coverage
  const m = c.match(/^\s*npm\s+run\s+([\w:.-]+)(\s+--\s+.*)?\s*$/);
  if (m && (!m[2] || anyArgs)) { const pkg = readJson(path.join(PROJECT, 'package.json'), null); const sc = pkg && pkg.scripts && pkg.scripts[m[1]]; if (sc && whole.test(sc)) return 'npm'; }
  return null;
}
// The retry re-runs the spec FILES that failed in the full run (parsed from its output — Playwright's own
// --last-failed list is overwritten by every later run). cfg.gateRetry.<lane> overrides; 'off' disables.
function gateRetryCmd(cfg, lane, specs) {
  const set = ((cfg || {}).gateRetry || {})[lane];
  if (set === 'off' || set === false) return null;
  if (set) return set;
  // a shard argument is dropped: the failed files run whole, not 1/N of them
  const cmd = String(gateCmds(cfg)[lane] || '').replace(/\s+--shard[= ]\S+/g, '').replace(/\s+--\s*$/, '');
  const kind = lanePlaywright(cfg, cmd, true);
  if (!kind || !specs || !specs.length) return null;
  const q = f => /^[\w@./-]+$/.test(f) ? f : `'${f.replace(/'/g, `'\\''`)}'`;
  return `${cmd}${kind === 'npm' && !/\s--(\s|$)/.test(cmd) ? ' --' : ''} ${specs.map(q).join(' ')}`;
}
// v0.23: a criterion check that only runs part of an e2e gate lane is covered when that lane ran and passed in
// the same verify. Only a bare `npx playwright test <files/filters>` counts — any flag, env or chaining runs it.
// v0.23.3: lines of a brief that tell the worker to run what verify runs. The criteria list, Forge's own sections
// and orchestrator notes are skipped; a spec named in this task's own criteria checks is the worker's.
function briefRunProblems(cfg, item, text) {
  const own = new Set(); for (const c of (item.criteria || [])) for (const t of String(c.check || '').split(/\s+/)) if (/\.(spec|test)\.[cm]?[jt]sx?$/.test(t)) own.add(t.replace(/^\.\//, ''));
  const gates = Object.values(gateCmds(cfg)).map(x => String(x).trim()).filter(Boolean);
  // targets of this task's criterion checks other than its own spec: verify runs them on every verify anyway
  const critTargets = new Set(); for (const c of (item.criteria || [])) for (const m of String(c.check || '').matchAll(/playwright\s+test\s+((?:\s*(?:-\S+|[\w@.\/-]+))+)/g)) for (const t of m[1].trim().split(/\s+/)) if (!t.startsWith('-')) critTargets.add(t.replace(/^\.\//, ''));
  // a task that works ON the test setup itself (runner, CI, Playwright config) legitimately runs suites
  const infra = ((item.scope || {}).allowed || []).some(g => /playwright\.config|scripts\/(e2e|db)|\.github\/|vitest\.config|supabase\/tests/.test(String(g)));
  if (infra) return [];
  const probs = []; let section = '';
  for (const raw of String(text || '').split('\n')) {
    if (/^##\s/.test(raw)) { section = raw.toLowerCase(); continue; }
    if (/acceptance criteria|what you run|project verification commands/.test(section) || /^\s*_/.test(raw)) continue;
    // only instructions: the line (or a sentence in it) tells the worker to run something
    const line = raw.replace(/`/g, '');
    if (!/(^|[.;:]\s+|^\s*(?:[-*]|\d+[.)])\s+|\b(?:then|and|also)\s+)(re-?run|run|execute)\b/i.test(line)) continue;
    const l = raw.trim().slice(0, 140);
    // hard: serial Playwright and a whole gate lane — unambiguous; soft: every spec, other tasks' specs
    if (/playwright\b[^;]*--workers[= ]1\b|--workers[= ]1\b[^;]*playwright/.test(line)) { probs.push({ hard: true, why: `serial Playwright (--workers=1): "${l}"` }); continue; }
    const g = gates.find(x => new RegExp(`(^|[\\s(])${x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\s+--\\s)(\\s|$|[,.;)])`).test(line));
    if (g) { probs.push({ hard: true, why: `a gate lane, whole (${g}): "${l}"` }); continue; }
    if (/\b(re-?run|run)\s+(every|all|the whole|the full|the entire)\s+(specs?|tests?|suites?|e2e)\b/i.test(line)) { probs.push({ hard: false, why: `the whole suite / every spec: "${l}"` }); continue; }
    const targets = []; for (const m of line.matchAll(/playwright\s+test\s+((?:\s*(?:-\S+|[\w@.\/-]+))+)/g)) for (const t of m[1].trim().split(/\s+/)) if (/^(e2e|tests?)\//.test(t) || /\.(spec|test)\.[cm]?[jt]sx?$/.test(t)) targets.push(t.replace(/^\.\//, '').replace(/[,.]$/, ''));
    const others = [...new Set(targets)].filter(t => !own.has(t) && !t.includes(item.id));
    const inCriteria = others.filter(t => critTargets.has(t) || [...critTargets].some(c => t.startsWith(c) || c.startsWith(t)));
    if (inCriteria.length) probs.push({ hard: true, why: `specs that are this task's criterion checks — verify runs them on every verify (${inCriteria.slice(0, 4).join(', ')}): "${l}"` });
    else if (others.length >= 2) probs.push({ hard: false, why: `other tasks' specs (${others.slice(0, 4).join(', ')}${others.length > 4 ? ' …' : ''}): "${l}"` });
  }
  return probs;
}
// v0.23.3: `npm run x` expanded through package.json scripts into its command segments (depth 3)
function expandSegments(cmd, depth = 0) {
  const out2 = [];
  for (const seg of String(cmd || '').split(/&&/).map(x => x.trim()).filter(Boolean)) {
    const m = seg.match(/^npm\s+run\s+([\w:.-]+)\s*$/) || seg.match(/^npm\s+(test)\s*$/);
    const pkg = m && depth < 3 ? readJson(path.join(PROJECT, 'package.json'), null) : null;
    const sc = pkg && pkg.scripts && pkg.scripts[m[1]];
    if (sc && !/[;|]/.test(sc)) { const inner = expandSegments(sc, depth + 1); if (inner) { out2.push({ seg, inner }); continue; } }
    out2.push({ seg });
  }
  return out2;
}
// covered when every segment of the check (expanding npm scripts) is a lane command that ran and passed in this verify
function coveredBySegments(check, results) {
  const passed = new Set(results.filter(r => r.exit === 0 && !r.covered && !r.retry && /^(project|gate):/.test(String(r.kind))).map(r => String(r.cmd || '').trim()));
  if (!passed.size || /[;|]|\$\(|`/.test(String(check || ''))) return null;
  const ok = list => list.every(x => passed.has(x.seg) || (x.inner && ok(x.inner)));
  const segs = expandSegments(check);
  return segs.length && ok(segs) ? 'lanes' : null;
}
function coveringLane(cfg, check, results) {
  if ((((cfg || {}).options) || {}).gateCovers === false || (((cfg || {}).options) || {}).gateCovers === 'false') return null;
  if (!/^\s*(npx\s+)?playwright\s+test(\s+[^\s;&|<>$`'"-][^\s;&|<>$`'"]*)*\s*$/.test(String(check || ''))) return null;
  for (const r of results) {
    if (!String(r.kind).startsWith('gate:') || r.exit !== 0 || r.note && /^retry/.test(r.note)) continue;
    const k = r.kind.slice(5);
    if (r.retry) continue;
    if (lanePlaywright(cfg, gateCmds(cfg)[k] || r.cmd)) return k;
  }
  return null;
}
// v0.22.1: the latest CI run on a branch, through the GitHub CLI; null when gh or the branch is unavailable.
function ciStatus(branch, workflow) {
  if (!branch) return null;
  try {
    const r = spawnSync(process.env.FORGE_GH || 'gh', ['run', 'list', '--branch', branch, ...(workflow ? ['--workflow', workflow] : []), '--limit', '1', '--json', 'status,conclusion,headSha,url,name,createdAt'], { cwd: PROJECT, encoding: 'utf8', timeout: 15000 });
    if (r.status !== 0) return null;
    const arr = JSON.parse(r.stdout || '[]');
    if (!arr.length) return { branch, none: true };
    const x = arr[0];
    return { branch, status: x.status, conclusion: x.conclusion || null, sha: x.headSha || null, url: x.url || null, name: x.name || null, ts: x.createdAt || null };
  } catch (_) { return null; }
}
function ciLine(c) {
  if (!c) return null;
  if (c.none) return `CI: no run on ${c.branch} yet`;
  const who = c.sha ? ` (${c.sha.slice(0, 7)})` : '';
  if (c.status !== 'completed') return `CI: ${c.status} on ${c.branch}${who}`;
  return `CI: ${c.conclusion || 'completed'} on ${c.branch}${who}${c.url ? ` — ${c.url}` : ''}`;
}

// Task domains (--domain): which domain packs a brief carries, and whether the task is high-risk.
const HIGH_RISK_DOMAINS = ['auth', 'data', 'payments', 'migrations', 'security'];
const DOMAIN_PACKS = { api: 'backend.md', backend: 'backend.md', data: 'backend.md', migrations: 'backend.md',
  auth: 'security.md', security: 'security.md', payments: 'security.md', secrets: 'security.md',
  frontend: 'frontend.md', ui: 'frontend.md', ux: 'design-ux.md', tests: 'testing.md' };
function itemDomains(item) { return (item.domains || []).map(d => String(d).toLowerCase()); }
function isHighRisk(item) { return itemDomains(item).some(d => HIGH_RISK_DOMAINS.includes(d)); }
function packsFor(item) {
  const set = [];
  for (const d of itemDomains(item)) { const p = DOMAIN_PACKS[d]; if (p && !set.includes(p)) set.push(p); }
  if (itemDomains(item).some(d => ['auth', 'security', 'payments', 'secrets', 'data'].includes(d)) && !set.includes('security.md')) set.push('security.md');
  return set;
}
const PACKS_DIR = path.join(PLUGIN_ROOT, 'skills', 'forge-domain-packs', 'references');
const CONTEXT_DIR = path.join(FORGE, 'context');
function launchesOf(item, agentRe) { return (item.dispatches || []).filter(d => d.kind !== 'message' && agentRe.test(String(d.agent || ''))); }

// v0.21 (C2): the forge-explorer prompt that assembles a task's context pack (writes nothing itself)
function contextPackPrompt(item, cfg) {
  const L = [];
  L.push(`# Explore brief — ${item.id}: context pack`);
  L.push('', `Assemble the context a worker needs for this task and RECORD it — do not implement anything. You are read-only on the code.`);
  L.push('', `## The task`, `${item.title}${item.objective ? ` — ${item.objective}` : ''}`);
  if ((item.criteria || []).length) { L.push('', `Acceptance criteria:`); item.criteria.forEach((c, i) => L.push(`${i + 1}. ${c.desc}`)); }
  L.push(`Allowed scope: ${((item.scope || {}).allowed || []).join(', ') || '(not set yet)'}`);
  if (item.component) L.push(`Tagged: ${item.component}`);
  if ((item.domains || []).length) L.push(`Domains: ${item.domains.join(', ')}${isHighRisk(item) ? ' (high-risk)' : ''}`);
  L.push('', `## Sources to read`);
  if (cfg.specDir) L.push(`- the spec: \`${cfg.specDir}/\` — only the sections this task touches`);
  L.push(`- decisions and discoveries: \`forge/decisions.md\`, \`forge/discoveries.md\` — only the entries that bind this task`);
  for (const p of packsFor(item)) L.push(`- domain pack: \`${path.relative(PROJECT, path.join(PACKS_DIR, p)).split(path.sep).join('/')}\``);
  L.push(`- the code under the allowed scope and what it calls${(((cfg.options || {}).graphify === 'use') && fs.existsSync(path.join(PROJECT, 'graphify-out', 'graph.json'))) ? ' — use `graphify query` / `graphify affected` first' : ''}`);
  L.push('', `## Write the pack with exactly these sections`,
    `## Relevant files — path and one line on why`,
    `## Patterns to follow — existing code the change should look like (paths)`,
    `## Invariants — what must stay true after the change`,
    `## Spec — the sections that apply, quoted briefly with file references`,
    `## Decisions and discoveries — the entries that bind this task`,
    `## Domain rules — the pack lines that apply`,
    '', `Keep it under 6 KB. Facts with file references; mark inferences as such.`,
    '', `## Record it`,
    `Pipe the pack into Forge (it writes forge/context/${item.id}.md; nothing else may):`,
    `  node "${__filename}" context save ${item.id} <<'PACK'`, `  …the pack…`, `  PACK`,
    `Then reply with one line: the path and its size.`);
  { const xm = modelRouting(cfg) === 'fixed' ? modelFor(cfg, 'explorer') : 'haiku';
    L.push('', `_Orchestrator: dispatch this to forge-explorer (${xm}) and record it: forge dispatch --agent forge-explorer --purpose explore --item ${item.id} --model ${xm}._`); }
  return L;
}

// the commit a milestone's work started from: the previous gate's head, else its first task's start
function milestoneBase(w, m) {
  const seqA = milestoneSeq(w);
  for (const p of seqA.slice(0, seqA.indexOf(m)).reverse()) { const pc = ((w.gates || {})[p] || {}).commits; if (pc && pc.head) return pc.head; }
  const starts = w.order.map(id => w.items[id]).filter(t => t.milestone === m && t.commitBase)
    .map(t => ({ b: t.commitBase, at: Date.parse((t.attempts.find(a => a.outcome === 'started') || {}).ts || 0) }))
    .sort((a, b) => a.at - b.at);
  return starts.length ? starts[0].b : null;
}

function regenDashboard() {
  if (process.env.FORGE_DEFER_REGEN === '1') return; // v0.19.1: a change script regenerates once, at its end
  // v0.33: Home lists what just happened, read from the trace — and this command's own line is written when the
  // process ends. A command that will be listed there (task start/done/verify…, see eventText) is drawn once, at
  // exit, after its line exists; drawn now, the page would always be one event behind. Everything else: now.
  if (!TRACED && commandIsAnEvent()) { REGEN_AT_EXIT = true; return; }
  regenNow();
}
function regenNow() {
  try { usageAutoRefresh(loadConfig()); } catch (_) { /* never block state ops */ }
  try { generateDashboard(); } catch (_) { /* dashboard is best-effort; never block state ops */ }
}
function commandIsAnEvent() {
  const cmd = process.argv.slice(2).join(' ').slice(0, 300);
  try { return !!(eventText({ cmd, outcome: 'ok' }) || eventText({ cmd, outcome: 'exit', exit: 1 })); } catch (_) { return false; }
}

// v0.33: Geist and Geist Mono (SIL OFL 1.1 — plugins/forge/fonts/OFL.txt), Latin subset, embedded so the page looks the
// same on every machine and still fetches nothing. A missing font file is not an error: the system face is used.
// v0.34: where each milestone is live. options.environments names the branches a milestone travels through,
// in order ("staging=staging, demo=demo-663d25ba, production=main"). Forge reads the local view of each
// branch (the remote-tracking ref when there is one) and never fetches. A milestone is on a branch when
// the commit it shipped at (never shipped: every closed task's last commit) is in that branch's history,
// or when its pull request number or its gate-record commit is named in a commit message there. The last
// two cover squash and rebase merges, where the original commits never arrive. null = Forge cannot tell.
function dashEnvs(cfg) {
  const raw = (cfg.options || {}).environments;
  const list = (Array.isArray(raw) ? raw : String(raw || '').split(',')).map(x => String(x).trim()).filter(Boolean).slice(0, 6);
  const envs = list.map(x => { const i = x.indexOf('='); return { label: (i > 0 ? x.slice(0, i) : x).trim(), branch: (i > 0 ? x.slice(i + 1) : x).trim() }; })
    .filter(e => e.label && /^[\w.\/-]+$/.test(e.branch));
  envs.forEach(e => { const one = e.label[0].toUpperCase(); e.short = envs.filter(x => x.label[0].toUpperCase() === one).length > 1 ? e.label.slice(0, 2) : one; });
  return envs;
}
// Merges only add: once a milestone is on a branch it stays there. So Forge keeps a ledger beside its state
// (forge/state/live.json) and each redraw only looks at what is new: one local lookup of where the branches
// point, and, for a branch that moved, the commits that arrived since the last look. The whole history is
// read once per branch — the first time, or again if the branch was rewritten (its old tip is no longer in
// it). Nothing here touches the network; delete the file to make Forge look at everything again.
const LIVE_FILE = path.join(STATE, 'live.json');
function envReach(w, cfg) {
  const envs = dashEnvs(cfg); if (!envs.length) return null;
  const remote = gitCfg(cfg).remote, seq = milestoneSeq(w);
  const tips = {};
  git(['for-each-ref', '--format=%(refname) %(objectname)', `refs/remotes/${remote}`, 'refs/heads']).out.split('\n').forEach(l => { const i = l.indexOf(' '); if (i > 0) tips[l.slice(0, i)] = l.slice(i + 1); });
  let led = { v: 1, envs: {} };
  try { const j = JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8')); if (j && j.v === 1 && j.envs) led = j; } catch (_) { /* first look */ }
  // what Forge knows about a milestone that a branch can be checked for
  const E = {};
  for (const m of seq) {
    const ship = ((w.gates || {})[m] || {}).ship || null;
    const heads = ship && ship.head ? [ship.head] : [...new Set(w.order.filter(id => w.items[id].milestone === m && w.items[id].status === 'DONE')
      .map(id => w.items[id].commits).filter(c => c && c.head && c.count > 0).map(c => c.head))];
    const pr = ship && ship.pr ? (String(ship.pr).match(/\/pull\/(\d+)/) || [])[1] || null : null;
    E[m] = { heads, pr, sig: `${heads.join(',')}|${pr || ''}` };
  }
  const isAnc = (a, b) => git(['merge-base', '--is-ancestor', a, b]).code === 0;
  let dirty = false;
  for (const e of envs) {
    e.ref = [`refs/remotes/${remote}/${e.branch}`, `refs/heads/${e.branch}`].find(r => tips[r]) || null; e.found = !!e.ref;
    if (!e.ref) continue;
    const tip = tips[e.ref];
    let L = led.envs[e.branch];
    if (!L || L.ref !== e.ref || !L.tip || (L.tip !== tip && !isAnc(L.tip, tip))) { L = led.envs[e.branch] = { ref: e.ref, tip: null, on: {}, miss: {} }; dirty = true; }
    const todo = seq.filter(m => !L.on[m] && (L.tip !== tip || L.miss[m] !== E[m].sig));
    if (!todo.length) continue;
    // the commits that arrived since the last look (everything, the first time): their ids and their messages
    const shas = new Set(); let text = '';
    if (L.tip !== tip) {
      git(['log', '--format=%H%x1f%s%n%b%x1e', ...(L.tip ? [`${L.tip}..${tip}`] : ['-n', '20000', tip])], { timeout: 60000 }).out.split('\x1e').forEach(rec => {
        const i = rec.indexOf('\x1f'); if (i < 0) return; shas.add(rec.slice(0, i).trim()); text += rec.slice(i + 1) + '\n'; });
    }
    const first = !L.tip;
    for (const m of todo) {
      const ev = E[m], late = !first && L.miss[m] !== ev.sig;   // late: evidence Forge did not have when it last looked at this branch
      const by = ev.heads.length && ev.heads.every(h => shas.has(h) || (late && isAnc(h, tip))) ? 'commit'
        : ev.pr && (new RegExp(`#${ev.pr}(?!\\d)`).test(text) || (late && git(['log', '-n', '1', '--format=%H', '-E', `--grep=#${ev.pr}([^0-9]|$)`, tip]).out)) ? 'pull request'
        : text.includes(`milestone ${m}: gate record`) ? 'gate record' : null;
      if (by) { L.on[m] = { at: ts(), by }; delete L.miss[m]; } else L.miss[m] = ev.sig;
    }
    L.tip = tip; dirty = true;
  }
  if (dirty) { try { fs.mkdirSync(STATE, { recursive: true }); fs.writeFileSync(LIVE_FILE + '.tmp', JSON.stringify(led, null, 1)); fs.renameSync(LIVE_FILE + '.tmp', LIVE_FILE); } catch (_) { /* a ledger that cannot be written is rebuilt next time */ } }
  const on = {};
  for (const m of seq) on[m] = envs.map(e => { const L = e.ref ? led.envs[e.branch] : null; return !L ? null : L.on[m] ? true : (E[m].heads.length || E[m].pr) ? false : null; });
  let fetched = null; try { fetched = fs.statSync(path.join(PROJECT, '.git', 'FETCH_HEAD')).mtimeMs; } catch (_) { /* never fetched, or not a plain checkout */ }
  return { envs: envs.map((e, i) => ({ label: e.label, branch: e.branch, short: e.short, found: e.found,
    latest: [...seq].reverse().find(m => on[m][i] === true) || null, count: seq.filter(m => on[m][i] === true).length })), on, fetched };
}

let DASH_FONTS;
function dashFonts() {
  if (DASH_FONTS !== undefined) return DASH_FONTS;
  const face = (family, weight, file) => `@font-face{font-family:"${family}";font-style:normal;font-weight:${weight};font-display:swap;src:url(data:font/woff2;base64,${fs.readFileSync(path.join(__dirname, '..', 'fonts', file)).toString('base64')}) format("woff2")}`;
  try { DASH_FONTS = [face('Outfit', '100 900', 'outfit-latin.woff2'), face('DM Mono', '400', 'dm-mono-latin-400.woff2'), face('DM Mono', '500', 'dm-mono-latin-500.woff2')].join(' '); } catch (_) { DASH_FONTS = ''; }
  return DASH_FONTS;
}

function generateDashboard() {
  const cfg = loadConfig(); // v0.24: the effective configuration
  if (!cfg) return; // no project yet
  const w = readJson(WORK_FILE, { items: {}, order: [] });
  const pf = readJson(PREFLIGHT_FILE, null);
  const base = readJson(BASELINE_FILE, null);
  const decisions = parseLog(DECISIONS_FILE, 12);
  const discoveries = parseLog(DISCOVERIES_FILE, 12);

  const counts = { TODO: 0, IN_PROGRESS: 0, BLOCKED: 0, DONE: 0, CANCELLED: 0 };
  let ready = 0;
  const byMilestone = {};
  for (const id of w.order) {
    const t = w.items[id];
    counts[t.status] = (counts[t.status] || 0) + 1;
    const isReady = t.status === 'TODO' && t.deps.every(d => !w.items[d] || w.items[d].status === 'DONE') && t.criteria.length > 0 && ((t.scope || {}).allowed || []).length > 0;
    if (isReady) ready++;
    const m = t.milestone || '(no milestone)';
    (byMilestone[m] = byMilestone[m] || []).push({ t, isReady });
  }
  const total = w.order.length;
  const pct = total ? Math.round(100 * counts.DONE / total) : 0;

  // v0.33: the snapshot the cockpit reads is taken first — task rows carry the step it puts them at
  const CP = (() => { try { return cockpitPages(statusSnapshot()); } catch (_) { return cockpitPages(null); } })();
  const ENVR = envReach(w, cfg);
  // one bar cut by state, the same five everywhere: closed, being built, waiting on the owner, failed, not started
  const closedAll = () => (counts.DONE || 0) + (counts.CANCELLED || 0);
  const stOf = t => isQuestionBlock(t) ? 'you' : t.status === 'IN_PROGRESS' ? 'run' : ['DONE', 'CANCELLED'].includes(t.status) ? 'ok' : failedAttempts(t) > 0 ? 'bad' : 'off';
  const stCount = list => { const c = { ok: 0, run: 0, you: 0, bad: 0, off: 0 }; list.forEach(t => c[stOf(t)]++); return c; };
  const stWords = c => `${c.ok} closed, ${c.run} running, ${c.you} waiting on you, ${c.bad} failed, ${c.off} to do`;
  const sbar = (c, label) => `<span class="sbar" role="img" aria-label="${esc(label)}">${['ok', 'run', 'you', 'bad', 'off'].filter(k => c[k]).map(k => `<i class="${k}" style="flex:${c[k]}"></i>`).join('')}</span>`;
  const chip = (label, color) =>
    `<span class="pill" data-t="${color}">${esc(label)}</span>`;
  // v0.13.1: components loaded early — milestone sections show which components they touch
  // v0.19: the registry is split — architecture parts, screens (belonging to an app), plain tags
  const C = loadComps();
  const tagKind = id => { const r = tagRef(C, id); return !r ? null : r.type === 'component' ? r.rec.kind : r.type === 'screen' ? 'frontend' : null; };
  const comps = { length: Object.keys(C.components).length }; // retained name for the rail's kind dots below
  for (const [id] of [...Object.entries(C.tags), ...Object.entries(C.screens), ...Object.entries(C.components)]) comps[id] = { kind: tagKind(id) };
  // v0.15.1: component chips carry a kind swatch instead of being coloured pills —
  // quieter beside a status pill, and the colour still says which kind it is.
  const compChip = (cid) => `<span class="cchip" title="${esc((tagRef(C, cid) || { type: 'tag' }).type)}">${esc(cid)}</span>`;
  const fmtD = ms2 => ms2 == null ? '\u2014' : (ms2 < 90000 ? Math.round(ms2 / 1000) + 's' : (ms2 < 5400000 ? Math.round(ms2 / 60000) + 'm' : (ms2 / 3600000).toFixed(1) + 'h'));

  // v0.15.3: readable documents — briefs and spec files are embedded so the
  // dashboard can show them rendered, in place, without a fetch (a file:// page
  // cannot read its siblings). Bounded so a big project can't bloat the file:
  // oversized or overflowing documents fall back to a plain link.
  const DOC_MAX = 48 * 1024, DOC_BUDGET = 2 * 1024 * 1024;
  const docs = {};
  let docBytes = 0;
  const addDoc = (key, abs, rel, title, kind) => {
    let st; try { st = fs.statSync(abs); } catch (_) { return false; }
    if (!st.isFile()) return false;
    if (st.size > DOC_MAX || docBytes + st.size > DOC_BUDGET) { docs[key] = { title, rel, kind, size: st.size, text: null }; return true; }
    try {
      docs[key] = { title, rel, kind, size: st.size, text: fs.readFileSync(abs, 'utf8'),
                    mtime: new Date(st.mtimeMs).toISOString() };
      docBytes += st.size;
      return true;
    } catch (_) { return false; }
  };

  // spec files
  let specRows = '';
  // when each approved milestone was approved: a spec file untouched while three or more were approved is stale
  const SPEC_APPR = Object.values(w.gates || {}).filter(g => g && g.approved && g.ts).map(g => Date.parse(g.ts)).filter(Number.isFinite);
  if (cfg.specDir && fs.existsSync(path.join(PROJECT, cfg.specDir))) {
    try {
      specRows = fs.readdirSync(path.join(PROJECT, cfg.specDir)).filter(f => !f.startsWith('.')).map(f => {
        const abs = path.join(PROJECT, cfg.specDir, f);
        const st = fs.statSync(abs);
        const key = 'spec:' + f;
        const readable = !st.isDirectory() && /\.(md|markdown|txt)$/i.test(f) && addDoc(key, abs, `${cfg.specDir}/${f}`, f, 'spec');
        const name = readable
          ? `<a href="#" class="docopen" data-doc="${esc(key)}"><code>${esc(f)}</code></a>`
          : `<code>${esc(f)}</code>`;
        const apprSince = st.isDirectory() ? 0 : SPEC_APPR.filter(x => x > st.mtimeMs).length;
        const specPill = st.isDirectory() ? '' : !st.size ? '<span class="pill bad" title="the file has nothing in it">empty</span>'
          : apprSince >= 3 ? `<span class="pill you" title="not changed while ${apprSince} milestones were approved: check it still says what the product does">stale</span>` : '<span class="pill ok">present</span>';
        return `<tr><td>${name}</td><td>${specPill}</td><td class="mut">${st.isDirectory() ? 'dir' : (st.size + ' B')}</td><td class="mut">${new Date(st.mtimeMs).toISOString().slice(0, 16).replace('T', ' ')}${apprSince >= 3 ? ` · ${apprSince} milestones approved since` : ''}</td></tr>`;
      }).join('');
    } catch (_) { /* ignore */ }
  }

  const actM = activeMilestone(w);
  // v0.16.2: blocks follow the explicit milestone order, not item insertion order
  const mOrder = ensureMilestones(w);
  // v0.18: version labels (computed, frozen once started) and items in plan order
  const VL = computeLabels(w);
  const NEXT_ID = (() => { try { const nx = nextReady(w, cfg); return nx ? nx.id : null; } catch (_) { return null; } })();
  for (const m of mOrder) if (byMilestone[m]) {
    const pos = new Map(milestoneDisplayOrder(w, m).map((id, i) => [id, i]));
    byMilestone[m].sort((a, b) => (pos.has(a.t.id) ? pos.get(a.t.id) : 1e9) - (pos.has(b.t.id) ? pos.get(b.t.id) : 1e9));
  }
  const byMilestoneOrdered = [...mOrder.filter(m => byMilestone[m]).map(m => [m, byMilestone[m]]),
    ...Object.entries(byMilestone).filter(([m]) => !mOrder.includes(m))];
  let lastRel = undefined;
  const relHeader = (m) => {
    if (!(w.releaseOrder || []).length || m === '(no milestone)') return '';
    const r = releaseOf(w, m) || null;
    if (r === lastRel) return '';
    lastRel = r;
    if (!r) return `<div class="relh"><span class="vtag">—</span>Not in a release <span class="mut">assign: forge milestone update &lt;m&gt; --release &lt;R&gt;</span></div>`;
    const ms = mOrder.filter(x => releaseOf(w, x) === r);
    const appr = ms.filter(x => ((w.gates || {})[x] || {}).approved).length;
    return `<div class="relh"><span class="vtag rel">${esc(VL.releaseLabel[r])}</span>${esc((w.releases[r] || {}).name || r)} <span class="mut">${appr}/${ms.length} milestones approved${(w.releases[r] || {}).tag ? ` · tagged ${esc(w.releases[r].tag)}` : ''}</span></div>`;
  };
  const milestoneBlocks = byMilestoneOrdered.map(([m, items]) => relHeader(m) + (() => {
    const gate = (w.gates || {})[m];
    const allClosed = items.every(x => ['DONE', 'CANCELLED'].includes(x.t.status));
    // v0.13: collapsible — the milestone that needs attention opens, closed ones fold away
    const openAttr = (m === actM || m === '(no milestone)' || (allClosed && !(gate && gate.approved))) ? ' open' : '';
    const done = items.filter(x => x.t.status === 'DONE').length;
    const rows = items.map(({ t, isReady }) => {
      const fails = t.attempts.filter(a => a.outcome === 'failed').length;
      const lastV = t.verifications.length ? t.verifications[t.verifications.length - 1] : null;
      const disp = t.dispatches || [];
      const briefKey = `brief:${t.id}`;
      const hasBrief = !!(t.id && fs.existsSync(path.join(FORGE, 'briefs', `${t.id}.md`))
        && addDoc(briefKey, path.join(FORGE, 'briefs', `${t.id}.md`), `forge/briefs/${t.id}.md`, `${t.id} — work brief`, 'brief'));
      const stat = isReady ? 'READY' : t.status;
      const sCls = { DONE: 's-done', IN_PROGRESS: 's-prog', READY: 's-ready', BLOCKED: 's-block', TODO: 's-todo', CANCELLED: 's-cancel' }[stat] || 's-todo';
      // v0.14: design strip — the approved mock beside the latest build capture (intent vs built)
      let designStrip = '';
      {
        let mockP = t.mock || ((C.screens[t.component] || {}).mock) || null;
        if (!mockP) { const mm = t.criteria.map(c => (c.desc || '') + ' ' + (c.check || '')).join(' ').match(/spec\/mocks\/[\w./-]+/); if (mm) mockP = mm[0]; }
        let capP = null;
        for (const v of (t.verifications || [])) for (const a of (v.artifacts || [])) if (/\.(png|jpe?g|webp|gif|svg)$/i.test(a)) capP = a;
        const mockOk = mockP && fs.existsSync(path.join(PROJECT, mockP));
        const capOk = capP && fs.existsSync(path.join(PROJECT, capP));
        if (mockOk || capOk) designStrip = `<div class="design"><h4>Design — intended vs built</h4><div class="dpair">
          ${mockOk ? `<a href="../${esc(mockP)}"><img src="../${esc(mockP)}" alt="approved mock"><span>approved mock · <code>${esc(mockP)}</code></span></a>` : `<div class="dmiss">no mock recorded for this screen</div>`}
          ${capOk ? `<a href="../${esc(capP)}"><img src="../${esc(capP)}" alt="latest build capture"><span>latest capture · <code>${esc(capP)}</code></span></a>` : `<div class="dmiss">no screen capture yet — <code>task verify --artifact</code></div>`}
        </div></div>`;
      }
      // v0.15.1: per-criterion pass/fail read from the latest verification record — the
      // drawer shows which checks are green, not just how many exist.
      const critRes = {};
      if (lastV) for (const r of (lastV.results || [])) {
        const k = String(r.kind || '');
        if (k.indexOf('criterion: ') === 0) critRes[k.slice(11)] = r.exit === 0;
      }
      const critList = t.criteria.length
        ? `<ul class="crit">${t.criteria.map(c => {
            const v = critRes[c.desc];
            const ck = v === true ? '<span class="ck ok">✓</span>' : v === false ? '<span class="ck no">✕</span>' : '<span class="ck un">·</span>';
            return `<li>${ck}<span>${esc(c.desc)}${c.check ? ` — <code>${esc(c.check)}</code>` : ' <span class="mut">(no machine check)</span>'}</span></li>`;
          }).join('')}</ul>`
        : `<p class="mut">none yet — thin item; criteria and scope are added when its milestone approaches</p>`;
      const evid = lastV && (lastV.artifacts || []).length
        ? `<div class="row"><span class="k">Evidence</span><span class="vl">${lastV.artifacts.map(a => `<a href="../${esc(a)}">${esc(a)}</a>`).join(' · ')}</span></div>` : '';
      const kv = `<div class="kv">
        <div class="row"><span class="k">Allowed</span><span class="vl">${((t.scope || {}).allowed || []).length ? `<code>${esc(t.scope.allowed.join(', '))}</code>` : '<span class="mut">not set</span>'}</span></div>
        ${((t.scope || {}).forbidden || []).length ? `<div class="row"><span class="k">Forbidden</span><span class="vl"><code>${esc(t.scope.forbidden.join(', '))}</code></span></div>` : ''}
        ${t.deps.length ? `<div class="row"><span class="k">Depends on</span><span class="vl">${t.deps.map(esc).join(', ')}</span></div>` : ''}
        ${t.component ? `<div class="row"><span class="k">Component</span><span class="vl">${compChip(t.component)}</span></div>` : ''}
        <div class="row"><span class="k">Verification</span><span class="vl">${lastV
          ? `${lastV.passed ? 'passed' : 'failed'} · ${esc(lastV.ts.slice(0, 16).replace('T', ' '))}${lastV.durationMs ? ` · ran ${fmtD(lastV.durationMs)}` : ''}${lastV.tree ? ' · tree-bound ✓' : ''}`
          : '<span class="mut">never run</span>'}</span></div>
        ${t.commit ? `<div class="row"><span class="k">Commit</span><span class="vl"><code>${esc(t.commit.sha.slice(0, 10))}</code> on <code>${esc(t.commit.branch)}</code>${t.commit.pushed ? ' · pushed' : t.commit.pushDeferred ? ' · pushed at ship' : ' · <span class="warnv">not pushed</span>'}</span></div>` : ''}
        ${t.commits ? `<div class="row"><span class="k">Commits</span><span class="vl"><code title="git log ${esc(t.commits.base)}..${esc(t.commits.head)}">${esc(t.commits.base.slice(0, 7))}..${esc(t.commits.head.slice(0, 7))}</code> · ${t.commits.count === null ? '?' : t.commits.count} landed while in flight${t.commits.uncommitted ? ' · <span class="mut">work was uncommitted at DONE</span>' : ''}</span></div>` : ''}
        ${fails ? `<div class="row"><span class="k">Attempts</span><span class="vl">${fails} failed — a third identical retry is refused</span></div>` : ''}
        ${evid}
      </div>`;
      const dspList = disp.length ? `<h4>Dispatches</h4><ul class="dsp">${disp.slice(-6).map(d =>
        `<li><span class="t">${esc(String(d.ts || '').slice(5, 16).replace('T', ' '))}</span><span>${d.kind === 'message'
          ? `mid-flight message${d.agent ? ` → ${esc(d.agent)}` : ''}`
          : `→ ${esc(d.agent || 'worker')}${d.kind === 'api' ? ' <span class="mut">(api worker)</span>' : ''}`}${d.note
          ? ` <span class="mut">— ${esc(String(d.note).slice(0, 120))}</span>` : ''}</span></li>`).join('')}</ul>` : '';
      // the one fact that matters for this state, right-aligned on the row
      let meta = '';
      if (stat === 'DONE') {
        const tries = t.attempts.filter(a => a.outcome === 'started').length;
        meta = `${lastV && lastV.durationMs ? `verified ${fmtD(lastV.durationMs)}` : 'verified'}${tries > 1 ? ` · ${tries} attempts` : ''}`;
      } else if (stat === 'IN_PROGRESS') {
        const st0 = t.attempts.filter(a => a.outcome === 'started').map(a => Date.parse(a.ts)).filter(Number.isFinite).pop();
        const agent = (disp.filter(d => d.kind !== 'message').pop() || {}).agent;
        const stg = CP.stages[t.id] && CP.stages[t.id] !== 'todo' ? STAGE_NAME[CP.stages[t.id]] : '';
        meta = `${stg ? `<b class="stg">${esc(stg)}</b> · ` : ''}${st0 ? `<span data-since="${new Date(st0).toISOString()}">${fmtD(Date.now() - st0)}</span>` : ''}${agent ? ` · ${esc(agent)}` : ''}`;
      } else if (stat === 'READY') meta = fails ? `${fails} failed attempt(s)` : (t.id === NEXT_ID ? 'next up' : 'ready');
      else if (stat === 'BLOCKED') meta = isQuestionBlock(t) ? 'needs your answer' : 'waiting on other work';
      else if (stat === 'CANCELLED') meta = 'superseded';
      else meta = t.criteria.length ? 'planned' : 'thin item';
      const noScope = !((t.scope || {}).allowed || []).length && !['DONE', 'CANCELLED'].includes(t.status) && (m === actM || m === '(no milestone)');
      const subline = t.status === 'BLOCKED' ? `<span class="sub">${esc(t.blockReason || '')}</span>`
        : t.status === 'CANCELLED' ? `<span class="sub">cancelled — ${esc(t.cancelReason || '')}</span>`
        : noScope ? `<span class="warnv">no file scope — start will refuse (task update --allowed)</span>` : '';
      return `<details class="icd" id="it-${esc(t.id)}" data-id="${esc(t.id)}" data-comp="${esc(t.component || '')}" data-arch="${esc(archOfTag(C, t.component) || '')}" data-s="${stat}" data-act="${m === actM || m === '(no milestone)' ? '1' : '0'}" data-q="${isQuestionBlock(t) ? '1' : '0'}" data-f="${failedAttempts(t) > 0 && !['DONE', 'CANCELLED', 'IN_PROGRESS'].includes(t.status) ? '1' : '0'}" data-stage="${esc(CP.stages[t.id] || '')}"><summary class="irow">
        <span class="stripe"></span>
        <span class="iid">${VL.item[t.id] ? `<b class="vlab" title="version label — ${t.label ? 'frozen when work started' : 'provisional: renumbers if the plan is reordered'}">${esc(VL.item[t.id])}${t.label ? '' : '<i>·</i>'}</b>` : ''}${esc(t.id || '')}</span>
        <span class="itt">${stat === 'IN_PROGRESS' ? '<span class="dot-open"></span>' : ''}<span class="tt">${esc(t.title)}</span>${t.component ? compChip(t.component) : ''}${t.origin && t.origin !== 'plan' ? `<span class="cchip origin-${esc(t.origin)}" title="${esc(t.origin)}${t.parent ? ` of ${esc(t.parent)}` : ''}">${esc(t.origin)}${t.parent ? ` ↳ ${esc(t.parent)}` : ''}</span>` : ''}${designStrip ? '<span class="cchip">🎨 mock</span>' : ''}${hasBrief ? `<button type="button" class="cchip docopen" data-doc="${esc(briefKey)}" title="Read the brief">📄 brief</button>` : ''}${subline}</span>
        <span class="imeta"><span class="st ${sCls}">${stat === 'IN_PROGRESS' ? 'IN PROGRESS' : stat}</span>${meta ? `<span>${meta}</span>` : ''}</span>
      </summary><div class="icdb">
        ${designStrip}
        <div class="dgrid">
          <div><h4>Acceptance criteria</h4>${critList}${dspList}</div>
          <div><h4>Scope &amp; evidence</h4>${kv}${hasBrief ? `<button type="button" class="briefbtn docopen" data-doc="${esc(briefKey)}">Read the full brief — exactly what the worker was told</button>` : ''}</div>
        </div>
        ${t.objective ? `<p class="obj"><b>Objective</b>${esc(t.objective)}</p>` : ''}
      </div></details>`;
    }).join('');
    // v0.15: component chips removed from milestone headers (user feedback: pure noise at
    // real-project density — components remain on item cards, the map, and the rail dots)
    const gateState = m === '(no milestone)' ? 'none' : (gate && gate.approved ? 'approved' : allClosed ? 'awaiting' : 'pending');
    const mName = milestoneName(w, m);
    const mc = (gate || {}).commits;
    const mAdded = items.filter(x => x.t.origin && x.t.origin !== 'plan').length;
    const mOpen = items.filter(x => !['DONE', 'CANCELLED'].includes(x.t.status)).length;
    const mStat = m === '(no milestone)' ? '' : gateState === 'approved' ? `<span class="pill ok">approved</span>${mOpen ? `<span class="mopen" title="approved with ${mOpen} task${mOpen > 1 ? 's' : ''} still open">${mOpen} open</span>` : ''}`
      : gateState === 'awaiting' ? '<span class="pill you">your review</span>'
      : (m === actM || done > 0 || items.some(x => x.t.status === 'IN_PROGRESS')) ? '<span class="pill run">building</span>' : '<span class="pill off">not started</span>';
    const mOn = ENVR && m !== '(no milestone)' ? (ENVR.on[m] || []) : null;
    const mEnv = mOn ? `<span class="menv" role="img" aria-label="${esc(ENVR.envs.map((e, i) => `${e.label}: ${mOn[i] === true ? 'yes' : mOn[i] === false ? 'no' : 'unknown'}`).join(', '))}">${ENVR.envs.map((e, i) =>
      `<i${mOn[i] === true ? ' class="on"' : mOn[i] === false ? '' : ' class="unk"'} title="${esc(e.label)} (${esc(e.branch)}): ${mOn[i] === true ? 'this milestone is on it' : mOn[i] === false ? 'not on it yet' : e.found ? 'Forge has no commit recorded for this milestone' : 'this branch is not in your checkout'}">${esc(e.short)}</i>`).join('')}</span>` : '';
    const prN = (gate || {}).ship && gate.ship.pr ? (String(gate.ship.pr).match(/\/pull\/(\d+)/) || [])[1] : null;
    // a pull request counts as merged once its milestone is on a branch Forge tracks; open or closed is not knowable locally
    const prLive = mOn ? ENVR.envs.filter((e, i) => mOn[i] === true).map(e => e.label) : [];
    // the bar is cut by state while something is running, waiting on the owner or failed; otherwise it is one bar
    const mSt = stCount(items.map(x => x.t)), mSplit = mSt.run + mSt.you + mSt.bad > 0;
    // v0.34.2: a cancelled task is not work left to do, so it is on neither side of "done": 23 done and 1 cancelled reads 23/23
    const mCancelled = items.filter(x => x.t.status === 'CANCELLED').length, mLive = items.length - mCancelled;
    return `<details class="sec sub"${openAttr}${mOn ? ` data-on="${mOn.map((x, i) => x === true ? i : -1).filter(i => i >= 0).join(' ')}"` : ''} data-gate="${gateState}" data-m="${esc(m)}"><summary>${VL.milestone[m] ? `<span class="vtag">${esc(VL.milestone[m])}</span>` : ''}<span class="mname"><code>${esc(m)}</code>${mName ? ` <b>${esc(mName)}</b>` : (m === '(no milestone)' ? '' : ' <span class="mut">(unnamed)</span>')}</span><span class="mstat">${mStat}</span>${mEnv} <span class="mprog"${mCancelled ? ` title="${mCancelled} cancelled, not counted"` : ''}>${mSplit ? sbar(mSt, stWords(mSt)) : `<span class="pbar"><i style="width:${mLive ? Math.round(100 * done / mLive) : 0}%"></i></span>`}<span class="mut num">${done}/${mLive} done</span></span>${mAdded ? ` <span class="mut grow" title="tasks added after the plan was cut — Insights shows where they came from">+${mAdded} added</span>` : ''}${mc ? ` <span class="mut" title="git log ${esc(mc.base)}..${esc(mc.head)}">· ${esc(mc.base.slice(0, 7))}..${esc(mc.head.slice(0, 7))} (${mc.count})</span>` : ''}${(gate || {}).ship && gate.ship.pr ? ` <a class="mpr${prLive.length ? ' ok' : ''}" href="${esc(gate.ship.pr)}" title="${prLive.length ? `merged: this milestone is on ${esc(prLive.join(', '))}` : ENVR ? 'the pull request this milestone shipped in. Not seen on a tracked branch yet: Forge reads your local checkout and cannot tell open from closed' : 'the pull request this milestone shipped in'}">PR${prN ? ` #${esc(prN)}` : ''}${prLive.length ? '<span class="sr"> merged</span>' : ''}</a>` : ''}<span class="mcount"></span></summary>
      <div class="mgb">${rows}</div></details>`;
  })()).join('');

  // ---- v0.19: architecture — lanes of parts, arrows for who talks to whom ----------
  // Layout is decided here (deterministic, zero tokens): lanes in order, parts in
  // columns chosen by a barycenter sweep so most arrows run straight. The browser
  // only measures the cards and draws the arrows between them.
  const itemsOfArch = id => w.order.map(x => w.items[x]).filter(t => archOfTag(C, t.component) === id);
  const itemsOfTag = id => w.order.map(x => w.items[x]).filter(t => t.component === id);
  const progressOf = its => {
    const done = its.filter(t => t.status === 'DONE').length;
    const live = its.filter(t => !['CANCELLED'].includes(t.status)).length;
    const run = its.filter(t => t.status === 'IN_PROGRESS').length;
    const next = its.find(t => t.id === NEXT_ID) || its.find(t => t.status === 'TODO' && t.deps.every(d => !w.items[d] || w.items[d].status === 'DONE') && t.criteria.length) || null;
    return { done, live, run, next: next ? next.id : null };
  };
  let archBlock = '', archCount = Object.keys(C.components).length, archDraft = 0;
  {
    const parts = Object.values(C.components);
    archDraft = parts.filter(x => !x.confirmed).length;
    if (!parts.length) {
      archBlock = `<div class="empty"><h3>No architecture recorded yet</h3>
        <p>Forge can draft it from the repo: <code>forge arch scan</code> reads the manifests, platform config, function folders and env var names (zero tokens) and proposes the parts and who talks to whom. <code>forge arch scan --write</code> records them as drafts; an agent pass names and splits them; you confirm.</p>
        <p class="mut">Existing projects: <code>forge upgrade</code> lists this as the <b>architecture</b> step.</p></div>`;
    } else {
      const lanes = laneOrder(C);
      const laneOf = x => x.runsOn || 'Unplaced';
      const rows = lanes.map(l => parts.filter(x => laneOf(x) === l).map(x => x.id));
      const nb = {}; for (const e of C.edges) { (nb[e.from] = nb[e.from] || []).push(e.to); (nb[e.to] = nb[e.to] || []).push(e.from); }
      const pos = () => { const p = {}; rows.forEach(r => r.forEach((id, i) => { p[id] = (i + 0.5) / r.length; })); return p; };
      for (let sweep = 0; sweep < 6; sweep++) {
        const order = sweep % 2 ? [...rows.keys()].reverse() : [...rows.keys()];
        for (const li of order) {
          const p = pos();
          const bc = id => { const ns = (nb[id] || []).filter(n => p[n] != null && !rows[li].includes(n)); return ns.length ? ns.reduce((a, n) => a + p[n], 0) / ns.length : p[id]; };
          rows[li] = rows[li].map((id, i) => ({ id, b: bc(id), i })).sort((a, b) => a.b - b.b || a.i - b.i).map(x => x.id);
        }
      }
      // columns: enough for the widest lane up to 5; a busier lane (often external services) wraps
      const K = Math.min(6, Math.max(3, ...rows.map(r => r.length)));
      // a lane that wraps keeps its connected parts in the first row, so arrows never cross a card
      rows.forEach((r, i) => { if (r.length > K) rows[i] = [...r.filter(id => nb[id]), ...r.filter(id => !nb[id])]; });
      const p = pos();
      const col = {};
      for (const r of rows) {
        if (r.length > K) continue; // wraps: auto-placed in barycenter order
        let prev = -1;
        r.forEach((id, i) => {
          let c = Math.round(p[id] * K - 0.5);
          const nbs = (nb[id] || []).filter(n => p[n] != null);
          if (nbs.length) c = Math.round(nbs.reduce((a, n) => a + p[n], 0) / nbs.length * K - 0.5);
          c = Math.max(prev + 1, Math.min(c, K - (r.length - i)));
          col[id] = c; prev = c;
        });
      }
      const laneNote = l => {
        const xs = parts.filter(x => laneOf(x) === l);
        const src = [...new Set(xs.flatMap(x => (x.evidence || []).map(e => String(e.path).split('/')[0] + (String(e.path).includes('/') ? '/' : ''))))].slice(0, 2);
        const conf = xs.every(x => x.confirmed);
        return `${src.length ? `from ${src.map(esc).join(', ')} · ` : ''}${conf ? '✓ confirmed' : `${xs.filter(x => !x.confirmed).length} draft`}`;
      };
      const card = x => {
        const pr = progressOf(itemsOfArch(x.id));
        const scr = Object.values(C.screens).filter(s => s.app === x.id).length;
        const sub = x.summary || (x.evidence && x.evidence[0] && x.evidence[0].why) || '';
        return `<button type="button" class="acard${x.confirmed ? '' : ' draft'}" data-c="${esc(x.id)}" ${col[x.id] != null ? ` style="grid-column:${col[x.id] + 1}"` : ''}>
          <b>${esc(x.name)}</b>${sub ? `<span class="as">${esc(sub)}</span>` : ''}
          <span class="ap">${pr.live ? `${pr.done}/${pr.live} done` : 'no items'}${pr.run ? ` · <em>${pr.run} running</em>` : ''}${scr ? ` · ${scr} screen${scr > 1 ? 's' : ''}` : ''}${x.confirmed ? '' : ' · <i>draft</i>'}</span></button>`;
      };
      // every arrow gets its own horizontal track in the gap it leaves its lane by; size the gaps to fit
      const laneIdx = {}; lanes.forEach((l, i) => parts.filter(x => laneOf(x) === l).forEach(x => { laneIdx[x.id] = i; }));
      const gapOf = e => { const a = laneIdx[e.from], b = laneIdx[e.to]; return a == null || b == null || a === b ? null : a < b ? a : a - 1; };
      const gapN = {}; for (const e of C.edges) { const g = gapOf(e); if (g != null) gapN[g] = (gapN[g] || 0) + 1; }
      const sameLane = new Set(C.edges.filter(e => laneIdx[e.from] != null && laneIdx[e.from] === laneIdx[e.to]).map(e => laneIdx[e.from]));
      const laneStyle = li => { const st = []; if (li && gapN[li - 1]) st.push(`margin-top:${Math.max(0, 13 * gapN[li - 1] + 22 - 34)}px`); if (sameLane.has(li)) st.push('padding-bottom:34px'); return st.length ? ` style="${st.join(';')}"` : ''; };
      const laneHtml = lanes.map((l, li) => `<div class="lane${l === EXTERNAL_LANE ? ' ext' : ''}" data-li="${li}"${laneStyle(li)}>
          <div class="lanehead"><b>${esc(l.toUpperCase())}</b><span>${laneNote(l)}</span></div>
          <div class="lanebody" style="grid-template-columns:repeat(${K},minmax(0,1fr))">${rows[li].map(id => card(C.components[id])).join('')}</div></div>`).join('');
      const listRows = lanes.map(l => parts.filter(x => laneOf(x) === l).map(x => {
        const pr = progressOf(itemsOfArch(x.id));
        const outE = C.edges.filter(e => e.from === x.id).map(e => `${esc((C.components[e.to] || {}).name || e.to)}${e.label ? ` <span class="mut">(${esc(e.label)})</span>` : ''}${e.planned ? ' <span class="mut">· planned</span>' : ''}`);
        return `<tr><td><button type="button" class="alink" data-c="${esc(x.id)}">${esc(x.name)}</button><div class="mut"><code>${esc(x.id)}</code></div></td><td>${esc(x.kind)}</td><td>${esc(l)}</td><td>${outE.join('<br>') || '<span class="mut">—</span>'}</td><td class="num">${pr.done}/${pr.live}</td><td>${x.confirmed ? '<span class="ok">✓ confirmed</span>' : '<span class="warn">draft</span>'}</td></tr>`;
      }).join('')).join('');
      const data = { parts: Object.fromEntries(parts.map(x => {
        const pr = progressOf(itemsOfArch(x.id));
        return [x.id, { name: x.name, kind: x.kind, runsOn: laneOf(x), summary: x.summary || null, confirmed: !!x.confirmed, doc: x.doc || null,
          evidence: (x.evidence || []).slice(0, 6), done: pr.done, live: pr.live, run: pr.run, next: pr.next,
          screens: Object.values(C.screens).filter(s => s.app === x.id).length }];
      })), edges: C.edges.map(e => ({ from: e.from, to: e.to, label: e.label || '', planned: !!e.planned, confirmed: !!e.confirmed, g: gapOf(e) })) };
      archBlock = `${archDraft ? `<div class="draftnote">${archDraft} of ${parts.length} part(s) are drafts${parts.some(x => x.source === 'scan') ? ' from <code>forge arch scan</code>' : ''} — check the drawing against reality, then <code>forge arch confirm --all</code> (or fix with <code>forge arch update / link / remove</code>).</div>` : ''}
      <div class="archwrap" id="archdiagram"><div class="archcard" id="archbox"><svg class="archsvg" id="archsvg" aria-hidden="true" data-client></svg>${laneHtml}</div></div>
      <div class="tblwrap" id="archlist" hidden><table><thead><tr><th>Part</th><th>Kind</th><th>Runs on</th><th>Talks to</th><th>Items</th><th></th></tr></thead><tbody>${listRows}</tbody></table></div>
      <div class="archfoot">
        <div class="panel" id="archsel" data-client><h4>Selected</h4><p class="mut">Click a part.</p></div>
        <p class="footnote">Lanes are where a part runs — one per distinct "runs on", browser first, external services last${C.lanes ? ' (order pinned with forge arch lanes)' : ''}. Dashed arrows are planned; a dashed card is a draft you have not confirmed.${Object.values(C.screens).filter(s => !s.app && !s.standalone).length ? ` ${Object.values(C.screens).filter(s => !s.app && !s.standalone).length} screen(s) are not assigned to an app yet (<code>forge screen assign &lt;app&gt; …</code>).` : ''}</p>
      </div>
      <script type="application/json" id="archdata">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
    }
  }

  // ---- v0.19: screens & mockups — their own page, grouped by the app they belong to --
  let screensBlock = '';
  const screenCount = Object.keys(C.screens).length;
  {
    const all = Object.values(C.screens);
    if (!all.length) screensBlock = `<div class="empty"><h3>No screens registered</h3><p>Register a screen with its mock: <code>forge screen add &lt;id&gt; --mock spec/mocks/x.png --app &lt;app&gt;</code>. Items tagged with it (<code>--component &lt;id&gt;</code>) show intended-vs-built on their card.</p></div>`;
    else {
      const groups = {};
      for (const s of all) { const k = s.app || (s.standalone ? '~standalone' : ''); (groups[k] = groups[k] || []).push(s); }
      const order = [...Object.keys(groups).filter(a => a && a !== '~standalone').sort((a, b) => (C.components[a] ? 0 : 1) - (C.components[b] ? 0 : 1)), ...(groups['~standalone'] ? ['~standalone'] : []), ...(groups[''] ? [''] : [])];
      const cardS = s => {
        const its = itemsOfTag(s.id);
        const pr = progressOf(its);
        const ok = s.mock && fs.existsSync(path.join(PROJECT, s.mock));
        return `<div class="scard" data-q="${esc((s.id + ' ' + (s.name || '') + ' ' + (s.route || '')).toLowerCase())}">
          ${ok ? `<a class="sthumb" href="../${esc(s.mock)}" target="_blank" rel="noopener"><img loading="lazy" src="../${esc(s.mock)}" alt="${esc(s.name || s.id)} mock"></a>` : `<div class="sthumb none">${s.mock ? 'mock file missing' : 'no mock'}</div>`}
          <div class="sb"><b>${esc(s.name || s.id)}</b><span class="mut"><code>${esc(s.id)}</code>${s.route ? ` · ${esc(s.route)}` : ''}</span>
          <span class="sp">${its.length ? `<a href="#/plan/c:${encodeURIComponent(s.id)}">${pr.done}/${pr.live} items done${pr.run ? ` · ${pr.run} running` : ''}</a>` : '<span class="mut">no items tagged</span>'}</span></div></div>`;
      };
      screensBlock = `<div class="workbar"><input class="filter" id="scrfilter" type="search" placeholder="Filter screens… (name, id, route)" aria-label="Filter screens">
        <span class="mut">${all.length} screen(s) · ${all.filter(s => s.mock).length} with a mock${groups[''] ? ` · ${groups[''].length} not assigned to an app yet` : ''}</span></div>` +
        order.map(a => `<section class="sgroup" id="scr-${esc(a === '~standalone' ? 'standalone' : a || 'none')}"><h3>${a === '~standalone' ? 'Standalone pages <span class="mut">— maps, journeys and other pages that belong to no app</span>' : a ? `${esc((C.components[a] || {}).name || a)} <a class="mut" href="#/architecture/${encodeURIComponent(a)}">in the architecture →</a>` : 'Not assigned to an app'} <span class="mut">${groups[a].length}</span></h3>
          <div class="sgrid">${groups[a].map(cardS).join('')}</div></section>`).join('');
    }
  }

  // v0.12.1: telemetry — development time LIVE from state timestamps; tokens
  // from the last `forge usage --write` snapshot (never parsed live: log
  // parsing on every regen would slow every state operation).
  const pace = {}; // v0.14: pace & forecast data escapes the telemetry block
  let telemetryBlock = '';
  let timePanelOut = '', usagePanelOut = ''; // v0.19: time goes to Plan, tokens to Usage
  {
    const med = arr => { if (!arr.length) return null; const s2 = [...arr].sort((a, b) => a - b); return s2[Math.floor(s2.length / 2)]; };
    const quant = (arr, q) => { if (!arr.length) return null; const s2 = [...arr].sort((a, b) => a - b); return s2[Math.min(s2.length - 1, Math.floor(s2.length * q))]; };
    const fmtDur = ms2 => ms2 == null ? '—' : (ms2 < 90000 ? Math.round(ms2 / 1000) + 's' : (ms2 < 5400000 ? Math.round(ms2 / 60000) + 'm' : (ms2 / 3600000).toFixed(1) + 'h'));
    const TRIM = 2 * 60 * 60 * 1000; // windows over 2h = session break / human idle, excluded
    const perAgent = {}; const itemSpans = []; const verifDurs = [];
    // v0.13 time taxonomy: verification runtime (from evidence records) + human gate wait
    for (const id of w.order) for (const v3 of (w.items[id].verifications || [])) if (v3.durationMs) verifDurs.push(v3.durationMs);
    const gateWaits = [];
    for (const m3 of milestoneSeq(w)) {
      const g3 = (w.gates || {})[m3];
      if (!g3 || !g3.approved || !g3.ts) continue;
      let lastPass = null;
      for (const id of w.order) {
        const t3 = w.items[id];
        if (t3.milestone !== m3) continue;
        for (const a3 of (t3.attempts || [])) if (a3.outcome === 'passed') {
          const x = Date.parse(a3.ts); if (Number.isFinite(x) && (!lastPass || x > lastPass)) lastPass = x;
        }
      }
      if (lastPass) { const wm = Date.parse(g3.ts) - lastPass; if (wm > 0) { gateWaits.push(`${esc(m3)} ${fmtDur(wm)}`); (pace.gateMs = pace.gateMs || []).push(wm); } }
    }
    for (const id of w.order) {
      const t = w.items[id];
      const startedTs = (t.attempts || []).filter(a => a.outcome === 'started').map(a => Date.parse(a.ts)).filter(Number.isFinite);
      const passedTs = (t.attempts || []).filter(a => a.outcome === 'passed').map(a => Date.parse(a.ts)).filter(Number.isFinite);
      if (startedTs.length && passedTs.length) {
        const span = Math.max(...passedTs) - Math.min(...startedTs);
        if (span > 0 && span < TRIM) itemSpans.push(span);
      }
      // v0.15.2: older records may carry a message with no agent — attribute it
      // to the launch it followed rather than inventing an agent row for it.
      let lastAgent = null;
      for (const d of (t.dispatches || [])) {
        if (d.kind !== 'message' && d.agent) lastAgent = d.agent;
        const a = d.agent || (d.kind === 'message' ? lastAgent : null);
        if (!a) continue;                      // unattributable legacy record
        const rec = perAgent[a] = perAgent[a] || { launches: 0, msgs: 0, prep: [], exec: [] };
        if (d.kind === 'message') { rec.msgs++; continue; }
        rec.launches++;
        const dts = Date.parse(d.ts); if (!Number.isFinite(dts)) continue;
        const prevStart = startedTs.filter(x => x <= dts).sort((x, y) => x - y).pop();
        if (prevStart != null) { const p = dts - prevStart; if (p >= 0 && p < TRIM) rec.prep.push(p); }
        const nextVer = (t.verifications || []).map(v2 => Date.parse(v2.ts)).filter(x => Number.isFinite(x) && x >= dts).sort((x, y) => x - y)[0];
        if (nextVer != null) { const e = nextVer - dts; if (e >= 0 && e < TRIM) rec.exec.push(e); }
      }
    }
    pace.med = med; pace.quant = quant; pace.fmtDur = fmtDur; pace.itemSpans = itemSpans;
    // v0.15.1: agent timings as stacked bars — prep and execution are comparable at a glance
    const agentStats = Object.entries(perAgent).map(([a, r]) =>
      ({ a, launches: r.launches, msgs: r.msgs, prep: med(r.prep) || 0, exec: med(r.exec) || 0 }))
      .sort((x, y) => (y.prep + y.exec) - (x.prep + x.exec));
    const maxT = Math.max(1, ...agentStats.map(x => x.prep + x.exec));
    const agentRows = agentStats.map(x => {
      const pw = Math.round(100 * x.prep / maxT), ew = Math.round(100 * x.exec / maxT);
      return `<div class="hbar"><span class="lab" title="${esc(x.a)} — ${x.launches} launch(es)${x.msgs ? `, ${x.msgs} message(s)` : ''}">${esc(x.a)}</span>
        <span class="tr"><i style="left:0;width:${pw}%"></i><i style="left:${pw}%;width:${ew}%"></i></span>
        <span class="vv">${fmtDur(x.prep)} + ${fmtDur(x.exec)}</span></div>`;
    }).join('');
    const timePanel =
      `<div class="panel"><h3>Development time <span class="mut">— trimmed medians, wall-clock (not agent runtime)</span></h3>
      ${agentRows ? `<div class="legend"><span><i></i>Prep (start→dispatch)</span><span><i></i>Execution (dispatch→verify)</span></div>
      <div style="display:flex;flex-direction:column;gap:9px">${agentRows}</div>`
      : `<p class="mut">No dispatch records yet — they accumulate as items run under v0.12+ (<code>forge task dispatch</code>).</p>`}
      <div class="footnote">Median item start→done <b>${fmtDur(med(itemSpans))}</b>${itemSpans.length ? ` (${itemSpans.length} item(s))` : ''} · median verification run <b>${fmtDur(med(verifDurs))}</b>${gateWaits.length ? ` · your gate wait — ${gateWaits.join(', ')}` : ''}. Windows over 2h are excluded as session breaks; execution is bracketed by CLI events, so it is the window the worker ran in, not its exact runtime (see <code>forge usage</code>).</div></div>`;
    const usageSnap = readJson(USAGE_FILE, null);
    // v0.22.2: the token panel and the efficiency strip are rendered once per view — the whole project and
    // each milestone — from the same template; a selector on the Usage page switches between them. A
    // milestone's figures are what was attributed to its tasks (worker transcripts tied to them, orchestrator
    // calls while they ran); what fell between tasks is reported beside the selector, never spread.
    const tokenView = (V) => {
      let tokenRows = '';
      for (const r of V.rows)
        tokenRows += `<div class="tokrow"><span class="m"><i style="background:${r.thread === 'main' ? 'var(--progc)' : 'var(--readyc)'}"></i><code>${esc(r.model)}</code> <span class="mut">${r.thread === 'main' ? 'orchestrator' : 'workers'} · ${Math.round(r.calls || 0).toLocaleString()} call(s)</span></span><b>${Math.round(r.out || 0).toLocaleString()}</b><span class="n">out · ${Math.round(r.in || 0).toLocaleString()} in${r.ctx != null ? ` · ${esc(fmtBig(r.ctx))} context` : ''}</span></div>`;
      const byType = Object.entries(V.byType || {}).map(([k, v2]) => `${esc(k)}×${v2}`).join(' · ');
      const totOut = (V.mainOut || 0) + (V.sideOut || 0);
      const outPct = totOut ? Math.round(100 * (V.sideOut || 0) / totOut) : 0;
      // v0.23: delegation by CONTEXT read — what a subscription quota spends (every turn re-sends the window).
      // Output share undercounts workers: their work is tool calls; the orchestrator's output includes its thinking.
      const ctxMain = V.rows.filter(r => r.thread === 'main').reduce((a, r) => a + (r.ctx || 0), 0);
      const ctxSide = V.rows.filter(r => r.thread === 'side').reduce((a, r) => a + (r.ctx || 0), 0);
      const byCtx = ctxMain + ctxSide > 0;
      const delPct = byCtx ? Math.round(100 * ctxSide / (ctxMain + ctxSide)) : outPct;
      const C = 226; const sideDash = Math.round(C * delPct / 100);
      const panel =
        `<div class="panel"><h3>Tokens <span class="mut">— observed${V.scope ? `, ${esc(V.scope)}` : ''}, snapshot as of ${esc(String(usageSnap.ts || '?').slice(0, 16).replace('T', ' '))}${usageSnap.ts ? ` (<span data-since="${esc(usageSnap.ts)}" data-post=" ago"></span>)` : ''}</span></h3>
        ${usageSnap.complete === false ? `<p class="mut">Still reading the transcript backlog — ${usageSnap.scanPct || 0}% scanned. It continues on its own each time state changes; <code>forge usage</code> finishes it in one go.</p>` : ''}
        <div class="donutwrap">
          <svg width="92" height="92" viewBox="0 0 92 92" role="img" aria-label="${delPct} percent of ${byCtx ? 'context' : 'output tokens'} delegated to workers">
            <circle cx="46" cy="46" r="36" fill="none" stroke="#0c8a70" stroke-width="13" stroke-dasharray="${sideDash} ${C}" transform="rotate(-90 46 46)"/>
            <circle cx="46" cy="46" r="36" fill="none" stroke="#4553c4" stroke-width="13" stroke-dasharray="${C - sideDash} ${C}" stroke-dashoffset="${-sideDash}" transform="rotate(-90 46 46)"/>
            <text x="46" y="44" text-anchor="middle" font-size="15" font-weight="700" fill="#1b1d24">${delPct}%</text>
            <text x="46" y="58" text-anchor="middle" font-size="9" fill="#8a8e9a">delegated</text></svg>
          <div style="flex:1;min-width:170px">
            <div class="tokrow"><span class="m"><i style="background:var(--readyc)"></i>Workers</span><b>${Math.round(V.sideOut || 0).toLocaleString()}</b><span class="n">out</span></div>
            <div class="tokrow"><span class="m"><i style="background:var(--progc)"></i>Orchestrator</span><b>${Math.round(V.mainOut || 0).toLocaleString()}</b><span class="n">out</span></div>
          </div>
        </div>
        <div>${tokenRows || `<p class="mut">${V.scope ? 'nothing attributed to this milestone yet' : 'empty snapshot'}</p>`}</div>
        <div class="footnote">${delPct}% delegated ${byCtx ? `by context read (${esc(fmtBig(ctxSide))} workers · ${esc(fmtBig(ctxMain))} orchestrator — what the quota spends) · ${outPct}% by output tokens` : 'by output tokens'}${byType ? ` · dispatches: ${byType}` : ''}. ${V.note || ''}Per-agent token attribution inside worker threads is not exposed by the logs — absent data is shown as absent, never estimated. This refreshes itself on every state change; <code>forge usage</code> prints the full report.</div></div>`;
      let eff = '';
      const M = V.eff;
      if (M && M.perItem) {
        const sinceD = V.since;
        const arrow = v => v == null ? '' : `<b style="color:${v < 0 ? 'var(--done)' : v > 0 ? 'var(--blockc)' : 'var(--ink3)'}">${v > 0 ? '+' : ''}${v}%</b>`;
        eff = `<div class="pacestrip" style="margin-top:12px">
          <div><div class="pk">CONTEXT RE-READ PER DONE ITEM</div><div class="pv">${esc(fmtBig(M.perItem.context))} <small>${M.outTok ? Math.round(M.context / M.outTok) : '—'}:1 vs generated${M.done != null ? ` · ${M.done} done` : ''}</small></div></div>
          <div class="pdiv"></div>
          <div><div class="pk">MODEL CALLS PER DONE ITEM</div><div class="pv">${Math.round(M.perItem.calls)} <small>${Math.round(M.mainCalls).toLocaleString()} orch · ${Math.round(M.sideCalls).toLocaleString()} workers</small></div></div>
          <div class="pdiv"></div>
          <div><div class="pk">CALLS PER WORKER DISPATCH</div><div class="pv">${M.callsPerDispatch.median == null ? '—' : M.callsPerDispatch.median} <small>median · p90 ${M.callsPerDispatch.p90 == null ? '—' : M.callsPerDispatch.p90} · max ${M.callsPerDispatch.max == null ? '—' : M.callsPerDispatch.max}</small></div></div>
          ${sinceD ? `<div class="pdiv"></div><div><div class="pk" style="color:var(--accent)">SINCE BASELINE${sinceD.label ? ` · ${esc(sinceD.label)}` : ''}</div>
            <div class="pv" style="font-size:14px">${sinceD.done} item(s) — calls ${arrow(sinceD.vs && sinceD.vs.calls)} · context ${arrow(sinceD.vs && sinceD.vs.context)} · output ${arrow(sinceD.vs && sinceD.vs.out)}</div></div>` : ''}
          <div class="pnote">${V.scope ? 'Attributed to this milestone\'s tasks only — the orchestrator\'s calls between tasks are not in these figures. ' : ''}Context re-read is what a subscription quota actually spends — every turn re-sends the window. A worker dispatch running far past the median is exploring, not building.${sinceD || V.scope ? '' : ' Record a baseline with <code>forge usage --baseline</code> to measure a change.'}</div>
        </div>`;
      } else if (V.scope) {
        eff = `<div class="pacestrip" style="margin-top:12px"><div class="pnote">No task of this milestone is DONE yet — per-task figures appear with the first one.</div></div>`;
      }
      return { panel, eff };
    };
    let tokenPanel, effPanel = '', usageViews = '', usageSelect = '';
    if (usageSnap) {
      // the whole project — the same figures as before v0.22.2
      const rowsAll = [];
      for (const [model, threads] of Object.entries(usageSnap.models || {}))
        for (const [thread, t2] of Object.entries(threads)) rowsAll.push({ model, thread, calls: t2.calls, out: t2.out, in: t2.in, ctx: (t2.cacheRead || 0) + (t2.cacheCreate || 0) + (t2.in || 0) });
      const Mall = usageSnap.metrics || null;
      const all = tokenView({ rows: rowsAll, byType: usageSnap.byType, mainOut: usageSnap.mainOut, sideOut: usageSnap.sideOut, eff: Mall && Mall.perItem ? Object.assign({}, Mall, { done: Mall.done }) : null, since: usageSnap.since });
      tokenPanel = all.panel; effPanel = all.eff;
      const BM = usageSnap.byMilestone;
      if (BM && BM.groups && Object.keys(BM.groups).length) {
        const seqU = milestoneSeq(w);
        const names = [...seqU.filter(m => BM.groups[m]), ...Object.keys(BM.groups).filter(m => !seqU.includes(m)).sort()];
        const o = BM.outside || {};
        const outsideNote = (o.mainCalls || o.workerFiles) ? `Outside every milestone: ${o.mainCalls ? `${o.mainCalls.toLocaleString()} orchestrator call(s) between tasks (${fmtBig(o.mainCtx)} context — briefs, planning, gates)` : ''}${o.mainCalls && o.workerFiles ? ' · ' : ''}${o.workerFiles ? `${o.workerFiles} worker transcript(s) tied to no task (${o.workerCalls} call(s))` : ''}. ` : '';
        const views = [`<div class="usview" data-ms="all"><div class="telgrid one">${tokenPanel}</div>${effPanel}</div>`];
        for (const m of names) {
          const g = BM.groups[m];
          const rows = [];
          for (const [model, threads] of Object.entries(g.models || {})) for (const [thread, t2] of Object.entries(threads)) rows.push({ model, thread, calls: t2.calls, out: t2.out, in: t2.in, ctx: t2.ctx });
          rows.sort((a, b) => (a.thread === b.thread ? b.out - a.out : a.thread === 'main' ? -1 : 1));
          const label = m === '(none)' ? 'tasks in no milestone' : `milestone ${m}${milestoneName(w, m) ? ` — ${milestoneName(w, m)}` : ''}`;
          const eff = g.perDone ? { perItem: { context: g.perDone.ctx, calls: g.perDone.calls }, context: g.ctx, outTok: g.out, mainCalls: g.mainCalls, sideCalls: g.sideCalls, callsPerDispatch: g.callsPerDispatch, done: g.done } : null;
          const v = tokenView({ scope: label, rows, byType: g.byType, mainOut: g.mainOut, sideOut: g.sideOut, eff, note: `${g.done}/${g.items} task(s) of this milestone done. ` });
          views.push(`<div class="usview" data-ms="${esc(m)}" hidden><div class="telgrid one">${v.panel}</div>${v.eff}</div>`);
        }
        usageViews = views.join('');
        usageSelect = `<div class="usfilter"><label for="usms">Scope</label><select id="usms"><option value="all">Whole project</option>${names.map(m => `<option value="${esc(m)}">${esc(m === '(none)' ? '(no milestone)' : `${m}${milestoneName(w, m) ? ` — ${milestoneName(w, m)}` : ''}`)}</option>`).join('')}</select><span class="mut">${outsideNote ? esc(outsideNote.replace(/\. $/, '')) : 'every call is attributed to a milestone'}</span></div>`;
      } else usageViews = `<div class="usview" data-ms="all"><div class="telgrid one">${tokenPanel}</div>${effPanel}</div>`;
    } else {
      tokenPanel = `<div class="panel"><h3>Tokens</h3><p class="mut">No usage snapshot yet — this fills in by itself once Claude Code session logs exist for this project (or run <code>forge usage</code> now; zero tokens, any terminal).</p></div>`;
      usageViews = `<div class="telgrid one">${tokenPanel}</div>`;
    }
    // v0.22: cost per task by Forge version, orchestrator model and milestone — the evolution of Forge, measured
    let rollupPanel = '';
    if (usageSnap && usageSnap.rollup && usageSnap.rollup.groups) {
      const G = usageSnap.rollup.groups;
      const tbl = (title, entries, note) => entries.length ? `<div class="panel"><h3>${title}</h3><div class="tblwrap"><table class="cfgt"><thead><tr><th>Group</th><th>Done</th><th>First-pass</th><th>Calls / task</th><th>Context / task</th><th>Output / task</th><th>Orchestrator share</th><th></th></tr></thead><tbody>${
        entries.map(([k, r]) => { const x = rollupRow(r); return `<tr${title === 'Per task by milestone' ? ` data-ms="${esc(k)}"` : ''}><td><code>${esc(k)}</code></td><td>${x.items}</td><td>${x.fp == null ? '—' : x.fp + '%'}</td><td>${x.calls == null ? '—' : x.calls}</td><td>${esc(fmtBig(x.ctx))}</td><td>${esc(fmtBig(x.out))}</td><td>${x.orchShare == null ? '—' : x.orchShare + '%'}</td><td class="mut">${x.mixed ? `<span class="warn">⚠ ${Object.keys(x.models).length} orchestrator models — not comparable</span>` : ''}${x.costed < x.items ? ` ${x.items - x.costed} untied` : ''}</td></tr>`; }).join('')
      }</tbody></table></div>${note ? `<div class="footnote">${note}</div>` : ''}</div>` : '';
      const byNum = (a, b) => a[0].localeCompare(b[0], undefined, { numeric: true });
      const msSeq = milestoneSeq(w);
      rollupPanel = `<div class="telgrid one" style="margin-top:12px">${
        tbl('Per task by Forge version', Object.entries(G.version).sort(byNum), 'Stamped when the task closes. <code>pre-0.22</code> is everything closed before stamps existed. A version that lowers calls and context per task while first-pass holds is a release that paid off.')}${
        tbl('Per task by orchestrator model', Object.entries(G.model).sort((a, b) => b[1].items - a[1].items))}${
        tbl('Per task by milestone', [...msSeq.filter(m => G.milestone[m]).map(m => [m, G.milestone[m]]), ...Object.entries(G.milestone).filter(([k]) => !msSeq.includes(k))])}${
        tbl('Total', Object.entries(G.total), `A task's cost = its workers' transcripts + the orchestrator's calls while it was in progress (split evenly when several ran).${usageSnap.rollup.unattributed && usageSnap.rollup.unattributed.calls ? ` Between tasks the orchestrator made ${Math.round(usageSnap.rollup.unattributed.calls).toLocaleString()} more calls (${esc(fmtBig(usageSnap.rollup.unattributed.ctx))} context) — briefs, planning, gates.` : ''} Transcripts scanned before v0.22 carry no per-task cost until <code>forge usage --rescan</code> runs once.`)}</div>`;
    }
    timePanelOut = timePanel; usagePanelOut = `${usageSelect}${usageViews}${rollupPanel}`;
    telemetryBlock = `<details class="sec" open><summary>Telemetry <span class="mut">(time live from state · tokens re-read from session logs on every change)</span></summary><div class="telgrid">${timePanel}${tokenPanel}</div>${effPanel}</details>`;
  }

  // ---- v0.14: needs-you banner (deterministic, same priority as session guidance) ----
  // v0.21.2: an autopilot stop is current while the plan has not moved since it
  const apRun = readJson(AUTOPILOT_FILE, {});
  // v0.22: a stop recorded while a worker is live is the session waiting on its worker — not on you.
  // Only a question wins over work in flight; a dependency wait is shown as a wait, not as a question.
  const liveW = liveWorkers(w, cfg);
  const inProgNow = w.order.filter(id => w.items[id].status === 'IN_PROGRESS');
  const apStopRaw = autopilotCfg(cfg).on && apRun.stopped && apRun.stopped.key && apRun.stopped.key === progressKey(w) && apRun.stopped.kind !== 'user' ? apRun.stopped : null;
  const apStop = apStopRaw && !liveW.length ? apStopRaw : null;
  let bannerBlock = '';
  {
    const seqB = milestoneSeq(w);
    const awaiting = seqB.filter(m => milestoneComplete(w, m) && !(((w.gates || {})[m]) || {}).approved);
    const inProgIds = inProgNow;
    const blockedIds = w.order.filter(id => w.items[id].status === 'BLOCKED');
    const questionIds = blockedIds.filter(id => isQuestionBlock(w.items[id]));
    const waitIds = blockedIds.filter(id => !isQuestionBlock(w.items[id]));
    let g = '🔥', h = '', p = '';
    if (cfg.phase === 'spec') { g = '🎨'; h = 'Spec phase — the product is still being shaped'; p = 'Resume the interview in your Claude session; share any feature lists, notes, or mockups you have — they shape everything that follows.'; }
    else if (awaiting.length) { g = '👋'; h = `Milestone ${esc(awaiting[0])} is finished — your review is the next step`; p = 'Try the running slice, give your verdict, and say anything you want to change or add before the next milestone starts. Then Forge records the approval.'; }
    else if (questionIds.length) { g = '⛔'; h = `${questionIds.length} question${questionIds.length === 1 ? ' needs' : 's need'} your answer`; p = `${questionIds.map(id => `<code>${esc(id)}</code>`).join(', ')} wait${questionIds.length === 1 ? 's' : ''} on you` + (inProgIds.length ? ` · meanwhile ${inProgIds.map(esc).join(', ')} keep${inProgIds.length === 1 ? 's' : ''} building` : ''); }
    else if (apStop) { g = '⏸️'; h = `Autopilot stopped — your session is waiting for you`; p = `${esc(apStop.reason)}. Answer in the Claude session; autopilot carries on by itself once work moves again.`; }
    else if (inProgIds.length) { g = '⚙️'; h = `Building — ${inProgIds.map(esc).join(', ')} in progress`; p = (liveW.length ? `${liveW.map(x => `<code>${esc(x.id)}</code> → ${esc(x.agent || 'worker')} running (<span data-since="${new Date(x.since).toISOString()}">${pace.fmtDur ? pace.fmtDur(Date.now() - x.since) : ''}</span>)`).join(' · ')}. ` : '') + (waitIds.length ? `${waitIds.map(esc).join(', ')} wait${waitIds.length === 1 ? 's' : ''} on other work. ` : '') + 'Nothing needs you right now. Forge stops for exactly three things: a product decision, a high-risk approval, a milestone review.'; }
    else if (blockedIds.length) { g = '⛔'; h = `${blockedIds.length} item(s) are blocked`; p = blockedIds.map(id => `<code>${esc(id)}</code> — ${esc(w.items[id].blockReason || '')}`).join(' · ') + ' — not questions for you; the session resumes them when their wait ends.'; }
    else if (ready > 0) { g = '▶️'; h = `${ready} item(s) ready — say “continue” in your Claude session`; p = 'The next item is briefed, dispatched, verified, and reviewed automatically; you\'ll be interrupted only if a product question surfaces.'; }
    else if (total > 0 && counts.DONE + counts.CANCELLED === total) { g = '🏁'; h = 'All planned work is done'; p = 'Start the next thing: a bounded change or a new destination — Forge asks which door when you open a session.'; }
    if (h) bannerBlock = `<div class="needsyou"><div class="glyph">${g}</div><div><h3>${h}</h3><p>${p}</p></div></div>`;
  }

  // ---- v0.14: KPI row ----
  // v0.22: planned vs discovered — the plan's size at cut time against what building found
  const originKpi = (() => {
    const live = w.order.map(id => w.items[id]).filter(t => t.status !== 'CANCELLED');
    const n = o => live.filter(t => originOf(t) === o).length;
    const disc = live.filter(t => DISCOVERED_ORIGINS.includes(originOf(t))).length;
    if (!live.length) return '&nbsp;';
    // v0.23: planned = existed at the milestone's first start (splits before it are planning); added = after it
    const pa = plannedVsAdded(w, live);
    return `${pa.planned} planned · <b title="${Object.entries(pa.by).map(([o, k]) => `${o} ${k}`).join(' · ') || 'none'} — added after their milestone started">${pa.added} added while building</b>${pa.by.split ? ` <span class="mut">(${pa.by.split} late split${pa.by.split === 1 ? '' : 's'})</span>` : ''}`;
  })();
  // ---- v0.14: pace & forecast strip — a PROJECTION from observed pace, never a promise ----
  let paceBlock = '', forecastLine = '';
  {
    let minStart = null;
    for (const id of w.order) for (const a of (w.items[id].attempts || [])) if (a.outcome === 'started') {
      const x = Date.parse(a.ts); if (Number.isFinite(x) && (!minStart || x < minStart)) minStart = x;
    }
    const remaining = w.order.filter(id => !['DONE', 'CANCELLED'].includes(w.items[id].status)).length;
    const spans = pace.itemSpans || [];
    if (minStart && spans.length >= 3) {
      const calMs = Date.now() - minStart;
      const calStr = calMs < 86400000 ? Math.round(calMs / 3600000) + 'h' : (calMs / 86400000).toFixed(calMs < 10 * 86400000 ? 1 : 0) + ' days';
      const activeMs = spans.reduce((a, b) => a + b, 0);
      const lo = pace.quant(spans, 0.25) * remaining, hi = pace.quant(spans, 0.75) * remaining;
      const gatesLeft = milestoneSeq(w).filter(m => !(((w.gates || {})[m]) || {}).approved).length;
      const medGate = pace.gateMs && pace.gateMs.length ? pace.med(pace.gateMs) : null;
      forecastLine = remaining ? `≈ ${pace.fmtDur(lo)}–${pace.fmtDur(hi)} of building left · ${gatesLeft} review${gatesLeft === 1 ? '' : 's'} on you` : 'nothing left to build';
      paceBlock = `<div class="pacestrip">
        <div><div class="pk">ELAPSED</div><div class="pv"><span data-since="${new Date(minStart).toISOString()}">${calStr}</span> <small>calendar</small> · ${pace.fmtDur(activeMs)} <small>active build</small></div></div>
        <div class="pdiv"></div>
        <div><div class="pk">PROJECTED REMAINING — BUILD</div><div class="pv">${remaining ? `≈ ${pace.fmtDur(lo)}–${pace.fmtDur(hi)} <small>active · ${remaining} item(s) at your pace</small>` : 'nothing left to build'}</div></div>
        <div class="pdiv"></div>
        <div><div class="pk">THE REST DEPENDS ON YOU</div><div class="pv">${gatesLeft} gate(s)${medGate ? ` <small>· your median review wait: ${pace.fmtDur(medGate)}</small>` : ''}</div></div>
        <details class="pnote"><summary>How to read this</summary>Projection from YOUR observed pace (p25–p75 of item times; thin items assumed median-sized) — recomputed on every change, never a promise.</details>
      </div>`;
    } else if (minStart) {
      paceBlock = `<div class="pacestrip"><div class="pnote" style="margin-left:0;max-width:none">Pace &amp; forecast appear once a few items complete — Forge projects only from observed data.</div></div>`;
    }
  }

  // v0.15.1: journal entries render as a timeline — the authority of a decision
  // (you vs Forge) is the thing worth seeing first, so it becomes a marker + tag.
  const logBlock = (entries, empty, disc) => entries.length
    ? entries.map(e => {
        const parts = String(e.title).split(' — ');
        const when = parts.length > 1 ? parts.shift() : '';
        const label = parts.join(' — ');
        const auth = (String(e.body).match(/^-\s*Authority:\s*(\w+)/im) || [])[1];
        const human = auth && auth.toLowerCase() === 'human';
        const body = String(e.body).split('\n')
          .filter(l => l.trim() && !/^-\s*Authority:/i.test(l))
          .map(l => l.replace(/^-\s*/, '').replace(/^(Decision|Why|Evidence|Impact|Affects):\s*/i, (x) => x))
          .join(' · ');
        return `<div class="jitem${human ? ' human' : ''}${disc ? ' disc' : ''}"><b>${esc(label)}${auth ? `<span class="tag ${human ? 'h' : 'f'}">${human ? 'you' : 'forge'}</span>` : ''}${disc ? '<span class="tag d">discovery</span>' : ''}</b>${body ? `<p>${esc(body)}</p>` : ''}<span class="ts">${esc(when.slice(0, 16).replace('T', ' '))}</span></div>`;
      }).join('')
    : `<p class="mut">${empty}</p>`;

  const pfBlock = pf
    ? pf.results.map(r => `<div class="sysrow"><span class="bdg ${r.ok ? 'ok' : (r.severity === 'mandatory' ? 'bad' : 'warn')}">${r.ok ? 'OK' : (r.severity === 'mandatory' ? 'FAIL' : 'WARN')}</span><span class="n">${esc(r.name)}</span><span class="d">${esc(r.note)}</span></div>`).join('')
    : '<div class="sysrow"><span class="bdg warn">—</span><span class="n">Preflight</span><span class="d">never run — <code>forge preflight</code></span></div>';

  const baseBlock = base
    ? base.results.map(r => `<div class="sysrow"><span class="bdg ${r.exit === 0 ? 'ok' : 'warn'}">${r.exit === 0 ? 'GREEN' : 'RED'}</span><span class="n">${esc(r.kind)}</span><span class="d">${r.exit === 0 ? '' : 'pre-existing failure — recorded, not blamed on new work · '}<code>${esc(r.cmd)}</code></span></div>`).join('')
    : '<div class="sysrow"><span class="bdg warn">—</span><span class="n">Baseline</span><span class="d">not captured (greenfield, or run <code>forge baseline capture</code>)</span></div>';

  // ---- v0.19: blocks for the paged dashboard -------------------------------------
  // Plan: outcomes beside the work they describe
  let outcomesBlock = '';
  {
    const dn = w.order.map(id => w.items[id]).filter(t => t.status === 'DONE');
    if (dn.length) {
      const failsOf = t => t.attempts.filter(a => a.outcome === 'failed').length;
      const fp = dn.filter(firstPass).length;
      const corrected = dn.filter(t => failsOf(t) === 0 && !firstPass(t)).length;
      const cr = dn.filter(t => t.attempts.filter(a => a.outcome === 'started').length === 1 && failsOf(t) === 0 && !(t.verifications || []).some(v => v.passed === false)).length;
      const tf = dn.reduce((a, t) => a + failsOf(t), 0);
      const rf = dn.reduce((a, t) => a + t.attempts.filter(x => x.outcome === 'failed' && failKind(x) === 'review').length, 0);
      // v0.22: first-pass by review tier — unreviewed items pass by construction
      const tiers = {};
      for (const t of dn) { const k = reviewTier(w, t); tiers[k] = tiers[k] || { n: 0, fp: 0 }; tiers[k].n++; if (firstPass(t)) tiers[k].fp++; }
      const tierOrder = ['none', 'haiku', 'sonnet', 'opus', 'unrecorded'];
      const tierTxt = Object.keys(tiers).sort((a, b) => (tierOrder.indexOf(a) + 1 || 99) - (tierOrder.indexOf(b) + 1 || 99))
        .map(k => `${k === 'none' ? 'unreviewed' : k === 'unrecorded' ? 'reviewed, model unrecorded' : esc(k)} ${Math.round(100 * tiers[k].fp / tiers[k].n)}% <i>(${tiers[k].n})</i>`).join(' · ');
      // v0.22: net burn-down over the last 7 days — done vs added, so growth is visible beside progress
      // v0.34.2: the same window as the closed-per-day chart beside it (today and the six days before), not the last
      // 168 hours: two "last 7 days" figures on one page must agree
      const wk = (() => { const d = new Date(); d.setHours(24, 0, 0, 0); return d.getTime() - 7 * 86400000; })();
      const doneWk = dn.filter(t => { const p = [...t.attempts].reverse().find(a => a.outcome === 'passed'); return p && Date.parse(p.ts) >= wk; }).length;
      const addedWk = w.order.map(id => w.items[id]).filter(t => t.status !== 'CANCELLED' && Date.parse(t.created) >= wk).length;
      const openNow = w.order.map(id => w.items[id]).filter(t => ['TODO', 'IN_PROGRESS', 'BLOCKED'].includes(t.status)).length;
      outcomesBlock = `<div class="pacestrip">
        <div><div class="pk">FIRST-PASS</div><div class="pv ${fp / dn.length >= 0.8 ? 'good' : fp / dn.length >= 0.6 ? 'watch' : 'low'}">${Math.round(100 * fp / dn.length)}% <small>${fp}/${dn.length} · no failed attempt, no mid-flight correction${corrected ? ` · ${corrected} corrected` : ''}</small></div></div>
        <div class="pdiv"></div>
        <div><div class="pk">BY REVIEW TIER</div><div class="pv" style="font-size:14px">${tierTxt}</div></div>
        <div class="pdiv"></div>
        <div><div class="pk">CLEAN RUN</div><div class="pv ${cr / dn.length >= 0.8 ? 'good' : cr / dn.length >= 0.6 ? 'watch' : 'low'}">${Math.round(100 * cr / dn.length)}% <small>one start, nothing failed</small></div></div>
        <div class="pdiv"></div>
        <div><div class="pk">REWORK ABSORBED</div><div class="pv ${tf / dn.length <= 0.2 ? 'good' : tf / dn.length <= 0.4 ? 'watch' : 'low'}" title="failed attempts per closed task: up to 0.2 is good, up to 0.4 is worth a look">${tf} <small>failed attempt(s) · ${tf - rf} worker · ${rf} review</small></div></div>
        <div class="pdiv"></div>
        <div title="today and the six days before"><div class="pk">LAST 7 DAYS</div><div class="pv">${doneWk} done <small>· ${addedWk} added · ${openNow} open now</small></div></div>
        ${pace.itemSpans && pace.itemSpans.length ? `<div class="pdiv"></div><div><div class="pk">MEDIAN ITEM</div><div class="pv">${pace.fmtDur(pace.med(pace.itemSpans))} <small>start → done</small></div></div>` : ''}
        <details class="pnote"><summary>How to read this</summary>First-pass measures the brief: a worker that needed a retry or a mid-flight fix did not get a complete brief. An unreviewed item passes by construction — compare reviewed with reviewed. Added ≥ done for a week means the milestone is growing faster than it closes. <code>forge stats</code> prints the per-milestone table.</details>
      </div>`;
    }
  }
  // Home: what is in flight, the milestone on its way out, and how much closed lately
  let msCard = '', actTile = '', railHead = '', railAll = '', railMs = '', railBar = '', railEnv = '';
  const keyRow = (k, name, what) => `<li><i class="dotc${k ? ` ${k}` : ''}"></i><span><b>${name}</b> ${what}</span></li>`;
  const railKey = `<h2>What the colours mean</h2><ul class="keyl">${keyRow('ok', 'Green', 'done, passed, approved, merged')}${keyRow('run', 'Blue', 'being built or checked right now')}${keyRow('you', 'Amber', 'waits on you, or is worth a look')}${keyRow('bad', 'Red', 'failed')}${keyRow('', 'Grey', 'not started')}</ul>`
    + (ENVR ? `<h2>Live on</h2><ul class="keyl">${ENVR.envs.map(e => `<li><span class="menv"><i class="on">${esc(e.short)}</i></span><span><b>${esc(e.label)}</b> <code>${esc(e.branch)}</code></span></li>`).join('')}</ul><p>A filled letter: the milestone is on that branch. Outlined: not yet. Dashed: Forge cannot tell. A green pull request: its milestone is on one of them.</p><p>Read from your local checkout. To fetch these branches first: ${copyCmd('forge env refresh')}</p>` : '');
  let nowBlock = '';
  {
    const VLn = computeLabels(w);
    const inP = w.order.filter(id => w.items[id].status === 'IN_PROGRESS');
    const blk = w.order.filter(id => w.items[id].status === 'BLOCKED');

    const mIds = actM ? w.order.filter(id => w.items[id].milestone === actM) : [];
    const mDone = mIds.filter(id => w.items[id].status === 'DONE').length;
    // the active milestone as tiles, one per task (anything in flight elsewhere joins them): what waits on the
    // owner first, then what is being built, what is next, what is blocked, what is left, what is done
    const msIds = w.order.filter(id => w.items[id].milestone === actM && w.items[id].status !== 'CANCELLED');
    const rank = id => { const t = w.items[id]; return isQuestionBlock(t) ? 0 : t.status === 'IN_PROGRESS' ? 1 : id === NEXT_ID ? 2 : t.status === 'BLOCKED' ? 3 : t.status === 'DONE' ? 5 : 4; };
    const tileIds = [...inP.filter(id => !msIds.includes(id)), ...msIds].map((id, i) => [rank(id), i, id]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2]);
    const tile = id => { const t = w.items[id], lw = liveW.find(x => x.id === id), q = isQuestionBlock(t);
      const kind = q ? 'you' : t.status === 'IN_PROGRESS' ? 'run' : t.status === 'DONE' ? 'done' : failedAttempts(t) > 0 ? 'bad' : t.status === 'BLOCKED' ? 'wait' : 'idle';
      const word = { run: 'running', bad: 'failed', wait: 'blocked' }[kind];
      const stg = String(STAGE_NAME[CP.stages[id]] || 'in progress').toLowerCase();
      const sub = q ? 'waiting on you' : lw ? `${esc(stg)} · <i data-since="${new Date(lw.since).toISOString()}"></i>` : t.status === 'IN_PROGRESS' ? esc(stg) : t.status === 'DONE' ? 'done' : kind === 'bad' ? `${failedAttempts(t)} failed attempt${failedAttempts(t) > 1 ? 's' : ''}` : t.status === 'BLOCKED' ? 'blocked on other work' : id === NEXT_ID ? 'up next' : t.status === 'READY' ? 'ready' : 'to do';
      return `<li class="tile t-${kind}" data-key="${esc(id)}"><a href="#/plan/${encodeURIComponent(id)}"${lw ? ` title="${esc(lw.agent || 'worker')} is on it"` : ''}><span class="mk"></span><span class="tn">${esc(t.title)}</span><span class="ts"><b>${esc(id)}</b>${sub}</span>${word ? `<span class="tp pill ${kind === 'bad' ? 'bad' : kind === 'run' ? 'run' : 'off'}">${word}</span>` : ''}</a></li>`; };
    const TILE_MAX = 12, tileShow = tileIds.length > TILE_MAX ? tileIds.slice(0, TILE_MAX - 1) : tileIds, tileMore = tileIds.length - tileShow.length;
    nowBlock = !tileIds.length ? '' : `<div class="msec" id="inflight"><h2 class="tl">${actM ? `<a href="#/plan/${encodeURIComponent(actM)}">${esc(milestoneName(w, actM) || actM)}</a>` : 'In flight'} <span class="mut">${actM ? `${esc(actM)} · ` : ''}${liveW.length ? `${liveW.length} worker${liveW.length > 1 ? 's' : ''} running` : 'nothing is being built right now'}</span></h2>
      <ul class="tiles">${tileShow.map(tile).join('')}${tileMore ? `<li class="tile t-more"><a href="#/plan/${encodeURIComponent(actM || '')}"><span class="tn">${tileMore} more</span><span class="ts">in the plan</span></a></li>` : ''}</ul></div>`;
    // the same count the gate uses: closed is done or cancelled, out of every task of the milestone
    const msAllIds = w.order.filter(id => w.items[id].milestone === actM);
    const msDoneN = msAllIds.filter(id => ['DONE', 'CANCELLED'].includes(w.items[id].status)).length;
    const bySt = stCount(msAllIds.map(id => w.items[id]));
    const brk =[bySt.run && `<span class="c-run">${bySt.run} running</span>`, bySt.you && `<span class="c-you">${bySt.you} wait${bySt.you > 1 ? '' : 's'} on you</span>`, bySt.bad && `<span class="c-bad">${bySt.bad} failed</span>`, bySt.off && `${bySt.off} to do`].filter(Boolean).join(' · ');
    railMs = msAllIds.length ? `${sbar(bySt, stWords(bySt))}${brk ? `<div class="railbrk">${brk}</div>` : ''}` : '';
    // the whole project by the same five states, not only closed and running
    const allSt = stCount(w.order.map(id => w.items[id]));
    railBar = sbar(allSt, `${total} tasks: ${stWords(allSt)}`);
    railEnv = !ENVR ? '' : `<div class="railsec" id="live"><h2>Where it is live</h2>${ENVR.envs.map(e => `<div class="envrow" title="${esc(e.branch)}${e.found ? ` · ${e.count} milestone${e.count === 1 ? '' : 's'} on it` : ' · not in your checkout'}"><i class="dotc${e.latest ? ' ok' : ''}"></i><b>${esc(e.label)}</b>${e.latest ? `<a href="#/plan/${encodeURIComponent(e.latest)}">${VLn.milestone[e.latest] ? `<span class="vtag">${esc(VLn.milestone[e.latest])}</span> ` : ''}${esc(e.latest)}</a>` : `<span class="mut">${e.found ? 'nothing yet' : 'branch not found'}</span>`}</div>`).join('')}<div class="mut" title="Forge reads your local checkout and never fetches by itself. forge env refresh fetches these branches.">Latest milestone on each branch${ENVR.fetched ? `, from your last git fetch <time data-since="${new Date(ENVR.fetched).toISOString()}"></time>` : ''}</div></div>`;
    railHead = actM && msAllIds.length ? `<div class="railnum"><b class="num">${msDoneN}</b> of ${msAllIds.length}</div><div class="railsub">closed in <a href="#/plan/${encodeURIComponent(actM)}">${esc(milestoneName(w, actM) || actM)}</a></div>`
      : total ? `<div class="railnum"><b class="num">${closedAll()}</b> of ${total}</div><div class="railsub">tasks closed</div>` : '';
    const msAll = milestoneSeq(w);
    railAll = `${closedAll()} of ${total} tasks closed · ${msAll.filter(m => (((w.gates || {})[m]) || {}).approved).length} of ${msAll.length} milestones approved`;
    msCard = !total ? '' : `<div class="panel" id="milestone"><h3>${actM ? `<a href="#/plan/${encodeURIComponent(actM)}">${esc(milestoneName(w, actM) || actM)}</a>` : 'No active milestone'}${actM ? ` <span class="mut">${esc(actM)}${VLn.milestone[actM] ? ` · ${esc(VLn.milestone[actM])}` : ''}</span>` : ''}</h3>
      ${CP.flow}
      <dl class="msfacts">${forecastLine ? `<div><dt>Forecast</dt><dd>${forecastLine}</dd></div>` : ''}
        <div><dt>Whole project</dt><dd>${closedAll()}/${total} tasks · ${msAll.filter(m => (((w.gates || {})[m]) || {}).approved).length} of ${msAll.length || '—'} milestones approved${railBar || `<span class="pbar"><i style="width:${pct}%"></i></span>`}</dd></div>
        <div><dt>Scope</dt><dd>${originKpi}</dd></div></dl></div>`;
    // closed per day, last 14 days — is it moving, and faster or slower than the week before
    const d0 = new Date(); d0.setHours(24, 0, 0, 0);
    const perDay = new Array(14).fill(0);
    for (const id of w.order) { const t = w.items[id]; if (t.status !== 'DONE') continue; const p = [...(t.attempts || [])].reverse().find(a => a.outcome === 'passed'); if (!p) continue; const k = Math.floor((d0.getTime() - Date.parse(p.ts)) / 86400000); if (k >= 0 && k < 14) perDay[13 - k]++; }
    const wkNow = perDay.slice(7).reduce((a, b) => a + b, 0), wkPrev = perDay.slice(0, 7).reduce((a, b) => a + b, 0), dayMax = Math.max(1, ...perDay);
    const dayName = i => new Date(d0.getTime() - (14 - i) * 86400000).toLocaleDateString('en', { weekday: 'short', day: 'numeric', month: 'short' });
    actTile = !counts.DONE ? '' : `<div class="panel" id="activity"><h3>Closed <span class="mut">last 14 days</span></h3>
      <div class="actnum"><b class="num">${wkNow}</b><span title="today and the six days before">in the last 7 days<br><span class="mut">${wkPrev} the week before</span></span>${wkNow > wkPrev ? `<span class="pill ok">${wkNow - wkPrev} more than the week before</span>` : wkNow < wkPrev ? `<span class="pill you">${wkPrev - wkNow} fewer than the week before</span>` : ''}</div>
      <div class="bars" role="img" aria-label="Tasks closed per day over the last 14 days: ${perDay.join(', ')}">${perDay.map((n, i) => `<i class="${i === 13 ? 'now' : ''}${n ? '' : ' z'}" style="--h:${n ? Math.max(12, Math.round(100 * n / dayMax)) : 0}%" title="${esc(dayName(i))}: ${n} closed"></i>`).join('')}</div>
      <div class="barsx"><span>${esc(dayName(0))}</span><span>today</span></div></div>`;
  }
  // System: plan standards (forge upgrade) and the git/verify settings in force
  let standardsBlock = '', standardsMet = 0, standardsAll = 0;
  try {
    const st = upgradeStatus();
    standardsAll = st.length; standardsMet = st.filter(x => x.done).length;
    const stRow = x => `<div class="sysrow"><span class="bdg ${x.done ? 'ok' : x.kind === 'auto' ? 'bad' : 'warn'}">${x.done ? 'MET' : x.kind === 'auto' ? 'AUTO' : 'REVIEW'}</span><span class="n">${esc(x.id)} <span class="mut">${esc(x.since)}</span></span><span class="d">${esc(x.title)}${x.accepted ? ` · kept as-is: ${esc(x.accepted.reason)}` : ''}${x.findings.length ? `<br>${x.findings.slice(0, 3).map(esc).join('<br>')}` : ''}</span></div>`;
    standardsBlock = st.filter(x => !x.done).map(stRow).join('') + (standardsMet ? `<details class="metmore"><summary>${standardsMet} met</summary>${st.filter(x => x.done).map(stRow).join('')}</details>` : '');
  } catch (_) { /* never block the dashboard */ }
  const gcD = (() => { try { return gitCfg(cfg); } catch (_) { return null; } })();
  // ---- v0.20.1: Configuration and Commands pages ------------------------------------
  const cfgVal = key => {
    if (key === 'verify.*' || key === 'gate.*') { const v = cfg[key.slice(0, -2)] || {}; return Object.keys(v).length ? Object.entries(v).map(([k, x]) => `<div><b>${esc(k)}</b> <code>${esc(String(x))}</code></div>`).join('') : null; }
    if (key === 'providers.*') { const v = cfg.providers || {}; return Object.keys(v).length ? Object.entries(v).filter(([k]) => !/key$/i.test(k) || k === 'keyEnv').map(([k, x]) => `<div><b>${esc(k)}</b> <code>${esc(String(x))}</code></div>`).join('') : null; }
    if (key === 'options.models.<role>') { const v = ((cfg.options || {}).models) || {}; return Object.keys(v).length ? MODEL_ROLES.filter(r => v[r]).map(r => `<div><b>${esc(r)}</b> <code>${esc(String(v[r]))}</code></div>`).join('') : null; }
    const v = key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), cfg);
    if (v === undefined || v === null || v === '') return null;
    const sv = String(v);
    // comma / || lists read better one per line
    const parts = sv.includes('||') ? sv.split('||') : (sv.length > 40 && sv.includes(',') ? sv.split(',') : [sv]);
    return parts.map(x => `<code>${esc(x.trim())}</code>`).join('<br>');
  };
  const gsD = graphifyStatus(cfg);
  const gpD = graphifyProblems(gsD);
  const graphCard = `<div class="panel gcard"><h3>Graphify <span class="mut">— the code graph agents orient with instead of grep</span></h3>
    <div class="kv">
      <div class="row"><span class="k">Setting</span><span class="vl"><code>options.graphify = ${esc(gsD.choice)}</code></span></div>
      <div class="row"><span class="k">Graph</span><span class="vl">${gsD.built ? `built <span data-since="${new Date(gsD.builtMs).toISOString()}" data-post=" ago"></span> · ${gsD.sizeKB} KB${gsD.stale ? ' · <span class="warn">older than the last commit</span>' : ''}` : '<span class="warn">not built</span>'}</span></div>
      <div class="row"><span class="k">Kept current</span><span class="vl">${gsD.gitHook ? 'rebuilt after every commit (git hook)' : '<span class="mut">no git hook</span>'}</span></div>
      <div class="row"><span class="k">Claude Code</span><span class="vl">${gsD.claudeMd && gsD.claudeHook ? 'told to use it (CLAUDE.md section + hooks)' : '<span class="mut">not told to use it</span>'}</span></div>
      <div class="row"><span class="k">Git</span><span class="vl">${gsD.ignored === true ? 'graphify-out/ ignored' : gsD.ignored === false ? '<span class="warn">graphify-out/ not ignored</span>' : '<span class="mut">—</span>'}</span></div>
    </div>
    ${gsD.choice === 'use' ? (gpD.length ? `<p class="gfix"><b>To make it actually used</b>, run in the project folder:</p><pre><code>${gpD.map(x => esc(x.fix)).join('\n')}</code></pre><p class="footnote">${gpD.map(x => esc(x.what)).join(' · ')}. Restart the Claude session afterwards so it loads the hooks. Measure the effect: <code>forge usage --baseline --label graphify</code> before, compare after a few tasks.</p>` : '<p class="ok">In use: built, current, rebuilt on commit, and Claude Code is told to query it.</p>')
      : gsD.choice === 'skip' ? '<p class="mut">Skipped by choice. Agents orient with explorer runs and grep.</p>' : '<p class="mut">No choice recorded. <code>forge config set options.graphify use</code> after installing it, or <code>skip</code>.</p>'}
  </div>`;
  const cfgGroups = [...new Set(CONFIG_DOCS.map(d => d.group))];
  // v0.33: where a value comes from (Forge default, profile, this machine, this project) — "Changed here" lists
  // only the project's own choices. A project that has not adopted the layers owns every value it holds.
  const SRC = (() => { try { return optionSources(loadProjectConfig()); } catch (_) { return null; } })();
  const cfgSrc = (key, v) => {
    if (!v) return { own: false, label: '' };
    if (!SRC || key.indexOf('options.') !== 0) return { own: true, label: SRC ? 'this project' : '' };
    const k = key.slice(8);
    const hits = k === 'models.<role>' ? Object.keys(SRC).filter(x => x.indexOf('models.') === 0).map(x => SRC[x]) : (SRC[k] ? [SRC[k]] : []);
    const mine = hits.find(x => x.layer === 'project') || hits.find(x => x.layer === 'machine');
    return { own: !!mine && mine.layer === 'project', label: (mine || hits[0] || {}).label || '' };
  };
  const configPage = `<details class="cfgintro panel hint"><summary>How this page works <span class="mut">— what the settings are, what the risk labels mean, how to change one</span></summary><p><b>This page is how Forge and the development setup are configured</b> — verify commands, gates, git flow, the build loop, delegation. It says nothing about the application itself: what the application must do lives in <a href="#/specs">Specs</a>.</p>
    <p><b>Delegation switches are reversible.</b> Turn on one per milestone, record a baseline first (<code>forge usage --baseline --label &lt;switch&gt;</code>), and watch first-pass and the orchestrator's share of calls on <a href="#/plan">Plan</a> and <a href="#/usage">Usage</a>. If first-pass drops by more than one task, turn it back off. Risk: <b>none</b> — no effect on how work is done · <b>low</b> — changes the process, easy to see if it misbehaves · <b>test first</b> — try it on one milestone before keeping it.</p>
    <p><b>How to change a setting:</b> run the command in the last column in a terminal, from the project folder — or ask the Claude session to run it. The CLI validates the value and records the decisions it needs (opting out of the git flow asks for a reason). Settings live in <code>forge/config.json</code>; change them through the CLI, not by editing the file. The dashboard follows the next command by itself. Click a command to copy it.</p></details>
    <div class="workbar" style="margin-top:14px"><input class="filter" id="cfgfilter" type="search" placeholder="Filter settings… (e.g. autopilot, verify, model)" aria-label="Filter settings">
      <div class="seg" id="cfgseg" role="group" aria-label="Which settings"><button data-f="mine">Changed here<span class="n"></span></button><button class="on" data-f="all">All settings</button></div></div>
    <p class="noresult" id="cfgnone" hidden>No setting matches.</p>
    ${graphCard}
    ${cfgGroups.map(gname => `<h3 class="h3s">${esc(gname)}</h3><div class="tblwrap"><table class="cfgt"><colgroup><col style="width:19%"><col style="width:6%"><col style="width:7%"><col style="width:26%"><col style="width:21%"><col style="width:6%"><col style="width:15%"></colgroup><thead><tr><th>Setting</th><th>Now</th><th>Default</th><th>What it does</th><th>Why you'd change it</th><th>Risk</th><th>How to change</th></tr></thead><tbody>${
      CONFIG_DOCS.filter(d => d.group === gname).map(d => { const v = cfgVal(d.key); const src = cfgSrc(d.key, v); return `<tr data-mine="${src.own ? '1' : '0'}"><td><code>${esc(d.key)}</code></td><td>${v || '<span class="mut">default</span>'}${v && src.label ? `<div class="src">${esc(src.label)}</div>` : ''}</td><td class="mut">${esc(d.def)}</td><td>${esc(d.what)}</td><td>${esc(d.why)}</td><td><span class="risk risk-${d.risk.replace(/\s+/g, '')}">${esc(d.risk)}</span></td><td><code class="cmd copyable" title="Click to copy">${esc(d.change)}</code></td></tr>`; }).join('')
    }</tbody></table></div>`).join('')}`;
  const commandsPage = `<div class="workbar"><input class="filter" id="cmdfilter" type="search" placeholder="Filter commands… (e.g. milestone, verify, autopilot)" aria-label="Filter commands"><span class="mut">every command is <code>node &lt;forge&gt;/bin/forge.js …</code> — in a Claude session just say what you want; <code>forge help</code> prints the full reference</span></div>
    ${COMMAND_DOCS.map(g => `<section class="cmdgroup"><h3 class="h3s">${esc(g.group)}</h3><div class="tblwrap"><table class="cmdt"><tbody>${g.items.map(([c, wtxt]) => `<tr data-q="${esc((c + ' ' + wtxt).toLowerCase())}"><td><code class="cmd">${esc(c)}</code></td><td>${esc(wtxt)}</td></tr>`).join('')}</tbody></table></div></section>`).join('')}`;

  const configBlock = [
    ['Verify', Object.keys(cfg.verify || {}).length ? Object.entries(cfg.verify).map(([k, v]) => `${esc(k)}: <code>${esc(String(v))}</code>`).join('<br>') : 'not set'],
    ['Git flow', gcD ? (gcD.integration === 'per-milestone' ? `per-milestone · base <code>${esc(gcD.base || '?')}</code> · branch <code>${esc(gcD.pattern || '')}</code>` : 'manual (recorded opt-out)') : '—'],
    ['Versions', `labels start at V${versionStart()} (<code>options.versionStart</code>)`],
    ['Graphify', esc((cfg.options || {}).graphify || 'unset')],
  ].map(([k, v]) => `<div class="sysrow"><span class="n">${k}</span><span class="d">${v}</span></div>`).join('');
  // Change scripts (re-cuts, upgrades) are Forge plumbing: listed on System, not Specs (Specs = the application)
  let changeRows = '';
  try {
    const cd = path.join(FORGE, 'changes');
    if (fs.existsSync(cd)) changeRows = fs.readdirSync(cd).filter(f => !f.startsWith('.')).sort().reverse().slice(0, 40).map(f => {
      const abs = path.join(cd, f); const st = fs.statSync(abs); const key = 'change:' + f;
      const readable = /\.(md|sh)$/i.test(f) && addDoc(key, abs, `forge/changes/${f}`, f, 'change');
      return `<tr><td>${readable ? `<a href="#" class="docopen" data-doc="${esc(key)}"><code>${esc(f)}</code></a>` : `<code>${esc(f)}</code>`}</td><td class="mut">${st.size} B</td><td class="mut">${new Date(st.mtimeMs).toISOString().slice(0, 16).replace('T', ' ')}</td></tr>`;
    }).join('');
  } catch (_) { }
  const specCount = (specRows.match(/<tr>/g) || []).length;

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Forge — ${esc(cfg.project)}</title>
<link rel="icon" type="image/png" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAUQ0lEQVR42r1ba3RV1bX+5to7CeQhEAwEggkYxIgChgCiCNEAJkHNLeZCwShKoDAQGQOq4FUqqFgV8WJF26iBcIMUexEqBcrDPJDHDZQQMEmRCLHtGFGoUhg1ekvCOWuu+2M/zj4n+zwCeE/GHjln770ec65vPtaccxH8PwRAmd+vA3A/gFwAtwHoRYQYpaCZ78HxLjnaKpff1ocD7zkG9AKQALoA0M3vBEBztKWA74IAUuZ9ArGCYgDtBPxdAScBfAJgB4DvXGj0+wjHC08AOE2+ydqX271rcdGP298ZAE86aBTBiE8CUOFo6AFw2fzvdaxS4MUAmMj1WbDLG+QKfC6v8HLO3WLIPgC9ApkgzFVPAnDCJLzNbGgTF/D9WlxBGRnw/Ir6J0cfRPCYNCkAxwH0tkQIpowJU1Ys4p2DW53wNWYAa5omNU1jImPC1JEBwQjrNLPJ6M9iwn5Tz9gomO0gPthKRTx4OGYJIVgI4YcCoWnyR0CZG9LaTHGYbxEfB+C0+bInTCdXNRkiYk3T7N95eXnyZz+bbU9O0zRpMqazUA/LAIdIeIiIiXDapB3/Zq6+14KKqcyugtCO93QH4RkZGXLjxo1SKSWVUrJ63z4eN26cDXtd15mIrpbwUAzxmjTfDwBvmg8uB9Xu7p1ENBEhNJuYHt178PLly/n71u+lUkp++eWXsqbmsFRKsVKK33v/PR4wYIBTR1wNoXZbF91y2WTAahCw22HyZARwd33uMIHGbyH84P7oo4/y6S9Os1KKpVRy2bJlskePHhwbG8uPPPIIf/PNN6yU4n/84x/886d+zl26xATqi6u+TEUryTKNhD0A8D8BDOi0UvO3FiSdcB83bhxXVlaytcqbN2/m9PR0OXLECFlRUcnHj9dxQUEBJyUl8dtvv22/d/ToUX7wwQcdIhRaLCgyRcgOH0EBOAwAxwIZQFcmb1JzaPK01FQuLS21CWpoaOTs7Gzu1asXv//++7K+vl5OmzZNjh49WlZXV/PHH3/MN998M992661cVVVlt/voo818yy23+I1BVy77gQw4CgD1FgOIyLXz8HIuWAghAcguXbrIRQsX2ZC+cOECP/HEPE5MTOQFCxZwY2OjfGnFChnTJcZP3xQXF3N9fT2/8cYq7tWrF0+bNk3+9a9/ZaUUt37Xyi+++CL36NHDQhlrmuisMvTzEk1TeAwAGhwI6BThgWZtypQpfOLECXv1Vq9ezddffz3fd18u19XV8ZYtW/jGGwcEmj2pGczjhIQEfvPNN7m+vp6nT5/O3bpdxy+/vMLu74svvuCioiI/JdlJ/SADrEADADSG0wHhCB82bBhv/f3v7YlWV1fzsKHD+OabB/GWLVv50KFDcsKECbZ4REXpkoikw8uUuq7ZYw+57TbetWsXV1dX86hRozgjI4O3btlq979nzx4efedon37QNUYYsxnEDH7hZIDX4TKGcl9tpZicnMwrV67kS5faWCnFTU1NPHnyZO7Z83p+9dVXuampiRctWuS34qYis8ax/1vQ1nXdHquw8CE+cuQIl5SUcEpKCufl5fGpU6dYKcWeyx5+6623OCUlxUarc1HCXBYDmgNFQAZuJJxyrplw0zSN582bxy0tLayU4kuX2njx4sUc2zWWH364iOvrG3jNmjW2zAohLOUVEcIcY0lN0+TS55bKEydO8JNPPsndu3fnhQsX8g8//MBKKT579iwvWLDAZpzTbFJ4BpxxZUAoszZx4kQ+dPAgm14cl/9XOffr149HjBjBVVVV/Mknn8jMzEy/VY/Qv3DdLFntUlJS+IMPNvDBgwc5JyeHU9NSuby83BaLgwcP8MSJE31tdS2U2YyIAX7mY9CgQbxhwwfWgPLIkSPyzjvvlCkpKbx27Vo+evQoP/TQQzbjdD1AzkMzQYbwQfz0Q05ODh84cIA3btzI6ek38siRI7mm5rDNiPLyck5PTw+3hfcTgT87dYBT0RERd+vWTT7//PP83XffsVKKv/32W545c6ZMSLhOLl68WJ48eZKXLl1qQVAKIaRlEkOYoc4wgN30w/z58/n48Tp+4YUXuGfPnlxcXMwXL1xgpRSfP39ePv/88zIlJUUSkQxAglMJ/iWYFZC6rksAcubMmVIpxW1tbVxaWsq9e/fm/Px8efRorfzggw+kpYQCIRvh1tRpWcIFR2wZtxRpz56Jcu3atbK2tlbe/8D9sm/fvvzuu+9a4ikfefQRSURS8zeVMhABPkfIhQHFxcXS6/Xy6tWrOS4ujj/88HdcWVkpx4wZIwN2b5HKeKRMCBkcMcVCApBZWVly9+7dctu2bTx8+HD5YMGDctSoUbYOC+EHfKE7I8LKF3W1o75ejxeapuGbb75Bbm4uevbsoSZMmAAA0DQNzAyv1+ts4xpiDvFRACgxMREXL14EEaAiaOT1ShARNCFQV1eH/Px8zJ41S91+++0oKyszxieC8nWmXOZHIvzsFAAoTdPQfvkyGhoaQUSIjo6GlNI5gCtlmqZBE+7D6JoR8X7xhRfR1NSEu8feTUrZ95UQQgkhVBACSCkFr5QQQkAIgbXr1qGsrAyapkEIEZJ486bQ3ULEbpMkAgQRYmJioJQCM7uusvO3EAJSysD7RARFRGBmxMfFYcZjM5CUlIReSb18kADsMYQmwJID8xC+ZAOzkUAw52qNGQqR5nchIkMpIKVUBkcVORIfpNzwTARNE2BmlZMzXg3PylIKBtEAoBQIILBSGDJkKFJTU/HV11+hurragJsycJeRkYERI0aAJUPTNFjtrQUJmAdJKYMSHwgD5QiJa25cte5JcxWUAogENE0PyShhwl1KxtNPL0ZVVSW2b/sDYmNj/WYuhCAANH78eBJC4MjhI+qf//wnYqJ1AArx8QmorKzE4cOHMXv2LEhpyLzwMdF9lSno4rt9WDhEQLmksmw5IiIigtI0TZk9dnhX1w2lqGka3nnnHaxa9ToBoP/e/DtcvnwZQhDI7I+ZoWs6Jkw0FGpVVRWICKwM4trb26iqqgq6rqO0dC1WrHgJzAxWCpoWVGoJykaFEyFBge30A6S/mTGcjhmPPspKKX722We5oKCAS0pKpNNMOiM2ADgpKYl37dplhr4kP/30036OFQH2nuKmgTdx63et3Nrayhk3Z9j7BiJiIYz3X375l3bwdNOmTTI+PsG3A7zy8LhlBj8PawXIhLQQwlghlhQAORUTpSuv9KohQ4agsrIK+fn5uHjxIqZOnYo33ngDUboBa0u2yexr7NixSLguAcePH8eZ5jNm/0zGu0b/v/jFUsyZMwdtl9owffp07NmzG6mpqfB6pS1uEQPeTWIdOsD1ownNhqxSyh7UkjUigXaPF5MmTcKn+z5VQ4cOQXNzM+67L1dt3bpV6bquvF6vKTbGn1JGX/fcey8AYP/+/ZBS2lpcKZ/oRUdFobS0FJPun4SzZ89izJgx2LdvH+644w5T3ERobRfCDFoM8IZ6iZW/GbZ1AoAoU+YnT34I27ZtQ2LPROzcsQM5OTmoqztG0VE6vF6voSwUFKCUIENBdu/WHdnZ4wAAFRUVNpMD9I/yeL3Qdd0muu7YMdx4442qoqJCDR06FMzGorhqcAoLBSlM+QjhCbGNK8vhMBjj08SpqakUFRVFUko609yMlpYWaJoGKZkosJjAbH/XXXchNTUVTU1NqKursx0bt+W02vft2xdx8fG2rWfLETNFq0PLEE6aBWARzhGyutA0DUopEBmmnwiWF0ZvvfUrLH1uKTRNw6JFi7Bp0ybDU2RWwnKkfKuiAKjxpjtdUVGBS5cuGfA3HARfjp8Mpnu8XkybNg1VVVXIyMhQp06dwvjx4/HnkyeVEMKB0sjF32yhh2WA0+Aq5YCp8nlhggivvPoK5syZC4/Hg+nTp2PnH3eiV1ISpJQQmmYzUkqJrl27YnxOjgKAyspKPy/NZrjpykrJWLbsBXz44YcUHx9P27dvx7hx43D8+HEIITqKTQTEO5ikhTWDjz32GCul+LnnnuOCggJ+t6SEA80gEXF0VBQD4EmTJvG3355npRTXHTvGAwem27syK06QmTlctre387lzZ7lPn2Q7HmiZKyGMXWFCfLzc9NvfWmaQV61aZWeVtc5lkx1z9QuI/MWpA9h9x0RumyPnXaWUUpc9Hui6jl27dmHChPH4/PPPMTwrCxUVlcjMHA4A6BITBQCUc++9FB0djcOHj+Dcub9D0wRsP5sISgH90/pj9+49mP7ww/jX//4LxcXFavHixQCUEkJAGv4/RbjStioKUAteESg21GEP4PXbdDCroFDzmhq7oaEBeXl5qqamRvXv3x+FhQ8ZcDbhOnHiRADA7t27fGwmQ2tH6YaumTVrFsbcPQZnzpxB/qR8rF+/nqJ0HUqBmJmgFKnQRCvVsXaow5ZAD2cwlfL3sQWFHld6jfhBS0sL8vPzUVhYiJ07d4KI0N7uQVpaGu4acxfa29txYP8BW1sb4xjbWwAo31AOVozS0vfx1VdfQ9d1eLzeSJVbh/1BMIOghwtcWISbK6/cTIvfAGTsHIkIra2tWL9+vb2t9kqJnHtzVEJCAvbv34/mL78ECYLyKTKyxmlubsby5cvJVIiWM0UhaCbb7geYxYApk5kZhlIQVp1d4MbBARlSlisshEB0TIy5NXUfwPKTTJMJXdchBEGYHtvQYcNM+O82vD+huTGfhCDSdR2CCJLZJi2ox2qaaWVsW8PqBz8EhIgdKD1KN6MzhK5dY0FEhmkTUbYZ6oAg4wYppZQZLoPXY0D71++8g7+fO4u169aFDF4wKzB7ncvsClTf9luquPh4Sr3hBpw6dcrecrOltHw7WMszNV5RIdAPgLweDwCgra0dtbVHMXbsWMyZOwcej8fc0mqhXE47YMGmR9n8ZTNWvv46Lly4ENZbCyXmBro0UzEzpk6dioP7DyBnfA66dOliKW3lmBspFw6KcM6T1VlRURFSU1ORn5+P/Lx8HDp0ENnZ2fBKCVZKWRuZEEAlACSISNd18glsZ503QNc0ZaBLqqysLOzYsQPTpk3H4zMfx+mm0zh27JiqqalRWVlZAcqhw1jkzAzJwPwcEXFmZqZsbGy09+QlJSUyuU+yfOCBB/hPR//E68rKOLl3bwmAhZk1pqsrZwtWk2TFCiQAmZjYU7733nuy9mitLCwslDfddJNct26doyCjQd5zzz1SEAWm0GVgauyEIzPEbnH62NhYuWTJEuksepg7dy4nJibyU089xSdPnpTPPPOMjCBvHy4zJN0Km4jIL8f45Pwn5ZEjR+SSJUtknz595MKFC2VbW5tUSnFLSws/8cQTNqMC8gJWjZDFgFMg4DMidwZYXLcGTk29gX/zm1/bXG5sbOTc3Fzun5bG69ev55qaGr4v9z4/d9olLRWYJQ6VKLFS3hKAzM3NlQcOHJDr1pXJAQMGyAcefEB+fuqUVErJtrY2uWrV6zI5Odkew5miczDWRgABTQDwWTAE2GWmRoZYOgufnHU8mz7cxGn90zg7O5v3799vFEINTPerKQhSrBSUeGeuPz09nTdv/oirKqvk2LFj5eBbB8udO3faYrl9+3Z5++23S19iVpMECpeLtEWg3skACgFPYUDRfjZjxgxuampiK3e4eMkSTkpK4nnz5vHJkyd55cqV3LVrV7fy2KDi4Mzvx3aN5ddee40bGhq4uLiY+/TpK1/55SvSKedTpkxxEB6+wNLJAALOgIBG0z56Iy2IdiQouXv3brx82TL+/vtWVkrx3/72Ny4sLOR+/frx22vWcF1dHU/96U8DKkzItezGmf0tKiri2tpaXrVqFffr149nzJjB586dM2sJL/Az//EMx8XFySusJfQxwFki09mKcCcaBg++hTdv3uxXxzN48GAeNmwY7927l3ft3sWZmZmubZ3fs7Ky+JO9n/DOP/6RhwwZwiNGjORP931q97tx40YeOHCgjaROlMUEFYEGNx1AkVZeEvmFqAsKCvhY7TFHpdh/ckpKChcVFfFnn9XzmjVruFu3bj64m2hISkrikpISrqk5zD+ZPJnTBw7ktWvX2v0cOnSIJ0yYwL7stdZBw3eiaFuSgwHHTTg40+Nu9fuRlsBzl5gYXrhwIZ8/f94qWODHHn+ck5KS+OUVK/jEZyd41uzZdtunfv4U19fX87PPPsu9e/XmBQsW2DVALS0tPH/+fI4yAy6mib2ikpsAU6jIOFOEg84CCbr6QxD297S0NC4r8zknNTU1PPrO0XzLLRm8fft2rqqq4srKKi4vL+dBgwZxbm4u19c32EmVNWvWcHJysmvfnagMdat9NM0g/QkAtgQygK7xuYB7srO5urraZkRZWRmnpqbylH+fwnl5eXzbrbfxxx9/bD/fvmMH3zHqDr/KE0txUudrmDvMjUCWH/AHEPCSKQ+Xr/WJDSEEC7OkVQgh582bx19//bVR/traynPnzuXXXnvNadZ4ypQpYS3GNTjHYNUKvwAA9/6IZ4OcBZISAKf07ctvvrmavV6vXXF24cIFXrJkCcfFx/kQdI1K5MNUi94NANGmJWCQr17YTRTcmEOdqAfSHN7kyJEjee/evbxhwwbZ4ZAEhVZwFNn4ztI8R4IWl802tc54yGRTDNpNRvxoR+NEgFsdYt9wxYeyAqpdA++3m7T+xC85AGCDqRjaIjWDFH4yQQ82aprhTVrmMwKiOnVyLcjVbtK40Um7dYAwFsBe8lkET8CAHXdrnRSBKy2ZDXNUJ5K2Hofi22nSKgCQMzXuAbAVQAqA4Y6UmUTw+Hqws7p8lWeBEckz8sX+2eU96551MFQQ8CsAxabFg1so0/oUADjgiJz8vx58vsb9X4JxHnq8G60UJIhpBervAjAWQIZ53jY6MI5I/pVizraBVWnOLKZbGs4ZtxOO9s7QvRW6C4wVOledzIVrgeHqHjSjXpbM+439fx/jcjxbW9s+AAAAAElFTkSuQmCC">
<script>try{var t=localStorage.getItem('forge.theme');document.documentElement.setAttribute('data-theme',t==='light'||t==='auto'?t:'dark');}catch(_){document.documentElement.setAttribute('data-theme','dark');}</script>
<style>
${dashFonts()}
${dashCss()}
</style></head><body data-stamp="@@STAMP@@">
<div class="bg" aria-hidden="true"></div>
<a class="skip" href="#main">Skip to content</a>
<div class="shell" id="app">
<aside class="side" aria-label="Where the project stands"><div class="sidein" id="side">
  <div class="railtop"><a class="brand" href="#/overview" title="${esc(cfg.project)} — ${esc(cfg.phase)} phase · Forge v${VERSION}"><img src="data:image/png;base64,${LOGO_B64}" alt="FORGE"></a><span class="ver" title="Forge version">v${VERSION}</span><details class="keyd" id="keyd"><summary aria-label="What the colours and marks mean" title="What the colours and marks mean">?</summary><div class="keypop">${railKey}</div></details></div>
  <div><div class="proj">${esc(cfg.project)}</div>${railHead}${railMs}</div>
  ${CP.count ? `<a class="railneed" href="#/overview"><span class="mk"></span><span><b>${CP.count} thing${CP.count > 1 ? 's wait' : ' waits'} on you</b><span>Open Home to answer</span></span></a>` : ''}
  <div class="phases"><span class="phase ph" data-k="Phase">${esc(cfg.phase)}</span>${autopilotCfg(cfg).on ? (apStop ? `<span class="phase apstop" data-k="Autopilot" title="${esc(apStop.reason)}">Stopped</span>` : `<span class="phase ap" data-k="Autopilot" title="${autopilotMode(cfg) === 'runner' ? 'runner mode · ' : ''}${liveW.length} worker${liveW.length === 1 ? '' : 's'} running · forge autopilot status">On</span>`) : '<span class="phase" data-k="Autopilot">Off</span>'}</div>
  ${CP.gate ? `<div class="railsec"><h2>Before ${CP.gateFor ? `<code>${esc(CP.gateFor)}</code>` : 'it'} ships</h2>${CP.gate}</div>` : ''}
  ${railEnv}
  ${total ? `<div class="railsec"><h2>Whole project</h2>${railBar || `<span class="pbar"><i style="width:${pct}%"></i></span>`}<div class="mut">${railAll}</div></div>` : ''}
  <div class="railfoot">
    <label class="livebox"><input type="checkbox" id="forgeLive" checked><i></i><span id="livetxt">Live</span></label>
    <button type="button" class="iconbtn" id="themebtn" aria-label="Switch between dark and light" title="Dark or light (Shift-click: follow the system)"></button>
  </div>
</div><div class="cues" data-for="side"><button type="button" data-cue="up" aria-label="Scroll the status rail up" hidden></button><button type="button" data-cue="down" aria-label="Scroll the status rail down" hidden></button></div></aside>
<div class="stage">
<nav class="tabs" data-g="product" aria-label="Product" hidden>
  <a href="#/specs" data-p="specs">Specs <span class="k">${specCount || ''}</span></a>
  <a href="#/screens" data-p="screens">Screens &amp; mockups <span class="k">${screenCount || ''}</span></a>
  <a href="#/architecture" data-p="architecture">Architecture <span class="k">${archCount ? (archDraft ? `${archCount} · ${archDraft} draft` : archCount) : ''}</span></a>
  <a href="#/journal" data-p="journal">Journal <span class="k">${decisions.length + discoveries.length || ''}</span></a>
</nav>
<nav class="tabs" data-g="setup" aria-label="Setup" hidden>
  <a href="#/configuration" data-p="configuration">Configuration${gpD.length ? ' <span class="k warnk">graphify</span>' : ''}</a>
  <a href="#/commands" data-p="commands">Commands</a>
  <a href="#/system" data-p="system">Health${standardsAll && standardsMet < standardsAll ? ` <span class="k warnk">upgrade ${standardsMet}/${standardsAll}</span>` : ''}</a>
</nav>
<main class="wrap" id="main" tabindex="-1">

<section class="page" data-page="overview" id="overview">
  <h1 class="sr">${esc(cfg.project)} — where things stand</h1>
  <div class="hero">
    ${bannerBlock || `<div class="needsyou"><div><h3>${total ? 'Nothing is moving right now' : 'No work is planned yet'}</h3><p>${total ? 'Say “continue” in your Claude session to pick up the next task.' : 'Open a Claude session in this project and Forge starts with the spec.'}</p></div></div>`}
  </div>
  ${CP.needs}
  ${nowBlock}
  <div class="ovgrid">${CP.recent}${CP.steer}</div>
</section>

<section class="page" data-page="plan" id="plan" hidden>
  <div class="phead"><h2>Plan</h2><span class="mut">${CP.flowHead ? `${CP.flowHead} · ` : ''}releases → milestones → tasks, in the order they are built</span></div>
  <div class="workbar">
  <input class="filter" id="wgfilter" type="search" placeholder="Filter tasks… (id, title, component, status)" aria-label="Filter tasks">
  <div class="seg" id="wgseg" role="group" aria-label="Quick filters"><button class="on" data-f="all">All<span class="n"></span></button><button data-f="needs">Needs me<span class="n"></span></button><button data-f="active">Active<span class="n"></span></button><button data-f="done">Done<span class="n"></span></button></div>
  <span class="compfilter" id="wgcomp" hidden>Showing work for <b></b> <button type="button" aria-label="Clear">✕</button></span>
  ${ENVR ? `<span class="wbreak"></span><span class="mut" id="wgenvl">Live on</span><div class="seg" id="wgenv" role="group" aria-labelledby="wgenvl">${ENVR.envs.map((e, i) => `<button type="button" data-e="${i}" aria-pressed="false" title="Only the milestones on ${esc(e.label)} (${esc(e.branch)})">${esc(e.label)}<span class="n"></span></button>`).join('')}</div>` : ''}
  <button type="button" class="ghost" id="wgfold" aria-pressed="false">Milestones only</button>
  </div>
  <div class="mhead" aria-hidden="true"><span>Milestone</span><span>Status</span>${ENVR ? `<span style="width:${ENVR.envs.length * 28 - 4}px">Live on</span>` : '<span></span>'}<span>Added</span><span>PR</span><span>Progress</span></div>
  <p class="noresult" id="wgnone" hidden></p>
  <div id="work">${milestoneBlocks || '<p class="mut">No work items yet.</p>'}</div>
</section>

<section class="page" data-page="insights" id="insights" hidden>
  <div class="phead"><h2>Insights</h2><span class="mut">measured from Forge's own records — never estimated</span></div>
  ${msCard || actTile ? `<div class="duo">${msCard}${actTile}</div>` : ''}
  <h3 class="h3s" id="in-quality">Quality <span class="mut">— how well briefs land</span></h3>
  ${outcomesBlock || '<p class="mut">First-pass rate and rework appear once the first tasks close.</p>'}
  <h3 class="h3s" id="in-forecast">Pace and forecast</h3>
  ${paceBlock || '<p class="mut">Pace and the forecast appear once a few tasks close.</p>'}
  ${CP.scope ? `<h3 class="h3s" id="in-scope">Scope <span class="mut">— planned against added while building · ${CP.scopeHead}</span></h3>${CP.scope}` : ''}
  <h3 class="h3s" id="in-time">Time and tokens</h3>
  <div class="telgrid one">${timePanelOut}</div>
  <div class="insec" id="in-tokens">${usagePanelOut}</div>
</section>

<section class="page" data-page="specs" id="specs" hidden>
  <div class="phead"><h2>Specs</h2><span class="mut">what the application must do — the intent the plan is cut from</span></div>
  ${specRows ? `<div class="tblwrap"><table><thead><tr><th>File <span class="mut">(${esc(cfg.specDir)}/)</span></th><th>Status</th><th>Size</th><th>Modified</th></tr></thead><tbody>${specRows}</tbody></table></div>` : `<div class="empty"><h3>No spec files yet</h3><p>${cfg.specDir ? `${esc(cfg.specDir)}/ was not found. ` : ''}The spec is written with you in the first Claude session; its files appear here to read in place.</p></div>`}
</section>

<section class="page" data-page="screens" id="screens" hidden>
  <div class="phead"><h2>Screens &amp; mockups</h2><span class="mut">the screens of each app and their approved mocks</span></div>
  ${screensBlock}
</section>

<section class="page" data-page="architecture" id="architecture" hidden>
  <div class="phead"><h2>Architecture</h2><span class="mut">what the system is made of, where each part runs, who talks to whom</span>
    ${archCount ? `<div class="seg" id="archseg" style="margin-left:auto"><button class="on" data-v="diagram">Diagram</button><button data-v="list">List</button></div>` : ''}</div>
  ${archBlock}
</section>

<section class="page" data-page="journal" id="journal" hidden>
  <div class="phead"><h2>Journal</h2><span class="mut">decisions bind the product · discoveries change the plan — latest first</span></div>
  <div class="jgrid">
  <div class="jcol"><h3>Decisions</h3>${logBlock(decisions, 'None recorded yet.')}</div>
  <div class="jcol"><h3>Discoveries</h3>${logBlock(discoveries, 'None recorded yet.', true)}</div>
  </div>
</section>

<section class="page" data-page="configuration" id="configuration" hidden>
  <div class="phead"><h2>Configuration</h2><span class="mut">how Forge and the development setup are configured for this project — not the application</span></div>
  ${configPage}
</section>

<section class="page" data-page="commands" id="commands" hidden>
  <div class="phead"><h2>Commands</h2><span class="mut">Forge's commands and what each is for</span></div>
  ${commandsPage}
</section>

<section class="page" data-page="system" id="system" hidden>
  <div class="phead"><h2>Health</h2><span class="mut">what needs attention comes first</span></div>
  ${standardsBlock ? `<h3 class="h3s">Plan standards <span class="mut">— ${standardsMet}/${standardsAll} met for Forge v${VERSION}${standardsMet < standardsAll ? ' · <code>forge upgrade</code> shows how to close the rest' : ''}</span></h3><div class="syscard">${standardsBlock}</div>` : ''}
  <div class="jgrid" style="margin-top:18px">
  <div><h3 class="h3s">Preflight ${pf ? `<span class="mut">${esc(pf.ts.slice(0, 16).replace('T', ' '))} · <span data-since="${esc(pf.ts)}" data-post=" ago"></span> — rerun with <code>forge preflight</code></span>` : ''}</h3>
  <div class="syscard">${pfBlock}</div></div>
  <div><h3 class="h3s">Baseline ${base ? `<span class="mut">${esc(base.ts.slice(0, 16).replace('T', ' '))} · a recorded moment, not a live check</span>` : ''}</h3>
  <div class="syscard">${baseBlock}</div></div>
  </div>
  ${changeRows ? `<h3 class="h3s" style="margin-top:18px">Plan change scripts <span class="mut">(forge/changes/ — re-cuts and Forge upgrades, newest first)</span></h3>
  <div class="tblwrap"><table><thead><tr><th>File</th><th>Size</th><th>Modified</th></tr></thead><tbody>${changeRows}</tbody></table></div>` : ''}
</section>

</main>
<footer class="foot"><b>Generated projection.</b> State wins — never edit this file. · ${esc(cfg.phase)} phase · Forge v${VERSION} · regenerated <span data-since="${new Date().toISOString()}" data-post=" ago">just now</span> · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC</footer>
<div class="dockwrap"><div class="cues" data-for="page"><button type="button" data-cue="up" aria-label="Scroll the page up" hidden></button><button type="button" data-cue="down" aria-label="Scroll the page down" hidden></button></div>
<nav id="snav" aria-label="Pages">
  <a href="#/overview" data-p="overview" data-g="home">Home${CP.count ? ` <span class="k warnk" title="${CP.count} thing(s) need you">${CP.count}</span>` : ''}</a>
  <a href="#/plan" data-p="plan" data-g="plan">Plan <span class="k">${closedAll()}/${total}</span></a>
  <a href="#/insights" data-p="insights" data-g="insights">Insights</a>
  <a href="#/specs" data-g="product">Product</a>
  <a href="#/configuration" data-g="setup">Setup${gpD.length || (standardsAll && standardsMet < standardsAll) ? ' <span class="k warnk" title="something in Setup wants a look">!</span>' : ''}</a>
  <button type="button" class="searchbtn" id="searchbtn" aria-haspopup="dialog"><span>Search</span><kbd>⌘K</kbd></button>
</nav>
</div>
</div>
<script type="application/json" id="docdata">${JSON.stringify(docs).replace(/</g, '\\u003c')}</script>
</div>
<div class="docscrim" id="taskscrim"></div>
<aside class="docpanel" id="taskpanel" role="complementary" aria-labelledby="tasktitle" aria-hidden="true">
  <div class="dochead">
    <div><h3 id="tasktitle">Task</h3><div class="p" id="taskmeta"></div></div>
    <div class="docacts">
      <button type="button" class="docbtn" id="taskprev" aria-label="Previous task" title="Previous task (K)">↑</button>
      <button type="button" class="docbtn" id="tasknext" aria-label="Next task" title="Next task (J)">↓</button>
      <button type="button" class="docbtn x" id="taskclose" aria-label="Close">✕</button>
    </div>
  </div>
  <div class="docbody task" id="taskbody" tabindex="-1"></div>
  <div class="cues" data-for="taskbody"><button type="button" data-cue="up" aria-label="Scroll the task up" hidden></button><button type="button" data-cue="down" aria-label="Scroll the task down" hidden></button></div>
</aside>
<div class="docscrim" id="docscrim"></div>
<aside class="docpanel" id="docpanel" role="dialog" aria-modal="true" aria-labelledby="doctitle" aria-hidden="true">
  <div class="dochead">
    <div><h3 id="doctitle">Document</h3><div class="p" id="docpath"></div></div>
    <div class="docacts">
      <a class="docbtn" id="docopenfile" href="#" target="_blank" rel="noopener">Open file</a>
      <a class="docbtn" id="docdownload" href="#" download>Download</a>
      <a class="docbtn" id="docfolder" href="#" target="_blank" rel="noopener">Open folder</a>
      <button type="button" class="docbtn x" id="docclose" aria-label="Close">✕</button>
    </div>
  </div>
  <div class="docbody" id="docbody" tabindex="-1"></div>
  <div class="cues" data-for="docbody"><button type="button" data-cue="up" aria-label="Scroll the document up" hidden></button><button type="button" data-cue="down" aria-label="Scroll the document down" hidden></button></div>
</aside>
<div class="pal" id="pal" role="dialog" aria-modal="true" aria-label="Search" hidden>
  <div class="palbox">
    <input id="palq" type="search" autocomplete="off" spellcheck="false" placeholder="Search tasks, milestones, pages, commands, settings…" aria-label="Search" aria-controls="pallist">
    <ul id="pallist" role="listbox" aria-label="Results"></ul>
    <div class="palfoot"><span>↑ ↓ to move</span><span>Enter to open, or copy a command</span><span>Esc to close</span></div>
  </div>
</div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script>(${dashClient.toString()})();</script>
</body></html>`;

  // v0.33: the stamp names this content. An open dashboard loads this file again in a hidden frame and asks
  // "anything other than <stamp>?" — the copy answers with its content only when the stamps differ.
  const stamp = crypto.createHash('sha1').update(html).digest('hex').slice(0, 16);
  fs.mkdirSync(FORGE, { recursive: true });
  fs.writeFileSync(DASHBOARD_FILE, html.replace('@@STAMP@@', stamp));
}

// ---------------------------------------------------------------------------
// argv helpers
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
function flag(name) { return argv.includes('--' + name); }
function opt(name) {
  const i = argv.indexOf('--' + name);
  if (i < 0 || argv[i + 1] === undefined) return null;
  // 2.3: never swallow the next flag as a value
  if (String(argv[i + 1]).startsWith('--')) return null;
  return argv[i + 1];
}
function optAll(name) {
  const vals = [];
  argv.forEach((a, i) => {
    if (a === '--' + name && argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith('--')) vals.push(argv[i + 1]);
  });
  return vals;
}

// 3.1/F7: bind evidence to the actual tree state (HEAD + working-tree status hash)
// ============================================================================
// v0.30: tests run when they can find something, not again on the same code
// ============================================================================
// The code a result was proven on, by CONTENT. treeState() hashes HEAD and the `git status` lines: two different
// edits of one file give the same status line, so an edit made after a passing verify went unseen by `task done`.
// contentTree() is git's tree hash of the working tree as it is (tracked and untracked; ignored files out), with
// Forge's own bookkeeping and test-run output left out — a commit, a state write or a report never change it, a
// change to the code always does. Root .env* files (ignored, but read by tests) are hashed in. `skip` leaves out
// files other in-progress tasks are changing (their committed version counts), for a task's own view.
const CTREE_SKIP = ['forge', 'test-results', 'playwright-report', 'blob-report', 'coverage', '.nyc_output'];
function contentTree(opts = {}) {
  try {
    const ip = spawnSync('git', ['rev-parse', '--git-path', 'index'], { cwd: PROJECT, encoding: 'utf8' });
    if (ip.status !== 0) return null;
    const src = path.resolve(PROJECT, String(ip.stdout).trim());
    const tmp = path.join(os.tmpdir(), `forge-ctree-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    // the copy keeps the index's own mtime: git re-reads a file whose mtime is not older than the index ("racy
    // git"); a fresh mtime on the copy would let a same-size edit within the same second pass as unchanged
    if (fs.existsSync(src)) { fs.copyFileSync(src, tmp); const st = fs.statSync(src); fs.utimesSync(tmp, st.atime, st.mtime); }
    const env = Object.assign({}, process.env, { GIT_INDEX_FILE: tmp });
    const g = args => spawnSync('git', args, { cwd: PROJECT, encoding: 'utf8', env, timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
    try {
      g(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...CTREE_SKIP]);
      const ex = [...CTREE_SKIP, ...(opts.skip || [])].map(p => `:(exclude,literal)${p}`);
      if (g(['add', '-A', '--', '.', ...ex]).status !== 0) return null;
      if (fs.existsSync(path.join(PROJECT, 'forge', 'audits'))) g(['add', '-A', '--', 'forge/audits']); // an audit task's output is its work
      const wt = g(['write-tree']);
      if (wt.status !== 0) return null;
      let envs = '';
      try { for (const f of fs.readdirSync(PROJECT).filter(f => /^\.env/.test(f)).sort()) { const p = path.join(PROJECT, f); if (fs.statSync(p).isFile()) envs += f + ':' + fileSha(p) + ';'; } } catch (_) { }
      return String(wt.stdout).trim() + (envs ? '+' + sha(envs).slice(0, 12) : '');
    } finally { try { fs.unlinkSync(tmp); } catch (_) { } }
  } catch (_) { return null; }
}
// files changed in the working tree that belong to OTHER in-progress tasks (their scope, not this one's)
function othersChanged(w, item) {
  const others = ((w || {}).order || []).filter(id => id !== item.id && (w.items[id] || {}).status === 'IN_PROGRESS').map(id => w.items[id]);
  if (!others.length) return [];
  return changedPaths().map(c => c.path).filter(rel => !isForgePath(rel) && !pathMatchesAny(rel, (item.scope || {}).allowed) && others.some(o => pathMatchesAny(rel, (o.scope || {}).allowed)));
}

// A check that passed on exactly this code, recently, is not run again. Field (cisc): the milestone gate re-ran
// the whole suite minutes after the last task's full verify on the same code; a verify repeated with no edit in
// between re-ran every lane. Only a run that left the code as it found it counts (a --fix or a snapshot update
// changes what was tested). options.reuseResults off, or --fresh, runs everything.
function reuseOn(cfg) { const v = (((cfg || {}).options) || {}).reuseResults; return !(v === false || v === 'false' || v === 'off') && !flag('fresh'); }
function reuseHours(cfg) { const n = parseFloat((((cfg || {}).options) || {}).reuseHours); return n > 0 ? n : 12; }
function priorPasses(w, ctree, cfg) {
  const map = new Map();
  if (!ctree || !reuseOn(cfg) || !w) return map;
  const since = Date.now() - reuseHours(cfg) * 3600000;
  const take = (rec, where) => {
    if (!rec || rec.ctree !== ctree || rec.ctreeBefore !== ctree) return;
    for (const r of rec.results || []) {
      if (r.exit !== 0 || r.covered || r.retry || r.flaky || !r.cmd || /^baseline:/.test(r.kind) || r.kind === 'gate:ci') continue;
      const at = r.reused ? r.reused.ts : rec.ts;
      if (!(Date.parse(at) >= since)) continue;
      const cur = map.get(r.cmd);
      if (!cur || at > cur.ts) map.set(r.cmd, { ts: at, where: r.reused ? r.reused.where : where });
    }
  };
  for (const id of w.order || []) for (const v of ((w.items[id] || {}).verifications || [])) take(v, id);
  for (const [m, gt] of Object.entries(w.gates || {})) if (gt && gt.verify) take(gt.verify, `milestone ${m} gate`);
  return map;
}
function runOrReuse(prior, cmd, opts) {
  const p = prior && prior.get(cmd);
  if (p) return { cmd, exit: 0, tail: '', ms: 0, reused: p, note: `same code passed ${String(p.ts).slice(11, 16)} (${p.where}) — not run again` };
  return run(cmd, opts);
}

// Affected tests. Off a full verify, a fast lane runs the tests the change affects, when the runner can say which
// they are (Vitest `related`, Jest `--findRelatedTests`). Only with gate lanes and options.fullVerifyEvery: the
// whole lane still runs at every full verify (every Nth task, high-risk tasks, --full) and at the milestone gate,
// which approval requires — no test is skipped before approval; a break outside the change is found at the next
// whole run instead of at once. The whole lane runs when the change touches what an import graph does not see.
const AFFECTED_MAX = 100;
const CODE_EXT_RE = /\.(c|m)?[jt]sx?$|\.(vue|svelte|astro)$/i;
const AFFECTED_INFRA_RE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|tsconfig[^/]*\.json|jsconfig[^/]*\.json|[^/]*\.config\.[cm]?[jt]s|vitest\.[^/]*|jest\.[^/]*|\.env[^/]*|[^/]*setup[^/]*\.[cm]?[jt]sx?|__mocks__\/.*|test-utils?\/.*|fixtures?\/.*|mocks?\/.*)$/i;
function affectedApplies(cfg) {
  const o = (cfg || {}).options || {};
  if (!Object.keys(gateCmds(cfg)).length) return false; // v0.31: the milestone's full run (approve or ship needs it) runs the whole lane
  const v = o.affectedTests;
  return v === true || v === 'true' || v === 'on' || Object.keys((cfg || {}).affected || {}).length > 0;
}
function affectedTemplate(cfg, lane, cmd) {
  const set = ((cfg || {}).affected || {})[lane];
  if (set === 'off' || set === false || set === 'false') return null;
  if (set) return String(set).includes('{files}') ? String(set) : null;
  const v = (((cfg || {}).options) || {}).affectedTests;
  if (!(v === true || v === 'true' || v === 'on')) return null;
  let text = String(cmd || '').trim();
  const m = text.match(/^npm\s+(?:run\s+)?([\w:.-]+)$/);
  if (m) { const pkg = readJson(path.join(PROJECT, 'package.json'), null); text = String((pkg && pkg.scripts && pkg.scripts[m[1]]) || '').trim(); }
  if (/^(npx\s+)?vitest(\s+run)?$/.test(text)) return 'npx vitest related --run --passWithNoTests {files}';
  if (/^(npx\s+)?jest$/.test(text)) return 'npx jest --passWithNoTests --findRelatedTests {files}';
  return null;
}
function affectedFiles() {
  const files = [], whole = [];
  for (const c of changedPaths()) {
    const p = c.path;
    if (isForgePath(p) || /\.(md|mdx|txt)$/i.test(p)) continue;
    if (AFFECTED_INFRA_RE.test(p) || !CODE_EXT_RE.test(p)) { whole.push(p); continue; }
    if (!fs.existsSync(path.join(PROJECT, p))) { whole.push(`${p} (deleted)`); continue; }
    files.push(p);
  }
  return { files, whole };
}
function shq1(s) { return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`; }

// When a task commit is pushed. A push to the milestone branch starts every workflow that listens to it — one CI
// run per task (cisc burned its Actions minutes this way). auto: per task only when no workflow runs on pushes to
// the milestone branch, or options.fullTier is ci (it reads those runs); otherwise the commits stay local and
// `forge milestone ship` pushes them once. task / milestone force either.
function pushPolicy(cfg) { const v = String((((cfg || {}).options) || {}).push || 'auto'); return ['task', 'milestone'].includes(v) ? v : 'auto'; }
function pushPerTask(cfg, branch) {
  const p = pushPolicy(cfg);
  if (p !== 'auto') return { push: p === 'task', why: `options.push ${p}` };
  if (String((((cfg || {}).options) || {}).fullTier || 'local') === 'ci') return { push: true, why: 'options.fullTier ci reads CI on each push' };
  const wf = ciWorkflowsOn(PROJECT, 'push', branch);
  return wf.length ? { push: false, why: `${wf.join(', ')} run${wf.length === 1 ? 's' : ''} on every push to ${branch}` } : { push: true, why: `no workflow runs on pushes to ${branch}` };
}
// GitHub Actions filter patterns: * (no /), ** (anything), ! negates (order matters)
function ghGlob(pat, s) {
  let re = '';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '*') { if (pat[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*'; }
    else if ('.+^${}()|\\?'.includes(c)) re += '\\' + c;
    else re += c;
  }
  return new RegExp('^' + re + '$').test(s);
}
// The trigger of one event in a workflow's `on:` — null (does not run on it) | { all } | { branches, ignore }.
// A reading of the common YAML shapes; anything it cannot read counts as "runs" (the safe side for minutes).
function workflowOn(text, ev) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const i = lines.findIndex(l => /^(on|"on"|'on'|true)\s*:/.test(l));
  if (i < 0) return null;
  const evRe = new RegExp(`^['"]?${ev}['"]?$`);
  const head = lines[i].replace(/^(on|"on"|'on'|true)\s*:/, '').replace(/\s#.*$/, '').trim();
  if (head) return head.replace(/[[\]]/g, '').split(',').map(x => x.trim()).some(x => evRe.test(x)) ? { all: true } : null;
  const ind = l => l.match(/^\s*/)[0].length;
  const block = [];
  for (let j = i + 1; j < lines.length; j++) { const l = lines[j]; if (/^\S/.test(l) && !/^#/.test(l)) break; if (l.trim() && !/^\s*#/.test(l)) block.push(l); }
  if (!block.length) return null;
  const lvl = ind(block[0]);
  if (/^\s*-\s/.test(block[0])) return block.some(l => new RegExp(`^\\s*-\\s*['"]?${ev}['"]?\\s*$`).test(l)) ? { all: true } : null;
  const k = block.findIndex(l => ind(l) === lvl && new RegExp(`^\\s*['"]?${ev}['"]?\\s*:`).test(l));
  if (k < 0) return null;
  const sub = [];
  for (let j = k + 1; j < block.length && ind(block[j]) > lvl; j++) sub.push(block[j]);
  if (!sub.length) return { all: true };
  const lvl2 = ind(sub[0]);
  const list = key => {
    const n = sub.findIndex(l => ind(l) === lvl2 && new RegExp(`^\\s*${key}\\s*:`).test(l));
    if (n < 0) return null;
    const inl = sub[n].replace(new RegExp(`^\\s*${key}\\s*:`), '').replace(/\s#.*$/, '').trim();
    const unq = x => x.trim().replace(/^['"]|['"]$/g, '');
    if (inl) return inl.replace(/^\[|\]$/g, '').split(',').map(unq).filter(Boolean);
    const res = [];
    for (let j = n + 1; j < sub.length && ind(sub[j]) > lvl2; j++) { const mm = sub[j].match(/^\s*-\s*(.+?)\s*$/); if (mm) res.push(unq(mm[1].replace(/\s#.*$/, ''))); }
    return res;
  };
  const branches = list('branches'), ignore = list('branches-ignore'), tags = list('tags');
  if (ev === 'push' && !branches && !ignore && tags) return null; // tags only: a branch push does not start it
  return { all: !branches && !ignore, branches, ignore };
}
function onMatches(spec, branch) {
  if (!spec) return false;
  if (spec.all || !branch) return true;
  if (spec.branches) { let hit = false; for (const p of spec.branches) { if (p.startsWith('!')) { if (ghGlob(p.slice(1), branch)) hit = false; } else if (ghGlob(p, branch)) hit = true; } return hit; }
  if (spec.ignore) return !spec.ignore.some(p => ghGlob(p, branch));
  return true;
}
function ciWorkflowsOn(root, ev, branch) {
  const dir = path.join(root, '.github', 'workflows');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /\.ya?ml$/.test(f)).sort(); } catch (_) { return []; }
  return files.filter(f => { try { return onMatches(workflowOn(fs.readFileSync(path.join(dir, f), 'utf8'), ev), branch); } catch (_) { return true; } }).map(f => `.github/workflows/${f}`);
}
function ciRunsReport(root, cfg, w) {
  const gc = gitCfg(cfg);
  const m = (w && activeMilestone(w)) || '<id>';
  const branch = milestoneBranch(cfg, m);
  const pp = pushPerTask(cfg, branch);
  const onMilestonePush = ciWorkflowsOn(root, 'push', branch);
  const onPullRequest = gc.base ? ciWorkflowsOn(root, 'pull_request', gc.base) : ciWorkflowsOn(root, 'pull_request', null);
  const onBasePush = gc.base ? ciWorkflowsOn(root, 'push', gc.base) : [];
  return { branch, base: gc.base || null, push: pushPolicy(cfg), perTask: pp.push, why: pp.why,
    onMilestonePush, onPullRequest, onBasePush,
    twiceAtShip: onMilestonePush.filter(f => onPullRequest.includes(f)),
    againAfterMerge: onBasePush.filter(f => onPullRequest.includes(f)) };
}

// The e2e harness costs that repeat per spec (cisc, 20 Oct: ~460 UI sign-ins in one full run; the dev server
// ~3× slower per spec than the built app). Forge cannot change a project's tests; preflight says what it sees.
function e2eHarnessNotes(root) {
  const f = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.mts', 'playwright.config.cjs'].map(x => path.join(root, x)).find(x => fs.existsSync(x));
  if (!f) return [];
  let t = ''; try { t = fs.readFileSync(f, 'utf8'); } catch (_) { return []; }
  const notes = [], name = path.basename(f);
  const ws = t.match(/webServer[\s\S]{0,600}?command\s*:\s*(['"`])([^'"`]+)\1/);
  if (ws) {
    const c = ws[2];
    const dev = /(^|[\s:])dev(\s|$)/.test(c) || (/\bvite\b/.test(c) && !/\b(preview|build)\b/.test(c));
    if (dev && !/\b(build|start|preview)\b/.test(c)) notes.push(`${name}: e2e runs against the dev server (${c}) — build once and serve the built app (measured on one project: ~3× faster per spec)`);
  }
  if (!/storageState/.test(t)) notes.push(`${name}: no saved sign-in (storageState) — if specs sign in through the UI, sign in once per role in a setup project and reuse the session (measured on one project: ~460 UI sign-ins in one full run)`);
  return notes;
}

// ============================================================================
// v0.31: the testing budget. Every test passes once on the milestone's final code; before that a task closes on
// its own checks (the quick lanes, its criteria, the unit tests its change affects). The full run happens in the
// background while the owner reviews, and ship — not approve — needs it green. A red full run re-runs only what
// failed. A check that fails and then passes on one re-run is recorded as flaky. The quick lanes run at once.
// ============================================================================
// v0.31: what forge clock counts as waiting on tests (a background launch is not waiting)
const CLOCK_TEST_RE = /^bash: (forge (task|milestone) verify|playwright|unit\/db tests|lint\/typecheck\/build|sleep\/poll on a background run)$/;
function optOn(cfg, k) { const v = (((cfg || {}).options) || {})[k]; return v === true || v === 'true' || v === 'on'; }
function gateAt(cfg) { return String((((cfg || {}).options) || {}).gateAt || 'approve') === 'ship' ? 'ship' : 'approve'; }
function gateAutoOn(cfg) { const v = (((cfg || {}).options) || {}).gateAuto; return gateAt(cfg) === 'ship' && !(v === false || v === 'false' || v === 'off'); }
function gateLogRel(m) { return path.relative(PROJECT, path.join(STATE, `gate-${m}.log`)).split(path.sep).join('/'); }
// the milestone's full run, if one is running now (a foreground run holds the verify lock; a background one also
// leaves its pid in forge/state/gate-<m>.json before it gets the lock)
function gateRunning(m) {
  let h = null; try { h = JSON.parse(fs.readFileSync(VERIFY_LOCK, 'utf8')); } catch (_) { }
  if (h && !h.released && h.item === `milestone:${m}` && h.pid && pidAlive(h.pid)) return { pid: h.pid, since: h.ts || null, log: gateLogRel(m) };
  let g = null; try { g = JSON.parse(fs.readFileSync(path.join(STATE, `gate-${m}.json`), 'utf8')); } catch (_) { }
  if (g && g.pid && !g.ended && pidAlive(g.pid)) return { pid: g.pid, since: g.ts || null, log: g.log || gateLogRel(m) };
  return null;
}
// the milestone's last full run passed on the code as it is now
function gateCurrent(w, m) {
  const gv = (((w || {}).gates || {})[m] || {}).verify;
  return !!(gv && gv.passed && (gv.ctree ? gv.ctree === contentTree() : (gv.tree && treeState() && gv.tree === treeState())));
}
// v0.31: which files differ between two recorded trees — said in a refusal, so nobody has to guess
function treeDiffLine(a, b) {
  const [ta, ea] = String(a || '').split('+'), [tb, eb] = String(b || '').split('+');
  const names = ta && tb ? git(['diff-tree', '-r', '--name-only', ta, tb]).out.split('\n').filter(Boolean) : [];
  return (names.length ? `Changed since: ${names.slice(0, 10).join(', ')}${names.length > 10 ? ` … (+${names.length - 10})` : ''}\n` : '') + (ea !== eb ? 'Changed since: a root .env file\n' : '');
}
function startGateRun(m, why) {
  fs.mkdirSync(STATE, { recursive: true });
  const log = path.join(STATE, `gate-${m}.log`);
  const fd = fs.openSync(log, 'w');
  const child = require('child_process').spawn(process.execPath, [__filename, 'milestone', 'verify', m], { cwd: PROJECT, detached: true, stdio: ['ignore', fd, fd],
    env: Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: PROJECT, FORGE_GATE_BG: '1' }) });
  child.unref(); try { fs.closeSync(fd); } catch (_) { }
  try { fs.writeFileSync(path.join(STATE, `gate-${m}.json`), JSON.stringify({ pid: child.pid, ts: ts(), why, log: gateLogRel(m) }) + '\n'); } catch (_) { }
  return { pid: child.pid, log: gateLogRel(m) };
}
// start the full run in the background when the milestone is finished and has none on its current code
function maybeStartGate(w, m, cfg, why) {
  if (!m || !gateAutoOn(cfg) || !Object.keys(gateCmds(cfg)).length || process.env.FORGE_GATE_AUTO === '0') return null;
  if (!milestoneComplete(w, m)) return null;
  if ((w.order || []).some(id => w.items[id].milestone === m && w.items[id].status === 'IN_PROGRESS')) return null;
  if (gateRunning(m) || gateCurrent(w, m)) return null;
  try { return startGateRun(m, why); } catch (_) { return null; }
}

// The quick lanes at once. Each result has run()'s shape; a lane the same code already passed is not run.
// The lanes run in a helper process (`forge __parallel`) so this stays a synchronous CLI.
function runMany(cmds, cfg, prior) {
  const res = cmds.map(c => (prior && prior.get(c)) ? runOrReuse(prior, c) : null);
  const todo = cmds.map((c, i) => res[i] ? null : i).filter(i => i !== null);
  if (todo.length > 1 && optOn(cfg, 'parallelChecks')) {
    const r = spawnSync(process.execPath, [__filename, '__parallel'], { cwd: PROJECT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      input: JSON.stringify(todo.map(i => ({ cmd: cmds[i], timeout: 600000 }))), env: Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: PROJECT }) });
    let arr = null; try { arr = JSON.parse(String(r.stdout || '').trim().split('\n').pop()); } catch (_) { }
    if (Array.isArray(arr) && arr.length === todo.length) { todo.forEach((i, j) => { res[i] = Object.assign(arr[j], { parallel: true }); }); return res; }
  }
  for (const i of todo) res[i] = run(cmds[i]);
  return res;
}
// One more try for a check that failed (not timed out): a pass is recorded as flaky, a second failure stands.
function rerunOnce(cfg, r, again) {
  if (!r || r.exit === 0 || r.reused || r.timedOut || r.exit === -1 || !optOn(cfg, 'flakyRerun')) return r;
  const r2 = again(r);
  if (!r2) return r;
  if (r2.exit === 0) return Object.assign({}, r2, { cmd: r.cmd, ms: (r.ms || 0) + (r2.ms || 0),
    flaky: { firstExit: r.exit, specs: r.failedSpecs || undefined, rerun: r2.cmd !== r.cmd ? r2.cmd : undefined, firstTail: String(r.tail || '').split('\n').slice(-12).join('\n') },
    note: (r2.note ? r2.note + ' · ' : '') + `failed, then passed on one re-run${r.failedSpecs ? ` (${r.failedSpecs.length} spec file(s))` : ''} — recorded as flaky (options.flakyRerun); fix it if it fails again in the milestone's full run` });
  return Object.assign({}, r, { ms: (r.ms || 0) + (r2.ms || 0), tail: r2.tail, failedSpecs: r2.failedSpecs || r.failedSpecs, note: (r.note ? r.note + ' · ' : '') + 'failed again on one re-run' });
}

function treeState() {
  const head = run('git rev-parse HEAD', { timeout: 10000 });
  const st = run('git status --porcelain', { timeout: 20000 });
  if (st.exit !== 0) return null; // not a git repo — preflight makes this mandatory anyway
  // v0.21: Forge's own lock files come and go around a verify — they are not the work
  const porcelain = st.tail.split('\n').filter(l => !/forge\/state\/(verify|work)\.lock$/.test(l)).join('\n');
  return ((head.exit === 0 ? head.tail : 'NOHEAD') + '|' +
          crypto.createHash('sha1').update(porcelain).digest('hex')).slice(0, 80);
}

// F4/3.4: baseline comparison as data — used by `task verify` and `baseline check`
// v0.23: `ran` is what this verify already executed on this tree. A baseline row whose command was just
// run is compared against THAT result instead of running it again. Field evidence (cisc, 12 Oct): every
// verify ran each lane twice — on a full verify the whole e2e + db suite — 76 of 470 minutes in one day,
// and the second run's time was missing from durationMs. `full` is true (all gate lanes), false (none),
// or an array of gate lane names (a retry after a failed full runs only the lanes that failed).
function baselineCompare(cfg, full, ran) {
  const base = readJson(BASELINE_FILE, null);
  if (!base) return [];
  const results = [];
  const prior = Array.isArray(ran) ? ran : [];
  for (const b of base.results) {
    // v0.22.1: a baseline row that belongs to a gate lane is compared only on a full verify
    const inGate = !!gateCmds(cfg)[b.kind] && !(cfg.verify || {})[b.kind];
    if (inGate && !(Array.isArray(full) ? full.includes(b.kind) : full)) continue;
    // v0.30: this verify ran only the lane's affected tests — compared on the next whole run (full verify, gate)
    if (prior.some(r => r.affected && r.kind === `project:${b.kind}`)) continue;
    const currentCmd = (cfg.verify || {})[b.kind] || gateCmds(cfg)[b.kind];
    if (currentCmd && currentCmd !== b.cmd) {
      // 3.4: command changed since capture — comparison would be meaningless
      results.push({ kind: `baseline:${b.kind}`, cmd: currentCmd, exit: 1,
        tail: `verify.${b.kind} changed since the baseline was captured ('${b.cmd}' → '${currentCmd}').`,
        note: `recapture required: forge baseline capture` });
      continue;
    }
    const cmdNow = currentCmd || b.cmd;
    const reused = prior.find(r => r.cmd === cmdNow && !r.covered && !r.retry && Number.isFinite(r.exit));
    const now = reused ? { exit: reused.exit, tail: reused.tail } : run(cmdNow, inGate ? { specs: lanePlaywright(cfg, cmdNow, true), timeout: gateTimeoutMs(cfg), timeoutKey: 'options.gateTimeoutSec' } : {});
    const was = b.exit === 0;
    const is = now.exit === 0;
    if (was && !is) results.push({ kind: `baseline:${b.kind}`, cmd: b.cmd, exit: 1, tail: now.tail, note: 'REGRESSION — was GREEN at baseline' });
    else results.push({ kind: `baseline:${b.kind}`, cmd: b.cmd, exit: 0, tail: '', note: (was ? 'GREEN → GREEN' : (is ? 'pre-existing RED now GREEN' : 'pre-existing RED (not made worse)')) + (reused ? ' · same run' : '') });
  }
  return results;
}

// ---------------------------------------------------------------------------
// work item model
// ---------------------------------------------------------------------------

const STATUSES = ['TODO', 'IN_PROGRESS', 'BLOCKED', 'DONE', 'CANCELLED'];

function getItem(w, id) {
  const item = w.items[id];
  if (!item) die(`No work item '${id}'. Use: forge task list`);
  return item;
}

function failedAttempts(item) {
  // v0.15: provider failures (rate limit, outage, timeout) are the platform's
  // fault, not the approach's — they never count toward the escalation ladder.
  return item.attempts.filter(a => a.outcome === 'failed' && a.kind !== 'provider').length;
}

// v0.15: item-shape guard — field evidence: a 17-glob mega-item stalls
// workers, and a decision smuggled into criteria stalls the whole loop.
// Warnings, not refusals: brownfield graphs legitimately vary in shape.
// v0.23: plan-time size. Field evidence (cisc, 12 Oct): the CTO builds one surface (one page and its mock set) per
// task, but milestones were cut one task per GROUP of pages with 3 criteria each — one criterion pointing at every
// mock. The criteria-count guard never fired, and 14 tasks were split mid-milestone by the CTO (cart: 21).
// A surface is a mock group: the first two dash-separated parts of a mock file name under spec/mocks
// (r-drawer-pending-1440.png and r-drawer-states.png are one surface, r-drawer; r-checkout-1440.png another).
const MOCK_RE = /(?:^|[\s`'"(,])((?:\.\/)?(?:[\w.-]+\/)*mocks\/(?:\{[^}\s]*\}|[^\s`'",)])+?\.(?:png|jpe?g|webp|svg|gif))/gi;
// v0.23.1: viewport widths and variant words — not any number (p-404 is a surface, p-404-1440 a 1440 view of it)
const VARIANT_RE = /^(~|\d{3,4}w?|@?[23]x|desktop|mobile|tablet|phone|wide|narrow|dark|light|states?|v\d+)$/i;
const NOT_VIEWPORT = new Set(['401', '403', '404', '410', '429', '500', '502', '503']);
function itemSurfaces(item) {
  const text = [item.title, item.objective, item.mock, ...(item.mocks || []), ...(item.criteria || []).map(c => `${c.desc || ''} ${c.check || ''}`)].filter(Boolean).join(' \n ');
  const keys = new Set();
  for (const m of String(text).matchAll(MOCK_RE)) {
    const file = m[1].replace(/\{[^}]*\}/g, '~');
    const base = path.basename(file).replace(/\.[a-z]+$/i, '');
    const dir = path.dirname(file).split('/').pop();
    // trailing viewport/variant parts are not surfaces: r-drawer-pending-1440, home-desktop, cart/375
    const isVariant = x => VARIANT_RE.test(x) && !NOT_VIEWPORT.has(x);
    const parts = base.split('-'); while (parts.length > 1 && isVariant(parts[parts.length - 1])) parts.pop();
    const head = (parts.length === 1 && isVariant(parts[0])) ? '' : parts.slice(0, 2).join('-');
    if (!head) { keys.add(dir); continue; }
    keys.add(`${dir}/${head}${/[*?~]/.test(head) ? '#wide' : ''}`);
  }
  return [...keys];
}
function maxSurfaces(cfg) { const n = parseInt((((cfg || {}).options) || {}).maxSurfaces, 10); return n > 0 ? n : 1; }
function maxCriteria(cfg) { const n = parseInt((((cfg || {}).options) || {}).maxCriteria, 10); return n > 0 ? n : 6; }
function planCheckMode(cfg) { const v = (((cfg || {}).options) || {}).planCheck; return v === false || v === 'false' || v === 'off' ? 'off' : (v === 'warn' ? 'warn' : 'refuse'); }
// what is oversized about one task, as sentences (empty: it fits)
function sizeProblems(cfg, item) {
  const p = [];
  const surf = itemSurfaces(item);
  const wide = surf.filter(k => k.endsWith('#wide'));
  if (surf.length > maxSurfaces(cfg) || wide.length)
    p.push(`${wide.length ? 'mocks named with a wildcard (' + wide.map(k => k.replace('#wide', '')).join(', ') + ') — name the surfaces' : surf.length + ' surfaces (' + surf.join(', ') + ')'}; limit ${maxSurfaces(cfg)} per task (options.maxSurfaces)`);
  if ((item.criteria || []).length > maxCriteria(cfg)) p.push(`${item.criteria.length} criteria; limit ${maxCriteria(cfg)} (options.maxCriteria)`);
  const globs = ((item.scope || {}).allowed || []).length;
  if (globs > 8) p.push(`${globs} allowed globs; limit 8`);
  return p;
}
function milestoneFirstStart(w, m) {
  const rec = ((w.milestones || {})[m] || {}).firstStart;
  if (rec) return rec;
  let first = null;
  for (const id of w.order) { const t = w.items[id]; if (!t || t.milestone !== m) continue;
    for (const a of (t.attempts || [])) if (a.outcome === 'started' && (!first || a.ts < first)) first = a.ts; }
  return first;
}
// v0.23: planned = existed when the milestone's first task started (a split before that is planning, not scope);
// added = created after it, by origin
function plannedVsAdded(w, items) {
  const firstBy = {}; const r = { planned: 0, added: 0, by: {} };
  for (const t of items) {
    if (t.status === 'CANCELLED') continue;
    const m = t.milestone || '';
    if (!(m in firstBy)) firstBy[m] = m ? milestoneFirstStart(w, m) : null;
    const f = firstBy[m];
    if (f && t.created && t.created > f) { r.added++; const o = t.origin || 'untagged'; r.by[o] = (r.by[o] || 0) + 1; }
    else r.planned++;
  }
  return r;
}
function planCheckReport(w, cfg, m) {
  const rows = [];
  for (const id of milestoneDisplayOrder(w, m)) { const t = w.items[id]; if (!t || t.status !== 'TODO') continue;
    const pr = sizeProblems(cfg, t); if (pr.length) rows.push({ id, title: t.title, problems: pr, surfaces: itemSurfaces(t).map(k => k.replace('#wide', '')) }); }
  return rows;
}
function plannerBrief(w, cfg, m, rows) {
  const ms = w.milestones[m] || {};
  return [`# Planner brief — milestone ${m}: ${ms.name || ''}`, '',
    `You are forge-planner. Two jobs, both read-only on the code; you write only the two files named below.`, '',
    `## 1. Split the oversized tasks — one surface per task`,
    `A surface is one page/screen and its mock set (the mocks whose names share the first two dash-separated parts).`,
    `For each task below, propose sibling tasks that run side by side (not a chain unless one truly needs another), each with`,
    `at most ${maxCriteria(cfg)} criteria, its own mocks, its own allowed scope, and its own spec file. Keep the parent's id for the first slice.`, '',
    ...rows.map(r => `- ${r.id} — ${r.title}: ${r.problems.join('; ')}${r.surfaces.length ? `\n  mocks: ${r.surfaces.join(', ')}` : ''}`), '',
    `Write the exact commands to forge/context/plan-${m}.md, one per line, for example:`,
    `  forge task update <id> --title "…" --objective "…" --criterion-remove N … --criterion-add "…::check" --allowed "…" --mock spec/mocks/…`,
    `  forge task add --id <id>b --milestone ${m} --origin split --parent <id> --title "…" --objective "…" --criterion "…::check" --allowed "…" --mock …`, '',
    `## 2. Mock-vs-spec sweep — the questions for the owner, in one batch`,
    `For every surface in this milestone (all tasks, not only the oversized ones): open the mock, the spec section for it and the current`,
    `route/component. List every place where the mock, the spec and today's behaviour disagree (a field editable in the mock but read-only`,
    `in the spec, a section the spec places in another milestone, a label, a state the spec doesn't have). For each: task id, what each`,
    `source says, and a proposed default. Write them to forge/context/questions-${m}.md. Do not decide — list.`, '',
    `Reply with one line: the number of commands and the number of questions written.`].join('\n');
}
// v0.23: hands-off guard helpers (see the pretooluse hook)
// setup and housekeeping files the orchestrator keeps (not product source)
const HOUSEKEEPING_RE = /^(\.gitignore|\.mcp\.json|\.claude\/|\.github\/|\.githooks\/|CLAUDE\.md$)/;
function handsOffMode(cfg) { const v = (((cfg || {}).options) || {}).handsOff; return v === false || v === 'false' || v === 'off' ? 'off' : (v === 'warn' ? 'warn' : 'refuse'); }
function exemptPath(cfg, rel) {
  const exempt = String((((cfg || {}).options) || {}).scopeExempt || 'forge/,spec/,docs/').split(',').map(x => x.trim()).filter(Boolean);
  if (cfg && cfg.specDir) exempt.push(String(cfg.specDir).replace(/\/?$/, '/'));
  return /\.md$/i.test(rel) || exempt.some(p => globMatch(rel, p));
}
function handsOffViolation(cfg, tool, ti) {
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const fp = ti.file_path || ti.notebook_path || '';
    if (!fp) return null;
    const abs = path.resolve(PROJECT, fp);
    if (!(abs.startsWith(PROJECT + path.sep))) return null;
    const rel = path.relative(PROJECT, abs).replace(/\\/g, '/');
    return exemptPath(cfg, rel) || HOUSEKEEPING_RE.test(rel) ? null : `edit project source (${rel})`;
  }
  if (tool === 'Bash') {
    // quoted text is data (criteria, commit messages, grep patterns), never a command
    const bare = String(ti.command || '').replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
    let base = PROJECT;
    for (const seg of bare.split(/&&|\|\||;|\|/)) {
      const c = seg.trim().replace(/^(\w+=\S*\s+)+/, '');
      const cd = c.match(/^cd\s+(\S+)\s*$/); if (cd) { base = path.resolve(base, cd[1]); continue; }
      if (/^(node\s+\S*forge(\.js)?|forge|f|git|gh|grep|rg|echo|printf|cat|ls|head|tail)\b/.test(c)) continue;
      if (/^(npx\s+|exec\s+|bunx\s+)?playwright\s+test\b/.test(c) || /^(npm|pnpm|yarn)\s+(run\s+)?test:e2e\b/.test(c)) return 'run Playwright';
      if (/^(sed\b.*\s(-i\S*|--in-place)(\s|$)|perl\s+(-\S*\s+)*-\S*i)/.test(c)) {
        const files = c.split(/\s+/).slice(1).filter(t => !t.startsWith('-') && /^[\w./@-]+\.[\w]+$/.test(t)).map(t => path.relative(PROJECT, path.resolve(base, t)).replace(/\\/g, '/'));
        const src = files.find(f => !f.startsWith('..') && !exemptPath(cfg, f) && !HOUSEKEEPING_RE.test(f));
        if (src) return `edit project source in place (${src})`;
      }
    }
  }
  return null;
}
function itemShapeWarnings(item) {
  const warns = [];
  const globs = ((item.scope || {}).allowed || []).length;
  if (globs > 8)
    warns.push(`scope has ${globs} allowed globs — items this wide stall workers (field evidence: a 17-glob item hit the watchdog). Prefer one item per surface.`);
  if ((item.criteria || []).length > 6)
    warns.push(`${item.criteria.length} acceptance criteria — a brief this heavy usually hides several items. Prefer decomposing before start.`);
  for (const c of (item.criteria || []))
    if (/\b(owner|user|human|product)\b[^.]*\b(decid\w+|choos\w+|choice)\b|\bdecide whether\b/i.test(c.desc || ''))
      warns.push(`criterion reads like a PRODUCT DECISION, not acceptance: "${c.desc}" — resolve it with the owner (forge decision add) BEFORE work starts; never delegate a decision to a worker.`);
  return warns;
}

// v0.15: same matcher semantics as the PreToolUse scope guard, for API workers.
function globMatch(rel, pattern) {
  const pat = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!pat) return false;
  if (pat.endsWith('/')) return rel === pat.slice(0, -1) || rel.startsWith(pat);
  if (pat.includes('*')) {
    const re = new RegExp('^' + pat.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^]*') + '$');
    return re.test(rel);
  }
  return rel === pat || rel.startsWith(pat + '/');
}

// v0.16: resolve an item's allowed-scope globs into the actual files a worker
// will touch. Measured cause of waste: an implementer dispatch averaged 218 model
// calls, most of them re-discovering a file set the orchestrator already knew.
// Handing over the list turns exploration into reading.
function resolveScopeFiles(allowed, limit = 80) {
  const out2 = [];
  const skip = /(^|\/)(\.git|node_modules|dist|build|coverage|\.next|vendor)(\/|$)/;
  const walk = (rel, depth) => {
    if (out2.length >= limit || depth > 8) return;
    let ents = [];
    try { ents = fs.readdirSync(path.join(PROJECT, rel || '.'), { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (out2.length >= limit) return;
      const r = (rel ? rel + '/' : '') + e.name;
      if (skip.test(r) || e.name.startsWith('.')) continue;
      if (e.isDirectory()) walk(r, depth + 1);
      else {
        let sz = 0; try { sz = fs.statSync(path.join(PROJECT, r)).size; } catch (_) { }
        out2.push({ rel: r, size: sz });
      }
    }
  };
  for (const g of (allowed || [])) {
    if (g === '**') return { files: [], truncated: false, wholeTree: true };
    const root = String(g).replace(/\\/g, '/').split('*')[0].replace(/\/$/, '');
    let st = null; try { st = fs.statSync(path.join(PROJECT, root)); } catch (_) { continue; }
    if (st.isDirectory()) walk(root, 0);
    else { out2.push({ rel: root, size: st.size }); }
  }
  const seen = new Set(); const files = [];
  for (const f of out2) if (!seen.has(f.rel)) { seen.add(f.rel); files.push(f); }
  return { files, truncated: files.length >= limit, wholeTree: false };
}

// v0.15: brief text factored out — 'forge brief' prints/saves it and API
// workers ('forge worker run') consume it directly.
function briefLines(item, cfg) {
  const lines = [];
  const bounded = sw(cfg, 'workerExplore') === 'bounded'; // v0.21 (C2)
  const readBudget = parseInt(((cfg || {}).options || {}).workerReadBudget, 10) || 10;
  lines.push(`# Work brief — ${item.id}: ${item.title}`);
  lines.push('', `## Objective`, item.objective || '(fill in)');
  lines.push('', `## Acceptance criteria (your work is verified against these — they are the definition of done)`);
  const cfgB = cfg || {};
  item.criteria.forEach((c, i) => {
    const guard = c.check && (c.guard === true || GUARD_RE.test(String(c.desc || '')));
    lines.push(`${i + 1}. ${c.desc}${c.check ? `  — machine check: \`${c.check}\`` : '  — (no machine check; explain how you validated it)'}${guard ? '  — regression guard: Forge runs it at verify, you do not need to' : ''}`);
  });
  lines.push('', `## Scope`);
  lines.push(`Allowed to modify: ${item.scope.allowed.length ? item.scope.allowed.join(', ') : '(orchestrator: derive from the dependency closure — graphify affected "<symbol>" / graphify query when the graph is built)'}`);
  lines.push(`Must NOT touch: ${item.scope.forbidden.length ? item.scope.forbidden.join(', ') : '(orchestrator: fill in)'}`);
  // v0.16: the file list, resolved now, so the worker reads instead of searching
  {
    const sc = resolveScopeFiles(item.scope.allowed || []);
    if (sc.wholeTree) {
      lines.push('', `## Files in scope`, `This item is deliberately whole-tree — no file list can be given. Ask before reading widely.`);
    } else if (sc.files.length) {
      lines.push('', bounded
        ? `## Files in scope (${sc.files.length}${sc.truncated ? '+, truncated' : ''}) — start here`
        : `## Files in scope (${sc.files.length}${sc.truncated ? '+, truncated' : ''}) — this is the set; do not go looking for more`);
      for (const f of sc.files) lines.push(`- \`${f.rel}\`${f.size ? ` (${f.size < 1024 ? f.size + ' B' : Math.round(f.size / 1024) + ' KB'})` : ''}`);
      if (sc.truncated) lines.push(`- …the scope resolves to more files than listed. If the item genuinely needs all of them it is probably too big — say so.`);
    } else {
      lines.push('', `## Files in scope`, `The allowed scope resolves to no existing files — this is new-file work. Create only inside the allowed paths.`);
    }
  }
  // v0.21 (C2): context pack + design note, when the switches are on and the files exist
  const ctxFile = path.join(CONTEXT_DIR, `${item.id}.md`);
  if (sw(cfg, 'contextPack') && fs.existsSync(ctxFile))
    lines.push('', `## Context pack`, `Read \`forge/context/${item.id}.md\` first — the relevant files, patterns to follow, invariants this change must keep, the spec sections, decisions and domain rules, assembled for this task.`);
  if (sw(cfg, 'architectPrepass') && fs.existsSync(ctxFile)) {
    const note = (fs.readFileSync(ctxFile, 'utf8').match(/^## Design note[\s\S]*?(?=^## |(?![\s\S]))/m) || [])[0];
    if (note) lines.push('', note.trim());
  }
  if (bounded) {
    lines.push('', `## How to work`,
      `- Read freely inside the allowed scope — the files above and anything else under the allowed paths.`,
      `- You may read up to ${readBudget} files OUTSIDE the allowed scope when you need context (callers, types, conventions). List every out-of-scope file you read in your report.`,
      ...(((cfg.options || {}).graphify === 'use' && fs.existsSync(path.join(PROJECT, 'graphify-out', 'graph.json')))
        ? [`- For a question about code outside the scope (who calls this, what does that depend on), ask the code graph first: \`graphify query "<question>"\`, \`graphify explain "<symbol>"\`, \`graphify path "<A>" "<B>"\`.`] : []),
      `- You decide HOW: the brief says what must be true and how it is checked, not how to write it.`,
      `- Make the change, then run the verification commands below. Iterate on failures.`,
      `- STOP and report only for a scope change (you need to MODIFY a file outside the allowed scope) or a product question the spec does not answer.`);
  } else {
    lines.push('', `## How to work (this is what keeps the item cheap and fast)`,
      `- Read the files listed above FIRST. They are the working set.`,
      `- Do not search or scan the repository. If you believe you need a file that is not listed, STOP and report which one and why — that is a scope question for the orchestrator, not something to resolve by exploring.`,
      ...(((cfg.options || {}).graphify === 'use' && fs.existsSync(path.join(PROJECT, 'graphify-out', 'graph.json')))
        ? [`- The files above are your working set — read them directly. For a question about code OUTSIDE that set (who calls this, what does that depend on), ask the code graph instead of searching: \`graphify query "<question>"\`, \`graphify explain "<symbol>"\`, \`graphify path "<A>" "<B>"\`. Each answer is a small scoped subgraph.`] : []),
      `- Make the change, then run the verification commands below. Iterate on failures; do not re-read files you have already read.`,
      `- If you find yourself unsure what to do next, STOP and report. A question costs one message; guessing costs an hour.`);
  }
  lines.push('', `## Project verification commands (will be run on your result)`);
  Object.entries(cfg.verify || {}).forEach(([k, v]) => lines.push(`- ${k}: \`${v}\``));
  // v0.23: the worker runs its own checks and the fast lanes; Forge's verify owns regressions. Field evidence (cisc,
  // 12 Oct): workers spent 1.5 h of 4.5 h in Playwright, mostly other tasks' specs that verify ran again afterwards.
  {
    const gates = Object.entries(gateCmds(cfgB));
    const affTpl = Object.entries(cfgB.verify || {}).map(([k, c]) => affectedTemplate(cfgB, k, c)).find(Boolean); // v0.31
    lines.push('', `## What you run`,
      `- The fast lanes above, and the checks of your own criteria${item.criteria.some(c => c.check && (c.guard === true || GUARD_RE.test(String(c.desc || '')))) ? ' that are not marked regression guard' : ''}. Iterate on those until green.`,
      `- Not the whole suite, and not other tasks' specs: Forge's task verify runs the regression checks after you${gates.length ? ` (${gates.map(([k]) => k).join(', ')} at the full tier)` : ''}. If verify finds a regression, the failure comes back to you.`,
      ...(affTpl ? [`- The unit tests your change affects: \`${affTpl.split('{files}').join('<the files you changed>')}\`.`] : []),
      ...(optOn(cfgB, 'flakyRerun') ? [`- A test that fails only under load (it passes alone): run it once more; if it passes, report it as flaky. Do not loop on it.`] : []));
  }
  // provider failures carry no approach diagnosis — only real failed attempts inform the retry
  const fails = item.attempts.filter(a => a.outcome === 'failed' && a.kind !== 'provider');
  if (fails.length) {
    lines.push('', `## Previous failed attempts — do not repeat these approaches`);
    fails.forEach(a => lines.push(`- ${a.ts}: ${a.note}`));
  }
  lines.push('', `## Rules`,
    `- Stay inside the allowed scope. If correctness requires touching excluded areas, STOP and report — do not expand scope yourself.`,
    `- If the spec does not answer a question you need answered, STOP and report the hole — never invent product behavior.`,
    `- Report back: summary, files changed, tests run and results, discoveries, open questions.`);
  // v0.21 (C4): tasks tagged with --domain carry their domain packs' rules
  const packs = packsFor(item);
  if (packs.length) {
    lines.push('', `## Domain rules (${packs.map(p => p.replace(/\.md$/, '')).join(', ')})`);
    for (const p of packs) {
      let t = ''; try { t = fs.readFileSync(path.join(PACKS_DIR, p), 'utf8'); } catch (_) { continue; }
      lines.push('', t.replace(/^# .*\n+/, '').replace(/^(Include in|Include in ANY)[^\n]*\n(?:[^\n#][^\n]*\n)*/m, '').trim().replace(/^## /gm, '### '));
    }
  }
  lines.push('', sw(cfg, 'contextPack')
    ? `_Orchestrator: say WHAT must be true and how it is checked. Investigation goes in the context pack (forge brief ${item.id} --context); no line numbers or code-level fix lists here._`
    : `_Orchestrator: prepend relevant spec excerpts, decisions, and the applicable domain pack before dispatching._`);
  // v0.23: pointers, not pre-solved designs
  lines.push(`_Orchestrator (v0.23): point, don't pre-solve — name the mock files, the spec section and the route/component; do not describe the mock's layout, labels or states, or the code changes. The worker opens the mock and the spec itself (that reading belongs in its context, not yours). Decisions the owner already took go in as one line each._`);
  // v0.22: fixed model routing — the brief names the model each role runs on, so the dispatch has no choice to make
  if (modelRouting(cfg) === 'fixed') {
    const risky = isHighRisk(item);
    lines.push(`_Models (options.modelRouting fixed): implementer → ${modelFor(cfg, 'implementer')} · tester → ${modelFor(cfg, 'tester')} · review → ${modelFor(cfg, risky ? 'security' : 'reviewer')}${risky ? ' (high-risk task: security tier)' : ''} · explorer → ${modelFor(cfg, 'explorer')} · architect → ${modelFor(cfg, 'architect')}. Pass the model on every Agent call; the dispatch record and the PreToolUse hook refuse any other._`);
  }
  return lines;
}

function lastVerification(item) {
  return item.verifications.length ? item.verifications[item.verifications.length - 1] : null;
}

// v0.12: conservative glob-overlap test — two scopes overlap when either's
// literal prefix (up to the first '*') contains the other's. '**' overlaps all,
// so deliberately whole-tree items are serial by construction.
function scopesOverlap(a, b) {
  const root = g => String(g).replace(/\\/g, '/').replace(/^\.\//, '').split('*')[0];
  for (const ga of a || []) for (const gb of b || []) {
    const ra = root(ga), rb = root(gb);
    if (ra.startsWith(rb) || rb.startsWith(ra)) return `'${ga}' vs '${gb}'`;
  }
  return null;
}

function depsSatisfied(w, item) {
  return item.deps.filter(d => {
    const dep = w.items[d];
    return !dep || dep.status !== 'DONE';
  });
}

// v0.16.2: milestones are records, not just labels. w.milestones holds one record
// per milestone (id, name = the feature it enables, demo) and w.milestoneOrder is
// the explicit sequence — so milestones can be reordered for business reasons
// without re-adding items. Projects from before v0.16.2 carry only labels: they
// are migrated lazily, in their old first-appearance order, as UNNAMED records.
// Readers migrate in memory; the first mutating command persists it.
function ensureMilestones(w) {
  if (!w.milestones) w.milestones = {};
  if (!Array.isArray(w.milestoneOrder)) w.milestoneOrder = [];
  for (const id of w.order || []) {
    const m = (w.items[id] || {}).milestone;
    if (m && !w.milestones[m]) w.milestones[m] = { id: m, name: null, demo: null, unnamed: true, created: ts(), history: [] };
    if (m && !w.milestoneOrder.includes(m)) w.milestoneOrder.push(m);
  }
  for (const m of Object.keys(w.milestones)) if (!w.milestoneOrder.includes(m)) w.milestoneOrder.push(m);
  // v0.18: releases group milestones; the milestone sequence is always grouped by
  // release (release order first, then milestone order inside it; unassigned last)
  if (!w.releases) w.releases = {};
  if (!Array.isArray(w.releaseOrder)) w.releaseOrder = [];
  for (const r of Object.keys(w.releases)) if (!w.releaseOrder.includes(r)) w.releaseOrder.push(r);
  if (w.releaseOrder.length) {
    const ri = r => { const i = w.releaseOrder.indexOf(r); return i < 0 ? 1e6 : i; };
    const pos = new Map(w.milestoneOrder.map((m, i) => [m, i]));
    w.milestoneOrder.sort((a, b) => ri((w.milestones[a] || {}).release) - ri((w.milestones[b] || {}).release) || pos.get(a) - pos.get(b));
  }
  // v0.18: an explicit task order per milestone — initialised in dependency order
  for (const m of w.milestoneOrder) ensureTaskOrder(w, m);
  return w.milestoneOrder;
}
// Per-milestone task order. New items are placed after every in-milestone item they
// depend on (dependency-first), otherwise at the end; removed/moved items drop out.
function ensureTaskOrder(w, m) {
  const rec = w.milestones[m]; if (!rec) return [];
  const mine = (w.order || []).filter(id => w.items[id].milestone === m);
  const set = new Set(mine);
  let order = Array.isArray(rec.taskOrder) ? rec.taskOrder.filter(id => set.has(id)) : [];
  const missing = mine.filter(id => !order.includes(id));
  if (missing.length) {
    // topological insertion for the missing ones, stable on their original order
    const placed = new Set(order);
    let guard = 0;
    while (missing.length && guard++ < 10000) {
      const i = missing.findIndex(id => (w.items[id].deps || []).every(d => !set.has(d) || placed.has(d) || !missing.includes(d)));
      const id = missing.splice(i < 0 ? 0 : i, 1)[0];
      order.push(id); placed.add(id);
    }
  }
  rec.taskOrder = order;
  return order;
}
function releaseOf(w, m) { return ((w.milestones || {})[m] || {}).release || null; }

// v0.18: VERSION LABELS — computed from position, never identity. An item's id stays
// fixed (commits, deps, briefs and decisions cite it); its label (V0.3.2) is derived
// from release / milestone / task order and FREEZES once work starts, so history
// never renumbers. Everything not yet started renumbers when the plan is reordered.
function versionStart() {
  const v = parseInt((((readJson(CONFIG_FILE, {}) || {}).options) || {}).versionStart, 10);
  return Number.isFinite(v) ? v : 0;
}
function itemStarted(t) { return !!t && (['IN_PROGRESS', 'DONE'].includes(t.status) || (t.attempts || []).some(a => a.outcome === 'started')); }
function firstStartTs(t) { const a = (t.attempts || []).find(x => x.outcome === 'started'); return a ? Date.parse(a.ts) || 0 : Infinity; }
// Freeze what has started but carries no label yet. Runs at explicit moments only —
// 'task start', 'milestone approve' and 'release freeze' — never on a plain read, so a
// project can assign its releases BEFORE anything is frozen.
function freezeLabels(w) {
  ensureMilestones(w);
  const start = versionStart();
  const labels = computeLabels(w);
  for (const r of w.releaseOrder) {
    const rr = w.releases[r];
    if (rr && rr.num == null && w.milestoneOrder.some(m => releaseOf(w, m) === r && milestoneStarted(w, m))) rr.num = labels.release[r];
  }
  for (const m of w.milestoneOrder) {
    const mr = w.milestones[m];
    if (mr && !mr.label && milestoneStarted(w, m)) mr.label = labels.milestone[m];
    if (!mr || !mr.label) continue;
    // tasks that started without a label get the next numbers, in the order they started
    const started = (mr.taskOrder || []).map(id => w.items[id]).filter(t => itemStarted(t) && !t.label)
      .sort((a, b) => firstStartTs(a) - firstStartTs(b));
    for (const t of started) { mr.taskSeq = (mr.taskSeq || 0) + 1; t.label = `${mr.label}.${mr.taskSeq}`; }
  }
  void start;
}
// labels: { release: {id: number}, milestone: {id: 'V0.3'}, item: {id: 'V0.3.2'} }
function computeLabels(w) {
  ensureMilestones(w);
  const start = versionStart();
  const out = { release: {}, milestone: {}, item: {}, releaseLabel: {} };
  // releases: frozen numbers are kept; the rest count on from the highest used so far
  let nextNum = start;
  for (const r of w.releaseOrder) {
    const rr = w.releases[r] || {};
    const num = rr.num != null ? rr.num : nextNum;
    out.release[r] = num; out.releaseLabel[r] = `V${num}`;
    nextNum = Math.max(nextNum, num + 1);
  }
  // milestones: numbered inside their release (unassigned ones inside an implicit
  // release that follows the last defined one)
  const implicit = w.releaseOrder.length ? nextNum : start;
  const perRel = {};
  for (const m of w.milestoneOrder) {
    const mr = w.milestones[m] || {};
    const r = mr.release || null;
    const key = r || '__none';
    const num = r ? out.release[r] : implicit;
    perRel[key] = perRel[key] || { n: 0 };
    if (mr.label) {
      out.milestone[m] = mr.label;
      const k = parseInt(String(mr.label).split('.')[1], 10);
      if (Number.isFinite(k)) perRel[key].n = Math.max(perRel[key].n, k);
    } else {
      perRel[key].n += 1;
      out.milestone[m] = `V${num}.${perRel[key].n}`;
    }
  }
  // tasks: frozen labels kept; unstarted ones numbered after the highest frozen seq,
  // in the milestone's task order
  for (const m of w.milestoneOrder) {
    const mr = w.milestones[m] || {};
    const ml = out.milestone[m];
    let seq = mr.taskSeq || 0;
    for (const id of milestoneDisplayOrder(w, m)) {
      const t = w.items[id]; if (!t) continue;
      if (t.label) { out.item[id] = t.label; continue; }
      if (t.status === 'CANCELLED') continue;
      seq += 1; out.item[id] = `${ml}.${seq}`;
    }
  }
  return out;
}
// the order work is shown and picked: started work by its frozen number, then the
// milestone's task order for everything not started yet
function milestoneDisplayOrder(w, m) {
  const mr = w.milestones[m] || {};
  const ord = mr.taskOrder || [];
  const seqOf = t => { const x = String(t.label || '').split('.').pop(); return parseInt(x, 10) || 0; };
  const frozen = ord.filter(id => w.items[id] && w.items[id].label).sort((a, b) => seqOf(w.items[a]) - seqOf(w.items[b]));
  const startedOpen = ord.filter(id => w.items[id] && !w.items[id].label && itemStarted(w.items[id])).sort((a, b) => firstStartTs(w.items[a]) - firstStartTs(w.items[b]));
  const rest = ord.filter(id => w.items[id] && !w.items[id].label && !itemStarted(w.items[id]));
  return [...frozen, ...startedOpen, ...rest];
}
function isReady(w, t) {
  return t.status === 'TODO' && depsSatisfied(w, t).length === 0 && (t.criteria || []).length > 0 && ((t.scope || {}).allowed || []).length > 0;
}
// the next READY task in plan order: gated milestone sequence, then task order
function nextReady(w, cfg) {
  for (const m of milestoneSeq(w)) {
    if (milestoneGateBlock(w, cfg, m)) break;
    for (const id of milestoneDisplayOrder(w, m)) {
      const t = w.items[id];
      if (t && isReady(w, t)) return t;
    }
  }
  for (const id of w.order) { const t = w.items[id]; if (!t.milestone && isReady(w, t)) return t; }
  return null;
}
function milestoneName(w, m) {
  const r = ((w || {}).milestones || {})[m];
  return r && r.name ? r.name : null;
}
function milestoneLabel(w, m) {
  const n = milestoneName(w, m);
  return n ? `${m} — ${n}` : m;
}
function versionOf(w, m) { try { return computeLabels(w).milestone[m] || null; } catch (_) { return null; } }
// A milestone is named after what it lets a user DO. Layer-shaped names are the
// smell this release exists to remove; advisory only — names are a human call.
const LAYER_NAME_RE = /^(foundation|foundations|setup|set-up|scaffold(ing)?|infra(structure)?|backend|frontend|database|db|schema|core|plumbing|misc(ellaneous)?|polish|cleanup|clean-up|refactor(ing)?|tech(nical)? debt|base|groundwork|bootstrap)\b/i;
function milestoneNameWarning(name) {
  if (!name) return null;
  if (LAYER_NAME_RE.test(String(name).trim()))
    return `'${name}' names a layer, not a feature. Name the milestone after what a user can do when it ships ` +
      `(e.g. "Customers can reorder a past box"); put shared groundwork inside the first feature that needs it.`;
  return null;
}

// F9: milestone sequence — the explicit order (v0.16.2), limited to milestones that
// carry items, so an empty planned milestone never gates anything.
function milestoneSeq(w) {
  return ensureMilestones(w).filter(m => (w.order || []).some(id => w.items[id].milestone === m));
}

// v0.16.2: dependency edges that a given milestone order would break — an item
// placed in an earlier milestone than something it depends on.
function milestoneOrderViolations(w, order) {
  const pos = new Map(order.map((m, i) => [m, i]));
  const bad = [];
  for (const id of w.order) {
    const t = w.items[id];
    if (!t.milestone || ['CANCELLED'].includes(t.status)) continue;
    for (const d of t.deps || []) {
      const dep = w.items[d];
      if (!dep || !dep.milestone || dep.status === 'CANCELLED' || dep.status === 'DONE') continue;
      if (pos.get(dep.milestone) > pos.get(t.milestone)) bad.push({ item: id, itemM: t.milestone, dep: d, depM: dep.milestone });
    }
  }
  return bad;
}
function milestoneStarted(w, m) {
  return w.order.some(id => w.items[id].milestone === m && ['IN_PROGRESS', 'DONE'].includes(w.items[id].status));
}

// ---------------------------------------------------------------------------
// v0.17: per-milestone git flow — Forge's own rule, enforced in the CLI
// ---------------------------------------------------------------------------
// A milestone is built on one branch (options.branchPattern, default milestone/<id>)
// cut from options.baseBranch. `task done` makes exactly one commit per item — the
// item's files plus Forge's authoritative state — and pushes it; no PR per item, so
// no CI per item (task verify already ran the full suite locally). `milestone ship`
// opens one PR per milestone at the gate, merged with a merge commit so the per-item
// commits survive. Forge never pushes to main/production, never force-pushes, never
// passes --no-verify. options.integration 'manual' opts out (recorded human decision).
function gitCfg(cfg) {
  const o = ((cfg || {}).options) || {};
  return {
    integration: o.integration || 'per-milestone',
    base: o.baseBranch || null,
    pattern: o.branchPattern || 'milestone/<id>',
    merge: o.mergeMethod || 'merge',
    remote: o.remote || 'origin',
    gateSteps: Array.isArray(o.gateSteps) ? o.gateSteps
      : String(o.gateSteps || '').split('||').map(x => x.trim()).filter(Boolean)
  };
}
function perMilestone(cfg) { return gitCfg(cfg).integration === 'per-milestone'; }
function milestoneBranch(cfg, m) { return gitCfg(cfg).pattern.replace('<id>', m); }
function itemBranch(item) { return `item/${item.id}`; }
function git(args, opts = {}) {
  const r = spawnSync('git', args, { cwd: PROJECT, encoding: opts.buffer ? null : 'utf8', timeout: opts.timeout || 120000, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status === null ? -1 : r.status, out: opts.buffer ? r.stdout : (r.stdout || '').trim(), err: opts.buffer ? String(r.stderr || '') : (r.stderr || '').trim() };
}
// alias for scopes that shadow `git` with a local (preflight has `const git = run(...)`)
function gitx(args, opts) { return git(args, opts); }
function currentBranch() { const r = git(['rev-parse', '--abbrev-ref', 'HEAD']); return r.code === 0 ? r.out : null; }
function hasRemote(cfg) { return git(['remote', 'get-url', gitCfg(cfg).remote]).code === 0; }
function branchExists(b) { return git(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]).code === 0; }
// Forge's authoritative files are committed with the work; generated ones never are.
const FORGE_AUTHORITATIVE = ['forge/config.json', 'forge/state/work.json', 'forge/state/components.json',
  'forge/state/trace.jsonl', 'forge/state/baseline.json', 'forge/state/usage-baseline.json',
  'forge/decisions.md', 'forge/discoveries.md', 'forge/briefs/', 'forge/changes/', 'forge/evidence/', 'forge/audits/'];
const FORGE_GENERATED = ['forge/dashboard.html', 'forge/state/usage.json', 'forge/state/usage-cache.json',
  'forge/state/preflight.json', 'forge/state/session.json', 'forge/state/work.lock', 'forge/state/trace.jsonl.old',
  'forge/state/upgrade.json', 'forge/state/backups/', 'forge/state/autopilot.json', 'forge/state/verify.lock', 'forge/state/attention.json', 'forge/state/live.json'];
function isAuthoritative(rel) { return FORGE_AUTHORITATIVE.some(p => p.endsWith('/') ? rel.startsWith(p) : rel === p); }
function isForgePath(rel) { return rel === 'forge' || rel.startsWith('forge/'); }
// Append-only files must start with exactly what HEAD holds. Field incident: a working
// tree held trace.jsonl / discoveries.md a week BEHIND HEAD — committing "everything"
// would have erased that history silently.
const APPEND_ONLY = ['forge/state/trace.jsonl', 'forge/decisions.md', 'forge/discoveries.md'];
function staleStateProblems() {
  const bad = [];
  for (const rel of APPEND_ONLY) {
    const head = git(['show', `HEAD:${rel}`], { buffer: true });
    if (head.code !== 0) continue; // not tracked at HEAD — nothing to be behind
    let wt = null;
    try { wt = fs.readFileSync(path.join(PROJECT, rel)); } catch (_) { wt = Buffer.alloc(0); }
    const h = Buffer.from(head.out || '');
    if (wt.length < h.length || !wt.subarray(0, h.length).equals(h)) {
      // trace.jsonl rotates at 2MB: a rotated file is legitimately not a prefix of HEAD
      if (rel === 'forge/state/trace.jsonl' && fs.existsSync(path.join(PROJECT, rel + '.old'))) {
        try { const old = fs.readFileSync(path.join(PROJECT, rel + '.old')); if (Buffer.concat([old, wt]).subarray(0, h.length).equals(h) || old.subarray(0, h.length).equals(h)) continue; } catch (_) { }
      }
      bad.push(`${rel}: working tree ${wt.length} bytes, HEAD ${h.length} bytes — the working copy does not extend HEAD's content`);
    }
  }
  return bad;
}
function staleStateMessage(bad) {
  return `Refused: Forge's append-only history in the working tree is BEHIND or diverged from HEAD:\n` +
    bad.map(b => `  - ${b}`).join('\n') +
    `\nCommitting now would erase recorded history. Typical cause: switching branches with uncommitted Forge files ` +
    `carries the older copy onto a HEAD that already holds newer content.\n` +
    `Recover the HEAD content first (then re-append anything newer by hand):  git show HEAD:<file> > /tmp/head && diff /tmp/head <file>`;
}
// Porcelain -z parser: every changed path (tracked and untracked), rename targets included.
function changedPaths() {
  // raw output: trimming would eat the leading status column of the first entry
  const r = spawnSync('git', ['status', '--porcelain', '-z', '-uall'], { cwd: PROJECT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return [];
  const parts = String(r.stdout || '').split('\0').filter(Boolean);
  const res = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2), p = parts[i].slice(3);
    res.push({ code, path: p });
    if (code[0] === 'R' || code[0] === 'C') i++; // skip the rename source
  }
  return res;
}
function pathMatchesAny(rel, patterns) {
  return (patterns || []).some(pt => {
    if (pt === '**') return true;
    if (pt.endsWith('/')) return rel.startsWith(pt);
    return globMatch(rel, pt) || rel === pt;
  });
}

// v0.16.2: the commit range a milestone or item spans. Forge does not commit; it
// records what HEAD was, so plan and history can be joined afterwards.
function gitHead() {
  const r = run('git rev-parse HEAD', { timeout: 10000 });
  return r.exit === 0 ? r.tail.trim() : null;
}
function commitRange(base, head) {
  if (!base || !head) return null;
  const c = run(`git rev-list --count ${base}..${head}`, { timeout: 20000 });
  return { base, head, count: c.exit === 0 ? parseInt(c.tail, 10) || 0 : null };
}

function milestoneComplete(w, m) {
  return w.order.every(id => {
    const t = w.items[id];
    return t.milestone !== m || ['DONE', 'CANCELLED'].includes(t.status);
  });
}

// Returns a refusal string when starting an item of `m` is gated, else null.
function milestoneGateBlock(w, cfg, m) {
  if (!m) return null;
  if (((cfg || {}).options || {}).gates === 'end-only') return null;
  const seq = milestoneSeq(w);
  for (const prev of seq) {
    if (prev === m) break;
    if (!milestoneComplete(w, prev)) {
      return `milestone '${prev}' still has unfinished items — earlier milestones complete (and get approved) before '${m}' starts.`;
    }
    const gate = (w.gates || {})[prev];
    if (!gate || !gate.approved) {
      return `milestone '${prev}' is complete but awaits HUMAN approval. Demo it to the user, then record their approval:\n  forge milestone approve ${prev} --note "<their verdict>"\n(Or switch gating off for this project: forge config set options.gates end-only)`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

const commands = {

  // -- init -----------------------------------------------------------------
  init() {
    fs.mkdirSync(STATE, { recursive: true });
    const prof = opt('profile');
    if (prof && !PROFILES[prof]) die(`Unknown profile '${prof}'. Profiles: ${Object.keys(PROFILES).join(', ')}`);
    if (!loadProjectConfig()) {
      // v0.24: the project stores only its own choices; Forge's defaults, the profile and this machine's
      // defaults are layers read at run time (forge config show lists where each value comes from)
      writeJson(CONFIG_FILE, {
        project: opt('project') || path.basename(PROJECT),
        phase: 'spec',                       // 'spec' until METHOD Step 7 sets verify commands
        specDir: opt('spec-dir') || null,    // discovered/declared later
        verify: {},                          // e.g. { test: "npm test", lint: "...", typecheck: "..." } — the fast lanes, every task
        gate: {},                            // v0.22.2: the slow lanes (e2e, db) — milestone gate, --full, every Nth task
        options: { graphify: 'unset', web: 'unset' }, // project facts, asked for at preflight
        profile: prof || null,               // v0.24: fast | thorough | null — applied at each milestone's first task start
        defaults: { version: VERSION, profile: prof || null, ts: ts() }
      });
      out(`Initialized forge/config.json (phase: spec) — it follows Forge v${VERSION}'s defaults${prof ? ` and the ${prof} profile` : ''}; forge config show lists every value and where it comes from.`);
      const ud = loadUserDefaults();
      const mine = Object.keys(flatOptions((ud || {}).options));
      if (mine.length) out(`Your machine defaults (${userDefaultsFile()}) apply on top: ${mine.join(', ')}`);
    } else out(`forge/config.json already exists — left untouched (init is idempotent).${prof ? ` To choose a profile: forge config profile ${prof}` : ''}`);
    if (!fs.existsSync(WORK_FILE)) { saveWork(loadWork()); out('Initialized forge/state/work.json.'); }
    appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)', '');
    appendMd(DISCOVERIES_FILE, '# Discoveries log (append-only, via forge CLI)', '');
    out('Forge project state ready.');
    out('📊 Tip for the user: forge/dashboard.html (open it in any browser) is the visual picture of the whole project — it updates itself on every change.');
  },

  // -- config ---------------------------------------------------------------
  config() {
    const action = argv[1];
    // v0.22.2: --global reads/writes the per-machine defaults file instead of this project (options.* only)
    if (flag('global')) {
      const f = userDefaultsFile();
      const ud = loadUserDefaults() || { options: {} };
      const pos = argv.filter(a => !String(a).startsWith('--'));
      if (action === 'get') { out(JSON.stringify(pos[2] ? pos[2].split('.').reduce((o, k) => (o || {})[k], ud) : ud, null, 2)); out(`# ${f}`); return; }
      if (action !== 'set' && action !== 'unset') die('Usage: forge config get [path] --global | set options.<key> <value> --global | unset options.<key> --global');
      const keyPath = pos[2];
      if (!keyPath || !/^options\.[A-Za-z]/.test(keyPath)) die(`--global takes options.* keys only (verify.* and gate.* are per project). Got: ${keyPath || '(none)'}`);
      // v0.24: the machine file is a live layer for every project — facts about one project (and settings whose
      // project-level change needs a recorded reason or is refused) stay per project
      const PROJECT_ONLY = ['integration', 'baseBranch', 'remote', 'protect', 'graphify', 'web', 'scopeExempt', 'gateSteps', 'versionStart', 'autopilot', 'autopilotMaxItems', 'autopilotMaxHours', 'gates', 'security'];
      if (action === 'set' && PROJECT_ONLY.includes(keyPath.split('.')[1])) die(`Refused: ${keyPath} is about one project — set it there: forge config set ${keyPath} <value>`);
      const keys = keyPath.split('.');
      if (action === 'set') {
        const value = pos[3]; if (value === undefined) die('Usage: forge config set options.<key> <value> --global');
        let node = ud; keys.slice(0, -1).forEach(k => { node[k] = node[k] || {}; node = node[k]; });
        node[keys[keys.length - 1]] = value === 'true' ? true : value === 'false' ? false : (/^\d+$/.test(value) ? parseInt(value, 10) : value);
        fs.mkdirSync(path.dirname(f), { recursive: true }); writeJson(f, ud);
        out(`Set ${keyPath} = ${value} in ${f} — every project on this machine that follows the layered defaults uses it, unless the project sets its own (projects created before v0.24: forge config adopt first).`);
      } else {
        let node = ud; for (const k of keys.slice(0, -1)) node = node ? node[k] : undefined;
        if (!node || !(keys[keys.length - 1] in node)) die(`'${keyPath}' is not set in ${f}.`);
        delete node[keys[keys.length - 1]]; writeJson(f, ud); out(`Unset ${keyPath} in ${f}`);
      }
      return;
    }
    const cfg = loadConfig();       // effective (v0.24: Forge defaults → profile → machine → project)
    const raw = loadProjectConfig(); // the project's own values — the only thing set/unset write
    if (!cfg) die('No forge/config.json. Run: forge init');
    const getPath = (o, p) => p.split('.').reduce((x, k) => (x || {})[k], o);
    const parseVal = v => v === 'true' ? true : v === 'false' ? false : v;
    if (action === 'get') {
      const src = flag('own') ? raw : cfg;
      out(JSON.stringify(argv[2] && !String(argv[2]).startsWith('--') ? getPath(src, argv[2]) : src, null, 2));
    } else if (action === 'set') {
      const [keyPath, value] = [argv[2], argv[3]];
      if (!keyPath || value === undefined) die('Usage: forge config set <dot.path> <value> [--reason "..."]');
      if (['defaults', 'profile', 'provenance'].includes(keyPath.split('.')[0])) die(`'${keyPath}' is managed by Forge: forge config profile <fast|thorough|none> · forge config adopt`);
      // v0.17: leaving the per-milestone git flow is a recorded human decision
      if (keyPath === 'options.integration') {
        if (!['per-milestone', 'manual'].includes(value)) die(`options.integration must be 'per-milestone' (default) or 'manual' (Forge runs no git; the orchestrator follows a project convention).`);
        if (value !== 'per-milestone') {
          if (!opt('reason')) die(`Refused: opting out of the per-milestone git flow needs a recorded reason:\n  forge config set options.integration ${value} --reason "..."`);
          appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)',
            `\n### ${ts()} — Git flow: options.integration = ${value}\n- Authority: human\n- Decision: opt out of Forge's per-milestone git flow\n- Why: ${opt('reason')}\n`);
        }
      }
      if (keyPath === 'options.baseBranch' && /^(main|master|prod|production)$/i.test(value))
        die(`Refused: '${value}' looks like a production branch. Milestone branches merge into an integration branch (staging, develop); production is released from it, never built on directly.`);
      const keys = keyPath.split('.');
      let node = raw;
      keys.slice(0, -1).forEach(k => { node[k] = node[k] || {}; node = node[k]; });
      node[keys[keys.length - 1]] = parseVal(value);
      // v0.24: a value set here is this project's own choice — recorded, and it wins over every layer
      if (keyPath.startsWith('options.')) (raw.provenance = raw.provenance || {})[keyPath] = { origin: 'set', ts: ts(), reason: opt('reason') || null };
      writeJson(CONFIG_FILE, raw);
      regenDashboard();
      out(`Set ${keyPath} = ${value}`);
      const so = keyPath.startsWith('options.') ? (optionSources(raw) || {})[keyPath.slice(8)] : null;
      if (so && so.recommended !== undefined && !sameVal(so.recommended, so.value))
        out(`This project's own value now (recommended: ${so.recommended}). Back to the recommendation: forge config reset ${keyPath}`);
    } else if (action === 'unset' || action === 'reset') {
      // v0.22.1: remove a key (moving a lane from verify.* to gate.* needs it)
      // v0.24: reset = drop the project's own value and follow the layers again
      const drop = (keyPath) => {
        const keys = keyPath.split('.');
        let node = raw;
        for (const k of keys.slice(0, -1)) { node = node ? node[k] : undefined; }
        if (!node || !(keys[keys.length - 1] in node)) return false;
        delete node[keys[keys.length - 1]];
        if (keys[0] === 'options' && keys[1] === 'models' && raw.options.models && !Object.keys(raw.options.models).length) delete raw.options.models;
        if (raw.provenance) delete raw.provenance[keyPath];
        return true;
      };
      if (action === 'reset' && flag('all')) {
        if (!raw.defaults) die('This project does not follow the layered defaults yet: forge config adopt');
        const src = optionSources(raw) || {};
        const keys = Object.keys(src).filter(k => src[k].layer === 'project' && src[k].differs);
        if (!keys.length) { out('No project value differs from the recommendation — nothing to reset.'); return; }
        for (const k of keys) drop(`options.${k}`);
        writeJson(CONFIG_FILE, raw);
        appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)', `\n### ${ts()} — Configuration: follow the recommendation\n- Authority: human\n- Decision: dropped this project's own values for ${keys.map(k => `options.${k}`).join(', ')}\n- Why: ${opt('reason') || 'forge config reset --all'}\n`);
        regenDashboard();
        const now = optionSources(raw) || {};
        out(`Reset ${keys.length} value(s) to the recommendation:\n` + keys.map(k => `  - options.${k} = ${now[k] ? now[k].value : '(unset)'} (${now[k] ? now[k].label : 'code default'})`).join('\n'));
        return;
      }
      const keyPath = argv[2];
      if (keyPath && ['defaults', 'profile', 'provenance'].includes(String(keyPath).split('.')[0])) die(`'${keyPath}' is managed by Forge: forge config profile <fast|thorough|none> · forge config adopt`);
      if (!keyPath || String(keyPath).startsWith('--')) die(`Usage: forge config ${action} <dot.path>${action === 'reset' ? '   ·   forge config reset --all (every project value that differs from the recommendation)' : ''}`);
      if (!drop(keyPath)) die(`'${keyPath}' is not set${action === 'reset' ? ' in this project — it already follows the layers' : ''}.`);
      writeJson(CONFIG_FILE, raw);
      regenDashboard();
      const so = keyPath.startsWith('options.') ? (optionSources(raw) || {})[keyPath.slice(8)] : null;
      out(action === 'reset' ? `Reset ${keyPath}${so ? ` — now ${so.value} (${so.label})` : ' — now the code default'}` : `Unset ${keyPath}`);
    } else if (action === 'show') {
      // v0.24: every option, its value and the layer it comes from; project values that differ from the recommendation
      if (!raw.defaults) {
        out(`This project does not follow Forge's layered defaults yet (created before v0.24): every value is read from forge/config.json as it is.`);
        out(`Adopt them with: forge config adopt   (forge config adopt --dry-run previews what changes)`);
        return;
      }
      const src = optionSources(raw);
      const d = raw.defaults;
      out(`# Configuration — follows Forge v${d.version} defaults · profile ${d.profile || 'none'}${d.milestone ? ` (since milestone ${d.milestone}'s first start)` : ''}`);
      if (cmpVer(d.version, VERSION) !== 0) out(`  Forge v${VERSION} is installed: its defaults apply at the next milestone's first task start.`);
      if ((raw.profile || null) !== (d.profile || null)) out(`  Profile ${raw.profile || 'none'} is chosen: it applies at the next milestone's first task start.`);
      const rows = Object.keys(src).sort();
      const w0 = Math.max(...rows.map(k => k.length), 10);
      for (const k of rows) {
        const x = src[k];
        out(`  ${('options.' + k).padEnd(w0 + 8)} ${String(x.value).padEnd(28)} ${x.label}${x.differs ? `   ← recommended: ${x.recommended}` : ''}`);
      }
      const diff = rows.filter(k => src[k].differs);
      if (diff.length) out(`\n${diff.length} value(s) differ from the recommendation. Keep them, or follow it: forge config reset options.<key> · forge config reset --all`);
    } else if (action === 'adopt') {
      if (raw.defaults) { out(`Already layered — follows Forge v${raw.defaults.version} defaults, profile ${raw.defaults.profile || 'none'}. forge config show lists the values.`); return; }
      const before = flatOptions(cfg.options);
      const trial = JSON.parse(JSON.stringify(raw));
      const lines = adoptLayers(trial);
      const after = flatOptions(effectiveOptions(configLayers(trial)));
      const was = k => before[k] !== undefined ? before[k] : codeDefault(k, raw);
      const changes = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().filter(k => !sameVal(was(k), after[k]))
        .map(k => `options.${k}: ${before[k] !== undefined ? before[k] : `(not set — the code used ${was(k) === undefined ? 'nothing' : was(k)})`} → ${after[k]} (${((optionSources(trial) || {})[k] || {}).label || 'layers'})`);
      out(`# Adopting the layered configuration (Forge v${VERSION})`);
      for (const l of lines) out(`  ${l}`);
      out(changes.length ? `Behaviour changes — options this project never set now come from the layers:\n` + changes.map(c => `  - ${c}`).join('\n') : 'No behaviour change: every effective value stays the same.');
      if (flag('dry-run')) { out('\n(dry run — nothing written)'); return; }
      writeJson(CONFIG_FILE, trial);
      appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)', `\n### ${ts()} — Configuration: adopt the layered defaults\n- Authority: human\n- Decision: forge/config.json keeps only this project's own values; Forge v${VERSION} defaults apply to the rest\n- Changes: ${changes.length ? changes.join('; ') : 'none'}\n`);
      regenDashboard();
      out('\nWritten. forge config show lists every value and where it comes from.');
    } else if (action === 'profile') {
      const name = argv[2] && !String(argv[2]).startsWith('--') ? argv[2] : null;
      if (!name) {
        out(`# Profiles — chosen: ${raw.profile || 'none'} · in effect: ${raw.defaults ? raw.defaults.profile || 'none' : '(project not layered yet)'}`);
        for (const [k, p] of Object.entries(PROFILES)) {
          out(`\n  ${k} — ${p.what}`);
          for (const [ok, ov] of Object.entries(flatOptions(p.options))) out(`    options.${ok} = ${ov}`);
        }
        out(`\nforge config profile fast|thorough|none [--now --reason ".."] · per milestone: forge milestone update <m> --profile fast|thorough|none`);
        return;
      }
      if (name !== 'none' && !PROFILES[name]) die(`Unknown profile '${name}'. Profiles: ${Object.keys(PROFILES).join(', ')}, none`);
      const prof = name === 'none' ? null : name;
      const now = flag('now');
      if (!raw.defaults) die('Refused: this project does not follow the layered defaults yet — a profile is one of those layers. Adopt first: forge config adopt   (--dry-run previews it)');
      raw.profile = prof;
      // values set by hand (project or machine) win over a profile — say which ones block it
      const src = optionSources(raw, { profile: prof }) || {};
      const blocked = prof ? Object.keys(flatOptions(PROFILES[prof].options)).filter(k => src[k] && (src[k].layer === 'project' || src[k].layer === 'machine') && !sameVal(src[k].value, flatOptions(PROFILES[prof].options)[k])) : [];
      const clearing = flag('clear') ? blocked.filter(k => src[k].layer === 'project') : [];
      if (clearing.length && !(flag('now') && opt('reason')))
        die(`Refused: --clear drops ${clearing.map(k => `options.${k} = ${src[k].value}`).join(', ')} at once — that changes this milestone's configuration.\n` +
            `Do it with the profile, now: forge config profile ${name} --clear --now --reason "..."   ·   or keep them and let the profile apply around them: forge config profile ${name}`);
      const cleared = clearing.map(k => `options.${k} = ${src[k].value}`);
      if (clearing.length) {
        for (const k of clearing) {
          if (k.startsWith('models.')) { if (raw.options.models) { delete raw.options.models[k.slice(7)]; if (!Object.keys(raw.options.models).length) delete raw.options.models; } } else delete raw.options[k];
          if (raw.provenance) delete raw.provenance[`options.${k}`];
        }
      }
      if (now && !opt('reason')) die('Refused: a profile change mid-milestone needs --reason "..." (the milestone\'s numbers then mix two configurations).');
      if (now) raw.defaults = Object.assign({}, raw.defaults, { profile: prof, ts: ts() });
      writeJson(CONFIG_FILE, raw);
      // the running milestone records the switch, so defects found later are not credited to one profile alone
      let switchedIn = null;
      if (now && raw.defaults.milestone) {
        const w = loadWork(); const mm = (w.milestones || {})[raw.defaults.milestone];
        if (mm && mm.config && !milestoneComplete(w, raw.defaults.milestone)) {
          (mm.config.switches = mm.config.switches || []).push({ ts: ts(), from: mm.config.switches && mm.config.switches.length ? mm.config.switches[mm.config.switches.length - 1].to : (mm.config.profile || null), to: prof, reason: opt('reason') });
          saveWork(w); switchedIn = raw.defaults.milestone;
        }
      }
      appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)', `\n### ${ts()} — Configuration: profile ${prof || 'none'}\n- Authority: human\n- Decision: profile ${prof || 'none'}${now ? `, from now${switchedIn ? ` (milestone ${switchedIn} now runs mixed)` : ''}` : ', from the next milestone\'s first task start'}${cleared.length ? `; dropped this project's own ${cleared.join(', ')}` : ''}\n- Why: ${opt('reason') || '—'}\n`);
      regenDashboard();
      out(`Profile ${prof || 'none'} chosen — ${now ? 'in effect now' : 'it applies at the next milestone\'s first task start (forge config profile ' + (prof || 'none') + ' --now --reason ".." to apply it mid-milestone)'}.`);
      if (cleared.length) out(`Dropped this project's own ${cleared.join(', ')} (recorded in forge/decisions.md).`);
      const still = flag('clear') ? blocked.filter(k => src[k].layer === 'machine') : blocked;
      if (still.length) out(`Your own values win over the profile for: ${still.map(k => `options.${k} = ${src[k].value} (${src[k].label})`).join(', ')}.\n` +
        (flag('clear') ? `Machine defaults: forge config unset options.<key> --global` : `Let the profile set them: forge config profile ${prof} --clear   (drops these project values)`));
    } else die('Usage: forge config get [path] [--own] | set <path> <value> [--reason ..] | unset <path> | reset <path>|--all | show | adopt [--dry-run] | profile [fast|thorough|none] [--now --reason ..] [--clear]');
  },

  // -- preflight --------------------------------------------------------------
  preflight() {
    const cfg = loadConfig();
    const full = flag('full');
    const results = [];
    const check = (name, ok, note, severity = 'mandatory') =>
      results.push({ name, ok, note, severity });

    // node version — README requires >= 18
    const major = parseInt(process.version.slice(1), 10);
    check('node', major >= 18, `${process.version}${major >= 18 ? '' : ' — Forge requires Node >= 18'}`);

    // git — mandatory always
    const git = run('git rev-parse --is-inside-work-tree', { timeout: 10000 });
    check('git', git.exit === 0, git.exit === 0 ? 'repo ok' : 'not a git repository — Forge requires git for recovery and baselines');

    // config / phase
    if (!cfg) {
      check('forge config', false, "no forge/config.json — run 'forge init' (fine if you are only exploring)", 'optional');
    } else {
      check('forge config', true, `phase: ${cfg.phase}`);
      // verification commands — mandatory in build phase
      const cmds = Object.entries(cfg.verify || {});
      if (cfg.phase === 'build') {
        check('verification commands', cmds.length > 0,
          cmds.length ? cmds.map(([k, v]) => `${k}: ${v}`).join(' | ')
                      : 'build phase requires at least one verify command (set via: forge config set verify.test "<cmd>")');
        if (full && cmds.length) {
          for (const [k, cmd] of cmds) {
            const r = run(cmd);
            check(`verify.${k} runs`, r.exit === 0, r.exit === 0 ? 'green' : `exit ${r.exit} — record as pre-existing failure or fix before relying on this gate`, 'warning');
          }
        }
        // v0.22.2: a slow lane in verify.* runs on every task — the gate tier exists for it
        if (cmds.length) {
          const sl = slowLanes(cfg, readJson(WORK_FILE, { items: {}, order: [] }));
          const gk = Object.keys(gateCmds(cfg));
          check('verification tiers', sl.length === 0,
            sl.length ? sl.map(x => slowLaneLine(cfg, x)).join(' | ') : `verify.* fast (${cmds.map(([k]) => k).join(', ')})${gk.length ? ` · gate.* at the milestone (${gk.join(', ')})${fullVerifyEvery(cfg) ? ` and every ${fullVerifyEvery(cfg)} task(s)` : ' only — set options.fullVerifyEvery 3 to catch a cross-task regression earlier'}` : ' · no gate lanes'}`, 'warning');
        }
        // v0.13: the architecture / screens views are only honest when items are tagged
        {
          const wPf = readJson(WORK_FILE, { items: {}, order: [] });
          const untaggedPf = wPf.order.filter(id => !wPf.items[id].component && wPf.items[id].status !== 'CANCELLED').length;
          if (wPf.order.length)
            check('component map', untaggedPf === 0,
              untaggedPf ? `${untaggedPf} work item(s) not tagged to a screen, architecture part or tag — the dashboard cannot place them (forge task update <id> --component <c>)` : 'all items tagged', 'warning');
        }
        // v0.16.2: a milestone is named after the feature it enables
        {
          const wPf2 = readJson(WORK_FILE, { items: {}, order: [] });
          const seqPf = milestoneSeq(wPf2);
          const unnamedPf = seqPf.filter(m => !milestoneName(wPf2, m));
          if (seqPf.length)
            check('milestone names', unnamedPf.length === 0,
              unnamedPf.length ? `${unnamedPf.length} milestone(s) unnamed (${unnamedPf.slice(0, 6).join(', ')}${unnamedPf.length > 6 ? ', …' : ''}) — name each after the feature it enables: forge milestone update <id> --name "..."` : 'all milestones named', 'warning');
        }
        // v0.17: per-milestone git flow readiness
        if (perMilestone(cfg)) {
          const gc = gitCfg(cfg);
          check('git flow: base branch', !!gc.base,
            gc.base ? `per-milestone · base ${gc.base} · branches ${gc.pattern}` : `Forge's default flow since v0.17 is one branch + one PR per milestone. Confirm the base branch: forge config set options.baseBranch <branch> (opt out: forge config set options.integration manual --reason "...")`, 'decision');
          check('git flow: remote', hasRemote(cfg), hasRemote(cfg) ? `${gc.remote}` : `no '${gc.remote}' remote — item commits stay local and ship cannot open a PR`, 'warning');
          const ghOk = spawnSync(process.env.FORGE_GH || 'gh', ['--version'], { encoding: 'utf8' }).status === 0;
          check('git flow: gh', ghOk, ghOk ? 'available' : `GitHub CLI not found — 'forge milestone ship' needs it (gh auth login)`, 'warning');
          const tracked = gitx(['ls-files', '--', ...FORGE_GENERATED]).out.split('\n').filter(Boolean);
          check('git flow: generated files', tracked.length === 0,
            tracked.length ? `${tracked.length} generated Forge file(s) are tracked (${tracked.join(', ')}) — they change on every command and conflict on every merge. Untrack them (git rm --cached <files>) and add them to .gitignore` : 'none tracked', 'warning');
          const staleP = staleStateProblems();
          check('git flow: append-only history', staleP.length === 0, staleP.length ? staleP.join(' | ') + ' — task done will refuse to commit' : 'working tree extends HEAD', 'warning');
        }
        // v0.8: deterministic security scanning belongs in the verify path
        if ((cfg.options || {}).security !== 'off')
          check('security check', !!(cfg.verify || {}).security,
            (cfg.verify || {}).security ? `security: ${cfg.verify.security}` :
            'no verify.security command — add a scanner (e.g. gitleaks/semgrep/npm audit): forge config set verify.security "<cmd>". It runs inside every task verify. (Disable: forge config set options.security off)',
            'warning');
        // v0.26: the blocking machine checks belong in CI, where they cost Forge's loop nothing
        try {
          const ci = ciChecksState(PROJECT);
          if (ci.workflows.length) {
            const miss = ci.missing.filter(k => k !== 'findings');
            check('ci checks', !miss.length, miss.length ? `${ciChecksLine(ci)} — add them: forge ci checks --write` : ciChecksLine(ci) + (ci.missing.includes('findings') ? ' (findings for the hardening milestone: forge ci checks --write)' : ''), 'warning');
            // v0.30: what the git flow costs in CI runs
            if (perMilestone(cfg) && hasRemote(cfg)) {
              const wP = readJson(WORK_FILE, null); if (wP) ensureMilestones(wP);
              const rr = ciRunsReport(PROJECT, cfg, wP);
              check('ci runs', !rr.perTask || !rr.onMilestonePush.length,
                rr.perTask && rr.onMilestonePush.length ? `${rr.onMilestonePush.join(', ')} run on every task push (options.push ${rr.push}: ${rr.why}) — forge ci runs` :
                `task commits ${rr.perTask ? 'pushed as they close (no workflow listens)' : `stay local until forge milestone ship (${rr.why})`}${rr.twiceAtShip.length ? ` · ${rr.twiceAtShip.join(', ')} run twice at ship — forge ci runs` : ''}`, 'warning');
            }
          }
        } catch (_) { }
      } else {
        check('verification commands', true, 'spec phase — not required yet', 'optional');
      }

      // graphify — optional enhancer with recorded user choice
      const g = run('graphify --version', { timeout: 15000 });
      const choice = (cfg.options || {}).graphify || 'unset';
      if (g.exit === 0) {
        check('graphify', true, `available (${g.tail.split('\n')[0]})`, 'optional');
        // v0.20.1: installed is not used — the graph must exist, be current, ignored, and wired into Claude Code
        if (choice === 'use') {
          const gs = graphifyStatus(cfg);
          const gp = graphifyProblems(gs);
          check('graphify graph', !gp.length, gp.length ? gp.map(x => `${x.what} → ${x.fix}`).join(' | ') : `built ${new Date(gs.builtMs).toISOString().slice(0, 16).replace('T', ' ')} · ${gs.sizeKB} KB · rebuilt on commit · Claude Code integration in place`, 'warning');
        }
      }
      else if (choice === 'skip') check('graphify', true, 'not installed — user chose to proceed without (degraded orientation: Explorer agents)', 'optional');
      else if (choice === 'use') check('graphify', false, 'configured for use but not installed — install it, or run: forge config set options.graphify skip', 'warning');
      else check('graphify', false, 'ASK_USER: not installed and no choice recorded. Ask the user: install Graphify (recommended) or proceed without? Record with: forge config set options.graphify use|skip', 'decision');

      // playwright — only if project declares a web surface
      if ((cfg.options || {}).web === true) {
        const p = run('npx --no-install playwright --version', { timeout: 30000 });
        check('playwright', p.exit === 0,
          p.exit === 0 ? 'available' : 'web project without Playwright — E2E acceptance criteria cannot be machine-verified (degraded: manual milestone checks)', 'warning');
        for (const n of e2eHarnessNotes(PROJECT)) check('e2e harness', false, n, 'warning'); // v0.30
      }
    }

    writeJson(PREFLIGHT_FILE, { ts: ts(), results });
    regenDashboard();
    const mandatoryFailed = results.filter(r => !r.ok && r.severity === 'mandatory');
    const decisions = results.filter(r => !r.ok && r.severity === 'decision');
    for (const r of results) out(`${r.ok ? 'OK  ' : (r.severity === 'mandatory' ? 'FAIL' : 'WARN')}  ${r.name}: ${r.note}`);
    if (decisions.length) out('\nUser decision needed before build phase — see ASK_USER items above.');
    if (mandatoryFailed.length) die('\nPreflight failed on mandatory checks. Build work is blocked until resolved.');
    out('\nPreflight passed' + (results.some(r => !r.ok) ? ' (with warnings/decisions recorded).' : '.'));
  },

  // -- task -----------------------------------------------------------------
  task() {
    const sub = argv[1];
    const w = loadWork();

    if (sub === 'add') {
      let item;
      if (opt('json')) item = JSON.parse(opt('json'));
      else {
        item = {
          id: opt('id'), title: opt('title') || '', objective: opt('objective') || '',
          milestone: opt('milestone') || null,
          deps: (opt('deps') || '').split(',').map(s => s.trim()).filter(Boolean),
          criteria: optAll('criterion').map(c => {
            const [desc, check] = c.split('::');
            return { desc: desc.trim(), check: (check || '').trim() || null };
          }),
          scope: { allowed: (opt('allowed') || '').split(',').map(s => s.trim()).filter(Boolean),
                   forbidden: (opt('forbidden') || '').split(',').map(s => s.trim()).filter(Boolean) }
        };
      }
      if (!item.id) die('Work item needs an --id');
      if (w.items[item.id]) die(`Work item '${item.id}' already exists (add is not an update).`);
      // v0.22: where the task came from. A planned item needs nothing; a split, a review finding,
      // a discovery or a human request is tagged, and splits/review fixes name their parent.
      const origin = opt('origin') || item.origin || null;
      const parentId = opt('parent') || item.parent || null;
      if (origin && !ORIGINS.includes(origin)) die(`--origin must be one of ${ORIGINS.join('|')}.`);
      let parent = null;
      if (parentId) {
        parent = w.items[parentId];
        if (!parent) die(`--parent '${parentId}' is not a work item.`);
        if (!origin) die(`--parent needs --origin split|review|discovery|human (what made this task necessary).`);
        // depth 1: a fix task's own findings fold into it — they do not spawn grandchildren
        if (origin === 'review' && parent.origin === 'review' && parent.parent)
          die(`Refused: '${parentId}' is itself a review fix for '${parent.parent}'. Findings on a fix task fold INTO it (forge task update ${parentId} --criterion-add "…::check" --reason "review finding") or, when it is already DONE, into a new fix task of the reviewed task (at most ${maxCriteria(loadConfig() || {})} criteria) — never a chain of fixes, never criteria appended to an unrelated later task.`);
      }
      if (['split', 'review'].includes(origin || '') && !parentId) die(`--origin ${origin} needs --parent <id> (the task it was carved from, or whose review found it).`);
      w.items[item.id] = Object.assign({
        title: '', objective: '', milestone: null, deps: [], criteria: [],
        scope: { allowed: [], forbidden: [] },
        component: opt('component') || null,
        domains: opt('domain') ? String(opt('domain')).split(',').map(x => x.trim().toLowerCase()).filter(Boolean) : undefined, // v0.21: packs + high-risk
        mock: opt('mock') || null, // v0.14: the approved mock this screen item is bound to (spec/mocks/...)
        status: 'TODO', attempts: [], verifications: [], history: [],
        preState: null, startTree: null,
        blockReason: null, cancelReason: null, created: ts(), updated: ts()
      }, item, { status: 'TODO', origin: origin || undefined, parent: parentId || undefined });
      w.order.push(item.id);
      // v0.22: a child task sits right after its parent (and the parent's earlier children) in the plan,
      // unless the caller gave its own position later with task move
      let placed = null;
      if (parent && w.items[item.id].milestone && parent.milestone === w.items[item.id].milestone) {
        ensureMilestones(w); ensureTaskOrder(w, parent.milestone);
        const mr = w.milestones[parent.milestone];
        const ord = mr.taskOrder.filter(x => x !== item.id);
        let at = ord.indexOf(parent.id);
        if (at >= 0) {
          while (at + 1 < ord.length && w.items[ord[at + 1]] && w.items[ord[at + 1]].parent === parent.id) at++;
          ord.splice(at + 1, 0, item.id);
          mr.taskOrder = ord; placed = ord[at];
          (w.items[item.id].history = w.items[item.id].history || []).push({ ts: ts(), change: `task order: after ${placed}`, reason: `${origin} of ${parent.id}` });
        }
      }
      saveWork(w);
      // v0.10: auto-register unknown components so the map never lies by omission
      // v0.19: an unknown tag becomes a plain tag — screens and architecture parts are declared on purpose
      if (w.items[item.id].component) {
        const comps = loadComps();
        if (!tagRef(comps, w.items[item.id].component)) {
          comps.tags[w.items[item.id].component] = { id: w.items[item.id].component, name: w.items[item.id].component, kind: 'unspecified', created: ts() };
          saveComps(comps);
          regenDashboard();
        }
      }
      out(`Created ${item.id}: ${item.title}${origin ? `  [origin: ${origin}${parentId ? ` of ${parentId}` : ''}${placed ? `, placed after ${placed}` : ''}]` : ''}`);
      // v0.22: a task added to a milestone that has already started is new work the plan did not show —
      // say where it came from, so planned vs discovered stays honest
      if (!origin) {
        const mAdd = w.items[item.id].milestone;
        if (mAdd && w.order.some(id2 => id2 !== item.id && w.items[id2].milestone === mAdd && itemStarted(w.items[id2])))
          out(`ORIGIN WARNING: '${item.id}' joins a milestone that has already started with no --origin. Tag it (split|review|discovery|human, with --parent for a split or a review fix): forge task update ${item.id} --origin <o> [--parent <id>]`);
      }
      {
        const mr = (w.milestones || {})[w.items[item.id].milestone];
        if (mr && mr.unnamed && !w.order.some(id2 => id2 !== item.id && w.items[id2].milestone === mr.id))
          out(`NOTE: milestone '${mr.id}' was not registered — created UNNAMED. Name it after the feature it enables:\n` +
              `  forge milestone update ${mr.id} --name "<what a user can do when it ships>" --demo "<how to try it>"`);
        for (const v of milestoneOrderViolations(w, ensureMilestones(w)).filter(v => v.item === item.id))
          out(`MILESTONE-ORDER WARNING: '${item.id}' (${v.itemM}) depends on '${v.dep}', which sits in a LATER milestone (${v.depM}) — it cannot start until that gate. Move one of them.`);
      }
      if (!w.items[item.id].component)
        out(`WARNING: '${item.id}' has no --component tag — the dashboard cannot place it on a screen or architecture part. Tag it: forge task update ${item.id} --component <id>`);
      for (const wmsg of itemShapeWarnings(w.items[item.id])) out(`ITEM-SHAPE WARNING: ${wmsg}`);

    } else if (sub === 'list') {
      const filter = opt('status');
      // v0.18: plan order — milestone sequence, then each milestone's task order — with labels
      ensureMilestones(w);
      const labs = computeLabels(w);
      const planOrder = [...w.milestoneOrder.flatMap(m => milestoneDisplayOrder(w, m)), ...w.order.filter(id => !w.items[id].milestone)];
      for (const id of planOrder) {
        const t = w.items[id];
        if (filter && t.status !== filter) continue;
        const noScope = !((t.scope || {}).allowed || []).length;
        const ready = t.status === 'TODO' && depsSatisfied(w, t).length === 0 && t.criteria.length > 0 && !noScope;
        // v0.13: thin backlog items are legitimate — warn only where the work is live (active milestone or unmilestoned)
        const actM = activeMilestone(w);
        const warnScope = noScope && !['DONE', 'CANCELLED'].includes(t.status) && (!t.milestone || t.milestone === actM);
        out(`${t.status.padEnd(11)} ${(labs.item[id] || '').padEnd(9)} ${id.padEnd(8)} ${t.title}${ready ? '  [READY]' : ''}` +
            (t.origin && t.origin !== 'plan' ? `  [${t.origin}${t.parent ? ` of ${t.parent}` : ''}]` : '') +
            (warnScope ? '  [NO SCOPE — start will refuse]' : '') +
            (t.deps.length ? `  deps: ${t.deps.join(',')}` : '') +
            (failedAttempts(t) ? `  failed-attempts: ${failedAttempts(t)}` : ''));
      }

    } else if (sub === 'show') {
      out(JSON.stringify(getItem(w, argv[2]), null, 2));

    } else if (sub === 'start') {
      // v0.18: no id → the next READY task in plan order (milestone sequence, then task order)
      let pickedNext = false;
      if (!argv[2] || String(argv[2]).startsWith('--')) {
        const nx = nextReady(w, loadConfig() || {});
        if (!nx) die(`Nothing READY in plan order. See: forge task list`);
        argv.splice(2, 0, nx.id); pickedNext = true;
      }
      const item = getItem(w, argv[2]);
      if (!pickedNext && item.milestone && isReady(w, item) && !opt('reason')) {
        const ord = milestoneDisplayOrder(w, item.milestone);
        const earlier = ord.slice(0, ord.indexOf(item.id)).filter(id => isReady(w, w.items[id]));
        if (earlier.length)
          die(`Refused: '${item.id}' is not next in plan order — READY before it in '${item.milestone}': ${earlier.slice(0, 6).join(', ')}.\n` +
              `Work follows the plan's order. Start the next one (forge task start), reorder deliberately\n` +
              `(forge task move ${item.id} --before ${earlier[0]} --reason "..."), or record why: forge task start ${item.id} --reason "..."`);
      }
      // 1.1/F3: an in-flight item must be resolved before any re-start — no silent re-dispatch
      if (item.status === 'IN_PROGRESS')
        die(`Refused: '${item.id}' is already IN_PROGRESS. Resolve the current attempt first:\n` +
            `  forge task fail ${item.id} --note "<root-cause diagnosis>"   (counts toward escalation)\n` +
            `  forge task block ${item.id} --reason "..."\n` +
            `  forge task verify ${item.id} && forge task done ${item.id}`);
      if (!['TODO', 'BLOCKED'].includes(item.status))
        die(`Cannot start '${item.id}' from status ${item.status}.`);
      if (item.criteria.length === 0)
        die(`Refused: '${item.id}' has no acceptance criteria. A work item without criteria cannot be verified, so it cannot be started.\n` +
            `Add criteria first (task update ${item.id} --criterion-add "desc::check-command").`);
      const missing = depsSatisfied(w, item);
      if (missing.length)
        die(`Refused: '${item.id}' has unfinished dependencies: ${missing.join(', ')}.\n` +
            `(A CANCELLED dependency must be dropped or re-pointed: forge task update ${item.id} --deps ...)`);
      const gateMsg = milestoneGateBlock(w, loadConfig(), item.milestone);
      if (gateMsg) die(`Refused: ${gateMsg}`);
      // v0.17: per-milestone git flow — work happens on the milestone's branch
      let ownBranchStart = null;
      {
        const cfgG = loadConfig() || {};
        if (perMilestone(cfgG) && item.milestone) {
          const gc = gitCfg(cfgG);
          if (!gc.base)
            die(`Refused: the per-milestone git flow needs a base branch (Forge's default flow since v0.17).\n` +
                `  forge config set options.baseBranch <branch>     (e.g. staging or develop — never production)\n` +
                `Opting out is a human decision: forge config set options.integration manual --reason "..."`);
          const mb = milestoneBranch(cfgG, item.milestone);
          const cur = currentBranch();
          if (flag('own-branch')) {
            if (!opt('reason')) die(`--own-branch requires --reason "..." — an item off the milestone branch is a recorded human decision.`);
            const others = w.order.filter(id2 => id2 !== item.id && w.items[id2].status === 'IN_PROGRESS');
            if (others.length) die(`Refused: --own-branch switches the working tree; finish the in-progress item(s) first: ${others.join(', ')}.`);
            if (cur !== mb) die(`Refused: an own-branch item is cut from its milestone branch '${mb}' — you are on '${cur}'.\n  forge milestone branch ${item.milestone}`);
            const ib = itemBranch(item);
            const sw = git(branchExists(ib) ? ['switch', ib] : ['switch', '-c', ib]);
            if (sw.code !== 0) die(`Refused: could not switch to '${ib}': ${sw.err}`);
            ownBranchStart = { branch: ib, from: mb, reason: opt('reason'), ts: ts() };
          } else {
            const expected = (item.ownBranch && item.ownBranch.branch) || mb;
            if (cur !== expected)
              die(`Refused: '${item.id}' belongs to milestone '${item.milestone}', built on branch '${expected}' — you are on '${cur}'.\n` +
                  (expected === mb ? `  forge milestone branch ${item.milestone}     (creates it from '${gc.base}' or switches to it)` : `  git switch ${expected}`));
          }
        }
      }
      // v0.12: scope is part of the item's definition — no declared file scope, no start.
      // Field evidence (an 87-item project): scope derived only into brief prose is unenforceable.
      if (!(item.scope.allowed || []).length) {
        if (flag('whole-tree')) {
          if (!opt('reason')) die(`--whole-tree requires --reason "..." — a deliberately unbounded item is recorded, and it is serial by nature (its scope overlaps everything).`);
          item.scope.allowed = ['**'];
          (item.history = item.history || []).push({ ts: ts(), change: `scope.allowed = ['**'] (whole tree, at start)`, reason: opt('reason') });
        } else {
          die(`Refused: '${item.id}' has no allowed file scope (scope.allowed is empty).\n` +
              `Scope is what bounds the work and makes the guard (and any parallelism) real — derive it from the\n` +
              `dependency closure and record it BEFORE starting:\n` +
              `  forge task update ${item.id} --allowed "src/feature/,src/shared/types.ts"\n` +
              `Genuinely whole-tree work (rare): forge task start ${item.id} --whole-tree --reason "..."`);
        }
      }
      // v0.12: concurrency cap (options.concurrency, default 1 = serial) + disjoint-scope check.
      // What used to be convention ("one item in flight") is now a gate.
      {
        const cfgC = loadConfig() || {};
        const cap = parseInt((cfgC.options || {}).concurrency, 10) || 1;
        const others = w.order.filter(id2 => id2 !== item.id && w.items[id2].status === 'IN_PROGRESS');
        if (others.length >= cap)
          die(`Refused: concurrency cap reached — ${others.length} item(s) already IN_PROGRESS (options.concurrency=${cap}): ${others.join(', ')}.\n` +
              `Resolve one first (done / fail / block), or raise the cap deliberately:\n` +
              `  forge config set options.concurrency ${cap + 1}\n` +
              `(Parallel dispatch is only safe with disjoint scopes and the OPERATING.md parallel-dispatch rules.)`);
        for (const id2 of others) {
          const clash = scopesOverlap(item.scope.allowed, (w.items[id2].scope || {}).allowed || []);
          if (clash)
            die(`Refused: '${item.id}' overlaps the scope of in-progress item '${id2}' (${clash}).\n` +
                `Two concurrent workers writing the same territory race each other and contaminate each other's evidence.\n` +
                `Serialize them, or narrow one scope: forge task update ${item.id} --allowed "..."`);
        }
      }
      // v0.23: plan-time size check — at the milestone's first start every TODO task must fit (one surface per task,
      // <= maxCriteria); afterwards the task being started must. options.planCheck refuse (default) | warn | off.
      {
        const cfgP = loadConfig() || {};
        const mode = planCheckMode(cfgP);
        if (mode !== 'off' && item.milestone) {
          const first = !milestoneFirstStart(w, item.milestone);
          const rows = first ? planCheckReport(w, cfgP, item.milestone) : (sizeProblems(cfgP, item).length ? [{ id: item.id, title: item.title, problems: sizeProblems(cfgP, item), surfaces: itemSurfaces(item) }] : []);
          if (rows.length) {
            const msg = `${first ? `Milestone '${item.milestone}' is starting and ${rows.length} task(s) are bigger than one task` : `'${item.id}' is bigger than one task`}:\n` +
              rows.map(r => `  - ${r.id}: ${r.problems.join('; ')}`).join('\n') +
              `\nSplit them before work starts — a Sonnet planner does it: forge milestone check ${item.milestone} --brief prints its brief\n` +
              `(dispatch forge-planner, review forge/context/plan-${item.milestone}.md, run the commands). Splits made before the milestone's first start count as planned.`;
            const sizeReason = opt('size-reason');
            if (mode === 'refuse' && !sizeReason) die(`Refused: ${msg}\nIf it genuinely cannot split: forge task start ${item.id} --size-reason "<why>" (recorded).`);
            out(`PLAN-CHECK ${mode === 'refuse' ? 'OVERRIDDEN (reason recorded)' : 'WARNING'}: ${msg}`);
            if (sizeReason && mode === 'refuse') (w.milestones[item.milestone].planCheckWaived = w.milestones[item.milestone].planCheckWaived || []).push({ ts: ts(), item: item.id, reason: sizeReason });
          }
        }
      }
      // v0.23: the milestone's first start is recorded once (moving a started task in or out does not change it)
      let boundary = null;
      if (item.milestone && w.milestones[item.milestone] && !w.milestones[item.milestone].firstStart) {
        const prior = milestoneFirstStart(w, item.milestone); // a milestone started before v0.23 has attempts but no record
        w.milestones[item.milestone].firstStart = prior || ts();
        // v0.24: the milestone boundary — the installed Forge's defaults and the milestone's profile take effect here,
        // for this start's own checks too; a start refused after this point puts the file back as it was
        if (!prior) {
          boundary = applyBoundary(w, item.milestone);
          if (boundary.previous) { const prev = boundary.previous;
            process.on('exit', code => { if (code !== 0 && !boundary.committed) { try { writeJson(CONFIG_FILE, prev); } catch (_) { /* best effort */ } } }); }
        }
      } else if (!item.milestone && !w.order.some(id => id !== item.id && w.items[id].status === 'IN_PROGRESS')) {
        // v0.24: a task outside any milestone, with nothing else in progress, is the boundary for projects that use none
        const rawB = loadProjectConfig();
        if (rawB && rawB.defaults && (cmpVer(rawB.defaults.version, VERSION) !== 0 || (rawB.profile || null) !== (rawB.defaults.profile || null))) {
          boundary = applyBoundary(w, null);
          if (boundary.previous) { const prev = boundary.previous;
            process.on('exit', code => { if (code !== 0 && !boundary.committed) { try { writeJson(CONFIG_FILE, prev); } catch (_) { /* best effort */ } } }); }
        }
      }
      // v0.21 (C1): oversized tasks are refused, not warned. Field evidence: the six 4wines items with
      // 8–12 criteria went 1/6 first-pass; items with 1–3 criteria went 94%. The warning was overridden every time.
      const shapeReason = (sw(loadConfig(), 'itemShape') === 'refuse' && (item.criteria || []).length > 6) ? opt('reason') : null;
      if (sw(loadConfig(), 'itemShape') === 'refuse' && (item.criteria || []).length > 6 && !opt('reason'))
        die(`Refused: '${item.id}' has ${item.criteria.length} acceptance criteria (limit 6, options.itemShape=refuse).\n` +
            `Oversized tasks fail far more often (8–12 criteria: 1 in 6 passed first time; 1–3 criteria: 94%). Split it SIDE BY SIDE —\n` +
            `sibling tasks that can run in parallel, each with its own criteria and scope — not into a chain:\n` +
            `  forge task add --id ${item.id}b --title "…" --milestone ${item.milestone || '<m>'} --criterion "…::check" --allowed "…"\n` +
            `If it genuinely cannot split: forge task start ${item.id} --reason "<why it cannot split>" (recorded on the attempt).`);
      const fails = failedAttempts(item);
      if (fails >= 2 && !opt('escalate'))
        die(`Refused: '${item.id}' has failed ${fails} attempts. A third identical attempt is not allowed.\n` +
            `Escalate explicitly: forge task start ${item.id} --escalate <stronger-model|decompose|self|revisit-criteria> --note "what changes this time"`);
      // 1.2/F5: red-first — record each criterion check's pre-work result
      if (ownBranchStart) {
        item.ownBranch = ownBranchStart;
        appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)',
          `\n### ${ts()} — '${item.id}' built on its own branch\n- Authority: human\n- Decision: ${ownBranchStart.branch}, cut from ${ownBranchStart.from}; merges back into ${ownBranchStart.from} (never straight into the base branch)\n- Why: ${ownBranchStart.reason}\n`);
      }
      // v0.22.1: red-first checks are capped (options.redFirstTimeoutSec, default 120) — a criterion that is
      // the whole e2e lane took 3.5 minutes before any work started; a timed-out check is 'not run', never green
      // v0.23: red-first proves a check can fail. A regression guard is expected green, and a spec the worker has
      // not written yet cannot run — both are skipped (options.redFirst smart, the default; 'all' runs every one).
      const cfgRF = loadConfig();
      // v0.23.2: a RESTART (after a failed attempt or an unblock) keeps the first start's red-first record and tree.
      // Re-running red-first on a tree that already holds attempt 1's work made every check green "before work",
      // and done refused the task (cisc 06-design-system-9e, 12 Oct: blocked 2 h for a hand repair). Only criteria
      // added since the first start are run now.
      const priorPre = item.attempts.some(a => a.outcome === 'started') && Array.isArray(item.preState) ? item.preState : null;
      item.preState = item.criteria.map(c => {
        if (!c.check) return null;
        const old = priorPre && priorPre.find(p => p && p.desc === c.desc);
        if (old) return old;
        const skip = redFirstSkip(cfgRF, c); if (skip) return { desc: c.desc, exit: null, skipped: skip };
        const r = run(c.check, { timeout: redFirstTimeoutMs(cfgRF) }); return { desc: c.desc, exit: r.exit === -1 ? null : r.exit, timedOut: r.exit === -1 || undefined, addedAfterStart: priorPre ? true : undefined };
      });
      if (!(priorPre && item.startTree)) item.startTree = treeState();
      // v0.16.2: HEAD at the first start — the lower bound of this item's commit range
      if (!item.commitBase) item.commitBase = gitHead();
      const alreadyGreen = item.preState.filter(p => p && p.exit === 0);
      const slowChecks = item.preState.filter(p => p && p.timedOut);
      const skippedRF = item.preState.filter(p => p && p.skipped);
      item.status = 'IN_PROGRESS';
      item.blockReason = null;
      item.attempts.push({ ts: ts(), outcome: 'started', escalation: opt('escalate') || null, note: opt('note') || null, agent: opt('agent') || null, outOfOrder: (!pickedNext && opt('reason')) ? opt('reason') : undefined, shapeReason: shapeReason || undefined });
      item.updated = ts();
      if (item.milestone) freezeLabels(w); // v0.18: the version label freezes when work starts
      // v0.25: owner notes for this task, or for whichever task starts next, are taken into its brief
      const notesTaken = (w.notes || []).filter(x => !x.consumedBy && (x.for === item.id || x.for === 'next'));
      for (const x of notesTaken) { x.consumedBy = item.id; x.consumedAt = ts(); }
      saveWork(w);
      if (boundary) {
        boundary.committed = true;
        if (boundary.lines.length) {
          const where = item.milestone ? `milestone ${item.milestone}` : `task ${item.id} (no milestone, nothing else in progress)`;
          out(`CONFIGURATION for ${where}:\n` + boundary.lines.map(l => `  - ${l}`).join('\n'));
          appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)', `\n### ${ts()} — Configuration at ${item.milestone ? `milestone ${item.milestone}'s first start` : `the start of ${item.id}`}\n- Authority: forge (boundary)\n- Changes: ${boundary.lines.join('; ')}\n`);
        }
      }
      out(`${item.id}${item.label ? ` (${item.label})` : ''} → IN_PROGRESS${opt('escalate') ? ` (escalation: ${opt('escalate')})` : ''}`);
      if (notesTaken.length) out(`OWNER NOTES for this task (${notesTaken.length}), included in its brief (forge brief ${item.id}):\n` + notesTaken.map(x => `  - ${x.text}`).join('\n'));
      // v0.21 (C9): a high-risk task gets an architect's design note BEFORE its first worker dispatch
      if (sw(loadConfig(), 'architectPrepass') === 'high-risk' && isHighRisk(item)
          && !launchesOf(item, /architect/i).length && !(w.dispatchLog || []).some(d => d.item === item.id && /architect/i.test(d.agent || ''))) {
        const am = modelRouting(loadConfig()) === 'fixed' ? modelFor(loadConfig(), 'architect') : 'opus';
        out(`\nHIGH-RISK TASK (${itemDomains(item).filter(d => HIGH_RISK_DOMAINS.includes(d)).join(', ')}) — options.architectPrepass: dispatch forge-architect (${am}) for a design note BEFORE the implementer. Prompt:\n`);
        out([`# Design brief — ${item.id}: ${item.title}`, '',
          `Write a SHORT design note for the implementer (Sonnet) of this high-risk task. Advise; do not implement.`,
          `Objective: ${item.objective || '(see criteria)'}`, `Criteria:`, ...item.criteria.map((c, i) => `${i + 1}. ${c.desc}`),
          `Scope: ${((item.scope || {}).allowed || []).join(', ')}`, '',
          `Cover, in at most a page: the failure classes of every external call and transaction and the distinct handling of each (an unknown outcome is never a known failure); transaction boundaries; the invariants that must hold; what NOT to do.`, '',
          `Record it (Forge writes it into the task's context pack; the next brief includes it):`,
          `  node "${__filename}" context save ${item.id} --section design-note <<'NOTE'`, `  …the note…`, `  NOTE`,
          `Reply with one line: saved.`].join('\n'));
        out(`\nRecord the dispatch: forge task dispatch ${item.id} --agent forge-architect --model ${am}`);
      }
      for (const wmsg of itemShapeWarnings(item)) out(`ITEM-SHAPE WARNING: ${wmsg}`);
      if (slowChecks.length)
        out(`NOTE: ${slowChecks.length} criterion check(s) ran past ${redFirstTimeoutMs(loadConfig()) / 1000}s at start and were cut (options.redFirstTimeoutSec) — recorded as not run, not as green:\n` + slowChecks.map(p => `  - ${p.desc}`).join('\n'));
      if (skippedRF.length)
        out(`Red-first: ${skippedRF.length} check(s) not run at start — ${skippedRF.map(p => p.skipped === 'guard' ? 'regression guard' : 'spec not written yet').filter((x, i, a) => a.indexOf(x) === i).join(', ')} (options.redFirst smart; 'all' runs them).`);
      if (alreadyGreen.length)
        out(`WARNING: ${alreadyGreen.length} criterion check(s) ALREADY PASS before any work:\n` +
            alreadyGreen.map(p => `  - ${p.desc}`).join('\n') +
            `\nEither the item is already satisfied (cancel it with a reason) or these checks are vacuous (fix them: forge task update). 'done' will refuse if nothing changes.`);

    } else if (sub === 'verify') {
      let item = getItem(w, argv[2]);
      const cfg = loadConfig() || { verify: {} };
      // C6: checks run under the verify lock, NOT the state lock
      releaseWorkLock();
      // v0.23.2: a second verify of the SAME task while one runs is refused — it would repeat the same suites and
      // plan its gate lanes from state read before the first one finished (cisc 06-design-system-9f3, 12 Oct: two
      // 10-minute full runs back to back, the second never saw the first fail, so no narrow retry)
      { let h = null; try { h = JSON.parse(fs.readFileSync(VERIFY_LOCK, 'utf8')); } catch (_) { }
        if (h && !h.released && h.item === item.id && pidAlive(h.pid))
          die(`Refused: a verify of ${item.id} is already running (pid ${h.pid}, since ${String(h.ts).slice(11, 19)}). Wait for its result — a second one repeats the same suites.`); }
      acquireVerifyLock(item.id, flag('no-wait'));
      // v0.23.2: plan from the state as it is NOW (a verify that waited on the lock must see the one before it)
      let wV = w;
      { const wFresh = readJson(WORK_FILE, null); if (wFresh && wFresh.items && wFresh.items[item.id]) { wV = wFresh; item = wV.items[item.id]; } }
      const results = [];
      // v0.22.1: verify.* every time; gate.* when --full, after a high-risk task, or every Nth task
      const t0Verify = Date.now();
      // v0.30: what this exact code already passed (options.reuseResults; --fresh runs everything)
      const ctreeBefore = contentTree();
      const prior = priorPasses(wV, ctreeBefore, cfg);
      // v0.23.3: --full when no full is due needs a reason. Field (cisc, 13 Oct morning): 7 of 10 verifies were forced
      // full by habit, ~8 min each, while the tier runs by itself every Nth task and CI runs it on every push.
      if (flag('full') && !opt('reason') && Object.keys(gateCmds(cfg)).length && String(((cfg.options || {}).forcedFull) || 'reason') !== 'free') {
        const due = fullVerifyReason(wV, cfg, item, false);
        const lvF = lastMilestoneVerification(wV, item);
        const red = lvF && lvF.full && !lvF.passed;
        if (!due && !red)
          die(`Refused: no full verification is due for '${item.id}' — the gate lanes run by themselves every options.fullVerifyEvery-th task, after a high-risk task and at the milestone gate, and CI runs them on every push.\n` +
              `Verify without --full. If this task genuinely needs the whole suite now: forge task verify ${item.id} --full --reason "<why>" (recorded).`);
      }
      let fullWhy = fullVerifyReason(wV, cfg, item, flag('full'));
      // v0.23: which gate lanes run. A retry after a failed full runs only the lanes that failed
      // (options.gateRetry, default on); options.fullTier ci lets CI on the milestone branch be the
      // periodic full run (default local). Forced (--full) and high-risk runs are always local and complete.
      const plan = fullPlan(wV, cfg, item, fullWhy, flag('full'), flag('all-lanes'));
      fullWhy = plan.why;
      // v0.30: off a full verify, a fast lane runs the tests the change affects (options.affectedTests); the whole
      // lane runs at every full verify and at the milestone gate
      const aff = !plan.full && affectedApplies(cfg) ? affectedFiles() : null;
      // v0.31: the quick lanes run at once (options.parallelChecks)
      const fastJobs = Object.entries(cfg.verify || {}).map(([k, cmd]) => {
        const tpl = aff && !prior.has(cmd) ? affectedTemplate(cfg, k, cmd) : null;
        if (tpl && aff.files.length && !aff.whole.length && aff.files.length <= AFFECTED_MAX) return { k, cmd: tpl.split('{files}').join(aff.files.map(shq1).join(' ')), affected: true, laneCmd: cmd };
        return { k, cmd, tpl };
      });
      const fastRes = runMany(fastJobs.map(j => j.cmd), cfg, prior);
      fastJobs.forEach((j, i) => {
        const r = fastRes[i];
        if (j.affected) {
          results.push(Object.assign({ kind: `project:${j.k}` }, r, { affected: true, laneCmd: j.laneCmd,
            note: (r.note ? r.note + ' · ' : '') + `tests affected by ${aff.files.length} changed file(s) — the whole lane runs in the milestone's full run` }));
          return;
        }
        if (j.tpl && !r.reused) r.note = (r.note ? r.note + ' · ' : '') + `whole lane: ${aff.whole.length ? `${aff.whole[0]}${aff.whole.length > 1 ? ` (+${aff.whole.length - 1})` : ''} changed — outside what the import graph sees` : aff.files.length ? `${aff.files.length} changed files (over ${AFFECTED_MAX})` : 'no changed code file'}`;
        results.push(Object.assign({ kind: `project:${j.k}` }, r));
      });
      if (plan.ci) results.push(plan.ci);
      for (const k of plan.lanes) {
        const retryCmd = plan.retry ? gateRetryCmd(cfg, k, (plan.failedSpecs || {})[k]) : null;
        const laneOpts = { specs: lanePlaywright(cfg, gateCmds(cfg)[k], true), timeout: gateTimeoutMs(cfg), timeoutKey: 'options.gateTimeoutSec' };
        const r0 = (plan.retry ? run : (c, o) => runOrReuse(prior, c, o))(retryCmd || gateCmds(cfg)[k], laneOpts);
        const r = plan.retry ? r0 : rerunOnce(cfg, r0, x => { const c = gateRetryCmd(cfg, k, x.failedSpecs); return c ? run(c, laneOpts) : null; }); // v0.31
        slowGateNote(cfg, k, r);
        if (plan.retry) { r.retry = true; r.laneCmd = gateCmds(cfg)[k]; r.note = (r.note ? r.note + ' · ' : '') + (retryCmd ? `retry of the failed full: ${retryCmd}` : 'retry of the failed full: the whole lane (no failed spec list)'); }
        results.push(Object.assign({ kind: `gate:${k}` }, r));
      }
      for (const c of item.criteria) {
        if (!c.check) continue;
        // v0.23: a criterion that is a subset of an e2e gate lane that just passed in this verify is covered by it
        const cover = coveringLane(cfg, c.check, results);
        if (cover) { results.push({ kind: `criterion: ${c.desc}`, cmd: c.check, exit: 0, tail: '', ms: 0, covered: cover, note: `covered by gate:${cover} (passed in this verify)` }); continue; }
        if ((((cfg || {}).options) || {}).gateCovers !== false && coveredBySegments(c.check, results)) { results.push({ kind: `criterion: ${c.desc}`, cmd: c.check, exit: 0, tail: '', ms: 0, covered: 'lanes', note: 'covered: every command in it ran and passed as a lane of this verify' }); continue; }
        results.push(Object.assign({ kind: `criterion: ${c.desc}` }, rerunOnce(cfg, runOrReuse(prior, c.check), () => run(c.check)))); // v0.31: one re-run
      }
      if (results.length === 0)
        die(`Nothing executable to verify for '${item.id}': no project verify commands and no criterion checks.\n` +
            `This item cannot be machine-verified. Either add a check, or record a human verification decision in the decisions log and cancel/redefine the item.`);
      // 1.3/F4: the baseline guard is part of verification, not prose
      let skippedBaseline = null;
      if (fs.existsSync(BASELINE_FILE)) {
        if (flag('skip-baseline')) {
          if (!opt('reason')) die('--skip-baseline requires --reason "..." (the reason is recorded in the verification evidence).');
          skippedBaseline = opt('reason');
        } else {
          // a retry runs a subset of a gate lane: its baseline row is compared on the next real full run and at the gate
          for (const r of baselineCompare(cfg, plan.lanes.length && !plan.retry, results.slice())) results.push(r);
        }
      }
      const passed = results.every(r => r.exit === 0);
      // v0.9: attach evidence artifacts (screenshots, reports) to the record
      const artifacts = optAll('artifact').filter(a => {
        if (fs.existsSync(path.resolve(PROJECT, a))) return true;
        out(`WARNING: --artifact ${a} does not exist — not recorded.`); return false;
      });
      const tree = treeState();
      // v0.30: the code this evidence is about, by content: all of it (reuse), and this task's view (done)
      const ctree = contentTree();
      const ocV = othersChanged(wV, item);
      const ownTree = ocV.length ? contentTree({ skip: ocV }) : ctree;
      releaseVerifyLock();
      // re-read state under the state lock: other workers may have written while checks ran
      acquireWorkLock();
      const wNow = readJson(WORK_FILE, w);
      item = wNow.items[item.id] || item;
      item.verifications.push({ ts: ts(), passed, results, tree, ctree: ctree || undefined, ctreeBefore: ctreeBefore || undefined, ownTree: ownTree || undefined, skippedBaseline, artifacts: artifacts.length ? artifacts : undefined,
        full: plan.full ? true : undefined, fullWhy: (fullWhy && flag('full') && opt('reason') ? `${fullWhy} — ${opt('reason')}` : fullWhy) || undefined, retryLanes: plan.retry ? plan.lanes : undefined, ciTier: plan.ci ? true : undefined,
        durationMs: results.reduce((a, r) => a + (r.ms || 0), 0), wallMs: Date.now() - t0Verify });
      item.updated = ts();
      saveWork(wNow);
      // v0.16: passing checks print one line. Field measurement: tool results were
      // 29–47% of the orchestrator's context window, and a passing test's output is
      // never read by anyone. The FULL tail still goes to work.json below, so the
      // evidence record is unchanged — this is a stdout change only.
      const verbose = ((cfg.options || {}).verifyVerbose) === true;
      const failed = results.filter(r => r.exit !== 0);
      if (verbose) {
        for (const r of results) out(`${r.exit === 0 ? 'PASS' : 'FAIL'}  [${r.kind}] ${r.cmd}${r.note ? `  (${r.note})` : ''}${r.exit !== 0 ? '\n' + r.tail : ''}`);
      } else {
        out(`VERIFY ${item.id} — ${passed ? 'PASS' : 'FAIL'} ${results.length - failed.length}/${results.length}${fullWhy ? ` · FULL (gate lanes included: ${fullWhy})` : Object.keys(gateCmds(cfg)).length ? ` · gate lanes (${Object.keys(gateCmds(cfg)).join(', ')}) run at the milestone gate — forge task verify ${item.id} --full to run them now` : ''}`);
        for (const r of results) {
          if (r.exit === 0) { out(`  ✓ ${r.kind}${r.note ? ` (${r.note})` : ''}`); continue; }
          out(`  ✗ ${r.kind} — exit ${r.exit}${r.note ? ` (${r.note})` : ''}\n${String(r.tail || '').split('\n').slice(-20).map(l => '    ' + l).join('\n')}`);
        }
        if (!failed.length) out(`  (full output of every check is recorded in work.json — options.verifyVerbose true prints it here)`);
        const nReused = results.filter(r => r.reused).length;
        if (nReused) out(`  ${nReused} check(s) not run again: the same code passed them earlier (options.reuseResults; --fresh runs them)`);
        const nFlaky = results.filter(r => r.flaky).length;
        if (nFlaky) out(`  ${nFlaky} check(s) passed only on a re-run — recorded as flaky; fix one if it fails again in the milestone's full run`);
      }
      if (skippedBaseline) out(`NOTE: baseline check SKIPPED — reason recorded: ${skippedBaseline}`);
      const gateOnly = r => String(r.kind).startsWith('gate:') || (String(r.kind).startsWith('baseline:') && !!gateCmds(cfg)[String(r.kind).slice(9)] && !(cfg.verify || {})[String(r.kind).slice(9)]);
      if (!passed && failed.every(gateOnly))
        out(`NOTE: only gate lane(s) failed (${failed.map(r => r.kind).join(', ')}). The task's own checks are green: this is a regression somewhere in the milestone, not necessarily this task — record a discovery, find the task that broke it (the lane passed at the last full verify), fix it there.`);
      out(passed ? `\n${item.id}: verification PASSED` : `\n${item.id}: verification FAILED`);
      if (!passed) process.exit(1);

    } else if (sub === 'done') {
      const item = getItem(w, argv[2]);
      if (item.status !== 'IN_PROGRESS') die(`Cannot complete '${item.id}' from status ${item.status}.`);
      const v = lastVerification(item);
      // v0.31: a verify of this task running in the background is the evidence on its way
      { let h = null; try { h = JSON.parse(fs.readFileSync(VERIFY_LOCK, 'utf8')); } catch (_) { }
        if (h && !h.released && h.item === item.id && h.pid && pidAlive(h.pid))
          die(`Refused: the verify of '${item.id}' is still running (pid ${h.pid}). Close the task when it has passed — brief or dispatch the next task meanwhile.`); }
      if (!v || !v.passed)
        die(`Refused: '${item.id}' has no passing verification record.\n` +
            `Run: forge task verify ${item.id} — DONE is granted by evidence, not by claim.`);
      // 3.1/F7: evidence must describe the CURRENT tree
      // v0.30: by content — two edits of the same file look identical to `git status`, not to this
      const ocD = v.ownTree ? othersChanged(w, item) : [];
      const nowOwn = v.ownTree ? contentTree(ocD.length ? { skip: ocD } : {}) : null;
      const staleTree = v.ownTree ? v.ownTree !== nowOwn : (v.tree && treeState() && v.tree !== treeState());
      if (staleTree)
        die(`Refused: the tree changed since the passing verification (${v.ts}).\n` + (v.ownTree ? treeDiffLine(v.ownTree, nowOwn) : '') +
            `Stale evidence proves nothing — re-verify: forge task verify ${item.id}`);
      // v0.21 (C5): delegation is enforced — a task closes on a worker's launch, or on a recorded self-close
      const cfgSw = loadConfig() || {};
      let selfClosed = null, testerWaived = null;
      if (sw(cfgSw, 'requireDispatch') && !launchesOf(item, item.audit ? /reviewer|security|implementer|tester|worker/i : /implementer|tester|^api$|worker/i).length && !(item.dispatches || []).some(d => d.kind === 'api')) {
        if (!(flag('self') && opt('reason')))
          die(`Refused: '${item.id}' has no implementer or tester dispatch recorded (options.requireDispatch).\n` +
              `If a worker did the work, record its launch (this also fixes the record for workers that ran unrecorded):\n` +
              `  forge task dispatch ${item.id} --agent forge-implementer --model ${modelRouting(cfgSw) === 'fixed' ? modelFor(cfgSw, 'implementer') : 'sonnet'}\n` +
              `If you did it yourself because it was trivial: forge task done ${item.id} --self --reason "<why trivial>"  (counted in forge stats)`);
        selfClosed = { ts: ts(), reason: opt('reason') };
      }
      // v0.21 (C8): high-risk tasks get a tester in parallel with the implementer
      const testerRule = sw(cfgSw, 'requireTester');
      const hasTester = launchesOf(item, /tester/i).length > 0;
      if (testerRule === 'high-risk' && isHighRisk(item) && !hasTester) {
        if (!opt('reason'))
          die(`Refused: '${item.id}' is high-risk (${itemDomains(item).filter(d => HIGH_RISK_DOMAINS.includes(d)).join(', ')}) and no forge-tester was dispatched (options.requireTester=high-risk).\n` +
              `Dispatch forge-tester alongside the implementer — it writes the tests from the criteria, red first — and record it:\n` +
              `  forge task dispatch ${item.id} --agent forge-tester --model ${modelRouting(cfgSw) === 'fixed' ? modelFor(cfgSw, 'tester') : 'sonnet'}\n` +
              `Or close without one, recorded: forge task done ${item.id} --reason "<why no tester>"`);
        testerWaived = opt('reason');
      }
      const testLane = (item.criteria || []).filter(c => /\b(test|vitest|jest|pytest|playwright|e2e|spec)\b/i.test(c.check || '')).length;
      if ((testerRule === 'warn' || testerRule === 'high-risk') && !hasTester && !testerWaived && (item.criteria || []).length && testLane * 2 > item.criteria.length)
        out(`TESTER WARNING: most of '${item.id}''s criteria are tests, and no forge-tester was dispatched (options.requireTester=${testerRule}). Turn off: forge config set options.requireTester false`);
      // 1.2/F5: red-first — green-before, green-after, nothing changed ⇒ the checks proved nothing
      const checked = (item.preState || []).filter(p => p && p.exit !== null && p.exit !== undefined); // v0.22.1: a check cut at start proves nothing either way
      if (checked.length && checked.every(p => p.exit === 0) && item.startTree && (() => { const now = treeState(); return now && item.startTree === now; })())
        die(`Refused: every criterion check already passed BEFORE work started, and the tree is unchanged since start.\n` +
            `These checks prove nothing about this item. Either the item was already satisfied (forge task cancel ${item.id} --reason "already satisfied")\n` +
            `or the checks are vacuous (forge task update ${item.id} --criterion-remove/--criterion-add --reason "...").`);
      // v0.17: per-milestone git flow — the pre-commit checks run BEFORE anything changes
      const cfgD = loadConfig() || {};
      const gitFlow = perMilestone(cfgD) && item.milestone;
      let commitPlan = null;
      if (gitFlow) {
        const expected = (item.ownBranch && item.ownBranch.branch) || milestoneBranch(cfgD, item.milestone);
        const cur = currentBranch();
        if (cur !== expected)
          die(`Refused: '${item.id}' is committed on '${expected}' — the working tree is on '${cur}'.\n  git switch ${expected}`);
        const bad = staleStateProblems();
        if (bad.length) die(staleStateMessage(bad));
        const staged = git(['diff', '--cached', '--name-only']).out;
        if (staged) die(`Refused: the index already holds staged changes (${staged.split('\n').slice(0, 6).join(', ')}).\n` +
                        `Forge stages exactly the item's files itself. Unstage first: git restore --staged <paths>`);
        const others = w.order.filter(id2 => id2 !== item.id && w.items[id2].status === 'IN_PROGRESS').map(id2 => w.items[id2]);
        const exempt = String(((cfgD.options || {}).scopeExempt) || 'forge/,spec/,docs/').split(',').map(x => x.trim()).filter(x => x && x !== 'forge/');
        if (cfgD.specDir) exempt.push(String(cfgD.specDir).replace(/\/?$/, '/'));
        const mine = [], outside = [], deferred = [];
        for (const c of changedPaths()) {
          const rel = c.path;
          if (isForgePath(rel)) continue; // Forge files are added below, authoritative ones only
          if (pathMatchesAny(rel, item.scope.allowed) || pathMatchesAny(rel, exempt) || /\.md$/i.test(rel)) mine.push(rel);
          else if (others.some(o => pathMatchesAny(rel, (o.scope || {}).allowed))) deferred.push(rel);
          else outside.push(rel);
        }
        if (outside.length)
          die(`Refused: the working tree holds changes outside '${item.id}''s scope and outside every in-progress item's scope:\n` +
              outside.slice(0, 20).map(x => `  - ${x}`).join('\n') + (outside.length > 20 ? `\n  … and ${outside.length - 20} more` : '') +
              `\nOne commit per item means exactly the item's files. Revert the stray changes, or widen the scope deliberately:\n` +
              `  forge task update ${item.id} --allowed "..." --reason "..."\n` +
              `If these are the user's own changes (they belong to no task), only the user can commit or revert them — ask:\n` +
              `  forge task block ${item.id} --reason "question: commit or revert ${outside.slice(0, 3).join(', ')}${outside.length > 3 ? ' …' : ''} so ${item.id} can close?"\n` +
              `  then, after they have: forge task unblock ${item.id} && forge task done ${item.id}`);
        commitPlan = { branch: cur, mine, deferred };
      }
      if (selfClosed) item.selfClosed = selfClosed; // v0.21 (C5)
      if (testerWaived) item.testerWaived = { ts: ts(), reason: testerWaived }; // v0.21 (C8)
      item.status = 'DONE';
      item.attempts.push({ ts: ts(), outcome: 'passed', note: opt('note') || null });
      // v0.22: stamp what closed it — the Forge version, the orchestrator session and its model — so
      // usage and outcomes can be grouped by version, model and milestone without transcript archaeology
      {
        const lk = loadLock();
        const sid = lk && lk.sessionId ? String(lk.sessionId) : null;
        let model = null;
        try {
          const uc = readJson(USAGE_CACHE, null);
          if (sid && uc && uc.files) for (const [f, rec] of Object.entries(uc.files)) if (f.includes(sid) && rec.session && !rec.side && rec.model) { model = rec.model; break; }
          if (!model && uc && uc.itemMain && uc.itemMain[item.id] && uc.itemMain[item.id].byModel) { const bm = Object.entries(uc.itemMain[item.id].byModel).sort((a, b) => modelCalls(b[1]) - modelCalls(a[1])); if (bm.length) model = bm[0][0]; }
        } catch (_) { }
        item.closed = { ts: ts(), forgeVersion: VERSION, session: sid, model };
      }
      // v0.16.2: the commits that landed while this item was in flight. Forge does not
      // commit; if the work is still uncommitted at DONE the range is empty and the
      // item's changes will surface in the milestone range instead.
      {
        const r = commitRange(item.commitBase, gitHead());
        // Forge's own state churns on every command, so it is excluded from "uncommitted".
        if (r) { r.uncommitted = !!run(`git status --porcelain -- . ':(exclude)forge'`, { timeout: 20000 }).tail.trim(); item.commits = r; }
      }
      item.updated = ts();
      saveWork(w);
      if (commitPlan) {
        const forgeFiles = changedPaths().map(c => c.path).filter(isAuthoritative);
        const files = [...new Set([...commitPlan.mine, ...forgeFiles])];
        const title = String(item.title || '').split('\n')[0].slice(0, 120);
        const add = git(['add', '-A', '--', ...files]);
        const commit = add.code === 0 ? git(['commit', '-m', `${item.id}${item.label ? ` (${item.label})` : ''}: ${title}`]) : add;
        if (commit.code !== 0) {
          git(['reset', '-q', '--', ...files]);
          item.status = 'IN_PROGRESS';
          item.attempts.pop();
          delete item.commits;
          saveWork(w);
          die(`Refused: the commit for '${item.id}' failed — the item stays IN_PROGRESS (a project hook may have rejected it):\n${(commit.err || commit.out).split('\n').slice(-20).join('\n')}\n` +
              `Fix the cause and run 'forge task done ${item.id}' again. Never --no-verify.`);
        }
        const sha = git(['rev-parse', 'HEAD']).out;
        let pushed = false, pushErr = null, pushDeferred = null;
        if (hasRemote(cfgD)) {
          // v0.30: a push to the milestone branch starts every workflow listening to it (options.push)
          const pp = commitPlan.branch === milestoneBranch(cfgD, item.milestone) ? pushPerTask(cfgD, commitPlan.branch) : { push: true };
          if (pp.push) {
            const pr = git(['push', '-u', gitCfg(cfgD).remote, commitPlan.branch]);
            pushed = pr.code === 0; if (!pushed) pushErr = (pr.err || pr.out).split('\n').slice(-6).join('\n');
          } else pushDeferred = pp.why;
        }
        item.commit = { sha, branch: commitPlan.branch, pushed, pushDeferred: pushDeferred || undefined, ts: ts(), files: files.length };
        saveWork(w);
        out(`${item.id}: committed ${sha.slice(0, 10)} on ${commitPlan.branch} (${files.length} file(s))` +
            (pushed ? ' and pushed.' : pushDeferred ? ` — kept local: ${pushDeferred}, so each task push would start CI. forge milestone ship pushes the milestone once (options.push).` : hasRemote(cfgD) ? ` — PUSH FAILED, the commit is local only:\n${pushErr}\nPush before 'milestone ship': git push -u ${gitCfg(cfgD).remote} ${commitPlan.branch}` : ' — no remote configured, local only.'));
        if (commitPlan.deferred.length) out(`  ${commitPlan.deferred.length} changed file(s) belong to other in-progress items and were left for their own commits.`);
        if (item.ownBranch) out(`  Own-branch item: open a PR ${item.ownBranch.branch} → ${item.ownBranch.from} (merge commit), merge it, then: forge milestone branch ${item.milestone}`);
      }
      out(`${item.id} → DONE (verified ${v.ts})`);
      // v0.5: the spec is the living source of truth on EVERY project
      out(`Spec sync: if this item established, changed, or contradicted product behavior, update the affected ` +
          `spec layer file(s) NOW, citing the decision/discovery that drove it — the spec must always describe ` +
          `the product as built and intended.`);
      // F9: surface the gate the moment a milestone completes
      // v0.32: with options.gates end-only the review prompt is skipped, but the full run still starts at hand-over
      if (item.milestone && milestoneComplete(w, item.milestone) && ((loadConfig() || {}).options || {}).gates === 'end-only') {
        const cfgE = loadConfig() || {};
        const bgE = gateAt(cfgE) === 'ship' ? maybeStartGate(w, item.milestone, cfgE, 'hand-over') : null;
        if (bgE) out(`\nThe full test run of '${item.milestone}' started in the background (pid ${bgE.pid}, log ${bgE.log}) — ship needs it green.`);
      }
      if (item.milestone && milestoneComplete(w, item.milestone) && !((w.gates || {})[item.milestone] || {}).approved
          && ((loadConfig() || {}).options || {}).gates !== 'end-only')
      {
        const cfgH = loadConfig() || {};
        const bgRun = gateAt(cfgH) === 'ship' ? maybeStartGate(w, item.milestone, cfgH, 'hand-over') : null;
        out(`\nMILESTONE '${milestoneLabel(w, item.milestone)}' IS COMPLETE and now awaits human review.\n` +
            (!Object.keys(gateCmds(cfgH)).length ? '' : gateAt(cfgH) === 'ship'
              ? (bgRun ? `The full run started in the background (pid ${bgRun.pid}, log ${bgRun.log}) — it runs while the owner reviews; do not wait for it. ship needs it green.\n`
                       : `The full run is needed before ship, not before the demo: forge milestone verify ${item.milestone} --background (it is skipped when one is running or already passed on this code).\n`)
              : `First the gate run — every lane over the finished slice: forge milestone verify ${item.milestone}   (approve refuses without it)\n`) +
            `Demo it to the user, collect their verdict, AND ask: "anything you want to change or add before the next milestone?"\n` +
            `— their answer becomes decisions + work-graph updates. Then: forge milestone approve ${item.milestone} --note "..."\n` +
            `Items in later milestones will refuse to start until then.\n` +
            `📊 Point the user at forge/dashboard.html for the visual state of the project.`);
      }

    } else if (sub === 'fail') {
      const item = getItem(w, argv[2]);
      if (item.status !== 'IN_PROGRESS') die(`'${item.id}' is not IN_PROGRESS.`);
      // v0.15: provider-failure taxonomy — a rate limit / outage / timeout is not
      // a failed approach and must not burn the escalation ladder.
      // v0.22: --kind review — the machine checks passed but a reviewer rejected the work. Counts toward
      // escalation like a worker failure; stats separate "worker failed verify" from "reviewer rejected".
      let fkind = opt('kind') || null;
      if (fkind && !['provider', 'worker', 'review'].includes(fkind))
        die(`--kind must be 'provider' (rate limit / outage / timeout — does not count toward escalation), 'worker' (the approach failed — counts) or 'review' (checks passed, the reviewer rejected — counts).`);
      if (!fkind && opt('from-review')) fkind = 'review';
      // v0.21 (C3): --from-review stores the reviewer's findings; a retry brief carries only the latest ones
      let review;
      if (opt('from-review')) {
        const rf = path.resolve(PROJECT, opt('from-review'));
        if (!fs.existsSync(rf)) die(`No such review file: ${opt('from-review')}`);
        review = fs.readFileSync(rf, 'utf8').slice(0, 16 * 1024);
      }
      item.attempts.push({ ts: ts(), outcome: 'failed', kind: fkind, note: opt('note') || (review ? '(see review findings)' : '(no diagnosis recorded)'), review, reviewFile: review ? opt('from-review') : undefined });
      item.status = 'TODO';
      item.updated = ts();
      saveWork(w);
      const fails = failedAttempts(item);
      if (fkind === 'provider')
        out(`${item.id} attempt recorded as PROVIDER failure (escalation counter unchanged: ${fails}). Retry when the provider recovers, switch models, or fall back to a Claude worker.`);
      else
        out(`${item.id} attempt recorded as failed (${fails} total). ` +
            (fails >= 2 ? 'Next start REQUIRES --escalate.' : 'Diagnose before retrying — retry in a fresh worker context with the diagnosis in the brief. A stall usually narrows (diagnose → shrink the brief); decompose when it cannot.'));

    } else if (sub === 'block') {
      const item = getItem(w, argv[2]);
      if (['DONE', 'CANCELLED'].includes(item.status)) die(`'${item.id}' is ${item.status}; it cannot be blocked.`);
      // v0.25: --question records a structured question (options, recommendation); --reason any other block
      const qText = opt('question');
      if (qText && opt('reason')) die('Use --question for a question to the owner, or --reason for any other block, not both.');
      if (!qText && (optAll('option').length || opt('recommend'))) die('--option and --recommend belong to a question: add --question "…".');
      const q = qText ? parseQuestion(qText, optAll('option'), opt('recommend')) : null;
      if (item.status !== 'BLOCKED') item.blockedFrom = item.status;
      item.status = 'BLOCKED';
      item.blockReason = q ? `question: ${q.text}` : (opt('reason') || 'unspecified');
      if (q) item.question = Object.assign(q, { ts: ts() }); else delete item.question;
      item.blockedAt = ts();
      item.updated = ts();
      saveWork(w);
      out(`${item.id} → BLOCKED: ${item.blockReason}`);
      if (q && q.options.length) out(`Options: ${q.options.map(o => `${o.key} = ${o.label}${o.key === q.recommend ? ' (recommended)' : ''}`).join(' · ')}`);
      const resumes = item.blockedFrom === 'IN_PROGRESS' ? ' (resumes the attempt; its verification stays valid)' : '';
      if (q) out(`When the user has answered: forge question answer ${item.id} ${q.options.length ? '--choice <key> [--note "…"]' : '--note "<their answer>"'}${resumes}`);
      else out(`When the user has answered: forge task unblock ${item.id} --note "<their answer>"${resumes}`);

    } else if (sub === 'unblock') {
      // v0.21.2: the way back from a question. An item blocked mid-attempt resumes that attempt —
      // no new start, no re-run of the before-work checks, its verification untouched.
      const item = getItem(w, argv[2]);
      const back = unblockItem(w, item, opt('note'), null);
      out(`${item.id} → ${back}${back === 'IN_PROGRESS' ? ' — the same attempt continues; verify/done as before' : ' — start it when it is next (forge task start)'}`);

    } else if (sub === 'cancel') {
      const item = getItem(w, argv[2]);
      if (item.status === 'DONE') die(`'${item.id}' is DONE; completed work is not cancelled, it is superseded (create a new item).`);
      if (!opt('reason')) die('Cancellation must be explicit: --reason "..."');
      // 2.2/F6: a cancelled dependency must not silently brick its dependents
      const dependents = w.order.filter(id2 =>
        w.items[id2].deps.includes(item.id) && !['DONE', 'CANCELLED'].includes(w.items[id2].status));
      const mode = opt('dependents');
      if (dependents.length && !mode)
        die(`Refused: cancelling '${item.id}' would strand dependent item(s): ${dependents.join(', ')}.\n` +
            `Decide their fate explicitly:\n` +
            `  --dependents drop     remove '${item.id}' from their deps (recorded in each item's history)\n` +
            `  --dependents cancel   cascade-cancel them with the same reason\n` +
            `  or re-point them first: forge task update <id> --deps ... --reason "..."`);
      item.status = 'CANCELLED';
      item.cancelReason = opt('reason');
      item.updated = ts();
      if (mode === 'drop') {
        for (const id2 of dependents) {
          const d = w.items[id2];
          d.deps = d.deps.filter(x => x !== item.id);
          (d.history = d.history || []).push({ ts: ts(), change: `dep '${item.id}' dropped (dependency cancelled)`, reason: item.cancelReason });
          d.updated = ts();
        }
      } else if (mode === 'cancel') {
        const cascade = [...dependents];
        while (cascade.length) {
          const id2 = cascade.shift();
          const d = w.items[id2];
          if (d.status === 'CANCELLED') continue;
          d.status = 'CANCELLED';
          d.cancelReason = `cascade from ${item.id}: ${item.cancelReason}`;
          d.updated = ts();
          cascade.push(...w.order.filter(id3 =>
            w.items[id3].deps.includes(id2) && !['DONE', 'CANCELLED'].includes(w.items[id3].status)));
        }
      }
      saveWork(w);
      out(`${item.id} → CANCELLED: ${item.cancelReason}` +
          (dependents.length ? `\nDependents ${mode === 'cancel' ? 'cascade-cancelled' : 'updated (dep dropped)'}: ${dependents.join(', ')}` : ''));

    } else if (sub === 'update') {
      // 2.1/F6: makes '--escalate revisit-criteria' executable; every mutation is recorded
      const item = getItem(w, argv[2]);
      if (['DONE', 'CANCELLED'].includes(item.status)) {
        // v0.16.3: a component tag is a label for the map, not part of the work — it may be
        // set on a closed item (audited). Everything else on a closed item stays frozen.
        // v0.22: origin and parent are labels too — a closed task can be tagged with where it came from
        const flagsUsed = argv.slice(3).filter(a => a.startsWith('--')).map(a => a.slice(2));
        if (flagsUsed.length && flagsUsed.every(f => ['component', 'reason', 'origin', 'parent'].includes(f)) && (opt('component') !== null || opt('origin') !== null || opt('parent') !== null)) {
          const ch = [];
          if (opt('component') !== null) { const was = item.component || null; item.component = opt('component') || null; ch.push(`component = ${item.component} (was ${was})`); }
          if (opt('origin') !== null) { if (!ORIGINS.includes(opt('origin'))) die(`--origin must be one of ${ORIGINS.join('|')}.`); item.origin = opt('origin'); ch.push(`origin = ${item.origin}`); }
          if (opt('parent') !== null) { const p = opt('parent') ? getItem(w, opt('parent')) : null; if (p && p.id === item.id) die('A task cannot be its own parent.'); item.parent = p ? p.id : undefined; ch.push(`parent = ${item.parent || 'none'}`); }
          (item.history = item.history || []).push({ ts: ts(), change: `${ch.join('; ')} (item ${item.status})`, reason: opt('reason') || null });
          saveWork(w);
          out(`${item.id} (${item.status}) ${ch.join(' · ')}`);
          return;
        }
        die(`'${item.id}' is ${item.status} — closed items are not edited; create a new item that supersedes it.\n` +
            `(Only labels may be set on a closed item: forge task update ${item.id} --component <c> | --origin <o> --parent <id> [--reason ".."])`);
      }
      const changes = [];
      const touchingCriteria = optAll('criterion-add').length > 0 || optAll('criterion-remove').length > 0;
      if (touchingCriteria && item.attempts.some(a => a.outcome === 'failed') && !opt('reason'))
        die(`Refused: this item has failed attempts — changing its criteria moves the goalposts.\n` +
            `That can be right, but it must be auditable: add --reason "why the criteria change".`);
      if (opt('milestone') !== null && item.label && opt('milestone') !== item.milestone)
        die(`Refused: '${item.id}' has started and carries version ${item.label} — started work keeps its milestone.`);
      for (const k of ['title', 'objective', 'milestone']) {
        const v = opt(k);
        if (v !== null) { changes.push(`${k}: '${item[k]}' → '${v}'`); item[k] = v; }
      }
      if (opt('deps') !== null) {
        const nd = opt('deps').split(',').map(s => s.trim()).filter(Boolean);
        changes.push(`deps: [${item.deps}] → [${nd}]`); item.deps = nd;
      }
      if (opt('allowed') !== null) { item.scope.allowed = opt('allowed').split(',').map(s => s.trim()).filter(Boolean); changes.push('scope.allowed updated'); }
      if (opt('forbidden') !== null) { item.scope.forbidden = opt('forbidden').split(',').map(s => s.trim()).filter(Boolean); changes.push('scope.forbidden updated'); }
      if (opt('component') !== null) { item.component = opt('component') || null; changes.push('component = ' + item.component); }
      if (opt('domain') !== null) { item.domains = String(opt('domain')).split(',').map(x => x.trim().toLowerCase()).filter(Boolean); changes.push('domains = ' + item.domains.join(',')); }
      if (opt('mock') !== null) { item.mock = opt('mock') || null; changes.push('mock = ' + item.mock); }
      // v0.22: origin and parent may be set after the fact (tagging an untagged task)
      if (opt('origin') !== null) {
        if (!ORIGINS.includes(opt('origin'))) die(`--origin must be one of ${ORIGINS.join('|')}.`);
        item.origin = opt('origin'); changes.push('origin = ' + item.origin);
      }
      if (opt('parent') !== null) {
        const p = opt('parent') ? getItem(w, opt('parent')) : null;
        if (p && p.id === item.id) die(`A task cannot be its own parent.`);
        if (p && (item.origin || opt('origin')) === 'review' && p.origin === 'review' && p.parent)
          die(`Refused: '${p.id}' is itself a review fix for '${p.parent}' — findings on a fix task fold into it, they do not chain (depth 1).`);
        item.parent = p ? p.id : undefined; changes.push('parent = ' + (item.parent || 'none'));
      }
      for (const idx of optAll('criterion-remove').map(Number).sort((a, b) => b - a)) {
        if (!item.criteria[idx]) die(`No criterion at index ${idx} (use: forge task show ${item.id}).`);
        changes.push(`criterion removed: '${item.criteria[idx].desc}'`);
        item.criteria.splice(idx, 1);
      }
      for (const c of optAll('criterion-add')) {
        const [desc, check] = c.split('::');
        item.criteria.push({ desc: desc.trim(), check: (check || '').trim() || null });
        changes.push(`criterion added: '${desc.trim()}'`);
      }
      // v0.23: a task does not become a catch-all. Field evidence: review follow-ups were appended to one later task
      // until it carried 15 criteria — it would be refused at start and split again. Out-of-scope findings get their
      // own fix task (--origin review --parent <reviewed task>); in-scope ones are fixed before the reviewed task closes.
      {
        const cfgU = loadConfig() || {};
        if (optAll('criterion-add').length && planCheckMode(cfgU) === 'refuse' && item.criteria.length > maxCriteria(cfgU) && !opt('reason'))
          die(`Refused: '${item.id}' would carry ${item.criteria.length} criteria (limit ${maxCriteria(cfgU)}, options.maxCriteria).\n` +
              `A finding from another task's review is that task's fix — before it closes (same worker), or its own fix task:\n` +
              `  forge task add --id <reviewed>-fix1 --origin review --parent <reviewed> --title "…" --criterion "…::check" --allowed "…"\n` +
              `If this task genuinely needs it: add --reason "…" (recorded).`);
      }
      if (!changes.length) die('Nothing to update. See: forge help');
      (item.history = item.history || []).push({ ts: ts(), change: changes.join('; '), reason: opt('reason') || null });
      item.updated = ts();
      saveWork(w);
      out(`${item.id} updated:\n` + changes.map(c => `  - ${c}`).join('\n'));
      if (opt('milestone') !== null || opt('deps') !== null)
        for (const v of milestoneOrderViolations(w, ensureMilestones(w)).filter(v => v.item === item.id || v.dep === item.id))
          out(`MILESTONE-ORDER WARNING: '${v.item}' (${v.itemM}) depends on '${v.dep}', which sits in a LATER milestone (${v.depM}).`);
      for (const wmsg of itemShapeWarnings(item)) out(`ITEM-SHAPE WARNING: ${wmsg}`);

    } else if (sub === 'next') {
      // v0.18: what the plan says comes next (read-only)
      const nx = nextReady(w, loadConfig() || {});
      if (!nx) { out('Nothing READY in plan order.'); return; }
      const lab = computeLabels(w).item[nx.id];
      out(`${lab ? lab + '  ' : ''}${nx.id}  ${nx.title}${nx.milestone ? `  [${nx.milestone}]` : ''}`);
      out(`Start it: forge task start   (no id = next in plan order)`);

    } else if (sub === 'move') {
      // v0.18: reorder unstarted work inside its milestone — dependency-checked
      const item = getItem(w, argv[2]);
      const anchorId = opt('before') || opt('after');
      if (!anchorId || (opt('before') && opt('after'))) die('Usage: forge task move <id> --before|--after <id> [--reason "..."]');
      const anchor = getItem(w, anchorId);
      if (!item.milestone || item.milestone !== anchor.milestone) die(`Refused: tasks are ordered inside their milestone — '${item.id}' (${item.milestone || 'none'}) and '${anchor.id}' (${anchor.milestone || 'none'}) differ. Change milestone with: forge task update ${item.id} --milestone <m>`);
      if (itemStarted(item) || item.status === 'CANCELLED') die(`Refused: '${item.id}' has started (or is closed) — its version number is frozen.`);
      if (itemStarted(anchor)) die(`Refused: '${anchor.id}' has started — reorder relative to work that has not started.`);
      ensureMilestones(w);
      const mr = w.milestones[item.milestone];
      const next = mr.taskOrder.filter(x => x !== item.id);
      next.splice(opt('before') ? next.indexOf(anchor.id) : next.indexOf(anchor.id) + 1, 0, item.id);
      const pos = new Map(next.map((x, i) => [x, i]));
      const bad = [];
      for (const id2 of next) {
        const t = w.items[id2]; if (itemStarted(t) || t.status === 'CANCELLED') continue;
        for (const d of t.deps || []) {
          const dep = w.items[d];
          if (!dep || dep.milestone !== item.milestone || ['DONE', 'CANCELLED'].includes(dep.status) || itemStarted(dep)) continue;
          if (pos.get(d) > pos.get(id2)) bad.push(`${id2} depends on ${d}`);
        }
      }
      if (bad.length) die(`Refused: that order puts work before what it depends on:\n` + bad.map(b => `  - ${b}`).join('\n'));
      const before = computeLabels(w).item[item.id];
      mr.taskOrder = next;
      (item.history = item.history || []).push({ ts: ts(), change: `task order: ${opt('before') ? 'before' : 'after'} ${anchor.id}`, reason: opt('reason') || null });
      item.updated = ts();
      saveWork(w);
      out(`${item.id} moved ${opt('before') ? 'before' : 'after'} ${anchor.id} — ${before} → ${computeLabels(w).item[item.id]}`);

    } else if (sub === 'dispatch') {
      // v0.12: the handoff to a worker is a state event, not transcript archaeology.
      // Called immediately before launching a worker (kind=launch), and again for any
      // mid-flight message to a running worker (kind=message) — clarification is fine,
      // an unchanged-brief retry through chat is not, and both must be auditable.
      const item = getItem(w, argv[2]);
      if (item.status !== 'IN_PROGRESS')
        die(`Refused: '${item.id}' is not IN_PROGRESS — dispatch records a handoff to a worker; start the item first.`);
      const kind = opt('kind') || 'launch';
      if (!['launch', 'message'].includes(kind))
        die(`--kind must be 'launch' (handing the brief to a worker) or 'message' (mid-flight message to a running worker).`);
      // v0.23.3: an implementer launch needs its saved brief, and the brief may not hand the worker Forge's job (the whole
      // suite, other tasks' specs, serial --workers=1). Field (cisc, 13 Oct): workers spent 52% of their time in Playwright;
      // a brief said "run every spec that touches these pages (7 specs) with --workers=1"; four tasks went out with no brief file.
      if (kind === 'launch' && /implementer/i.test(opt('agent') || '') && String(((loadConfig() || {}).options || {}).briefCheck || 'on') !== 'off') {
        const bf = path.join(FORGE, 'briefs', `${item.id}.md`);
        if (!fs.existsSync(bf) && !opt('brief-reason'))
          die(`Refused: forge/briefs/${item.id}.md does not exist. The worker gets the saved brief — it carries "What you run" and the scope list:\n  forge brief ${item.id} --save   (then complete it and pass the file to the worker)\nOverride: --brief-reason "…".`);
        const bad = fs.existsSync(bf) ? briefRunProblems(loadConfig() || {}, item, fs.readFileSync(bf, 'utf8')) : [];
        const hard = bad.filter(b => b.hard), soft = bad.filter(b => !b.hard);
        if (hard.length && !opt('brief-reason'))
          die(`Refused: the brief tells the worker to run checks that are Forge's verify's job:\n${hard.map(b => `  - ${b.why}`).join('\n')}\n` +
              `Workers run their own criteria's checks and the fast lanes; Forge's task verify runs regressions and the full tier. Edit forge/briefs/${item.id}.md, or override: --brief-reason "…".`);
        if (soft.length) out(`BRIEF WARNING — the worker is asked to run what verify runs anyway (workers' Playwright time is the largest cost left):\n${soft.map(b => `  - ${b.why}`).join('\n')}\nPrefer: the task's own spec only; verify covers the rest.`);
      }
      // v0.21 (C2): the brief a worker actually receives is the completed file — its size is checked at launch too
      if (kind === 'launch' && sw(loadConfig(), 'briefLimit') === 'on' && /implementer|tester/i.test(opt('agent') || '')) {
        const bf = path.join(FORGE, 'briefs', `${item.id}.md`);
        const kb = fs.existsSync(bf) ? fs.statSync(bf).size / 1024 : 0;
        if (kb > 20 && !opt('reason'))
          die(`Refused: forge/briefs/${item.id}.md is ${kb.toFixed(1)} KB (limit 20 KB, options.briefLimit=on) — the brief is doing the worker's job. Split the task, or move investigation into the context pack (forge brief ${item.id} --context). Override: --reason "…".`);
        if (kb > 12) out(`BRIEF SIZE WARNING: forge/briefs/${item.id}.md is ${kb.toFixed(1)} KB (warn above 12 KB). Say WHAT and how it is checked; leave HOW to the worker.`);
      }
      item.dispatches = item.dispatches || [];
      // v0.15.2: a launch record without an agent is worthless — it cannot be
      // attributed, costed, or compared, and it used to surface as a phantom
      // '(agent not named)' row in telemetry. A mid-flight message inherits the
      // agent of the launch it follows: it is a message TO that worker.
      const lastLaunch = item.dispatches.filter(d => d.kind !== 'message').pop();
      let agent = opt('agent');
      let inherited = false;
      if (!agent && kind === 'message' && lastLaunch && lastLaunch.agent) { agent = lastLaunch.agent; inherited = true; }
      if (!agent)
        die(kind === 'launch'
          ? `Refused: dispatch needs --agent "<worker>" — an unattributed launch cannot be costed or compared.\n` +
            `  forge task dispatch ${item.id} --agent forge-implementer --note "<what it was handed>"`
          : `Refused: no launch on '${item.id}' to attach this message to (and no --agent given).\n` +
            `Record the launch first, or name the worker: forge task dispatch ${item.id} --kind message --agent <worker> --note "..."`);
      // v0.22: fixed model routing — the model comes from options.models, by role; a launch that names another one is refused
      const cfgM = loadConfig() || {};
      let model = opt('model') || undefined, modelOverride;
      if (kind === 'launch' && modelRouting(cfgM) === 'fixed') {
        const want = modelFor(cfgM, roleOf(agent));
        if (want) {
          if (!model) model = want;
          else if (model !== want) {
            if (!opt('reason')) die(`Refused: options.modelRouting is fixed — ${agent} runs on ${want} (options.models.${roleOf(agent)}), not '${model}'.\n` +
              `  forge task dispatch ${item.id} --agent ${agent} --model ${want}\n` +
              `Change the map: forge config set options.models.${roleOf(agent)} <model-id>   · one-off: add --reason "…" (recorded)`);
            modelOverride = opt('reason');
          }
        }
      }
      // v0.22: a mid-flight message that carries review findings corrects the attempt — the item is
      // fixed before 'done', but it did not pass first time. Recorded on the running attempt.
      let corrected = false;
      if (kind === 'message' && (flag('findings') || opt('from-review'))) {
        const cur = [...item.attempts].reverse().find(a => a.outcome === 'started');
        if (cur) { cur.corrected = true; cur.correctedTs = ts(); cur.correctedFrom = opt('from-review') || 'findings'; corrected = true; }
      }
      item.dispatches.push({ ts: ts(), agent, kind, inherited: inherited || undefined, model, modelOverride, findings: corrected || undefined, note: opt('note') || null });
      item.updated = ts();
      saveWork(w);
      if (kind === 'launch' && !model) out(`NOTE: no --model recorded. Record the model the worker runs on (e.g. --model sonnet) — "which model did this item" is otherwise unanswerable.`);
      out(`${item.id} dispatch recorded → ${agent}${model ? ` [${model}]` : ''}${inherited ? ' (inherited from the last launch)' : ''}${kind === 'message' ? ' (mid-flight message)' : ''}${corrected ? ' — review findings sent to the running worker: this attempt no longer counts as first-pass' : ''} (${item.dispatches.length} total on this item)`);
      if (kind === 'message' && !corrected && /\b(review|finding|F\d\b|blocker)/i.test(String(opt('note') || '')))
        out(`NOTE: this message looks like review findings. If it is, record it as such so first-pass stays honest: --findings (or --from-review <file>).`);

    } else die('Usage: forge task add|list|show|next|start|move|dispatch|verify|done|fail|block|cancel|update ...');
  },

  // -- brief ------------------------------------------------------------------
  brief() {
    const w = loadWork();
    const item = getItem(w, argv[1]);
    const cfg = loadConfig() || {};
    // v0.21 (C2): --context emits the forge-explorer prompt that assembles this task's context pack
    if (flag('context')) {
      if (!sw(cfg, 'contextPack')) { out(`Context packs are off for this project (options.contextPack). Turn them on: forge config set options.contextPack true`); return; }
      out(contextPackPrompt(item, cfg).join('\n'));
      return;
    }
    let lines = item.audit ? auditBriefLines(item, cfg, w) : briefLines(item, cfg); // v0.27
    // v0.25: the owner's notes for this task (taken at task start, or addressed to it)
    const notesB = (w.notes || []).filter(x => x.consumedBy === item.id || (!x.consumedBy && x.for === item.id));
    if (notesB.length) {
      const at = lines.findIndex(l => /^_Orchestrator/.test(l));
      const block = ['', '## Notes from the owner (they bind this task)', ...notesB.map(x => `- ${x.text}`), ''];
      if (at > 0) lines.splice(at, 0, ...block); else lines.push(...block);
    }
    // v0.21 (C3): a retry brief is the ORIGINAL brief plus the LATEST review findings — earlier passes are replaced, not stacked
    const bdir = path.join(FORGE, 'briefs');
    const bfile = path.join(bdir, `${item.id}.md`), ofile = path.join(bdir, `${item.id}.original.md`);
    const lastFail = [...(item.attempts || [])].reverse().find(a => a.outcome === 'failed' && a.kind !== 'provider');
    let text = lines.join('\n') + '\n';
    if (flag('save') && sw(cfg, 'retryFromReview') && lastFail) {
      if (!fs.existsSync(ofile) && fs.existsSync(bfile)) fs.writeFileSync(ofile, fs.readFileSync(bfile, 'utf8').replace(/\n## Fix these review findings[\s\S]*$/m, '\n'));
      const base = fs.existsSync(ofile) ? fs.readFileSync(ofile, 'utf8') : text;
      const fn = (item.attempts || []).filter(a => a.outcome === 'failed' && a.kind !== 'provider').length;
      text = base.replace(/\s*$/, '\n') + `\n## Fix these review findings (attempt ${fn + 1} — they replace any earlier retry notes)\n` +
        (lastFail.review ? lastFail.review.trim() : `- ${lastFail.note}`) + '\n';
    }
    if (flag('save')) {
      // v0.21 (C2): a brief that big is doing the worker's job — split, or move detail to the context pack
      const kb = Buffer.byteLength(text, 'utf8') / 1024;
      if (sw(cfg, 'briefLimit') === 'on' && kb > 20 && !opt('reason'))
        die(`Refused: the brief for '${item.id}' is ${kb.toFixed(1)} KB (limit 20 KB, options.briefLimit=on). Split the task, or move investigation into the context pack (forge brief ${item.id} --context). Override: --reason "…".`);
      fs.mkdirSync(bdir, { recursive: true });
      fs.writeFileSync(bfile, text);
      regenDashboard();
      out(`Saved skeleton to forge/briefs/${item.id}.md — COMPLETE IT IN PLACE (spec excerpts, decisions, domain pack) before dispatch.\n` +
          `The dashboard links it on the item's card, and dispatch prompts can reference the file path.`);
      if (sw(cfg, 'briefLimit') === 'on' && kb > 12) out(`BRIEF SIZE WARNING: ${kb.toFixed(1)} KB (warn above 12 KB, refused above 20 KB). Say what must be true and how it is checked; leave HOW to the worker.`);
    } else out(text.replace(/\n$/, ''));
  },

  // -- context (v0.21, C2/C9) — the context pack an explorer or architect records ---------
  // Explorers and architects are read-only on the codebase; they record their output here,
  // through the CLI, like every other Forge state write. Nothing else writes forge/context/.
  context() {
    const sub = argv[1], id = argv[2];
    if (sub !== 'save' || !id) die('Usage: forge context save <id> [--section design-note] < pack.md   (reads the pack from stdin)');
    const w = loadWork(); getItem(w, id);
    let body = ''; try { body = fs.readFileSync(0, 'utf8'); } catch (_) { }
    if (!body.trim()) die('Refused: empty context — pipe the pack on stdin.');
    fs.mkdirSync(CONTEXT_DIR, { recursive: true });
    const f = path.join(CONTEXT_DIR, `${id}.md`);
    if (opt('section') === 'design-note') {
      let cur = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : `# Context pack — ${id}\n`;
      cur = cur.replace(/\n## Design note[\s\S]*?(?=\n## |$)/, '');
      const note = body.trim().replace(/^## Design note[^\n]*\n?/, '');
      fs.writeFileSync(f, cur.replace(/\s*$/, '\n') + `\n## Design note (forge-architect)\n${note}\n`);
    } else {
      const keep = fs.existsSync(f) ? ((fs.readFileSync(f, 'utf8').match(/\n## Design note[\s\S]*?(?=\n## |$)/) || [])[0] || '') : '';
      fs.writeFileSync(f, body.replace(/\s*$/, '\n') + keep);
    }
    out(`Saved forge/context/${id}.md (${Math.round(fs.statSync(f).size / 1024 * 10) / 10} KB). The next 'forge brief ${id} --save' references it.`);
  },

  // -- worker (v0.15, providers phase A) --------------------------------------
  // An API worker: executes ONE already-started item against an OpenAI-compatible
  // provider (default OpenRouter). The model runs in a tightly mediated loop —
  // it can read the repo, write ONLY inside the item's allowed scope, and run
  // ONLY the configured verify commands. Enforcement is in this code, not in
  // the prompt. The orchestrator stays in its own harness; this is how cheap
  // fast models take small, well-briefed items. Verification stays independent:
  // the worker cannot mark the item done.
  async worker() {
    const sub = argv[1];
    if (sub !== 'run') die('Usage: forge worker run <id> [--model <provider-model-id>] [--max-turns N]');
    const w = loadWork();
    const item = getItem(w, argv[2]);
    if (item.status !== 'IN_PROGRESS')
      die(`Refused: '${item.id}' is not IN_PROGRESS — every gate (criteria, deps, scope, concurrency, escalation) lives in 'task start'. Start it first.`);
    const cfg = loadConfig() || {};
    const prov = cfg.providers || {};
    const baseUrl = String(opt('url') || prov.url || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
    const model = opt('model') || prov.model;
    if (!model)
      die(`No worker model configured.\n  forge config set providers.model "<model-id>"   (any OpenRouter/OpenAI-compatible id)\nor pass --model. The orchestrator model is untouched by this — API workers are additive.`);
    const keyEnv = prov.keyEnv || 'OPENROUTER_API_KEY';
    const apiKey = process.env[keyEnv];
    if (!apiKey)
      die(`No API key: environment variable ${keyEnv} is not set. Keys are read from the environment and never stored on disk.\n  export ${keyEnv}=sk-...        (or name another variable: forge config set providers.keyEnv MY_VAR)`);
    const maxTurns = parseInt(opt('max-turns') || prov.maxTurns, 10) || 24;
    const reqTimeoutMs = parseInt(prov.requestTimeoutMs, 10) || 180000;
    const verifyCmds = cfg.verify || {};

    // The brief: the completed saved brief when it exists, else the generated skeleton.
    const briefFile = path.join(FORGE, 'briefs', `${item.id}.md`);
    const briefText = fs.existsSync(briefFile) ? fs.readFileSync(briefFile, 'utf8') : briefLines(item, cfg).join('\n');

    const ROOT = path.resolve(PROJECT);
    const relOf = (p) => {
      const rel = path.relative(ROOT, path.resolve(ROOT, String(p))).replace(/\\/g, '/');
      return (!rel || rel.startsWith('..') || path.isAbsolute(rel)) ? null : rel;
    };
    const SENSITIVE = /(^|\/)(\.env[^/]*|\.git|node_modules)(\/|$)/;
    const written = [];

    const tools = [
      { type: 'function', function: { name: 'read_file', description: 'Read a repository file (UTF-8; truncated beyond 48KB).', parameters: { type: 'object', properties: { path: { type: 'string', description: 'path relative to the project root' } }, required: ['path'] } } },
      { type: 'function', function: { name: 'list_dir', description: 'List a repository directory (directories end with /).', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
      { type: 'function', function: { name: 'write_file', description: 'Create or overwrite ONE file. Writes are machine-refused outside the item\'s allowed scope — do not attempt them.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
      { type: 'function', function: { name: 'run_verify', description: `Run a configured project verification command. which: one of ${JSON.stringify(Object.keys(verifyCmds))} or "all". No other commands can be run.`, parameters: { type: 'object', properties: { which: { type: 'string' } }, required: ['which'] } } },
      { type: 'function', function: { name: 'done', description: 'Finish the attempt. Call with an honest summary when the criteria are satisfied — or with blocked=true and the exact blocker (spec hole, scope too narrow) if you cannot proceed.', parameters: { type: 'object', properties: { summary: { type: 'string' }, blocked: { type: 'boolean' } }, required: ['summary'] } } }
    ];

    const execTool = (name, args) => {
      if (name === 'read_file') {
        const rel = relOf(args.path);
        if (!rel) return `ERROR: path escapes the project root.`;
        if (SENSITIVE.test(rel)) return `ERROR: refused — sensitive path (${rel}).`;
        try {
          const buf = fs.readFileSync(path.join(ROOT, rel), 'utf8');
          return buf.length > 48 * 1024 ? buf.slice(0, 48 * 1024) + `\n...[truncated: file is ${buf.length} chars]` : buf;
        } catch (e) { return `ERROR: ${e.code || e.message}`; }
      }
      if (name === 'list_dir') {
        const rel = relOf(args.path || '.');
        if (rel === null) return `ERROR: path escapes the project root.`;
        try {
          const ents = fs.readdirSync(path.join(ROOT, rel || '.'), { withFileTypes: true })
            .filter(d => !SENSITIVE.test((rel ? rel + '/' : '') + d.name))
            .slice(0, 200).map(d => d.isDirectory() ? d.name + '/' : d.name);
          return ents.join('\n') || '(empty)';
        } catch (e) { return `ERROR: ${e.code || e.message}`; }
      }
      if (name === 'write_file') {
        const rel = relOf(args.path);
        if (!rel) return `ERROR: path escapes the project root.`;
        if (rel === 'forge' || rel.startsWith('forge/')) return `SCOPE GUARD: forge/ is orchestrator territory — workers never write Forge state.`;
        const hitF = ((item.scope || {}).forbidden || []).find(p => globMatch(rel, p));
        if (hitF) return `SCOPE GUARD: '${rel}' is in the FORBIDDEN scope of this item ('${hitF}') — the write is refused. If correctness requires it, call done with blocked=true and report.`;
        if (!(item.scope.allowed || []).some(p => globMatch(rel, p)))
          return `SCOPE GUARD: '${rel}' is OUTSIDE the allowed scope of this item (${item.scope.allowed.join(', ')}) — the write is refused. If correctness requires it, call done with blocked=true and report.`;
        try {
          fs.mkdirSync(path.dirname(path.join(ROOT, rel)), { recursive: true });
          fs.writeFileSync(path.join(ROOT, rel), String(args.content));
          if (!written.includes(rel)) written.push(rel);
          return `OK: wrote ${rel} (${String(args.content).length} chars)`;
        } catch (e) { return `ERROR: ${e.code || e.message}`; }
      }
      if (name === 'run_verify') {
        const keys = args.which === 'all' ? Object.keys(verifyCmds) : [args.which];
        if (!keys.length) return 'ERROR: no verification commands configured.';
        return keys.map(k => {
          if (!verifyCmds[k]) return `ERROR: '${k}' is not a configured verify command (${Object.keys(verifyCmds).join(', ') || 'none'}).`;
          const r = run(verifyCmds[k], { timeout: 300000 });
          return `[${k}] exit=${r.exit}\n${(r.tail || '').slice(-6000)}`;
        }).join('\n\n');
      }
      return `ERROR: unknown tool '${name}'.`;
    };

    const sys = [
      `You are a Forge API worker executing ONE work item in an existing codebase. You are not the architect and not the product owner.`,
      `Machine-enforced rules (not suggestions — the harness refuses violations):`,
      `- write_file works ONLY inside the item's allowed scope; forge/ and forbidden paths are refused.`,
      `- run_verify runs ONLY the project's configured verification commands.`,
      `- You cannot mark the item done; the orchestrator verifies your work independently afterwards.`,
      `Method: read what you need first; make focused changes; run_verify; iterate until the acceptance criteria pass; then call done with an honest summary (files changed, checks run, open questions).`,
      `If the brief has a hole or the scope is too narrow to do the work correctly: STOP and call done with blocked=true and the exact question — never invent product behavior, never work around the scope.`
    ].join('\n');

    const messages = [{ role: 'system', content: sys }, { role: 'user', content: briefText }];
    let tokIn = 0, tokOut = 0, turns = 0, finish = null;

    const providerDie = (detail) => {
      traceEvent({ outcome: 'provider-failure', item: item.id, model, detail: String(detail).slice(0, 200) });
      process.stderr.write(
        `PROVIDER FAILURE: ${detail}\nThis is the platform's fault, not the approach's. Record it WITHOUT burning the escalation ladder:\n` +
        `  forge task fail ${item.id} --kind provider --note "${String(detail).replace(/"/g, "'").slice(0, 120)}"\n` +
        `Then retry later, switch models (--model), or fall back to a Claude worker.\n`);
      process.exit(3);
    };

    const chat = async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), reqTimeoutMs);
      let res;
      try {
        res = await fetch(baseUrl + '/chat/completions', {
          method: 'POST', signal: ctl.signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, messages, tools, tool_choice: 'auto' })
        });
      } catch (e) {
        providerDie(`network/timeout error calling ${baseUrl}: ${e.name === 'AbortError' ? `no response within ${reqTimeoutMs}ms` : e.message}`);
      } finally { clearTimeout(timer); }
      if (res.status === 429 || res.status >= 500) providerDie(`HTTP ${res.status} from ${baseUrl}: ${(await res.text().catch(() => '')).slice(0, 300)}`);
      if (res.status === 401 || res.status === 403) die(`Provider auth error (HTTP ${res.status}): check ${keyEnv}. Keys are never stored by Forge — re-export and retry.`);
      if (!res.ok) die(`Provider rejected the request (HTTP ${res.status}): ${(await res.text().catch(() => '')).slice(0, 500)}`);
      const data = await res.json().catch(() => providerDie('unparseable JSON response'));
      if (data.usage) { tokIn += data.usage.prompt_tokens || 0; tokOut += data.usage.completion_tokens || 0; }
      return (data.choices && data.choices[0] && data.choices[0].message) || providerDie('response has no choices[0].message');
    };

    out(`API worker → ${item.id} via ${model} (${baseUrl}) — max ${maxTurns} turns, brief: ${fs.existsSync(briefFile) ? `forge/briefs/${item.id}.md` : 'generated skeleton'}`);
    while (turns < maxTurns && !finish) {
      turns++;
      const msg = await chat();
      messages.push(msg);
      const calls = msg.tool_calls || [];
      if (!calls.length) {
        messages.push({ role: 'user', content: 'Use the tools to act. When the work is complete (or blocked), call done.' });
        continue;
      }
      for (const c of calls) {
        let args = {}; try { args = JSON.parse(c.function.arguments || '{}'); } catch (_) { }
        if (c.function.name === 'done') {
          finish = { summary: String(args.summary || ''), blocked: !!args.blocked };
          messages.push({ role: 'tool', tool_call_id: c.id, content: 'acknowledged' });
          out(`[turn ${turns}] done${finish.blocked ? ' (BLOCKED)' : ''}`);
          break;
        }
        const result = execTool(c.function.name, args);
        out(`[turn ${turns}] ${c.function.name} ${String(args.path || args.which || '').slice(0, 80)}${String(result).startsWith('SCOPE GUARD') ? '  ← REFUSED (scope)' : ''}`);
        messages.push({ role: 'tool', tool_call_id: c.id, content: String(result) });
      }
    }

    // Record the dispatch in state (explicit lock — 'worker' loads read-only so the
    // lock is not held across minutes of API calls).
    acquireWorkLock();
    try {
      const w2 = readJson(WORK_FILE, { schema: 1, items: {}, order: [] });
      const it2 = w2.items[item.id];
      if (it2) {
        it2.dispatches = it2.dispatches || [];
        it2.dispatches.push({
          ts: ts(), agent: model, kind: 'api', turns, tokensIn: tokIn, tokensOut: tokOut,
          blocked: !!(finish && finish.blocked), filesWritten: written.slice(0, 50),
          note: finish ? finish.summary.slice(0, 500) : `turn cap (${maxTurns}) hit without done`
        });
        it2.updated = ts();
        writeJson(WORK_FILE, w2);
      }
    } finally { releaseWorkLock(); }
    regenDashboard();

    if (!finish)
      die(`Worker hit the turn cap (${maxTurns}) without calling done — that is a worker failure, not a provider failure.\n` +
          `  forge task fail ${item.id} --kind worker --note "turn cap: <what it was doing>"\n` +
          `Diagnose and narrow the brief before retrying; decompose if it cannot be narrowed.`);
    out(`\nWorker finished in ${turns} turn(s) — tokens in/out: ${tokIn.toLocaleString()}/${tokOut.toLocaleString()} — files written: ${written.length ? written.join(', ') : 'none'}`);
    out(`Worker summary: ${finish.summary || '(none given)'}`);
    if (finish.blocked)
      out(`\nWorker reports BLOCKED — resolve the blocker (spec/decision/scope), then re-dispatch or fall back to a Claude worker.\n  forge task fail ${item.id} --kind worker --note "blocked: ..."   or   forge task block ${item.id} --reason "..."`);
    else
      out(`\nThe worker's word proves nothing — verification stays independent:\n  forge task verify ${item.id}\n  forge task done ${item.id}   (only after verify passes)`);
  },

  // -- decisions / discoveries -------------------------------------------------
  // v0.5: a bare positional argument after 'add' is accepted as the title;
  // an entry with NO title at all is refused instead of silently logged as (untitled).
  decision() {
    if (argv[1] !== 'add') die('Usage: forge decision add --title t --decision d --why w [--authority human|forge]');
    const posTitle = argv[2] && !argv[2].startsWith('--') ? argv[2] : null;
    const title = opt('title') || posTitle;
    if (!title) die('Refused: a decision needs a title — nothing was recorded.\nUsage: forge decision add --title "..." --decision "..." --why "..." [--authority human|forge]');
    appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)',
      `\n### ${ts()} — ${title}\n- Authority: ${opt('authority') || 'forge'}\n- Decision: ${opt('decision') || ''}\n- Why: ${opt('why') || ''}\n`);
    regenDashboard();
    out('Decision recorded.');
  },

  // -- env (v0.34): which milestone is on which branch, read from the local repository. `refresh` fetches the
  // branches named in options.environments first: the one place Forge goes to the network for this, and only
  // because the owner ran it. The dashboard never fetches.
  env() {
    const sub = argv[1] && !argv[1].startsWith('--') ? argv[1] : 'list';
    if (!['list', 'refresh'].includes(sub)) die('Usage: forge env [--json] | forge env refresh');
    const cfg = loadConfig();
    if (!cfg) die('No forge/config.json. Run: forge init');
    const envs = dashEnvs(cfg);
    if (!envs.length) die('No branches are named yet. Name the ones a milestone travels through, in order:\n  forge config set options.environments "staging=staging, production=main"');
    if (sub === 'refresh') {
      const remote = gitCfg(cfg).remote;
      if (!hasRemote(cfg)) die(`Refused: no '${remote}' remote — there is nothing to fetch.`);
      for (const e of envs) {
        // an explicit refspec, so the local view of the branch moves even in a single-branch clone
        const r = git(['fetch', remote, `+refs/heads/${e.branch}:refs/remotes/${remote}/${e.branch}`], { timeout: 60000 });
        out(`${e.label} (${e.branch}): ${r.code === 0 ? 'fetched' : `not fetched — ${String(r.err || 'git fetch failed').split('\n').filter(Boolean).pop()}`}`);
      }
    }
    const w = readJson(WORK_FILE, { schema: 1, items: {}, order: [] });
    const R = envReach(w, cfg);
    if (sub === 'refresh') regenNow();
    if (flag('json')) { out(JSON.stringify(R, null, 2)); return; }
    const L = (() => { try { return computeLabels(w); } catch (_) { return { milestone: {} }; } })();
    const age = R.fetched ? (ms => ms < 90000 ? 'just now' : ms < 5400000 ? `${Math.round(ms / 60000)} min ago` : ms < 172800000 ? `${Math.round(ms / 3600000)} h ago` : `${Math.round(ms / 86400000)} days ago`)(Date.now() - R.fetched) : null;
    out(`Where each milestone is live — from your local repository${age ? `, last fetched ${age}` : ''}:`);
    const wl = Math.max(...R.envs.map(e => e.label.length)), wb = Math.max(...R.envs.map(e => e.branch.length));
    for (const e of R.envs) out(`  ${e.label.padEnd(wl)}  ${e.branch.padEnd(wb)}  ${!e.found ? 'not in your checkout' : !e.count ? 'no milestone on it yet' : `${e.count} milestone${e.count === 1 ? '' : 's'} · latest ${L.milestone[e.latest] ? L.milestone[e.latest] + ' ' : ''}${e.latest}`}`);
    const unknown = milestoneSeq(w).filter(m => (R.on[m] || []).some(x => x === null) && (R.on[m] || []).every(x => x !== true) && w.order.some(id => w.items[id].milestone === m && w.items[id].status === 'DONE')).length;
    if (unknown) out(`${unknown} milestone${unknown === 1 ? ' with closed tasks has' : 's with closed tasks have'} no commit or pull request recorded, so Forge cannot place ${unknown === 1 ? 'it' : 'them'}.`);
    if (sub !== 'refresh') out('This is your local view. To fetch these branches first: forge env refresh');
  },

  discovery() {
    if (argv[1] !== 'add') die('Usage: forge discovery add --title t --evidence e --impact i [--affects T1,T2]');
    const posTitle = argv[2] && !argv[2].startsWith('--') ? argv[2] : null;
    const title = opt('title') || posTitle;
    if (!title) die('Refused: a discovery needs a title — nothing was recorded.\nUsage: forge discovery add --title "..." --evidence "..." --impact "..." [--affects T1,T2]');
    appendMd(DISCOVERIES_FILE, '# Discoveries log (append-only, via forge CLI)',
      `\n### ${ts()} — ${title}\n- Evidence: ${opt('evidence') || ''}\n- Impact: ${opt('impact') || ''}\n- Affects: ${opt('affects') || '-'}\n`);
    regenDashboard();
    out('Discovery recorded. If it invalidates planned work, update the work graph now (block/cancel/add items) — a logged discovery with unhandled consequences is a failure.');
  },

  // -- defects (v0.24): what got past Forge — the quality measure the profiles are compared on ------
  // A defect is something wrong that Forge's checks let through: found when you test the milestone,
  // on staging or in production. It is recorded against the milestone that shipped it, which carries
  // the profile it ran under — so fast vs thorough can be compared on what escaped, not only on time.
  defect() {
    const sub = argv[1] && !argv[1].startsWith('--') ? argv[1] : 'list';
    const w = loadWork(); ensureMilestones(w);
    const FOUND = ['milestone-test', 'staging', 'production', 'other'];
    const SEV = ['low', 'medium', 'high'];
    if (sub === 'add') {
      const what = argv[2] && !argv[2].startsWith('--') ? argv[2] : opt('what');
      if (!what) die('Usage: forge defect add "<what is wrong>" --milestone <m> | --item <id>  --found milestone-test|staging|production|other [--severity low|medium|high]');
      let m = opt('milestone'); const itemId = opt('item');
      if (itemId) { const it = getItem(w, itemId); if (m && it.milestone && m !== it.milestone) die(`'${itemId}' belongs to milestone '${it.milestone}', not '${m}'.`); m = m || it.milestone; }
      if (!m) die('Refused: say which milestone shipped it: --milestone <m> (or --item <id> of the task that did).');
      if (!w.milestones[m]) die(`Unknown milestone '${m}'. See: forge milestone list`);
      const found = opt('found');
      if (!FOUND.includes(found)) die(`--found must be one of: ${FOUND.join(', ')}`);
      const severity = opt('severity') || 'medium';
      if (!SEV.includes(severity)) die(`--severity must be one of: ${SEV.join(', ')}`);
      w.defects = w.defects || [];
      const id = `D${w.defects.length + 1}`;
      const mc = (w.milestones[m] || {}).config || {};
      const prof = (mc.switches || []).length ? 'mixed' : mc.profile;   // a milestone whose profile changed mid-way is not one profile's
      w.defects.push({ id, ts: ts(), milestone: m, item: itemId || null, found, severity, what, profile: prof === undefined ? null : prof });
      saveWork(w);
      out(`Defect ${id} recorded against milestone ${m}${itemId ? ` (task ${itemId})` : ''} — found ${found}, ${severity}.`);
      out(`If it needs fixing, add the fix as a task: forge task add ... --origin human`);
      return;
    }
    if (sub === 'list') {
      const ds = (w.defects || []).filter(d => !opt('milestone') || d.milestone === opt('milestone'));
      if (!ds.length) { out('No defects recorded. forge defect add "<what>" --milestone <m> --found milestone-test|staging|production'); return; }
      for (const d of ds) out(`${d.id}  ${d.ts.slice(0, 10)}  ${d.milestone}${d.item ? ` / ${d.item}` : ''}  ${d.found}  ${d.severity}  ${d.what}`);
      return;
    }
    if (sub === 'report') {
      // per milestone: the profile it ran under, tasks done, first pass, verification time, defects that escaped
      const verifyMs = (m) => {
        let ms = 0;
        for (const id of w.order) { const t = w.items[id]; if (!t || t.milestone !== m) continue;
          for (const v of (t.verifications || [])) ms += v.wallMs || (v.results || []).reduce((a, r) => a + (r.durationMs || r.ms || 0), 0); }
        const g = ((w.gates || {})[m] || {}).verify; if (g) ms += g.wallMs || (g.results || []).reduce((a, r) => a + (r.durationMs || r.ms || 0), 0);
        return ms;
      };
      const rows = [];
      for (const m of milestoneSeq(w)) {
        const done = w.order.map(id => w.items[id]).filter(t => t && t.milestone === m && t.status === 'DONE');
        const ds = (w.defects || []).filter(d => d.milestone === m);
        if (!done.length && !ds.length) continue;
        const c = (w.milestones[m] || {}).config;
        const label = !c ? 'before v0.24' : (c.switches || []).length ? 'mixed' : (c.profile || 'none');
        rows.push({ m, profile: label, done: done.length, fp: done.filter(firstPass).length, vh: verifyMs(m) / 3.6e6, ds });
      }
      if (!rows.length) { out('Nothing to report yet: no milestone has finished tasks or recorded defects.'); return; }
      const pct = (a, b) => b ? `${Math.round(100 * a / b)}%` : '—';
      out(`# Defects and first pass by milestone (defects = what Forge's checks let through)`);
      out(`  ${'milestone'.padEnd(24)} ${'profile'.padEnd(13)} ${'tasks'.padStart(5)} ${'1st pass'.padStart(8)} ${'verify h'.padStart(8)} ${'defects'.padStart(7)}  found`);
      for (const r of rows) {
        const by = {}; for (const d of r.ds) by[d.found] = (by[d.found] || 0) + 1;
        out(`  ${r.m.padEnd(24)} ${r.profile.padEnd(13)} ${String(r.done).padStart(5)} ${pct(r.fp, r.done).padStart(8)} ${r.vh.toFixed(1).padStart(8)} ${String(r.ds.length).padStart(7)}  ${Object.entries(by).map(([k, n]) => `${k} ${n}`).join(', ') || '—'}`);
      }
      const byP = {};
      for (const r of rows) { const p = byP[r.profile] = byP[r.profile] || { ms: 0, done: 0, fp: 0, vh: 0, ds: 0, hi: 0 };
        p.ms++; p.done += r.done; p.fp += r.fp; p.vh += r.vh; p.ds += r.ds.length; p.hi += r.ds.filter(d => d.severity === 'high').length; }
      out(`\n# By profile`);
      for (const [k, p] of Object.entries(byP))
        out(`  ${k.padEnd(13)} ${p.ms} milestone(s) · ${p.done} task(s) · first pass ${pct(p.fp, p.done)} · verify ${(p.done ? 60 * p.vh / p.done : 0).toFixed(1)} min/task · ${p.ds} defect(s) (${p.hi} high) = ${p.done ? (10 * p.ds / p.done).toFixed(1) : '—'} per 10 tasks`);
      out(`\nA comparison needs a few milestones under each profile; one milestone is an anecdote.`);
      return;
    }
    die('Usage: forge defect add "<what>" --milestone <m>|--item <id> --found milestone-test|staging|production|other [--severity low|medium|high] | list [--milestone m] | report');
  },

  // -- components (v0.10; v0.19 routes into architecture / screens / tags) --------
  component() {
    const sub = argv[1];
    if (MUTATING) acquireWorkLock(); // v0.19.1: components.json writes are state writes
    const c = loadComps();
    if (sub === 'add' || sub === 'update') {
      const id = argv[2];
      if (!id || id.startsWith('--')) die('Usage: forge component add|update <id> [--name "..."] [--kind ...] [--route /path] [--mock spec/mocks/x.png] [--doc ...]\n(v0.19: prefer forge arch … for runtime parts and forge screen … for screens)');
      const cur = tagRef(c, id);
      if (sub === 'add' && cur) die(`'${id}' exists (${cur.type}) — use: forge component update ${id}`);
      if (sub === 'update' && !cur) die(`Unknown '${id}'. See: forge arch list · forge screen list`);
      const kind = opt('kind');
      // where does it belong? an existing entry stays where it is; a new one is routed by what it describes
      const type = cur ? cur.type
        : (opt('mock') || opt('route') || kind === 'frontend' || kind === 'screen') ? 'screen'
        : (kind && ARCH_KINDS.includes(kind)) ? 'component' : 'tag';
      const table = type === 'screen' ? c.screens : type === 'component' ? c.components : c.tags;
      const base = type === 'screen' ? { id, name: id, app: null, mock: null, route: null, doc: null, created: ts() }
        : type === 'component' ? { id, name: id, kind: kind || 'backend', runsOn: null, summary: null, evidence: [], confirmed: false, source: 'human', created: ts() }
        : { id, name: id, kind: kind || 'unspecified', created: ts() };
      const r = table[id] = Object.assign(base, table[id]);
      for (const k of ['name', 'route', 'mock', 'doc']) if (opt(k) !== null && (type === 'screen' || k === 'name' || k === 'doc')) r[k] = opt(k);
      if (kind !== null && type !== 'screen') r.kind = kind;
      r.updated = ts();
      saveComps(c);
      regenDashboard();
      out(`'${id}' ${sub === 'add' ? 'registered' : 'updated'} as ${type === 'component' ? 'an architecture part' : type === 'screen' ? 'a screen' : 'a tag'}. Tag work: forge task add ... --component ${id}` +
        (type === 'screen' && !r.app ? `\nAssign it to its app: forge screen update ${id} --app <architecture part>` : ''));
    } else if (sub === 'list') {
      const w = loadWork();
      const cnt = id => { const its = w.order.filter(i => w.items[i].component === id); return `${its.filter(i => w.items[i].status === 'DONE').length}/${its.length}`; };
      out(`Architecture parts (${Object.keys(c.components).length}) — forge arch list for detail`);
      for (const x of Object.values(c.components)) out(`  ${x.id} (${x.kind}${x.runsOn ? ` · ${x.runsOn}` : ''})${x.confirmed ? '' : ' · draft'} — ${cnt(x.id)} items`);
      out(`Screens (${Object.keys(c.screens).length}) — forge screen list for detail`);
      out(`Tags (${Object.keys(c.tags).length}): ${Object.values(c.tags).map(x => `${x.id} ${cnt(x.id)}`).join(' · ') || '—'}`);
    } else die('Usage: forge component add|update <id> [flags] | list   (v0.19: forge arch … · forge screen …)');
  },

  // -- architecture (v0.19) — runtime parts, where they run, who talks to whom ----
  arch() {
    const sub = argv[1];
    if (MUTATING) acquireWorkLock(); // v0.19.1: components.json writes are state writes
    const c = loadComps();
    const need = id => { if (!c.components[id]) die(`Unknown architecture part '${id}'. See: forge arch list`); return c.components[id]; };
    const setFields = (x) => {
      for (const [flagName, key] of [['name', 'name'], ['kind', 'kind'], ['runs-on', 'runsOn'], ['summary', 'summary'], ['doc', 'doc']])
        if (opt(flagName) !== null) x[key] = opt(flagName) || null;
      for (const e of optAll('evidence')) {
        const [p, ...why] = String(e).split('::');
        if (!x.evidence.some(v => v.path === p)) x.evidence.push({ path: p, why: why.join('::') || null });
      }
      if (flag('confirm')) { x.confirmed = true; x.confirmedTs = ts(); }
      x.updated = ts();
    };
    if (sub === 'add' || sub === 'update') {
      const id = argv[2];
      if (!id || id.startsWith('--')) die('Usage: forge arch add|update <id> --name "Member app" --kind frontend|backend|db|auth|job|storage|hosting|integration --runs-on "Browser" [--summary "..."] [--evidence path::why]... [--confirm]');
      if (sub === 'add' && tagRef(c, id)) die(`'${id}' already exists (${tagRef(c, id).type}). Use: forge arch update ${id}`);
      if (sub === 'update') need(id);
      const x = c.components[id] = c.components[id] || { id, name: id, kind: 'backend', runsOn: null, summary: null, evidence: [], confirmed: false, source: process.env.FORGE_UPGRADE ? 'agent' : 'human', created: ts() };
      setFields(x);
      if (x.kind && !ARCH_KINDS.includes(x.kind)) out(`Note: kind '${x.kind}' is not one of ${ARCH_KINDS.join(', ')} — it is drawn in the neutral colour.`);
      saveComps(c); regenDashboard();
      out(`Architecture part '${id}' ${sub === 'add' ? 'added' : 'updated'} — ${x.name} (${x.kind}${x.runsOn ? ` · runs on ${x.runsOn}` : ' · runs on: not set'})${x.confirmed ? ' · confirmed' : ' · draft'}`);
    } else if (sub === 'link' || sub === 'unlink') {
      const from = argv[2], to = argv[3];
      if (!from || !to || from.startsWith('--') || to.startsWith('--')) die(`Usage: forge arch ${sub} <from> <to>${sub === 'link' ? ' --label "supabase-js · sign-in" [--planned] [--confirm]' : ''}`);
      need(from); need(to);
      const i = c.edges.findIndex(e => e.from === from && e.to === to);
      if (sub === 'unlink') { if (i < 0) die(`No link ${from} → ${to}.`); c.edges.splice(i, 1); saveComps(c); regenDashboard(); out(`Unlinked ${from} → ${to}.`); return; }
      const e = i >= 0 ? c.edges[i] : { from, to, label: null, planned: false, confirmed: false, source: process.env.FORGE_UPGRADE ? 'agent' : 'human', created: ts() };
      if (opt('label') !== null) e.label = opt('label') || null;
      if (flag('planned')) e.planned = true;
      if (flag('built')) e.planned = false;
      if (flag('confirm')) e.confirmed = true;
      if (i < 0) c.edges.push(e);
      saveComps(c); regenDashboard();
      out(`${i < 0 ? 'Linked' : 'Updated'} ${from} → ${to}${e.label ? ` (${e.label})` : ''}${e.planned ? ' · planned' : ''}.`);
    } else if (sub === 'confirm') {
      const ids = flag('all') ? Object.keys(c.components) : argv.slice(2).filter(a => !a.startsWith('--'));
      if (!ids.length) die('Usage: forge arch confirm <id>... | --all   (records that YOU checked the drawing against reality)');
      for (const id of ids) { const x = need(id); x.confirmed = true; x.confirmedTs = ts(); }
      for (const e of c.edges) if (ids.includes(e.from) && ids.includes(e.to)) e.confirmed = true;
      saveComps(c); regenDashboard();
      out(`Confirmed ${ids.length} part(s)${flag('all') ? ' and every link between them' : ' and the links among them'}.`);
    } else if (sub === 'remove') {
      const id = argv[2]; need(id);
      const w = loadWork();
      const tagged = w.order.filter(i => w.items[i].component === id);
      if (tagged.length && !opt('reason')) die(`Refused: ${tagged.length} item(s) are tagged '${id}' (${tagged.slice(0, 4).join(', ')}…). Re-tag them first, or pass --reason to keep the tags as plain tags.`);
      if (tagged.length) c.tags[id] = { id, name: c.components[id].name, kind: c.components[id].kind, created: ts() };
      delete c.components[id];
      c.edges = c.edges.filter(e => e.from !== id && e.to !== id);
      for (const s of Object.values(c.screens)) if (s.app === id) s.app = null;
      saveComps(c); regenDashboard();
      out(`Removed architecture part '${id}' and its links.${tagged.length ? ' Its items keep the tag (now a plain tag).' : ''}`);
    } else if (sub === 'lanes') {
      const v = argv[2];
      if (!v || v.startsWith('--')) { out(`Lane order: ${laneOrder(c).join(' → ') || '—'}${c.lanes ? ' (pinned)' : ' (derived: Browser first, external services last)'}`); return; }
      c.lanes = v === 'auto' ? null : v.split(',').map(s => s.trim()).filter(Boolean);
      saveComps(c); regenDashboard();
      out(`Lane order ${c.lanes ? 'pinned' : 'derived'}: ${laneOrder(c).join(' → ')}`);
    } else if (sub === 'scan') {
      // in a dry run the state is a throwaway copy but the code to read is the real repo (read-only)
      const res = archScan(process.env.FORGE_SCAN_ROOT || PROJECT);
      if (flag('json')) { out(JSON.stringify(res, null, 2)); return; }
      out(`# Architecture scan — evidence from the repo (${res.scanned} files read, zero tokens)`);
      out(`A proposal, not a finding: names and splits are for the agent pass; confirmation is yours.\n`);
      const byLane = {};
      for (const x of res.components) (byLane[x.runsOn] = byLane[x.runsOn] || []).push(x);
      const tmp = emptyComps(); for (const x of res.components) tmp.components[x.id] = x;
      for (const lane of laneOrder(tmp)) {
        out(`${lane}`);
        for (const x of byLane[lane] || []) out(`  ${x.id} — ${x.name} (${x.kind})${x.confidence !== 'high' ? ` · ${x.confidence} confidence` : ''}\n      ${x.evidence.slice(0, 3).map(e => `${e.path}${e.why ? ` — ${e.why}` : ''}`).join('\n      ')}`);
      }
      if (res.edges.length) { out('\nLinks'); for (const e of res.edges) out(`  ${e.from} → ${e.to}${e.label ? ` (${e.label})` : ''}${e.confidence !== 'high' ? ` · ${e.confidence}` : ''}`); }
      if (res.notes.length) { out('\nNotes'); for (const n of res.notes) out(`  ${n}`); }
      if (!flag('write')) { out(`\nNothing written. Record as drafts: forge arch scan --write`); return; }
      let added = 0, merged = 0;
      for (const x of res.components) {
        const ex = c.components[x.id];
        if (ex) { for (const ev of x.evidence) if (!ex.evidence.some(v => v.path === ev.path && v.why === ev.why)) { ex.evidence.push(ev); merged++; } if (!ex.runsOn) ex.runsOn = x.runsOn; continue; }
        if (c.screens[x.id] || c.tags[x.id]) continue; // never shadow an existing screen/tag id
        c.components[x.id] = { id: x.id, name: x.name, kind: x.kind, runsOn: x.runsOn, summary: null, evidence: x.evidence, confirmed: false, source: 'scan', confidence: x.confidence, created: ts(), updated: ts() };
        added++;
      }
      let linked = 0;
      for (const e of res.edges) if (c.components[e.from] && c.components[e.to] && !c.edges.some(y => y.from === e.from && y.to === e.to)) { c.edges.push({ from: e.from, to: e.to, label: e.label, planned: false, confirmed: false, source: 'scan', created: ts() }); linked++; }
      saveComps(c); regenDashboard();
      out(`\nWritten as drafts: ${added} new part(s), ${linked} link(s), ${merged} evidence line(s) merged into existing parts. Confirmed parts were not changed.` +
        `\nNext: name, split and link them (forge arch update/link), assign screens (forge screen assign <app> …), then: forge arch confirm --all`);
    } else if (sub === 'list' || !sub) {
      const w = loadWork();
      if (flag('json')) { out(JSON.stringify(c, null, 2)); return; }
      const parts = Object.values(c.components);
      if (!parts.length) { out('No architecture recorded. Draft it from the repo: forge arch scan (then --write).'); return; }
      const cnt = id => { const its = w.order.filter(i => archOfTag(c, w.items[i].component) === id); return `${its.filter(i => w.items[i].status === 'DONE').length}/${its.length}`; };
      for (const lane of laneOrder(c)) {
        out(lane);
        for (const x of parts.filter(p => (p.runsOn || 'Unplaced') === lane)) {
          const outE = c.edges.filter(e => e.from === x.id).map(e => `${e.to}${e.label ? ` (${e.label})` : ''}${e.planned ? ' planned' : ''}`);
          const scr = Object.values(c.screens).filter(s => s.app === x.id).length;
          out(`  ${x.confirmed ? '✓' : '·'} ${x.id} — ${x.name} (${x.kind}) · ${cnt(x.id)} items${scr ? ` · ${scr} screen(s)` : ''}${outE.length ? `\n      → ${outE.join(', ')}` : ''}`);
        }
      }
      out(`\n✓ confirmed · draft. ${parts.filter(x => !x.confirmed).length} draft part(s).`);
    } else die('Usage: forge arch scan [--write|--json] | list [--json] | add|update <id> [flags] | link|unlink <from> <to> | confirm <id>…|--all | remove <id> | lanes [a,b,…|auto]');
  },

  // -- screens (v0.19) — UI screens and their mocks, each belonging to an app -----
  screen() {
    const sub = argv[1];
    if (MUTATING) acquireWorkLock(); // v0.19.1: components.json writes are state writes
    const c = loadComps();
    if (sub === 'add' || sub === 'update') {
      const id = argv[2];
      if (!id || id.startsWith('--')) die('Usage: forge screen add|update <id> [--name "..."] [--app <architecture part>] [--mock spec/mocks/x.png] [--route /path] [--doc ...]');
      if (sub === 'add' && tagRef(c, id)) die(`'${id}' already exists (${tagRef(c, id).type}). Use: forge screen update ${id}`);
      if (sub === 'update' && !c.screens[id]) die(`Unknown screen '${id}'. See: forge screen list`);
      const s = c.screens[id] = c.screens[id] || { id, name: id, app: null, mock: null, route: null, doc: null, created: ts() };
      for (const k of ['name', 'mock', 'route', 'doc']) if (opt(k) !== null) s[k] = opt(k) || null;
      if (opt('app') !== null) {
        const a = opt('app') === 'none' ? null : (opt('app') || null);
        if (a && !c.components[a]) die(`Unknown app '${a}' — screens belong to an architecture part (or --app none for a standalone page such as a journey map). See: forge arch list`);
        s.app = a; s.standalone = opt('app') === 'none';
      }
      s.updated = ts();
      saveComps(c); regenDashboard();
      out(`Screen '${id}' ${sub === 'add' ? 'added' : 'updated'}${s.app ? ` — in ${c.components[s.app].name}` : ' — not assigned to an app yet'}.`);
    } else if (sub === 'assign') {
      const app = argv[2];
      if (!app || app.startsWith('--')) die('Usage: forge screen assign <app> <screen>... | --match "<regex on id or name>"');
      if (app !== 'none' && !c.components[app]) die(`Unknown app '${app}'. See: forge arch list`);
      let ids = argv.slice(3).filter(a => !a.startsWith('--') && a !== opt('match'));
      if (opt('match')) { let re; try { re = new RegExp(opt('match'), 'i'); } catch (e) { die(`Bad --match: ${e.message}`); } ids = ids.concat(Object.values(c.screens).filter(s => re.test(s.id) || re.test(s.name || '')).map(s => s.id)); }
      ids = [...new Set(ids)];
      const unknown = ids.filter(i => !c.screens[i]);
      if (unknown.length) die(`Unknown screen(s): ${unknown.join(', ')} — nothing assigned.`);
      if (!ids.length) die('No screens matched — nothing assigned.');
      for (const i of ids) { c.screens[i].app = app === 'none' ? null : app; c.screens[i].standalone = app === 'none'; c.screens[i].updated = ts(); }
      saveComps(c); regenDashboard();
      out(`${ids.length} screen(s) → ${app === 'none' ? 'standalone (in no app, on purpose)' : c.components[app].name}: ${ids.slice(0, 10).join(', ')}${ids.length > 10 ? '…' : ''}`);
    } else if (sub === 'list' || !sub) {
      const w = loadWork();
      const all = Object.values(c.screens);
      if (!all.length) { out('No screens registered.'); return; }
      const groups = {};
      for (const s of all) (groups[s.app || ''] = groups[s.app || ''] || []).push(s);
      for (const [app, ss] of Object.entries(groups).sort((a, b) => (a[0] ? 0 : 1) - (b[0] ? 0 : 1))) {
        out(`${app ? `${c.components[app] ? c.components[app].name : app} (${app})` : 'Not assigned to an app'} — ${ss.length}`);
        for (const s of ss) { const its = w.order.filter(i => w.items[i].component === s.id); out(`  ${s.id}${s.name && s.name !== s.id ? ` — ${s.name}` : ''}${s.route ? ` · ${s.route}` : ''}${s.mock ? ' · mock' : ''} · ${its.filter(i => w.items[i].status === 'DONE').length}/${its.length} items`); }
      }
    } else die('Usage: forge screen add|update <id> [flags] | assign <app> <id>…|--match re | list');
  },

  // -- autopilot (v0.20) — keep building between tasks; stop only for a human -------
  autopilot() {
    const sub = argv[1] || 'status';
    const cfg = loadConfig();
    if (!cfg) die('No forge/config.json. Run: forge init');
    const raw = loadProjectConfig(); // v0.24: writes go to the project's own values, never the merged view
    const w = loadWork(); ensureMilestones(w);
    if (sub === 'on') {
      raw.options = raw.options || {};
      raw.options.autopilot = 'on';
      if (opt('max-items') !== null) raw.options.autopilotMaxItems = parseInt(opt('max-items'), 10) || 0;
      if (opt('hours') !== null) raw.options.autopilotMaxHours = parseFloat(opt('hours')) || 0;
      writeJson(CONFIG_FILE, raw);
      cfg.options = cfg.options || {};
      cfg.options.autopilot = 'on';
      if (opt('max-items') !== null) cfg.options.autopilotMaxItems = parseInt(opt('max-items'), 10) || 0;
      if (opt('hours') !== null) cfg.options.autopilotMaxHours = parseFloat(opt('hours')) || 0;
      writeJson(AUTOPILOT_FILE, { since: ts(), startDone: doneCount(w), continues: 0, nudges: 0 });
      traceEvent({ outcome: 'autopilot-on', maxItems: cfg.options.autopilotMaxItems || 0, maxHours: cfg.options.autopilotMaxHours || 0 });
      regenDashboard();
      const ap = autopilotCfg(cfg);
      const d = autopilotDecision(w, cfg, readJson(AUTOPILOT_FILE, {}));
      out(`Autopilot ON${ap.maxItems ? ` · stops after ${ap.maxItems} task(s)` : ''}${ap.maxHours ? ` · stops after ${ap.maxHours}h` : ''}.`);
      out(`It keeps taking the next task of the current milestone and stops only for you: milestone ready to test, a question, an escalation, nothing startable, a run limit, or no progress.`);
      out(d.go ? `Next: ${d.label} — ${d.next.title}` : `Right now it would stop: ${d.reason}`);
      out(`\nTo follow it from your phone:\n  1. run the session with Remote Control:  claude --remote-control   (or /remote-control inside a session)\n  2. in /config enable "Push when actions required" and "Push when Claude decides"\n  3. keep the Mac awake while it runs:      caffeinate -i\n  4. make sure the build loop's commands are allowed without prompts — any permission prompt pauses the run until you answer it\nThen say "continue" in the session. Turn it off with: forge autopilot off`);
    } else if (sub === 'off') {
      raw.options = raw.options || {};
      raw.options.autopilot = 'off';
      writeJson(CONFIG_FILE, raw);
      const run = readJson(AUTOPILOT_FILE, {});
      writeJson(AUTOPILOT_FILE, Object.assign(run, { stopped: { kind: 'user', reason: opt('reason') || 'turned off', ts: ts() } }));
      traceEvent({ outcome: 'autopilot-off', reason: opt('reason') || null });
      regenDashboard();
      out('Autopilot OFF — the session stops after each task again.');
    } else if (sub === 'run') {
      // v0.22: the runner — one fresh `claude -p` process per task. Context resets by construction;
      // the child session's Stop hook (runner mode) settles its one task and never nudges on. Stops
      // exactly where in-session autopilot stops: a question, an escalation, a gate, nothing startable,
      // a run limit — plus two consecutive processes that changed nothing.
      if (autopilotMode(cfg) !== 'runner')
        die(`Refused: options.autopilotMode is '${autopilotMode(cfg)}'. The runner drives the build loop from outside the session, so in-session autopilot must stand down:\n` +
            `  forge config set options.autopilotMode runner\n` +
            `(back to one long session: forge config set options.autopilotMode session)`);
      const maxItems = parseInt(opt('max-items'), 10) || autopilotCfg(cfg).maxItems || 0;
      const maxHours = parseFloat(opt('hours')) || autopilotCfg(cfg).maxHours || 0;
      const dry = flag('dry-run');
      const claudeBin = process.env.FORGE_CLAUDE || 'claude';
      const extra = String(opt('args') || (cfg.options || {}).runnerArgs || '--permission-mode acceptEdits').split(/\s+/).filter(Boolean);
      if (opt('model')) extra.push('--model', opt('model'));
      const l0 = loadLock();
      if (l0 && !l0.released && lockFresh(l0) && !dry)
        die(`Refused: an orchestrator session is active in this project (${String(l0.sessionId).slice(0, 8)}…, last wrote ${lockAge(l0)}). Close it first — two orchestrators on one tree is the edit war the lock exists to prevent.`);
      const run = { since: ts(), startDone: doneCount(w), continues: 0, nudges: 0, mode: 'runner', sessions: 0 };
      if (!dry) writeJson(AUTOPILOT_FILE, run);
      traceEvent({ outcome: 'runner-start', maxItems, maxHours, dry });
      const q = a => /[\s"'$`\\]/.test(a) ? `'${a.replace(/'/g, `'\\''`)}'` : a;
      let noProgress = 0, stop = null;
      for (;;) {
        const cfgN = loadConfig() || cfg;
        if (autopilotMode(cfgN) !== 'runner' || (cfgN.options || {}).autopilot === 'off' && run.sessions) { stop = { kind: 'user', reason: 'autopilot turned off (forge autopilot off / options.autopilotMode)' }; break; }
        const wN = readJson(WORK_FILE, { items: {}, order: [] }); try { ensureMilestones(wN); } catch (_) { }
        const d = autopilotDecision(wN, cfgN, Object.assign({}, run, { since: run.since }));
        const did = doneCount(wN) - run.startDone;
        if (maxItems && did >= maxItems) { stop = { kind: 'limit', reason: `run limit reached: ${did} task(s) done this run (max ${maxItems})`, ask: 'Restart the runner when you are ready.' }; break; }
        if (maxHours && Date.now() - Date.parse(run.since) >= maxHours * 3600000) { stop = { kind: 'limit', reason: `run limit reached: ${maxHours}h since the runner started`, ask: 'Restart the runner when you are ready.' }; break; }
        if (!d.go) { stop = d; break; }
        // v0.23: a question blocks its task, not the run — shown here once, the runner carries on with independent work
        if (d.question && !(run.askedQuestions || []).includes(d.question.key)) {
          out(`\n❓ QUESTION WAITING — ${d.question.label}: ${d.question.reason}\n   Answer in a session (or forge task update / decision add), then: forge task unblock ${d.question.id}. The runner continues with independent tasks.`);
          run.askedQuestions = [...(run.askedQuestions || []), d.question.key];
        }
        const prompt = [`AUTOPILOT RUNNER — this session does exactly ONE task, then ends.`,
          `Task: ${d.label} — ${d.next.title}.`,
          d.prepare ? `It is still thin: write its acceptance criteria from the spec and its file scope first (forge task update ${d.next.id} --criterion-add "…::check" --allowed "…")${sw(cfgN, 'itemShape') === 'refuse' ? ', at most 6 criteria (split side by side into sibling tasks with --origin split --parent if it needs more)' : ''}.` : '',
          `Run the build loop for it: forge task start ${d.next.id} → brief → dispatch (record every launch) → verify → review → forge task done ${d.next.id}. No progress summary in between.`,
          `If a product question comes up: forge task block ${d.next.id} --question "…" --option a="…" --option b="…" --recommend a and end your turn with that question as the first line — the runner shows it and carries on with independent tasks (it stops when nothing independent is left).`,
          `When the task is DONE (or blocked, or failed with a diagnosis), end your turn with one line. Do NOT start another task; the runner starts the next one in a fresh process.`].filter(Boolean).join('\n');
        const args = ['-p', prompt, ...extra];
        if (dry) { out(`Would run (${d.label} — ${d.next.title}):\n  ${q(claudeBin)} ${args.map(q).join(' ')}`); stop = { kind: 'dry-run', reason: 'dry run — nothing started' }; break; }
        const key0 = progressKey(wN);
        out(`\n▶ ${d.label} — ${d.next.title}\n  ${claudeBin} -p … ${extra.join(' ')}  (fresh process, ${run.sessions + 1}${run.sessions === 0 ? 'st' : run.sessions === 1 ? 'nd' : run.sessions === 2 ? 'rd' : 'th'} of this run)`);
        const r = spawnSync(claudeBin, args, { cwd: PROJECT, stdio: 'inherit', env: process.env });
        run.sessions++;
        if (r.error) { stop = { kind: 'error', reason: `could not start '${claudeBin}': ${r.error.message}`, ask: 'Is Claude Code installed and on PATH? Set FORGE_CLAUDE=<path> otherwise.' }; break; }
        const wA = readJson(WORK_FILE, { items: {}, order: [] }); try { ensureMilestones(wA); } catch (_) { }
        if (progressKey(wA) === key0) {
          noProgress++;
          out(`  (exit ${r.status}; the plan did not move${noProgress > 1 ? ' — second time in a row' : ''})`);
          if (noProgress >= 2) { stop = { kind: 'no-progress', reason: `two consecutive processes changed nothing in the plan (last exit ${r.status})`, ask: 'Open a session in this project and read what the last one said; the cause is usually a permission prompt or a verify that cannot run unattended.' }; break; }
        } else { noProgress = 0; run.continues++; }
        run.stopped = undefined;
        writeJson(AUTOPILOT_FILE, run);
      }
      if (!dry) { writeJson(AUTOPILOT_FILE, Object.assign(run, { stopped: { kind: stop.kind, reason: stop.reason, ts: ts(), key: progressKey(readJson(WORK_FILE, { items: {}, order: [] })) } })); regenDashboard(); }
      traceEvent({ outcome: 'runner-stop', kind: stop.kind, sessions: run.sessions, done: doneCount(readJson(WORK_FILE, { items: {}, order: [] })) - run.startDone });
      out(`\nRUNNER STOPS: ${stop.reason}${stop.ask ? `\n${stop.ask}` : ''}\n${run.sessions} process(es) · ${doneCount(readJson(WORK_FILE, { items: {}, order: [] })) - run.startDone} task(s) done this run.`);
      if (['question', 'escalation', 'gate', 'stuck', 'boundary'].includes(stop.kind)) process.exit(3);
    } else if (sub === 'status') {
      const ap = autopilotCfg(cfg); const run = readJson(AUTOPILOT_FILE, {});
      out(`Autopilot: ${ap.on ? 'ON' : 'off'}${ap.maxItems ? ` · max ${ap.maxItems} task(s)` : ''}${ap.maxHours ? ` · max ${ap.maxHours}h` : ''}${autopilotMode(cfg) === 'runner' ? ' · mode: runner (forge autopilot run)' : ''}`);
      if (run.since) out(`  run since ${run.since.slice(0, 16).replace('T', ' ')} · ${doneCount(w) - (run.startDone || 0)} task(s) done · ${run.continues || 0} continue(s)`);
      if (run.stopped) out(`  last stop: ${run.stopped.kind} — ${run.stopped.reason} (${String(run.stopped.ts).slice(0, 16).replace('T', ' ')})`);
      const d = autopilotDecision(w, cfg, run);
      out(d.go ? `  now: would continue with ${d.label} — ${d.next.title}` : `  now: would stop — ${d.reason}`);
    } else die('Usage: forge autopilot on [--max-items N] [--hours H] | off [--reason ..] | status | run [--max-items N] [--hours H] [--dry-run] [--model <id>] [--args "…"]');
  },

  // -- upgrade (v0.19) — bring this plan to the installed Forge's standards --------
  upgrade() {
    const sub = argv[1] && !argv[1].startsWith('--') ? argv[1] : 'status';
    const scriptArg = () => {
      const s = argv[2];
      if (!s || s.startsWith('--')) die(`Usage: forge upgrade ${sub} forge/changes/<date>-upgrade-<step>.sh`);
      const abs = path.resolve(PROJECT, s);
      if (!fs.existsSync(abs)) die(`No such script: ${s}`);
      return { abs, rel: path.relative(PROJECT, abs).split(path.sep).join('/'), text: fs.readFileSync(abs, 'utf8') };
    };
    if (sub === 'status') {
      const st = upgradeStatus();
      if (flag('json')) { out(JSON.stringify({ forge: VERSION, steps: st }, null, 2)); return; }
      const met = st.filter(s => s.done).length;
      out(`# Forge upgrade — plan standards of Forge v${VERSION}: ${met}/${st.length} met`);
      for (const s of st) {
        out(`  ${s.done ? '✓' : s.kind === 'auto' ? '✗' : '!'} ${s.id} (since ${s.since}, ${s.kind === 'auto' ? 'automatic' : 'needs judgement'}) — ${s.title}${s.accepted ? ` · accepted as-is: ${s.accepted.reason}` : ''}`);
        for (const f of s.findings) out(`      - ${f}`);
      }
      for (const l of configUpgradeLines()) out(l);
      const autoLeft = st.filter(s => !s.done && s.kind === 'auto');
      const revLeft = st.filter(s => !s.done && s.kind === 'review');
      if (!autoLeft.length && !revLeft.length) { out('\nThis plan meets every standard of the installed Forge.'); return; }
      out('\nNext:');
      if (autoLeft.length) out(`  forge upgrade apply   — ${autoLeft.length} automatic step(s); state is backed up first`);
      for (const s of revLeft) out(UPGRADE_STEPS.find(x => x.id === s.id).direct ? `  ${s.id}: ${s.how}\n     → or keep it as it is: forge upgrade accept ${s.id} --reason "..."` : `  ${s.id}: ${s.how}\n     → the agent writes forge/changes/<date>-upgrade-${s.id}.sh; you review it with: forge upgrade dry-run <script>; then: forge upgrade run <script>\n     → or keep the plan as it is: forge upgrade accept ${s.id} --reason "..."`);
      return;
    }
    if (sub === 'apply') {
      const st = upgradeStatus().filter(s => !s.done && s.kind === 'auto');
      if (!st.length) { out('No automatic steps pending. forge upgrade shows what is left.'); return; }
      const backup = backupState('apply');
      const w = loadWork();
      for (const s of st) UPGRADE_STEPS.find(x => x.id === s.id).apply({ w });
      (w.upgrade = w.upgrade || { history: [], accepted: {} }).history = (w.upgrade.history || []).concat([{ ts: ts(), kind: 'apply', steps: st.map(s => s.id), backup, forge: VERSION }]);
      saveWork(w);
      w.upgrade.history[w.upgrade.history.length - 1].postState = stateSha();
      writeJson(WORK_FILE, w);
      traceEvent({ outcome: 'upgrade-apply', steps: st.map(s => s.id), backup });
      out(`Applied ${st.length} automatic step(s): ${st.map(s => s.id).join(', ')}. Backup: ${backup} (forge upgrade revert restores it).`);
      const left = upgradeStatus().filter(s => !s.done);
      if (left.length) out(`Still open (needs judgement): ${left.map(s => s.id).join(', ')} — forge upgrade shows how.`);
      return;
    }
    if (sub === 'accept') {
      const id = argv[2]; const s = UPGRADE_STEPS.find(x => x.id === id);
      if (!s) die(`Unknown step '${id}'. Steps: ${UPGRADE_STEPS.map(x => x.id).join(', ')}`);
      if (s.kind === 'auto') die(`'${id}' is automatic — apply it (forge upgrade apply); there is nothing to judge.`);
      if (!opt('reason')) die('Refused: accepting a step as-is needs --reason "..." — it is recorded as your decision.');
      const w = loadWork();
      w.upgrade = w.upgrade || { history: [], accepted: {} };
      w.upgrade.accepted = Object.assign({}, w.upgrade.accepted, { [id]: { ts: ts(), reason: opt('reason'), forge: VERSION } });
      saveWork(w);
      appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)', `\n### ${ts()} — upgrade: keep '${id}' as it is\n- Authority: human\n- Decision: the plan stays as it is for the '${id}' standard\n- Why: ${opt('reason')}\n`);
      out(`Recorded: '${id}' accepted as-is.`);
      return;
    }
    if (sub === 'dry-run') {
      const s = scriptArg();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-upgrade-'));
      try {
        fs.mkdirSync(path.join(tmp, 'forge', 'state'), { recursive: true });
        for (const f of [CONFIG_FILE, WORK_FILE, COMPONENTS_FILE, DECISIONS_FILE, DISCOVERIES_FILE])
          if (fs.existsSync(f)) fs.copyFileSync(f, path.join(tmp, path.relative(PROJECT, f)));
        const before = planShape(normalizeWorkForShape(readJson(WORK_FILE, { items: {}, order: [] })), loadComps());
        const r = runChangeScript(s.abs, tmp);
        const wAfter = readJson(path.join(tmp, 'forge', 'state', 'work.json'), { items: {}, order: [] });
        const cAfter = normalizeComps(readJson(path.join(tmp, 'forge', 'state', 'components.json'), null));
        const after = planShape(normalizeWorkForShape(wAfter), cAfter);
        const d = diffShape(before, after);
        out(`# Dry run of ${s.rel} on a throwaway copy of this project's state`);
        out(`Script exit: ${r.code}${r.code === 0 ? ' (ok)' : ' — FAILED'}`);
        if (r.out) out('\n--- script output ---\n' + r.out.split('\n').slice(-60).join('\n') + '\n---------------------');
        out('\nWhat would change:');
        out(d.lines.length ? d.lines.map(l => '  ' + l).join('\n') : '  nothing');
        if (d.danger.length) out('\n⚠ Touches work history (never expected from an upgrade):\n' + d.danger.map(l => '  ' + l).join('\n'));
        const ok = r.code === 0 && !d.danger.length;
        const rec = readJson(UPGRADE_FILE, { dryRuns: [] });
        rec.dryRuns = (rec.dryRuns || []).filter(x => x.script !== s.rel).concat([{ script: s.rel, scriptSha: sha(s.text), stateSha: stateSha(), ok, ts: ts() }]).slice(-20);
        writeJson(UPGRADE_FILE, rec);
        out(ok ? `\nLooks safe. Apply it for real: forge upgrade run ${s.rel}` : `\nNot applicable as it stands — fix the script and dry-run again.`);
        if (!ok) process.exitCode = 1;
      } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { } }
      return;
    }
    if (sub === 'run') {
      const s = scriptArg();
      const rec = readJson(UPGRADE_FILE, { dryRuns: [] });
      const dr = (rec.dryRuns || []).find(x => x.script === s.rel);
      if (!dr || dr.scriptSha !== sha(s.text)) die(`Refused: dry-run this exact script first — forge upgrade dry-run ${s.rel}`);
      if (!dr.ok) die(`Refused: the last dry-run of this script failed or touched work history. Fix it and dry-run again.`);
      if (dr.stateSha !== stateSha() && !flag('force')) die(`Refused: the plan changed since the dry-run (${dr.ts}). Dry-run again so what you reviewed is what runs.`);
      const backup = backupState(path.basename(s.rel, '.sh'));
      const step = (s.text.match(/^#\s*forge-upgrade-step:\s*([\w-]+)/m) || [])[1] || null;
      // v0.19.1: the run is recorded BEFORE it starts, so a run that is killed part-way can still be reverted
      const record = patch => {
        acquireWorkLock();
        const w0 = readJson(WORK_FILE, { items: {}, order: [] });
        w0.upgrade = w0.upgrade || { history: [], accepted: {} };
        const h = w0.upgrade.history = w0.upgrade.history || [];
        const i = h.findIndex(x => x.kind === 'run' && x.backup === backup);
        if (i < 0) h.push(Object.assign({ ts: ts(), kind: 'run', script: s.rel, step, ok: null, backup, forge: VERSION }, patch));
        else Object.assign(h[i], patch);
        writeJson(WORK_FILE, w0);
        releaseWorkLock();
      };
      record({});
      const r = runChangeScript(s.abs, PROJECT);
      out(r.out);
      record({ ok: r.code === 0 });
      record({ postState: stateSha() });
      regenDashboard();
      traceEvent({ outcome: r.code === 0 ? 'upgrade-run' : 'upgrade-run-failed', script: s.rel, step, backup });
      appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)', `\n### ${ts()} — upgrade${step ? ` '${step}'` : ''}: ${s.rel}\n- Authority: human\n- Decision: applied the reviewed change script ${s.rel}${r.code === 0 ? '' : ' (it FAILED part-way)'}\n- Why: bring the plan to the standards of Forge v${VERSION}; backup ${backup}\n`);
      if (r.code !== 0) die(`\nThe script failed part-way (exit ${r.code}). State is partly changed. Restore it: forge upgrade revert`);
      out(`\nApplied. Backup: ${backup} — forge upgrade revert restores it while nothing else has changed.`);
      const left = upgradeStatus().filter(x => !x.done);
      out(left.length ? `Still open: ${left.map(x => x.id).join(', ')} — forge upgrade` : 'This plan now meets every standard of the installed Forge.');
      return;
    }
    if (sub === 'revert') {
      const w = readJson(WORK_FILE, { items: {}, order: [] });
      const hist = ((w.upgrade || {}).history || []).filter(h => h.backup && h.kind !== 'revert');
      const last = hist[hist.length - 1];
      if (!last) die('Nothing to revert — no upgrade with a backup is recorded.');
      if (last.postState && last.postState !== stateSha() && !flag('force'))
        die(`Refused: the plan changed after that upgrade (${last.ts}); reverting would silently drop those changes too.\nInspect with forge upgrade, or pass --force to restore ${last.backup} anyway.`);
      acquireWorkLock();
      const bdir = path.join(PROJECT, last.backup);
      for (const f of [WORK_FILE, COMPONENTS_FILE, CONFIG_FILE]) {
        const b = path.join(bdir, path.basename(f));
        if (fs.existsSync(b)) fs.copyFileSync(b, f);
        else if (f === COMPONENTS_FILE && fs.existsSync(f)) fs.unlinkSync(f); // it did not exist before
      }
      const w2 = readJson(WORK_FILE, { items: {}, order: [] });
      w2.upgrade = w2.upgrade || { history: [], accepted: {} };
      w2.upgrade.history = (w2.upgrade.history || []).concat([{ ts: ts(), kind: 'revert', of: last.script || last.steps, backup: last.backup, forge: VERSION }]);
      writeJson(WORK_FILE, w2);
      regenDashboard();
      traceEvent({ outcome: 'upgrade-revert', backup: last.backup });
      out(`Restored ${last.backup} (the state before ${last.script || 'upgrade apply'}).`);
      return;
    }
    die('Usage: forge upgrade [status] [--json] | apply | accept <step> --reason "..." | dry-run <script> | run <script> | revert [--force]');
  },

  session() {
    const sub = argv[1];
    const l = loadLock();
    if (sub === 'status') {
      if (!l) out('No orchestrator session lock recorded.');
      else out(`Lock: session ${l.sessionId} · started ${l.startedAt} · last beat ${l.lastBeat} (${lockAge(l)}) · ` +
               (l.released ? 'RELEASED' : (lockFresh(l) ? 'ACTIVE' : 'STALE')));
    } else if (sub === 'takeover') {
      if (!l) { out('No lock to take over — the next session to write in this project claims orchestration.'); return; }
      if (lockFresh(l) && !argv.includes('--force'))
        die(`Refused: the lock is ACTIVE (session ${String(l.sessionId).slice(0, 8)}…, last beat ${lockAge(l)}).\n` +
            `If you are certain that session is dead or must stand down, re-run: forge session takeover --force`);
      saveLock(Object.assign({}, l, { released: true, lastBeat: ts(), takenOver: ts() }));
      out('Lock released. The next session to write in this project claims orchestration.\n' +
          'If the previous session left items IN_PROGRESS, audit them before dispatching new work.');
    } else die('Usage: forge session status|takeover [--force]');
  },

  // -- baseline -----------------------------------------------------------------
  baseline() {
    const cfg = loadConfig();
    if (!cfg || !Object.keys(cfg.verify || {}).length) die('Baseline needs verify commands in forge/config.json.');
    const allCmds = Object.assign({}, cfg.verify, gateCmds(cfg)); // v0.22.1: gate lanes are part of the baseline too
    const sub = argv[1];
    if (sub === 'capture') {
      // v0.23.6: gate lanes get options.gateTimeoutSec here too (capture used the 600 s default and recorded a killed e2e as RED)
      const results = Object.entries(allCmds).map(([k, cmd]) => Object.assign({ kind: k }, run(cmd, (gateCmds(cfg)[k] && !(cfg.verify || {})[k]) ? { specs: lanePlaywright(cfg, cmd, true), timeout: gateTimeoutMs(cfg), timeoutKey: 'options.gateTimeoutSec' } : {})));
      writeJson(BASELINE_FILE, { ts: ts(), results });
      // P3: brownfield projects that skip the spec phase must still get build-phase gates
      if (cfg.phase === 'spec') {
        const raw = loadProjectConfig(); raw.phase = 'build'; // v0.24: write the project's own values
        writeJson(CONFIG_FILE, raw);
        out("Phase advanced spec → build (baseline captured implies build work is starting).");
      }
      regenDashboard();
      results.forEach(r => out(`${r.exit === 0 ? 'GREEN' : 'RED  '}  ${r.kind}: ${r.cmd}`));
      out('Baseline captured. RED items are recorded as PRE-EXISTING failures — new work must not make them worse and is not required to fix them.\n' +
          'From now on, `forge task verify` includes this baseline automatically.');
    } else if (sub === 'check') {
      if (!fs.existsSync(BASELINE_FILE)) die('No baseline captured. Run: forge baseline capture');
      const results = baselineCompare(cfg);
      let regressed = false;
      for (const r of results) {
        if (r.exit !== 0) { regressed = true; out(`FAIL  ${r.kind}: ${r.note}\n${r.tail}`); }
        else out(`OK  ${r.kind}: ${r.note}`);
      }
      if (regressed) die('\nBaseline check failed (regression or changed verify command — see above).');
      out('\nNo baseline regressions.');
    } else die('Usage: forge baseline capture|check');
  },

  // -- status ---------------------------------------------------------------------
  // -- audit (v0.27) — the hardening milestone's findings and the owner's triage --------------------------------
  audit() {
    const sub = argv[1];
    const r = argv[2];
    const w = loadWork();
    ensureMilestones(w);
    if (!['list', 'triage'].includes(sub || '')) die('Usage: forge audit list <release> [--json] | triage <release> --accept <keys>|floor [--defer <keys>] [--dismiss <keys> --reason "…"]');
    if (!r || !(w.releases || {})[r]) die(`Unknown release '${r || ''}'. See: forge release list`);
    const hm = hardenId(r);
    if (!w.milestones[hm]) die(`Release '${r}' has no hardening milestone yet: forge release harden ${r}`);
    const groups = auditFindings(w, r);
    const cfg = loadConfig() || {};
    if (sub === 'list') {
      if (flag('json')) { out(JSON.stringify({ release: r, auditsDone: hardenAuditsDone(w, r), findings: groups }, null, 2)); return; }
      const pend = w.order.filter(id => w.items[id].audit && w.items[id].audit.release === r && !['DONE', 'CANCELLED'].includes(w.items[id].status));
      if (pend.length) out(`Audits still running: ${pend.join(', ')} — the list is not final.`);
      if (!groups.length) { out(pend.length ? 'No findings recorded yet.' : 'No findings: every audit came back clean.'); return; }
      out(`# Findings — release ${r} (${groups.length}; ${groups.filter(g => !g.decision).length} undecided) · floor ${(cfg.options || {}).hardeningFloor || 'medium'} · cap ${(cfg.options || {}).hardeningCap || 25}`);
      for (const g of groups) {
        const d = g.decision;
        out(`[${g.impact.padEnd(8)}] ${g.key}${g.keys.length > 1 ? ` (+${g.keys.slice(1).join(', ')})` : ''} — ${g.file ? `${g.file}${g.line !== null ? ':' + g.line : ''} — ` : ''}${g.issue}` +
          `${g.effort ? ` [${g.effort}]` : ''}${d ? `  → ${d.decision}${d.task ? ' ' + d.task : ''}${d.reason ? ` (${d.reason})` : ''}` : ''}`);
        if (g.fix && !d) out(`             fix: ${g.fix}`);
      }
      out(`\nDecide: forge audit triage ${r} --accept <keys>|floor --defer <keys> --dismiss <keys> --reason "…"`);
      return;
    }
    // triage
    if (!hardenAuditsDone(w, r)) die(`Refused: the audits of release ${r} are not all done yet — triage the complete list (forge audit list ${r}).`);
    const byKey = new Map(); for (const g of groups) for (const k of g.keys) byKey.set(k, g);
    const pick = (raw) => {
      if (!raw) return [];
      if (raw === 'floor') {
        const floor = String((cfg.options || {}).hardeningFloor || 'medium');
        if (!IMPACTS.includes(floor)) die(`options.hardeningFloor must be one of ${IMPACTS.join('|')}.`);
        return groups.filter(g => !g.decision && IMPACTS.indexOf(g.impact) <= IMPACTS.indexOf(floor));
      }
      return String(raw).split(',').map(k => k.trim()).filter(Boolean).map(k => { const g = byKey.get(k); if (!g) die(`No finding '${k}' in release ${r}. See: forge audit list ${r}`); return g; });
    };
    const acc = pick(opt('accept')), def = pick(opt('defer')), dis = pick(opt('dismiss'));
    if (!acc.length && !def.length && !dis.length) die(`Nothing to decide. Usage: forge audit triage ${r} --accept <keys>|floor [--defer <keys>] [--dismiss <keys> --reason "…"]`);
    if (dis.length && !opt('reason')) die('--dismiss needs --reason "…" (why it is not a problem).');
    const seen = new Set();
    for (const g of [...acc, ...def, ...dis]) { if (seen.has(g.key)) die(`Finding ${g.key} is given more than one decision.`); seen.add(g.key); if (g.decision) die(`Finding ${g.key} was already decided (${g.decision.decision}).`); }
    w.audits = w.audits || {}; w.audits[r] = w.audits[r] || { decisions: {} };
    const D = w.audits[r].decisions;
    const cap = parseInt((cfg.options || {}).hardeningCap, 10) || 25;
    const already = new Set(Object.values(D).filter(x => x.decision === 'accepted').map(x => x.task)).size;
    if (already + acc.length > cap && !(flag('over-cap') && opt('reason')))
      die(`Refused: ${already + acc.length} fix tasks would exceed options.hardeningCap ${cap} (${already} already accepted). Defer the rest, or: --over-cap --reason "…"`);
    const mk = (g, decision, extra) => { for (const k of g.keys) D[k] = Object.assign({ decision, ts: ts() }, extra); };
    let n = w.order.filter(id => id.startsWith(`${hm}-fix-`)).length;
    const made = [];
    for (const g of acc.slice().sort((a, b) => HARDEN_TRACKS.indexOf(a.track) - HARDEN_TRACKS.indexOf(b.track) || IMPACTS.indexOf(a.impact) - IMPACTS.indexOf(b.impact))) {
      const id = `${hm}-fix-${++n}`;
      const where = g.file ? `${g.file}${g.line !== null ? ':' + g.line : ''}` : null;
      w.items[id] = newWorkItem({ id, milestone: hm, origin: 'audit', parent: `${hm}-${g.track}`,
        title: `Fix (${g.track}): ${g.issue.length > 90 ? g.issue.slice(0, 87) + '…' : g.issue}`,
        objective: [g.issue, g.fix ? `Suggested fix: ${g.fix}` : null, where ? `Where: ${where}` : null, `From the audit: ${g.keys.join(', ')} (impact ${g.impact})`,
          g.track === 'cleanup' ? 'Behaviour must not change: the existing tests are the proof.' : null].filter(Boolean).join('\n'),
        scope: { allowed: g.file ? [path.posix.dirname(g.file) === '.' ? g.file : path.posix.dirname(g.file) + '/'] : [], forbidden: [] },
        domains: g.track === 'security' ? ['security'] : undefined, auditFinding: { release: r, keys: g.keys, impact: g.impact } });
      w.order.push(id);
      mk(g, 'accepted', { task: id });
      made.push(id);
    }
    for (const g of def) mk(g, 'deferred', { reason: opt('reason') || null });
    for (const g of dis) mk(g, 'dismissed', { reason: opt('reason') });
    if (made.length) {
      // fix tasks go after the audits, cleanup first (it reshapes the code the other fixes touch)
      ensureTaskOrder(w, hm);
      const mr = w.milestones[hm];
      mr.taskOrder = [...mr.taskOrder.filter(x => !made.includes(x)), ...made];
    }
    saveWork(w);
    out(`Release ${r}: ${made.length} accepted → ${made.join(', ') || '—'} · ${def.length} deferred · ${dis.length} dismissed · ${auditFindings(w, r).filter(g => !g.decision).length} undecided.`);
    if (made.length) out(`Each fix task needs its criteria before it starts (forge task update <id> --criterion-add "…::check"); then the normal loop. The milestone gate runs the full verify once.`);
  },

  // -- ci (v0.26) — the deterministic checks CI should run, and a workflow holding the missing ones ---------
  ci() {
    const sub = argv[1];
    if (sub === 'runs') {
      const cfgR = loadConfig() || {};
      const wR = readJson(WORK_FILE, null); if (wR) ensureMilestones(wR);
      const rep = ciRunsReport(PROJECT, cfgR, wR);
      if (flag('json')) { out(JSON.stringify(rep, null, 2)); return; }
      const L = x => x.length ? x.join(', ') : 'none';
      out(`# CI runs per milestone — ${rep.branch} → ${rep.base || '(no base branch)'} · options.push ${rep.push}`);
      out(`Each task push   ${rep.perTask ? L(rep.onMilestonePush) + ' — once per task' : rep.onMilestonePush.length ? `none — task commits stay local (${rep.why})` : 'none — no workflow listens to pushes to ' + rep.branch}`);
      out(`At ship          push: ${L(rep.onMilestonePush)} · pull request: ${L(rep.onPullRequest)}`);
      out(`After the merge  push to ${rep.base || 'the base'}: ${L(rep.onBasePush)}`);
      if (rep.twiceAtShip.length) out(`\nRuns twice on the same code at ship (push and pull request): ${rep.twiceAtShip.join(', ')} — limit its push trigger to ${rep.base || 'the base branch'}.`);
      if (rep.againAfterMerge.length) out(`${rep.twiceAtShip.length ? '' : '\n'}Runs again after the merge on the code the pull request tested: ${rep.againAfterMerge.join(', ')} — keep the heavy jobs on pull_request if branch protection requires them there.`);
      out(`\nPer milestone of N tasks: ${rep.perTask ? `${rep.onMilestonePush.length}×N + ` : ''}${rep.onMilestonePush.length + rep.onPullRequest.length + rep.onBasePush.length} workflow run(s)${rep.perTask ? '' : ' (plus one per later push to an open pull request)'}. Forge reads the triggers only — this is not a bill.`);
      return;
    }
    if (sub !== 'checks') die('Usage: forge ci checks [--json] [--write [--release-branch <branch>]] · forge ci runs [--json]');
    const st = ciChecksState(PROJECT);
    const release = ciReleaseBranch();
    if (flag('json')) { out(JSON.stringify(Object.assign({ releaseBranch: release }, st), null, 2)); return; }
    out(`# CI checks — ${st.workflows.length ? st.workflows.join(', ') : 'no workflows in .github/workflows'}`);
    out(`Blocking   secrets: ${st.secrets.length ? 'present in ' + st.secrets.join(', ') : 'MISSING'}`);
    out(`Blocking   dependency audit: ${st.audit.length ? 'present in ' + st.audit.join(', ') : st.stack.node && !st.stack.otherLock ? 'MISSING' : 'not written by Forge for this stack'}`);
    out(`Report     findings for the hardening milestone (knip${st.stack.frontend ? ', legacy-scan' : ''}): ${st.findings.length ? 'present in ' + st.findings.join(', ') : st.stack.node ? 'MISSING' : 'not written by Forge for this stack'}`);
    for (const u of st.unsupported) out(`NOTE: ${u}`);
    if (!st.missing.length) { out('\nNothing to add.'); return; }
    const target = path.join(PROJECT, '.github', 'workflows', 'forge-checks.yml');
    if (!flag('write')) {
      out(`\nMissing: ${st.missing.join(', ')}. Write them as a separate workflow (your own workflows are not touched):`);
      out(`  forge ci checks --write${opt('release-branch') ? '' : ` --release-branch ${release}`}   (findings run on PRs into ${release} and pushes to it)`);
      return;
    }
    if (fs.existsSync(target) && !flag('force')) die(`Refused: ${path.relative(PROJECT, target)} exists but lacks ${st.missing.join(', ')} — it was edited by hand. Review it, or overwrite with --force.`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, ciChecksYaml(st, release) + '\n');
    out(`Wrote ${path.relative(PROJECT, target)}: ${st.missing.join(', ')} (findings on PRs into ${release} and pushes to it).`);
    out('Commit it with the milestone; the first run shows whether the pinned tools download and pass. Required checks in branch protection are yours to set.');
  },

  // -- question (v0.25) — the owner's open questions as data, and how an answer is recorded -------------
  question() {
    const sub = argv[1] || 'list';
    const w = loadWork();
    if (sub === 'list') {
      const qs = openQuestions(w);
      if (flag('json')) { out(JSON.stringify(qs, null, 2)); return; }
      if (!qs.length) { out('No open questions.'); return; }
      for (const q of qs) {
        out(`${q.id} — ${q.title}${q.milestone ? ` [${q.milestone}]` : ''}`);
        out(`  ${q.question}`);
        for (const o of q.options) out(`    ${o.key}: ${o.label}${o.recommended ? '   ← recommended' : ''}`);
        out(`  answer: forge question answer ${q.id} ${q.options.length ? '--choice <key> [--note "…"]' : '--note "…"'}`);
      }
      return;
    }
    if (sub === 'answer') {
      const item = getItem(w, argv[2]);
      if (!isQuestionBlock(item))
        die(`'${item.id}' has no open question (it is ${item.status}${item.status === 'BLOCKED' ? `, blocked on: ${item.blockReason}` : ''}).` +
            (item.status === 'BLOCKED' ? ` Resume it with: forge task unblock ${item.id} --note "…"` : ''));
      const q = item.question || { options: [] };
      const choice = opt('choice') ? String(opt('choice')).toLowerCase() : null;
      const note = opt('note');
      if (choice && !q.options.some(o => o.key === choice))
        die(`--choice '${opt('choice')}' is not an option of ${item.id}${q.options.length ? `: ${q.options.map(o => o.key).join(', ')}` : ' (it has none: answer with --note "…")'}.`);
      if (!choice && !note)
        die(q.options.length ? `Answer with --choice <${q.options.map(o => o.key).join('|')}> (optionally --note "…"), or --note "…" for an answer outside the options.` : 'Answer with --note "…".');
      const label = choice ? q.options.find(o => o.key === choice).label : null;
      const answer = [label ? `${choice}: ${label}` : null, note].filter(Boolean).join(' — ');
      const back = unblockItem(w, item, answer, choice);
      out(`${item.id} answered (${answer}) → ${back}${back === 'IN_PROGRESS' ? ' — the same attempt continues' : ' — start it when it is next (forge task start)'}`);
      out(`If the answer binds the product beyond this task, record it: forge decision add "…" --decision "${answer.replace(/"/g, "'")}" --why "…"`);
      return;
    }
    die('Usage: forge question list [--json] | answer <id> --choice <key> [--note "…"] | answer <id> --note "…"');
  },

  // -- note (v0.25) — notes from the owner for the next brief, or one task's; read at the item boundary, never mid-turn
  note() {
    const sub = argv[1] || 'list';
    const w = loadWork();
    const notes = w.notes || [];
    if (sub === 'add') {
      const text = argv[2];
      if (!text || String(text).startsWith('--') || !String(text).trim()) die('Usage: forge note add "text" [--for <task-id>|next]');
      const target = opt('for') || 'next';
      if (target !== 'next') {
        const it = getItem(w, target);
        if (['DONE', 'CANCELLED'].includes(it.status)) die(`'${it.id}' is ${it.status}; a note for it would never be read.`);
      }
      const n = notes.reduce((m, x) => Math.max(m, x.n || 0), 0) + 1;
      const note = { n, ts: ts(), text: String(text).trim(), for: target };
      const running = target !== 'next' && w.items[target].status === 'IN_PROGRESS';
      if (running) { note.consumedBy = target; note.consumedAt = ts(); }
      w.notes = [...notes, note];
      saveWork(w);
      out(`Note ${n} queued for ${target === 'next' ? 'the next task that starts' : target}.`);
      if (running) out(`${target} is already in progress: the note is in its brief (forge brief ${target}); a worker already running sees it only if it is messaged.`);
      return;
    }
    if (sub === 'drop') {
      const n = parseInt(argv[2], 10);
      const x = notes.find(y => y.n === n);
      if (!x) die(`No note ${argv[2] || ''}. See: forge note list`);
      if (x.consumedBy) die(`Note ${n} was already taken into ${x.consumedBy}'s brief; it stays in the record.`);
      w.notes = notes.filter(y => y !== x);
      saveWork(w);
      out(`Note ${n} dropped.`);
      return;
    }
    if (sub === 'list') {
      const shown = flag('all') ? notes : notes.filter(x => !x.consumedBy);
      if (flag('json')) { out(JSON.stringify(shown, null, 2)); return; }
      if (!shown.length) { out(flag('all') ? 'No notes.' : 'No pending notes.'); return; }
      for (const x of shown) out(`${x.n}. [${x.consumedBy ? `taken into ${x.consumedBy}` : `for ${x.for}`}] ${x.text}`);
      return;
    }
    die('Usage: forge note add "text" [--for <task-id>|next] | list [--all] [--json] | drop <n>');
  },

  status() {
    // v0.25; v0.28: a read the cockpit repeats every few seconds — never a line in the committed trace
    if (flag('json')) { TRACED = true; out(JSON.stringify(statusSnapshot(), null, 2)); return; }
    const cfg = loadConfig();
    const w = loadWork();
    const pf = readJson(PREFLIGHT_FILE, null);
    out(`# Forge status — ${cfg ? cfg.project : path.basename(PROJECT)}`);
    out(`Phase: ${cfg ? cfg.phase : 'not initialized (run: forge init)'}`);
    if (pf) {
      const bad = pf.results.filter(r => !r.ok);
      out(`Preflight (${pf.ts}): ${bad.length ? bad.map(r => `${r.name} [${r.severity}]`).join(', ') + ' need attention' : 'all green'}`);
    } else out('Preflight: never run (run: forge preflight)');
    const counts = {};
    STATUSES.forEach(s => counts[s] = 0);
    let ready = 0;
    for (const id of w.order) {
      const t = w.items[id];
      counts[t.status]++;
      if (t.status === 'TODO' && depsSatisfied(w, t).length === 0 && t.criteria.length > 0) ready++;
    }
    out(`\nWork: ${w.order.length} items — DONE ${counts.DONE} · IN_PROGRESS ${counts.IN_PROGRESS} · READY ${ready} · TODO ${counts.TODO - ready} · BLOCKED ${counts.BLOCKED} · CANCELLED ${counts.CANCELLED}`);
    for (const id of w.order) {
      const t = w.items[id];
      if (t.status === 'IN_PROGRESS') out(`  ▶ ${id} ${t.title}${failedAttempts(t) ? ` (failed attempts: ${failedAttempts(t)})` : ''}`);
      if (t.status === 'BLOCKED') out(`  ✖ ${id} ${t.title} — ${t.blockReason}`);
    }
    if (fs.existsSync(DISCOVERIES_FILE)) {
      const lastDisc = fs.readFileSync(DISCOVERIES_FILE, 'utf8').split('### ').slice(-1)[0];
      if (lastDisc && lastDisc.trim() && !lastDisc.startsWith('#')) out(`\nLatest discovery: ${lastDisc.split('\n')[0]}`);
    }
    // v0.17: where the milestone's work lives in git
    if (cfg && perMilestone(cfg)) {
      const gc = gitCfg(cfg);
      const am = activeMilestone(w);
      const cur = currentBranch();
      let line = `\nGit flow: per-milestone · base ${gc.base || 'NOT SET (forge config set options.baseBranch <branch>)'} · on ${cur || '?'}`;
      if (am && gc.base) {
        const b = milestoneBranch(cfg, am);
        const ahead = git(['rev-list', '--count', `${gc.base}..${b}`]);
        line += ` · active milestone ${versionOf(w, am) || ''} ${am} → ${b}${cur === b ? '' : ' (NOT checked out)'}${ahead.code === 0 ? ` · ${ahead.out} commit(s) ahead of ${gc.base}` : ''}`;
      }
      out(line);
      for (const m of milestoneSeq(w)) { const sh = ((w.gates || {})[m] || {}).ship; if (sh) out(`  ${m}: PR ${sh.pr}`); }
    } else if (cfg) out(`\nGit flow: manual (Forge runs no git — recorded opt-out)`);
    out(`\nLogs: forge/decisions.md · forge/discoveries.md`);
  },

  // -- trace / doctor (v0.7) — the flight recorder and the install self-check ---
  // -- clock (v0.23) — where the wall-clock goes, from transcript timestamps -------------------------
  // Splits each thread's time into model (input handed over → reply landed: queueing, thinking, generation),
  // tool execution by kind, and idle gaps labelled by what ended them (a worker hand-back, a background
  // command finishing, the owner, compaction). Field use (cisc, 12 Oct): 7.8 h orchestrator — 10% model,
  // ~40% waiting on tests, 23% on workers, 14% on the owner. Read-only; prints totals.
  // v0.31: internal — run the commands on stdin at once, print their results as one JSON line (runMany)
  __parallel() {
    TRACED = true;
    let jobs = []; try { jobs = JSON.parse(fs.readFileSync(0, 'utf8') || '[]'); } catch (_) { }
    const { spawn } = require('child_process');
    return Promise.all(jobs.map(j => new Promise(resolve => {
      const t0 = Date.now(); let buf = ''; let timedOut = false; let done = false;
      const ch = spawn(j.cmd, { shell: true, cwd: PROJECT, detached: true });
      const keep = d => { buf += d; if (buf.length > 4e6) buf = buf.slice(-2e6); };
      ch.stdout.on('data', keep); ch.stderr.on('data', keep);
      const timer = setTimeout(() => { timedOut = true; try { process.kill(-ch.pid, 'SIGKILL'); } catch (_) { try { ch.kill('SIGKILL'); } catch (__) { } } }, j.timeout || 600000);
      const finish = r => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
      ch.on('error', e => finish({ cmd: j.cmd, exit: 127, tail: String(e && e.message), ms: Date.now() - t0 }));
      ch.on('close', code => {
        const text = buf.trim();
        const r = { cmd: j.cmd, exit: timedOut || code === null ? -1 : code, tail: text.split('\n').slice(-40).join('\n'), ms: Date.now() - t0 };
        if (r.exit === -1) { r.timedOut = true; r.note = `timed out after ${Math.round((j.timeout || 600000) / 1000)} s — killed by Forge, not failed by the code`; }
        finish(r);
      });
    }))).then(rs => out(JSON.stringify(rs)));
  },

  clock() {
    const sinceArg = opt('since'); const untilArg = opt('until');
    const SINCE = sinceArg ? Date.parse(sinceArg) : Date.now() - 24 * 3600e3;
    const UNTIL = untilArg ? Date.parse(untilArg) : Infinity;
    if (!Number.isFinite(SINCE)) die('Usage: forge clock [--since 2026-10-12T06:00Z] [--until …] [--samples] [--json]');
    const files = usageFiles(usageDirs(null) || []);
    const bashKind = (cmd = '') => {
      const c = String(cmd).replace(/^\s*(cd [^&;]+(&&|;)\s*)+/, '').trim();
      const m = c.match(/forge(?:\.js)?["']?\s+([a-z-]+)(?:\s+([a-z-]+))?/);
      if (m) return `bash: forge ${m[1]}${m[2] && /^(start|done|verify|update|add|show|dispatch|list|next)$/.test(m[2]) ? ' ' + m[2] : ''}`;
      if (/playwright/.test(c)) return 'bash: playwright';
      if (/vitest|npm (run )?test|test:db/.test(c)) return 'bash: unit/db tests';
      if (/tsc|eslint|npm run (lint|build|check)|vite build/.test(c)) return 'bash: lint/typecheck/build';
      if (/^git\b|\bgh\b/.test(c)) return 'bash: git/gh';
      if (/sleep|until |while /.test(c)) return /verify|playwright|e2e|\.output|\.log/.test(c) ? 'bash: sleep/poll on a background run' : 'bash: sleep/poll';
      return 'bash: other';
    };
    const toolKind = b => {
      const n = b.name || '?'; const ti = b.input || {};
      if (n === 'Bash') return bashKind(ti.command) + (ti.run_in_background ? ' [background launch]' : '');
      if (n === 'Task' || n === 'Agent') return ti.run_in_background ? 'agent launch (background)' : 'waiting on a subagent (foreground)';
      if (['Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'NotebookEdit'].includes(n)) return 'file ops';
      if (/^mcp__/.test(n)) return 'mcp: ' + n.split('__')[1];
      return 'tool: ' + n;
    };
    const textOf = d => { const c = d.message && d.message.content; return typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => b.text || '').join(' ') : ''; };
    const gapKind = d => {
      const x = textOf(d);
      if (/Subagent hand-back|<agent-message|subagent.*(finished|completed)/i.test(x)) return 'idle → a worker handed back';
      if (/<task-notification>|background (task|agent|command)/i.test(x)) return 'idle → a background command finished';
      if (/compact|summary of the conversation|continued from a previous/i.test(x)) return 'idle → compaction';
      if (/coordinator sent a message/i.test(x)) return 'idle → a message from the orchestrator';
      if (/stop hook|AUTOPILOT/i.test(x)) return 'idle → Stop hook (autopilot)';
      if (d.isMeta) return 'idle → other meta message';
      return 'idle → the owner';
    };
    const T = { main: {}, side: {} }; const S = { main: {}, side: {} }; const nf = { main: 0, side: 0 };
    const add = (th, k, ms) => { if (ms > 0 && ms < 6 * 3600e3) T[th][k] = (T[th][k] || 0) + ms; };
    const sample = (th, k, x, ms) => { if (!flag('samples') || !(ms > 0)) return; const key = String(x || '(empty)').replace(/\s+/g, ' ').replace(/sb_(secret|publishable)_\S+/g, 'sb_…').slice(0, 110); const m = (S[th][k] = S[th][k] || {}); m[key] = (m[key] || 0) + ms; };
    for (const { f, side } of files) {
      let st; try { st = fs.statSync(f); } catch (_) { continue; }
      if (st.mtimeMs < SINCE) continue;
      const ev = [];
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        if (!line) continue; let d; try { d = JSON.parse(line); } catch (_) { continue; }
        const t = Date.parse(d.timestamp); if (!Number.isFinite(t) || t < SINCE || t > UNTIL) continue;
        if (d.type === 'user' || d.type === 'assistant') ev.push({ t, d });
      }
      if (!ev.length) continue;
      const th = side || ev.some(e => e.d.isSidechain) ? 'side' : 'main'; nf[th]++;
      let lastInput = null, lastAsst = null; const pending = new Map();
      for (const { t, d } of ev) {
        const content = Array.isArray(d.message && d.message.content) ? d.message.content : [];
        if (d.type === 'assistant') {
          if (lastInput != null) { add(th, 'model (API answering, thinking incl.)', t - lastInput); lastInput = t; }
          for (const b of content) if (b.type === 'tool_use') pending.set(b.id, { t, kind: toolKind(b), cmd: b.name === 'Bash' ? (b.input || {}).command : null });
          lastAsst = t;
        } else {
          const results = content.filter(b => b.type === 'tool_result');
          if (results.length) {
            let worst = null;
            for (const r of results) { const p = pending.get(r.tool_use_id); if (p) { pending.delete(r.tool_use_id); if (!worst || p.t < worst.t) worst = p; } }
            if (worst && lastInput != null) { const ms = t - Math.max(worst.t, lastInput); add(th, worst.kind, ms); if (/bash: (other|sleep)/.test(worst.kind)) sample(th, worst.kind, worst.cmd, ms); }
            lastInput = t;
          } else {
            if (lastAsst != null && lastInput != null && t > lastInput) { const k = gapKind(d); add(th, k, t - lastInput); if (/other meta|owner/.test(k)) sample(th, k, textOf(d), t - lastInput); }
            lastInput = t;
          }
        }
      }
    }
    if (flag('json')) { out(JSON.stringify({ since: new Date(SINCE).toISOString(), until: Number.isFinite(UNTIL) ? new Date(UNTIL).toISOString() : null, transcripts: nf, ms: T,
      testWaitMs: { main: Object.entries(T.main).filter(([k]) => CLOCK_TEST_RE.test(k)).reduce((a, [, v]) => a + v, 0), side: Object.entries(T.side).filter(([k]) => CLOCK_TEST_RE.test(k)).reduce((a, [, v]) => a + v, 0) } }, null, 2)); return; }
    const fmt = ms => { const m = ms / 60000; return m >= 60 ? `${(m / 60).toFixed(1)} h` : `${m.toFixed(1)} min`; };
    for (const th of ['main', 'side']) {
      const tot = Object.values(T[th]).reduce((a, b) => a + b, 0);
      out(`\n${th === 'main' ? 'ORCHESTRATOR (main thread)' : 'WORKERS (subagents, summed across parallel threads)'} — ${nf[th]} transcript(s), ${fmt(tot)}`);
      for (const [k, v] of Object.entries(T[th]).sort((a, b) => b[1] - a[1]).filter(([, v]) => v >= 30000)) out(`  ${fmt(v).padStart(9)}  ${String(Math.round(100 * v / (tot || 1))).padStart(3)}%  ${k}`);
      // v0.31: the split the testing budget is about
      const tw = Object.entries(T[th]).filter(([k]) => CLOCK_TEST_RE.test(k)).reduce((a, [, v]) => a + v, 0);
      if (tot) out(`  — waiting on tests: ${fmt(tw)} (${Math.round(100 * tw / tot)}%) · everything else: ${fmt(tot - tw)}`);
    }
    if (flag('samples')) for (const th of ['main', 'side']) for (const [k, m] of Object.entries(S[th])) {
      out(`\n[${th}] top of: ${k}`);
      for (const [x, ms] of Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 6)) out(`  ${fmt(ms).padStart(9)}  ${x}`);
    }
    out(`\nWindow: ${new Date(SINCE).toISOString().slice(0, 16)} → ${Number.isFinite(UNTIL) ? new Date(UNTIL).toISOString().slice(0, 16) : 'now'} (default: the last 24 h). Lines under 30 s are left out. Parallel tool calls in one turn count once, as the slowest.`);
  },

  trace() {
    const lines = [];
    for (const f of [TRACE_FILE + '.old', TRACE_FILE]) {
      try { lines.push(...fs.readFileSync(f, 'utf8').split('\n').filter(Boolean)); } catch (_) { }
    }
    if (!lines.length) die('No trace recorded yet (forge/state/trace.jsonl appears after the first traced command).');
    let evs = lines.map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    if (flag('refusals')) evs = evs.filter(e => e.outcome === 'refused' || e.outcome === 'block');
    if (flag('hooks')) evs = evs.filter(e => e.hook || /^hook /.test(e.cmd || ''));
    // v0.25: --since <iso> keeps events after that moment (all of them unless --last); --json prints them as JSON lines
    const since = opt('since');
    if (since) {
      const t0 = Date.parse(since);
      if (!Number.isFinite(t0)) die(`--since needs an ISO time (e.g. 2026-11-20T15:00:00Z), got: ${since}`);
      evs = evs.filter(e => Date.parse(e.ts) > t0);
    }
    const n = parseInt(opt('last') || '30', 10) || 30;
    const shown = since && !opt('last') ? evs : evs.slice(-n);
    if (flag('json')) { for (const e of shown) out(JSON.stringify(e)); return; }
    for (const e of shown)
      out(`${e.ts}  v${e.v}  [${e.outcome}${e.exit !== undefined && e.outcome !== 'ok' ? ':' + e.exit : ''}]` +
          `${e.reason ? ` (${e.reason}${e.item ? ' ' + e.item : ''})` : ''}  ${e.cmd}` +
          `${e.refusal ? `  — ${e.refusal}` : ''}${e.path ? `  — ${e.path}` : ''}`);
    out(`\n${shown.length} of ${evs.length} matching event(s) · forge/state/trace.jsonl · filters: --refusals --hooks --last N --since <iso> --json` +
        (DEBUG ? '' : ' · FORGE_DEBUG=1 records verbose payloads'));
  },

  doctor() {
    const rows = [];
    const check = (name, ok, note, warn) => rows.push({ name, ok, note, warn: !!warn });
    // runtime
    const major = parseInt(process.version.slice(1), 10);
    check('node', major >= 18, process.version);
    check('git', run('git rev-parse --is-inside-work-tree', { timeout: 10000 }).exit === 0, 'work tree');
    // which forge is actually running
    check('running version', VERSION !== '?', `v${VERSION} — ${__filename}`);
    try {
      const cacheRoot = path.join(os.homedir(), '.claude', 'plugins', 'cache');
      const found = [];
      for (const mp of fs.readdirSync(cacheRoot)) {
        const pdir = path.join(cacheRoot, mp, 'forge');
        if (fs.existsSync(pdir)) for (const v of fs.readdirSync(pdir)) found.push(`${mp}/forge/${v}`);
      }
      if (found.length) {
        const stale = found.length > 1;
        check('plugin cache', !stale, found.join(' · ') + (stale ? ' — multiple cached versions; uninstall/reinstall if the wrong one loads' : ''), stale);
        const cached = found.some(f => f.endsWith('/' + VERSION));
        if (!__filename.includes('plugins/cache') && found.length)
          check('cache vs repo', cached, cached ? 'cache includes this version' : `cache has ${found.map(f => f.split('/').pop()).join(',')} but this repo is v${VERSION} — installed plugin is behind`, !cached);
      }
    } catch (_) { /* no cache dir — fine (running from repo without install) */ }
    // duplicate-hooks regression (v0.4.1 incident)
    try {
      const man = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
      check('manifest hooks field', !('hooks' in man), 'hooks' in man ? 'present — causes duplicate-hooks load error on Claude Code ≥2.1' : 'absent (correct — hooks/hooks.json auto-loads)');
      JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks', 'hooks.json'), 'utf8'));
      check('hooks/hooks.json', true, 'parses');
    } catch (e) { check('hooks/hooks.json', false, e.message); }
    // project state
    if (fs.existsSync(CONFIG_FILE)) {
      try { const c = loadConfigStrict(); check('config.json', true, `phase: ${c.phase}`); }
      catch (e) { check('config.json', false, 'CORRUPT: ' + e.message); }
      // v0.21 (C10): one line per delegation switch — absent means off (today's behaviour)
      try {
        const c = loadConfigStrict();
        for (const k of Object.keys(SWITCH_ON)) {
          const raw = ((c.options || {})[k]);
          check(`switch ${k}`, true, `${JSON.stringify(sw(c, k))}${raw === undefined ? ' (not set — off; new projects start with ' + JSON.stringify(SWITCH_ON[k]) + ': forge config set options.' + k + ' ' + SWITCH_ON[k] + ')' : ''}`);
        }
      } catch (_) { }
      // v0.22: model routing — one line per role, and the orchestrator reminder
      try {
        const c = loadConfigStrict();
        const rt = modelRouting(c);
        check('model routing', true, `${rt}${rt === 'auto' ? ' — agent aliases decide (sonnet/haiku/inherit); fixed pins every role: forge config set options.modelRouting fixed' : ''} · orchestrator = the session model`);
        if (rt === 'fixed') {
          const map = (c.options || {}).models || {};
          for (const r of MODEL_ROLES) {
            const v = map[r];
            check(`model ${r}`, !!v, v ? `${v}${/^claude-[a-z]+-\d/.test(v) ? '' : ' — an alias, not a full id: it can resolve to an older version'}` : `not set — default ${MODEL_DEFAULTS[r]} applies: forge config set options.models.${r} ${MODEL_DEFAULTS[r]}`, !v);
          }
        }
        check('autopilot mode', true, `${autopilotMode(c)}${autopilotMode(c) === 'runner' ? ` · forge autopilot run · args: ${(c.options || {}).runnerArgs || '--permission-mode acceptEdits'}` : ''} · worker live window ${workerMaxMs(c) / 60000} min`);
      } catch (_) { }
      // v0.22.2: verification tiers — a slow verify.* lane is the single biggest wall-clock cost per task
      try {
        const c = loadConfigStrict();
        const sl = slowLanes(c, readJson(WORK_FILE, { items: {}, order: [] }));
        const gk = Object.keys(gateCmds(c));
        check('verification tiers', !sl.length, sl.length ? sl.map(x => slowLaneLine(c, x)).join(' | ') : `verify.* ${Object.keys(c.verify || {}).join(', ') || '(none)'} · gate.* ${gk.join(', ') || '(none)'} · full run every ${fullVerifyEvery(c) || '— (gate only)'} task(s)`, !!sl.length);
        const ud = loadUserDefaults();
        check('machine defaults', true, ud && ud.options && Object.keys(ud.options).length ? `${userDefaultsFile()} · ${Object.keys(ud.options).join(', ')}` : `none (${userDefaultsFile()}) — forge config set options.<key> <value> --global`);
      } catch (_) { }
      // v0.21 (C6): parallel tasks + a shared local database: verifies are serialised by the verify lock
      try {
        const c = loadConfigStrict();
        const conc = parseInt((c.options || {}).concurrency, 10) || 1;
        const shared = !!((c.verify || {}).db || (c.verify || {}).e2e) || fs.existsSync(path.join(PROJECT, 'supabase'));
        if (conc > 1 && shared) check('parallel verify', false, `concurrency ${conc} with a shared local database/servers — verifies run one at a time under forge/state/verify.lock (a second one waits); tests must still isolate their own data, because implementers run in parallel`, true);
      } catch (_) { }
      try {
        const w = JSON.parse(fs.readFileSync(WORK_FILE, 'utf8'));
        const inProg = w.order.filter(id => w.items[id].status === 'IN_PROGRESS');
        check('work.json', true, `${w.order.length} items · ${inProg.length} IN_PROGRESS`);
        // v0.17: git flow — the default changed; existing projects are told what to confirm
        try {
          const c2 = loadConfigStrict();
          const gc2 = gitCfg(c2);
          if (gc2.integration === 'per-milestone' && !gc2.base)
            check('git flow', false, `v0.17 makes the per-milestone git flow Forge's default (one branch per milestone, one commit per item by 'task done', one PR per milestone by 'milestone ship'). Confirm the base branch: forge config set options.baseBranch <branch> — or opt out: forge config set options.integration manual --reason "..."`, true);
          else check('git flow', true, gc2.integration === 'per-milestone' ? `per-milestone · base ${gc2.base}` : 'manual (recorded opt-out)');
          const st2 = staleStateProblems();
          if (st2.length) check('append-only history', false, st2.join(' | '), true);
        } catch (_) { }
        // v0.19: plan standards of this Forge version
        try { const us = upgradeStatus(); const open = us.filter(x => !x.done);
          check('plan standards', !open.length, open.length ? `${us.length - open.length}/${us.length} met — open: ${open.map(x => x.id).join(', ')} (forge upgrade)` : `${us.length}/${us.length} met`, true); } catch (_) { }
        const l = loadLock();
        if (inProg.length && (!l || l.released || !lockFresh(l)))
          check('orphaned work', false, `${inProg.join(', ')} IN_PROGRESS but no active orchestrator lock — a session likely died mid-item; audit before dispatching`, true);
        if (l) check('session lock', true, `${String(l.sessionId).slice(0, 8)}… ${l.released ? 'RELEASED' : lockFresh(l) ? 'ACTIVE' : 'STALE'} (${lockAge(l)})`);
      } catch (e) { check('work.json', false, fs.existsSync(WORK_FILE) ? 'CORRUPT: ' + e.message : 'absent (run forge init)'); }
      try { fs.accessSync(path.dirname(TRACE_FILE), fs.constants.W_OK); check('trace writable', true, 'forge/state/'); }
      catch (_) { check('trace writable', false, 'state dir not writable'); }
    } else check('config.json', true, 'no forge project here (fine if exploring)');
    let bad = 0;
    for (const r of rows) { if (!r.ok) bad += r.warn ? 0 : 1; out(`${r.ok ? 'PASS' : r.warn ? 'WARN' : 'FAIL'}  ${r.name}: ${r.note}`); }
    out(bad ? `\n${bad} check(s) FAILED — fix before trusting any other symptom.` : `\nInstall and state look sane.`);
    if (bad) process.exit(1);
  },

  // -- stats (v0.6) — process metrics derived from the work graph on disk --------
  stats() {
    const w = loadWork();
    if (!w.order.length) die('No work items yet — nothing to measure.');
    const items = w.order.map(id => w.items[id]);
    const by = {};
    items.forEach(i => { by[i.status] = (by[i.status] || 0) + 1; });
    out(`# Forge stats — derived from forge/state/work.json (zero tokens, no estimates)`);
    out(`Items: ${items.length} — ` + Object.entries(by).map(([k, v]) => `${k}:${v}`).join(' · '));

    // v0.22: where the work came from — planned at cut time vs discovered while building
    {
      const live = items.filter(i => i.status !== 'CANCELLED');
      const byO = {}; for (const i of live) { const o = originOf(i); byO[o] = (byO[o] || 0) + 1; }
      const discovered = live.filter(i => DISCOVERED_ORIGINS.includes(originOf(i))).length;
      const pa = plannedVsAdded(w, live);
      out(`Plan: ${pa.planned} planned at their milestone's start · ${pa.added} added while building${pa.added ? ` (${Object.entries(pa.by).map(([o, k]) => `${o} ${k}`).join(' · ')})` : ''} — a split made before a milestone starts is planning, after it a late split`);
      out(`Origin: ${ORIGINS.filter(o => byO[o]).map(o => `${o}:${byO[o]}`).join(' · ') || 'untagged'}` +
          (discovered ? ` — ${discovered} task(s) (${Math.round(100 * discovered / live.length)}%) were not in the plan when their milestone was cut` : '') +
          `${byO.split ? ` · splits carve planned work thinner, they are not new scope` : ''}`);
    }

    const done = items.filter(i => i.status === 'DONE');
    const failsOf = i => i.attempts.filter(a => a.outcome === 'failed').length;
    if (done.length) {
      const fpItems = done.filter(firstPass);
      const firstPassN = fpItems.length;
      const totalFails = done.reduce((a, i) => a + failsOf(i), 0);
      const corrected = done.filter(i => failsOf(i) === 0 && !firstPass(i)).length;
      const reviewFails = done.reduce((a, i) => a + i.attempts.filter(x => x.outcome === 'failed' && failKind(x) === 'review').length, 0);
      out(`\n## Outcomes (${done.length} DONE)`);
      out(`  First-pass rate: ${firstPassN}/${done.length} (${Math.round(100 * firstPassN / done.length)}%) — done with zero failed attempts and no mid-flight correction from review findings` +
          (corrected ? ` (${corrected} corrected mid-flight)` : ''));
      if (totalFails) out(`  Failed attempts by kind: ${totalFails - reviewFails} worker (verify/stall) · ${reviewFails} review (checks passed, reviewer rejected${done.some(i => i.attempts.some(x => x.outcome === 'failed' && !x.kind)) ? '; attempts recorded before v0.22 are classified from their diagnosis note' : ''})`);
      // v0.22: first-pass only compares like with like — split by the review tier the item went through
      {
        const tiers = {};
        for (const i of done) { const t = reviewTier(w, i); tiers[t] = tiers[t] || { n: 0, fp: 0 }; tiers[t].n++; if (firstPass(i)) tiers[t].fp++; }
        const order = ['none', 'haiku', 'sonnet', 'opus', 'unrecorded'];
        out(`  First-pass by review tier: ` + Object.keys(tiers).sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99))
          .map(t => `${t === 'none' ? 'unreviewed' : t === 'unrecorded' ? 'reviewed (model not recorded)' : t + '-reviewed'} ${tiers[t].fp}/${tiers[t].n} (${Math.round(100 * tiers[t].fp / tiers[t].n)}%)`).join(' · ') +
          (tiers.none && tiers.none.n > done.length / 4 ? `\n    (an unreviewed item passes first time by construction — nobody judged it; compare reviewed with reviewed)` : ''));
      }
      // v0.16: first-pass forgives a re-start or a failed verify run; clean-run does not.
      // The spread between them is rework the process was not recording.
      const cleanRun = done.filter(i =>
        i.attempts.filter(a => a.outcome === 'started').length === 1 &&
        failsOf(i) === 0 &&
        !(i.verifications || []).some(v => v.passed === false)).length;
      out(`  Clean-run rate:  ${cleanRun}/${done.length} (${Math.round(100 * cleanRun / done.length)}%) — one start, zero failed attempts, zero failed verify runs`);
      out(`  Failed attempts absorbed: ${totalFails} · avg ${(totalFails / done.length).toFixed(2)} per completed item`);
      { const sc = done.filter(i => i.selfClosed).length; if (sc || sw(loadConfig(), 'requireDispatch')) out(`  Closed by the CTO (--self): ${sc}/${done.length}${sc ? ' — ' + done.filter(i => i.selfClosed).slice(0, 6).map(i => i.id).join(', ') : ''}`); }
      const retried = done.filter(i => failsOf(i) > 0).sort((a, b) => failsOf(b) - failsOf(a)).slice(0, 8);
      if (retried.length) out(`  Most retried: ` + retried.map(i => `${i.id}×${failsOf(i)}`).join(' · '));
      const esc = items.reduce((a, i) => a + i.attempts.filter(x => x.outcome === 'started' && x.escalation).length, 0);
      out(`  Escalations invoked: ${esc}`);
      // start → done wall-clock (includes human time: reviews, gates, nights — this is elapsed, not effort)
      const spans = done.map(i => {
        const s = i.attempts.find(a => a.outcome === 'started');
        const p = [...i.attempts].reverse().find(a => a.outcome === 'passed');
        return s && p ? (Date.parse(p.ts) - Date.parse(s.ts)) / 3600000 : null;
      }).filter(v => v !== null && v >= 0).sort((a, b) => a - b);
      if (spans.length) {
        const med = spans[Math.floor(spans.length / 2)];
        out(`  First-start → done elapsed: median ${med < 1 ? Math.round(med * 60) + 'min' : med.toFixed(1) + 'h'} · ` +
            `p90 ${(spans[Math.floor(spans.length * 0.9)]).toFixed(1)}h  (wall-clock — includes review/gate/idle time)`);
      }
    }

    // v0.16: cost and speed, from the usage cache (no transcript parsing here)
    {
      const c2 = readJson(USAGE_CACHE, null);
      if (c2 && c2.models) {
        const M = usageMetrics(c2, done.length);
        out(`\n## Efficiency (from the last usage scan)`);
        out(`  Context re-read per DONE item: ${fmtBig(M.perItem ? M.perItem.context : null)} · model calls per item: ${M.perItem ? Math.round(M.perItem.calls) : '—'} · output per item: ${fmtBig(M.perItem ? M.perItem.out : null)}`);
        if (M.dispatches) out(`  Calls per worker dispatch: median ${M.callsPerDispatch.median} · p90 ${M.callsPerDispatch.p90} · max ${M.callsPerDispatch.max}`);
        const sinceS = usageSince(M, readJson(USAGE_BASELINE, null));
        if (sinceS && sinceS.vs)
          out(`  Since baseline${sinceS.label ? ` '${sinceS.label}'` : ''} (${sinceS.done} item(s)): calls ${sinceS.vs.calls > 0 ? '+' : ''}${sinceS.vs.calls}% · context ${sinceS.vs.context > 0 ? '+' : ''}${sinceS.vs.context}% · output ${sinceS.vs.out > 0 ? '+' : ''}${sinceS.vs.out}%`);
        out(`  Full detail: forge usage`);
      }
    }

    // milestones
    // v0.17: the explicit milestone order (v0.16.2), not first appearance
    const ms = milestoneSeq(w);
    if (ms.length) {
      out(`\n## Milestones`);
      for (const m of ms) {
        const mi = items.filter(i => i.milestone === m);
        const mdone = mi.filter(i => i.status === 'DONE').length;
        const mfails = mi.reduce((a, i) => a + failsOf(i), 0);
        const g = (w.gates || {})[m];
        out(`  ${versionOf(w, m) ? versionOf(w, m) + ' ' : ''}${milestoneLabel(w, m)}: ${mdone}/${mi.length} done · ${mfails} failed attempt(s) · gate: ` +
            (g && g.approved ? `approved ${g.ts.slice(0, 10)}` : (mdone === mi.length ? 'COMPLETE — awaiting human review' : 'pending')));
      }
    }
    out(`\nCaveat: elapsed times are wall-clock spans between recorded state transitions, not effort. ` +
        `Token/dispatch telemetry lives in 'forge usage'.`);
  },

  // -- usage (v0.4) — OBSERVED telemetry from local Claude Code session logs ------
  usage() {
    // v0.15.2: shares the incremental engine with the dashboard's auto-refresh.
    // Run manually for the full report; --rescan rebuilds from scratch (also
    // re-ties dispatches to work items added since the last scan).
    const c = collectUsage({ budgetMs: 0, rescan: flag('rescan') });
    if (!c) die(`UNAVAILABLE: no Claude Code session logs for this project.\n` +
                `(Logs appear under ~/.claude/projects after Claude Code sessions run in ${PROJECT}.)`);

    out(`# Forge usage — OBSERVED from local session logs (never estimated)`);
    out(`Source: ${(c.dirs || []).join(', ')}`);
    out(`Sessions: ${c.sessions || 0} · window: ${c.firstTs ? c.firstTs.slice(0, 16) : '?'} → ${c.lastTs ? c.lastTs.slice(0, 16) : '?'}`);
    out(`\n## Tokens by model and thread (main = orchestrator, side = dispatched subagents)`);
    let mainOut = 0, sideOut = 0;
    for (const [model, threads] of Object.entries(c.models)) {
      for (const [thread, t] of Object.entries(threads)) {
        if (thread === 'main') mainOut += t.out; else if (thread === 'side') sideOut += t.out;
        out(`  ${model} [${thread}]: ${t.calls} calls · in ${t.in.toLocaleString()} · out ${t.out.toLocaleString()} · cache write ${t.cacheCreate.toLocaleString()} / read ${t.cacheRead.toLocaleString()}`);
      }
    }
    if (M0ext(c)) out(`  [external] = sessions started by another program through the Agent SDK (entrypoint sdk-*) in this project folder — not Forge's orchestrator or workers, and not in any cost-per-item figure.`);
    for (const ov of olderVersions(Object.keys(c.models).filter(n => Object.keys(c.models[n]).some(th => th !== 'external'))))
      out(`  Versions seen (${ov.family}): newest ${ov.newest} · older ${ov.older.join(', ')} — see the segment block below for whether an older one is still running`);
    const totOut = mainOut + sideOut;
    out(`\n## Delegation`);
    if (sideOut === 0 && c.dispatches > 0)
      out(`  Output tokens — orchestrator: ${mainOut.toLocaleString()} · subagents: UNAVAILABLE\n` +
          `  (dispatches exist but no subagent-thread usage appears in these logs — this Claude Code version\n` +
          `   likely stores worker transcripts elsewhere; token split by thread cannot be observed here)`);
    else
      out(`  Output tokens — orchestrator: ${mainOut.toLocaleString()} · subagents: ${sideOut.toLocaleString()}` +
          (totOut ? ` · ${Math.round(100 * sideOut / totOut)}% delegated` : ''));
    // v0.23: the same split by context read (input + cache write + cache read) — what the quota spends
    {
      let cm = 0, cs = 0;
      for (const byT of Object.values(c.models || {})) for (const [th, t] of Object.entries(byT)) {
        if (th === 'external') continue;
        const ctx = (t.in || 0) + (t.cacheCreate || 0) + (t.cacheRead || 0);
        if (th === 'main') cm += ctx; else cs += ctx;
      }
      if (cm + cs > 0) out(`  Context read — orchestrator: ${fmtBig(cm)} · subagents: ${fmtBig(cs)} · ${Math.round(100 * cs / (cm + cs))}% delegated (what a subscription quota spends: every turn re-sends the window)`);
    }
    const byType = c.byType || {};
    const forgeCount = Object.entries(byType).filter(([k]) => k.includes('forge-')).reduce((a, [, v]) => a + v, 0);
    out(`  Dispatches: ${c.dispatches} total — ` +
        (Object.keys(byType).length ? Object.entries(byType).map(([k, v]) => `${k}×${v}`).join(' · ') : 'NONE'));
    if (c.dispatches)
      out(`  Through forge roster: ${forgeCount}/${c.dispatches}` +
          (forgeCount < c.dispatches ? '  ← work is bypassing the forge agents (built-in/other types above)' : ''));
    else
      out(`  ← ZERO dispatches: the orchestrator is doing all work itself in the main thread.`);
    out(`  Tied to work items (inline brief, brief file path, or known item id in prompt): ` +
        (c.tied ? Object.entries(c.perItem).map(([k, v]) => `${k}×${v}`).join(' · ') : 'none') +
        (c.dispatches - c.tied ? ` · ${c.dispatches - c.tied} dispatch(es) could not be tied to any work item` : '') +
        (c.tied ? ` · ties are resolved when a transcript is first scanned — forge usage --rescan re-ties everything` : ''));

    // v0.12: dispatch records from state (forge task dispatch) — authoritative
    // when present; the transcript inference above remains the fallback for old logs.
    try {
      const wU = readJson(WORK_FILE, { items: {}, order: [] });
      const dByAgent = {}; let dTotal = 0, dMsg = 0, dItems = 0;
      for (const id of wU.order) {
        const ds = wU.items[id].dispatches || [];
        if (ds.length) dItems++;
        let lastAgent = null;
        for (const d3 of ds) {
          dTotal++; if (d3.kind === 'message') dMsg++;
          // v0.15.2: a mid-flight message inherits the agent of the launch it
          // followed — it is a message TO that worker, not a new participant.
          if (d3.kind !== 'message' && d3.agent) lastAgent = d3.agent;
          const a = d3.agent || (d3.kind === 'message' ? lastAgent : null) || '(agent not named)';
          dByAgent[a] = (dByAgent[a] || 0) + 1;
        }
      }
      // v0.17: item-less dispatches (explore / review / security / advise) and models
      const dByModel = {}; const dByPurpose = {};
      for (const id of wU.order) for (const d3 of (wU.items[id].dispatches || [])) if (d3.kind !== 'message') dByModel[d3.model || '(model not recorded)'] = (dByModel[d3.model || '(model not recorded)'] || 0) + 1;
      for (const d4 of (wU.dispatchLog || [])) {
        dTotal++; dByAgent[d4.agent] = (dByAgent[d4.agent] || 0) + 1;
        dByPurpose[d4.purpose] = (dByPurpose[d4.purpose] || 0) + 1;
        dByModel[d4.model || '(model not recorded)'] = (dByModel[d4.model || '(model not recorded)'] || 0) + 1;
      }
      if (Object.keys(dByPurpose).length) out(`  Item-less dispatches (forge dispatch): ${Object.entries(dByPurpose).map(([k, v]) => `${k}×${v}`).join(' · ')}`);
      if (Object.keys(dByModel).length) out(`  Dispatches by recorded model: ${Object.entries(dByModel).map(([k, v]) => `${k}×${v}`).join(' · ')}`);
      if (dTotal)
        out(`  Dispatch records in state (forge task dispatch — authoritative): ${dTotal} across ${dItems} item(s)` +
            (dMsg ? ` · ${dMsg} mid-flight message(s)` : '') + ` — ` +
            Object.entries(dByAgent).map(([k, v]) => `${k}×${v}`).join(' · '));
    } catch (_) { /* no work file */ }

    // drift: tokens spent after the last forge state change. Only files touched
    // since that moment can contain later entries, so the rest are skipped.
    try {
      const stateM = fs.statSync(WORK_FILE).mtime.toISOString();
      const stateMs = Date.parse(stateM);
      let after = 0;
      for (const { f } of usageFiles(c.dirs || [])) {
        let st; try { st = fs.statSync(f); } catch (_) { continue; }
        if (st.mtimeMs < stateMs) continue;
        for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
          if (!line.includes('"assistant"')) continue;
          let d2; try { d2 = JSON.parse(line); } catch (_) { continue; }
          if (d2.type === 'assistant' && d2.timestamp > stateM && d2.message && d2.message.usage)
            after += d2.message.usage.output_tokens || 0;
        }
      }
      out(`\n## Progress vs spend`);
      out(`  Last forge state change: ${stateM.slice(0, 16)} · output tokens spent SINCE then: ${after.toLocaleString()}`);
      if (after > 20000) out(`  ← significant spend with no state movement: work may be happening outside the forge loop. Check what the session is doing.`);
    } catch (_) { /* no work file */ }

    // v0.16: the numbers that track cost and speed
    const doneNow = (() => { try { const w2 = readJson(WORK_FILE, { items: {}, order: [] });
      return w2.order.filter(id => w2.items[id].status === 'DONE').length; } catch (_) { return 0; } })();
    const M = usageMetrics(c, doneNow);
    out(`\n## Efficiency — what actually drives quota and wall-clock`);
    out(`  Context re-read: ${fmtBig(M.cacheRead)} cache-read + ${fmtBig(M.cacheCreate)} cache-write + ${fmtBig(M.inTok)} fresh input`);
    out(`  Generated: ${fmtBig(M.outTok)} output tokens — ratio context:output = ${M.outTok ? Math.round(M.context / M.outTok) : '—'}:1`);
    out(`  Model calls: ${M.calls.toLocaleString()} (${M.mainCalls.toLocaleString()} orchestrator · ${M.sideCalls.toLocaleString()} workers)`);
    if (M.perItem)
      out(`  PER DONE ITEM (${M.done} done): ${Math.round(M.perItem.calls)} calls · ${fmtBig(M.perItem.context)} context · ${fmtBig(M.perItem.out)} output`);
    if (M.dispatches)
      out(`  Calls per worker dispatch (${M.dispatches} worker transcripts): median ${M.callsPerDispatch.median} · p90 ${M.callsPerDispatch.p90} · max ${M.callsPerDispatch.max}` +
          (M.worstDispatches.length ? `\n    heaviest: ${M.worstDispatches.join(' · ')}` : '') +
          `\n    A worker running far past its median is exploring, not building — the brief did not tell it where to look.`);
    const base0 = readJson(USAGE_BASELINE, null);
    const since = usageSince(M, base0);
    if (since) {
      out(`\n## Since baseline${since.label ? ` '${since.label}'` : ''} (${String(since.ts).slice(0, 16).replace('T', ' ')})`);
      out(`  ${since.done} item(s) completed since — per item: ${Math.round(since.calls)} calls · ${fmtBig(since.context)} context · ${fmtBig(since.out)} output`);
      if (since.vs)
        out(`  vs baseline: calls ${since.vs.calls > 0 ? '+' : ''}${since.vs.calls}% · context ${since.vs.context > 0 ? '+' : ''}${since.vs.context}% · output ${since.vs.out > 0 ? '+' : ''}${since.vs.out}%`);
      if (since.defsChanged)
        out(`  ⚠ This baseline was recorded with an older way of counting (before v0.17.1 it counted external SDK sessions as Forge's cost; before v0.21 it counted every transcript line as a call — 2–7 lines per real call). The delta above mixes two definitions — re-record: forge usage --baseline --label <name>`);
      if (since.external && since.external.calls > 0)
        out(`  External sessions in this segment (not Forge — started through the Agent SDK by another tool): ${since.external.calls.toLocaleString()} calls · ${fmtBig(since.external.context)} context — excluded from the per-item cost above`);
      if (since.byModelUnavailable)
        out(`  (per-model split unavailable: this baseline predates v0.16.1 — re-run 'forge usage --baseline' to enable it)`);
      if (since.byModel) {
        const rows = Object.entries(since.byModel).sort((a, b) => b[1].context - a[1].context);
        const tC = rows.reduce((n, [, e]) => n + e.calls, 0) || 1;
        const tX = rows.reduce((n, [, e]) => n + e.context, 0) || 1;
        out(`  By model in this segment — context re-read is what the quota actually buys:`);
        for (const [name, e] of rows) {
          const role = e.mainCalls && e.sideCalls ? 'both' : (e.mainCalls ? 'orchestrator' : 'workers');
          out(`    ${name.padEnd(22)}${String(e.calls.toLocaleString()).padStart(7)} calls ${String(Math.round(100 * e.calls / tC)).padStart(3)}%` +
              ` · ${fmtBig(e.context).padStart(7)} ctx ${String(Math.round(100 * e.context / tX)).padStart(3)}%` +
              ` · ${fmtBig(e.out).padStart(6)} out · ${fmtBig(e.calls ? e.context / e.calls : 0).padStart(6)}/call · ${role}`);
        }
        // v0.17: an older version of a family ran beside a newer one in this segment
        for (const ov of olderVersions(rows.filter(([, e]) => e.calls > 0).map(([n]) => n)))
          out(`  ⚠ OLDER ${ov.family.toUpperCase()} VERSION IN THIS SEGMENT: ${ov.older.map(n => `${n} (${since.byModel[n].calls} calls, ${since.byModel[n].mainCalls ? 'incl. orchestrator' : 'workers'})`).join(', ')} ran beside ${ov.newest}.\n` +
              `    Something resolved to an old model: an agent's 'model:' alias, a session /model, or an ANTHROPIC_DEFAULT_*_MODEL variable.`);
        if (since.mixedMain)
          out(`  ⚠ More than one orchestrator model ran in this segment. A code change and a model change are entangled here:\n` +
              `    the per-item delta above cannot be credited to either one. Re-baseline at the next gate and change one thing at a time.`);
      }
    } else if (base0) {
      out(`\n## Since baseline${base0.label ? ` '${base0.label}'` : ''}: no items completed yet — the comparison appears after the first DONE.`);
    }

    // v0.22: cost per done task by Forge version, orchestrator model, milestone and in total
    try {
      const wR = readJson(WORK_FILE, { items: {}, order: [] });
      const R = usageRollup(c, wR);
      const line = (k, r) => { const x = rollupRow(r); return `    ${String(k).slice(0, 26).padEnd(26)}${String(x.items).padStart(5)} done · first-pass ${x.fp == null ? '—' : String(x.fp + '%').padStart(4)} · ${x.calls == null ? '   —' : String(x.calls).padStart(4)} calls/task · ${fmtBig(x.ctx).padStart(7)} ctx/task · ${fmtBig(x.out).padStart(6)} out/task · orch ${x.orchShare == null ? '—' : x.orchShare + '%'}${x.costed < x.items ? ` · ${x.items - x.costed} task(s) with no transcript tie` : ''}${x.mixed ? `  ⚠ ${Object.keys(x.models).length} orchestrator models (${Object.entries(x.models).map(([m, n]) => `${m}×${n}`).join(', ')}) — not comparable` : ''}`; };
      out(`\n## Per task, grouped — what each change to Forge or to the models actually cost`);
      out(`  By Forge version (stamped at task done; 'pre-0.22' = closed before stamps existed):`);
      for (const [k, r] of Object.entries(R.groups.version).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))) out(line(k, r));
      out(`  By orchestrator model:`);
      for (const [k, r] of Object.entries(R.groups.model).sort((a, b) => b[1].items - a[1].items)) out(line(k, r));
      out(`  By milestone:`);
      for (const m of milestoneSeq(wR)) if (R.groups.milestone[m]) out(line(m, R.groups.milestone[m]));
      for (const [k, r] of Object.entries(R.groups.milestone)) if (!milestoneSeq(wR).includes(k)) out(line(k, r));
      out(`  Total:`);
      for (const [k, r] of Object.entries(R.groups.total)) out(line(k, r));
      if (R.unattributed && R.unattributed.calls)
        out(`  Orchestrator calls made between tasks (briefs, planning, gates, reviews outside any task window): ${Math.round(R.unattributed.calls).toLocaleString()} calls · ${fmtBig(R.unattributed.ctx)} context — not in any task's cost above`);
      out(`  A task's cost = its workers' transcripts + the orchestrator calls made while it was in progress (split evenly when several ran). A group with two orchestrator models is a model change and a Forge change entangled — change one thing per segment.`);
    } catch (_) { }

    if (flag('baseline')) {
      const snap = Object.assign({ ts: ts(), label: opt('label') || null }, M);
      writeJson(USAGE_BASELINE, snap);
      out(`\nBASELINE RECORDED${opt('label') ? ` as '${opt('label')}'` : ''} — forge/state/usage-baseline.json`);
      out(`Everything from here is measured against it: run 'forge usage' after the next milestone to see per-item calls, context and output for the new regime.`);
    }

    out(`\n## Activity by day (output tokens)`);
    for (const [day, v] of Object.entries(c.byDay).sort())
      out(`  ${day}: ${'█'.repeat(Math.min(40, Math.ceil(v / 2000)))} ${v.toLocaleString()}`);
    out(`\nCaveats: per-agent-type token attribution inside subagent threads is not exposed by the logs (reported in aggregate as [side]); ` +
        `milestone-level token attribution is not reliably derivable and is therefore not shown. Absent data is absent, never estimated.`);
    // v0.15.2: the snapshot the dashboard reads is refreshed automatically on
    // every regen — writing it here just makes the manual run authoritative too.
    writeJson(USAGE_FILE, usageSnapshot(c));
    regenDashboard(); // v0.22: the Usage page shows the roll-ups from this snapshot
    out(`\nSnapshot updated: forge/state/usage.json (the dashboard also refreshes this by itself — ${flag('write') ? '--write is no longer required' : 'no --write needed'}).`);
  },

  // -- dispatch (v0.17) — a dispatch with no work item is still a dispatch ---------
  // Measured: ~30 explorer/reviewer/architect dispatches per project were invisible to
  // state because 'task dispatch' requires an IN_PROGRESS item.
  dispatch() {
    const w = loadWork();
    const agent = opt('agent'), purpose = opt('purpose');
    const PURPOSES = ['explore', 'review', 'security', 'advise', 'test', 'plan', 'other']; // v0.23.1: plan (forge-planner)
    if (!agent || !purpose || !PURPOSES.includes(purpose))
      die(`Usage: forge dispatch --agent <worker> --purpose ${PURPOSES.join('|')} [--model <m>] [--item <id>] [--milestone <m>] [--note "..."]\n` +
          `(A launch that implements a work item is 'forge task dispatch <id>' instead.)`);
    if (opt('item') && !w.items[opt('item')]) die(`No work item '${opt('item')}'.`);
    // v0.22: fixed model routing applies here too (reviews, explorations, the security pass)
    const cfgM = loadConfig() || {};
    let model = opt('model') || undefined, modelOverride;
    if (modelRouting(cfgM) === 'fixed') {
      const role = roleOf(agent, purpose), want = modelFor(cfgM, role);
      if (want) {
        if (!model) model = want;
        else if (model !== want) {
          if (!opt('reason')) die(`Refused: options.modelRouting is fixed — ${agent} for '${purpose}' runs on ${want} (options.models.${role}), not '${model}'.\n` +
            `  forge dispatch --agent ${agent} --purpose ${purpose} --model ${want}${opt('item') ? ` --item ${opt('item')}` : ''}\n` +
            `Change the map: forge config set options.models.${role} <model-id>   · one-off: add --reason "…" (recorded)`);
          modelOverride = opt('reason');
        }
      }
    }
    w.dispatchLog = w.dispatchLog || [];
    w.dispatchLog.push({ ts: ts(), agent, purpose, model, modelOverride, item: opt('item') || undefined, milestone: opt('milestone') || undefined, note: opt('note') || null });
    saveWork(w);
    out(`Dispatch recorded → ${agent}${model ? ` [${model}]` : ''} (${purpose})${opt('item') ? ` about ${opt('item')}` : ''} — ${w.dispatchLog.length} item-less dispatch(es) in this project.`);
  },

  // -- releases (v0.18) — the version level above milestones: V0 (MVP), V1, V2 … ---
  release() {
    const sub = argv[1];
    const w = loadWork();
    ensureMilestones(w);
    const order = w.releaseOrder;
    const L = () => computeLabels(w);
    if (!sub || sub === 'list') {
      const lab = L();
      out(`Version start: V${versionStart()} (options.versionStart)`);
      if (!order.length) out('No releases yet: forge release add <id> --name "MVP"');
      for (const r of order) {
        const ms = w.milestoneOrder.filter(m => releaseOf(w, m) === r);
        const appr = ms.filter(m => ((w.gates || {})[m] || {}).approved).length;
        out(`  ${lab.releaseLabel[r].padEnd(5)} ${r}: ${w.releases[r].name || '(unnamed)'} — ${ms.length} milestone(s), ${appr} approved${w.releases[r].num != null ? ' · number frozen' : ''}${w.releases[r].tag ? ` · tagged ${w.releases[r].tag}` : ''}`);
        for (const m of ms) out(`        ${lab.milestone[m].padEnd(7)} ${m}: ${milestoneName(w, m) || '(unnamed)'}`);
      }
      const loose = w.milestoneOrder.filter(m => !releaseOf(w, m));
      if (order.length && loose.length) out(`  (no release) ${loose.join(', ')} — assign: forge milestone update <m> --release <R>`);
      return;
    }
    if (sub === 'add') {
      const r = argv[2];
      if (!r || r.startsWith('--')) die('Usage: forge release add <id> --name "..." [--before|--after <R>]');
      if (w.releases[r]) die(`Release '${r}' already exists.`);
      const anchor = opt('before') || opt('after');
      if (anchor && !w.releases[anchor]) die(`Unknown release '${anchor}'.`);
      const at = opt('before') ? order.indexOf(anchor) : anchor ? order.indexOf(anchor) + 1 : order.length;
      const lastLocked = order.reduce((acc, x, i) => w.releases[x].num != null ? i : acc, -1);
      if (at <= lastLocked) die(`Refused: a new release cannot go before one whose number is already frozen ('${order[lastLocked]}').`);
      w.releases[r] = { id: r, name: opt('name') || null, created: ts(), history: [] };
      order.splice(at, 0, r);
      saveWork(w);
      out(`Release ${L().releaseLabel[r]} added: ${r}${opt('name') ? ` — ${opt('name')}` : ''}`);
      return;
    }
    if (!w.releases[argv[2]] && sub !== 'freeze') die(`Unknown release '${argv[2] || ''}'. See: forge release list`);
    const r = argv[2];
    if (sub === 'update') {
      if (opt('name') === null) die('Usage: forge release update <id> --name "..."');
      w.releases[r].history = w.releases[r].history || [];
      w.releases[r].history.push({ ts: ts(), change: `name: '${w.releases[r].name || ''}' → '${opt('name')}'`, reason: opt('reason') || null });
      w.releases[r].name = opt('name');
      saveWork(w); out(`Release ${r} renamed: ${opt('name')}`);
    } else if (sub === 'move') {
      const target = opt('before') || opt('after');
      if (!target || !w.releases[target] || target === r) die('Usage: forge release move <id> --before|--after <R> --reason "..."');
      if (!opt('reason')) die('A reorder is a product decision — record why: --reason "..."');
      if (w.releases[r].num != null) die(`Refused: release '${r}' has started — its number is frozen.`);
      const was = order.slice();
      const next = order.filter(x => x !== r);
      next.splice(opt('before') ? next.indexOf(target) : next.indexOf(target) + 1, 0, r);
      const lastLocked = next.reduce((acc, x, i) => (x !== r && w.releases[x].num != null) ? i : acc, -1);
      if (next.indexOf(r) <= lastLocked) die(`Refused: '${r}' would move ahead of release '${next[lastLocked]}', which has started.`);
      const labBefore = L();
      w.releaseOrder = next;
      const trial = ensureMilestones(w).slice();
      const bad = milestoneOrderViolations(w, trial);
      if (bad.length) { w.releaseOrder = was; ensureMilestones(w);
        die(`Refused: moving release '${r}' breaks ${bad.length} dependenc${bad.length === 1 ? 'y' : 'ies'}:\n` + bad.slice(0, 12).map(v => `  - ${v.item} (${v.itemM}) depends on ${v.dep} (${v.depM})`).join('\n')); }
      w.releases[r].history = w.releases[r].history || [];
      w.releases[r].history.push({ ts: ts(), change: `moved ${opt('before') ? 'before' : 'after'} ${target}`, reason: opt('reason') });
      saveWork(w);
      appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)',
        `\n### ${ts()} — Release '${r}' reordered\n- Authority: human\n- Decision: moved ${opt('before') ? 'before' : 'after'} '${target}' (${labBefore.releaseLabel[r]} → ${L().releaseLabel[r]})\n- Why: ${opt('reason')}\n`);
      out(`Release ${r}: ${labBefore.releaseLabel[r]} → ${L().releaseLabel[r]}; every unstarted milestone and task after it renumbered.`);
    } else if (sub === 'remove') {
      if (!opt('reason')) die('Removing a release must be explicit: --reason "..."');
      const ms = w.milestoneOrder.filter(m => releaseOf(w, m) === r);
      if (ms.length) die(`Refused: release '${r}' still holds milestone(s): ${ms.join(', ')}.`);
      if (w.releases[r].num != null) die(`Refused: release '${r}' has a frozen number — it is history.`);
      delete w.releases[r]; w.releaseOrder = order.filter(x => x !== r);
      saveWork(w); out(`Release ${r} removed.`);
    } else if (sub === 'freeze') {
      // migration of an existing project: assign releases FIRST, then freeze started work
      freezeLabels(w); saveWork(w);
      const lab = L();
      const frozenM = w.milestoneOrder.filter(m => w.milestones[m].label);
      out(`Frozen: ${frozenM.length} started milestone(s) (${frozenM.map(m => `${m}=${lab.milestone[m]}`).join(', ') || 'none'}), ` +
          `${Object.values(w.items).filter(t => t.label).length} started task(s).`);
    } else if (sub === 'harden') {
      // v0.27: the release's hardening milestone — one read-only audit task per track, last in the release
      const cfgH = loadConfig() || {};
      if (!hardeningOn(cfgH) && !flag('force')) die(`Hardening is off for this project (options.hardening). Turn it on (forge config set options.hardening on), or add it once: forge release harden ${r} --force`);
      if (w.releases[r].tag) die(`Refused: release '${r}' is already tagged (${w.releases[r].tag}).`);
      const hm = hardenId(r);
      if (w.milestones[hm]) die(`Release '${r}' already has its hardening milestone: ${hm}. See: forge audit list ${r}`);
      const relMs = w.milestoneOrder.filter(m => releaseOf(w, m) === r);
      if (!relMs.length) die(`Refused: release '${r}' has no milestones to harden.`);
      const firstRelease = !Object.values(w.releases).some(x => x.tag);
      const tracks = hardeningTracks(cfgH, firstRelease, opt('tracks'));
      const base = releaseBaseTag(w, r);
      w.milestones[hm] = { id: hm, name: `${w.releases[r].name || r} is reviewed and hardened before it ships`, demo: `forge audit list ${r}`, release: r,
        created: ts(), history: [], hardening: { release: r, tracks, base, created: ts() } };
      w.milestoneOrder.splice(w.milestoneOrder.indexOf(relMs[relMs.length - 1]) + 1, 0, hm);
      for (const t of tracks) {
        const id = `${hm}-${t}`;
        if (w.items[id]) die(`Refused: a task '${id}' already exists.`);
        w.items[id] = newWorkItem({ id, title: `Audit: ${HARDEN_LABEL[t]}`, milestone: hm, origin: 'audit', audit: { release: r, track: t },
          objective: `Read-only ${t} audit of release ${r}; findings in ${auditFile(r, t)} for the owner's triage.`,
          criteria: [{ desc: `findings recorded in ${auditFile(r, t)} (an empty list is a clean audit)`, check: auditCheckCmd(r, t) }],
          scope: { allowed: [auditFile(r, t)], forbidden: [] } }); // one file per track: the audits may run in parallel
        w.order.push(id);
      }
      ensureTaskOrder(w, hm);
      saveWork(w);
      out(`Hardening milestone ${hm} added as the last milestone of release ${r}: ${tracks.map(t => `${t} (${HARDEN_LABEL[t]})`).join(', ')}.`);
      out(`Scope: ${base ? `what changed since ${base}` : 'the whole codebase (no earlier tagged release)'}.${firstRelease ? ' First tagged release: the security audit is mandatory.' : ''}`);
      out(`Next: for each audit task — forge task start <id> → forge brief <id> --save → dispatch a fresh forge-reviewer → forge task verify/done.\nThen triage: forge audit list ${r} · forge audit triage ${r} --accept <keys>|floor --defer <keys> --dismiss <keys> --reason "…"`);
    } else if (sub === 'tag') {
      const cfgT = loadConfig() || {};
      // v0.27: a release ships hardened, or with a recorded reason why not (never the first one without a security audit)
      if (hardeningOn(cfgT) && !w.milestones[hardenId(r)]) {
        if (!flag('skip-hardening')) die(`Refused: release '${r}' has no hardening milestone (options.hardening on). Add it: forge release harden ${r}\nOr ship without it, recorded: forge release tag ${r} --skip-hardening --reason "…"`);
        if (!opt('reason')) die('--skip-hardening needs --reason "…" (recorded on the release).');
        if (!Object.values(w.releases).some(x => x.tag)) die(`Refused: '${r}' would be the first tagged release, and it cannot ship without its security audit. Add it: forge release harden ${r} --tracks security`);
        w.releases[r].hardeningSkipped = { ts: ts(), reason: opt('reason') };
      }
      const gc = gitCfg(cfgT);
      const ms = milestoneSeq(w).filter(m => releaseOf(w, m) === r);
      const pending = ms.filter(m => !((w.gates || {})[m] || {}).approved);
      if (!ms.length || pending.length) die(`Refused: release '${r}' is not complete${pending.length ? ` — unapproved: ${pending.join(', ')}` : ' (no milestones)'}.`);
      const num = L().release[r];
      const tag = `v${num}.0.0`;
      if (!perMilestone(cfgT) || !gc.base) { out(`Tag it (Forge runs no git in this project):\n  git tag -a ${tag} -m "Release V${num} — ${w.releases[r].name || r}" <commit> && git push origin ${tag}`); return; }
      const remote = hasRemote(cfgT) ? gc.remote : null;
      if (remote) git(['fetch', remote, gc.base]);
      const ref = remote ? `${remote}/${gc.base}` : gc.base;
      const unmerged = ms.filter(m => { const sh = (w.gates[m] || {}).ship; return !sh || git(['merge-base', '--is-ancestor', sh.head, ref]).code !== 0; });
      if (unmerged.length) die(`Refused: not every milestone of '${r}' is merged into '${gc.base}': ${unmerged.join(', ')} (ship and merge their PRs first).`);
      if (git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]).code === 0) die(`Refused: tag ${tag} already exists.`);
      const tg = git(['tag', '-a', tag, ref, '-m', `Release V${num} — ${w.releases[r].name || r}`]);
      if (tg.code !== 0) die(`Refused: git tag failed: ${tg.err}`);
      if (remote) { const pt = git(['push', remote, tag]); if (pt.code !== 0) die(`Tag ${tag} created locally but the push failed: ${pt.err}`); }
      w.releases[r].tag = tag; saveWork(w);
      out(`Release V${num} tagged ${tag} on ${ref}${remote ? ' and pushed' : ''}.`);
    } else die('Usage: forge release list | add <id> --name ".." [--before|--after <R>] | update <id> --name ".." | move <id> --before|--after <R> --reason ".." | remove <id> --reason ".." | freeze | tag <id>');
  },

  // -- milestone gates (F9) -------------------------------------------------------
  milestone() {
    const sub = argv[1];
    const w = loadWork();
    w.gates = w.gates || {};
    const order = ensureMilestones(w);
    if (sub === 'list') {
      const cfg = loadConfig() || {};
      out(`Gating mode: ${(cfg.options || {}).gates || 'per-milestone'}`);
      order.forEach((m, i) => {
        const r = w.milestones[m];
        const items = w.order.filter(id => w.items[id].milestone === m);
        const done = items.filter(id => ['DONE', 'CANCELLED'].includes(w.items[id].status)).length;
        const g = w.gates[m];
        const state = !items.length ? 'no items yet'
          : g && g.approved ? `APPROVED ${g.ts}${g.note ? ` — ${g.note}` : ''}`
          : (milestoneComplete(w, m) ? 'COMPLETE — AWAITING HUMAN APPROVAL' : milestoneStarted(w, m) ? 'in progress' : 'not started');
        out(`  ${String(computeLabels(w).milestone[m]).padEnd(7)} ${m}${r.release ? ` [${r.release}]` : ''}: ${r.name ? r.name : '(UNNAMED — forge milestone update ' + m + ' --name "...")'}`);
        out(`      ${done}/${items.length} items · ${state}${g && g.commits ? ` · commits ${g.commits.base.slice(0, 7)}..${g.commits.head.slice(0, 7)} (${g.commits.count})` : ''}`);
        if (r.demo) out(`      demo: ${r.demo}`);
      });
      const unnamed = order.filter(m => !w.milestones[m].name);
      if (unnamed.length) out(`\n${unnamed.length} milestone(s) unnamed. A milestone is named after the feature it enables.`);
    } else if (sub === 'add') {
      const m = argv[2];
      if (!m || m.startsWith('--')) die('Usage: forge milestone add <id> --name "<feature it enables>" [--demo "<how to try it>"] [--before <M> | --after <M>]');
      if (w.milestones[m]) die(`Milestone '${m}' already exists (add is not an update): forge milestone update ${m} ...`);
      if (!opt('name')) die(`Refused: a milestone needs --name — the feature it enables, in the user's terms ("Customers can reorder a past box").`);
      const anchor = opt('before') || opt('after');
      if (anchor && !w.milestones[anchor]) die(`Unknown milestone '${anchor}'. See: forge milestone list`);
      if (opt('release') && !(w.releases || {})[opt('release')]) die(`Unknown release '${opt('release')}'. See: forge release list`);
      w.milestones[m] = { id: m, name: opt('name'), demo: opt('demo') || null, release: opt('release') || null, created: ts(), history: [] };
      const at = opt('before') ? order.indexOf(opt('before')) : opt('after') ? order.indexOf(opt('after')) + 1 : order.length;
      if (anchor && at <= order.findLastIndex(x => milestoneStarted(w, x) || ((w.gates[x] || {}).approved)))
        die(`Refused: '${m}' would sit before a milestone that has already started or been approved. New milestones go after the work in flight.`);
      order.splice(at, 0, m);
      saveWork(w);
      out(`Milestone ${m} added at position ${at + 1}: ${opt('name')}`);
      const nw = milestoneNameWarning(opt('name')); if (nw) out(`NAME WARNING: ${nw}`);
      if (!opt('demo')) out(`Add its demo criterion — the command to run it and what to try: forge milestone update ${m} --demo "..."`);
    } else if (sub === 'update') {
      const m = argv[2];
      const r = w.milestones[m];
      if (!r) die(`Unknown milestone '${m || ''}'. See: forge milestone list`);
      const changes = [];
      if (opt('name') !== null) { changes.push(`name: '${r.name || ''}' → '${opt('name')}'`); r.name = opt('name'); delete r.unnamed; }
      if (opt('demo') !== null) { changes.push(`demo updated`); r.demo = opt('demo'); }
      if (opt('profile') !== null) {
        // v0.24: this milestone runs under its own profile (applied at its first task start)
        const pv = opt('profile');
        if (pv !== 'none' && pv !== 'project' && !PROFILES[pv]) die(`Unknown profile '${pv}'. Profiles: ${Object.keys(PROFILES).join(', ')}, none (no profile), project (the project's choice)`);
        if (milestoneStarted(w, m) || r.firstStart || milestoneFirstStart(w, m)) die(`Refused: '${m}' has started — its profile was fixed at its first task start. Change the project's profile (forge config profile) for later milestones, or forge config profile <p> --now --reason ".." for this one.`);
        changes.push(`profile: ${r.profile || 'project'} → ${pv}`);
        if (pv === 'project') delete r.profile; else r.profile = pv;
      }
      if (opt('release') !== null) {
        const nr = opt('release') === 'none' ? null : opt('release');
        if (nr && !(w.releases || {})[nr]) die(`Unknown release '${nr}'. See: forge release list`);
        if (r.label && nr !== (r.release || null)) die(`Refused: '${m}' has started and carries version ${r.label} — it stays in its release.`);
        const was = r.release || null;
        r.release = nr;
        const trial = ensureMilestones(w).slice();
        const bad = milestoneOrderViolations(w, trial);
        if (bad.length) { r.release = was; ensureMilestones(w);
          die(`Refused: putting '${m}' in ${nr || 'no release'} breaks ${bad.length} dependenc${bad.length === 1 ? 'y' : 'ies'}:\n` + bad.slice(0, 12).map(v => `  - ${v.item} (${v.itemM}) depends on ${v.dep} (${v.depM})`).join('\n')); }
        const lockedIdx = trial.reduce((acc, x, i) => (x !== m && (milestoneStarted(w, x) || ((w.gates || {})[x] || {}).approved)) ? i : acc, -1);
        if (trial.indexOf(m) < lockedIdx && !milestoneStarted(w, m)) { r.release = was; ensureMilestones(w);
          die(`Refused: that release sits before work that has already started ('${trial[lockedIdx]}') — '${m}' would jump ahead of it.`); }
        changes.push(`release: ${was || 'none'} → ${nr || 'none'}`);
      }
      if (!changes.length) die('Nothing to update: forge milestone update <id> --name "..." [--demo "..."] [--profile fast|thorough|none|project] [--reason "..."]');
      (r.history = r.history || []).push({ ts: ts(), change: changes.join('; '), reason: opt('reason') || null });
      saveWork(w);
      out(`Milestone ${m} updated:\n` + changes.map(c => `  - ${c}`).join('\n'));
      const nw = milestoneNameWarning(r.name); if (nw && opt('name') !== null) out(`NAME WARNING: ${nw}`);
    } else if (sub === 'check') {
      // v0.23: plan-time size check and the planner's brief
      const cfgC = loadConfig() || {};
      const m = argv[2];
      if (!w.milestones[m]) die(`Unknown milestone '${m || ''}'. See: forge milestone list`);
      const rows = planCheckReport(w, cfgC, m);
      if (flag('brief')) { out(plannerBrief(w, cfgC, m, rows)); out(`\nRecord the dispatch: forge dispatch --agent forge-planner --purpose plan --model ${modelRouting(cfgC) === 'fixed' ? (modelFor(cfgC, 'planner') || 'sonnet') : 'sonnet'} --note "${m}"`); return; }
      const todo = milestoneDisplayOrder(w, m).filter(id => (w.items[id] || {}).status === 'TODO').length;
      if (!rows.length) { out(`PLAN-CHECK ${m}: ${todo} TODO task(s), each one surface and at most ${maxCriteria(cfgC)} criteria.`); return; }
      out(`PLAN-CHECK ${m}: ${rows.length} of ${todo} TODO task(s) are bigger than one task:`);
      for (const r of rows) out(`  - ${r.id} (${r.title}): ${r.problems.join('; ')}`);
      out(`\nSplit before the milestone starts: forge milestone check ${m} --brief  → dispatch forge-planner with it,\nreview forge/context/plan-${m}.md and forge/context/questions-${m}.md, run the commands, ask the owner the questions in one message.`);
      process.exit(1);
    } else if (sub === 'branch') {
      // v0.17: create or switch to a milestone's branch, safely
      const cfgB = loadConfig() || {};
      const gc = gitCfg(cfgB);
      const m = argv[2];
      if (!w.milestones[m]) die(`Unknown milestone '${m || ''}'. See: forge milestone list`);
      if (!perMilestone(cfgB)) die(`options.integration is '${gc.integration}' — Forge runs no git in this project.`);
      if (!gc.base) die(`Set the base branch first: forge config set options.baseBranch <branch>`);
      const b = milestoneBranch(cfgB, m);
      const cur = currentBranch();
      if (cur !== b) {
        const dirty = changedPaths().filter(c => !isForgePath(c.path));
        if (dirty.length) die(`Refused: uncommitted changes outside forge/ would travel to '${b}':\n` + dirty.slice(0, 12).map(c => `  - ${c.path}`).join('\n') + `\nCommit them with their item, or stash them, first.`);
        const remote = hasRemote(cfgB) ? gc.remote : null;
        if (remote) git(['fetch', remote]);
        let sw;
        if (branchExists(b)) sw = git(['switch', b]);
        else if (remote && git(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${b}`]).code === 0) sw = git(['switch', '-c', b, '--track', `${remote}/${b}`]);
        else {
          const start = remote && git(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${gc.base}`]).code === 0 ? `${remote}/${gc.base}` : gc.base;
          sw = git(['switch', '--no-track', '-c', b, start]);
        }
        if (sw.code !== 0) die(`Refused: git could not switch to '${b}':\n${sw.err}\n(Forge files modified in the working tree differ from the target — commit them on the current branch first.)`);
        out(`On ${b}${branchExists(b) ? '' : ''} (base: ${gc.base}).`);
      } else out(`Already on ${b}.`);
      if (planCheckMode(cfgB) !== 'off' && !milestoneFirstStart(w, m)) {
        const rows = planCheckReport(w, cfgB, m);
        if (rows.length) out(`\nPLAN-CHECK: ${rows.length} task(s) of '${m}' are bigger than one task — the first task start is refused until they are split: forge milestone check ${m}`);
      }
      const bad = staleStateProblems();
      if (bad.length) out(`\n⚠ ${staleStateMessage(bad).replace(/^Refused: /, '')}`);
      return;
    } else if (sub === 'ship') {
      // v0.17: one PR per milestone, opened at the gate, merged with a merge commit
      const cfgS = loadConfig() || {};
      const gc = gitCfg(cfgS);
      const m = argv[2];
      if (!w.milestones[m]) die(`Unknown milestone '${m || ''}'. See: forge milestone list`);
      if (!perMilestone(cfgS)) die(`options.integration is '${gc.integration}' — ship is part of the per-milestone git flow.`);
      if (!gc.base) die(`Set the base branch first: forge config set options.baseBranch <branch>`);
      if (/^(main|master|prod|production)$/i.test(gc.base)) die(`Refused: base branch '${gc.base}' is a production branch — Forge never ships straight to production.`);
      const g = w.gates[m] || {};
      if (!g.approved) die(`Refused: milestone '${m}' is not approved. ship comes after the human gate: forge milestone approve ${m} --note "..."`);
      // v0.31: options.gateAt ship — the milestone's one full run must be green on the code being shipped
      let shipGateSkip = null;
      if (gateAt(cfgS) === 'ship' && Object.keys(gateCmds(cfgS)).length) {
        const runningS = gateRunning(m);
        if (runningS) die(`Refused: the full run of '${m}' is still running (pid ${runningS.pid}, log ${runningS.log}). Ship when it has passed.`);
        if (!gateCurrent(w, m)) {
          if (flag('skip-gate')) { if (!opt('reason')) die('--skip-gate requires --reason "..." (recorded on the ship record).'); shipGateSkip = opt('reason'); }
          else {
            const red = ((g.verify || {}).passed === false);
            const st = maybeStartGate(w, m, cfgS, 'ship');
            die(`Refused: '${m}' has no green full run on the code as it is now${red ? ' (the last one was red — fix it first; the next run re-runs only what failed)' : ''}.\n` +
                (st ? `Started it in the background (pid ${st.pid}, log ${st.log}); ship when it has passed.` : `  forge milestone verify ${m} --background`) +
                `\nShip anyway: forge milestone ship ${m} --skip-gate --reason "..."`);
          }
        }
      }
      const b = milestoneBranch(cfgS, m);
      if (currentBranch() !== b) die(`Refused: switch to the milestone branch first: git switch ${b}`);
      const bad = staleStateProblems();
      if (bad.length) die(staleStateMessage(bad));
      // commit the gate record (approval, security note) that the approve step left in forge/
      {
        const stray = changedPaths().filter(c => !isForgePath(c.path));
        if (stray.length) die(`Refused: uncommitted changes outside forge/ on '${b}':\n` + stray.slice(0, 12).map(c => `  - ${c.path}`).join('\n') + `\nEvery change ships inside an item commit.`);
        const ff = changedPaths().map(c => c.path).filter(isAuthoritative);
        if (ff.length) {
          const a = git(['add', '-A', '--', ...ff]);
          const c = a.code === 0 ? git(['commit', '-m', `milestone ${m}: gate record`]) : a;
          if (c.code !== 0) die(`Refused: committing the gate record failed:\n${c.err || c.out}`);
        }
      }
      const remote = hasRemote(cfgS) ? gc.remote : null;
      if (!remote) die(`Refused: no '${gc.remote}' remote — a milestone PR needs a pushed branch.`);
      // v0.22.1: CI runs on every task push when the workflow listens to milestone/** — a red latest run is a known regression
      {
        const ci = ciStatus(b);
        if (ci && ci.status === 'completed' && ci.conclusion && ci.conclusion !== 'success' && !opt('reason'))
          die(`Refused: the latest CI run on '${b}' is ${ci.conclusion}${ci.url ? ` — ${ci.url}` : ''}.\nFix the regression as a task first, or ship anyway with --reason "..." (recorded).`);
        if (ci && ciLine(ci)) out(ciLine(ci));
      }
      const push = git(['push', '-u', remote, b]);
      if (push.code !== 0) die(`Refused: pushing '${b}' failed:\n${push.err}`);
      git(['fetch', remote, gc.base]);
      const range = `${remote}/${gc.base}..${b}`;
      const log = git(['log', '--no-merges', '--format=%H%x09%s', range]);
      if (log.code !== 0) die(`Refused: cannot read ${range}: ${log.err}`);
      const commits = log.out ? log.out.split('\n').map(l => { const [sha, ...rest] = l.split('\t'); return { sha, subject: rest.join('\t') }; }) : [];
      const mItems = w.order.map(id => w.items[id]).filter(t => t.milestone === m && t.status === 'DONE');
      const ids = new Set(mItems.map(t => t.id));
      const missing = mItems.filter(t => t.commit && t.commit.sha && git(['merge-base', '--is-ancestor', t.commit.sha, b]).code !== 0).map(t => t.id);
      const extra = commits.filter(c => !(c.subject.startsWith(`milestone ${m}:`) || [...ids].some(id => c.subject.startsWith(`${id}: `) || c.subject.startsWith(`${id} (`))));
      if (missing.length) die(`Refused: item commit(s) are not on '${b}': ${missing.join(', ')}` + (mItems.some(t => t.ownBranch) ? `\n(Own-branch items are merged into '${b}' before the milestone ships.)` : ''));
      if (extra.length && !opt('reason'))
        die(`Refused: '${b}' carries commits that are not this milestone's items:\n` + extra.slice(0, 12).map(c => `  - ${c.sha.slice(0, 10)} ${c.subject}`).join('\n') +
            `\nA milestone PR contains exactly its item commits. If these belong, ship with --reason "..." (recorded).`);
      const noCommit = mItems.filter(t => !t.commit).map(t => t.id);
      if (gc.gateSteps.length && !flag('steps-done')) {
        out(`Gate steps for this project (options.gateSteps) — do them, then re-run with --steps-done:`);
        gc.gateSteps.forEach((st, i) => out(`  ${i + 1}. ${st}`));
        die(`Refused: gate steps not confirmed.`);
      }
      const GH = process.env.FORGE_GH || 'gh';
      const gh = (args) => { const r = spawnSync(GH, args, { cwd: PROJECT, encoding: 'utf8', timeout: 120000 }); return { code: r.status === null ? -1 : r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() || (r.error ? String(r.error.message) : '') }; };
      if (gh(['--version']).code !== 0) die(`Refused: the GitHub CLI ('gh') is not available — install it and run 'gh auth login'.`);
      const lastV = t => (t.verifications || []).filter(x => x.passed).pop();
      const body = [`Milestone **${m}** — ${milestoneName(w, m) || '(unnamed)'}`, '',
        `Gate approved ${g.ts}${g.note ? ` — ${String(g.note).slice(0, 300)}` : ''}`, '', '| Item | Commit | Verified |', '|---|---|---|',
        ...mItems.map(t => { const lv = lastV(t); return `| ${t.id} ${String(t.title).replace(/\|/g, '/').slice(0, 90)} | ${t.commit ? t.commit.sha.slice(0, 10) : '—'} | ${lv ? `${lv.ts.slice(0, 16)} · ${lv.results.length} checks` : '—'} |`; }),
        '', `Merge with a **merge commit** (never squash) so the per-item commits survive.`, '', `Opened by forge milestone ship.`].join('\n');
      const bodyFile = path.join(STATE, `ship-${m}.md`);
      fs.writeFileSync(bodyFile, body + '\n');
      const mLab = computeLabels(w).milestone[m];
      const pr = gh(['pr', 'create', '--base', gc.base, '--head', b, '--title', `${mLab} — ${milestoneName(w, m) || m} (${m})`, '--body-file', bodyFile]);
      try { fs.unlinkSync(bodyFile); } catch (_) { }
      if (pr.code !== 0) die(`Refused: gh pr create failed:\n${pr.err || pr.out}`);
      const url = pr.out.split('\n').filter(Boolean).pop();
      const allow = gh(['api', 'repos/{owner}/{repo}', '--jq', '.allow_merge_commit']);
      if (allow.code === 0 && allow.out === 'false') out(`⚠ This repository does not allow merge commits — enable them (Settings → General → Pull Requests) or the per-item commits will be squashed away.`);
      const prot = gh(['api', `repos/{owner}/{repo}/branches/${gc.base}/protection/required_status_checks`, '--jq', '((.contexts // []) + ((.checks // []) | map(.context))) | length']);
      const requiredChecks = prot.code === 0 ? (parseInt(prot.out, 10) || 0) > 0 : null;
      let autoMerge = false;
      if (flag('auto-merge')) {
        if (requiredChecks === true) { const am = gh(['pr', 'merge', url, '--auto', `--${gc.merge === 'merge' ? 'merge' : gc.merge}`]); autoMerge = am.code === 0; if (!autoMerge) out(`⚠ auto-merge could not be enabled: ${am.err}`); }
        else out(`⚠ NOT enabling auto-merge: '${gc.base}' has ${requiredChecks === false ? 'NO required status checks' : 'unknown protection (no admin rights to read it)'} — auto-merge would merge before CI finishes.`);
      }
      w.gates[m] = Object.assign({}, w.gates[m], { ship: { pr: url, branch: b, head: git(['rev-parse', 'HEAD']).out, ts: ts(), requiredChecks, autoMerge, extraReason: extra.length ? opt('reason') : undefined, gateSkipped: shipGateSkip || undefined } });
      saveWork(w);
      out(`Milestone ${m} shipped for review: ${url}`);
      if (noCommit.length) out(`  Note: ${noCommit.length} DONE item(s) have no Forge commit (done before the git flow, or nothing to commit): ${noCommit.slice(0, 8).join(', ')}`);
      if (requiredChecks === false) out(`⚠ '${gc.base}' has NO required status checks: merging is only gated by you waiting for CI. Merge with a merge commit once CI is green:\n  gh pr merge ${url} --merge`);
      else if (requiredChecks === null) out(`⚠ Could not read '${gc.base}' branch protection (needs admin). Wait for CI, then: gh pr merge ${url} --merge`);
      else if (!autoMerge) out(`Merge with a merge commit once CI is green: gh pr merge ${url} --merge   (or re-run with --auto-merge)`);
      const checks = gh(['pr', 'checks', url]);
      if (checks.out) out(`CI:\n${checks.out.split('\n').slice(0, 15).map(l => '  ' + l).join('\n')}`);
      return;
    } else if (sub === 'remove') {
      // v0.16.2: a re-cut empties old milestones; only an empty, never-gated one can go
      const m = argv[2];
      if (!w.milestones[m]) die(`Unknown milestone '${m || ''}'. See: forge milestone list`);
      if (!opt('reason')) die('Removing a milestone must be explicit: --reason "..."');
      const held = w.order.filter(id => w.items[id].milestone === m);
      if (held.length) die(`Refused: '${m}' still holds ${held.length} item(s) (${held.slice(0, 8).join(', ')}${held.length > 8 ? ', …' : ''}), including closed ones — closed work keeps its milestone as history.`);
      if (w.gates[m]) die(`Refused: '${m}' has a gate record (security review or approval) — it is history, not plan.`);
      delete w.milestones[m];
      w.milestoneOrder = w.milestoneOrder.filter(x => x !== m);
      saveWork(w);
      appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)',
        `\n### ${ts()} — Milestone '${m}' removed\n- Authority: human\n- Decision: empty milestone removed from the plan\n- Why: ${opt('reason')}\n`);
      out(`Milestone ${m} removed.`);
    } else if (sub === 'move') {
      // v0.16.2: reorder for business reasons — refused when it would break the work graph
      const m = argv[2];
      if (!w.milestones[m]) die(`Unknown milestone '${m || ''}'. See: forge milestone list`);
      const target = opt('before') || opt('after');
      if (!target || (opt('before') && opt('after'))) die(`Usage: forge milestone move <id> --before <M> | --after <M> [--pull-deps] --reason "..."`);
      if (!w.milestones[target] || target === m) die(`Unknown or identical target milestone '${target}'.`);
      if (!opt('reason')) die('A reorder is a product decision — record why: --reason "..."');
      if ((w.gates[m] || {}).approved) die(`Refused: '${m}' is approved — shipped milestones are history, not plan.`);
      if (milestoneStarted(w, m)) die(`Refused: '${m}' already has work in progress or done. Finish or split it before reordering.`);
      if ((releaseOf(w, m) || null) !== (releaseOf(w, target) || null))
        die(`Refused: '${m}' (${releaseOf(w, m) || 'no release'}) and '${target}' (${releaseOf(w, target) || 'no release'}) are in different releases. Milestones move inside their release; change release with: forge milestone update ${m} --release <R>`);
      const next = order.filter(x => x !== m);
      const at = opt('before') ? next.indexOf(target) : next.indexOf(target) + 1;
      next.splice(at, 0, m);
      const lastLocked = next.reduce((acc, x, i) => (x !== m && (milestoneStarted(w, x) || (w.gates[x] || {}).approved)) ? i : acc, -1);
      if (next.indexOf(m) <= lastLocked)
        die(`Refused: '${m}' would move ahead of '${next[lastLocked]}', which has already started or been approved.\n` +
            `Gates run in order — this would block work already in flight. Move it after '${next[lastLocked]}' instead.`);
      let bad = milestoneOrderViolations(w, next);
      const pulled = [];
      if (bad.length && flag('pull-deps')) {
        // pull every blocking dependency (transitively) into the moved milestone
        const newPos = new Map(next.map((x, i) => [x, i]));
        const queue = bad.filter(v => v.itemM === m).map(v => v.dep);
        while (queue.length) {
          const d = queue.shift();
          const dep = w.items[d];
          if (!dep || dep.milestone === m || ['DONE', 'CANCELLED'].includes(dep.status)) continue;
          if (newPos.get(dep.milestone) <= newPos.get(m)) continue;
          if (dep.status === 'IN_PROGRESS') die(`Refused: dependency '${d}' is IN_PROGRESS in '${dep.milestone}' — it cannot be pulled mid-flight.`);
          pulled.push({ id: d, from: dep.milestone });
          dep.milestone = m;
          (dep.history = dep.history || []).push({ ts: ts(), change: `milestone: '${pulled[pulled.length - 1].from}' → '${m}' (pulled forward with ${m})`, reason: opt('reason') });
          dep.updated = ts();
          queue.push(...(dep.deps || []));
        }
        bad = milestoneOrderViolations(w, next);
        if (bad.length) for (const p of pulled) { w.items[p.id].milestone = p.from; w.items[p.id].history.pop(); } // roll back (nothing is saved on refusal anyway)
      }
      if (bad.length)
        die(`Refused: moving '${m}' ${opt('before') ? 'before' : 'after'} '${target}' breaks ${bad.length} dependenc${bad.length === 1 ? 'y' : 'ies'}:\n` +
            bad.slice(0, 20).map(v => `  - ${v.item} (${v.itemM}) depends on ${v.dep} (${v.depM})`).join('\n') +
            (bad.length > 20 ? `\n  … and ${bad.length - 20} more` : '') +
            (bad.some(v => v.itemM === m) && !flag('pull-deps')
              ? `\nRe-run with --pull-deps to move the blocking items into '${m}' with it (recorded in each item's history),\nor re-point the dependencies first: forge task update <id> --deps ... --reason "..."`
              : `\nThese items depend on '${m}' — move them along, or re-point their dependencies first.`));
      w.milestoneOrder = next;
      (w.milestones[m].history = w.milestones[m].history || []).push({ ts: ts(), change: `moved ${opt('before') ? 'before' : 'after'} ${target} (position ${next.indexOf(m) + 1})`, reason: opt('reason') });
      saveWork(w);
      appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)',
        `\n### ${ts()} — Milestone '${milestoneLabel(w, m)}' reordered\n- Authority: human\n- Decision: moved ${opt('before') ? 'before' : 'after'} '${target}'${pulled.length ? `; pulled forward: ${pulled.map(p => `${p.id} (from ${p.from})`).join(', ')}` : ''}\n- Why: ${opt('reason')}\n`);
      out(`Milestone ${m} moved to position ${next.indexOf(m) + 1}.` + (pulled.length ? `\nPulled into ${m}: ${pulled.map(p => `${p.id} (from ${p.from})`).join(', ')}` : ''));
    } else if (sub === 'verify') {
      // v0.22.1: the gate run — every lane (verify.* and gate.*) over the finished milestone, recorded on the gate.
      // approve refuses without a passing one when gate lanes are configured; the run is a session boundary
      // for the tree: nothing else should be editing while it runs (the verify lock serialises verifies only).
      const m = argv[2];
      if (!m || !milestoneSeq(w).includes(m)) die(`Unknown milestone '${m || ''}'. See: forge milestone list`);
      const cfgV = loadConfig() || {};
      const lanes = Object.assign({}, cfgV.verify || {}, gateCmds(cfgV));
      if (!Object.keys(lanes).length) die('No verify or gate commands configured.');
      const open = w.order.filter(id => w.items[id].milestone === m && w.items[id].status === 'IN_PROGRESS');
      if (open.length && !flag('force')) die(`Refused: ${open.join(', ')} still IN_PROGRESS in '${m}' — a gate run tests a finished slice. Settle them first (or --force).`);
      // v0.31: --background — start the run detached and return; forge status shows it, ship waits for it
      if (flag('background')) {
        const running = gateRunning(m);
        if (running) { out(`The full run of '${m}' is already running (pid ${running.pid}, log ${running.log}).`); return; }
        const st = startGateRun(m, 'requested');
        out(`The full run of '${m}' started in the background (pid ${st.pid}) — log: ${st.log}. forge status shows it while it runs.`);
        return;
      }
      releaseWorkLock();
      acquireVerifyLock(`milestone:${m}`, flag('no-wait'));
      const results = [];
      // v0.30: a lane that passed on exactly this code (the last task's full verify, usually) is not run again
      const ctreeBefore = contentTree();
      const prior = priorPasses(w, ctreeBefore, cfgV);
      // v0.31: after a red full run, the next one re-runs only what failed (Playwright: the failed spec files);
      // its pass counts as the full run. --all-lanes, --fresh or options.gateRetry false run everything.
      const lvG = ((w.gates || {})[m] || {}).verify;
      const grOn = ((cfgV.options || {}).gateRetry) !== false && ((cfgV.options || {}).gateRetry) !== 'false';
      const badG = lvG && !lvG.passed && grOn && !flag('all-lanes') && !flag('fresh') ? (lvG.results || []).filter(r => r.exit !== 0) : [];
      const laneOf = r => String(r.kind).replace(/^(project|gate|baseline):/, '');
      const retryFast = [...new Set(badG.filter(r => /^(project|baseline):/.test(r.kind)).map(laneOf).filter(k => (cfgV.verify || {})[k]))];
      const retryGate = [...new Set(badG.filter(r => /^(gate|baseline):/.test(r.kind)).map(laneOf).filter(k => gateCmds(cfgV)[k]))];
      const isRetry = retryFast.length + retryGate.length > 0;
      if (isRetry) {
        const fr = runMany(retryFast.map(k => cfgV.verify[k]), cfgV, null);
        retryFast.forEach((k, i) => results.push(Object.assign({ kind: `project:${k}` }, fr[i], { retry: true, note: 'only what failed in the last full run' })));
        for (const k of retryGate) {
          const was = badG.find(r => r.kind === `gate:${k}`);
          const narrow = was && !was.timedOut ? gateRetryCmd(cfgV, k, was.failedSpecs) : null;
          const r = run(narrow || gateCmds(cfgV)[k], { specs: lanePlaywright(cfgV, gateCmds(cfgV)[k], true), timeout: gateTimeoutMs(cfgV), timeoutKey: 'options.gateTimeoutSec' });
          slowGateNote(cfgV, k, r);
          r.retry = true; r.note = (r.note ? r.note + ' · ' : '') + (narrow ? `only what failed in the last full run: ${narrow}` : 'the whole lane again (no failed spec list)');
          results.push(Object.assign({ kind: `gate:${k}` }, r));
        }
      } else {
        const fr = runMany(Object.values(cfgV.verify || {}), cfgV, prior);
        Object.keys(cfgV.verify || {}).forEach((k, i) => results.push(Object.assign({ kind: `project:${k}` }, fr[i])));
        for (const [k, cmd] of Object.entries(gateCmds(cfgV))) { const r = runOrReuse(prior, cmd, { specs: lanePlaywright(cfgV, cmd, true), timeout: gateTimeoutMs(cfgV), timeoutKey: 'options.gateTimeoutSec' }); slowGateNote(cfgV, k, r); results.push(Object.assign({ kind: `gate:${k}` }, r)); }
        if (fs.existsSync(BASELINE_FILE)) for (const r of baselineCompare(cfgV, true, results.slice())) results.push(r);
      }
      const tree = treeState();
      const ctree = contentTree();
      releaseVerifyLock();
      acquireWorkLock();
      const wNow = readJson(WORK_FILE, w); ensureMilestones(wNow);
      const passed = results.every(r => r.exit === 0);
      wNow.gates[m] = Object.assign({}, wNow.gates[m], { verify: { ts: ts(), passed, tree, ctree: ctree || undefined, ctreeBefore: ctreeBefore || undefined, retry: isRetry || undefined, background: process.env.FORGE_GATE_BG === '1' || undefined, head: gitHead(), results, durationMs: results.reduce((a, r) => a + (r.ms || 0), 0) } });
      saveWork(wNow);
      if (process.env.FORGE_GATE_BG === '1') try { const gf = path.join(STATE, `gate-${m}.json`); const g = JSON.parse(fs.readFileSync(gf, 'utf8')); g.ended = ts(); g.passed = passed; fs.writeFileSync(gf, JSON.stringify(g) + '\n'); } catch (_) { }
      const failed = results.filter(r => r.exit !== 0);
      out(`GATE VERIFY ${m} — ${passed ? 'PASS' : 'FAIL'} ${results.length - failed.length}/${results.length} · ${Math.round(results.reduce((a, r) => a + (r.ms || 0), 0) / 1000)}s` +
          (results.some(r => r.reused) ? ` · ${results.filter(r => r.reused).length} not run again (the same code passed them earlier; --fresh runs them)` : ''));
      for (const r of results) {
        if (r.exit === 0) { out(`  ✓ ${r.kind}${r.note ? ` (${r.note})` : ''}`); continue; }
        out(`  ✗ ${r.kind} — exit ${r.exit}${r.note ? ` (${r.note})` : ''}\n${String(r.tail || '').split('\n').slice(-20).map(l => '    ' + l).join('\n')}`);
      }
      if (!passed) { out(`\nA red lane is a regression somewhere in '${m}': each task commit is on the branch, so bisect them (git bisect, or re-run the lane at each item commit — forge task show <id> has the sha), fix it as a task (--origin discovery), then run this again${grOn ? ' — it re-runs only what failed (--all-lanes: everything)' : ''}.`); process.exit(1); }
      out(gateAt(cfgV) === 'ship'
        ? `\nRecorded on the gate${isRetry ? ' (the re-run of what failed counts as the full run)' : ''}. ship needs it on the code as it is then — a change after this (a review fix) needs another run.`
        : `\nRecorded on the gate. Next: the security pass if not done, the demo, then forge milestone approve ${m}.`);

    } else if (sub === 'security') {
      // v0.8: record the milestone security review (fresh-context reviewer over the slice's diff)
      const m = argv[2];
      if (!m || !milestoneSeq(w).includes(m)) die(`Unknown milestone '${m || ''}'. See: forge milestone list`);
      // v0.21 (C11): a ready-to-dispatch prompt for the security pass; writes nothing
      if (flag('brief')) {
        const base = milestoneBase(w, m), head = gitHead();
        const ids = w.order.filter(id => w.items[id].milestone === m);
        const pack = path.relative(PROJECT, path.join(PACKS_DIR, 'security.md')).split(path.sep).join('/');
        out([`# Security brief — milestone ${m}${milestoneName(w, m) ? ` (${milestoneName(w, m)})` : ''}`, '',
          `Review the milestone's cumulative change for security defects, with fresh eyes. You did not write it.`, '',
          `## The change`, base && head ? `\`git diff ${base.slice(0, 12)}..${head.slice(0, 12)}\`  (and \`git log --oneline ${base.slice(0, 12)}..${head.slice(0, 12)}\` for the task-by-task story)` : `The milestone's diff against its base branch (no recorded commit range yet).`,
          `Tasks in this milestone: ${ids.join(', ') || '—'}`, '',
          `## Review against`, `\`${pack}\` — every section: secrets, authorization, input, honesty. Check RLS policies and storage rules against the domain spec, not against their presence.`, '',
          `## Output — exactly this shape`,
          `For each finding: severity (critical/high/medium/low) · file:line · what is wrong · the exploit or failure in one sentence · the fix.`,
          `Then a verdict: every finding is either a NEW WORK ITEM (title + acceptance criterion) or an ACCEPTED RISK (why it is acceptable now). Nothing is left unassigned.`,
          `Report what you checked AND what you did not.`, '',
          `_Orchestrator: dispatch to forge-reviewer (opus — it inherits your model), then record: forge milestone security ${m} --agent forge-reviewer --note "<coverage + findings>"; findings become work items before approval._`].join('\n'));
        return;
      }
      if (!opt('note')) die('Usage: forge milestone security <M> --agent <worker|self> --note "<who reviewed, what was covered, findings summary>"');
      // v0.16: the contract has always said the security pass is DISPATCHED to a
      // fresh-context reviewer. Field measurement: it was absorbed in-session
      // 22 times for 21 items — ~694k orchestrator tokens, and at item granularity
      // rather than per milestone. A sentence in the contract did not hold, so the
      // record now has to name who did it.
      const secAgent = opt('agent');
      if (!secAgent)
        die(`Refused: record WHO ran the security pass — it is dispatched to a fresh-context reviewer, not absorbed.\n` +
            `  forge milestone security ${m} --agent forge-reviewer --note "<coverage + findings>"\n` +
            `If you deliberately ran it in this session instead, say so and it is recorded as absorbed:\n` +
            `  forge milestone security ${m} --agent self --note "..."`);
      w.gates[m] = Object.assign({}, w.gates[m], { security: { ts: ts(), agent: secAgent, note: opt('note') } });
      saveWork(w);
      out(`Security review recorded for milestone '${m}' (${secAgent === 'self' ? 'ABSORBED in-session — this is the expensive path; a fresh reviewer is cheaper and less biased' : `dispatched → ${secAgent}`}).`);
      out(`Findings become work items BEFORE the gate is approved.`);
    } else if (sub === 'approve') {
      const m = argv[2];
      if (!m || !milestoneSeq(w).includes(m)) die(`Unknown milestone '${m || ''}'. See: forge milestone list`);
      if (!milestoneComplete(w, m))
        die(`Refused: milestone '${m}' still has unfinished items — approval is for a testable, finished slice.`);
      // v0.27: a hardening milestone closes only once every finding has been decided
      { const hr = ((w.milestones[m] || {}).hardening || {}).release;
        const open = hr ? auditFindings(w, hr).filter(g => !g.decision) : [];
        if (open.length) die(`Refused: ${open.length} audit finding(s) of release ${hr} are not triaged yet. See: forge audit list ${hr} — accept, defer or dismiss each.`); }
      // v0.8: security is part of the gate, not an afterthought
      const secMode = ((loadConfig() || {}).options || {}).security;
      const hasSec = ((w.gates[m] || {}).security || {}).ts;
      let secSkip = null;
      if (secMode !== 'off' && !hasSec) {
        if (flag('skip-security')) {
          if (!opt('reason')) die('--skip-security requires --reason "..." (recorded in the decisions log).');
          secSkip = opt('reason');
        } else {
          die(`Refused: milestone '${m}' has no recorded security review.\n` +
              `Run the pass first (fresh-context forge-reviewer + security domain pack over the milestone's diff), then:\n` +
              `  forge milestone security ${m} --note "<findings summary>"\n` +
              `Or skip deliberately: forge milestone approve ${m} --skip-security --reason "..." — or disable for this project: forge config set options.security off`);
        }
      }
      // v0.22.1: with gate lanes configured, the gate run must have passed on the tree as it is now
      let gateSkip = null;
      {
        const cfgA = loadConfig() || {};
        if (Object.keys(gateCmds(cfgA)).length && gateAt(cfgA) !== 'ship') { // v0.31: with gateAt ship, ship holds it
          const gv = (w.gates[m] || {}).verify;
          const current = gv && gv.passed && (gv.ctree ? gv.ctree === contentTree() : (gv.tree && treeState() && gv.tree === treeState()));
          if (!current) {
            if (flag('skip-gate')) { if (!opt('reason')) die('--skip-gate requires --reason "..." (recorded in the decisions log).'); gateSkip = opt('reason'); }
            else die(`Refused: milestone '${m}' has no passing gate verification for the current tree (gate lanes: ${Object.keys(gateCmds(cfgA)).join(', ')}).\n` +
                     `  forge milestone verify ${m}\n` +
                     `Or skip deliberately: forge milestone approve ${m} --skip-gate --reason "..."`);
          }
        }
      }
      // v0.16.2: the milestone's commit range — from the previous approved gate's head
      // (contiguous ranges), else from the earliest recorded item start, to HEAD now.
      let mBase = null;
      { const seqA = milestoneSeq(w); for (const p of seqA.slice(0, seqA.indexOf(m)).reverse()) { const pc = (w.gates[p] || {}).commits; if (pc && pc.head) { mBase = pc.head; break; } } }
      if (!mBase) {
        const starts = w.order.map(id => w.items[id]).filter(t => t.milestone === m && t.commitBase)
          .map(t => ({ b: t.commitBase, at: Date.parse((t.attempts.find(a => a.outcome === 'started') || {}).ts || 0) }))
          .sort((a, b) => a.at - b.at);
        if (starts.length) mBase = starts[0].b;
      }
      const mCommits = commitRange(mBase, gitHead());
      w.gates[m] = Object.assign({}, w.gates[m], { approved: true, ts: ts(), note: opt('note') || null, securitySkipped: secSkip, gateSkipped: gateSkip || undefined, commits: mCommits || undefined });
      saveWork(w);
      appendMd(DECISIONS_FILE, '# Decisions log (append-only, via forge CLI)',
        `\n### ${ts()} — Milestone '${m}' approved\n- Authority: human\n- Decision: milestone gate approved after human review${secSkip ? ` (SECURITY REVIEW SKIPPED: ${secSkip})` : ''}${gateSkip ? ` (GATE VERIFY SKIPPED: ${gateSkip})` : ''}\n- Why: ${opt('note') || '(no note recorded)'}\n`);
      freezeLabels(w); saveWork(w);
      out(`Milestone ${computeLabels(w).milestone[m]} '${milestoneLabel(w, m)}' approved — later milestones may now start.`);
      { const cfgG = loadConfig() || {}; // v0.31: the full run on the approved code, in the background (none if one is running or already green)
        if (gateAt(cfgG) === 'ship' && Object.keys(gateCmds(cfgG)).length) {
          const bg = maybeStartGate(w, m, cfgG, 'approve');
          out(bg ? `The full run started in the background on the approved code (pid ${bg.pid}, log ${bg.log}); ship needs it green.`
                 : gateRunning(m) ? `The full run is still running (log ${gateLogRel(m)}); ship needs it green.`
                 : gateCurrent(w, m) ? 'The full run already passed on this code.' : `ship needs a green full run: forge milestone verify ${m} --background`);
        } }
      {
        const rel = releaseOf(w, m);
        if (rel && milestoneSeq(w).filter(x => releaseOf(w, x) === rel).every(x => ((w.gates || {})[x] || {}).approved))
          out(hardeningDue(w, loadConfig() || {}).includes(rel)
            ? `\n🛡️ Release ${computeLabels(w).releaseLabel[rel]} (${(w.releases[rel] || {}).name || rel}) has every feature milestone approved. Before it ships: forge release harden ${rel} (audits per track; you triage the findings).`
            : `\n🏁 Release ${computeLabels(w).releaseLabel[rel]} (${(w.releases[rel] || {}).name || rel}) is complete. Once its milestone PRs are merged: forge release tag ${rel}`);
      }
      if (mCommits) out(`Commit range recorded: ${mCommits.base.slice(0, 7)}..${mCommits.head.slice(0, 7)} (${mCommits.count} commit(s)) — git log ${mCommits.base}..${mCommits.head}`);
      out(`📊 forge/dashboard.html now shows this milestone closed — worth a look for the user.`);
      if (perMilestone(loadConfig() || {})) out(`\nNext (per-milestone git flow): forge milestone ship ${m}   — opens ONE PR ${milestoneBranch(loadConfig() || {}, m)} → ${gitCfg(loadConfig() || {}).base || '<baseBranch>'} with every item commit.`);
      // v0.16: the gate is the designed session boundary. Measured: the orchestrator
      // re-read 601M cached tokens across one long session because context only ever
      // grows. Forge's state lives on disk precisely so a cold session can resume.
      out(`\n🔄 START A NEW SESSION NOW. This milestone is closed and its conversation is spent —\n` +
          `   everything needed to continue is in forge/ (the session-start hook reloads it).\n` +
          `   Carrying this context into the next milestone makes every later turn more expensive\n` +
          `   and slower, for no benefit. Tell the user: "close this session and open a new one".`);
    } else if (sub === 'reopen') {
      const m = argv[2];
      if (!opt('reason')) die('Reopening a gate must be explicit: --reason "..."');
      if (!w.gates[m] || !w.gates[m].approved) die(`Milestone '${m}' is not approved; nothing to reopen.`);
      w.gates[m] = { approved: false, ts: ts(), note: `REOPENED: ${opt('reason')}` };
      saveWork(w);
      out(`Milestone '${m}' gate reopened: ${opt('reason')} — items in later milestones are blocked again.`);
    } else die('Usage: forge milestone list | add <id> --name "..." [--demo] [--before|--after <M>] | update <id> [--name] [--demo] | move <id> --before|--after <M> [--pull-deps] --reason "..." | remove <id> --reason "..." | verify <id> [--force] | security <id> --agent <a> --note "..." | approve <id> [--note "..."] [--skip-security --reason "..."] [--skip-gate --reason "..."] | reopen <id> --reason "..."');
  },

  // -- dashboard ----------------------------------------------------------------
  dashboard() {
    if (!loadConfig()) die('No forge project here (run: forge init).');
    regenDashboard();   // v0.15.2: also brings the token snapshot up to date
    out(`Dashboard regenerated: ${path.relative(PROJECT, DASHBOARD_FILE)}`);
    out('Open it in a browser. Forge regenerates it after every state change, and an open tab follows by itself — no reload.');
  },

  // -- hooks ------------------------------------------------------------------
  hook() {
    const which = argv[1];
    const stdin = fs.readFileSync(0, 'utf8');
    let input = {};
    try { input = JSON.parse(stdin || '{}'); } catch (_) { /* tolerate */ }

    if (which === 'session-start') {
      const parts = [];
      const operating = path.join(PLUGIN_ROOT, 'core', 'OPERATING.md');
      if (fs.existsSync(operating)) parts.push(fs.readFileSync(operating, 'utf8'));
      // 2.4: imperative — there is no installed `forge` binary
      parts.push(`\n---\nIMPORTANT — command form: there is NO installed 'forge' binary. Wherever this contract, a skill, or a doc says 'forge X', the actual command is:\n` +
        `    node "${path.join(PLUGIN_ROOT, 'bin', 'forge.js')}" X\n` +
        `run from the project root. This applies to every forge command, every time.\n`);
      if (fs.existsSync(CONFIG_FILE)) {
        const digest = spawnSync(process.execPath, [__filename, 'status'], { cwd: PROJECT, encoding: 'utf8' });
        parts.push('## Current project state\n```\n' + (digest.stdout || '') + '```');
        parts.push('Run `forge preflight` if state above shows it was never run or is stale.');
        // v0.13: deterministic "next step" — the user is guided by the hand, every session.
        try {
          const wNS = JSON.parse(fs.readFileSync(WORK_FILE, 'utf8'));
          const cfgNS = loadConfigStrict();
          const items = wNS.order.map(id => wNS.items[id]);
          const inProg = wNS.order.filter(id => wNS.items[id].status === 'IN_PROGRESS');
          const blocked = wNS.order.filter(id => wNS.items[id].status === 'BLOCKED');
          const ready = wNS.order.filter(id => {
            const t = wNS.items[id];
            return t.status === 'TODO' && (t.deps || []).every(d => !wNS.items[d] || wNS.items[d].status === 'DONE') && (t.criteria || []).length > 0;
          });
          const awaiting = [];
          for (const m of milestoneSeq(wNS)) {
            if (milestoneComplete(wNS, m) && !(((wNS.gates || {})[m]) || {}).approved) awaiting.push(m);
          }
          const allDone = items.length > 0 && items.every(t => ['DONE', 'CANCELLED'].includes(t.status));
          let ns;
          if (cfgNS.phase === 'spec') {
            ns = 'This project is in the SPEC PHASE. Tell the user in plain words: "We\'re still designing — I\'ll pick the interview up where we left off." Resume the forge-method interview at the first ungated layer. If they have feature lists, notes, or sketches they haven\'t shared yet, ask for them NOW.';
          } else if (inProg.length) {
            ns = `Open work is IN_PROGRESS (${inProg.join(', ')}). Tell the user: "Picking up where we left off." Settle each in-flight item first (verify+done / fail with diagnosis / block with reason), then continue the build loop.`;
          } else if (awaiting.length) {
            ns = `Milestone '${awaiting[0]}' is COMPLETE and waiting for the USER's review. Tell them plainly: "Your turn — try the running slice" (say exactly how to run/see it), collect their verdict, ask what they'd like to change before the next milestone, then record: forge milestone approve ${awaiting[0]} --note "...".`;
          } else if (ready.length) {
            ns = `${ready.length} item(s) are READY. Tell the user: "Ready to keep building — say 'continue' and I'll take the next item (${ready[0]})." If they'd rather change direction first, take their feedback into decisions and the work graph before dispatching.`;
          } else if (blocked.length) {
            ns = `Everything runnable is BLOCKED (${blocked.join(', ')}). Surface each block reason to the user and resolve together — most blocks need a product answer only they can give.`;
          } else if (allDone) {
            ns = 'All planned work is DONE. Tell the user, then offer the two ways forward: (a) a bounded change, or (b) a new destination/feature set — the forge-brownfield entry fork. This is also the moment to share any new feature list or mockups.';
          } else {
            ns = 'The work graph is empty or nothing is startable. Review the spec/plan with the user and create or unblock work items (forge task add / update).';
          }
          // v0.20: autopilot changes how the loop ends a task
          try { if (autopilotCfg(cfgNS).on) ns += `\n\nAUTOPILOT IS ON: after each task, take the next one of the current milestone without asking and without a progress summary. Stop only for the user — milestone ready to test, a product question (forge task block <id> --question "…" --option a="…" --option b="…" --recommend a, then ask it), an escalation, nothing startable. The Stop hook enforces this and tells you when to stop. The user may be following from their phone: keep the message that ends a stop short, with what you need from them in the first line.`; } catch (_) { }
          // v0.19: a plan behind the installed Forge's standards is mentioned once — never acted on unasked
          try { const openU = upgradeStatus().filter(x => !x.done);
            if (openU.length) ns += `\n\nPlan standards: ${openU.length} open for Forge v${VERSION} (${openU.map(x => x.id).join(', ')}). Mention it to the user in one line after the next step ("forge upgrade shows what a newer Forge would reshape"); automatic steps are safe to apply between items, judgement steps only with their go.`; } catch (_) { }
          // v0.22.1: the latest CI run on the active milestone's branch — a red one is a regression to handle first
          try {
            const brNS = currentBranch();
            const mNS = activeMilestone(wNS) || awaiting[0] || null;
            const onMilestoneBranch = brNS && milestoneSeq(wNS).some(m => milestoneBranch(cfgNS, m) === brNS);
            const ciBranch = perMilestone(cfgNS) ? (onMilestoneBranch ? brNS : (mNS ? milestoneBranch(cfgNS, mNS) : null)) : null;
            if (ciBranch) {
              const ci = ciStatus(ciBranch);
              if (ci && ci.status === 'completed' && ci.conclusion && ci.conclusion !== 'success')
                ns += `\n\nCI IS RED on ${ciBranch} (${ci.conclusion}${ci.sha ? `, commit ${ci.sha.slice(0, 7)}` : ''}${ci.url ? `, ${ci.url}` : ''}). That commit is one task's; before new work, record a discovery, open a fix task (--origin discovery --parent <that task>) and fix it — milestone ship refuses while the latest run is red.`;
              else if (ci && ciLine(ci)) ns += `\n\n${ciLine(ci)}`;
            }
          } catch (_) { }
          parts.push('## YOUR NEXT STEP (tell the user this in plain language, first thing)\n' + ns +
            '\n\n📊 Remind the user when useful: `forge/dashboard.html` (open in a browser) is the visual picture of the whole project — progress, milestones, components, telemetry. It updates itself.');
        } catch (_) { /* guidance is best-effort; never break session start */ }
      } else {
        parts.push('## Current project state\nForge is installed but this project has no forge/config.json yet.\n\n' +
          '## GUIDE THE USER IN (they may be non-technical — hold their hand)\n' +
          'Greet them, explain in one sentence what happens next, and ask which door fits:\n' +
          '- **A new product from scratch** → forge-method skill: a layered interview (vision → domain → experience → API → logic → foundation). Tell them: "I\'ll ask you questions in plain language, one topic at a time — no tech knowledge needed."\n' +
          '- **An existing codebase, one bounded change** → forge-brownfield skill, mode A.\n' +
          '- **An existing codebase with a destination** (a feature list / roadmap / redesign) → forge-brownfield skill, mode B.\n' +
          'THE FEATURE DUMP MOMENT IS NOW: explicitly invite them — "If you have feature lists, notes, sketches, or documents describing what you want, paste or attach them now; they shape everything I ask next." Never make them guess when to share.\n' +
          'Then run `forge init` and begin. Mention once: forge/dashboard.html will be their visual progress page.');
      }
      // v0.5: one orchestrator per project — surface the lock at session start
      {
        const sid = input.session_id || null;
        const l = loadLock();
        if (l && lockFresh(l) && l.sessionId !== sid) {
          parts.push(`\n## ⚠ ANOTHER ORCHESTRATOR IS ACTIVE\n` +
            `Session ${String(l.sessionId).slice(0, 8)}… last wrote ${lockAge(l)} in this project. ` +
            `Do NOT orchestrate, dispatch workers, or edit files — your writes will be blocked by the edit-war guard. ` +
            `Tell the user immediately: either close the other session, or (if it is dead) run \`forge session takeover --force\`. ` +
            `Until then, operate read-only.`);
        } else if (sid && (!l || !lockFresh(l) || l.sessionId === sid)) {
          saveLock({ sessionId: sid, startedAt: (l && l.sessionId === sid && l.startedAt) || ts(), lastBeat: ts(), released: false });
          if (l && !l.released && !lockFresh(l) && l.sessionId !== sid)
            parts.push(`\nNote: took over a stale orchestrator lock (session ${String(l.sessionId).slice(0, 8)}…, last active ${lockAge(l)}). ` +
              `If that session left items IN_PROGRESS, audit them before dispatching new work.`);
        }
      }
      out(parts.join('\n'));
      process.exit(0);

    } else if (which === 'pretooluse') {
      // v0.25: a main-thread tool call means the session moved on — whatever it was waiting on was answered
      if (!input.agent_id) { try { clearAttention(input.session_id); } catch (_) { } }
      const tool = input.tool_name || '';
      // v0.23: hands-off guard — the orchestrator decides, workers do. A tool call from the MAIN thread (no agent_id;
      // Claude Code puts agent_id on every subagent's hook input) may not edit project source or run Playwright.
      // It arms only after Forge has seen an agent_id in this project: an older Claude Code that never sends one
      // would otherwise look like the orchestrator everywhere. Field evidence (cisc, 12 Oct): the orchestrator ran
      // 28 min of Playwright itself and made a source fix by sed, outside any dispatch. options.handsOff refuse|warn|off.
      try {
        const seenFile = path.join(STATE, 'agent-id.seen');
        if (input.agent_id) { if (fs.existsSync(STATE) && !fs.existsSync(seenFile)) fs.writeFileSync(seenFile, ts() + '\n'); }
        else if (fs.existsSync(seenFile)) {
          let cfgH = null; try { cfgH = loadConfigStrict(); } catch (_) { }
          const mode = handsOffMode(cfgH);
          const why = cfgH && mode !== 'off' ? handsOffViolation(cfgH, tool, input.tool_input || {}) : null;
          if (why) {
            traceEvent({ outcome: mode === 'refuse' ? 'block' : 'warn', hook: 'pretooluse', reason: 'hands-off', tool, what: why.slice(0, 200) });
            if (mode === 'refuse') {
              out(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
                permissionDecisionReason: `Forge hands-off guard: the orchestrator does not ${why}. Workers do the work — brief and dispatch forge-implementer (forge task dispatch <id> …); Forge's task verify runs the suites. A worker's own tool calls are not affected. (Owner's switch: forge config set options.handsOff warn)` } }));
              process.exit(0);
            }
          }
        }
      } catch (_) { /* hooks never crash */ }
      // v0.22: fixed model routing is enforced at the Agent call, not only in the record. A forge
      // worker launched on a model other than its role's entry in options.models is denied with the
      // model it should run on. Never crashes; without a config or in auto mode it stays silent.
      if (tool === 'Agent' || tool === 'Task') {
        try {
          const cfgA = loadConfigStrict();
          const ti = input.tool_input || {};
          const role = roleOf(ti.subagent_type || '', String(ti.prompt || '').split('\n')[0]);
          if (modelRouting(cfgA) === 'fixed' && role) {
            const want = modelFor(cfgA, role);
            const given = ti.model ? String(ti.model) : null;
            if (want && given !== want) {
              traceEvent({ outcome: 'block', hook: 'pretooluse', reason: 'model-routing', agent: ti.subagent_type, role, given, want });
              out(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
                permissionDecisionReason: `Forge model routing is fixed: ${ti.subagent_type} (${role}) runs on ${want} — ${given ? `not '${given}'` : 'the call named no model'}. Launch it again with model: "${want}", and record it: forge ${role === 'implementer' || role === 'tester' ? 'task dispatch <id>' : 'dispatch --purpose <p>'} --agent ${String(ti.subagent_type || '').replace(/^forge:/, '')} --model ${want}. To change the map: forge config set options.models.${role} <model-id>` } }));
              process.exit(0);
            }
          }
        } catch (_) { /* no project / bad config: nothing to enforce */ }
        process.exit(0);
      }
      if (!['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) process.exit(0);
      const fp = (input.tool_input || {}).file_path || (input.tool_input || {}).notebook_path || '';
      if (!fp) process.exit(0);
      const abs = path.resolve(PROJECT, fp);
      const protectedPaths = [STATE + path.sep, CONFIG_FILE];
      const isProtected = protectedPaths.some(p => p.endsWith(path.sep) ? abs.startsWith(p) : abs === p);
      if (isProtected) {
        traceEvent({ outcome: 'block', hook: 'pretooluse', reason: 'state-guard', path: fp, input: DEBUG ? JSON.stringify(input).slice(0, 2000) : undefined });
        process.stderr.write(
          `Forge state files are managed exclusively by the forge CLI — direct edits are blocked.\n` +
          `Use: forge task ... | forge config set ... | forge decision add ... | forge discovery add ...\n`);
        process.exit(2);
      }
      // v0.5 edit-war guard: refuse writes while a DIFFERENT orchestrator session is actively writing
      {
        const sid = input.session_id || null;
        // v0.16.3: only writes INSIDE the project are orchestration. Claude's own files
        // (e.g. ~/.claude/projects/<p>/memory/) were being blocked by a stale lock.
        const insideProject = abs === PROJECT || abs.startsWith(PROJECT + path.sep);
        if (sid && insideProject) {
          const l = loadLock();
          if (l && l.sessionId !== sid && lockFresh(l)) {
            traceEvent({ outcome: 'block', hook: 'pretooluse', reason: 'edit-war', path: fp, holder: String(l.sessionId).slice(0, 8), input: DEBUG ? JSON.stringify(input).slice(0, 2000) : undefined });
            process.stderr.write(
              `EDIT-WAR GUARD: another orchestrator session (${String(l.sessionId).slice(0, 8)}…, last active ${lockAge(l)}) ` +
              `is writing to this project. Two orchestrators editing one tree caused data loss before; this write is blocked.\n` +
              `Tell the user: close one of the two sessions — or, if the other one is dead, run: forge session takeover --force\n`);
            process.exit(2);
          }
          saveLock({ sessionId: sid, startedAt: (l && l.sessionId === sid && l.startedAt) || ts(), lastBeat: ts(), released: false });
        }
      }
      // v0.6 scope guard: config-protected paths and the forbidden scope of
      // IN_PROGRESS items are refusals, not advice. Never crash the hook.
      try {
        const rel = path.relative(PROJECT, path.resolve(PROJECT, fp)).replace(/\\/g, '/');
        const matches = (pattern) => {
          const pat = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '');
          if (!pat) return false;
          if (pat.endsWith('/')) return rel === pat.slice(0, -1) || rel.startsWith(pat);
          if (pat.includes('*')) {
            const re = new RegExp('^' + pat.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^]*') + '$');
            return re.test(rel);
          }
          return rel === pat || rel.startsWith(pat + '/');
        };
        let cfg = null; try { cfg = loadConfigStrict(); } catch (_) { }
        const prot = String(((cfg || {}).options || {}).protect || '').split(',').map(s => s.trim()).filter(Boolean);
        const hitProt = prot.find(p => matches(p));
        if (hitProt) {
          traceEvent({ outcome: 'block', hook: 'pretooluse', reason: 'protect', path: fp, pattern: hitProt });
          process.stderr.write(
            `PROTECTED PATH: '${rel}' is frozen by config (options.protect: '${hitProt}') — the edit is blocked.\n` +
            `If this change is genuinely intended, the human updates the protection first:\n` +
            `forge config set options.protect "<new comma-separated list>"\n`);
          process.exit(2);
        }
        let w = null; try { w = JSON.parse(fs.readFileSync(WORK_FILE, 'utf8')); } catch (_) { }
        for (const id of (w && w.order) || []) {
          const it = w.items[id];
          if (!it || it.status !== 'IN_PROGRESS') continue;
          const hit = ((it.scope || {}).forbidden || []).find(p => matches(p));
          if (hit) {
            traceEvent({ outcome: 'block', hook: 'pretooluse', reason: 'scope', path: fp, item: id, pattern: hit });
            process.stderr.write(
              `SCOPE GUARD: '${rel}' is in the FORBIDDEN scope of in-progress item ${id} ('${hit}') — the edit is blocked.\n` +
              `Per the brief: if correctness requires touching excluded areas, STOP and report — never expand scope silently.\n` +
              `If the scope itself is wrong, revise it deliberately first: forge task update ${id} --forbidden "..." --reason "..."\n`);
            process.exit(2);
          }
        }
        // v0.12: scope.allowed enforced as a WHITELIST (union across in-progress items).
        // Only active when every in-progress item declares a scope (pre-v0.12 state stays
        // blacklist-only). Exempt: forge/, the spec dir, docs/, and *.md (briefs, CLAUDE.md,
        // PLAN.md — orchestrator housekeeping); options.scopeExempt overrides the dir list.
        {
          const inProg2 = [];
          for (const id of (w && w.order) || []) {
            const it = w.items[id];
            if (it && it.status === 'IN_PROGRESS') inProg2.push({ id, it });
          }
          if (inProg2.length && inProg2.every(x => ((x.it.scope || {}).allowed || []).length)) {
            const exempt = String((((cfg || {}).options || {}).scopeExempt) || 'forge/,spec/,docs/')
              .split(',').map(s => s.trim()).filter(Boolean);
            if (cfg && cfg.specDir) exempt.push(String(cfg.specDir).replace(/\/?$/, '/'));
            const isExempt = /\.md$/i.test(rel) || exempt.some(p => matches(p));
            if (!isExempt) {
              const union = [];
              for (const x of inProg2) union.push(...x.it.scope.allowed);
              if (!union.some(p => matches(p))) {
                traceEvent({ outcome: 'block', hook: 'pretooluse', reason: 'scope-allowed', path: fp, items: inProg2.map(x => x.id) });
                process.stderr.write(
                  `SCOPE GUARD: '${rel}' is OUTSIDE the allowed scope of every in-progress item (${inProg2.map(x => x.id).join(', ')}) — the edit is blocked.\n` +
                  `Work stays inside its declared territory. If this path genuinely belongs to the work, widen the scope\n` +
                  `deliberately first: forge task update <id> --allowed "..." — never work around the guard.\n`);
                process.exit(2);
              }
            }
          }
        }
      } catch (_) { /* hooks never crash */ }
      process.exit(0);

    } else if (which === 'notification') {
      // v0.25: Claude Code is waiting on the owner (a permission prompt, an idle prompt, a question). Recorded so the
      // dashboard and the cockpit can say which session needs what. Never blocks, never fails.
      try {
        if (fs.existsSync(STATE)) setAttention(input.session_id, { ts: ts(), type: input.notification_type || null,
          title: input.title || null, message: String(input.message || '').slice(0, 500), agent: input.agent_id || null });
      } catch (_) { }
      traceEvent({ outcome: 'ok', hook: 'notification', type: input.notification_type || null });
      process.exit(0);

    } else if (which === 'user-prompt-submit') {
      // v0.25: the owner answered (or started something new) — the session no longer waits on them
      try { clearAttention(input.session_id); } catch (_) { }
      TRACED = true; // one line per prompt would flood the committed trace; the prompt itself is not Forge's to record
      process.exit(0);

    } else if (which === 'session-end') {
      try { clearAttention(input.session_id); } catch (_) { } // v0.25
      // v0.16.3: a session that ends (/clear, exit, logout) releases the lock it holds.
      // Field evidence: /clear starts a NEW session id; the old id's lock stayed fresh for
      // the full TTL and the edit-war guard blocked the very session that replaced it.
      const sid = input.session_id || null;
      const l = loadLock();
      if (sid && l && l.sessionId === sid && !l.released) {
        saveLock(Object.assign({}, l, { released: true, lastBeat: ts(), endedBy: input.reason || 'session-end' }));
        traceEvent({ outcome: 'ok', hook: 'session-end', released: String(sid).slice(0, 8), reason: input.reason || null });
      }
      process.exit(0);

    } else if (which === 'pre-compact') {
      // v0.20: what the compaction summary must keep — the plan itself lives on disk
      let note = 'Forge: the plan, its order and every task\'s state live in forge/state — after this compaction, re-read them with `forge status` and `forge task next` instead of trusting the summary. Keep in the summary: the active milestone, any IN_PROGRESS task id with its last verification result and what remains, open questions to the user, decisions taken in this conversation that are not yet recorded with `forge decision add`.';
      try {
        const cfgC = loadConfigStrict();
        const wC = JSON.parse(fs.readFileSync(WORK_FILE, 'utf8')); ensureMilestones(wC);
        const ipC = wC.order.filter(id => wC.items[id].status === 'IN_PROGRESS');
        note += ` Now: milestone ${activeMilestone(wC) || '—'}${ipC.length ? `, in progress ${ipC.join(', ')}` : ''}${autopilotCfg(cfgC).on ? '; AUTOPILOT IS ON — keep taking the next task after compaction' : ''}.`;
      } catch (_) { }
      traceEvent({ outcome: 'ok', hook: 'pre-compact', trigger: input.trigger || null });
      out(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreCompact', additionalContext: note } }));
      process.exit(0);

    } else if (which === 'stop') {
      // v0.5: release the orchestrator lock on clean finish (kept on exit 2 — session continues)
      const releaseLock = () => {
        const sid = input.session_id || null;
        const l = loadLock();
        if (sid && l && l.sessionId === sid && !l.released) saveLock(Object.assign({}, l, { released: true, lastBeat: ts() }));
      };
      let cfgS = null; try { cfgS = loadConfigStrict(); } catch (_) { }
      const ap = autopilotCfg(cfgS);
      // v0.22 runner mode: each task runs in its own claude process; this session does ONE task and
      // ends. In here that means: the dangling-work guard applies, nothing nudges on to the next task.
      if (autopilotMode(cfgS) === 'runner') ap.on = false;
      if (input.stop_hook_active && !ap.on) { releaseLock(); process.exit(0); } // never loop
      let w = null;
      try { w = JSON.parse(fs.readFileSync(WORK_FILE, 'utf8')); } catch (_) { releaseLock(); process.exit(0); } // P4: never crash a hook on bad state
      if (!w) { releaseLock(); process.exit(0); }
      try { ensureMilestones(w); } catch (_) { }
      const inProg = w.order.filter(id => w.items[id].status === 'IN_PROGRESS');
      // 3.2: twice-failed TODO items are dangling work too — surface them
      const failedTodo = w.order.filter(id => {
        const t = w.items[id];
        return t.status === 'TODO' && t.attempts.some(a => a.outcome === 'failed');
      });
      // ---- v0.22: a worker is live on an in-progress task — the turn ended to wait for it. Not dangling
      // work, not a stall, not "no progress": let the turn end quietly; the worker's result re-enters
      // the session. Field evidence (cisc, 3 Oct): dispatch 22:15:43 → Stop 22:15:50 nudged → 22:15:57
      // recorded "no-progress" → verify 22:29. Seventeen such nudges in one run, each an orchestrator turn.
      // A worker older than options.workerMaxMinutes (default 90) no longer counts as live.
      {
        const live = liveWorkers(w, cfgS);
        // v0.22.1: ANY live worker is enough — a task waiting on another task's worker (a flake fix, a
        // dependency) cannot be settled either, and the nudge only costs an orchestrator turn
        if (live.length && !failedTodo.length) {
          traceEvent({ outcome: 'ok', hook: 'stop', autopilot: 'worker-live', inProgress: inProg, workers: live.map(x => x.id) });
          releaseLock(); process.exit(0);
        }
      }
      if (!ap.on) {
        if (!inProg.length && !failedTodo.length) { releaseLock(); process.exit(0); }
        let msg = '';
        if (inProg.length) msg +=
          `Open work items are still IN_PROGRESS: ${inProg.join(', ')}.\n` +
          `Before finishing: verify and complete them (forge task verify/done), mark them blocked with a reason (forge task block --reason), ` +
          `or record a failed attempt with a diagnosis (forge task fail --note). If the user asked to pause, block with reason "user paused".\n`;
        if (failedTodo.length) msg +=
          `Items with recorded failed attempts are sitting in TODO: ${failedTodo.join(', ')}. ` +
          `State their disposition in your closing summary (queued for escalation / superseded / awaiting decision) so nothing dangles silently.\n`;
        traceEvent({ outcome: 'block', hook: 'stop', reason: 'dangling-work', inProgress: inProg, failedTodo });
        process.stderr.write(msg + `Then give the user a short status summary.\n`);
        process.exit(2);
      }
      // ---- v0.20 autopilot ------------------------------------------------------
      const run = readJson(AUTOPILOT_FILE, {});
      const key = progressKey(w);
      const saveRun = r => { try { writeJson(AUTOPILOT_FILE, r); } catch (_) { } };
      // a nudge that produced no change in the plan is not repeated: the turn may end
      if (input.stop_hook_active && run.lastNudgeKey === key) {
        if (run.stopNoticeKey === key) { traceEvent({ outcome: 'ok', hook: 'stop', autopilot: 'stop', kind: (run.stopped || {}).kind || null }); releaseLock(); process.exit(0); }
        saveRun(Object.assign(run, { stopped: { kind: 'no-progress', reason: inProg.length ? `the session ended its turn with ${inProg.join(', ')} still in progress — read its last message` : 'no change in the plan since the last nudge', ts: ts(), key } }));
        traceEvent({ outcome: 'ok', hook: 'stop', autopilot: 'stop', kind: 'no-progress' });
        releaseLock(); process.exit(0);
      }
      const nudge = (text, extra) => {
        saveRun(Object.assign(run, { lastNudgeKey: key, lastNudgeTs: ts(), nudges: (run.nudges || 0) + 1 }, extra || {}));
        process.stderr.write(text);
        process.exit(2);
      };
      if (inProg.length) {
        traceEvent({ outcome: 'block', hook: 'stop', autopilot: 'finish-in-progress', inProgress: inProg });
        nudge(`AUTOPILOT is on and ${inProg.join(', ')} is still IN_PROGRESS. Settle it now — verify, review and 'forge task done'; ` +
          `or 'forge task block <id> --question "…" --option a="…" --option b="…" --recommend a' if you need the user (anything only they can do — a decision, a commit, a credential); ` +
          `once they have answered, 'forge question answer <id> --choice <key>' resumes it with its attempt and verification intact. Or 'forge task fail --note' with a diagnosis. Do not stop to report progress.\n`);
      }
      const d = autopilotDecision(w, cfgS, run);
      if (d.go) {
        traceEvent({ outcome: 'block', hook: 'stop', autopilot: 'continue', next: d.next.id, question: d.question ? d.question.id : undefined });
        nudge((d.question ? (d.question.asked
            ? `AUTOPILOT: ${d.question.label} still waits on the owner's answer (already asked — do not repeat it). When the answer arrives: forge task unblock ${d.question.id}.\n`
            : `AUTOPILOT: ${d.question.label} is blocked — ${d.question.reason}. Write that question for the owner now, in one short message (the options, your recommendation); they can answer while you work. When they do: forge task unblock ${d.question.id}. Then carry on:\n`) : '') +
          `AUTOPILOT: keep going — the next task is ${d.label}: ${d.next.title}.\n` +
          (d.prepare ? `It is still thin: write its acceptance criteria from the spec and its file scope first (forge task update ${d.next.id} --criterion-add "…::check" --allowed "…"), then ` : '') +
          (d.prepare && sw(cfgS, 'itemShape') === 'refuse' ? `Keep it to at most 6 criteria (task start refuses more); if it needs more, split it side by side into sibling tasks that can run in parallel, not into a chain. ` : '') +
          `Run the build loop for it now (forge task start with no id → brief → dispatch → verify → review → done), without a progress summary in between. ` +
          `If options.concurrency allows, start other READY tasks with disjoint scopes in parallel. ` +
          `If a product question comes up: 'forge task block <id> --question "…" --option a="…" --option b="…" --recommend a' and ask it — Forge keeps you on independent tasks meanwhile and stops only when nothing else is ready.\n`,
          Object.assign({ continues: (run.continues || 0) + 1 }, d.question && !d.question.asked ? { askedQuestions: [...(run.askedQuestions || []), d.question.key] } : {}));
      }
      // a human stop: once, make sure the turn ends with the message the user needs (it is what reaches their phone)
      if (run.stopNoticeKey !== key) {
        traceEvent({ outcome: 'block', hook: 'stop', autopilot: 'stop-notice', kind: d.kind });
        nudge(`AUTOPILOT stops here: ${d.reason}.\n${d.ask}\nEnd your turn with exactly that message to the user — short, and first line saying what you need from them.\n`,
          { stopNoticeKey: key, stopped: { kind: d.kind, reason: d.reason, ts: ts(), key } });
      }
      traceEvent({ outcome: 'ok', hook: 'stop', autopilot: 'stop', kind: d.kind });
      releaseLock(); process.exit(0);

    } else die('Usage: forge hook session-start|pretooluse|stop|pre-compact|session-end|notification|user-prompt-submit');
  },

  help() {
    out(`forge — Forge v0 state CLI
  init [--project name] [--profile fast|thorough]   create forge/ state (idempotent)
  preflight [--full]                     check git, verify commands, graphify, playwright
  config get [path] [--own] | set <path> <val> [--reason r] | unset <path>
                                         read/write forge config (gate.* = lanes run at the milestone gate, v0.22.1);
                                         v0.24: get shows the effective value, --own only this project's file
  config show                            v0.24: every option, its value and its layer (Forge default → profile →
                                         machine → this project); flags your values that differ from the recommendation
  config reset <path> | reset --all      v0.24: drop this project's own value(s) and follow the recommendation
  config adopt [--dry-run]               v0.24: move a pre-v0.24 project onto the layered defaults (preview first)
  config profile [fast|thorough|none] [--clear] [--now --reason r]
                                         v0.24: the speed-vs-validation trade-offs in one choice; applies at the next
                                         milestone's first task start (--now mid-milestone); --clear drops your values that block it
  config set options.<key> <val> --global   per-machine default (~/.config/forge/defaults.json) — v0.24: a live layer
  defect add "<what>" --milestone <m>|--item <id> --found milestone-test|staging|production|other [--severity ..]
  defect list [--milestone m] | report   v0.24: what got past Forge, per milestone and per profile
  task add --id T1 --title .. --objective .. [--milestone M1] [--deps A,B]
           [--criterion "desc::check-cmd"]... [--allowed glob,..] [--forbidden glob,..] [--mock spec/mocks/x.png]
           [--origin plan|split|review|discovery|human --parent <id>]   (v0.22: where the task came from)
           (or: task add --json '{...}')
  task list [--status S] | show <id>
  task start <id> [--agent forge-implementer] [--escalate strategy --note why] [--whole-tree --reason r]
                                         refuses: no criteria, unmet deps, unapproved earlier milestone,
                                         already IN_PROGRESS, 3rd attempt w/o --escalate, EMPTY scope.allowed
                                         (set it: task update --allowed; deliberate: --whole-tree --reason),
                                         concurrency cap reached (options.concurrency; new projects 4, unset 1),
                                         scope overlap with an in-progress item; records pre-work check state
  task dispatch <id> [--agent name] [--kind launch|message] [--note n]
                                         record the handoff to a worker (state, not transcript inference);
                                         kind=message audits a mid-flight message to a running worker
  task verify <id> [--skip-baseline --reason r] [--fresh]
                                         project checks + criterion checks + baseline (when captured); records evidence + tree state
  task done <id>                         refuses: no passing verification, tree changed since verification,
                                         checks that were green before work with an unchanged tree
  task fail <id> --note "diagnosis"      record failed attempt (2 failures ⇒ escalation required)
           [--kind worker|review|provider]  v0.22: review = checks passed, the reviewer rejected (counts; stats split it)
  task update <id> [--title|--objective|--milestone|--deps|--allowed|--forbidden|--mock|--origin|--parent]
                   [--criterion-add "d::cmd"]... [--criterion-remove i]... [--reason r]
                                         audited edits; criteria changes after failures require --reason
  task dispatch <id> --agent <worker> [--model <m>] [--kind launch|message] [--note] [--findings|--from-review <f>]
                                         --agent is required on a launch; a --kind message inherits
                                         the agent of the launch it follows; --findings marks a message that
                                         carries review findings (the attempt is then not first-pass);
                                         options.modelRouting fixed fills/refuses --model by role
  task block <id> --reason | unblock <id> [--note "answer"] | cancel <id> --reason [--dependents drop|cancel]
  milestone add <m> --name "<feature it enables>" [--demo "<how to try it>"] [--before|--after <M>]
  milestone update <m> [--name ..] [--demo ..] [--profile fast|thorough|none|project] [--reason ..]
  milestone move <m> --before|--after <M> --reason ".." [--pull-deps]
  milestone remove <m> --reason ".."     only an empty milestone with no gate record
  milestone check <m> [--brief]          v0.23: one surface per task, criteria limit; --brief = the forge-planner brief
  milestone branch <m>                   v0.17: create/switch to the milestone branch (from options.baseBranch)
  release list | add <R> --name ".." [--before|--after <R>] | update <R> --name ".."
  release move <R> --before|--after <R> --reason ".." | remove <R> --reason ".." | freeze | tag <R>
                                         v0.18: releases (V0 = MVP, V1, V2 …) above milestones. Every
                                         release / milestone / task gets a VERSION LABEL (V1.2.3) computed
                                         from position (options.versionStart) — ids never change; a label
                                         freezes when its work starts; reordering renumbers the rest.
                                         'freeze' labels already-started work (after assigning releases)
  milestone add|update <m> ... --release <R|none>   put a milestone in a release
  task next                              the next READY task in plan order (read-only)
  task start [<id>] [--reason ..]        no id = next in plan order; out of order needs --reason
  task move <id> --before|--after <id> [--reason ..]   reorder unstarted tasks (dependency-checked)
  env [--json] | env refresh             v0.34: which milestones are on each branch of options.environments, from the
                                         local repository (never fetches); refresh fetches those branches first
  milestone ship <m> [--steps-done] [--auto-merge] [--reason ..]
                                         v0.17: after the gate — commit the gate record, push, open ONE PR
                                         milestone branch → base (merge commit), record it; auto-merge only
                                         when the base branch has required status checks
  dispatch --agent <a> --purpose explore|review|security|advise|test|plan|other [--model m] [--item id] [--note]
                                         v0.17: record a dispatch that has no IN_PROGRESS item
                                         v0.16.2: milestones are named feature slices in an explicit
                                         order; a move that would break a dependency or jump ahead of
                                         started work is refused (--pull-deps brings blockers along)
  milestone list | security <m> --agent <worker|self> --note | approve <m> [--note] | reopen <m> --reason
                                         human gates between milestones (config: options.gates per-milestone|end-only)
                                         approve records the milestone's commit range; task done records the item's
  brief <id>                             print the brief skeleton for a work item
  worker run <id> [--model m] [--max-turns N]
                                         v0.15: execute an IN_PROGRESS item with an API worker
                                         (OpenRouter/OpenAI-compatible). Reads the saved brief; writes
                                         only inside the item's allowed scope; runs only configured
                                         verify commands; records an 'api' dispatch with token counts.
                                         Key from env (default OPENROUTER_API_KEY), never stored.
  task fail <id> --kind provider|worker  provider = rate limit/outage/timeout — never counts toward
                                         the escalation ladder; worker (default) = the approach failed
  decision add --title --decision --why [--authority human|forge]
  discovery add --title --evidence --impact [--affects T1,T2]
  baseline capture | check               brownfield: record and guard pre-existing state
  status                                 project overview
  dashboard                              (re)generate forge/dashboard.html — also auto-regens on every state change
  clock [--since <iso>] [--until <iso>] [--samples] [--json]
                                         v0.23: wall-clock per thread from transcript timestamps — model time,
                                         tool time by kind, idle gaps by what ended them (worker, background run, owner)
  usage [--rescan] [--baseline --label]  OBSERVED token/dispatch report from local session logs:
                                         --baseline records today's totals so later runs report
                                         per-item calls/context/output for work done SINCE it
                                         by model, orchestrator vs subagents, dispatches by agent type,
                                         per-item dispatch counts, spend since last state change.
                                         The dashboard's token panel refreshes ITSELF on every state
                                         change (incremental: only new transcript bytes are read), so
                                         running this is optional. --rescan rebuilds from scratch.
  arch scan [--write|--json]             v0.19: draft the architecture from the repo — manifests, platform config,
                                         function folders, env var NAMES, SDK imports (zero tokens; proposes only)
  arch add|update <id> --name .. --kind frontend|backend|db|auth|job|storage|hosting|integration
       --runs-on "<lane>" [--summary ..] [--evidence path::why] [--confirm]
  arch link|unlink <from> <to> [--label ..] [--planned]  ·  arch confirm <id>…|--all  ·  arch remove <id>
  arch list [--json] | lanes [a,b,…|auto]  lanes: Browser first, external services last unless pinned
  screen add|update <id> [--name ..] [--app <part>] [--mock ..] [--route ..]  ·  screen assign <app> <id>…|--match re
  screen list                            screens and mocks, grouped by the app they belong to
  component add|update <id> ... | list   legacy entry point — routed to a screen, a part or a plain tag;
                                         items tag via task --component (screen, part or tag)
  brief <id> --context                   v0.21: forge-explorer prompt that assembles forge/context/<id>.md (options.contextPack)
  context save <id> [--section design-note] < file   record a context pack / design note (stdin)
  task add|update … --domain api,auth    domain packs in the brief; auth|data|payments|migrations|security = high-risk
  task fail <id> --from-review <file>    retry brief = original + latest findings (options.retryFromReview)
  task done <id> --self --reason ..      self-close without a worker (options.requireDispatch)
  task verify <id> [--no-wait]           verifies run one at a time (forge/state/verify.lock)
  milestone security <M> --brief         ready-to-dispatch security-pass prompt (writes nothing)
  autopilot on [--max-items N] [--hours H] | off | status
  autopilot run [--max-items N] [--hours H] [--dry-run] [--model <id>] [--args "…"]
                                         v0.22: one fresh claude -p process per task (options.autopilotMode runner)
                                         v0.20: keep taking the next task of the current milestone; stop only
                                         for a human (milestone ready to test, a question, an escalation,
                                         nothing startable, a run limit, no progress). Enforced by the Stop hook.
  upgrade [--json]                       v0.19: which plan standards of this Forge the project meets
  upgrade apply                          run the automatic steps (state backed up first)
  upgrade dry-run <script> | run <script>  judgement steps: a reviewed change script in forge/changes/,
                                         dry-run on a throwaway copy first; run refuses anything else
  upgrade accept <step> --reason ..  ·  upgrade revert [--force]
  trace [--refusals|--hooks|--last N]    flight recorder: every CLI call and hook decision (FORGE_DEBUG=1 = verbose)
  doctor                                 install/state self-check: versions, cache, hooks, lock, orphaned work
  stats                                  process metrics from the work graph: first-pass rate, retries,
                                         escalations, elapsed times, per-milestone health
  session status | takeover [--force]    orchestrator lock: who is allowed to write; takeover clears a dead session's lock
  hook session-start|pretooluse|stop     (used by plugin hooks)

  config keys: verify.* · options.gates per-milestone|end-only · options.security off · options.protect "p1/,p2/"
               options.integration per-milestone|manual (v0.17 git flow; manual needs --reason) · options.baseBranch
               options.branchPattern "milestone/<id>" · options.mergeMethod merge · options.remote origin
               options.gateSteps "step one || step two"   shown at 'milestone ship', confirmed with --steps-done
               options.versionStart 0   number of the first release (V0 = MVP; an existing product may start at 2)
               v0.21 switches (on for new projects, off when absent): options.itemShape warn|refuse ·
               options.workerExplore off|bounded · options.workerReadBudget 10 · options.contextPack false|true ·
               options.briefLimit off|on · options.retryFromReview · options.requireDispatch ·
               options.requireTester false|warn|high-risk · options.architectPrepass false|high-risk · options.delegateSpecSync
               options.concurrency N     max items IN_PROGRESS at once (new projects: 4; unset = 1 serial; parallel only with
                                         disjoint scopes — see OPERATING.md parallel dispatch)
               options.scopeExempt "a/,b/"  dirs exempt from the scope whitelist (default forge/,spec/,docs/; *.md always exempt)
               options.usageAuto false   stop refreshing the token snapshot automatically (then it is
                                         only as fresh as your last 'forge usage' run)
               options.verifyVerbose true  print every check's full output again (default: passing
                                         checks print one line; the full tail always lands in work.json)
               providers.model "<id>" · providers.url (default https://openrouter.ai/api/v1) ·
               providers.keyEnv (default OPENROUTER_API_KEY) · providers.maxTurns (default 24)
  state writes are serialised by forge/state/work.lock (concurrent forge processes wait, then refuse;
  a dead process's lock breaks automatically and is recorded in trace.jsonl)`);
  }
};

// ---------------------------------------------------------------------------

const cmd = argv[0] || 'help';
if (!commands[cmd]) die(`Unknown command '${cmd}'. Try: forge help`);
const ret = commands[cmd]();
// v0.15: 'worker' is async (provider API loop); every other command stays sync.
if (ret && typeof ret.catch === 'function') ret.catch(e => die(String((e && e.message) || e)));
