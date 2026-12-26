/**
 * v1.221.0 — ONE CORE WHOSE CLOUD COPY STOPS MOVING, IN A PANEL OUTAGE, AND WHAT THE LADDER THEN TAKES FOR ITS PERCENT.
 *
 * A Core counts by the percent its own stream last carried and something bore out (src/coreStream.ts). A message that jumps
 * by more than two points is kept apart until something bears it out, and the Core is not read meanwhile. That was not so
 * at first: with the cloud serving one old body of the Core for hours, and the messages of a few minutes lost, the first
 * true percent after the gap was set apart, the old body "showed" the percent of before again a minute later, and every
 * true percent after it stood further off. The Core was counted at 21 % while its pool recharged to 78: a rung was spoken
 * for a pool fourteen points above it, a critical for one at 70 when the grid dropped, and in a fall the alarm said that it
 * was "reading the mean of the pool's Cores" while that mean stood tens of points above the pool.
 *
 * What holds now, and its limit: such a Core is read from each message that carries its percent to the next poll, which
 * shows the old body again. So the ladder follows the pool UP at once and speaks nothing for a pool that is not there. A
 * mean that has to stand for ninety seconds never does: a fall is not followed, and the ladder reads the panel's last
 * figure, as the version before did, and says that it does.
 *
 * On the real store and ladders, on the three plants; on two of them the stuck Core is one of three, on the third it is the
 * whole pool. Serials are made up.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { PollStep } from './helpers/ladderOutageRig.js';
import { PLANTS, plantOf, type Which } from './helpers/ladderPlants.js';

/** A plant in an outage, by the minute. The FIRST Core's percent comes in a stream message of its own, sent as a Core sends
 *  it: when it changes (its pack power goes on every twenty seconds). From `stick` on its REST body is the one of before. */
function outage(t: TestContext, which: Which, grid?: () => { backstopping: boolean; importLive?: boolean; knownGone?: boolean }) {
  const p = plantOf(t, which, grid ? { grid } : {});
  const [first] = p.own;
  let stuck = false;
  let sent: number | null = null;
  /** One minute with the pool at `soc`. `lost`: what the first Core's stream sends does not arrive. */
  const minute = async (soc: number, o: { panel?: number; lost?: boolean } = {}): Promise<void> => {
    const s = p.step(o.panel ?? 'offline', soc, soc);
    const step: PollStep = { ...s, cores: { ...s.cores, ...(stuck ? { [first]: 'replay' as const } : {}) }, streams: { ...s.streams, [first]: o.lost ? 'silent' : 'pack' } };
    if (!o.lost && soc !== sent) await p.r.message(first, soc);
    sent = soc;
    await p.r.poll(step);
  };
  return {
    p, first, minute,
    stick: () => { stuck = true; },
    /** The pool from one percent to another, a point every three minutes. */
    to: async (from: number, to: number, each?: (soc: number) => void): Promise<void> => {
      for (let soc = from; soc !== to + Math.sign(to - from); soc += Math.sign(to - from)) for (let i = 0; i < 3; i++) { await minute(soc); each?.(soc); }
    },
    /** Four minutes in which nothing of the first Core's stream arrives, while the pool moves by three points: under five
     *  minutes between two messages, so the run is not broken, and the next percent stands more than two points off. */
    gap: async (soc: number, by: 1 | -1): Promise<void> => { for (const d of [0, 1, 2, 3]) await minute(soc + d * by, { lost: true }); },
  };
}

