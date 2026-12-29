/**
 * v1.225.0 — WHICH BODY IS THIS, AND HOW OLD IS IT? BY THE PANEL'S OWN UPLOAD MARK.
 *
 * An answer of the cloud says which upload of the panel's it is: a count that goes up with every one, and the panel's clock then
 * (pd303_mc.uploadMark). Told by its figures, as v1.221.0 did, a panel with few loads sent old bodies all day long, and the first answer
 * after an outage was a reading of now although the panel had sent it before it fell silent: it uploads every few seconds and is polled once
 * a minute, so the one the cloud was left with is mostly one that no poll has seen.
 *
 * First the rules alone (src/shp2Shadow.ts shp2UploadMark, shp2BodyKey, advanceBodies), then the real store with its ladders and alerts
 * (helpers/ladderOutageRig.ts). The orders a cloud can serve such bodies in: oldBodyScenes.test.ts. Serials are made up.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PLANTS, plantOf } from './helpers/ladderPlants.js';
import type { Which } from './helpers/ladderPlants.js';
import type { PanelAnswer, RigOptions } from './helpers/ladderOutageRig.js';
import { CORE9, CORE_WH } from './helpers/ladderOutageRig.js';
import { synthBody } from './fixtures/poolOutFixtures.js';

const { shp2UploadMark, shp2BodyKey, markStandsStill, gridWordAfter, gridWordFromFile, advanceBodies, bodiesToFile, bodiesFromFile, poolReadAtMs, SHP2_LATE_MS } = await import('../src/shp2Shadow.js');
const { SHP2_READBACK_STALE_MS, shp2ReadbackFresh } = await import('../src/shp2Membership.js');
const { projectShp2 } = await import('../src/ecoflow/project.js');

const MIN = 60_000;
type Bodies = ReturnType<typeof advanceBodies>['bodies'];

test('★★★ the mark of an upload is two whole numbers above zero, its count and the panel\'s clock; without either there is none', () => {
  const raw = (index: unknown, time: unknown) => ({ 'pd303_mc.uploadMark.index': index, 'pd303_mc.uploadMark.time': time, 'pd303_mc.updateTime': '2026-12-27 11:35:02' });
  assert.deepEqual(shp2UploadMark(raw(5_042_425, 1_798_342_502)), { index: 5_042_425, timeS: 1_798_342_502 });
  for (const [index, time] of [[undefined, 1_798_342_502], [5, undefined], [0, 1_798_342_502], [5, 0], [-5, 1_798_342_502], [5, -1], ['5', 1_798_342_502], [5, '1798342502'], [5.5, 1_798_342_502], [5, 1.5], [null, null], [NaN, 5], [5, Infinity]]) {
    assert.equal(shp2UploadMark(raw(index, time)), null, `${String(index)}, ${String(time)}`);
  }
});

test('★★★ a body is known by its mark and by all it says: the same answer again is the same body; another mark, or one figure or setting that is not the same, is another', () => {
  const circuit = 'loadIncreInfo.hall1IncreInfo.ch1Info.', phase = 'pd303_mc.loadIncreInfo.hall1IncreInfo.ch1Info.splitphase.', slot = 'pd303_mc.backupIncreInfo.Energy1Info.';
  const mark = { index: 5_000_000, timeS: 1_798_342_502 };
  const body = (o: Record<string, unknown> = {}) => projectShp2({ ...synthBody({ seq: 1, set: { chargeWattPower: 2000, foceChargeHight: 100, 'backupInfo.backupChargeTime': 100, 'backupInfo.backupDischargeTime': 500, [`${circuit}setAmp`]: 20 } }), ...o });
  const plain = shp2BodyKey(body(), mark)!;
  assert.match(plain, /^5000000\.1798342502\.[\w-]{16}$/, 'its mark and a digest, never the body: twelve circuits\' watts of every minute are no business of the file\'s');
  assert.equal(shp2BodyKey(body(), { ...mark }), plain);
  for (const other of [{ ...mark, index: mark.index + 1 }, { ...mark, timeS: mark.timeS + 1 }]) assert.notEqual(shp2BodyKey(body(), other), plain, '★ the same figures in another upload');
  for (const o of [
    { 'loadInfo.hall1Watt': [7, 6, 5, 4, 3, 2, 1, 0, 1, 2, 3, 4] }, { 'wattInfo.gridWatt': 900 }, { 'backupInfo.chWatt': [-1, -2, -3] },
    { 'backupIncreInfo.backupBatPer': 61 }, { 'backupIncreInfo.backupDischargeRmainBatCap': 55_000 }, { 'backupIncreInfo.backupFullCap': 91_000 }, { 'backupInfo.backupChargeTime': 7 }, { 'backupInfo.backupDischargeTime': 7 },
    ...['batteryPercentage', 'emsBatTemp', 'lcdInputWatts', 'outputPower', 'pvChargeWatts', 'pvHeightChargeWatts', 'pvLowChargeWatts'].map((k) => ({ [slot + k]: 33 })),
    { backupReserveSoc: 20 }, { chargeWattPower: 3000 }, { foceChargeHight: 90 }, { ch1ForceCharge: 'FORCE_CHARGE_ON' }, { stormIsEnable: true }, { epsModeInfo: true }, { smartBackupMode: 2 },
    { [`${circuit}chName`]: 'Well pump' }, { [`${circuit}setAmp`]: 30 }, { [`${phase}linkCh`]: 2 }, { [`${phase}linkMark`]: true },
    { 'pd303_mc.LoadStrategyCfg.hall1ChInfo': [{ loadPriority: 3 }] }, { 'pd303_mc.LoadStrategyCfg.hall1ChInfo': [{ loadIsEnable: false }] },
    { 'pd303_mc.masterIncreInfo.gridSta': 0 },
    { [`${slot}devInfo.fullCap`]: 24_000 }, { [`${slot}devInfo.modelInfo.sn`]: CORE9 }, { [`${slot}errorCodeNum`]: 63 }, { [`${slot}isConnect`]: 0 }, { [`${slot}hwConnect`]: 0 }, { [`${slot}isAcOpen`]: 0 }, { [`${slot}devInfo.ratePower`]: 3600 },
  ]) assert.notEqual(shp2BodyKey(body(o), mark), plain, `${JSON.stringify(o)}: the cloud puts an answer together from more than one message, and part of it can move under one mark`);
  assert.equal(shp2BodyKey(body({ 'loadInfo.hall1Watt': null }), mark), null, 'no witness, no key');
  assert.equal(shp2BodyKey(body(), null), null, 'no mark, no key');
});

test('an upload is late after as long as a reading that is acted on may be old', () => {
  assert.deepEqual([SHP2_LATE_MS, SHP2_READBACK_STALE_MS], [5 * MIN, 5 * MIN]);
});

const T = 1_800_000_000_000;
/** How far each clock is ahead of the true time, in minutes, at a true minute; `count`: the panel's count at one. */
interface Clocks { host?: (min: number) => number; panel?: (min: number) => number; count?: (min: number) => number }
const upload = (min: number, { panel = () => 0, count = (m) => 1_000_000 + 27 * m }: Clocks = {}): string => `${Math.round(count(min))}.${Math.round(T / 1000 + (min + panel(min)) * 60)}.x`;

/** Serves uploads one after the other: [the minute it comes, the minute the panel sent it], both true; a number in the place of a pair serves
 *  the answer at that place once more, a minute after the one before it. What each is, and how many minutes old by the host's clock. */
