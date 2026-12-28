/**
 * v1.225.0 — the TABLES of oldBodyScenes.test.ts, and how a scene of them is played: true bodies of a panel, false ones and old ones, in the orders
 * a cloud that loses the panel can serve them in. oldBodyRestarts.test.ts plays them again with a restart of the add-on in between.
 *
 * On the real store and ladder (ladderOutageRig.ts), off the grid, one poll a minute; no Core reports: nothing but the panel says how
 * the pool stands. Minute 0 is the first poll of `then`. `shows`: the percent on the screen at each change of it. `says`: each announcement
 * with its priority and the rung it names. Serials are made up.
 */
import type { TestContext } from 'node:test';
import { rig, core, PANEL } from './ladderOutageRig.js';
import type { PanelAnswer } from './ladderOutageRig.js';

const { SHP2_BODIES_KEPT } = await import('../../src/shp2Shadow.js');

export const times = <T,>(n: number, x: T): T[] => Array.from({ length: n }, () => x);
export const each = <T,>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));
export const as = (pool: number, name: string): PanelAnswer => ({ pool, as: name });
export const again = (name: string): PanelAnswer => ({ again: name });
/** That body but for these keys. */
const but = (name: string, keys: Record<string, unknown>): PanelAnswer => ({ again: name, with: keys });
export const DARK: PanelAnswer = 'offline';
/** The upload the cloud was left with, which no poll has seen: sent so many minutes before it comes. */
export const late = (pool: number, uploadedMinAgo: number): PanelAnswer => ({ pool, uploadedMinAgo });
/** Its pool figures are missing. */
export const NONE: PanelAnswer = { pool: null };

/** The add-on restarts, and is up again for the next poll. */
export const RESTART = 'restart' as const;
export type Step = PanelAnswer | typeof RESTART;
export interface Scene { what: string; before: PanelAnswer[]; then: Step[]; shows: string; says: string }

/** One scene from its first poll to its last; with `restartBefore`, the add-on restarts before that answer of `then` as well. `pcts`: the percent on
 *  the screen at each of its minutes. `said`: each announcement with its minute. */
export async function play(t: TestContext, s: Scene, restartBefore = -1): Promise<{ shows: string; says: string; pcts: Array<number | null>; said: Array<{ min: number; words: string }> }> {
  const r = rig(t, { pinOnFile: true, grid: () => ({ backstopping: false }) });
  const poll = (panel: PanelAnswer) => r.poll({ panel, cores: core('offline') });
  const restart = (): void => { r.advance(59_000); r.restart(); }; // a process's first poll lands a second after its start
  for (const a of s.before) await poll(a);
  const from = r.announced.length;
  const zero = r.minute() + 1;
  const pcts: Array<number | null> = [];
  for (const a of s.then) {
    if (a === RESTART || pcts.length === restartBefore) restart();
    if (a === RESTART) continue;
    await poll(a);
    pcts.push((r.device(PANEL) as { projection?: { backupBatPercent?: number | null } } | undefined)?.projection?.backupBatPercent ?? null);
  }
  const said = r.announced.slice(from).map((a) => ({ min: a.atMin - zero, words: `${a.priority} ${/ at (\d+) percent/.exec(a.message)?.[1] ?? a.message}` }));
  return {
    pcts, said,
    shows: pcts.flatMap((pct, i) => (i === 0 || pct !== pcts[i - 1] ? [`${i}:${pct ?? '-'}`] : [])).join(' '),
    says: said.map((x) => `${x.min} ${x.words}`).join(', '),
  };
}

/** 79 % twice over, 80 % after it, and an hour dark: the 79 % body named 'old' is not the panel's last. */
const olderKnown: PanelAnswer[] = [...times(5, 79), as(79, 'old'), ...times(4, 80)];
/** The same at the bottom of the pool. */
const olderLow: PanelAnswer[] = [...times(3, 14), as(13, 'old'), ...times(4, 12), ...times(20, DARK)];
/** 80 % to the end, the last body named, and an hour dark. */
export const lastKnown: PanelAnswer[] = [...times(6, 80), as(80, 'last'), ...times(60, DARK)];

