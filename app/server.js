// CLAUDE.PET server — zero external dependencies (Node built-ins only)
// Windows desktop pet that reflects claude code CLI working state.
// HTTP server @127.0.0.1:9876, SSR injects init state, client follows /events (SSE).
//
// Signals, best first:
//   1. Claude Code hooks POSTed to /event  — exact phase, zero polling cost
//   2. the newest transcript in ~/.claude/projects — works with no hooks installed
//   3. a process probe — only to settle "is an idle session still there?"
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, execFile } = require('child_process');
const st = require('./state');
const transcript = require('./transcript');
const usage = require('./usage');
const alerts = require('./alerts');
const labels = require('./labels');
const { safeJson } = require('./util');

const ROOT = __dirname;
const HTML_FILE = path.join(ROOT, 'pet.html');
const PS_FILE = path.join(ROOT, 'pet.ps1');
const TERM_PID_FILE = path.join(ROOT, 'term.pid');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const USAGE_FILE = path.join(ROOT, 'usage.json');
const RUNTIME_FILE = path.join(ROOT, 'runtime.ini');
const LOG_FILE = path.join(ROOT, 'pet.log');
const PROJECTS_DIR = transcript.DEFAULT_DIR;

// The server runs behind a hidden window, so anything printed goes nowhere. Mirror
// console output (and uncaught exceptions) into a rolling file, first thing, so a
// crash leaves something to read.
require('./log').open(LOG_FILE);

const PORT = parseInt(process.env.CLAUDEPET_PORT, 10) || 9876;
const HOST = '127.0.0.1';
// Only for running a second pet next to a live one (tests). The host window and
// notify.cmd both point at 9876, so leave it alone in normal use.
const ORIGINS = [`${HOST}:${PORT}`, `localhost:${PORT}`];

// state thresholds (ms)
const DONE_HOLD_MS = 5000;     // done state holds 5s
const SHUTDOWN_HOLD_MS = 2500; // self-exit within 5s of terminal death
const WINDOW_STALE_MS = 5000;  // pet window considered alive if seen within 5s
// The probe is the single most expensive thing the pet does: one PowerShell
// process (~150ms just to start) plus a CIM enumeration. Measured 230-250ms per
// call. It only ever has to answer "is an idle session still there?", so it backs
// off hard once nothing is happening — and any hook event or transcript write
// skips it entirely (shouldProbe). Server-side filter and Get-Process were both
// tried; the query is not the cost, the process spawn is, so frequency is the lever.
const PROBE_INTERVAL_MS = 8000;// re-run the process probe at most every 8s
const PROBE_IDLE_INTERVAL_MS = 60000; // ...backing off to this once quiet
const PROBE_BACKOFF_AFTER_MS = 120000; // "quiet" = nothing for this long
const HEARTBEAT_MS = 15000;    // SSE keep-alive
// Usage scanning is deliberately NOT part of the 500ms tick. Steady state it is one
// readdir plus a stat per transcript (well under a millisecond); the first pass
// over an existing corpus is the only expensive one, and that is sliced so it can
// never stall a tick.
const USAGE_INTERVAL_MS = 4000;
const USAGE_SLICE_MS = 15;

const CFG = Object.assign({}, st.DEFAULTS, {
  DONE_HOLD_MS,
  SESSION_TTL_MS: st.DEFAULTS.SESSION_TTL_MS,
  DEAD_GRACE_MS: st.DEFAULTS.DEAD_GRACE_MS,
  ACTIVITY_FRESH_MS: st.DEFAULTS.ACTIVITY_FRESH_MS,
});

const GIF_EXT = { '.gif': 'image/gif', '.png': 'image/png', '.ico': 'image/x-icon' };

// The most recent tool action (for the "现在在做什么" line) is translated by
// ./labels — `mcp__playwright__browser_take_screenshot` has no business being
// printed raw into a 320px panel.
const toolLabel = labels.toolLabel;

// ---- mutable state ----
let pet = st.initState(Date.now());
// Last complete fact set handed to the reducer. /api/debug re-reduces against
// this instead of a partial one, so forcing a state can't accidentally wipe the
// live signal (a missing claudeAlive reads as "offline").
let lastFacts = { now: Date.now(), claudeAlive: false, shuttingDown: false, forced: null, activity: null, error: null };
let forced = null;             // debug override: a state name, or null for auto
let shuttingDown = false;
let shutdownAt = 0;
let lastActivity = 0;
let lastAction = '';
let lastError = null;
let windowSeenAt = 0;

// process probe
let procAlive = null;          // null = not probed yet
let procCount = 0;             // how many claude processes the probe last saw
let lastProbeAt = 0;

// concurrent sessions (one per recently-written transcript), newest first
let sessions = [];
const SESSION_SHOW_MS = 45000; // a session idle longer than this is not "current"

// hook sessions
const hookSessions = new Map(); // session_id -> lastAt
let hookEnabled = false;        // a hook event has been received at least once
let lastHookAt = 0;
let lastHookActivity = null;    // { kind, ts, tool }

