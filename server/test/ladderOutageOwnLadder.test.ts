/**
 * v1.221.0 — THE OPERATOR'S OWN LADDER (BATTERY_SOC_LADDER), WITH A `high` RUNG ABOVE THE CRITICAL ONES, AND WHAT IS OWED.
 *
 * On the grid a high rung is announced as an advisory like a critical one, so it too leaves a record of the alarm it owes.
 * A record is now kept until its rung re-arms, and one that waited is spoken for the rung the pool is at
 * (src/socGridDispatch.ts reEscalateGridDrop). With the built-in ladder every rung that leaves a record is critical. With
 * 20:high above 10:critical, the record of the 20 % rung said "High priority alarm. Backup pool at 10 percent." in the
 * place of the critical owed at 10, or beside the critical the very same reading had just announced.
 *
 * The ladder is read when the alarm's module loads, so this file names it before anything is imported. On the real store,
 * ladders and grid resolver, on the three plants (helpers/ladderPlants.ts). Serials are made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PanelAnswer, PollStep } from './helpers/ladderOutageRig.js';

process.env.RIG_SOC_LADDER = '50:low,30:medium,20:high,10:critical,5:critical';
const { PLANTS, plantOf } = await import('./helpers/ladderPlants.js');
const { PANEL } = await import('./helpers/ladderOutageRig.js');
const { socAlarmMessage, BATTERY_SOC_THRESHOLDS } = await import('../src/batterySocAlarm.js');

/** The words of the 10 % rung at a high rung's priority. */
const highAt10 = (which: string): string => socAlarmMessage({ pct: 10, priority: 'high' }, which === 'the other panel of two' ? 'Garage Panel' : undefined);

test('the ladder of this file is the operator\'s, not the built-in one', () => {
  assert.deepEqual(BATTERY_SOC_THRESHOLDS.map((t) => `${t.pct}:${t.priority}`), ['50:low', '30:medium', '20:high', '10:critical', '5:critical']);
});

for (const which of PLANTS) {
  /** The plant, its reserve far under the rungs, no Core reporting; `at` is one poll whose replies are ticks of their own. */
  const plant = (t: Parameters<typeof plantOf>[0], off: string[] = []) => {
    const p = plantOf(t, which, { reserve: 3, realGrid: true, isPriorityEnabled: (x) => !off.includes(x) });
    return { p, at: (pool: number, gridSta: 0 | 1): Promise<void> => p.r.poll({ ...p.step({ pool, gridSta }, 'offline'), order: [p.sn] }) };
  };

  test(`★★★ ${which}: 20 % (high) on the grid, one reading of 21 %, then 10 % (critical) on the grid; the grid is lost: the CRITICAL for 10 %, one line`, async (t) => {
    const { p, at } = plant(t);
    for (const pool of [40, 25, 20, 21, 15, 10]) await at(pool, 1);
    assert.deepEqual(p.fresh(), [p.say(30), p.advisory(20, false), p.advisory(10, false)]);
    assert.deepEqual(p.owed(), [20, 10]);
    await at(10, 0);
    assert.deepEqual(p.fresh(), [p.say(10)], 'said here: "High priority alarm. Backup pool at 10 percent.", and no critical');
    assert.equal(p.r.announced.at(-1)?.priority, 'critical', 'and it plays as one');
    assert.deepEqual(p.owed(), []);
  });

  test(`★★★ ${which}: the 10 % rung crossed at the very reading that says the grid is gone, a high one still owed: the critical alone`, async (t) => {
    const { p, at } = plant(t);
    for (const pool of [40, 25, 20, 21, 15]) await at(pool, 1);
    p.fresh();
    await at(10, 0);
    assert.deepEqual(p.fresh(), [p.say(10)], 'the two sentences differ in their priority alone, and both were said');
    assert.deepEqual(p.owed(), []);
  });

  test(`★★ ${which}: the grid lost with the pool between the two: the high alarm, for its own rung`, async (t) => {
    const { p, at } = plant(t);
    for (const pool of [40, 25, 20, 21, 15]) await at(pool, 1);
    p.fresh();
    await at(15, 0);
    assert.deepEqual(p.fresh(), [p.say(20)]);
    assert.equal(p.r.announced.at(-1)?.priority, 'high');
    await at(10, 0);
    assert.deepEqual(p.fresh(), [p.say(10)]);
  });

  test(`★★ ${which}: the critical priority switched off: the high record speaks for the rung the pool is at, at its own priority; the high one off: the critical is owed as before`, async (t) => {
    const noCritical = plant(t, ['critical']);
    for (const pool of [40, 25, 20, 21, 15, 10]) await noCritical.at(pool, 1);
    noCritical.p.fresh();
    await noCritical.at(10, 0);
    assert.deepEqual(noCritical.p.fresh(), [highAt10(which)]);
    const noHigh = plant(t, ['high']);
    for (const pool of [40, 25, 20, 21, 15, 10]) await noHigh.at(pool, 1);
    noHigh.p.fresh();
    await noHigh.at(10, 0);
    assert.deepEqual(noHigh.p.fresh(), [noHigh.p.say(10)]);
  });

  test(`★★★ ${which}: the alarm owed at 20 % is asked for on the CORES' word at the reserve floor, a grid that is only declared, and the add-on restarts in that minute: the state file has it as asked for, and it is not asked for a second time on their word`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    // A reserve of 15 %: its floor begins at 16.5. The panel is listed online and its body of 20 % is served again.
    const p = plantOf(t, which, { reserve: 15, realGrid: true, pinOnFile: true });
    const at = (panel: PanelAnswer, soc: number): PollStep => p.step(panel, { soc, inW: 0, outW: 700 }, { soc, outW: 700 });
    for (const pool of [24, 22, 20]) await p.r.polls(3, at({ pool, gridSta: 1 }, pool));
    assert.deepEqual(p.fresh(), [p.advisory(20, false)]);
    await p.r.polls(12, at('replay', 18));
    assert.deepEqual(p.fresh(), []);
    for (let i = 0; i < 6 && p.r.announced.length === 1; i++) await p.r.poll(at('replay', 16));
    assert.deepEqual(p.fresh(), [p.say(20)], 'the Cores stand inside the floor');
    assert.deepEqual([p.owed(), p.r.file(p.sn === PANEL ? undefined : p.sn)?.told], [[20], [20]], 'still owed when the grid goes, and on file as asked for');
    p.r.restart();
    await p.r.polls(8, at('replay', 14));
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc], ['cores-below', 14]);
    assert.equal(p.r.verdict(p.sn, 14).knownGone, true, 'a point under the reserve the Cores measure the drain: by their percent the grid is known to be gone');
    assert.deepEqual(p.fresh(), [], 'and it has been said');
    await p.r.poll(at({ pool: 14, gridSta: 0 }, 14));
    assert.deepEqual(p.fresh(), [p.say(20)], 'the panel itself says so: said once more, as the version before says it');
    assert.deepEqual(p.owed(), []);
  });
}
