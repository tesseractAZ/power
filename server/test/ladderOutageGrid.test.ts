/**
 * v1.221.0 — A CRITICAL THE LADDER STILL OWES, AND THE GRID VERDICT IT WAITS FOR, on the real store, the real ladders and
 * the REAL grid resolver (gridState.ts), each reply of a poll a tick of its own where a case says so.
 *
 * On the grid a rung at 10 % or below is announced as an advisory ("no action needed"), and the critical it owes is kept
 * on record for the moment the grid stops carrying the house. That record used to live in memory, and only until the pool
 * was read a point above its rung: a restart forgot it, and a pool at 10 %, 11 %, 10 % again said nothing at a grid drop
 * until 8 %. It is now kept until its rung re-arms, and is on file.
 *
 * Kept longer, it meets verdicts it never met before. "Not backstopping" is the resolver's safe answer to a grid that is
 * gone AND to one of which nothing is known: in the first poll after EVERY start with the pool at its reserve floor (a
 * Core's meter counts only once it has changed in the process), and all the time on a plant with no Core reporting while
 * the sun carries the house and the main line reads 0 W. Spoken on that, a restart said "Critical alarm. Backup pool at 10
 * percent. Restore charge immediately." for a grid that had never failed. Such a record is spoken where the grid is KNOWN
 * to be gone (gridState.ts knownGone; socGridDispatch.ts reEscalateGridDrop): measured or reported absent, or a drain
 * that the Cores' own streams measure with the pool at its reserve.
 *
 * Every case runs on one panel, on the house panel of a plant with two, and on that plant's other panel. The decision,
 * pure: test/socGridDispatch.test.ts. The resolver's field: test/poolCoverageGate.test.ts. Serials are made up.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { MIN, ha, GRID_ENTITY } from './helpers/ladderOutageRig.js';
import type { CoreAnswer, PanelAnswer, PollStep, StreamAnswer } from './helpers/ladderOutageRig.js';
import { PLANTS, plantOf, type Which } from './helpers/ladderPlants.js';

/** The pool under test on one of the three plants, its grid verdict the resolver's own, over a reserve of 10 % (the
 *  reserve floor is a point and a half above it: gridState.ts floorSlackPct). */
const plant = (t: TestContext, which: Which) => plantOf(t, which, { realGrid: true, reserve: 10, pinOnFile: true });
/** A Core that stands idle at `soc` (a little goes in: the pool is held at its floor), and one that carries the house. */
const idle = (soc: number): CoreAnswer => ({ soc, inW: 40, outW: 0 });
const carries = (soc: number): CoreAnswer => ({ soc, inW: 0, outW: 700 });
/** What a Core's own stream measures of its pack (it carries no unit percent here: the ladders go on reading the panel). */
const gives = (outW: number): StreamAnswer => ({ outW });

/** The pool comes down to its reserve on the grid (12, 11, 10 %), 1.5 kW through the main: the advisory, and a critical owed. */
async function toTheFloor(p: ReturnType<typeof plant>, cores: (soc: number) => CoreAnswer = idle, body: object = { gridSta: 1, gridWatt: 1500 }): Promise<void> {
  for (const pool of [12, 11, 10]) await p.r.poll(p.step({ pool, ...body }, cores(pool)));
  assert.deepEqual(p.fresh(), [p.advisory(10)], 'on the grid: "no action needed"');
  assert.deepEqual(p.owed(), [10], 'and the critical it owes is on file');
}

