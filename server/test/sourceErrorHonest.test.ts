/**
 * shp2-src-err-<slot> (critical) through the REAL SnapshotStore and the REAL alert monitor, on a clock the test sets.
 * The panel's REST bodies are the only input: the store's per-slot onset clock, computeAlerts and the monitor all run.
 *
 *   (a) a change of error code is not an end: no "Resolved", no second push, the alarm never leaves the screen;
 *   (b) a Core that leaves its slot (or a body without the slot's code) is not a repair: no "Resolved"; the entry ends
 *       after SRC_ERR_UNREAD_END_MS with a notice that says the reading was lost. The delivery record of that notice is
 *       on the file while it is being sent. Across a restart the boot sweep closes the card with the same notice at its
 *       hold deadline; one whose send fails there stays on file and is tried again: not on an evaluation in which the
 *       panel says nothing, not in the quiet hours, and without rewriting the file;
 *   (c) an end that WAS read (connected, code 0) and whose "Resolved" is still owed (the quiet hours, a failed send) is
 *       said though the slot stops being read afterwards, unless the slot read a fault again in between.
 *
 * And dpu-err-<Core serial> (critical), from the Core's own REST bodies, the same way:
 *
 *   (d) an owed "Resolved", and the boot sweep's, are not said while that Core reports a new code that is not raised yet.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, existsSync, type PathLike } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));

const tmp = mkdtempSync(join(tmpdir(), 'ef-src-err-'));
Object.assign(process.env, {
  DB_PATH: join(tmp, 'ecoflow.db'), ALERT_EVAL_MS: '40', ALERT_FEED_BUDGET_MS: '300', ALERT_DEBOUNCE_MS: '0', SITE_TIMEZONE: 'America/Phoenix',
  NOTIFY_QUIET_HOURS: '23-05', NOTIFY_DIGEST_HOUR: '6', IDLE_POOL_STATE_PATH: join(tmp, 'idle.json'), VDIFF_KNEE_STATE_PATH: join(tmp, 'knee.json'),
  DEFECTIVE_PACK_LATCH_PATH: join(tmp, 'latch.json'),
  // The boot sweep's hold deadline, shortened so the test can reach it: 10 min warm-up + 40 min.
  ALERT_ORPHAN_HOLD_MAX_MS: String(40 * 60_000),
});
for (const k of ['NOTIFY_CHANNEL', 'SUPERVISOR_TOKEN', 'NOTIFY_RESOLVED', 'NOTIFY_MIN_SEVERITY', 'CRITICAL_BREAKS_QUIET_HOURS', 'GRID_PRESENCE_ENTITY']) delete process.env[k];

const realNow = Date.now.bind(Date);
/** Set at every step, and standing until the next: one that ran on made "three minutes" a fraction too short where a slow machine paused between the
 *  setting of the clock and the first reading, and the push of 21:03 came at 21:04. */
let clock = realNow();
Date.now = () => clock;
after(() => { Date.now = realNow; });

const { makeRecorderStub } = await import('./helpers/recorderStub.js');
const { startAlertMonitor, fallingEdgeFrozenByEvidence, digestLastReadNote } = await import('../src/alertMonitor.js');
const { SnapshotStore } = await import('../src/snapshot.js');
const { notePollOk } = await import('../src/telemetryBlind.js');

const PANEL = 'PANEXXX00XXX0001';
const CORES = [1, 2, 3].map((i) => `COREXXX00XXX000${i}`);
const MIN = 60_000;
/** A site-local (Phoenix, UTC-7) instant on 2026-12-21 + day. */
const at = (h: number, m = 0, day = 0) => Date.UTC(2026, 11, 21 + day, h + 7, m, 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The site-local clock time of an instant, "HH:MM". */
const hhmm = (ms: number) => new Date(ms - 7 * 3_600_000).toISOString().slice(11, 16);

type Slot = { code?: number; conn?: 0 | 1; noCodeKey?: boolean };
/** One REST body of the panel: three slots, each connected with code 0 unless said otherwise. */
function body(slots: Record<number, Slot> = {}): Record<string, unknown> {
  const q: Record<string, unknown> = {
    'backupIncreInfo.backupBatPer': 60, 'backupIncreInfo.backupFullCap': 92160, 'backupIncreInfo.backupDischargeRmainBatCap': 55296,
    backupReserveSoc: 15, 'pd303_mc.masterIncreInfo.gridSta': 1, 'wattInfo.gridWatt': 400,
  };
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
const OUT = () => body({ 3: { code: 0, conn: 0 } });
/** One REST body of a Core itself, with its system error code. */
const coreBody = (sysErrCode: number): Record<string, unknown> => ({ 'hs_yj751_pd_appshow_addr.soc': 60, 'hs_yj751_pd_appshow_addr.sysErrCode': sysErrCode });

/** One add-on on its own state files. `coresOnline` false: the three Cores are listed OFFLINE (dark) throughout. */
function house(name: string, coresOnline = true) {
  const dir = mkdtempSync(join(tmp, `${name}-`));
  const files = { notify: join(dir, 'n.json'), digest: join(dir, 'd.json'), cleared: join(dir, 'c.json'), onset: join(dir, 'o.json') };
  const pushes: Array<{ title: string; body: string; severity: string; dedupId: string; at: string }> = [];
  /** Every call of the push channel, answered or not, with the notify-state file as it stood WHEN the call was made. */
  const tries: Array<{ title: string; onFile: Record<string, { sent?: boolean; owed?: boolean } | undefined> }> = [];
  const onFile = () => (existsSync(files.notify) ? (JSON.parse(readFileSync(files.notify, 'utf8')) as Record<string, { sent?: boolean; owed?: boolean } | undefined>) : {});
  const logs: string[] = [];
  const cards = new Set<string>();
  let store: InstanceType<typeof SnapshotStore>;
  let mon: ReturnType<typeof startAlertMonitor> | null = null;
  const list = () => store.setDeviceList([
    { sn: PANEL, productName: 'Smart Home Panel 2', deviceName: 'Smart Home Panel 2', online: 1 },
    ...CORES.map((sn, i) => ({ sn, productName: 'DELTA Pro Ultra', deviceName: `Core ${i + 1}`, online: coresOnline ? 1 : 0 })),
  ]);
  const passes = async (n: number) => {
    const from = mon!.stats().evalPasses; const t0 = realNow();
    while (mon!.stats().evalPasses < from + n) { if (realNow() - t0 > 15_000) throw new Error(`timed out waiting for ${n} passes\n${logs.slice(-15).join('\n')}`); await sleep(5); }
  };
  const feed = (ms: number, q: Record<string, unknown>) => {
    clock = ms; notePollOk(Date.now()); list(); store.setDeviceQuota(PANEL, q, 'rest');
    if (h.core != null) store.setDeviceQuota(CORES[0], coreBody(h.core), 'rest');
  };
  const h = {
    pushes, tries, logs, cards, files, feed,
    /** The push channel refuses every send while true. */
    failing: false,
    /** A send whose title contains this never answers (`hung` turns true when one is waiting); the test then stops the add-on. */
    hangOn: null as string | null,
    hung: false,
    /** Core 1's system error code. While set, every poll also carries a REST body of that Core; null: the Cores send none. */
    core: null as number | null,
    /** (Re)start the add-on at `ms` with one panel body. */
    start: async (ms: number, q: Record<string, unknown>) => {
      mon?.stop();
      Object.assign(process.env, { NOTIFY_STATE_PATH: files.notify, DIGEST_STATE_PATH: files.digest, CLEARED_LOG_PATH: files.cleared, ALERT_ONSET_PATH: files.onset });
      clock = ms; notePollOk(Date.now());
      store = new SnapshotStore({ poolOutPath: null, poolEventsDir: null });
      list(); store.setDeviceQuota(PANEL, q, 'rest');
      if (h.core != null) store.setDeviceQuota(CORES[0], coreBody(h.core), 'rest');
      store.markFirstPollSettled();
      mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m: string) => logs.push(m), (m: string) => logs.push(m), {
        analytics: { report: async (n: string) => (n === 'alarmForecast' ? null : []) } as never,
        stormPrep: async () => [], captureLrFeatures: (async () => null) as never,
        send: (async (_c: unknown, m: { title: string; body: string; severity: string; dedupId: string }) => {
          tries.push({ title: m.title, onFile: onFile() });
          if (h.hangOn != null && m.title.includes(h.hangOn)) { h.hung = true; await new Promise(() => {}); }
          if (h.failing) throw new Error('HTTP 502');
          pushes.push({ ...m, at: hhmm(Date.now()) });
          if (m.severity === 'resolved') cards.delete(m.dedupId); else if (m.dedupId !== 'digest') cards.add(m.dedupId);
        }) as never,
      });
      await passes(3);
    },
    /** One poll at `ms` with the PANEL listed offline and no body from it. */
    dark: async (ms: number) => {
      clock = ms; notePollOk(Date.now());
      store.setDeviceList([{ sn: PANEL, productName: 'Smart Home Panel 2', deviceName: 'Smart Home Panel 2', online: 0 },
        ...CORES.map((sn, i) => ({ sn, productName: 'DELTA Pro Ultra', deviceName: `Core ${i + 1}`, online: coresOnline ? 1 : 0 }))]);
      await passes(3);
    },
    /** One poll at `ms`: the device list, one panel body, three evaluations. */
    go: async (ms: number, q: Record<string, unknown>) => { feed(ms, q); await passes(3); },
    /** The clock moves to `ms` and NO poll lands (no device list, no body): three evaluations on what the store holds. */
    noPoll: async (ms: number) => { clock = ms; await passes(3); },
    /** The evaluations this add-on has completed since its last start. */
    evals: () => mon!.stats().evalPasses,
    /** A poll a minute from h:m0 to h:m1, each followed by `each` (if given). */
    hold: async (hh: number, m0: number, m1: number, q: () => Record<string, unknown>, each?: (m: number) => void) => {
      for (let m = m0; m <= m1; m++) { await h.go(at(hh, m), q()); each?.(m); }
    },
    onScreen: (id = 'shp2-src-err-3') => ((store.get().alerts ?? []) as Array<{ id: string; fault?: string; detail: string }>).find((a) => a.id === id),
    titles: () => pushes.map((p) => p.title.replace('Power · ', '')),
    ours: () => pushes.filter((p) => p.title.includes('Energy source error')).map((p) => p.title.replace('Power · ', '')),
    /** The pushes whose title contains `word`, each with the site clock time it was sent at. */
    timed: (word = 'Energy source error') => pushes.filter((p) => p.title.includes(word)).map((p) => `${p.at} ${p.title.replace('Power · ', '')}`),
    record: (id = 'shp2-src-err-3') => onFile()[id],
    /** Wait (bounded) until a send is waiting on `hangOn`. */
    untilHung: async () => { const t0 = realNow(); while (!h.hung) { if (realNow() - t0 > 10_000) throw new Error(`no send of "${h.hangOn}" was tried\n${logs.slice(-15).join('\n')}`); await sleep(5); } },
    stop: () => { mon?.stop(); mon = null; },
  };
  return h;
}
const RAISED = '[Critical] Energy source error — Smart Home Panel 2';
const RESOLVED = 'Resolved: Energy source error — Smart Home Panel 2';
const ENDED = 'Ended: Energy source error no longer read — Smart Home Panel 2';

