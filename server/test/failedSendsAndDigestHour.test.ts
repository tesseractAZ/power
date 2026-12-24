/**
 * v1.220.2 — a push that FAILED, and a digest hour that was missed, through the REAL alert monitor.
 *   - a failed first push of any alert is tried again (20 s, then doubling waits up to 10 min); until then it was held for
 *     the next 06:00 digest and never tried again;
 *   - a rise to critical while such a hold stands is pushed at once, not after the next digest;
 *   - a digest whose hour passed with the add-on down, or with every send failing, goes out at the first evaluation after
 *     it outside the quiet hours, once a site day (the day is on file).
 * Harness as in nightAlertsHonest.test.ts.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Alert } from '../src/alerts.js';


const keepAlive = setInterval(() => {}, 1_000);
const ROOT = mkdtempSync(join(tmpdir(), 'ef-failed-sends-'));
process.env.DB_PATH = join(ROOT, 'ecoflow.db');
process.env.ALERT_EVAL_MS = '40';
process.env.ALERT_FEED_BUDGET_MS = '300';
process.env.ALERT_DEBOUNCE_MS = '0';
process.env.SITE_TIMEZONE = 'America/Phoenix';
process.env.NOTIFY_QUIET_HOURS = '23-05';
process.env.NOTIFY_DIGEST_HOUR = '6';
process.env.ALERT_ONSET_PATH = join(ROOT, 'alert-onset.json');
for (const k of ['NOTIFY_CHANNEL', 'SUPERVISOR_TOKEN', 'NOTIFY_RESOLVED', 'NOTIFY_MIN_SEVERITY', 'CRITICAL_BREAKS_QUIET_HOURS', 'GRID_PRESENCE_ENTITY']) delete process.env[k];

const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;

const { makeRecorderStub } = await import('./helpers/recorderStub.js');
const monitorModule = await import('../src/alertMonitor.js');
const { startAlertMonitor } = monitorModule;
const { SnapshotStore } = await import('../src/snapshot.js');
const { notePollOk } = await import('../src/telemetryBlind.js');
const { resetAlertOnsetCacheForTests } = await import('../src/alertOnset.js');

/** A time at the site (UTC−7) on 2026-12-21; `day` 1 is the next day. */
const at = (h: number, m = 0, day = 0, s = 0) => Date.UTC(2026, 11, 21 + day, h + 7, m, s);
const setClock = (ms: number) => { offset = ms - realNow(); notePollOk(Date.now()); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const stops: Array<() => void> = [];
beforeEach(() => {
  for (const s of stops.splice(0)) s();
  resetAlertOnsetCacheForTests();
  if (existsSync(process.env.ALERT_ONSET_PATH!)) unlinkSync(process.env.ALERT_ONSET_PATH!);
});
after(() => {
  for (const s of stops.splice(0)) s();
  clearInterval(keepAlive);
  rmSync(ROOT, { recursive: true, force: true });
});

const alert = (id: string, title: string, severity: Alert['severity'] = 'warning'): Alert =>
  ({ id, title, severity, category: 'Battery', device: 'System', detail: `${title} detail`, source: 'threshold' });
const ODD = (severity: Alert['severity'] = 'warning') => alert('x-odd-thing', 'Odd thing', severity);

function house(name: string) {
  const files = { notify: join(ROOT, `${name}-notify.json`), digest: join(ROOT, `${name}-digest.json`), cleared: join(ROOT, `${name}-cleared.json`) };
  const h = {
    standing: [] as Alert[],
    pushes: [] as Array<{ title: string; body: string; atMs: number }>,
    /** Every send that was tried, delivered or not: its title and the site time. */
    tries: [] as Array<{ title: string; atMs: number }>,
    logs: [] as string[],
    failing: false as boolean | string,
    cold: [] as string[],
    files,
    stop: () => { for (const s of stops.splice(0)) s(); },
    passes: async (_n: number) => {},
    go: async (ms: number, ...standing: Alert[]) => { h.standing = standing; setClock(ms); await h.passes(4); },
    start: async (ms: number, ...standing: Alert[]) => {
      h.stop();
      h.standing = standing;
      setClock(ms);
      process.env.NOTIFY_STATE_PATH = files.notify; process.env.DIGEST_STATE_PATH = files.digest; process.env.CLEARED_LOG_PATH = files.cleared;
      const store = new SnapshotStore();
      store.markFirstPollSettled();
      const mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m: string) => h.logs.push(m), (m: string) => h.logs.push(m), {
        analytics: { report: async (n: string) => h.cold.includes(n) ? Promise.reject(new Error('the worker is busy')) : (n === 'alarmForecast' ? null : n === 'curtailmentAlerts' ? h.standing : []) } as any,
        stormPrep: async () => [],
        captureLrFeatures: (async () => null) as any,
        send: (async (_cfg: unknown, m: { title: string; body: string }) => {
          h.tries.push({ title: m.title, atMs: Date.now() });
          if (h.failing === true || (h.failing && m.title.includes(h.failing))) throw new Error('the channel is down');
          h.pushes.push({ title: m.title, body: m.body, atMs: Date.now() });
        }) as any,
      });
      stops.push(() => mon.stop());
      h.passes = async (n: number) => {
        const from = mon.stats().evalPasses;
        const t0 = realNow();
        while (mon.stats().evalPasses < from + n) {
          if (realNow() - t0 > 15_000) throw new Error(`no ${n} evaluations in 15 s\n${h.logs.slice(-20).join('\n')}`);
          await sleep(5);
        }
      };
      await h.passes(4);
    },
    titles: () => h.pushes.map((p) => p.title.replace(/^Power · /, '')),
    digests: () => h.pushes.filter((p) => p.title.startsWith('Power · Morning digest')),
    queueOnFile: () => (existsSync(files.digest) ? (JSON.parse(readFileSync(files.digest, 'utf8')).queue as Alert[]).map((a) => `${a.id}/${a.severity}`) : []),
  };
  return h;
}
const hhmm = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(11, 16);

