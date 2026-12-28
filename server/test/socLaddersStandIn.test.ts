/**
 * v1.221.0 — THE SoC LADDERS BESIDE A KEPT PANEL FIGURE (src/socLadders.ts): what a ladder is fed, what it then says,
 * what it keeps between ticks and across a restart.
 *
 * Driven through the production glue (startSocLadders) by store ticks whose device map is written here, field by
 * field, so each bound of the rule is met on an exact tick: the panel's pool stamp (DeviceSnapshot.poolRead), each
 * Core's stream (DeviceSnapshot.stream) and the ladders' clock are this file's. The rule itself, pure:
 * test/ladderFeed.test.ts. The same on the real store, whose stamps these are: test/ladderStandInOutage.test.ts.
 * Serials are made up.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import {
  socLadderHarness, settle, panel, core, persistedAt, HOUSE, GARAGE, C1, C2, C5, C9,
  type SocLadderHarnessOptions,
} from './helpers/socLadderHarness.js';
import { socAlarmMessage, socAlarmMessageEs, socAlarmAdvisory, BATTERY_SOC_THRESHOLDS } from '../src/batterySocAlarm.js';
import { holdKey, toldBesides, announcedAs } from '../src/socLadders.js';
import { LADDER_PANEL_KEPT_MS, STAND_IN_CONFIRM_MS, readsStandIn } from '../src/ladderFeed.js';
import type { LadderFeed } from '../src/ladderFeed.js';
import type { AlarmPriority } from '../src/alertPriority.js';

type Any = any;
const SEC = 1000;
const MIN = 60 * SEC;
const CORES = [C1, C2, C5];
const say = (pct: number, name?: string): string => socAlarmMessage(BATTERY_SOC_THRESHOLDS.find((t) => t.pct === pct)!, name);
/** The line of a reading that speaks at a MEDIUM rung's priority and has crossed `pct` (socGridDispatch.ts spokenCrossing). */
const medium = (pct: number, name?: string): string => socAlarmMessage({ pct, priority: 'medium' }, name);

/** The harness, with this file's view of its clock (it starts at 1,000,000 ms and moves only when told). */
function world(t: TestContext, o: SocLadderHarnessOptions = {}) {
  const h = socLadderHarness(t, { hydrated: true, ...o });
  let clock = 1_000_000;
  /** A Core read on its own stream now: its projection at `shown`, its stream's present run carrying `sent`. */
  const live = (sn: string, sent: number, shown = sent): Any => ({
    ...core(sn, shown),
    stream: { lastAtMs: clock, soc: { pct: sent, atMs: clock } },
  });
  /** A Core listed online whose REST body shows `shown`, and whose stream is not heard. */
  const rest = (sn: string, shown: number): Any => core(sn, shown);
  /** The house panel showing `pct`: `readAgoMs` since the body that brought it (undefined: no stamp in this process). */
  const housePanel = (pct: number | null, readAgoMs?: number, cores = CORES): Any => ({
    ...panel(HOUSE, 'House Panel', cores, pct),
    ...(readAgoMs != null && pct != null ? { poolRead: { pct, atMs: clock - readAgoMs } } : {}),
  });
  const tick = async (devices: Record<string, Any>): Promise<LadderFeed | null> => {
    h.store.change(devices);
    await settle();
    return h.ladders.feedOf(HOUSE);
  };
  const advance = (ms: number): void => { clock += ms; h.advanceClock(ms); };
  /** The house pool: its panel and its three Cores, every Core read on its stream at `cores` percent. */
  const pool = (p: Any, cores: number | null, shown = cores): Record<string, Any> => ({
    [HOUSE]: p,
    ...Object.fromEntries(CORES.map((sn) => [sn, cores == null ? rest(sn, shown ?? 50) : live(sn, cores, shown ?? cores)])),
  });
  /** The Cores read complete at `cores` percent for ninety seconds beside the panel `p()`: three ticks, 45 s apart.
   *  Returns the feed of the last. A minute first, so the readings of before have left the window. */
  const stand = async (p: () => Any, cores: number): Promise<LadderFeed | null> => {
    advance(MIN);
    await tick(pool(p(), cores));
    advance(45 * SEC);
    await tick(pool(p(), cores));
    advance(45 * SEC);
    return tick(pool(p(), cores));
  };
  return { h, live, rest, housePanel, tick, advance, pool, stand, now: () => clock };
}

// ─── What the ladder is fed, and what it then says ──────────────────────────────────────────────────────────────────

test('★★★ a panel that keeps 80 % while its Cores fall: the ladder follows the Cores through 50, 40, 30 and 20 %; fed the kept figure alone it said nothing', async (t) => {
  const w = world(t);
  // The panel reports 80 %: the first reading arms the ladder in silence.
  assert.deepEqual(await w.tick(w.pool(w.housePanel(80, 0), 80)), { soc: 80, reads: 'panel', kept: 80, readAtMs: w.now(), standIn: null, restored: false });
  // Ten minutes with no new body: the figure is only kept. The Cores, each on its own stream, read 49 %.
  w.advance(LADDER_PANEL_KEPT_MS);
  const kept = () => w.housePanel(80, w.now() - 1_000_000);
  assert.equal((await w.stand(kept, 49))?.soc, 49);
  assert.deepEqual(w.h.messages(), [say(50)], '80 → 49 in one reading: the engine does not hold a stand-in back as an implausible drop');
  assert.equal((await w.stand(kept, 39))?.soc, 39);
  assert.equal((await w.stand(kept, 29))?.soc, 29);
  const f = await w.stand(kept, 19);
  assert.deepEqual(f, { soc: 19, reads: 'cores-below', kept: 80, standIn: { pct: 19, atMs: w.now(), beside: 80, of: HOUSE }, restored: false });
  assert.deepEqual(w.h.messages(), [say(50), say(40), say(30), say(20)], 'each rung once, at its own crossing');
  assert.deepEqual(w.h.announced.map((a) => a.priority), ['low', 'low', 'low', 'medium']);
});

test('★★★ control: with no Core heard on its own stream the ladder is fed the kept figure on every tick, exactly as before, whatever the Cores\' REST bodies show', async (t) => {
  const w = world(t);
  await w.tick(w.pool(w.housePanel(80, 0), null, 80));
  w.advance(LADDER_PANEL_KEPT_MS);
  // Listed online, their bodies at 19 %: a body the cloud serves again cannot be told from a reading.
  for (let i = 0; i < 6; i++) {
    w.advance(MIN);
    assert.deepEqual(await w.tick(w.pool(w.housePanel(80, w.now() - 1_000_000), null, 19)), { soc: 80, reads: 'kept', kept: 80, standIn: null, restored: false });
  }
  assert.deepEqual(w.h.messages(), []);
});

test('★★★ one Core of the three not read (silent, or its body two points from its stream): no mean is read, and nothing is spoken', async (t) => {
  const w = world(t);
  await w.tick(w.pool(w.housePanel(80, 0), 80));
  w.advance(LADDER_PANEL_KEPT_MS);
  const kept = () => w.housePanel(80, w.now() - 1_000_000);
  for (const third of [(): Any => w.rest(C5, 9), (): Any => w.live(C5, 9, 11), (): Any => ({ ...w.live(C5, 9), online: false })]) {
    for (let i = 0; i < 4; i++) {
      w.advance(45 * SEC);
      const f = await w.tick({ [HOUSE]: kept(), [C1]: w.live(C1, 9), [C2]: w.live(C2, 9), [C5]: third() });
      assert.equal(f?.reads, 'kept');
      assert.equal(f?.soc, 80);
    }
  }
  assert.deepEqual(w.h.messages(), [], 'two Cores at 9 % are not the pool');
});

