/**
 * The error debounce clocks of the snapshot store (SnapshotStore.trackShp2SrcErrOnsets, trackMpptErrOnsets), through the
 * REAL store and, where the list and the pushes matter, the REAL alert monitor (helpers/monitorStoreRig) on a clock the
 * test sets. The panel's REST bodies are the only input.
 *
 * F3.1 — shp2-src-err-<slot> (critical). A body that says nothing of a slot's error code (the reply shape without the
 *        pd303_mc subtree, a body with no code for the slot, or the slot not listed as connected) is not a reading of
 *        code 0:
 *   (a) it does not clear the slot's clock: the standing critical is back on the list with the first reading that
 *       lists the slot in error again, not three minutes after it; and an error whose every other body omits the slot
 *       is alarmed at all;
 *   (b) it does not run the clock either: a fault read once, then unread, then read again has not stood meanwhile;
 *   (c) the kept clock is honoured for SRC_ERR_ONSET_UNREAD_KEEP_MS of unread bodies; past that the next error starts
 *       its three minutes again; a clock that had raised no alarm when its slot went unread is honoured for
 *       SRC_ERR_ONSET_UNRAISED_KEEP_MS of them only, so two short errors minutes apart do not add up to an alarm;
 *   (d) controls: a slot read as connected with code 0 still ends the run, and a short error still wakes nobody.
 *
 * F3.2 — dpu-pvh-err / dpu-pvl-err (warning). Left as it is, on purpose: a change of MPPT code restarts that string's
 *        clock. The test here only holds the three clocks side by side, so the difference stays a decision.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, unlinkSync } from 'node:fs';
import { startRig, closeRig, at, holdClock, PANEL, CORE, CORE2, CORE3, listed, coreQuota, monitorMod, SnapshotStore, MIN, type Rig } from './helpers/monitorStoreRig.js';

const snapshotMod = await import('../src/snapshot.js');
/** The bound under test. Read through the module so that this file still loads (and its tests fail one by one) on a tree without it. */
const KEEP_MS = (snapshotMod as unknown as { SRC_ERR_ONSET_UNREAD_KEEP_MS?: number }).SRC_ERR_ONSET_UNREAD_KEEP_MS;
const UNRAISED_KEEP_MS = (snapshotMod as unknown as { SRC_ERR_ONSET_UNRAISED_KEEP_MS?: number }).SRC_ERR_ONSET_UNRAISED_KEEP_MS;
const alertsMod = await import('../src/alerts.js');

const T = { timeout: 60_000 };
const CORES = [CORE, CORE2, CORE3];
const KEY = `${PANEL}:3`;
let rig: Rig | null = null;
const stop = () => { rig?.stop(); rig = null; };
after(() => { stop(); closeRig(); });
/** A first start: no state on file. */
const wipe = () => {
  for (const k of ['NOTIFY_STATE_PATH', 'DIGEST_STATE_PATH', 'CLEARED_LOG_PATH', 'IDLE_POOL_STATE_PATH', 'ALERT_ONSET_PATH']) {
    const f = process.env[k]!; if (existsSync(f)) unlinkSync(f);
  }
  const pending = process.env.NOTIFY_STATE_PATH!.replace(/(\.json)?$/, '-pending.json');
  if (existsSync(pending)) unlinkSync(pending);
};

type Slot = { code?: number; conn?: 0 | 1; noCodeKey?: boolean };
/** One REST body of the panel: three slots, each connected with code 0 unless said otherwise. `bare`: the reply shape
 *  that carries the pool figures and leaves the whole pd303_mc subtree out, so no slot is listed at all. */