// ---- persisted UI config (server is the single source of truth) ----
// Read key by key rather than Object.assign: a hand-edited config.json must not be
// able to inject arbitrary state, and the alert thresholds need clamping anyway.
let config = { theme: 'cyber', fs: 1, usage: alerts.sanitize(null) };
try {
  const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  if (raw && typeof raw === 'object') {
    if (typeof raw.theme === 'string') config.theme = raw.theme;
    if (typeof raw.fs === 'number') config.fs = raw.fs;
    config.usage = alerts.sanitize(raw.usage);
  }
} catch {}
function saveConfig() {
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config), 'utf8'); } catch {}
}

// ---- token usage ledger ----
let ledger = usage.loadLedger(USAGE_FILE);
let scanner = usage.createScanner({ dir: PROJECTS_DIR, ledger });
let usageReady = false;    // true once a full pass has completed
let usageDirty = false;    // something changed since the last save
let sweeping = false;      // a sliced pass is in flight
let activeSession = null;  // transcript the panel is reporting on
// The headline session's title, read from its own transcript. buildSessions()
// cannot supply it: that list only holds sessions written in the last 45s (plus
// hooked ones), so a session that is merely paused — or the newest transcript of
// a fresh morning start — had no title anywhere and showed up as 未命名会话.
let activeMeta = { title: '', project: '', branch: '' };
// Which conversation the usage page describes when the user has pinned one.
// Declared up here because lastUsage is built during module init (below), and a
// `let` declared further down would be in its temporal dead zone at that point.
let pinnedSession = null;
let lastUsage = usageWithSession(usage.snapshot(ledger, { ready: false, now: Date.now() }));
let alertState = alerts.createState();
let currentAlerts = [];
// Remembered ai-title / project / branch per session id. buildSessions() only
// returns sessions written in the last 45s (+ hooked ones), but "本次会话" must
// still be able to NAME the session the panel is reporting on after it has been
// reading an old transcript — before this, that case was labelled 未命名会话 and
// the user could not tell which conversation the numbers belonged to.
const sessionMeta = new Map(); // id -> { title, project, branch, mtime }
const META_KEEP_MS = 24 * 60 * 60 * 1000;

// Last-resort name for a session Claude Code has not titled yet: the opening of
// its newest prompt. The real ai-title appears a turn or two in; until then the
// panel should say what the conversation is about rather than carry a uuid.
function promptTitle(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return t.length > 24 ? t.slice(0, 23).trimEnd() + '…' : t;
}

// Which transcript is "this conversation"? For DISPLAY only (title, id): the
// measurement itself is guarded in usage.snapshot(), which no longer borrows a
// stale session's last turn.
//
// It used to be unconditionally the newest .jsonl, and that was half of the
// "context is full on first open" bug: at the start of the day the newest file
// was yesterday's last session, and the panel presented its final turn as the
// live context. The id is still that file — the panel has always described the
// latest conversation — but it is now labelled by its real ai-title, and a stale
// one is never allowed to supply a reading (see usage.snapshot).
function pickActiveSession(now, files) {
  let newest = null;
  for (const f of files) {
    if (!newest || f.mtimeMs > newest.mtimeMs) newest = f;
  }
  return newest ? path.basename(newest.path, '.jsonl') : null;
}

function rememberSessions(list, now) {
  for (const s of list) {
    const prev = sessionMeta.get(s.id);
    sessionMeta.set(s.id, {
      title: s.title || (prev && prev.title) || promptTitle(s.title || s.lastUser || '') || '',
      project: s.project || (prev && prev.project) || '',
      branch: s.branch || (prev && prev.branch) || '',
      mtime: Math.max(now, s.mtime || 0),
    });
  }
  // The headline session may not be in `list` at all (idle > 45s, or already
  // filtered out). Its identity is tracked separately so the panel still names
  // it, and so it is dropped the moment a different session takes the headline.
  const head = sessions.find((x) => x.id === activeSession);
  const cur = activeSession ? sessionMeta.get(activeSession) : null;
  activeMeta = {
    title: (head && head.title) || (cur && cur.title) || '',
    project: (head && head.project) || (cur && cur.project) || '',
    branch: (head && head.branch) || (cur && cur.branch) || '',
  };
  for (const [id, m] of sessionMeta) {
    if (now - m.mtime > META_KEEP_MS) sessionMeta.delete(id);
  }
}

// "本次" in the usage page means the conversation the panel is currently
// watching. The ledger knows the session by id (transcript basename); the
// human-readable name lives on the session row, so attach it here — the page
// cannot map an opaque uuid to an ai-title on its own.
function usageWithSession(u, sessionId) {
  const sid = sessionId || '';
  const s = sessions.find((x) => x.id === sid);
  const meta = sid && sid !== activeSession ? sessionMeta.get(sid) : null;
  return Object.assign({}, u, {
    sessionId: sid,
    sessionTitle: (s && s.title) || (sid === activeSession ? activeMeta.title : '') || (meta && meta.title) || '',
    pinned: !!(pinnedSession && sid === pinnedSession),
  });
}