/** 14:00 start, slot 3 at code 533 from 14:01: on screen and pushed at 14:04 (three minutes of the same code). */
async function raised(h: ReturnType<typeof house>) {
  await h.start(at(14), OK());
  await h.hold(14, 1, 6, ERR(533));
  assert.deepEqual(h.ours(), [RAISED], 'control: the critical is pushed once its code has stood three minutes');
  assert.equal(h.onScreen()?.fault, 'err533');
}

/* ═══════════════════════════ (a) the code changes ═══════════════════════════ */

for (const dark of [false, true]) {
  test(`★★★ (a) a change of error code is not an end: no "Resolved", no second push, never off the screen${dark ? ' — Cores dark' : ''}`, { timeout: 60_000 }, async () => {
    const h = house(`code-change-${dark ? 'dark' : 'lit'}`, !dark);
    try {
      await raised(h);
      await h.hold(14, 7, 12, ERR(307), (m) => assert.equal(h.onScreen()?.fault, 'err307', `★ 14:${String(m).padStart(2, '0')}: the critical stands, with the code the panel reports now`));
      assert.deepEqual(h.ours(), [RAISED], '★★★ nothing says "Resolved" and nothing is pushed twice');
      assert.ok(h.cards.has('shp2-src-err-3'), 'its card is open');
      assert.match(h.onScreen()!.detail, /error code 307/);
      // And it still ends on a reading: slot connected, code 0.
      await h.go(at(14, 13), OK());
      assert.deepEqual(h.ours(), [RAISED, RESOLVED], 'a code of 0 from a connected slot is the end');
      assert.match(h.pushes.at(-1)!.body, /error code 307/, 'the end quotes the last code, not the first');
      assert.equal(h.cards.size, 0);
    } finally { h.stop(); }
  });
}

test('★★★ (a) a code that keeps changing never takes the alarm off the screen', { timeout: 60_000 }, async () => {
  const h = house('code-flip');
  try {
    await raised(h);
    for (let m = 7; m <= 18; m++) {
      await h.go(at(14, m), ERR(Math.floor((m - 7) / 2) % 2 === 0 ? 307 : 533)());
      assert.ok(h.onScreen(), `★ 14:${String(m).padStart(2, '0')}: on screen while the code alternates every two minutes`);
    }
    assert.deepEqual(h.ours(), [RAISED]);
  } finally { h.stop(); }
});

test('★★ (a) a slot in error for three minutes is alarmed whatever its codes; a 60-second error is not', { timeout: 60_000 }, async () => {
  const h = house('first-raise');
  try {
    await h.start(at(14), OK());
    await h.go(at(14, 1), ERR(533)());
    await h.go(at(14, 2), ERR(307)());
    await h.go(at(14, 3), ERR(307)());
    assert.equal(h.onScreen(), undefined, 'two minutes of error: still inside the debounce');
    await h.go(at(14, 4), ERR(533)());
    assert.ok(h.onScreen(), '★ three minutes of error without a break: alarmed, though no one code stood three minutes');
    assert.deepEqual(h.ours(), [RAISED]);
    // The 05:35 flap of 2026-07-12: an error of 60 s, two codes, then clear. Never raised.
    const g = house('flap');
    try {
      await g.start(at(14), OK());
      await g.go(at(14, 1), ERR(461)());
      await g.go(at(14, 1) + 30_000, ERR(533)());
      await g.hold(14, 2, 8, OK, () => assert.equal(g.onScreen(), undefined));
      assert.deepEqual(g.ours(), [], 'a transient error still wakes nobody');
      // And an error that clears and returns serves the debounce again: the clock is of an UNBROKEN error.
      await g.go(at(14, 9), ERR(533)());
      await g.go(at(14, 11), ERR(533)());
      assert.equal(g.onScreen(), undefined, 'two minutes after its return');
      await g.go(at(14, 12), ERR(533)());
      assert.ok(g.onScreen());
    } finally { g.stop(); }
  } finally { h.stop(); }
});

/* ═══════════════════════ (b) the slot can no longer be read ═══════════════════════ */

for (const [name, lost] of [['the Core leaves its slot (isConnect 0, code 0)', OUT], ['the body carries no error code for the slot', () => body({ 3: { noCodeKey: true } })]] as const) {
  test(`★★★ (b) ${name}: no "Resolved"; after 30 min an end that says the reading was lost`, { timeout: 60_000 }, async () => {
    const h = house('slot-lost');
    try {
      await raised(h);
      for (const m of [7, 8, 9, 15, 25, 36]) {
        await h.go(at(14, m), lost());
        assert.deepEqual(h.ours(), [RAISED], `★★★ 14:${String(m).padStart(2, '0')}: nothing was repaired, and nothing says so`);
        assert.ok(h.cards.has('shp2-src-err-3'), 'the card stays open');
        assert.ok(h.record(), 'and its record stays on file');
      }
      await h.go(at(14, 37), lost());
      assert.deepEqual(h.ours(), [RAISED, ENDED], '★ 30 minutes unread: ended, in words that do not say "Resolved"');
      const end = h.pushes.at(-1)!;
      assert.equal(end.severity, 'resolved', 'it closes the card');
      assert.equal(end.dedupId, 'shp2-src-err-3');
      assert.match(end.body, /^Last reading: SHP2 slot 3 reports error code 533 \(battery\/BMS protection band\)\./);
      assert.match(end.body, /Since 2:07 PM the panel has answered without an error code for slot 3, or has not listed the slot as connected\./);
      assert.match(end.body, /not on a reading that shows the fault cleared/);
      assert.ok(!/condition cleared/.test(end.body), '★ never "(condition cleared)"');
      assert.equal(h.cards.size, 0, 'no card is left open');
      assert.equal(h.record(), undefined, 'and no record is left to swallow the next alarm');
      // The Core returns with the fault: a NEW alarm, pushed.
      await h.hold(14, 40, 43, ERR(533));
      assert.deepEqual(h.ours(), [RAISED, ENDED, RAISED], '★ never a lost alert');
    } finally { h.stop(); }
  });
}

test('★★★ (b) back in its slot inside the 30 minutes: with the fault, no message at all; clean, one "Resolved" on that reading', { timeout: 60_000 }, async () => {
  const h = house('slot-back');
  try {
    await raised(h);
    await h.hold(14, 7, 11, OUT);
    await h.hold(14, 12, 17, ERR(533));
    assert.deepEqual(h.ours(), [RAISED], '★ the same alarm goes on: nothing ended and nothing is pushed again');
    assert.ok(h.onScreen());
    // Out again: the 30 minutes run from THIS absence (14:18), not from the first (14:07).
    for (const m of [18, 30, 38, 47]) await h.go(at(14, m), OUT());
    assert.deepEqual(h.ours(), [RAISED], '★ 14:47: 40 minutes after the first absence began, 29 after this one');
    await h.go(at(14, 49), OUT());
    assert.deepEqual(h.ours(), [RAISED, ENDED]);
    assert.match(h.pushes.at(-1)!.body, /Since 2:18 PM/, '★ the notice dates the absence that ended it');
    // Clean on its return.
    const g = house('slot-back-clean');
    try {
      await raised(g);
      await g.hold(14, 7, 11, OUT);
      assert.deepEqual(g.ours(), [RAISED]);
      await g.go(at(14, 12), OK());
      assert.deepEqual(g.ours(), [RAISED, RESOLVED], '★ connected and code 0: that reading is the end, at once');
      assert.equal(g.cards.size, 0);
    } finally { g.stop(); }
  } finally { h.stop(); }
});

