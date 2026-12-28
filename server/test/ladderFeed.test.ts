/**
 * v1.221.0 — THE FIGURE A POOL'S SoC LADDER IS FED (src/ladderFeed.ts): the rule, bound by bound.
 *
 * Every function of the module is pure: it takes the snapshot, what the ladder holds and the time. So each bound is
 * read here on both sides, with no clock: the silence after which a Core's stream no longer counts, the point a Core's
 * REST body may stand from its stream, the ten minutes after which a panel's figure is only kept, the ninety seconds a
 * mean must have stood, the thirty minutes it is held, the two points above it at which the fallback mean drops it.
 * The same rule on the real store and the real ladders: test/ladderStandInOutage.test.ts. Serials are made up.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STAND_IN_CONFIRM_MS, STAND_IN_HOLD_MS, LADDER_PANEL_KEPT_MS, CORE_PERCENT_AGREE_PCT,
  coreStreamPercent, panelPoolFigureAtMs, panelPoolFigureKept, poolCoresMeanNow,
  watchStandIn, standInPercent, confirmedStandIn, standInSeenNow, ladderFeed, feedAsOf, coresMeanBeside, poolAtMostPct,
} from '../src/ladderFeed.js';
import type { LadderFeed, LadderStandIn, StandInWatch } from '../src/ladderFeed.js';
import { SHP2_READBACK_STALE_MS } from '../src/shp2Membership.js';
import { REARM_MARGIN_PCT } from '../src/batterySocAlarm.js';
import type { DeviceSnapshot } from '../src/snapshot.js';

const T = Date.UTC(2026, 11, 25, 12, 0, 0);
const SEC = 1000;
const MIN = 60 * SEC;
const PANEL = 'PANEXXX00XXX0001';
const OTHER = 'PANEXXX00XXX0002';
const A = 'COREXXX00XXX0001';
const B = 'COREXXX00XXX0002';
const C = 'COREXXX00XXX0003';

type Stream = NonNullable<DeviceSnapshot['stream']>;
/** A Core as the store shows it: listed online, projected at `shown`, its stream's present run carrying `sent`. */
function core(sn: string, shown: number | null, sent: number | null, o: { online?: boolean; lastAgoMs?: number; sentAgoMs?: number; kind?: string; odd?: Stream['odd'] } = {}): DeviceSnapshot {
  const lastAtMs = T - (o.lastAgoMs ?? 10 * SEC);
  const stream: Stream = {
    lastAtMs,
    ...(sent != null ? { soc: { pct: sent, atMs: T - (o.sentAgoMs ?? o.lastAgoMs ?? 10 * SEC) } } : {}),
    ...(o.odd != null ? { odd: o.odd } : {}),
  };
  return { sn, online: o.online ?? true, projection: { kind: o.kind ?? 'dpu', soc: shown }, stream } as unknown as DeviceSnapshot;
}
type Slot = { sn: string; isConnected?: boolean; fullCap?: number | null };
/** A Core of five batteries, as a panel's body gives its slot (read live on 2026-12-25). */
const FULL_WH = 30_720;
const isCap = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
/** A panel as the store shows it: projected at `pct`, its pool figure stamped `readAgoMs` ago (undefined: no stamp). Each
 *  slot has a Core's capacity unless told otherwise, and the pool's capacity is the sum of the slots' unless `poolWh`. */
function panel(pct: number | null, readAgoMs?: number, o: { sn?: string; readPct?: number; sources?: Slot[]; poolWh?: number | null } = {}): DeviceSnapshot {
  const sources = (o.sources ?? []).map((s, i) => ({ slot: i + 1, isConnected: true, fullCap: FULL_WH, ...s }));
  const poolWh = 'poolWh' in o ? o.poolWh : sources.reduce((wh, x) => wh + (isCap(x.fullCap) ? x.fullCap : 0), 0);
  return {
    sn: o.sn ?? PANEL,
    online: true,
    projection: { kind: 'shp2', backupBatPercent: pct, backupFullCapWh: poolWh, sources },
    ...(readAgoMs != null ? { poolRead: { pct: o.readPct ?? (pct as number), atMs: T - readAgoMs } } : {}),
  } as unknown as DeviceSnapshot;
}
const devicesOf = (...ds: DeviceSnapshot[]): Record<string, DeviceSnapshot> => Object.fromEntries(ds.map((d) => [d.sn, d]));
const never = (): number | null => { throw new Error('this figure must not be read on this tick'); };
const none = (): number | null => null;

// ─── A Core's percent as its own stream last sent it ────────────────────────────────────────────────────────────────

test('★★★ a Core counts by the percent its STREAM last carried, where its REST body shows the same within a point', () => {
  assert.equal(coreStreamPercent(core(A, 40, 40), T), 40);
  // The figure returned is the stream's: the projection, which a REST body also writes, only has to agree.
  assert.equal(coreStreamPercent(core(A, 41, 40), T), 40);
  assert.equal(coreStreamPercent(core(A, 39, 40), T), 40);
  assert.equal(CORE_PERCENT_AGREE_PCT, 1);
});

test('★★★ two points between a Core\'s REST body and its stream: one of them is not a reading of now, and the Core is not counted', () => {
  // A cloud that serves a Core's body of an hour ago beside a live stream, or a stream whose percent went stale
  // beside a true body: which one is wrong cannot be told from here.
  assert.equal(coreStreamPercent(core(A, 42, 40), T), null);
  assert.equal(coreStreamPercent(core(A, 38, 40), T), null);
  assert.equal(coreStreamPercent(core(A, 9, 40), T), null, 'a body frozen at 9 % beside a stream at 40 %');
  assert.equal(coreStreamPercent(core(A, 41.01, 40), T), null, 'the bound is one point, not "about one"');
});

test('★★★ a REST body alone never makes a reading: a Core with no stream message, or none that carried its percent, is not counted', () => {
  const restOnly = { sn: A, online: true, projection: { kind: 'dpu', soc: 9 } } as unknown as DeviceSnapshot;
  assert.equal(coreStreamPercent(restOnly, T), null, 'listed online, a body at 9 %, no stream: the false critical of the first attempt');
  assert.equal(coreStreamPercent(core(A, 9, null), T), null, 'a stream that sends pack power and never the percent');
  assert.equal(coreStreamPercent(undefined, T), null);
  assert.equal(coreStreamPercent(null, T), null);
});

test('★★★ a Core\'s stream silent for more than five minutes no longer counts; at five minutes exactly it still does', () => {
  assert.equal(SHP2_READBACK_STALE_MS, 5 * MIN);
  assert.equal(coreStreamPercent(core(A, 40, 40, { lastAgoMs: 5 * MIN }), T), 40);
  assert.equal(coreStreamPercent(core(A, 40, 40, { lastAgoMs: 5 * MIN + 1 }), T), null);
  // The percent may be older than the newest message: a percent that changed would have been sent, and the run is unbroken.
  assert.equal(coreStreamPercent(core(A, 40, 40, { lastAgoMs: 10 * SEC, sentAgoMs: 50 * MIN }), T), 40);
});