function serve(answers: Array<[number, number] | number>, clocks: Clocks = {}): string {
  let bodies: Bodies | undefined, comes = 0;
  const keys: string[] = [];
  return answers.map((a, i) => {
    comes = typeof a === 'number' ? comes + 1 : a[0];
    keys[i] = typeof a === 'number' ? keys[a]! : upload(a[1], clocks);
    const nowMs = T + (comes + (clocks.host?.(comes) ?? 0)) * MIN;
    const r = advanceBodies(bodies, keys[i]!, nowMs);
    bodies = r.bodies;
    assert.equal(r.isNew, r.first && !r.older && !r.late);
    return `${r.older ? 'older' : r.late ? 'late' : r.isNew ? 'new' : 'again'} ${Math.round((nowMs - r.sinceMs) / MIN)}`;
  }).join(', ');
}
/** A new one every minute, from minute 0 on. */
const everyMinute = (n: number): Array<[number, number]> => Array.from({ length: n }, (_, m) => [m, m]);
const times = (n: number, what: string): string => Array(n).fill(what).join(', ');

test('★★★ an upload that no poll has seen: sent more than five minutes before it comes it is late, and sent before the newest one it is older. How far the two clocks are apart does not matter', () => {
  for (const ahead of [0, 180, -180, 4, 60 * 24 * 365]) {
    const of = (...answers: Array<[number, number] | number>) => serve(answers, { panel: () => ahead });
    assert.equal(of([0, 0], [1, 1], [31, 2], [32, 32]), 'new 0, new 0, late 29, new 0', `sent a minute after the last one polled, ${ahead} minutes between the clocks`);
    assert.equal(of([0, 0], [15, 10], [30, 24.9]), 'new 0, new 0, late 5', '★ five minutes, and six seconds more: also after one that was five minutes old itself');
    assert.equal(of([0, 0], [6, 1.5], [14, 6.2], [15, 15]), 'new 0, new 0, late 8, new 0', '★ measured against the one before it alone it was three minutes old');
    assert.equal(of([0, 0], [10, 2], [20, 11]), 'new 0, late 8, late 9', `${ahead} minutes: the clocks have not been put right, they were not apart`);
    assert.equal(of([0, 0], [10, 10], [40, 5], [41, 41]), 'new 0, new 0, older 35, new 0', '★ sent before the newest');
    assert.equal(of([0, 0], [10, 10], [11, 9], [12, 12]), 'new 0, new 0, older 2, new 0', '★ however little before it');
    assert.equal(of([0, 0], [31, 2], 1, 1, [34, 34], 1), 'new 0, late 29, late 30, late 31, new 0, older 33', 'served again it stays late, and gets older');
    assert.equal(of([0, 0], [15, 1], [30, 16], [45, 31], [46, 46]), 'new 0, late 14, late 14, late 14, new 0', '★ an outage that lets go for a moment three times: each has its own');
    assert.equal(of([0, 0], [60, 1], [61, 20], [62, 40], [63, 63]), 'new 0, late 59, late 41, late 22, new 0', 'a panel that hands in what it had kept');
    assert.equal(of([0, 0], ...Array.from({ length: 12 }, (_, i): [number, number] => [30 + i, 1 + 3 * i])), 'new 0, late 29, late 27, late 25, late 23, late 21, late 19, late 17, late 15, late 13, late 11, late 9, late 7', 'however slowly: each is less late than the ones before it');
    assert.equal(of([0, 0], [1, 1], [120, 120], [121, 121]), times(4, 'new 0'), 'a pause of the polls alone makes none late');
    assert.equal(of([0, 0], [1, 1], 1, 1, 1, 1, 1, 1, [8, 8], 1), 'new 0, new 0, again 1, again 2, again 3, again 4, again 5, late 6, new 0, older 8', '★ the last one served again is as old as it is: after five minutes it is late, too');
    assert.equal(of([0, 0], [1, 1], [31, 1], 1, [33, 33]), 'new 0, new 0, late 30, late 31, new 0', '★★ what the cloud answers with after an outage is mostly the last answer of before it: the first of them was a reading of now');
  }
  assert.equal(serve(everyMinute(1100), { panel: (m) => -m / 120 }), times(1100, 'new 0'), 'nor does a clock that loses half a second a minute, nine minutes in all');
});

test('★★★ either clock is SET: where the two agree from then on, nothing is late; where they do not, four answers are, and the fifth is believed. Set the other way it makes none late', () => {
  const FOUR = `new 0, ${times(4, 'late 60')}, ${times(3, 'new 0')}`;
  const from = (at: number, min: number, until = Infinity) => (m: number): number => (m >= at && m < until ? min : 0);
  for (const [what, clocks, says] of [
    ['★ the host starts an hour behind and is put right', { host: from(0, -60, 2) }, times(8, 'new 0')],
    ['the host\'s is set back an hour, and put right', { host: from(1, -60, 4) }, times(8, 'new 0')],
    ['the panel\'s is an hour ahead for a while', { panel: from(1, 60, 4) }, times(8, 'new 0')],
    ['the host\'s is an hour ahead from then on', { host: from(1, 60) }, FOUR],
    ['the panel\'s is an hour behind from then on', { panel: from(1, -60) }, FOUR],
    ['the panel\'s is three hours ahead, and the host\'s set forward by one', { panel: () => 180, host: from(1, 60) }, FOUR],
    ['the panel starts anew, its count with it, and its clock is right', { count: (m: number) => (m < 1 ? 5_000_000 : 27 * m) }, times(8, 'new 0')],
    ['the panel starts anew, and its clock is an hour behind: sent before the newest one, by its count and by its clock', { count: (m: number) => (m < 1 ? 5_000_000 : 27 * m), panel: from(1, -60) }, FOUR.replace(/late/g, 'older')],
    ['★★ after a blackout: the panel starts anew with its clock an hour behind, and the host\'s is an hour behind too, so that nothing looks late', { count: (m: number) => (m < 1 ? 5_000_000 : 27 * m), panel: from(1, -60), host: from(1, -60) }, FOUR.replace(/late 60/g, 'older 0')],
    ['the same with the host\'s two hours behind', { count: (m: number) => (m < 1 ? 5_000_000 : 27 * m), panel: from(1, -60), host: from(1, -120) }, FOUR.replace(/late 60/g, 'older 0')],
  ] as Array<[string, Clocks, string]>) assert.equal(serve(everyMinute(8), clocks), says, what);
  assert.equal(serve([[0, 0], [1, 1], [3, 0.5], [4, 4]], { host: from(2, -60) }), 'new 0, new 0, older 0, new 0', 'the host\'s is set back an hour, and then comes one of before the newest: it is of no hour to come');
  // It is a panel that GOES ON that is believed, and nothing else that comes five times in a row.
  assert.equal(serve([...everyMinute(101), [101, 20], [102, 30], [103, 25], [104, 28], [105, 10], [106, 22], [107, 107]]).split(', ').slice(101).join(', '),
    'older 81, older 72, older 78, older 76, older 95, older 84, new 0', '★ old ones out of the cloud\'s store, in no order: the fifth passed for one of now');
  assert.equal(serve([...everyMinute(41), ...Array.from({ length: 8 }, (_, i): [number, number] => [41 + i, 10 - 0.1 * i])]).split(', ').slice(41).join(', '),
    'older 31, older 32, older 33, older 34, older 35, older 37, older 38, older 39', 'each sent before the one that came before it');
  assert.equal(serve([...everyMinute(41), [41, 38], [42, 37.9], [43, 38.5], [44, 38.4], [45, 39.5], [46, 39.4]]).split(', ').slice(41).join(', '),
    'older 3, older 4, older 5, older 6, older 6, older 7', 'the same of the last five minutes, two by two');
  assert.equal(serve([[0, 0], ...Array.from({ length: 8 }, (_, i): [number, number] => [30 + 30 * i, 1 + 30 * i])]), `new 0, ${times(8, 'late 29')}`, '★ an outage that lets go for a moment every half hour: each was sent after the moment before');
  assert.equal(serve([[0, 0], [31, 2], [32, 3], [33, 4], [34, 34], [35, 6], [36, 7], [37, 37]]), 'new 0, late 29, late 29, late 29, new 0, older 29, older 29, new 0', 'a body of now between them, and those after it are not of the same row');
  // Four late ones IN A ROW: one that is served four times is one of them, and a body of now between them begins anew.
  assert.equal(serve([[0, 0], [31, 2], 1, 1, 1, 1, [40, 11]]), 'new 0, late 29, late 30, late 31, late 32, late 33, late 29');
  assert.equal(serve([[0, 0], [30, 1], [60, 31], [61, 61], [90, 62], [120, 91], [150, 121], [180, 151]]), 'new 0, late 29, late 29, new 0, late 28, late 29, late 29, late 29');
});