// Which conversation the usage page describes.
//
// It used to be walled off from the session list: clicking another row expanded
// its detail card while "本次会话", the context bar and the 7-day chart kept
// describing the newest transcript, so the click looked like it did nothing.
// A pinned session is the user saying "show me THIS one"; it wins until the
// panel is told to follow the newest again (`follow=1`).
function resolveUsageSession() {
  if (pinnedSession && ledger.lastBySession && ledger.lastBySession[pinnedSession]) return pinnedSession;
  return activeSession;
}

// `forSession` is only used by /api/usage?session=<id> (a one-off preview).
// Pinning is what changes the live panel.
function usageSnapshot(forSession) {
  const sid = forSession || resolveUsageSession();
  return usageWithSession(usage.snapshot(ledger, {
    session: sid, cfg: config.usage, ready: usageReady, now: Date.now(),
    chartSession: !!pinnedSession && sid === pinnedSession,
  }), sid);
}

// The readings the ALERT engine is judged on. Always the live session: pinning
// an old conversation to look at its numbers must not make the pet announce
// that old conversation's 90% context as if it were happening now.
function liveUsage() {
  return usageWithSession(usage.snapshot(ledger, {
    session: activeSession, cfg: config.usage, ready: usageReady, now: Date.now(),
  }), activeSession);
}

// One pass per interval, sliced so the first full scan never blocks the tick loop.
function usageTick() {
  if (sweeping) return;
  sweeping = true;
  const run = () => {
    let r;
    try { r = scanner.step(USAGE_SLICE_MS); } catch { sweeping = false; return; }
    if (r.changed) usageDirty = true;
    if (!r.done) return setImmediate(run);
    sweeping = false;
    usageReady = true;
    if (usageDirty) { usage.saveLedger(USAGE_FILE, ledger); usageDirty = false; }
  };
  run();
}
// Throw the ledger away and count from zero. Rare, but the only way back if the
// transcripts were deleted (the day/total buckets are running sums, not derivable).
function resetLedger() {
  ledger = usage.createLedger();
  scanner = usage.createScanner({ dir: PROJECTS_DIR, ledger });
  usageReady = false;
  usageDirty = false;
  lastUsage = usage.snapshot(ledger, { ready: false, now: Date.now() });
  try { fs.unlinkSync(USAGE_FILE); } catch {}
  setTimeout(usageTick, 50);
}

setTimeout(usageTick, 120);
setInterval(usageTick, USAGE_INTERVAL_MS);

// runtime paths (node/claude) written by the installer so the pet works
// even when PATH has no node/claude. Key=value ASCII in app/runtime.ini.
function readRuntimeIni() {
  const map = {};
  try {
    const t = fs.readFileSync(RUNTIME_FILE, 'utf8').split(/\r?\n/);
    for (const line of t) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) map[m[1].toUpperCase()] = m[2];
    }
  } catch {}
  return map;
}
const runtime = readRuntimeIni();

