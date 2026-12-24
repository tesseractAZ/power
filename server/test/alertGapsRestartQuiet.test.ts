/**
 * v1.220.2 — alerts lost around a restart (a) and around the quiet-hours edge (b), through the REAL alert monitor.
 *   (a) an alert that rose inside its push dwell just before a restart, or while the add-on was down, used to be taken as
 *       announced at the first evaluation and was never pushed. The process before the restart now leaves on file which
 *       alerts it tracked and whose push was still pending (notify-state-pending.json).
 *   (b) an alert pushed by day that ended in the quiet hours kept its entry until 05:00, so the same alert rising again that
 *       night was neither pushed nor in the digest. The end is now a debt ("Resolved" owed at 05:00), the episode closed.
 * Harness as in nightAlertsHonest.test.ts. "guard" tests pin what the change must not alter (no push storm at a restart).
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Alert } from '../src/alerts.js';


const keepAlive = setInterval(() => {}, 1_000);
const ROOT = mkdtempSync(join(tmpdir(), 'ef-restart-quiet-'));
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
const { startAlertMonitor, bootSeedNotified } = monitorModule;
const { SnapshotStore } = await import('../src/snapshot.js');
const { notePollOk } = await import('../src/telemetryBlind.js');
const { resetAlertOnsetCacheForTests } = await import('../src/alertOnset.js');

const at = (h: number, m = 0, day = 0) => Date.UTC(2026, 11, 21 + day, h + 7, m, 0);
const setClock = (ms: number) => { offset = ms - realNow(); notePollOk(Date.now()); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hhmm = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(11, 16);

const stops: Array<() => void> = [];
beforeEach(() => {
  for (const s of stops.splice(0)) s();
  resetAlertOnsetCacheForTests();
  if (existsSync(process.env.ALERT_ONSET_PATH!)) unlinkSync(process.env.ALERT_ONSET_PATH!);
  delete process.env.CRITICAL_BREAKS_QUIET_HOURS;
});
after(() => {
  for (const s of stops.splice(0)) s();
  clearInterval(keepAlive);
  rmSync(ROOT, { recursive: true, force: true });
});

const alert = (id: string, title: string, severity: Alert['severity'] = 'warning'): Alert =>
  ({ id, title, severity, category: 'Battery', device: 'System', detail: `${title} detail`, source: 'threshold' });

function house(name: string) {
  const files = { notify: join(ROOT, `${name}-notify.json`), digest: join(ROOT, `${name}-digest.json`), cleared: join(ROOT, `${name}-cleared.json`) };
  const h = {
    standing: [] as Alert[],
    pushes: [] as Array<{ title: string; body: string }>,
    logs: [] as string[],
    cold: [] as string[],
    files,
    passes: async (_n: number) => {},
    go: async (ms: number, ...standing: Alert[]) => { h.standing = standing; setClock(ms); await h.passes(4); },
    /** A start of the add-on: a new process reads its files from disk (the onset cache is the module's, so it is reset). */
    start: async (ms: number, ...standing: Alert[]) => {
      for (const s of stops.splice(0)) s();
      resetAlertOnsetCacheForTests();
      h.standing = standing;
      setClock(ms);
      process.env.NOTIFY_STATE_PATH = files.notify; process.env.DIGEST_STATE_PATH = files.digest; process.env.CLEARED_LOG_PATH = files.cleared;
      const store = new SnapshotStore();
      store.markFirstPollSettled();
      const isStorm = (a: Alert) => a.id.startsWith('storm-');
      const mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m: string) => h.logs.push(m), (m: string) => h.logs.push(m), {
        analytics: { report: async (n: string) => h.cold.includes(n) ? Promise.reject(new Error('the worker is busy')) : (n === 'alarmForecast' ? null : n === 'curtailmentAlerts' ? h.standing.filter((a) => !isStorm(a)) : []) } as any,
        stormPrep: async () => h.standing.filter(isStorm),
        captureLrFeatures: (async () => null) as any,
        send: (async (_cfg: unknown, m: { title: string; body: string }) => { h.pushes.push({ title: m.title, body: m.body }); }) as any,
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
    record: (id: string) => (existsSync(files.notify) ? JSON.parse(readFileSync(files.notify, 'utf8')) as Record<string, { sent: boolean; owed?: boolean; sev?: string } | undefined> : {})[id],
    /** The cleared-alert ledger's rows of one id, oldest first: "HH:MM→HH:MM". */
    ledger: (id: string) => (existsSync(files.cleared) ? JSON.parse(readFileSync(files.cleared, 'utf8')) as Array<{ alert: { id: string }; raisedAt: number; clearedAt: number }> : [])
      .filter((r) => r.alert.id === id).map((r) => `${hhmm(r.raisedAt)}→${hhmm(r.clearedAt)}`).reverse(),
  };
  return h;
}

