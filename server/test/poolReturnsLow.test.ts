/**
 * v1.225.0 — A PANEL COMES BACK FROM AN OUTAGE WITH ITS POOL FAR LOWER: how soon is it shown, and said?
 *
 * The store and the SoC ladder each refuse a fall of more than 25 points from a healthy figure (a panel that registers again
 * can send a false one), until the figure they compare with is ten minutes old. The outage itself should have aged it. It did
 * not: the cloud answers the first poll of a returned panel with a copy of its LAST body often enough, and that copy made the
 * figure new again; the ladder's was new at every tick, fed the kept percent all through. So eight hours dark, with the pool
 * down from 80 to 9 %, were followed by twenty more minutes in which the screen read 80 % and no alarm sounded.
 *
 * Now a far fall is believed at the THIRD different body in a row that says so, over a minute and a half at least, where the
 * pool had not been read for more than ten minutes before the first of them (ecoflow/project.ts PoolRun, poolFallBorneOut). And
 * a copy is known for one: the last bodies are kept over a restart (shadow-witness.json), an older one does not take the
 * place of the newer figure, and none of before the restart is a reading of the pool. What the next body is judged by is on that file
 * too (oldBodyRestarts.test.ts).
 *
 * On the real store and ladders (helpers/ladderOutageRig.ts, one poll a minute). No Core reports in any of these: nothing but the
 * panel says how the pool stands. Serials are made up.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rig, core, PANEL } from './helpers/ladderOutageRig.js';
import type { PanelAnswer, RigOptions } from './helpers/ladderOutageRig.js';
import { PLANTS, plantOf } from './helpers/ladderPlants.js';
import type { Which } from './helpers/ladderPlants.js';

const { advancePoolRun, poolFallBorneOut, backupPoolWithGraceHold, holdFromFile, runFromFile, POOL_FALL_BODIES, POOL_FALL_STOOD_MS } = await import('../src/ecoflow/project.js');
const { advanceBodies, bodiesToFile, bodiesFromFile, placeOnFile, newestBodyNumber } = await import('../src/shp2Shadow.js');

const MIN = 60_000;
const WH = 92_160;

/** The plant off the grid; `go` polls each answer once and returns the percent shown after each; `restart` between two. */
function plant(t: TestContext, which: Which, o: RigOptions = {}) {
  const p = plantOf(t, which, { grid: () => ({ backstopping: false }), reserve: 10, pinOnFile: true, ...o });
  const shown = (): number | null | undefined => (p.r.device(p.sn) as { projection?: { backupBatPercent?: number | null } })?.projection?.backupBatPercent;
  const go = async (...answers: PanelAnswer[]): Promise<Array<number | null | undefined>> => {
    const seen: Array<number | null | undefined> = [];
    for (const a of answers) { await p.r.poll(p.step(a, 'offline')); seen.push(shown()); }
    return seen;
  };
  /** Six bodies at `pct`, the last of them named, and the panel dark for `min` minutes. */
  const dark = async (pct: number, min: number): Promise<void> => {
    await go(pct, pct, pct, pct, pct, { pool: pct, as: 'last' });
    for (let i = 0; i < min; i++) await p.r.poll(p.step('offline', 'offline'));
    p.fresh();
  };
  return { ...p, shown, go, dark };
}
const times = <T,>(n: number, x: T): T[] => Array.from({ length: n }, () => x);

