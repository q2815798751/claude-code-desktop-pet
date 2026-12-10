// node --test app/usage.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const U = require('./usage');

const T0 = 1700000000000;
const iso = (ms) => new Date(ms).toISOString();
const U_ = (i, o, cc, cr) => ({
  input_tokens: i, output_tokens: o,
  cache_creation_input_tokens: cc || 0, cache_read_input_tokens: cr || 0,
});

// One assistant line. Claude Code writes several of these per API response — one
// per content block — all sharing message.id and all carrying the same usage.
function line(ms, id, u, model) {
  return JSON.stringify({
    type: 'assistant', timestamp: iso(ms), sessionId: 'sess-a',
    message: {
      id, model: model || 'claude-sonnet-5', role: 'assistant',
      content: [{ type: 'text', text: 'x' }], usage: u,
    },
  });
}
const noise = (ms) => JSON.stringify({ type: 'user', timestamp: iso(ms), message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } });

function tmpDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-u-'));
  fs.mkdirSync(path.join(root, 'proj'));
  return { dir: root, file: path.join(root, 'proj', 'sess-a.jsonl') };
}
function scan(dir, ledger, opts) {
  const s = U.createScanner(Object.assign({ dir, ledger }, opts));
  let r;
  do { r = s.step(1000); } while (!r.done);
  return ledger;
}
const agg = (ledger, key) => ledger.sessions[key];

// ---- the 2.76x bug -----------------------------------------------------------

test('parseLine: a usage line is read into a record', () => {
  const r = U.parseLine(line(T0, 'm1', U_(100, 20, 5, 7)));
  assert.equal(r.id, 'm1');
  assert.equal(r.in, 100);
  assert.equal(r.out, 20);
  assert.equal(r.cc, 5);
  assert.equal(r.cr, 7);
  assert.equal(r.ts, T0);
  assert.equal(r.model, 'claude-sonnet-5');
});

test('parseLine: lines with no usage are skipped without parsing', () => {
  assert.equal(U.parseLine(noise(T0)), null);
  assert.equal(U.parseLine('{"type":"summary","summary":"x"}'), null);
  assert.equal(U.parseLine('not json at all'), null);
});

// The bug this file exists to prevent: one API response = 2..4 identical lines.
// Counting lines instead of message.id over-reports by 2.76x on a real corpus.
test('dedup: one message.id written 4 times counts once', () => {
  const { dir, file } = tmpDir();
  const u = U_(26436, 501);
  fs.writeFileSync(file, [
    line(T0, 'dup', u), line(T0 + 30, 'dup', u), line(T0 + 60, 'dup', u), line(T0 + 90, 'dup', u),
  ].join('\n') + '\n');

  const ledger = scan(dir, U.createLedger());
  assert.equal(ledger.total.msgs, 1);
  assert.equal(ledger.total.in, 26436);
  assert.equal(ledger.total.out, 501);
});

test('dedup: a duplicate run straddling two scans still counts once', () => {
  const { dir, file } = tmpDir();
  const u = U_(1000, 100);
  const ledger = U.createLedger();

  fs.writeFileSync(file, line(T0, 'x', u) + '\n');
  scan(dir, ledger);
  // the same response continues into the next scan
  fs.appendFileSync(file, line(T0 + 50, 'x', u) + '\n' + line(T0 + 80, 'x', u) + '\n');
  scan(dir, ledger);

  assert.equal(ledger.total.msgs, 1);
  assert.equal(ledger.total.in, 1000);
});

test('parseLine: a zero-token thinking placeholder is skipped', () => {
  // Claude Code writes the thinking block first with the same message.id and an
  // all-zero usage object; the block with the real numbers follows. Recording
  // the placeholder made dedup throw away the real call and pinned context at 0.
  assert.equal(U.parseLine(line(T0, 'm1', U_(0, 0), 'deepseek/x')), null);
  assert.ok(U.parseLine(line(T0 + 800, 'm1', U_(624, 410, 0, 178560), 'deepseek/x')));
});

