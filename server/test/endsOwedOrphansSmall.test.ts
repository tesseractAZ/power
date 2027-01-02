/**
 * Five smaller gaps about ends, owed messages and restart orphans (group F2), through the REAL SnapshotStore and the REAL
 * alert monitor on a clock the test sets. The panel's REST bodies are the only input. Each case runs with the Cores listed
 * online and with the Cores dark (listed offline, sending nothing), unless it says otherwise.
 *
 *   F2.1  an end whose send keeps failing is tried at the waits of a failed push (20 s, doubling to 10 minutes), with one
 *         WARN line per try: an owed "Resolved", and the "Ended" notice of the boot sweep's hold deadline. It used to be
 *         tried at every evaluation (an owed "Resolved" with a WARN line each time).
 *   F2.2  an owed "Resolved" of an energy-source error whose slot read a fault again and then went unread is closed with
 *         "Ended" after 30 minutes of an answering panel that does not read the slot. It used to keep the card up until a
 *         clear reading or a restart.
 *   F2.3  a restart orphan that was HELD and resolves later does not say it cleared "while the add-on was restarting".
 *   F2.4  a delivery record with no source device on it (written before the field existed) is judged on its panel's
 *         reading at the boot sweep, like any other record. It used to resolve on no reading at all.
 *   F2.5  a "Source link issue" whose slot stays unlisted for the whole hold after a restart is closed with "Ended" at the
 *         hold deadline. It used to be dropped, with its card left on the phone.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));

const tmp = mkdtempSync(join(tmpdir(), 'ef-ends-owed-'));
Object.assign(process.env, {
  DB_PATH: join(tmp, 'ecoflow.db'), ALERT_EVAL_MS: '40', ALERT_FEED_BUDGET_MS: '300', ALERT_DEBOUNCE_MS: '0', SITE_TIMEZONE: 'America/Phoenix',
  NOTIFY_QUIET_HOURS: '23-05', NOTIFY_DIGEST_HOUR: '6', IDLE_POOL_STATE_PATH: join(tmp, 'idle.json'), VDIFF_KNEE_STATE_PATH: join(tmp, 'knee.json'),
  DEFECTIVE_PACK_LATCH_PATH: join(tmp, 'latch.json'), HOUSE_PANEL_PATH: join(tmp, 'house.json'), POOL_UNKNOWN_PATH: join(tmp, 'pool-unknown.json'),
  // The boot sweep's hold deadline, shortened so the test can reach it: 10 min warm-up + 40 min.
  ALERT_ORPHAN_HOLD_MAX_MS: String(40 * 60_000),
});
for (const k of ['NOTIFY_CHANNEL', 'SUPERVISOR_TOKEN', 'NOTIFY_RESOLVED', 'NOTIFY_MIN_SEVERITY', 'CRITICAL_BREAKS_QUIET_HOURS', 'GRID_PRESENCE_ENTITY']) delete process.env[k];

const realNow = Date.now.bind(Date);
/** The clock is SET, not measured: from the first start it STANDS at the instant of the last start or poll, and every
 *  evaluation that runs until the next one reads that instant. An installed add-on's evaluations are 20 s apart and
 *  each reads one instant; here three run 40 ms apart per poll. On a clock that flowed between them a wait tested
 *  exactly at its bound was decided by which of the three came late: a stall of the event loop of 150 ms at one step
 *  failed the unmutated code (the 30 minutes of F2.2), and a rule one evaluation late passed one run in three (F2.1,
 *  the notice a millisecond early). Null until the first start: the modules load on the real clock. */
let standsAt: number | null = null;
Date.now = () => standsAt ?? realNow();
after(() => { standsAt = null; Date.now = realNow; });

const { makeRecorderStub } = await import('./helpers/recorderStub.js');
const monitorMod = await import('../src/alertMonitor.js');
const { startAlertMonitor, pushRetryDelayMs, SRC_ERR_UNREAD_END_MS } = monitorMod;
const { SnapshotStore } = await import('../src/snapshot.js');
const { notePollOk } = await import('../src/telemetryBlind.js');