for (const which of PLANTS) {
  test(`★★★ ${which}: eight hours dark, the pool down from 80 to 9 %; back with one copy of the panel's last body, then its own: the third is shown, and the critical is said with it`, async (t) => {
    const p = plant(t, which);
    await p.dark(80, 480);
    assert.deepEqual(await p.go({ again: 'last' }, 9, 9), [80, 80, 80], 'the copy, and two bodies that nothing bears out');
    assert.deepEqual(p.fresh(), []);
    assert.deepEqual(await p.go(9), [9], '★ the third: every release before, the eleventh');
    assert.deepEqual(p.fresh(), [p.say(10)], '★ and the ladder takes it on the same tick: every release before, ten minutes after the store did');
    await p.go(...times(12, 9));
    assert.deepEqual(p.fresh(), [], 'once');
  });

  test(`★★★ ${which}: the same with a restart of the add-on in the dark hours`, async (t) => {
    const p = plant(t, which);
    await p.dark(80, 60);
    p.r.restart();
    for (let i = 0; i < 60; i++) await p.r.poll(p.step('offline', 'offline'));
    assert.deepEqual(await p.go({ again: 'last' }, 9, 9, 9), [80, 80, 80, 9], 'the copy is known from the file: it does not make the 80 % new');
    assert.deepEqual(p.fresh(), [p.say(10)]);
  });

  test(`★★★ ${which}: a restart a minute after 29 % was read; the cloud answers with the 54 % body of the evening, and then the panel itself with 28: shown at once, and the old percent is not`, async (t) => {
    const p = plant(t, which);
    await p.go({ pool: 54, as: 'evening' }, ...Array.from({ length: 25 }, (_, i) => 53 - i));
    p.r.restart();
    p.fresh();
    assert.deepEqual(await p.go({ again: 'evening' }, { again: 'evening' }, 28, 28), [null, null, 28, 28], '★ 54, 54, and then ten minutes more: the 28 was a fall too far to be true');
    assert.deepEqual(p.fresh(), [], 'its rung was said before');
    p.r.restart();
    assert.deepEqual(await p.go(80, { again: 'evening' }, 27), [null, null, 27], 'nor is a false 80 % as the first answer believed, or what the next ones are judged by');
    assert.deepEqual(p.fresh(), []);
  });

  test(`★★★ ${which}: a false zero is the first answer after a restart: a pool read at 80 % a minute ago cannot be empty`, async (t) => {
    const p = plant(t, which);
    await p.go(...times(6, 80));
    p.r.restart();
    assert.deepEqual(await p.go(0, 0, 79), [null, null, 79]);
    assert.deepEqual(p.fresh(), [], '★ "critical, 2 percent"');
  });

  test(`★★★ ${which}: the cloud answers with the old copy at every other poll: the panel's own bodies count all the same`, async (t) => {
    const p = plant(t, which);
    await p.dark(80, 60);
    const old = { again: 'last' };
    assert.deepEqual(await p.go(old, 9, old, 9, old, 9, old, 9, old), [80, 80, 80, 80, 80, 9, 9, 9, 9], '★ and once shown, the 9 % stays through the next copy');
    assert.deepEqual(p.fresh(), [p.say(10)]);
  });

  test(`★★ ${which}: the pool at 8 %, dark; the first body back is an OLDER one, of 40 %: not shown; the panel's own 7 % is, at once`, async (t) => {
    const p = plant(t, which);
    await p.go({ pool: 40, as: 'older' }, 30, 20);
    await p.dark(8, 60);
    assert.deepEqual(await p.go({ again: 'older' }, 7), [8, 7], 'shown, the 40 % would have held the 7 back for ten minutes');
  });
}

test('★★ the host clock is set back an hour, and then comes the outage: the last reading of before lies ahead of the clock and gives way to the next one, and the fall is borne out by three bodies all the same', async (t) => {
  const p = plant(t, 'one panel');
  await p.go(...times(10, 80));
  p.r.advance(-60 * MIN);
  await p.dark(80, 30);
  assert.deepEqual(await p.go({ again: 'last' }, 9, 9, 9), [80, 80, 80, 9]);
  assert.deepEqual(p.fresh(), [p.say(10)]);
});

test('★★★ WHAT IS NOT BELIEVED: figures that do not agree, two that do, a repeat, a zero; and a far rise', async (t) => {
  for (const [what, was, back, shown, said] of [
    ['the recorded blips of a cloud that syncs (17, 45, 35)', 80, [17, 45, 35, 78], [80, 80, 80, 78], []],
    ['two coherent zeros', 80, [0, 0, 78], [80, 80, 78], []],
    ['two that agree, then the true one', 80, [17, 20, 79], [80, 80, 79], []],
    ['three, the middle one far off', 80, [17, 40, 19, 79], [80, 80, 80, 79], []],
    ['one true body, and the cloud repeats it: no second one has said it', 80, [9, ...times(8, 'replay' as const)], times(9, 80), []],
    ['a far rise: three agree, and the lower figure stays (it can only alarm too much)', 9, [60, 60, 60, 60], [9, 9, 9, 9], []],
  ] as Array<[string, number, PanelAnswer[], number[], number[]]>) {
    const p = plant(t, 'one panel');
    await p.dark(was, 60);
    await p.go({ again: 'last' });
    assert.deepEqual(await p.go(...back), shown, what);
    assert.deepEqual(p.fresh(), said.map(p.say), what);
  }
});

test('★★★ a pool READ until now cannot have fallen that far, however many bodies say it: ten minutes, as before', async (t) => {
  const p = plant(t, 'one panel');
  await p.go(...times(20, 80));
  assert.deepEqual(await p.go(...times(9, 20)), times(9, 80));
  assert.deepEqual(p.fresh(), []);
  // The panel was silent for nine minutes only: not longer than the guard's own ten.
  const q = plant(t, 'one panel');
  await q.dark(80, 9);
  assert.deepEqual(await q.go(20, 20, 20).then((s) => s[0]), 80);
});

test('★★ a percent of ANOTHER capacity bears out no fall: with a Core gone from the pool it is the mean of those that are left', async (t) => {
  const p = plant(t, 'one panel');
  await p.dark(80, 60);
  await p.go({ again: 'last' });
  const twoLeft: PanelAnswer = { pool: 20, poolWh: 61_440 };
  assert.deepEqual(await p.go(twoLeft, twoLeft, twoLeft, twoLeft), times(4, 80));
  assert.deepEqual(p.fresh(), []);
});