/* ══ (a) a push that failed by day ═════════════════════════════════════════════════════════════════ */

test('★★★ (a) a push that failed by day is tried again after 20 s, not left for the next morning', { timeout: 60_000 }, async () => {
  const h = house('a-retry');
  await h.start(at(10));
  assert.ok(!h.logs.some((l) => l.startsWith('notify: morning digest')), 'a start after the digest hour with nothing held says nothing of a digest');
  h.failing = true;
  await h.go(at(14), ODD());
  assert.deepEqual(h.titles(), [], 'control: the send failed');
  assert.deepEqual(h.queueOnFile(), ['x-odd-thing/warning'], 'control: and the alert is held for the digest meanwhile (v1.171.1)');
  await h.go(at(14, 0, 0, 10), ODD());
  assert.equal(h.tries.length, 1, 'not before its wait is over');
  h.failing = false;
  await h.go(at(14, 0, 0, 25), ODD());
  assert.deepEqual(h.titles(), ['[High] Odd thing'], '★ delivered at the next try, with its detail, on its own card');
  assert.deepEqual(h.queueOnFile(), [], 'and no longer owed to the digest');
  await h.go(at(22), ODD());
  await h.go(at(6, 0, 1), ODD());
  assert.deepEqual(h.digests(), [], 'so the morning digest does not list it again');
  assert.equal(h.tries.length, 2, 'two sends in all');
});

test('★★★ (a) the tries of a failed push are spaced out (20 s doubling to 10 min), and said once', { timeout: 90_000 }, async () => {
  const h = house('a-cadence');
  await h.start(at(10));
  h.failing = true;
  for (let k = 0; k <= 180; k++) { h.standing = [ODD()]; setClock(at(14) + k * 20_000); await h.passes(2); }
  const n = h.tries.length;
  assert.ok(n >= 8 && n <= 11, `★ ${n} tries in an hour of a channel that is down: more than one, far fewer than one per evaluation (181)`);
  assert.equal(h.logs.filter((l) => l.includes('held "Odd thing" for the morning digest')).length, 1, 'the hold is logged once');
  h.failing = false;
  await h.go(at(15, 11), ODD());
  assert.deepEqual(h.titles(), ['[High] Odd thing']);
});