const PANEL = 'PANEXXX00XXX0001';
const CORES = [1, 2, 3].map((i) => `COREXXX00XXX000${i}`);
const MIN = 60_000;
/** A site-local (Phoenix, UTC-7) instant on 2026-12-21 + day. */
const at = (h: number, m = 0, day = 0, s = 0) => Date.UTC(2026, 11, 21 + day, h + 7, m, s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The site-local clock time of an instant, "HH:MM". */
const hhmm = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(11, 16);

type Slot = { code?: number; conn?: 0 | 1; hw?: 0 | 1 };
const POOL_FIGURES = {
  'backupIncreInfo.backupBatPer': 60, 'backupIncreInfo.backupFullCap': 92160, 'backupIncreInfo.backupDischargeRmainBatCap': 55296,
  backupReserveSoc: 15, 'pd303_mc.masterIncreInfo.gridSta': 1, 'wattInfo.gridWatt': 400,
};
/** One REST body of the panel: three slots, each connected with its hardware link and code 0 unless said otherwise. */
function body(slots: Record<number, Slot> = {}): Record<string, unknown> {
  const q: Record<string, unknown> = { ...POOL_FIGURES };
  for (let i = 1; i <= 3; i++) {
    const s = slots[i] ?? {};
    const b = `pd303_mc.backupIncreInfo.Energy${i}Info.`;
    const c = s.conn ?? 1;
    Object.assign(q, { [`${b}isConnect`]: c, [`${b}hwConnect`]: s.hw ?? c, [`${b}devInfo.modelInfo.sn`]: CORES[i - 1], [`${b}devInfo.fullCap`]: 30720, [`${b}batteryPercentage`]: 60, [`${b}errorCodeNum`]: s.code ?? 0 });
  }
  return q;
}
const OK = () => body();
const ERR = (code: number) => () => body({ 3: { code } });
/** The Core of slot 3 has left its slot: not connected, no code. */
const OUT = () => body({ 3: { code: 0, conn: 0 } });
/** Slot 1 connected with no hardware link. */
const NO_LINK = () => body({ 1: { hw: 0 } });
/** The reply shape that carries the pool figures and no source slots at all (a known shape of the vendor's REST answer). */
const POOL_ONLY = (): Record<string, unknown> => ({ ...POOL_FIGURES });

type OnFile = Record<string, { ts?: number; sent?: boolean; owed?: boolean; sourceSn?: string; title?: string } | undefined>;

/** One add-on on its own state files. `coresOnline` false: the three Cores are listed OFFLINE (dark) throughout. */
function house(name: string, coresOnline = true) {
  const dir = mkdtempSync(join(tmp, `${name}-`));
  const files = { notify: join(dir, 'n.json'), digest: join(dir, 'd.json'), cleared: join(dir, 'c.json'), onset: join(dir, 'o.json') };
  const pushes: Array<{ title: string; body: string; severity: string; dedupId: string; at: string }> = [];
  /** Every call of the push channel, answered or not, with the clock it was made at. */
  const tries: Array<{ title: string; atMs: number }> = [];
  const onFile = (): OnFile => (existsSync(files.notify) ? (JSON.parse(readFileSync(files.notify, 'utf8')) as OnFile) : {});
  const logs: string[] = [];
  const cards = new Set<string>();
  let store: InstanceType<typeof SnapshotStore>;
  let mon: ReturnType<typeof startAlertMonitor> | null = null;
  const list = (panelOnline: 0 | 1 = 1) => store.setDeviceList([
    { sn: PANEL, productName: 'Smart Home Panel 2', deviceName: 'Smart Home Panel 2', online: panelOnline },
    ...CORES.map((sn, i) => ({ sn, productName: 'DELTA Pro Ultra', deviceName: `Core ${i + 1}`, online: coresOnline ? 1 : 0 })),
  ]);
  const passes = async (n: number) => {
    const from = mon!.stats().evalPasses; const t0 = realNow();
    while (mon!.stats().evalPasses < from + n) { if (realNow() - t0 > 15_000) throw new Error(`timed out waiting for ${n} passes\n${logs.slice(-15).join('\n')}`); await sleep(5); }
  };
  /** The clock moves to `ms` and one poll lands: the device list and one panel body (null: the panel is listed offline and sends none). */
  const feed = (ms: number, q: Record<string, unknown> | null) => {
    standsAt = ms; notePollOk(Date.now());
    if (q == null) list(0); else { list(1); store.setDeviceQuota(PANEL, q, 'rest'); }
  };
  const h = {
    pushes, tries, logs, cards, files, feed,
    /** The push channel refuses every send while true. */
    failing: false,
    /** (Re)start the add-on at `ms`. `q` null: the panel is listed offline and has sent no body. `state`: what the notify-state
     *  file holds at the start (in place of what the add-on before left). */
    start: async (ms: number, q: Record<string, unknown> | null, state?: Record<string, unknown>) => {
      mon?.stop();
      if (state) writeFileSync(files.notify, JSON.stringify(state));
      Object.assign(process.env, { NOTIFY_STATE_PATH: files.notify, DIGEST_STATE_PATH: files.digest, CLEARED_LOG_PATH: files.cleared, ALERT_ONSET_PATH: files.onset });
      standsAt = ms; notePollOk(Date.now());
      store = new SnapshotStore({ poolOutPath: null, poolEventsDir: null });
      if (q == null) list(0); else { list(1); store.setDeviceQuota(PANEL, q, 'rest'); }
      store.markFirstPollSettled();
      mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m: string) => logs.push(m), (m: string) => logs.push(m), {
        analytics: { report: async (n: string) => (n === 'alarmForecast' ? null : []) } as never,
        stormPrep: async () => [], captureLrFeatures: (async () => null) as never,
        send: (async (_c: unknown, m: { title: string; body: string; severity: string; dedupId: string }) => {
          tries.push({ title: m.title, atMs: Date.now() });
          if (h.failing) throw new Error('HTTP 502');
          pushes.push({ ...m, at: hhmm(Date.now()) });
          if (m.severity === 'resolved') cards.delete(m.dedupId); else if (m.dedupId !== 'digest') cards.add(m.dedupId);
        }) as never,
      });
      await passes(3);
    },
    /** One poll at `ms`: the device list, one panel body (null: the panel listed offline, no body), three evaluations. */
    go: async (ms: number, q: Record<string, unknown> | null) => { feed(ms, q); await passes(3); },
    /** A poll a minute from h:m0 to h:m1. */
    hold: async (hh: number, m0: number, m1: number, q: () => Record<string, unknown>) => { for (let m = m0; m <= m1; m++) await h.go(at(hh, m), q()); },
    onScreen: (id = 'shp2-src-err-3') => ((store.get().alerts ?? []) as Array<{ id: string; fault?: string; detail: string }>).find((a) => a.id === id),
    /** The pushes whose title contains `word`, without the "Power · " prefix. */
    ours: (word = 'Energy source error') => pushes.filter((p) => p.title.includes(word)).map((p) => p.title.replace('Power · ', '')),
    /** The same, each with the site clock time it was sent at. */
    timed: (word = 'Energy source error') => pushes.filter((p) => p.title.includes(word)).map((p) => `${p.at} ${p.title.replace('Power · ', '')}`),
    record: (id = 'shp2-src-err-3') => onFile()[id],
    onFile,
    /** The sends of `title` made so far, answered or not: seconds after `t0`. */
    triedAt: (title: string, t0: number) => tries.filter((t) => t.title === `Power · ${title}`).map((t) => Math.round((t.atMs - t0) / 1000)),
    stop: () => { mon?.stop(); mon = null; },
  };
  return h;
}
type House = ReturnType<typeof house>;
const RAISED = '[Critical] Energy source error — Smart Home Panel 2';
const RESOLVED = 'Resolved: Energy source error — Smart Home Panel 2';
const ENDED = 'Ended: Energy source error no longer read — Smart Home Panel 2';
/** The boot sweep's titles carry no device (its records hold the bare title). */
const ENDED_BARE = 'Ended: Energy source error no longer read';
const DROPPED = 'orphan resolve DROPPED at the hold deadline';
const lit = (dark: boolean) => (dark ? ' — Cores dark' : '');

/** 14:00 start, slot 3 at code 533 from 14:01: on screen and pushed at 14:04 (three minutes of the same code). */
async function raised(h: House) {
  await h.start(at(14), OK());
  await h.hold(14, 1, 6, ERR(533));
  assert.deepEqual(h.ours(), [RAISED], 'premise: the critical is pushed once its code has stood three minutes');
}

/** The polls of a channel outage that lasts 30 minutes from `t0`: one every 20 s for six minutes, then one a minute. */
async function thirtyMinutes(h: House, t0: number, q: () => Record<string, unknown>) {
  for (let s = 20; s <= 360; s += 20) await h.go(t0 + s * 1000, q());
  for (let m = 7; m <= 30; m++) await h.go(t0 + m * MIN, q());
}
/** When a send that fails at every try is made on those polls, by the waits of a failed push: at 0 s, then after 20, 40, 80,
 *  160 and 320 s (0, 20, 60, 140, 300, 620 s), which the one-a-minute polls reach at 660 s, then 600 s later. */