function body(slots: Record<number, Slot> = {}, bare = false): Record<string, unknown> {
  const q: Record<string, unknown> = {
    'backupIncreInfo.backupBatPer': 60, 'backupIncreInfo.backupFullCap': 92160, 'backupIncreInfo.backupDischargeRmainBatCap': 55296,
    backupReserveSoc: 15, 'wattInfo.gridWatt': 400,
  };
  if (bare) return q;
  q['pd303_mc.masterIncreInfo.gridSta'] = 1;
  for (let i = 1; i <= 3; i++) {
    const s = slots[i] ?? {};
    const b = `pd303_mc.backupIncreInfo.Energy${i}Info.`;
    const c = s.conn ?? 1;
    Object.assign(q, { [`${b}isConnect`]: c, [`${b}hwConnect`]: c, [`${b}devInfo.modelInfo.sn`]: CORES[i - 1], [`${b}devInfo.fullCap`]: 30720, [`${b}batteryPercentage`]: 60 });
    if (!s.noCodeKey) q[`${b}errorCodeNum`] = s.code ?? 0;
  }
  return q;
}
const OK = () => body();
const ERR = (code: number) => () => body({ 3: { code } });
/** The three bodies that say nothing of slot 3's code. */
const UNREAD = {
  'the reply leaves out the pd303_mc subtree (no slot listed)': () => body({}, true),
  'the body carries no error code for the slot': () => body({ 3: { noCodeKey: true } }),
  'the slot is not listed as connected (isConnect 0, code 0)': () => body({ 3: { code: 0, conn: 0 } }),
} as const;
const BARE = UNREAD['the reply leaves out the pd303_mc subtree (no slot listed)'];
const OUT = UNREAD['the slot is not listed as connected (isConnect 0, code 0)'];

const RAISED = '[Critical] Energy source error — Smart Home Panel 2';
const RESOLVED = 'Resolved: Energy source error — Smart Home Panel 2';
const ENDED = 'Ended: Energy source error no longer read — Smart Home Panel 2';

/** One add-on. `coresOnline` false: the three Cores are listed OFFLINE (dark) throughout; they send no body either way. */
function house(coresOnline = true) {
  stop(); wipe();
  const feed = (ms: number, q: Record<string, unknown>) => {
    holdClock(ms);
    rig!.store.setDeviceList(listed(CORES.map((sn) => [sn, coresOnline ? 1 : 0] as [string, number])));
    rig!.store.setDeviceQuota(PANEL, q, 'rest');
  };
  const h = {
    start: async (ms: number, q: Record<string, unknown>) => {
      stop(); holdClock(ms);
      rig = startRig({ analytics: async (n: string) => (n === 'alarmForecast' ? null : []) });
      feed(ms, q); rig.store.markFirstPollSettled();
      await rig.passes(3);
    },
    /** One poll at `ms`: the device list, one panel body, three evaluations. */
    go: async (ms: number, q: Record<string, unknown>) => { feed(ms, q); await rig!.passes(3); },
    /** A poll a minute from 14:m0 to 14:m1, each followed by `each` (if given). */
    hold: async (m0: number, m1: number, q: () => Record<string, unknown>, each?: (m: number) => void) => {
      for (let m = m0; m <= m1; m++) { await h.go(at(14, m), q()); each?.(m); }
    },
    /** The alert as the dashboard list and the API have it (store.get().alerts). */
    onScreen: () => ((rig!.store.get().alerts ?? []) as Array<{ id: string; fault?: string; detail: string }>).find((a) => a.id === 'shp2-src-err-3'),
    ours: () => rig!.pushes.filter((p) => p.title.includes('Energy source error')).map((p) => p.title.replace('Power · ', '')),
    clock: () => (rig!.store.shp2SrcErrOnsets() as Map<string, { count: number; sinceMs: number }>).get(KEY),
  };
  return h;
}
const hm = (m: number) => `14:${String(m).padStart(2, '0')}`;
const hms = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(11, 19);
/** The slot's clock in the monitor rig, whose clock is the wall clock plus an offset: a stamp lands a few ms after the minute. */
function clockIs(h: ReturnType<typeof house>, want: { count: number; sinceMs: number } | undefined, msg = 'the slot\'s clock') {
  const c = h.clock();
  if (want == null) return assert.equal(c, undefined, msg);
  assert.ok(c, `${msg}: no clock`);
  assert.equal(c.count, want.count, msg);
  assert.ok(Math.abs(c.sinceMs - want.sinceMs) < 5_000, `${msg}: counts from ${hms(c.sinceMs)}, expected ${hms(want.sinceMs)}`);
}