for (const which of PLANTS) {
  test(`★★★ ${which}: the pool recharges with one Core's cloud copy frozen at 20 %: the ladder is not held down there, and a fall to 35 % speaks no rung`, async (t) => {
    const { p, minute, stick, to, gap } = outage(t, which);
    for (let i = 0; i < 6; i++) await minute(40, { panel: 40 });
    await to(39, 20);
    assert.deepEqual(p.fresh(), [p.say(30), p.say(20)]);
    stick();
    await gap(20, 1);
    await to(24, 60, (soc) => {
      const f = p.r.feed(p.sn)!;
      assert.ok(f.reads !== 'cores-below' || Math.abs(f.soc! - soc) <= 2, `"reading" ${f.soc} % of a pool at ${soc}`);
    });
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc], ['kept', 40], 'the Cores stand above the kept 40 %');
    await to(59, 35);
    assert.deepEqual(p.fresh(), [], 'spoken here: a rung the pool never reached again');
  });

  test(`★★★ ${which}: the pool at 9 % on the grid, one Core's cloud copy frozen there, recharged to 70 %; the grid drops: no critical`, async (t) => {
    let up = true;
    const { p, minute, stick, to, gap } = outage(t, which, () => ({ backstopping: up, importLive: up, knownGone: !up }));
    for (let i = 0; i < 6; i++) await minute(24, { panel: 24 });
    await to(23, 9);
    assert.deepEqual(p.fresh(), [p.say(20), p.say(15), p.advisory(10)]);
    assert.deepEqual(p.owed(), [10]);
    stick();
    await gap(9, 1);
    await to(13, 70);
    assert.deepEqual(p.owed(), [], 'the pool has climbed out of the band');
    up = false;
    for (let i = 0; i < 3; i++) await minute(70);
    assert.deepEqual(p.fresh(), [], 'spoken here: "Critical alarm. Backup pool at 10 percent. Restore charge immediately."');
  });

  test(`★★★ ${which}: the pool falls with one Core's cloud copy frozen at 60 %: the ladder never says it reads a mean above the pool; it reads the panel's last figure, as the version before, and says that`, async (t) => {
    const { p, minute, stick, to, gap } = outage(t, which);
    for (let i = 0; i < 6; i++) await minute(62, { panel: 62 });
    for (let i = 0; i < 10; i++) await minute(60);
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc], ['cores-below', 60]);
    stick();
    await gap(60, -1);
    await to(56, 7, (soc) => {
      const f = p.r.feed(p.sn)!;
      assert.ok(f.reads !== 'cores-below' || f.soc! <= soc + 2, `"reading" ${f.soc} % of a pool at ${soc}`);
    });
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc], ['kept', 62]);
    assert.equal(p.r.logs.at(-1), `soc-ladder: ${which === 'the other panel of two' ? 'Garage' : 'House'} Panel: no mean of its Cores from the last 30 min is held — its SoC ladder reads the panel's last figure (62.0%)`);
    assert.deepEqual(p.fresh(), [], 'the version before says nothing here either');
  });
}

for (const which of PLANTS) {
  test(`★★★ ${which}: ONE WRONG PERCENT in a Core's stream and none after it, the pool standing still: its cloud copy is alive and shows the percent of before, so the Core counts again`, async (t) => {
    const { p, first, minute, to } = outage(t, which);
    for (let i = 0; i < 6; i++) await minute(62, { panel: 62 });
    await to(61, 55);
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc], ['cores-below', 55]);
    await p.r.message(first, 3);
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc], ['held-below', 55], 'its newest word is not the one last taken: it is not read');
    for (let i = 0; i < 3; i++) await minute(55);
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc], ['cores-below', 55], 'not only from its next percent on, which a pool at rest may not send for an hour');
    assert.deepEqual(p.fresh(), []);
  });
}

test('★★ the first body of a process denies nothing: it may be the old one, and there is no body before it to tell it by', async (t) => {
  const { p, first, minute, stick } = outage(t, 'one panel');
  for (let i = 0; i < 6; i++) await minute(20, { panel: 20 });
  stick();
  p.r.restart();
  // The Core's quota fails from the start while its stream says 20, 20, and then, some messages lost, 26.
  const failing: PollStep = { ...p.step(20, 20, 'pack'), cores: { ...p.step(20, 20).cores, [first]: 'fails' } };
  await p.r.polls(2, failing);
  for (const soc of [20, 20, 26]) await p.r.message(first, soc);
  const odd = () => p.r.device(first).stream?.odd;
  assert.deepEqual([p.r.device(first).stream?.soc?.pct, odd()?.pct, odd()?.denied], [20, 26, undefined]);
  await p.r.poll({ ...failing, cores: { ...failing.cores, [first]: 'replay' } });
  assert.deepEqual([odd()?.pct, odd()?.denied], [26, undefined], 'the body of before the restart, served again: it shows 20');
  // The next one can be told from it.
  await p.r.poll({ ...failing, cores: { ...failing.cores, [first]: 20 } });
  assert.deepEqual([odd()?.pct, odd()?.denied], [26, true]);
});

test('★★ the control: nothing is stuck: the same Core, its percent sent once at each change, is read all the way down, each rung within a minute or two', async (t) => {
  const { p, minute, to } = outage(t, 'one panel');
  for (let i = 0; i < 6; i++) await minute(62, { panel: 62 });
  await to(61, 7);
  assert.deepEqual(p.fresh(), [50, 40, 30, 20, 15, 10, 8].map(p.say));
  assert.equal(p.r.feed()?.reads, 'cores-below');
});
