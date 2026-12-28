import { test } from 'node:test';
import assert from 'node:assert/strict';
import { socGridCrossDecision, reEscalateGridDrop, spokenCrossing, rungStoodAt, gridKnownGone, gridWord, noteCrossing, newRecordMarks } from '../src/socGridDispatch.js';
import type { GridWord, RecordMarks } from '../src/socGridDispatch.js';
import { BATTERY_SOC_THRESHOLDS } from '../src/batterySocAlarm.js';
import type { AlarmPriority } from '../src/alertPriority.js';

/* v0.76.0 — direct unit tests for the SoC grid-dispatch helpers extracted from
 * index.ts. The end-to-end regression (batterySocAlarm.test.ts) drives these too;
 * here we pin the pure contracts in isolation. */

/* ── socGridCrossDecision ─────────────────────────────────────────────── */

test('socGridCrossDecision — backstopping collapses high/critical to a low advisory (onGrid)', () => {
  assert.deepEqual(socGridCrossDecision({ priority: 'critical' }, true), { priority: 'low', onGrid: true });
  assert.deepEqual(socGridCrossDecision({ priority: 'high' }, true), { priority: 'low', onGrid: true });
});

test('socGridCrossDecision — backstopping leaves medium/low intact (not downgraded)', () => {
  assert.deepEqual(socGridCrossDecision({ priority: 'medium' }, true), { priority: 'medium', onGrid: false });
  assert.deepEqual(socGridCrossDecision({ priority: 'low' }, true), { priority: 'low', onGrid: false });
});

test('socGridCrossDecision — off-grid keeps the original priority (the safe default)', () => {
  assert.deepEqual(socGridCrossDecision({ priority: 'critical' }, false), { priority: 'critical', onGrid: false });
  assert.deepEqual(socGridCrossDecision({ priority: 'high' }, false), { priority: 'high', onGrid: false });
});

/* ── reEscalateGridDrop ───────────────────────────────────────────────── */

const allEnabled = () => true;
/** The engine's armed map after a reading of `soc`, for rungs all spoken before it: a rung re-arms two points above its
 *  threshold (batterySocAlarm.ts REARM_MARGIN_PCT), and every other rung of the ladder is armed. */
const armedAt = (soc: number, spoken: number[]): Record<number, boolean> =>
  Object.fromEntries(spoken.map((pct) => [pct, soc >= pct + 2]));

test('reEscalateGridDrop — empty map or null SoC announces nothing', () => {
  assert.deepEqual(reEscalateGridDrop(new Map(), 5, false, allEnabled, {}), []);
  assert.deepEqual(reEscalateGridDrop(new Map([[10, 'high']]), null, false, allEnabled, { 10: false }), []);
});

test('reEscalateGridDrop — while grid is up, only prunes the bands whose rung has re-armed; announces nothing', () => {
  const m = new Map<number, AlarmPriority>([[10, 'high'], [8, 'high'], [4, 'critical']]);
  // 9 %: the 4 % rung has re-armed (9 ≥ 6); the 8 % rung has not (it re-arms at 10) and the pool is in the 10 % band.
  const out = reEscalateGridDrop(m, 9, true, allEnabled, armedAt(9, [10, 8, 4]));
  assert.deepEqual(out, []);
  assert.deepEqual([...m.keys()].sort((a, b) => b - a), [10, 8]);
});

test('reEscalateGridDrop — grid drop re-announces every downgraded band the pool is in, at its true priority', () => {
  const m = new Map<number, AlarmPriority>([[10, 'high'], [8, 'high'], [4, 'critical']]);
  // 5 %: in the 10 % and 8 % bands; one point above the 4 % band, whose rung has not re-armed (it does at 6).
  const out = reEscalateGridDrop(m, 5, false, allEnabled, armedAt(5, [10, 8, 4]));
  assert.deepEqual(out, [{ pct: 10, priority: 'high' }, { pct: 8, priority: 'high' }]);
  assert.deepEqual([...m.keys()], [4], 'the spoken bands are cleared; the 4 % band stays on record, unspoken above its threshold');
});

test('reEscalateGridDrop — a priority disabled in Alert Settings is pruned but NOT announced', () => {
  const m = new Map<number, AlarmPriority>([[10, 'high'], [4, 'critical']]);
  const onlyCritical = (p: AlarmPriority) => p === 'critical';
  const out = reEscalateGridDrop(m, 3, false, onlyCritical, armedAt(3, [10, 4])); // both ≤ soc; high filtered, critical kept
  assert.deepEqual(out, [{ pct: 4, priority: 'critical' }]);
  assert.equal(m.size, 0, 'both bands cleared even though only one announced');
});