/** 14:00 start, slot 3 at code 533 from 14:01: on the list and pushed at 14:04 (three minutes in error). */
async function raised(h: ReturnType<typeof house>) {
  await h.start(at(14), OK());
  await h.hold(1, 6, ERR(533));
  assert.deepEqual(h.ours(), [RAISED], 'control: the critical is pushed once its slot has been in error three minutes');
  assert.equal(h.onScreen()?.fault, 'err533');
  clockIs(h, { count: 533, sinceMs: at(14, 1) });
}

/* ═════════════ F3.1 (a) a body that omits the slot does not clear its clock ═════════════ */

for (const [name, lost] of Object.entries(UNREAD)) {
  for (const dark of name.startsWith('the reply') ? [false, true] : [false]) {
    test(`★★★ F3.1 (a) one reading that omits the slot (${name}): the standing critical is back on the list with the next reading in error${dark ? ' — Cores dark' : ''}`, T, async () => {
      const h = house(!dark);
      await raised(h);
      await h.go(at(14, 7), lost());
      assert.deepEqual(h.ours(), [RAISED], 'control (v1.220.2): the monitor holds the alarm, nothing says "Resolved"');
      await h.go(at(14, 8), ERR(533)());
      assert.ok(h.onScreen(), '★★★ 14:08: on the list at the first reading that lists the slot in error again (it was absent until 14:11)');
      clockIs(h, { count: 533, sinceMs: at(14, 2) }, '★ the clock is kept, less the one minute in which the slot was not read');
      await h.hold(9, 14, ERR(533), (m) => assert.ok(h.onScreen(), `★ ${hm(m)}: and it stays there`));
      clockIs(h, { count: 533, sinceMs: at(14, 2) }, 'the unread minute is taken off once, not at every later reading');
      assert.deepEqual(h.ours(), [RAISED], 'one alarm, pushed once');
      // It still ends on a reading: the slot connected, code 0.
      await h.go(at(14, 15), OK());
      assert.deepEqual(h.ours(), [RAISED, RESOLVED]);
      clockIs(h, undefined);
    });
  }
}

test('★★★ F3.1 (a) the Core is out of its slot for five minutes and comes back in fault: on the list at its first reading back, under a new code too', T, async () => {
  const h = house();
  await raised(h);
  await h.hold(7, 11, OUT);
  assert.deepEqual(h.ours(), [RAISED]);
  await h.go(at(14, 12), ERR(533)());
  assert.ok(h.onScreen(), '★★★ 14:12: the alarm the monitor never ended is on the list again (it was absent until 14:15)');
  clockIs(h, { count: 533, sinceMs: at(14, 6) }, 'six minutes in error before the Core left (14:01 to 14:07), kept');
  // A change of code keeps the clock (v1.220.2), the kept clock included.
  await h.go(at(14, 13), ERR(307)());
  assert.equal(h.onScreen()?.fault, 'err307');
  clockIs(h, { count: 307, sinceMs: at(14, 6) });
  // And the Core back in its slot under ANOTHER code than it left with.
  await h.hold(14, 16, OUT);
  await h.go(at(14, 17), ERR(533)());
  assert.equal(h.onScreen()?.fault, 'err533', '★ back under another code: the same slot, still in error');
  assert.deepEqual(h.ours(), [RAISED], 'one alarm, pushed once');
});

