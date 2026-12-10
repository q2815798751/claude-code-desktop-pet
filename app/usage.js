// CLAUDE.PET — token usage ledger.
//
// Claude Code writes `message.usage` on every assistant line:
//   input_tokens / output_tokens / cache_creation_input_tokens / cache_read_input_tokens
// That is the whole data source. No API call, no network, no extra dependency —
// just a read-only walk of ~/.claude/projects, the same tree transcript.js reads.
//
// THE ONE RULE: dedup by `message.id`.
// A single API response is appended as several consecutive lines (one per content
// block: thinking, text, tool_use), each carrying an IDENTICAL `usage` object.
// Measured on a real corpus: 4753 usage lines, 1722 distinct message ids — i.e.
// counting lines instead of messages over-reports by 2.76x. Don't.
//
// Scanning is incremental. Every file keeps a byte watermark (`read`) plus a small
// ring of recently seen ids, so a scan only ever parses the bytes appended since
// the last one. Steady state costs one readdir + N stat calls.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const transcript = require('./transcript');

const DEFAULT_DIR = path.join(os.homedir(), '.claude', 'projects');

// v2: per-session last turn + the zero-usage placeholder fix. Bumping the
// version discards an old ledger rather than migrating it — the ledger is a
// cache that can always be rebuilt by one (sliced) scan of the transcripts, and
// the old one recorded the zero-token placeholders described in parseLine.
const LEDGER_VERSION = 2;
const RECENT_IDS_MAX = 32;        // ring: covers the duplicate run straddling a scan boundary
const DAYS_KEEP = 60;             // day buckets retained in the ledger
const SESSIONS_KEEP = 20;         // session buckets retained
const MAX_FILE_BYTES = 200 * 1024 * 1024; // a transcript bigger than this is read from the tail only
const SPARK_DAYS = 7;
const RECENT_CALLS = 20;          // rolling window behind the cache-hit alert