test('★★★ THE RUN: what joins it, what begins a new one, and when it bears a fall out', () => {
  const T0 = 1_760_000_000_000;
  const at = (s: number): number => T0 + s * 1000;
  const of = (pct: number, fullCapWh = WH) => ({ pct, fullCapWh });
  const HOURS_AGO = { atMs: T0 - 8 * 60 * MIN, fullCapWh: WH };
  type Body = [number, number, number?];
  const run = (bodies: Body[], lastRead: { atMs: number; fullCapWh: number } | null = HOURS_AGO) => {
    let r = null as ReturnType<typeof advancePoolRun> | null;
    for (const [s, pct, wh] of bodies) r = advancePoolRun(r, of(pct, wh), at(s), lastRead);
    return r!;
  };
  const says = (bodies: Body[], lastRead?: { atMs: number; fullCapWh: number } | null) => poolFallBorneOut(run(bodies, lastRead));

  assert.deepEqual([POOL_FALL_BODIES, POOL_FALL_STOOD_MS], [3, 90_000]);
  assert.equal(poolFallBorneOut(null), false);
  assert.equal(says([[0, 9], [60, 9]]), false, 'two');
  assert.equal(says([[0, 9], [60, 9], [120, 9]]), true, 'three polls of a minute');
  assert.equal(says([[0, 9], [45, 9], [89, 9]]), false, 'three, and a second short of a minute and a half');
  assert.equal(says([[0, 9], [45, 9], [90, 9]]), true, 'and at it');
  assert.equal(says([[0, 9], [1, 9], [2, 9], [3, 9]]), false, 'asked for by hand inside a few seconds');
  assert.equal(says([[0, 14], [60, 9], [120, 4]]), false, 'each within five points of the one before, the second further than three from the first: on their way somewhere');
  assert.deepEqual([says([[0, 12], [60, 11], [120, 15]]), says([[0, 12], [60, 13], [120, 9]])], [true, true], 'three points either side of the first');
  assert.deepEqual([says([[0, 12], [60, 11], [120, 15.1]]), says([[0, 12], [60, 13], [120, 8.9]])], [false, false], 'and a tenth further');
  assert.deepEqual([run([[0, 12], [60, 11], [120, 15.1]]).bodies, run([[0, 12], [60, 8.9]]).bodies], [1, 1], 'a new run begins there');
  assert.equal(run([[0, 12], [60, 11], [120, 10], [180, 6], [240, 1]]).bodies, 5, 'once three have agreed, each within five points of the one before it');
  assert.equal(run([[0, 9], [60, 14.1], [120, 14]]).bodies, 2, 'further off than that: a new run');
  assert.equal(run([[0, 9], [60, 9], [660, 9]]).bodies, 3, 'ten minutes after the one before it');
  assert.equal(run([[0, 9], [60, 9], [661, 9]]).bodies, 1, 'and longer: a new run');
  assert.equal(run([[0, 9], [60, 9], [59, 9]]).bodies, 1, 'a clock set back begins one');
  // The capacity: within a twentieth is the same pool.
  assert.equal(run([[0, 9], [60, 9, WH * 0.95], [120, 9, WH]]).bodies, 3);
  assert.equal(run([[0, 9], [60, 9, WH * 0.94], [120, 9, WH]]).bodies, 1);
  assert.equal(says([[0, 9], [60, 9], [120, 9]], { ...HOURS_AGO, fullCapWh: (WH * 3) / 2 }), false, 'a pool of another capacity than the one last read');
  // The reading from before the first of them.
  assert.equal(says([[0, 9], [60, 9], [120, 9]], null), false, 'not known: not borne out');
  assert.equal(says([[0, 9], [60, 9], [120, 9]], { atMs: T0 - 10 * MIN, fullCapWh: WH }), false, 'ten minutes before the first body, to the second');
  assert.equal(says([[0, 9], [60, 9], [120, 9]], { atMs: T0 - 10 * MIN - 1, fullCapWh: WH }), true, 'and a moment longer');
  // A single body that nothing bore out is no reading for the run after it, whatever the store made of it.
  const lone = advancePoolRun(null, of(40), at(0), HOURS_AGO);
  const after = advancePoolRun(lone, of(9), at(60), { atMs: at(0), fullCapWh: WH });
  assert.deepEqual([after.bodies, after.before], [1, HOURS_AGO], '40 % once, then 9: measured from before the 40');
  const two = advancePoolRun(lone, of(41), at(60), HOURS_AGO);
  assert.deepEqual(advancePoolRun(two, of(9), at(120), { atMs: at(60), fullCapWh: WH }).before, { atMs: at(60), fullCapWh: WH }, 'after two that agree it is');
  // Handed on from one single body to the next for ten minutes, not longer: a Core that drops out and in at every body makes each a run of one.
  const singles = (minutes: number) => {
    let r = null as ReturnType<typeof advancePoolRun> | null;
    for (let m = 0; m <= minutes; m++) r = advancePoolRun(r, of(80, m % 2 ? WH : (WH * 2) / 3), at(m * 60), m === 0 ? HOURS_AGO : { atMs: at((m - 1) * 60), fullCapWh: WH });
    return r!.before;
  };
  assert.deepEqual([singles(10), singles(11)], [HOURS_AGO, { atMs: at(600), fullCapWh: WH }], 'ten minutes after the first of them, to the second; and a minute longer');
});