// ---- tiny helpers ----
function readTermPid() {
  try {
    const s = fs.readFileSync(TERM_PID_FILE, 'utf8').trim();
    const n = parseInt(s, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}
let termPid = readTermPid();
let termAlive = null;
// A pid file can be stale (the user closed the pet terminal, then launched the
// window only). Liveness alone must not shut the server down: it has to SEE the
// terminal alive first, and only a later death is a real "terminal closed".
let termSeenAlive = false;


// ---- process probe (only to settle a quiet session; skipped while active) ----
function run(cmd) {
  return new Promise((resolve) => {
    exec(cmd, { windowsHide: true, timeout: 4000 }, (err, stdout) => {
      resolve(err ? '' : (stdout || ''));
    });
  });
}

// claude.exe (native / WinGet) OR node.exe running the Claude Code CLI (npm
// install), excluding our own server (its command line contains 'server.js', and
// an install path like ...\ClaudePet\app\server.js would otherwise self-match).
//
// Returns the COUNT, not a boolean: the panel shows it, so a session the pet is
// not tracking shows up as a count mismatch instead of staying invisible. The
// count is free — the enumeration already had the objects.
//
// Measured, and it corrected an assumption: folding the terminal check into this
// same PowerShell made the probe SLOWER (269ms vs 237ms). The two used to run in
// parallel via Promise.all, so wall time was max(a,b) and the second spawn was
// hidden; serialising them inside one process turned that into a sum. Keeping them
// as parallel spawns is the faster shape, so that is what this does.
function probeClaude() {
  return new Promise((resolve) => {
    execFile('powershell.exe', [
      '-NoProfile', '-WindowStyle', 'Hidden', '-Command',
      "$m = @(Get-CimInstance Win32_Process | Where-Object { ( $_.Name -eq 'claude.exe' ) -or ( $_.Name -eq 'node.exe' -and $_.CommandLine -match 'claude-code|@anthropic-ai|cli\\.js' -and $_.CommandLine -notmatch 'server\\.js' ) }); $m.Count"
    ], { windowsHide: true, timeout: 5000 }, (err, out) => {
      const n = parseInt(String(out || '').trim(), 10);
      resolve({ ok: !err, count: Number.isFinite(n) ? n : 0 });
    });
  });
}

function pidAliveCheck(pid) {
  return run(`tasklist /FI "PID eq ${pid}" /NH`)
    .then((out) => out.includes(String(pid)));
}

// A transcript write within the freshness window proves claude is running, so the
// probe is skipped entirely while claude is actually working. That is when the
// probe would have been pure waste — and it is the common case.
function probeInterval(now) {
  const quietSince = Math.max(lastHookAt, lastActivity);
  if (quietSince && now - quietSince > PROBE_BACKOFF_AFTER_MS) return PROBE_IDLE_INTERVAL_MS;
  return PROBE_INTERVAL_MS;
}

function shouldProbe(now) {
  if (lastHookAt && now - lastHookAt < CFG.ACTIVITY_FRESH_MS) return false;
  if (lastActivity && now - lastActivity < CFG.ACTIVITY_FRESH_MS) return false;
  return now - lastProbeAt > probeInterval(now);
}

async function updateProcesses(now) {
  if (!shouldProbe(now)) {
    if (lastHookAt && now - lastHookAt < CFG.ACTIVITY_FRESH_MS) procAlive = true;
    else if (lastActivity && now - lastActivity < CFG.ACTIVITY_FRESH_MS) procAlive = true;
  } else {
    lastProbeAt = now;
    const tasks = [probeClaude()];
    if (termPid) tasks.push(pidAliveCheck(termPid));
    const [c, t] = await Promise.all(tasks);
    procAlive = c.count > 0;
    procCount = c.count;
    if (termPid) {
      termAlive = !!t;
      if (termAlive) termSeenAlive = true;
    }
  }
}

// ---- hook events ----
function pruneSessions(now) {
  for (const [id, at] of hookSessions) {
    if (now - at > CFG.SESSION_TTL_MS) hookSessions.delete(id);
  }
}

function onHookEvent(body, now) {
  const name = String(body.hook_event_name || '');
  // Correlate on transcript_path, not session_id. The transcript file is named
  // <sessionId>.jsonl and that camelCase id is what identifies a conversation; the
  // snake_case `session_id` that also appears inside a transcript line is a
  // different value entirely, and matching sessions by it would silently never hit.
  const tp = String(body.transcript_path || '');
  const sid = tp ? path.basename(tp, '.jsonl') : String(body.session_id || '');
  hookEnabled = true;
  lastHookAt = now;

  if (name === 'SessionEnd') {
    if (sid) hookSessions.delete(sid);
    if (!hookSessions.size) { lastHookActivity = null; lastProbeAt = 0; } // re-probe now
  } else if (sid) {
    hookSessions.set(sid, now);
  }

  switch (name) {
    case 'SessionStart':     lastHookActivity = null; break;
    case 'UserPromptSubmit': lastHookActivity = { kind: 'thinking', ts: now, tool: '' }; break;
    case 'PreToolUse':       lastHookActivity = { kind: 'working', ts: now, tool: String(body.tool_name || '') }; break;
    case 'PostToolUse':      lastHookActivity = { kind: 'thinking', ts: now, tool: '' }; break;
    case 'Notification':     lastHookActivity = { kind: 'awaiting', ts: now, tool: '' }; break;
    case 'Stop':
    case 'SubagentStop':     lastHookActivity = { kind: 'done', ts: now, tool: '' }; break;
    case 'SessionEnd':       lastHookActivity = null; break;
    default: break;
  }
}

// Hooks know the phase exactly; the transcript is the fallback.
//
// A fresh hook event is authoritative. Comparing timestamps alone is not enough:
// the transcript line for the same moment is written at almost the same instant,
// so a few hundred ms of skew would let the coarse transcript reading shadow the
// precise hook one — and the tool name would flicker away. Once the hooks go
// quiet (not installed, or another session is the one writing) whichever saw
// something more recently wins.
const HOOK_PREF_MS = 3000;
function currentActivity(snap, now) {
  const fromTranscript = snap.msg
    ? { kind: snap.msg.kind, ts: snap.msg.ts, tool: '', src: 'transcript' }
    : null;
  if (lastHookActivity) {
    if (now - lastHookActivity.ts < HOOK_PREF_MS) return Object.assign({ src: 'hook' }, lastHookActivity);
    if (!fromTranscript || lastHookActivity.ts >= fromTranscript.ts) {
      return Object.assign({ src: 'hook' }, lastHookActivity);
    }
  }
  return fromTranscript;
}

// ---- concurrent sessions ----
// A session per recently-written transcript. State is derived per session with the
// same rules the headline state uses, so a row here and the big status line never
// disagree about what "working" means.
//
// Liveness comes from the transcript, not from process correlation: a claude
// process carries no session id and the hook payload has no pid, so mapping
// processes to conversations would be a guess dressed up as a fact. The process
// count is exposed separately so a mismatch is visible rather than hidden.
function sessionState(s, now) {
  if (s.error) return 'error';
  if (!s.msg) return 'idle';
  const kind = s.msg.kind;
  if (kind === 'working') return 'working';
  if (kind === 'done') return 'done';
  if (kind === 'awaiting') return 'awaiting';
  return 'idle';
}

// Per-session usage for the expandable row: context = that session's own last
// call, window from its own model. The ledger already tracks a last call per
// session (lastBySession); this is the same reading the usage page shows, only
// hung on the row so "click the conversation, see its context and tokens" holds
// for every conversation and not just the headline one.
function sessionUsage(id) {
  const last = (ledger.lastBySession && ledger.lastBySession[id]) || null;
  const agg = (ledger.sessions && ledger.sessions[id]) || null;
  const tokens = last ? last.in + last.cc + last.cr + last.out : 0;
  const model = (last && last.model) || '';
  let win = usage.windowFor(model, (config.usage && config.usage.ctxWindow) || usage.DEFAULT_CTX_WINDOW);
  const over = tokens > win;
  return {
    model,
    tokens,
    window: win,
    pct: win ? Math.min(100, Math.round((tokens / win) * 100)) : 0,
    over,
    // Everything sent to the model by this conversation, and what it produced.
    input: agg ? agg.in + agg.cc + agg.cr : 0,
    out: agg ? agg.out : 0,
  };
}

function buildSessions(list, now) {
  const out = [];
  for (const s of list) {
    const ageMs = Math.max(0, now - s.mtime);
    const hooked = hookSessions.has(s.id);
    // Not shown as "current" once it has gone quiet — that is what makes the list
    // track terminals opening and closing rather than growing forever.
    if (ageMs > SESSION_SHOW_MS && !hooked) continue;
    // ai-title is the human name Claude Code writes for a conversation. Without
    // one, fall back to the project plus a short id — the random English slug
    // ("functional-dazzling-thompson") is unreadable in a 320px row.
    const meta = sessionMeta.get(s.id);
    const title = s.title
      || (meta && meta.title)
      || promptTitle(s.lastUser)
      || (s.project ? s.project + ' · ' + s.id.slice(0, 4) : '')
      || s.slug
      || ('会话 ' + s.id.slice(0, 4));
    out.push({
      id: s.id,
      title,
      project: s.project,
      branch: s.branch && s.branch !== 'HEAD' ? s.branch : '',
      state: sessionState(s, now),
      tool: s.tool || '',
      ageMs,
      hooked,
      // Shown in the expandable card under the row. Already clipped by the
      // transcript reader so a huge reply cannot bloat every SSE frame.
      lastText: s.lastText || '',
      lastUser: s.lastUser || '',
      lastTs: s.lastTs || 0,
      usage: sessionUsage(s.id),
    });
  }
  return out;
}

// ---- poll loop ----
function beginShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  shutdownAt = Date.now();
  lastFacts = Object.assign({}, lastFacts, { now: shutdownAt, shuttingDown: true });
  pet = st.reduce(pet, lastFacts, CFG);
  broadcast(true);
  // graceful: client sees shutdown:true and calls host Close + window.close();
  // fallback: force-close the pet host window so it never lingers.
  setTimeout(killPetWindow, 800);
}

function killPetWindow() {
  execFile('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command',
    "Get-Process -Name 'ClaudePet.Host' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue"
  ], { windowsHide: true }, () => {});
}