test('★★ (a) a failed push that reaches the quiet hours becomes a quiet-hours hold: no try in the night, one digest line', { timeout: 60_000 }, async () => {
  const h = house('a-quiet');
  await h.start(at(10));
  h.failing = true;
  await h.go(at(22, 58), ODD());
  await h.go(at(22, 58, 0, 25), ODD());
  const before = h.tries.length;
  await h.go(at(23, 0, 0, 30), ODD());
  h.failing = false;
  await h.go(at(23, 30), ODD());
  await h.go(at(2, 0, 1), ODD());
  await h.go(at(5, 30, 1), ODD());
  assert.equal(h.tries.length, before, '★ nothing is sent in the quiet hours, nor between 05:00 and the digest');
  assert.equal(h.logs.filter((l) => l.startsWith('notify: queued for morning digest — "Odd thing"')).length <= 1, true, 'and the hold is not re-made at every evaluation');
  await h.go(at(6, 0, 1), ODD());
  assert.deepEqual(h.digests().map((d) => d.title), ['Power · Morning digest (1 alert)']);
  await h.go(at(6, 5, 1), ODD());
  assert.deepEqual(h.titles(), ['Morning digest (1 alert)'], 'delivered once, by the digest');
});

test('★★ (a) a failed push that the digest delivered leaves no retry clock behind: a later failure starts at 20 s again', { timeout: 60_000 }, async () => {
  const h = house('a-digest-clears');
  await h.start(at(20));
  h.failing = 'Odd'; // the alert's own push is refused, the digest is not (a payload the channel rejects)
  for (const [m, s] of [[10, 0], [10, 25], [11, 10], [12, 35]]) await h.go(at(5, m, 1, s), ODD());
  assert.equal(h.tries.length, 4, 'four failed tries between 05:10 and 05:13');
  await h.go(at(6, 0, 1), ODD());
  assert.deepEqual(h.digests().map((d) => d.title), ['Power · Morning digest (1 alert)'], 'delivered by the digest');
  const before = h.tries.length;
  await h.go(at(10, 0, 1), ODD('critical'));
  assert.equal(h.tries.length, before + 1, 'the escalation is tried, and fails');
  h.failing = false;
  await h.go(at(10, 0, 1, 25), ODD('critical'));
  assert.deepEqual(h.titles().slice(-1), ['[Critical] Odd thing'], '★ 20 s later, not after the fifth wait of the night before');
});

/* ══ (b) a rise to critical while the push is held ═════════════════════════════════════════════════ */

test('★★★ (b) an alert whose first push failed and which then turns critical is pushed as critical, at once', { timeout: 60_000 }, async () => {
  const h = house('b-rise');
  await h.start(at(10));
  h.failing = true;
  await h.go(at(14), ODD());
  await h.go(at(14, 0, 0, 25), ODD());
  assert.equal(h.tries.length, 2, 'the first send and one retry, both failed; the next is due 40 s after the second');
  h.failing = false;
  await h.go(at(14, 0, 0, 40), ODD('critical'));
  assert.deepEqual(h.titles(), ['[Critical] Odd thing'], '★ the rise does not wait out the rest of the retry wait, let alone the night');
  assert.deepEqual(h.queueOnFile(), []);
});

test('★★ (b) a rise while the channel is still down is tried at once, and its waits start again at 20 s', { timeout: 60_000 }, async () => {
  const h = house('b-rise-down');
  await h.start(at(10));
  h.failing = true;
  for (const [m, s] of [[0, 0], [0, 25], [1, 10], [2, 35]]) await h.go(at(14, m, 0, s), ODD());
  assert.equal(h.tries.length, 4, 'four failed tries; the next is due at 14:05:15');
  await h.go(at(14, 3), ODD('critical'));
  assert.deepEqual(h.tries.map((t) => t.title).slice(-1), ['Power · [Critical] Odd thing'], 'tried as it rose');
  assert.deepEqual(h.queueOnFile(), ['x-odd-thing/critical'], 'and the digest would name it at its present level');
  h.failing = false;
  await h.go(at(14, 3, 0, 5), ODD('critical'));
  assert.deepEqual(h.titles(), [], 'not at every evaluation');
  await h.go(at(14, 3, 0, 25), ODD('critical'));
  assert.deepEqual(h.titles(), ['[Critical] Odd thing'], '★ 20 s after the failed try of the critical, not at 14:05:15 or later');
});

