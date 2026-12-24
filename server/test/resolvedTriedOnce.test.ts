/**
 * v1.220.2 — a "Resolved" whose send FAILS is owed until it is sent, through the REAL alert monitor (the push channel is a
 * recorder that can be made to fail; the clock is one a test sets). Three places sent it once and forgot it:
 *   - the boot sweep's "Resolved" of an alert that ended while the add-on was down;
 *   - the retry of an owed "Resolved" (its record was deleted before the send);
 *   - the ordinary end of an alert (the tracked entry was kept, but only in memory: a restart lost it).
 * A card left on the phone for a condition that is over is the fault each of them made. Harness as in nightAlertsHonest.test.ts.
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

/* ══ a "Resolved" whose send fails is owed, in memory AND on file ══════════════════════════════════════════════════ */

const owedOnFile = (r: { sent: boolean; owed?: boolean } | undefined) => r && { sent: r.sent, owed: r.owed };

test('★★★ the boot sweep\'s "Resolved" whose send fails is owed: tried again in this process, and by the next start', { timeout: 60_000 }, async () => {
  const LOW = alert('backup-soc-20', 'Backup pool low — 20%');
  const FLOOR = alert('shp2-below-reserve', 'Backup at reserve', 'critical');
  const failed = (h: ReturnType<typeof house>) => h.logs.some((l) => l.includes('orphan resolve failed for "Backup pool low — 20%"'));

  // Home Assistant is still starting when the sweep runs; it is back four minutes later.
  const h = house('sweep-fails');
  await h.start(at(13));
  await h.go(at(14), LOW);
  assert.deepEqual(h.titles(), ['[High] Backup pool low — 20%'], 'control: pushed, its card is up');
  h.failing = true;
  await h.start(at(14, 5));
  await h.go(at(14, 16)); // past the ten-minute warm-up: the sweep runs, and its send fails
  assert.ok(failed(h), 'control: the sweep ran and its send failed');
  assert.deepEqual(h.resolved(), []);
  assert.deepEqual(owedOnFile(h.record('backup-soc-20')), { sent: false, owed: true }, '★ still on file, in the form that silences no new episode');
  h.failing = false;
  await h.go(at(14, 20));
  assert.deepEqual(h.resolved(), ['Resolved: Backup pool low — 20%'], '★ tried again: the card is closed');
  assert.equal(h.record('backup-soc-20'), undefined, 'and only then is its record retired');
  await h.go(at(15));
  assert.equal(h.resolved().length, 1, 'once');

  // The add-on restarts again before Home Assistant is back: the next start's sweep sends it.
  const g = house('sweep-fails-restart');
  await g.start(at(13));
  await g.go(at(14), LOW);
  g.failing = true;
  await g.start(at(14, 5));
  await g.go(at(14, 16));
  assert.ok(failed(g), 'control');
  await g.start(at(14, 30));
  g.failing = false;
  await g.go(at(14, 41));
  assert.deepEqual(g.resolved(), ['Resolved: Backup pool low — 20%'], '★ a restart during the outage does not forget the card');
  assert.equal(g.record('backup-soc-20'), undefined);

  // Home Assistant comes back inside the quiet hours: good news waits for 05:00, like any other.
  const n = house('sweep-fails-night');
  await n.start(at(21));
  await n.go(at(22), LOW);
  n.failing = true;
  await n.start(at(22, 40));
  await n.go(at(22, 51));
  assert.ok(failed(n), 'control');
  n.failing = false;
  await n.go(at(23, 5));
  await n.go(at(2, 0, 1));
  assert.deepEqual(n.resolved(), [], '★ not at night');
  await n.go(at(5, 0, 1));
  assert.deepEqual(n.resolved(), ['Resolved: Backup pool low — 20%']);

  // The pool reaches its reserve before the retry goes out: no "Resolved" while the worse alert stands.
  const w = house('sweep-fails-worse');
  await w.start(at(13));
  await w.go(at(14), LOW);
  w.failing = 'Resolved: Backup pool low';
  await w.start(at(14, 5));
  await w.go(at(14, 16));
  assert.ok(failed(w), 'control');
  await w.go(at(14, 17), FLOOR);
  w.failing = false;
  await w.go(at(14, 30), FLOOR);
  assert.deepEqual(w.resolved(), [], '★ the pool is at its reserve: nothing is resolved');
  assert.ok(w.titles().includes('[Critical] Backup at reserve'));
  await w.go(at(16));
  assert.deepEqual(w.resolved(), ['Resolved: Backup at reserve', 'Resolved: Backup pool low — 20%'], 'both ends, once the pool has recovered');

  // The same alert rises again before the retry goes out: it is pushed (an owed record silences nothing), and closed once.
  const b = house('sweep-fails-back');
  await b.start(at(13));
  await b.go(at(14), LOW);
  b.failing = 'Resolved: Backup pool low';
  await b.start(at(14, 5));
  await b.go(at(14, 16));
  assert.ok(failed(b), 'control');
  await b.go(at(14, 17), LOW);
  b.failing = false;
  await b.go(at(14, 30), LOW);
  assert.deepEqual(b.titles(), ['[High] Backup pool low — 20%', '[High] Backup pool low — 20%'], '★ the new episode is pushed, and nothing is resolved while it stands');
  await b.go(at(16));
  await b.go(at(16, 5));
  assert.deepEqual(b.resolved(), ['Resolved: Backup pool low — 20%'], 'one end closes the card');
});