function windowActive() {
  return sseClients.size > 0 || (Date.now() - windowSeenAt) < WINDOW_STALE_MS;
}

// ---- PowerShell window ops (execFile avoids cmd mangling of Unicode paths) ----
function psRun(action, pid) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', PS_FILE, '-Action', action];
  if (pid) args.push('-ProcId', String(pid));
  execFile('powershell.exe', args, { windowsHide: true }, (err, so, se) => {
    if (err || (se && se.trim())) console.log('[ps:' + action + ']', err && err.message, se && se.trim().split('\n').slice(0, 3).join(' | '));
  });
}

async function tick() {
  const now = Date.now();

  // adopt a (possibly new) terminal pid written by start-both.bat
  const newPid = readTermPid();
  if (newPid !== termPid) {
    termPid = newPid;
    termAlive = null;          // unknown until checked
    termSeenAlive = false;     // a new pid must prove itself before its death counts
    lastProbeAt = 0;           // force a probe this tick
  }
  if (termPid && termAlive === null) lastProbeAt = 0;

  pruneSessions(now);

  // One walk of the projects tree per tick, shared by both readers.
  const files = transcript.listTranscripts(PROJECTS_DIR);
  const snap = transcript.snapshot({ now, files });
  activeSession = pickActiveSession(now, files);
  const allSessions = transcript.snapshotAll({ now, files });
  sessions = buildSessions(allSessions, now);
  rememberSessions(allSessions, now);
  // The newest transcript's own identity also feeds the headline name, so the
  // first tick after a restart already has a title for it (the 45s list may not).
  if (snap.path && activeSession && path.basename(snap.path, '.jsonl') === activeSession) {
    const prev = sessionMeta.get(activeSession) || {};
    const word = {
      title: snap.title || prev.title || promptTitle(snap.prompt) || '',
      slug: snap.slug || '',
      project: snap.cwd ? path.basename(snap.cwd) : (prev.project || ''),
      branch: prev.branch || '',
      mtime: now,
    };
    sessionMeta.set(activeSession, word);
    if (!activeMeta.title) activeMeta = { title: word.title, project: word.project, branch: word.branch };
  }
  const activity = currentActivity(snap, now);
  const actTs = Math.max(snap.mtime, lastHookAt, snap.msg ? snap.msg.ts : 0);
  if (actTs) lastActivity = actTs;
  lastError = snap.error;
  lastAction = (activity && activity.tool) ? activity.tool : (snap.tool || '');

  await updateProcesses(now);

  const alive = st.computeAlive({
    now,
    procAlive,
    hookSessions: [...hookSessions].map(([id, at]) => ({ id, lastAt: at })),
  });

  lastFacts = {
    now,
    claudeAlive: alive,
    shuttingDown,
    forced,
    activity,
    error: lastError,
  };
  pet = st.reduce(pet, lastFacts, CFG);

  // The panel follows the pinned session; the alert engine always judges the
  // live one (see liveUsage).
  lastUsage = usageSnapshot();
  const ar = alerts.reduce(alertState, liveUsage(), now, config.usage);
  alertState = ar.state;
  currentAlerts = ar.alerts;

  broadcast(false);

  // terminal died -> pet self-exits within 5s (only when we actually saw it
  // alive; a stale term.pid at startup must not kill the pet before it appears)
  if (!shuttingDown && termPid && termAlive === false && termSeenAlive) beginShutdown();
  // the window is gone (closed/killed/crashed) -> nobody left to serve
  if (!shuttingDown && sseGone(now)) beginShutdown();
  if (shuttingDown && now - shutdownAt >= SHUTDOWN_HOLD_MS) process.exit(0);
}