test('★★ (b) by design: with CRITICAL_BREAKS_QUIET_HOURS off, a rise inside the quiet hours is held, and named critical at 06:00', { timeout: 60_000 }, async () => {
  const h = house('b-quiet');
  await h.start(at(20));
  await h.go(at(23, 30), ODD());
  await h.go(at(1, 0, 1), ODD('critical'));
  assert.deepEqual(h.titles(), []);
  assert.deepEqual(h.queueOnFile(), ['x-odd-thing/critical']);
  await h.go(at(6, 0, 1), ODD('critical'));
  assert.ok(h.digests()[0]?.body.includes('• [Critical] Odd thing'), h.digests()[0]?.body);
});

/* ══ (c) the digest hour that was missed ═══════════════════════════════════════════════════════════ */

test('★★★ (c) every digest send fails through its hour: it goes out at the first pass after it, once', { timeout: 60_000 }, async () => {
  const h = house('c-failed-hour');
  await h.start(at(20));
  await h.go(at(23, 30), ODD());
  h.failing = 'digest';
  await h.go(at(6, 0, 1), ODD());
  await h.go(at(6, 59, 1), ODD());
  assert.deepEqual(h.digests(), [], 'control: it failed all hour');
  h.failing = false;
  await h.go(at(7, 0, 1), ODD());
  assert.deepEqual(h.digests().map((d) => `${hhmm(d.atMs)} ${d.title}`), ['07:00 Power · Morning digest (1 alert)'], '★ not a day late');
  await h.go(at(12, 0, 1), ODD());
  await h.go(at(22, 0, 1), ODD());
  await h.go(at(6, 0, 2), ODD());
  await h.go(at(7, 0, 2), ODD());
  assert.equal(h.digests().length, 1, 'and never twice');
});

test('★★★ (c) the add-on is down through the digest hour: the digest goes out after the restart, and a second restart does not repeat it', { timeout: 60_000 }, async () => {
  const h = house('c-down');
  await h.start(at(20));
  await h.go(at(23, 30), ODD());
  await h.go(at(5, 30, 1), ODD());
  h.stop();
  await h.start(at(7, 30, 1), ODD());
  assert.deepEqual(h.digests().map((d) => `${hhmm(d.atMs)} ${d.title}`), ['07:30 Power · Morning digest (1 alert)'], '★ at the first pass after the restart');
  assert.ok(h.digests()[0].body.includes('• [High] Odd thing'));
  h.failing = true; // a push that fails after the digest is that alert's own business (a), not a second digest
  await h.go(at(9, 0, 1), ODD(), alert('x-other', 'Other thing'));
  await h.start(at(9, 30, 1), ODD(), alert('x-other', 'Other thing'));
  h.failing = false;
  await h.go(at(9, 31, 1), ODD(), alert('x-other', 'Other thing'));
  await h.go(at(12, 0, 1), ODD(), alert('x-other', 'Other thing'));
  assert.equal(h.digests().length, 1, '★ the day of the last digest is on file: one a day');
});

test('★★★ (c) no catch-up inside the quiet hours: down from 05:30 to 23:10, the digest is the next 06:00\'s', { timeout: 60_000 }, async () => {
  const h = house('c-quiet');
  await h.start(at(20));
  await h.go(at(23, 30), ODD());
  await h.go(at(5, 30, 1), ODD());
  h.stop();
  await h.start(at(23, 10, 1), ODD());
  await h.go(at(2, 0, 2), ODD());
  assert.deepEqual(h.digests(), [], '★ nothing in the night');
  await h.go(at(6, 0, 2), ODD());
  assert.deepEqual(h.digests().map((d) => hhmm(d.atMs)), ['06:00']);
});