test('★★★ an owed "Resolved" whose send fails stays on file: a restart during the outage does not forget the card', { timeout: 60_000 }, async () => {
  const NEAR = alert('shp2-near-reserve', 'Backup approaching reserve');
  const FLOOR = alert('shp2-below-reserve', 'Backup at reserve', 'critical');
  // The alert that took over was never pushed, so the whole of Home Assistant can be down: nothing else is sent in that pass.
  const h = house('owed-fails-restart');
  await h.start(at(12));
  await h.go(at(13), NEAR);
  await h.go(at(14), alert('shp2-below-reserve', 'Backup filling to arbitrage reserve', 'info'));
  assert.deepEqual(owedOnFile(h.record('shp2-near-reserve')), { sent: false, owed: true }, 'control: handed off, its end is owed');
  h.failing = true;
  await h.go(at(15));
  assert.ok(h.logs.some((l) => l.includes('send failed for "Resolved: Backup approaching reserve"')), 'control: the owed send was tried and failed');
  assert.deepEqual(owedOnFile(h.record('shp2-near-reserve')), { sent: false, owed: true }, '★ the record stays until a send has not failed');
  await h.start(at(15, 1));
  h.failing = false;
  await h.go(at(15, 12));
  assert.deepEqual(h.resolved(), ['Resolved: Backup approaching reserve'], '★ the next start closes the card');
  assert.equal(h.record('shp2-near-reserve'), undefined);
  await h.go(at(16));
  assert.equal(h.resolved().length, 1, 'once');

  // The worse alert was pushed and its own end went out; only the owed send fails. No restart: once, and the record goes with it.
  const g = house('owed-fails-then-sent');
  await g.start(at(12));
  await g.go(at(13), NEAR);
  await g.go(at(13, 15), FLOOR);
  g.failing = 'approaching';
  await g.go(at(14));
  assert.deepEqual(owedOnFile(g.record('shp2-near-reserve')), { sent: false, owed: true }, '★ on file while it fails');
  g.failing = false;
  await g.go(at(14, 5));
  assert.deepEqual(g.resolved(), ['Resolved: Backup at reserve', 'Resolved: Backup approaching reserve']);
  assert.equal(g.record('shp2-near-reserve'), undefined, 'retired once sent');
});

/* ══ the ordinary falling edge ═════════════════════════════════════════════════════════════════════════════════════ */

test('★★★ an ordinary "Resolved" whose send fails is owed too: a restart during the outage still closes the card', { timeout: 60_000 }, async () => {
  const LOW = alert('backup-soc-20', 'Backup pool low — 20%');
  const NEAR = alert('shp2-near-reserve', 'Backup approaching reserve');
  const FLOOR = alert('shp2-below-reserve', 'Backup at reserve', 'critical');
  const onFile = (r: { sent: boolean; owed?: boolean } | undefined) => r && { sent: r.sent, owed: r.owed };

  const h = house('edge-fails-restart');
  await h.start(at(13));
  await h.go(at(14), LOW);
  h.failing = true;
  await h.go(at(15));
  assert.ok(h.logs.some((l) => l.includes('send failed for "Resolved: Backup pool low — 20%"')), 'control: the end was tried and failed');
  assert.deepEqual(onFile(h.record('backup-soc-20')), { sent: false, owed: true }, '★ on file as a debt, which silences no new episode');
  await h.start(at(15, 1));
  h.failing = false;
  await h.go(at(15, 12));
  assert.deepEqual(h.resolved(), ['Resolved: Backup pool low — 20%'], '★ the next start closes the card');
  assert.equal(h.record('backup-soc-20'), undefined);

  // No restart: tried again at the next evaluation, once, with the alert's own text.
  const g = house('edge-fails-then-sent');
  await g.start(at(13));
  await g.go(at(14), LOW);
  g.failing = true;
  await g.go(at(15));
  g.failing = false;
  await g.go(at(15, 5));
  await g.go(at(15, 30));
  assert.deepEqual(g.resolved(), ['Resolved: Backup pool low — 20%'], 'once');
  assert.ok(g.pushes.at(-1)!.body.startsWith('Backup pool low — 20% detail'), 'its own text');

  // A whole outage with a hand-off behind it: the critical card and the card it took over are both closed after the restart.
  const b = house('edge-fails-both');
  await b.start(at(12));
  await b.go(at(13), NEAR);
  await b.go(at(13, 15), FLOOR);
  b.failing = true;
  await b.go(at(14));
  await b.start(at(14, 1));
  b.failing = false;
  await b.go(at(14, 12));
  assert.deepEqual(b.resolved().sort(), ['Resolved: Backup approaching reserve', 'Resolved: Backup at reserve'], '★ neither card stands');

  // Standing again at the start after the failed end: announced (not taken as already pushed), and closed at its end.
  const s = house('edge-fails-back');
  await s.start(at(13));
  await s.go(at(14), LOW);
  s.failing = true;
  await s.go(at(15));
  s.failing = false;
  await s.start(at(15, 1), LOW);
  await s.go(at(15, 12), LOW);
  assert.deepEqual(s.titles(), ['[High] Backup pool low — 20%', '[High] Backup pool low — 20%'], 'pushed again: a message too many is the safe side');
  await s.go(at(16));
  await s.go(at(16, 5));
  assert.deepEqual(s.resolved(), ['Resolved: Backup pool low — 20%'], '★ and its end closes the card, once');
});