for (const dark of [false, true]) {
  test(`★★★ F3.1 (a) an error whose every other body omits the slot is alarmed: each such body used to start the three minutes again${dark ? ' — Cores dark' : ''}`, T, async () => {
    const h = house(!dark);
    await h.start(at(14), OK());
    for (let m = 1; m <= 6; m++) {
      await h.go(at(14, m), m % 2 === 1 ? ERR(533)() : BARE());
      assert.equal(h.onScreen(), undefined, `${hm(m)}: three minutes of error not read yet`);
    }
    await h.go(at(14, 7), ERR(533)());
    assert.ok(h.onScreen(), '★★★ 14:07: read in error at 14:01, 14:03, 14:05 and 14:07 and never read as clear: alarmed');
    assert.deepEqual(h.ours(), [RAISED], '★★★ and pushed (it was never raised at all)');
    clockIs(h, { count: 533, sinceMs: at(14, 4) }, 'three minutes counted: 14:01–02, 14:03–04, 14:05–06');
    await h.go(at(14, 8), BARE());
    await h.go(at(14, 9), ERR(533)());
    assert.ok(h.onScreen());
    assert.deepEqual(h.ours(), [RAISED], 'one alarm, pushed once');
  });
}

/* ═════════════ F3.1 (b) nor does it run the clock ═════════════ */

test('★★★ F3.1 (b) a fault read once, then unread for 19 minutes, then read again has not stood meanwhile: no alarm at its return', T, async () => {
  const h = house();
  await h.start(at(14), OK());
  await h.go(at(14, 1), ERR(533)());
  for (const m of [2, 3, 10, 20]) await h.go(at(14, m), BARE());
  assert.equal(h.onScreen(), undefined);
  await h.go(at(14, 21), ERR(533)());
  assert.equal(h.onScreen(), undefined, '★★★ 14:21: twenty minutes after it was first read, and read in error for one of them: not alarmed');
  await h.go(at(14, 22), ERR(533)());
  assert.equal(h.onScreen(), undefined, '14:22: two minutes in error');
  assert.deepEqual(h.ours(), [], 'nothing pushed on the return');
  await h.hold(23, 24, ERR(533));
  assert.ok(h.onScreen(), 'and a fault that goes on is alarmed: delayed, never lost');
  assert.deepEqual(h.ours(), [RAISED]);
});

test('★★ F3.1 (b) the store alone: the time from the first body that omits the slot to the next reading in error is not counted, once', () => {
  let t = at(14);
  const store = new SnapshotStore({ poolOutPath: null, poolEventsDir: null });
  store.setClock(() => t);
  store.setDeviceList(listed([]));
  const put = (ms: number, q: Record<string, unknown>) => { t = ms; store.setDeviceQuota(PANEL, q, 'rest'); return store.shp2SrcErrOnsets().get(KEY); };
  assert.deepEqual(put(at(14, 1), ERR(533)()), { count: 533, sinceMs: at(14, 1) });
  assert.deepEqual(put(at(14, 5), ERR(533)()), { count: 533, sinceMs: at(14, 1) }); // it has stood its three minutes: the 30-minute keep
  for (const [name, lost] of Object.entries(UNREAD)) {
    const before = store.shp2SrcErrOnsets().get(KEY)!.sinceMs;
    const m0 = Math.round((t - at(14)) / MIN) + 1;
    assert.deepEqual(put(at(14, m0), lost()), { count: 533, sinceMs: before, unreadSinceMs: at(14, m0) }, `★ ${name}: the record is kept as it stood, with the time it went unread (v1.225.0)`);
    assert.deepEqual(put(at(14, m0 + 3), lost()), { count: 533, sinceMs: before, unreadSinceMs: at(14, m0) }, 'and through every later such body');
    assert.deepEqual(put(at(14, m0 + 4), ERR(533)()), { count: 533, sinceMs: before + 4 * MIN }, `★ ${name}: the four unread minutes are not counted`);
    assert.deepEqual(put(at(14, m0 + 5), ERR(533)()), { count: 533, sinceMs: before + 4 * MIN }, 'and are taken off once');
  }
  // The other slots have no record, and a body that omits them makes none.
  assert.deepEqual([...store.shp2SrcErrOnsets().keys()], [KEY]);
});