test('reEscalateGridDrop — a record lives as long as its rung stays disarmed: 10 % on the grid, 11 %, grid down, 10 %', () => {
  const m = new Map<number, AlarmPriority>([[10, 'critical']]);
  // 11 % on the grid: above the band, the rung not re-armed (that takes 12 %). The record is kept.
  assert.deepEqual(reEscalateGridDrop(m, 11, true, allEnabled, armedAt(11, [10])), []);
  assert.deepEqual([...m.keys()], [10]);
  // The grid drops at 11 %: nothing is said above the band, and the record is still kept.
  assert.deepEqual(reEscalateGridDrop(m, 11, false, allEnabled, armedAt(11, [10])), []);
  assert.deepEqual([...m.keys()], [10]);
  // Back at 10 % with the grid down: the critical it owed.
  assert.deepEqual(reEscalateGridDrop(m, 10, false, allEnabled, armedAt(10, [10])), [{ pct: 10, priority: 'critical' }]);
  assert.equal(m.size, 0);
});

test('reEscalateGridDrop — a re-armed rung drops its record: 12 % is out of the 10 % band, and a grid drop then says nothing', () => {
  const m = new Map<number, AlarmPriority>([[10, 'critical']]);
  assert.deepEqual(reEscalateGridDrop(m, 12, true, allEnabled, armedAt(12, [10])), []);
  assert.equal(m.size, 0, 're-armed: the next crossing speaks for itself');
  assert.deepEqual(reEscalateGridDrop(m, 12, false, allEnabled, armedAt(12, [10])), []);
});

/* The grid's word as the ladders hand it over (gridWord). */
const CARRIES: GridWord = { backstopping: true, gone: false, unheard: false };
/** Known to be gone: measured or reported absent, or a drain at the reserve. */
const GONE: GridWord = { backstopping: false, gone: true, unheard: false };
/** Nothing heard of it. */
const UNHEARD: GridWord = { backstopping: false, gone: false, unheard: true };
/** Said to be there and not trusted: at the reserve floor, with nothing measured either way. */
const DOUBTED: GridWord = { backstopping: false, gone: false, unheard: false };

const owed = (...pcts: number[]) => new Map<number, AlarmPriority>(pcts.map((pct) => [pct, 'critical']));
const marks = (m: Partial<Record<keyof RecordMarks, number[]>> = {}): RecordMarks =>
  ({ kept: new Set(m.kept), cores: new Set(m.cores), told: new Set(m.told) });
/** One pass over `m` at `soc`, every rung of `spoken` crossed before it. */
const pass = (
  m: Map<number, AlarmPriority>, soc: number, now: GridWord, k: RecordMarks, spoken: number[],
  { on, ...more }: { before?: GridWord; own?: number | null; older?: number | null; mean?: number | null; on?: (p: AlarmPriority) => boolean } = {},
) => reEscalateGridDrop(m, soc, now.backstopping, on ?? allEnabled, armedAt(soc, spoken), { marks: k, now, ...more });
const critical = (pct: number) => ({ pct, priority: 'critical' });

test('reEscalateGridDrop — v1.221.0: a record the version before would no longer hold is spoken only where the grid is KNOWN to be gone, beside others spoken at any "not backstopping"', () => {
  for (const word of [UNHEARD, DOUBTED]) {
    // 10 % was read back from the state file (`kept`); 8 % was recorded at a crossing of this process.
    const m = owed(10, 8);
    const k = marks({ kept: [10] });
    assert.deepEqual(pass(m, 8, word, k, [10, 8]), [critical(8)], 'nothing known of the grid');
    assert.deepEqual([...m.keys()], [10], 'still owed');
    assert.deepEqual(pass(m, 8, CARRIES, k, [10]), [], 'the grid backstopping: silent, and no less in need of evidence after it');
    assert.deepEqual(pass(m, 8, word, k, [10]), []);
    assert.deepEqual(pass(m, 8, GONE, k, [10]), [critical(10)], 'known to be gone');
    assert.equal(m.size, 0, 'once');
    assert.deepEqual(k, marks(), 'the mark goes with the record');
  }
  // The pool has left the band: nothing is owed, kept or not.
  const m = owed(10);
  const k = marks({ kept: [10], cores: [10], told: [10] });
  assert.deepEqual(pass(m, 12, GONE, k, [10]), []);
  assert.deepEqual([m.size, k], [0, marks()]);
});