test('★★★ the Cores are watched while the panel still reports: when its figure is first only kept, the ninety seconds are already behind the stand-in', async (t) => {
  const w = world(t);
  await w.tick(w.pool(w.housePanel(52, 0), 52));
  // The panel's last new body is the one above. For ten minutes its figure is read ALONE, whatever the Cores read.
  for (let i = 1; i < 20; i++) {
    w.advance(30 * SEC);
    const f = await w.tick(w.pool(w.housePanel(52, i * 30 * SEC), 47));
    if (i * 30 * SEC < LADDER_PANEL_KEPT_MS) assert.deepEqual(f, { soc: 52, reads: 'panel', kept: 52, readAtMs: 1_000_000, standIn: null, restored: false }, `at ${i * 30} s`);
  }
  assert.deepEqual(w.h.messages(), [], '9 min 30 s: a few missed or replayed polls change nothing');
  w.advance(30 * SEC);
  const f = await w.tick(w.pool(w.housePanel(52, LADDER_PANEL_KEPT_MS), 47));
  assert.equal(f?.reads, 'cores-below', 'on the very tick the figure is first only kept');
  assert.deepEqual(w.h.messages(), [say(50)]);
});

test('★★★ ninety seconds: a mean of the Cores drives the ladder only once it has stood that long, and one low reading among true ones never does', async (t) => {
  const w = world(t);
  await w.tick(w.pool(w.housePanel(52, 0), null, 52));
  w.advance(LADDER_PANEL_KEPT_MS);
  const kept = () => w.housePanel(52, w.now() - 1_000_000);
  // The Cores' streams are first heard now, at 47 %.
  assert.equal((await w.tick(w.pool(kept(), 47)))?.reads, 'kept', 'read complete for the first time: not a stand-in yet');
  w.advance(STAND_IN_CONFIRM_MS - 1);
  assert.equal((await w.tick(w.pool(kept(), 47)))?.reads, 'kept', 'one millisecond short of ninety seconds');
  assert.deepEqual(w.h.messages(), []);
  w.advance(1);
  assert.equal((await w.tick(w.pool(kept(), 47)))?.soc, 47);
  assert.deepEqual(w.h.messages(), [say(50)]);
  // One reading of 9 % among them (a Core's stream sent a wrong percent once): the true readings of the last ninety
  // seconds stand above it.
  w.advance(20 * SEC);
  assert.equal((await w.tick(w.pool(kept(), 9)))?.soc, 47);
  w.advance(20 * SEC);
  assert.equal((await w.tick(w.pool(kept(), 47)))?.soc, 47);
  assert.deepEqual(w.h.messages(), [say(50)], 'no critical for a pool at 47 %');
});

test('★★★ between complete readings the ladder holds the last stand-in, and reading the Cores again at the same level repeats no rung', async (t) => {
  const w = world(t);
  await w.tick(w.pool(w.housePanel(80, 0), 80));
  w.advance(LADDER_PANEL_KEPT_MS);
  const kept = () => w.housePanel(80, w.now() - 1_000_000);
  await w.stand(kept, 39);
  assert.deepEqual(w.h.messages(), [say(40)]);
  const at = w.now();
  // One Core's stream goes quiet: no complete mean. The ladder does not go back up to 80 % (which would re-arm 50 and
  // 40 and speak 40 a second time when the Cores are next read).
  for (let i = 0; i < 12; i++) {
    w.advance(MIN);
    const f = await w.tick({ [HOUSE]: kept(), [C1]: w.live(C1, 39), [C2]: w.live(C2, 39), [C5]: w.rest(C5, 39) });
    assert.deepEqual(f, { soc: 39, reads: 'held-below', kept: 80, standIn: { pct: 39, atMs: at, beside: 80, of: HOUSE }, restored: false });
  }
  await w.stand(kept, 39);
  assert.deepEqual(w.h.messages(), [say(40)], 'once');
  // A new body from the panel ends it: the panel's own figure is read alone again, and the hold is dropped.
  w.advance(MIN);
  assert.deepEqual(await w.tick(w.pool(w.housePanel(41, 0), 39)), { soc: 41, reads: 'panel', kept: 41, readAtMs: w.now(), standIn: null, restored: false });
});

test('★★★ DOWN only once it has stood, UP at once: a held stand-in follows a complete reading above it on the tick it is read, and a critical is no longer owed for a rung the pool has left', async (t) => {
  let backstopping = true;
  const w = world(t, { grid: () => ({ backstopping, importLive: true }) });
  await w.tick(w.pool(w.housePanel(30, 0), 30));
  w.advance(LADDER_PANEL_KEPT_MS);
  const kept = () => w.housePanel(30, w.now() - 1_000_000);
  // On the grid the Cores fall to 9 %: a medium alarm at 10 %, whose critical is on record.
  await w.stand(kept, 9);
  assert.deepEqual(w.h.messages(), [medium(10)]);
  assert.deepEqual([...w.h.ladders.houseDowngraded.keys()], [10]);
  // The pool recharges. The Cores are read complete on one tick in three, never for ninety seconds together.
  const partial = (pct: number): Record<string, Any> => ({ [HOUSE]: kept(), [C1]: w.live(C1, pct), [C2]: w.live(C2, pct), [C5]: w.rest(C5, pct) });
  const fed: Array<number | null | undefined> = [];
  for (const pct of [11, 13, 16]) {
    w.advance(20 * SEC);
    fed.push((await w.tick(partial(pct)))?.soc);
    w.advance(20 * SEC);
    const f = await w.tick(w.pool(kept(), pct));
    fed.push(f?.soc);
    assert.equal(f?.reads, 'cores-below', 'read on this tick, not held');
    w.advance(20 * SEC);
    fed.push((await w.tick(partial(pct)))?.soc);
  }
  assert.deepEqual(fed, [9, 11, 11, 11, 13, 13, 13, 16, 16], 'up on the tick of each complete reading; held between them');
  assert.equal(w.h.ladders.houseDowngraded.size, 0, 'at 12 % the 10 % rung re-armed, and its record went with it');
  // A complete reading BELOW what is held has not stood: one tick of it lowers nothing.
  w.advance(20 * SEC);
  assert.equal((await w.tick(w.pool(kept(), 3)))?.soc, 16);
  w.advance(20 * SEC);
  await w.tick(partial(16));
  // The grid drops: no critical for a pool that has left the band.
  backstopping = false;
  w.advance(20 * SEC);
  await w.tick(partial(16));
  assert.deepEqual(w.h.messages(), [medium(10)], 'nothing more: held at 9 %, "Critical alarm … 10 percent" was spoken here');
});

