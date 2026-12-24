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
 *   F1.5  an alert that alternates between two push-tier levels was tried at every evaluation while the channel was down:
 *         each failed try of the lower level forgot that the higher one had failed, so each return to it was a "rise";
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
import { mkdtempSync, rmSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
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

/* ══ F1.5 an alert that alternates between two levels ═══════════════════════════════════════════════ */

const STEP_MS = 20_000;
const T0 = at(14);
/** The step (20 s each, from 14:00:00) of every try of a push of "Odd thing". */
const triedAtSteps = (h: ReturnType<typeof house>) => h.tries.filter((t) => t.title.includes('Odd thing')).map((t) => Math.round((t.atMs - T0) / STEP_MS));

test('★★★ F1.5 an unannounced alert that alternates between warning and critical at every evaluation: the channel that is down is not tried at every evaluation', { timeout: 90_000 }, async () => {
  const h = house('f15-alternates');
  await h.start(at(10));
  h.failing = true;
  const STEPS = 45; // fifteen minutes
  for (let k = 0; k <= STEPS; k++) await h.step(T0 + k * STEP_MS, ODD(k % 2 === 0 ? 'warning' : 'critical'));
  const steps = triedAtSteps(h);
  const said = `tried at steps ${steps.join(' ')}`;
  assert.deepEqual(steps.slice(0, 2), [0, 1], `control: the warning is tried as it rises, and the first rise to critical at once — ${said}`);
  assert.equal(h.tries[1].title, 'Power · [Critical] Odd thing');
  assert.ok(steps.length <= 20, `★ ${steps.length} tries in fifteen minutes, not one at each of the ${STEPS + 1} evaluations — ${said}`);
  const gaps = steps.slice(1).map((s, i) => s - steps[i]);
  assert.ok(Math.max(...gaps) <= 3, `and never further than a minute from the next try: it is a critical every other evaluation — ${said}`);
  assert.ok(steps.length >= 14, `about one try a minute — ${said}`);
  // The channel returns: the critical is on the phone within a minute and one evaluation.
  h.failing = false;
  let k = STEPS + 1;
  for (; k <= STEPS + 12 && !h.titles().includes('[Critical] Odd thing'); k++) await h.step(T0 + k * STEP_MS, ODD(k % 2 === 0 ? 'warning' : 'critical'));
  assert.ok(h.titles().includes('[Critical] Odd thing') && k - 1 - (STEPS + 1) <= 4, `★ delivered ${k - 1 - (STEPS + 1)} evaluation(s) after the channel returned — ${h.titles().join(' | ')}`);
});

test('★★ F1.5 a second rise to critical: tried at once when the try before it is a minute old, and no later than a minute after that try otherwise', { timeout: 90_000 }, async () => {
  // Warning from 14:00:00, the channel down: tries at steps 0, 1, 3, 7. Critical at step 8 (the first rise), a warning again
  // from step 9: tries at 9, 11, 15, and the next is due at step 23.
  const sevAt = (k: number, criticalAt: number[]): Alert['severity'] => (criticalAt.includes(k) ? 'critical' : 'warning');
  const old = house('f15-rise-old');
  await old.start(at(10));
  old.failing = true;
  for (let k = 0; k <= 19; k++) await old.step(T0 + k * STEP_MS, ODD(sevAt(k, [8, 19])));
  assert.deepEqual(triedAtSteps(old), [0, 1, 3, 7, 8, 9, 11, 15, 19],
    '★ critical again at step 19, 80 s after the try of step 15: tried at once, not at step 23 (the first rise, at step 8, was tried at once too)');
  assert.equal(old.tries.slice(-1)[0].title, 'Power · [Critical] Odd thing');

  const soon = house('f15-rise-soon');
  await soon.start(at(10));
  soon.failing = true;
  for (let k = 0; k <= 19; k++) await soon.step(T0 + k * STEP_MS, ODD(sevAt(k, [8, 16, 17, 18, 19])));
  const steps = triedAtSteps(soon);
  const next = steps.find((s) => s > 15);
  assert.ok(next != null && next <= 18, `★ critical again from step 16, 20 s after the try of step 15: its next try is no later than a minute after that one (step 18), not at step 23 — tried at steps ${steps.join(' ')}`);
});

test('★★ F1.5 the same a few milliseconds off the grid: the critical that returned is tried at the evaluation a minute after the try before it, not one later', { timeout: 90_000 }, async () => {
  // As above: tries at steps 0, 1, 3, 7, 8 (the first rise), 9, 11, 15; critical again from step 16. The try of step 15 was
  // made 5 ms late and the evaluation of step 18 comes 5 ms early: it is 59.99 s after that try, and it is the one a
  // minute names. The next evaluation is 20 s on.
  const offMs = (k: number) => (k === 15 ? 5 : k === 18 ? -5 : 0);
  const h = house('f15-rise-off-grid');
  await h.start(at(10));
  h.failing = true;
  for (let k = 0; k <= 19; k++) await h.step(T0 + k * STEP_MS + offMs(k), ODD([8, 16, 17, 18, 19].includes(k) ? 'critical' : 'warning'));
  assert.deepEqual(triedAtSteps(h), [0, 1, 3, 7, 8, 9, 11, 15, 18], '★ at step 18, a minute after the try of step 15: not at step 19, and not before its minute either');
  assert.equal(h.tries.slice(-1)[0].title, 'Power · [Critical] Odd thing');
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