export const FALSE_LOW: Scene[] = [
  { what: 'an hour dark; back with an OLDER copy, one false zero, then the panel itself: the copy keeps the ten-minute guard on',
    before: [...olderKnown, ...times(60, DARK)], then: [again('old'), 0, ...times(14, 80)], shows: '0:80', says: '' },
  { what: 'the same with a false 9 %',
    before: [...olderKnown, ...times(60, DARK)], then: [again('old'), 9, ...times(14, 80)], shows: '0:80', says: '' },
  { what: 'no outage: the panel answers, the cloud serves an old body for twelve minutes, then one false zero',
    before: olderKnown, then: [...times(12, again('old')), 0, ...times(14, 80)], shows: '0:80', says: '' },
  { what: 'the copy is of the panel\'s LAST body',
    before: lastKnown, then: [again('last'), 0, ...times(14, 80)], shows: '0:80', says: '' },
  { what: 'three false bodies on their way DOWN, four points apart: they agree each with the one before, and on nothing',
    before: lastKnown, then: ['replay', 18, 14, 10, ...times(14, 80)], shows: '0:80', says: '' },
  { what: 'five on their way up',
    before: lastKnown, then: ['replay', 0, 4, 8, 13, 18, ...times(12, 80)], shows: '0:80', says: '' },
  { what: 'a Core that drops out and in at every body for a quarter of an hour: the pool is read all the time, and three false bodies bear out no fall',
    before: [...times(6, 80), ...each(14, (i): PanelAnswer => (i % 2 ? 80 : { pool: 80, poolWh: 61_440 }))], then: [17, 16, 15, ...times(13, 80)], shows: '0:80', says: '' },
  { what: 'a panel with few loads, the same four sets of figures in turn for an hour: each answer is a reading of the pool, and three false bodies bear out no fall',
    before: [...each(4, (i) => as(80, `loads ${i}`)), ...each(60, (i): PanelAnswer => ({ same: `loads ${i % 4}` }))], then: [17, 16, 15, ...times(13, 80)], shows: '0:80', says: '' },
  { what: 'five minutes of bodies without the pool\'s figures, one copy of an hour ago, three false bodies: the pool was read six minutes before them, and is unknown until its next true one',
    before: [as(82, 'old'), ...times(25, 81), ...times(25, 80), ...times(5, NONE)], then: [again('old'), 17, 16, 15, ...times(13, 80)], shows: '0:- 4:80', says: '' },
  { what: 'the pool is charged from 8 to 30 %, and the cloud serves the 8 % body for half an hour',
    before: [...times(3, 9), as(8, 'low'), ...each(44, (i) => Math.round(8 + (i + 1) / 2)), 30, 30], then: [...times(30, again('low')), 33, 33, 33], shows: '0:30 30:33', says: '' },
  { what: 'three true bodies bear out 78 %, and a false zero comes behind them: it is none of theirs',
    before: lastKnown, then: [78, 78, 78, 0, ...times(14, 78)], shows: '0:78', says: '' },
  { what: 'one false 9 %, and the same body twice more with another reserve in it: one body, not three',
    before: lastKnown, then: ['replay', as(9, 'false'), but('false', { backupReserveSoc: 20 }), but('false', { backupReserveSoc: 21 }), ...times(14, 80)], shows: '0:80', says: '' },
  { what: 'a true fall to 45 %, borne out, then 9 % in a body without circuits, which cannot be told from an old one: the three before it do not bear it out',
    before: lastKnown, then: ['replay', as(9, 'false'), 45, 45, 45, but('false', { 'loadInfo.hall1Watt': null }), ...times(14, 45)], shows: '0:80 4:45', says: '4 low 50' },
  { what: 'the same fall, four minutes without the pool\'s figures, and the false 9 % served again: the 45 is no longer shown, and still the newer of the two',
    before: lastKnown, then: ['replay', as(9, 'false'), 45, 45, 45, ...times(4, NONE), again('false'), 'flag'], shows: '0:80 4:45 8:-', says: '4 low 50' },
  { what: 'six copies of before, one body without the pool\'s figures, one false zero: a copy has just said the same as the figures held, and they stay',
    before: olderKnown, then: [...times(6, again('old')), NONE, 0, ...times(14, 80)], shows: '0:80', says: '' },
  { what: 'one false 17 % over a pool at 44, twelve minutes of an old body, and one false zero: the first refusal does not let the second one in',
    before: [...times(5, 45), as(44, 'old'), 44, 44, 44], then: [17, ...times(12, again('old')), 0, ...times(14, 44)], shows: '0:44', says: '' },
  { what: 'a false 9 %, twelve minutes of an old body, and a false 8: said twice, and as false as the first time, a minute after the panel\'s own 80',
    before: olderKnown, then: [9, ...times(12, again('old')), 8, ...times(14, 80)], shows: '0:80', says: '' },
  { what: 'the same with nine minutes in between: the panel\'s own 80 is eleven minutes old by then, and the 9 was false when it first came',
    before: olderKnown, then: [9, ...times(9, again('old')), 8, ...times(14, 80)], shows: '0:80', says: '' },
  { what: 'an hour dark; an old copy, a false 17 %, twelve minutes of the copy, a false zero: not the same again',
    before: [...olderKnown, ...times(60, DARK)], then: [again('old'), 17, ...times(12, again('old')), 0, ...times(14, 80)], shows: '0:80', says: '' },
];