test('★★★ through ticks with NO panel figure the ladder is fed the fallback of before and what it holds waits; a fallback mean two points above it drops it', async (t) => {
  const w = world(t);
  await w.tick(w.pool(w.housePanel(40, 0), 40));
  w.advance(LADDER_PANEL_KEPT_MS);
  const kept = () => w.housePanel(40, w.now() - 1_000_000);
  await w.stand(kept, 19);
  assert.deepEqual(w.h.messages(), [say(20)]);
  const at = w.now();
  // The panel's body arrives without its pool figures: the mean of its Cores listed online is fed, as before.
  w.advance(MIN);
  assert.deepEqual(await w.tick(w.pool(w.housePanel(null), null, 20.9)), { soc: 20.9, reads: 'cores', kept: null, standIn: { pct: 19, atMs: at, beside: 40, of: HOUSE }, restored: false });
  // That mean is what the version before was fed on this tick, and it crossed 30 %: said now as it was then.
  assert.deepEqual(w.h.messages(), [say(20), say(30)]);
  // Its kept figure is back: the ladder is on what it held, and nothing is spoken a second time.
  w.advance(MIN);
  assert.equal((await w.tick(w.pool(kept(), null, 20.9)))?.soc, 19);
  assert.deepEqual(w.h.messages(), [say(20), say(30)]);
  // No figure again, and the Cores listed online read 21 %: two points above what is held. A newer reading says the
  // pool has risen, and the stand-in is dropped: the kept figure is read alone when it returns.
  w.advance(MIN);
  assert.deepEqual(await w.tick(w.pool(w.housePanel(null), null, 21)), { soc: 21, reads: 'cores', kept: null, standIn: null, restored: false });
  w.advance(MIN);
  assert.deepEqual(await w.tick(w.pool(kept(), null, 21)), { soc: 40, reads: 'kept', kept: 40, standIn: null, restored: false });
});

// ─── Which rung a reading speaks ────────────────────────────────────────────────────────────────────────────────────

test('★★★ on the grid, a stand-in reading that crosses 20, 15 and 10 % at once speaks ONE line, a MEDIUM alarm at 10 %; the panel\'s own figure speaks its deepest rung, the advisory, as before', async (t) => {
  const grid = () => ({ backstopping: true, importLive: true });
  await t.test('the stand-in', async (st) => {
    const w = world(st, { grid });
    await w.tick(w.pool(w.housePanel(22, 0), 22));
    w.advance(LADDER_PANEL_KEPT_MS);
    await w.stand(() => w.housePanel(22, w.now() - 1_000_000), 9);
    // Read rung by rung, the same fall speaks the medium alarms on its way: a reading that arrives far below a kept
    // figure must not swallow them into one low-priority advisory. One line, so that speakers out of reach for a
    // minute, for which the broadcast keeps one retry, cannot lose the alarm and play the advisory.
    assert.deepEqual(w.h.announced, [{ priority: 'medium', message: medium(10) }]);
    assert.deepEqual(w.h.messagesEs(), [socAlarmMessageEs({ pct: 10, priority: 'medium' })]);
    assert.deepEqual([...w.h.ladders.houseDowngraded], [[10, 'critical']]);
  });
  await t.test('control: the panel\'s own figure crossing the same rungs in one reading', async (st) => {
    const p = world(st, { grid });
    await p.tick(p.pool(p.housePanel(22, 0), 22));
    p.advance(MIN);
    await p.tick(p.pool(p.housePanel(9, 0), 9));
    assert.deepEqual(p.h.announced, [{ priority: 'low', message: socAlarmAdvisory(10, undefined, true) }]);
  });
});

test('★★★ a reading speaks at the priority of the deepest rung that is SWITCHED ON, and names the deepest rung it crossed: with the low priority off, 20, 15 and 10 % crossed on the grid are a medium alarm at 10 %, not nothing', async (t) => {
  const o = { grid: () => ({ backstopping: true }), isPriorityEnabled: (p: AlarmPriority) => p !== 'low' };
  await t.test('the panel\'s own figure (the rule is every reading\'s)', async (st) => {
    const p = world(st, o);
    await p.tick(p.pool(p.housePanel(22, 0), 22));
    p.advance(MIN);
    await p.tick(p.pool(p.housePanel(9, 0), 9));
    assert.deepEqual(p.h.announced, [{ priority: 'medium', message: medium(10) }]);
    assert.deepEqual([...p.h.ladders.houseDowngraded], [[10, 'critical']], 'the 10 % critical is on record all the same');
  });
  await t.test('a stand-in reading: the same line', async (st) => {
    const w = world(st, o);
    await w.tick(w.pool(w.housePanel(22, 0), 22));
    w.advance(LADDER_PANEL_KEPT_MS);
    await w.stand(() => w.housePanel(22, w.now() - 1_000_000), 9);
    assert.deepEqual(w.h.announced, [{ priority: 'medium', message: medium(10) }]);
  });
  await t.test('the critical priority off, the grid down, 28 → 3 % in one reading: "at 4 percent", never "at 15 percent"', async (st) => {
    const p = world(st, { isPriorityEnabled: (x: AlarmPriority) => x !== 'critical' });
    await p.tick(p.pool(p.housePanel(28, 0), 28));
    p.advance(MIN);
    await p.tick(p.pool(p.housePanel(3, 0), 3));
    assert.deepEqual(p.h.announced, [{ priority: 'medium', message: medium(4) }]);
  });
});

/** Every reading that crosses rungs, against the same fall read rung by rung: the toggles, the grid, the kept figure, the
 *  figure read. One line where the fall would have spoken any; its percent the deepest rung crossed; its priority the
 *  highest of the fall's lines for a stand-in reading, the last one's for the panel's own. */
test('★★ every toggle, grid and fall: one line, naming the deepest rung crossed, at a priority the same fall read rung by rung speaks at', async (t) => {
  const PRIORITIES: AlarmPriority[] = ['low', 'medium', 'high', 'critical'];
  const rank = (p: AlarmPriority): number => PRIORITIES.indexOf(p);
  for (const backstopping of [true, false]) {
    for (let mask = 0; mask < 16; mask++) {
      const on = (p: AlarmPriority): boolean => (mask & (1 << rank(p))) !== 0;
      await t.test(`grid ${backstopping ? 'up' : 'down'}, on: ${PRIORITIES.filter(on).join(' ') || 'none'}`, async (st) => {
        for (const [from, to] of [[60, 41], [45, 31], [33, 14], [22, 9], [22, 3], [12, 1]] as const) {
          // The fall, rung by rung: what each rung is announced at.
          const lines = BATTERY_SOC_THRESHOLDS.filter((x) => from > x.pct && to <= x.pct)
            .map((x) => ({ pct: x.pct, priority: backstopping && x.priority === 'critical' ? 'low' as AlarmPriority : x.priority }));
          const heard = lines.filter((x) => on(x.priority));
          const deepest = lines[lines.length - 1].pct;
          for (const standIn of [false, true]) {
            const said: Array<{ priority: AlarmPriority; message: string }> = [];
            await st.test(`${from} → ${to} %, ${standIn ? 'the stand-in' : 'the panel'}`, async (sst) => {
              const w = world(sst, { grid: () => ({ backstopping }), isPriorityEnabled: on });
              await w.tick(w.pool(w.housePanel(from, 0), from));
              if (standIn) {
                w.advance(LADDER_PANEL_KEPT_MS);
                await w.stand(() => w.housePanel(from, w.now() - 1_000_000), to);
              } else {
                w.advance(MIN);
                await w.tick(w.pool(w.housePanel(to, 0), to));
              }
              said.push(...w.h.announced);
              if (heard.length === 0) { assert.deepEqual(said, []); return; }
              const want = standIn ? heard.reduce((a, b) => (rank(b.priority) >= rank(a.priority) ? b : a)).priority : heard[heard.length - 1].priority;
              assert.equal(said.length, 1, 'one line');
              assert.equal(said[0].priority, want);
              assert.match(said[0].message, new RegExp(` at ${deepest} percent`));
            });
          }
        }
      });
    }
  }
});