for (const which of PLANTS) {
  test(`★★★ ${which}: a restart with the pool at its reserve floor and the grid up is silent, whatever the first poll can tell; the grid lost after it is spoken, once`, async (t) => {
    const p = plant(t, which);
    await toTheFloor(p);
    await p.r.polls(3, p.step({ pool: 10, gridSta: 1 }, idle(10))); // Grid OK, 0 W on the main at this moment
    p.r.restart();
    await p.r.poll();
    const v = p.r.verdict(p.sn);
    assert.deepEqual([v.present, v.backstopping, v.knownGone], [true, false, false], 'the first poll: Grid OK, no import, and no Core\'s meter counts yet');
    assert.deepEqual(p.fresh(), [], 'spoken here: "Critical alarm. Backup pool at 10 percent. Restore charge immediately." for a grid that had never failed');
    assert.deepEqual(p.owed(), [10], 'still owed');
    await p.r.polls(3);
    assert.equal(p.r.verdict(p.sn).backstopping, true, 'from the second poll on every Core is heard and idle');
    assert.deepEqual(p.fresh(), []);
    await p.r.poll(p.step({ pool: 10, gridSta: 0 }, carries(10)));
    assert.deepEqual(p.fresh(), [p.say(10)], 'the grid is lost: the version before had forgotten the critical at the restart, and said nothing until 8 %');
    await p.r.polls(3);
    assert.deepEqual(p.fresh(), [], 'once');
    assert.deepEqual(p.owed(), []);
  });

  test(`★★★ ${which}: the cloud out for eight minutes from the start, then the Cores' replies before the panel's: silent with 1.4 kW coming in`, async (t) => {
    const p = plant(t, which);
    await toTheFloor(p);
    p.r.restart();
    p.r.advance(8 * MIN); // the boot gate's bound is long past: the ladders read what exists from the first reply on
    await p.r.poll({ ...p.step({ pool: 10, gridSta: 1, gridWatt: 1400 }, idle(10)), order: [...p.own, p.sn] });
    assert.deepEqual(p.fresh(), [], 'a wait of five minutes, counted from the start, was used up by the outage');
    assert.deepEqual(p.owed(), [10]);
    await p.r.poll(p.step({ pool: 10, gridSta: 0 }, carries(10)));
    assert.deepEqual(p.fresh(), [p.say(10)]);
  });

  test(`★★★ ${which}: the panel left out of the list for six minutes from the start, then a quota that fails, then its body: silent; the clock set an hour on and back meanwhile: silent`, async (t) => {
    const p = plant(t, which);
    await toTheFloor(p);
    p.r.restart();
    await p.r.polls(6, p.step('unlisted', idle(10)));
    await p.r.polls(2, p.step('fails', idle(10)));
    p.r.advance(60 * MIN);
    await p.r.poll();
    p.r.advance(-120 * MIN);
    await p.r.poll();
    await p.r.poll({ ...p.step({ pool: 10, gridSta: 1, gridWatt: 1400 }, idle(10)), order: [...p.own, p.sn] });
    assert.deepEqual(p.fresh(), []);
    assert.deepEqual(p.owed(), [10]);
    await p.r.poll(p.step({ pool: 10, gridSta: 0 }, carries(10)));
    assert.deepEqual(p.fresh(), [p.say(10)]);
  });

  test(`★★★ ${which}, NO CORE REPORTING: a night at the floor with one restart in it, or with one reading of 11 %; in the morning the main line reads 0 W with Grid OK: silent. A grid lost then is spoken`, async (t) => {
    for (const between of ['a restart', 'one reading of 11 %'] as const) {
      await t.test(between, async (st) => {
        const p = plant(st, which);
        await toTheFloor(p, () => 'offline');
        if (between === 'a restart') p.r.restart();
        else await p.r.poll(p.step({ pool: 11, gridSta: 1, gridWatt: 1500 }, 'offline'));
        await p.r.polls(10, p.step({ pool: 10, gridSta: 1, gridWatt: 1500 }, 'offline'));
        await p.r.polls(5, p.step({ pool: 10, gridSta: 1, gridWatt: 0 }, 'offline'));
        const v = p.r.verdict(p.sn);
        assert.deepEqual([v.present, v.backstopping, v.knownGone], [true, false, false], 'no Core can say that the pool is not draining');
        assert.deepEqual(p.fresh(), [], 'the version before had dropped the record, and was silent here; kept, it said a critical with the grid up');
        assert.deepEqual(p.owed(), [10]);
        await p.r.poll(p.step({ pool: 10, gridSta: 0 }, 'offline'));
        assert.deepEqual(p.fresh(), [p.say(10)]);
      });
    }
    // Control: the record of before, made in this process and never read above. The version before speaks it at the first "not
    // backstopping", whatever that rests on, and so does this one.
    await t.test('control, neither: spoken at the first 0 W, as before', async (st) => {
      const p = plant(st, which);
      await toTheFloor(p, () => 'offline');
      await p.r.polls(2, p.step({ pool: 10, gridSta: 1, gridWatt: 0 }, 'offline'));
      assert.deepEqual(p.fresh(), [p.say(10)]);
    });
  });

  test(`★★★ ${which}: 10 % on the grid, 11 %, 10 % again with the grid down: the critical at 10 %. The version before had dropped it at the 11 %, and said nothing until 8 %`, async (t) => {
    const p = plant(t, which);
    await toTheFloor(p);
    await p.r.poll(p.step({ pool: 11, gridSta: 1, gridWatt: 1500 }, idle(11)));
    await p.r.poll(p.step({ pool: 11, gridSta: 0 }, carries(11)));
    assert.deepEqual(p.fresh(), [], 'the pool is read above the rung: not spoken there');
    await p.r.poll(p.step({ pool: 10, gridSta: 0 }, carries(10)));
    assert.deepEqual(p.fresh(), [p.say(10)]);
    await p.r.poll(p.step({ pool: 9, gridSta: 0 }, carries(9)));
    assert.deepEqual(p.fresh(), []);
  });

  test(`★★★ ${which}: the grid lost while the add-on was down is spoken at the first poll that says so`, async (t) => {
    const p = plant(t, which);
    await toTheFloor(p);
    p.r.restart();
    await p.r.poll(p.step({ pool: 10, gridSta: 0 }, carries(10)));
    assert.deepEqual(p.fresh(), [p.say(10)]);
    await p.r.polls(2);
    assert.deepEqual(p.fresh(), []);
  });

  test(`★★ ${which}: the next rung crossed at the very reading that says the grid is gone: one line, not the same one twice`, async (t) => {
    const p = plant(t, which);
    await toTheFloor(p);
    p.r.restart();
    await p.r.poll(p.step({ pool: 8, gridSta: 0 }, carries(8)));
    assert.deepEqual(p.fresh(), [p.say(8)], 'the critical owed for 10 % is spoken for the rung the pool is at, and this reading has just said that one');
    assert.deepEqual(p.owed(), [], 'nothing is owed any more');
    await p.r.polls(3);
    assert.deepEqual(p.fresh(), []);
  });

  test(`★★★ ${which}: a grid that is only DECLARED and a panel that does not report it: after a restart the record waits, and a drain the Cores MEASURE at the floor speaks it`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    const p = plant(t, which);
    if (which !== 'one panel') { // no panel of this plant reports its grid
      const declared = p.step;
      p.step = (panel, cores, streams) => ({ ...declared(panel, cores, streams), [p.key(p.other)]: { pool: 60 } });
    }
    await toTheFloor(p, idle, { gridWatt: 1500 });
    p.r.restart();
    await p.r.polls(4, p.step({ pool: 10 }, idle(10)));
    const v = p.r.verdict(p.sn);
    assert.deepEqual([v.backstopping, v.knownGone], [false, false], 'declared, no flow, every Core heard and idle: nothing says that it is gone');
    assert.deepEqual(p.fresh(), []);
    await p.r.poll(p.step({ pool: 10 }, { soc: 10, outW: 95 }, gives(95)));
    assert.deepEqual(p.fresh(), [], 'what a Core draws for itself is no drain');
    await p.r.poll(p.step({ pool: 10 }, carries(10), gives(700)));
    assert.deepEqual(p.fresh(), [p.say(10)], 'the house is on the pool');
  });

  test(`★★★ ${which}: the cloud's copy of the Cores goes on showing the 700 W they gave before the grid took the house, their streams 0 W: that is no drain, and the record waits`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    const p = plant(t, which);
    if (which !== 'one panel') {
      const declared = p.step;
      p.step = (panel, cores, streams) => ({ ...declared(panel, cores, streams), [p.key(p.other)]: { pool: 60 } });
    }
    await toTheFloor(p, idle, { gridWatt: 1500 });
    p.r.restart();
    await p.r.polls(6, p.step({ pool: 10 }, carries(10), gives(0)));
    const v = p.r.verdict(p.sn);
    assert.deepEqual([v.backstopping, v.knownGone], [false, false], 'reason enough not to trust the grid; no proof that it is gone');
    assert.deepEqual(p.fresh(), [], 'read from the cloud\'s copy it was a drain of 700 W a Core, and a critical, with the house on the grid');
    assert.deepEqual(p.owed(), [10]);
    await p.r.poll(p.step({ pool: 10 }, carries(10), gives(700)));
    assert.deepEqual(p.fresh(), [p.say(10)]);
  });

  test(`★★★ ${which}: the pool a point above its reserve gives as on every evening, the grid there and only DECLARED: no critical from a record that waits; at the reserve the same drain is a grid that did not take the house`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    const p = plantOf(t, which, { realGrid: true, reserve: 9, pinOnFile: true });
    if (which !== 'one panel') {
      const declared = p.step;
      p.step = (panel, cores, streams) => ({ ...declared(panel, cores, streams), [p.key(p.other)]: { pool: 60 } });
    }
    await toTheFloor(p, idle, { gridWatt: 1500 });
    p.r.restart();
    await p.r.polls(10, p.step({ pool: 10 }, carries(10), gives(700)));
    assert.equal(p.r.verdict(p.sn).backstopping, false, '10 % is inside the slack above a reserve of 9: the grid is not trusted there');
    assert.deepEqual(p.fresh(), [], 'the panel hands the house over at 9 %: until then the pool gives');
    assert.deepEqual(p.owed(), [10]);
    await p.r.polls(2, p.step({ pool: 9 }, carries(9), gives(700)));
    assert.deepEqual(p.fresh(), [p.say(10)], 'at its reserve and still giving: spoken, once');
  });

  test(`★★★ ${which}: restarted with the panel dark and nothing known of the grid: the record waits, as the version before had none; the next rung is spoken as it is crossed; and when the grid is known to be gone the record speaks for the rung the pool is AT`, async (t) => {
    const p = plant(t, which);
    await toTheFloor(p);
    p.r.restart();
    // On a plant with two panels the other one says nothing of the grid either.
    const dark = (cores: CoreAnswer): PollStep => ({ ...p.step('offline', cores), ...(which === 'one panel' ? {} : { [p.key(p.other)]: 'offline' as const }) });
    await p.r.polls(20, dark(carries(10)));
    assert.deepEqual(p.fresh(), []);
    assert.deepEqual(p.owed(), [10]);
    await p.r.polls(2, dark(carries(8)));
    assert.deepEqual(p.fresh(), [p.say(8)]);
    assert.deepEqual(p.owed(), [10], 'still waiting');
    // The panel reports again: its grid is gone.
    await p.r.poll(p.step({ pool: 8, gridSta: 0 }, carries(8)));
    assert.deepEqual(p.fresh(), [p.say(8)], 'spoken for its own rung, "10 percent" was the last critical the house heard, with the pool at 8');
    assert.deepEqual(p.owed(), []);
    await p.r.polls(3);
    assert.deepEqual(p.fresh(), []);
  });

  test(`★★★ ${which}: restarted at 8 %, then the panel dark with that figure all day, the sun filling the pool to 43 %: the evening's drain, the grid there and only DECLARED, is no critical for 8 %; where the grid does not take the house at the reserve, each is spoken at the level the Cores read`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    const p = plant(t, which);
    const at = (panel: PanelAnswer, soc: number, outW: number): PollStep => ({
      ...p.step(panel, { soc, inW: outW > 0 ? 0 : 900, outW }, { soc, outW, inW: outW > 0 ? 0 : 900 }), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }),
    });
    await toTheFloor(p);
    await p.r.polls(2, p.step({ pool: 8, gridSta: 1, gridWatt: 1500 }, idle(8)));
    assert.deepEqual(p.fresh(), [p.advisory(8)]);
    p.r.restart();
    await p.r.polls(2, at({ pool: 8, gridSta: 1, gridWatt: 1500 }, 8, 0));
    for (let soc = 8; soc < 43; soc += 2) await p.r.poll(at('offline', soc, 0));
    await p.r.polls(4, at('offline', 43, 0));
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc, p.r.feed(p.sn)?.standIn?.pct], ['kept', 8, 43]);
    assert.deepEqual(p.owed(), [10, 8]);
    // The evening: the pool carries the house, as on every evening.
    await p.r.polls(4, at('offline', 43, 700));
    const v = p.r.verdict(p.sn);
    assert.deepEqual([v.backstopping, v.knownGone], [false, false], 'by the kept 8 % the grid is not trusted, as before; a drain at 43 % does not say that it is gone');
    assert.deepEqual(p.fresh(), [], 'spoken here: "Critical alarm. Backup pool at 8 percent. Restore charge immediately.", with the pool at 43 % and the grid there');
    for (let soc = 41; soc > 10; soc -= 2) await p.r.poll(at('offline', soc, 700));
    await p.r.polls(4, at('offline', 10, 700));
    assert.deepEqual(p.fresh(), [], 'at 10 % by its Cores the panel can stand at 11 yet, and has not handed the house over');
    assert.deepEqual(p.owed(), [10, 8]);
    await p.r.polls(3, at('offline', 9, 700));
    assert.deepEqual(p.fresh(), [p.say(10)], 'under its reserve and still giving: the grid did not take the house');
    await p.r.polls(3, at('offline', 8, 700));
    assert.deepEqual(p.fresh(), [p.say(8)], 'the critical for 8 % waited until its Cores read the pool there');
    assert.deepEqual(p.owed(), []);
  });

  test(`★★★ ${which}: restarted at its reserve of 10 %, the panel then dark with that figure, the grid only DECLARED: its Cores read down to 9 % and still giving are a grid that did not take the house, before any deeper rung is crossed`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    const p = plant(t, which);
    const at = (panel: PanelAnswer, soc: number, outW: number): PollStep => ({
      ...p.step(panel, { soc, inW: 0, outW }, { soc, outW }), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }),
    });
    await toTheFloor(p);
    p.r.restart();
    await p.r.polls(2, at({ pool: 10, gridSta: 1, gridWatt: 1500 }, 10, 0));
    await p.r.polls(12, at('offline', 10, 0));
    await p.r.polls(4, at('offline', 10, 700));
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.standIn?.pct], ['kept', 10]);
    assert.deepEqual(p.fresh(), [], 'the panel can stand at 11 yet');
    await p.r.polls(4, at('offline', 9, 700));
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc], ['cores-below', 9]);
    assert.deepEqual(p.fresh(), [p.say(10)]);
    assert.deepEqual(p.owed(), []);
  });

  test(`★★★ ${which}: at its reserve of 10 % in the night, then a restart or one reading of 11 %; at sunrise the panel is not heard for nine minutes, the sun lifts the pool to 11 and the house goes back to it: no critical for 10 %, the grid there`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    for (const between of ['a restart', 'one reading of 11 %'] as const) for (const unheard of ['replay', 'fails', 'offline'] as const) {
      await t.test(`${between}; ${unheard}`, async (st) => {
        const p = plant(st, which);
        const at = (panel: PanelAnswer, soc: number, outW: number): PollStep => {
          const inW = outW > 0 ? 0 : 1500;
          return { ...p.step(panel, { soc, inW, outW }, { soc, outW, inW }), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }) };
        };
        await toTheFloor(p);
        if (between === 'a restart') p.r.restart();
        else await p.r.poll(at({ pool: 11, gridSta: 1, gridWatt: 1500 }, 11, 0));
        await p.r.polls(10, at({ pool: 10, gridSta: 1, gridWatt: 1500 }, 10, 0));
        await p.r.polls(3, at(unheard, 10, 0));
        await p.r.polls(2, at(unheard, 11, 0));
        await p.r.polls(4, at(unheard, 11, 700));
        assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc], ['panel', 10], 'nine minutes old, the figure is still the one the ladder reads');
        const v = p.r.verdict(p.sn);
        assert.deepEqual([v.backstopping, v.knownGone], [false, false], 'and says nothing of where the pool stands now: the drain is that of a pool above its reserve');
        assert.deepEqual(p.fresh(), [], 'spoken here: "Critical alarm. Backup pool at 10 percent. Restore charge immediately.", with the pool at 11 % and the grid there');
        await p.r.polls(3, at({ pool: 11, gridSta: 1 }, 11, 700));
        assert.deepEqual([p.fresh(), p.owed()], [[], [10]], 'the panel reports: 11 %, Grid OK');
        await p.r.poll(at({ pool: 10, gridSta: 0 }, 10, 700));
        assert.deepEqual([p.fresh(), p.owed()], [[p.say(10)], []], 'the grid lost');
      });
    }
  });

  test(`★★★ ${which}: a percent the panel only KEEPS, at its reserve, and its Cores' percents not read complete: the drain they measure says nothing of the grid`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    const p = plant(t, which);
    const other = which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } };
    await toTheFloor(p);
    p.r.restart();
    await p.r.polls(2, { ...p.step({ pool: 10, gridSta: 1, gridWatt: 1500 }, idle(10), gives(0)), ...other });
    // The panel goes dark. For ten minutes its last figure is read; for two and a half it says where the pool stands.
    await p.r.polls(12, { ...p.step('offline', idle(10), gives(0)), ...other });
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.standIn], ['kept', null], 'no Core sends its percent');
    await p.r.polls(4, { ...p.step('offline', carries(10), gives(700)), ...other });
    assert.equal(p.r.verdict(p.sn).knownGone, false, 'where the pool stands now is not known: a drain is what a pool above its reserve gives on every evening');
    assert.deepEqual(p.fresh(), []);
    assert.deepEqual(p.owed(), [10]);
    // The panel reports: at its reserve, and still giving.
    await p.r.poll({ ...p.step({ pool: 10 }, carries(10), gives(700)), ...other });
    assert.deepEqual(p.fresh(), [p.say(10)]);
  });

  for (const [frozen, falls, spoken] of [
    [11, [11, 11, 11, 11, 11, 11, 10], 'the advisory, once'],
    [12, [...Array(15).fill(12), ...Array(15).fill(11), ...Array(10).fill(10)], 'on the Cores\' word, and once more by the new body'],
  ] as Array<[number, number[], string]>) {
    test(`★★★ ${which}: the body of ${frozen} % served again for ${falls.length} minutes, one new body of 10 %, then the old one again: the version before lets go of the critical at the old figure. Home Assistant restarts, the grid there: silent. The grid reported gone: spoken, once`, async (t) => {
      process.env.GRID_PRESENCE_ENTITY = GRID_ENTITY;
      ha.state = 'on';
      t.after(() => { delete process.env.GRID_PRESENCE_ENTITY; ha.state = null; });
      const p = plantOf(t, which, { reserve: 5, realGrid: true, pinOnFile: true });
      const at = (panel: PanelAnswer, soc: number): PollStep => ({ ...p.step(panel, carries(soc), soc), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }) });
      await p.r.polls(3, at({ pool: frozen + 1, gridSta: 1 }, frozen + 1));
      await p.r.poll(at({ pool: frozen, gridSta: 1, as: 'old' }, frozen));
      for (const soc of falls) await p.r.poll(at({ again: 'old' }, soc));
      await p.r.poll(at({ pool: 10, gridSta: 1 }, 10));
      assert.deepEqual(new Set(p.fresh()), new Set([p.advisory(10, false)]), spoken);
      assert.deepEqual(p.owed(), [10]);
      await p.r.polls(3, at({ again: 'old' }, 10));
      const { reads, soc, kept, olderPct } = p.r.feed(p.sn)!;
      assert.deepEqual([reads, soc, kept, olderPct], ['kept', 10, 10, frozen], 'the old percent is not shown (v1.225.0): the ladder is fed the newer one beside its Cores, and told of the old one');
      ha.state = 'unreachable';
      await p.r.polls(4, at({ again: 'old' }, 10));
      assert.equal(p.r.verdict(p.sn).presenceUnknown, true, 'nothing is heard of the grid');
      assert.deepEqual(p.fresh(), [], 'held as one the version before still had, it was spoken here, with the grid there');
      ha.state = 'on';
      await p.r.polls(2, at({ again: 'old' }, 10));
      assert.deepEqual([p.fresh(), p.owed()], [[], [10]]);
      ha.state = 'off';
      await p.r.polls(3, at({ again: 'old' }, 10));
      assert.deepEqual(p.fresh(), [p.say(10)]);
      assert.deepEqual(p.owed(), []);
    });
  }

  test(`★★★ ${which}: 10 % on the grid, eight minutes dark, then an answer of 11 % that the panel sent six minutes before, and the Cores at 10: the ladder goes by the Cores, the critical it owes by the panel's own word. Home Assistant restarts, the grid there: silent. The grid is reported gone: spoken`, async (t) => {
    process.env.GRID_PRESENCE_ENTITY = GRID_ENTITY;
    ha.state = 'on';
    t.after(() => { delete process.env.GRID_PRESENCE_ENTITY; ha.state = null; });
    const p = plantOf(t, which, { reserve: 5, realGrid: true, pinOnFile: true });
    const at = (panel: PanelAnswer, soc: number): PollStep => ({ ...p.step(panel, carries(soc), soc), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }) });
    for (const pool of [12, 11, 10]) await p.r.polls(2, at({ pool, gridSta: 1 }, pool));
    assert.deepEqual([p.fresh(), p.owed()], [[p.advisory(10, false)], [10]]);
    await p.r.polls(8, at('offline', 10));
    await p.r.poll(at({ pool: 11, gridSta: 1, uploadedMinAgo: 6, as: 'late' }, 10));
    const { reads, soc, kept, olderPct } = p.r.feed(p.sn)!;
    assert.deepEqual([reads, soc, kept, olderPct], ['cores-below', 10, 11, undefined], 'late, and nothing newer is known: it is on show, and the ladder is fed the lower figure of the Cores');
    ha.state = 'unreachable';
    await p.r.polls(4, at({ again: 'late' }, 10));
    assert.equal(p.r.verdict(p.sn).presenceUnknown, true, 'nothing is heard of the grid');
    assert.deepEqual([p.fresh(), p.owed()], [[], [10]], 'by the panel the pool is a point above the band: judged by the fed figure alone, it was spoken here, with the grid there');
    ha.state = 'off';
    await p.r.polls(3, at({ again: 'late' }, 10));
    assert.deepEqual([p.fresh(), p.owed()], [[p.say(10)], []]);
  });

  test(`★★★ ${which}: the panel dark at 60 % and a grid only DECLARED: at the reserve floor the CORES' percent decides, and their drain is a critical, not "the grid is available as backup"`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    const p = plant(t, which);
    const at = (soc: number, panel: PanelAnswer): PollStep => ({
      ...p.step(panel, carries(soc), soc), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }),
    });
    await p.r.polls(6, at(60, { pool: 60 }));
    for (const soc of [49, 39, 29, 19]) await p.r.polls(soc === 49 ? 12 : 3, at(soc, 'offline'));
    assert.deepEqual(p.fresh(), [50, 40, 30, 20].map(p.say));
    for (const soc of [12, 9, 7, 3, 1]) {
      await p.r.polls(3, at(soc, 'offline'));
      assert.deepEqual(p.fresh(), [p.say(soc === 12 ? 15 : soc === 9 ? 10 : soc === 7 ? 8 : soc === 3 ? 4 : 2)], `the Cores at ${soc} %`);
    }
    assert.deepEqual(p.owed(), [], 'nothing was announced as an advisory');
    assert.equal(p.r.verdict(p.sn).backstopping, true, 'by the panel\'s own kept 60 % the pool is far from its floor, and a declared grid is trusted');
    assert.equal(p.r.verdict(p.sn, 1).backstopping, false);
  });

  test(`★★★ ${which}: the panel answers every poll, its bodies without the pool's figures: the ladder reads the mean of the Cores listed online, as before, and the verdict is the one of before: an advisory at the floor, and the critical when the grid goes`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    const p = plant(t, which);
    const at = (panel: PanelAnswer, cores: CoreAnswer): PollStep => ({ ...p.step(panel, cores), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }) });
    await p.r.polls(2, at({ pool: 12 }, idle(12)));
    await p.r.polls(12, at({ pool: null }, idle(12))); // the store lets the last figure go after three minutes of such bodies
    assert.equal(p.r.feed(p.sn)?.reads, 'cores');
    assert.deepEqual(p.fresh(), []);
    await p.r.polls(6, at({ pool: null }, idle(10)));
    assert.deepEqual(p.fresh(), [p.advisory(10, false)], 'the grid is there');
    assert.deepEqual(p.owed(), [10]);
    await p.r.poll(at({ pool: null, gridSta: 0 }, carries(10)));
    assert.deepEqual(p.fresh(), [p.say(10)], 'with the floor judged by the Cores\' percent here too, the critical was said at the crossing, for a grid that was there, and nothing when it went');
    await p.r.polls(2);
    assert.deepEqual(p.fresh(), []);
  });
}