test('reEscalateGridDrop — v1.221.0: a kept record is spoken for the rung the POOL IS AT, one line however many wait: "10 percent" is never the last word on a pool at 7', () => {
  // 10 % waited for word of the grid while the pool fell on; 8 % was spoken as it was crossed.
  let m = owed(10);
  assert.deepEqual(pass(m, 7, GONE, marks({ kept: [10] }), [10, 8]), [critical(8)]);
  assert.equal(m.size, 0);
  // Two that waited, and one of this process at the deepest rung, in either order: one line.
  for (const order of [[10, 8, 4], [4, 8, 10]]) {
    m = owed(...order);
    assert.deepEqual(pass(m, 3, GONE, marks({ kept: [10, 8] }), [10, 8, 4]), [critical(4)]);
    assert.equal(m.size, 0);
  }
  // At 8 % exactly the pool is in the 8 % band; at 9 % it is out of it, though that rung has not re-armed.
  assert.deepEqual(pass(owed(10), 8, GONE, marks({ kept: [10] }), [10, 8]), [critical(8)]);
  assert.deepEqual(pass(owed(10), 9, GONE, marks({ kept: [10] }), [10, 8]), [critical(10)]);
  // A reading the engine's drop guard refused has crossed nothing: the deepest rung that WAS crossed, not one it is under.
  assert.deepEqual(reEscalateGridDrop(owed(10), 7, false, allEnabled, { ...armedAt(7, [10, 8]), 8: true }, { marks: marks({ kept: [10] }), now: GONE }), [critical(10)]);
  // Records of this process are spoken each for its own rung, as before.
  assert.deepEqual(pass(owed(10, 8), 7, GONE, marks(), [10, 8]), [critical(10), critical(8)]);
});

test('reEscalateGridDrop — v1.221.0: the lines come back shallowest first, whatever order the records are in: the last critical heard is where the pool is', () => {
  // 10 % waited and is spoken for the rung the pool is at (4); 8 and 4 % are of this process. "At 4 percent", then "at 8 percent" ended a
  // grid drop with the pool at 4 on the 8.
  assert.deepEqual(pass(owed(10, 8, 4), 4, GONE, marks({ kept: [10] }), [10, 8, 4]), [critical(8), critical(4)]);
  assert.deepEqual(pass(owed(4, 10, 8), 4, GONE, marks(), [10, 8, 4]), [critical(10), critical(8), critical(4)]);
});

test('reEscalateGridDrop — v1.221.0: the line for one percent has the HIGHEST priority owed there: a kept "high" record does not take the place of the critical', () => {
  // A ladder of …15:high,10:critical (BATTERY_SOC_LADDER). 15 % waited, and is spoken for the 10 % the pool is at.
  const owes = (...r: Array<[number, AlarmPriority]>) => new Map<number, AlarmPriority>(r);
  const k = () => marks({ kept: [15] });
  assert.deepEqual(pass(owes([15, 'high'], [10, 'critical']), 10, GONE, k(), [15, 10]), [critical(10)]);
  assert.deepEqual(pass(owes([10, 'critical'], [15, 'high']), 10, GONE, k(), [15, 10]), [critical(10)]);
  // Alone it speaks at the priority of the rung the pool is at, where that is the higher.
  assert.equal(BATTERY_SOC_THRESHOLDS.find((t) => t.pct === 10)?.priority, 'critical');
  assert.deepEqual(pass(owes([15, 'high']), 10, GONE, k(), [15, 10]), [critical(10)]);
  // That priority switched off in Alert Settings: its own. Its own switched off: nothing.
  assert.deepEqual(pass(owes([15, 'high']), 10, GONE, k(), [15, 10], { on: (p) => p !== 'critical' }), [{ pct: 10, priority: 'high' }]);
  assert.deepEqual(pass(owes([15, 'high']), 10, GONE, k(), [15, 10], { on: (p) => p !== 'high' }), []);
  // Two that waited, spoken for a rung of a lower priority than either: the higher of theirs, in either order.
  for (const r of [[[15, 'high'], [20, 'critical']], [[20, 'critical'], [15, 'high']]] as Array<Array<[number, AlarmPriority]>>) {
    assert.deepEqual(pass(owes(...r), 15, GONE, marks({ kept: [20, 15] }), [20, 15]), [critical(15)]);
  }
  // Where the rung the pool is at is the lower one, its own stays: a critical owed at 20 % is no medium alarm at 15.
  assert.equal(BATTERY_SOC_THRESHOLDS.find((t) => t.pct === 15)?.priority, 'medium');
  assert.deepEqual(pass(owes([20, 'critical']), 15, GONE, marks({ kept: [20] }), [20, 15]), [critical(15)]);
});