// ─── The record of a critical owed ──────────────────────────────────────────────────────────────────────────────────

test('★★★ a critical owed is kept across the switch between the two figures, until its rung re-arms on either', async (t) => {
  let backstopping = true;
  const w = world(t, { grid: () => ({ backstopping, importLive: true }) });
  await w.tick(w.pool(w.housePanel(13, 0), 13));
  w.advance(LADDER_PANEL_KEPT_MS);
  // On the Cores, below the kept 13 %: the 10 % advisory, its critical on record.
  await w.stand(() => w.housePanel(13, w.now() - 1_000_000), 10);
  assert.deepEqual(w.h.messages(), [socAlarmAdvisory(10, undefined, true)]);
  // The panel reports again, at 11 %: a point above the band, the rung not re-armed (that takes 12 %).
  w.advance(MIN);
  assert.equal((await w.tick(w.pool(w.housePanel(11, 0), 10)))?.reads, 'panel');
  assert.deepEqual([...w.h.ladders.houseDowngraded.keys()], [10], 'lost here, the critical was never spoken: a grid drop at 10 % said nothing until 8 %');
  // The grid drops while the figure reads 11 %: nothing above the band.
  backstopping = false;
  w.advance(MIN);
  await w.tick(w.pool(w.housePanel(11, 0), 10));
  assert.deepEqual(w.h.messages(), [socAlarmAdvisory(10, undefined, true)]);
  // The panel reads 10 %: the critical.
  w.advance(MIN);
  await w.tick(w.pool(w.housePanel(10, 0), 10));
  assert.deepEqual(w.h.messages(), [socAlarmAdvisory(10, undefined, true), say(10)]);
  assert.equal(w.h.ladders.houseDowngraded.size, 0);
});

/** What the resolver says of a pool's grid (gridState.ts). */
type Verdict = { backstopping: boolean; importLive?: boolean; knownGone?: boolean };
/** "Not backstopping" with nothing heard: no reading of the grid; or Grid OK with the pool at its floor, no import, and
 *  not every Core heard. */
const UNKNOWN: Verdict = { backstopping: false, knownGone: false };
const CARRIES: Verdict = { backstopping: true, importLive: true, knownGone: false };
/** Reported or measured absent. */
const GONE: Verdict = { backstopping: false, knownGone: true };

test('★★★ records that came back from the state file are spoken where the grid is KNOWN to be gone: while nothing is known of it they wait, however long, whatever the clock says and whatever was heard before', async (t) => {
  const file = { ...persistedAt(10, { 10: false }), downgraded: [10] };
  await t.test('nothing known: silent for a day, and through a host clock set an hour on and back', async (st) => {
    const w = world(st, { houseState: file, grid: () => UNKNOWN });
    assert.deepEqual([...w.h.ladders.houseDowngraded], [[10, 'critical']], 'the critical owed came back from the file');
    for (const ms of [0, 60 * MIN, -120 * MIN, 5 * MIN, 24 * 60 * MIN]) {
      w.advance(ms);
      await w.tick(w.pool(w.housePanel(10), null, 10));
    }
    assert.deepEqual(w.h.messages(), [], 'spoken here, a restart said "Critical alarm. Backup pool at 10 percent" for a grid that had never failed');
    assert.deepEqual([...w.h.ladders.houseDowngraded.keys()], [10], 'and still owed');
  });
  await t.test('nothing known, then a grid known to be gone: at once, and off the file at once', async (st) => {
    let grid: Verdict = UNKNOWN;
    const w = world(st, { houseState: file, grid: () => grid });
    await w.tick(w.pool(w.housePanel(10), null, 10));
    grid = GONE;
    w.advance(MIN);
    await w.tick(w.pool(w.housePanel(10), null, 10));
    assert.deepEqual(w.h.messages(), [say(10)]);
    assert.equal(w.h.ladders.houseDowngraded.size, 0);
    assert.deepEqual(w.h.file(HOUSE)?.downgraded, []);
  });
  await t.test('the grid carrying the house for hours after the restart, then nothing known: silent, as the version before (it forgot the record); then known to be gone: spoken', async (st) => {
    // The install with no Core reporting: a night at the floor on the grid with one restart in it, and in the morning the
    // sun carries the house: Grid OK, 0 W on the main line, and no Core to say that the pool is not draining.
    let grid: Verdict = CARRIES;
    const b = world(st, { houseState: file, grid: () => grid });
    for (let i = 0; i < 5; i++) { await b.tick(b.pool(b.housePanel(10, 0), null, 10)); b.advance(60 * MIN); }
    grid = UNKNOWN;
    for (let i = 0; i < 5; i++) { await b.tick(b.pool(b.housePanel(10, 0), null, 10)); b.advance(MIN); }
    assert.deepEqual(b.h.messages(), [], 'spoken here: "Critical alarm. Backup pool at 10 percent. Restore charge immediately." with the grid up');
    assert.deepEqual([...b.h.ladders.houseDowngraded.keys()], [10], 'still owed');
    grid = GONE;
    await b.tick(b.pool(b.housePanel(10, 0), null, 10));
    assert.deepEqual(b.h.messages(), [say(10)]);
  });
  await t.test('known to be gone at the first tick after the start: at once', async (st) => {
    const c = world(st, { houseState: file, grid: () => GONE });
    await c.tick(c.pool(c.housePanel(10), null, 10));
    assert.deepEqual(c.h.messages(), [say(10)]);
  });
  await t.test('a verdict that does not say (every test double of before) is a verdict: at once', async (st) => {
    const d = world(st, { houseState: file, grid: () => ({ backstopping: false }) });
    await d.tick(d.pool(d.housePanel(10), null, 10));
    assert.deepEqual(d.h.messages(), [say(10)]);
  });
});

test('★★★ a record the figure has read ABOVE since (10 % on the grid, 11 %, 10 % again) is spoken only where the grid is known to be gone, too: the version before dropped it at the 11 %, and said nothing where nothing is known', async (t) => {
  await t.test('read above it', async (st) => {
    let grid: Verdict = CARRIES;
    const w = world(st, { grid: () => grid });
    for (const pct of [12, 10, 11, 10]) { await w.tick(w.pool(w.housePanel(pct, 0), null, pct)); w.advance(MIN); }
    assert.deepEqual(w.h.messages(), [socAlarmAdvisory(10, undefined, true)]);
    grid = UNKNOWN;
    for (let i = 0; i < 3; i++) { await w.tick(w.pool(w.housePanel(10, 0), null, 10)); w.advance(MIN); }
    assert.equal(w.h.messages().length, 1, 'one reading of 11 % in the night, and the morning said a critical with the grid up');
    grid = GONE;
    await w.tick(w.pool(w.housePanel(10, 0), null, 10));
    assert.deepEqual(w.h.messages().slice(1), [say(10)], 'and the grid drop it is kept for: nothing was said there before, until 8 %');
  });
  await t.test('control, never read above it: spoken where nothing is known, as before', async (st) => {
    let grid: Verdict = CARRIES;
    const w = world(st, { grid: () => grid });
    for (const pct of [12, 10, 9, 10]) { await w.tick(w.pool(w.housePanel(pct, 0), null, pct)); w.advance(MIN); }
    grid = UNKNOWN;
    await w.tick(w.pool(w.housePanel(10, 0), null, 10));
    assert.deepEqual(w.h.messages(), [socAlarmAdvisory(10, undefined, true), say(10)]);
  });
});