/** Seconds from an upload to the answer that brings it, as measured on a live panel: 7 to 53. */
const SLOW = [20, 45, 8, 31, 52, 15, 40, 26, 9, 48, 33, 12];

test('★★★ a clock is set by almost five minutes: an answer comes some seconds after its upload or most of a minute, so some are over the bound and some under it. Four are refused at most, and none after the fifth', () => {
  const from = (min: number) => (m: number): number => (m >= 12 ? min : 0);
  let mixed = 0;
  for (const by of [4.25, 4.5, 4.75, 5, 5.25, 6, 60]) for (const [what, clocks] of [['the host\'s, forward', { host: from(by) }], ['the panel\'s, back', { panel: from(-by) }]] as Array<[string, Clocks]>) {
    const is = serve(Array.from({ length: 84 }, (_, i): [number, number] => [i, i - SLOW[i % SLOW.length]! / 60]), clocks).split(', ');
    const refused = is.flatMap((x, i) => (x.startsWith('new') ? [] : [i - 11])); // the first answer after the step is number 1
    assert.ok(refused.length <= 4 && refused.every((n) => n >= 1 && n <= 5), `${what} by ${by} minutes: refused ${refused}`);
    if (refused.length > 0 && refused.length < 4) mixed++;
  }
  assert.ok(mixed >= 2, `premise: there are steps with some over it and some under it among the first (${mixed})`);
  // One that was on time is in the row of five where it was as late as the last but for less than a minute, and nothing else that was.
  const gap = (min: number, ...late: number[]): string => serve([...everyMinute(31), ...late.map((m, i): [number, number] => [41 + min * i, 41 + min * i - m])]).split(', ').slice(31).join(', ');
  assert.equal(gap(3, 5.5, 5.5, 4.7, 5.5, 5.5), 'late 6, late 6, new 0, late 5, new 0');
  assert.equal(gap(3, 5.5, 5.5, 4.3, 5.5, 5.5), 'late 6, late 6, new 0, late 5, late 5', 'more than a minute sooner');
  assert.equal(gap(10, 4.5, 4.5, 4.5, 4.5, 5.4), 'new 0, new 0, new 0, new 0, late 5', '★ an outage that lets go for a moment every ten minutes: each was sent after the moment before');
  assert.equal(serve([...everyMinute(41), [70, 40.2]], { host: (m) => (m >= 31 ? 4.5 : 0) }).split(', ').slice(31).join(', '),
    `${times(10, 'new 0')}, late 34`, '★★ the clocks have drifted apart by almost five minutes, so that every answer lacks a little of being late: the first after an outage is not one of them');
});

test('★★★ when a body was SENT: on the host\'s clock, also of one that came less than five minutes late; never in the time to come; and its arrival where the mark does not say', () => {
  for (const ahead of [0, 180, -180]) {
    let bodies: Bodies | undefined;
    const sent = (comes: number, uploaded: number, key = upload(uploaded, { panel: () => ahead })): Array<number | boolean> => {
      const nowMs = T + comes * MIN, r = advanceBodies(bodies, key, nowMs);
      bodies = r.bodies;
      return [(nowMs - r.sentMs) / MIN, (nowMs - r.sinceMs) / MIN, r.isNew];
    };
    assert.deepEqual(sent(0, -1), [0, 0, true], 'the first one: nothing to measure it against');
    assert.deepEqual(sent(1, 0.5), [0, 0, true], '★ less late than any before it: sent now, and not half a minute from now');
    assert.deepEqual(sent(8, 3.5), [4, 0, true], '★ four minutes later than that one: a reading of now, and four minutes old');
    assert.deepEqual(sent(9, 3.5), [5, 1, false], 'once more');
    assert.deepEqual(sent(10, 9.5), [0, 0, true]);
    assert.deepEqual(sent(40, 11.5), [28, 28, false], 'one that was late');
    assert.deepEqual(sent(41, 3.5), [37, 33, false], 'an older one');
  }
  let bodies: Bodies | undefined;
  for (let m = 0; m <= 4; m++) {
    const r = advanceBodies(bodies, `${m + 1}.${T / 1000 - 3600}.x`, T + m * MIN);
    bodies = r.bodies;
    assert.equal(r.sentMs, T + m * MIN, 'its clock stands still');
  }
  assert.deepEqual([markStandsStill(bodies, `9.${T / 1000 - 3600}.x`), markStandsStill(bodies, `9.${T / 1000}.x`), markStandsStill(undefined, '1.2.x')], [true, false, false]);
  assert.equal(markStandsStill(advanceBodies(undefined, '1.2.x', T).bodies, '1.2.x'), false, 'the same answer again is no other one');
});

test('★★ a mark that stands still tells nothing: its clock alone, or both while the figures move. Every answer is new; after a pause of more than five minutes the first four count as old, not for good', () => {
  const SENT = T / 1000 - 3600; // an hour before the first of them
  for (const [what, key] of [['the clock stands', (i: number) => `${i + 1}.${SENT}.x`], ['count and clock stand, and the figures move', (i: number) => `7.${SENT}.${i}`]] as const) {
    let bodies: Bodies | undefined;
    const says = [...Array.from({ length: 60 }, (_, m) => m), 83, 84, 85, 86, 87, 88].map((min, i) => { const r = advanceBodies(bodies, key(i), T + min * MIN); bodies = r.bodies; return r.isNew ? 'new' : r.late ? `late ${Math.round((T + min * MIN - r.sinceMs) / MIN)}` : '?'; });
    assert.deepEqual(says, [...Array<string>(60).fill('new'), 'late 24', 'late 25', 'late 26', 'late 27', 'new', 'new'], what);
    const goesOn = advanceBodies(bodies, `900.${T / 1000 + 89 * 60}.x`, T + 89 * MIN);
    assert.deepEqual([goesOn.isNew, advanceBodies(goesOn.bodies, `901.${T / 1000 + 90 * 60}.x`, T + 100 * MIN).late], [true, true], `${what}, and goes on: judged by it again`);
  }
  // Under one mark a body that was served before counts as new, as before there were marks: nothing says which of the two came first.
  let bodies: Bodies | undefined;
  assert.deepEqual(['a', 'b', 'a', 'a', 'b'].map((x, i) => { const r = advanceBodies(bodies, `7.${T / 1000}.${x}`, T + i * MIN); bodies = r.bodies; return [r.isNew, r.older, r.n]; }),
    [[true, false, 1], [true, false, 2], [true, false, 3], [false, false, 3], [true, false, 4]]);
});