test('★★★ THE STORE\'S HOLD: a fall that is borne out is taken; an older body never replaces what is held; everything else as before', () => {
  const T0 = 1_760_000_000_000;
  const trio = (pct: number) => ({ pct, fullCapWh: WH, remainWh: (WH * pct) / 100 });
  const held = { ...trio(80), atMs: T0 - 60_000 };
  const of = (live: ReturnType<typeof trio>, more?: { fallBorneOut?: boolean; older?: boolean }, h = held) => {
    const r = backupPoolWithGraceHold(live, h, T0, undefined, more);
    return [r.out.pct, r.source, r.hold?.atMs === T0 ? 'new' : 'as it was'];
  };
  assert.deepEqual(of(trio(9)), [80, 'held', 'as it was']);
  assert.deepEqual(of(trio(9), { fallBorneOut: true }), [9, 'live', 'new']);
  assert.deepEqual(of(trio(9), { fallBorneOut: true }, { ...trio(9), atMs: T0 - 60_000 }), [9, 'live', 'new']);
  const low = { ...trio(20), atMs: T0 - 60_000 };
  assert.deepEqual(of(trio(60), { fallBorneOut: true }, low), [20, 'held', 'as it was'], 'a rise is not a fall');
  assert.deepEqual(of(trio(70), { older: true }), [80, 'held', 'as it was'], 'ten points under what is held, and older: not shown, and the hold no newer for it');
  assert.deepEqual(of(trio(81), { older: true }), [80, 'held', 'as it was']);
  assert.deepEqual(of(trio(70), { older: true }, { ...held, atMs: T0 - 60 * MIN }), [80, 'held', 'as it was'], 'however long ago');
  assert.deepEqual(of(trio(70)), [70, 'live', 'new']);
  const none = backupPoolWithGraceHold(trio(70), null, T0, undefined, { older: true });
  assert.deepEqual([none.out.pct, none.source], [70, 'live'], 'with nothing held it is what there is');
});