// Context windows, longest prefix match. Only windows that are a FACT belong
// here: the whole current Claude 5 family is 1M, and 200k is the floor for the
// older ones. Getting this table wrong is not cosmetic — a 1M model listed at
// 200k turns a normal 269k reading into "100% full" and fires the context alert.
// A cfg.ctxWindow that differs from the default outranks this table (see
// windowFor); that is how a relay/proxy model gets its real window.
const DEFAULT_CTX_WINDOW = 200000;
const ONE_MILLION = 1000000;
const CONTEXT_WINDOWS = [
  ['claude-fable', ONE_MILLION],
  ['claude-mythos', ONE_MILLION],
  ['claude-opus-5', ONE_MILLION],
  ['claude-opus-4-8', ONE_MILLION],
  ['claude-opus-4-7', ONE_MILLION],
  ['claude-opus-4-6', ONE_MILLION],
  ['claude-sonnet-5', ONE_MILLION],
  ['claude-sonnet-4-6', ONE_MILLION],
  ['claude-haiku-5', ONE_MILLION],
  ['claude-opus', DEFAULT_CTX_WINDOW],
  ['claude-sonnet', DEFAULT_CTX_WINDOW],
  ['claude-haiku', DEFAULT_CTX_WINDOW],
];

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Compact token counts for a 320px panel. The page keeps its own copy (it is a
// static file with no imports); keep the two in step, same as TOOL_LABELS/TOOL_CN.
function fmtTok(n) {
  const v = Number(n) || 0;
  const trim = (s) => s.replace(/\.0$/, '');
  if (v < 1000) return String(Math.round(v));
  if (v < 1e6) return trim((v / 1000).toFixed(1)) + 'k';
  return trim((v / 1e6).toFixed(1)) + 'M';
}

function emptyAgg() { return { msgs: 0, in: 0, out: 0, cc: 0, cr: 0 }; }

function addAgg(a, r) {
  a.msgs++; a.in += r.in; a.out += r.out; a.cc += r.cc; a.cr += r.cr;
}

function subAgg(a, b) {
  if (!a || !b) return;
  a.msgs -= b.msgs; a.in -= b.in; a.out -= b.out; a.cc -= b.cc; a.cr -= b.cr;
}

function isZero(a) {
  return !a || (a.msgs === 0 && a.in === 0 && a.out === 0 && a.cc === 0 && a.cr === 0);
}

// Local calendar day of a timestamp — the user reads "today" in their own timezone.
function dayKey(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

// ---- line parsing -----------------------------------------------------------

// Most lines (user prompts, tool results, metadata) carry no usage at all, so the
// cheap substring test runs before JSON.parse and skips the majority of the corpus.
//
// A thinking-only content block is written BEFORE the block that carries the real
// numbers, and it repeats message.id with `input_tokens: 0, output_tokens: 0` and
// no cache fields. Those placeholders must not be recorded: dedup is "the first
// line with this id wins", so counting the placeholder also discards the real
// usage — which is exactly how the context meter sat at 0/1M while the session
// had hundreds of thousands of cached tokens.
function parseLine(line) {
  if (line.indexOf('"usage"') === -1) return null;
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  const msg = o.message;
  if (!msg || !msg.id || !msg.usage) return null;
  const u = msg.usage;
  const rec = {
    id: String(msg.id),
    ts: 0,
    model: String(msg.model || ''),
    in: num(u.input_tokens),
    out: num(u.output_tokens),
    cc: num(u.cache_creation_input_tokens),
    cr: num(u.cache_read_input_tokens),
  };
  if (!rec.in && !rec.out && !rec.cc && !rec.cr) return null;
  const ts = o.timestamp ? Date.parse(o.timestamp) : NaN;
  rec.ts = Number.isFinite(ts) ? ts : 0;
  return rec;
}

// ---- ledger -----------------------------------------------------------------

function newFileRec(e) {
  return {
    size: e.size,
    mtimeMs: e.mtimeMs,
    read: 0,                    // byte watermark: everything before this is counted
    recentIds: [],              // ring of ids already counted, for cross-scan dedup
    session: path.basename(e.path, '.jsonl'),
    agg: emptyAgg(),
    days: {},                   // per-day slice of this file, so a reset can subtract
    sessions: {},               // per-session slice of this file
  };
}

function createLedger() {
  return {
    v: LEDGER_VERSION,
    files: {},
    total: emptyAgg(),
    days: {},
    sessions: {},
    recent: [],                 // last RECENT_CALLS records, for the cache-hit alert
    lastTurn: null,             // { in, out, cc, cr, ts, model, file } — newest call anywhere
    lastBySession: {},          // session id -> its newest call, so "本次" context is per-session
    at: 0,
  };
}

function loadLedger(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.v === LEDGER_VERSION && raw.files && raw.total) {
      return Object.assign(createLedger(), raw);
    }
  } catch { /* missing or corrupt: start from zero */ }
  return createLedger();
}

// Atomic: a half-written ledger would be indistinguishable from a corrupt one.
function saveLedger(file, ledger) {
  try {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(ledger), 'utf8');
    fs.renameSync(tmp, file);
  } catch { /* never fatal — the ledger is a cache, not the source of truth */ }
}

// Drop a file's contribution before recounting it. Every rollup the file fed is
// unwound by exactly what it added, so the totals stay exact without a full rescan.
function forgetFile(ledger, frec) {
  subAgg(ledger.total, frec.agg);
  for (const [d, a] of Object.entries(frec.days)) {
    subAgg(ledger.days[d], a);
    if (isZero(ledger.days[d])) delete ledger.days[d];
  }
  for (const [s, a] of Object.entries(frec.sessions)) {
    subAgg(ledger.sessions[s], a);
    if (isZero(ledger.sessions[s])) delete ledger.sessions[s];
  }
  if (ledger.lastTurn && ledger.lastTurn.file === frec.session) ledger.lastTurn = null;
  // The per-session last call belongs to this transcript (session id == basename),
  // so it goes with it. Without this, deleting a project would leave a stale
  // context reading pointing at a conversation that no longer exists.
  if (ledger.lastBySession) delete ledger.lastBySession[frec.session];
  // Recent records carry their origin so a rewritten file drops only its own.
  ledger.recent = (ledger.recent || []).filter((r) => r.f !== frec.session);
}

function bucket(map, key) {
  if (!map[key]) map[key] = emptyAgg();
  return map[key];
}