test('★★★ the need to know is each RECORD\'s: one made in this process beside one of before the restart is spoken while the other waits, and a rung crossed anew makes its record this process\'s', async (t) => {
  let grid: Verdict = { backstopping: true };
  const w = world(t, { houseState: { ...persistedAt(9, { 10: false }), downgraded: [10] }, grid: () => grid });
  const unheard = (pct: number): Record<string, Any> => ({ [HOUSE]: panel(HOUSE, 'House Panel', CORES), ...Object.fromEntries(CORES.map((sn) => [sn, w.rest(sn, pct)])) });
  // The panel not heard in this process, a declared grid backstopping: the Cores' mean crosses 8 %, an advisory.
  await w.tick(unheard(8));
  assert.deepEqual(w.h.messages(), [socAlarmAdvisory(8)]);
  assert.deepEqual([...w.h.ladders.houseDowngraded.keys()], [10, 8]);
  // Nothing known of the grid any more: this process made the 8 % record, so it is spoken; the 10 % one waits.
  grid = UNKNOWN;
  w.advance(MIN);
  await w.tick(unheard(8));
  assert.deepEqual(w.h.messages(), [socAlarmAdvisory(8), say(8)]);
  assert.deepEqual([...w.h.ladders.houseDowngraded.keys()], [10]);
  // The pool recharges past 12 % and falls to 10 % again on the grid: the record is then THIS process's, and waits no more.
  grid = { backstopping: true };
  for (const pct of [12, 10]) { w.advance(MIN); await w.tick(unheard(pct)); }
  assert.deepEqual([...w.h.ladders.houseDowngraded.keys()], [10]);
  grid = UNKNOWN;
  w.advance(MIN);
  await w.tick(unheard(10));
  assert.deepEqual(w.h.messages().slice(2), [socAlarmAdvisory(10), say(10)]);
});

test('★★ a record made in THIS process and never read above does not wait: the grid dropping to "nothing known" a minute after the advisory speaks its critical', async (t) => {
  let grid: Verdict = { backstopping: true };
  const w = world(t, { grid: () => grid });
  await w.tick(w.pool(w.housePanel(11, 0), null, 11));
  w.advance(MIN);
  await w.tick(w.pool(w.housePanel(10, 0), null, 10));
  assert.deepEqual(w.h.messages(), [socAlarmAdvisory(10)]);
  grid = UNKNOWN;
  w.advance(MIN);
  await w.tick(w.pool(w.housePanel(10, 0), null, 10));
  assert.deepEqual(w.h.messages(), [socAlarmAdvisory(10), say(10)], 'as before this version');
});

// ─── Another panel's pool ───────────────────────────────────────────────────────────────────────────────────────────

test('★★★ another panel\'s ladder takes the same rule on its OWN figure, its own Cores and its own name; the house ladder is not moved by it', async (t) => {
  const w = world(t);
  const garage = (pct: number, readAgoMs?: number): Any => ({
    ...panel(GARAGE, 'Garage Panel', [C9], pct),
    ...(readAgoMs != null ? { poolRead: { pct, atMs: w.now() - readAgoMs } } : {}),
  });
  const both = (g: Any, c9: Any): Record<string, Any> => ({
    [HOUSE]: { ...panel(HOUSE, 'House Panel', [C1], 60), poolRead: { pct: 60, atMs: w.now() } },
    [C1]: w.live(C1, 60), [GARAGE]: g, [C9]: c9,
  });
  await w.tick(both(garage(45, 0), w.live(C9, 45)));
  assert.deepEqual(w.h.ladders.feedOf(GARAGE), { soc: 45, reads: 'panel', kept: 45, readAtMs: w.now(), standIn: null, restored: false });
  w.advance(LADDER_PANEL_KEPT_MS);
  const kept = () => garage(45, w.now() - 1_000_000);
  // Its one Core on its own stream, below its kept figure, for ninety seconds.
  for (const step of [MIN, 45 * SEC, 45 * SEC]) {
    w.advance(step);
    await w.tick(both(kept(), w.live(C9, 38)));
  }
  assert.deepEqual(w.h.ladders.feedOf(GARAGE), { soc: 38, reads: 'cores-below', kept: 45, standIn: { pct: 38, atMs: w.now(), beside: 45, of: GARAGE }, restored: false });
  assert.deepEqual(w.h.messages(), [say(40, 'Garage Panel')]);
  assert.deepEqual(w.h.messagesEs(), [socAlarmMessageEs(BATTERY_SOC_THRESHOLDS.find((x) => x.pct === 40)!, 'Garage Panel')], 'and in Spanish');
  assert.equal(w.h.ladders.feedOf(HOUSE)?.reads, 'panel');
  assert.equal(w.h.ladders.feedOf(HOUSE)?.soc, 60);
  // Its Core heard by its REST body alone: held.
  w.advance(MIN);
  await w.tick(both(kept(), w.rest(C9, 12)));
  assert.equal(w.h.ladders.feedOf(GARAGE)?.reads, 'held-below');
  assert.equal(w.h.ladders.feedOf(GARAGE)?.soc, 38);
  assert.equal(w.h.ladders.feedOf('PANEXXX00XXX0009'), null, 'a serial no ladder was fed for');
  assert.deepEqual(w.h.messages(), [say(40, 'Garage Panel')]);
});

test('★★★ another panel\'s records take the same rule: where ITS grid is known to be gone, each record for itself, one read above its band too', async (t) => {
  let garageGrid: Verdict = UNKNOWN;
  const w = world(t, {
    panelStates: { [GARAGE]: { ...persistedAt(9, { 10: false }), downgraded: [10] } },
    grid: (sn) => (sn === GARAGE ? garageGrid : { backstopping: true }),
  });
  const both = (pct: number): Record<string, Any> => ({
    [HOUSE]: { ...panel(HOUSE, 'House Panel', [C1], 60), poolRead: { pct: 60, atMs: w.now() } },
    [C1]: w.rest(C1, 60), [GARAGE]: panel(GARAGE, 'Garage Panel', [C9], pct), [C9]: w.rest(C9, pct),
  });
  for (const v of [UNKNOWN, CARRIES, UNKNOWN]) {
    garageGrid = v;
    w.advance(10 * MIN);
    await w.tick(both(9));
  }
  assert.deepEqual(w.h.messages(), []);
  // The pool crosses 8 % on the grid: a record of this process, spoken when nothing is known again; the 10 % one waits.
  garageGrid = CARRIES;
  w.advance(MIN);
  await w.tick(both(8));
  garageGrid = UNKNOWN;
  w.advance(MIN);
  await w.tick(both(8));
  assert.deepEqual(w.h.messages(), [socAlarmAdvisory(8, 'Garage Panel', true), say(8, 'Garage Panel')]);
  garageGrid = GONE;
  w.advance(MIN);
  await w.tick(both(8));
  assert.deepEqual(w.h.messages().slice(2), [say(8, 'Garage Panel')], 'for the rung the pool is at');
  // 4 % on the grid, 5 %, 4 % again: read above its band since.
  garageGrid = CARRIES;
  for (const pct of [4, 5, 4]) { w.advance(MIN); await w.tick(both(pct)); }
  assert.deepEqual(w.h.messages().slice(3), [socAlarmAdvisory(4, 'Garage Panel', true)]);
  garageGrid = UNKNOWN;
  w.advance(MIN);
  await w.tick(both(4));
  assert.equal(w.h.messages().length, 4);
  garageGrid = GONE;
  w.advance(MIN);
  await w.tick(both(4));
  assert.deepEqual(w.h.messages().slice(4), [say(4, 'Garage Panel')]);
});

