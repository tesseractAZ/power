/**
 * v1.221.0 — NOTHING THE VERSION BEFORE ANNOUNCED IS LOST BECAUSE THE CORES WERE READ FIRST.
 *
 * In a panel outage the ladder follows the pool's Cores down and speaks a rung as they reach it. Whether anybody heard it
 * is another matter: the broadcast refuses an announcement in quiet hours, an Alert Settings toggle leaves one out, and
 * the pool can recharge and fall again with nobody reading it. A rung used up on the Cores' word alone was then never
 * spoken when the panel came back under it, where the version before (which had heard nothing in between) spoke it.
 *
 * So every rung a ladder fed the panel's own figure alone would cross at a reading is crossed by this one at the same
 * reading, whatever the Cores brought before (src/batterySocAlarm.ts `panelArmed`): a rung announced early from the Cores is
 * announced once more when the panel itself reads it. The engine's own proof, over random days, is in
 * test/batterySocAlarm.test.ts; these are the days it was found on, on the real store and ladders. Serials are made up.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rig, core, stream, live, CORE1, CORE2, CORE3 } from './helpers/ladderOutageRig.js';
import type { PanelAnswer, PollStep, RigOptions } from './helpers/ladderOutageRig.js';
import { PLANTS, plantOf } from './helpers/ladderPlants.js';

const { socAlarmMessage, socAlarmAdvisory, BATTERY_SOC_THRESHOLDS } = await import('../src/batterySocAlarm.js');
const say = (pct: number): string => socAlarmMessage(BATTERY_SOC_THRESHOLDS.find((t) => t.pct === pct)!);

for (const which of PLANTS) {
  /** The panel dark at 62 % while the pool falls to 9 %, then back at 9 %. `heard`: the Cores are read on their own streams;
   *  without it their streams carry no percent, no stand-in is ever read, and the ladder is the version before's. Returns
   *  what was announced before the panel was back, and after it, by the minute since its first body. */
  const fall = async (t: TestContext, heard: boolean, o: RigOptions, dark: () => void, back: () => void) => {
    const p = plantOf(t, which, o);
    const at = (panel: PanelAnswer, soc: number) => p.step(panel, soc, heard ? soc : 'pack');
    await p.r.polls(6, at(62, 62));
    dark();
    for (const soc of [49, 39, 29, 19, 14, 9]) await p.r.polls(soc === 49 ? 12 : 3, at('offline', soc));
    back();
    await p.r.polls(3);
    const before = p.fresh();
    const n = p.r.announced.length;
    const since = p.r.minute() + 1;
    await p.r.polls(25, at(9, 9));
    return { p, before, after: p.r.announced.slice(n).map((a) => `minute ${a.atMin - since}: ${a.message}`) };
  };

  test(`★★★ ${which}: the pool falls to 9 % overnight on its Cores, every announcement refused in quiet hours; the panel is back at 9 % in the morning: the critical is spoken, at the minute a ladder that heard no Core speaks it`, async (t) => {
    let quiet = false;
    const night = (heard: boolean) => fall(t, heard, { broadcast: () => (quiet ? { ok: false, error: 'suppressed: quiet hours' } : { ok: true }) }, () => { quiet = true; }, () => { quiet = false; });
    const now = await night(true);
    assert.deepEqual(now.p.r.refused.map((a) => a.message), [50, 40, 30, 20, 15, 10].map(now.p.say), 'each rung as the Cores reached it, and nobody heard one');
    assert.deepEqual(now.before, [], 'the Cores\' own reading does not speak a rung twice');
    // The third body: until then the guard on a drop from 62 to 9 % in one reading refuses it (v1.225.0; ten minutes, the age
    // of its baseline, in every release before: batterySocAlarm.ts SLEW_BASELINE_MAX_AGE_MS).
    assert.deepEqual(now.after, [`minute 2: ${now.p.say(10)}`], 'used up at 05:16 in quiet hours, it was not spoken at all');
    assert.deepEqual((await night(false)).after, now.after);
  });

  test(`★★★ ${which}: the critical priority switched off while the Cores pass 10 %, and on again: the panel back at 9 % speaks it, at the minute a ladder that heard no Core speaks it`, async (t) => {
    let on = true;
    const night = (heard: boolean) => fall(t, heard, { isPriorityEnabled: (x) => on || x !== 'critical' }, () => { on = false; }, () => { on = true; });
    const now = await night(true);
    assert.deepEqual(now.before, [50, 40, 30, 20, 15].map(now.p.say));
    assert.deepEqual(now.after, [`minute 2: ${now.p.say(10)}`]);
    assert.deepEqual((await night(false)).after, now.after);
  });

  test(`★★★ ${which}: a restart in the outage, after a rung was said as an advisory on the Cores' word, with nothing known of the grid: the version before had never crossed it, and speaks the critical at its first reading; so does this one`, async (t) => {
    let grid: { backstopping: boolean; importLive?: boolean; knownGone?: boolean } = { backstopping: true, importLive: true, knownGone: false };
    const p = plantOf(t, which, { pinOnFile: true, grid: () => grid });
    await p.r.polls(6, p.step(34, 34, 34));
    for (const soc of [29, 19, 14, 9]) await p.r.polls(soc === 29 ? 12 : 3, p.step('offline', soc, soc));
    assert.deepEqual(p.fresh(), [p.say(30), p.say(20), p.say(15), p.advisory(10)]);
    assert.deepEqual(p.owed(), [10]);
    p.r.restart();
    grid = { backstopping: false, knownGone: false };
    await p.r.poll();
    assert.deepEqual(p.fresh(), [p.say(10)], 'not held back by the critical on file, which waits for a grid known to be gone');
    assert.deepEqual(p.owed(), [], 'and no longer owed');
    await p.r.polls(5);
    grid = { backstopping: false, knownGone: true };
    await p.r.polls(2);
    assert.deepEqual(p.fresh(), [], 'once');
  });

  test(`★★★ ${which}: a rung said on the Cores' reading is said once more when the PANEL reads it, and no third time`, async (t) => {
    const p = plantOf(t, which);
    await p.r.polls(6, p.step(60, 60, 60));
    await p.r.polls(12, p.step('offline', 49, 49));
    assert.deepEqual(p.fresh(), [p.say(50)]);
    await p.r.poll(p.step(48, 48, 48));
    assert.deepEqual(p.fresh(), [p.say(50)], 'the panel\'s own figure crosses 50 % for the first time');
    await p.r.polls(3, p.step(47, 47, 47));
    await p.r.polls(20, p.step('offline', 46, 46));
    await p.r.poll(p.step(45, 45, 45));
    assert.deepEqual(p.fresh(), [], 'and not again, through a second outage under it');
  });

  for (const night of ['refused in quiet hours', 'played'] as const) {
    test(`★★★ ${which}: a critical owed since 10 % is asked for on the CORES' word at the reserve floor, a grid that is only declared (${night}); the pool climbs a point, and the panel is back and says the grid is gone: the critical, at the reading at which a ladder that heard no Core speaks it`, async (t) => {
      process.env.GRID_AVAILABLE = 'true';
      t.after(() => { delete process.env.GRID_AVAILABLE; });
      let quiet = false;
      const day = async (heard: boolean) => {
        quiet = false;
        // A reserve of 8 %: its floor begins at 9.5 (gridState.ts floorSlackPct).
        const p = plantOf(t, which, { realGrid: true, reserve: 8, broadcast: () => (quiet ? { ok: false, error: 'suppressed: quiet hours' } : { ok: true }) });
        const at = (panel: PanelAnswer, soc: number): PollStep => p.step(panel, { soc, inW: 0, outW: 700 }, heard ? soc : 'pack');
        for (const soc of [12, 11, 10]) await p.r.polls(3, at({ pool: soc, gridSta: 1 }, soc));
        assert.deepEqual(p.fresh(), [p.advisory(10, false)]);
        assert.deepEqual(p.owed(), [10]);
        quiet = night === 'refused in quiet hours';
        await p.r.polls(12, at('offline', 10));
        await p.r.polls(6, at('offline', 9));
        const asked = [...p.r.refused, ...p.r.announced.slice(1)].map((a) => a.message);
        assert.deepEqual(asked, heard ? [p.say(10)] : [], heard ? 'the Cores stand inside the floor, where the declared grid is not trusted: asked for once' : 'the kept 10 % is above it');
        assert.deepEqual(p.owed(), [10], 'and still owed: the version before holds it for the grid\'s going');
        await p.r.polls(3, at('offline', 10));
        quiet = false;
        p.fresh();
        await p.r.poll(at({ pool: 10, gridSta: 0 }, 10));
        const back = p.fresh();
        assert.deepEqual(p.owed(), []);
        await p.r.polls(3);
        assert.deepEqual(p.fresh(), [], 'once');
        return { back, words: [p.say(10)] };
      };
      const now = await day(true);
      assert.deepEqual(now.back, now.words, 'used up at the floor, it was missing here');
      assert.deepEqual((await day(false)).back, now.back);
    });
  }

  test(`★★★ ${which}: one body of the panel at 10 % between two outages, refused by the drop guard and taken ten minutes later, while the Cores stand inside the reserve floor and a grid is only declared: the critical is asked for on the Cores' word in quiet hours, and is still owed when the panel says the grid is gone`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    let quiet = false;
    const night = async (heard: boolean) => {
      quiet = false;
      // A reserve of 5 %: its floor begins at 6.5. The kept 10 % is above it, the Cores' 6 % is not.
      const p = plantOf(t, which, { realGrid: true, reserve: 5, broadcast: () => (quiet ? { ok: false, error: 'suppressed: quiet hours' } : { ok: true }) });
      const at = (panel: PanelAnswer, soc: number): PollStep => p.step(panel, { soc, inW: 0, outW: 700 }, heard ? soc : 'pack');
      await p.r.polls(6, at({ pool: 40, gridSta: 1 }, 40));
      quiet = true;
      for (const soc of [38, 28, 18, 13, 10]) await p.r.polls(soc === 38 ? 12 : 3, at('offline', soc));
      await p.r.poll(at({ pool: 10, gridSta: 1 }, 10));
      const n = p.r.refused.length;
      await p.r.polls(4, at('offline', 8));
      await p.r.polls(5, at('offline', 6));
      assert.equal(p.r.refused.length, n, 'the panel\'s own new figure is read alone for ten minutes');
      await p.r.polls(3, at('offline', 6));
      // The house ladder reads the figure as only kept twenty seconds before its guard runs out: the 8 % rung and the
      // critical owed since the Cores' 10 % at the first, one line; the panel's own 10 % at the second, announced at the
      // level the pool is at. The other panel's pool is read once its body has landed, and both come to one reading there.
      assert.deepEqual(p.r.refused.slice(n).map((a) => a.message), !heard ? [p.advisory(10, false)]
        : which === 'the other panel of two' ? [p.say(8)] : [p.say(8), p.say(8)], 'critical by the Cores\' percent, an advisory by the kept one');
      assert.deepEqual(p.owed(), [10], 'the version before holds the critical for the grid\'s going, and so does this one');
      await p.r.polls(3, at('offline', 9));
      quiet = false;
      assert.deepEqual(p.fresh(), [], 'nobody heard a word of it');
      await p.r.poll(at({ pool: 9, gridSta: 0 }, 9));
      return { back: p.fresh(), words: [p.say(10)] };
    };
    const now = await night(true);
    assert.deepEqual(now.back, now.words, 'not on record, the panel at 9 % with the grid gone said nothing until 8 %');
    assert.deepEqual((await night(false)).back, now.back);
  });

  for (const back of [11, 9] as const) {
    test(`★★★ ${which}: in an outage at a kept 80 % the panel answers once, ${back} %, and is repeated from then on; the pool falls to 8 %. The drop guard takes that ${back} % ten minutes later, a minute after the critical for 8 %: what is spoken then is the level the POOL is at`, async (t) => {
      const p = plantOf(t, which);
      await p.r.polls(3, p.step(80, 80, 80));
      for (const soc of [80, 49, 39, 29, 19, 14, 12, ...(back === 9 ? [9] : [])]) await p.r.polls(soc === 80 ? 12 : 4, p.step('offline', soc, soc));
      assert.equal(p.fresh().at(-1), p.say(back === 9 ? 10 : 15));
      await p.r.poll(p.step(back, back, back));
      const n = p.r.logs.length;
      await p.r.polls(3, p.step('replay', back, back));
      await p.r.polls(12, p.step('replay', 8, 8));
      assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc, p.r.feed(p.sn)?.kept], ['cores-below', 8, back]);
      const one = which === 'the other panel of two'; // both come to one reading there
      assert.deepEqual(p.fresh(), one ? [p.say(8)] : [p.say(8), p.say(8)], `the version before says ${back === 9 ? 10 : 15} % at the second, and it was the last line the house heard, with the pool at 8 %`);
      const crossed = back === 9 ? 10 : 15;
      const logged = `soc-alarm: ${crossed}% was crossed by the panel's kept figure — announced is 8%, where the pool is by its Cores, with critical priority`;
      assert.equal(p.r.logs.slice(n).filter((l) => l.includes(logged)).length, one ? 0 : 1);
    });
  }

  test(`★★★ ${which}: the same with 9 %, the grid there all the while: the level the pool is at is an advisory, and the second line is the medium alarm its 20 and 15 % are owed, at the pool's 8 %. No critical`, async (t) => {
    const p = plantOf(t, which, { grid: () => ({ backstopping: true }) });
    await p.r.polls(3, p.step(80, 80, 80));
    for (const soc of [80, 49, 39, 29, 19, 14, 9]) await p.r.polls(soc === 80 ? 12 : 4, p.step('offline', soc, soc));
    assert.equal(p.fresh().at(-1), p.advisory(10, false));
    await p.r.poll(p.step(9, 9, 9));
    await p.r.polls(3, p.step('replay', 9, 9));
    await p.r.polls(12, p.step('replay', 8, 8));
    const medium = socAlarmMessage({ pct: 8, priority: 'medium' }, which === 'the other panel of two' ? 'Garage Panel' : undefined);
    assert.deepEqual(p.fresh(), which === 'the other panel of two' ? [medium] : [p.advisory(8, false), medium]);
  });

  for (const low of [1, 9]) {
    test(`★★★ ${which}: the pool falls to ${low} % on its Cores, recharges and falls again with nobody reading it, and the panel is back at 9 %: its critical is spoken, and each rung below`, async (t) => {
      const p = plantOf(t, which);
      await p.r.polls(6, p.step(80, 80, 80));
      for (let soc = 77; soc > low; soc -= 4) await p.r.poll(p.step('offline', soc, soc));
      await p.r.polls(6, p.step('offline', low, low));
      assert.equal(p.fresh().at(-1), p.say(low === 1 ? 2 : 10));
      for (let soc = low; soc < 60; soc += 3) await p.r.poll(p.step('offline', soc, 'silent')); // over REST alone: no stand-in is read
      await p.r.polls(30, p.step('offline', 60, 'silent'));
      for (let soc = 58; soc >= 9; soc -= 3) await p.r.poll(p.step('offline', soc, 'silent'));
      await p.r.polls(3, p.step('offline', 9, 'silent'));
      assert.deepEqual(p.fresh(), []);
      const spoken: Record<number, string[]> = {};
      for (let pct = 9; pct >= 3; pct--) { await p.r.polls(pct === 9 ? 12 : 3, p.step(pct, pct, 'silent')); spoken[pct] = p.fresh(); }
      assert.deepEqual(spoken, { 9: [p.say(10)], 8: [p.say(8)], 7: [], 6: [], 5: [], 4: [p.say(4)], 3: [] });
    });
  }
}