test('reEscalateGridDrop — v1.221.0: a reading ABOVE its band marks a record kept, whatever the grid says on that tick; one the figure never left is spoken at any "not backstopping", as before', () => {
  for (const word of [CARRIES, GONE, UNHEARD]) {
    const m = owed(10);
    const k = marks();
    assert.deepEqual(pass(m, 10, CARRIES, k, [10]), []);
    assert.equal(k.kept.size, 0, 'at its band: as the version before holds it');
    assert.deepEqual(pass(m, 11, word, k, [10]), []);
    assert.deepEqual([...k.kept], [10], 'the version before dropped it here');
    assert.deepEqual(pass(m, 10, UNHEARD, k, [10]), [], 'nothing known: silent, as that version');
    assert.deepEqual(pass(m, 10, GONE, k, [10]), [critical(10)]);
  }
  for (const word of [UNHEARD, DOUBTED, GONE]) assert.deepEqual(pass(owed(10), 9, word, marks(), [10]), [critical(10)]);
});

test('reEscalateGridDrop — v1.221.0: the PANEL\'S figure above its band marks a record kept, though the ladder is fed its Cores\'; one the Cores alone made is not marked by it', () => {
  // The panel keeps 11 %, its Cores stand at 10.
  const dark = { own: 11, mean: 10 };
  const m = owed(10);
  const k = marks();
  assert.deepEqual(pass(m, 10, CARRIES, k, [10], dark), []);
  assert.deepEqual([...k.kept], [10], 'the version before, fed 11 %, let go of it here');
  for (const word of [UNHEARD, DOUBTED]) assert.deepEqual(pass(m, 10, word, k, [10], dark), []);
  assert.deepEqual(pass(m, 10, GONE, k, [10], dark), [critical(10)]);
  assert.equal(m.size, 0);
  // The panel's figure at the band itself: that version holds it still.
  const at = marks();
  assert.deepEqual(pass(owed(10), 9, CARRIES, at, [10], { own: 10, mean: 9 }), []);
  assert.equal(at.kept.size, 0);
  // The Cores alone made it, with the panel's figure far above: something heard of the grid is enough, as ever.
  assert.deepEqual(pass(owed(10), 10, DOUBTED, marks({ cores: [10] }), [10], { own: 80, mean: 10 }), [critical(10)]);
  // Told on their word, then let go of by the version before: from there on a grid known to be gone, by that version's verdict.
  const told = marks({ told: [10] });
  const n = owed(10);
  assert.deepEqual(pass(n, 10, GONE, told, [10], { ...dark, before: UNHEARD }), []);
  assert.deepEqual([...told.kept], [10]);
  assert.deepEqual(pass(n, 10, GONE, told, [10], { ...dark, before: GONE }), [critical(10)]);
  // The panel shows no figure: the fed one is the only one.
  const only = marks();
  assert.deepEqual(pass(owed(10), 10, CARRIES, only, [10], { own: null, mean: null }), []);
  assert.equal(only.kept.size, 0);
});

test('reEscalateGridDrop — v1.225.0: an OLDER body that the cloud serves, its percent above the band, holds a record back as a kept one FOR AS LONG AS IT IS SERVED, and leaves no mark on it: after it the record is spoken at any "not backstopping", as if that body had never come', () => {
  const theOne = { own: 8, mean: null };
  for (const older of [80, 14, 11]) { // 11: inside the two points in which the rung of 10 % does not re-arm
    const m = owed(10, 8), k = marks();
    for (const word of [CARRIES, UNHEARD, DOUBTED]) assert.deepEqual(pass(m, 8, word, k, [10, 8], { ...theOne, older }), [], `${older} %: nothing says that the grid is gone`);
    assert.deepEqual([[...m.keys()], k.kept.size], [[10, 8], 0], '★ both owed as before, and unmarked');
    assert.deepEqual(pass(m, 8, UNHEARD, k, [10, 8], theOne), [critical(10), critical(8)]);
    assert.deepEqual(pass(owed(10, 8), 8, GONE, marks(), [10, 8], { ...theOne, older }), [critical(8)], 'the grid known to be gone while it is served: spoken, once, for where the pool is');
  }
  // Only the rungs under its percent wait.
  const one = owed(10, 8), k = marks();
  assert.deepEqual(pass(one, 8, DOUBTED, k, [10, 8], { ...theOne, older: 10 }), [critical(10)]);
  assert.deepEqual([[...one.keys()], k.kept.size], [[8], 0]);
  // A record that the Cores alone made is not the panel's to hold back; and one a newer reading has marked stays marked.
  assert.deepEqual(pass(owed(10), 10, DOUBTED, marks({ cores: [10] }), [10], { own: 80, mean: 10, older: 90 }), [critical(10)]);
  const kept = marks({ kept: [10] });
  assert.deepEqual(pass(owed(10), 10, DOUBTED, kept, [10], { own: 10, mean: null }), []);
  // One told on the Cores' word waits for the grid of the version before to be known to be gone.
  const told = marks({ told: [10] }), n = owed(10);
  for (const before of [UNHEARD, DOUBTED]) assert.deepEqual(pass(n, 10, GONE, told, [10], { own: 10, mean: 10, older: 14, before }), []);
  assert.deepEqual(pass(n, 10, GONE, told, [10], { own: 10, mean: 10, before: DOUBTED }), [critical(10)]);
});