setInterval(() => { tick().catch(() => {}); }, 500);

// ---- HTTP ----
function stateJson() {
  const now = Date.now();
  return {
    state: pet.state,
    since: pet.since,
    tool: pet.tool || '',
    long: !!pet.long,
    lastActivity,
    ageMs: Math.max(0, now - lastActivity),
    claude: !!lastFacts.claudeAlive,
    hooked: hookEnabled,
    term: termPid,
    termAlive: termAlive === null ? null : !!termAlive,
    forced: !!forced,
    lastAction: toolLabel(lastAction) || lastAction || '',
    error: !!lastError,
    shutdown: shuttingDown,
    runtime: { node: runtime.NODE || null, claude: runtime.CLAUDE || null },
    usage: lastUsage,
    alerts: currentAlerts,
    sessions,
    procs: procCount,
    ts: now,
  };
}

function stateSig(s) {
  // The usage/alerts parts are what the panel re-renders from, so a new API call
  // has to show up here — but only a compact digest of it, or every tick would
  // count as a change and push a frame.
  const u = s.usage || {};
  const uSig = [u.ready ? 1 : 0, u.total ? u.total.msgs : 0, u.ctx ? u.ctx.tokens : 0,
    u.sessionId || '', u.sessionTitle || '', u.pinned ? 1 : 0,
    // The chart follows the pinned session, so its numbers belong in the digest
    // too — otherwise pinning one conversation would push nothing.
    (u.spark || []).map((d) => d.tokens).join('.')].join(',');
  const aSig = (s.alerts || []).map((a) => a.id + ':' + a.firedAt + ':' + (a.active ? 1 : 0)).join(',');
  // Session ids and states only — an ageMs that ticks every second must not count
  // as a change, or the panel would re-render (and re-push) constantly. lastTs is
  // the newest assistant/user message, so the detail card's "最新反馈" refreshes
  // even when the phase and tool name stayed the same.
  // Sessions carry their own usage now, so a per-session context reading must be
  // part of the signature — otherwise a row's numbers would only refresh when
  // some other field happened to change.
  const sSig = (s.sessions || []).map((x) => x.id + ':' + x.state + ':' + x.tool + ':' + (x.lastTs || 0)
    + ':' + (x.usage ? x.usage.tokens + '/' + x.usage.window : '')).join(',');
  return [s.state, s.tool, s.long, s.claude, s.hooked, s.termAlive, s.lastAction, s.error,
    s.shutdown, s.forced, uSig, aSig, sSig, s.procs].join('|');
}
let lastSig = '';