// Is this path provably gone? A missing listing is NOT evidence: readdir returns
// [] both when the projects tree is genuinely empty and when it could not be read
// (EACCES, EBUSY, a profile switch, a sandbox). Treating the two the same used to
// unwind every rollup and zero the usage panel, then re-scan the whole corpus. So
// ask the filesystem about the specific path, and only a definite ENOENT counts —
// anything else (still there, permissions, unknown) keeps the entry.
function goneFromDisk(p) {
  try { fs.statSync(p); return false; }
  catch (e) { return !!e && e.code === 'ENOENT'; }
}

function record(ledger, frec, r) {
  addAgg(frec.agg, r);
  addAgg(ledger.total, r);
  addAgg(bucket(frec.days, dayKey(r.ts)), r);
  addAgg(bucket(ledger.days, dayKey(r.ts)), r);
  addAgg(bucket(frec.sessions, frec.session), r);
  addAgg(bucket(ledger.sessions, frec.session), r);
  const recent = ledger.recent || (ledger.recent = []);
  recent.push({ f: frec.session, in: r.in, out: r.out, cc: r.cc, cr: r.cr });
  while (recent.length > RECENT_CALLS) recent.shift();

  const turn = { in: r.in, out: r.out, cc: r.cc, cr: r.cr, ts: r.ts, model: r.model, file: frec.session };
  if (!ledger.lastTurn || r.ts >= ledger.lastTurn.ts) ledger.lastTurn = turn;
  if (!ledger.lastBySession) ledger.lastBySession = {};
  const prev = ledger.lastBySession[frec.session];
  if (!prev || r.ts >= prev.ts) ledger.lastBySession[frec.session] = turn;
}

// One session's usage on one calendar day. A transcript file IS a session (the
// file name is the session id), and the incremental scan already keeps a per-day
// slice of every file — so this needs no new ledger field and no ledger rebuild.
// Older ledgers written before this existed still work: `days` has always been
// there. Summed across files defensively, in case an id is ever split.
function sessionDayAgg(ledger, sid, day) {
  let acc = null;
  for (const frec of Object.values(ledger.files || {})) {
    if (frec.session !== sid) continue;
    const d = frec.days && frec.days[day];
    if (!d) continue;
    if (!acc) acc = emptyAgg();
    addAgg(acc, d);
  }
  return acc;
}

function readRange(file, from, to) {
  const len = to - from;
  if (len <= 0) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, from);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

// Ingest a byte range, stopping at the last newline: a transcript is appended to
// live, so the tail is routinely a half-written line. The watermark must not move
// past it or that line would never be counted.
function ingest(ledger, frec, text) {
  const nl = text.lastIndexOf('\n');
  if (nl < 0) return 0;                 // not one complete line yet
  const lines = text.slice(0, nl + 1).split('\n');
  let lastId = '';                      // batch-local: duplicate runs are consecutive
  for (const line of lines) {
    if (!line) continue;
    const r = parseLine(line);
    if (!r) continue;
    if (r.id === lastId) continue;
    if (frec.recentIds.indexOf(r.id) !== -1) continue;
    lastId = r.id;
    frec.recentIds.push(r.id);
    if (frec.recentIds.length > RECENT_IDS_MAX) frec.recentIds.shift();
    record(ledger, frec, r);
  }
  return nl + 1;
}

function scanOne(ledger, e) {
  let frec = ledger.files[e.path];
  if (!frec) frec = ledger.files[e.path] = newFileRec(e);

  // Shrunk -> the file was rewritten (not appended to). Unwind and recount.
  if (e.size < frec.read) {
    forgetFile(ledger, frec);
    frec = ledger.files[e.path] = newFileRec(e);
  }

  const unchanged = frec._stat && frec._stat.size === e.size && frec._stat.mtimeMs === e.mtimeMs;
  if (unchanged) return false;
  const firstEver = frec.read === 0 && !frec.agg.msgs;

  let changed = false;
  if (e.size > frec.read) {
    // An oversized transcript (never seen here, but don't hang on one) is read
    // from the tail; the partial first line simply fails to parse and is skipped.
    let from = frec.read;
    if (firstEver && e.size > MAX_FILE_BYTES) from = e.size - MAX_FILE_BYTES;
    const text = readRange(e.path, from, e.size);
    const consumed = ingest(ledger, frec, text);
    frec.read = from + consumed;
    changed = consumed > 0;
  }
  frec._stat = { size: e.size, mtimeMs: e.mtimeMs };
  return changed;
}