const WAIT_SCHEDULE = [0, 20, 60, 140, 300, 660, 1260];
/** A try is made at the evaluation its wait names (it is due half an evaluation early). The clock of a send is read when the send is made, and an
 *  evaluation under way when the test moves the clock reads the later one: each try is at its poll or the next (60 s at most). */
function assertOnSchedule(got: number[], what: string) {
  assert.equal(got.length, WAIT_SCHEDULE.length, `★★★ ${what}: ${WAIT_SCHEDULE.length} tries in 30 minutes, at the waits of a failed push (${got.length} made, at ${got.join(', ')} s)`);
  got.forEach((s, i) => assert.ok(s >= WAIT_SCHEDULE[i] && s <= WAIT_SCHEDULE[i] + 60, `${what}: try ${i + 1} at ${s} s, expected at ${WAIT_SCHEDULE[i]} s (tries at ${got.join(', ')} s)`));
}

/* ═══════════════════ F2.1 — an end whose send keeps failing: waits, and one line per try ═══════════════════ */

test('control: the waits of a failed push are 20 s, doubling to 10 minutes', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 20].map((n) => pushRetryDelayMs(n) / 1000), [20, 40, 80, 160, 320, 600, 600, 600]);
});

for (const dark of [false, true]) {
  test(`★★★ F2.1 an owed "Resolved" whose send keeps failing: tried at the waits of a failed push, one WARN line per try; delivered at the first try after the channel is back, with its line in the log${lit(dark)}`, { timeout: 120_000 }, async () => {
    const h = house(`owed-waits-${dark ? 'dark' : 'lit'}`, !dark);
    try {
      await raised(h);
      h.failing = true;                                     // Home Assistant is down
      const t0 = at(14, 13);
      await h.go(t0, OK());                                 // connected, code 0: the end, and its send gets HTTP 502
      assert.equal(h.onScreen(), undefined, 'premise: off the screen on that reading');
      await thirtyMinutes(h, t0, OK);
      const failLines = () => h.logs.filter((l) => l.includes(`send failed for "${RESOLVED}"`));
      assertOnSchedule(h.triedAt(RESOLVED, t0), 'the owed "Resolved"');
      assert.equal(failLines().length, WAIT_SCHEDULE.length, `★★★ one WARN line per try, not one per evaluation (${failLines().length} lines)`);
      for (const l of failLines()) {
        assert.ok(l.endsWith('HTTP 502; it is kept and tried again: after 20 s, then at doubling waits up to 10 min (not in the quiet hours)'), `★ the line says when it is tried again: ${l}`);
      }
      assert.deepEqual(h.ours(), [RAISED], 'nothing delivered meanwhile');
      assert.deepEqual([h.record()?.sent, h.record()?.owed], [false, true], '★ the debt stays on file through the waits: a restart still closes the card');
      assert.ok(h.cards.has('shp2-src-err-3'), 'premise: the card is open');

      h.failing = false;                                    // the channel is back at 14:43
      await h.go(t0 + 30 * MIN + 30_000, OK());
      assert.deepEqual(h.ours(), [RAISED], 'inside the wait after the last failure (10 minutes from 14:34): not tried yet');
      await h.go(t0 + 31 * MIN, OK());
      assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `14:44 ${RESOLVED}`], '★★★ delivered at the first try after its wait');
      assert.equal(h.logs.filter((l) => l.includes(`notify: sent "${RESOLVED}"`)).length, 1, '★ and the delivery is in the log, once');
      assert.equal(h.cards.size, 0, 'the card is closed');
      assert.equal(h.record(), undefined, 'and the debt is off the file');
      assert.equal(failLines().length, WAIT_SCHEDULE.length, 'no line after the delivery');

      // A later end of the same alarm starts its waits again: the eight failures above are not carried over.
      await h.hold(14, 45, 49, ERR(533));
      assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `14:44 ${RESOLVED}`, `14:48 ${RAISED}`], 'premise: a new alarm, pushed');
      h.failing = true;
      const t1 = at(14, 50);
      await h.go(t1, OK());
      await h.go(t1 + 20_000, OK());
      const again = h.triedAt(RESOLVED, t1).filter((s) => s >= 0);
      assert.ok(again.length === 2 && again[1] <= 80, `★ its second try comes 20 s after the first, not 10 minutes (tries at ${again.join(', ')} s)`);
      h.failing = false;
      await h.go(t1 + 60_000, OK());
      assert.equal(h.timed().at(-1), `14:51 ${RESOLVED}`, 'and it is delivered once the channel is back');
      assert.equal(h.cards.size, 0);
    } finally { h.stop(); }
  });
}

test('F2.1 control: an end whose send does not fail goes out at once, and a debt that waited for the quiet hours goes out at 05:00 with no wait', { timeout: 60_000 }, async () => {
  const h = house('owed-no-wait');
  try {
    await raised(h);
    await h.go(at(14, 13), OK());
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `14:13 ${RESOLVED}`], 'sent on the reading that ended it');
    assert.equal(h.triedAt(RESOLVED, at(14, 13)).length, 1, 'by one send');
    // Raised again at 22:30, read as cleared at 23:20: owed until 05:00.
    await h.go(at(22, 26), OK());
    await h.hold(22, 27, 32, ERR(533));
    await h.go(at(23, 20), OK());
    for (const [hh, m] of [[2, 0], [4, 59]] as const) await h.go(at(hh, m, 1), OK());
    assert.equal(h.timed().length, 3, 'premise: nothing is said in the quiet hours');
    await h.go(at(5, 0, 1), OK());
    assert.equal(h.timed().at(-1), `05:00 ${RESOLVED}`, 'said at 05:00');
  } finally { h.stop(); }
});

/** The alarm of `raised` (pushed 14:04); the add-on restarts at 14:07 with the Core out of its slot, and the boot sweep
 *  holds the record to its deadline: 14:57 (14:07 + 10 min warm-up + the 40-minute hold of this file). */
async function heldToDeadline(h: House) {
  await raised(h);
  await h.start(at(14, 7), OUT());
  for (const m of [8, 12, 16, 17, 18, 30, 45, 56]) await h.go(at(14, m), OUT());
  assert.deepEqual(h.ours(), [RAISED], 'premise: held to the deadline, nothing said');
  assert.ok(h.logs.some((l) => l.startsWith('notify: orphan resolve HELD — "Energy source error"')), 'premise: held');
}