test('★★ (c) after its hour a digest that keeps failing is tried at the waits of a failed push, not at every evaluation', { timeout: 90_000 }, async () => {
  const h = house('c-backoff');
  await h.start(at(20));
  await h.go(at(23, 30), ODD());
  await h.go(at(5, 30, 1), ODD());
  h.stop();
  h.failing = 'digest';
  await h.start(at(7, 0, 1), ODD());
  for (let k = 1; k <= 180; k++) { h.standing = [ODD()]; setClock(at(7, 0, 1) + k * 20_000); await h.passes(2); }
  const n = h.tries.filter((t) => t.title.includes('Morning digest')).length;
  assert.ok(n >= 8 && n <= 14, `${n} tries in the hour after`);
  h.failing = false;
  await h.go(at(8, 11, 1), ODD());
  assert.equal(h.digests().length, 1);
});

test('★★ (c) in its own hour the digest is tried whatever wait a failed catch-up left (a host clock set back)', { timeout: 60_000 }, async () => {
  const h = house('c-clock-back');
  await h.start(at(20));
  await h.go(at(23, 30), ODD());
  await h.go(at(5, 30, 1), ODD());
  h.stop();
  h.failing = 'digest';
  await h.start(at(22, 0, 1), ODD());
  assert.ok(h.tries.some((t) => t.title.includes('Morning digest')), 'control: the catch-up was tried at 22:00 and failed; its next try is after a wait');
  h.failing = false;
  await h.go(at(6, 0, 1), ODD()); // the clock is set back to the morning of the same day
  assert.deepEqual(h.digests().map((d) => hhmm(d.atMs)), ['06:00'], '★ sent in its hour, not after the evening\'s wait');
});

test('★★ (c) after a restart the catch-up digest waits for an alert nobody has computed yet, as it does in its hour', { timeout: 60_000 }, async () => {
  const RUNTIME = alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime 3h to reserve');
  const h = house('c-waits');
  await h.start(at(22));
  await h.go(at(2, 0, 1), RUNTIME);
  h.stop();
  h.cold = ['forecastAlerts'];
  await h.start(at(7, 30, 1));
  await h.go(at(7, 31, 1));
  assert.deepEqual(h.digests(), [], '★ it stands: only its feed has not answered');
  h.cold = [];
  await h.go(at(7, 32, 1), RUNTIME);
  assert.deepEqual(h.digests().map((d) => d.title), ['Power · Morning digest (1 alert)']);
  assert.ok(h.digests()[0].body.includes('• [High] Projected runtime 3h to reserve'), h.digests()[0].body);

  // Three minutes before the quiet hours it does not wait: after them the next digest is tomorrow's.
  const late = house('c-waits-late');
  await late.start(at(22));
  await late.go(at(2, 0, 1), RUNTIME);
  late.stop();
  late.cold = ['forecastAlerts'];
  await late.start(at(22, 57, 1));
  assert.deepEqual(late.digests().map((d) => d.title), ['Power · Morning digest (0 alerts + 1 not seen since a restart)']);
});

test('★★★ (c) digestMayGoOut: in its hour always; later the same day only outside the quiet hours; never before its hour', () => {
  const may = (monitorModule as Record<string, unknown>).digestMayGoOut as ((ms: number, hour: number, quiet: [number, number] | null) => boolean) | undefined;
  assert.equal(typeof may, 'function', 'the rule is a pure exported function');
  const Q: [number, number] = [23, 5];
  const row = (hour: number, quiet: [number, number] | null) => Array.from({ length: 24 }, (_, h) => (may!(at(h, 30), hour, quiet) ? 'Y' : '.')).join('');
  assert.equal(row(6, Q), '......YYYYYYYYYYYYYYYYY.', '06:00 to 22:59');
  assert.equal(row(6, null), '......YYYYYYYYYYYYYYYYYY', 'no quiet hours: to midnight');
  assert.equal(row(7, [22, 6]), '.......YYYYYYYYYYYYYYY..', 'the defaults');
  assert.equal(row(7, [22, 9]), '.......Y.YYYYYYYYYYYYY..', 'an hour inside the quiet hours is still the digest\'s; the catch-up waits for their end');
  assert.equal(row(0, Q), 'Y....YYYYYYYYYYYYYYYYYY.', 'a cleared field (midnight)');
});