/* ═════════════ F3.1 (c) the kept clock has a bound ═════════════ */

test('★★★ F3.1 (c) unread for more than 30 minutes, then in error again: a new run, alarmed after its own three minutes', T, async () => {
  const h = house();
  await raised(h);
  for (const m of [7, 8, 9, 15, 25, 36]) await h.go(at(14, m), OUT());
  await h.go(at(14, 37), OUT());
  assert.deepEqual(h.ours(), [RAISED, ENDED], 'control (v1.220.2): 30 minutes unread, the monitor ends the alarm in words that do not say "Resolved"');
  await h.hold(40, 42, ERR(533), (m) => assert.equal(h.onScreen(), undefined, `★★★ ${hm(m)}: the alarm that ended is not carried on by a clock of 14:01; this run serves its own three minutes`));
  clockIs(h, { count: 533, sinceMs: at(14, 40) });
  await h.go(at(14, 43), ERR(533)());
  assert.ok(h.onScreen());
  assert.deepEqual(h.ours(), [RAISED, ENDED, RAISED], 'a new alarm, pushed: never a lost alert');
});

test('★★★ F3.1 (c) unread for 29 minutes, the monitor still holding the alarm, then in error again: the same alarm, on the list at once', T, async () => {
  const h = house();
  await raised(h);
  for (const m of [7, 8, 9, 15, 25, 35]) await h.go(at(14, m), OUT());
  assert.deepEqual(h.ours(), [RAISED], 'control: 28 minutes unread, the monitor has not ended the alarm');
  await h.go(at(14, 36), ERR(533)());
  assert.ok(h.onScreen(), '★★★ 14:36: the store kept the clock for as long as the monitor kept the alarm');
  clockIs(h, { count: 533, sinceMs: at(14, 30) }, 'six minutes in error before the Core left, kept');
  await h.hold(37, 40, ERR(533), (m) => assert.ok(h.onScreen(), hm(m)));
  assert.deepEqual(h.ours(), [RAISED], '★ nothing ended and nothing is pushed again');
});

test('★★ F3.1 (c) the store alone: the bound is of the unread bodies, counted from the first of them; it is no shorter than the monitor\'s hold of an unread slot', () => {
  assert.equal(typeof KEEP_MS, 'number', 'snapshot.ts exports SRC_ERR_ONSET_UNREAD_KEEP_MS');
  assert.ok(KEEP_MS! >= monitorMod.SRC_ERR_UNREAD_END_MS, '★ while the monitor still holds the alarm of an unread slot, the store still holds its clock');
  const run = (unreadMs: number) => {
    let t = at(14);
    const store = new SnapshotStore({ poolOutPath: null, poolEventsDir: null });
    store.setClock(() => t);
    store.setDeviceList(listed([]));
    const put = (ms: number, q: Record<string, unknown>) => { t = ms; store.setDeviceQuota(PANEL, q, 'rest'); };
    put(at(14, 1), ERR(533)()); put(at(14, 5), ERR(533)());
    put(at(14, 6), OUT()); put(at(14, 20), BARE());            // unread from 14:06, by two different bodies
    put(at(14, 6) + unreadMs, ERR(533)());
    return store.shp2SrcErrOnsets().get(KEY);
  };
  assert.deepEqual(run(KEEP_MS!), { count: 533, sinceMs: at(14, 1) + KEEP_MS! }, '★ at the bound: kept, the unread time not counted');
  assert.deepEqual(run(KEEP_MS! + 1_000), { count: 533, sinceMs: at(14, 6) + KEEP_MS! + 1_000 }, '★ past it: the clock starts again at this reading');
  assert.deepEqual(run(6 * 3_600_000), { count: 533, sinceMs: at(20, 6) }, 'hours later: a new run');
});

