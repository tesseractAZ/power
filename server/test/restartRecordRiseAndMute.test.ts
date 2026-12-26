/**
 * v1.220.3 — two things the restart record (notify-state-pending.json, pushPendingState) did not carry, through the REAL
 * alert monitor.
 *   (B) A RISE WHOSE PUSH FAILED. An alert pushed at a lower level turns critical, the push of that rise fails, and the
 *       add-on restarts while the morning digest is still due. The record filed it as decided (0), so the restored hold
 *       was a plain night hold: the digest of the first pass listed it without "(its own push failed)", settled it at
 *       critical, and the critical never arrived on its own. It is filed as a push still to make (1) and restored as a
 *       failed hold, as the first push of an alert already was (v1.220.2).
 *   (C) MUTED WHEN THE ADD-ON STOPPED. An alert that had never been announced because it was muted was filed as decided
 *       (0), seeded as announced at the next start, and never pushed when its mute ended. It is filed 3 (muted, never
 *       announced): the next start does not take it as announced, and it is pushed once when it stands without its mute
 *       (held for the digest in the quiet hours). One that was announced before its mute stays decided.
 *       THE ROSTER GUARD: an off-panel Core is muted only after OFF_PANEL_DEMOTE_TICKS evaluations of a roster that has
 *       been read, so for the first evaluations after every start its alerts stand without a mute. Such an alert is not
 *       pushed on those evaluations (rosterGuardHolds), for at most ten minutes after this process first saw it.
 * "control" tests pin what must not change (they pass on v1.220.2 too); "guard" tests pin what the fix itself must not
 * break. Harness as in failedSendsAndDigestHour.test.ts.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Alert } from '../src/alerts.js';
import type { DeviceSnapshot } from '../src/snapshot.js';


const keepAlive = setInterval(() => {}, 1_000);
const ROOT = mkdtempSync(join(tmpdir(), 'ef-restart-record-'));
process.env.DB_PATH = join(ROOT, 'ecoflow.db');
process.env.ALERT_EVAL_MS = '40';
process.env.ALERT_FEED_BUDGET_MS = '300';
process.env.ALERT_DEBOUNCE_MS = '0';
process.env.SITE_TIMEZONE = 'America/Phoenix';
process.env.NOTIFY_QUIET_HOURS = '23-05';
process.env.NOTIFY_DIGEST_HOUR = '6';
// An off-panel Core is muted from its 8th evaluation off a roster that has been read (3 in production): a start waits
// four evaluations, so every start below ends inside the warm-up.
process.env.OFF_PANEL_DEMOTE_TICKS = '8';
process.env.ALERT_ONSET_PATH = join(ROOT, 'alert-onset.json');
process.env.IDLE_POOL_STATE_PATH = join(ROOT, 'idle-pool.json');
process.env.VDIFF_KNEE_STATE_PATH = join(ROOT, 'knee.json');
process.env.DEFECTIVE_PACK_LATCH_PATH = join(ROOT, 'latch.json');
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

/** A time at the site (UTC−7) on 2026-12-21; `day` 1 is the next day. */
const at = (h: number, m = 0, day = 0, s = 0) => Date.UTC(2026, 11, 21 + day, h + 7, m, s);
const setClock = (ms: number) => { standsAt = ms; notePollOk(ms); };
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
/** Muted by its producer (a condition gate: balancing, an onset hold): on screen, never spoken or pushed. */
const muted = (a: Alert): Alert => ({ ...a, annunciate: false, muteReason: 'test mute' });

/* Made-up devices, for the roster mute: a panel, a Core on its roster, a Core off it. */
const PANEL = 'PANEXXX00XXX0001';
const HOME = 'COREXXX00XXX0001';
const OFF = 'COREXXX00XXX0003';
function dpu(sn: string, name: string): DeviceSnapshot {
  return {
    sn, deviceName: name, productName: 'DELTA Pro Ultra', online: true, lastUpdated: Date.now(),
    projection: {
      kind: 'dpu', soc: 50, packs: [],
      pvHighWatts: 0, pvLowWatts: 0, pvTotalWatts: 0, pvHighVolts: 0, pvHighAmps: 0, pvLowVolts: 0, pvLowAmps: 0,
      pvHighErrCode: 0, pvLowErrCode: 0, acInWatts: 0, acOutWatts: 0, totalInWatts: 0, totalOutWatts: 0,
      batVol: 53, batAmp: 0, mpptHvTemp: 35, mpptLvTemp: 35,
      splitPhase: { L11: null, L12: null, L14: null, L21: null, L22: null },
      sysErrCode: 0, emsParaVolMaxMv: 58_000, emsParaVolMinMv: 42_000, chgMaxSoc: 100, dsgMinSoc: 10,
    },
  } as unknown as DeviceSnapshot;
}
function panel(connected: string[]): DeviceSnapshot {
  return {
    sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: true, lastUpdated: Date.now(),
    projection: { kind: 'shp2', backupBatPercent: 60, backupReserveSoc: 15, pairedCircuits: [], sources: connected.map((sn, i) => ({ slot: i + 1, sn, isConnected: true })) },
  } as unknown as DeviceSnapshot;
}