test('★★★ v1.226.0: how old the message with the mark is, whatever moves beside it: since its count or its clock last changed, on the host\'s clock, over a restart as well', () => {
  const age = (answers: Array<[number, string]>, restartAt = -1): number[] => {
    let bodies: Bodies | undefined, word: ReturnType<typeof gridWordAfter>;
    return answers.map(([min, key], i) => {
      if (i === restartAt) { const file = JSON.parse(JSON.stringify({ bodies: bodiesToFile(bodies), word })); bodies = bodiesFromFile(file.bodies); word = gridWordFromFile(file.word); }
      const served = advanceBodies(bodies, key, T + min * MIN);
      bodies = served.bodies;
      if (!served.older) word = gridWordAfter(word, bodies, true); // as the store asks it: of the newest alone
      return Math.round((T + min * MIN - word!.atMs) / MIN);
    });
  };
  const clock = (min: number): number => T / 1000 + min * 60;
  const still = Array.from({ length: 9 }, (_, m): [number, string] => [m, `7.${clock(0)}.${m}`]);
  assert.deepEqual(age(still), [0, 1, 2, 3, 4, 5, 6, 7, 8], '★ the figures move under one mark: each answer is a new one, and the message is as old as the first of them');
  assert.deepEqual(age(still, 5), [0, 1, 2, 3, 4, 5, 6, 7, 8], 'over a restart as well');
  assert.deepEqual(age([...still, [9, `8.${clock(9)}.a`], [10, `8.${clock(9)}.b`]]).slice(-2), [0, 1], 'it goes on: new, and then as old as that');
  assert.deepEqual(age(Array.from({ length: 4 }, (_, m) => [m, `${7 + m}.${clock(0)}.x`])), [0, 0, 0, 0], 'the clock alone stands, and the count goes on: a new message each time');
  assert.deepEqual(age(Array.from({ length: 4 }, (_, m) => [m, `7.${clock(m)}.x`])), [0, 0, 0, 0], 'and so where the count alone stands');
  assert.deepEqual(age([[0, upload(0)], [1, upload(1)], [2, upload(0)], [3, upload(1)]]), [0, 0, 1, 2], 'an older answer in between: the newest one\'s is asked, as old as it is by now');
  assert.deepEqual(age([[0, upload(0)], [10, upload(6)], [20, upload(14)]]), [0, 4, 6], '★ as old as its upload and not as its arrival: one that came four minutes after it, and a late one');
  const round = (states: number): Array<[number, string]> => Array.from({ length: 12 }, (_, m) => [m, `7.${clock(0)}.${m % states}`]);
  for (const states of [1, 2, 3, 4, 5]) assert.deepEqual(age(round(states)), Array.from({ length: 12 }, (_, m) => m), `★ ${states} answers in turn under one mark: each is a new body again, and the message is as old as it was`);
  for (const states of [2, 5]) assert.deepEqual(age(round(states), 7), Array.from({ length: 12 }, (_, m) => m), `★ and so over a restart, ${states} in turn: the bodies on file have lost that time, the word beside them has it`);
  for (const none of [undefined, null, 7, 'x', [], {}, { connected: 'true', mark: '7.1', atMs: 5 }, { connected: true, mark: 7, atMs: 5 }, { connected: true, mark: '7.1' }, { connected: true, mark: '7.1', atMs: '5' }, { mark: '7.1', atMs: 5 }]) {
    assert.equal(gridWordFromFile(none), undefined, `on file, and none: ${JSON.stringify(none)}`);
  }
  assert.deepEqual([gridWordAfter(undefined, new Map(), true), gridWordAfter({ connected: true, mark: '7.1', atMs: 5 }, new Map(), false)], [undefined, { connected: true, mark: '7.1', atMs: 5 }], 'no body, no word; the one before stays');
  const one = advanceBodies(undefined, `7.${clock(0)}.x`, T).bodies;
  assert.deepEqual([gridWordAfter(undefined, one, null), gridWordAfter({ connected: true, mark: `6.${clock(0)}`, atMs: 5 }, one, false)], [{ connected: null, mark: `7.${clock(0)}`, atMs: T }, { connected: false, mark: `7.${clock(0)}`, atMs: T }], 'the word is the newest message\'s own, and the time of another message is none of its');
});

test('★★ over a restart: a late body is on file with the time of its upload, and what comes after it is judged by that; an entry of before there were marks makes none late', () => {
  const at = (comes: number, sent: number, bodies?: Bodies) => advanceBodies(bodies, upload(sent), T + comes * MIN);
  const restart = (bodies: Bodies): Bodies => bodiesFromFile(JSON.parse(JSON.stringify(bodiesToFile(bodies))));
  let bodies = restart(at(31, 2, at(0, 0).bodies).bodies);
  const again = at(33, 2, bodies);
  assert.deepEqual([again.first, again.isNew, again.older, (T + 33 * MIN - again.sinceMs) / MIN], [false, false, false, 31], 'served again: the newest that is known, and as old as it is');
  assert.deepEqual([at(33, 33, bodies).isNew, at(33, 10, bodies).late, at(33, 1, bodies).older], [true, true, true], 'one of now, one of twenty-three minutes ago, one of before it');
  bodies = restart(at(33, 1, bodies).bodies);
  assert.deepEqual([...bodies.values()].map((b) => b.n), [2, 3, 1], 'an older one that no poll had seen has its place before them');
  for (const key of ['abcdefghijklmnop', 'abcdefghijklmnop.qrstuvwx', '5', '']) {
    const first = at(30, 5, new Map([[key, { sinceMs: T - 1e9, n: 1, at: 0 }]]));
    assert.deepEqual([first.isNew, first.sinceMs], [true, T + 30 * MIN], JSON.stringify(key));
    assert.deepEqual([at(31, 6, first.bodies).isNew, at(50, 6, first.bodies).late], [true, true], 'the next ones are judged by that one');
  }
});

test('★★★ over a restart: when the panel SENT a body is on file beside its arrival, and one served again is as old as that; a time on file that is none is left out', () => {
  const at = (comes: number, sent: number, bodies?: Bodies) => advanceBodies(bodies, upload(sent), T + comes * MIN);
  const came = at(10, 6, at(0, 0).bodies); // the cloud lets go four minutes after the panel's upload: no late one, a reading of now
  assert.deepEqual([came.isNew, came.late, (came.sentMs - T) / MIN, (came.sinceMs - T) / MIN], [true, false, 6, 10], 'control: sent in minute 6, come in minute 10');
  const file = JSON.parse(JSON.stringify(bodiesToFile(came.bodies))) as unknown[][];
  assert.deepEqual(file, [[upload(0), T, 1], [upload(6), T + 10 * MIN, 2, T + 6 * MIN]], 'the arrival and, where it is known, the upload: of a first body it is not');
  const again = (bodies: unknown) => at(11, 6, bodiesFromFile(bodies));
  assert.deepEqual([again(file).first, (again(file).sentMs - T) / MIN, (again(file).sinceMs - T) / MIN], [false, 6, 10], '★★★ served again after the restart: sent when it was, come when it came');
  // A write of minute 8 is not confirmed by it: with the arrival alone it had been "sent in minute 10".
  const with4th = (sent: unknown) => [file[0], [...file[1]!.slice(0, 3), sent]];
  for (const [sent, what] of [[T + 10 * MIN, 'at its arrival'], [T + 5 * MIN, 'five minutes before it']] as const) {
    assert.equal(again(with4th(sent)).sentMs, sent, `a time ${what} is one`);
  }
  for (const [sent, what] of [[T + 10 * MIN + 1, 'after its arrival'], [T + 5 * MIN - 1, 'more than five minutes before it'], [0, 'of 1970'], [-1e300, 'none at all'],
    [String(T + 6 * MIN), 'text'], [null, 'null (a time that was no number)'], [true, 'true'], [{}, 'an object'], [[T + 6 * MIN], 'a list']] as const) {
    const back = again(with4th(sent));
    assert.deepEqual([back.sentMs, back.sinceMs, back.first, back.n], [T + 10 * MIN, T + 10 * MIN, false, 2], `${what}: left out, and the body is as old as its arrival`);
  }
  // The NEXT body after the restart is judged by when that one was sent, as with no restart: by its arrival, one sent in minute 9 and come in
  // minute 13 counted as sent in minute 13, and one that came six minutes late as one of now.
  const next = (comes: number, sent: number, bodies: Bodies) => { const b = at(comes, sent, bodies); return [b.isNew, b.late, Math.round((b.sentMs - T) / MIN)]; };
  for (const [what, bodies] of [['with no restart', came.bodies], ['after the restart', bodiesFromFile(file)]] as const) {
    assert.deepEqual([next(13, 9, bodies), next(17, 11, bodies)], [[true, false, 9], [false, true, 11]], `${what}: four minutes late is sent four minutes ago, six minutes late is late`);
  }
  // A late one has the time of its upload in the place of its arrival, as before, and no second time.
  const late = at(31, 2, at(0, 0).bodies);
  assert.deepEqual([late.late, bodiesToFile(late.bodies).at(-1)], [true, [upload(2), T + 2 * MIN, 2]]);
});