test('★★★ another panel\'s restored record is spoken at once on a grid measured absent', async (t) => {
  const w = world(t, {
    panelStates: { [GARAGE]: { ...persistedAt(10, { 10: false }), downgraded: [10] } },
    grid: (sn) => (sn === GARAGE ? { backstopping: false, presenceUnknown: false } : { backstopping: true }),
  });
  await w.tick({
    [HOUSE]: { ...panel(HOUSE, 'House Panel', [C1], 60), poolRead: { pct: 60, atMs: w.now() } },
    [C1]: w.rest(C1, 60), [GARAGE]: panel(GARAGE, 'Garage Panel', [C9], 10), [C9]: w.rest(C9, 10),
  });
  assert.deepEqual(w.h.messages(), [say(10, 'Garage Panel')]);
});

test('★★★ another panel\'s OWN figure crossing 20, 15 and 10 % in one reading on the grid speaks its deepest rung, the advisory, as before: the highest priority is a stand-in reading\'s alone', async (t) => {
  const w = world(t, { grid: () => ({ backstopping: true, importLive: true }) });
  const both = (g: number): Record<string, Any> => ({
    [HOUSE]: { ...panel(HOUSE, 'House Panel', [C1], 60), poolRead: { pct: 60, atMs: w.now() } },
    [C1]: w.rest(C1, 60),
    [GARAGE]: { ...panel(GARAGE, 'Garage Panel', [C9], g), poolRead: { pct: g, atMs: w.now() } }, [C9]: w.rest(C9, g),
  });
  await w.tick(both(22));
  w.advance(MIN);
  await w.tick(both(9));
  assert.equal(w.h.ladders.feedOf(GARAGE)?.reads, 'panel');
  assert.deepEqual(w.h.announced, [{ priority: 'low', message: socAlarmAdvisory(10, 'Garage Panel', true) }]);
});

// ─── What is kept between ticks and across a restart ────────────────────────────────────────────────────────────────

test('★★★ the boot gate: a tick withheld on a partial boot map takes nothing as the pool\'s state, so it drops no stand-in', async (t) => {
  // On file: the ladder held 19 % beside a kept 40 %, the 20 % rung spoken.
  const file = { ...persistedAt(19), standIn: { pct: 19, atMs: 900_000, beside: 40, of: HOUSE } };
  const w = world(t, { houseState: file, hydrated: false, maxMs: 60_000 });
  // The partial map of a start: the panel's quota has not answered, one Core's has, at 49 %. Taken as a reading, the
  // mean of "the Cores listed online" stands thirty points above what is held, and would drop it.
  await w.tick({ [HOUSE]: panel(HOUSE, 'House Panel', CORES), [C1]: core(C1, 49), [C2]: core(C2), [C5]: core(C5) });
  assert.equal(w.h.ladders.feedOf(HOUSE), null, 'withheld: the ladder has not been fed');
  // The first poll settles: the panel shows the 40 % it showed before the restart.
  w.h.store.hydrate(w.pool(w.housePanel(40), null, 40));
  await settle();
  assert.deepEqual(w.h.ladders.feedOf(HOUSE), { soc: 19, reads: 'held-below', kept: 40, standIn: { pct: 19, atMs: 900_000, beside: 40, of: HOUSE }, restored: false });
  assert.deepEqual(w.h.messages(), [], 'and 20 % is not spoken a second time');
});

test('★★★ a stand-in restored from the state file is used beside the percent it was held beside, and dropped beside another', async (t) => {
  const file = { ...persistedAt(19), standIn: { pct: 19, atMs: 900_000, beside: 40, of: HOUSE } };
  await t.test('beside the same percent: used', async (st) => {
    const same = world(st, { houseState: file });
    assert.deepEqual(await same.tick(same.pool(same.housePanel(40), null, 40)), { soc: 19, reads: 'held-below', kept: 40, standIn: { pct: 19, atMs: 900_000, beside: 40, of: HOUSE }, restored: false });
    assert.deepEqual(same.h.messages(), [], 'the 20 % rung was spoken before the restart');
    // Checked once, it is a stand-in like any other: the cloud then serves an older body of the panel, which shows 41 %.
    same.advance(MIN);
    assert.deepEqual(await same.tick(same.pool(same.housePanel(41), null, 40)), { soc: 19, reads: 'held-below', kept: 41, standIn: { pct: 19, atMs: 900_000, beside: 41, of: HOUSE }, restored: false });
  });
  await t.test('beside another percent (a body arrived between the last save and the restart, content the ladder never read): dropped', async (st) => {
    const other = world(st, { houseState: file });
    assert.deepEqual(await other.tick(other.pool(other.housePanel(41), null, 41)), { soc: 41, reads: 'kept', kept: 41, standIn: null, restored: false });
  });
  await t.test('no panel figure at the start: it waits, still to be checked, and is checked when the figure comes', async (st) => {
    const waits = world(st, { houseState: file });
    assert.deepEqual(await waits.tick(waits.pool(waits.housePanel(null), null, 20)), { soc: 20, reads: 'cores', kept: null, standIn: { pct: 19, atMs: 900_000, beside: 40, of: HOUSE }, restored: true });
    waits.advance(MIN);
    assert.deepEqual((await waits.tick(waits.pool(waits.housePanel(41), null, 20)))?.standIn, null, 'checked at the first figure: another percent');
  });
  await t.test('...and beside the same percent it is used from that tick on', async (st) => {
    const waits = world(st, { houseState: file });
    await waits.tick(waits.pool(waits.housePanel(null), null, 20));
    waits.advance(MIN);
    assert.deepEqual(await waits.tick(waits.pool(waits.housePanel(40), null, 20)), { soc: 19, reads: 'held-below', kept: 40, standIn: { pct: 19, atMs: 900_000, beside: 40, of: HOUSE }, restored: false });
  });
});

test('★★ what of a stand-in must be on file: which rungs it is at or below, and the panel and figure it is held beside', () => {
  const key = (pct: number, beside: number, of = HOUSE) => holdKey({ pct, atMs: 0, beside, of });
  assert.equal(holdKey(null), '');
  assert.notEqual(key(41, 80), '');
  // The same side of every rung beside the same figure: one state, however the mean moves.
  assert.equal(key(41, 80), key(49.9, 80));
  assert.equal(key(41, 80), holdKey({ pct: 45, atMs: 12_345, beside: 80, of: HOUSE }), 'its time is not part of it');
  // AT a rung is on that rung's side: a start must not read back "above 40" for a ladder that spoke 40.
  assert.notEqual(key(40, 80), key(40.1, 80));
  assert.equal(key(40, 80), key(31, 80));
  // Every rung is a boundary.
  const sides = [100, 50, 40, 30, 20, 15, 10, 8, 4, 2].map((p) => key(p, 80));
  assert.equal(new Set(sides).size, sides.length);
  // And the figure it is held beside: what a restart checks it against.
  assert.notEqual(key(41, 80), key(41, 79));
  assert.notEqual(key(41, 80), key(41, 80, GARAGE), 'and the panel whose Cores it is of: the house role can move beside an equal figure');
});

test('★★ a reading is "the stand-in" exactly where the ladder is fed the Cores below a kept figure, read now or held', () => {
  const feed = (reads: LadderFeed['reads']): LadderFeed => ({ soc: 1, reads, kept: 2, standIn: null, restored: false });
  assert.deepEqual((['panel', 'kept', 'cores-below', 'held-below', 'cores', 'nothing'] as const).map((r) => readsStandIn(feed(r))), [false, false, true, true, false, false]);
});