for (const dark of [false, true]) {
  test(`★★★ F2.1 the hold-deadline "Ended" notice whose send keeps failing: tried at the waits of a failed push, one WARN line per try; delivered at the first try after the channel is back${lit(dark)}`, { timeout: 120_000 }, async () => {
    const h = house(`deadline-waits-${dark ? 'dark' : 'lit'}`, !dark);
    try {
      await heldToDeadline(h);
      h.failing = true;
      const t0 = at(14, 57, 0, 20);                         // the first poll after the deadline
      await h.go(t0, OUT());
      await thirtyMinutes(h, t0, OUT);
      const lines = () => h.logs.filter((l) => l.includes('the end notice of orphaned'));
      assertOnSchedule(h.triedAt(ENDED_BARE, t0), 'the hold-deadline notice');
      assert.equal(lines().length, WAIT_SCHEDULE.length, `★★★ one WARN line per try (${lines().length} lines)\n${lines().join('\n')}`);
      assert.equal(lines()[0], 'notify: WARNING — the end notice of orphaned "Energy source error" failed — HTTP 502; it is tried again while its record is held: after 20 s, then at doubling waits up to 10 min (not in the quiet hours)');
      lines().slice(1).forEach((l, i) => assert.equal(l,
        `notify: WARNING — the end notice of orphaned "Energy source error" failed again (${i + 2} sends so far) — HTTP 502; it is not tried again for ${pushRetryDelayMs(i + 2) / 1000} s`));
      assert.ok(h.record(), '★ the record is on file through the waits');
      assert.equal(h.logs.some((l) => l.includes(DROPPED)), false, 'and nothing is dropped');
      assert.ok(h.cards.has('shp2-src-err-3'), 'premise: the card is open');

      h.failing = false;
      await h.go(t0 + 30 * MIN + 30_000, OUT());
      assert.deepEqual(h.ours(), [RAISED], 'inside the wait after the last failure: not tried yet');
      await h.go(t0 + 31 * MIN, OUT());
      assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `15:28 ${ENDED_BARE}`], '★★★ delivered at the first try after its wait');
      assert.equal(h.logs.filter((l) => l === 'notify: retired orphaned "Energy source error" at the hold deadline — Ended: Energy source error no longer read (its slot has not been read since the restart)').length, 1, '★ and the delivery is in the log, once');
      // v1.230.0 — a silent Core is an advisory while the panel reads it in its slot, and a warning once its slot reads as not connected.
      assert.deepEqual([...h.cards], dark ? [`offline-${CORES[2]}`] : []);
      assert.equal(h.record(), undefined);
      await h.go(t0 + 45 * MIN, OUT());
      assert.equal(h.timed().length, 2, 'once');
      assert.equal(lines().length, WAIT_SCHEDULE.length, 'no line after the delivery');
    } finally { h.stop(); }
  });
}

test('★★ F2.1 the hold-deadline notice is tried at the evaluation its wait names, also when each evaluation comes a millisecond early on the 20 s grid', { timeout: 120_000 }, async () => {
  const h = house('deadline-early');
  try {
    await heldToDeadline(h);
    h.failing = true;
    const t0 = at(14, 57, 0, 20);
    // Each evaluation a millisecond earlier on the grid than the one before: a wait of a whole number of intervals, tested
    // at-or-after, was then still running at the evaluation it names, and every try came one evaluation late.
    // The three evaluations of a step read the instant the step sets (the clock of this file stands). On a clock that
    // flowed between them, 40 ms apart, a try that the first refused for a millisecond was made by the next one inside
    // the same step, and the two rules differed only where the delays that had added up outran a step's three
    // evaluations (at the last step, in the runs measured): a run in which those stayed small did not tell them apart.
    for (let k = 0; k <= 16; k++) await h.go(t0 + k * 20_000 - k, OUT());
    assert.deepEqual(h.triedAt(ENDED_BARE, t0).map((s) => Math.round(s / 20)), [0, 1, 3, 7, 15], '★ after 20 s, 40 s, 80 s and 160 s, as its WARN line says (it was 0, 2, 5, 10)');
    assert.ok(h.logs.includes('notify: WARNING — the end notice of orphaned "Energy source error" failed — HTTP 502; it is tried again while its record is held: after 20 s, then at doubling waits up to 10 min (not in the quiet hours)'));
  } finally { h.stop(); }
});

test('F2.1 control: a hold-deadline notice whose send does not fail goes out at the deadline, with no failure line', { timeout: 60_000 }, async () => {
  const h = house('deadline-no-wait');
  try {
    await heldToDeadline(h);
    await h.go(at(14, 58), OUT());
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `14:58 ${ENDED_BARE}`]);
    assert.equal(h.triedAt(ENDED_BARE, at(14, 58)).length, 1, 'by one send');
    assert.deepEqual(h.logs.filter((l) => l.includes('the end notice of orphaned')), []);
  } finally { h.stop(); }
});

test('★★ v1.223.0 the hold-deadline notice is tried at the last evaluation before the quiet hours, though its wait runs past 23:00: its card does not stand all night with the channel back', { timeout: 60_000 }, async () => {
  const h = house('deadline-quiet-edge');
  try {
    await raised(h);
    await h.start(at(22, 8), OUT());                       // the deadline: 22:58
    for (const m of [9, 13, 17, 18, 19, 30, 45, 57]) await h.go(at(22, m), OUT());
    assert.deepEqual(h.ours(), [RAISED], 'premise: held to the deadline, nothing said');
    h.failing = true;
    for (const s of [20, 40, 80]) await h.go(at(22, 58, 0, s), OUT());
    const tried = () => h.triedAt(ENDED_BARE, at(22, 58));
    assert.deepEqual(tried(), [20, 40, 80], 'premise: three tries; the next one is due at 23:00:40, where no end is sent');
    h.failing = false;
    await h.go(at(22, 59, 0, 40), OUT());
    assert.deepEqual(tried(), [20, 40, 80], 'control: inside the wait, and not yet the last evaluation');
    await h.go(at(23) - 30, OUT());                        // the next evaluation is 40 ms on, in the quiet hours
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `22:59 ${ENDED_BARE}`], '★ sent');
    assert.equal(h.cards.size, 0, 'and its card is closed');
  } finally { h.stop(); }
});

