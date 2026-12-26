/**
 * v1.220.3 — WHICH FAILED HOLD, PUT BACK AT A START, COUNTS ITS FIRST FAILED TRY THERE AS THE FIRST. Through the REAL
 * alert monitor, on the clock of sendsAndDigestSmall.test.ts (`step`: the clock stands at the instant named, and an
 * evaluation takes that instant together with its alert set; `go`: the clock is set and flows on).
 *
 * v1.220.2 put back one failed hold only: an alert that was never announced and stood AT the push tier when the add-on
 * stopped (its restart record said 1). It restored the hold with one failed send on its books, so the try of the start,
 * when it failed, was the hold's SECOND: the next 40 s on, then 80 s (a critical a minute apart).
 * v1.220.3 puts back two more, both of alerts that v1.220.2 pushed after the start as NEW, where a failed try was the
 * FIRST (the next 20 s on):
 *   - the failed rise of an alert already announced (v1.220.2 filed it 0);
 *   - a failed push whose alert stood BELOW the push tier when the add-on stopped (v1.220.2 filed it 2).
 * Which is which cannot be read off the hold after the restart: the unannounced hold of the second kind looks like the
 * one v1.220.2 put back, and `notified` is also set by a retry the policy keeps on screen. The process that stops says
 * it: the `fromOne` list of the restart record (pushPendingFromOne), read at the restore into the entry's mark
 * (restoredFromOne), which alone decides the count.
 *
 * The defect these hold (the first form of this rule, `restoredHold = … && existing.notified`): the hold below the tier at the stop counted
 * from two. A critical that returned after the restart and failed once was tried again 40 s on where v1.220.2 tried it
 * 20 s on: with the channel back in between it reached the phone 20 to 40 s later, only as "[High]", or not at all,
 * though without the restart both versions deliver it. And a hold v1.220.2 put back, whose try of the start the policy
 * kept on screen, counted from one where v1.220.2 counts on from two.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Alert } from '../src/alerts.js';

const keepAlive = setInterval(() => {}, 1_000);
const ROOT = mkdtempSync(join(tmpdir(), 'ef-from-one-'));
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
/** The clock is SET, it does not run on: evaluations follow one another within milliseconds of real time, and a wait tested at its exact bound was
 *  otherwise decided by how busy the machine is. */
let standsAt = realNow();
Date.now = () => standsAt;

const { makeRecorderStub } = await import('./helpers/recorderStub.js');
const monitorModule = await import('../src/alertMonitor.js');
const { startAlertMonitor } = monitorModule;
const { SnapshotStore } = await import('../src/snapshot.js');
const { notePollOk } = await import('../src/telemetryBlind.js');
const { resetAlertOnsetCacheForTests } = await import('../src/alertOnset.js');
const { updateAlertSettings } = await import('../src/alertSettings.js');