export const UNKNOWN: Scene[] = [
  { what: 'the pool at 9 %, five minutes of its own bodies without the figures, then the 30 % body of the evening for twenty: unknown until the next one of its own, not 30',
    before: [as(30, 'old'), 27, 24, 21, 18, 15, 12, 9], then: [...times(5, NONE), ...times(20, again('old')), 8, 7], shows: '0:9 3:- 25:8 26:7', says: '25 critical 8' },
  { what: 'the same where the ones without the figures are old as well',
    before: [as(30, 'old'), { pool: null, as: 'bare' }, 27, 24, 21, 18, 15, 12, 9], then: [...times(5, again('bare')), ...times(20, again('old')), 8, 7], shows: '0:9 3:- 25:8 26:7', says: '25 critical 8' },
  { what: 'and the panel\'s newest body itself, served again after them, has its figures shown again, and they stay over the next old one',
    before: [as(30, 'old'), { pool: null, as: 'bare' }, 27, 24, 21, 18, 15, 12, as(9, 'last')], then: [...times(5, again('bare')), again('old'), again('last'), again('old')], shows: '0:9 3:- 6:9', says: '' },
  { what: 'an hour dark, one body of its own without the figures, then three uploads of before that one, which no poll had seen, each later than the last: they say what the pool was, not what it is',
    before: [...times(5, 80), ...times(60, DARK)], then: [NONE, late(12, 30), late(12, 28), late(11, 26), ...times(3, NONE), 8, 8, 8], shows: '0:- 7:8', says: '9 critical 8' },
  { what: 'but where its own newest bodies are those without the figures, the one before them is an old one, too',
    before: [as(30, 'old'), 27, 24, 21, 18, 15, 12, as(9, 'last')], then: [...times(5, NONE), again('old'), again('last'), again('last'), 9], shows: '0:9 3:- 8:9', says: '' },
];