/* ══ (a) rose just before, or during, a restart ═════════════════════════════════════════════════════════════════════ */

// `soc-low-` waits SETTLE_PUSH_DEBOUNCE_MS (5 min) before its push whatever ALERT_DEBOUNCE_MS is: a push dwell to restart in.
const LOW = alert('soc-low-COREXXX00XXX0001-2', 'Pack nearly empty');

test('★★★ (a) an alert that rose inside its push dwell before a restart is pushed after it, once', { timeout: 60_000 }, async () => {
  const h = house('a-before');
  await h.start(at(10));
  await h.go(at(14), LOW);
  await h.go(at(14, 2), LOW);
  assert.deepEqual(h.titles(), [], 'control: two minutes into its five-minute dwell nothing is pushed');
  assert.equal(h.record(LOW.id), undefined, 'control: and nothing is on record');
  await h.start(at(14, 3), LOW);
  await h.go(at(14, 5), LOW);
  assert.deepEqual(h.titles(), [], 'the dwell runs again from the start: a reading of the first evaluation alone pushes nothing');
  await h.go(at(14, 9), LOW);
  assert.deepEqual(h.titles(), ['[High] Pack nearly empty'], '★ pushed: it was never announced before the restart');
  await h.start(at(14, 30), LOW);
  await h.go(at(14, 45), LOW);
  await h.start(at(15), LOW);
  await h.go(at(15, 15), LOW);
  assert.equal(h.titles().length, 1, 'once: its record is on file now');
  await h.go(at(16));
  await h.go(at(16, 5));
  assert.deepEqual(h.resolved(), ['Resolved: Pack nearly empty'], 'and its end closes the card');
});

test('★★★ (a) two restarts inside the dwell: still pushed, once', { timeout: 60_000 }, async () => {
  const h = house('a-twice');
  await h.start(at(10));
  await h.go(at(14), LOW);
  await h.start(at(14, 1), LOW);
  await h.go(at(14, 2), LOW);
  await h.start(at(14, 3), LOW);
  await h.go(at(14, 9), LOW);
  assert.deepEqual(h.titles(), ['[High] Pack nearly empty']);
});

test('★★ (a) a second restart before its feed has answered does not lose it', { timeout: 60_000 }, async () => {
  // A learned circuit anomaly waits 8 minutes before its push (BASELINE_LOAD_SUSTAIN_MS), and belongs to a worker feed.
  const BASE = { ...alert('baseline-ch3_w-PANEXXX00XXX0001', 'Circuit 3 load unusual for the hour'), source: 'learned' as const };
  const h = house('a-cold-feed');
  await h.start(at(10));
  await h.go(at(14), BASE);
  h.cold = ['baselineAlerts'];
  await h.start(at(14, 1));          // the worker has not answered yet: the alert is unknown, not gone
  h.cold = [];
  await h.start(at(14, 2), BASE);
  await h.go(at(14, 5), BASE);
  assert.deepEqual(h.titles(), [], 'inside its dwell');
  await h.go(at(14, 11), BASE);
  assert.deepEqual(h.titles(), ['[Medium] Circuit 3 load unusual for the hour'], '★ what the first process left on file about it outlived the second');
});