for (const which of PLANTS) {
  test(`★★★ ${which}: 10 % on the grid, one reading of 11 %, then 8 and 4 % on the grid; the grid is lost at 4 %: the last critical heard names the rung the pool is at`, async (t) => {
    const p = plantOf(t, which, { reserve: 2, realGrid: true });
    const at = (pool: number, gridSta: 0 | 1): Promise<void> => p.r.poll(p.step({ pool, gridSta }, 'offline'));
    for (const pool of [12, 10, 11, 9, 8, 6, 4]) await at(pool, 1);
    assert.deepEqual(p.fresh(), [10, 8, 4].map((pct) => p.advisory(pct, false)));
    assert.deepEqual(p.owed(), [10, 8, 4]);
    await at(4, 0);
    assert.deepEqual(p.fresh(), [p.say(8), p.say(4)], 'the record of 10 % waited, and is spoken for 4 %. Spoken first, as the oldest, it was followed by "Backup pool at 8 percent."');
    assert.deepEqual(p.owed(), []);
  });

  for (const how of ['unreachable', 'unavailable'] as const) {
    test(`★★★ ${which}: the panel dark, its Cores read down to 10 % on a grid the entity reports: an advisory, a critical owed; Home Assistant is ${how} for six minutes: nothing is heard of the grid, and nothing is said; the entity reports the grid gone: the critical, once`, async (t) => {
      process.env.GRID_PRESENCE_ENTITY = GRID_ENTITY;
      ha.state = 'on';
      t.after(() => { delete process.env.GRID_PRESENCE_ENTITY; ha.state = null; });
      const p = plantOf(t, which, { reserve: 5, realGrid: true });
      const dark = (soc: number): PollStep => ({ ...p.step('offline', carries(soc), soc), ...(which === 'one panel' ? {} : { [p.key(p.other)]: 'offline' as const }) });
      await p.r.polls(3, p.step({ pool: 34, gridSta: 1 }, carries(34), 34));
      for (const soc of [34, 29, 24, 19, 14]) await p.r.polls(soc === 34 ? 11 : 3, dark(soc));
      p.fresh();
      await p.r.polls(4, dark(10));
      assert.equal(p.r.feed(p.sn)?.reads, 'cores-below');
      assert.deepEqual(p.fresh(), [p.advisory(10, false)]);
      assert.deepEqual(p.owed(), [10], 'the version before has not crossed the rung: it reads the panel\'s kept 34 %');
      ha.state = how;
      await p.r.polls(6, dark(10));
      const v = p.r.verdict(p.sn);
      assert.deepEqual([v.backstopping, v.knownGone, v.presenceUnknown], [false, false, true]);
      assert.deepEqual(p.fresh(), [], 'spoken on silence, a restart of Home Assistant was a critical with the grid there');
      ha.state = 'on';
      await p.r.polls(3, dark(10));
      assert.deepEqual(p.fresh(), []);
      ha.state = 'off';
      await p.r.polls(3, dark(10));
      assert.deepEqual(p.fresh(), [p.say(10)]);
      assert.deepEqual(p.owed(), []);
    });
  }
}