test('dedup: placeholder + real usage of the same id counts the real one', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, [
    line(T0, 'm1', U_(0, 0)),
    line(T0 + 800, 'm1', U_(624, 410, 0, 178560)),
  ].join('\n') + '\n');
  const ledger = scan(dir, U.createLedger());
  assert.equal(ledger.total.msgs, 1);
  assert.equal(ledger.total.in, 624);
  assert.equal(ledger.total.out, 410);
  assert.equal(ledger.total.cr, 178560);
  assert.equal(ledger.lastTurn.in, 624, 'the last turn must be the real call');
  assert.equal(ledger.lastBySession['sess-a'].cr, 178560);
});

test('dedup: distinct messages all count', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, [
    line(T0, 'a', U_(10, 1)), line(T0 + 1, 'b', U_(20, 2)), line(T0 + 2, 'c', U_(30, 3)),
  ].join('\n') + '\n');
  const ledger = scan(dir, U.createLedger());
  assert.equal(ledger.total.msgs, 3);
  assert.equal(ledger.total.in, 60);
  assert.equal(ledger.total.out, 6);
});

// ---- incremental ------------------------------------------------------------

test('incremental: appending in two scans equals one full scan', () => {
  const a = tmpDir(), b = tmpDir();
  const rows = [];
  for (let i = 0; i < 12; i++) rows.push(line(T0 + i * 100, 'm' + i, U_(100 + i, 10 + i, 1, 2)));

  fs.writeFileSync(a.file, rows.join('\n') + '\n');
  const full = scan(a.dir, U.createLedger());

  const led = U.createLedger();
  fs.writeFileSync(b.file, rows.slice(0, 5).join('\n') + '\n');
  scan(b.dir, led);
  fs.appendFileSync(b.file, rows.slice(5).join('\n') + '\n');
  scan(b.dir, led);

  assert.deepEqual(led.total, full.total);
  assert.equal(led.total.msgs, 12);
});

test('incremental: a half-written trailing line is not counted, and is not skipped later', () => {
  const { dir, file } = tmpDir();
  const whole = line(T0, 'm1', U_(11, 1));
  fs.writeFileSync(file, whole + '\n' + whole.slice(0, 20));   // partial, no newline
  const ledger = U.createLedger();

  scan(dir, ledger);
  assert.equal(ledger.total.msgs, 1, 'only the complete line counts');

  // the writer finishes the line
  fs.writeFileSync(file, whole + '\n' + line(T0 + 5, 'm2', U_(22, 2)) + '\n');
  scan(dir, ledger);
  assert.equal(ledger.total.msgs, 2, 'the completed line is picked up, not lost');
});

test('incremental: an unchanged file is skipped entirely', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, line(T0, 'm1', U_(5, 1)) + '\n');
  const ledger = U.createLedger();
  scan(dir, ledger);
  const readAfterFirst = ledger.files[file].read;
  const r2 = scan(dir, ledger);
  assert.equal(ledger.files[file].read, readAfterFirst);
  assert.equal(ledger.total.msgs, 1);
});

// A transcript that shrinks was rewritten, not appended to — its old bytes must be
// unwound from every rollup before the new ones are counted.
test('truncation: a shrunk file is recounted, not double counted', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, [
    line(T0, 'm1', U_(100, 10)), line(T0 + 1, 'm2', U_(200, 20)), line(T0 + 2, 'm3', U_(300, 30)),
  ].join('\n') + '\n');
  const ledger = U.createLedger();
  scan(dir, ledger);
  assert.equal(ledger.total.in, 600);

  fs.writeFileSync(file, line(T0, 'm1', U_(100, 10)) + '\n');   // rewritten, shorter
  scan(dir, ledger);

  assert.equal(ledger.total.msgs, 1);
  assert.equal(ledger.total.in, 100);
  assert.equal(agg(ledger, 'sess-a').in, 100, 'the session rollup is unwound too');
});

test('lifecycle: a deleted transcript is dropped from the ledger', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, line(T0, 'm1', U_(100, 10)) + '\n');
  const ledger = U.createLedger();
  scan(dir, ledger);
  assert.equal(ledger.total.in, 100);

  fs.unlinkSync(file);
  scan(dir, ledger);
  assert.equal(ledger.total.in, 0);
  assert.deepEqual(Object.keys(ledger.files), []);
});

