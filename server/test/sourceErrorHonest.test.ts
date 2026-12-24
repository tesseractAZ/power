/**
 * shp2-src-err-<slot> (critical) through the REAL SnapshotStore and the REAL alert monitor, on a clock the test sets.
 * The panel's REST bodies are the only input: the store's per-slot onset clock, computeAlerts and the monitor all run.
 *
 *   (a) a change of error code is not an end: no "Resolved", no second push, the alarm never leaves the screen;
 *   (b) a Core that leaves its slot (or a body without the slot's code) is not a repair: no "Resolved"; the entry ends
 *       after SRC_ERR_UNREAD_END_MS with a notice that says the reading was lost.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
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
let offset = 0;
Date.now = () => realNow() + offset;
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

/** One add-on on its own state files. `coresOnline` false: the three Cores are listed OFFLINE (dark) throughout. */
function house(name: string, coresOnline = true) {
  const dir = mkdtempSync(join(tmp, `${name}-`));
  const files = { notify: join(dir, 'n.json'), digest: join(dir, 'd.json'), cleared: join(dir, 'c.json'), onset: join(dir, 'o.json') };
  const pushes: Array<{ title: string; body: string; severity: string; dedupId: string }> = [];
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
  const feed = (ms: number, q: Record<string, unknown>) => { offset = ms - realNow(); notePollOk(Date.now()); list(); store.setDeviceQuota(PANEL, q, 'rest'); };
  const h = {
    pushes, logs, cards, files, feed,
    /** The push channel refuses every send while true. */
    failing: false,
    /** (Re)start the add-on at `ms` with one panel body. */
    start: async (ms: number, q: Record<string, unknown>) => {
      mon?.stop();
      Object.assign(process.env, { NOTIFY_STATE_PATH: files.notify, DIGEST_STATE_PATH: files.digest, CLEARED_LOG_PATH: files.cleared, ALERT_ONSET_PATH: files.onset });
      offset = ms - realNow(); notePollOk(Date.now());
      store = new SnapshotStore({ poolOutPath: null, poolEventsDir: null });
      list(); store.setDeviceQuota(PANEL, q, 'rest'); store.markFirstPollSettled();
      mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m: string) => logs.push(m), (m: string) => logs.push(m), {
        analytics: { report: async (n: string) => (n === 'alarmForecast' ? null : []) } as never,
        stormPrep: async () => [], captureLrFeatures: (async () => null) as never,
        send: (async (_c: unknown, m: { title: string; body: string; severity: string; dedupId: string }) => {
          if (h.failing) throw new Error('HTTP 502');
          pushes.push({ ...m });
          if (m.severity === 'resolved') cards.delete(m.dedupId); else if (m.dedupId !== 'digest') cards.add(m.dedupId);
        }) as never,
      });
      await passes(3);
    },
    /** One poll at `ms` with the PANEL listed offline and no body from it. */
    dark: async (ms: number) => {
      offset = ms - realNow(); notePollOk(Date.now());
      store.setDeviceList([{ sn: PANEL, productName: 'Smart Home Panel 2', deviceName: 'Smart Home Panel 2', online: 0 },
        ...CORES.map((sn, i) => ({ sn, productName: 'DELTA Pro Ultra', deviceName: `Core ${i + 1}`, online: coresOnline ? 1 : 0 }))]);
      await passes(3);
    },
    /** One poll at `ms`: the device list, one panel body, three evaluations. */
    go: async (ms: number, q: Record<string, unknown>) => { feed(ms, q); await passes(3); },
    /** A poll a minute from h:m0 to h:m1, each followed by `each` (if given). */
    hold: async (hh: number, m0: number, m1: number, q: () => Record<string, unknown>, each?: (m: number) => void) => {
      for (let m = m0; m <= m1; m++) { await h.go(at(hh, m), q()); each?.(m); }
    },
    onScreen: () => ((store.get().alerts ?? []) as Array<{ id: string; fault?: string; detail: string }>).find((a) => a.id === 'shp2-src-err-3'),
    titles: () => pushes.map((p) => p.title.replace('Power · ', '')),
    ours: () => pushes.filter((p) => p.title.includes('Energy source error')).map((p) => p.title.replace('Power · ', '')),
    record: () => (existsSync(files.notify) ? (JSON.parse(readFileSync(files.notify, 'utf8')) as Record<string, unknown>)['shp2-src-err-3'] : undefined),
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