function prune(ledger) {
  const days = Object.keys(ledger.days).sort();
  while (days.length > DAYS_KEEP) delete ledger.days[days.shift()];

  const sess = Object.entries(ledger.sessions);
  if (sess.length > SESSIONS_KEEP) {
    // Sessions carry no timestamp of their own; use the newest file that wrote to
    // each one, falling back to insertion order for a session with no file left.
    const lastAt = {};
    for (const f of Object.values(ledger.files)) {
      if (!f._stat) continue;
      lastAt[f.session] = Math.max(lastAt[f.session] || 0, f._stat.mtimeMs);
    }
    sess.sort((a, b) => (lastAt[a[0]] || 0) - (lastAt[b[0]] || 0));
    while (sess.length > SESSIONS_KEEP) {
      const id = sess.shift()[0];
      delete ledger.sessions[id];
      if (ledger.lastBySession) delete ledger.lastBySession[id];
    }
  }
}

// A stepping scanner: the caller decides how long each slice may block for, so the
// first (full) pass can be spread across several event-loop turns instead of
// stalling the 500ms tick. Subsequent passes finish in the first slice.
function createScanner(opts) {
  const dir = (opts && opts.dir) || DEFAULT_DIR;
  const ledger = (opts && opts.ledger) || createLedger();
  let queue = null, i = 0;

  function step(budgetMs) {
    const t0 = Date.now();
    if (!queue) {
      queue = transcript.listTranscripts(dir);
      // Whole directories disappear when a project is cleaned up; drop their bytes.
      // But only when the file is actually gone — a listing that merely came back
      // short must not be read as "everything was deleted" (see goneFromDisk).
      const alive = new Set(queue.map((e) => e.path));
      for (const [p, frec] of Object.entries(ledger.files)) {
        if (!alive.has(p) && goneFromDisk(p)) { forgetFile(ledger, frec); delete ledger.files[p]; }
      }
      i = 0;
    }
    const total = queue.length;
    let changed = false;
    while (i < queue.length) {
      if (scanOne(ledger, queue[i++])) changed = true;
      if (Date.now() - t0 >= budgetMs) break;
    }
    const done = i >= queue.length;
    if (done) { prune(ledger); ledger.at = Date.now(); queue = null; i = 0; }
    return { done, changed, processed: done ? total : i, total };
  }

  return { step, ledger, dir };
}

// ---- snapshot ---------------------------------------------------------------

function hitPct(a) {
  const denom = a.cr + a.cc + a.in;
  if (!denom) return null;
  return Math.round((a.cr / denom) * 100);
}

function bucketOut(a) {
  return {
    in: a.in, out: a.out, cc: a.cc, cr: a.cr, msgs: a.msgs,
    input: a.in + a.cc + a.cr,   // everything actually sent to the model
    hit: hitPct(a),
  };
}

// `[1m]` in a model id is Claude Code's marker that the 1M beta is on — the model
// may be a relay alias with no table entry at all, so honour the marker first.
function windowFor(model, fallback) {
  const raw = String(model || '').toLowerCase();
  const m = raw.replace(/\[1m\]/g, '');
  // An explicit non-default cfg.ctxWindow is a statement about THIS machine's
  // relay/plan (e.g. a 1M proxy model). It used to be ignored for every model
  // named in the table, so "ctxWindow: 1048576" silently kept computing against
  // 200k and reported a normal 269k session as 100% full.
  const cfgWin = Number(fallback);
  if (Number.isFinite(cfgWin) && cfgWin > 0 && cfgWin !== DEFAULT_CTX_WINDOW) return cfgWin;
  if (raw.indexOf('[1m]') !== -1) return ONE_MILLION;
  for (const [prefix, size] of CONTEXT_WINDOWS) if (m.startsWith(prefix)) return size;
  return Number.isFinite(cfgWin) && cfgWin > 0 ? cfgWin : DEFAULT_CTX_WINDOW;
}