test('★★ (b) the 30 minutes are of ONE absence, also when no evaluation saw the Core back inside its debounce', { timeout: 60_000 }, async () => {
  const h = house('slot-back-unseen');
  try {
    await raised(h);
    await h.hold(14, 7, 11, OUT);
    // Back with the fault at 14:12, and the monitor does not evaluate for four minutes (a stalled host): the first
    // evaluation that sees the Core back finds the alarm standing already, never "absent, slot reporting a code".
    h.feed(at(14, 12), ERR(533)());
    await h.go(at(14, 16), ERR(533)());
    assert.ok(h.onScreen(), 'control: standing at the first evaluation after its return');
    assert.deepEqual(h.ours(), [RAISED]);
    for (const m of [18, 30, 38, 47]) await h.go(at(14, m), OUT());
    assert.deepEqual(h.ours(), [RAISED], '★ 14:47: the first absence (from 14:07) is over and does not count');
    await h.go(at(14, 49), OUT());
    assert.deepEqual(h.ours(), [RAISED, ENDED]);
    assert.match(h.pushes.at(-1)!.body, /Since 2:18 PM/);
  } finally { h.stop(); }
});

test('★★ (b) a dark panel does not count toward the 30 minutes: its silence is no reading at all', { timeout: 60_000 }, async () => {
  const h = house('slot-lost-dark-panel');
  try {
    await raised(h);
    await h.hold(14, 7, 9, OUT);
    // The panel itself drops off the cloud from 14:10 to 14:44: listed offline, no body.
    for (const m of [10, 20, 30, 40, 44]) await h.dark(at(14, m));
    assert.deepEqual(h.ours(), [RAISED], 'a dark panel: frozen, as before');
    for (const m of [45, 46, 60, 74]) await h.go(at(14, m), OUT());
    assert.deepEqual(h.ours(), [RAISED], '★ 15:14: unread since 14:07, but the panel has answered only since 14:45');
    await h.go(at(14, 76), OUT());
    assert.deepEqual(h.ours(), [RAISED, ENDED]);
    assert.match(h.pushes.at(-1)!.body, /Since 2:45 PM/);
  } finally { h.stop(); }
});

test('★★ (b) the end waits for the quiet hours to pass', { timeout: 60_000 }, async () => {
  const h = house('slot-lost-night');
  try {
    await h.start(at(22, 30), OK());
    await h.hold(22, 31, 36, ERR(533));
    for (const [hh, m, d] of [[22, 50, 0], [22, 59, 0], [23, 25, 0], [2, 0, 1], [4, 59, 1]] as const) await h.go(at(hh, m, d), OUT());
    assert.deepEqual(h.ours(), [RAISED], 'unread since 22:50; 23:20 is inside the quiet hours');
    await h.go(at(5, 0, 1) + 30_000, OUT());
    assert.deepEqual(h.ours(), [RAISED, ENDED], '★ said at 05:00');
    assert.match(h.pushes.at(-1)!.body, /Since 10:50 PM/);
  } finally { h.stop(); }
});

test('★★★ (b) an end that waits for 05:00 is of the last absence, and of a reading where one came: read clear at 03:00 it is "Resolved" (v1.225.0)', { timeout: 60_000 }, async () => {
  // Unread since 22:50. The alarm left the list at 23:20 and its end waits for the quiet hours to pass.
  const waits = async (name: string) => {
    const h = house(name);
    await h.start(at(22, 30), OK());
    await h.hold(22, 31, 36, ERR(533));
    for (const [hh, m] of [[22, 50], [22, 59], [23, 25]] as const) await h.go(at(hh, m), OUT());
    assert.equal(h.onScreen(), undefined, 'control: off the list');
    assert.deepEqual(h.ours(), [RAISED], 'control: and its end not said yet');
    return h;
  };
  const h = await waits('slot-lost-night-twice');
  try {
    // Back with the fault at 02:00, and no evaluation until its three minutes have passed (a stalled host).
    h.feed(at(2, 0, 1), ERR(533)());
    await h.go(at(2, 4, 1), ERR(533)());
    assert.ok(h.onScreen(), 'control: it stands again');
    for (const [hh, m] of [[3, 0], [3, 20], [3, 31], [4, 59]] as const) await h.go(at(hh, m, 1), OUT());
    await h.go(at(5, 0, 1) + 30_000, OUT());
    assert.deepEqual(h.ours(), [RAISED, ENDED]);
    assert.match(h.pushes.at(-1)!.body, /Since 3:00 AM/, '★ not since 10:50 PM: the slot was read, in fault, between the two');
  } finally { h.stop(); }
  const g = await waits('slot-lost-night-then-clear');
  try {
    for (const [hh, m] of [[3, 0], [4, 59]] as const) await g.go(at(hh, m, 1), OK());
    await g.go(at(5, 0, 1) + 30_000, OK());
    assert.deepEqual(g.ours(), [RAISED, RESOLVED], '★ connected and code 0 at 03:00: that reading is the end');
  } finally { g.stop(); }
});

test('★★★ (b) held overnight, then the Core leaves its slot: the digest does not call it "self-resolved", nor does the cleared ledger', { timeout: 60_000 }, async () => {
  const h = house('slot-lost-held');
  try {
    await h.start(at(20), OK());
    await h.go(at(0, 56, 1), OK());
    for (const [hh, m] of [[0, 57], [0, 58], [0, 59], [1, 0], [1, 1], [1, 5]] as const) await h.go(at(hh, m, 1), ERR(533)());
    assert.ok(h.onScreen(), 'control: standing at 01:00, held for the digest');
    assert.deepEqual(h.ours(), [], 'control: quiet hours, nothing pushed');
    for (const [hh, m] of [[1, 10], [1, 11], [1, 30], [1, 41], [1, 42], [3, 0], [5, 0], [5, 1]] as const) await h.go(at(hh, m, 1), OUT());
    await h.go(at(6, 0, 1) + 20_000, OUT());
    await h.go(at(6, 1, 1), OUT());
    const digest = h.pushes.find((p) => p.title.includes('Morning digest'));
    assert.ok(digest, `the 06:00 digest is sent\n${h.titles().join('\n')}`);
    assert.doesNotMatch(digest.body, /Energy source error[^•]*self-resolved/, '★★★ a held critical whose slot went unread is not "self-resolved"');
    assert.match(digest.body, /Energy source error \(Smart Home Panel 2\) — fired 01:00, then at 01:41 Ended: Energy source error no longer read/);
    assert.deepEqual(h.ours(), [], 'never pushed, so no end is pushed either: the digest carries it');
    const ledger = JSON.parse(readFileSync(h.files.cleared, 'utf8')) as Array<{ alert: { id: string }; closedAs?: { title: string } }>;
    const row = (Array.isArray(ledger) ? ledger : (ledger as { entries: typeof ledger }).entries).find((e) => e.alert.id === 'shp2-src-err-3');
    assert.equal(row?.closedAs?.title, 'Ended: Energy source error no longer read', '★ the cleared ledger files the end in its own words');
  } finally { h.stop(); }
});

test('★★★ (b) the end notice whose send fails is tried again: the alarm stays tracked meanwhile, its record back on file', { timeout: 60_000 }, async () => {
  const h = house('slot-lost-send-fails');
  try {
    await raised(h);
    for (const m of [7, 8, 20, 36]) await h.go(at(14, m), OUT());
    h.failing = true;
    await h.go(at(14, 38), OUT());                          // 30 min unread: the notice is due, and the channel is down
    assert.deepEqual(h.ours(), [RAISED]);
    assert.ok(h.logs.some((l) => l.includes('send failed for "Ended: Energy source error no longer read')), h.logs.slice(-6).join('\n'));
    assert.equal((h.record() as { sent?: boolean; owed?: boolean } | undefined)?.sent, true, '★ the push is on file again: a restart now would not forget the card');
    assert.equal((h.record() as { owed?: boolean }).owed, undefined, 'and not as an owed "Resolved": that loop would say "Resolved"');
    assert.ok(h.cards.has('shp2-src-err-3'), 'control: the card stands');
    h.failing = false;
    await h.go(at(14, 39), OUT());
    assert.deepEqual(h.ours(), [RAISED, ENDED], '★ said once the channel is back, in its own words');
    assert.equal(h.cards.has('shp2-src-err-3'), false);
    assert.equal(h.record(), undefined);
    await h.go(at(14, 50), OUT());
    assert.deepEqual(h.ours(), [RAISED, ENDED], 'once');

    // The slot reads again while the notice cannot be sent: the reading decides, and no notice of a lost reading follows.
    const g = house('slot-lost-send-fails-then-read');
    await raised(g);
    for (const m of [7, 8, 20, 36]) await g.go(at(14, m), OUT());
    g.failing = true;
    await g.go(at(14, 38), OUT());
    await g.go(at(14, 39), ERR(533)());                     // back in its slot, still in fault
    g.failing = false;
    await g.hold(14, 40, 46, ERR(533));
    assert.deepEqual(g.ours(), [RAISED], '★ the same alarm continues: no "Ended", no second push');
    assert.ok(g.onScreen());
    g.stop();
  } finally { h.stop(); }
});