test('★★★ THE HOLD\'S OWN CLOCKS: whose figure it is, since when it stands alone, when an older body last agreed with it, and what was refused beside that one', () => {
  const T0 = 1_760_000_000_000;
  const trio = (pct: number) => ({ pct, fullCapWh: WH, remainWh: (WH * pct) / 100 });
  type Held = NonNullable<Parameters<typeof backupPoolWithGraceHold>[1]>;
  const of = (pct: number, h: Partial<Held> | null, more: Parameters<typeof backupPoolWithGraceHold>[4]) =>
    backupPoolWithGraceHold(trio(pct), h == null ? null : { ...trio(80), atMs: T0 - 5 * MIN, n: 5, ...h }, T0, undefined, more).hold!;
  const marks = (h: Held) => ({ pct: h.pct, n: h.n, alone: h.aloneSinceMs, agreed: h.agreedAtMs, refused: h.refused });
  const none = { alone: undefined, agreed: undefined, refused: undefined };
  assert.deepEqual(marks(of(79, {}, { n: 6, sinceMs: T0 - 2 * MIN, alone: true })), { ...none, pct: 79, n: 6, alone: T0 - 2 * MIN }, 'alone since it first came, not since this repeat of it');
  assert.deepEqual(marks(of(79, { aloneSinceMs: T0 - MIN }, { n: 6 })), { ...none, pct: 79, n: 6 }, 'another agrees: alone no more');
  assert.deepEqual(marks(of(70, {}, { n: 3, older: true })), { ...none, pct: 80, n: 5, agreed: T0 }, 'an older one within 25 points: the guard goes on from now');
  assert.deepEqual(marks(of(55, {}, { n: 3, older: true })), { ...none, pct: 80, n: 5, agreed: T0 }, 'at them');
  assert.deepEqual(marks(of(54, {}, { n: 3, older: true })), { ...none, pct: 80, n: 5 }, 'and past them: it bears nothing out');
  assert.deepEqual(marks(of(9, {}, { n: 6 })), { ...none, pct: 80, n: 5 }, 'far under a figure read five minutes ago: refused, and false: nothing is kept of it');
  assert.deepEqual(marks(of(9, { atMs: T0 - 20 * MIN, agreedAtMs: T0 - 9 * MIN }, { n: 6 })).pct, 80, 'by the guard an older one has kept on');
  assert.deepEqual(marks(of(9, { atMs: T0 - 20 * MIN, agreedAtMs: T0 - 11 * MIN }, { n: 6 })).pct, 9, 'for ten minutes');
  // ★ Nothing but an older body stands for what is held: what is refused then may be true, and is remembered with the time its ten minutes run from.
  const byAnOlderOne = { atMs: T0 - 10 * MIN - 1, agreedAtMs: T0 - MIN };
  const refused = (pct: number, h: Partial<Held>, more: Parameters<typeof backupPoolWithGraceHold>[4] = { n: 6 }) => { const r = of(pct, { ...byAnOlderOne, ...h }, more); return [r.pct, r.agreedAtMs === undefined ? '-' : (T0 - r.agreedAtMs) / MIN, r.refused && [r.refused.pct, (T0 - r.refused.guardMs) / MIN]]; };
  assert.deepEqual(refused(9, {}), [80, 1, [9, 1]]);
  assert.deepEqual(refused(9, { atMs: T0 - 10 * MIN }), [80, 1, undefined], 'a reading of its own ten minutes ago: false');
  assert.deepEqual(refused(9, {}, {}), [80, 1, undefined], 'its place in the order is not known');
  const nineMinutesAgo = { refused: { pct: 12, atMs: T0 - MIN, guardMs: T0 - 9 * MIN } }, elevenMinutesAgo = { refused: { pct: 12, atMs: T0 - MIN, guardMs: T0 - 11 * MIN } };
  assert.deepEqual(refused(9, nineMinutesAgo), [80, 1, [9, 9]], 'the same again, to within three points: the ten minutes go on, and the percent with it');
  assert.deepEqual(refused(15, nineMinutesAgo), [80, 1, [15, 9]], 'on either side');
  assert.deepEqual(refused(9, elevenMinutesAgo), [9, '-', undefined], 'and are over, whatever the copies in between');
  assert.deepEqual(refused(8, elevenMinutesAgo), [80, 1, [8, 1]], 'four points off a minute later: something else, with ten minutes of its own');
  const said = (minAgo: number) => ({ refused: { pct: 12, atMs: T0 - minAgo * MIN, guardMs: T0 - 11 * MIN } });
  assert.deepEqual([refused(8, said(2)), refused(8, said(1.9))], [[8, '-', undefined], [80, 1, [8, 1]]], 'half a point a minute is what a pool moves: two minutes later it is the same pool');
  assert.deepEqual([refused(5, said(8)), refused(4, said(8))], [[5, '-', undefined], [80, 1, [4, 1]]]);
  assert.equal(of(9, { ...byAnOlderOne, ...nineMinutesAgo }, { n: 6 }).refused?.atMs, T0, 'and it is counted from the last time');
  // ★ A RISE goes by what was refused before only where three bodies agree on it: a false one says the same thing twice as easily as once.
  const low = { ...trio(20), refused: { pct: 60, atMs: T0 - MIN, guardMs: T0 - 11 * MIN } };
  assert.deepEqual(refused(61, low, { n: 6, alone: true }), [20, 1, [61, 11]], 'one or two: refused, and since when it has been said is kept');
  assert.deepEqual(refused(61, low, { n: 6 }), [61, '-', undefined], 'three');
  assert.deepEqual(refused(61, { ...low, refused: { ...low.refused, guardMs: T0 - 9 * MIN } }, { n: 6 }), [20, 1, [61, 9]], 'and the ten minutes');
  assert.deepEqual(refused(70, elevenMinutesAgo, { n: 3, older: true }), [80, 0, [12, 11]], 'an older one keeps the guard on for everything else');
  assert.deepEqual(marks(of(70, { n: 2 }, { n: 3, older: true })).pct, 70, 'what is held is of a body older still');
  // Of ONE body that nothing has borne out in ten minutes, and an older one says less.
  const alone = { aloneSinceMs: T0 - 10 * MIN - 1 };
  assert.deepEqual([of(9, alone, { n: 3, older: true }).pct, of(9, { aloneSinceMs: T0 - 10 * MIN }, { n: 3, older: true }).pct, of(81, alone, { n: 3, older: true }).pct], [9, 80, 80]);
  assert.equal(of(9, { ...alone, atMs: T0 }, { n: 3, older: true }).pct, 9, 'also where the cloud repeated it until now');
});