test('★★★ F2.1 the "Ended" notice of a standing alarm whose slot went unread, while its send keeps failing: tried at the waits of a failed push, one WARN line per try', { timeout: 120_000 }, async () => {
  const h = house('unread-notice-waits');
  try {
    await raised(h);
    await h.hold(14, 8, 37, OUT);                           // the Core leaves its slot at 14:08: unread from then on
    assert.deepEqual(h.ours(), [RAISED], 'premise: nothing is said inside the 30 minutes');
    h.failing = true;                                       // Home Assistant is down
    const t0 = at(14, 38, 0, 20);                           // past 30 minutes unread: the notice is due, and gets HTTP 502
    await h.go(t0, OUT());
    await thirtyMinutes(h, t0, OUT);
    assertOnSchedule(h.triedAt(ENDED, t0), 'the notice of the unread end');
    const failLines = h.logs.filter((l) => l.includes(`send failed for "${ENDED}"`));
    assert.equal(failLines.length, WAIT_SCHEDULE.length, `★★★ one WARN line per try, not one per evaluation (${failLines.length} lines)`);
    assert.deepEqual(h.ours(), [RAISED], 'nothing delivered meanwhile');
    assert.equal(h.record()?.sent, true, '★ the record of the push stays on file through the waits');
    h.failing = false;                                      // the channel is back
    await h.go(t0 + 31 * MIN, OUT());
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `15:09 ${ENDED}`], '★ delivered at the first try after its wait, once');
    assert.equal(h.cards.size, 0, 'the card is closed');
    assert.equal(h.record(), undefined);
  } finally { h.stop(); }
});

/* ═══════════ F2.2 — an owed "Resolved" whose slot read a fault again and then went unread ═══════════ */

const OWED_ENDED_BODY = (since: string) => 'SHP2 slot 3 reports error code 533 (battery/BMS protection band). The battery unit in that slot reports it itself. EcoFlow\'s public code list does not have this code; the EcoFlow app or EcoFlow support can say what it means.\n\n'
  + `This alarm was read as cleared, and its "Resolved" was still to be sent when slot 3 reported an error code again. Since ${since} the panel has answered without an error code for slot 3, or has not listed the slot as connected. `
  + 'This alarm is closed on that, not on a reading that shows the fault cleared: whether it has cleared is not known here.';

/** 20:55 start, slot 3 at code 533 from 20:57 (pushed 21:00), read connected with code 0 at 23:20: the alarm ended on that
 *  reading inside the quiet hours, so its "Resolved" is owed until 05:00. */
async function owedSince2320(h: House) {
  await h.start(at(20, 55), OK());
  await h.hold(20, 57, 59, ERR(533));
  await h.hold(21, 0, 3, ERR(533));
  for (const m of [10, 19]) await h.go(at(23, m), ERR(533)());
  await h.go(at(23, 20), OK());
  assert.deepEqual(h.timed(), [`21:00 ${RAISED}`], 'premise: pushed before the quiet hours, and nothing is said of its end inside them');
  assert.deepEqual([h.record()?.sent, h.record()?.owed], [false, true], 'premise: its "Resolved" is on file as owed');
}

for (const dark of [false, true]) {
  test(`★★★ F2.2 owed since 23:20, the slot reads its fault again at 23:50 (inside its debounce) and the Core leaves the slot at 23:52: at 05:00 the card is closed with "Ended", never "Resolved"${lit(dark)}`, { timeout: 60_000 }, async () => {
    const h = house(`owed-fault-unread-night-${dark ? 'dark' : 'lit'}`, !dark);
    try {
      await owedSince2320(h);
      await h.go(at(23, 50), ERR(533)());
      await h.go(at(23, 51), ERR(533)());
      assert.equal(h.onScreen(), undefined, 'premise: two minutes of error, inside the debounce: not raised again');
      for (const [hh, m, d] of [[23, 52, 0], [0, 30, 1], [2, 0, 1], [4, 59, 1]] as const) await h.go(at(hh, m, d), OUT());
      assert.deepEqual(h.timed(), [`21:00 ${RAISED}`], 'nothing is said in the quiet hours, though the slot has been unread for five hours');
      assert.ok(h.cards.has('shp2-src-err-3'), 'premise: the card is open');
      await h.go(at(5, 0, 1), OUT());
      assert.deepEqual(h.timed(), [`21:00 ${RAISED}`, `05:00 ${ENDED}`], '★★★ 05:00: the card is closed, and not with "Resolved"');
      const end = h.pushes.at(-1)!;
      assert.equal(end.severity, 'resolved', 'it closes the card');
      assert.equal(end.dedupId, 'shp2-src-err-3');
      assert.equal(end.body, OWED_ENDED_BODY('11:52 PM'), '★ it says what was read and what was not');
      assert.ok(!/condition cleared/.test(end.body), '★ never "(condition cleared)"');
      assert.equal(h.cards.size, 0, '★ no card is left open');
      assert.equal(h.record(), undefined, 'and the debt is off the file');
      // Nothing follows it: not when the slot stays unread, and not when it reads clear later.
      for (const [hh, m] of [[5, 1], [5, 31]] as const) await h.go(at(hh, m, 1), OUT());
      await h.go(at(5, 40, 1), OK());
      assert.deepEqual(h.timed(), [`21:00 ${RAISED}`, `05:00 ${ENDED}`], 'once: no "Resolved" after it');
    } finally { h.stop(); }
  });
}

/** Pushed 14:04; read as cleared at 14:13 with the channel down (owed); the slot reads its fault again at 14:14 and 14:15
 *  (inside its debounce); the Core leaves the slot at 14:16, and the channel is back from 14:17. */
async function owedThenFaultThenOut(h: House) {
  await raised(h);
  h.failing = true;
  await h.go(at(14, 13), OK());
  assert.deepEqual([h.record()?.sent, h.record()?.owed], [false, true], 'premise: the "Resolved" is on file as owed');
  await h.go(at(14, 14), ERR(533)());
  await h.go(at(14, 15), ERR(533)());
  assert.equal(h.onScreen(), undefined, 'premise: inside the debounce, not raised again');
  await h.go(at(14, 16), OUT());
  h.failing = false;
  await h.go(at(14, 17), OUT());
  assert.deepEqual(h.ours(), [RAISED], 'premise: the last reading of the slot was a fault: no "Resolved" though the channel is back');
}