for (const dark of [false, true]) {
  test(`★★★ F3.1 (c) two readings in error, the slot unread for eight minutes, two readings of a reconnect code, then clear: neither run stood three minutes, nobody is woken${dark ? ' — Cores dark' : ''}`, T, async () => {
    for (const lost of [OUT, BARE]) {
      const h = house(!dark);
      await h.start(at(14), OK());
      await h.hold(1, 2, ERR(533));
      await h.hold(3, 10, lost);
      await h.hold(11, 12, ERR(461), (m) => assert.equal(h.onScreen(), undefined, `★★★ ${hm(m)}: in error at 14:01–02 and since 14:11: the two minutes of before the gap are not added to these`));
      clockIs(h, { count: 461, sinceMs: at(14, 11) }, 'a new run');
      await h.hold(13, 16, OK);
      assert.deepEqual(h.ours(), [], '★★★ no "[Critical] Energy source error" and no "Resolved" a minute later (v1.220.2 pushed neither)');
    }
  });
}

test('★★ F3.1 (c) four single readings in error ten minutes apart, only unread bodies between: never three minutes in error, nothing pushed', T, async () => {
  const h = house();
  await h.start(at(14), OK());
  for (const m of [1, 11, 21, 31]) {
    await h.go(at(14, m), ERR(533)());
    assert.equal(h.onScreen(), undefined, hm(m));
    for (let k = m + 1; k <= m + 9 && k < 31; k++) await h.go(at(14, k), OUT());
  }
  await h.hold(32, 34, OK);
  assert.deepEqual(h.ours(), []);
});

test('★★ F3.1 (c) the store alone: a clock that has not stood longer than the alarm\'s three minutes when its slot goes unread is kept for three minutes of unread bodies, and one that has for thirty', () => {
  assert.equal(typeof UNRAISED_KEEP_MS, 'number', 'snapshot.ts exports SRC_ERR_ONSET_UNRAISED_KEEP_MS');
  assert.equal(UNRAISED_KEEP_MS, alertsMod.CLOUD_OFFLINE_ONSET_HOLD_MS, '★ the alarm\'s own debounce window (alerts.ts DPU_ERR_DEBOUNCE_MS, exported under this name)');
  assert.ok(UNRAISED_KEEP_MS! < KEEP_MS!);
  /** In error from 14:01 to the body before 14:01 + stoodMs, unread from then (two different bodies), in error again unreadMs later. */
  const run = (stoodMs: number, unreadMs: number) => {
    let t = at(14);
    const store = new SnapshotStore({ poolOutPath: null, poolEventsDir: null });
    store.setClock(() => t);
    store.setDeviceList(listed([]));
    const put = (ms: number, q: Record<string, unknown>) => { t = ms; store.setDeviceQuota(PANEL, q, 'rest'); };
    put(at(14, 1), ERR(533)()); put(at(14, 1) + stoodMs - MIN, ERR(533)());
    put(at(14, 1) + stoodMs, OUT()); put(at(14, 1) + stoodMs + MIN, BARE());
    put(at(14, 1) + stoodMs + unreadMs, ERR(461)());
    return store.shp2SrcErrOnsets().get(KEY);
  };
  const U = UNRAISED_KEEP_MS!;
  assert.deepEqual(run(2 * MIN, U), { count: 461, sinceMs: at(14, 1) + U }, '★ two minutes in error, unread for the three: kept, the unread time not counted');
  assert.deepEqual(run(2 * MIN, U + 1_000), { count: 461, sinceMs: at(14, 3) + U + 1_000 }, '★ unread a second longer: the clock starts again at this reading');
  assert.deepEqual(run(2 * MIN, 8 * MIN), { count: 461, sinceMs: at(14, 11) }, 'eight minutes: a new run');
  assert.deepEqual(run(U, 8 * MIN), { count: 461, sinceMs: at(14, 1) + U + 8 * MIN }, '★ three minutes in error exactly when the slot went unread: no evaluation had read it at three minutes, no alarm: a new run');
  assert.deepEqual(run(U + 1_000, 8 * MIN), { count: 461, sinceMs: at(14, 1) + 8 * MIN }, '★ it had stood longer: kept for the monitor\'s thirty minutes');
  assert.deepEqual(run(U + 1_000, KEEP_MS!), { count: 461, sinceMs: at(14, 1) + KEEP_MS! });
});