/** Two of the three Cores answer and are heard at `soc`; the third is dark. */
const two = (soc: number): PollStep => ({
  cores: { [CORE1]: soc, [CORE2]: soc, [CORE3]: 'offline' },
  streams: { [CORE1]: soc, [CORE2]: soc, [CORE3]: 'silent' },
});

test('★★★ two nights in one outage, one Core of the three dark from the end of the first: the rungs of the second night are spoken when the panel is back at 9 %', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, ...live(80) });
  for (let soc = 78; soc > 3; soc -= 2) await r.poll({ panel: 'offline', ...live(soc) });
  await r.polls(4, live(3));
  assert.deepEqual(r.said(), [50, 40, 30, 20, 15, 10, 8, 4].map(say), 'the first night, on every Core');
  for (let soc = 5; soc <= 70; soc += 2) await r.poll(two(soc));
  await r.polls(60, two(70));
  for (let soc = 68; soc >= 9; soc -= 2) await r.poll(two(soc));
  await r.polls(3, two(9));
  assert.equal(r.said().length, 8, 'the second fall is nobody\'s reading: one Core is missing from the mean');
  const spoken: Record<number, string[]> = {};
  for (let pct = 9; pct >= 4; pct--) {
    const n = r.said().length;
    await r.polls(pct === 9 ? 12 : 3, { panel: pct, ...two(pct) });
    spoken[pct] = r.said().slice(n);
  }
  assert.deepEqual(spoken, { 9: [say(10)], 8: [say(8)], 7: [], 6: [], 5: [], 4: [say(4)] });
});