test('reEscalateGridDrop — v1.221.0: with the panel dark a kept record waits while its CORES read the pool above its band, and is spoken for the rung the pool is at by them', () => {
  // The panel keeps 8 %; both criticals waited.
  const m = owed(10, 8);
  const k = marks({ kept: [10, 8] });
  const at = (mean: number | null) => pass(m, 8, GONE, k, [10, 8], { own: 8, mean });
  assert.deepEqual(at(43), [], '"Backup pool at 8 percent" of a pool at 43 %');
  assert.deepEqual(at(11), []);
  assert.deepEqual([[...m.keys()], [...k.kept]], [[10, 8], [10, 8]], 'still owed');
  assert.deepEqual(at(10), [critical(10)], 'not for the 8 % the panel keeps');
  assert.deepEqual(at(9), []);
  assert.deepEqual(at(8), [critical(8)]);
  assert.equal(m.size, 0);
  // No mean of theirs is held, or it stands under the kept figure (the ladder is then fed it): the fed figure's rung.
  assert.deepEqual(pass(owed(10, 8), 8, GONE, marks({ kept: [10, 8] }), [10, 8], { own: 8, mean: null }), [critical(8)]);
  assert.deepEqual(pass(owed(10, 8), 8, GONE, marks({ kept: [10, 8] }), [10, 8], { own: 60, mean: 8 }), [critical(8)]);
  // One the version before holds is spoken for the kept figure, whatever they read, as that version speaks it.
  assert.deepEqual(pass(owed(10, 8), 8, DOUBTED, marks(), [10, 8], { own: 8, mean: 43 }), [critical(10), critical(8)]);
});

test('reEscalateGridDrop — v1.221.0: a record made on the CORES\' word alone waits for something to be heard of the grid: a doubted one is enough, silence is not', () => {
  const m = owed(10);
  const k = marks({ cores: [10] });
  assert.deepEqual(pass(m, 9, UNHEARD, k, [10]), [], 'Home Assistant is restarting, the panel is dark: nothing says the grid is gone');
  assert.deepEqual([[...m.keys()], [...k.cores]], [[10], [10]], 'still owed, still marked');
  assert.deepEqual(pass(m, 9, DOUBTED, k, [10]), [critical(10)], 'at the reserve floor a grid that is only declared is not trusted');
  assert.deepEqual([m.size, k], [0, marks()], 'and it is used up: the version before never had it');
  assert.deepEqual(pass(owed(10), 9, GONE, marks({ cores: [10] }), [10]), [critical(10)]);
  // For the rung the pool is at, in one line however many wait.
  assert.deepEqual(pass(owed(10, 8), 6, DOUBTED, marks({ cores: [10, 8] }), [10, 8]), [critical(8)]);
  // A deeper rung was announced as a critical while it waited (4 % is crossed, and owes nothing).
  assert.deepEqual(pass(owed(10, 8), 4, DOUBTED, marks({ cores: [10, 8] }), [10, 8, 4]), [critical(4)], '"Backup pool at 8 percent" was the last critical the house heard, with the pool at 4 %');
  // Beside one the version before holds: that one for its own rung, as that version says it.
  assert.deepEqual(pass(owed(10, 8), 8, DOUBTED, marks({ cores: [8] }), [10, 8]), [critical(10), critical(8)]);
  // Read above its band it waits as any kept one does: for a grid known to be gone.
  const above = marks({ cores: [10] });
  const n = owed(10);
  assert.deepEqual(pass(n, 11, DOUBTED, above, [10]), []);
  assert.deepEqual(pass(n, 10, DOUBTED, above, [10]), []);
  assert.deepEqual(pass(n, 10, GONE, above, [10]), [critical(10)]);
  // Above its band is what the CORES say of it, on whose word it was made, though the ladder is fed a lower figure the panel keeps.
  const theirs = marks({ cores: [10] });
  const o = owed(10);
  assert.deepEqual(pass(o, 8, DOUBTED, theirs, [10], { own: 8, mean: 12 }), []);
  assert.deepEqual([...theirs.kept], [10]);
  assert.deepEqual(pass(o, 8, GONE, theirs, [10], { own: 8, mean: 11 }), []);
  assert.deepEqual(pass(o, 8, GONE, theirs, [10], { own: 8, mean: 10 }), [critical(10)]);
});