test('★★★ F2.2 by day: the debt is closed with "Ended" 30 minutes after the slot went unread, not before; the 30 minutes are of one absence and of an answering panel', { timeout: 90_000 }, async () => {
  assert.equal(SRC_ERR_UNREAD_END_MS, 30 * MIN, 'premise: the bound of the standing alarm');
  const h = house('owed-fault-unread-day');
  try {
    await owedThenFaultThenOut(h);
    for (const m of [30, 45]) await h.go(at(14, m), OUT());
    assert.deepEqual(h.ours(), [RAISED], '14:45: 29 minutes unread, nothing yet');
    assert.ok(h.cards.has('shp2-src-err-3'));
    await h.go(at(14, 46), OUT());
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `14:46 ${ENDED}`], '★★★ 14:46: 30 minutes unread, the card is closed with "Ended"');
    assert.equal(h.pushes.at(-1)!.body, OWED_ENDED_BODY('2:16 PM'));
    assert.equal(h.cards.size, 0);
    assert.equal(h.record(), undefined);
    await h.go(at(15, 30), OUT());
    assert.equal(h.timed().length, 2, 'once');
  } finally { h.stop(); }

  // The Core is back in its slot with the fault for one reading at 14:30, then out again: the 30 minutes run from 14:31.
  const g = house('owed-fault-unread-again');
  try {
    await owedThenFaultThenOut(g);
    await g.go(at(14, 30), ERR(533)());
    for (const m of [31, 46, 60]) await g.go(at(14, m), OUT());
    assert.deepEqual(g.ours(), [RAISED], '★ 15:00: 44 minutes after the first absence began, 29 after this one');
    await g.go(at(14, 61), OUT());
    assert.deepEqual(g.timed(), [`14:04 ${RAISED}`, `15:01 ${ENDED}`]);
    assert.match(g.pushes.at(-1)!.body, /Since 2:31 PM the panel has answered/, '★ the notice dates the absence that ended it');
  } finally { g.stop(); }

  // The panel itself is offline from 14:20 to 14:50: its silence is no reading, and does not count.
  const d = house('owed-fault-unread-dark-panel');
  try {
    await owedThenFaultThenOut(d);
    for (const m of [20, 30, 40, 50]) await d.go(at(14, m), null);
    assert.deepEqual(d.ours(), [RAISED], 'a dark panel: nothing is said on no evidence');
    for (const m of [51, 60, 80]) await d.go(at(14, m), OUT());
    assert.deepEqual(d.ours(), [RAISED], '★ 15:20: unread since 14:16, but the panel has answered only since 14:51');
    await d.go(at(14, 81), OUT());
    assert.deepEqual(d.timed(), [`14:04 ${RAISED}`, `15:21 ${ENDED}`]);
    assert.match(d.pushes.at(-1)!.body, /Since 2:51 PM the panel has answered/);
  } finally { d.stop(); }
});

test('F2.2 control: a clear reading still ends the debt with "Resolved", and a debt whose slot never read a fault again is not held by an unread slot', { timeout: 60_000 }, async () => {
  const h = house('owed-fault-then-clear');
  try {
    await owedThenFaultThenOut(h);
    await h.go(at(14, 30), OK());                           // back in its slot, connected, code 0
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `14:30 ${RESOLVED}`], 'a reading decides it: "Resolved"');
    assert.equal(h.pushes.at(-1)!.body, 'SHP2 slot 3 reports error code 533 (battery/BMS protection band). The battery unit in that slot reports it itself. EcoFlow\'s public code list does not have this code; the EcoFlow app or EcoFlow support can say what it means.\n\n(condition cleared)');
    for (const m of [31, 62]) await h.go(at(14, m), OUT());
    assert.equal(h.timed().length, 2, 'and no "Ended" follows it');
  } finally { h.stop(); }
  const g = house('owed-no-fault-unread');
  try {
    await raised(g);
    g.failing = true;
    await g.go(at(14, 13), OK());                           // the end; its send fails
    await g.go(at(14, 14), OUT());                          // the Core out of its slot, no fault read since the end
    g.failing = false;
    await g.go(at(14, 15), OUT());
    assert.deepEqual(g.timed(), [`14:04 ${RAISED}`, `14:15 ${RESOLVED}`], 'the end that was read is said, as before');
    for (const m of [16, 46, 50]) await g.go(at(14, m), OUT());
    assert.equal(g.timed().length, 2, 'and no "Ended" follows it');
  } finally { g.stop(); }
  // The same with the channel down for over 30 minutes of the unread slot: still "Resolved". No fault was read after the
  // end, so nothing says "reported an error code again".
  const k = house('owed-no-fault-unread-long');
  try {
    await raised(k);
    k.failing = true;
    await k.go(at(14, 13), OK());                           // the end; its send fails
    for (const m of [14, 30, 46]) await k.go(at(14, m), OUT()); // out of its slot from 14:14; three more sends fail
    assert.deepEqual(k.ours(), [RAISED]);
    k.failing = false;
    for (const m of [47, 48, 49]) await k.go(at(14, m), OUT()); // tried again by 14:49 (the wait after a fourth failure is 160 s)
    assert.deepEqual(k.ours(), [RAISED, RESOLVED], '★ the end that was read is said: "Resolved", not "Ended"');
  } finally { k.stop(); }
});

/* ═══════════════ F2.3 — a restart orphan that was held and resolves later ═══════════════ */

for (const dark of [false, true]) {
  test(`★★★ F2.3 the panel is offline from the restart at 14:07 to 14:45, then reads the slot clear: the "Resolved" does not say the condition cleared "while the add-on was restarting"${lit(dark)}`, { timeout: 60_000 }, async () => {
    const h = house(`orphan-late-${dark ? 'dark' : 'lit'}`, !dark);
    try {
      await raised(h);
      await h.start(at(14, 7), null);                       // the add-on restarts; the panel is listed offline
      for (const m of [8, 12, 17, 18, 30, 44]) await h.go(at(14, m), null);
      assert.deepEqual(h.ours(), [RAISED], 'premise: nothing is said of a panel that is not read');
      assert.ok(h.logs.includes(`notify: orphan resolve HELD — "Energy source error" (${PANEL} offline/stale; not a recovery)`), `premise: held\n${h.logs.filter((l) => l.includes('orphan')).join('\n')}`);
      await h.go(at(14, 45), OK());                         // the panel answers: slot 3 connected, code 0
      assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, '14:45 Resolved: Energy source error'], 'resolved on that reading');
      const end = h.pushes.at(-1)!;
      assert.ok(!end.body.includes('while the add-on was restarting'), `★★★ 38 minutes after the start, nothing says when it cleared: ${end.body}`);
      assert.equal(end.body, 'Energy source error\n\n(condition cleared at some time since the add-on restarted at 2:07 PM, or while it was down; it could not be judged until now)');
      assert.equal(end.dedupId, 'shp2-src-err-3');
      assert.equal(h.cards.has('shp2-src-err-3'), false, 'its card is closed');
      assert.equal(h.record(), undefined);
    } finally { h.stop(); }
  });
}