// ---- a listing that came back empty is not a corpus that was deleted --------
// listTranscripts() returns [] both when the projects tree is genuinely empty and
// when readdir threw. Reading that as "every transcript is gone" unwound every
// rollup (the panel flashed 0) and forced a full re-scan on a transient EACCES /
// EBUSY / profile switch. Only a file that is provably absent may be dropped.

test('lifecycle: an unreadable projects tree keeps the ledger', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, line(T0, 'm1', U_(100, 10)) + '\n');
  const ledger = U.createLedger();
  scan(dir, ledger);
  assert.equal(ledger.total.in, 100);

  // readdir on a *file* throws (ENOTDIR): the listing comes back empty while the
  // transcript is still sitting on disk.
  scan(file, ledger);
  assert.equal(ledger.total.in, 100, 'a failed listing must not wipe the ledger');
  assert.ok(ledger.files[file], 'the file entry survives');
  assert.equal(agg(ledger, 'sess-a').in, 100, 'the session rollup survives too');
});

test('lifecycle: an empty projects tree keeps the ledger', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, line(T0, 'm1', U_(100, 10)) + '\n');
  const ledger = U.createLedger();
  scan(dir, ledger);
  assert.equal(ledger.total.in, 100);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-u-empty-'));
  scan(empty, ledger);
  assert.equal(ledger.total.in, 100, 'an empty tree is not proof of deletion');
  assert.ok(ledger.files[file]);
});

test('lifecycle: a file that is provably gone is still dropped from a bad tree', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, line(T0, 'm1', U_(100, 10)) + '\n');
  const ledger = U.createLedger();
  scan(dir, ledger);
  assert.equal(ledger.total.in, 100);

  // Both signals at once: the tree cannot be listed AND the file is really gone.
  fs.unlinkSync(file);
  scan(file, ledger);
  assert.equal(ledger.total.in, 0, 'a definite ENOENT still drops the file');
  assert.deepEqual(Object.keys(ledger.files), []);
});

test('goneFromDisk: only a definite ENOENT counts as gone', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, 'x');
  assert.equal(U.goneFromDisk(file), false);
  assert.equal(U.goneFromDisk(path.join(dir, 'nope.jsonl')), true);
  // A directory that exists is not gone, even though it is not a transcript.
  assert.equal(U.goneFromDisk(dir), false);
});

test('scanner: a tiny budget still finishes, one slice at a time', () => {
  const { dir, file } = tmpDir();
  const rows = [];
  for (let i = 0; i < 40; i++) rows.push(line(T0 + i, 'm' + i, U_(10, 1)));
  fs.writeFileSync(file, rows.join('\n') + '\n');

  const s = U.createScanner({ dir, ledger: U.createLedger() });
  let steps = 0, r;
  do { r = s.step(0); steps++; } while (!r.done && steps < 100);
  assert.ok(r.done);
  assert.ok(steps >= 1);
  assert.equal(s.ledger.total.msgs, 40);
});

// ---- rollups ----------------------------------------------------------------

test('day buckets follow the local calendar day', () => {
  const { dir, file } = tmpDir();
  const d1 = new Date(2026, 8, 13, 23, 30).getTime();
  const d2 = new Date(2026, 8, 14, 0, 30).getTime();
  fs.writeFileSync(file, [line(d1, 'a', U_(10, 1)), line(d2, 'b', U_(20, 2))].join('\n') + '\n');

  const ledger = scan(dir, U.createLedger());
  assert.equal(ledger.days['2026-09-13'].in, 10);
  assert.equal(ledger.days['2026-09-14'].in, 20);
});

test('dayKey: zero padding', () => {
  assert.equal(U.dayKey(new Date(2026, 0, 5, 12).getTime()), '2026-01-05');
});

test('recent window is capped at the last 20 calls', () => {
  const { dir, file } = tmpDir();
  const rows = [];
  for (let i = 0; i < 30; i++) rows.push(line(T0 + i, 'm' + i, U_(1, 1)));
  fs.writeFileSync(file, rows.join('\n') + '\n');
  const ledger = scan(dir, U.createLedger());
  assert.equal(ledger.recent.length, 20);
});

// ---- snapshot ---------------------------------------------------------------