test('★★★ a later message whose percent nothing has borne out: the Core is not read at all, unless a REST body with NEW content has shown the one last taken since', () => {
  const odd = { pct: 24, atMs: T - 5 * SEC };
  // The cloud's copy, frozen at 21, agrees with the percent last taken; the stream's newest word is another.
  assert.equal(coreStreamPercent(core(A, 21, 21, { odd }), T), null, 'read here, it stood at 21 for hours while the pool recharged');
  assert.equal(coreStreamPercent(core(A, 21, 21, { odd: { ...odd, denied: true } }), T), 21);
  assert.equal(coreStreamPercent(core(A, 24, 21, { odd: { ...odd, denied: true } }), T), null, 'denied, and the Core shows something else again');
});

test('★★ a stamp in the future (the host clock set back) does not make a silent Core read as heard', () => {
  assert.equal(coreStreamPercent(core(A, 40, 40, { lastAgoMs: -1 }), T), null, 'the newest message is "after now"');
  assert.equal(coreStreamPercent(core(A, 40, 40, { lastAgoMs: -1, sentAgoMs: 10 * SEC }), T), null, '...and its percent of before the step: heard, it would stay so for as long as the clock stays behind');
  assert.equal(coreStreamPercent(core(A, 40, 40, { lastAgoMs: 0, sentAgoMs: -1 }), T), null, 'the percent is "after now"');
  assert.equal(coreStreamPercent(core(A, 40, 40, { lastAgoMs: 0, sentAgoMs: 0 }), T), 40, 'stamped now: read');
});

test('★★ not counted: a Core listed offline, a device that is not projected as a Core, a percent that is not a number', () => {
  assert.equal(coreStreamPercent(core(A, 40, 40, { online: false }), T), null);
  assert.equal(coreStreamPercent(core(A, 40, 40, { kind: 'shp2' }), T), null);
  assert.equal(coreStreamPercent(core(A, null, 40), T), null, 'the projection shows no percent');
  assert.equal(coreStreamPercent(core(A, 40, Number.NaN), T), null);
  assert.equal(coreStreamPercent(core(A, Number.NaN, 40), T), null);
});

// ─── The panel's own figure: read, or only kept ─────────────────────────────────────────────────────────────────────

test('★★★ a panel\'s figure is a reading of its stamp only while the percent shown IS the percent stamped', () => {
  assert.equal(panelPoolFigureAtMs(panel(40, 3 * MIN)), T - 3 * MIN);
  // The store shows the percent it HOLDS over a new body, or a frozen body came back after one new one: the stamp is
  // of another percent, and the figure shown has no arrival in this process.
  assert.equal(panelPoolFigureAtMs(panel(40, 3 * MIN, { readPct: 41 })), undefined);
  assert.equal(panelPoolFigureAtMs(panel(40)), undefined, 'no stamp: a figure of before the restart');
  assert.equal(panelPoolFigureAtMs(panel(null, 3 * MIN, { readPct: 40 })), undefined, 'no figure shown');
  assert.equal(panelPoolFigureAtMs({ projection: { kind: 'dpu', soc: 40 }, poolRead: { pct: 40, atMs: T } } as never), undefined, 'not a panel');
  for (const atMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(panelPoolFigureAtMs({ ...panel(40), poolRead: { pct: 40, atMs } } as DeviceSnapshot), undefined, `a stamp of ${atMs} is no stamp`);
  }
});

test('★★★ a figure is only KEPT from ten minutes after the body that brought it; one with no stamp is kept; a clock set back reads as "not kept"', () => {
  assert.equal(LADDER_PANEL_KEPT_MS, 10 * MIN);
  assert.equal(panelPoolFigureKept(panel(40, 10 * MIN - 1), T), false);
  assert.equal(panelPoolFigureKept(panel(40, 10 * MIN), T), true);
  assert.equal(panelPoolFigureKept(panel(40), T), true, 'no arrival in this process: at least as old as the process');
  assert.equal(panelPoolFigureKept({ ...panel(40, MIN), shownBodySinceMs: T - MIN }, T), true, 'a minute old, and older ones are served since (v1.225.0)');
  assert.equal(panelPoolFigureKept(panel(40, 3 * MIN, { readPct: 41 }), T), true, 'the stamp is of another percent');
  assert.equal(panelPoolFigureKept(panel(40, -2 * MIN), T), false, 'stamped "in two minutes": read alone, as before this version');
  // ...and however far ahead: the distance to a stamp in the future is no age.
  assert.equal(panelPoolFigureKept(panel(40, -10 * MIN), T), false);
  assert.equal(panelPoolFigureKept(panel(40, -11 * MIN), T), false, 'stamped "in eleven minutes" (the clock set back by more than the ten): not kept');
  assert.equal(panelPoolFigureKept(panel(40, -3 * 60 * MIN), T), false);
});

// ─── The pool's Cores, read now ─────────────────────────────────────────────────────────────────────────────────────

/** The pool's own panel, dark for twenty minutes at 80 %, its last body listing the three Cores, each of one capacity. */
const POOL = panel(80, 20 * MIN, { sources: [{ sn: A }, { sn: B }, { sn: C }] });

test('★★★ the mean of the pool\'s Cores is read only where EVERY Core of the roster is a reading of now', () => {
  const all = devicesOf(core(A, 30, 30), core(B, 31, 31), core(C, 32, 32));
  assert.equal(poolCoresMeanNow(all, [A, B, C], T, POOL), 31);
  assert.equal(poolCoresMeanNow(all, [], T, POOL), null, 'no roster known: a stand-in is not read from a guess');
  // One Core silent, frozen or missing: a mean of some is not read (one Core alone sat 16 to 20 points from the pool).
  assert.equal(poolCoresMeanNow(devicesOf(core(A, 30, 30), core(B, 31, 31), core(C, 32, 32, { lastAgoMs: 5 * MIN + 1 })), [A, B, C], T, POOL), null);
  assert.equal(poolCoresMeanNow(devicesOf(core(A, 30, 30), core(B, 31, 31), core(C, 9, 32)), [A, B, C], T, POOL), null);
  assert.equal(poolCoresMeanNow(devicesOf(core(A, 30, 30), core(B, 31, 31)), [A, B, C], T, POOL), null, 'a Core of the roster is not listed at all');
  assert.equal(poolCoresMeanNow(devicesOf(core(A, 30, 30), core(B, 31, 31), core(C, 32, 32, { online: false })), [A, B, C], T, POOL), null);
  // A Core that is not of the roster changes nothing.
  assert.equal(poolCoresMeanNow({ ...all, X: core('X', 99, 99) }, [A, B, C], T, POOL), 31);
});