function json(res, obj, code) {
  const body = JSON.stringify(obj);
  res.writeHead(code || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function serveHtml(res) {
  let html;
  try { html = fs.readFileSync(HTML_FILE, 'utf8'); } catch {
    res.writeHead(500); res.end('pet.html missing'); return;
  }
  html = html.replace('__INIT_PAYLOAD__', safeJson(stateJson()));
  html = html.replace('__CONFIG_PAYLOAD__', safeJson(config));
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

function serveFile(res, name) {
  const safe = path.basename(name);
  const file = path.join(ROOT, safe);
  // statSync, not existsSync: `GET /gifs/` resolves to ROOT itself, and handing a
  // DIRECTORY to createReadStream emits EISDIR. With no 'error' listener that is an
  // unhandled 'error' event, i.e. the whole pet server dies — reachable from any
  // page that loads http://127.0.0.1:9876/gifs/ as an image.
  let st;
  try { st = fs.statSync(file); } catch { res.writeHead(404); res.end('not found'); return; }
  if (!st.isFile()) { res.writeHead(404); res.end('not found'); return; }
  const type = GIF_EXT[path.extname(safe).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  const stream = fs.createReadStream(file);
  // A read that fails after the headers are out (deleted mid-request, locked by AV)
  // would otherwise be another unhandled 'error' that takes the server down.
  stream.on('error', () => { try { res.destroy(); } catch {} });
  stream.pipe(res);
}

// SSE — one push per actual change instead of two polls a second.
const sseClients = new Set();
// If a window has connected once and then every stream goes away, the pet window
// is gone (closed normally, killed, or crashed). A short grace period covers an
// EventSource reconnect; after that the server has nobody to serve and exits,
// instead of lingering on port 9876 forever. Headless runs never open an SSE
// stream, so hadWindow stays false and they are unaffected.
const SSE_IDLE_EXIT_MS = 15000;
let hadWindow = false;
let lastSseAt = 0;
function sseGone(now) {
  return hadWindow && sseClients.size === 0 && lastSseAt > 0 && now - lastSseAt > SSE_IDLE_EXIT_MS;
}

function sseHandler(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  sseClients.add(res);
  hadWindow = true;
  lastSseAt = Date.now();
  windowSeenAt = Date.now();
  const s = stateJson();
  lastSig = stateSig(s);
  res.write('event: state\ndata: ' + JSON.stringify(s) + '\n\n');
  req.on('close', () => { sseClients.delete(res); lastSseAt = Date.now(); });
}

function broadcast(force) {
  if (!sseClients.size) { lastSig = ''; return; }
  const s = stateJson();
  const sig = stateSig(s);
  if (!force && sig === lastSig) return;
  lastSig = sig;
  windowSeenAt = Date.now();
  const frame = 'event: state\ndata: ' + JSON.stringify(s) + '\n\n';
  for (const c of sseClients) { try { c.write(frame); } catch { sseClients.delete(c); } }
}

setInterval(() => {
  for (const c of sseClients) { try { c.write(': hb\n\n'); } catch { sseClients.delete(c); } }
}, HEARTBEAT_MS);

// The pet page is same-origin (http://127.0.0.1:9876); hooks and curl send no
// Origin at all. Anything else is a drive-by from a web page.
function originAllowed(req) {
  const o = req.headers.origin;
  if (o !== undefined) {
    let host;
    try { host = new URL(o).host; } catch { return false; }
    if (ORIGINS.indexOf(host) === -1) return false;
  }
  const h = req.headers.host;
  if (h && ORIGINS.indexOf(h) === -1) return false;
  return true;
}

// Read a request body with a hard cap. cb(null) means "refused": the caller answers
// 4xx. It used to call req.destroy() on the way past the cap, which reset the socket
// mid-upload so the client saw a bare connection error instead of a status.
function readBody(req, limit, cb) {
  let body = '', over = false;
  req.on('data', (c) => {
    if (over) return;               // stop growing; keep draining so the peer can finish
    body += c;
    if (body.length > limit) { over = true; body = ''; }
  });
  req.on('end', () => cb(over ? null : body));
  req.on('error', () => { if (!over) cb(''); });
}

const server = http.createServer((req, res) => {
  let u;
  try { u = new URL(req.url, `http://${HOST}:${PORT}`); } catch { res.writeHead(400); res.end(); return; }
  const p = u.pathname;
  const q = u.searchParams;

  try {
    if (req.method === 'GET' && p === '/') return serveHtml(res);
    if (req.method === 'GET' && p === '/events') {
      if (!originAllowed(req)) { res.writeHead(403); res.end('forbidden'); return; }
      return sseHandler(req, res);
    }
    if (req.method === 'GET' && p === '/api/state') { windowSeenAt = Date.now(); return json(res, stateJson()); }
    // ?session=<id> is a one-off preview of one conversation's numbers; the live
    // panel reads whatever is pinned (or the newest session) with no parameter.
    if (req.method === 'GET' && p === '/api/usage') return json(res, usageSnapshot(q.get('session') || null));
    if (req.method === 'GET' && p === '/api/health') return json(res, { server: true, window: windowActive(), state: pet.state, shutdown: shuttingDown, hooked: hookEnabled });
    if (req.method === 'GET' && p === '/api/window') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(windowActive() ? '1' : '0'); return; }

    if (req.method === 'POST') {
      if (!originAllowed(req)) return json(res, { ok: false, error: 'forbidden' }, 403);

      if (p === '/event') {
        return readBody(req, 64 * 1024, (body) => {
          if (body === null) return json(res, { ok: false, error: 'body too large' }, 413);
          try { onHookEvent(JSON.parse(body || '{}'), Date.now()); } catch { /* ignore malformed */ }
          return json(res, { ok: true, state: pet.state });
        });
      }
      if (p === '/api/open') { psRun('open'); return json(res, { ok: true }); }
      if (p === '/api/focus') { psRun('focus', termPid); return json(res, { ok: true }); }
      if (p === '/api/terminal') {
        const a = q.get('act');
        const act = (a === 'restore' || a === 'toggle') ? a : 'min';
        psRun(act, termPid);
        return json(res, { ok: true });
      }
      if (p === '/api/config') {
        return readBody(req, 4096, (body) => {
          if (body === null) return json(res, { ok: false, error: 'body too large' }, 413);
          try {
            const c = JSON.parse(body || '{}');
            if (typeof c.theme === 'string') config.theme = c.theme;
            if (typeof c.fs === 'number') config.fs = Math.min(1.35, Math.max(0.85, c.fs));
            // Merged onto the live values, then clamped — a partial update from the
            // panel must not reset the thresholds it did not mention.
            if (c.usage && typeof c.usage === 'object') {
              config.usage = alerts.sanitize(Object.assign({}, config.usage, c.usage));
            }
            saveConfig();
            return json(res, { ok: true, config });
          } catch { return json(res, { ok: false }); }
        });
      }
      if (p === '/api/usage/session') {
        // Pin one conversation into "本次" (the usage page, the context strip and
        // the 7-day chart follow it), or go back to following the newest with
        // follow=1. Unknown ids are refused: a typo must not blank the panel.
        if (q.get('follow') === '1') {
          pinnedSession = null;
        } else {
          const sid = q.get('id') || '';
          const known = sid && ((ledger.sessions && ledger.sessions[sid])
            || (ledger.lastBySession && ledger.lastBySession[sid])
            || sessions.some((s) => s.id === sid));
          if (!known) return json(res, { ok: false, error: 'unknown session' }, 404);
          pinnedSession = sid;
          // The row list only covers the last 45s, so an older transcript that was
          // just pinned usually has no remembered title. Read its tail once and
          // remember it — otherwise the panel shows a bare uuid right after the
          // user clicked a named row.
          if (!sessionMeta.get(sid) || !sessionMeta.get(sid).title) {
            try {
              const hit = transcript.listTranscripts(PROJECTS_DIR)
                .find((f) => path.basename(f.path, '.jsonl') === sid);
              if (hit) {
                // The tail window is the same one the session list uses; a title
                // is written near the end of every turn, so it is always in it.
                const parsed = transcript.parseTail(transcript.readTail(hit.path, hit.size, transcript.SESSION_TAIL_BYTES));
                rememberSessions([{
                  id: sid,
                  title: parsed.title || promptTitle(parsed.prompt),
                  project: parsed.cwd ? path.basename(parsed.cwd) : '',
                  branch: parsed.branch || '',
                  mtime: hit.mtimeMs,
                }], Date.now());
              }
            } catch { /* naming is best effort */ }
          }
        }
        lastUsage = usageSnapshot();
        const ar = alerts.reduce(alertState, liveUsage(), Date.now(), config.usage);
        alertState = ar.state;
        currentAlerts = ar.alerts;
        broadcast(true);
        return json(res, { ok: true, pinned: pinnedSession, usage: lastUsage });
      }
      if (p === '/api/usage/rescan') {
        if (sweeping) return json(res, { ok: false, error: 'scan in progress' }, 409);
        resetLedger();
        return json(res, { ok: true });
      }
      if (p === '/api/debug') {
        if (q.has('cycle')) {
          const list = ['auto'].concat(st.STATES);
          const idx = list.indexOf(forced || 'auto');
          forced = list[(idx + 1) % list.length];
          if (forced === 'auto') forced = null;
        } else if (q.has('state')) {
          const s = q.get('state');
          // Only a real state name (or 'auto'/'') is accepted, so a typo cannot
          // leave `forced` holding a value the page has no animation for.
          forced = (s && st.STATES.indexOf(s) !== -1) ? s : null;
        } else {
          forced = forced ? null : 'thinking';
        }
        pet = st.reduce(pet, Object.assign({}, lastFacts, { now: Date.now(), forced }), CFG);
        broadcast(true);
        return json(res, { ok: true, forced });
      }
      if (p === '/api/exit') { beginShutdown(); return json(res, { ok: true }); }
      return json(res, { ok: false, error: 'not found' }, 404);
    }

    if (req.method === 'GET' && p.startsWith('/gifs/')) {
      return serveFile(res, p.slice('/gifs/'.length));
    }

    res.writeHead(404); res.end('not found');
  } catch (e) {
    try { res.writeHead(500); res.end('error'); } catch {}
  }
});

// A listen failure (EADDRINUSE — a second pet, or a stale server still holding the
// port) is emitted as an 'error' event; with no listener Node rethrows it and the
// process dies with a raw stack trace. Say something useful and leave cleanly.
server.on('error', (err) => {
  console.error('[pet] cannot listen on ' + HOST + ':' + PORT + ' — ' + (err && err.message ? err.message : err));
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[pet] listening on http://${HOST}:${PORT}`);
  // Warm the probe, but do NOT shut down on a dead pid here: a stale term.pid
  // from a previous run used to make a fresh pet-server exit before the window
  // could even connect (the "start failure" that looked random).
  updateProcesses(Date.now()).catch(() => {});
});