/* ═════════════ F3.1 (d) controls ═════════════ */

test('★★ F3.1 (d) a slot read as connected with code 0 still ends the run, with or without an unread body before it', T, async () => {
  const h = house();
  await raised(h);
  await h.go(at(14, 7), OK());
  assert.deepEqual(h.ours(), [RAISED, RESOLVED], 'control: connected and code 0 is the end, at once');
  clockIs(h, undefined);
  await h.hold(8, 10, ERR(533), (m) => assert.equal(h.onScreen(), undefined, `★ ${hm(m)}: an error that cleared and returns serves the debounce again`));
  await h.go(at(14, 11), ERR(533)());
  assert.ok(h.onScreen());
  assert.deepEqual(h.ours(), [RAISED, RESOLVED, RAISED]);
  // Unread, then read as clear, then in error: the clear ended the run, the unread body before it kept nothing alive.
  await h.go(at(14, 12), BARE());
  await h.go(at(14, 13), OK());
  clockIs(h, undefined, '★ the clear reading drops the kept clock');
  assert.deepEqual(h.ours(), [RAISED, RESOLVED, RAISED, RESOLVED]);
  await h.hold(14, 16, ERR(307), (m) => assert.equal(h.onScreen(), undefined, `★ ${hm(m)}: three minutes again`));
  clockIs(h, { count: 307, sinceMs: at(14, 14) });
  await h.go(at(14, 17), ERR(307)());
  assert.ok(h.onScreen());
});

test('★★ F3.1 (d) an error of one reading, a body without the slot, then clear: nobody is woken, and nothing stays pending', T, async () => {
  const h = house();
  await h.start(at(14), OK());
  await h.go(at(14, 1), ERR(461)());
  await h.go(at(14, 2), BARE());
  await h.hold(3, 9, OK, (m) => assert.equal(h.onScreen(), undefined, hm(m)));
  assert.deepEqual(h.ours(), [], 'a transient error still wakes nobody');
  clockIs(h, undefined);
  // A slot with no clock: bodies that omit it make none (an empty slot of a two-Core house reads like this for good).
  await h.hold(10, 12, OUT);
  clockIs(h, undefined);
  assert.deepEqual(h.ours(), []);
});

/* ═════════════ F3.2 the MPPT clock: left as it is ═════════════ */

test('F3.2 (left as it is) a change of code restarts the MPPT string\'s clock; the slot\'s and the Core\'s keep theirs', () => {
  let t = at(14);
  const store = new SnapshotStore({ poolOutPath: null, poolEventsDir: null });
  store.setClock(() => t);
  store.setDeviceList(listed([[CORE, 1]]));
  const put = (ms: number, hvErr: number, sys: number, slot: number) => {
    t = ms;
    store.setDeviceQuota(CORE, { ...coreQuota({ hvW: 820, hvA: 2.7, hvV: 303, hvErr }), 'hs_yj751_pd_appshow_addr.sysErrCode': sys }, 'rest');
    store.setDeviceQuota(PANEL, ERR(slot)(), 'rest');
  };
  put(at(14, 1), 457, 9, 533);
  put(at(14, 11), 458, 7, 307);
  assert.deepEqual(store.mpptErrOnsets().get(`${CORE}:hv`), { code: 458, sinceMs: at(14, 11) }, 'the string: the new code serves its own three minutes (pinned by scripts/mutate-alarm-transients.mjs, mutant v)');
  assert.deepEqual(store.dpuErrOnset(CORE), { code: 7, sinceMs: at(14, 1) }, 'the Core: kept (v1.220.2)');
  assert.deepEqual(store.shp2SrcErrOnsets().get(KEY), { count: 307, sinceMs: at(14, 1) }, 'the slot: kept (v1.220.2)');
});