test('★★★ the percent the grid verdict\'s reserve floor is judged by: the Cores\', where the ladder is fed them in place of a kept figure, read now or held; on every other reading none, and the verdict is the one of before', async (t) => {
  for (const other of [false, true]) {
    await t.test(other ? 'another panel\'s ladder' : 'the house ladder', async (st) => {
      const asked = new Map<string | undefined, number | null>();
      const w = world(st, { grid: (sn, coresPct) => { asked.set(sn, coresPct); return { backstopping: false }; } });
      const [sn, cores] = other ? [GARAGE, [C9]] as const : [HOUSE, CORES] as const;
      /** The pool's panel at `pct`, read `agoMs` ago; its Cores at `soc`: heard on their streams, on REST only, or listed offline. */
      const at = (pct: number | null, agoMs: number, soc: number, are: 'heard' | 'on REST' | 'offline' = 'heard'): Record<string, Any> => ({
        ...(other ? { [HOUSE]: { ...panel(HOUSE, 'House Panel', [C1], 60), poolRead: { pct: 60, atMs: w.now() } }, [C1]: w.live(C1, 60) } : {}),
        [sn]: { ...panel(sn, other ? 'Garage Panel' : 'House Panel', [...cores], pct), ...(pct != null ? { poolRead: { pct, atMs: w.now() - agoMs } } : {}) },
        ...Object.fromEntries(cores.map((c) => [c, are === 'heard' ? w.live(c, soc) : are === 'on REST' ? w.rest(c, soc) : { ...w.rest(c, soc), online: false }])),
      });
      const seen: Array<[string | undefined, number | null | undefined, number | null | undefined]> = [];
      const read = async (d: Record<string, Any>): Promise<void> => {
        asked.clear();
        await w.tick(d);
        const f = w.h.ladders.feedOf(sn);
        seen.push([f?.reads, f?.soc, asked.get(sn)]);
      };
      await read(at(60, 0, 60));
      const readAt = w.now();
      w.advance(LADDER_PANEL_KEPT_MS);
      for (const step of [MIN, 45 * SEC, 45 * SEC]) { w.advance(step); await read(at(60, w.now() - readAt, 39)); }
      w.advance(MIN);
      await read(at(60, w.now() - readAt, 38, 'on REST'));
      w.advance(MIN);
      await read(at(null, 0, 9)); // a body without the pool's figures: the mean of the Cores listed online
      w.advance(MIN);
      await read(at(null, 0, 9, 'offline'));
      assert.deepEqual(seen, [
        ['panel', 60, null], ['kept', 60, null], ['kept', 60, null], ['cores-below', 39, 39], ['held-below', 39, 39], ['cores', 9, null], ['nothing', null, null],
      ]);
    });
  }
});

test('★★★ the house role moves to another panel while a tick of the first one still waits for the grid\'s state: what that tick reads of the first pool\'s Cores bears nothing out for the second', async (t) => {
  // The engine takes a reading it would refuse as implausible where it is near the figure last read from the CORES. That
  // figure is of the pool they are in. The waiting tick is fed after the move is seen, and before the tick that saw it.
  let release: (() => void) | null = null;
  let hold = false;
  const w = world(t, { refreshGrid: () => (hold ? new Promise<void>((r) => { const before = release; release = () => { before?.(); r(); }; }) : Promise.resolve()) });
  const garage = (pct: number, house: boolean): Any => ({ ...panel(GARAGE, 'Garage Panel', [C9], pct), poolRead: { pct, atMs: w.now() }, ...(house ? { housePanel: true } : {}) });
  const first = (pct: number, cores: number, house = true): Record<string, Any> => {
    const { housePanel: _role, ...p } = w.housePanel(pct, w.now() - 1_000_000);
    return { ...w.pool(house ? { ...p, housePanel: true } : p, cores), [C9]: w.rest(C9, 19) };
  };
  await w.tick({ ...first(80, 80), [GARAGE]: garage(60, false) });
  w.advance(LADDER_PANEL_KEPT_MS);
  for (const step of [MIN, 45 * SEC, 45 * SEC]) { w.advance(step); await w.tick({ ...first(80, 24), [GARAGE]: garage(60, false) }); }
  assert.deepEqual(w.h.messages(), [say(30)], 'the first pool\'s Cores: 24 %');
  hold = true;
  w.advance(5 * SEC);
  w.h.store.change({ ...first(80, 24), [GARAGE]: garage(60, false) }); // waits
  w.advance(SEC);
  w.h.store.change({ ...first(80, 24, false), [GARAGE]: garage(19, true) }); // the role is the garage panel's, whose body reads 19 %
  hold = false;
  release!();
  await settle();
  assert.equal(w.h.ladders.feedOf(GARAGE)?.soc, 19);
  assert.deepEqual(w.h.messages(), [say(30)], '80 → 19 %: refused, as from a panel of which nothing else is known; borne out by the FIRST pool\'s 24 %, it was spoken as 20 percent');
});

// ─── The log ────────────────────────────────────────────────────────────────────────────────────────────────────────

test('★★ the log beside a refused announcement: the card and the push stand where the ladder read the panel\'s own figure; where it read the Cores they say another percent, and the log says so', async (t) => {
  const feed = (reads: LadderFeed['reads'], soc: number | null = 1): LadderFeed => ({ soc, reads, kept: 2, standIn: null, restored: false });
  const theirs = "this is the Cores' reading: the battery card and its push read the panel's own figure";
  assert.deepEqual((['panel', 'kept', 'cores-below', 'held-below', 'cores'] as const).map((r) => toldBesides(feed(r))),
    ['push/on-screen unaffected', 'push/on-screen unaffected', theirs, theirs, theirs]);
  assert.equal(toldBesides(null), 'push/on-screen unaffected');
  for (const other of [false, true]) {
    await t.test(other ? 'another panel\'s ladder' : 'the house ladder', async (st) => {
      const w = world(st, { announced: () => ({ ok: false, error: 'suppressed: quiet hours' }) });
      const [sn, cores, tag] = other ? [GARAGE, [C9], 'soc-alarm [Garage Panel]: crossing audible'] as const : [HOUSE, CORES, 'soc-alarm: audible'] as const;
      const at = (pct: number | null, agoMs: number, soc: number): Record<string, Any> => ({
        ...(other ? { [HOUSE]: { ...panel(HOUSE, 'House Panel', [C1], 60), poolRead: { pct: 60, atMs: w.now() } }, [C1]: w.live(C1, 60) } : {}),
        [sn]: { ...panel(sn, other ? 'Garage Panel' : 'House Panel', [...cores], pct), ...(pct != null ? { poolRead: { pct, atMs: w.now() - agoMs } } : {}) },
        ...Object.fromEntries(cores.map((c) => [c, w.live(c, soc)])),
      });
      const lines = (): string[] => w.h.logs.filter((m) => m.includes('audible suppressed'));
      await w.tick(at(60, 0, 60));
      w.advance(MIN);
      await w.tick(at(49, 0, 49));
      assert.deepEqual(lines(), [`${tag} suppressed (suppressed: quiet hours) — push/on-screen unaffected`]);
      const readAt = w.now();
      w.advance(LADDER_PANEL_KEPT_MS);
      for (const step of [MIN, 45 * SEC, 45 * SEC]) { w.advance(step); await w.tick(at(49, w.now() - readAt, 39)); }
      assert.deepEqual(lines().slice(1), [`${tag} suppressed (suppressed: quiet hours) — ${theirs}`]);
      w.advance(MIN);
      await w.tick(at(null, 0, 29)); // a body with no pool figure: the fallback mean
      assert.deepEqual(lines().slice(2), [`${tag} suppressed (suppressed: quiet hours) — ${theirs}`]);
    });
  }
});