/* ══ THE STORE ═════════════════════════════════════════════════════════════════════════════════════════ */

interface Panel {
  projection: { backupBatPercent: number | null; backupReserveSoc: number | null; gridWatt: number | null; gridConnected: boolean | null };
  shownBodySinceMs?: number; contentStaleSinceMs?: number | null; contentNewAtMs?: number; bodyOlder?: true; olderBodyPct?: number;
  poolRead?: { pct: number; atMs: number }; lastGridReading?: { connected: boolean; atMs: number };
}
function plant(t: TestContext, which: Which, o: RigOptions = {}) {
  const p = plantOf(t, which, { reserve: 10, realGrid: true, pinOnFile: true, ...o });
  const logs: string[] = [];
  const log = (): void => p.r.store.setLogger((m: string) => logs.push(m));
  log();
  return {
    ...p, logs,
    restart: (): void => { p.r.restart(); log(); },
    panel: (): Panel => p.r.device(p.sn) as unknown as Panel,
    poll: (a: PanelAnswer): Promise<void> => p.r.poll(p.step(a, 'offline')),
    isNow: (): boolean => shp2ReadbackFresh(p.r.device(p.sn), Date.now()),
    ago: (ms: number | null | undefined): number | null => (ms == null ? null : Math.round((Date.now() - ms) / MIN)),
    blind: () => p.r.blind(p.sn === p.other || p.key(p.sn) === 'panel' ? undefined : p.sn),
  };
}
const GRID = { gridSta: 1, gridWatt: 900 } as const;

for (const which of PLANTS) {
  for (const [what, left, pool, age] of [
    ['the upload the cloud was left with, which no poll had seen', { pool: 29, ...GRID, reserve: 25, uploadedMinAgo: 19 }, 29, 19],
    ['the last answer of before it once more', { again: 'last' }, 30, 21],
  ] as Array<[string, PanelAnswer, number, number]>) {
    test(`★★★ ${which}: the first answer after an outage is ${what}: shown as it came, and as old as it is; it is no reading of now, ends no alarm and confirms no write; the next one does`, async (t) => {
      const p = plant(t, which);
      for (const x of [{ pool: 32 }, { pool: 31 }, { pool: 30, as: 'last' }]) await p.poll({ ...x, ...GRID, reserve: 25 });
      const { contentNewAtMs } = p.panel();
      for (let i = 0; i < 20; i++) await p.poll('offline');
      assert.ok(p.blind(), 'premise: "Reserve alarm blind" stands');
      for (let m = 0; m <= 2; m++) {
        await p.poll(m === 0 ? left : 'replay');
        const x = p.panel();
        assert.deepEqual([x.projection.backupBatPercent, x.projection.backupReserveSoc, x.bodyOlder, x.olderBodyPct], [pool, 25, true, undefined], 'it is the newest there is, and is shown whole');
        assert.deepEqual([p.ago(x.shownBodySinceMs), p.ago(x.poolRead?.atMs), p.ago(x.lastGridReading?.atMs)], [age + m, age + m, age + m], `${m} minutes: its pool and its grid word were read when it was sent`);
        assert.deepEqual([p.isNow(), p.r.verdict(p.sn).backstopping, x.contentNewAtMs === contentNewAtMs, p.r.store.settingsReadAtMs(p.sn), p.r.store.getSettingsRaw(p.sn)], [false, false, true, null, undefined], '★ an import of 900 W was on the grid for four minutes more, and the reserve of then the one that is set');
        assert.ok(p.blind(), `${m} minutes: ★ the pool has not been read since`);
        assert.equal(x.contentStaleSinceMs, null);
      }
      const said = p.logs.filter((l) => /the panel sent this body \d+ min ago/.test(l));
      assert.equal(said.length, 1, 'once, and not at each answer that is it again');
      assert.match(said[0]!, new RegExp(`the panel sent this body ${age} min ago \\(its pool: ${pool}%\\) — it is shown, and is no reading of now`));
      await p.poll({ pool: 26, ...GRID });
      const x = p.panel();
      assert.deepEqual([x.projection.backupBatPercent, x.shownBodySinceMs, x.bodyOlder, p.ago(x.poolRead?.atMs), p.isNow(), p.ago(p.r.store.settingsReadAtMs(p.sn)), p.blind()], [26, undefined, undefined, 0, true, 0, undefined]);
    });
  }

  test(`★★ ${which}: the cloud stays with it for ten minutes: a replay from the fifth answer on; it ends with the second new one`, async (t) => {
    // The fifth of the very answer: one of them was before the outage, where it is the last one.
    for (const [left, isReplay, since] of [[{ pool: 29, ...GRID, uploadedMinAgo: 19 }, 4, 0], [{ again: 'last' }, 3, 21]] as Array<[PanelAnswer, number, number]>) {
      const p = plant(t, which);
      for (const x of [{ pool: 32 }, { pool: 31 }, { pool: 30, as: 'last' }]) await p.poll({ ...x, ...GRID });
      for (let i = 0; i < 20; i++) await p.poll('offline');
      const shown: Array<[number | null, boolean, boolean, boolean]> = [];
      for (let m = 0; m <= 12; m++) {
        await p.poll(m === 0 ? left : m < 11 ? 'replay' : { pool: 26, ...GRID });
        shown.push([p.ago(p.panel().contentStaleSinceMs), p.isNow(), p.blind() != null, p.r.store.getSettingsRaw(p.sn) != null]);
      }
      assert.deepEqual(shown, Array.from({ length: 13 }, (_, m) => (m === 12 ? [null, true, false, true] : [m < isReplay ? null : since + m, false, true, m === 11])), `${JSON.stringify(left)}: ★ and it stays an old one when the latch sets`);
    }
  });

  test(`★★ ${which}: the cloud answers with one body for a while, with no outage before: a reading of now for four minutes, as ever, then a replay; nothing more is said of it, and the next two end it`, async (t) => {
    const p = plant(t, which);
    for (const x of [{ pool: 32 }, { pool: 31 }, { pool: 30, as: 'last' }]) await p.poll({ ...x, ...GRID });
    const shown: Array<[number | null, boolean, boolean]> = [];
    for (let m = 1; m <= 12; m++) {
      await p.poll(m < 11 ? 'replay' : { pool: 30, ...GRID });
      shown.push([p.ago(p.panel().contentStaleSinceMs), p.isNow(), p.r.store.getSettingsRaw(p.sn) != null]);
    }
    assert.deepEqual(shown, Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (m < 4 ? [null, true, true] : m < 12 ? [m, false, true] : [null, true, true])), '★ it is the replay latch\'s from the fifth answer on, and no late one from the sixth minute');
    assert.deepEqual(p.logs.filter((l) => /the panel sent this body/.test(l)), [], 'the log has said that the payload does not move');
  });

  test(`★★ ${which}: a replay with no break, then an outage, and an upload that no poll had seen of eight minutes ago: the latch still stands, and it is as old as it is`, async (t) => {
    const p = plant(t, which);
    for (const x of [{ pool: 32 }, { pool: 31 }, { pool: 30 }]) await p.poll({ ...x, ...GRID });
    for (let i = 0; i < 8; i++) await p.poll('replay');
    for (let i = 0; i < 20; i++) await p.poll('offline');
    await p.poll({ pool: 29, ...GRID, uploadedMinAgo: 8 });
    const x = p.panel();
    assert.deepEqual([x.projection.backupBatPercent, x.bodyOlder, p.ago(x.shownBodySinceMs), p.ago(x.lastGridReading?.atMs), p.isNow(), x.contentStaleSinceMs != null], [29, true, 8, 8, false, true]);
  });

  test(`★★★ ${which}: an upload that no poll had seen, of BEFORE the last one polled: nothing of it is shown, and it says nothing`, async (t) => {
    const p = plant(t, which);
    for (const pool of [32, 31, 30]) await p.poll({ pool, ...GRID });
    const { projection } = p.panel();
    await p.poll({ pool: 60, gridSta: 0, gridWatt: 0, reserve: 50, uploadedMinAgo: 40 });
    const x = p.panel();
    assert.deepEqual([x.projection, x.olderBodyPct, x.bodyOlder, p.ago(x.shownBodySinceMs), p.isNow()], [projection, 60, undefined, 1, true]);
    assert.equal(p.logs.filter((l) => /the cloud serves an older body of this panel \(its pool: 60%\) — none of it is shown/.test(l)).length, 1);
    p.restart();
    await p.poll({ pool: 60, gridSta: 0, gridWatt: 0, reserve: 50, uploadedMinAgo: 40 });
    assert.deepEqual([p.panel().projection.backupBatPercent, p.panel().bodyOlder, p.panel().poolRead], [null, true, undefined], 'as the first after a restart it is all there is to show: as an old one, but for its pool, and no reading');
  });

  test(`★★★ ${which}: an old answer in an outage does not start the fifteen minutes of "Reserve alarm blind" anew, whether the cloud had served it before or no poll had seen it`, async (t) => {
    for (const [what, at, answer] of [
      ['nothing', 0, 'offline'], ['its last body once more', 9, { again: 'last' }], ['an older one', 9, { again: 'old' }], ['a late one', 9, { pool: 29, ...GRID, uploadedMinAgo: 8 }],
    ] as Array<[string, number, PanelAnswer]>) {
      const p = plant(t, which);
      for (const [i, as] of ['old', 'older', 'last'].entries()) await p.poll({ pool: 32 - i, ...GRID, as });
      let first = 0;
      for (let m = 1; m <= 25 && first === 0; m++) {
        await p.poll(m === at ? answer : 'offline');
        if (p.blind()) first = m;
      }
      assert.equal(first, 15, `${what}: at minute 24 before`);
    }
  });
}