test('F2.3 control: an orphan the first sweep can judge is worded as before', { timeout: 60_000 }, async () => {
  const h = house('orphan-at-once');
  try {
    await raised(h);
    await h.start(at(14, 7), OK());                         // the add-on restarts; the slot reads connected, code 0
    for (const m of [8, 12, 17, 18]) await h.go(at(14, m), OK());
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, '14:17 Resolved: Energy source error']);
    assert.equal(h.pushes.at(-1)!.body, 'Energy source error\n\n(condition cleared while the add-on was restarting)');
    assert.equal(h.logs.some((l) => l.includes('orphan resolve HELD')), false, 'premise: never held');
  } finally { h.stop(); }
});

test('F2.3 control: an OWED record that was held first keeps its words: its end was read by the add-on before the restart', { timeout: 60_000 }, async () => {
  const h = house('orphan-owed-held');
  try {
    // On file at the restart: a "Resolved" still to be sent (the end was read, its send was held or failed).
    await h.start(at(14, 7), null, { 'shp2-src-err-3': { ts: at(14, 5), sent: false, owed: true, sev: 'critical', title: 'Energy source error', sourceSn: PANEL } });
    for (const m of [8, 12, 17, 18, 30, 44]) await h.go(at(14, m), null);
    assert.deepEqual(h.ours(), [], 'premise: nothing is said of a panel that is not read');
    assert.ok(h.logs.some((l) => l.startsWith('notify: orphan resolve HELD — "Energy source error"')), `premise: held\n${h.logs.filter((l) => l.includes('orphan')).join('\n')}`);
    await h.go(at(14, 45), OK());
    assert.deepEqual(h.timed(), ['14:45 Resolved: Energy source error']);
    assert.equal(h.pushes.at(-1)!.body, 'Energy source error\n\n(condition cleared)', '★ not "at some time since the add-on restarted": the end was read before it');
  } finally { h.stop(); }
});

/* ═══════════════ F2.4 — a delivery record with no source device on it ═══════════════ */

/** A record as a version before v1.140.0 wrote it: no `sourceSn`. */
const legacy = (title: string, sev: 'critical' | 'warning', ts: number) => ({ ts, sent: true, sev, title });
/** Every "Resolved" or "Ended" sent so far, without the "Power · " prefix. */
const said = (h: House) => h.pushes.filter((p) => /Resolved|Ended/.test(p.title)).map((p) => p.title.replace('Power · ', ''));

for (const dark of [false, true]) {
  test(`★★★ F2.4 records with no source device, and every body since the restart is the shape without the source slots: no "Resolved" for the energy-source error or the link issue; a body that reads the slots decides${lit(dark)}`, { timeout: 60_000 }, async () => {
    const h = house(`legacy-pool-only-${dark ? 'dark' : 'lit'}`, !dark);
    try {
      await h.start(at(14, 7), POOL_ONLY(), {
        'shp2-src-err-3': legacy('Energy source error', 'critical', at(14, 4)),
        'shp2-src-hw-1': legacy('Source link issue', 'warning', at(14, 4)),
      });
      for (const m of [8, 12, 17, 18, 19]) await h.go(at(14, m), POOL_ONLY());
      assert.ok(h.logs.some((l) => l.includes('boot reconcile')), `premise: the sweep ran\n${h.logs.slice(-8).join('\n')}`);
      assert.deepEqual(said(h), [], `★★★ nothing was read of slot 3 or slot 1, and nothing says "Resolved"\n${h.logs.filter((l) => l.includes('orphan')).join('\n')}`);
      assert.deepEqual(h.logs.filter((l) => l.includes('orphan resolve HELD')).sort(), [
        `notify: orphan resolve HELD — "Energy source error" (${PANEL} answers without a reading of its slot that shows the fault ended; not a recovery)`,
        `notify: orphan resolve HELD — "Source link issue" (${PANEL} answers without listing its slot; not a recovery)`,
      ], '★ both are held, and the log says why');
      assert.deepEqual(Object.keys(h.onFile()).filter((id) => id.startsWith('shp2-src-')).sort(), ['shp2-src-err-3', 'shp2-src-hw-1'], 'both records stay on file');
      await h.go(at(14, 20), OK());                         // a full body: every slot connected, linked, code 0
      assert.deepEqual(said(h).sort(), ['Resolved: Energy source error', 'Resolved: Source link issue'], 'read: both resolved, once');
      assert.deepEqual(Object.keys(h.onFile()).filter((id) => id.startsWith('shp2-src-')), []);
    } finally { h.stop(); }
  });
}

test('★★★ F2.4 records with no source device, and the panel is offline from the restart on: no "Resolved" for the energy-source error or for "Backup at reserve"', { timeout: 60_000 }, async () => {
  const h = house('legacy-dark-panel');
  try {
    await h.start(at(14, 7), null, {
      'shp2-src-err-3': legacy('Energy source error', 'critical', at(14, 4)),
      'shp2-below-reserve': legacy('Backup at reserve', 'critical', at(14, 4)),
    });
    for (const m of [8, 12, 17, 18, 19]) await h.go(at(14, m), null);
    assert.ok(h.logs.some((l) => l.includes('boot reconcile')), 'premise: the sweep ran');
    assert.deepEqual(said(h), [], '★★★ a panel that is not read ends nothing');
    assert.deepEqual(h.logs.filter((l) => l.includes('orphan resolve HELD')).sort(), [
      `notify: orphan resolve HELD — "Backup at reserve" (${PANEL} offline/stale; not a recovery)`,
      `notify: orphan resolve HELD — "Energy source error" (${PANEL} offline/stale; not a recovery)`,
    ]);
  } finally { h.stop(); }
});

test('F2.4 control: a record with no source device whose slot READS clear at the sweep is resolved as before', { timeout: 60_000 }, async () => {
  const h = house('legacy-read-clear');
  try {
    await h.start(at(14, 7), OK(), { 'shp2-src-err-3': legacy('Energy source error', 'critical', at(14, 4)) });
    for (const m of [8, 12, 17, 18]) await h.go(at(14, m), OK());
    assert.deepEqual(h.timed(), ['14:17 Resolved: Energy source error'], 'connected, code 0: resolved at the first sweep');
    assert.equal(h.pushes.at(-1)!.body, 'Energy source error\n\n(condition cleared while the add-on was restarting)');
    assert.equal(h.logs.some((l) => l.includes('orphan resolve HELD')), false, 'never held');
  } finally { h.stop(); }
});