test('★★★ (a) an alert that rose while the add-on was down is pushed, once', { timeout: 60_000 }, async () => {
  const h = house('a-during');
  const X = alert('plain-COREXXX00XXX0021', 'Plain 21');
  await h.start(at(10));
  await h.go(at(10, 12));
  await h.start(at(11), X);
  await h.go(at(11, 5), X);
  assert.deepEqual(h.titles(), ['[High] Plain 21'], '★ pushed: the process before this one never tracked it');
  await h.start(at(11, 30), X);
  await h.go(at(11, 45), X);
  assert.equal(h.titles().length, 1, 'once');
});

test('★★★ (a) at night it is held for the digest instead: on the phone at 06:00', { timeout: 60_000 }, async () => {
  const h = house('a-night');
  const X = alert('plain-COREXXX00XXX0022', 'Plain 22');
  await h.start(at(20));
  await h.go(at(0, 50, 1));
  await h.go(at(1, 0, 1), LOW);
  await h.start(at(1, 2, 1), LOW, X);
  await h.go(at(1, 10, 1), LOW, X);
  assert.deepEqual(h.titles(), [], 'quiet hours: nothing is pushed');
  await h.go(at(6, 0, 1), LOW, X);
  assert.match(h.digest()?.title ?? 'no digest', /Morning digest \(2 alerts\)/);
  assert.ok(h.digest()!.body.includes('• [High] Pack nearly empty') && h.digest()!.body.includes('• [High] Plain 22'), h.digest()!.body);
});

test('★★★ (a) below the push tier before the restart, at it after: announced (pushed by day, held for the digest at night)', { timeout: 60_000 }, async () => {
  const RUN = (severity: 'info' | 'warning') => alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime 5h to reserve', severity);
  const h = house('a-tier-rise-day');
  await h.start(at(10));
  await h.go(at(11), RUN('info'));
  await h.go(at(13), RUN('info'));
  assert.deepEqual(h.titles(), [], 'control: an info alert is not pushed');
  await h.start(at(13, 1), RUN('warning'));           // it reached the push tier while the add-on was down
  await h.go(at(13, 12), RUN('warning'));
  assert.deepEqual(h.titles(), ['[High] Projected runtime 5h to reserve'], '★ pushed: nobody had been told of it');
  await h.start(at(13, 30), RUN('warning'));
  await h.go(at(13, 45), RUN('warning'));
  assert.equal(h.titles().length, 1, 'once: the next restart finds it announced');

  const n = house('a-tier-rise-night');
  await n.start(at(22));
  await n.go(at(22, 30), RUN('info'));
  await n.go(at(0, 30, 1), RUN('info'));
  await n.start(at(1, 0, 1), RUN('warning'));
  await n.go(at(1, 15, 1), RUN('warning'));
  assert.deepEqual(n.titles(), [], 'quiet hours: no push');
  await n.go(at(6, 0, 1), RUN('warning'));
  assert.equal(n.digest()?.title, 'Power · Morning digest (1 alert)');
  assert.ok(n.digest()!.body.includes('• [High] Projected runtime 5h to reserve'), n.digest()!.body);

  // Still below the tier after the restart: seeded as before, and its later rise is pushed like any rise.
  const g = house('a-tier-still-info');
  await g.start(at(10));
  await g.go(at(11), RUN('info'));
  await g.start(at(11, 30), RUN('info'));
  await g.go(at(11, 45), RUN('info'));
  assert.deepEqual(g.titles(), []);
  assert.equal(g.logs.some((l) => l.includes('was never announced before it')), false, 'guard: nothing is said of an alert that is below the tier still');
  await g.go(at(12, 30), RUN('warning'));
  await g.go(at(12, 45), RUN('warning'));
  assert.deepEqual(g.titles(), ['[High] Projected runtime 5h to reserve']);
});