test('reEscalateGridDrop — v1.221.0: spoken on the Cores\' word where the version before still sees the grid carry the pool, a record is spoken ONCE there and is still owed when the grid goes', () => {
  const m = owed(15);
  const k = marks();
  // The Cores stand at the reserve floor; the panel's own kept figure does not (`before`).
  assert.deepEqual(pass(m, 15, DOUBTED, k, [15], { before: CARRIES }), [critical(15)]);
  assert.deepEqual([[...m.keys()], [...k.told]], [[15], [15]], 'the version before holds it');
  assert.deepEqual(pass(m, 15, DOUBTED, k, [15], { before: CARRIES }), [], 'once');
  assert.deepEqual(pass(m, 15, CARRIES, k, [15]), []);
  assert.deepEqual(pass(m, 15, UNHEARD, k, [15]), [critical(15)], 'and here that version speaks it');
  assert.deepEqual([m.size, k], [0, marks()]);
  // Both verdicts the same: used up at once, as before.
  const n = owed(15);
  assert.deepEqual(pass(n, 15, DOUBTED, marks(), [15], { before: DOUBTED }), [critical(15)]);
  assert.equal(n.size, 0);
  // A record that version does not hold (it had forgotten it, or never had it) is used up where the Cores' word speaks it.
  for (const [mark, word] of [['kept', GONE], ['cores', DOUBTED]] as const) {
    const theirs = owed(15);
    const only = marks({ [mark]: [15] });
    assert.deepEqual(pass(theirs, 15, word, only, [15], { before: CARRIES }), [critical(15)]);
    assert.deepEqual([theirs.size, only], [0, marks()], `${mark}: there is nothing that version would say when the grid goes`);
  }
  // Its priority switched off: nothing is said on the Cores' word, and it is still owed as that version owes it.
  const off = owed(15);
  assert.deepEqual(pass(off, 15, DOUBTED, marks(), [15], { before: CARRIES, on: () => false }), []);
  assert.deepEqual([...off.keys()], [15]);
  // Told, then read above its band: it waits for a grid known to be gone by the word of the version before.
  const late = marks({ told: [15] });
  const o = owed(15);
  assert.deepEqual(pass(o, 16, DOUBTED, late, [15], { before: CARRIES }), []);
  assert.deepEqual(pass(o, 15, GONE, late, [15], { before: CARRIES }), []);
  assert.deepEqual(pass(o, 15, DOUBTED, late, [15], { before: UNHEARD }), []);
  assert.deepEqual(pass(o, 15, GONE, late, [15], { before: GONE }), [critical(15)]);
});

test('noteCrossing — v1.221.0: what a crossing leaves on record, and marked how', () => {
  const t = { pct: 10, priority: 'critical' as const };
  const after = (own: boolean, onGrid: boolean, before: GridWord, had: RecordMarks = marks({ kept: [10], cores: [10], told: [10] }), rungT: { pct: number; priority: AlarmPriority } = t) => {
    const records = owed(10);
    noteCrossing(rungT, own, onGrid, before, records, had);
    return [[...records], had];
  };
  const rec = [[10, 'critical']];
  assert.deepEqual(after(true, true, CARRIES), [rec, marks()], 'an advisory of the panel\'s own figure: an ordinary record, whatever it was before');
  assert.deepEqual(after(false, true, CARRIES), [rec, marks({ cores: [10] })], 'an advisory on the Cores\' word alone');
  assert.deepEqual(after(true, false, CARRIES), [rec, marks({ told: [10] })], 'a critical on the Cores\' word where the version before says an advisory');
  assert.deepEqual(after(false, false, CARRIES), [[], marks()], 'a critical on their word alone: that version has nothing to say later');
  for (const own of [true, false]) assert.deepEqual(after(own, false, UNHEARD), [[], marks()], 'a critical by both verdicts');
  // A rung that is no critical is owed nothing.
  assert.deepEqual(after(true, false, CARRIES, marks({ told: [10] }), { pct: 10, priority: 'medium' }), [[], marks()]);
});