// `session` is the transcript the pet is currently watching, so "本次" means the
// same session the panel is reporting on — not merely the last file to be written.
//
// No session (nothing running, or only stale transcripts on disk) means there is
// no context to report. Falling back to the global last turn made the panel show
// an arbitrary old conversation's reading — reliably yesterday's biggest one, at
// the top of every morning — and that is what the "context is full on first open"
// report was: a stale session plus a 200k window on a 1M model.
function snapshot(ledger, opts) {
  const cfg = (opts && opts.cfg) || {};
  const sessionId = (opts && opts.session) || null;
  // "本次" must describe the session the panel is watching. Using the global last
  // turn here was the other half of the wrong-context bug: with several terminals
  // open, the newest file to be written is not necessarily the one on screen.
  const last = sessionId
    ? ((ledger.lastBySession && ledger.lastBySession[sessionId]) || null)
    : null;

  const ctxTokens = last ? last.in + last.cc + last.cr + last.out : 0;
  // The window is what the model actually has; it is never widened to fit a
  // reading. The old code raised the denominator to the measurement so the bar
  // could not exceed 100% — which quietly turned "1M model, 269k used" into
  // "269k / 269k, 100% full". An over-window reading now says so: `over` is set
  // and the percentage is capped at 100, the numbers stay honest.
  const win = windowFor(last && last.model, cfg.ctxWindow || DEFAULT_CTX_WINDOW);
  const over = ctxTokens > win;

  const day = dayKey((opts && opts.now) || Date.now());
  const spark = [];
  const base = (opts && opts.now) || Date.now();
  // The chart follows the conversation only when the CALLER says it is pinned.
  // Merely having a session selected is the normal state (there is always a
  // "current" one); switching the chart on that turned the page's "近 7 天用量"
  // into one conversation's totals without anything telling the user.
  const bySession = !!(opts && opts.chartSession) && !!sessionId;
  for (let k = SPARK_DAYS - 1; k >= 0; k--) {
    const key = dayKey(base - k * 86400000);
    const a = bySession ? sessionDayAgg(ledger, sessionId, key) : ledger.days[key];
    spark.push({ day: key, tokens: a ? a.in + a.out + a.cc + a.cr : 0 });
  }

  const empty = emptyAgg();
  const recentAgg = emptyAgg();
  for (const r of ledger.recent || []) addAgg(recentAgg, r);

  return {
    ready: !!(opts && opts.ready),
    model: (last && last.model) || (ledger.lastTurn && ledger.lastTurn.model) || '',
    session: bucketOut((sessionId && ledger.sessions[sessionId]) || empty),
    // Day/heavy and the today tab stay machine-wide even while a session is
    // pinned: "今日" is about the day, and pinning a conversation must not
    // rewrite what the alert engine measures. The chart is the one thing that
    // follows the selection, because a 7-day chart of one conversation is the
    // question the click asked.
    today: bucketOut(ledger.days[day] || empty),
    total: bucketOut(ledger.total),
    // The last call of the session on screen, for the same reason as the context
    // reading above: "本次输出" must not be another terminal's last turn.
    lastTurn: last
      ? { in: last.in, out: last.out, cc: last.cc, cr: last.cr, ts: last.ts }
      : null,
    recent: bucketOut(recentAgg),
    ctx: {
      tokens: ctxTokens,
      window: win,
      pct: win ? Math.min(100, Math.round((ctxTokens / win) * 100)) : 0,
      over,
    },
    spark,
    at: ledger.at,
  };
}

module.exports = {
  DEFAULT_DIR, LEDGER_VERSION, SPARK_DAYS, RECENT_IDS_MAX, MAX_FILE_BYTES,
  DEFAULT_CTX_WINDOW, ONE_MILLION, CONTEXT_WINDOWS,
  emptyAgg, addAgg, dayKey, hitPct, fmtTok, windowFor, sessionDayAgg,
  parseLine, ingest, scanOne, createLedger, loadLedger, saveLedger,
  createScanner, snapshot, goneFromDisk,
};