test('★★★ the memory of bodies on file: each with its arrival and number, in the order they were served in; what is no entry is left out', () => {
  const ON_FILE = 64; // those of the last 64 answers
  let bodies: ReturnType<typeof advanceBodies>['bodies'] | undefined;
  const key = (name: string): string => `${name}.0.x`; // an upload of its own (shp2BodyKey)
  for (let i = 0; i < ON_FILE + 6; i++) bodies = advanceBodies(bodies, key(`body ${i}`), 1000 + i).bodies;
  const file = JSON.parse(JSON.stringify(bodiesToFile(bodies)));
  assert.deepEqual([file.length, bodiesToFile(advanceBodies(bodies, key('body 9'), 2000).bodies).at(-1)], [ON_FILE, [key('body 9'), 1009, 10]], 'one served again: it is what the cloud serves now');
  const back = bodiesFromFile(file), last = [...bodies!];
  assert.deepEqual([...back.keys()], last.map(([key]) => key), 'in the order they were served in');
  assert.deepEqual([...back.values()].map((b) => b.sinceMs), last.map(([, b]) => b.sinceMs));
  assert.deepEqual([...back.values()].map((b) => b.n), Array.from({ length: ON_FILE }, (_, i) => i + 1), 'numbered anew, by their rank: a damaged number does no harm beyond its own entry');
  assert.equal(newestBodyNumber(back), ON_FILE);
  const again = advanceBodies(back, key(`body ${ON_FILE + 4}`), 99_000);
  assert.deepEqual([again.older, again.isNew, again.sinceMs], [true, false, 1000 + ON_FILE + 4], 'the last but one, served after the restart');
  assert.deepEqual([advanceBodies(back, key('another'), 99_000).n, advanceBodies(back, key('another'), 99_000).isNew], [ON_FILE + 1, true]);
  // The hour for which each is remembered begins with the restart: the file does not say when it was served.
  let later: typeof bodies = back;
  for (let i = 1; i < ON_FILE; i++) later = advanceBodies(later, key(`of now ${i}`), 99_000).bodies;
  assert.deepEqual([later!.has(key('body 6')), advanceBodies(later, key('and one more'), 99_000).bodies.has(key('body 6'))], [true, false]);
  const good: [string, number, number] = ['abcdefghijklmnop', 5, 1], before: [string, number, number] = ['uploaded before it and served after it', 4, 0];
  assert.deepEqual([...bodiesFromFile([good, before, ['', 5, 2], ['x', null, 3], ['y', 5, -1], ['z', 5, 1.5], 'no', null, [7, 5, 4]])], [[good[0], { sinceMs: 5, n: 2, at: 0 }], [before[0], { sinceMs: 4, n: 1, at: 0 }]]);
  // ★ The number is the order of arrival, not the place in the file (an older body served again moves to the end of it), and a body served
  // after the restart is newer than every one of them, whatever a damaged file says (9e15 + 1 is 9e15 + 1, and 1e300 + 1 is 1e300).
  const odd = bodiesFromFile([[key('newest'), 30, 1e300], [key('first'), 10, 1], [key('second'), 20, 2]]);
  assert.deepEqual([...odd].map(([k, b]) => [k, b.n]), [[key('newest'), 3], [key('first'), 1], [key('second'), 2]]);
  assert.deepEqual([advanceBodies(odd, key('newest'), 99_000).older, advanceBodies(odd, key('second'), 99_000).older], [false, true]);
  const next = advanceBodies(odd, key('of now'), 99_000);
  assert.deepEqual([next.older, next.isNew, advanceBodies(next.bodies, key('newest'), 99_001).older], [false, true, true]);
  for (const none of [undefined, null, {}, 'x', 7]) assert.equal(bodiesFromFile(none).size, 0);
  assert.equal(newestBodyNumber(undefined), 0);
  // ★ However many are on file, the last 64 of them are taken, and the newest wherever it stands (64 older ones in a row have been served since).
  const many = (n: number): unknown[] => [[key('newest'), 9e9, n + 5], [key('served long ago'), 1, 1], ...Array.from({ length: n }, (_, i) => [key(`old ${i}`), i, i + 2])];
  for (const n of [64, 200_000]) {
    const kept = bodiesFromFile(many(n));
    assert.deepEqual([kept.size, kept.get(key('newest'))!.n, kept.has(key('served long ago')), kept.get(key(`old ${n - 64}`))!.n, kept.get(key(`old ${n - 1}`))!.n], [65, 65, false, 1, 64], `${n} on file`);
    assert.deepEqual([placeOnFile(many(n), n + 5), placeOnFile(many(n), n + 1), placeOnFile(many(n), 1)], [65, 64, 0], 'and the numbers in the hold go with them');
  }
  assert.equal(bodiesFromFile(Array.from({ length: 200_000 }, (_, i) => [key(`damaged ${i}`), i, 7])).size, 64, 'all with one number');
  let grown: typeof bodies = back;
  for (let i = 0; i < 1000; i++) grown = advanceBodies(i % 10 ? grown : bodiesFromFile(JSON.parse(JSON.stringify(bodiesToFile(grown)))), key(`restart ${i}`), 99_000 + i).bodies;
  assert.ok(grown!.size <= 64 + 1 + 10, `a restart every ten answers: ${grown!.size}, 1,064 before`);
});

test('★★★ after a restart no body of before it is a reading of the pool, the last or one before it: a standing "Reserve alarm blind" stays', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ef-pool-returns-'));
  t.after(() => { delete process.env.POOL_UNKNOWN_PATH; rmSync(dir, { recursive: true, force: true }); });
  // The body served after the restart, and the old one (if any) that was the cloud's last answer before it.
  for (const [i, served, endedOn] of [[0, 'last', null], [1, 'before it', null], [2, 'last', 'before it']] as const) {
    process.env.POOL_UNKNOWN_PATH = join(dir, `${i}.json`); // read by the store as the rig makes it: the outage is on file (v1.224.0)
    const r = rig(t, { pinOnFile: true });
    const poolRead = () => (r.device(PANEL) as { poolRead?: { pct: number; atMs: number } }).poolRead;
    const off = { cores: core('offline') };
    await r.polls(4, { panel: 60, ...off });
    await r.poll({ panel: { pool: 60, as: 'before it' }, ...off });
    await r.poll({ panel: { pool: 59, as: 'last' }, ...off });
    if (endedOn != null) await r.poll({ panel: { again: endedOn }, ...off });
    await r.polls(30, { panel: 'offline', ...off });
    assert.ok(r.blind(), 'dark for half an hour');
    r.restart();
    await r.polls(3, { panel: 'offline', ...off });
    for (let n = 1; n <= 4; n++) {
      await r.poll({ panel: { again: served }, ...off });
      assert.equal(poolRead(), undefined, `${served} (before the restart ${endedOn ?? 'nothing after it'}), served ${n} times`);
      assert.ok(r.blind(), `${served}: nothing has been read of the pool since`);
    }
    await r.poll({ panel: 58, ...off });
    assert.equal(poolRead()?.pct, 58);
    assert.equal(r.blind(), undefined, 'a new body ends it');
  }
});

