/**
 * v1.221.0 — THE HOUSE ROLE MOVES TO ANOTHER PANEL IN THE MIDDLE OF AN OUTAGE (POST /api/house-panel, or by itself where
 * nobody has said which panel is the house's), and what the house ladder read of the FIRST pool's Cores stays with that pool.
 *
 * The house ladder follows the role, not a panel. What it held of the first pool (its Cores' last mean, the reading its
 * guard was told to believe) was carried to the second panel: its pool at 78 % was alarmed as "9 %" when the grid
 * dropped, and its own critical was never spoken where the first pool had used the rung up. A stand-in is now held `of`
 * one panel (src/ladderFeed.ts LadderStandIn), and a move of the role ends the watch and the reading taken
 * (src/socLadders.ts, src/batterySocAlarm.ts forgetCores).
 *
 * The measure is the version before: the same days with streams that carry no percent, so that no stand-in is ever read.
 * On the real store and ladders. A line that names no panel is the house ladder's. Serials are made up.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rig, core, stream, PANEL, GARAGE, CORE1, CORE9 } from './helpers/ladderOutageRig.js';
import type { PollStep } from './helpers/ladderOutageRig.js';

const { socAlarmMessage, BATTERY_SOC_THRESHOLDS } = await import('../src/batterySocAlarm.js');
const say = (pct: number, name?: string): string => socAlarmMessage(BATTERY_SOC_THRESHOLDS.find((t) => t.pct === pct)!, name);
type Rig = ReturnType<typeof rig>;

/** The first pool's three Cores at `soc`, and the second panel's one Core at `second`, which answers over REST alone.
 *  `heard` false: the first pool's streams carry no percent (the version before). */
const pools = (soc: number, second: number, heard = true): PollStep => ({
  cores: { ...core(soc), [CORE9]: second },
  streams: { ...stream(heard ? soc : 'pack'), [CORE9]: 'silent' },
});
/** What the HOUSE ladder announced from entry `from` on, by the minute since `t0`. */
const house = (r: Rig, from: number, t0: number): string[] =>
  r.announced.slice(from).filter((a) => !/House Panel|Garage Panel/.test(a.message)).map((a) => `minute ${a.atMin - t0}: ${a.message}`);

test('★★★ the house ladder holds 9 % of the first pool; the second panel, dark at 70 %, becomes the house panel; the grid drops: no critical of the second pool; the first pool\'s own ladder says its 9 %, by name', async (t) => {
  let up = true;
  const r = rig(t, { garage: true, grid: () => ({ backstopping: up, importLive: up, knownGone: !up }) });
  await r.polls(6, { panel: 60, garage: 70, ...pools(60, 70) });
  await r.polls(12, { panel: 'offline', garage: 'offline' });
  for (const soc of [40, 20, 9]) await r.polls(4, pools(soc, 70));
  assert.deepEqual([r.feed()?.reads, r.feed()?.soc], ['cores-below', 9]);
  assert.deepEqual([...r.records().keys()], [10], 'on the grid: a critical owed, of the first pool');
  const n = r.announced.length;
  await r.pin(GARAGE);
  assert.deepEqual([r.feed(GARAGE)?.reads, r.feed(GARAGE)?.soc], ['kept', 70], 'the second panel\'s own figure');
  up = false;
  await r.message(CORE1, 'pack');
  assert.deepEqual(r.announced.slice(n), [], 'spoken here: "Critical alarm. Backup pool at 10 percent." of a house pool at 70 %');
  await r.polls(12);
  assert.deepEqual(house(r, n, 0), []);
  assert.deepEqual(r.said().slice(n), [say(10, 'House Panel')], 'the first panel is another panel now, with a ladder of its own on its own Cores');
});

/** Both panels dark, off the grid: the first pool falls from 80 to `low` %; the second panel (kept 60 %) becomes the house
 *  panel; the first pool recharges while the second falls to `to` % on its Core's REST bodies; the second panel is back at
 *  `to` % and falls a point every three minutes to `end`. What the house ladder says from the move on. */
async function moved(t: TestContext, heard: boolean, low: number, to: number, end: number): Promise<string[]> {
  const r = rig(t, { garage: true });
  await r.polls(6, { panel: 80, garage: 60, ...pools(80, 60, heard) });
  for (let soc = 78; soc > low; soc -= 3) await r.poll({ panel: 'offline', garage: 'offline', ...pools(soc, 60, heard) });
  await r.polls(6, pools(low, 60, heard));
  const n = r.announced.length;
  await r.pin(GARAGE);
  for (let i = 0; i < 24; i++) await r.poll(pools(Math.min(80, low + 4 * i), Math.max(to, 60 - 3 * i), heard));
  assert.deepEqual(house(r, n, 0), [], 'both panels dark: the house ladder reads the second panel\'s kept 60 %');
  const t0 = r.minute() + 1;
  for (let pct = to; pct >= end; pct--) await r.polls(pct === to ? 14 : 3, { garage: pct, ...pools(80, pct, heard) });
  return house(r, n, t0);
}