test('★★★ each Core counts by the full capacity the panel gives its slot, as the panel\'s own percent weighs it', () => {
  const ds = devicesOf(core(A, 30, 30), core(B, 30, 30), core(C, 90, 90));
  // Two Cores of five batteries and one of one: the pool is 35 % full, not 50.
  const weighed = panel(80, 20 * MIN, { sources: [{ sn: A, fullCap: 30_720 }, { sn: B, fullCap: 30_720 }, { sn: C, fullCap: 6_144 }] });
  const mean = poolCoresMeanNow(ds, [A, B, C], T, weighed);
  assert.ok(mean != null && Math.abs(mean - (30 * 30_720 * 2 + 90 * 6_144) / (30_720 * 2 + 6_144)) < 1e-9, `35.45 %, got ${mean}`);
  assert.equal(poolCoresMeanNow(ds, [A, B, C], T, POOL), 50, 'three slots of one capacity: every Core counts the same');
  // The order the body lists its slots in, or the roster its Cores in, is nothing.
  const turned = panel(80, 20 * MIN, { sources: [{ sn: C, fullCap: 6_144 }, { sn: A, fullCap: 30_720 }, { sn: B, fullCap: 30_720 }] });
  assert.equal(poolCoresMeanNow(ds, [C, B, A], T, turned), mean);
});

test('★★★ where the panel\'s body gives ANY Core of the roster no capacity, the mean is not read: nothing says how that Core counts, or whether it does', () => {
  const ds = devicesOf(core(A, 30, 30), core(B, 30, 30), core(C, 90, 90));
  for (const cap of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '30720' as unknown as number]) {
    // Whatever pool capacity stands beside it: that of the two slots that show one, or of all three.
    for (const poolWh of [2 * FULL_WH, 3 * FULL_WH]) {
      const p = panel(80, 20 * MIN, { sources: [{ sn: A }, { sn: B }, { sn: C, fullCap: cap }], poolWh });
      assert.equal(poolCoresMeanNow(ds, [A, B, C], T, p), null, `a slot capacity of ${cap} is none (pool ${poolWh} Wh)`);
    }
  }
  // A slot the body lists for a Core that is not of the roster gives the roster nothing.
  const stray = panel(80, 20 * MIN, { sources: [{ sn: A }, { sn: B }, { sn: 'X' }] });
  assert.equal(poolCoresMeanNow(ds, [A, B, C], T, stray), null);
  // ...and neither does a device that is not a panel, or none at all.
  assert.equal(poolCoresMeanNow(ds, [A, B, C], T), null);
  assert.equal(poolCoresMeanNow(ds, [A, B, C], T, null), null);
  assert.equal(poolCoresMeanNow(ds, [A, B, C], T, { sn: PANEL, projection: { ...POOL.projection, kind: 'dpu' } } as never), null);
  assert.equal(poolCoresMeanNow(ds, [A, B, C], T, { sn: PANEL } as never), null, 'the panel has sent no body in this process');
});