test('★★ the host comes up with its clock an hour behind: which bodies are of before the restart, their place in the order says, not their time', async (t) => {
  const r = rig(t, { pinOnFile: true });
  const off = { cores: core('offline') };
  await r.polls(4, { panel: 60, ...off });
  await r.poll({ panel: { pool: 60, as: 'before it' }, ...off });
  await r.poll({ panel: { pool: 59, as: 'last' }, ...off });
  await r.poll({ panel: { again: 'before it' }, ...off });
  r.advance(-60 * MIN);
  r.restart();
  for (const served of ['last', 'before it', 'last']) {
    await r.poll({ panel: { again: served }, ...off });
    assert.equal((r.device(PANEL) as { poolRead?: unknown }).poolRead, undefined, served);
  }
  await r.poll({ panel: 58, ...off });
  assert.equal((r.device(PANEL) as { poolRead?: { pct: number } }).poolRead?.pct, 58);
});

test('★★ and what is held was read an hour from then: it counts as read now, and a pool that has emptied meanwhile is shown after ten minutes, not after seventy', async (t) => {
  const p = plant(t, 'one panel');
  await p.go(...times(6, 80));
  p.r.advance(-60 * MIN);
  p.r.restart();
  const seen = await p.go(...times(13, 9));
  assert.deepEqual([seen.indexOf(9), seen.lastIndexOf(null)], [11, 10]);
});

test('★★★ the file is replaced whole at each answer of the panel, a repeated one too: a power cut leaves the one of before it or the new one', async (t) => {
  const p = plant(t, 'one panel');
  const path = process.env.SHADOW_WITNESS_PATH!;
  await p.go(...times(3, 80), { pool: 80, as: 'last' });
  for (const answer of [79, 'replay', { again: 'last' }] as PanelAnswer[]) {
    const { ino } = statSync(path);
    await p.go(answer);
    assert.notEqual(statSync(path).ino, ino, `${JSON.stringify(answer)}: written over in its place, or not at all`);
    assert.equal(JSON.parse(readFileSync(path, 'utf8'))[p.sn].poolHold.pct, 79);
  }
});

test('★★★ WHAT IS HELD, on file and back: all that the next body is judged by, not to be shown, in the numbers the bodies have now; nothing ahead of the clock, and nothing that is damaged', () => {
  const now = 1_000_000;
  const held = { pct: 57, fullCapWh: WH, remainWh: 52_531, atMs: 900_000, n: 70, aside: 71, aloneSinceMs: 800_000, agreedAtMs: 950_000, refused: { pct: 9, atMs: 960_000, guardMs: 910_000 } };
  const back = (v: unknown, place = (n: number): number => n - 6, at = now) => holdFromFile(JSON.parse(JSON.stringify(v ?? null)), place, at);
  assert.deepEqual(back(held), { ...held, n: 64, aside: 65, expired: true });
  assert.deepEqual(back({ ...held, expired: true }), { ...held, n: 64, aside: 65, expired: true });
  const { n: _n, aside: _a, aloneSinceMs: _s, agreedAtMs: _g, refused: _r, ...bare } = held;
  assert.deepEqual(back(bare), { ...bare, expired: true }, 'a panel without upload marks: its figures have no place in an order');
  assert.deepEqual(back(held, (n) => n, 850_000), { ...held, atMs: 850_000, aloneSinceMs: 800_000, agreedAtMs: 850_000, refused: { pct: 9, atMs: 850_000, guardMs: 850_000 }, expired: true }, 'the clock was set back');
  for (const none of [null, undefined, 'x', 7, {}, ...(['pct', 'fullCapWh', 'remainWh', 'atMs'] as const).flatMap((k) => [{ ...held, [k]: null }, { ...held, [k]: '57' }])]) assert.equal(back(none), null, JSON.stringify(none));
  for (const k of ['n', 'aside', 'aloneSinceMs', 'agreedAtMs', 'refused'] as const) assert.equal(k in back({ ...held, [k]: 'x' })!, false, k);
  for (const k of ['pct', 'atMs', 'guardMs'] as const) assert.equal('refused' in back({ ...held, refused: { ...held.refused, [k]: null } })!, false, `refused.${k}`);
  // The number of a body on file is its place there, as bodiesFromFile gives it.
  const file: unknown[] = [['a', 1, 3], ['b', 2, 9], ['c', 3, 7], 'no entry', ['d', 4, 12]];
  assert.deepEqual([3, 7, 9, 12].map((n) => placeOnFile(file, n)), [1, 2, 3, 4]);
  assert.deepEqual([...bodiesFromFile(file)].map(([key, b]) => [key, b.n]), [['a', 1], ['b', 3], ['c', 2], ['d', 4]]);
  assert.equal(placeOnFile(undefined, 3), 0);
});