for (const back of [10, 15]) {
  test(`★★★ off the grid, the first pool had been to 9 %; the second panel, made the house panel in the outage, is back at ${back} %: its rung is spoken, at the minute a ladder that heard no Core speaks it`, async (t) => {
    const now = await moved(t, true, 9, back, back);
    // The third body (v1.225.0): two bear out nothing. Every release before took the ten minutes of the guard's baseline.
    assert.deepEqual(now, [`minute 2: ${say(back)}`], 'used up on the OTHER pool\'s Cores, it was not spoken');
    assert.deepEqual(await moved(t, false, 9, back, back), now);
  });
}

test('★★★ the first pool had been to 1 %: the second panel, made the house panel in the outage, live from 9 % down to 3 %: 10, 8 and 4 %, each at the minute a ladder that heard no Core speaks it', async (t) => {
  const now = await moved(t, true, 1, 9, 3);
  assert.deepEqual(now.map((l) => l.replace(/^minute \d+: /, '')), [say(10), say(8), say(4)]);
  assert.deepEqual(await moved(t, false, 1, 9, 3), now);
});

for (const restart of [false, true]) {
  test(`★★★ the first pool had been to 9 % on its Cores' word; the second panel, made the house panel in the outage, a point above a rung, is read down by its OWN Core${restart ? ', after a restart' : ''}: rung by rung, that one too, not silent until the panel reports it`, async (t) => {
    const r = rig(t, { garage: true, pinOnFile: true });
    const at = (first: number, second: number): PollStep => ({ cores: { ...core(first), [CORE9]: second }, streams: { ...stream(first), [CORE9]: second } });
    await r.polls(6, { panel: 80, garage: 51, ...at(80, 51) });
    for (let soc = 78; soc > 9; soc -= 2) await r.poll({ panel: 'replay', garage: 'replay', ...at(soc, 51) });
    await r.polls(4, at(9, 51));
    const words = (from: number): string[] => house(r, from, 0).map((l) => l.replace(/^minute \d+: /, ''));
    assert.deepEqual(words(0), [50, 40, 30, 20, 15, 10].map((pct) => say(pct)), 'the first pool, on its Cores');
    assert.deepEqual((r.file()?.early as number[]), [50, 40, 30, 20, 15, 10], 'used up on their word alone');
    await r.pin(GARAGE);
    assert.equal('early' in r.file()!, false, 'and armed again on file, for the pool that has read none of them');
    const n = r.announced.length;
    if (restart) r.restart();
    await r.polls(3); // 51 % kept: read there, a rung crossed before stays crossed until 52
    for (let soc = 49; soc > 9; soc -= 2) await r.poll(at(9, soc));
    await r.polls(4, at(9, 9));
    assert.deepEqual([r.feed(GARAGE)?.reads, r.feed(GARAGE)?.soc], ['cores-below', 9]);
    assert.deepEqual(words(n), [50, 40, 30, 20, 15, 10].map((pct) => say(pct)));
  });
}

test('★★★ the role moves to a panel whose Cores are heard: their mean drives the house ladder once IT has stood ninety seconds; the time the first pool was read for does not count', async (t) => {
  const r = rig(t, { garage: true });
  const at = (first: number, second: number): PollStep => ({ cores: { ...core(first), [CORE9]: second }, streams: { ...stream(first), [CORE9]: second } });
  await r.polls(6, { panel: 80, garage: 60, ...at(80, 60) });
  await r.polls(12, { panel: 'offline', garage: 'offline', ...at(9, 45) });
  assert.deepEqual([r.feed()?.reads, r.feed()?.soc], ['cores-below', 9]);
  const n = r.announced.length;
  await r.pin(GARAGE);
  assert.deepEqual(r.feed(GARAGE), { soc: 60, reads: 'kept', kept: 60, standIn: null, restored: false }, 'read complete for ninety seconds: the first pool, not this one');
  await r.poll();
  assert.equal(r.feed(GARAGE)?.reads, 'kept', 'a minute');
  await r.poll();
  assert.deepEqual([r.feed(GARAGE)?.reads, r.feed(GARAGE)?.soc], ['cores-below', 45]);
  assert.deepEqual(house(r, n, 0).map((l) => l.replace(/^minute \d+: /, '')), [say(50)]);
});

