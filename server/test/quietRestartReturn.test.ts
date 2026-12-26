/**
 * v1.220.3 — a restart in the quiet hours, an alert that ENDED while the add-on was down, and the same alert BACK that night,
 * through the REAL alert monitor.
 *
 * Before: the boot sweep did nothing at all in the quiet hours, so the delivery record of an alert that was gone at the start
 * stayed on file as a standing alert's until 05:00. The same alert rising again that night found that record and continued
 * the old card: not pushed, not held, no line in the 06:00 digest. Where critical alerts break the quiet hours, a critical
 * that came back was not pushed in the night. Without a restart the same night is announced (v1.220.2,
 * alertGapsRestartQuiet.test.ts (b)).
 *
 * Now: in the quiet hours the sweep takes its READING (the same call, the same evidence) and waits only with what it does
 * about it. A record it would resolve by day is noted as read as ended; nothing is sent and the file is not changed. If the
 * alert is back before the sweep has run, its record takes the owed form an end in the quiet hours leaves without a
 * restart, and the alert is judged as a new one: held for the digest, or pushed where it breaks the quiet hours.
 *
 * "guard" and "limit" tests pin what the change must not alter: an alert that stood through the restart, one that stays
 * away (the sweep's own "Resolved:" at 05:00, in the same words), one that was never read as gone (its feed had not
 * answered, or it was back inside the ten minutes before the sweep reads), and a restart by day.
 * Harness as in alertGapsRestartQuiet.test.ts.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Alert } from '../src/alerts.js';


const keepAlive = setInterval(() => {}, 1_000);
const ROOT = mkdtempSync(join(tmpdir(), 'ef-quiet-restart-return-'));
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

const at = (h: number, m = 0, day = 0) => Date.UTC(2026, 11, 21 + day, h + 7, m, 0);
const setClock = (ms: number) => { standsAt = ms; notePollOk(ms); };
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
    pushes: [] as Array<{ title: string; body: string; atMs: number }>,
    /** Every send that was tried, delivered or not: its title and the site time. */
    tries: [] as Array<{ title: string; atMs: number }>,
    /** true: the push channel is down, every send fails. */
    failing: false,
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
        send: (async (_cfg: unknown, m: { title: string; body: string }) => {
          h.tries.push({ title: m.title, atMs: Date.now() });
          if (h.failing) throw new Error('the channel is down');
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
    /** The pushes with the site time of each: "HH:MM title". */
    timed: () => h.pushes.map((p) => `${hhmm(p.atMs)} ${p.title.replace(/^Power · /, '')}`),
    resolved: () => h.titles().filter((t) => t.startsWith('Resolved:')),
    digest: () => h.pushes.find((p) => p.title.startsWith('Power · Morning digest')),
    record: (id: string) => (existsSync(files.notify) ? JSON.parse(readFileSync(files.notify, 'utf8')) as Record<string, { sent: boolean; owed?: boolean; sev?: string } | undefined> : {})[id],
    /** The ids held for the digest, as on file. */
    heldOnFile: () => (existsSync(files.digest) ? (JSON.parse(readFileSync(files.digest, 'utf8')).queue as Alert[]).map((a) => a.id) : []),
    /** What the running process has on file for the next start about one alert's push (notify-state-pending.json):
     *  0 decided, 1 still to make, 2 below the push tier; undefined when the alert is not on it. */
    pushOnFile: (id: string): number | undefined => {
      const p = files.notify.replace(/\.json$/, '-pending.json');
      return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')).tracked as Record<string, number>)[id] : undefined;
    },
    /** The cleared-alert ledger's rows of one id, oldest first: "HH:MM→HH:MM". */
    ledger: (id: string) => (existsSync(files.cleared) ? JSON.parse(readFileSync(files.cleared, 'utf8')) as Array<{ alert: { id: string }; raisedAt: number; clearedAt: number }> : [])
      .filter((r) => r.alert.id === id).map((r) => `${hhmm(r.raisedAt)}→${hhmm(r.clearedAt)}`).reverse(),
  };
  return h;
}