function house(name: string) {
  const files = { notify: join(ROOT, `${name}-notify.json`), digest: join(ROOT, `${name}-digest.json`), cleared: join(ROOT, `${name}-cleared.json`) };
  const pendingPath = files.notify.replace(/(\.json)?$/, '-pending.json');
  const h = {
    standing: [] as Alert[],
    pushes: [] as Array<{ title: string; body: string; severity?: string; atMs: number }>,
    /** Every send that was tried, delivered or not: its title and the site time. */
    tries: [] as Array<{ title: string; atMs: number }>,
    logs: [] as string[],
    failing: false as boolean | string,
    /** Ids a maintenance window held and never pushed, as the boot seed is told (maintenanceWindow.heldUnpushed). */
    heldByMaintenance: [] as string[],
    /** The devices of the next start (made new at each start, at the clock of that start): none unless set. */
    roster: null as null | (() => Record<string, DeviceSnapshot>),
    devices: {} as Record<string, DeviceSnapshot>,
    onScreen: (_id: string): Alert | undefined => undefined,
    files,
    pendingPath,
    stop: () => { for (const s of stops.splice(0)) s(); },
    passes: async (_n: number) => {},
    go: async (ms: number, ...standing: Alert[]) => {
      h.standing = standing; setClock(ms);
      for (const d of Object.values(h.devices)) d.lastUpdated = Date.now();
      await h.passes(4);
    },
    /** A start of the add-on: a new process reads its files from disk (the onset cache is the module's, so it is reset). */
    start: async (ms: number, ...standing: Alert[]) => {
      h.stop();
      resetAlertOnsetCacheForTests();
      h.standing = standing;
      setClock(ms);
      process.env.NOTIFY_STATE_PATH = files.notify; process.env.DIGEST_STATE_PATH = files.digest; process.env.CLEARED_LOG_PATH = files.cleared;
      const store = new SnapshotStore();
      h.devices = store.get().devices as Record<string, DeviceSnapshot>;
      if (h.roster) Object.assign(h.devices, h.roster());
      store.markFirstPollSettled();
      h.onScreen = (id: string) => ((store.get().alerts ?? []) as Alert[]).find((a) => a.id === id);
      const mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m: string) => h.logs.push(m), (m: string) => h.logs.push(m), {
        analytics: { report: async (n: string) => (n === 'alarmForecast' ? null : n === 'curtailmentAlerts' ? h.standing.map((a) => ({ ...a })) : []) } as any,
        stormPrep: async () => [],
        captureLrFeatures: (async () => null) as any,
        maintenance: { windows: () => [], observe: () => [], heldUnpushed: (a: { id: string }) => h.heldByMaintenance.includes(a.id) } as any,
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
    /** The pushes about one alert, by a word of its title. */
    about: (word: string) => h.pushes.filter((p) => p.title.includes(word)).map((p) => `${hhmm(p.atMs)} ${p.title.replace(/^Power · /, '')}`),
    digests: () => h.pushes.filter((p) => p.title.startsWith('Power · Morning digest')),
    queueOnFile: () => (existsSync(files.digest) ? (JSON.parse(readFileSync(files.digest, 'utf8')).queue as Alert[]).map((a) => `${a.id}/${a.severity}`) : []),
    record: (id: string) => (existsSync(files.notify) ? JSON.parse(readFileSync(files.notify, 'utf8')) as Record<string, { sent: boolean; owed?: boolean; sev?: string } | undefined> : {})[id],
    /** What the restart record says of one alert's push: 0 decided, 1 still to make, 2 below the push tier, 3 muted and
     *  never announced; undefined when the file, or the alert in it, is not there. */
    pendingOnFile: (id: string): number | undefined =>
      (existsSync(pendingPath) ? (JSON.parse(readFileSync(pendingPath, 'utf8')).tracked as Record<string, number>)[id] : undefined),
  };
  return h;
}
const hhmm = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(11, 16);
/** The pushes as the phone shows them: "HH:MM severity title". */
const shown = (h: ReturnType<typeof house>) => h.pushes.map((p) => `${hhmm(p.atMs)} ${p.severity} ${p.title}`);
const saidNew = (h: ReturnType<typeof house>) => h.logs.filter((l) => l.includes('was never announced before it'));

/* ══ (B) a rise whose push failed, a restart, and a digest that is still due ═══════════════════════ */

/**
 * "[High] Odd thing" is pushed at 21:00 of 12-21. The push channel is down from 05:50 of 12-22. From 05:52 the alert is
 * critical: the push of that rise fails, again at each later try, and so does the 06:00 digest at every evaluation, so
 * it is still due. Leaves the house running at 06:03:30, channel down.
 */
async function riseAndDigestFailFrom0552(h: ReturnType<typeof house>) {
  await h.start(at(20));
  await h.go(at(21), ODD());
  assert.deepEqual(shown(h), ['21:00 warning Power · [High] Odd thing'], 'control: pushed as a warning in the evening');
  await h.go(at(5, 50, 1), ODD());
  h.failing = true;
  for (const [hh, m, s] of [[5, 52, 0], [5, 53, 0], [6, 0, 15], [6, 3, 30]]) await h.go(at(hh, m, 1, s), ODD('critical'));
  assert.equal(h.pushes.length, 1, 'control: nothing is delivered while the channel is down');
  assert.ok(h.tries.some((t) => t.title === 'Power · [Critical] Odd thing'), 'control: the push of the rise was tried, and failed');
  assert.ok(h.tries.some((t) => t.title.includes('Morning digest')), 'control: the digest was tried in its hour, and failed: it is still due');
  assert.deepEqual(h.queueOnFile(), ['x-odd-thing/critical'], 'control: the rise is held on file');
  assert.deepEqual(h.record('x-odd-thing')?.sev, 'warning', 'control: the delivery record carries the level that was pushed');
}

test('★★★ (B) a warning pushed at 21:00 turns critical at 05:52 with the channel down, restart at 06:05 with it back: the digest lists the rise as a push that failed, and the critical follows on its own', { timeout: 60_000 }, async () => {
  const h = house('b-rise');
  await riseAndDigestFailFrom0552(h);
  h.stop();
  h.failing = false; // the add-on restarts at 06:05:00 with the channel back
  await h.start(at(6, 5, 1), ODD('critical'));
  const digestLine = (h.pushes[1]?.body ?? '').split('\n').find((l) => l.includes('Odd thing')) ?? 'no line of it';
  assert.deepEqual({ line: digestLine, phone: shown(h).slice(1) },
    { line: '• [Critical] Odd thing (its own push failed)', phone: ['06:05 info Power · Morning digest (1 alert)', '06:05 critical Power · [Critical] Odd thing'] },
    '★ the digest goes out at the start and its line says why the rise is there, and the critical follows as its own push: the rise is not settled as a line of an info-priority digest');
  assert.equal(h.pushes[2].body, 'Odd thing detail', 'its own push carries the detail');
  assert.deepEqual(saidNew(h), [], '★ it has a delivery record: it is not said to be an alert that was never announced');
  assert.deepEqual(h.record('x-odd-thing'), { ...h.record('x-odd-thing')!, sent: true, sev: 'critical' }, 'and its record is kept, now at the level that was delivered');
  assert.deepEqual(h.queueOnFile(), [], 'delivered: it is owed to no later digest');
  assert.equal(h.pendingOnFile('x-odd-thing'), 0, 'nor to a later start');
  for (const [hh, m, day, s] of [[6, 5, 1, 20], [6, 10, 1, 0], [9, 0, 1, 0], [6, 0, 2, 0], [6, 30, 2, 0]]) await h.go(at(hh, m, day, s), ODD('critical'));
  assert.equal(h.pushes.length, 3, 'each exactly once, and the next morning\'s digest has nothing about it');
  await h.go(at(10, 0, 2));
  await h.go(at(10, 5, 2));
  assert.deepEqual(h.titles().slice(3), ['Resolved: Odd thing'], 'its end closes the one card, once');
});

test('★★★ (B) the restart record says the push of a failed rise is still to make, and still says so after a start at which it was refused again', { timeout: 60_000 }, async () => {
  const h = house('b-twice');
  await riseAndDigestFailFrom0552(h);
  assert.equal(h.pendingOnFile('x-odd-thing'), 1, '★ a rise whose push failed is on file as a push still to make');
  h.stop();
  h.failing = '[Critical]'; // at the 06:05:00 restart the channel takes the digest and still refuses the critical's own push
  await h.start(at(6, 5, 1), ODD('critical'));
  assert.deepEqual(shown(h).slice(1), ['06:05 info Power · Morning digest (1 alert)'], 'control: the digest went out, and the push of the critical was refused');
  assert.ok(h.pushes[1].body.includes('• [Critical] Odd thing (its own push failed)'), h.pushes[1].body);
  assert.ok(h.tries.some((t) => t.atMs >= at(6, 5, 1) && t.title === 'Power · [Critical] Odd thing'), '★ it was tried after the digest');
  assert.equal(h.pendingOnFile('x-odd-thing'), 1, '★ and the record still says that push is to make');
  assert.deepEqual(h.queueOnFile(), ['x-odd-thing/critical'], 'so it is held again, on file');
  h.stop();
  h.failing = false; // a second restart at 06:07:00, the channel back
  await h.start(at(6, 7, 1), ODD('critical'));
  assert.deepEqual(shown(h).slice(2), ['06:07 critical Power · [Critical] Odd thing'],
    '★ the second start makes that push, and sends no second digest: the day of the first is on file');
  assert.equal(h.pendingOnFile('x-odd-thing'), 0, 'delivered: the record says so');
  for (const [hh, m, day] of [[6, 10, 1], [9, 0, 1], [6, 0, 2], [6, 30, 2]]) await h.go(at(hh, m, day), ODD('critical'));
  assert.equal(h.pushes.length, 3, 'each exactly once');
});

test('★★★ (B) the rise eased back before the restart: the digest reports it with its note, nothing more is pushed, and the level that was announced is still "warning"', { timeout: 60_000 }, async () => {
  const h = house('b-eased');
  await h.start(at(20));
  await h.go(at(21), ODD());
  await h.go(at(5, 50, 1), ODD());
  h.failing = true;
  await h.go(at(5, 52, 1), ODD('critical'));
  assert.ok(h.tries.some((t) => t.title === 'Power · [Critical] Odd thing'), 'control: the rise to critical is tried at 05:52, and fails');
  for (const [hh, m, s] of [[5, 54, 0], [6, 0, 15], [6, 3, 30]]) await h.go(at(hh, m, 1, s), ODD()); // a warning again from 05:54
  h.stop();
  h.failing = false;
  await h.start(at(6, 5, 1), ODD());
  assert.deepEqual(shown(h).slice(1), ['06:05 info Power · Morning digest (1 alert)'], 'the digest goes out at the start');
  assert.ok(h.pushes[1].body.includes('• [Critical] Odd thing (its own push failed)'), `★ it reports the rise that nobody was told of, as a push that failed — ${h.pushes[1].body}`);
  for (const [m, s] of [[5, 20], [10, 0]]) await h.go(at(6, m, 1, s), ODD());
  assert.equal(h.pushes.length, 2, 'control: no push of its own follows: it stands at the level that was announced at 21:00');
  assert.equal(h.record('x-odd-thing')?.sev, 'warning', '★ the digest line did not announce it as critical for good');
  await h.go(at(10, 0, 1), ODD('critical'));
  assert.deepEqual(shown(h).slice(2), ['10:00 critical Power · [Critical] Odd thing'], '★ so the next rise to critical is pushed, at once');
});

test('guard (B): after that digest the restored hold is over: the alert\'s end by day is pushed, and is not the next morning\'s news', { timeout: 60_000 }, async () => {
  const h = house('b-eased-ends');
  await h.start(at(20));
  await h.go(at(21), ODD());
  await h.go(at(5, 50, 1), ODD());
  h.failing = true;
  await h.go(at(5, 52, 1), ODD('critical'));
  for (const [hh, m, s] of [[5, 54, 0], [6, 0, 15], [6, 3, 30]]) await h.go(at(hh, m, 1, s), ODD());
  h.stop();
  h.failing = false;
  await h.start(at(6, 5, 1), ODD());
  assert.deepEqual(shown(h).slice(1), ['06:05 info Power · Morning digest (1 alert)'], 'control: the digest reports the rise at the start');
  await h.go(at(12, 0, 1), ODD());
  await h.go(at(15, 30, 1)); // it ends by day
  await h.go(at(15, 40, 1));
  assert.deepEqual(shown(h).slice(2), ['15:30 resolved Power · Resolved: Odd thing'], 'control: its end at 15:30 is pushed');
  await h.go(at(22, 0, 1));
  await h.go(at(6, 0, 2));
  await h.go(at(6, 30, 2));
  assert.deepEqual(h.digests().map((d) => `${hhmm(d.atMs)} ${d.title}`), ['06:05 Power · Morning digest (1 alert)'],
    '★ no digest the next morning: an end at 15:30 that was pushed is not "fired overnight and self-resolved"');
  assert.deepEqual(h.queueOnFile(), []);
});

test('control (B): the same failed rise and a restart with NO digest due: the critical is pushed on its own after the start, once (as before)', { timeout: 60_000 }, async () => {
  const h = house('b-no-digest');
  await h.start(at(20));
  await h.go(at(21), ODD());
  await h.go(at(6, 0, 1), ODD()); // the digest hour: nothing is held, the day is settled
  h.failing = true;
  await h.go(at(8, 0, 1), ODD('critical'));
  await h.go(at(8, 0, 1, 25), ODD('critical'));
  assert.equal(h.pushes.length, 1, 'control: the rise at 08:00 was tried and refused');
  h.stop();
  h.failing = false;
  await h.start(at(8, 5, 1), ODD('critical'));
  await h.go(at(8, 6, 1), ODD('critical'));
  assert.deepEqual(shown(h).slice(1), ['08:05 critical Power · [Critical] Odd thing'], 'pushed after the start, with no digest');
  assert.deepEqual(saidNew(h), [], 'and not said to be a new alert');
  assert.deepEqual(h.queueOnFile(), []);
  for (const [hh, day] of [[12, 1], [6, 2]]) await h.go(at(hh, 0, day), ODD('critical'));
  assert.equal(h.pushes.length, 2, 'once, and the next morning\'s digest has nothing about it');
});

test('control (B): a rise that was HELD for the quiet hours (no failed send) is settled by the digest after a restart, as before: no push of its own', { timeout: 60_000 }, async () => {
  const h = house('b-night-hold');
  await h.start(at(20));
  await h.go(at(21), ODD());
  await h.go(at(1, 0, 1), ODD('critical')); // 01:00: critical, in the quiet hours (CRITICAL_BREAKS_QUIET_HOURS is off)
  assert.equal(h.pendingOnFile('x-odd-thing'), 0, 'control: held for the quiet hours is decided: the digest has it');
  await h.start(at(2, 0, 1), ODD('critical')); // a restart in the quiet hours
  await h.go(at(5, 30, 1), ODD('critical'));
  await h.go(at(6, 0, 1), ODD('critical'));
  await h.go(at(6, 0, 1, 40), ODD('critical'));
  await h.go(at(9, 0, 1), ODD('critical'));
  assert.deepEqual(shown(h).slice(1), ['06:00 info Power · Morning digest (1 alert)'], 'the digest line is its delivery');
  assert.ok(h.pushes[1].body.includes('• [Critical] Odd thing') && !h.pushes[1].body.includes('its own push failed'), `and carries no note: no push of it failed — ${h.pushes[1].body}`);
});

test('★★★ (B) pushPendingState: a failed rise of an announced alert is a push still to make; a rise held for the quiet hours is decided', () => {
  const { pushPendingState } = monitorModule as Record<string, any>;
  const t = (o: object) => ({ notified: true, alert: { severity: 'critical' as const }, ...o });
  assert.equal(pushPendingState(t({ queued: true, failedSends: 1, notifiedSeverity: 'warning' }), 'warning'), 1, '★ announced at a lower level, the push of its rise failed: still to make');
  assert.equal(pushPendingState(t({ queued: true, failedSends: 5, notifiedSeverity: 'warning', failedSeverity: 'critical' }), 'warning'), 1, 'after any number of failed tries');
  assert.equal(pushPendingState(t({ queued: true, failedSends: 1, notifiedSeverity: 'warning', failedSeverity: 'critical', alert: { severity: 'warning' as const } }), 'warning'), 1, 'the rise has eased back since: its line in the digest still carries the note');
  assert.equal(pushPendingState(t({ queued: true, failedSends: 1, notifiedSeverity: 'critical', failedSeverity: 'critical' }), 'warning'), 0, '★ control: the retry was kept on screen by the settings, so the alert is announced at the level that failed: decided');
  assert.equal(pushPendingState(t({ queued: true, failedSends: 1 }), 'warning'), 0, 'control: no level on file above the announced one: decided');
  assert.equal(pushPendingState(t({ queued: true, notifiedSeverity: 'warning' }), 'warning'), 0, '★ control: announced at warning, its rise to critical held for the quiet hours, no failed send: the digest has it');
  assert.equal(pushPendingState(t({ queued: true, failedSends: 0, notifiedSeverity: 'warning' }), 'warning'), 0);
  assert.equal(pushPendingState(t({ queued: true }), 'warning'), 0, 'control: a rise held for the quiet hours, no failed send: the digest has it');
  assert.equal(pushPendingState(t({ queued: true, failedSends: 0 }), 'warning'), 0);
  assert.equal(pushPendingState(t({}), 'warning'), 0, 'control: announced, nothing held');
  assert.equal(pushPendingState(t({ queued: true, failedSends: 1, alert: { severity: 'info' } }), 'warning'), 2, 'control: below the push tier, whatever was tried at a higher one');
  assert.equal(pushPendingState(t({ queued: true, failedSends: 1, alert: { severity: 'critical', annunciate: false } }), 'warning'), 0, 'control: muted since the failure, and announced before it: decided');
});

/* ══ (C) muted when the add-on stopped ═════════════════════════════════════════════════════════════ */

const P26 = alert('plain-thing-26', 'Plain 26');

test('★★★ (C) an alert that was muted from its rise, through a restart, is pushed once when its mute ends', { timeout: 60_000 }, async () => {
  const h = house('c-mute-ends-after');
  await h.start(at(9));
  await h.go(at(10), muted(P26));
  await h.go(at(10, 30), muted(P26));
  assert.deepEqual(h.titles(), [], 'control: muted, nothing is pushed');
  assert.equal(h.record(P26.id), undefined, 'control: and nothing is on record');
  await h.start(at(11), muted(P26));
  await h.go(at(11, 30), muted(P26));
  assert.deepEqual(h.titles(), [], 'control: still muted after the restart, still nothing');
  await h.go(at(12), P26); // the mute ends at 12:00
  await h.go(at(12, 0, 0, 30), P26);
  assert.deepEqual(shown(h), ['12:00 warning Power · [High] Plain 26'], '★ pushed when its mute ends: nobody had been told of it');
  assert.equal(h.pushes[0].body, 'Plain 26 detail');
  assert.deepEqual(h.logs.filter((l) => l.includes('Plain 26') && l.includes('judged as a new alert')),
    ['notify: "Plain 26" is on file as muted and never announced before this start — it stands without a mute now, and is judged as a new alert'],
    'said once, when it is let go, in words that are true of it (not "rose inside its push dwell")');
  await h.start(at(12, 30), P26);
  await h.go(at(12, 45), P26);
  await h.start(at(13), muted(P26));
  await h.go(at(13, 15), muted(P26));
  await h.start(at(13, 30), P26);
  await h.go(at(13, 45), P26);
  assert.equal(h.pushes.length, 1, 'once: its record is on file now, through later restarts and a later mute');
  await h.go(at(14));
  await h.go(at(14, 5));
  assert.deepEqual(h.titles().slice(1), ['Resolved: Plain 26'], 'and its end closes the card');
});

test('★★★ (C) the mute ended while the add-on was down: pushed after the start, once', { timeout: 60_000 }, async () => {
  const h = house('c-mute-ends-during');
  await h.start(at(9));
  await h.go(at(10), muted(P26));
  await h.go(at(10, 30), muted(P26));
  await h.start(at(11), P26);
  await h.go(at(11, 1), P26);
  assert.deepEqual(shown(h), ['11:00 warning Power · [High] Plain 26'], '★ pushed: it stands without its mute, and was never announced');
  await h.start(at(11, 30), P26);
  await h.go(at(11, 45), P26);
  assert.equal(h.pushes.length, 1, 'once');
});

test('★★ (C) two restarts under the mute, then its end: still pushed, once', { timeout: 60_000 }, async () => {
  const h = house('c-twice');
  await h.start(at(9));
  await h.go(at(10), muted(P26));
  await h.start(at(10, 30), muted(P26));
  assert.equal(h.pendingOnFile(P26.id), 3, '★ after a start that found it muted and unannounced, the record still says so');
  await h.start(at(11), muted(P26));
  await h.go(at(11, 30), muted(P26));
  assert.deepEqual(h.titles(), []);
  await h.go(at(12), P26);
  assert.deepEqual(h.titles(), ['[High] Plain 26']);
  assert.equal(h.pendingOnFile(P26.id), 0, 'announced: decided');
});

test('★★★ (C) at night it is held for the digest instead: on the phone at 06:00', { timeout: 60_000 }, async () => {
  const h = house('c-night');
  await h.start(at(20));
  await h.go(at(21), muted(P26));
  await h.start(at(22), muted(P26));
  await h.go(at(1, 0, 1), P26); // the mute ends at 01:00, in the quiet hours
  await h.go(at(1, 10, 1), P26);
  assert.deepEqual(h.titles(), [], 'quiet hours: nothing is pushed');
  assert.deepEqual(h.queueOnFile(), [`${P26.id}/warning`], '★ held for the digest');
  await h.go(at(6, 0, 1), P26);
  await h.go(at(6, 10, 1), P26);
  assert.deepEqual(h.titles(), ['Morning digest (1 alert)']);
  assert.ok(h.pushes[0].body.includes('• [High] Plain 26'), h.pushes[0].body);
});

test('control (C): an alert that was announced BEFORE its mute is not pushed again when the mute ends after a restart', { timeout: 60_000 }, async () => {
  const h = house('c-announced');
  await h.start(at(9));
  await h.go(at(10), P26);
  assert.deepEqual(h.titles(), ['[High] Plain 26'], 'control: pushed at 10:00, before its mute');
  await h.go(at(10, 30), muted(P26));
  assert.equal(h.pendingOnFile(P26.id), 0, 'announced, then muted: decided');
  await h.start(at(11), muted(P26));
  await h.go(at(11, 30), muted(P26));
  await h.go(at(12), P26);
  await h.go(at(12, 5), P26);
  await h.start(at(12, 30), P26);
  await h.go(at(12, 45), P26);
  assert.deepEqual(h.titles(), ['[High] Plain 26'], 'one push in all');
});

test('control (C): the first start after the upgrade pushes nothing — a record written by v1.220.2 says 0 of a muted alert, and it is seeded as before', { timeout: 60_000 }, async () => {
  const h = house('c-upgrade');
  const A = alert('plain-thing-31', 'Plain 31');
  await h.start(at(9));
  await h.go(at(10), A, muted(P26));
  await h.go(at(10, 30), A, muted(P26));
  assert.deepEqual(h.titles(), ['[High] Plain 31'], 'control: the one that annunciates was pushed');
  h.stop();
  // What v1.220.2 left on file at its last evaluation: every tracked alert, the muted one as decided.
  writeFileSync(h.pendingPath, JSON.stringify({ v: 1, at: at(10, 30), tracked: { [A.id]: 0, [P26.id]: 0 } }));
  await h.start(at(11), A, P26); // the upgrade; the mute ended meanwhile
  await h.go(at(11, 15), A, P26);
  assert.equal(h.pushes.length, 1, 'nothing is pushed at the first start after the upgrade: not the announced one, not the muted one');
  // With no record at all (a lost file): the same.
  h.stop();
  rmSync(h.pendingPath, { force: true });
  await h.start(at(12), A, P26);
  await h.go(at(12, 15), A, P26);
  assert.equal(h.pushes.length, 1, 'nor on the strength of a missing file');
});

test('control (C): a muted CRITICAL was never seeded without a delivery record: pushed when its mute ends after a restart, as before', { timeout: 60_000 }, async () => {
  const h = house('c-critical');
  const CRIT = alert('plain-thing-27', 'Plain 27', 'critical');
  await h.start(at(9));
  await h.go(at(10), muted(CRIT));
  await h.start(at(11), muted(CRIT));
  await h.go(at(11, 30), muted(CRIT));
  assert.deepEqual(h.titles(), []);
  await h.go(at(12), CRIT);
  assert.deepEqual(shown(h), ['12:00 critical Power · [Critical] Plain 27']);
});

/* ── the roster guard ── */

const WIRE = alert(`wire-a-${OFF}`, 'Wire A');           // on the Core that is off the panel
const HOMEW = alert(`wire-h-${HOME}`, 'Wire H');         // on the Core that is on it
const ROSTER = (connected: string[]) => () => ({ [PANEL]: panel(connected), [HOME]: dpu(HOME, 'Core 1'), [OFF]: dpu(OFF, 'Core 3') });
const annunciating = (h: ReturnType<typeof house>, id: string) => { const a = h.onScreen(id); return a != null && a.annunciate !== false; };
const mutedOnScreen = (h: ReturnType<typeof house>, id: string) => h.onScreen(id)?.annunciate === false;

/** An off-panel Core's warning rises at 10:05 under the roster mute and is never announced. Leaves the house running at 10:10. */
async function offPanelWarningRisesMuted(h: ReturnType<typeof house>) {
  h.roster = ROSTER([HOME]);
  await h.start(at(10));
  await h.passes(8);
  await h.go(at(10, 5), WIRE);
  await h.go(at(10, 10), WIRE);
  assert.equal(mutedOnScreen(h, WIRE.id), true, 'control: the roster mutes the off-panel Core\'s alert');
  assert.deepEqual(h.about('Wire'), [], 'control: so it was never pushed');
}

test('★★★ (C) the roster guard: an off-panel Core\'s alert that was muted and unannounced is not pushed in the evaluations after a restart on which its roster mute has not settled', { timeout: 60_000 }, async () => {
  const h = house('c-roster');
  await offPanelWarningRisesMuted(h);
  assert.equal(h.pendingOnFile(WIRE.id), 3, '★ on file as muted and never announced');
  await h.start(at(11), WIRE); // four evaluations, all inside the roster warm-up of this start
  assert.equal(annunciating(h, WIRE.id), true, 'control: just after the start the Core is not muted yet (the off-panel count starts at 0 in every process)');
  assert.deepEqual(h.about('Wire'), [], '★ not pushed on those evaluations');
  assert.equal(h.pendingOnFile(WIRE.id), 3, '★ and the record keeps saying 3 meanwhile: a second restart inside the warm-up changes nothing');
  await h.start(at(11, 1), WIRE);
  assert.deepEqual(h.about('Wire'), [], 'nor after that second restart');
  await h.passes(8);
  assert.equal(mutedOnScreen(h, WIRE.id), true, 'control: then the roster mutes it again');
  await h.go(at(11, 30), WIRE);
  assert.deepEqual(h.about('Wire'), [], 'and it stays unpushed under its mute');
  // The Core is wired to the panel at 12:00: its mute ends.
  h.devices[PANEL] = panel([HOME, OFF]);
  await h.go(at(12), WIRE);
  assert.deepEqual(h.about('Wire'), ['12:00 [High] Wire A'], '★ pushed once its Core is on the roster');
  await h.start(at(12, 30), WIRE);
  await h.go(at(12, 45), WIRE);
  assert.equal(h.about('Wire').length, 1, 'once');
});

test('★★ (C) the roster guard holds only an alert of a Core whose mute is unsettled: one on a Core that is on the roster is pushed at the second evaluation after the start', { timeout: 60_000 }, async () => {
  const h = house('c-roster-home');
  h.roster = ROSTER([HOME]);
  await h.start(at(10));
  await h.go(at(10, 5), muted(HOMEW));
  await h.go(at(10, 10), muted(HOMEW));
  assert.equal(h.pendingOnFile(HOMEW.id), 3);
  await h.start(at(11), HOMEW); // its mute (a condition gate of its producer) ended while the add-on was down
  assert.deepEqual(h.about('Wire'), ['11:00 [High] Wire H'], '★ pushed within the first four evaluations: the Core is on the roster, nothing is unsettled about it');
});

test('★★★ (C) the roster guard is bounded: with no roster read (no Core connected), the alert is held ten minutes from the start, then pushed', { timeout: 60_000 }, async () => {
  const h = house('c-roster-dark');
  await offPanelWarningRisesMuted(h);
  h.roster = ROSTER([]); // after the restart the panel lists no connected Core: nobody is muted by the roster
  await h.start(at(11), WIRE);
  assert.equal(annunciating(h, WIRE.id), true, 'control: no roster, no roster mute');
  assert.deepEqual(h.about('Wire'), [], 'held: the roster has not been read in this process');
  await h.go(at(11, 9, 0, 30), WIRE);
  assert.deepEqual(h.about('Wire'), [], 'still held nine and a half minutes after the start');
  await h.go(at(11, 10, 0, 5), WIRE);
  assert.deepEqual(h.about('Wire'), ['11:10 [High] Wire A'], '★ ten minutes after the start it is judged as it stands: without a mute, and never announced');
});

test('control (C): a critical was never seeded without a record, and no roster guard is put in its way: pushed at the second evaluation, as before', { timeout: 60_000 }, async () => {
  const h = house('c-roster-critical');
  const CRIT = { ...WIRE, severity: 'critical' as const, title: 'Wire C' };
  h.roster = ROSTER([HOME]);
  await h.start(at(10));
  await h.passes(8);
  await h.go(at(10, 5), CRIT);
  await h.go(at(10, 10), CRIT);
  assert.equal(mutedOnScreen(h, CRIT.id), true, 'control: muted by the roster');
  assert.deepEqual(h.about('Wire'), []);
  await h.start(at(11), CRIT);
  assert.deepEqual(h.about('Wire'), ['11:00 [Critical] Wire C'], 'as v1.220.2 does: a critical with no delivery record is never seeded, and no guard is put in its way');
});

test('★★★ (C) with the Cores dark (listed offline, no data from them): nothing is unsettled about a Core that reports nothing, and the alert is pushed at the second evaluation', { timeout: 60_000 }, async () => {
  const h = house('c-cores-dark');
  const dark = (sn: string, name: string) => ({ sn, deviceName: name, productName: 'DELTA Pro Ultra', online: false, lastUpdated: 0 } as unknown as DeviceSnapshot);
  h.roster = () => ({ [PANEL]: panel([]), [HOME]: dark(HOME, 'Core 1'), [OFF]: dark(OFF, 'Core 3') }); // the panel answers; no Core does
  await h.start(at(10));
  await h.go(at(10, 5), muted(WIRE)); // muted by its producer, as an onset hold does
  await h.go(at(10, 10), muted(WIRE));
  assert.deepEqual(h.about('Wire'), [], 'control: muted, never pushed');
  await h.start(at(11), WIRE); // the mute ended while the add-on was down
  assert.deepEqual(h.about('Wire'), ['11:00 [High] Wire A'], '★ pushed within the first four evaluations: no roster wait for a Core that is dark');
  await h.start(at(11, 30), WIRE);
  await h.go(at(11, 45), WIRE);
  assert.equal(h.about('Wire').length, 1, 'once');
});

test('guard (C): the roster guard lets a held alert go the moment it turns critical', { timeout: 60_000 }, async () => {
  const h = house('c-roster-turns-critical');
  await offPanelWarningRisesMuted(h);
  await h.start(at(11), WIRE);
  assert.deepEqual(h.about('Wire'), [], 'control: held as a warning inside the roster warm-up');
  h.standing = [{ ...WIRE, severity: 'critical' }];
  await h.passes(3);
  assert.deepEqual(h.about('Wire'), ['11:00 [Critical] Wire A'], '★ critical inside the warm-up: pushed at once, as a critical with no delivery record always was');
});

test('control (C): an alert that a maintenance window held is judged as before — not seeded, and no roster guard in its way', { timeout: 60_000 }, async () => {
  const h = house('c-roster-maintenance');
  await offPanelWarningRisesMuted(h); // muted and unannounced when the add-on stops
  h.heldByMaintenance = [WIRE.id]; // and held by a maintenance window, which ended while the add-on was down
  await h.start(at(11), WIRE);
  assert.deepEqual(h.about('Wire'), ['11:00 [High] Wire A'], 'pushed at the second evaluation, as v1.220.2 does (bootSeedNotified: seeded only on a record)');
});

test('control (C): a 3 on file never outweighs a delivery record — an alert that was announced is not pushed again', { timeout: 60_000 }, async () => {
  const h = house('c-record-wins');
  await h.start(at(9));
  await h.go(at(10), P26);
  assert.deepEqual(h.titles(), ['[High] Plain 26'], 'control: pushed, its record is on file');
  await h.go(at(10, 30), muted(P26));
  h.stop();
  writeFileSync(h.pendingPath, JSON.stringify({ v: 1, at: at(10, 30), tracked: { [P26.id]: 3 } })); // a record that says "never announced" of it
  await h.start(at(11), muted(P26));
  await h.go(at(11, 30), P26);
  await h.go(at(11, 45), P26);
  assert.deepEqual(h.titles(), ['[High] Plain 26'], 'the delivery record dedups it, whatever the restart record says');
});

test('control (C): a 3 on file never outweighs a hold on file — an alert held for the digest when the add-on stopped is settled by the digest, not pushed on its own as well', { timeout: 60_000 }, async () => {
  const h = house('c-hold-wins');
  await h.start(at(22));
  await h.go(at(23, 30), P26); // it rises in the quiet hours: held for the digest
  await h.go(at(23, 40), P26);
  assert.deepEqual(h.titles(), [], 'control: quiet hours, nothing is pushed');
  assert.deepEqual(h.queueOnFile(), [`${P26.id}/warning`], 'control: the hold is on file');
  h.stop();
  // The hold and the restart record are two files, written at different moments: a record left from before the hold says 3.
  writeFileSync(h.pendingPath, JSON.stringify({ v: 1, at: at(23, 40), tracked: { [P26.id]: 3 } }));
  await h.start(at(5, 20, 1), P26); // by day, the digest of 06:00 still due
  await h.go(at(5, 30, 1), P26);
  await h.go(at(5, 40, 1), P26);
  assert.deepEqual(h.titles(), [], '★ the hold is the digest\'s: it is not marked "muted and never announced" and pushed on its own before it');
  assert.deepEqual(h.logs.filter((l) => l.includes('is on file as muted and never announced before this start')), []);
  await h.go(at(6, 0, 1), P26);
  await h.go(at(6, 10, 1), P26);
  assert.deepEqual(h.titles(), ['Morning digest (1 alert)'], 'announced once, by the digest');
  assert.ok(h.pushes[0].body.includes('• [High] Plain 26'), h.pushes[0].body);
});

/* ── the pure rules, and the file ── */

test('★★★ (C) rosterGuardHolds: an alert of a Core whose roster mute is unsettled, for ten minutes; never a critical, never on a clock set back', () => {
  const { rosterGuardHolds, ROSTER_GUARD_MAX_MS } = monitorModule as Record<string, any>;
  assert.equal(ROSTER_GUARD_MAX_MS, 10 * 60_000);
  const g = (o: object) => rosterGuardHolds({ id: `wire-a-${OFF}`, severity: 'warning', unsettledSns: [HOME, OFF], sinceMs: 20_000, ...o });
  assert.equal(g({}), true, '★ its Core is unsettled: held');
  assert.equal(g({ severity: 'info' }), true);
  assert.equal(g({ unsettledSns: [HOME] }), false, 'another Core is unsettled, not its own');
  assert.equal(g({ unsettledSns: [] }), false, 'every roster mute is settled');
  assert.equal(g({ id: 'plain-thing-26' }), false, 'an alert that names no Core is never held');
  assert.equal(g({ severity: 'critical' }), false, '★ a critical is never held');
  assert.equal(g({ sinceMs: 0 }), true);
  assert.equal(g({ sinceMs: ROSTER_GUARD_MAX_MS - 1 }), true);
  assert.equal(g({ sinceMs: ROSTER_GUARD_MAX_MS }), false, '★ not past ten minutes: with no roster read by then nobody is muted by it');
  assert.equal(g({ sinceMs: -1 }), false, 'a host clock set back holds nothing (the loud direction)');
  assert.equal(g({ sinceMs: Number.NaN }), false);
});

test('★★★ (C) pushPendingState: muted and never announced is 3; announced, held, or below the tier is what it was', () => {
  const { pushPendingState } = monitorModule as Record<string, any>;
  const t = (o: object) => ({ notified: false, alert: { severity: 'warning' as const, annunciate: false }, ...o });
  assert.equal(pushPendingState(t({}), 'warning'), 3, '★ muted, never announced');
  assert.equal(pushPendingState(t({ notified: true }), 'warning'), 0, 'control: announced before its mute: decided');
  assert.equal(pushPendingState(t({ queued: true }), 'warning'), 0, 'control: held for the digest: the digest has it');
  assert.equal(pushPendingState(t({ queuedRehydrated: true }), 'warning'), 0, 'control: a restored hold likewise');
  assert.equal(pushPendingState(t({ queued: true, failedSends: 1 }), 'warning'), 0, 'control: muted since its push failed: held, the digest has it');
  assert.equal(pushPendingState(t({ alert: { severity: 'info', annunciate: false } }), 'warning'), 2, 'control: below the push tier');
  assert.equal(pushPendingState(t({ alert: { severity: 'warning' } }), 'warning'), 1, 'control: not muted, never announced: its push is pending');
  assert.equal(pushPendingState(t({ alert: { severity: 'warning' }, mutedBefore: true }), 'warning'), 3, '★ not muted now, but still held by the roster guard: 3 until the guard lets it go');
  assert.equal(pushPendingState(t({ alert: { severity: 'warning' }, mutedBefore: true, notified: true }), 'warning'), 0);
});

test('★★ (C) the file: 3 is read back; a value this version does not know is dropped, as v1.220.2 drops a 3', () => {
  const { loadPushPending, pushPendingBody } = monitorModule as Record<string, any>;
  const path = join(ROOT, 'pure-pending.json');
  writeFileSync(path, `{"v":1,"at":1,"tracked":${pushPendingBody(new Map([['a', 0], ['b', 1], ['c', 2], ['d', 3]]))}}`);
  assert.deepEqual([...loadPushPending(path)], [['a', 0], ['b', 1], ['c', 2], ['d', 3]], '★ the four states survive the file');
  writeFileSync(path, '{"v":1,"at":1,"tracked":{"a":0,"e":4,"f":"3","g":null}}');
  assert.deepEqual([...loadPushPending(path)], [['a', 0]], 'an unknown value is left out: that alert is then judged with nothing on file about it');
  // What v1.220.2 does with a 3 it left out: an onset on file → seeded, as it seeds every muted alert; none → judged as new.
  const { bootUnannounced } = monitorModule as Record<string, any>;
  const v12202 = new Map([['a', 0]]);
  assert.equal(bootUnannounced({ prior: v12202, id: 'd', priorOnsetMs: 1 }), false, 'left out, onset on file: seeded');
  assert.equal(bootUnannounced({ prior: new Map([['d', 3]]), id: 'd', priorOnsetMs: 1 }), false, 'control: bootUnannounced itself says nothing of a 3 (not "rose inside its dwell or while the add-on was down")');
});