test('★★★ (b) the record of the end notice is on the file through every failing send; once the notice is delivered it is gone, and a restart sends nothing more', { timeout: 60_000 }, async () => {
  const h = house('notice-record-on-file');
  try {
    await raised(h);
    for (const m of [7, 8, 20, 36]) await h.go(at(14, m), OUT());
    h.failing = true;
    const from = h.tries.length;
    await h.go(at(14, 38), OUT());                          // 30 min unread: the notice is due, and gets HTTP 502
    await h.go(at(14, 38) + 30_000, OUT());                 // v1.220.3 — tried again after its wait (20 s), HTTP 502 again
    const failed = h.tries.slice(from).filter((t) => t.title === `Power · ${ENDED}`);
    assert.equal(failed.length, 2, `control: the notice was tried twice, the second time after its wait (${failed.length})`);
    for (const t of failed) {
      assert.equal(t.onFile['shp2-src-err-3']?.sent, true, '★★★ while the notice is being sent the push is on the file: a restart inside that send still finds the card to close');
      assert.equal(t.onFile['shp2-src-err-3']?.owed, undefined, 'and not as an owed "Resolved"');
    }
    h.failing = false;
    await h.go(at(14, 39) + 30_000, OUT());                 // past the wait after the second failure (40 s from 14:38:30)
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `14:39 ${ENDED}`], 'control: said once the channel is back');
    const tried = h.tries.filter((t) => t.title === `Power · ${ENDED}`);
    assert.equal(tried.length, failed.length + 1, 'control: one more send of the notice, the one that delivered it');
    assert.equal(tried.at(-1)!.onFile['shp2-src-err-3']?.sent, true, 'the record was still on the file when that send was made');
    assert.equal(h.record(), undefined, '★★★ delivered: the file holds no record of the alarm any more');
    // The add-on restarts with the slot still out. Nothing is on file to close: no second notice at the boot sweep
    // (14:50), nor at its hold deadline (15:30 = 14:40 + 10 min warm-up + the 40-minute hold of this file).
    await h.start(at(14, 40), OUT());
    for (const [hh, m] of [[14, 50], [14, 51], [15, 29], [15, 30], [15, 31]] as const) await h.go(at(hh, m), OUT());
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `14:39 ${ENDED}`], '★★★ once: the restart sends no second "Ended" and no "Resolved"');
    assert.equal(h.pushes.filter((p) => p.dedupId === 'shp2-src-err-3').length, 2, 'two messages on that card in all: the alarm and its end');
    assert.equal(h.cards.size, 0);
  } finally { h.stop(); }
});

test('★★★ (b) the add-on is stopped while the end notice is being sent (the send never answers): the next start closes the card with the same notice at its hold deadline', { timeout: 60_000 }, async () => {
  const h = house('notice-stopped-mid-send');
  try {
    await raised(h);
    for (const m of [7, 8, 20, 36]) await h.go(at(14, m), OUT());
    h.hangOn = 'Energy source error no longer read';       // Home Assistant takes the call and never answers
    h.feed(at(14, 38), OUT());                             // 30 min unread: the notice is due
    await h.untilHung();
    assert.equal(h.record()?.sent, true, '★★★ the push is on the file while the notice is in flight');
    h.stop();                                              // the host is restarted there: that evaluation never finishes
    h.hangOn = null;
    await h.start(at(14, 39), OUT());
    for (const [hh, m] of [[14, 40], [14, 49], [14, 50], [15, 0], [15, 28]] as const) await h.go(at(hh, m), OUT());
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`], 'held by the boot sweep: the slot is still unread, and nothing says "Resolved"');
    assert.ok(h.cards.has('shp2-src-err-3'), 'control: the card stands meanwhile');
    await h.go(at(15, 30), OUT());                         // the first poll after 15:29 = 14:39 + 10 min warm-up + the 40-minute hold of this file
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, '15:30 Ended: Energy source error no longer read'], '★★★ the card is not left for good: closed at the deadline, in the notice\'s own words');
    assert.equal(h.pushes.at(-1)!.dedupId, 'shp2-src-err-3');
    assert.match(h.pushes.at(-1)!.body, /Since the add-on restarted at 2:39 PM this alarm has not been raised again/);
    assert.equal(h.cards.size, 0);
    assert.equal(h.record(), undefined);
    await h.go(at(15, 40), OUT());
    assert.equal(h.timed().length, 2, 'once');
  } finally { h.stop(); }
});

test('★★ (b) a held energy-source error whose slot is unread at 06:00 says so in the digest; one whose slot reads its fault has no note', { timeout: 60_000 }, async () => {
  for (const [name, at0550, note] of [['unread', OUT, true], ['fault', ERR(533), false]] as const) {
    const h = house(`slot-digest-note-${name}`);
    try {
      await h.start(at(20), OK());
      await h.go(at(4, 29, 1), OK());
      // Standing from 04:33: quiet hours, so held for the digest.
      for (const [hh, m] of [[4, 30], [4, 31], [4, 32], [4, 33], [4, 34], [4, 36]] as const) await h.go(at(hh, m, 1), ERR(533)());
      assert.ok(h.onScreen(), 'control: standing');
      assert.deepEqual(h.ours(), [], 'control: held for the digest');
      for (const [hh, m] of [[5, 50], [5, 51], [5, 55]] as const) await h.go(at(hh, m, 1), at0550());
      await h.go(at(6, 0, 1) + 20_000, at0550());
      await h.go(at(6, 1, 1), at0550());
      const digest = h.pushes.find((p) => p.title.includes('Morning digest'));
      assert.ok(digest, `the 06:00 digest is sent\n${h.titles().join('\n')}`);
      const line = digest.body.split('\n').find((l) => l.includes('Energy source error')) ?? '';
      assert.match(line, /^• \[Critical\] Energy source error/, digest.body);
      assert.equal(line.endsWith(' (its slot is not read now)'), note, `${name}: ${line}`);
      assert.doesNotMatch(line, /pool percent/, 'never the pool-percent note: this alert is not read off the pool');
    } finally { h.stop(); }
  }
});

test('★★ the digest note, pure: an energy-source error of a panel that answers is noted by its slot, never by the pool percent', () => {
  const NOW = 1_800_000_000_000;
  const note = (id: string, src: unknown[], over: Record<string, unknown> = {}) => digestLastReadNote({
    id, sourceSn: PANEL, deviceSns: [PANEL], nowMs: NOW, when: () => 'WHEN',
    devices: { [PANEL]: { online: true, lastUpdated: NOW - 1_000, lastTelemetryAtMs: NOW - 1_000, projection: { kind: 'shp2', backupBatPercent: null, sources: src }, ...over } },
  });
  const slot = (o: Record<string, unknown>) => [{ slot: 1, isConnected: true, errorCodeNum: 0 }, { slot: 3, ...o }];
  assert.equal(note('shp2-src-err-3', slot({ isConnected: true, errorCodeNum: 533 })), '', 'the slot reads its fault: nothing to note, whatever the pool percent');
  assert.equal(note('shp2-src-err-3', slot({ isConnected: false, errorCodeNum: 0 })), ' (its slot is not read now)');
  assert.equal(note('shp2-src-err-3', slot({ isConnected: true, errorCodeNum: null })), ' (its slot is not read now)');
  assert.equal(note('shp2-src-err-3', slot({ isConnected: true, errorCodeNum: 0 })), '', 'read as clear: the alert is about to end on that reading');
  // Control: another alert of the same panel, held on the pool percent alone.
  assert.equal(note('shp2-below-reserve', slot({ isConnected: true, errorCodeNum: 533 })), ' (pool percent not readable now)');
  // A dark panel: when it was last read, as for any alert.
  assert.equal(note('shp2-src-err-3', slot({ isConnected: true, errorCodeNum: 533 }), { online: false }), ' (last read WHEN)');
});

test('★★★ (b) across a restart: the boot sweep does not say "Resolved" for a slot it cannot read; at its deadline the card is closed with the same notice', { timeout: 60_000 }, async () => {
  const h = house('slot-lost-restart');
  try {
    await raised(h);
    await h.start(at(14, 7), OUT());                       // the add-on restarts; the Core has left its slot
    for (const m of [8, 12, 16, 17, 18, 30, 45, 56]) await h.go(at(14, m), OUT());
    assert.deepEqual(h.ours(), [RAISED], '★★★ no "Resolved … cleared while the add-on was restarting"');
    assert.ok(h.logs.some((l) => l.startsWith('notify: orphan resolve HELD — "Energy source error"')), 'held');
    assert.ok(h.record(), 'its record is kept');
    await h.go(at(14, 58), OUT());                         // 14:07 + 10 min warm-up + the 40-minute hold of this file
    // The sweep's titles carry no device (its records hold the bare title), as its "Resolved" titles do.
    assert.deepEqual(h.ours(), [RAISED, 'Ended: Energy source error no longer read'], '★ at the deadline the card is closed, and not with "Resolved"');
    assert.equal(h.pushes.at(-1)!.dedupId, 'shp2-src-err-3');
    assert.match(h.pushes.at(-1)!.body, /Since the add-on restarted at 2:07 PM this alarm has not been raised again, and the panel now answers without an error code for slot 3, or does not list the slot as connected\. This alarm ended on that, not on a reading that shows the fault cleared/);
    assert.equal(h.cards.size, 0);
    assert.equal(h.record(), undefined);
  } finally { h.stop(); }
});

/* ── (b) across a restart: the hold-deadline notice whose send FAILS (it is kept on file and tried again) ── */

/** The sweep's titles carry no device (its records hold the bare title). */
const ENDED_BARE = 'Ended: Energy source error no longer read';
// v1.220.3 — the notice is tried again at the waits of a failed push, and each failed try has its line.
const NOTICE_FAILED = 'notify: WARNING — the end notice of orphaned "Energy source error" failed — HTTP 502; it is tried again while its record is held: after 20 s, then at doubling waits up to 10 min (not in the quiet hours)';
const NOTICE_FAILED_AGAIN = (sends: number, waitS: number) => `notify: WARNING — the end notice of orphaned "Energy source error" failed again (${sends} sends so far) — HTTP 502; it is not tried again for ${waitS} s`;
const DROPPED = 'orphan resolve DROPPED at the hold deadline';
/** The sends of the hold-deadline notice made so far, answered or not. */
const noticeTries = (h: ReturnType<typeof house>) => h.tries.filter((t) => t.title === `Power · ${ENDED_BARE}`).length;
const noticeFailedLines = (h: ReturnType<typeof house>) => h.logs.filter((l) => l.includes('the end notice of orphaned'));

/** The alarm of `raised` (pushed 14:04); the add-on restarts at 14:07 with the Core out of its slot, and the boot sweep
 *  holds the record to its deadline: 14:57 (14:07 + 10 min warm-up + the 40-minute hold of this file). The push channel is
 *  down from there: the notice is tried at the polls of 14:58 and 14:59 and gets HTTP 502 each time. */
async function deadlineNoticeFailing(h: ReturnType<typeof house>) {
  await raised(h);
  await h.start(at(14, 7), OUT());
  for (const m of [8, 12, 16, 17, 18, 30, 45, 56]) await h.go(at(14, m), OUT());
  assert.deepEqual(h.ours(), [RAISED], 'premise: held to the deadline, nothing said');
  assert.equal(noticeTries(h), 0, 'premise: no notice before the deadline');
  h.failing = true;
  await h.go(at(14, 58), OUT());
  await h.go(at(14, 59), OUT());
  assert.equal(noticeTries(h), 2, `premise: the notice was tried at both polls, each after its wait (${noticeTries(h)})`);
  assert.deepEqual(noticeFailedLines(h), [NOTICE_FAILED, NOTICE_FAILED_AGAIN(2, 40)], 'premise: each failed try is said, the first with when the notice is tried again');
  assert.ok(h.record(), 'premise: the record is on file while the notice is owed');
  assert.equal(h.logs.some((l) => l.includes(DROPPED)), false, 'premise: not dropped');
  assert.ok(h.cards.has('shp2-src-err-3'), 'premise: the card is open');
}

for (const [name, key, firstMin, silent] of [
  ['is listed offline for a minute', 'offline', 0, (h: ReturnType<typeof house>, ms: number) => h.dark(ms)],
  // Its last body is the one of 14:59: older than the five minutes of the evidence window from 15:04.
  ['sends no body for seven minutes (still listed online)', 'stale', 6, (h: ReturnType<typeof house>, ms: number) => h.noPoll(ms)],
] as const) {
  test(`★★★ (b) the hold-deadline notice is owed (its send failed) and the panel ${name}: the record is not dropped on those evaluations, and the notice goes out, once, when the panel answers and the channel is back`, { timeout: 60_000 }, async () => {
    const h = house(`deadline-notice-${key}`);
    try {
      await deadlineNoticeFailing(h);
      await silent(h, at(15, firstMin));                    // three evaluations with nothing from the panel
      assert.ok(h.record(), `★★★ the record is still on file after evaluations in which the panel said nothing\n${h.logs.slice(-6).join('\n')}`);
      assert.deepEqual(h.logs.filter((l) => l.includes(DROPPED)), [], '★★★ and nothing was dropped: the notice is still owed');
      // Every evaluation from here to the next poll began with the panel silent.
      const tried = noticeTries(h);
      await silent(h, at(15, firstMin) + 30_000);
      assert.equal(noticeTries(h), tried, 'no notice is sent on an evaluation in which the panel says nothing: its words are of a panel that answers');
      assert.ok(h.record(), '★★★ still on file');
      assert.deepEqual(h.logs.filter((l) => l.includes(DROPPED)), []);
      assert.deepEqual(h.ours(), [RAISED], 'nothing said meanwhile');
      assert.ok(h.cards.has('shp2-src-err-3'), 'the card is still open: the notice has to close it');

      await h.go(at(15, firstMin + 1), OUT());              // the panel answers again (the slot still unread); the channel still down
      assert.ok(noticeTries(h) > tried, `★★★ the retries did not end with the panel's silence: the notice is tried again (${noticeTries(h) - tried})`);
      assert.deepEqual(noticeFailedLines(h), [NOTICE_FAILED, NOTICE_FAILED_AGAIN(2, 40), NOTICE_FAILED_AGAIN(3, 80)], 'one line for this failed try too');
      assert.ok(h.record());

      h.failing = false;                                    // the channel is back
      await h.go(at(15, firstMin + 2) + 30_000, OUT());     // past the wait after the third failure (80 s)
      const sent = `15:${String(firstMin + 2).padStart(2, '0')} ${ENDED_BARE}`;
      assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, sent], '★★★ the notice goes out, in its own words');
      const end = h.pushes.find((p) => p.title === `Power · ${ENDED_BARE}`)!;
      assert.equal(end.severity, 'resolved', 'it closes the card');
      assert.equal(end.dedupId, 'shp2-src-err-3');
      assert.match(end.body, /Since the add-on restarted at 2:07 PM this alarm has not been raised again/);
      assert.equal(h.cards.has('shp2-src-err-3'), false, '★ the card is closed');
      assert.equal(h.record(), undefined, '★ and the record leaves the file');
      await h.go(at(15, firstMin + 10), OUT());
      assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, sent], 'once');
      assert.equal(h.logs.some((l) => l.includes(DROPPED)), false);
    } finally { h.stop(); }
  });
}