test('★★★ on the grid, one Core of the three dark since the pool stood at 9 %, the other two at 70 % for four hours; the grid drops: no critical from a mean four hours old', async (t) => {
  let onGrid = true;
  const r = rig(t, { grid: () => ({ backstopping: onGrid, importLive: onGrid, knownGone: !onGrid }) });
  await r.polls(6, { panel: 80, ...live(80) });
  for (let soc = 78; soc > 9; soc -= 2) await r.poll({ panel: 'offline', ...live(soc) });
  await r.polls(4, live(9));
  assert.equal(r.said().at(-1), socAlarmAdvisory(10, undefined, true));
  assert.deepEqual([...r.records().keys()], [10]);
  for (let soc = 11; soc <= 70; soc += 2) await r.poll(two(soc));
  await r.polls(240, two(70));
  assert.equal(r.feed()?.reads, 'kept', 'the last complete mean is held for thirty minutes, not for good');
  const n = r.said().length;
  onGrid = false;
  await r.polls(3);
  assert.deepEqual(r.said().slice(n), [], 'spoken here: "Critical alarm. Backup pool at 10 percent." of a pool at about 70 %');
});

test('★★ the Cores not all read for more than thirty minutes: the ladder reads the panel\'s kept figure again, the log says so, and a rung under it is said again when the Cores are next read', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, ...live(80) });
  await r.polls(12, { panel: 'offline', ...live(49) });
  assert.deepEqual(r.said(), [say(50)]);
  await r.polls(34, { cores: core(49), streams: stream('silent') });
  assert.equal(r.feed()?.reads, 'held-below', 'a stream counts for five minutes after its last message, and what it gave is held for thirty more');
  await r.polls(2);
  assert.equal(r.feed()?.reads, 'kept');
  assert.equal(r.logs.at(-1), 'soc-ladder: House Panel: no mean of its Cores from the last 30 min is held — its SoC ladder reads the panel\'s last figure (80.0%)');
  assert.deepEqual(r.said(), [say(50)]);
  await r.polls(3, live(48));
  assert.deepEqual(r.said(), [say(50), say(50)], 'the ladder had gone back to 80 %: the rung was armed again');
});