test('★★★ the add-on starts in an outage, and the first answer is an upload of before the start: it is shown, and its pool is not read in this process', async (t) => {
  const p = plant(t, 'one panel');
  for (const pool of [32, 31, 30]) await p.poll({ pool, ...GRID });
  for (let i = 0; i < 20; i++) await p.poll('offline');
  p.restart();
  for (let i = 0; i < 3; i++) await p.poll('offline');
  await p.poll({ pool: 29, ...GRID, uploadedMinAgo: 22 });
  assert.deepEqual([p.panel().projection.backupBatPercent, p.panel().poolRead, poolReadAtMs(p.r.device(p.sn)), p.panel().contentNewAtMs], [29, undefined, 0, undefined]);
  await p.poll({ pool: 26, ...GRID });
  assert.deepEqual([p.panel().poolRead?.pct, p.isNow()], [26, true]);
});

test('★★★ the clocks of the host and of the panel disagree by three hours, either way: an ordinary hour, an old body, an outage and its late upload are what they are', async (t) => {
  for (const hours of [3, -3]) {
    const p = plant(t, 'one panel', { panelClock: () => hours * 3600 });
    for (let m = 0; m < 60; m++) {
      await p.poll({ pool: 40, ...GRID, as: `m${m}` });
      assert.deepEqual([p.isNow(), p.panel().shownBodySinceMs], [true, undefined], `${hours} h, minute ${m}`);
    }
    await p.poll({ again: 'm30' });
    assert.deepEqual([p.panel().olderBodyPct, p.ago(p.panel().shownBodySinceMs)], [40, 1]);
    for (let i = 0; i < 20; i++) await p.poll('offline');
    await p.poll({ pool: 38, ...GRID, uploadedMinAgo: 18 });
    assert.deepEqual([p.isNow(), p.ago(p.panel().shownBodySinceMs)], [false, 18]);
    await p.poll({ pool: 37, ...GRID });
    assert.deepEqual([p.isNow(), p.panel().shownBodySinceMs], [true, undefined]);
  }
});

test('★★★ the host clock jumps by an hour, forward or back: where it agrees with the panel\'s then, not one answer is taken for an old one; where it does not, four are, and no more', async (t) => {
  for (const [what, jumpMin, panelAheadS, late] of [['put right, forward', 60, 0, 0], ['put right, back', -60, 0, 0], ['an hour ahead of the panel\'s from then on', 60, -3600, 4], ['an hour behind it', -60, 3600, 0]] as const) {
    let ahead = what.startsWith('put right') ? jumpMin * 60 : 0; // the panel's clock was right all along
    const p = plant(t, 'one panel', { panelClock: () => ahead });
    for (let i = 0; i < 10; i++) await p.poll({ pool: 40, ...GRID });
    p.r.advance(jumpMin * MIN);
    ahead = panelAheadS;
    const now: boolean[] = [];
    for (let m = 0; m < 20; m++) {
      await p.poll({ pool: 40, ...GRID });
      now.push(p.isNow());
      assert.equal(p.panel().contentStaleSinceMs, null, `${what}: never a replay`);
    }
    assert.deepEqual(now, Array.from({ length: 20 }, (_, m) => m >= late), what);
  }
});

test('★★★ the host clock is set forward by five minutes, the pool at its reserve and the grid there: the alerts change for five minutes at most, and then they are what they were', async (t) => {
  let slow = 0, step = 0;
  const p = plant(t, 'one panel', { panelClock: () => -slow - step });
  const minute = async (i: number): Promise<string> => {
    slow = SLOW[i % SLOW.length]!;
    await p.poll({ pool: 10, ...GRID });
    return p.r.alerts().map((a) => `${a.id} ${a.severity}`).sort().join(', ');
  };
  let before = '';
  for (let i = 0; i < 12; i++) before = await minute(i);
  p.r.advance(5 * MIN);
  step = 300;
  const other: number[] = [];
  for (let i = 12; i < 72; i++) if (await minute(i) !== before) other.push(i - 11);
  assert.ok(other.length > 0 && other.every((m) => m <= 5), `another list in the minutes ${other}`);
});

test('★★ the panel\'s clock is an hour behind in ONE answer, and three false ones follow: its pool was read a minute ago and not an hour, and they bear out no fall', async (t) => {
  let panelClock = 0;
  const p = plant(t, 'one panel', { panelClock: () => panelClock });
  const shown = async (pool: number): Promise<number | null> => { await p.poll({ pool, ...GRID }); return p.panel().projection.backupBatPercent; };
  for (let i = 0; i < 70; i++) await shown(80);
  panelClock = -3600;
  assert.equal(await shown(80), 80);
  assert.equal(p.ago(p.panel().poolRead?.atMs), 60, 'premise: by its own clock it is an hour old');
  panelClock = 0;
  assert.deepEqual([await shown(0), await shown(0), await shown(0), await shown(80)], [80, 80, 80, 80]);
});