test('★★★ the first panel has left the account (no house panel is listed) before the operator names the second: a rung used up on the first pool\'s Cores\' word is spoken for the second pool all the same', async (t) => {
  const r = rig(t, { garage: true });
  const at = (first: number, second: number): PollStep => ({ cores: { ...core(first), [CORE9]: second }, streams: { ...stream(first), [CORE9]: second } });
  await r.polls(6, { panel: 80, garage: 51, ...at(80, 51) });
  for (let soc = 78; soc > 9; soc -= 2) await r.poll({ panel: 'offline', garage: 'offline', ...at(soc, 51) });
  await r.polls(4, at(9, 51));
  assert.deepEqual((r.file()?.early as number[]), [50, 40, 30, 20, 15, 10]);
  await r.polls(4, { panel: 'unlisted' });
  assert.equal(r.store.housePanelState().state, 'missing', 'no panel holds the house role on these ticks');
  await r.pin(GARAGE);
  assert.equal('early' in r.file()!, false);
  const n = r.announced.length;
  await r.polls(3);
  for (let soc = 49; soc >= 45; soc -= 2) await r.polls(2, at(9, soc));
  assert.deepEqual(house(r, n, 0).map((l) => l.replace(/^minute \d+: /, '')), [say(50)]);
});

for (const kept of [80, 64]) {
  test(`★★★ on the grid, both panels dark: the first pool falls to 9 %, the second panel (kept ${kept} %) becomes the house panel, the first pool recharges; the grid drops: no critical, and the alarm never says 9 %`, async (t) => {
    let up = true;
    const r = rig(t, { garage: true, grid: () => ({ backstopping: up, importLive: up, knownGone: !up }) });
    await r.polls(6, { panel: 80, garage: kept, ...pools(80, kept) });
    for (let soc = 78; soc >= 9; soc -= 3) await r.poll({ panel: 'offline', garage: 'offline', ...pools(soc, kept - 2) });
    await r.polls(5);
    await r.pin(GARAGE);
    for (let soc = 9; soc <= 80; soc += 4) await r.poll(pools(soc, kept - 2));
    await r.polls(20, pools(80, kept - 2));
    const alarm = r.blind()!;
    assert.equal(alarm.device, 'Garage Panel');
    assert.doesNotMatch(alarm.detail, /\b9%/, 'the second pool never read 9 %');
    assert.match(alarm.detail, new RegExp(`\\b${kept - 2}%`), 'it says what the second panel\'s own Core reads');
    const n = r.announced.length;
    up = false;
    await r.polls(3);
    assert.deepEqual(r.announced.slice(n), [], 'no pool of the plant is under 60 %');
  });
}

test('★★★ nobody has said which panel is the house\'s: the role moves by itself when the first panel is dark at a restart and is listed again later, and the stand-in read of the second pool stays with the second pool', async (t) => {
  let up = true;
  const r = rig(t, { garage: true, unpinned: true, grid: () => ({ backstopping: up, importLive: up, knownGone: !up }) });
  const at = (second: number): PollStep => ({ cores: { ...core(80), [CORE9]: second }, streams: { ...stream('silent'), [CORE9]: second } });
  await r.polls(6, { panel: 80, garage: 40, ...at(40) });
  await r.polls(3, { panel: 'offline' });
  r.restart();
  await r.polls(3);
  await r.polls(16, { garage: 'offline', ...at(20) });
  await r.polls(6, at(9));
  assert.deepEqual([r.feed(GARAGE)?.reads, r.feed(GARAGE)?.soc], ['cores-below', 9]);
  await r.polls(3, { panel: 'replay' }); // the first panel is listed again, on its body of before (80 %)
  for (let second = 12; second <= 80; second += 4) await r.poll(at(second));
  await r.polls(3, at(80));
  assert.equal(r.store.housePanelState().state, 'ambiguous');
  const alarm = r.blind()!;
  assert.equal(alarm.device, 'House Panel');
  assert.doesNotMatch(alarm.detail, /\b9%/, 'the first pool never read 9 %');
  assert.deepEqual([r.feed(PANEL)?.reads, r.feed(PANEL)?.soc], ['kept', 80]);
  const n = r.announced.length;
  up = false;
  await r.polls(3);
  assert.deepEqual(r.announced.slice(n), [], 'both pools stand at 80 %');
});