export const FALSE_HIGH: Scene[] = [
  { what: 'low and dark; an older copy, one false 58 %, then the panel\'s own 10 %, once, and the cloud repeats it: shown and said with it',
    before: olderLow, then: [again('old'), 58, 10, ...times(24, 'replay' as const)], shows: '0:12 2:10', says: '2 critical 10' },
  { what: 'two false high ones, then the panel itself',
    before: olderLow, then: [again('old'), 58, 57, 10, ...times(8, 9), ...times(8, 8), ...times(8, 7)], shows: '0:12 3:10 4:9 12:8 20:7', says: '3 critical 10, 12 critical 8' },
  { what: 'a false 57 % as the first body after twenty minutes, then the panel\'s last true one again and again: no other bears out the 57, and the 22 is shown after ten minutes, said after ten more',
    before: [...times(5, 24), ...times(4, 23), as(22, 'last'), ...times(20, DARK)], then: [57, ...times(40, again('last'))], shows: '0:57 11:22', says: '22 low 30' },
  { what: 'the same, and after an hour the panel answers itself: at once',
    before: [...times(5, 24), ...times(4, 23), as(22, 'last'), ...times(20, DARK)], then: [57, ...times(60, again('last')), 9, 9, 9], shows: '0:57 11:22 61:9', says: '22 low 30, 61 critical 10' },
  { what: 'two false high ones, then the panel\'s last true one again and again: two bear out a rise no more than one does',
    before: [...times(5, 14), as(13, 'last'), ...times(60, DARK)], then: [58, 57, ...times(40, again('last')), 11, 11], shows: '0:58 1:57 12:13 42:11', says: '23 medium 15' },
  { what: 'three of them: that is what a pool charged in the dark looks like, and they stay until the panel says something else',
    before: [...times(5, 14), as(13, 'last'), ...times(60, DARK)], then: [58, 57, 57, ...times(40, again('last')), 11, 11, 11], shows: '0:58 1:57 43:11', says: '45 medium 15' },
  { what: 'no outage: twelve minutes of an old body, a false 57, nine more of it, a false 58, and the panel itself: said twice, and no truer for it; its own 9 is shown and said with the first',
    before: [...times(4, 14), as(13, 'old'), ...times(5, 13)], then: [...times(12, again('old')), 57, ...times(9, again('old')), 58, ...times(6, 9), 8, 8], shows: '0:13 23:9 29:8', says: '23 critical 10, 29 critical 8' },
  { what: 'one false 57, which the cloud serves in turn with the last true one for forty minutes',
    before: [...times(4, 14), 10, as(9, 'last')], then: [as(57, 'false'), ...each(40, (i) => again(i % 2 ? 'false' : 'last')), 7, 7], shows: '0:9 41:7', says: '41 critical 8' },
  { what: 'the 60 % body of the day before, forgotten since, as the first after an outage, then the last true one: its upload mark says how old it is',
    before: [as(60, 'very old'), ...each(SHP2_BODIES_KEPT + 10, (i) => Math.round(60 - (38 * (i + 1)) / (SHP2_BODIES_KEPT + 11))), as(22, 'last'), ...times(20, DARK)], then: [again('very old'), ...times(40, again('last'))], shows: '0:22', says: '' },
  { what: 'with no outage at all, and near enough to be believed at once: the 31 % of the day before between two answers of 10',
    before: [as(31, 'very old'), ...each(SHP2_BODIES_KEPT + 10, (i) => Math.round(31 - (21 * (i + 1)) / (SHP2_BODIES_KEPT + 11))), as(10, 'last')], then: [again('very old'), ...times(24, again('last'))], shows: '0:10', says: '' },
  { what: 'but the 31 % of an hour ago, or of twenty, is an old one: the 10 stays, however long nothing newer comes',
    before: [...each(1300, (i) => as(Math.round(40 - 0.023 * i), `b${i}`))], then: [again('b1230'), ...times(20, again('b1299')), again('b391'), ...times(20, again('b1299'))], shows: '0:10', says: '' },
  { what: 'sixteen of the hours before, all forgotten since, out of the cloud\'s store in no order and none of them twice: not one is believed',
    before: each(170, (i) => as(Math.round(70 - 0.35 * i), `d${i}`)), then: [...[40, 12, 77, 30, 5, 61, 90, 18, 52, 3, 84, 47, 22, 66, 9, 35].map((i) => again(`d${i}`)), 11], shows: '0:11', says: '' },
  { what: 'the pool empties from 40 to 8 % and the panel goes dark; back with the forgotten 40 % body, then its last one',
    before: [as(40, 'forty'), ...each(SHP2_BODIES_KEPT + 10, (i) => Math.round(40 - (32 * (i + 1)) / (SHP2_BODIES_KEPT + 11))), as(8, 'eight'), ...times(30, DARK)], then: [again('forty'), ...times(40, again('eight'))], shows: '0:8', says: '' },
];

