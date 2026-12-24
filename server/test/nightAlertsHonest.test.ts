/**
 * v1.220.1 — what the phone is told of an alert that changes overnight, through the REAL alert monitor: the push channel is
 * a recorder, the alerts are fed in, and the clock is one a test sets (quiet hours 23:00–05:00, digest at 06:00, site time).
 *
 *  - 2026-12-22 05:00: "Resolved: Freeze Watch" with a Freeze Warning in force. A worsening is not an end.
 *  - The same for a battery alert that got worse while the add-on restarted (the boot sweep never asked).
 *  - The morning digest pushed alerts that the auto-tune keeps on screen by day: it asked no policy at all.
 *  - The digest said "self-resolved" of an alert that had got worse or was active again, listed one that had already been
 *    judged after the quiet hours, and lost a hold that ended after a restart.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Alert } from '../src/alerts.js';
import type { TelemetryEntry } from '../src/alertTelemetry.js';

const keepAlive = setInterval(() => {}, 1_000);
const ROOT = mkdtempSync(join(tmpdir(), 'ef-night-honest-'));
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
const { startAlertMonitor } = await import('../src/alertMonitor.js');
const { SnapshotStore } = await import('../src/snapshot.js');
const { notePollOk } = await import('../src/telemetryBlind.js');
const { upsertFamilyMeta } = await import('../src/alertTelemetry.js');
const { familyOf } = await import('../src/alertOutcomes.js');
const { resetAlertOnsetCacheForTests } = await import('../src/alertOnset.js');
const { stormAlertId } = await import('../src/stormHandoff.js');

/** A time at the site (UTC−7) on the evening's day, 2026-12-21; `day` 1 is the next morning. */
const at = (h: number, m = 0, day = 0) => Date.UTC(2026, 11, 21 + day, h + 7, m, 0);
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
const storm = (event: string) => alert(stormAlertId(event), `${event} — pre-charge recommended`);