test('★★ F2.4 the rule, pure: a record that names no device is read off the house panel for the ids the house panel produces, and for no other', () => {
  const { legacyRecordSourceSn } = monitorMod as unknown as { legacyRecordSourceSn: (id: string, rec: { sourceSn?: string }, houseSn: string | undefined) => string | undefined };
  for (const id of ['shp2-src-err-3', 'shp2-src-hw-1', 'shp2-below-reserve', 'shp2-near-reserve', 'backup-soc-20']) {
    assert.equal(legacyRecordSourceSn(id, {}, PANEL), PANEL, `${id}: read off the house panel`);
    assert.equal(legacyRecordSourceSn(id, { sourceSn: 'PANEXXX00XXX0002' }, PANEL), undefined, `${id}: a record that names its device keeps it`);
    assert.equal(legacyRecordSourceSn(id, {}, undefined), undefined, `${id}: no house panel known, nothing to name`);
  }
  // A secondary panel's id ends with its serial (the id itself names the device), and other families are not the panel's.
  for (const id of ['shp2-src-err-3-PANEXXX00XXX0002', 'shp2-below-reserve-PANEXXX00XXX0002', `dpu-err-${CORES[0]}`, 'telemetry-blind', 'host-temp-crit', 'forecast-soc-dip', 'storm-prep-x']) {
    assert.equal(legacyRecordSourceSn(id, {}, PANEL), undefined, id);
  }
});

/* ═══════════════ F2.5 — "Source link issue" whose slot stays unlisted through the whole hold ═══════════════ */

const LINK = 'Source link issue';
const LINK_RAISED = '[High] Source link issue — Smart Home Panel 2';
/** Slot 1 connected with no hardware link from 14:01 (pushed); the add-on restarts at 14:07 and every body from then on is
 *  the shape without the source slots. The boot sweep holds the record: its deadline is 14:57. */
async function linkIssueHeld(h: House) {
  await h.start(at(14), OK());
  await h.hold(14, 1, 3, NO_LINK);
  assert.deepEqual(h.ours(LINK), [LINK_RAISED], 'premise: pushed');
  assert.equal(h.record('shp2-src-hw-1')?.sourceSn, PANEL, 'premise: its record names the panel');
  await h.start(at(14, 7), POOL_ONLY());
  for (const m of [8, 12, 17, 18, 30, 45, 56]) await h.go(at(14, m), POOL_ONLY());
  assert.deepEqual(h.ours(LINK), [LINK_RAISED], 'premise: held, nothing said');
  assert.ok(h.logs.includes(`notify: orphan resolve HELD — "Source link issue" (${PANEL} answers without listing its slot; not a recovery)`), 'premise: held, and the log says why');
}

for (const dark of [false, true]) {
  test(`★★★ F2.5 a "Source link issue" whose slot no body lists through the whole hold after a restart: at the deadline its card is closed with "Ended", in words that say the link was not read${lit(dark)}`, { timeout: 60_000 }, async () => {
    const h = house(`link-deadline-${dark ? 'dark' : 'lit'}`, !dark);
    try {
      await linkIssueHeld(h);
      assert.ok(h.cards.has('shp2-src-hw-1'), 'premise: the card is open');
      await h.go(at(14, 58), POOL_ONLY());                  // past 14:57 = 14:07 + 10 min warm-up + the 40-minute hold of this file
      assert.deepEqual(h.timed(LINK), [`14:01 ${LINK_RAISED}`, '14:58 Ended: Source link issue'], `★★★ the card is not left standing for good\n${h.logs.filter((l) => l.includes('orphan')).join('\n')}`);
      const end = h.pushes.at(-1)!;
      assert.equal(end.severity, 'resolved', 'it closes the card');
      assert.equal(end.dedupId, 'shp2-src-hw-1');
      assert.equal(end.body, 'Since the add-on restarted at 2:07 PM this alert has not been raised again, and the panel now answers without listing slot 1 (neither as connected nor as disconnected), so the link of that slot is not read. '
        + 'This alert ended on that, not on a reading that shows the link restored: whether it is restored is not known here.');
      assert.equal(h.cards.has('shp2-src-hw-1'), false, '★ the card is closed');
      assert.equal(h.record('shp2-src-hw-1'), undefined, 'and the record leaves the file');
      assert.equal(h.logs.some((l) => l.includes(DROPPED)), false, 'not dropped');
      assert.ok(h.logs.includes('notify: retired orphaned "Source link issue" at the hold deadline — Ended: Source link issue (its panel answers without listing its slot)'), h.logs.filter((l) => l.includes('retired')).join('\n'));
      // Listed again with no link afterwards: a new alert, pushed.
      await h.go(at(15, 5), NO_LINK());
      await h.go(at(15, 6), NO_LINK());
      assert.deepEqual(h.timed(LINK).slice(2), [`15:05 ${LINK_RAISED}`], '★ never a lost alert');
    } finally { h.stop(); }
  });
}

test('F2.5 control: the panel is OFFLINE at the deadline: dropped as before, with the warning that its card stands; a slot listed with its link back before the deadline is "Resolved"', { timeout: 60_000 }, async () => {
  const h = house('link-deadline-dark-panel');
  try {
    await linkIssueHeld(h);
    await h.go(at(14, 58), null);                           // the panel is listed offline at the deadline
    assert.deepEqual(h.ours(LINK), [LINK_RAISED], 'nothing is said of a panel that is not read');
    assert.deepEqual(h.logs.filter((l) => l.includes(DROPPED)),
      ['notify: WARNING — orphan resolve DROPPED at the hold deadline — "Source link issue" was never observable; no "Resolved:" sent, its card stands']);
    assert.equal(h.record('shp2-src-hw-1'), undefined);
  } finally { h.stop(); }
  const g = house('link-read-back');
  try {
    await linkIssueHeld(g);
    await g.go(at(14, 56, 0, 30), OK());                    // listed, connected, the link good
    assert.deepEqual(g.ours(LINK), [LINK_RAISED, 'Resolved: Source link issue'], 'read: resolved');
    await g.go(at(14, 58), POOL_ONLY());
    assert.equal(g.ours(LINK).length, 2, 'and no "Ended" follows it');
  } finally { g.stop(); }
});