test('guard (a): what stood before the restart and was decided there is not announced again — no push storm', { timeout: 60_000 }, async () => {
  const h = house('a-storm');
  const S = [alert('plain-COREXXX00XXX0023', 'Plain 23'), alert('plain-COREXXX00XXX0024', 'Plain 24'), alert('storm-Freeze_Watch', 'Freeze Watch'), alert('forecast-runtime-PANEXXX00XXX0001', 'Projected runtime 5h to reserve')];
  const INFO = alert('plain-COREXXX00XXX0025', 'Plain 25', 'info');                                  // below the push tier
  const MUTED = { ...alert('plain-COREXXX00XXX0026', 'Plain 26'), annunciate: false };              // on screen only
  // The first start of this version: no file from a process before it. Whatever stands is taken as known, as before.
  const OLD = alert('plain-COREXXX00XXX0027', 'Plain 27');
  await h.start(at(9), OLD);
  await h.go(at(9, 30), OLD);
  assert.deepEqual(h.titles(), [], 'the first start with nothing on file seeds, as v1.220.1 does');
  await h.go(at(10), OLD, ...S, INFO, MUTED);
  await h.go(at(10, 5), OLD, ...S, INFO, MUTED);
  assert.equal(h.titles().length, 4, 'control: the four that push were pushed');
  for (const [hh, mm] of [[11, 0], [11, 1], [14, 0], [23, 30]]) {
    await h.start(at(hh, mm), OLD, ...S, INFO, MUTED);
    await h.go(at(hh, mm + 15), OLD, ...S, INFO, MUTED);
  }
  await h.go(at(6, 0, 1), OLD, ...S, INFO, MUTED);
  await h.go(at(9, 0, 1), OLD, ...S, INFO, MUTED);
  assert.equal(h.titles().length, 4, `four restarts, by day and by night, and a digest hour: nothing more — ${h.titles().slice(4).join(' | ')}`);
  // One that was muted when the add-on stopped stays seeded, as before: the fix is for alerts whose push was pending.
  await h.start(at(10, 0, 1), OLD, ...S, INFO, { ...MUTED, annunciate: true });
  await h.go(at(10, 15, 1), OLD, ...S, INFO, { ...MUTED, annunciate: true });
  assert.equal(h.titles().length, 4, 'unchanged: a restart seeds an alert that was muted before it');
});

test('guard (a): the pure seed rule keeps its present answers; the new evidence is one more "only on a record" leg', () => {
  const w = { id: 'backup-soc-20', severity: 'warning' as const };
  assert.equal(bootSeedNotified({ alert: w, firstRun: true, alreadyNotified: false }), true, 'a standing warning with no evidence: seeded, as before');
  assert.equal(bootSeedNotified({ alert: w, firstRun: false, alreadyNotified: false }), false);
  const { bootUnannounced, pushPending } = monitorModule as Record<string, any>;
  assert.equal(typeof bootUnannounced, 'function', '★ the rule exists');
  assert.equal(bootSeedNotified({ alert: w, firstRun: true, alreadyNotified: false, unannounced: true }), false, '★ never announced: not seeded');
  assert.equal(bootSeedNotified({ alert: w, firstRun: true, alreadyNotified: true, unannounced: true }), true, 'a record still dedups it');
  const prior = new Map([['p', 1], ['s', 0], ['i', 2]]);
  assert.equal(bootUnannounced({ prior: null, id: 'p', priorOnsetMs: undefined }), false, 'nothing on file from the process before: the seed stands');
  assert.equal(bootUnannounced({ prior, id: 'p', priorOnsetMs: 1 }), true, 'its push was pending there');
  assert.equal(bootUnannounced({ prior, id: 's', priorOnsetMs: 1 }), false, 'decided there');
  assert.equal(bootUnannounced({ prior, id: 's', priorOnsetMs: undefined }), false, 'decided there, though its onset aged out of the onset file');
  assert.equal(bootUnannounced({ prior, id: 'x', priorOnsetMs: undefined }), true, 'never tracked there and no onset: it rose while the add-on was down');
  assert.equal(bootUnannounced({ prior, id: 'x', priorOnsetMs: 1 }), false, 'an onset on file but no entry: not proof, seeded as before');
  assert.equal(bootUnannounced({ prior, id: 'i', priorOnsetMs: 1, qualifiesNow: true }), true, '★ below the push tier there, at it now: it rose while the add-on was down');
  assert.equal(bootUnannounced({ prior, id: 'i', priorOnsetMs: 1, qualifiesNow: false }), false, 'below the push tier still: seeded, as before');
  assert.equal(bootUnannounced({ prior, id: 'i', priorOnsetMs: 1 }), false);
  const { pushPendingState } = monitorModule as Record<string, any>;
  const t = (o: object) => ({ notified: false, alert: { severity: 'warning' as const }, ...o });
  assert.equal(pushPending(t({}), 'warning'), true);
  for (const o of [{ notified: true }, { queued: true }, { queuedRehydrated: true }, { alert: { severity: 'info' } }, { alert: { severity: 'warning', annunciate: false } }]) {
    assert.equal(pushPending(t(o), 'warning'), false, JSON.stringify(o));
  }
  assert.equal(pushPendingState(t({}), 'warning'), 1);
  assert.equal(pushPendingState(t({ notified: true }), 'warning'), 0);
  assert.equal(pushPendingState(t({ alert: { severity: 'info' } }), 'warning'), 2);
  assert.equal(pushPendingState(t({ notified: true, alert: { severity: 'info' } }), 'warning'), 2, 'below the tier whatever was said of it at a higher one');
});