/** The pushes after the first, as the phone shows them: "HH:MM title | body". */
const later = (h: ReturnType<typeof house>) => h.pushes.slice(1).map((p) => `${hhmm(p.atMs)} ${p.title} | ${p.body}`);
const notifyFile = (h: ReturnType<typeof house>) => readFileSync(h.files.notify, 'utf8');
/** Pushed at 22:00, standing when the add-on stops after 23:20, gone when it starts at 00:10, and read by the sweep at 00:25. */
async function goneAcrossANightRestart(h: ReturnType<typeof house>, a: Alert) {
  await h.start(at(20));
  await h.go(at(22), a);
  await h.go(at(23, 20), a);
  await h.start(at(0, 10, 1));
  await h.go(at(0, 25, 1));
}

/* ══ the gap: gone at a start in the quiet hours, back the same night ═══════════════════════════════════════════════ */

test('★★★ back the same night after a restart: the digest lists it, no "Resolved" is said of it, and its end closes the card once', { timeout: 60_000 }, async () => {
  const h = house('back');
  const X = alert('plain-COREXXX00XXX0061', 'Plain 61');
  await goneAcrossANightRestart(h, X);
  assert.deepEqual(h.titles(), ['[High] Plain 61'], 'control: pushed by day, and nothing is said in the night');
  assert.equal(h.record(X.id)?.sent, true, 'control: its delivery record is on file after the restart');
  assert.notEqual(h.record(X.id)?.owed, true, 'control: and it is not an owed one: no end of it was read before the restart');
  await h.go(at(1, 0, 1));
  await h.go(at(2, 0, 1), X);
  assert.deepEqual(h.heldOnFile(), [X.id], '★ back at 02:00: held for the digest, as a new alert is in the quiet hours');
  assert.equal(h.record(X.id)?.owed, true, '★ and the record of the push before the restart is on file as an end that is owed, not as a standing alert\'s');
  assert.equal(h.logs.filter((l) => l.includes('read as ended;')).length, 1, 'the sweep\'s reading is in the log, once and not at every evaluation');
  assert.equal(h.logs.filter((l) => l.includes('is active again')).length, 1, 'and so is the return');
  await h.go(at(5, 1, 1), X);
  assert.deepEqual(h.resolved(), [], 'no "Resolved" is said while it stands again');
  await h.go(at(6, 0, 1), X);
  assert.match(h.digest()?.title ?? 'no digest', /Morning digest \(1 alert\)/, '★ the second episode is on the phone');
  assert.ok(h.digest()!.body.includes('Held during overnight quiet hours:\n\n• [High] Plain 61'), h.digest()!.body);
  assert.ok(!/self-resolved|ended/.test(h.digest()!.body), 'and nothing says that it ended');
  await h.go(at(10, 0, 1));
  await h.go(at(10, 5, 1));
  assert.deepEqual(h.timed(), ['22:00 [High] Plain 61', '06:00 Morning digest (1 alert)', '10:00 Resolved: Plain 61'], 'one end, which closes the one card');
  assert.equal(h.record(X.id), undefined, 'and nothing is left on file');
});

test('★★★ back and over again before 05:00: its own hour in the digest, and one "Resolved" at 05:00', { timeout: 60_000 }, async () => {
  const h = house('back-ends');
  const X = alert('plain-COREXXX00XXX0062', 'Plain 62');
  await goneAcrossANightRestart(h, X);
  await h.go(at(2, 0, 1), X);
  assert.deepEqual(h.heldOnFile(), [X.id], '★ back at 02:00: held for the digest');
  await h.go(at(3, 0, 1));
  await h.go(at(4, 59, 1));
  assert.deepEqual(later(h), [], 'nothing in the quiet hours');
  await h.go(at(5, 1, 1));
  assert.deepEqual(h.timed().slice(1), ['05:01 Resolved: Plain 62'], 'the card is closed once, when the quiet hours are over');
  await h.go(at(6, 0, 1));
  assert.ok(h.digest()?.body.includes('• [High] Plain 62 — fired 02:00, self-resolved 03:00 (1h00m)'), `★ ${h.digest()?.body ?? 'no digest'}`);
  assert.equal(h.pushes[1].body, 'Plain 62\n\n(condition cleared)', 'this end was read by the running add-on, at 03:00: not "while the add-on was restarting"');
  assert.deepEqual(h.ledger(X.id), ['02:00→03:00']);
  assert.equal(h.resolved().length, 1);
});