for (const which of PLANTS) {
  /** The house on the pool, each Core drawing `acIn` watts of the grid as well; each stream sends its percent and what the pack gives. */
  const cores = (soc: number, acIn: number): CoreAnswer => ({ soc, inW: 0, outW: 700, acIn });
  /** The panel is dark, and nothing says a word of the grid but what the case sets up. */
  const dark = (p: ReturnType<typeof plantOf>) => (soc: number, acIn = 0): PollStep => ({
    ...p.step('offline', cores(soc, acIn), { soc, outW: 700 }), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }),
  });
  /** The panel dark at 34 % while the pool falls to `to` on its Cores, four minutes at each level. Returns the levels whose critical is owed. */
  const fall = async (p: ReturnType<typeof plantOf>, to: number, acIn = 0): Promise<number[]> => {
    const at = dark(p);
    await p.r.polls(3, { ...at(34, acIn), [p.key(p.sn)]: { pool: 34, gridSta: 1 } });
    const owed = [10, 8, 4, 2].filter((x) => x >= to);
    for (const soc of [34, 29, 24, 19, 14, ...owed]) await p.r.polls(soc === 34 ? 12 : 4, at(soc, acIn));
    assert.deepEqual(p.fresh().slice(-owed.length), owed.map((x) => p.advisory(x, acIn > 0)), 'each level is an advisory on the grid');
    assert.deepEqual(p.owed(), owed, 'and its critical is owed');
    return owed;
  };

  for (const last of [8, 2]) {
    test(`★★★ ${which}: the panel dark, nothing declared and no sensor; the pool falls to ${last} % with 1.5 kW measured into each Core. Then the grid fails, and no source says a word of it: with the pool at its reserve, the drain the Cores measure IS the word, and the critical owed is spoken for the level the pool is at, once`, async (t) => {
      const p = plant(t, which);
      await fall(p, last, 1500);
      await p.r.polls(5, dark(p)(last));
      const v = p.r.verdict(p.sn, last);
      assert.deepEqual([v.backstopping, v.presenceUnknown, v.knownGone], [false, true, true], 'nothing is heard of the grid, and it is known to be gone');
      assert.deepEqual(p.fresh(), [p.say(last)], last === 2 ? 'no deeper level was left to say it: the house heard nothing from here to an empty pool' : 'withheld here until 4 %');
      assert.deepEqual(p.owed(), []);
      await p.r.polls(25, dark(p)(last));
      assert.deepEqual(p.fresh(), [], 'once');
    });
  }

  test(`★★★ ${which}: the panel dark, 10 and 8 % on a grid the entity reports: two criticals owed. The entity is lost, and 4 % is spoken as a critical with nothing heard of the grid; the entity reports the grid gone: those that waited are spoken for the 4 % the pool is at, in one line`, async (t) => {
    process.env.GRID_PRESENCE_ENTITY = GRID_ENTITY;
    ha.state = 'on';
    t.after(() => { delete process.env.GRID_PRESENCE_ENTITY; ha.state = null; });
    const p = plantOf(t, which, { realGrid: true, reserve: 5, pinOnFile: true });
    const at = (soc: number): PollStep => ({ ...dark(p)(soc), ...p.step('offline', carries(soc), soc), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }) });
    await fall(p, 8);
    ha.state = 'unavailable';
    for (const soc of [7, 6, 5]) await p.r.polls(4, at(soc)); // what the Cores give is not measured here: nothing is known of the grid
    assert.deepEqual([p.fresh(), p.owed()], [[], [10, 8]]);
    await p.r.polls(4, at(4));
    assert.deepEqual([p.fresh(), p.owed()], [[p.say(4)], [10, 8]]);
    ha.state = 'off';
    await p.r.polls(3, at(4));
    assert.deepEqual(p.fresh(), [p.say(4)], '"Backup pool at 10 percent." and "Backup pool at 8 percent." were the last criticals the house heard, with the pool at 4 %');
    assert.deepEqual(p.owed(), []);
  });
}

