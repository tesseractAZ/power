/**
 * Six smaller claims about sends, retries and the digest (group F1), through the REAL alert monitor.
 *   F1.1  an alert that is pushed at any hour (Alert.pushInQuietHours) kept the mark of a failed rise that had eased back:
 *         the digest's settle loop left it at the any-hour branch, so its end by day was printed the next morning as
 *         "fired overnight and self-resolved";
 *   F1.2  a retry that the policy keeps on screen ("suppressed") leaves the hold on the alert. By design (v1.220.1): the hold
 *         was made when the policy did not keep it back, and the digest still owes its line. Pinned here as it is;
 *   F1.3  a push that FAILED, whose alert was below the push tier when the add-on stopped, was on the restart record as
 *         "below the tier" and not as "a push still to make": back at the tier after the restart it was left to the digest;
 *   F1.4  the digest printed the line of a push that failed under "Held during overnight quiet hours";
 *   F1.5  an alert that alternates between two push-tier levels is tried at every evaluation while the channel is down:
 *         each return to the higher level is a "rise". Kept as on v1.220.2: the rule that stopped it held back a critical;
 *   F1.6  a try was made at the first evaluation AT OR AFTER its wait. Evaluations are one interval apart give or take a few
 *         milliseconds, so a wait of one interval was over at the next evaluation or just after it: 20 s or 40 s.
 *
 * Two clocks. `go` (as in failedSendsAndDigestHour.test.ts): the clock is set and flows on, and several evaluations run.
 * `step` (F1.5, F1.6): the clock STANDS at the instant named, and an evaluation takes that instant together with its
 * alert set, so the instants of the evaluations are exactly the ones a test names. The monitor evaluates every 40 ms here
 * (ALERT_EVAL_MS), so "half an evaluation" is 20 ms and the tests shift an evaluation by under 10 ms: the same quarter of
 * an interval that 5 s is of the 20 s of an installed add-on.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Alert } from '../src/alerts.js';

const keepAlive = setInterval(() => {}, 1_000);
const ROOT = mkdtempSync(join(tmpdir(), 'ef-sends-small-'));
const EVAL_MS = 40;
process.env.DB_PATH = join(ROOT, 'ecoflow.db');
process.env.ALERT_EVAL_MS = String(EVAL_MS);
process.env.ALERT_FEED_BUDGET_MS = '300';
process.env.ALERT_DEBOUNCE_MS = '0';
process.env.SITE_TIMEZONE = 'America/Phoenix';
process.env.NOTIFY_QUIET_HOURS = '23-05';
process.env.NOTIFY_DIGEST_HOUR = '6';
process.env.ALERT_ONSET_PATH = join(ROOT, 'alert-onset.json');
process.env.ALERT_SETTINGS_PATH = join(ROOT, 'alert-settings.json');
for (const k of ['NOTIFY_CHANNEL', 'SUPERVISOR_TOKEN', 'NOTIFY_RESOLVED', 'NOTIFY_MIN_SEVERITY', 'CRITICAL_BREAKS_QUIET_HOURS', 'GRID_PRESENCE_ENTITY']) delete process.env[k];

const realNow = Date.now.bind(Date);
let offset = 0;
/** Not null: the clock stands at this instant (`step`). */
let standsAt: number | null = null;
Date.now = () => standsAt ?? realNow() + offset;

const { makeRecorderStub } = await import('./helpers/recorderStub.js');
const monitorModule = await import('../src/alertMonitor.js');
const { startAlertMonitor, pushPendingState } = monitorModule;
const { SnapshotStore } = await import('../src/snapshot.js');
const { notePollOk } = await import('../src/telemetryBlind.js');
const { resetAlertOnsetCacheForTests } = await import('../src/alertOnset.js');
const { updateAlertSettings } = await import('../src/alertSettings.js');

