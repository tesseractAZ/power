/**
 * v1.220.2 — a push that FAILED, and a digest hour that was missed, through the REAL alert monitor.
 *   - a failed first push of any alert is tried again (20 s, then doubling waits up to 10 min); until then it was held for
 *     the next 06:00 digest and never tried again;
 *   - a rise to critical while such a hold stands is pushed at once, not after the next digest;
 *   - a critical whose push failed is never further than 60 s from its next try (d);
 *   - the digest lists a hold that is a push that failed but does not settle it: its own push follows at the next
 *     evaluation (e);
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
    pushes: [] as Array<{ title: string; body: string; severity?: string; atMs: number }>,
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
        send: (async (_cfg: unknown, m: { title: string; body: string; severity?: string }) => {
          h.tries.push({ title: m.title, atMs: Date.now() });
          if (h.failing === true || (h.failing && m.title.includes(h.failing))) throw new Error('the channel is down');
          h.pushes.push({ title: m.title, body: m.body, severity: m.severity, atMs: Date.now() });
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
const hms = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(11, 19);
/** The pushes as the phone shows them: "HH:MM severity title". */
const shown = (h: ReturnType<typeof house>) => h.pushes.map((p) => `${hhmm(p.atMs)} ${p.severity} ${p.title}`);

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