export const TRUE_ONCE: Scene[] = [
  { what: 'dark from 80 to 20 %; an older copy, ONE body of the panel\'s own, and the cloud serves the two in turn: its own is the newer, and is shown when the guard has run out',
    before: [...olderKnown, ...times(60, DARK)], then: [again('old'), as(20, 'own'), ...each(40, (i) => again(i % 2 ? 'own' : 'old'))], shows: '0:80 11:20', says: '22 medium 20' },
  { what: 'the same where its own come once in a quarter of an hour, and old copies between them: with the second of them',
    before: [...olderKnown, ...times(60, DARK)], then: [again('old'), 20, ...times(14, again('old')), 19, ...times(14, again('old')), 19], shows: '0:80 16:19', says: '27 medium 20' },
  { what: 'dark from 80 to 40 % and falling a point in five minutes: one answer in twenty is its own, four points under the last one, all others are the 80 of before. That is what a pool in use does in the time, and it is shown',
    before: lastKnown, then: each(140, (i) => (i % 20 === 19 ? Math.round(40 - i / 5) : again('last'))), shows: '0:80 59:28 79:24 99:20 119:16 139:12', says: '70 low 30, 99 medium 20, 139 medium 15' },
  { what: 'charged in the dark from 13 to 57 %, one answer in ten its own: the second could be a false one said twice, the third is shown',
    before: [...times(4, 14), as(13, 'old'), 13, 13, ...times(60, DARK)], then: each(34, (i) => (i % 10 === 1 ? 57 + (i - 1) / 10 : again('old'))), shows: '0:13 21:59 31:60', says: '' },
  { what: 'charged in the dark from 20 to 60 % and still charging, each second answer a copy of before: the refused percent moves with it, and is shown after the same ten minutes',
    before: [...times(6, 21), as(21, 'old'), ...times(4, 20), ...times(60, DARK)], then: [again('old'), ...each(16, (i): PanelAnswer => (i % 2 ? again('old') : 60 + i / 2))], shows: '0:20 11:65 13:66 15:67', says: '' },
  { what: 'dark from 80 to 9 %; ONE body of its own, then the 80 % of before the outage for an hour: the 9 stays',
    before: lastKnown, then: [9, ...times(60, again('last')), 3, 3, 3], shows: '0:9 61:3', says: '11 critical 10, 61 critical 4' },
  { what: 'charged in the dark from 20 to 60 %; ONE body of its own, then the 20 % of before: nothing bears out the 60, and the lower figure is taken after ten minutes (it can only alarm too much)',
    before: [...times(6, 20), as(20, 'last'), ...times(60, DARK)], then: [60, ...times(40, again('last'))], shows: '0:60 11:20', says: '22 medium 20' },
  { what: 'the same, and the cloud serves the two in turn for an hour: the 60 it was preferred to says nothing more, and it falls and is said once',
    before: [...times(6, 20), as(20, 'last'), ...times(60, DARK)], then: [as(60, 'own'), ...each(60, (i) => again(i % 2 ? 'own' : 'last')), ...times(14, 61)], shows: '0:60 11:20 70:61', says: '22 medium 20' },
  { what: 'the same with two older ones, of 20 and of 21',
    before: [...times(6, 21), as(21, 'before'), as(20, 'last'), ...times(60, DARK)], then: [as(60, 'own'), ...each(60, (i) => again(['last', 'own', 'before'][i % 3]!)), ...times(14, 61)], shows: '0:60 12:21 13:20 71:61', says: '23 medium 20' },
  { what: 'charged in the dark from 60 to 62 %; ONE body of its own, five without the figures, then two older ones in turn, of 60 and of 40: the lower is taken after ten minutes, and gives way to the later of the two for good',
    before: [as(40, 'a'), ...each(19, (i) => 41 + i), as(60, 'c'), ...times(12, DARK)], then: [62, ...times(5, NONE), ...each(24, (i) => again(i % 2 ? 'a' : 'c'))], shows: '0:62 4:- 11:40 12:60', says: '11 low 40' },
  { what: 'known limit: after an outage one false zero is refused, but the cloud serves that very answer again after thirteen minutes of older ones. It cannot be told from a pool that did run empty, and stays for ten minutes at the least',
    before: [...olderKnown, ...times(60, DARK)], then: [again('old'), as(0, 'false'), ...times(12, again('old')), again('false'), again('old'), again('old'), ...times(14, 78)], shows: '0:80 14:0 25:78', says: '25 critical 2' },
  { what: 'known limit: a false 30 % over the true 9, within what the guard lets pass, and then the 9 again and again: it is on show for ten minutes',
    before: [...each(8, (i) => 17 - i), as(9, 'last')], then: [30, ...times(20, again('last'))], shows: '0:30 11:9', says: '11 critical 10' },
];