/** One house: its state files, and the alerts standing in it. `start` is a start of the add-on, `restart` the next one. */
function house(name: string) {
  const files = { notify: join(ROOT, `${name}-notify.json`), digest: join(ROOT, `${name}-digest.json`), cleared: join(ROOT, `${name}-cleared.json`) };
  const h = {
    /** The alerts standing now, in every feed the monitor reads. */
    standing: [] as Alert[],
    pushes: [] as Array<{ title: string; body: string }>,
    logs: [] as string[],
    /** While true every send fails, as when Home Assistant is restarting; a text fails only the sends with it in their title. */
    failing: false as boolean | string,
    /** The analytics worker's reports that fail, as they do while it is still building them after a start. */
    cold: [] as string[],
    /** Whether the first poll of the devices has answered at the next start; `settle` lets it answer later. */
    polled: true,
    /** Whether the restart record of the process before (notify-state-pending.json, v1.220.2) is on file at the next start.
     *  false: the first start of that version, or a lost file; the rules of v1.220.1 are then all there is. */
    restartRecord: true,
    settle: () => {},
    files,
    passes: async (_n: number) => {},
    /** Go to a time, with these alerts standing, and let the monitor evaluate it several times. */
    go: async (ms: number, ...standing: Alert[]) => { h.standing = standing; setClock(ms); await h.passes(4); },
    start: async (ms: number, ...standing: Alert[]) => {
      for (const s of stops.splice(0)) s();
      h.standing = standing;
      setClock(ms);
      process.env.NOTIFY_STATE_PATH = files.notify; process.env.DIGEST_STATE_PATH = files.digest; process.env.CLEARED_LOG_PATH = files.cleared;
      if (!h.restartRecord) rmSync(files.notify.replace(/\.json$/, '-pending.json'), { force: true });
      const store = new SnapshotStore();
      if (h.polled) store.markFirstPollSettled();
      h.settle = () => store.markFirstPollSettled();
      const isStorm = (a: Alert) => a.id.startsWith('storm-');
      const mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m) => h.logs.push(m), (m) => h.logs.push(m), {
        analytics: { report: async (n: string) => h.cold.includes(n) ? Promise.reject(new Error('the worker is busy')) : (n === 'alarmForecast' ? null : n === 'curtailmentAlerts' ? h.standing.filter((a) => !isStorm(a)) : []) } as any,
        stormPrep: async () => h.standing.filter(isStorm),
        ...(h.polled ? {} : { bootHydrationMaxMs: 0 }),
        captureLrFeatures: (async () => null) as any,
        send: (async (_cfg: unknown, m: { title: string; body: string }) => {
          if (h.failing === true || (h.failing && m.title.includes(h.failing))) throw new Error('the channel is down');
          h.pushes.push({ title: m.title, body: m.body });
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
    resolved: () => h.titles().filter((t) => t.startsWith('Resolved:')),
    digest: () => h.pushes.find((p) => p.title.startsWith('Power · Morning digest')),
    record: (id: string) => (JSON.parse(readFileSync(files.notify, 'utf8')) as Record<string, { sent: boolean; owed?: boolean; sev?: string } | undefined>)[id],
  };
  return h;
}

/** A family's history, counted by the auto-tune at the next start. */
function history(id: string, rises: number, shortClears: number, longActive: number) {
  const familyKey = familyOf(id);
  const T = at(12) - 5 * 86_400_000;
  const ev = (event: TelemetryEntry['event'], n: number, durationMs?: number): TelemetryEntry[] =>
    Array.from({ length: n }, (_, i) => ({ familyKey, alertId: id, event, ts: T + i, scope: 'annunciating', ...(durationMs ? { durationMs } : {}) } as TelemetryEntry));
  writeFileSync(join(ROOT, 'alert-telemetry.jsonl'),
    [...ev('rise', rises), ...ev('shortClear', shortClears, 60_000), ...ev('longActive', longActive, 5 * 3_600_000)].map((e) => JSON.stringify(e)).join('\n') + '\n', { flag: 'a' });
  upsertFamilyMeta(familyKey, { title: 'Fam', severity: 'warning', category: 'Battery', alertId: id });
}

/* ══ 1. a worsening is not an end ═══════════════════════════════════════════════════════════════════ */

test('★★★ 2026-12-22 replayed: a Freeze Watch raised to a warning overnight never reads "Resolved"', { timeout: 60_000 }, async () => {
  const h = house('freeze');
  await h.start(at(13));
  await h.go(at(14), storm('Freeze Watch'));
  assert.deepEqual(h.titles(), ['[High] Freeze Watch — pre-charge recommended'], 'control: the watch was pushed by day');
  await h.go(at(1, 0, 1), storm('Freeze Warning'));
  await h.go(at(5, 0, 1), storm('Freeze Warning'));
  await h.go(at(5, 30, 1), storm('Freeze Warning'));
  assert.deepEqual(h.resolved(), [], '★ no all-clear with the warning in force');
  assert.ok(h.logs.includes('alerts: resolve push withheld — "storm-Freeze_Watch" handed off to active "storm-Freeze_Warning" (condition continues, not recovered)'));
  await h.go(at(6, 0, 1), storm('Freeze Warning'));
  assert.equal(h.digest()?.title, 'Power · Morning digest (1 alert)');
  assert.ok(h.digest()!.body.includes('• [High] Freeze Warning — pre-charge recommended'));
  await h.go(at(9, 0, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Freeze Warning — pre-charge recommended', 'Resolved: Freeze Watch — pre-charge recommended'],
    'both have ended now: each pushed card gets its own end, and only now');
});

test('★★★ the warning that arrives one reading after its watch has left still withholds the notice that waited for 05:00', { timeout: 60_000 }, async () => {
  const h = house('freeze-gap');
  await h.start(at(13));
  await h.go(at(14), storm('Freeze Watch'));
  await h.go(at(1, 0, 1));
  await h.go(at(1, 15, 1), storm('Freeze Warning'));
  await h.go(at(5, 0, 1), storm('Freeze Warning'));
  assert.deepEqual(h.resolved(), []);
});

test('★★★ a watch that ends, or ends beside another hazard, is still resolved', { timeout: 60_000 }, async () => {
  const h = house('freeze-ends');
  await h.start(at(13));
  await h.go(at(14), storm('Freeze Watch'));
  await h.go(at(15), storm('High Wind Warning'));
  assert.deepEqual(h.resolved(), ['Resolved: Freeze Watch — pre-charge recommended']);
  await h.go(at(16));
  assert.deepEqual(h.resolved().length, 2);
});

test('★★★ the restart: a battery alert that got worse while the add-on was down is not "Resolved" by the boot sweep; one that recovered is', { timeout: 60_000 }, async () => {
  const LOW = alert('backup-soc-20', 'Backup pool low — 20%');
  const FLOOR = alert('shp2-below-reserve', 'Backup at reserve', 'critical');
  for (const [name, after, resolved] of [['worse', [FLOOR], []], ['better', [], ['Resolved: Backup pool low — 20%']]] as const) {
    const h = house(`sweep-${name}`);
    await h.start(at(13));
    await h.go(at(14), LOW);
    assert.deepEqual(h.titles(), ['[High] Backup pool low — 20%'], 'control: pushed');
    await h.start(at(14, 5), ...after);
    await h.go(at(14, 16), ...after); // past the ten-minute warm-up: the sweep runs
    assert.ok(h.logs.some((l) => l.startsWith('notify: boot reconcile —')), 'control: the sweep ran');
    assert.deepEqual(h.resolved(), resolved, name);
    assert.equal(h.logs.includes('alerts: resolve push withheld — "backup-soc-20" handed off to active "shp2-below-reserve" across a restart (condition continues, not recovered)'), name === 'worse');
    if (name === 'better') { assert.equal(h.record('backup-soc-20'), undefined, 'its record is retired'); continue; }
    assert.ok(h.titles().includes('[Critical] Backup at reserve'), 'the alert that took over was pushed');
    await h.go(at(16));
    assert.deepEqual(h.resolved(), ['Resolved: Backup at reserve', 'Resolved: Backup pool low — 20%'], '★ and once the pool has recovered, so is the first one, card and all');
    assert.equal(h.record('backup-soc-20'), undefined);
  }
});

test('★★★ the resolve withheld at a hand-off is owed, not lost: the worse alert was only ever held', { timeout: 60_000 }, async () => {
  const h = house('owed-night');
  await h.start(at(13));
  await h.go(at(18, 12), storm('Freeze Watch'));
  await h.go(at(1, 0, 1), storm('Freeze Warning'));
  await h.go(at(4, 0, 1));
  assert.deepEqual(h.resolved(), [], 'good news waits for 05:00');
  await h.go(at(5, 0, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Freeze Watch — pre-charge recommended'], '★ the card pushed at 18:12 is closed');
  await h.go(at(6, 0, 1));
  assert.ok(h.digest()!.body.includes('Freeze Warning — pre-charge recommended — fired 01:00, self-resolved 04:00 (3h00m)'), h.digest()!.body);
  await h.go(at(9, 0, 1));
  assert.equal(h.resolved().length, 1, 'once');
});

test('★★ the boot sweep leaves an owed resolve alone, however long another orphan keeps it running', { timeout: 60_000 }, async () => {
  const h = house('owed-sweep');
  const NEAR = alert('shp2-near-reserve', 'Backup approaching reserve');
  const FLOOR = alert('shp2-below-reserve', 'Backup at reserve', 'critical');
  const dark = { ...alert('shp2-src-err-3', 'Energy source error', 'critical'), sourceSn: 'PANEXXX00XXX0001' };
  const across = () => h.logs.filter((l) => l.includes('handed off to active "shp2-below-reserve" across a restart')).length;
  await h.start(at(12));
  await h.go(at(13), NEAR, dark);
  await h.start(at(13, 5), FLOOR);
  await h.go(at(13, 16), FLOOR);
  await h.go(at(13, 20), FLOOR);
  assert.ok(h.logs.some((l) => l.startsWith('notify: orphan resolve HELD — "Energy source error"')), 'control: the sweep runs at every evaluation');
  assert.equal(across(), 1, '★ said once');
  await h.go(at(14));
  assert.deepEqual(h.resolved(), ['Resolved: Backup at reserve', 'Resolved: Backup approaching reserve'], 'and sent once');

  // Handed off in this process, before the sweep has run: it is not a hand-off across a restart.
  const g = house('owed-before-sweep');
  await g.start(at(12));
  await g.go(at(12, 2), NEAR);
  await g.go(at(12, 4), NEAR);
  await g.go(at(12, 6), FLOOR);
  await g.go(at(12, 12), FLOOR);
  assert.ok(g.logs.some((l) => l.startsWith('notify: boot reconcile —')), 'control: the sweep ran');
  assert.ok(!g.logs.some((l) => l.includes('across a restart (condition')));
  await g.go(at(13));
  assert.ok(g.pushes.at(-1)!.body.startsWith('Backup approaching reserve detail'), 'its own text');
});

test('★★★ handed to a notice that is never pushed ("filling"), it is closed when the pool has filled', { timeout: 60_000 }, async () => {
  const h = house('owed-info');
  const NEAR = alert('shp2-near-reserve', 'Backup approaching reserve');
  await h.start(at(12));
  await h.go(at(13), NEAR);
  await h.go(at(14), alert('shp2-below-reserve', 'Backup filling to arbitrage reserve', 'info'));
  assert.deepEqual(h.titles(), ['[High] Backup approaching reserve'], 'still low: no all-clear, and the notice itself is not a push');
  await h.go(at(15));
  assert.deepEqual(h.resolved(), ['Resolved: Backup approaching reserve']);
});

test('★★ back at its own level it is pushed again, as before, and is closed once; a failed send is tried again', { timeout: 60_000 }, async () => {
  const h = house('owed-back');
  const NEAR = alert('shp2-near-reserve', 'Backup approaching reserve');
  const FLOOR = alert('shp2-below-reserve', 'Backup at reserve', 'critical');
  await h.start(at(12));
  await h.go(at(13), NEAR);
  await h.go(at(13, 15), FLOOR);
  await h.go(at(14), NEAR);
  await h.go(at(14, 30), NEAR);
  assert.deepEqual(h.titles().sort(), ['Resolved: Backup at reserve', '[Critical] Backup at reserve', '[High] Backup approaching reserve', '[High] Backup approaching reserve']);
  h.failing = true;
  await h.go(at(15));
  assert.equal(h.resolved().length, 1);
  h.failing = false;
  await h.go(at(15, 5));
  assert.deepEqual(h.resolved(), ['Resolved: Backup at reserve', 'Resolved: Backup approaching reserve']);

  const g = house('owed-fails');
  await g.start(at(12));
  await g.go(at(13), NEAR);
  await g.go(at(13, 15), FLOOR);
  g.failing = 'approaching';
  await g.go(at(14));
  await g.go(at(14, 5));
  assert.deepEqual(g.resolved(), ['Resolved: Backup at reserve'], 'the worse alert is closed, the owed send fails');
  g.failing = false;
  await g.go(at(14, 10));
  await g.go(at(14, 15));
  assert.deepEqual(g.resolved(), ['Resolved: Backup at reserve', 'Resolved: Backup approaching reserve'], '★ and is tried again until it goes out, once');
});

test('★★★ a new watch issued while the warning still stands is pushed: the record of the first is not its own', { timeout: 60_000 }, async () => {
  const W = storm('Freeze Watch'), WARN = storm('Freeze Warning');
  const pushed = ['[High] Freeze Watch — pre-charge recommended', '[High] Freeze Warning — pre-charge recommended', '[High] Freeze Watch — pre-charge recommended'];
  for (const restart of [false, true]) {
    const h = house(`second-watch-${restart}`);
    await h.start(at(10));
    await h.go(at(11), W);
    await h.go(at(12), WARN);
    assert.deepEqual({ sent: h.record(W.id)?.sent, owed: h.record(W.id)?.owed }, { sent: false, owed: true }, 'v1.220.0 drops such a record; on "sent" it would send the false "Resolved"');
    if (restart) { await h.start(at(12, 30), WARN); await h.go(at(12, 45), WARN); }
    await h.go(at(14), WARN, W);
    assert.deepEqual(h.titles(), pushed, `★ tomorrow's watch under tonight's warning (restart: ${restart})`);
    await h.go(at(15), WARN, W);
    await h.go(at(16));
    await h.go(at(16, 5));
    assert.deepEqual(h.resolved().sort(), ['Resolved: Freeze Warning — pre-charge recommended', 'Resolved: Freeze Watch — pre-charge recommended'], 'one end each');
  }
});

test('★★★ and the same when the first was handed over while the add-on was down', { timeout: 60_000 }, async () => {
  const W = storm('Freeze Watch'), WARN = storm('Freeze Warning');
  const h = house('second-watch-sweep');
  await h.start(at(10));
  await h.go(at(11), W);
  await h.start(at(12), WARN);
  await h.go(at(12, 12), WARN);
  assert.deepEqual({ sent: h.record(W.id)?.sent, owed: h.record(W.id)?.owed }, { sent: false, owed: true }, 'on file, not only in memory');
  await h.go(at(14), WARN, W);
  await h.go(at(14, 5), WARN, W);
  assert.deepEqual(h.titles(), ['[High] Freeze Watch — pre-charge recommended', '[High] Freeze Warning — pre-charge recommended', '[High] Freeze Watch — pre-charge recommended']);
});

test('★★★ an owed resolve outlives the 24 h of a notify record: the worse alert can stand for days', { timeout: 60_000 }, async () => {
  const h = house('owed-days');
  await h.start(at(13));
  await h.go(at(14), storm('Freeze Watch'));
  await h.go(at(15), storm('Freeze Warning'));
  await h.go(at(9, 0, 1), storm('Freeze Warning'));
  await h.start(at(16, 0, 1), storm('Freeze Warning'));
  await h.go(at(16, 12, 1), storm('Freeze Warning'));
  assert.deepEqual(h.resolved(), []);
  await h.go(at(18, 0, 1));
  assert.deepEqual(h.resolved().sort(), ['Resolved: Freeze Warning — pre-charge recommended', 'Resolved: Freeze Watch — pre-charge recommended']);
});

test('★★★ a new warning is announced although the end of an earlier one is still owed: at night, in one weather poll, after a restart', { timeout: 60_000 }, async () => {
  const SVR = { ...storm('Severe Thunderstorm Warning'), severity: 'critical' as const }, TOR = { ...storm('Tornado Warning'), severity: 'critical' as const };
  const line = '• [Critical] Severe Thunderstorm Warning — pre-charge recommended';
  const h = house('owed-night');
  await h.start(at(20));
  await h.go(at(21), SVR);
  await h.go(at(21, 30), TOR);
  await h.go(at(23, 10));
  await h.go(at(0, 30, 1), SVR);
  await h.go(at(6, 0, 1), SVR);
  assert.ok(h.digest()?.body.includes(line), `★ the ends of the first two wait for 05:00: ${h.titles().join(' | ')}`);

  const W = storm('Freeze Watch'), WARN = storm('Freeze Warning');
  const g = house('owed-one-poll');
  await g.start(at(12));
  await g.go(at(13), W);
  await g.go(at(14), WARN);
  await g.go(at(16), W);
  assert.deepEqual(g.titles().slice(2).sort(), ['Resolved: Freeze Warning — pre-charge recommended', '[High] Freeze Watch — pre-charge recommended'], '★ the warning ended and the next watch began in one poll');
  await g.go(at(17));
  assert.deepEqual(g.resolved(), ['Resolved: Freeze Warning — pre-charge recommended', 'Resolved: Freeze Watch — pre-charge recommended'], 'one card, one end');

  const r = house('owed-gap');
  await r.start(at(12));
  await r.go(at(13), SVR);
  await r.go(at(14), TOR);
  await r.start(at(15));
  await r.go(at(15, 5), SVR);
  await r.go(at(15, 7), SVR);
  assert.equal(r.titles().filter((t) => t.startsWith('[Critical] Severe Thunderstorm Warning')).length, 2, '★ the worse one ended while the add-on was down');
});

test('★★ an alert that comes back at info still closes the card it left', { timeout: 60_000 }, async () => {
  const h = house('owed-info');
  const RUN = alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime 5h to reserve'), NEAR = alert('shp2-near-reserve', 'Backup approaching reserve');
  await h.start(at(12));
  await h.go(at(13), RUN);
  await h.go(at(14), NEAR);
  await h.go(at(14, 5), NEAR);
  await h.go(at(15), NEAR, { ...RUN, severity: 'info' });
  await h.go(at(16));
  await h.go(at(16, 5));
  assert.deepEqual(h.resolved().sort(), ['Resolved: Backup approaching reserve', 'Resolved: Projected runtime 5h to reserve']);
});

test('★★ the same over a restart: at info its card is still closed, at warning it is announced', { timeout: 60_000 }, async () => {
  const RUN = alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime 5h to reserve'), NEAR = alert('shp2-near-reserve', 'Backup approaching reserve');
  // With the restart record of v1.220.2 on file and without it: the owed record alone must be enough.
  for (const restartRecord of [true, false]) for (const severity of ['info', 'warning'] as const) {
    const h = house(`owed-restart-${severity}-${restartRecord}`);
    h.restartRecord = restartRecord;
    await h.start(at(12));
    await h.go(at(13), RUN);
    await h.go(at(14), NEAR);
    await h.go(at(14, 5), NEAR);
    await h.start(at(15), { ...RUN, severity });
    await h.go(at(15, 30), { ...RUN, severity });
    await h.go(at(16));
    await h.go(at(16, 5));
    assert.deepEqual(h.resolved().sort(), ['Resolved: Backup approaching reserve', 'Resolved: Projected runtime 5h to reserve'], `${severity} ${restartRecord}`);
    assert.equal(h.titles().filter((t) => t === '[High] Projected runtime 5h to reserve').length, severity === 'info' ? 1 : 2, `${severity} ${restartRecord}`);
  }
});

test('★★ the digest records a new episode at its own severity, not at that of the one whose end is owed', { timeout: 60_000 }, async () => {
  const h = house('owed-severity');
  await h.start(at(20));
  await h.go(at(21), { ...storm('Severe Thunderstorm Warning'), severity: 'critical' });
  await h.go(at(21, 30), storm('Tornado Warning'));
  await h.go(at(23, 10));
  await h.go(at(0, 30, 1), storm('Severe Thunderstorm Warning'));
  await h.go(at(6, 0, 1), storm('Severe Thunderstorm Warning'));
  assert.equal(h.record(stormAlertId('Severe Thunderstorm Warning'))?.sev, 'warning', 'or, after a restart, its rise to critical is no escalation');
  await h.go(at(9, 0, 1));
  await h.go(at(9, 5, 1));
  assert.equal(h.resolved().filter((t) => t.includes('Severe')).length, 1, '★ the digest line took the older card over: one end, not two');
});

test('★★★ a new episode the digest delivered is not taken for the older one: its rise to critical is still pushed', { timeout: 60_000 }, async () => {
  const SVR = storm('Severe Thunderstorm Warning'), CRIT = { ...SVR, severity: 'critical' as const };
  const g = house('owed-failed-digest'); // the send works again only for the digest
  await g.start(at(12));
  await g.go(at(14), CRIT);
  await g.go(at(15), { ...storm('Tornado Warning'), severity: 'critical' });
  g.failing = '[High] Severe';
  await g.go(at(16), SVR);
  await g.go(at(6, 0, 1), SVR);
  assert.ok(g.digest()?.body.includes('• [High] Severe Thunderstorm Warning'), 'control: the digest delivered it');
  g.failing = false;
  await g.go(at(8, 0, 1), CRIT);
  assert.equal(g.titles().at(-1), '[Critical] Severe Thunderstorm Warning — pre-charge recommended', '★');
  await g.go(at(9, 0, 1));
  assert.equal(g.resolved().filter((t) => t.includes('Severe')).length, 1, 'one card, one end');
});

test('★★★ the end owed outlives a day in which the alert stands at info, and a restart', { timeout: 60_000 }, async () => {
  const h = house('owed-info-day');
  const NEAR = alert('shp2-near-reserve', 'Backup approaching reserve'), INFO = { ...NEAR, severity: 'info' as const };
  await h.start(at(12));
  await h.go(at(14), NEAR);
  await h.go(at(15), alert('shp2-below-reserve', 'Backup at reserve', 'critical'));
  await h.go(at(16), INFO);
  await h.go(at(5, 0, 1), INFO);
  await h.go(at(14, 0, 1), INFO);
  await h.start(at(15, 30, 1), INFO);
  await h.go(at(15, 45, 1), INFO);
  await h.go(at(17, 0, 1));
  assert.deepEqual(h.resolved().filter((t) => t.includes('approaching')), ['Resolved: Backup approaching reserve']);
});

test('★★★ a night episode that ends keeps its own end in the digest, though the end of an earlier one waits for 05:00', { timeout: 60_000 }, async () => {
  const h = house('owed-night-end');
  const SVR = { ...storm('Severe Thunderstorm Warning'), severity: 'critical' as const };
  await h.start(at(20));
  await h.go(at(21), SVR);
  await h.go(at(21, 30), { ...storm('Tornado Warning'), severity: 'critical' });
  await h.go(at(23, 10));
  await h.go(at(0, 30, 1), SVR);
  await h.go(at(1, 0, 1));
  assert.equal(h.record(SVR.id)?.owed, true, 'the older card is still on record as owed');
  await h.go(at(5, 0, 1));
  await h.go(at(6, 0, 1));
  assert.match(h.digest()!.body, /Severe Thunderstorm Warning — pre-charge recommended — fired 00:30, self-resolved 01:00 \(30m\)/);
  assert.equal(h.resolved().filter((t) => t.includes('Severe')).length, 1);
});

test('★★★ an end just before the quiet hours is said, and the next episode of that night reaches the digest', { timeout: 60_000 }, async () => {
  const h = house('wait-into-quiet');
  const RUN = alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime 5h to reserve');
  await h.start(at(20));
  await h.go(at(22, 40), RUN);
  await h.go(at(22, 58));
  await h.go(at(23, 2));
  assert.deepEqual(h.resolved(), ['Resolved: Projected runtime 5h to reserve']);
  await h.go(at(0, 30, 1), RUN);
  await h.go(at(4, 30, 1));
  await h.go(at(4, 34, 1));
  await h.go(at(6, 0, 1));
  assert.match(h.digest()?.body ?? '', /Projected runtime 5h to reserve — fired 00:30, self-resolved 04:3/);

  const g = house('wait-out-of-quiet'); // begun in the quiet hours, it waits for their end, and no longer
  await g.start(at(20));
  await g.go(at(22), RUN);
  await g.go(at(4, 58, 1));
  await g.go(at(4, 59, 1));
  assert.deepEqual(g.resolved(), []);
  await g.go(at(5, 2, 1));
  assert.deepEqual(g.resolved(), ['Resolved: Projected runtime 5h to reserve']);
});

test('★★★ a projected runtime missing from one delivery of the worker has not ended', { timeout: 60_000 }, async () => {
  const h = house('one-delivery');
  const RUN = alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime 3h to reserve');
  await h.start(at(12));
  await h.go(at(13), RUN);
  await h.go(at(13, 30));
  await h.go(at(13, 31), RUN);
  await h.go(at(13, 40), RUN);
  assert.deepEqual(h.titles(), ['[High] Projected runtime 3h to reserve'], '★ neither "Resolved" nor pushed again');
  await h.go(at(14));
  await h.go(at(14, 4));
  assert.deepEqual(h.resolved(), ['Resolved: Projected runtime 3h to reserve'], 'a real end is said three minutes later');
});

test('★★ a rate collapse handed to "offline" owes nothing: a device that is back has shown nothing about its rate', { timeout: 60_000 }, async () => {
  const h = house('owed-rate');
  const RATE = alert('msg-rate-floor-PANEXXX00XXX0001', 'Device barely reporting');
  const OFF = alert('offline-PANEXXX00XXX0001', 'Device offline');
  await h.start(at(12));
  await h.go(at(12, 10), RATE);
  await h.go(at(13), RATE);
  await h.go(at(14), OFF);
  await h.go(at(15));
  assert.deepEqual(h.titles(), ['[High] Device barely reporting', '[High] Device offline', 'Resolved: Device offline']);
  assert.equal(h.record(RATE.id), undefined, 'and its record cannot eat the next collapse');
});

test('★★★ the worse alert that took over during a restart is announced, though it stands at the first evaluation', { timeout: 60_000 }, async () => {
  // With the restart record of v1.220.2 on file, and without it (the first start of that version, a lost file): the
  // worse alert is announced on the strength of the alert it took over from alone.
  for (const restartRecord of [true, false]) {
    const h = house(`took-over-${restartRecord}`);
    h.restartRecord = restartRecord;
    await h.start(at(10));
    await h.go(at(10, 12), storm('Freeze Watch'));
    await h.start(at(11), storm('Freeze Warning'), alert('plain-COREXXX00XXX0015', 'Plain 15'));
    await h.go(at(11, 5), storm('Freeze Warning'), alert('plain-COREXXX00XXX0015', 'Plain 15'));
    // v1.220.2 — "Plain 15" is on no list of the process before this one and has no onset on file: it rose while the
    // add-on was down, and is announced too. (Until then it was taken as known, and never pushed; with no record on file
    // it still is.)
    assert.deepEqual(h.titles().sort(), ['[High] Freeze Warning — pre-charge recommended', '[High] Freeze Watch — pre-charge recommended', ...(restartRecord ? ['[High] Plain 15'] : [])],
      `★ pushed, and with a record on file so is the alert that rose while the add-on was down (${restartRecord})`);
    await h.start(at(11, 30), storm('Freeze Warning'), alert('plain-COREXXX00XXX0015', 'Plain 15'));
    await h.go(at(11, 45), storm('Freeze Warning'), alert('plain-COREXXX00XXX0015', 'Plain 15'));
    assert.equal(h.titles().length, restartRecord ? 3 : 2, 'once each: their own records are on file now');

    const g = house(`took-over-held-${restartRecord}`);
    g.restartRecord = restartRecord;
    await g.start(at(22));
    await g.go(at(1, 0, 1), storm('Freeze Watch'));
    await g.start(at(3, 0, 1), storm('Freeze Warning'));
    await g.go(at(4, 0, 1), storm('Freeze Warning'));
    await g.go(at(6, 0, 1), storm('Freeze Warning'));
    assert.equal(g.digest()?.title, 'Power · Morning digest (1 alert + 1 changed or ended overnight)', String(restartRecord));
    assert.ok(g.digest()!.body.includes('Held during overnight quiet hours:\n\n• [High] Freeze Warning'), g.digest()!.body);
  }
});

test('★★ a held episode under an older card that ends between 05:00 and the digest closes that card once', { timeout: 60_000 }, async () => {
  // The watch was pushed at 20:00 and handed to the warning at 21:00: its end is owed. Back at 00:30 it is a new episode,
  // held for the digest and never pushed: it owes no "Resolved" of its own. When it ends at 05:10 the older card is closed,
  // once, by the end that was owed.
  const W = storm('Freeze Watch'), WARN = storm('Freeze Warning');
  const h = house('owed-held-ends-by-day');
  await h.start(at(19));
  await h.go(at(20), W);
  await h.go(at(21), WARN);
  await h.go(at(0, 30, 1), W);
  await h.go(at(5, 10, 1));
  await h.go(at(5, 12, 1));
  assert.deepEqual(h.resolved().sort(), ['Resolved: Freeze Warning — pre-charge recommended', 'Resolved: Freeze Watch — pre-charge recommended'], '★ one end for each card');
});

test('★★★ a hold restored after a restart is one night\'s: a later episode of its id is not reported as held', { timeout: 60_000 }, async () => {
  const h = house('one-night');
  const a = alert('shp2-below-reserve', 'Backup at reserve — on grid');
  const filling = alert('shp2-below-reserve', 'Backup filling to arbitrage reserve', 'info');
  await h.start(at(22));
  await h.go(at(0, 42, 1), a);
  await h.start(at(1, 0, 1), a);
  await h.go(at(6, 0, 1), a);
  await h.go(at(8, 0, 1));
  const before = h.pushes.length;
  await h.go(at(23, 30, 1), filling);
  await h.go(at(5, 0, 2));
  await h.go(at(6, 0, 2));
  assert.equal(h.pushes.length, before, '★ an advisory nobody held is in no digest');
});

test('★★ an alert pushed by day whose escalation is kept on screen still owes its end after a restart', { timeout: 60_000 }, async () => {
  const h = house('sent-stays');
  const id = 'carried-gap-COREXXX00XXX0016';
  await h.start(at(13));
  writeFileSync(h.files.notify, JSON.stringify({ [id]: { ts: Date.now(), sent: true, sev: 'info', title: 'Data gap 16' } }));
  await h.start(at(13, 30), alert(id, 'Data gap 16'));
  await h.go(at(13, 40), alert(id, 'Data gap 16'));
  assert.deepEqual(h.pushes, [], 'control: the escalation is kept on screen');
  assert.equal(h.record(id)?.sent, true);
});

/* ══ 2. the digest pushes what the day would push ═══════════════════════════════════════════════════ */

const QUIETED = 'dark-gap-COREXXX00XXX0001';   // Rule 3: kept on screen by day
const DEMOTED = 'churny-COREXXX00XXX0001';     // Rule 4: pushed as "[Low]" by day
history(QUIETED, 20, 0, 12);
history(DEMOTED, 265, 74, 9);
history('carried-gap-COREXXX00XXX0001', 20, 0, 12); // its own family: the rises of one test move another's counts
history('owed-gap-COREXXX00XXX0001', 20, 0, 12);
history('system-outage-device-COREXXX00XXX0008-1', 20, 0, 12);

test('★★ an episode the auto-tune keeps on screen takes the older card over: one end, also after a restart', { timeout: 60_000 }, async () => {
  for (const [name, h1, m1] of [['day', 16, 0], ['night', 23, 30]] as const) {
    const id = `owed-gap-COREXXX00XXX000${name === 'day' ? 1 : 2}`, A = alert(id, `Owed gap ${name}`);
    const h = house(`owed-policy-${name}`);
    await h.start(at(12));
    writeFileSync(h.files.notify, JSON.stringify({ [id]: { ts: Date.now(), sent: false, owed: true, sev: 'warning', title: A.title } }));
    await h.start(at(h1, m1), A);
    assert.ok(h.logs.some((l) => l.startsWith(`notify: suppressed "${A.title}"`)), `control (${name}): kept on screen`);
    assert.deepEqual([h.record(id)?.sent, h.record(id)?.owed], [true, undefined], `${name}: announced, and its card is up`);
    await h.start(at(5, 0, 1), A);
    await h.go(at(9, 0, 1), A);
    await h.go(at(10, 0, 1));
    await h.go(at(10, 5, 1));
    assert.deepEqual(h.titles(), [`Resolved: ${A.title}`], name);
  }
});

test('★★★ an alert the auto-tune keeps on screen by day is not pushed by the morning digest either', { timeout: 60_000 }, async () => {
  const h = house('policy');
  const gaps = [1, 2, 3, 4].map((n) => alert(`dark-gap-COREXXX00XXX000${n}`, `Data gap ${n}`));
  await h.start(at(13));
  await h.go(at(14), gaps[0]);
  assert.deepEqual(h.pushes, [], 'control: by day it is not pushed');
  const line = (n: number) => h.logs.filter((l) => l.startsWith(`notify: suppressed "Data gap ${n}" (warning) — auto-tune Rule 3 (chronic noise)`)).length;
  assert.equal(line(1), 1);

  await h.start(at(23, 40)); // a restart in the quiet hours, and then the four of them
  await h.go(at(23, 55), ...gaps.slice(1));
  assert.deepEqual([line(2), line(3), line(4)], [1, 1, 1], 'judged, and said so, as by day');
  assert.ok(!h.logs.some((l) => l.startsWith('notify: queued for morning digest — "Data gap')), '★ not held');
  assert.equal(h.record(gaps[1].id)?.sent, false, 'on record as not pushed, so a restart does not push it either');
  await h.start(at(3, 0, 1), ...gaps.slice(1));
  await h.go(at(5, 10, 1), ...gaps.slice(1));
  await h.go(at(6, 0, 1), ...gaps.slice(1));
  assert.deepEqual(h.pushes, [], '★ no digest: nothing in it');
  assert.ok(h.logs.includes('notify: morning digest — queue empty, nothing held overnight; no digest sent'));
});

test('★★★ a critical of the same family is held and reaches the digest; one the auto-tune demotes reads "[Low]" there, as its own push would', { timeout: 60_000 }, async () => {
  const h = house('policy-critical');
  await h.start(at(22));
  const crit = alert('dark-gap-COREXXX00XXX0007', 'Data gap 7', 'critical');
  const low = alert('churny-COREXXX00XXX0002', 'Churny 2');
  const plain = alert('plain-COREXXX00XXX0002', 'Plain 2');
  await h.go(at(23, 30), alert(crit.id, crit.title), low, plain);
  await h.go(at(23, 45), crit, low, plain);
  await h.go(at(6, 0, 1), crit, low, plain);
  assert.equal(h.digest()?.title, 'Power · Morning digest (3 alerts)');
  assert.match(h.digest()!.body, /• \[Critical\] Data gap 7.*\n• \[High\] Plain 2.*\n• \[Low\] Churny 2/);
});

test('★★★ a hold carried over a restart: pushed after 05:00 it is not listed again at 06:00; kept on screen since, it is still delivered', { timeout: 60_000 }, async () => {
  // An alert is held only if the day would push it, so one in the queue is owed, whatever the auto-tune has decided since.
  for (const [name, a, pushed, digest] of [
    // A data-gap warning: standing at a start it is judged at once (an outage event is never taken as announced).
    ['kept', alert('system-outage-device-COREXXX00XXX0008-1', 'Data gap 8'), [], ['Morning digest (1 alert)']],
    ['sent', alert('plain-COREXXX00XXX0008', 'Plain 8', 'critical'), ['[Critical] Plain 8'], []],
  ] as const) {
    const h = house(`carried-${name}`);
    writeFileSync(h.files.digest, JSON.stringify({ queue: [a], resolved: [] })); // held by the process before
    await h.start(at(5, 12, 1), a);
    assert.deepEqual(h.titles(), pushed, `${name}: judged at 05:12`);
    if (name === 'kept') assert.ok(h.logs.some((l) => l.startsWith('notify: suppressed "Data gap 8"')), 'control: judged, and kept on screen');
    await h.go(at(6, 0, 1), a);
    assert.deepEqual(h.titles(), [...pushed, ...digest], name);
  }
});

/* ══ 3. what the digest says became of an alert ═════════════════════════════════════════════════════ */

test('★★★ the digest: one that got worse is "Replaced", one that ended is "self-resolved", one that is back is held once', { timeout: 60_000 }, async () => {
  const h = house('said');
  const plain = alert('plain-COREXXX00XXX0003', 'Plain 3');
  const back = alert('plain-COREXXX00XXX0004', 'Plain 4');
  await h.start(at(22));
  await h.go(at(23, 30), storm('Freeze Watch'), plain, back);
  await h.go(at(0, 30, 1), storm('Freeze Watch'));
  await h.go(at(2, 0, 1), storm('Freeze Warning'), back);
  await h.go(at(6, 0, 1), storm('Freeze Warning'), back);
  const d = h.digest()!;
  assert.equal(d.title, 'Power · Morning digest (2 alerts + 1 resolved overnight + 1 changed or ended overnight)');
  assert.ok(d.body.includes('Fired overnight and self-resolved (informational):\n\n• [High] Plain 3 — fired 23:30, self-resolved 00:30 (1h00m)\n'), d.body);
  assert.ok(d.body.includes('Fired overnight and then replaced or ended (informational):\n\n• [High] Freeze Watch — pre-charge recommended — fired 23:30, then at 02:00 Replaced: Freeze Warning — pre-charge recommended (2h30m)\n'), d.body);
  assert.equal(d.body.split('Plain 4').length - 1, 1, '★ held, and not also "self-resolved"');
  assert.equal(d.body.split('self-resolved 0').length - 1, 1);
});

test('★★★ one that ended overnight and is active again after 05:00 is not called self-resolved', { timeout: 60_000 }, async () => {
  const h = house('again');
  const a = alert('plain-COREXXX00XXX0005', 'Plain 5');
  await h.start(at(22));
  await h.go(at(23, 30), a);
  await h.go(at(23, 50));
  await h.go(at(5, 30, 1), a);
  assert.deepEqual(h.titles(), ['[High] Plain 5'], 'the new episode has its own push');
  await h.go(at(6, 0, 1), a);
  assert.equal(h.digest()?.title, 'Power · Morning digest (0 alerts + 1 changed or ended overnight)');
  assert.ok(h.digest()!.body.includes('• [High] Plain 5 — fired 23:30, ended 23:50, and active again since 05:30 (20m)'), h.digest()!.body);
});

test('★★★ a hold carried over a restart is never lost: one that ends later is listed with its end, one not seen again is listed as that', { timeout: 60_000 }, async () => {
  const h = house('lost');
  const ends = alert('plain-COREXXX00XXX0006', 'Plain 6'); // a warning: a restart takes it as known, and never queues it again
  const gone = alert('plain-COREXXX00XXX0009', 'Plain 9', 'critical');
  await h.start(at(22));
  await h.go(at(1, 0, 1), ends, gone);
  await h.start(at(2, 0, 1), ends);
  await h.go(at(4, 0, 1));
  await h.go(at(6, 0, 1));
  const d = h.digest()!;
  assert.equal(d?.title, 'Power · Morning digest (0 alerts + 1 resolved overnight + 1 not seen since a restart)');
  assert.ok(d.body.includes('• [High] Plain 6 — fired 01:00, self-resolved 04:00 (3h00m)'), d.body);
  assert.ok(d.body.includes('\nHeld before the add-on restarted and not seen since, so whether they ended is not on record:\n\n• [Critical] Plain 9\n'), d.body);
  assert.ok(!d.body.includes('Fired overnight and then replaced or ended'), 'and under no heading that says it ended');
});

test('★★★ just after a restart the digest waits for an alert nobody has computed yet, and still goes out in its hour', { timeout: 60_000 }, async () => {
  const RUNTIME = alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime 3h to reserve');
  const h = house('digest-waits');
  await h.start(at(22));
  await h.go(at(2, 0, 1), RUNTIME);
  h.cold = ['forecastAlerts'];
  await h.start(at(5, 58, 1));
  await h.go(at(6, 0, 1));
  await h.go(at(6, 1, 1));
  assert.equal(h.digest(), undefined, '★ it stands: only its feed has not answered');
  assert.equal(h.logs.filter((l) => l.startsWith('notify: morning digest waits')).length, 1, 'said once');
  h.cold = [];
  await h.go(at(6, 2, 1), RUNTIME);
  assert.equal(h.digest()?.title, 'Power · Morning digest (1 alert)');
  assert.ok(h.digest()!.body.includes('• [High] Projected runtime 3h to reserve'), h.digest()!.body);

  // The feed stays silent: no longer than the ten minutes after a start.
  const g = house('digest-waits-10');
  await g.start(at(22));
  await g.go(at(2, 0, 1), RUNTIME);
  g.cold = ['forecastAlerts'];
  await g.start(at(5, 58, 1));
  await g.go(at(6, 5, 1));
  assert.equal(g.digest(), undefined);
  await g.go(at(6, 9, 1));
  assert.equal(g.digest()?.title, 'Power · Morning digest (0 alerts + 1 not seen since a restart)');

  // The same for an alert read off a device, while the first poll has not answered.
  const p = house('digest-waits-poll');
  const OFFLINE = alert('offline-PANEXXX00XXX0001', 'Device offline');
  await p.start(at(22));
  await p.go(at(2, 0, 1), OFFLINE);
  p.polled = false;
  await p.start(at(5, 58, 1));
  await p.go(at(6, 0, 1));
  assert.equal(p.digest(), undefined, '★ no device has been read yet');
  p.settle();
  await p.go(at(6, 2, 1), OFFLINE);
  assert.equal(p.digest()?.title, 'Power · Morning digest (1 alert)');

  // Late in its hour it waits all the same: since v1.220.2 the digest can still go out after its hour (outside the
  // quiet hours), so 07:01 is not too late.
  const late = house('digest-late');
  await late.start(at(22));
  await late.go(at(2, 0, 1), RUNTIME);
  late.cold = ['forecastAlerts'];
  await late.start(at(6, 56, 1));
  assert.equal(late.digest(), undefined, '★ it waits: the feed has not answered, and a digest may still go out at 07:01');
  late.cold = [];
  await late.go(at(7, 1, 1), RUNTIME);
  assert.equal(late.digest()?.title, 'Power · Morning digest (1 alert)');

  // It does not wait where the wait would run into the quiet hours: a start at 22:57 that still owes the day's digest
  // (the add-on was down through its hour) sends it at once, with the alert it has not seen since.
  const night = house('digest-before-quiet');
  await night.start(at(22));
  await night.go(at(2, 0, 1), RUNTIME);
  night.cold = ['forecastAlerts'];
  await night.start(at(22, 57, 1));
  assert.equal(night.digest()?.title, 'Power · Morning digest (0 alerts + 1 not seen since a restart)');
});

test('★★★ a critical held overnight is still named after it eased and the add-on restarted', { timeout: 60_000 }, async () => {
  const LOW = alert('backup-soc-20', 'Backup pool low — 20%');
  const FLOOR = alert('shp2-below-reserve', 'Backup at or below reserve', 'critical');
  const EASED = alert('shp2-below-reserve', 'Backup at reserve — on grid');
  for (const [name, restart] of [['eased-0200', at(2, 0, 1)], ['eased-0510', at(5, 10, 1)]] as const) {
    const h = house(name);
    await h.start(at(20));
    await h.go(at(21), LOW);
    await h.go(at(0, 40, 1), FLOOR);
    await h.go(at(1, 40, 1), EASED);
    await h.start(restart, EASED);
    await h.go(restart + 5 * 60_000, EASED);
    await h.go(at(6, 0, 1), EASED);
    assert.deepEqual(h.titles(), ['[High] Backup pool low — 20%', 'Morning digest (1 alert)'], name);
    assert.ok(h.digest()!.body.includes('• [Critical] Backup at or below reserve'), `★ ${name}: ${h.digest()!.body}`);
  }
});

test('★★ one that came back in the night and was pushed as a critical after 05:00 is not listed as held; its first episode is', { timeout: 60_000 }, async () => {
  const h = house('back-critical');
  const a = alert('plain-COREXXX00XXX0012', 'Plain 12');
  await h.start(at(22));
  await h.go(at(23, 30), a);
  await h.go(at(23, 50));
  await h.go(at(1, 0, 1), a);
  await h.go(at(5, 30, 1), { ...a, severity: 'critical' });
  await h.go(at(6, 0, 1), { ...a, severity: 'critical' });
  assert.deepEqual(h.titles(), ['[Critical] Plain 12', 'Morning digest (0 alerts + 1 changed or ended overnight)']);
  assert.ok(h.digest()!.body.includes('• [High] Plain 12 — fired 23:30, ended 23:50, and active again since 01:00 as [Critical] Plain 12 (20m)'), h.digest()!.body);
});

test('★★★ one that ended before a restart and stands after it is listed once: held, as on a night with no restart', { timeout: 60_000 }, async () => {
  const h = house('stands');
  const a = alert('plain-COREXXX00XXX0011', 'Plain 11');
  await h.start(at(22));
  await h.go(at(23, 30), a);
  await h.go(at(23, 50));
  await h.start(at(2, 0, 1), a);
  await h.go(at(6, 0, 1), a);
  // v1.220.2 — the process before the restart had closed the episode of 23:30 and tracked nothing at its stop, and no
  // onset is on file: the alert standing at 02:00 rose while the add-on was down. It is a new episode, held for the
  // digest like any alert that rises in the quiet hours. (Until then it was taken as announced: on no list as held.)
  assert.equal(h.digest()?.title, 'Power · Morning digest (1 alert)');
  assert.match(h.digest()!.body, /^Held during overnight quiet hours:\n\n• \[High\] Plain 11\n/, h.digest()!.body);
  assert.equal(h.digest()!.body.split('Plain 11').length - 1, 1, 'once: not also under "ended overnight"');
});

test('★★★ a critical held before a restart that it did not outlast is still listed when a milder one of its id is pushed', { timeout: 60_000 }, async () => {
  const h = house('earlier-hold');
  const SVR = storm('Severe Thunderstorm Warning');
  await h.start(at(20));
  await h.go(at(2, 0, 1), { ...SVR, severity: 'critical' });
  await h.start(at(3, 0, 1));
  await h.go(at(3, 15, 1));
  await h.go(at(5, 30, 1), SVR);
  await h.go(at(6, 0, 1), SVR);
  assert.deepEqual(h.titles().slice(0, 2), ['[High] Severe Thunderstorm Warning — pre-charge recommended', 'Morning digest (1 alert)']);
  assert.ok(h.digest()!.body.includes('• [Critical] Severe Thunderstorm Warning'), '★ or the critical of the night reached nobody');
});

test('★★ a battery swapped under a returned alert does not take the end owed to the older card with it', { timeout: 60_000 }, async () => {
  const h = house('owed-swap');
  const W = (sn: string) => ({ ...alert('temp-cell-COREXXX00XXX0003-1-warning', 'Pack hot'), sourcePackSn: sn }), C = alert('temp-cell-COREXXX00XXX0003-1-critical', 'Pack critical', 'critical');
  await h.start(at(12));
  await h.go(at(14), W('PACK-A'));
  await h.go(at(15), C);
  await h.go(at(23, 30), W('PACK-A'));
  await h.go(at(23, 50), W('PACK-B'));
  await h.start(at(0, 30, 1), W('PACK-B'));
  await h.go(at(1, 0, 1));
  await h.go(at(5, 10, 1));
  await h.go(at(9, 0, 1));
  assert.deepEqual(h.resolved().sort(), ['Resolved: Pack critical', 'Resolved: Pack hot']);
});

test('★★★ a critical that ended overnight is not lost to a milder alert of the same id that rose after it', { timeout: 60_000 }, async () => {
  const FLOOR = alert('shp2-below-reserve', 'Backup at or below reserve', 'critical');
  const ON_GRID = alert('shp2-below-reserve', 'Backup at reserve — on grid');
  const h = house('peak');
  await h.start(at(22));
  await h.go(at(0, 40, 1), FLOOR);
  await h.go(at(1, 30, 1));
  await h.go(at(3, 0, 1), ON_GRID);
  await h.go(at(6, 0, 1), ON_GRID);
  const d = h.digest()!;
  assert.equal(d.title, 'Power · Morning digest (1 alert + 1 changed or ended overnight)');
  assert.ok(d.body.includes('• [High] Backup at reserve — on grid'), 'control: the standing one is held');
  assert.ok(d.body.includes('• [Critical] Backup at or below reserve — fired 00:40, ended 01:30, and active again since 03:00 as [High] Backup at reserve — on grid (50m)'), d.body);

  // The milder one ended as well: the critical is the line, and a later end of equal severity replaces an earlier one.
  const g = house('peak-ended');
  await g.start(at(22));
  await g.go(at(0, 40, 1), FLOOR);
  await g.go(at(1, 30, 1));
  await g.go(at(3, 0, 1), ON_GRID);
  await g.go(at(3, 30, 1));
  await g.go(at(6, 0, 1));
  assert.ok(g.digest()!.body.includes('• [Critical] Backup at or below reserve — fired 00:40, self-resolved 01:30 (50m)'), g.digest()!.body);
  assert.equal(g.digest()!.body.split('self-resolved 0').length - 1, 1);
  const e = house('peak-latest');
  await e.start(at(22));
  await e.go(at(0, 40, 1), ON_GRID);
  await e.go(at(1, 30, 1));
  await e.go(at(3, 0, 1), ON_GRID);
  await e.go(at(3, 30, 1));
  await e.go(at(6, 0, 1));
  assert.ok(e.digest()!.body.includes('fired 03:00, self-resolved 03:30 (30m)'), e.digest()!.body);
});

test('★★★ a watch replaced by a warning and in force again is said to be in force', { timeout: 60_000 }, async () => {
  const h = house('watch-again');
  await h.start(at(22));
  await h.go(at(1, 0, 1), storm('Freeze Watch'));
  await h.go(at(3, 0, 1), storm('Freeze Warning'));
  await h.go(at(5, 10, 1), storm('Freeze Watch'));
  await h.go(at(6, 0, 1), storm('Freeze Watch'));
  assert.ok(h.digest()!.body.includes('• [High] Freeze Watch — pre-charge recommended — fired 01:00, then at 03:00 Replaced: Freeze Warning — pre-charge recommended, and active again since 05:10 (2h00m)'), h.digest()!.body);
});

test('★★★ a hold replaced while the add-on was down names what replaced it', { timeout: 60_000 }, async () => {
  const h = house('replaced-down');
  await h.start(at(22));
  await h.go(at(1, 0, 1), storm('Freeze Watch'));
  await h.start(at(3, 0, 1), storm('Freeze Warning'));
  await h.go(at(6, 0, 1), storm('Freeze Warning'));
  assert.ok(h.digest()!.body.includes('• [High] Freeze Watch — pre-charge recommended — held before the add-on restarted, since then Replaced: Freeze Warning — pre-charge recommended'), h.digest()!.body);
});

test('★★ a digest file of v1.220.0, which kept the ended in its queue, is read as it was meant', { timeout: 60_000 }, async () => {
  const h = house('old-file');
  const ended = alert('plain-COREXXX00XXX0013', 'Plain 13');
  const held = alert('plain-COREXXX00XXX0014', 'Plain 14', 'critical');
  const times = { raisedAt: at(23, 30), clearedAt: at(0, 30, 1) };
  writeFileSync(h.files.digest, JSON.stringify({ queue: [ended, held], resolved: [[ended.id, times], ['no-entry', times]] }));
  await h.start(at(3, 0, 1), held);
  assert.ok(h.logs.includes('notify: rehydrated digest state — 1 held alert(s), 1 resolved-overnight record(s)'));
  await h.go(at(6, 0, 1), held);
  assert.equal(h.digest()?.title, 'Power · Morning digest (1 alert + 1 resolved overnight)');
  assert.ok(h.digest()!.body.includes('• [High] Plain 13 — fired 23:30, self-resolved 00:30 (1h00m)'), h.digest()!.body);
});

test('★★★ an alert the digest delivered keeps its source device on record', { timeout: 60_000 }, async () => {
  const h = house('source');
  const a = { ...alert('shp2-src-err-3', 'Energy source error', 'critical'), sourceSn: 'PANEXXX00XXX0001' };
  await h.start(at(22));
  await h.go(at(1, 0, 1), a);
  await h.go(at(6, 0, 1), a);
  assert.equal((h.record(a.id) as { sourceSn?: string } | undefined)?.sourceSn, 'PANEXXX00XXX0001', '★ or the boot sweep cannot tell a dark panel from an end');
});

test('★★ a delivered hold is not another night\'s: the digest after it says nothing of it', { timeout: 60_000 }, async () => {
  const h = house('next-night');
  const a = alert('plain-COREXXX00XXX0010', 'Plain 10');
  await h.start(at(22));
  await h.go(at(1, 0, 1), a);
  await h.start(at(2, 0, 1), a);
  await h.go(at(6, 0, 1), a);
  assert.equal(h.digest()?.title, 'Power · Morning digest (1 alert)');
  await h.go(at(12, 0, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Plain 10'], 'the digest line was its push: its end is owed');
  assert.deepEqual(JSON.parse(readFileSync(h.files.digest, 'utf8')), { queue: [], resolved: [], digestDay: '2026-12-22' }, 'v1.220.2: and the day its digest went out');
});