test('★★ and beside a refused critical of the grid-drop pass, on the house ladder and on another panel\'s', async (t) => {
  for (const other of [false, true]) {
    for (const cores of [false, true]) {
      await t.test(`${other ? 'another panel\'s ladder' : 'the house ladder'}, ${cores ? 'reading the Cores' : 'reading the panel'}`, async (st) => {
        let onGrid = true;
        const w = world(st, {
          grid: () => ({ backstopping: onGrid, importLive: onGrid, knownGone: !onGrid }),
          announced: (priority) => (priority === 'critical' ? { ok: false, error: 'suppressed: quiet hours' } : { ok: true }),
        });
        const [sn, own, tag] = other ? [GARAGE, [C9], 'soc-alarm [Garage Panel]'] as const : [HOUSE, CORES, 'soc-alarm'] as const;
        let readAt = w.now();
        const at = (pct: number, soc: number): Record<string, Any> => ({
          ...(other ? { [HOUSE]: { ...panel(HOUSE, 'House Panel', [C1], 60), poolRead: { pct: 60, atMs: w.now() } }, [C1]: w.live(C1, 60) } : {}),
          [sn]: { ...panel(sn, other ? 'Garage Panel' : 'House Panel', [...own], pct), poolRead: { pct, atMs: readAt } },
          ...Object.fromEntries(own.map((c) => [c, w.live(c, soc)])),
        });
        await w.tick(at(12, 12));
        w.advance(MIN);
        readAt = w.now();
        if (cores) {
          w.advance(LADDER_PANEL_KEPT_MS);
          for (const step of [MIN, 45 * SEC, 45 * SEC]) { w.advance(step); await w.tick(at(12, 9)); }
        } else await w.tick(at(9, 9));
        assert.equal(w.h.messages().length, 1, 'the advisory of the 10 % rung');
        onGrid = false;
        w.advance(SEC);
        await w.tick(cores ? at(12, 9) : at(9, 9));
        assert.deepEqual(w.h.logs.filter((m) => m.includes('audible suppressed')), [
          `${tag}: grid-drop re-escalation audible suppressed (suppressed: quiet hours) — ${cores
            ? 'this is the Cores\' reading: the battery card and its push read the panel\'s own figure' : 'push/on-screen unaffected'}`,
        ]);
      });
    }
  }
});

test('★★ the log names the line a reading speaks where it is not the deepest rung\'s own, and says so where a reading speaks none; no line of it otherwise', async (t) => {
  const c = (pct: number, priority: AlarmPriority) => ({ t: { pct, priority }, priority, onGrid: false });
  assert.equal(announcedAs([c(20, 'medium'), c(10, 'critical')], c(10, 'critical')), null);
  assert.equal(announcedAs([c(20, 'medium'), c(15, 'medium')], c(8, 'critical')), '15% was crossed by the panel\'s kept figure — announced is 8%, where the pool is by its Cores, with critical priority');
  for (const other of [false, true]) {
    for (const [off, line] of [
      ['low', '10% is announced with medium priority, a shallower rung\'s that this reading crossed too (the 10% rung\'s own is low here)'],
      ['all', 'nothing is announced for 10% — no priority this reading crossed is switched on in Alert Settings'],
      ['none', null],
    ] as const) {
      await t.test(`${other ? 'another panel' : 'the house'}, switched off: ${off}`, async (st) => {
        const w = world(st, { grid: () => ({ backstopping: true }), isPriorityEnabled: (p) => off === 'none' || (off === 'low' && p !== 'low') });
        const sn = other ? GARAGE : HOUSE;
        const at = (pct: number): Record<string, Any> => ({
          ...(other ? { [HOUSE]: { ...panel(HOUSE, 'House Panel', [C1], 60), poolRead: { pct: 60, atMs: w.now() } } } : {}),
          [sn]: { ...panel(sn, other ? 'Garage Panel' : 'House Panel', other ? [C9] : CORES, pct), poolRead: { pct, atMs: w.now() } },
        });
        await w.tick(at(22));
        w.advance(MIN);
        await w.tick(at(9));
        const mine = w.h.logs.filter((m) => m.startsWith('soc-alarm'));
        assert.deepEqual(mine, line == null ? [] : [`soc-alarm${other ? ' [Garage Panel]' : ''}: ${line}`]);
        const crossed = w.h.logs.filter((m) => m.startsWith('battery-soc-alarm: crossed'));
        assert.deepEqual(crossed, [`battery-soc-alarm: crossed 10% (critical) — SoC 9.0% [collapsed 3 same-tick crossings: 20%(medium)/15%(medium)/10%(critical) → one announcement at most, for 10%]${other ? ' [Garage Panel]' : ''}`], 'the engine\'s own line claims no announcement');
      });
    }
  }
});

test('★★ the log says where a ladder\'s reading beside a kept figure changes: one line a state, none for a stream that comes and goes', async (t) => {
  const w = world(t);
  const lines = () => w.h.logs.filter((m) => m.startsWith('soc-ladder: House Panel'));
  await w.tick(w.pool(w.housePanel(80, 0), 80));
  w.advance(LADDER_PANEL_KEPT_MS);
  const kept = () => w.housePanel(80, w.now() - 1_000_000);
  await w.stand(kept, 39);
  assert.deepEqual(lines(), ['soc-ladder: House Panel: its pool figure (80.0%) was read 10 min ago or longer, or before the add-on started, or before the older bodies the cloud serves — its SoC ladder reads the mean of its Cores (39.0%), which is lower']);
  const quiet = (): Record<string, Any> => ({ [HOUSE]: kept(), [C1]: w.live(C1, 39), [C2]: w.live(C2, 39), [C5]: w.rest(C5, 39) });
  // A Core's stream that comes and goes: read, held, read, held. One state, no line.
  for (let i = 0; i < 4; i++) {
    w.advance(MIN);
    await w.tick(quiet());
    await w.stand(kept, 39);
  }
  assert.equal(lines().length, 1);
  // Held for ten minutes unread: one line, once.
  for (let i = 0; i < 14; i++) {
    w.advance(MIN);
    await w.tick(quiet());
  }
  assert.deepEqual(lines().slice(1), ['soc-ladder: House Panel: no newer mean of its Cores has stood for 90 s — its SoC ladder still holds the one read 10 min ago (39.0%), below the panel\'s last figure (80.0%)']);
  // Read again.
  await w.stand(kept, 37);
  assert.deepEqual(lines().slice(2), ['soc-ladder: House Panel: its SoC ladder reads the mean of its Cores again (37.0%), below the panel\'s last figure (80.0%)']);
  // The panel sends a new body.
  w.advance(MIN);
  await w.tick(w.pool(w.housePanel(38, 0), 37));
  assert.deepEqual(lines().slice(3), ['soc-ladder: House Panel: its SoC ladder reads the panel\'s own figure alone again (38.0%)']);
  // Nothing more while the panel reports.
  w.advance(MIN);
  await w.tick(w.pool(w.housePanel(38, 0), 37));
  assert.equal(lines().length, 4);
});