test('snapshot: the context reading is the last turn, not a running total', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, [
    line(T0, 'a', U_(10, 1), 'claude-sonnet-4-5'),   // 200k model: the historical default
    line(T0 + 1, 'b', U_(100, 50, 20, 3000), 'claude-sonnet-4-5'),   // last turn: 100+20+3000 in, 50 out
  ].join('\n') + '\n');
  const ledger = scan(dir, U.createLedger());
  const s = U.snapshot(ledger, { session: 'sess-a', now: T0 + 2, ready: true });

  assert.equal(s.ctx.tokens, 3170);
  assert.equal(s.ctx.window, 200000);
  assert.equal(s.ctx.pct, 2);
  assert.equal(s.total.in, 110);
  assert.equal(s.session.msgs, 2);
});

test('snapshot: context follows the SELECTED session, not the newest file', () => {
  const { dir, file } = tmpDir();
  const other = path.join(path.dirname(file), 'sess-b.jsonl');
  // sess-b is written later and has a huge turn; sess-a stays small.
  fs.writeFileSync(file, line(T0, 'a1', U_(100, 10)) + '\n');
  fs.writeFileSync(other, line(T0 + 5000, 'b1', U_(9000, 100, 0, 80000)) + '\n');
  const ledger = scan(dir, U.createLedger());

  const a = U.snapshot(ledger, { session: 'sess-a', now: T0 + 6000, ready: true });
  assert.equal(a.ctx.tokens, 110, 'sess-a context must be its own last turn');
  const b = U.snapshot(ledger, { session: 'sess-b', now: T0 + 6000, ready: true });
  assert.equal(b.ctx.tokens, 89100);
  // Unknown/new session must not borrow another conversation's context.
  const c = U.snapshot(ledger, { session: 'sess-new', now: T0 + 6000, ready: true });
  assert.equal(c.ctx.tokens, 0);
});

// A reading beyond the window (proxy model, a wrong setting) must clamp at 100%
// and be FLAGGED — not silently re-denominate. Widening the window to the
// measurement turned "1M model, 269k used" into "269k / 269k, 100% full" and fired
// the context alert on every first open of the day.
test('snapshot: an over-window reading clamps at 100% and sets `over`, keeping the real window', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, line(T0, 'a', U_(10, 500000), 'claude-sonnet-4-5') + '\n');
  const ledger = scan(dir, U.createLedger());
  const s = U.snapshot(ledger, { session: 'sess-a', now: T0 + 1, ready: true });
  assert.equal(s.ctx.window, 200000, 'the window is what the model has, not what was used');
  assert.equal(s.ctx.pct, 100);
  assert.equal(s.ctx.over, true);

  // ...and an in-window reading is not flagged.
  const { dir: d2, file: f2 } = tmpDir();
  fs.writeFileSync(f2, line(T0, 'a', U_(10, 1000), 'claude-sonnet-4-5') + '\n');
  const l2 = scan(d2, U.createLedger());
  const s2 = U.snapshot(l2, { session: 'sess-a', now: T0 + 1, ready: true });
  assert.equal(s2.ctx.over, false);
});

// The 1M-only rule: a 269k turn on a 1M model is 27%, not "full". This is the
// exact reading that was reported as 上下文已满 on first open.
test('windowFor: the current Claude 5 family is 1M', () => {
  assert.equal(U.windowFor('claude-opus-5', U.DEFAULT_CTX_WINDOW), 1000000);
  assert.equal(U.windowFor('claude-opus-5[1m]', U.DEFAULT_CTX_WINDOW), 1000000);
  assert.equal(U.windowFor('claude-opus-5-5', U.DEFAULT_CTX_WINDOW), 1000000);
  assert.equal(U.windowFor('claude-sonnet-5-5', U.DEFAULT_CTX_WINDOW), 1000000);
  assert.equal(U.windowFor('claude-sonnet-5', U.DEFAULT_CTX_WINDOW), 1000000);
  assert.equal(U.windowFor('claude-haiku-5-5', U.DEFAULT_CTX_WINDOW), 1000000);
  assert.equal(U.windowFor('claude-fable-5-2', U.DEFAULT_CTX_WINDOW), 1000000);
  assert.equal(U.windowFor('deepseek-v4.1-flash[1m]', U.DEFAULT_CTX_WINDOW), 1000000);
  // longer prefixes must win over shorter ones
  assert.equal(U.windowFor('claude-opus-4-5', U.DEFAULT_CTX_WINDOW), 200000);
  assert.equal(U.windowFor('claude-haiku-4-5', U.DEFAULT_CTX_WINDOW), 200000);
  // a relay model with no marker falls back to the configured default
  assert.equal(U.windowFor('deepseek-v4.1-flash', 1048576), 1048576);
});