test('★★ (a) a failed push that the digest listed is still owed: tried right after the digest, then at its waits; once delivered it leaves no retry clock behind', { timeout: 60_000 }, async () => {
  const h = house('a-digest-lists');
  const own = () => h.tries.filter((t) => t.title.includes('Odd')).map((t) => hhmm(t.atMs));
  await h.start(at(20));
  h.failing = 'Odd'; // the alert's own push is refused, the digest is not (a payload the channel rejects)
  for (const [m, s] of [[10, 0], [10, 25], [11, 10], [12, 35], [59, 40]]) await h.go(at(5, m, 1, s), ODD());
  assert.deepEqual(own(), ['05:10', '05:10', '05:11', '05:12', '05:59'], 'five failed tries, the last at 05:59:40; the next is due at 06:05:00');
  await h.go(at(6, 0, 1), ODD());
  assert.deepEqual(h.digests().map((d) => d.title), ['Power · Morning digest (1 alert)'], 'the digest lists it');
  assert.deepEqual(own().slice(5), ['06:00'], '★ and does not settle it: its own push is tried at the next evaluation, not at 06:05:00');
  assert.deepEqual(h.titles(), ['Morning digest (1 alert)'], 'control: that try was refused too');
  assert.deepEqual(h.queueOnFile(), ['x-odd-thing/warning'], 'so it is held again, on file');
  await h.go(at(6, 5, 1, 5), ODD());
  assert.equal(own().length, 6, 'then at its waits (ten minutes after the sixth failure), not at every evaluation');
  h.failing = false;
  await h.go(at(6, 10, 1, 5), ODD());
  assert.deepEqual(shown(h).slice(1), ['06:10 warning Power · [High] Odd thing'], '★ delivered on its own card once the channel takes it');
  assert.deepEqual(h.queueOnFile(), [], 'and owed to no later digest');
  // Delivered: the six failures are forgotten. The push of a later rise fails once and is tried 20 s after that.
  h.failing = true;
  await h.go(at(10, 0, 1), ODD('critical'));
  assert.deepEqual(own().slice(7), ['10:00'], 'the rise is tried, and fails');
  h.failing = false;
  await h.go(at(10, 0, 1, 25), ODD('critical'));
  assert.deepEqual(h.titles().slice(-1), ['[Critical] Odd thing'], '★ 20 s later, not after the wait that follows a seventh failure');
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
  assert.deepEqual(h.pushes.slice(1).map((p) => `${hhmm(p.atMs)} ${p.title}`), ['09:31 Power · [High] Other thing'],
    '★ and the push that failed before the second restart is made after it, once: it is not left to the next morning\'s digest');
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

/* ══ (d) a critical whose push failed: never further than a minute from its next try ═══════════════ */

const STEP_MS = 20_000;
/** The longest a critical may be from its next try, as the 20 s steps show it: the 60 s ceiling, one step (a try that falls
 *  due a few milliseconds after a step's evaluation is made at the next step), and 5 s for the rig's clock, which runs on
 *  inside a step. */
const CRITICAL_WITHIN_MS = 60_000 + STEP_MS + 5_000;

/**
 * The push channel is down from 14:00:00 for `downMs`, with `standing` up and one evaluation step every 20 s; then it is
 * back and the steps go on until a push titled `title` is delivered (15 minutes at most). Gives the times of the failed
 * tries of that push, when the channel returned and when the push was delivered.
 */
async function outage(h: ReturnType<typeof house>, standing: Alert, title: string, downMs: number) {
  const back = at(14) + downMs;
  h.failing = true;
  for (let t = at(14); t < back; t += STEP_MS) { h.standing = [standing]; setClock(t); await h.passes(2); }
  const failed = h.tries.filter((x) => x.title === title).map((x) => x.atMs);
  h.failing = false;
  let deliveredAt: number | null = null;
  for (let t = back; t <= back + 15 * 60_000 && deliveredAt == null; t += STEP_MS) {
    h.standing = [standing]; setClock(t); await h.passes(2);
    deliveredAt = h.pushes.find((p) => p.title === title)?.atMs ?? null;
  }
  return { back, failed, deliveredAt, gaps: failed.slice(1).map((ms, i) => ms - failed[i]) };
}

// A fifteen-minute outage. With the doubling waits alone the tries of a push that fails from 14:00:00 are due at 14:00:20,
// 14:01:00, 14:02:20, 14:05:00, 14:10:20 and 14:20:20: a channel that returns at 14:15:00 is well inside a ten-minute wait.
const OUTAGE_MS = 15 * 60_000;

test('★★★ (d) a pushed warning that turns critical while the channel is down arrives within a minute of its return', { timeout: 90_000 }, async () => {
  const h = house('d-rise');
  await h.start(at(10));
  await h.go(at(13), ODD());
  assert.deepEqual(h.titles(), ['[High] Odd thing'], 'control: pushed as a warning an hour before');
  const o = await outage(h, ODD('critical'), 'Power · [Critical] Odd thing', OUTAGE_MS);
  const said = `tries ${o.failed.map(hms).join(' ')}, channel back ${hms(o.back)}, delivered ${o.deliveredAt == null ? 'never' : hms(o.deliveredAt)}`;
  assert.ok(o.deliveredAt != null && o.deliveredAt - o.back <= CRITICAL_WITHIN_MS, `★ on the phone within a minute (and one 20 s step) of the channel's return, not up to ten minutes after it — ${said}`);
  assert.ok(o.failed.length >= 11 && o.failed.length <= 17, `★ about one try a minute while it is down (6 by the doubling waits alone), not one at every step (45) — ${said}`);
  assert.ok(Math.max(...o.gaps) <= CRITICAL_WITHIN_MS, `never further than a minute (and one step) from its next try — ${said}`);
  assert.ok(Math.min(...o.gaps) >= 19_000, `and never sooner than 20 s after the try before — ${said}`);
  assert.deepEqual(h.titles(), ['[High] Odd thing', '[Critical] Odd thing'], 'delivered once');
});

test('★★★ (d) the first push of a critical likewise', { timeout: 90_000 }, async () => {
  const h = house('d-first');
  await h.start(at(10));
  const o = await outage(h, ODD('critical'), 'Power · [Critical] Odd thing', OUTAGE_MS);
  const said = `tries ${o.failed.map(hms).join(' ')}, channel back ${hms(o.back)}, delivered ${o.deliveredAt == null ? 'never' : hms(o.deliveredAt)}`;
  assert.ok(o.deliveredAt != null && o.deliveredAt - o.back <= CRITICAL_WITHIN_MS, `★ within a minute (and one 20 s step) of the channel's return — ${said}`);
  assert.ok(o.failed.length >= 11 && o.failed.length <= 17, `about one try a minute while it is down — ${said}`);
  assert.ok(Math.max(...o.gaps) <= CRITICAL_WITHIN_MS, said);
  assert.deepEqual(h.titles(), ['[Critical] Odd thing'], 'delivered once');
  assert.equal(h.logs.filter((l) => l.includes('held "Odd thing" for the morning digest')).length, 1, 'and its hold for the digest is said once, not at every try');
});

test('★★ (d) the line of a failed send gives the ceiling of the alert\'s own level: 1 min for a critical, 10 min for any other', { timeout: 60_000 }, async () => {
  const h = house('d-said');
  await h.start(at(10));
  h.failing = true;
  await h.go(at(14), ODD(), alert('x-other', 'Other thing', 'critical'));
  const line = (title: string) => h.logs.find((l) => l.includes(`send failed for "${title}"`)) ?? `no line of a failed send for ${title}`;
  const what = (max: string) => `; it is tried again while it stands: after 20 s, then at doubling waits up to ${max} (in the quiet hours, only if it is one that is pushed in them)`;
  assert.ok(line('[Critical] Other thing').endsWith(what('1 min')), line('[Critical] Other thing'));
  assert.ok(line('[High] Odd thing').endsWith(what('10 min')), line('[High] Odd thing'));
});

/* ══ (e) the digest and a push that failed ═════════════════════════════════════════════════════════ */

test('★★★ (e) a critical whose push failed around the digest hour is listed by the digest and still pushed on its own, at the next evaluation', { timeout: 60_000 }, async () => {
  const CRIT = alert('x-other', 'Other thing', 'critical');
  const h = house('e-critical');
  await h.start(at(20));
  await h.go(at(5, 57, 1));
  h.failing = true; // the channel is down from 05:57 to 06:20; the critical stands from 05:58
  for (const [hh, m, s] of [[5, 58, 0], [5, 58, 25], [5, 59, 10], [6, 0, 15], [6, 19, 30]]) await h.go(at(hh, m, 1, s), CRIT);
  assert.equal(h.pushes.length, 0, 'control: nothing is delivered while the channel is down');
  assert.ok(h.tries.some((t) => t.title.includes('Morning digest')), 'control: the digest was tried in its hour, and failed');
  assert.ok(h.logs.includes('notify: WARNING — morning digest failed — the channel is down; its queue is kept and it is tried again (at each evaluation in the digest hour, after a growing wait outside it)'),
    'and its line says when it is tried again');
  assert.equal(hhmm(h.tries.filter((t) => t.title.includes('[Critical]')).slice(-1)[0].atMs), '06:19', 'control: the critical was last tried at 06:19:30, so its next try is not due before 06:20:30');
  h.failing = false;
  await h.go(at(6, 20, 1, 10), CRIT);
  assert.deepEqual(shown(h), ['06:20 info Power · Morning digest (1 alert)', '06:20 critical Power · [Critical] Other thing'],
    '★ the digest goes out, and the critical follows as its own push at the next evaluation: not as a digest line alone');
  assert.ok(h.pushes[0].body.includes('• [Critical] Other thing') && !h.pushes[0].body.includes(CRIT.detail), `the digest line is its title — ${h.pushes[0].body}`);
  assert.ok(h.pushes[0].body.includes('• [Critical] Other thing (not held overnight: its own push failed)'), `★ and the line says it is not one of the night's holds — ${h.pushes[0].body}`);
  assert.equal(h.pushes[1].body, CRIT.detail, 'its own push carries the detail');
  assert.deepEqual(h.queueOnFile(), [], 'and it is owed to no later digest');
  await h.go(at(6, 21, 1), CRIT);
  await h.go(at(9, 0, 1), CRIT);
  await h.go(at(6, 0, 2), CRIT);
  assert.equal(h.pushes.length, 2, 'each once, and the next morning\'s digest does not list it');
});

test('★★★ (e) a warning whose push failed likewise: a digest that went out does not leave it to the rest of a ten-minute wait', { timeout: 60_000 }, async () => {
  const h = house('e-warning');
  await h.start(at(20));
  h.failing = true;
  for (const [m, s] of [[30, 0], [30, 25], [31, 10], [32, 35], [35, 20], [59, 40]]) await h.go(at(5, m, 1, s), ODD());
  assert.deepEqual(h.tries.map((t) => hhmm(t.atMs)), ['05:30', '05:30', '05:31', '05:32', '05:35', '05:59'], 'control: six failed tries, the last at 05:59:40: the next is due at 06:09:40');
  h.failing = false;
  await h.go(at(6, 0, 1), ODD());
  assert.deepEqual(shown(h), ['06:00 info Power · Morning digest (1 alert)', '06:00 warning Power · [High] Odd thing'],
    '★ its own push follows the digest at the next evaluation, not at 06:09:40');
  assert.ok(h.pushes[0].body.includes('• [High] Odd thing (not held overnight: its own push failed)'), h.pushes[0].body);
  assert.equal(h.pushes[1].body, 'Odd thing detail');
  assert.deepEqual(h.queueOnFile(), []);
  await h.go(at(6, 9, 1, 45), ODD());
  await h.go(at(12, 0, 1), ODD());
  await h.go(at(6, 0, 2), ODD());
  assert.equal(h.pushes.length, 2, 'each once');
});

test('guard (e): an alert held for the quiet hours is settled by the digest, as before: no push of its own follows', { timeout: 60_000 }, async () => {
  const h = house('e-night-hold');
  await h.start(at(20));
  await h.go(at(23, 30), ODD());
  await h.go(at(6, 0, 1), ODD());
  await h.go(at(6, 0, 1, 30), ODD());
  await h.go(at(6, 10, 1), ODD());
  await h.go(at(9, 0, 1), ODD());
  assert.deepEqual(h.tries.map((t) => `${hhmm(t.atMs)} ${t.title}`), ['06:00 Power · Morning digest (1 alert)'], 'one send in all: the digest line is its delivery');
  assert.ok(h.pushes[0].body.includes('• [High] Odd thing') && !h.pushes[0].body.includes('not held overnight'), `and its line carries no note: it was held overnight — ${h.pushes[0].body}`);
});