test('★★★ (b) while the hold-deadline notice keeps failing the delivery file is not rewritten: no write of it over fifteen evaluations and four failed sends; delivered, the record leaves the file', { timeout: 60_000 }, async () => {
  const h = house('deadline-notice-no-rewrite');
  // Every atomic replace (write a temp, rename it over) of THIS add-on's notify-state file.
  let writes = 0;
  const realRename = fs.renameSync;
  fs.renameSync = ((from: PathLike, to: PathLike) => { if (String(to) === h.files.notify) writes++; return realRename(from, to); }) as typeof fs.renameSync;
  syncBuiltinESMExports();
  try {
    await raised(h);
    assert.ok(writes >= 1, `control: the count sees the write that put the pushed alarm on file (${writes})`);
    await h.start(at(14, 7), OUT());
    for (const m of [8, 12, 16, 17, 18, 30, 45, 56]) await h.go(at(14, m), OUT());
    assert.deepEqual(h.ours(), [RAISED], 'premise: held to the deadline (14:57), nothing said');
    const onFile = readFileSync(h.files.notify, 'utf8');
    h.failing = true;
    const w0 = writes, e0 = h.evals(), t0 = noticeTries(h);
    for (const [hh, m] of [[14, 58], [14, 59], [15, 0], [15, 1], [15, 2]] as const) await h.go(at(hh, m), OUT());
    const evals = h.evals() - e0, sends = noticeTries(h) - t0;
    assert.ok(evals >= 15, `premise: fifteen evaluations or more since the deadline (${evals})`);
    // v1.220.3 — at the waits of a failed push: the polls of 14:58, 14:59, 15:00 and 15:02 (the wait after the third failure, 80 s, covers 15:01).
    assert.equal(sends, 4, `★ the notice is tried after each wait, not at each evaluation (${sends} sends in ${evals} evaluations)`);
    assert.equal(writes - w0, 0, `★★★ the delivery file was not written while the notice kept failing: nothing in it changed (${writes - w0} writes in ${evals} evaluations)`);
    assert.equal(readFileSync(h.files.notify, 'utf8'), onFile, 'and it holds what it held: the record of the push');
    assert.deepEqual(noticeFailedLines(h), [NOTICE_FAILED, NOTICE_FAILED_AGAIN(2, 40), NOTICE_FAILED_AGAIN(3, 80), NOTICE_FAILED_AGAIN(4, 160)], 'each failed try is said');
    assert.equal(h.logs.some((l) => l.includes(DROPPED)), false);

    h.failing = false;                                      // the channel is back
    const w1 = writes;
    await h.go(at(15, 3), OUT());
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`], 'inside the wait after the fourth failure (160 s from 15:02): not tried yet');
    await h.go(at(15, 5), OUT());
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `15:05 ${ENDED_BARE}`], '★ delivered at the first try after the channel is back');
    assert.equal(h.record(), undefined, '★ and the record is off the file');
    assert.ok(writes - w1 >= 1, `control: the count sees the write that took it off (${writes - w1})`);
    assert.equal(h.cards.size, 0);
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
    h.stop();
  }
});

test('★★ (b) a hold-deadline notice whose send failed is not tried inside the quiet hours (23:00 to 05:00), though the channel is back by then; it is tried again after 05:00', { timeout: 60_000 }, async () => {
  const h = house('deadline-notice-night');
  try {
    await h.start(at(21), OK());
    await h.hold(21, 1, 6, ERR(533));
    assert.deepEqual(h.timed(), [`21:04 ${RAISED}`], 'premise: pushed in the evening');
    await h.start(at(21, 40), OUT());                       // the add-on restarts; the Core has left its slot
    for (const [hh, m] of [[21, 41], [21, 45], [21, 50], [21, 51], [21, 52], [22, 5], [22, 20], [22, 29]] as const) await h.go(at(hh, m), OUT());
    assert.ok(h.logs.some((l) => l.startsWith('notify: orphan resolve HELD — "Energy source error"')), 'premise: held');
    assert.equal(noticeTries(h), 0, 'premise: no notice before the deadline (22:30 = 21:40 + 10 min warm-up + the 40-minute hold of this file)');
    h.failing = true;
    for (const m of [31, 45, 59]) await h.go(at(22, m), OUT());
    const evening = noticeTries(h);
    assert.equal(evening, 3, `premise: tried at the polls of 22:31, 22:45 and 22:59, each after its wait (${evening})`);
    assert.deepEqual(noticeFailedLines(h), [NOTICE_FAILED, NOTICE_FAILED_AGAIN(2, 40), NOTICE_FAILED_AGAIN(3, 80)], 'premise: each failed try is said, the first with when it is tried again');
    assert.ok(h.record(), 'premise: the record is on file');

    await h.go(at(23, 1), OUT());                           // the quiet hours
    const night = noticeTries(h);
    assert.ok(night - evening <= 1, `★★ 23:01: no send of the notice in the quiet hours, but for the one evaluation that was under way at 22:59 (${night - evening})`);
    await h.go(at(23, 30), OUT());
    h.failing = false;                                      // the channel is back at 02:00
    for (const [hh, m] of [[2, 0], [2, 1], [4, 58]] as const) await h.go(at(hh, m, 1), OUT());
    assert.equal(noticeTries(h), night, '★★ no send of the notice is tried between 23:01 and 04:58');
    assert.deepEqual(h.timed(), [`21:04 ${RAISED}`], '★★ and nothing is said at night, though the channel would have taken it');
    assert.ok(h.record(), 'the record waits on file');
    assert.ok(h.cards.has('shp2-src-err-3'));
    assert.equal(h.logs.filter((l) => l.includes('orphan resolve sweep held — quiet hours')).length, 1, 'the sweep says once that it waits for the quiet hours to pass');

    await h.go(at(5, 1, 1), OUT());
    assert.deepEqual(h.timed(), [`21:04 ${RAISED}`, `05:01 ${ENDED_BARE}`], '★★ tried again after 05:00: the notice goes out');
    assert.equal(noticeTries(h), night + 1, 'by the first send made after 05:00');
    const end = h.pushes.find((p) => p.title === `Power · ${ENDED_BARE}`)!;
    assert.equal(end.dedupId, 'shp2-src-err-3');
    assert.match(end.body, /Since the add-on restarted at 9:40 PM this alarm has not been raised again/);
    assert.equal(h.cards.has('shp2-src-err-3'), false);
    assert.equal(h.record(), undefined);
    assert.deepEqual(noticeFailedLines(h), [NOTICE_FAILED, NOTICE_FAILED_AGAIN(2, 40), NOTICE_FAILED_AGAIN(3, 80)], 'the three failed tries of the evening, and no line in the night');
    assert.equal(h.logs.some((l) => l.includes(DROPPED)), false);
  } finally { h.stop(); }
});

test('★★ the rule, pure: an energy-source error ends only on "connected, code 0"', () => {
  const NOW = 1_800_000_000_000;
  const frozen = (id: string, src: unknown[] | undefined, over: Record<string, unknown> = {}) => fallingEdgeFrozenByEvidence({
    id, sourceSn: PANEL, deviceSns: [PANEL], nowMs: NOW,
    devices: { [PANEL]: { online: true, lastUpdated: NOW - 1_000, projection: { kind: 'shp2', backupBatPercent: 60, ...(src ? { sources: src } : {}) }, ...over } },
  });
  const slot = (o: Record<string, unknown>) => [{ slot: 1, isConnected: true, errorCodeNum: 0 }, { slot: 3, ...o }];
  for (const id of ['shp2-src-err-3', `shp2-src-err-3-${PANEL}`]) {
    assert.equal(frozen(id, slot({ isConnected: true, errorCodeNum: 0 })), false, `${id}: connected, code 0: it ended`);
    assert.equal(frozen(id, slot({ isConnected: true, errorCodeNum: 307 })), true, `${id}: another code, inside its debounce`);
    assert.equal(frozen(id, slot({ isConnected: false, errorCodeNum: 0 })), true, `${id}: the Core left the slot`);
    assert.equal(frozen(id, slot({ isConnected: false, disconnectReported: true, errorCodeNum: null })), true, `${id}: reported not connected`);
    assert.equal(frozen(id, slot({ isConnected: true, errorCodeNum: null })), true, `${id}: no code in the body`);
    assert.equal(frozen(id, [{ slot: 1, isConnected: true, errorCodeNum: 0 }]), true, `${id}: the slot is not in the body`);
    assert.equal(frozen(id, slot({ isConnected: true, errorCodeNum: 0 }), { online: false }), true, `${id}: a dark panel is no evidence`);
  }
  // Slot 1's reading says nothing of slot 3, and other ids are not read off the slot table.
  assert.equal(frozen('shp2-src-err-1', slot({ isConnected: false, errorCodeNum: null })), false);
  for (const id of ['shp2-src-hw-3', 'circuit-overload-3', 'shp2-pool-out']) assert.equal(frozen(id, slot({ isConnected: false, errorCodeNum: null })), false, id);
  // A projection with no slot table at all (a hand-built fixture; projectShp2 always lists every slot): the device's evidence decides, as before.
  assert.equal(frozen('shp2-src-err-3', undefined), false);
});

/* ═══════════════ (c) the end was read; only its "Resolved" is owed ═══════════════ */

/** 20:55 start, slot 3 at code 533 from 20:57 (pushed 21:00), read connected with code 0 at 23:20: the alarm ended on that
 *  reading inside the quiet hours, so its "Resolved" is owed until 05:00. */
async function owedSince2320(h: ReturnType<typeof house>) {
  await h.start(at(20, 55), OK());
  await h.hold(20, 57, 59, ERR(533));
  await h.hold(21, 0, 3, ERR(533));
  for (const m of [10, 19]) await h.go(at(23, m), ERR(533)());
  await h.go(at(23, 20), OK());
  assert.deepEqual(h.timed(), [`21:00 ${RAISED}`], 'control: pushed before the quiet hours, and nothing is said of its end inside them');
  assert.equal(h.onScreen(), undefined, 'control: off the screen on the reading "connected, code 0"');
  assert.ok(h.logs.some((l) => l.includes('"shp2-src-err-3" ended in the quiet hours')), h.logs.slice(-6).join('\n'));
  assert.deepEqual([h.record()?.sent, h.record()?.owed], [false, true], 'control: its "Resolved" is on file as owed');
}

for (const dark of [false, true]) {
  test(`★★★ (c) read as cleared at 23:20, the Core out of its slot from 23:40: one "Resolved" at 05:00, the card closed${dark ? ' — Cores dark' : ''}`, { timeout: 60_000 }, async () => {
    const h = house(`owed-slot-out-${dark ? 'dark' : 'lit'}`, !dark);
    try {
      await owedSince2320(h);
      for (const [hh, m, d] of [[23, 40, 0], [23, 41, 0], [2, 0, 1], [4, 59, 1]] as const) await h.go(at(hh, m, d), OUT());
      assert.deepEqual(h.timed(), [`21:00 ${RAISED}`], 'control: 04:59, the quiet hours hold the end');
      assert.ok(h.cards.has('shp2-src-err-3'), 'control: the card is still open');
      await h.go(at(5, 0, 1), OUT());
      assert.deepEqual(h.timed(), [`21:00 ${RAISED}`, `05:00 ${RESOLVED}`], '★★★ 05:00: the end that was read at 23:20 is said, though the slot is not read now');
      assert.equal(h.pushes.at(-1)!.body, 'SHP2 slot 3 reports error code 533 (battery/BMS protection band). The battery unit in that slot reports it itself. EcoFlow\'s public code list does not have this code; the EcoFlow app or EcoFlow support can say what it means.\n\n(condition cleared)');
      assert.equal(h.cards.size, 0, '★ the critical card is closed');
      assert.equal(h.record(), undefined, 'and the debt is off the file');
      for (const [hh, m] of [[5, 1], [5, 31], [6, 1], [9, 0]] as const) await h.go(at(hh, m, 1), OUT());
      assert.deepEqual(h.timed(), [`21:00 ${RAISED}`, `05:00 ${RESOLVED}`], '★ once, and no "Ended … no longer read" after it: the end was read');
    } finally { h.stop(); }
  });
}

test('★★★ (c) the "Resolved" fails to send on the clear reading and the Core leaves its slot a minute later: said as soon as the channel is back', { timeout: 60_000 }, async () => {
  const h = house('owed-send-failed-slot-out');
  try {
    await raised(h);
    h.failing = true;
    await h.go(at(14, 13), OK());                           // connected, code 0: the end, and its send gets HTTP 502
    assert.deepEqual(h.ours(), [RAISED]);
    assert.ok(h.logs.some((l) => l.includes(`send failed for "${RESOLVED}"`)), h.logs.slice(-6).join('\n'));
    assert.deepEqual([h.record()?.sent, h.record()?.owed], [false, true], 'control: the "Resolved" is on file as owed');
    await h.go(at(14, 14), OUT());                          // the channel still down, and the Core out of its slot
    h.failing = false;
    await h.go(at(14, 15), OUT());
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `14:15 ${RESOLVED}`], '★★★ the end was read at 14:13: an unread slot afterwards does not keep the card up');
    assert.equal(h.cards.size, 0);
    assert.equal(h.record(), undefined);
    for (const m of [16, 46, 50]) await h.go(at(14, m), OUT());
    assert.deepEqual(h.timed(), [`14:04 ${RAISED}`, `14:15 ${RESOLVED}`], 'once, and no "Ended … no longer read" after it');
  } finally { h.stop(); }
});

test('★★★ (c) the slot reads its fault again after the end (inside its debounce), then the Core leaves the slot: no "Resolved" at 05:00; the card is closed with "Ended" (v1.220.3)', { timeout: 60_000 }, async () => {
  const h = house('owed-fault-read-again');
  try {
    await owedSince2320(h);
    await h.go(at(23, 50), ERR(533)());
    await h.go(at(23, 51), ERR(533)());
    assert.equal(h.onScreen(), undefined, 'control: two minutes of error, inside the debounce: not raised again');
    for (const [hh, m, d] of [[23, 52, 0], [2, 0, 1], [4, 59, 1]] as const) await h.go(at(hh, m, d), OUT());
    assert.deepEqual(h.timed(), [`21:00 ${RAISED}`], 'nothing is said in the quiet hours');
    assert.ok(h.cards.has('shp2-src-err-3'), 'the card is open through the night');
    assert.deepEqual([h.record()?.sent, h.record()?.owed], [false, true], 'and its end is owed');
    for (const [hh, m, d] of [[5, 0, 1], [5, 1, 1], [5, 31, 1]] as const) await h.go(at(hh, m, d), OUT());
    // v1.220.3 — until then the card stood until a clear reading or a restart. The slot has been unread since 23:52 (over the
    // 30 minutes of a standing alarm's unread end): the debt is closed at 05:00, in words that do not say "Resolved".
    assert.deepEqual(h.timed(), [`21:00 ${RAISED}`, `05:00 ${ENDED}`], '★★★ the last reading of the slot was a fault: nothing says "Resolved" at 05:00 or after; the card is closed with "Ended"');
    assert.match(h.pushes.at(-1)!.body, /its "Resolved" was still to be sent when slot 3 reported an error code again\. Since 11:52 PM the panel has answered without an error code for slot 3/);
    assert.equal(h.cards.size, 0, 'no card is left open');
    assert.equal(h.record(), undefined, 'and the debt is off the file');
    // Back in its slot with code 0 afterwards: nothing more is said.
    await h.go(at(5, 40, 1), OK());
    assert.deepEqual(h.timed(), [`21:00 ${RAISED}`, `05:00 ${ENDED}`], 'once');
    assert.equal(h.cards.size, 0);
  } finally { h.stop(); }
  // v1.220.3 — by day, inside those 30 minutes: the debt is held on the fault. No "Resolved" goes out though the channel
  // is back and the slot is unread (at night the "Ended" above comes first, so the hold is shown here).
  const g = house('owed-fault-read-again-day');
  try {
    await raised(g);
    g.failing = true;
    await g.go(at(14, 13), OK());                           // the end, and its send fails: owed
    await g.go(at(14, 14), ERR(533)());                     // the slot reads its fault again, inside its debounce
    g.failing = false;                                      // the channel is back
    for (const m of [15, 16, 20, 44]) await g.go(at(14, m), OUT()); // the Core out of its slot from 14:15
    assert.deepEqual(g.timed(), [`14:04 ${RAISED}`], '★★★ the last reading of the slot was a fault: no "Resolved" inside the 30 minutes, though the channel is back');
    assert.ok(g.cards.has('shp2-src-err-3'), 'the card is open');
    await g.go(at(14, 46), OUT());
    assert.deepEqual(g.timed(), [`14:04 ${RAISED}`, `14:46 ${ENDED}`], 'closed with "Ended" once the slot has been unread 30 minutes');
  } finally { g.stop(); }
});

test('★★★ (c) the fault read after the end was a blip and the slot reads clear again before the Core leaves it: "Resolved" at 05:00, in the night and by day', { timeout: 90_000 }, async () => {
  const h = house('owed-blip-then-clear');
  try {
    await owedSince2320(h);
    await h.go(at(23, 50), ERR(533)());
    await h.go(at(23, 51), ERR(533)());                     // two minutes of error, inside its debounce
    for (const [hh, m, d] of [[23, 52, 0], [23, 53, 0], [0, 29, 1]] as const) await h.go(at(hh, m, d), OK());
    assert.equal(h.onScreen(), undefined, 'control: the blip was never raised');
    for (const [hh, m, d] of [[0, 30, 1], [2, 0, 1], [4, 59, 1]] as const) await h.go(at(hh, m, d), OUT());
    assert.deepEqual(h.timed(), [`21:00 ${RAISED}`], 'control: nothing is said in the quiet hours');
    await h.go(at(5, 0, 1), OUT());
    await h.go(at(5, 1, 1), OUT());
    assert.deepEqual(h.timed(), [`21:00 ${RAISED}`, `05:00 ${RESOLVED}`], '★★★ a clear is the last reading of the slot again: the fault read in between does not hold the end for good');
    assert.equal(h.cards.size, 0);
    assert.equal(h.record(), undefined);
  } finally { h.stop(); }
  const g = house('owed-blip-then-clear-day');
  try {
    await raised(g);
    g.failing = true;
    await g.go(at(14, 13), OK());                           // the end, and its send fails: owed
    for (const m of [20, 21]) await g.go(at(14, m), ERR(533)());
    for (const m of [22, 23, 30]) await g.go(at(14, m), OK());
    await g.go(at(14, 31), OUT());
    g.failing = false;
    await g.go(at(14, 32), OUT());
    // v1.220.3 — at the first try after the channel is back: the fourth send failed at 14:30, and its wait (160 s) runs to 14:32:40.
    await g.go(at(14, 33), OUT());
    assert.deepEqual(g.timed(), [`14:04 ${RAISED}`, `14:33 ${RESOLVED}`], '★★★ the same by day: said at the first try after the channel is back');
    assert.equal(g.cards.size, 0);
  } finally { g.stop(); }
});

test('★★★ (c) a new episode is raised in the night after the end and then goes unread: no "Resolved" at 05:00, the earlier card is closed with "Ended" (v1.220.3); the digest files the new one as ended unread', { timeout: 60_000 }, async () => {
  const h = house('owed-new-episode-unread');
  try {
    await owedSince2320(h);
    await h.hold(23, 50, 55, ERR(533));                     // in fault again: raised at 23:53, quiet hours, held for the digest
    assert.equal(h.onScreen()?.fault, 'err533', 'control: a new episode stands');
    await h.go(at(0, 29, 1), ERR(533)());
    // Out of its slot from 00:30: the held episode ends unread 30 minutes later, and the slot is still unread at 05:00.
    for (const [hh, m] of [[0, 30], [0, 45], [0, 59], [1, 1], [1, 2], [4, 59], [5, 0], [5, 1]] as const) await h.go(at(hh, m, 1), OUT());
    // v1.220.3 — the slot has been unread since 00:30: the card of the 21:00 alarm is closed at 05:00, with "Ended".
    assert.deepEqual(h.timed(), [`21:00 ${RAISED}`, `05:00 ${ENDED}`], '★★★ 05:00: the last reading of the slot was a fault, and nothing says "Resolved"');
    assert.match(h.pushes.at(-1)!.body, /Since 12:30 AM the panel has answered without an error code for slot 3/);
    await h.go(at(6, 0, 1) + 20_000, OUT());
    await h.go(at(6, 1, 1), OUT());
    const digest = h.pushes.find((p) => p.title.includes('Morning digest'));
    assert.ok(digest, `the 06:00 digest is sent\n${h.titles().join('\n')}`);
    assert.match(digest.body, /Energy source error \(Smart Home Panel 2\) — fired 23:53, then at 01:01 Ended: Energy source error no longer read/, '★ the night\'s episode is filed as ended unread');
    assert.deepEqual(h.timed(), [`21:00 ${RAISED}`, `05:00 ${ENDED}`], '★★★ and no "Resolved" contradicts that line the same morning');
    assert.equal(h.record(), undefined, 'the debt of the 21:00 push is off the file');
    // Back in its slot with code 0 afterwards: nothing more is said.
    await h.go(at(6, 10, 1), OK());
    assert.deepEqual(h.timed(), [`21:00 ${RAISED}`, `05:00 ${ENDED}`], 'once');
    assert.equal(h.cards.size, 0);
    assert.equal(h.record(), undefined);
  } finally { h.stop(); }
});

test('★★ (c) a dark panel at 05:00 still holds the owed "Resolved": its silence is no reading, and the end is said when it answers', { timeout: 60_000 }, async () => {
  const h = house('owed-dark-panel');
  try {
    await owedSince2320(h);
    for (const [hh, m, d] of [[23, 40, 0], [2, 0, 1], [4, 59, 1], [5, 0, 1], [5, 5, 1], [5, 10, 1]] as const) await h.dark(at(hh, m, d));
    assert.deepEqual(h.timed(), [`21:00 ${RAISED}`], '★ 05:10: the panel has been offline since 23:40, and nothing is said on no evidence');
    assert.ok(h.cards.has('shp2-src-err-3'));
    await h.go(at(5, 11, 1), OUT());                        // it answers again, the Core not in its slot
    assert.deepEqual(h.timed(), [`21:00 ${RAISED}`, `05:11 ${RESOLVED}`], 'no fault was read since 23:20: the end that was read is said');
    assert.equal(h.cards.size, 0);
  } finally { h.stop(); }
});

/* ═══════════ (d) a Core's inverter error code: an owed "Resolved" and a new code ═══════════ */

const CORE_ERR = `dpu-err-${CORES[0]}`;
const INV_RAISED = '[Critical] Inverter error code — Core 1';
const INV_RESOLVED = 'Resolved: Inverter error code — Core 1';
const INV = 'Inverter error code';

/** 20:00 start, Core 1 at system error code 100 from 21:00 (pushed 21:03), code 0 at 01:00: ended in the quiet hours, its
 *  "Resolved" owed until 05:00. */
async function coreOwedSince0100(h: ReturnType<typeof house>) {
  h.core = 0;
  await h.start(at(20), OK());
  h.core = 100;
  await h.hold(21, 0, 5, OK);
  assert.deepEqual(h.timed(INV), [`21:03 ${INV_RAISED}`], 'control: pushed once the code has stood three minutes');
  for (const [hh, m, d] of [[22, 0, 0], [23, 30, 0], [0, 30, 1]] as const) await h.go(at(hh, m, d), OK());
  h.core = 0;
  for (const [hh, m] of [[1, 0], [1, 1], [3, 0], [4, 57]] as const) await h.go(at(hh, m, 1), OK());
  assert.equal(h.onScreen(CORE_ERR), undefined, 'control: off the screen on the reading of code 0');
  assert.deepEqual([h.record(CORE_ERR)?.sent, h.record(CORE_ERR)?.owed], [false, true], 'control: its "Resolved" is on file as owed');
  assert.deepEqual(h.timed(INV), [`21:03 ${INV_RAISED}`], 'control: nothing is said in the quiet hours');
}

test('★★★ (d) owed since 01:00, a new code from 04:58: no "Resolved … (condition cleared)" at 05:00; the critical takes the card over at 05:01', { timeout: 60_000 }, async () => {
  const h = house('core-owed-new-code');
  try {
    await coreOwedSince0100(h);
    h.core = 77;
    await h.go(at(4, 58, 1), OK());
    await h.go(at(4, 59, 1), OK());
    await h.go(at(5, 0, 1), OK());
    assert.equal(h.onScreen(CORE_ERR), undefined, 'control: 05:00, the new code is two minutes old, inside its debounce');
    assert.deepEqual(h.timed(INV), [`21:03 ${INV_RAISED}`], '★★★ 05:00: nothing says "Resolved" of a Core that reads an error code now');
    assert.ok(h.cards.has(CORE_ERR), 'the card stays open');
    await h.go(at(5, 1, 1), OK());
    assert.equal(h.onScreen(CORE_ERR)?.fault, 'err77', 'three minutes of the new code: raised');
    assert.deepEqual(h.timed(INV), [`21:03 ${INV_RAISED}`, `05:01 ${INV_RAISED}`], '★★★ 05:01: the new critical is pushed onto the same card, and no "Resolved" came before it');
    assert.match(h.pushes.at(-1)!.body, /^Core 1 reports system error code 77\./);
    assert.equal(h.pushes.at(-1)!.dedupId, CORE_ERR);
    assert.deepEqual([h.record(CORE_ERR)?.sent, h.record(CORE_ERR)?.owed], [true, undefined], 'the record on file is the new push, no debt beside it');
    // One end closes it: the new code clears by day.
    await h.go(at(5, 2, 1), OK());
    h.core = 0;
    await h.go(at(5, 10, 1), OK());
    assert.deepEqual(h.timed(INV), [`21:03 ${INV_RAISED}`, `05:01 ${INV_RAISED}`, `05:10 ${INV_RESOLVED}`], '★ one "Resolved", when the Core reads code 0');
    assert.match(h.pushes.at(-1)!.body, /^Core 1 reports system error code 77\. .*what it means\.\n\n\(condition cleared\)$/, 'and it names the code that ended');
    assert.equal(h.cards.has(CORE_ERR), false);
    await h.go(at(5, 11, 1), OK());
    assert.equal(h.timed(INV).length, 3, 'once');
  } finally { h.stop(); }
});

test('★★ (d) the 04:58 code is a blip that reads 0 again at 05:00: the owed "Resolved" goes out at 05:00, once', { timeout: 60_000 }, async () => {
  const h = house('core-owed-blip');
  try {
    await coreOwedSince0100(h);
    h.core = 77;
    await h.go(at(4, 58, 1), OK());
    await h.go(at(4, 59, 1), OK());
    h.core = 0;
    await h.go(at(5, 0, 1), OK());
    assert.deepEqual(h.timed(INV), [`21:03 ${INV_RAISED}`, `05:00 ${INV_RESOLVED}`], '★ the Core reads code 0 at 05:00: the debt is paid then, not held by a code that is gone');
    assert.equal(h.pushes.at(-1)!.body, 'Core 1 reports system error code 100. EcoFlow\'s public code list does not have this code; the EcoFlow app or EcoFlow support can say what it means.\n\n(condition cleared)');
    assert.equal(h.cards.has(CORE_ERR), false);
    assert.equal(h.record(CORE_ERR), undefined);
    for (const m of [1, 2, 10]) await h.go(at(5, m, 1), OK());
    assert.equal(h.timed(INV).length, 2, 'once');
  } finally { h.stop(); }
});

test('★★★ (d) across a restart: the boot sweep does not say "Resolved: Inverter error code" while the Core reports a code two minutes old; the critical is raised a minute later, on the same card', { timeout: 60_000 }, async () => {
  /** Pushed at 14:04, restarted at 14:07 with the Core reading code 0. The boot sweep first runs ten minutes after the start. */
  const restarted = async (h: ReturnType<typeof house>) => {
    h.core = 0;
    await h.start(at(14), OK());
    h.core = 100;
    await h.hold(14, 1, 6, OK);
    assert.deepEqual(h.timed(INV), [`14:04 ${INV_RAISED}`], 'control: pushed, its record delivered');
    assert.equal(h.record(CORE_ERR)?.sent, true);
    h.core = 0;
    await h.start(at(14, 7), OK());
    for (const m of [8, 12, 14]) await h.go(at(14, m), OK());
    assert.deepEqual(h.timed(INV), [`14:04 ${INV_RAISED}`], 'control: nothing before the sweep');
  };
  const h = house('core-sweep-new-code');
  try {
    await restarted(h);
    h.core = 77;                                            // a new code, first read at 14:15
    for (const m of [15, 16, 17]) await h.go(at(14, m), OK());
    await h.go(at(14, 17) + 30_000, OK());                  // the sweep has run by now: due at 14:17, ten minutes after the start
    assert.equal(h.onScreen(CORE_ERR), undefined, 'control: 14:17:30, the code is inside its three-minute debounce');
    assert.deepEqual(h.timed(INV), [`14:04 ${INV_RAISED}`], '★★★ the sweep of 14:17 says no "Resolved" of a Core that reads an error code now');
    assert.ok(h.logs.some((l) => l.startsWith('notify: orphan resolve HELD — "Inverter error code" (its Core reports an error code that is not raised yet; not a recovery)')), h.logs.filter((l) => l.includes('orphan')).join('\n'));
    assert.equal(h.record(CORE_ERR)?.sent, true, 'its record is kept');
    await h.go(at(14, 18), OK());
    assert.equal(h.onScreen(CORE_ERR)?.fault, 'err77', '★ 14:18: three minutes of the code, the critical is on screen');
    await h.go(at(14, 19), OK());
    assert.deepEqual(h.timed(INV), [`14:04 ${INV_RAISED}`], '★★★ no "Resolved" and no second push: the card of 14:04 stands for this alarm');
    assert.ok(h.cards.has(CORE_ERR));
    // And its end closes that card.
    h.core = 0;
    await h.go(at(14, 30), OK());
    assert.deepEqual(h.timed(INV), [`14:04 ${INV_RAISED}`, `14:30 ${INV_RESOLVED}`], 'the reading of code 0 ends it, once');
    assert.equal(h.cards.has(CORE_ERR), false);
  } finally { h.stop(); }
  // Control: the same restart with the Core reading code 0 throughout. The sweep's "Resolved" goes out at 14:17.
  const g = house('core-sweep-clear');
  try {
    await restarted(g);
    for (const m of [15, 16, 17]) await g.go(at(14, m), OK());
    await g.go(at(14, 17) + 30_000, OK());
    await g.go(at(14, 18), OK());
    assert.deepEqual(g.timed(INV), [`14:04 ${INV_RAISED}`, '14:17 Resolved: Inverter error code'], 'a Core that reads code 0 is resolved by the sweep as before, once');
    assert.equal(g.pushes.at(-1)!.body, 'Inverter error code\n\n(condition cleared while the add-on was restarting)');
    assert.equal(g.cards.has(CORE_ERR), false);
  } finally { g.stop(); }
});