test('★★★ a panel whose answers carry NO upload mark: every one is taken as it comes, an old one as well, as before there was a memory of them; the log says so once in a process', async (t) => {
  const p = plant(t, 'one panel', { unmarked: true });
  for (let i = 0; i < 4; i++) await p.poll({ pool: 40, gridSta: 1, gridWatt: i * 100, as: `r${i}` });
  const said = () => p.logs.filter((l) => /this panel's answers carry no upload mark \(pd303_mc\.uploadMark\) — an older one that the cloud serves again cannot be told from a new one, and is taken as it comes/.test(l)).length;
  for (let m = 1; m <= 90; m++) {
    if (m === 45) p.restart();
    await p.poll(m % 2 ? { again: `r${m % 4}` } : { pool: 40, gridSta: 1, gridWatt: 1000 + m });
    const x = p.panel();
    assert.deepEqual([x.projection.gridWatt, x.shownBodySinceMs, x.bodyOlder, x.contentStaleSinceMs, p.isNow(), p.ago(x.contentNewAtMs), p.ago(x.poolRead?.atMs), p.ago(p.r.store.settingsReadAtMs(p.sn))], [m % 2 ? (m % 4) * 100 : 1000 + m, undefined, undefined, null, true, 0, 0, 0], `minute ${m}`);
    assert.equal(said(), m < 45 ? 1 : 2);
  }
  for (let m = 1; m <= 5; m++) await p.poll('replay');
  assert.equal(p.ago(p.panel().contentStaleSinceMs), 5, 'the replay latch goes by the figures, and sets');
});

test('★★ a panel whose upload clock stands still: the log says so once in a process, and never of one that goes on, also where the cloud serves an answer again', async (t) => {
  for (const stands of [false, true]) {
    let m = 0;
    const p = plant(t, 'one panel', { panelClock: () => (stands ? -60 * m : 0) });
    const said = () => p.logs.filter((l) => /two different answers of this panel carry the same upload time \(pd303_mc\.uploadMark\) — while it stands still, an older one that the cloud serves again is not always told from a new one/.test(l)).length;
    for (const a of [{ pool: 40, ...GRID, as: 'a' }, 'replay', { pool: 39, ...GRID }, { again: 'a' }, { pool: 38, ...GRID }, { pool: 37, ...GRID }] as PanelAnswer[]) { await p.poll(a); m++; }
    assert.equal(said(), stands ? 1 : 0);
    p.restart();
    for (const pool of [36, 35, 34]) { await p.poll({ pool, ...GRID }); m++; }
    assert.equal(said(), stands ? 2 : 0);
  }
});

test('★★★ v1.226.0: the grid word has an age of its own. It is in the message with the upload mark, and where that one stands still while the pool goes on falling, Grid OK is a word of then and undisputed no more', async (t) => {
  const p = plant(t, 'one panel', { reserve: 50 });
  const word = () => { const d = p.r.device(p.sn) as { gridWordAtMs?: number }; return [p.ago(d.gridWordAtMs), p.isNow(), p.r.verdict(p.sn).shp2GridConnected, p.r.verdict(p.sn).okUndisputed]; };
  const FLAT = { gridSta: 1, gridWatt: 0 } as const; // Grid OK and no import: the reading in which the word is all there is
  for (const pool of [48, 47, 46]) {
    await p.poll({ pool, ...FLAT, as: 'a' });
    assert.deepEqual(word(), [0, true, true, true], `pool ${pool}: a new mark with each answer`);
  }
  const mark = { 'pd303_mc.uploadMark.index': 7_000_000, 'pd303_mc.uploadMark.time': Math.floor(Date.now() / 1000) + 60 };
  const underIt = (m: number): PanelAnswer => ({ same: 'a', with: { ...mark, 'backupIncreInfo.backupBatPer': 45 - m, 'backupIncreInfo.backupDischargeRmainBatCap': ((45 - m) / 100) * 3 * CORE_WH, 'loadInfo.hall1Watt': [900 + m, 6, 5, 4, 3, 2, 1, 0, 1, 2, 3, 4] } });
  for (const [m, age] of [0, 1, 2, 3, 4, 5, 6, 6, 7, 8].entries()) {
    if (m === 7) p.restart(); // a process's first poll comes a second after its start
    await p.poll(m === 4 ? 'fails' : underIt(m));
    assert.equal(p.panel().projection.backupBatPercent, m === 4 ? 42 : 45 - m, 'premise: the pool moves, so the answer is a new one');
    assert.deepEqual(word(), [age, true, true, age <= 5], `answer ${m}, ${age} minutes under one mark${m === 4 ? ', the quota refused: the device list alone does not drop the clock' : ''}`);
  }
  await p.poll({ pool: 35, ...FLAT });
  assert.deepEqual(word(), [0, true, true, true], 'the message comes again');
  // The polls fail, and the next answer is one that the panel sent four minutes ago: a reading of now, with a word of then.
  for (let i = 0; i < 5; i++) await p.poll('fails');
  for (const [says, age] of [[{ pool: 34, ...FLAT, uploadedMinAgo: 4 }, 4], ['replay', 5], ['replay', 6]] as Array<[PanelAnswer, number]>) {
    await p.poll(says);
    assert.deepEqual(word(), [age, true, true, age <= 5], `★ ${age} minutes after its upload, whenever it came`);
  }
  const u = plant(t, 'one panel', { reserve: 50, unmarked: true });
  for (const pool of [48, 47]) await u.poll({ pool, ...FLAT });
  assert.deepEqual([(u.r.device(u.sn) as { gridWordAtMs?: number }).gridWordAtMs, u.isNow(), u.r.verdict(u.sn).shp2GridConnected, u.r.verdict(u.sn).okUndisputed], [undefined, true, true, false], '★ without a mark nothing tells how old the word is');
});

const NO_MARK = { 'pd303_mc.uploadMark.index': null, 'pd303_mc.uploadMark.time': null };
/** The house panel over a raised reserve with no import, and what the store says of its word: how old it is (minutes; undefined: not known), and whether it is undisputed. */
function wordOf(t: TestContext) {
  const p = plant(t, 'one panel', { reserve: 50 });
  const read = (): Array<number | boolean | null | undefined> => { const at = (p.r.device(p.sn) as { gridWordAtMs?: number }).gridWordAtMs; return [at == null ? undefined : p.ago(at), p.r.verdict(p.sn).okUndisputed]; };
  return { p, read, says: async (a: PanelAnswer) => { await p.poll(a); return read(); } };
}

test('★★★ v1.226.0: the message with the grid word stands still and the figures come round, two answers in turn or five: the word goes on ageing, for as long as that lasts', async (t) => {
  for (const states of [2, 3, 5]) {
    const { p, says } = wordOf(t);
    await p.poll({ pool: 48, gridSta: 1, gridWatt: 0, as: 'a' });
    const mark = { 'pd303_mc.uploadMark.index': 7_000_000, 'pd303_mc.uploadMark.time': Math.floor(Date.now() / 1000) + 60 };
    for (let m = 0; m < 20; m++) {
      if (m === 12) p.restart(); // a process's first poll comes a second after its start
      const age = m < 12 ? m : m - 1;
      assert.deepEqual(await says({ same: 'a', with: { ...mark, 'loadInfo.hall1Watt': [900 + (m % states), 6, 5, 4, 3, 2, 1, 0, 1, 2, 3, 4] } }), [age, age <= 5], `★ ${states} in turn, answer ${m}${m < 12 ? '' : ', the add-on started anew'}`);
      assert.equal(p.isNow(), true, 'premise: each of them is a fresh answer');
    }
  }
});

test('★★★ v1.226.0: an answer without an upload mark has the time of the newest marked one that says the SAME of the grid, and none where that one says another thing', async (t) => {
  const OK = { gridSta: 1, gridWatt: 0 } as const, NONE = { gridSta: 0, gridWatt: 0 } as const;
  const { p, says } = wordOf(t);
  assert.deepEqual(await says({ pool: 48, ...OK, as: 'ok' }), [0, true]);
  // One answer in a while comes without its mark, or without the circuits: the panel said the same a minute ago.
  assert.deepEqual(await says({ same: 'ok', with: NO_MARK }), [1, true], '★ it does not come and go with the mark');
  assert.deepEqual(await says({ same: 'ok', with: { 'loadInfo.hall1Watt': null } }), [2, true]);
  assert.deepEqual(await says({ pool: 47, ...OK }), [0, true]);
  for (const m of [1, 2, 3, 4, 5, 6]) assert.deepEqual(await says({ same: 'ok', with: { ...NO_MARK, 'loadInfo.hall1Watt': [900 + m, 6, 5, 4, 3, 2, 1, 0, 1, 2, 3, 4] } }), [m, m <= 5], `★ and for no longer than five minutes: minute ${m}`);
  // The panel reports the grid gone, and then the cloud hands out an old answer without a mark, and one of before that with its own.
  assert.deepEqual(await says({ pool: 46, ...NONE, as: 'gone' }), [0, false]);
  assert.deepEqual(await says({ same: 'ok', with: NO_MARK }), [undefined, false], '★ an old Grid OK: the newest dated word is another');
  assert.equal(p.r.verdict(p.sn).shp2GridConnected, true, 'premise: Grid OK is on show');
  for (let m = 0; m < 3; m++) assert.deepEqual(await says({ again: 'ok' }), [undefined, false], '★ an older one with a mark: Grid OK stays on show, and has the time of no other word');
  assert.deepEqual(await says({ pool: 45, ...OK }), [0, true], 'the panel itself says so again');
});

test('★★★ v1.228.0: an answer that leaves the grid word out leaves the last one standing, as old as it is: a "no grid" of 26 minutes is not one of now because the answers go on', async (t) => {
  const { p, says } = wordOf(t);
  const goneNow = (): boolean => p.r.verdict(p.sn).goneNow;
  const LEFT_OUT = { 'pd303_mc.masterIncreInfo.gridSta': null };
  assert.deepEqual([await says({ pool: 48, gridSta: 0, gridWatt: 0, as: 'gone' }), goneNow()], [[0, false], true]);
  for (let m = 1; m <= 30; m++) {
    const read = await says({ same: 'gone', with: { ...LEFT_OUT, 'loadInfo.hall1Watt': [900 + m, 6, 5, 4, 3, 2, 1, 0, 1, 2, 3, 4] } });
    assert.equal((p.panel().projection as { gridConnected?: boolean | null }).gridConnected ?? null, null, 'premise: the answer on show has no word');
    assert.equal(p.isNow(), true, 'premise: it is a new one');
    assert.deepEqual([read, goneNow()], [[m, false], m <= 25], `★ minute ${m}`);
  }
  assert.deepEqual([await says({ pool: 47, gridSta: 1, gridWatt: 0 }), goneNow()], [[0, true], false], 'the panel says it again: the word and its age are of now');
});

test('★★★ v1.228.0: and over a restart: "no grid" and the time it was sent are both on file, also where the answers had left the word out by then', async (t) => {
  for (const without of [{ 'pd303_mc.masterIncreInfo.gridSta': null }, { 'pd303_mc.masterIncreInfo.gridSta': null, ...NO_MARK }]) {
    const { p, says } = wordOf(t);
    const goneNow = (): boolean => p.r.verdict(p.sn).goneNow;
    const leftOut = (m: number): PanelAnswer => ({ same: 'gone', with: { ...without, 'loadInfo.hall1Watt': [900 + m, 6, 5, 4, 3, 2, 1, 0, 1, 2, 3, 4] } });
    assert.deepEqual([await says({ pool: 48, gridSta: 0, gridWatt: 0, as: 'gone' }), goneNow()], [[0, false], true]);
    for (let m = 1; m <= 3; m++) await says(leftOut(m));
    p.restart(); // the first poll after a start comes a second after it
    for (let m = 3; m <= 30; m++) assert.deepEqual([await says(leftOut(m + 1)), goneNow()], [[m, false], m < 25], `★ minute ${m}, and that second`);
    assert.deepEqual([await says({ pool: 47, gridSta: 1, gridWatt: 0 }), goneNow()], [[0, true], false]);
    // A word that is none any more: Grid OK, left out, and a restart. Nothing says "no grid", and nothing is given a time for it.
    for (let m = 1; m <= 3; m++) await says(leftOut(m + 40));
    p.restart();
    await says(leftOut(50));
    assert.equal(goneNow(), false);
    // Said again and again for half an hour, and left out from the restart on. The message is missing: as old as the last one. It comes without its word:
    // that one is the newest now, and "no grid" is as old as the outage.
    const missing = 'pd303_mc.uploadMark.index' in without;
    for (let m = 0; m < 30; m++) await says({ pool: 46, gridSta: 0, gridWatt: 0, as: 'gone' });
    p.restart();
    for (let m = 0; m <= 26; m++) assert.deepEqual([await says(leftOut(m + 60)), goneNow()], [[missing ? m : m + 29, false], missing && m < 25], `★ minute ${m} after the last message`);
    // "No grid" without a mark, after a Grid OK that had one, and a restart: it is as old as it is on file, and has nothing of the Grid OK's.
    await says({ pool: 45, gridSta: 1, gridWatt: 0 });
    for (let m = 0; m < 3; m++) await says(leftOut(m + 90));
    await says({ same: 'gone', with: { ...NO_MARK, 'loadInfo.hall1Watt': [990, 6, 5, 4, 3, 2, 1, 0, 1, 2, 3, 4] } });
    p.restart();
    for (let m = 0; m < 3; m++) assert.deepEqual([await says(leftOut(m + 95)), goneNow()], [[m, false], true], 'a word has its own time or none');
  }
});

test('★★★ v1.228.0: a new message comes without the grid word, and the word under the same mark minutes later: it is as old as the message, whatever moves beside it', async (t) => {
  for (const states of [1, 2, 3]) {
    const { p, says } = wordOf(t);
    await p.poll({ pool: 48, gridSta: 1, gridWatt: 0, as: 'a' });
    const mark = { 'pd303_mc.uploadMark.index': 7_000_000, 'pd303_mc.uploadMark.time': Math.floor(Date.now() / 1000) + 60 };
    const under = (n: number, word: object = {}): PanelAnswer => ({ same: 'a', with: { ...mark, ...word, 'loadInfo.hall1Watt': [900 + n, 6, 5, 4, 3, 2, 1, 0, 1, 2, 3, 4] } });
    for (let m = 0; m < 8; m++) await says(under(m % states, { 'pd303_mc.masterIncreInfo.gridSta': null }));
    assert.deepEqual(await says(under(50)), [8, false], `★ ${states} in turn: Grid OK, in a message of eight minutes ago`);
  }
});

test('★★★ v1.226.0: after a restart an older answer is on show: its Grid OK has the time of the newest answer on file where that one said the same, and none where it said "not detected"', async (t) => {
  for (const newest of [1, 0] as const) {
    const { p, says } = wordOf(t);
    await p.poll({ pool: 48, gridSta: 1, gridWatt: 0, as: 'older' });
    await p.poll({ pool: 47, gridSta: newest, gridWatt: 0, as: 'newest' });
    p.restart(); // the first poll after a start comes a second after it
    assert.deepEqual(await says({ again: 'older' }), newest === 1 ? [0, true] : [undefined, false], `the newest said ${newest}`);
    assert.equal(p.r.verdict(p.sn).shp2GridConnected, true, 'premise: Grid OK is on show');
    assert.deepEqual(await says({ again: 'newest' }), newest === 1 ? [1, true] : [1, false], 'the newest served again: as old as it is');
  }
});