test('★★★ the mean is read only where the roster\'s Cores ARE the pool the panel\'s percent is of: their capacities add up to the pool\'s, within a kilowatt-hour', () => {
  const ds = devicesOf(core(A, 70, 70), core(B, 70, 70), core(C, 10, 10));
  const at = (poolWh: number | null | undefined, sources: Slot[] = [{ sn: A }, { sn: B }, { sn: C }]) =>
    poolCoresMeanNow(ds, sources.map((x) => x.sn), T, panel(70, 20 * MIN, { sources, poolWh }));
  assert.equal(at(3 * FULL_WH), 50, 'a pool of all three');
  // The third Core is listed as connected and not counted: the pool is of two, at 70 %. A mean of three said 50, and
  // the 50 % rung was spoken for a pool that had not moved.
  assert.equal(at(2 * FULL_WH), null);
  assert.equal(at(1 * FULL_WH), null);
  // The tolerance is the pool-out rule's own (poolOut.ts POOL_OUT_CAP_TOLERANCE_WH), on both sides and inclusive.
  for (const off of [1024, -1024]) assert.equal(at(3 * FULL_WH + off), 50, `${off} Wh from the sum of the slots`);
  for (const off of [1025, -1025]) assert.equal(at(3 * FULL_WH + off), null, `${off} Wh from the sum of the slots`);
  // A body that gives no pool capacity says nothing of which Cores its percent is of.
  for (const none of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(at(none), null, `a pool capacity of ${none}`);
  // The slots of the ROSTER are what is added up: one Core of the roster and a pool of three.
  assert.equal(at(3 * FULL_WH, [{ sn: A }]), null);
  assert.equal(at(FULL_WH, [{ sn: A }]), 70);
});

test('★★★ a Core that ANOTHER panel lists as a connected source is no longer this pool\'s: the mean is not read', () => {
  const cores = [core(A, 30, 30), core(B, 31, 31), core(C, 32, 32)];
  const own = panel(80, 20 * MIN, { sources: [{ sn: A }, { sn: B }, { sn: C }] });
  // The roster of a panel that is not reporting is as old as its last body. A Core moved to the other panel since
  // then would be read into a pool it has left.
  const taken = panel(50, 1 * MIN, { sn: OTHER, sources: [{ sn: C, isConnected: true }] });
  assert.equal(poolCoresMeanNow(devicesOf(own, taken, ...cores), [A, B, C], T, own), null);
  const listedOnly = panel(50, 1 * MIN, { sn: OTHER, sources: [{ sn: C, isConnected: false }] });
  assert.equal(poolCoresMeanNow(devicesOf(own, listedOnly, ...cores), [A, B, C], T, own), 31, 'listed there, not connected there');
  const unrelated = panel(50, 1 * MIN, { sn: OTHER, sources: [{ sn: 'X', isConnected: true }] });
  assert.equal(poolCoresMeanNow(devicesOf(own, unrelated, ...cores), [A, B, C], T, own), 31);
  assert.equal(poolCoresMeanNow(devicesOf(own, ...cores), [A, B, C], T, own), 31, 'the pool\'s own panel listing them is the roster itself');
});

test('★★★ ...and so is one the other panel listed LAST, where it lists none now: dark since a restart, or its last body without its slots', () => {
  const cores = [core(A, 30, 30), core(B, 31, 31), core(C, 32, 32)];
  const own = panel(80, 20 * MIN, { sources: [{ sn: A }, { sn: B }, { sn: C }] });
  const remembered = (roster: string[], o: object = {}): DeviceSnapshot =>
    ({ sn: OTHER, online: false, productName: 'Smart Home Panel 2', lastRoster: roster, ...o } as unknown as DeviceSnapshot);
  assert.equal(poolCoresMeanNow(devicesOf(own, remembered([C]), ...cores), [A, B, C], T, own), null, 'no body in this process: found by what it is');
  const noSlots = { projection: { kind: 'shp2', backupBatPercent: 50, sources: [] } };
  assert.equal(poolCoresMeanNow(devicesOf(own, remembered([C], noSlots), ...cores), [A, B, C], T, own), null);
  // What it lists NOW counts before what it listed once, and a roster that names none of this pool's Cores changes nothing.
  const listsNow = { projection: { kind: 'shp2', backupBatPercent: 50, sources: [{ slot: 1, sn: 'X', isConnected: true }] } };
  assert.equal(poolCoresMeanNow(devicesOf(own, remembered([C], listsNow), ...cores), [A, B, C], T, own), 31);
  assert.equal(poolCoresMeanNow(devicesOf(own, remembered(['X']), ...cores), [A, B, C], T, own), 31);
  assert.equal(poolCoresMeanNow(devicesOf(own, remembered([]), ...cores), [A, B, C], T, own), 31);
  // The pool's own remembered roster is its own.
  assert.equal(poolCoresMeanNow(devicesOf({ ...own, lastRoster: [A, B, C] } as DeviceSnapshot, ...cores), [A, B, C], T, own), 31);
});

test('★★★ another panel whose OWN last body says that its slots are empty has no Core of this pool, whatever it listed before', () => {
  const cores = [core(A, 30, 30), core(B, 31, 31), core(C, 32, 32)];
  const own = panel(80, 20 * MIN, { sources: [{ sn: A }, { sn: B }, { sn: C }] });
  // Core C was the other panel's once, and was moved to this one. That panel goes on reporting, every minute, that it has none.
  type S = { sn?: string; isConnected: boolean; disconnectReported?: boolean };
  const EMPTY: S = { isConnected: false, disconnectReported: true };
  const at = (slots: S[], o: object = {}): number | null => {
    const other = {
      sn: OTHER, online: true, productName: 'Smart Home Panel 2', lastRoster: [C], lastQuotaAtMs: T - 1 * MIN,
      projection: { kind: 'shp2', backupBatPercent: 50, sources: slots.map((s, i) => ({ slot: i + 1, ...s })) }, ...o,
    } as unknown as DeviceSnapshot;
    return poolCoresMeanNow(devicesOf(own, other, ...cores), [A, B, C], T, own);
  };
  assert.equal(at([EMPTY, EMPTY, EMPTY]), 31, 'read from its remembered roster, it kept this pool\'s Cores from ever being read');
  assert.equal(at([{ ...EMPTY, sn: C }, EMPTY, EMPTY]), 31, 'the slot still names it, and says it is not connected');
  assert.equal(at([EMPTY, { isConnected: false }, { isConnected: false }]), 31, 'a slot that never had one says nothing');
  // Both panels dark at once: that body is hours old, and newer than what it listed before it.
  assert.equal(at([EMPTY, EMPTY, EMPTY], { online: false, lastQuotaAtMs: T - 7 * 60 * MIN }), 31);
  assert.equal(at([EMPTY, EMPTY, EMPTY], { lastQuotaAtMs: T - 7 * 60 * MIN }), 31, 'listed online, its quota failing');
  // Not its last word, or not a word on every slot that names a Core: what it listed before counts.
  assert.equal(at([EMPTY, EMPTY, EMPTY], { contentStaleSinceMs: T - 20 * MIN }), null, 'the cloud serves an old body again');
  assert.equal(at([]), null, 'a body without slots');
  assert.equal(at([{ isConnected: false }, { isConnected: false }, { isConnected: false }]), null, 'no slot says that anything was taken out');
  assert.equal(at([EMPTY, { sn: C, isConnected: false }, EMPTY]), null, 'a slot that names a Core and does not say it is out');
  assert.equal(at([EMPTY, { sn: C, isConnected: true }, EMPTY]), null, 'and one that has it');
});

// ─── Stood for ninety seconds ───────────────────────────────────────────────────────────────────────────────────────

test('★★★ a mean of the Cores on the panel\'s scale: the nearest whole percent, a half going DOWN', () => {
  assert.equal(standInPercent(40), 40);
  assert.equal(standInPercent(40.49), 40);
  assert.equal(standInPercent(40.5), 40, 'a half goes to the side on which a rung is spoken');
  assert.equal(standInPercent(40.51), 41);
  assert.equal(standInPercent(39.5), 39);
  assert.equal(standInPercent(39.51), 40);
  assert.equal(standInPercent(0.4), 0);
  assert.equal(standInPercent(100), 100);
  // In thirds, as three Cores give it: 40.33 % is "at 40" where the panel shows 40.
  assert.equal(standInPercent((40 + 40 + 41) / 3), 40);
  assert.equal(standInPercent((40 + 41 + 41) / 3), 41);
});

/** Feed the watch a run of readings; `at` in seconds from T. */
function run(readings: Array<[atSec: number, mean: number | null]>): StandInWatch | null {
  let w: StandInWatch | null = null;
  for (const [atSec, mean] of readings) w = watchStandIn(w, mean, T + atSec * SEC);
  return w;
}

test('★★★ the stand-in exists only once the Cores have been read complete for ninety seconds without a break', () => {
  assert.equal(STAND_IN_CONFIRM_MS, 90 * SEC);
  const w = run([[0, 30], [30, 30], [60, 30]]);
  assert.equal(confirmedStandIn(w, T + 89_999), null);
  assert.equal(confirmedStandIn(w, T + 90_000), 30);
  assert.equal(confirmedStandIn(null, T + 90_000), null);
  // One tick with no complete mean ends the run: the ninety seconds begin again at the next complete reading.
  const broken = run([[0, 30], [30, 30], [60, null], [70, 30], [100, 30]]);
  assert.equal(broken?.sinceMs, T + 70 * SEC);
  assert.equal(confirmedStandIn(broken, T + 159 * SEC), null);
  assert.equal(confirmedStandIn(broken, T + 160 * SEC), 30);
  assert.equal(run([[0, 30], [30, null]]), null);
});

test('★★★ the stand-in is the HIGHEST value the complete mean had at any moment of the last ninety seconds: a low figure drives the ladder only once it has stood that long', () => {
  // The pool falls: 30, then 20 from the thirtieth second on. The 30 was in force until the thirtieth second, so it is
  // of the window until the window begins there: the 20 is read out ninety seconds after it was FIRST read.
  const falling: Array<[number, number | null]> = [[0, 30], [30, 20], [60, 20], [90, 20], [91, 20], [119, 20], [120, 20]];
  const at = (sec: number) => confirmedStandIn(run(falling.filter(([s]) => s <= sec)), T + sec * SEC);
  assert.equal(at(90), 30, 'the 20 has stood sixty seconds');
  assert.equal(at(91), 30, 'the reading of 30 is ninety-one seconds old, and it was in force until the thirtieth second');
  assert.equal(at(119), 30, 'one second short');
  assert.equal(at(120), 20, 'ninety seconds after the 20 was first read');
  // One wrong reading among true ones (a Core's stream sent 9 % once) never becomes the stand-in: on its own tick
  // the true readings of the last ninety seconds stand above it, and the next true reading forgets it.
  const blip: Array<[number, number | null]> = [[0, 30], [45, 30], [90, 30], [100, 9], [101, 30], [130, 30], [190, 30], [250, 30]];
  for (const at of [90, 100, 101, 130, 190, 250]) {
    assert.equal(confirmedStandIn(run(blip.filter(([s]) => s <= at)), T + at * SEC), 30, `at ${at} s`);
  }
  // What the watch keeps: the mean as a step function of time, one step where it changes, from the step that was in
  // force when the window began.
  assert.deepEqual(run(blip.filter(([s]) => s <= 100))?.steps.map((e) => e.pct), [30, 9]);
  assert.deepEqual(run(blip.filter(([s]) => s <= 101))?.steps.map((e) => e.pct), [30, 9, 30]);
  assert.deepEqual(run(blip.filter(([s]) => s <= 190))?.steps.map((e) => e.pct), [9, 30], 'at 190 s the window begins at 100 s, on the step of 9');
  assert.deepEqual(run(blip)?.steps, [{ atMs: T + 101 * SEC, pct: 30 }]);
  const stairs = run([[0, 33], [20, 32], [40, 31], [60, 31], [80, 30]]);
  assert.deepEqual(stairs, { sinceMs: T, lastAtMs: T + 80 * SEC, steps: [{ atMs: T, pct: 33 }, { atMs: T + 20 * SEC, pct: 32 }, { atMs: T + 40 * SEC, pct: 31 }, { atMs: T + 80 * SEC, pct: 30 }] });
  // A wrong reading that STANDS (two ticks of 9, twenty seconds) is not read out either: ninety seconds are the bound.
  const stood: Array<[number, number | null]> = [[0, 30], [45, 30], [90, 30], [100, 9], [120, 9], [140, 30], [160, 30], [230, 30]];
  for (const sec of [100, 120, 140, 160, 230]) {
    assert.equal(confirmedStandIn(run(stood.filter(([s]) => s <= sec)), T + sec * SEC), 30, `at ${sec} s`);
  }
  // A fraction is rounded only when it is read out.
  assert.equal(confirmedStandIn(run([[0, 20.5], [45, 20.5], [90, 20.5]]), T + 90 * SEC), 20);
  assert.equal(confirmedStandIn(run([[0, 20.6], [45, 20.6], [90, 20.6]]), T + 90 * SEC), 21);
});

test('★★ the host clock set back begins a new run: what was seen "later" than now proves nothing', () => {
  const w = run([[0, 30], [60, 30], [120, 30]]);
  const back = watchStandIn(w, 20, T + 30 * SEC); // the clock now reads ninety seconds earlier
  assert.deepEqual(back, { sinceMs: T + 30 * SEC, lastAtMs: T + 30 * SEC, steps: [{ atMs: T + 30 * SEC, pct: 20 }] });
  assert.equal(confirmedStandIn(back, T + 30 * SEC), null);
  // A run whose start alone is "later" than now is not continued either.
  const lateStart = watchStandIn({ sinceMs: T + 60 * SEC, lastAtMs: T, steps: [] }, 20, T);
  assert.equal(lateStart?.sinceMs, T);
});

test('★★★ a ladder that was not ticked for longer than the window does not take the first reading after the gap as one that has stood', () => {
  // The Cores read 30 %, complete, up to the ninetieth second. Then no tick for three and a half minutes (the cloud
  // unreachable: no store change). The first reading after them is 9 %.
  const gap: Array<[number, number | null]> = [[0, 30], [45, 30], [90, 30], [300, 9], [345, 9], [389, 9], [390, 9]];
  const at = (sec: number) => confirmedStandIn(run(gap.filter(([s]) => s <= sec)), T + sec * SEC);
  // Dropped for its age, the 30 left the 9 as the only reading of the window: read out at once, a rung spoken on
  // one reading. The 30 was in force when the window began, until the 9 replaced it.
  assert.equal(at(300), 30);
  assert.equal(at(345), 30);
  assert.equal(at(389), 30);
  assert.equal(at(390), 9, 'ninety seconds after the 9 was first read');
  // UP needs no waiting: a first reading after the gap that stands ABOVE the old one is the window's highest at once.
  assert.equal(confirmedStandIn(run([[0, 30], [45, 30], [90, 30], [300, 45]]), T + 300 * SEC), 45);
  // The step in force when the window began is kept however old it is; the ones before it are dropped.
  assert.deepEqual(run(gap.filter(([s]) => s <= 345))?.steps, [{ atMs: T, pct: 30 }, { atMs: T + 300 * SEC, pct: 9 }]);
  assert.deepEqual(run(gap)?.steps, [{ atMs: T + 300 * SEC, pct: 9 }]);
});

test('★★ the Cores as read on this very tick: this tick\'s own complete mean, confirmed or not; nothing from another tick', () => {
  const w = run([[0, 30], [10, 26.6]]);
  assert.equal(standInSeenNow(w, T + 10 * SEC), 27);
  assert.equal(standInSeenNow(w, T + 11 * SEC), null, 'the watch\'s newest reading is of an earlier tick');
  assert.equal(standInSeenNow(null, T), null, 'this tick read no complete mean');
  assert.equal(confirmedStandIn(w, T + 10 * SEC), null, 'ten seconds of readings: not a stand-in');
});

// ─── One tick of the rule ───────────────────────────────────────────────────────────────────────────────────────────

const held = (pct: number, agoMs: number, beside: number, of = PANEL): LadderStandIn => ({ pct, atMs: T - agoMs, beside, of });

test('★★★ v1.225.0 — the percent of an OLDER body the cloud serves is handed on only where it is the higher, whatever the ladder is fed; a fall is borne out only by the panel\'s own reading', () => {
  const served = (olderBodyPct: number | undefined, readAgoMs: number, borneOut?: true): DeviceSnapshot => {
    const p = panel(10, readAgoMs);
    return { ...p, olderBodyPct, poolRead: { ...p.poolRead!, ...(borneOut ? { borneOut } : {}) } };
  };
  for (const [older, handedOn] of [[40, 40], [11, 11], [10, undefined], [9, undefined], [undefined, undefined]] as const) {
    for (const [readAgoMs, mean, reads] of [[MIN, none, 'panel'], [20 * MIN, none, 'kept'], [20 * MIN, () => 8, 'cores-below']] as const) {
      const f = ladderFeed(served(older, readAgoMs), none, mean, null, T);
      assert.deepEqual([f.reads, f.kept, f.olderPct], [reads, 10, handedOn], `the older body says ${older}`);
    }
  }
  // Served NOW: not once the panel is listed offline, nor when it has given no answer for five minutes.
  for (const [answer, handedOn] of [[{ lastQuotaAtMs: T }, 40], [{ lastQuotaAtMs: T - 5 * MIN }, 40], [{ lastQuotaAtMs: T - 5 * MIN - 1 }, undefined], [{ lastQuotaAtMs: T, online: false }, undefined]] as const) {
    for (const [readAgoMs, mean] of [[MIN, none], [20 * MIN, none], [20 * MIN, () => 8]] as const) {
      assert.equal(ladderFeed({ ...served(40, readAgoMs), ...answer }, none, mean, null, T).olderPct, handedOn, JSON.stringify(answer));
    }
  }
  assert.equal(ladderFeed(served(undefined, MIN, true), none, none, null, T).borneOut, true);
  assert.equal(ladderFeed(served(undefined, 20 * MIN, true), none, none, null, T).borneOut, undefined, 'a percent that is only kept is not one the panel gives now');
  assert.equal(ladderFeed(served(undefined, MIN), none, none, null, T).borneOut, undefined);
});

test('★★★ with the panel showing NO pool figure the ladder is fed the fallback of before, and reads nothing of the stand-in', () => {
  assert.deepEqual(ladderFeed(undefined, () => 37, never, null, T), { soc: 37, reads: 'cores', kept: null, standIn: null, restored: false });
  assert.deepEqual(ladderFeed(panel(null), () => 37, never, null, T), { soc: 37, reads: 'cores', kept: null, standIn: null, restored: false });
  assert.deepEqual(ladderFeed(panel(null), none, never, null, T), { soc: null, reads: 'nothing', kept: null, standIn: null, restored: false });
  // A device that is not projected as a panel shows no pool figure.
  assert.equal(ladderFeed({ projection: { kind: 'dpu', soc: 40 } } as never, () => 37, never, null, T).reads, 'cores');
});

test('★★★ a figure the panel READ within ten minutes is read alone: no fallback, no stand-in, and what was held is dropped', () => {
  const f = ladderFeed(panel(40, 10 * MIN - 1), never, never, held(20, 1 * MIN, 40), T, false, never);
  assert.deepEqual(f, { soc: 40, reads: 'panel', kept: 40, readAtMs: T - 10 * MIN + 1, standIn: null, restored: false });
  // A restored stand-in is dropped by a new body too: that body is newer than it.
  assert.equal(ladderFeed(panel(40, 0), never, never, held(20, 1 * MIN, 40), T, true, never).standIn, null);
});

test('★★★ beside a KEPT figure the ladder is fed the LOWER of that figure and the stand-in', () => {
  const kept = panel(40, 10 * MIN);
  // No Core's stream heard: the kept figure, on every tick, exactly as before this version.
  assert.deepEqual(ladderFeed(kept, never, none, null, T), { soc: 40, reads: 'kept', kept: 40, standIn: null, restored: false });
  // The stand-in below it: fed, and held for the next tick beside the figure it was read beside.
  assert.deepEqual(ladderFeed(kept, never, () => 31, null, T), {
    soc: 31, reads: 'cores-below', kept: 40, standIn: { pct: 31, atMs: T, beside: 40, of: PANEL }, restored: false,
  });
  // Equal to it, or above it: the kept figure is fed. The ladder never reads above the panel's figure.
  assert.deepEqual(ladderFeed(kept, never, () => 40, null, T), { soc: 40, reads: 'kept', kept: 40, standIn: { pct: 40, atMs: T, beside: 40, of: PANEL }, restored: false });
  assert.deepEqual(ladderFeed(kept, never, () => 73, null, T), { soc: 40, reads: 'kept', kept: 40, standIn: { pct: 73, atMs: T, beside: 40, of: PANEL }, restored: false });
  assert.equal(ladderFeed(kept, never, () => 39.99, null, T).reads, 'cores-below', 'below by any margin');
});

test('★★★ where the pool stands NOW: the panel\'s own figure while it is read, the mean of its Cores where the panel only keeps one, below it or ABOVE it; a kept figure alone, or a reading older than two and a half minutes, says nothing of now', () => {
  const kept = panel(8, 30 * MIN);
  const now = (f: ReturnType<typeof ladderFeed>) => [coresMeanBeside(f), poolAtMostPct(f, T)];
  assert.deepEqual(now(ladderFeed(panel(8, 0), never, never, null, T)), [null, 8], 'read');
  assert.deepEqual(now(ladderFeed(panel(8, 150 * SEC), never, never, null, T)), [null, 8], 'as old as a reading of the drain may be');
  for (const agoMs of [150 * SEC + 1, 10 * MIN - 1]) {
    const f = ladderFeed(panel(8, agoMs), never, never, null, T);
    assert.deepEqual([f.reads, f.soc, ...now(f)], ['panel', 8, null, null], 'the ladder reads it still; at sunrise the pool can have left its reserve since');
  }
  assert.equal(poolAtMostPct({ ...ladderFeed(panel(8, 0), never, never, null, T), readAtMs: T + 150 * SEC + 1 }, T), null, 'nor one stamped ahead of the clock');
  assert.deepEqual(now(ladderFeed(kept, never, none, null, T)), [null, null], 'kept, and no mean of its Cores');
  assert.deepEqual(now(ladderFeed(kept, never, () => 5, null, T)), [5, 6], 'the ladder is fed the 5; the panel would show 6 at the most');
  assert.deepEqual(now(ladderFeed(kept, never, () => 43, null, T)), [43, 44], 'the ladder is fed the kept 8; the pool stands at 43');
  assert.deepEqual(now(ladderFeed(kept, never, none, held(43, 150 * SEC, 8), T)), [43, 44], 'held');
  assert.deepEqual(now(ladderFeed(kept, never, none, held(43, 150 * SEC + 1, 8), T)), [43, null], 'held for longer: what is owed goes on waiting by it, and it is not where the pool stands now');
  // No figure of the panel's: the mean of the Cores listed online is fed, as before, and what is held waits. Neither is asked.
  const shows = ladderFeed(panel(null), () => 37, never, held(36, 5 * MIN, 40), T);
  assert.equal(shows.standIn?.pct, 36);
  assert.deepEqual(now(shows), [null, null]);
  assert.deepEqual(now(ladderFeed(panel(null), none, never, null, T)), [null, null]);
  assert.equal(coresMeanBeside(null), null);
  assert.equal(coresMeanBeside(undefined), null);
});

test('★★★ between complete readings the ladder HOLDS the last stand-in: it does not go back up to the panel\'s older figure', () => {
  const kept = panel(40, 30 * MIN);
  const h = held(31, 7 * MIN, 40);
  const f = ladderFeed(kept, never, none, h, T);
  assert.deepEqual(f, { soc: 31, reads: 'held-below', kept: 40, standIn: h, restored: false });
  // Held beside the figure the panel shows NOW: what a restart will check it against.
  const moved = ladderFeed(panel(38, 30 * MIN), never, none, h, T);
  assert.deepEqual(moved.standIn, { pct: 31, atMs: T - 7 * MIN, beside: 38, of: PANEL });
  assert.equal(moved.soc, 31);
  // A held stand-in that is not below the kept figure is still held, and the kept figure is fed.
  assert.deepEqual(ladderFeed(panel(30, 30 * MIN), never, none, h, T), { soc: 30, reads: 'kept', kept: 30, standIn: { ...h, beside: 30 }, restored: false });
  // A new stand-in replaces what was held, down as well as up: it has stood its ninety seconds.
  assert.deepEqual(ladderFeed(kept, never, () => 25, h, T).standIn, { pct: 25, atMs: T, beside: 40, of: PANEL });
  assert.deepEqual(ladderFeed(kept, never, () => 35, h, T).standIn, { pct: 35, atMs: T, beside: 40, of: PANEL });
});

test('★★★ a stand-in is never OLDER than the figure it stands in for: one read before the body that brought the figure now shown is dropped', () => {
  // The store first showed this body's own percent on a repeat of it, and stamped the figure with the body's arrival,
  // twelve minutes ago: the figure is kept at once, with no tick on which it was read alone.
  const kept = panel(40, 12 * MIN);
  assert.deepEqual(ladderFeed(kept, never, none, held(20, 12 * MIN + 1, 40), T), { soc: 40, reads: 'kept', kept: 40, standIn: null, restored: false });
  // Read at the very arrival, or after it: held.
  assert.equal(ladderFeed(kept, never, none, held(20, 12 * MIN, 40), T).soc, 20);
  assert.equal(ladderFeed(kept, never, none, held(20, 12 * MIN - 1, 40), T).soc, 20);
  // With no stamp (a figure of before the restart) there is nothing to be older than.
  assert.equal(ladderFeed(panel(40), never, none, held(20, 29 * MIN, 40), T).soc, 20);
});

test('★★★ a stand-in is held for THIRTY MINUTES after the Cores were last read complete, and then the ladder reads the kept figure as before', () => {
  assert.equal(STAND_IN_HOLD_MS, 30 * MIN);
  const kept = panel(40, 3 * 60 * MIN);
  assert.equal(ladderFeed(kept, never, none, held(20, 30 * MIN, 40), T).soc, 20, 'at thirty minutes exactly it still stands');
  // Past them the pool may have recharged: a stand-in of 9 % was held through a day at 70 %, and a critical spoken for it.
  assert.deepEqual(ladderFeed(kept, never, none, held(20, 30 * MIN + 1, 40), T), { soc: 40, reads: 'kept', kept: 40, standIn: null, restored: false });
  // Read back from the state file it is no younger: the age is the reading's, not the process's.
  assert.deepEqual(ladderFeed(panel(40), never, none, held(20, 30 * MIN + 1, 40), T, true), { soc: 40, reads: 'kept', kept: 40, standIn: null, restored: false });
  // It runs through ticks with no panel figure as well: what waits there is not kept for later.
  assert.equal(ladderFeed(panel(null), none, never, held(20, 30 * MIN, 40), T).standIn?.pct, 20);
  assert.deepEqual(ladderFeed(panel(null), none, never, held(20, 30 * MIN + 1, 40), T, true), { soc: null, reads: 'nothing', kept: null, standIn: null, restored: false });
  assert.equal(ladderFeed(undefined, () => 12, never, held(20, 31 * MIN, 40), T).standIn, null);
  // A host clock set back: a stamp a little ahead still stands, one more than thirty minutes ahead is no reading of now.
  assert.equal(ladderFeed(kept, never, none, held(20, -30 * MIN, 40), T).soc, 20);
  assert.equal(ladderFeed(kept, never, none, held(20, -30 * MIN - 1, 40), T).soc, 40);
  // One that has run out is not raised by a reading of this tick either; a stand-in that has stood is read as ever.
  assert.equal(ladderFeed(kept, never, none, held(20, 31 * MIN, 40), T, false, never).standIn, null);
  assert.equal(ladderFeed(kept, never, () => 12, held(20, 31 * MIN, 40), T).soc, 12);
});

test('★★★ a stand-in stands beside the figure of ITS OWN panel, never another\'s: the house ladder follows the house role', () => {
  // The first pool's Cores read 9 %. The role moves to the second panel, dark at 60 %: its ladder must not read that 9.
  const second = panel(60, 3 * 60 * MIN, { sn: OTHER });
  const ofFirst = held(9, 2 * MIN, 80);
  assert.deepEqual(ladderFeed(second, never, none, ofFirst, T), { soc: 60, reads: 'kept', kept: 60, standIn: null, restored: false });
  assert.equal(ladderFeed(panel(80, 3 * 60 * MIN), never, none, ofFirst, T).soc, 9, 'the first panel still reads it');
  // From the state file, beside the very same percent.
  assert.equal(ladderFeed(panel(80, undefined, { sn: OTHER }), never, none, ofFirst, T, true).standIn, null);
  // On a tick with no figure of the second panel it does not wait for one; with no panel listed at all it does.
  assert.equal(ladderFeed(panel(null, undefined, { sn: OTHER }), none, never, ofFirst, T).standIn, null);
  assert.deepEqual(ladderFeed(undefined, none, never, ofFirst, T).standIn, ofFirst);
  // What is read for the second panel is the second panel's.
  assert.deepEqual(ladderFeed(second, never, () => 33, ofFirst, T).standIn, { pct: 33, atMs: T, beside: 60, of: OTHER });
});

test('★★★ a stand-in RESTORED from the state file is used only where the panel still shows the very percent it was held beside', () => {
  const h = held(20, 3 * MIN, 40);
  assert.deepEqual(ladderFeed(panel(40), never, none, h, T, true), { soc: 20, reads: 'held-below', kept: 40, standIn: h, restored: false });
  // Another percent: a body arrived between the last save and the restart, content the ladder never read. Held under
  // the older stand-in, it would lose the re-arm it owes.
  assert.deepEqual(ladderFeed(panel(41), never, none, h, T, true), { soc: 41, reads: 'kept', kept: 41, standIn: null, restored: false });
  assert.deepEqual(ladderFeed(panel(39.9), never, none, h, T, true).standIn, null);
  // The same stand-in held in THIS process follows the panel's figure (see the test above): the check is the restart's.
  assert.equal(ladderFeed(panel(41), never, none, h, T, false).soc, 20);
});

test('★★★ through ticks with NO panel figure what is held WAITS, unless the fallback mean stands two points or more above it', () => {
  assert.equal(REARM_MARGIN_PCT, 2);
  const h = held(20, 3 * MIN, 40);
  // The fallback is what is fed, as before; the stand-in waits for the figure it stands beside.
  assert.deepEqual(ladderFeed(panel(null), () => 21.99, never, h, T), { soc: 21.99, reads: 'cores', kept: null, standIn: h, restored: false });
  assert.deepEqual(ladderFeed(panel(null), () => 12, never, h, T).standIn, h, 'a mean below it changes nothing of it');
  assert.deepEqual(ladderFeed(panel(null), none, never, h, T), { soc: null, reads: 'nothing', kept: null, standIn: h, restored: false });
  // Two points above: a newer reading says the pool has risen. Kept through hours of such ticks, a stand-in of 9 %
  // read before a recharge to 80 % would be fed again beside the panel's old figure.
  assert.deepEqual(ladderFeed(panel(null), () => 22, never, h, T), { soc: 22, reads: 'cores', kept: null, standIn: null, restored: false });
  assert.equal(ladderFeed(undefined, () => 80, never, h, T).standIn, null);
  // A restored stand-in stays "restored" while it waits: it has not been checked against a figure yet.
  assert.equal(ladderFeed(panel(null), () => 21, never, h, T, true).restored, true);
  assert.equal(ladderFeed(panel(null), () => 21, never, h, T, false).restored, false);
  assert.equal(ladderFeed(panel(null), () => 22, never, h, T, true).restored, false, 'dropped: nothing is restored');
  assert.equal(ladderFeed(panel(null), () => 21, never, null, T, true).restored, false, 'nothing held: nothing is restored');
});

test('★★★ DOWN only once it has stood, UP at once: a complete reading above the stand-in held replaces it on the tick it is read', () => {
  const kept = panel(50, 30 * MIN);
  const h = held(20, 7 * MIN, 50);
  // No stand-in has stood ninety seconds; this tick read the Cores complete at 26.
  assert.deepEqual(ladderFeed(kept, never, none, h, T, false, () => 26), {
    soc: 26, reads: 'cores-below', kept: 50, standIn: { pct: 26, atMs: T, beside: 50, of: PANEL }, restored: false,
  });
  // Never down: a reading below what is held has not stood, and one wrong reading must not speak a rung.
  assert.deepEqual(ladderFeed(kept, never, none, h, T, false, () => 9), { soc: 20, reads: 'held-below', kept: 50, standIn: h, restored: false });
  assert.deepEqual(ladderFeed(kept, never, none, h, T, false, () => 20).standIn, h, 'the same figure: what is held keeps its own time');
  // Never a first one: with nothing held, an unconfirmed reading is not read at all.
  assert.deepEqual(ladderFeed(kept, never, none, null, T, false, never), { soc: 50, reads: 'kept', kept: 50, standIn: null, restored: false });
  // Where a stand-in HAS stood, it is the one read, and this tick's reading is not asked for.
  assert.deepEqual(ladderFeed(kept, never, () => 12, h, T, false, never).standIn, { pct: 12, atMs: T, beside: 50, of: PANEL });
  // Raised above the kept figure: held there, and the kept figure is fed. Never above the panel's figure.
  assert.deepEqual(ladderFeed(kept, never, none, h, T, false, () => 64), { soc: 50, reads: 'kept', kept: 50, standIn: { pct: 64, atMs: T, beside: 50, of: PANEL }, restored: false });
  // A stand-in the rule has just dropped (older than the figure, or restored beside another percent) is not raised.
  assert.equal(ladderFeed(panel(50, 12 * MIN), never, none, held(20, 13 * MIN, 50), T, false, never).standIn, null);
  assert.equal(ladderFeed(panel(51), never, none, h, T, true, never).standIn, null);
});

test('★★★ whatever is held and whatever the Cores read, the figure fed is NEVER above the panel\'s own figure', () => {
  // A walk over every combination of the rule's inputs: the kept figure is never withdrawn, the stand-in only lowers.
  let n = 0;
  const pcts = [0, 1, 19.5, 20, 40, 100];
  for (const own of pcts) for (const readAgo of [undefined, 0, 10 * MIN - 1, 10 * MIN, 3 * 60 * MIN]) {
    for (const now of [null, ...pcts]) for (const seen of [null, ...pcts]) {
      for (const h of [null, held(0, 5 * MIN, own), held(20, 5 * MIN, own), held(100, 5 * MIN, own), held(20, 20 * MIN, 7), held(20, 11 * 60 * MIN, own), held(5, 5 * MIN, own, OTHER)]) {
        for (const restored of [false, true]) {
          const f = ladderFeed(panel(own, readAgo), never, () => now, h, T, restored, () => seen);
          n++;
          assert.ok(f.soc != null && f.soc <= own, `own ${own}, stand-in ${now}, seen ${seen}, held ${h?.pct}: fed ${f.soc}`);
          assert.equal(f.kept, own);
          assert.equal(f.soc < own, f.reads === 'cores-below' || f.reads === 'held-below', 'below the kept figure exactly where it says so');
          if (f.soc < own) assert.equal(f.soc, f.standIn?.pct, 'and then it is the stand-in it holds');
          const most = poolAtMostPct(f, T);
          const by = f.reads === 'panel' ? T - readAgo! : f.standIn?.atMs;
          assert.equal(most == null, by == null || T - by > 150 * SEC, 'where the pool stands now is unknown exactly where no reading of the last two and a half minutes says it');
          assert.ok(most == null || most >= f.soc, 'and never under the figure fed');
        }
      }
    }
  }
  assert.equal(n, 6 * 5 * 7 * 7 * 7 * 2);
});

test('what a ladder reads by the clock of whoever asks: a stand-in no tick has renewed for longer than it is held is not what it reads; every other feed is as the last tick left it', () => {
  const standIn: LadderStandIn = { pct: 10, atMs: T, beside: 60, of: PANEL };
  const held: LadderFeed = { soc: 10, reads: 'held-below', kept: 60, standIn, restored: false };
  const kept: LadderFeed = { soc: 60, reads: 'kept', kept: 60, standIn: null, restored: false };
  for (const reads of ['cores-below', 'held-below'] as const) {
    const feed = { ...held, reads };
    assert.equal(feedAsOf(feed, T + STAND_IN_HOLD_MS), feed, `${reads}: to the millisecond`);
    assert.deepEqual(feedAsOf(feed, T + STAND_IN_HOLD_MS + 1), kept, reads);
    // The clock set back: a stamp as far ahead of it is no better, as on the tick.
    assert.equal(feedAsOf(feed, T - STAND_IN_HOLD_MS), feed);
    assert.deepEqual(feedAsOf(feed, T - STAND_IN_HOLD_MS - 1), kept);
  }
  // A ladder on the panel's figure, on the fallback mean or on nothing reads that, whatever waits beside it.
  for (const reads of ['panel', 'kept', 'cores', 'nothing'] as const) {
    const feed: LadderFeed = { ...held, soc: 60, reads };
    assert.equal(feedAsOf(feed, T + 10 * STAND_IN_HOLD_MS), feed, reads);
  }
  assert.equal(feedAsOf(null, T), null, 'not fed in this process');
});