// config.json's ctxWindow is the machine's own statement about its relay/plan and
// must outrank the built-in table — the old code ignored it for every known model,
// so "ctxWindow: 1048576" kept measuring against 200k.
test('windowFor: a non-default configured window overrides the model table', () => {
  assert.equal(U.windowFor('claude-opus-5', 1048576), 1048576);
  assert.equal(U.windowFor('claude-sonnet-5', 400000), 400000);
  // the design default (identical to the table's floor) does not override
  assert.equal(U.windowFor('claude-opus-5', 200000), 1000000);
  // ...but it is still the fallback for an unknown model
  assert.equal(U.windowFor('relay-model', 200000), 200000);
});

// A 269k reading on claude-opus-5 is the reported symptom; pin the arithmetic.
test('snapshot: 269k on claude-opus-5 is 27% of 1M, never 100%', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, line(T0, 'a', U_(0, 0, 0, 269362), 'claude-opus-5') + '\n');
  const ledger = scan(dir, U.createLedger());
  const s = U.snapshot(ledger, { session: 'sess-a', now: T0 + 1, ready: true });
  assert.equal(s.ctx.window, 1000000);
  assert.equal(s.ctx.pct, 27);
  assert.equal(s.ctx.over, false);
});

// With no session selected there is no context to report. Borrowing the global
// last turn is what made a morning start show an arbitrary old conversation.
test('snapshot: no session means no context, not the global last turn', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, line(T0, 'a', U_(0, 0, 0, 269362), 'claude-opus-5') + '\n');
  const ledger = scan(dir, U.createLedger());
  const s = U.snapshot(ledger, { session: null, now: T0 + 1, ready: true });
  assert.equal(s.ctx.tokens, 0);
  assert.equal(s.ctx.pct, 0);
  assert.equal(s.lastTurn, null, '“本次输出” must not be another session’s turn');
});

test('snapshot: cache hit rate and the input total', () => {
  const { dir, file } = tmpDir();
  fs.writeFileSync(file, line(T0, 'a', U_(100, 10, 100, 800)) + '\n');
  const ledger = scan(dir, U.createLedger());
  const s = U.snapshot(ledger, { session: 'sess-a', now: T0 + 1, ready: true });
  assert.equal(s.session.input, 1000);
  assert.equal(s.session.hit, 80);
});

test('snapshot: an empty ledger reports zeroes, not NaN', () => {
  const s = U.snapshot(U.createLedger(), { session: 'nope', now: T0, ready: false });
  assert.equal(s.ctx.tokens, 0);
  assert.equal(s.ctx.pct, 0);
  assert.equal(s.total.in, 0);
  assert.equal(s.session.hit, null);
  assert.equal(s.spark.length, U.SPARK_DAYS);
  assert.equal(s.ready, false);
});

test('snapshot: the seven day spark ends on today', () => {
  const { dir, file } = tmpDir();
  const now = new Date(2026, 8, 14, 12).getTime();
  const today = new Date(2026, 8, 14, 9).getTime();
  fs.writeFileSync(file, line(today, 'a', U_(700, 300)) + '\n');
  const ledger = scan(dir, U.createLedger());
  const s = U.snapshot(ledger, { session: 'sess-a', now, ready: true });
  assert.equal(s.spark.length, 7);
  assert.equal(s.spark[6].day, '2026-09-14');
  assert.equal(s.spark[6].tokens, 1000);
  assert.equal(s.spark[5].tokens, 0);
});

// ---- persistence ------------------------------------------------------------

test('ledger: round-trips through disk', () => {
  const { dir, file } = tmpDir();
  const ledFile = path.join(dir, 'usage.json');
  fs.writeFileSync(file, line(T0, 'a', U_(10, 1)) + '\n');
  const ledger = scan(dir, U.createLedger());
  U.saveLedger(ledFile, ledger);

  const back = U.loadLedger(ledFile);
  assert.equal(back.total.in, 10);
  assert.ok(back.files[file]);

  // and a reloaded ledger keeps incrementing instead of restarting
  fs.appendFileSync(file, line(T0 + 1, 'b', U_(5, 1)) + '\n');
  scan(dir, back);
  assert.equal(back.total.in, 15);
  assert.equal(back.total.msgs, 2);
});