/* ══ (b) pushed before 23:00, ended in the quiet hours, back the same night ═════════════════════════════════════════ */

test('★★★ (b) back the same night: the digest lists it as standing, no "Resolved" is said of it, and its end closes the card once', { timeout: 60_000 }, async () => {
  const h = house('b-back');
  const X = alert('plain-COREXXX00XXX0031', 'Plain 31');
  await h.start(at(20));
  await h.go(at(22), X);
  assert.deepEqual(h.titles(), ['[High] Plain 31'], 'control: pushed by day');
  await h.go(at(0, 30, 1));
  assert.deepEqual(h.resolved(), [], 'the end waits for the quiet hours to pass');
  await h.go(at(2, 0, 1), X);
  await h.go(at(5, 1, 1), X);
  assert.deepEqual(h.resolved(), [], 'and is not said while the alert stands again');
  await h.go(at(6, 0, 1), X);
  assert.match(h.digest()?.title ?? 'no digest', /Morning digest \(1 alert\)/, '★ the second episode is on the phone');
  assert.ok(h.digest()!.body.includes('Held during overnight quiet hours:\n\n• [High] Plain 31'), h.digest()!.body);
  assert.ok(!/self-resolved|ended/.test(h.digest()!.body), 'and nothing says that it ended');
  await h.go(at(10, 0, 1));
  await h.go(at(10, 5, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Plain 31'], 'one end, which closes the one card');
  assert.deepEqual(h.ledger(X.id), ['22:00→00:30', '02:00→10:00'], '★ two episodes on the ledger, each with its own times');
});

test('★★★ (b) back and over again before 05:00: its own hour in the digest, and one "Resolved" at 05:00', { timeout: 60_000 }, async () => {
  const h = house('b-back-ends');
  const X = alert('plain-COREXXX00XXX0032', 'Plain 32');
  await h.start(at(20));
  await h.go(at(22), X);
  await h.go(at(0, 30, 1));
  await h.go(at(2, 0, 1), X);
  await h.go(at(3, 0, 1));
  await h.go(at(4, 59, 1));
  assert.deepEqual(h.resolved(), [], 'nothing in the quiet hours');
  await h.go(at(5, 1, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Plain 32']);
  await h.go(at(6, 0, 1));
  assert.ok(h.digest()?.body.includes('• [High] Plain 32 — fired 02:00, self-resolved 03:00 (1h00m)'), `★ ${h.digest()?.body ?? 'no digest'}`);
  assert.deepEqual(h.ledger(X.id), ['22:00→00:30', '02:00→03:00']);
  assert.equal(h.resolved().length, 1);
});

test('★★★ (b) back as a critical that ends: the digest gives it its own hour, not the seven since the first push', { timeout: 60_000 }, async () => {
  const h = house('b-back-critical');
  const X = alert('plain-COREXXX00XXX0033', 'Plain 33');
  await h.start(at(20));
  await h.go(at(22), X);
  await h.go(at(0, 30, 1));
  await h.go(at(2, 0, 1), { ...X, severity: 'critical' });
  await h.go(at(3, 0, 1));
  await h.go(at(5, 1, 1));
  await h.go(at(6, 0, 1));
  assert.ok(h.digest()?.body.includes('• [Critical] Plain 33 — fired 02:00, self-resolved 03:00 (1h00m)'), `★ ${h.digest()?.body ?? 'no digest'}`);
  assert.deepEqual(h.resolved(), ['Resolved: Plain 33']);
});

test('guard (b): a critical that comes back is announced as before: held for the digest, or pushed where criticals break the quiet hours', { timeout: 60_000 }, async () => {
  const X = alert('plain-COREXXX00XXX0034', 'Plain 34');
  const h = house('b-critical-held');
  await h.start(at(20));
  await h.go(at(22), X);
  await h.go(at(0, 30, 1));
  await h.go(at(2, 0, 1), { ...X, severity: 'critical' });
  await h.go(at(6, 0, 1), { ...X, severity: 'critical' });
  assert.deepEqual(h.titles(), ['[High] Plain 34', 'Morning digest (1 alert)']);
  assert.ok(h.digest()!.body.includes('• [Critical] Plain 34'));
  await h.go(at(9, 0, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Plain 34']);

  process.env.CRITICAL_BREAKS_QUIET_HOURS = 'true';
  const g = house('b-critical-breaks');
  await g.start(at(20));
  await g.go(at(22), X);
  await g.go(at(0, 30, 1));
  await g.go(at(2, 0, 1), { ...X, severity: 'critical' });
  assert.deepEqual(g.titles(), ['[High] Plain 34', '[Critical] Plain 34'], 'pushed in the night');
  await g.go(at(3, 0, 1));
  await g.go(at(5, 1, 1));
  await g.go(at(6, 0, 1));
  assert.deepEqual(g.titles(), ['[High] Plain 34', '[Critical] Plain 34', 'Resolved: Plain 34'], 'one end at 05:00 and no digest');
});

test('guard (b): ended in the quiet hours and not back: "Resolved" at 05:00, once; also when the add-on restarts in between', { timeout: 60_000 }, async () => {
  const X = alert('plain-COREXXX00XXX0035', 'Plain 35');
  const h = house('b-plain-end');
  await h.start(at(20));
  await h.go(at(22), X);
  await h.go(at(0, 30, 1));
  await h.go(at(4, 59, 1));
  assert.deepEqual(h.resolved(), []);
  await h.go(at(5, 1, 1));
  await h.go(at(6, 0, 1));
  assert.deepEqual(h.titles(), ['[High] Plain 35', 'Resolved: Plain 35'], 'and no digest for it');

  const g = house('b-plain-end-restart');
  await g.start(at(20));
  await g.go(at(22), X);
  await g.go(at(0, 30, 1));
  await g.start(at(1, 0, 1));
  await g.go(at(4, 59, 1));
  assert.deepEqual(g.resolved(), []);
  await g.go(at(5, 15, 1));
  await g.go(at(6, 0, 1));
  assert.deepEqual(g.titles(), ['[High] Plain 35', 'Resolved: Plain 35']);
});

test('★★ (b) the end is on the ledger when it happened, not when its notice went out', { timeout: 60_000 }, async () => {
  const h = house('b-ledger');
  const X = alert('plain-COREXXX00XXX0036', 'Plain 36');
  await h.start(at(20));
  await h.go(at(22, 50), X);
  await h.go(at(23, 5));
  assert.deepEqual(h.ledger(X.id), ['22:50→23:05'], '★ fifteen minutes, not the six hours to 05:00');
  assert.equal(h.record(X.id)?.owed, true, 'its "Resolved" is owed, on file');
});

test('guard (b): a rate collapse keeps its held entry: resolved at 05:00 from the live rate, never from a record', { timeout: 60_000 }, async () => {
  const h = house('b-rate');
  const RATE = alert('msg-rate-floor-PANEXXX00XXX0001', 'Device barely reporting');
  await h.start(at(20));
  await h.go(at(21), RATE);
  await h.go(at(21, 30), RATE);
  assert.deepEqual(h.titles(), ['[High] Device barely reporting'], 'control: pushed after its 20-minute dwell');
  await h.go(at(0, 30, 1));
  assert.notEqual(h.record(RATE.id)?.owed, true, 'no owed record: the boot sweep never resolves this family from one');
  await h.go(at(5, 1, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Device barely reporting']);
});