test('★★★ where criticals break the quiet hours, a critical that is back after the restart is pushed in the night', { timeout: 60_000 }, async () => {
  process.env.CRITICAL_BREAKS_QUIET_HOURS = 'true';
  const h = house('back-critical');
  const C = alert('plain-COREXXX00XXX0063', 'Plain 63', 'critical');
  await goneAcrossANightRestart(h, C);
  assert.deepEqual(h.timed(), ['22:00 [Critical] Plain 63'], 'control');
  await h.go(at(2, 0, 1), C);
  assert.deepEqual(h.timed(), ['22:00 [Critical] Plain 63', '02:00 [Critical] Plain 63'], '★ pushed at 02:00: it had ended, and this is a new one');
  assert.equal(h.record(C.id)?.sent, true, 'its own delivery is on record now');
  assert.notEqual(h.record(C.id)?.owed, true, 'and the earlier card is its card: nothing is owed apart from it');
  await h.go(at(3, 0, 1));
  await h.go(at(5, 1, 1));
  await h.go(at(6, 0, 1));
  assert.deepEqual(h.timed(), ['22:00 [Critical] Plain 63', '02:00 [Critical] Plain 63', '05:01 Resolved: Plain 63'], 'one end at 05:00 and no digest');
});

test('★★ a second restart that night before it is back: the new process reads again, and the return is announced', { timeout: 60_000 }, async () => {
  const h = house('back-second-restart');
  const X = alert('plain-COREXXX00XXX0064', 'Plain 64');
  await goneAcrossANightRestart(h, X);
  await h.start(at(1, 0, 1));
  await h.go(at(1, 15, 1));
  await h.go(at(2, 0, 1), X);
  await h.go(at(6, 0, 1), X);
  assert.ok(h.digest()?.body.includes('Held during overnight quiet hours:\n\n• [High] Plain 64'), `★ ${h.digest()?.body ?? 'no digest'}`);
  assert.equal(h.resolved().length, 0);
});