/* ── v1.221.0 — what a reading that crossed several rungs speaks ───────── */

type Rung = { t: { pct: number; priority: AlarmPriority }; priority: AlarmPriority; onGrid: boolean };
const on = (...enabled: AlarmPriority[]) => (p: AlarmPriority) => enabled.includes(p);
const ALL: AlarmPriority[] = ['low', 'medium', 'high', 'critical'];
const rung = (pct: number, priority: AlarmPriority): Rung => ({ t: { pct, priority }, priority, onGrid: false });
/** A critical rung on the grid: announced as a low-priority advisory. */
const advisory = (pct: number): Rung => ({ t: { pct, priority: 'critical' }, priority: 'low', onGrid: true });
/** A reading's rungs in the engine's order (shallowest first), each at the priority it is announced at. */
const onGrid: Rung[] = [rung(20, 'medium'), rung(15, 'medium'), advisory(10)];
const offGrid: Rung[] = [rung(20, 'medium'), rung(15, 'medium'), rung(10, 'critical')];

test('spokenCrossing — with every priority on, a reading of the panel\'s figure speaks its deepest rung, as before', () => {
  assert.deepEqual(spokenCrossing(onGrid, on(...ALL), null), onGrid[2]);
  assert.deepEqual(spokenCrossing(offGrid, on(...ALL), null), offGrid[2]);
  assert.deepEqual(spokenCrossing([onGrid[0]], on(...ALL), null), onGrid[0]);
  assert.equal(spokenCrossing([], on(...ALL), null), null);
});

test('spokenCrossing — the priority of the deepest rung that is SWITCHED ON, the percent of the deepest rung CROSSED: with the low priority off, 20, 15 and 10 % crossed on the grid are a medium alarm "at 10 percent", not nothing', () => {
  // On the grid the 10 % critical is announced as a low-priority advisory, and the medium rungs keep their priority.
  assert.deepEqual(spokenCrossing(onGrid, on('medium', 'high', 'critical'), null), rung(10, 'medium'));
  // Off the grid the same reading speaks its critical, whatever the low toggle says.
  assert.deepEqual(spokenCrossing(offGrid, on('medium', 'high', 'critical'), null), offGrid[2]);
  // Only the critical priority on: on the grid nothing of this reading may be announced.
  assert.equal(spokenCrossing(onGrid, on('critical'), null), null);
  assert.deepEqual(spokenCrossing(offGrid, on('critical'), null), offGrid[2]);
  assert.equal(spokenCrossing(onGrid, on(), null), null, 'every priority off');
  // Never the percent of the rung the priority comes from: 28 → 3 % in one reading with the critical priority off was
  // announced "Backup pool at 15 percent".
  const deep = [rung(20, 'medium'), rung(15, 'medium'), rung(10, 'critical'), rung(8, 'critical'), rung(4, 'critical')];
  assert.deepEqual(spokenCrossing(deep, on('low', 'medium', 'high'), null), rung(4, 'medium'));
  assert.deepEqual(spokenCrossing(deep, on('low', 'medium', 'high'), deep[4]), rung(4, 'medium'));
});

test('spokenCrossing — a STAND-IN reading speaks at the HIGHEST priority it crossed that is switched on: 15 and 10 % on the grid are one medium alarm at 10 %, not an advisory', () => {
  assert.deepEqual(spokenCrossing(onGrid, on(...ALL), advisory(10)), rung(10, 'medium'));
  // Off the grid the deepest rung is the most severe: the same line as any reading's.
  assert.deepEqual(spokenCrossing(offGrid, on(...ALL), offGrid[2]), offGrid[2]);
  // The medium priority off: the advisory, which is the deepest of the low ones, and still the grid's advisory.
  assert.deepEqual(spokenCrossing([rung(40, 'low'), ...onGrid], on('low', 'high', 'critical'), advisory(10)), onGrid[2]);
  // Of equals the deepest: a 30 % low and a 10 % advisory are both low; the advisory's words are the ones for 10 %.
  assert.deepEqual(spokenCrossing([rung(40, 'low'), rung(30, 'low'), advisory(10)], on(...ALL), advisory(10)), advisory(10));
  assert.equal(spokenCrossing(onGrid, on('critical'), advisory(10)), null);
  assert.equal(spokenCrossing([], on(...ALL), advisory(10)), null);
});