for (const which of ['one panel', 'the house panel of two'] as const) {
  test(`★★★ ${which}: restarted at its reserve floor, 900 W on ONE Core's own sockets, and the cloud serves one body of the panel from then on: no critical with the grid there, by that body or by the Cores read under the reserve. Two Cores that give are the house on the pool`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    const p = plant(t, which);
    /** What each of the three Cores gives, by its body and by its stream. */
    const give = (watts: readonly number[], panel: PanelAnswer, soc = 10): PollStep => {
      const each = Object.fromEntries(p.own.map((c, i) => [c, { soc, inW: 0, outW: watts[i] }]));
      const step = p.step(panel, idle(10));
      return { ...step, cores: { ...step.cores, ...each }, streams: each };
    };
    await toTheFloor(p);
    p.r.restart();
    await p.r.polls(4, give([75, 75, 975], { pool: 10, gridSta: 1, gridWatt: 1500 }));
    await p.r.polls(8, give([75, 75, 975], 'replay'));
    const v = p.r.verdict(p.sn);
    assert.deepEqual([v.present, v.backstopping, v.knownGone], [true, false, false], 'a grid only declared is not trusted beside that load, and nothing says that it is gone');
    assert.deepEqual(p.fresh(), [], 'judged by the three together: "Critical alarm. Backup pool at 10 percent. Restore charge immediately."');
    assert.deepEqual(p.owed(), [10], 'still owed');
    await p.r.polls(6, give([75, 75, 975], 'replay', 9));
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc, p.r.verdict(p.sn).knownGone], ['cores-below', 9, false], 'read under the reserve: that load, and what the three draw for themselves');
    assert.deepEqual([p.fresh(), p.owed()], [[], [10]]);
    await p.r.poll(give([75, 700, 975], 'replay', 9));
    assert.deepEqual(p.fresh(), [p.say(10)]);
  });
}

test('★★★ the house panel of two left out of the list, then failing, after a restart at its floor: the other panel\'s Grid OK is no word on THIS pool\'s grid being gone', async (t) => {
  const p = plant(t, 'the house panel of two');
  await toTheFloor(p);
  p.r.restart();
  await p.r.polls(3, { ...p.step('unlisted', idle(10)), order: [p.other, ...p.own] });
  await p.r.polls(3, { ...p.step('fails', idle(10)), order: [p.other, ...p.own] });
  assert.deepEqual(p.fresh(), []);
  assert.deepEqual(p.owed(), [10]);
  await p.r.polls(2, p.step({ pool: 10, gridSta: 1, gridWatt: 900 }, idle(10)));
  assert.deepEqual(p.fresh(), []);
  await p.r.poll(p.step({ pool: 10, gridSta: 0 }, carries(10)));
  assert.deepEqual(p.fresh(), [p.say(10)]);
});