/** A time at the site (UTC−7) on 2026-12-21; `day` 1 is the next day. */
const at = (h: number, m = 0, day = 0, s = 0) => Date.UTC(2026, 11, 21 + day, h + 7, m, s);
const setClock = (ms: number) => { standsAt = null; offset = ms - realNow(); notePollOk(Date.now()); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const stops: Array<() => void> = [];
beforeEach(() => {
  for (const s of stops.splice(0)) s();
  standsAt = null;
  resetAlertOnsetCacheForTests();
  if (existsSync(process.env.ALERT_ONSET_PATH!)) unlinkSync(process.env.ALERT_ONSET_PATH!);
  updateAlertSettings({ priorityEnabled: { high: true, critical: true } }, 'test');
});
after(() => {
  for (const s of stops.splice(0)) s();
  standsAt = null;
  clearInterval(keepAlive);
  rmSync(ROOT, { recursive: true, force: true });
});

const alert = (id: string, title: string, severity: Alert['severity'] = 'warning'): Alert =>
  ({ id, title, severity, category: 'Battery', device: 'System', detail: `${title} detail`, source: 'threshold' });
const ODD = (severity: Alert['severity'] = 'warning') => alert('x-odd-thing', 'Odd thing', severity);
const NIGHT = alert('x-night-thing', 'Night thing');
/** An alert that is pushed at any hour, as alerts.ts stamps "Core out of the backup pool" (shp2-pool-out). The monitor reads
 *  the flag and nothing else of that alarm in the paths under test, so a made-up id keeps the store out of the rig. */
const ANY = (severity: Alert['severity'] = 'warning'): Alert => ({ ...alert('x-any-hour', 'Any-hour thing', severity), pushInQuietHours: true });

function house(name: string) {
  const files = { notify: join(ROOT, `${name}-notify.json`), digest: join(ROOT, `${name}-digest.json`), cleared: join(ROOT, `${name}-cleared.json`) };
  const h = {
    standing: [] as Alert[],
    /** `step`: the instant and the alert set the next evaluation takes, together. */
    next: null as { ms: number; standing: Alert[] } | null,
    pushes: [] as Array<{ title: string; body: string; severity?: string; atMs: number }>,
    /** Every send that was tried, delivered or not: its title and the site time. */
    tries: [] as Array<{ title: string; atMs: number }>,
    logs: [] as string[],
    failing: false as boolean | string,
    files,
    stop: () => { for (const s of stops.splice(0)) s(); },
    passes: async (_n: number) => {},
    /** The clock is set to `ms` and flows on; four evaluations run. */
    go: async (ms: number, ...standing: Alert[]) => { h.next = null; h.standing = standing; setClock(ms); await h.passes(4); },
    /** The clock stands at `ms` from the next evaluation on, which takes `standing` with it; at least one whole evaluation runs there. */
    step: async (ms: number, ...standing: Alert[]) => { h.next = { ms, standing }; notePollOk(ms); await h.passes(2); },
    start: async (ms: number, ...standing: Alert[]) => {
      h.stop();
      h.next = null;
      h.standing = standing;
      setClock(ms);
      process.env.NOTIFY_STATE_PATH = files.notify; process.env.DIGEST_STATE_PATH = files.digest; process.env.CLEARED_LOG_PATH = files.cleared;
      const store = new SnapshotStore();
      store.markFirstPollSettled();
      const mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m: string) => h.logs.push(m), (m: string) => h.logs.push(m), {
        analytics: { report: async (n: string) => {
          if (n === 'alarmForecast') return null;
          if (n !== 'curtailmentAlerts') return [];
          // The start of an evaluation: a `step` hands over its instant and its alert set at once.
          if (h.next) { standsAt = h.next.ms; h.standing = h.next.standing; }
          return h.standing;
        } } as any,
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
    /** What the restart record (notify-state-pending.json) says of one alert's push: 0 decided, 1 still to make, 2 below the
     *  push tier; undefined when the file, or the alert in it, is not there. */
    pendingOnFile: (id: string): number | undefined => {
      const path = files.notify.replace(/(\.json)?$/, '-pending.json');
      return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')).tracked as Record<string, number>)[id] : undefined;
    },
    /** The restart record's `fromOne` list (v1.220.3): the ids filed 1 whose hold v1.220.2 would not have put back. */
    fromOneOnFile: (): string[] => {
      const path = files.notify.replace(/(\.json)?$/, '-pending.json');
      return existsSync(path) ? ((JSON.parse(readFileSync(path, 'utf8')) as { fromOne?: string[] }).fromOne ?? []) : [];
    },
  };
  return h;
}
const hhmm = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(11, 16);
/** The site day and time, "MM-DD HH:MM". */
const dhm = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ');
/** The pushes as the phone shows them: "HH:MM severity title". */
const shown = (h: ReturnType<typeof house>) => h.pushes.map((p) => `${hhmm(p.atMs)} ${p.severity} ${p.title}`);

/* ══ F1.1 an alert pushed at any hour: a failed rise that eased back ════════════════════════════════ */

test('★★★ F1.1 an any-hour alert whose rise failed and eased back is reported by the digest and owed nothing more: its end by day is not the next morning\'s news', { timeout: 60_000 }, async () => {
  const h = house('f11-eased');
  await h.start(at(20));
  await h.go(at(21), ANY());
  assert.deepEqual(shown(h), ['21:00 warning Power · [High] Any-hour thing'], 'control: pushed as a warning in the evening');
  h.failing = true;
  await h.go(at(2, 10, 1), ANY('critical'));
  assert.deepEqual(h.tries.slice(1).map((t) => `${hhmm(t.atMs)} ${t.title}`), ['02:10 Power · [Critical] Any-hour thing'], 'control: the rise is tried at 02:10, in the quiet hours (it is pushed at any hour), and fails');
  await h.go(at(2, 10, 1, 20), ANY());
  h.failing = false;
  await h.go(at(2, 30, 1), ANY());
  assert.equal(h.tries.length, 2, 'control: a warning again, as announced at 21:00: no push is owed, and none is tried');
  await h.go(at(6, 0, 1), ANY());
  await h.go(at(6, 0, 1, 40), ANY());
  assert.deepEqual(shown(h).slice(1), ['06:00 info Power · Morning digest (1 alert)'], 'control: the digest goes out at 06:00');
  assert.ok(h.pushes[1].body.includes('• [Critical] Any-hour thing (its own push failed)'), `control: it reports the rise that nobody was told of — ${h.pushes[1].body}`);
  await h.go(at(12, 0, 1), ANY());
  assert.equal(h.pushes.length, 2, 'control: no push of its own follows the digest: it stands at the level that was announced');
  await h.go(at(15, 30, 1)); // it ends by day
  await h.go(at(15, 40, 1));
  assert.deepEqual(shown(h).slice(2), ['15:30 resolved Power · Resolved: Any-hour thing'], 'control: its end at 15:30 is pushed');
  await h.go(at(22, 0, 1));
  await h.go(at(6, 0, 2));
  await h.go(at(6, 30, 2));
  assert.deepEqual(h.digests().map((d) => `${dhm(d.atMs)} ${d.title} | ${d.body.split('\n').filter((l) => l.startsWith('•')).join(' ')}`), [
    '12-22 06:00 Power · Morning digest (1 alert) | • [Critical] Any-hour thing (its own push failed)',
  ], '★ no digest the next morning: an end at 15:30 that was pushed is not "fired overnight and self-resolved"');
  assert.equal(h.pushes.length, 3, 'three pushes in all: the warning, the digest, the end');
});

test('★★ F1.1 after that digest the level that was announced is still "warning": a later rise to critical is pushed, at once', { timeout: 60_000 }, async () => {
  const h = house('f11-rises-again');
  await h.start(at(20));
  await h.go(at(21), ANY());
  h.failing = true;
  await h.go(at(2, 10, 1), ANY('critical'));
  await h.go(at(2, 10, 1, 20), ANY());
  h.failing = false;
  await h.go(at(6, 0, 1), ANY());
  await h.go(at(6, 0, 1, 40), ANY());
  assert.deepEqual(shown(h).slice(1), ['06:00 info Power · Morning digest (1 alert)'], 'control: the digest reports the rise, and nothing follows it');
  await h.go(at(10, 0, 1), ANY('critical'));
  assert.deepEqual(shown(h).slice(2), ['10:00 critical Power · [Critical] Any-hour thing'], '★ the digest line did not announce it as critical for good');
  assert.deepEqual(h.queueOnFile(), []);
});

test('guard F1.1: an any-hour alert whose failed rise STILL stands at the digest keeps its mark: listed, its hold said once, its own push tried right after the digest', { timeout: 60_000 }, async () => {
  const h = house('f11-still-critical');
  const holdsSaid = () => h.logs.filter((l) => l.includes('held "Any-hour thing" for the morning digest')).length;
  await h.start(at(20));
  await h.go(at(21), ANY());
  h.failing = '[Critical]'; // the channel refuses the push of the critical; it takes the digest
  for (const [m, s] of [[10, 0], [11, 0], [13, 0], [58, 0]]) await h.go(at(5, m, 1, s), ANY('critical'));
  assert.equal(holdsSaid(), 1, 'control: the rise is tried from 05:10 and fails; its hold for the digest is said once');
  await h.go(at(6, 0, 1), ANY('critical'));
  assert.deepEqual(shown(h).slice(1), ['06:00 info Power · Morning digest (1 alert)']);
  assert.ok(h.pushes[1].body.includes('• [Critical] Any-hour thing (its own push failed)'), h.pushes[1].body);
  assert.equal(hhmm(h.tries.filter((t) => t.title.includes('[Critical]')).slice(-1)[0].atMs), '06:00', 'its own push is tried at 06:00 too, and refused');
  assert.equal(holdsSaid(), 1, '★ the digest left its mark: one more try of the same hold, not a new hold said again');
  h.failing = false;
  await h.go(at(6, 2, 1), ANY('critical'));
  assert.deepEqual(shown(h).slice(2), ['06:02 critical Power · [Critical] Any-hour thing'], '★ still owed: delivered as its own push once the channel takes it');
  assert.deepEqual(h.queueOnFile(), []);
});

test('guard F1.1: an any-hour alert whose FIRST push fails through the digest hour is listed by the digest and not settled by it', { timeout: 60_000 }, async () => {
  const h = house('f11-first');
  await h.start(at(20));
  h.failing = 'Any-hour';
  for (const [m, s] of [[10, 0], [10, 25], [11, 10]]) await h.go(at(5, m, 1, s), ANY());
  await h.go(at(6, 0, 1), ANY());
  assert.deepEqual(shown(h), ['06:00 info Power · Morning digest (1 alert)'], 'the digest lists it');
  assert.equal(hhmm(h.tries.slice(-1)[0].atMs), '06:00', 'and its own push is tried right after it');
  h.failing = false;
  await h.go(at(6, 12, 1), ANY());
  assert.deepEqual(shown(h).slice(1), ['06:12 warning Power · [High] Any-hour thing'], '★ delivered with its detail on its own card');
  assert.equal(h.pushes[1].body, 'Any-hour thing detail');
});

/* ══ F1.2 a retry that the policy keeps on screen ═══════════════════════════════════════════════════ */

test('F1.2 by design: a retry the policy keeps on screen makes no send and leaves the hold; the digest lists it once with its note, and its mark goes there', { timeout: 60_000 }, async () => {
  const h = house('f12-suppressed');
  await h.start(at(10));
  h.failing = true;
  await h.go(at(14), ODD());
  assert.equal(h.tries.length, 1, 'control: the push of 14:00 failed');
  assert.deepEqual(h.queueOnFile(), ['x-odd-thing/warning'], 'control: held for the digest');
  assert.equal(h.pendingOnFile('x-odd-thing'), 1, 'control: a push still to make');
  h.failing = false;
  updateAlertSettings({ priorityEnabled: { high: false } }, 'test'); // the owner turns "High" off before the retry
  await h.go(at(14, 0, 0, 25), ODD());
  assert.ok(h.logs.some((l) => l.includes('suppressed "Odd thing" (warning) — its priority (High) is turned off in Alert Settings; on-screen only, not pushed')), 'the retry is kept on screen by the policy');
  for (const [m, s] of [[1, 10], [2, 35], [30, 0]]) await h.go(at(14, m, 0, s), ODD());
  assert.equal(h.tries.length, 1, 'no send is made, then or at any later wait');
  assert.equal(h.pendingOnFile('x-odd-thing'), 0, 'the restart record says it is decided');
  assert.deepEqual(h.queueOnFile(), ['x-odd-thing/warning'], 'the hold stays: it was made when the policy did not keep the alert back, and the digest owes its line (v1.220.1)');
  await h.go(at(6, 0, 1), ODD());
  assert.deepEqual(h.digests().map((d) => d.title), ['Power · Morning digest (1 alert)']);
  assert.ok(h.digests()[0].body.includes('• [High] Odd thing (its own push failed)'), h.digests()[0].body);
  await h.go(at(6, 0, 1, 40), ODD());
  await h.go(at(12, 0, 1), ODD());
  assert.equal(h.tries.length, 2, 'nothing follows the digest: no push is owed');
  await h.go(at(15, 30, 1)); // it ends by day
  await h.go(at(15, 40, 1));
  await h.go(at(6, 0, 2));
  await h.go(at(6, 30, 2));
  assert.equal(h.digests().length, 1, 'the mark went at the digest: its end by day is not the next morning\'s news');
  assert.equal(h.pushes.length, 1, 'and no "Resolved" for an alert that had no card of its own');
});

/* ══ F1.3 a failed push, below the push tier at the stop ════════════════════════════════════════════ */

test('★★★ F1.3 a push that failed, its alert below the push tier when the add-on stops and back at the tier after the restart: pushed at the start, not left to the digest', { timeout: 60_000 }, async () => {
  const h = house('f13-restart');
  await h.start(at(10));
  h.failing = true;
  await h.go(at(14), ODD());
  assert.deepEqual(h.queueOnFile(), ['x-odd-thing/warning'], 'control: the push of 14:00 failed, and the alert is held on file');
  await h.go(at(14, 0, 0, 10), ODD('info')); // eased to info, below the push tier, when the add-on stops
  const onRecord = h.pendingOnFile('x-odd-thing');
  h.stop();
  h.failing = false; // the add-on restarts at 14:05, the channel back, the alert a warning again
  await h.start(at(14, 5), ODD());
  await h.go(at(14, 5, 0, 30), ODD());
  assert.deepEqual(shown(h), ['14:05 warning Power · [High] Odd thing'], `★ pushed at the start (the restart record said ${onRecord} of it)`);
  assert.equal(h.pushes[0]?.body, 'Odd thing detail', 'with its detail');
  assert.deepEqual(h.queueOnFile(), [], 'and owed to no digest');
  for (const [hh, day] of [[22, 0], [6, 1], [7, 1]]) await h.go(at(hh, 0, day), ODD());
  assert.equal(h.pushes.length, 1, 'once: the next morning has nothing about it');
});

test('guard F1.3: the same without a restart is pushed when it is back at the tier (as before)', { timeout: 60_000 }, async () => {
  const h = house('f13-no-restart');
  await h.start(at(10));
  h.failing = true;
  await h.go(at(14), ODD());
  await h.go(at(14, 0, 0, 10), ODD('info'));
  h.failing = false;
  await h.go(at(14, 3), ODD('info'));
  assert.equal(h.tries.length, 1, 'nothing is sent of an alert below the push tier');
  await h.go(at(14, 5), ODD());
  assert.deepEqual(shown(h), ['14:05 warning Power · [High] Odd thing']);
});

test('guard F1.3: a failed push still below the tier after the restart is not pushed there; it is pushed when it is back at the tier', { timeout: 60_000 }, async () => {
  const h = house('f13-still-below');
  await h.start(at(10));
  h.failing = true;
  await h.go(at(14), ODD());
  await h.go(at(14, 0, 0, 10), ODD('info'));
  h.stop();
  h.failing = false;
  await h.start(at(14, 5), ODD('info'));
  await h.go(at(14, 30), ODD('info'));
  assert.equal(h.pushes.length, 0, 'an info alert is not pushed');
  await h.go(at(15), ODD());
  assert.deepEqual(shown(h), ['15:00 warning Power · [High] Odd thing'], '★ back at the tier an hour after the restart: its push is made');
});

test('guard F1.3: a hold for the QUIET HOURS that is below the tier at the stop is left to the digest after the restart, as before', { timeout: 60_000 }, async () => {
  const h = house('f13-quiet-hold');
  await h.start(at(20));
  await h.go(at(23, 30), ODD());
  assert.deepEqual(h.queueOnFile(), ['x-odd-thing/warning'], 'control: held for the quiet hours');
  await h.go(at(1, 0, 1), ODD('info'));
  assert.equal(h.pendingOnFile('x-odd-thing'), 2, 'below the push tier, and no push of it failed: the record says so');
  h.stop();
  await h.start(at(5, 30, 1), ODD());
  await h.go(at(5, 31, 1), ODD());
  assert.deepEqual(h.tries.map((t) => t.title), [], 'no push of its own between the quiet hours and the digest');
  await h.go(at(6, 0, 1), ODD());
  assert.deepEqual(h.tries.map((t) => `${hhmm(t.atMs)} ${t.title}`), ['06:00 Power · Morning digest (1 alert)'], 'the digest is its delivery');
  assert.ok(h.pushes[0].body.includes('• [High] Odd thing') && !h.pushes[0].body.includes('its own push failed'), h.pushes[0].body);
});

test('★★ F1.3 pushPendingState: a push that failed is a push still to make at any level; below the tier with no failed push is 2', () => {
  const info = { severity: 'info' as const };
  assert.equal(pushPendingState({ notified: false, queued: true, failedSends: 2, alert: info }, 'warning'), 1, '★ a failed push, its alert an info now');
  assert.equal(pushPendingState({ notified: false, queued: true, failedSends: 2, alert: { severity: 'warning' } }, 'warning'), 1, 'control: at the tier (v1.220.2)');
  assert.equal(pushPendingState({ notified: false, alert: info }, 'warning'), 2, 'control: below the tier, nothing held');
  assert.equal(pushPendingState({ notified: false, queued: true, alert: info }, 'warning'), 2, 'control: below the tier, held for the quiet hours');
  assert.equal(pushPendingState({ notified: true, queued: true, failedSends: 1, alert: info }, 'warning'), 2, 'control: announced, a failed rise, eased below the tier');
  assert.equal(pushPendingState({ notified: false, queued: true, failedSends: 1, alert: { severity: 'info', annunciate: false } }, 'warning'), 2, 'control: muted: never pushed on its rise');
});

/* ══ F1.4 the digest heading over a push that failed ════════════════════════════════════════════════ */

test('★★★ F1.4 the digest lists a push that failed under a heading of its own, not under "Held during overnight quiet hours"', { timeout: 60_000 }, async () => {
  const h = house('f14-both');
  await h.start(at(20));
  await h.go(at(23, 30), NIGHT);
  h.failing = 'Odd'; // from 05:10 the channel refuses the push of the second alert; it takes the digest
  for (const [m, s] of [[10, 0], [10, 25], [11, 10]]) await h.go(at(5, m, 1, s), NIGHT, ODD());
  assert.equal(h.pushes.length, 0, 'control: nothing delivered before the digest');
  await h.go(at(6, 0, 1), NIGHT, ODD());
  const body = h.digests()[0]?.body ?? '(no digest)';
  assert.equal(h.digests()[0]?.title, 'Power · Morning digest (2 alerts)', 'both are counted');
  assert.match(body, /^Held during overnight quiet hours:\n\n• \[High\] Night thing\n\nAlerts whose own push failed:\n\n• \[High\] Odd thing \(its own push failed\)\n/,
    `★ the alert held from 23:30 under the quiet-hours heading, the push that failed at 05:10 under its own — ${body}`);
});

test('★★ F1.4 a digest whose only line is a push that failed says "(none)" under the quiet-hours heading', { timeout: 60_000 }, async () => {
  const h = house('f14-only-failed');
  await h.start(at(20));
  h.failing = 'Odd';
  for (const [m, s] of [[10, 0], [10, 25], [11, 10]]) await h.go(at(5, m, 1, s), ODD());
  await h.go(at(6, 0, 1), ODD());
  const body = h.digests()[0]?.body ?? '(no digest)';
  assert.match(body, /^Held during overnight quiet hours:\n\n\(none\)\n\nAlerts whose own push failed:\n\n• \[High\] Odd thing \(its own push failed\)\n/, body);
});

test('guard F1.4: a digest of quiet-hours holds reads as before, with no second heading', { timeout: 60_000 }, async () => {
  const h = house('f14-night-only');
  await h.start(at(20));
  await h.go(at(23, 30), NIGHT, ODD('critical'));
  await h.go(at(6, 0, 1), NIGHT, ODD('critical'));
  const body = h.digests()[0]?.body ?? '(no digest)';
  assert.match(body, /^Held during overnight quiet hours:\n\n• \[Critical\] Odd thing\n• \[High\] Night thing\n\n\(Every tier/, body);
  assert.ok(!body.includes('push failed'), body);
});

/* ══ F1.5 an alert that alternates between two levels: v1.220.2's rule is KEPT ══════════════════════ */
// The level kept for a failed hold is that of its LAST failed try, so a return to critical after a try of the warning is a
// rise: tried at once, and its waits start again. Kept at the most severe level that had failed (the first v1.220.3 patch),
// the return waited up to a minute: a critical that stood 20 to 40 s after the channel returned was pushed later than on
// v1.220.2, or only as "[High]", and the one count, never started again, left a warning ten minutes behind the channel.
// The cost that stays: an alert that changes level at every evaluation is tried at every evaluation while the channel is down.

const STEP_MS = 20_000;
const T0 = at(14);
/** The step (20 s each, from 14:00:00) of every try of a push of "Odd thing". */
const triedAtSteps = (h: ReturnType<typeof house>) => h.tries.filter((t) => t.title.includes('Odd thing')).map((t) => Math.round((t.atMs - T0) / STEP_MS));
const deliveredAtStep = (h: ReturnType<typeof house>, title: string, t0 = T0) => { const p = h.pushes.find((q) => q.title === `Power · ${title}`); return p ? Math.round((p.atMs - t0) / STEP_MS) : null; };

test('★★★ F1.5 a critical that returns after a failed try of the warning is tried at once: it is on the phone as "[Critical]" at the evaluation it returns at', { timeout: 90_000 }, async () => {
  // Never announced, the channel down: warning 14:00:00, critical 14:00:20 (the first rise), warning 14:00:40. The channel
  // returns. Critical again at 14:01:00, for one evaluation, then a warning.
  const h = house('f15-return');
  await h.start(at(10));
  h.failing = true;
  await h.step(T0 + 0 * STEP_MS, ODD('warning'));
  await h.step(T0 + 1 * STEP_MS, ODD('critical'));
  await h.step(T0 + 2 * STEP_MS, ODD('warning'));
  assert.deepEqual(triedAtSteps(h), [0, 1, 2], 'control: each of the three is tried, and each fails');
  h.failing = false;
  await h.step(T0 + 3 * STEP_MS, ODD('critical'));
  for (let k = 4; k <= 6; k++) await h.step(T0 + k * STEP_MS, ODD('warning'));
  assert.equal(deliveredAtStep(h, '[Critical] Odd thing'), 3, `★ pushed as a critical at 14:01:00, not as "[High]" at 14:01:20 — ${h.titles().join(' | ')}`);
  assert.ok(!h.titles().includes('[High] Odd thing'), `and nothing is said below what was pushed — ${h.titles().join(' | ')}`);
});

test('★★★ F1.5 the waits of a critical that returned start again: its next try is 20 s on, not a minute', { timeout: 90_000 }, async () => {
  // An alarm pushed at any hour, at night, the channel down: warning 02:00:00 (tries at steps 0, 2, 4, 8), critical at step 1
  // (the first rise) and again from step 11. The channel returns between steps 11 and 12.
  const N0 = at(2, 0, 1);
  const h = house('f15-return-waits');
  await h.start(at(20));
  h.failing = true;
  for (let k = 0; k <= 11; k++) await h.step(N0 + k * STEP_MS, ANY(k === 1 || k >= 11 ? 'critical' : 'warning'));
  const steps = h.tries.map((t) => Math.round((t.atMs - N0) / STEP_MS));
  assert.deepEqual(steps, [0, 1, 2, 4, 8, 11], 'control: the critical that returned at step 11 is tried at once, and fails');
  h.failing = false;
  for (let k = 12; k <= 15; k++) await h.step(N0 + k * STEP_MS, ANY('critical'));
  assert.equal(deliveredAtStep(h, '[Critical] Any-hour thing', N0), 12, `★ delivered at 02:04:00, 20 s after the try that failed, not at 02:04:40 — ${h.titles().join(' | ')}`);
});

test('★★ F1.5 a second visit to critical starts the count again: the warning after it is not ten minutes behind the channel', { timeout: 120_000 }, async () => {
  // Never announced, the channel down until 14:04:10: critical to 14:01:20 (tries at steps 0, 1, 3), a warning from step 5
  // (tried at 6), critical again at steps 9 and 10, a warning from step 11 (tried at 12, the second try since the rise of
  // step 9: its wait is 80 s). On v1.220.2 it is delivered at step 16, 14:05:20.
  const h = house('f15-count');
  await h.start(at(10));
  h.failing = true;
  const sev = (k: number): Alert['severity'] => (k <= 4 || k === 9 || k === 10 ? 'critical' : 'warning');
  for (let k = 0; k <= 12; k++) await h.step(T0 + k * STEP_MS, ODD(sev(k)));
  assert.deepEqual(triedAtSteps(h), [0, 1, 3, 6, 9, 10, 12], 'control: the tries while the channel is down');
  h.failing = false;
  for (let k = 13; k <= 17; k++) await h.step(T0 + k * STEP_MS, ODD('warning'));
  assert.equal(deliveredAtStep(h, '[High] Odd thing'), 16, `★ delivered at 14:05:20, not at 14:14:00 — ${h.titles().join(' | ')}`);
});

/* ══ F1.6 a try is due half an evaluation before its wait is over ═══════════════════════════════════ */

/** How far each evaluation is from its place on the 20 s grid, in ms: a few early, a few late, as the inputs of an
 *  evaluation arrive. All within a quarter of the 40 ms between two evaluations of this rig. */
const OFF_GRID_MS = [0, -5, 3, -8, -2, 4, -9, 1, -6, 2, -7, 5, -3, 0, -9, 6];

test('★★★ F1.6 evaluations a few milliseconds off their 20 s grid: a critical is tried again after 20 s, 40 s, then every 60 s, not one evaluation later whenever an evaluation comes early', { timeout: 60_000 }, async () => {
  const h = house('f16-critical');
  await h.start(at(10));
  h.failing = true;
  for (let k = 0; k < OFF_GRID_MS.length; k++) await h.step(T0 + k * STEP_MS + OFF_GRID_MS[k], ODD('critical'));
  assert.deepEqual(triedAtSteps(h), [0, 1, 3, 6, 9, 12, 15], '★ at 14:00:00, +20 s, +60 s, then a minute apart');
});

test('★★★ F1.6 a warning likewise: after 20 s, 40 s, 80 s, 160 s', { timeout: 60_000 }, async () => {
  const h = house('f16-warning');
  await h.start(at(10));
  h.failing = true;
  for (let k = 0; k < OFF_GRID_MS.length; k++) await h.step(T0 + k * STEP_MS + OFF_GRID_MS[k], ODD());
  assert.deepEqual(triedAtSteps(h), [0, 1, 3, 7, 15], '★ the doubling waits, each made at the evaluation it names');
});

test('★★ F1.6 an evaluation a quarter of an evaluation before the end of the 20 s is the one that makes the try', { timeout: 60_000 }, async () => {
  const h = house('f16-quarter');
  await h.start(at(10));
  h.failing = true;
  await h.step(T0, ODD());
  await h.step(T0 + STEP_MS - EVAL_MS * 0.25, ODD());
  assert.equal(h.tries.length, 2, '★ this is the evaluation the wait names: the next one is 20 s on');
  const early = (monitorModule as Record<string, unknown>).PUSH_RETRY_EARLY_MS;
  assert.equal(early, EVAL_MS / 2, 'a try is due half the time between two evaluations early (10 s of the 20 s of an installed add-on)');
});

test('guard F1.6: a wait is still a wait: an evaluation more than half an evaluation before its end makes no try, and no instant is tried twice', { timeout: 60_000 }, async () => {
  const h = house('f16-guard');
  await h.start(at(10));
  h.failing = true;
  await h.step(T0, ODD());
  await h.step(T0, ODD());
  assert.equal(h.tries.length, 1, 'one try at 14:00:00, however many evaluations see that instant');
  await h.step(T0 + 10_000, ODD());
  await h.step(T0 + STEP_MS - EVAL_MS * 0.75, ODD());
  assert.equal(h.tries.length, 1, 'three quarters of an evaluation before the 20 s are over: not yet');
  await h.step(T0 + STEP_MS, ODD());
  assert.equal(h.tries.length, 2, 'at 20 s: the retry');
  await h.step(T0 + STEP_MS, ODD());
  assert.equal(h.tries.length, 2, 'once');
});

/* ══ the same for an END whose send failed (endRetry) ═══════════════════════════════════════════════ */

test('★★ F1.6 an end likewise: a "Resolved" whose send fails is tried again after 20 s, 40 s, 80 s, 160 s, evaluations a few milliseconds off their grid or on it, as its WARN line says', { timeout: 60_000 }, async () => {
  for (const off of [OFF_GRID_MS, OFF_GRID_MS.map(() => 0)]) {
    const h = house(`f16-end-${off[1] === 0 ? 'on' : 'off'}-grid`);
    await h.start(at(10));
    await h.step(T0 - 10 * STEP_MS, ODD());
    await h.step(T0 - 9 * STEP_MS, ODD());
    assert.deepEqual(h.titles(), ['[High] Odd thing'], 'premise: the alert is on the phone');
    h.failing = true;
    for (let k = 0; k < off.length; k++) await h.step(T0 + k * STEP_MS + off[k]); // the alert has ended; the channel is down
    const ends = h.tries.filter((t) => t.title.includes('Resolved: Odd thing')).map((t) => Math.round((t.atMs - T0) / STEP_MS));
    assert.deepEqual(ends, [0, 1, 3, 7, 15], '★ each try at the evaluation its wait names (it was 0, 2, 5, 10 when an evaluation came a few milliseconds early)');
    assert.ok(h.logs.some((l) => l.includes('send failed for "Resolved: Odd thing"') && l.includes('tried again: after 20 s, then at doubling waits up to 10 min')), 'and that is what the line says');
    h.stop();
  }
});

/* ══ a hold put back at the start: counted as v1.220.2 counted it ═══════════════════════════════════
 * The failed rise of an ANNOUNCED alert was not kept on file by v1.220.2, which pushed it at the start as a new rise: a
 * failure there was its first, the next try 20 s on. A hold that was NEVER announced was kept on file, and the try of
 * the start was its second: 40 s, then 80 s (a critical a minute apart). Each keeps its count. */

test('★★ a failed rise that is put back after a restart is tried again 20 s after the try of the start failed, as on v1.220.2: not 40 s after it', { timeout: 60_000 }, async () => {
  // Announced as a warning at 14:00. At 14:10:00 it turns critical with the channel down. The add-on restarts; its first
  // evaluation, at 14:10:10, tries the critical again and fails. The channel returns.
  const h = house('restored-first-try');
  await h.start(at(10));
  await h.step(at(14, 0), ODD('warning'));
  h.failing = true;
  await h.step(at(14, 10), ODD('critical'));
  assert.equal(h.pendingOnFile('x-odd-thing'), 1, 'control: the failed rise is on the restart record as a push still to make');
  h.stop();
  const before = h.tries.length;
  await h.start(at(14, 10, 0, 10), ODD('critical'));
  assert.equal(h.tries.length - before, 1, 'control: the start tries it once, and that fails');
  h.failing = false;
  // 25 s after the start: past the 20 s of a first failure, short of the 40 s of a second.
  await h.step(at(14, 10, 0, 35), ODD('critical'));
  assert.deepEqual(h.titles(), ['[High] Odd thing', '[Critical] Odd thing'], `★ the critical is on the phone at the first evaluation after its 20 s — tried: ${h.tries.map((t) => `${hhmm(t.atMs)} ${t.title}`).join(' | ')}`);
});

test('★★★ a push that was NEVER announced, put back after a restart, is tried as v1.220.2 tried it: the start, 40 s on, then a minute apart (a critical) or at doubling waits (a warning)', { timeout: 90_000 }, async () => {
  // It fails at 14:00:00, the channel down. The add-on restarts; its first evaluation, at 14:00:09, tries it and fails.
  // The evaluations of the new process go on every 20 s from there, and the channel stays down.
  for (const [sev, want] of [['critical', [0, 2, 5, 8, 11, 14]], ['warning', [0, 2, 6, 14]]] as const) {
    const h = house(`restored-never-announced-${sev}`);
    await h.start(at(10));
    h.failing = true;
    await h.step(at(14, 0), ODD(sev));
    assert.equal(h.pendingOnFile('x-odd-thing'), 1, 'control: on the restart record as a push still to make');
    h.stop();
    const before = h.tries.length;
    await h.start(at(14, 0, 0, 9), ODD(sev));
    assert.equal(h.tries.length - before, 1, 'control: the start tries it once, and that fails');
    const R = h.tries[before].atMs; // the instant of that try (the clock flows while a process starts): the grid runs from it
    for (let k = 1; k <= 15; k++) await h.step(R + k * STEP_MS, ODD(sev));
    const steps = h.tries.slice(before).map((t) => Math.round((t.atMs - R) / STEP_MS));
    assert.deepEqual(steps, want, `★ ${sev}: counted as a first failure it was tried 20 s on, and every try after that came 20 s later than on v1.220.2`);
    h.stop();
  }
});

test('★★★ such a critical that eases a minute after the restart still reaches the phone as "[Critical]": the channel back 26 s after the try of the start', { timeout: 60_000 }, async () => {
  const h = house('restored-never-announced-eases');
  await h.start(at(10));
  h.failing = true;
  await h.step(at(14, 0), ODD('critical'));
  h.stop();
  const before = h.tries.length;
  await h.start(at(14, 0, 0, 9), ODD('critical')); // 14:00:09: tried, the channel is down
  assert.equal(h.tries.length - before, 1, 'control: the start tries it once, and that fails');
  const R = h.tries[before].atMs; // the instant of that try: the evaluations of the new process run 20 s apart from it
  await h.step(R + STEP_MS, ODD('critical')); // 14:00:29: still down
  h.failing = false; // the channel is back at 14:00:35
  await h.step(R + 2 * STEP_MS, ODD('critical')); // 14:00:49: the try v1.220.2 made
  await h.step(R + 3 * STEP_MS, ODD('warning')); // 14:01:09: the alert has eased
  await h.step(R + 4 * STEP_MS, ODD('warning'));
  assert.deepEqual(h.titles(), ['[Critical] Odd thing'], `★ tried at 14:00:29 and next at 14:01:09, it arrived only as "[High]" — tried: ${h.tries.map((t) => `${new Date(t.atMs - 7 * 3_600_000).toISOString().slice(11, 19)} ${t.title}`).join(' | ')}`);
});

// Which hold counts from one. v1.220.2 put back a hold of its own only for an alert that was never announced and stood at
// the push tier when the add-on stopped, and there the first failed try of the new process is the hold's second. The two
// holds that only v1.220.3 puts back (the failed rise above, and a failed push whose alert was below the tier at the stop)
// are of alerts that v1.220.2 pushed after the start as new: there that try is the first. The restart record says which
// is which (`fromOne`). The instants below are counted from the try of the start, which the clock of `start` does not fix.

/** The steps (20 s each) from `t0` of the sends tried from the `from`-th on. */
const stepsSince = (h: ReturnType<typeof house>, t0: number, from: number) => h.tries.slice(from).map((t) => Math.round((t.atMs - t0) / STEP_MS));
const SOC = (severity: Alert['severity'] = 'warning') => alert('soc-low-COREXXX00XXX0001-2', 'Pack nearly empty', severity);

test('★★★ a failed push of an alert that was never announced, put back after a restart, keeps the count it has on v1.220.2: its next try is 40 s after the try of the start, and a critical is on the phone then', { timeout: 60_000 }, async () => {
  // Never announced: a critical at 14:10:00 with the channel down. The add-on restarts; the try of its start fails. The
  // channel returns 30 s after that try. Counted as the hold's first, that try was followed by one 20 s on (the channel
  // still down) and the next 60 s on: the critical reached the phone 20 s later than on v1.220.2.
  const h = house('restored-never-announced');
  await h.start(at(10));
  h.failing = true;
  await h.step(at(14, 10), ODD('critical'));
  assert.equal(h.pendingOnFile('x-odd-thing'), 1, 'control: on the restart record as a push still to make');
  assert.deepEqual(h.fromOneOnFile(), [], 'control: and not on its list: v1.220.2 puts this hold back as well');
  h.stop();
  const before = h.tries.length;
  await h.start(at(14, 10, 0, 10), ODD('critical'));
  assert.equal(h.tries.length - before, 1, 'control: the start tries it once, and that fails');
  const s0 = h.tries[before].atMs;
  await h.step(s0 + STEP_MS, ODD('critical'));
  assert.equal(h.tries.length - before, 1, '★ no try 20 s after the one of the start: that one was the second of this hold');
  h.failing = false; // the channel returns 30 s after the try of the start
  await h.step(s0 + 2 * STEP_MS, ODD('critical'));
  assert.deepEqual(h.titles(), ['[Critical] Odd thing'], `★ on the phone 40 s after the try of the start, not 60 s after it — tried at steps ${stepsSince(h, s0, before).join(', ')}`);
});

test('★★ and its waits go on from that count, as on v1.220.2: a critical is tried 40 s, 100 s and 160 s after the try of the start, a warning 40 s, 120 s and 280 s after it', { timeout: 60_000 }, async () => {
  for (const [sev, want] of [['critical', [0, 2, 5, 8]], ['warning', [0, 2, 6, 14]]] as const) {
    const h = house(`restored-never-announced-${sev}`);
    await h.start(at(10));
    h.failing = true;
    await h.step(at(14, 10), ODD(sev));
    h.stop();
    const before = h.tries.length;
    await h.start(at(14, 10, 0, 10), ODD(sev));
    assert.equal(h.tries.length - before, 1, 'control: the start tries it once, and that fails');
    const s0 = h.tries[before].atMs;
    for (let k = 1; k <= want[want.length - 1]; k++) await h.step(s0 + k * STEP_MS, ODD(sev));
    assert.deepEqual(stepsSince(h, s0, before), want, `★ ${sev}: the steps of its tries from the try of the start (counted as a first: 0, 1, 3, 6 and 0, 1, 3, 7, 15)`);
    h.stop();
  }
});

test('★★★ a failed push whose alert was below the push tier at the stop is not a hold that v1.220.2 put back: after the restart its next try is 20 s after the try of the start, as on v1.220.2', { timeout: 60_000 }, async () => {
  // A warning at 14:10:00 with the channel down; an info at 14:10:20, when the add-on stops. v1.220.2 filed that "below
  // the tier" and pushed the critical that stood at its start as a new alert: a try that fails there is the first.
  const h = house('restored-below-tier');
  await h.start(at(10));
  h.failing = true;
  await h.step(at(14, 10), ODD());
  assert.deepEqual(h.fromOneOnFile(), [], 'control: at the push tier, its push failed: a hold that v1.220.2 puts back as well');
  await h.step(at(14, 10, 0, 20), ODD('info'));
  assert.equal(h.pendingOnFile('x-odd-thing'), 1, 'control: still a push to make (F1.3)');
  assert.deepEqual(h.fromOneOnFile(), ['x-odd-thing'], '★ and now on the list, though the 1 did not change: v1.220.2 filed it 2');
  h.stop();
  const before = h.tries.length;
  await h.start(at(14, 10, 0, 30), ODD('critical'));
  assert.equal(h.tries.length - before, 1, 'control: the start tries the critical once, and that fails');
  const s0 = h.tries[before].atMs;
  assert.deepEqual(h.fromOneOnFile(), [], 'a try of this process has failed at the tier: from here v1.220.2 holds it too');
  h.failing = false;
  await h.step(s0 + STEP_MS, ODD('critical'));
  assert.deepEqual(h.titles(), ['[Critical] Odd thing'], `★ on the phone 20 s after the try of the start, not 40 s after it — tried at steps ${stepsSince(h, s0, before).join(', ')}`);
});

test('guard: the waits of a failed rise put back after a restart double from its first failed try there: 20 s, then 40 s more, then a minute', { timeout: 60_000 }, async () => {
  const h = house('restored-rise-waits');
  await h.start(at(10));
  await h.step(at(14, 0), ODD('warning'));
  h.failing = true;
  await h.step(at(14, 10), ODD('critical'));
  assert.deepEqual(h.fromOneOnFile(), ['x-odd-thing'], 'control: the failed rise of an announced alert is on the list: v1.220.2 filed it 0');
  h.stop();
  const before = h.tries.length;
  await h.start(at(14, 10, 0, 10), ODD('critical'));
  assert.equal(h.tries.length - before, 1, 'control: the start tries it once, and that fails');
  const s0 = h.tries[before].atMs;
  for (let k = 1; k <= 6; k++) await h.step(s0 + k * STEP_MS, ODD('critical'));
  assert.deepEqual(stepsSince(h, s0, before), [0, 1, 3, 6], '★ only the first failed try of the new process is a first: the second is not counted as one again');
});

test('★★ a second restart before the hold put back has been tried: it is still a hold v1.220.2 has no failed push of, and its first failed try counts as the first', { timeout: 60_000 }, async () => {
  // "Pack nearly empty" waits five minutes before its push (SETTLE_PUSH_DEBOUNCE_MS): a dwell to restart in. Its push of
  // 14:05 fails; it is an info when the add-on stops. Back as a warning at the start of 14:06 it is put back, inside its
  // dwell, and the add-on restarts again at 14:07, where it is critical. v1.220.2 pushed that critical as a new alert,
  // after the same dwell.
  const h = house('restored-twice');
  await h.start(at(10));
  h.failing = true;
  await h.go(at(14), SOC());
  await h.go(at(14, 5, 0, 10), SOC());
  assert.equal(h.tries.length, 1, 'control: its push after the dwell fails');
  await h.go(at(14, 5, 0, 30), SOC('info'));
  assert.deepEqual(h.fromOneOnFile(), [SOC().id], 'control: below the tier at the stop: on the list');
  h.stop();
  await h.start(at(14, 6), SOC());
  assert.equal(h.tries.length, 1, 'control: put back inside its dwell: nothing is tried');
  assert.equal(h.pendingOnFile(SOC().id), 1, 'control: a push still to make');
  assert.deepEqual(h.fromOneOnFile(), [SOC().id], '★ at the tier again, and still on the list: no try of this process has failed');
  h.stop();
  await h.start(at(14, 7), SOC('critical'));
  assert.equal(h.tries.length, 1, 'control: put back again, and inside its dwell again');
  const s0 = at(14, 12, 0, 30); // its dwell of five minutes from the start of 14:07 is over
  await h.step(s0, SOC('critical'));
  assert.equal(h.tries.length, 2, 'control: its push after the dwell fails: the first failed try since the list named it');
  h.failing = false;
  await h.step(s0 + STEP_MS, SOC('critical'));
  assert.deepEqual(h.titles(), ['[Critical] Pack nearly empty'], `★ on the phone 20 s after that try, not 40 s after it — tried at steps ${stepsSince(h, s0, 1).join(', ')}`);
});

test('★★ the `fromOne` list (pushPendingFromOne): the 1s of the restart record whose hold v1.220.2 would not have put back; its loader', () => {
  const { pushPendingFromOne, loadPushPendingFromOne, loadPushPending } = monitorModule as Record<string, any>;
  const state = new Map<string, number>([['never', 1], ['rise', 1], ['low', 1], ['untried', 1], ['tried', 1], ['carried', 1], ['carried-plain', 1], ['decided', 0], ['below', 2]]);
  const tracked = new Map<string, unknown>([
    ['never', { notified: false, alert: { severity: 'warning' } }],                                                     // v1.220.2 puts it back too
    ['rise', { notified: true, alert: { severity: 'critical' } }],                                                      // v1.220.2 filed it 0
    ['low', { notified: false, alert: { severity: 'info' } }],                                                          // v1.220.2 filed it 2
    ['untried', { notified: false, restoredFromOne: true, alert: { severity: 'critical' } }],                           // put back from the list, no try has failed since
    ['tried', { notified: false, restoredFromOne: true, failedSeverity: 'critical', alert: { severity: 'critical' } }], // a try has failed since: v1.220.2 holds it too
    ['decided', { notified: true, alert: { severity: 'warning' } }],
    ['below', { notified: false, alert: { severity: 'info' } }],
  ]);
  assert.deepEqual(pushPendingFromOne(state, tracked, 'warning', new Set(['carried', 'decided', 'gone'])), ['carried', 'low', 'rise', 'untried'],
    '★ announced, below the tier, or put back from the list and not tried since; a carried entry keeps what was said of it; never a 0 or a 2; sorted');
  assert.deepEqual(pushPendingFromOne(new Map([['never', 1]]), tracked, 'critical', new Set()), ['never'], 'the tier is the one in force: a warning is below "critical"');
  const path = join(ROOT, 'from-one-pending.json');
  assert.deepEqual([...loadPushPendingFromOne(path)], [], 'no file: nothing is listed');
  writeFileSync(path, '{"v":1,"at":1,"tracked":{"a":1,"b":1},"fromOne":["b","a",3,null]}');
  assert.deepEqual([...loadPushPendingFromOne(path)], ['b', 'a'], '★ the ids on the list; anything that is not an id is left out');
  assert.deepEqual([...loadPushPending(path)], [['a', 1], ['b', 1]], 'the states are read as before');
  writeFileSync(path, '{"v":1,"at":1,"tracked":{"a":1}}');
  assert.deepEqual([...loadPushPendingFromOne(path)], [], 'a file of v1.220.2 has no list: every hold it files 1 is one it puts back');
  writeFileSync(path, '{"v":1,"at":1,"tracked":{"a":1},"fromOne":"a"}');
  assert.deepEqual([...loadPushPendingFromOne(path)], [], 'a list that is not a list');
  writeFileSync(path, '{"v":2,"at":1,"tracked":{"a":1},"fromOne":["a"]}');
  assert.deepEqual([...loadPushPendingFromOne(path)], [], 'another version of the file');
  for (const text of ['{"v":1,"fromOne":["a"', 'null']) {
    writeFileSync(path, text);
    assert.deepEqual([...loadPushPendingFromOne(path)], [], `unreadable, or not a record: ${text}`);
  }
});

test('by design: a second restart AFTER a try of the hold put back has failed: the try of that start counts as the second (40 s to the next), where v1.220.2, which had taken the alert as announced, tried its critical 20 s on', { timeout: 60_000 }, async () => {
  // A warning at 14:10:00 with the channel down; an info at 14:10:20, when the add-on stops. Back as a warning at the
  // start of 14:10:30, its hold is put back and tried, and that fails: a try v1.220.2 never made, since it left such a hold
  // to the digest and took the alert as announced (F1.3). The add-on restarts again and a critical stands at the start.
  // Here the hold is one whose try at the push tier has failed, which the list leaves out, so the try of this start is
  // its second. On v1.220.2 that critical was a new rise of an alert taken as announced, tried again 20 s on. Telling the
  // two apart would need v1.220.2's own books; the difference is recorded in the CHANGELOG ("Left as they are").
  const h = house('second-restart-after-a-try');
  await h.start(at(10));
  h.failing = true;
  await h.step(at(14, 10), ODD());
  await h.step(at(14, 10, 0, 20), ODD('info'));
  assert.deepEqual(h.fromOneOnFile(), ['x-odd-thing'], 'control: below the tier at the stop, so on the list');
  h.stop();
  const before2 = h.tries.length;
  await h.start(at(14, 10, 0, 30), ODD());
  for (let k = 1; k <= 2 && h.tries.length === before2; k++) await h.step(at(14, 10, 0, 30) + k * STEP_MS, ODD());
  assert.ok(h.tries.length > before2, 'control: the second process tries the warning (v1.220.2 made no try of it)');
  assert.ok(h.tries.slice(before2).every((t) => t.title.includes('[High] Odd thing')), 'control: as a warning');
  assert.equal(h.pendingOnFile('x-odd-thing'), 1, 'control: still a push to make');
  assert.deepEqual(h.fromOneOnFile(), [], 'control: and off the list: a try of this process has failed at the tier');
  const stop2 = h.tries[h.tries.length - 1].atMs;
  h.stop();
  const before3 = h.tries.length;
  await h.start(stop2 + 10_000, ODD('critical'));
  assert.equal(h.tries.length - before3, 1, 'control: the third process tries the critical at its start, and that fails');
  const s0 = h.tries[before3].atMs;
  h.failing = false; // the channel is back before the next evaluation
  await h.step(s0 + STEP_MS, ODD('critical'));
  assert.deepEqual(h.titles(), [], 'no try 20 s after the try of the start (v1.220.2 made one there)');
  await h.step(s0 + 2 * STEP_MS, ODD('critical'));
  assert.deepEqual(h.titles(), ['[Critical] Odd thing'], `on the phone 40 s after the try of the start — tried at steps ${stepsSince(h, s0, before3).join(', ')}`);
});

/* ══ an end whose send failed: its wait at the edge of the quiet hours ══════════════════════════════ */

test('★★ a "Resolved" whose send failed is tried at the last evaluation before the quiet hours, though its wait runs past 23:00: not left for 05:00 with the channel back', { timeout: 60_000 }, async () => {
  // A critical pushed at 22:50 ends at 22:58:20 with the channel down: tries at 22:58:20, 22:58:40 and 22:59:20, and the
  // next is due at 23:00:40, in the quiet hours, where no end is sent. The channel returns at 22:59:30.
  const h = house('end-quiet-edge');
  await h.start(at(20));
  await h.step(at(22, 50), ODD('critical'));
  assert.deepEqual(h.titles(), ['[Critical] Odd thing'], 'control: pushed');
  h.failing = true;
  for (const s of [20, 40, 60, 80]) await h.step(at(22, 58, 0, s));
  const resolves = () => h.tries.filter((t) => t.title === 'Power · Resolved: Odd thing').length;
  assert.equal(resolves(), 3, 'control: three tries of the "Resolved", at the waits of a failed send');
  h.failing = false;
  await h.step(at(22, 59, 0, 40));
  assert.equal(resolves(), 3, 'control: 22:59:40 is inside the wait, and the next evaluation is not yet in the quiet hours');
  // The last evaluation before 23:00: the next one, 40 ms on in this rig (20 s installed), is in the quiet hours.
  await h.step(at(23) - EVAL_MS * 0.75);
  assert.deepEqual(h.titles(), ['[Critical] Odd thing', 'Resolved: Odd thing'], '★ the card is dismissed before the night');
  for (const s of [0, 20, 40]) await h.step(at(23, 0, 0, s));
  assert.equal(resolves(), 4, 'and nothing is tried in the quiet hours');
});

test('★★ a "Resolved" first tried at the last evaluation before the quiet hours, the channel down, is tried once in it: the owed loop of that evaluation does not send it again', { timeout: 60_000 }, async () => {
  const h = house('end-quiet-edge-once');
  await h.start(at(20));
  await h.step(at(22, 50), ODD('critical'));
  assert.deepEqual(h.titles(), ['[Critical] Odd thing'], 'control: pushed');
  h.failing = true;
  await h.step(at(23) - EVAL_MS * 0.75); // the alert has ended; the next evaluation is in the quiet hours
  const resolves = () => h.tries.filter((t) => t.title === 'Power · Resolved: Odd thing').length;
  assert.equal(resolves(), 1, '★ one try: the wait of the try that has just failed holds in its own evaluation, at this edge too');
  assert.equal(h.logs.filter((l) => l.includes('send failed for "Resolved: Odd thing"')).length, 1, 'and one line');
  h.failing = false;
  for (const s of [0, 20, 40]) await h.step(at(23, 0, 0, s));
  assert.equal(resolves(), 1, 'nothing is tried in the quiet hours');
  await h.step(at(5, 0, 1));
  assert.deepEqual(h.titles(), ['[Critical] Odd thing', 'Resolved: Odd thing'], 'and it is sent when they end');
});