/** A time at the site (UTC−7) on 2026-12-21. */
const at = (h: number, m = 0, s = 0) => Date.UTC(2026, 11, 21, h + 7, m, s);
const setClock = (ms: number) => { standsAt = ms; notePollOk(ms); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const stops: Array<() => void> = [];
beforeEach(() => {
  for (const s of stops.splice(0)) s();
  standsAt = realNow();
  resetAlertOnsetCacheForTests();
  if (existsSync(process.env.ALERT_ONSET_PATH!)) unlinkSync(process.env.ALERT_ONSET_PATH!);
  updateAlertSettings({ priorityEnabled: { high: true, critical: true } }, 'test');
});
after(() => {
  for (const s of stops.splice(0)) s();
  standsAt = realNow();
  clearInterval(keepAlive);
  rmSync(ROOT, { recursive: true, force: true });
});

const alert = (id: string, title: string, severity: Alert['severity'] = 'warning'): Alert =>
  ({ id, title, severity, category: 'Battery', device: 'System', detail: `${title} detail`, source: 'threshold' });
const ODD = (severity: Alert['severity'] = 'warning') => alert('x-odd-thing', 'Odd thing', severity);
/** An alert whose push waits five minutes (pushDebounceMsFor: the settle family): a dwell to restart in. The serial is made up. */
const SOC = (severity: Alert['severity'] = 'warning') => alert('soc-low-COREXXX00XXX0001-2', 'Pack nearly empty', severity);

function house(name: string) {
  const files = { notify: join(ROOT, `${name}-notify.json`), digest: join(ROOT, `${name}-digest.json`), cleared: join(ROOT, `${name}-cleared.json`) };
  const pendingPath = files.notify.replace(/(\.json)?$/, '-pending.json');
  const h = {
    standing: [] as Alert[],
    /** `step`: the instant and the alert set the next evaluation takes, together. */
    next: null as { ms: number; standing: Alert[] } | null,
    pushes: [] as Array<{ title: string; severity?: string; atMs: number }>,
    /** Every send that was tried, delivered or not. */
    tries: [] as Array<{ title: string; atMs: number }>,
    logs: [] as string[],
    failing: false,
    /** The worker feeds that have not answered yet (their alerts are unknown, not gone). */
    cold: [] as string[],
    stop: () => { for (const s of stops.splice(0)) s(); },
    passes: async (_n: number) => {},
    /** The clock stands at `ms` at once; four evaluations run. */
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
          if (h.cold.includes(n)) throw new Error('the worker is busy');
          if (n === 'alarmForecast') return null;
          if (n !== 'curtailmentAlerts') return [];
          if (h.next) { standsAt = h.next.ms; h.standing = h.next.standing; }
          return h.standing;
        } } as any,
        stormPrep: async () => [],
        captureLrFeatures: (async () => null) as any,
        send: (async (_cfg: unknown, m: { title: string; body: string; severity?: string }) => {
          h.tries.push({ title: m.title, atMs: Date.now() });
          if (h.failing) throw new Error('the channel is down');
          h.pushes.push({ title: m.title, severity: m.severity, atMs: Date.now() });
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
    /** What the restart record (notify-state-pending.json) says of one alert's push, and its `fromOne` list. */
    pendingOnFile: (id: string): number | undefined => (existsSync(pendingPath) ? (JSON.parse(readFileSync(pendingPath, 'utf8')).tracked as Record<string, number>)[id] : undefined),
    fromOneOnFile: (): string[] | undefined => (existsSync(pendingPath) ? (JSON.parse(readFileSync(pendingPath, 'utf8')) as { fromOne?: string[] }).fromOne : undefined),
  };
  return h;
}
type House = ReturnType<typeof house>;
const hms = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(11, 19);
/** The pushes as the phone shows them: "HH:MM:SS title". */
const shown = (h: House) => h.pushes.map((p) => `${hms(p.atMs)} ${p.title.replace(/^Power · /, '')}`);
const tried = (h: House, from = 0) => h.tries.slice(from).map((t) => `${hms(t.atMs)} ${t.title.replace(/^Power · /, '')}`).join(' | ');

const STEP_MS = 20_000;
const T0 = at(14, 0, 0);
/** The evaluations of the process after the restart, where the alert returns: 14:01:29, 14:01:49, … */
const G = at(14, 1, 29);
/** The steps (20 s each) from `t0` of the sends tried from the `from`-th on. */
const stepsSince = (h: House, t0: number, from: number) => h.tries.slice(from).map((t) => Math.round((t.atMs - t0) / STEP_MS));

/**
 * A push of `first` fails at 14:00:00; at 14:00:20 the alert is an info (below the push tier), and the add-on stops. Its
 * next process starts at 14:00:25, the alert still an info. From 14:01:29 the alert follows `then`, one level for each
 * 20 s evaluation; the channel is back from the evaluation numbered `backAt`.
 */
async function belowTheTierAtTheStop(name: string, p: { first: Alert['severity']; restart: boolean; then: Alert['severity'][]; backAt: number }): Promise<House> {
  const h = house(name);
  await h.start(at(10));
  h.failing = true;
  await h.step(T0, ODD(p.first));
  assert.deepEqual(h.fromOneOnFile(), [], 'control: at the push tier, never announced: a hold that v1.220.2 puts back as well');
  await h.step(T0 + STEP_MS, ODD('info'));
  assert.equal(h.pendingOnFile('x-odd-thing'), 1, 'control: still a push to make (F1.3)');
  assert.deepEqual(h.fromOneOnFile(), ['x-odd-thing'], '★ and on the list from here, though its 1 did not change: v1.220.2 filed it 2');
  if (p.restart) {
    h.stop();
    await h.start(at(14, 0, 25), ODD('info'));
  }
  assert.equal(h.tries.length, 1, 'control: nothing is sent of an alert below the push tier');
  for (let k = 0; k < p.then.length; k++) {
    if (k === p.backAt) h.failing = false;
    await h.step(G + k * STEP_MS, ODD(p.then[k]));
  }
  return h;
}

/* ══ the hold that stood below the push tier at the stop ════════════════════════════════════════════ */

test('★★★ a failed push, its alert below the push tier at the stop: the critical that returns after the restart for 40 s, the channel back before the next evaluation, is on the phone 20 s after its failed try, as without a restart and as on v1.220.2', { timeout: 60_000 }, async () => {
  const then: Alert['severity'][] = ['critical', 'critical', 'info', 'info'];
  const control = await belowTheTierAtTheStop('below-no-restart', { first: 'warning', restart: false, then, backAt: 1 });
  assert.deepEqual(shown(control), ['14:01:49 [Critical] Odd thing'], `control, no restart: tried at 14:01:29 (failed) and at 14:01:49 — ${tried(control)}`);
  const h = await belowTheTierAtTheStop('below-restart', { first: 'warning', restart: true, then, backAt: 1 });
  assert.deepEqual(shown(h), ['14:01:49 [Critical] Odd thing'], `★ the restart alone lost it: tried at 14:01:29 and next due at 14:02:09, when it was an info again — ${tried(h)}`);
});

test('★★★ such a critical that eases to a warning after 40 s reaches the phone as "[Critical]", not only as "[High]" 20 s later', { timeout: 60_000 }, async () => {
  const h = await belowTheTierAtTheStop('below-eases', { first: 'critical', restart: true, then: ['critical', 'critical', 'warning', 'warning'], backAt: 1 });
  assert.deepEqual(shown(h), ['14:01:49 [Critical] Odd thing'], `★ — ${tried(h)}`);
});

test('★★ and its waits double from that first failed try, as on v1.220.2: a critical 20 s, 60 s, then a minute apart; a warning 20 s, 60 s, 140 s, 300 s', { timeout: 90_000 }, async () => {
  for (const [sev, want] of [['critical', [0, 1, 3, 6, 9]], ['warning', [0, 1, 3, 7, 15]]] as const) {
    const h = await belowTheTierAtTheStop(`below-waits-${sev}`, { first: 'warning', restart: true, then: Array.from({ length: want[want.length - 1] + 1 }, () => sev), backAt: 999 });
    assert.deepEqual(stepsSince(h, G, 1), want, `★ ${sev}: counted from two it was tried at steps 0, 2, 5, 8 (a critical) and 0, 2, 6, 14 (a warning) — ${tried(h, 1)}`);
    h.stop();
  }
});

test('★★★ the same hold with the critical standing AT the start: the try of the start fails, and the next is 20 s on (v1.220.2 pushed that critical as a new alert)', { timeout: 60_000 }, async () => {
  const h = house('below-critical-at-start');
  await h.start(at(10));
  h.failing = true;
  await h.step(T0, ODD('critical'));
  await h.step(T0 + STEP_MS, ODD('info'));
  assert.deepEqual(h.fromOneOnFile(), ['x-odd-thing']);
  h.stop();
  await h.start(at(14, 0, 30), ODD('critical'));
  assert.equal(h.tries.length, 2, 'control: the start tries the critical once, and that fails');
  const s0 = h.tries[1].atMs;
  assert.deepEqual(h.fromOneOnFile(), [], 'a try of this process has failed at the tier: a failed hold like any other from here (v1.220.2 files this one 1 as well)');
  h.failing = false;
  await h.step(s0 + STEP_MS, ODD('critical'));
  assert.deepEqual(h.pushes.map((p) => p.title), ['Power · [Critical] Odd thing'], `★ on the phone 20 s after the try of the start, not 40 s after it — steps ${stepsSince(h, s0, 1).join(', ')}`);
});

/* ══ the two holds that keep the count they had ═════════════════════════════════════════════════════ */

test('control ★★★ a failed push that was never announced and stood AT the tier at the stop is not on the list: the try of the start is its second, as on v1.220.2 (40 s, then a minute apart)', { timeout: 60_000 }, async () => {
  const h = house('at-the-tier');
  await h.start(at(10));
  h.failing = true;
  await h.step(T0, ODD('critical'));
  assert.equal(h.pendingOnFile('x-odd-thing'), 1);
  assert.deepEqual(h.fromOneOnFile(), [], 'not on the list: v1.220.2 puts this hold back as well');
  h.stop();
  await h.start(at(14, 0, 9), ODD('critical'));
  assert.equal(h.tries.length, 2, 'control: the start tries it once, and that fails');
  const s0 = h.tries[1].atMs;
  for (let k = 1; k <= 5; k++) await h.step(s0 + k * STEP_MS, ODD('critical'));
  assert.deepEqual(stepsSince(h, s0, 1), [0, 2, 5], `★ counted from one it was tried at steps 0, 1, 3 — ${tried(h, 1)}`);
});

test('control ★★ the failed rise of an announced alert is on the list: its first failed try after the restart is the first, and only that one (20 s, then 40 s more, then a minute)', { timeout: 60_000 }, async () => {
  const h = house('announced-rise');
  await h.start(at(10));
  await h.step(T0, ODD('warning'));
  assert.deepEqual(h.pushes.map((p) => p.title), ['Power · [High] Odd thing'], 'premise: announced as a warning');
  h.failing = true;
  await h.step(at(14, 10), ODD('critical'));
  assert.equal(h.pendingOnFile('x-odd-thing'), 1);
  assert.deepEqual(h.fromOneOnFile(), ['x-odd-thing'], 'on the list: v1.220.2 filed it 0 and pushed the rise after the start as new');
  h.stop();
  await h.start(at(14, 10, 10), ODD('critical'));
  assert.equal(h.tries.length, 3, 'control: the start tries the rise once, and that fails');
  const s0 = h.tries[2].atMs;
  for (let k = 1; k <= 6; k++) await h.step(s0 + k * STEP_MS, ODD('critical'));
  assert.deepEqual(stepsSince(h, s0, 2), [0, 1, 3, 6], `★ — ${tried(h, 2)}`);
});

test('★★ a hold that v1.220.2 puts back too, whose try of the start the policy keeps on screen: `notified` is set with the hold still standing, and a later rise that fails is still counted on from two', { timeout: 60_000 }, async () => {
  // A warning's push fails at 14:00:00 (never announced, at the tier: 1 on both versions, not on the list). The add-on
  // restarts; before its first try "High" is turned off, so that try makes no send. At 14:10:09 the alert turns critical
  // with the channel down. v1.220.2 tries it at 14:10:09, 14:10:49, 14:11:49: the count of the hold it put back runs on.
  const h = house('kept-on-screen');
  await h.start(at(10));
  h.failing = true;
  await h.step(T0, ODD('warning'));
  assert.deepEqual(h.fromOneOnFile(), []);
  h.stop();
  updateAlertSettings({ priorityEnabled: { high: false } }, 'test');
  await h.start(at(14, 0, 9), ODD('warning'));
  assert.equal(h.tries.length, 1, 'control: the try of the start makes no send');
  assert.ok(h.logs.some((l) => l.includes('suppressed "Odd thing" (warning)')), 'control: the policy kept it on screen');
  const R = at(14, 10, 9);
  for (let k = 0; k <= 5; k++) await h.step(R + k * STEP_MS, ODD('critical'));
  assert.deepEqual(stepsSince(h, R, 1), [0, 2, 5], `★ read off \`notified\` it counted from one: 14:10:09, 14:10:29, 14:11:09 — ${tried(h, 1)}`);
});

/* ══ the list across a second restart ═══════════════════════════════════════════════════════════════ */

test('★★ a hold put back from the list and restarted on before any try of it (inside its push dwell) stays on the list: its first failed try, two restarts on, is the first', { timeout: 60_000 }, async () => {
  const h = house('restarted-in-the-dwell');
  await h.start(at(10));
  h.failing = true;
  await h.go(at(14), SOC());
  await h.go(at(14, 5, 10), SOC());
  assert.equal(h.tries.length, 1, 'control: its push after the five minutes fails');
  await h.go(at(14, 5, 30), SOC('info'));
  assert.deepEqual(h.fromOneOnFile(), [SOC().id], 'control: below the tier at the stop: on the list');
  h.stop();
  await h.start(at(14, 6), SOC());
  assert.equal(h.tries.length, 1, 'control: put back inside its dwell: nothing is tried');
  assert.equal(h.pendingOnFile(SOC().id), 1);
  assert.deepEqual(h.fromOneOnFile(), [SOC().id], '★ at the tier again and unannounced, as a hold v1.220.2 puts back; still on the list, since no try has failed');
  h.stop();
  await h.start(at(14, 7), SOC('critical'));
  assert.equal(h.tries.length, 1, 'control: put back again, inside its dwell again');
  const s0 = at(14, 12, 30);
  await h.step(s0, SOC('critical'));
  assert.equal(h.tries.length, 2, 'control: its push after the dwell fails');
  h.failing = false;
  await h.step(s0 + STEP_MS, SOC('critical'));
  assert.deepEqual(h.pushes.map((p) => p.title), ['Power · [Critical] Pack nearly empty'], `★ 20 s after that try (v1.220.2 pushed this critical as a new alert) — ${tried(h, 1)}`);
});

test('★★ an alert whose feed has not answered at a start is carried on the record with its place on the list: one more restart on, its first failed try is the first', { timeout: 60_000 }, async () => {
  // A learned circuit anomaly waits 8 minutes before its push and belongs to a worker feed (the serial is made up). Its push
  // fails at 14:09; at 14:09:30 it is an info, and the add-on stops: 1, and on the list. The next process finds the worker
  // busy: the alert is unknown, not gone, and its entry is carried as the process before wrote it. That process stops too.
  const BASE = (severity: Alert['severity'] = 'warning'): Alert => ({ ...alert('baseline-ch3_w-PANEXXX00XXX0001', 'Circuit 3 load unusual for the hour', severity), source: 'learned' });
  const h = house('carried');
  await h.start(at(10));
  h.failing = true;
  await h.go(at(14), BASE());
  await h.go(at(14, 9), BASE());
  assert.equal(h.tries.length, 1, 'control: its push after the eight minutes fails');
  await h.go(at(14, 9, 30), BASE('info'));
  assert.deepEqual(h.fromOneOnFile(), [BASE().id], 'control: below the tier at the stop: on the list');
  h.stop();
  h.cold = ['baselineAlerts'];
  await h.start(at(14, 10));
  assert.equal(h.pendingOnFile(BASE().id), 1, 'control: carried: the alert was not evaluated in this process');
  assert.deepEqual(h.fromOneOnFile(), [BASE().id], '★ and it keeps its place on the list');
  h.stop();
  h.cold = [];
  await h.start(at(14, 11), BASE());
  assert.equal(h.tries.length, 1, 'control: put back inside its dwell: nothing is tried');
  const s0 = at(14, 19, 30);
  await h.step(s0, BASE());
  assert.equal(h.tries.length, 2, 'control: its push after the dwell fails');
  h.failing = false;
  await h.step(s0 + STEP_MS, BASE());
  assert.deepEqual(shown(h), ['14:19:50 [Medium] Circuit 3 load unusual for the hour'], `★ 20 s after that try — ${tried(h, 1)}`);
});

/* ══ the list and its loader, as functions ══════════════════════════════════════════════════════════ */

test('★★ pushPendingFromOne: of the 1s, the announced, the ones below the tier and the ones put back from the list and not tried since; a carried entry keeps its place; loadPushPendingFromOne reads it back', () => {
  const { pushPendingFromOne, loadPushPendingFromOne, loadPushPending } = monitorModule as Record<string, any>;
  const state = new Map<string, number>([['z-rise', 1], ['never', 1], ['low', 1], ['untried', 1], ['tried', 1], ['carried', 1], ['carried-unlisted', 1], ['decided', 0], ['below', 2], ['muted', 3]]);
  const tracked = new Map<string, unknown>([
    ['z-rise', { notified: true, alert: { severity: 'critical' } }],                                                    // v1.220.2 filed it 0
    ['never', { notified: false, alert: { severity: 'warning' } }],                                                     // v1.220.2 files it 1 and puts it back
    ['low', { notified: false, alert: { severity: 'info' } }],                                                          // v1.220.2 filed it 2
    ['untried', { notified: false, restoredFromOne: true, alert: { severity: 'critical' } }],                           // put back from the list, no try has failed since
    ['tried', { notified: false, restoredFromOne: true, failedSeverity: 'critical', alert: { severity: 'critical' } }], // a try has failed since, at the tier: a failed hold like any other
    ['decided', { notified: true, alert: { severity: 'warning' } }],
    ['below', { notified: false, alert: { severity: 'info' } }],
    ['muted', { notified: false, alert: { severity: 'info' } }],
  ]);
  assert.deepEqual(pushPendingFromOne(state, tracked, 'warning', new Set(['carried', 'decided', 'below', 'gone'])), ['carried', 'low', 'untried', 'z-rise'],
    '★ sorted; never a 0, a 2 or a 3, whatever the entry or the list of before says; an entry not tracked here is listed only if it was');
  assert.deepEqual(pushPendingFromOne(new Map([['never', 1]]), tracked, 'critical', new Set()), ['never'], 'the tier is the one in force: a warning is below "critical"');
  const path = join(ROOT, 'from-one-pending.json');
  assert.deepEqual([...loadPushPendingFromOne(path)], [], 'no file: nothing is listed');
  writeFileSync(path, '{"v":1,"at":1,"tracked":{"a":1,"b":1},"fromOne":["b","a",3,null]}');
  assert.deepEqual([...loadPushPendingFromOne(path)], ['b', 'a'], '★ the ids on the list; what is not an id is left out');
  assert.deepEqual([...loadPushPending(path)], [['a', 1], ['b', 1]], 'the states are read as before, the list beside them');
  writeFileSync(path, '{"v":1,"at":1,"tracked":{"a":1}}');
  assert.deepEqual([...loadPushPendingFromOne(path)], [], 'a file of v1.220.2 has no list: every hold it files 1 is one it puts back itself');
  for (const text of ['{"v":1,"at":1,"tracked":{"a":1},"fromOne":"a"}', '{"v":2,"at":1,"tracked":{"a":1},"fromOne":["a"]}', '{"v":1,"fromOne":["a"', 'null']) {
    writeFileSync(path, text);
    assert.deepEqual([...loadPushPendingFromOne(path)], [], `not a list, another version, unreadable, not a record: ${text}`);
  }
});