export const LATE: Scene[] = [
  { what: 'dark from 24 %, and back with the upload of nineteen minutes ago, then the panel itself: shown as it came, and the 20 % is said with the first one of now',
    before: [...times(5, 24), ...times(20, DARK)], then: [late(23, 19), 19, 19, 18], shows: '0:23 1:19 3:18', says: '1 medium 20' },
  { what: 'that upload alone, lower than all before it, and the cloud repeats it: said at once, for the pool stood no higher then',
    before: [...times(5, 24), ...times(20, DARK)], then: [late(9, 19), ...times(20, 'replay' as const)], shows: '0:9', says: '0 critical 10' },
  { what: 'dark from 80 to 9 %; a copy, two bodies of its own, an upload of before the outage that no poll had seen, and the third of its own: three in a row, for the old one says nothing',
    before: lastKnown, then: [again('last'), 9, 9, late(80, 66), 9, 9], shows: '0:80 4:9', says: '4 critical 10' },
  { what: 'an upload from BEFORE the last one polled, which no poll has seen either: nothing of it is shown',
    before: [...each(10, (i) => 30 - i), ...times(20, DARK)], then: [late(28, 27), 17, 17], shows: '0:21 1:17', says: '1 medium 20' },
  { what: 'charged in the dark: the late one says 45 %, the panel itself 60',
    before: [...times(5, 21), ...times(30, DARK)], then: [late(45, 12), 60, 60], shows: '0:45 1:60', says: '' },
  { what: 'the panel comes back for a minute three times, each time with the upload of the moment it left: each of them is late, and not a clock that was set',
    before: times(5, 24), then: [...times(10, DARK), late(23, 9), ...times(10, DARK), late(22, 9), ...times(10, DARK), late(21, 9), 19], shows: '0:24 10:23 21:22 32:21 33:19', says: '33 medium 20' },
  { what: 'dark from 80 to 9 %, and the first answer is an upload of six minutes ago: it is one of the three bodies that bear out a fall as far as that, by its own time',
    before: [...times(5, 80), ...times(60, DARK)], then: [late(11, 6), 9, 9, 9, 9], shows: '0:11 1:9', says: '2 critical 10' },
  { what: 'the same with one of nineteen minutes ago: too long before the others to be one of them, and no reading that denies the fall',
    before: [...times(5, 80), ...times(60, DARK)], then: [late(11, 19), 9, 9, 9, 9], shows: '0:11 1:9', says: '3 critical 10' },
  { what: 'a false 57 % as such an upload, then the panel\'s last true one again and again: it is twelve minutes old with no other beside it, and gives way to the lower at once',
    before: [...times(5, 24), ...times(4, 23), as(22, 'last'), ...times(20, DARK)], then: [late(57, 12), ...times(40, again('last'))], shows: '0:57 1:22', says: '12 low 30' },
];