test('★★★ THE RUN, on file and back: whole, or none', () => {
  const run = advancePoolRun(advancePoolRun(null, { pct: 9, fullCapWh: WH }, 5 * MIN, { atMs: 1, fullCapWh: WH }), { pct: 9, fullCapWh: WH }, 6 * MIN, null);
  const back = (v: unknown) => runFromFile(JSON.parse(JSON.stringify(v ?? null)));
  assert.deepEqual([back(run), run.bodies, run.before], [run, 2, { atMs: 1, fullCapWh: WH }]);
  assert.deepEqual(back({ ...run, before: null }), { ...run, before: null }, 'not known what was read before it');
  for (const k of Object.keys(run) as Array<keyof typeof run>) for (const bad of ['x', undefined]) assert.equal(back({ ...run, [k]: bad }), null, `${k}: ${bad}`);
  for (const k of ['atMs', 'fullCapWh'] as const) assert.equal(back({ ...run, before: { ...run.before, [k]: null } }), null, `before.${k}`);
  assert.equal(back(null), null);
});

test('★★ the witness file of the release before (no bodies in it): the last body is known, as before, and nothing else is lost', async (t) => {
  const r = rig(t, { pinOnFile: true });
  const off = { cores: core('offline') };
  await r.polls(4, { panel: 60, ...off });
  await r.poll({ panel: { pool: 59, as: 'last' }, ...off });
  const path = process.env.SHADOW_WITNESS_PATH!;
  const file = JSON.parse(readFileSync(path, 'utf8'));
  const entry = file[PANEL];
  assert.deepEqual(Object.keys(entry).sort(), ['bodies', 'gridWord', 'poolHold', 'poolLastRead', 'poolRun', 'reserveWord', 'witness']);
  assert.deepEqual([entry.bodies.length, entry.poolLastRead.fullCapWh > 0, entry.poolLastRead.atMs > 0], [5, true, true]);
  writeFileSync(path, JSON.stringify({ [PANEL]: { witness: entry.witness } }));
  r.restart();
  await r.poll({ panel: { again: 'last' }, ...off });
  assert.equal((r.device(PANEL) as { poolRead?: unknown }).poolRead, undefined);
  await r.poll({ panel: 58, ...off });
  assert.equal((r.device(PANEL) as { poolRead?: { pct: number } }).poolRead?.pct, 58);
});

test('★★★ two panels: the last answer of one carries no circuits, and the other one\'s next body writes the file: what is known of the first is still on it, and its old body is no reading after a restart', async (t) => {
  for (const which of ['the house panel of two', 'the other panel of two'] as const) {
    const p = plant(t, which);
    await p.go(80, 80, { pool: 80, as: 'last' });
    const onFile = () => JSON.parse(readFileSync(process.env.SHADOW_WITNESS_PATH!, 'utf8'));
    const before = onFile();
    assert.deepEqual([before[p.sn].bodies.length, before[p.other].bodies.length], [3, 3], 'premise');
    p.r.store.setDeviceQuota(p.sn, { 'wattInfo.gridWatt': 0, backupReserveSoc: 10 } as never); // nothing to tell it by
    await p.go(...times(30, 'offline' as const));
    const now = onFile();
    assert.deepEqual([now[p.sn], now[p.other].bodies.length], [before[p.sn], 33], `${which}: its entry as it was, and the other's written on`);
    p.r.restart();
    await p.go({ again: 'last' });
    assert.equal((p.r.device(p.sn) as { poolRead?: unknown }).poolRead, undefined, `${which}: known from the file`);
  }
});

test('★★★ a damaged number in the witness file: no body after it would ever be a new one, and the pool never read again, over every later restart', async (t) => {
  for (const n of [2 ** 53, 1e300]) {
    const p = plant(t, 'one panel');
    await p.dark(80, 20);
    const path = process.env.SHADOW_WITNESS_PATH!;
    const file = JSON.parse(readFileSync(path, 'utf8'));
    file[p.sn].bodies.at(-1)[2] = n;
    writeFileSync(path, JSON.stringify(file));
    for (const pct of [78, 76]) {
      p.r.restart();
      await p.go(pct, pct);
      assert.deepEqual([(p.r.device(p.sn) as { poolRead?: { pct: number } }).poolRead?.pct, p.r.store.poolsUnread(5 * MIN)], [pct, []], `${n}: ${pct} %`);
    }
  }
});