test('★★ a restart while it stands again and is held: one digest line, and one "Resolved" at its end', { timeout: 60_000 }, async () => {
  const h = house('back-then-restart');
  const X = alert('plain-COREXXX00XXX0065', 'Plain 65');
  await goneAcrossANightRestart(h, X);
  await h.go(at(2, 0, 1), X);
  await h.start(at(3, 0, 1), X);
  await h.go(at(3, 15, 1), X);
  await h.go(at(5, 15, 1), X);
  assert.deepEqual(h.timed(), ['22:00 [High] Plain 65'], 'nothing in the night, and no "Resolved" from the boot sweep while it stands');
  await h.go(at(6, 0, 1), X);
  assert.equal(h.digest()?.title, 'Power · Morning digest (1 alert)');
  assert.equal(h.digest()!.body.split('• [High] Plain 65').length - 1, 1, `on one line — ${h.digest()!.body}`);
  await h.go(at(10, 0, 1));
  await h.go(at(10, 5, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Plain 65']);
});

test('★★ back at the first evaluation after the quiet hours: pushed as a new alert, and no "Resolved" is said of the one before', { timeout: 60_000 }, async () => {
  const h = house('back-at-five');
  const X = alert('plain-COREXXX00XXX0066', 'Plain 66');
  await goneAcrossANightRestart(h, X);
  await h.go(at(4, 59, 1));
  await h.go(at(5, 0, 1), X);
  assert.deepEqual(h.timed(), ['22:00 [High] Plain 66', '05:00 [High] Plain 66'], '★ it was read as gone from 00:25 on: the one standing at 05:00 is new');
  await h.go(at(6, 0, 1), X);
  assert.equal(h.digest(), undefined, 'pushed, so the digest has nothing of it');
  await h.go(at(10, 0, 1));
  await h.go(at(10, 5, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Plain 66'], 'one end');
});

/* ══ guards: what was right before and must stay ════════════════════════════════════════════════════════════════════ */

test('★★★ v1.223.0 announced, taken over by the worse alert across a restart in the night, and back that night when the worse one ends: the digest lists it, as it does without the restart', { timeout: 60_000 }, async () => {
  const BAND = alert('backup-soc-20', 'Backup pool low — 20%'), WORSE = alert('shp2-below-reserve', 'Backup pool below reserve');
  for (const restart of [true, false]) {
    const h = house(`taken-over-${restart}`);
    await h.start(at(20));
    await h.go(at(22), BAND);
    assert.deepEqual(h.timed(), ['22:00 [High] Backup pool low — 20%'], 'premise: announced');
    if (restart) await h.start(at(0, 10, 1), WORSE); else await h.go(at(0, 10, 1), WORSE);
    await h.go(at(0, 25, 1), WORSE);
    if (restart) assert.deepEqual(h.logs.filter((l) => l.includes('read as ended')), ['notify: "Backup pool low — 20%" is on record as pushed and is not in the alert set after the restart — read as ended; "shp2-below-reserve" stands in its place']);
    await h.go(at(1, 30, 1), BAND);
    await h.go(at(1, 45, 1), BAND);
    assert.ok(h.heldOnFile().includes('backup-soc-20'), `★ held for the digest (restart: ${restart}): ${h.heldOnFile().join(', ')}`);
    await h.go(at(6, 0, 1), BAND);
    assert.match(h.digest()?.body ?? '', /^• \[High\] Backup pool low — 20%/m, `restart: ${restart}`);
    assert.equal(h.resolved().filter((x) => x.includes('low')).length, 0, 'and no "Resolved" of a pool that is still low');
  }
});

test('guard: gone at the start and not back: nothing in the night, the file untouched, and the sweep\'s own "Resolved" once the quiet hours are over', { timeout: 60_000 }, async () => {
  const h = house('not-back');
  const X = alert('plain-COREXXX00XXX0071', 'Plain 71');
  await h.start(at(20));
  await h.go(at(22), X);
  await h.go(at(23, 20), X);
  await h.start(at(0, 10, 1));
  const onFile = notifyFile(h);
  await h.go(at(0, 25, 1));
  await h.go(at(2, 0, 1));
  await h.go(at(4, 59, 1));
  assert.deepEqual(later(h), [], 'nothing is sent in the quiet hours');
  assert.equal(notifyFile(h), onFile, 'the reading changes nothing on file: the record is the delivered push\'s, as the start found it');
  await h.go(at(5, 1, 1));
  assert.deepEqual(later(h), ['05:01 Power · Resolved: Plain 71 | Plain 71\n\n(condition cleared while the add-on was restarting)'], 'the words of the boot sweep, as before');
  await h.go(at(6, 0, 1));
  assert.equal(h.digest(), undefined, 'and no digest for it');
  assert.equal(h.resolved().length, 1, 'once');
  // It rises again by day: a new alert like any other, pushed.
  await h.go(at(9, 0, 1), X);
  assert.deepEqual(h.timed().slice(2), ['09:00 [High] Plain 71']);
});

test('guard: an alert that stood through the restart continues its card: no push, no hold, no digest line', { timeout: 60_000 }, async () => {
  const h = house('stood-through');
  const X = alert('plain-COREXXX00XXX0072', 'Plain 72');
  await h.start(at(20));
  await h.go(at(22), X);
  await h.go(at(23, 20), X);
  await h.start(at(0, 10, 1), X);
  await h.go(at(0, 25, 1), X);
  await h.go(at(2, 0, 1), X);
  await h.go(at(6, 0, 1), X);
  assert.deepEqual(h.titles(), ['[High] Plain 72'], 'nothing more: it never left the alert set');
  assert.deepEqual(h.heldOnFile(), []);
  assert.equal(h.record(X.id)?.sent, true, 'and its record stays the delivered push\'s');
  assert.equal(h.logs.some((l) => l.includes('read as ended') || l.includes('is active again')), false);
  // Away for one reading in the night of the running add-on, and back: the v1.220.2 rule, unchanged by this one.
  await h.go(at(10, 0, 1));
  await h.go(at(10, 5, 1));
  assert.deepEqual(h.resolved(), ['Resolved: Plain 72']);
});

// A learned circuit anomaly belongs to the worker's baseline feed, and waits 8 minutes before a push and before an end.
const BASE = { ...alert('baseline-ch3_w-PANEXXX00XXX0001', 'Circuit 3 load unusual for the hour'), source: 'learned' as const };
const pushedByDay = async (h: ReturnType<typeof house>) => {
  await h.start(at(20));
  await h.go(at(21), BASE);
  await h.go(at(21, 10), BASE);
  assert.deepEqual(h.titles(), ['[Medium] Circuit 3 load unusual for the hour'], 'control: pushed by day, after its dwell');
  await h.go(at(23, 20), BASE);
};

test('guard: an alert whose feed has not answered since the start is not read as ended: back when the feed answers, it continues its card', { timeout: 60_000 }, async () => {
  // The worker does not answer after the restart: the alert is unknown, not gone.
  const c = house('feed-cold');
  await pushedByDay(c);
  c.cold = ['baselineAlerts'];
  await c.start(at(0, 10, 1));
  await c.go(at(0, 25, 1));
  await c.go(at(1, 30, 1));
  assert.equal(c.logs.some((l) => l.includes('read as ended')), false, '★ nothing is read of an alert whose feed has not answered');
  c.cold = [];
  await c.go(at(2, 0, 1), BASE);
  await c.go(at(2, 15, 1), BASE);
  await c.go(at(6, 0, 1), BASE);
  assert.deepEqual(c.heldOnFile(), [], '★ not held: nothing says that it ended');
  assert.ok(!(c.digest()?.body ?? '').includes('Circuit 3 load unusual'), `and no digest line — ${c.digest()?.body}`);
  assert.equal(c.titles().filter((t) => t.includes('Circuit 3 load unusual')).length, 1, 'one push, the one by day');
  assert.equal(c.record(BASE.id)?.sent, true, 'its record stays the delivered push\'s');
});

test('★★ the same alert with its feed answering: read as gone at 00:25, back at 02:00, in the digest after its dwell', { timeout: 60_000 }, async () => {
  const w = house('feed-warm');
  await pushedByDay(w);
  await w.start(at(0, 10, 1));
  await w.go(at(0, 25, 1));
  await w.go(at(2, 0, 1), BASE);
  await w.go(at(2, 15, 1), BASE);
  await w.go(at(6, 0, 1), BASE);
  assert.ok(w.digest()?.body.includes('• [Medium] Circuit 3 load unusual for the hour'), `★ ${w.digest()?.body ?? 'no digest'}`);
});

test('guard: an alert of a Core that is not read after the restart (the Cores offline) is not read as ended: back, it continues its card', { timeout: 60_000 }, async () => {
  // Its record names its source device, and no such device answers after the restart: the alert is absent because its Core
  // is dark, which is not an end. The sweep holds such a record by day too (fallingEdgeFrozenByEvidence).
  const h = house('core-dark');
  const X = { ...alert('plain-COREXXX00XXX0076', 'Plain 76'), sourceSn: 'COREXXX00XXX0076' };
  await h.start(at(20));
  await h.go(at(22), X);
  await h.go(at(23, 20), X);
  assert.equal((h.record(X.id) as { sourceSn?: string } | undefined)?.sourceSn, 'COREXXX00XXX0076', 'control: the record names the Core');
  await h.start(at(0, 10, 1));
  await h.go(at(0, 25, 1));
  await h.go(at(1, 30, 1));
  assert.equal(h.logs.some((l) => l.includes('read as ended')), false, '★ nothing is read of an alert whose Core does not answer');
  await h.go(at(2, 0, 1), X);
  await h.go(at(5, 15, 1), X);
  await h.go(at(6, 0, 1), X);
  assert.deepEqual(h.titles(), ['[High] Plain 76'], '★ no hold, no digest line, no "Resolved": nothing says that it ended');
  assert.equal(h.record(X.id)?.sent, true, 'its record stays the delivered push\'s');
  assert.notEqual(h.record(X.id)?.owed, true);
});

test('guard: back below the push tier: nothing is announced, and the card of the earlier push is still closed, once, at its end', { timeout: 60_000 }, async () => {
  const h = house('back-info');
  const X = alert('plain-COREXXX00XXX0073', 'Plain 73');
  await goneAcrossANightRestart(h, X);
  await h.go(at(2, 0, 1), { ...X, severity: 'info' });
  await h.go(at(5, 15, 1), { ...X, severity: 'info' });
  await h.go(at(6, 0, 1), { ...X, severity: 'info' });
  assert.deepEqual(h.titles(), ['[High] Plain 73'], 'an info alert is neither pushed nor held, and no "Resolved" is said while it stands');
  await h.go(at(10, 0, 1));
  await h.go(at(10, 5, 1));
  assert.deepEqual(h.timed(), ['22:00 [High] Plain 73', '10:00 Resolved: Plain 73'], 'the card does not stay up for good');
  assert.equal(h.record(X.id), undefined);
});

test('limit: back inside the ten minutes after the start, before the sweep has read: it continues its card, in the night as by day', { timeout: 60_000 }, async () => {
  const X = alert('plain-COREXXX00XXX0074', 'Plain 74');
  const n = house('warm-up-night');
  await n.start(at(20));
  await n.go(at(22), X);
  await n.go(at(23, 20), X);
  await n.start(at(0, 10, 1));
  await n.go(at(0, 15, 1), X);         // five minutes after the start: absence so soon after a start is not evidence yet
  await n.go(at(2, 0, 1), X);
  await n.go(at(6, 0, 1), X);
  assert.deepEqual(n.titles(), ['[High] Plain 74'], 'not told from an alert that stood through the restart');

  const d = house('warm-up-day');
  await d.start(at(9));
  await d.go(at(10), X);
  await d.start(at(10, 30));
  await d.go(at(10, 35), X);
  await d.go(at(10, 45), X);
  assert.deepEqual(d.titles(), ['[High] Plain 74'], 'the same by day');
});

test('guard: a restart by day: "Resolved" from the sweep ten minutes after the start, and a later return is pushed', { timeout: 60_000 }, async () => {
  const h = house('by-day');
  const X = alert('plain-COREXXX00XXX0075', 'Plain 75');
  await h.start(at(9));
  await h.go(at(10), X);
  await h.start(at(10, 30));
  await h.go(at(10, 41));
  assert.deepEqual(later(h), ['10:41 Power · Resolved: Plain 75 | Plain 75\n\n(condition cleared while the add-on was restarting)']);
  assert.equal(h.logs.some((l) => l.includes('read as ended')), false, 'by day the sweep acts on its reading at once: nothing is noted');
  await h.go(at(12), X);
  assert.deepEqual(h.timed(), ['10:00 [High] Plain 75', '10:41 Resolved: Plain 75', '12:00 [High] Plain 75']);
});