test('spokenCrossing — a STAND-IN reading at which the panel\'s KEPT figure crosses rungs far above the pool speaks at the percent the POOL is at, its rung counting for the priority', () => {
  // One body of 11 %, taken by the drop guard ten minutes later, with the pool read at 8 % by its Cores.
  const kept = [rung(50, 'low'), rung(20, 'medium'), rung(15, 'medium')];
  assert.deepEqual(spokenCrossing(kept, on(...ALL), rung(8, 'critical')), rung(8, 'critical'), '"Medium priority alarm. Backup pool at 15 percent." was the last line heard, a minute after the critical for 8');
  // On the grid that rung is an advisory; the medium alarm the kept figure is owed is made, at the pool's percent.
  assert.deepEqual(spokenCrossing(kept, on(...ALL), advisory(8)), rung(8, 'medium'));
  assert.deepEqual(spokenCrossing(kept, on('low', 'high', 'critical'), advisory(8)), advisory(8), 'of equals the deepest');
  // The critical priority off: the medium alarm, still not at 15.
  assert.deepEqual(spokenCrossing(kept, on('low', 'medium', 'high'), rung(8, 'critical')), rung(8, 'medium'));
  assert.equal(spokenCrossing(kept, on('high'), rung(8, 'critical')), null);
  // The pool's rung is among the ones crossed, as in every ordinary fall: it is not counted twice.
  assert.deepEqual(spokenCrossing(offGrid, on(...ALL), rung(10, 'critical')), offGrid[2]);
});

test('rungStoodAt — the deepest rung a pool is at or under, as it is announced after the grid decision', () => {
  assert.deepEqual(rungStoodAt(8, false), { t: { pct: 8, priority: 'critical' }, priority: 'critical', onGrid: false });
  assert.deepEqual(rungStoodAt(8, true), { t: { pct: 8, priority: 'critical' }, priority: 'low', onGrid: true });
  assert.equal(rungStoodAt(8.4, false)?.t.pct, 10);
  assert.equal(rungStoodAt(50, true)?.t.pct, 50);
  assert.equal(rungStoodAt(0, false)?.t.pct, 2);
  assert.equal(rungStoodAt(50.5, false), null, 'above them all');
});

test('spokenCrossing — it makes a line, and changes nothing it was given', () => {
  const given = onGrid.map((r) => ({ ...r, t: { ...r.t } }));
  spokenCrossing(given, on(...ALL), advisory(8));
  assert.deepEqual(given, onGrid);
});

/* ── v1.221.0 — a grid known to be gone, and nothing heard of it ───────── */

test('gridKnownGone — "not backstopping" with the resolver\'s word that the grid is known to be gone; a verdict that does not say is taken at its word', () => {
  assert.equal(gridKnownGone({ backstopping: false, knownGone: true }), true);
  assert.equal(gridKnownGone({ backstopping: false, knownGone: false }), false, 'the safe answer to nothing heard');
  assert.equal(gridKnownGone({ backstopping: false }), true);
  for (const knownGone of [true, false, undefined]) assert.equal(gridKnownGone({ backstopping: true, knownGone }), false);
});

test('gridWord — the resolver\'s verdict in the pass\'s three words; a verdict that says neither is taken at its word', () => {
  assert.deepEqual(gridWord({ backstopping: false, knownGone: true, presenceUnknown: false }), GONE);
  assert.deepEqual(gridWord({ backstopping: false, knownGone: false, presenceUnknown: true }), UNHEARD);
  assert.deepEqual(gridWord({ backstopping: false, knownGone: false, presenceUnknown: false }), DOUBTED);
  assert.deepEqual(gridWord({ backstopping: false }), GONE);
  // Only an old body of the panel says that the grid is gone: nothing is heard of it now.
  assert.deepEqual(gridWord({ backstopping: false, knownGone: false, oldWord: true }), UNHEARD);
  // Nothing said of the grid, or only by that old body, and the Cores measure the drain at the reserve: it is known to be gone.
  assert.deepEqual(gridWord({ backstopping: false, knownGone: true, presenceUnknown: true }), GONE);
  assert.deepEqual(gridWord({ backstopping: false, knownGone: true, oldWord: true }), GONE);
  for (const knownGone of [true, false, undefined]) for (const presenceUnknown of [true, false, undefined]) {
    assert.deepEqual(gridWord({ backstopping: true, knownGone, presenceUnknown }), CARRIES);
  }
  assert.deepEqual(newRecordMarks(), marks());
});