test('ledger: a corrupt file falls back to an empty ledger', () => {
  const { dir } = tmpDir();
  const ledFile = path.join(dir, 'usage.json');
  fs.writeFileSync(ledFile, '{ not json');
  assert.equal(U.loadLedger(ledFile).total.in, 0);
});

// ---- formatting -------------------------------------------------------------

test('fmtTok: compact token counts', () => {
  assert.equal(U.fmtTok(0), '0');
  assert.equal(U.fmtTok(999), '999');
  assert.equal(U.fmtTok(1000), '1k');
  assert.equal(U.fmtTok(1234), '1.2k');
  assert.equal(U.fmtTok(38400), '38.4k');
  assert.equal(U.fmtTok(1048576), '1M');
  assert.equal(U.fmtTok(1240000), '1.2M');
});

// ---- per-session chart ------------------------------------------------------

// The 7-day chart under the usage page used to be machine-wide no matter which
// conversation was selected, so clicking another session row could not change it.
test('snapshot: with a session selected the chart is that session, not the machine', () => {
  const { dir, file } = tmpDir();
  const other = path.join(path.dirname(file), 'sess-b.jsonl');
  const d1 = new Date(2026, 8, 13, 12).getTime();
  const d2 = new Date(2026, 8, 14, 12).getTime();
  fs.writeFileSync(file, [
    line(d1, 'a1', U_(1000, 0), 'claude-sonnet-4-5'),
    line(d2, 'a2', U_(2000, 0), 'claude-sonnet-4-5'),
  ].join('\n') + '\n');
  fs.writeFileSync(other, line(d2, 'b1', U_(5000, 0), 'claude-sonnet-4-5') + '\n');
  const ledger = scan(dir, U.createLedger());

  const now = new Date(2026, 8, 14, 18).getTime();
  // The chart only follows the conversation when the caller marks it pinned
  // (chartSession). Merely having a "current" session must keep the machine-wide
  // chart — otherwise the page silently changes what "近 7 天用量" means.
  const a = U.snapshot(ledger, { session: 'sess-a', chartSession: true, now, ready: true });
  assert.equal(a.spark[5].tokens, 1000, 'sess-a on the 13th');
  assert.equal(a.spark[6].tokens, 2000, 'sess-a on the 14th — its own, not 2000+5000');

  const b = U.snapshot(ledger, { session: 'sess-b', chartSession: true, now, ready: true });
  assert.equal(b.spark[5].tokens, 0);
  assert.equal(b.spark[6].tokens, 5000);

  // No session -> the machine-wide chart, exactly as before.
  const all = U.snapshot(ledger, { session: null, now, ready: true });
  assert.equal(all.spark[6].tokens, 7000);
  assert.equal(all.spark[5].tokens, 1000);

  // A current-but-not-pinned session still shows the machine-wide chart.
  const current = U.snapshot(ledger, { session: 'sess-a', now, ready: true });
  assert.equal(current.spark[6].tokens, 7000);
});

// Pinning a conversation must not rewrite what "今日" or the alerts measure.
test('snapshot: the today bucket stays machine-wide when a session is selected', () => {
  const { dir, file } = tmpDir();
  const other = path.join(path.dirname(file), 'sess-b.jsonl');
  const now = new Date(2026, 8, 14, 12).getTime();
  fs.writeFileSync(file, line(now, 'a', U_(100, 0), 'claude-sonnet-4-5') + '\n');
  fs.writeFileSync(other, line(now + 1000, 'b', U_(900, 0), 'claude-sonnet-4-5') + '\n');
  const ledger = scan(dir, U.createLedger());
  const s = U.snapshot(ledger, { session: 'sess-a', now: now + 2000, ready: true });
  assert.equal(s.today.in, 1000, 'the day is the day, whichever conversation is pinned');
  assert.equal(s.session.in, 100, 'the session bucket is the pinned one');
});
