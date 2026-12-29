import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  chargeWriteHold, emptyActuationState, isReserveArbitrageRaised, isRevertSettling, ownRaiseFloorPct, resetChargeWriteHold, resetReserveArbitrageRaised, setChargeWriteHold, setReserveArbitrageRaised, type NightActuationState, getDaytimeRaise, setDaytimeRaiseSource,
} from '../src/nightChargeActuator.js';
import { computeAlerts, gridBackupClause, resetOnScreenSocBandForTesting, RESERVE_NEAR_BAND_PCT, type Alert, type AlertGrid } from '../src/alerts.js';
import { liveGridBackstop, livePoolGridBackstop, resolveGridBackstop } from '../src/gridState.js';
import type { DeviceSnapshot } from '../src/snapshot.js';

/**
 * v1.226.0 — THE RESERVE ALARM IN A READING WITHOUT A MEASURED IMPORT, UNDER A RESERVE THIS ADD-ON RAISED ITSELF.
 *
 * At the reserve floor, with no Core reporting, the grid counts as carrying the house only on a measured import (gridState.ts).
 * That is the loud, safe answer at the floor the OWNER keeps. While the night-charge plan holds the reserve raised (to as much as
 * 50 %), "the floor" in that rule is our own number, and "[Critical] Backup at or below reserve" is what every reading without an import
 * gives: the one taken while the panel hands the house to the grid, and every one in which the sun carries the house. None is on record:
 * the raise has stood only at night, on a measured import. The critical that is on record under a raise (2026-11-16 at 04:22, pool 49 %) came of a
 * panel whose one answer the cloud repeated for ten minutes; that state keeps its critical ('one answer repeated', section 3).
 *
 * ONE state changes: the panel itself reads Grid OK now, nothing disputes it, the reserve it reports is our own raise, and the pool stands above the
 * owner's floor. The first draft of this change went quiet wherever nothing reported the grid LOST; a review found the holes in that: a
 * panel that is not being read, a presence sensor that reads off, a drain the Cores measure, a second panel that reports no grid, a reserve
 * somebody else set during the hold. Section 3 walks the states of one panel against the text of v1.225.0, and the changed ones against the same
 * house without the raise, which is never the louder of the two; section 4 has the second panel.
 *
 * Every grid verdict is the one gridState gives for the device map of the test, as alertMonitor passes it, and every hold is the record's own
 * (chargeWriteHold, isReserveArbitrageRaised). A hand-made verdict stands in only where a test says so.
 */

const PANEL = 'PANEXXX00XXX0001';
const GARAGE = 'PANEXXX00XXX0002';
const CORE = (n: number): string => `COREXXX00XXX000${n}`;
const MIN = 60_000, HOUR = 60 * MIN;

type PanelState = {
  gridWatt?: number; gridConnected?: boolean | null; quotaAgeMs?: number; replayedForMs?: number; olderShownForMs?: number; bodyOlder?: true;
  /** How old the message with the grid word is (default: as old as the answer); null: the answer has no upload mark. */ wordAgeMs?: number | null;
};
function panel(sn: string, pool: number, reserve: number, slots: string[], o: PanelState = {}): DeviceSnapshot {
  const at = Date.now();
  return {
    sn, deviceName: sn === PANEL ? 'Smart Home Panel 2' : 'Garage panel', productName: 'Smart Home Panel 2', online: true,
    lastUpdated: at, lastSeenMs: at, lastQuotaAtMs: at - (o.quotaAgeMs ?? 20_000),
    ...(o.replayedForMs != null ? { contentStaleSinceMs: at - o.replayedForMs } : {}),
    ...(o.olderShownForMs != null ? { shownBodySinceMs: at - o.olderShownForMs } : {}),
    ...(o.bodyOlder ? { bodyOlder: true } : {}),
    ...(o.wordAgeMs === null ? {} : { gridWordAtMs: at - (o.wordAgeMs ?? o.quotaAgeMs ?? 20_000) }),
    projection: {
      kind: 'shp2', backupBatPercent: pool, backupReserveSoc: reserve, backupFullCapWh: 100_000, backupRemainWh: pool * 1000,
      chargeWattPower: 0, gridWatt: o.gridWatt ?? 0, gridConnected: o.gridConnected === undefined ? true : o.gridConnected,
      gridSta: o.gridConnected === false ? 0 : 1, circuits: [], pairedCircuits: [],
      sources: slots.map((c, i) => ({ slot: i + 1, sn: c, isConnected: true })),
    },
  } as unknown as DeviceSnapshot;
}
type CoreState = { outW: number; /** its own stream measured it (a minute ago), and not only the cloud's polled copy */ stream?: false; /** listed online, its figures unchanged for ten minutes */ frozen?: true };
function core(sn: string, o: CoreState): DeviceSnapshot {
  const at = Date.now();
  return {
    sn, deviceName: `Core ${sn.slice(-1)}`, productName: 'DELTA Pro Ultra', online: true, lastUpdated: at, lastSeenMs: at, lastQuotaAtMs: at - 20_000,
    contentChangedAtMs: at - (o.frozen ? 10 * MIN : 10_000),
    projection: {
      kind: 'dpu', acInWatts: 0,
      packs: [{ num: 1, inputWatts: 0, outputWatts: o.outW, ...(o.stream === false || o.frozen ? {} : { streamOutputW: { w: o.outW, atMs: at - MIN }, streamInputW: { w: 0, atMs: at - MIN } }) }],
    },
  } as unknown as DeviceSnapshot;
}
/** The house panel with three Cores listed: none of them in the device map (the install today: no Core reports), or each as `cores` says. */
function house(pool: number, reserve: number, o: PanelState & { cores?: CoreState } = {}): Record<string, DeviceSnapshot> {
  const slots = [1, 2, 3].map(CORE);
  return {
    [PANEL]: panel(PANEL, pool, reserve, slots, o),
    ...(o.cores != null ? Object.fromEntries(slots.map((sn) => [sn, core(sn, o.cores!)])) : {}),
  };
}

const alertsOf = (devices: Record<string, DeviceSnapshot>, grid: AlertGrid | undefined = liveGridBackstop(devices)): Alert[] => {
  resetOnScreenSocBandForTesting();
  return computeAlerts(devices, undefined, grid);
};
const below = (a: Alert[]): Alert | undefined => a.find((x) => x.id === 'shp2-below-reserve');
const near = (a: Alert[]): Alert | undefined => a.find((x) => x.id === 'shp2-near-reserve');

/** The plan's write of 23:00, read back a minute later, two hours ago: the record as index.ts keeps it. */
function record(over: Partial<NightActuationState> = {}): NightActuationState {
  const now = Date.now();
  return {
    ...emptyActuationState(), day: '2026-12-28', targetPct: 50, priorReservePct: 16, attemptBaselinePct: 16,
    windowStartMs: now - 2 * HOUR, windowEndMs: now + 4 * HOUR,
    applyAttemptedAtMs: now - 2 * HOUR, appliedAtMs: now - 2 * HOUR, applyVerifiedAtMs: now - 2 * HOUR + MIN, ...over,
  };
}
/** What index.ts publishes of a record to the alert engine: the posture (effectiveArbitragePosture) and the hold. */
function publish(s: NightActuationState, liveReserve: number | null = null): void {
  setReserveArbitrageRaised(isReserveArbitrageRaised(s) || isRevertSettling(s, liveReserve, Date.now()));
  setChargeWriteHold(chargeWriteHold(s));
}

const RAISED_TITLE = 'Backup at or below raised reserve';
const NOW_CLAUSE = 'The panel reports the grid connected; the grid is not measured carrying the house now.';
const ENV = ['GRID_PRESENCE_ENTITY', 'GRID_AVAILABLE', 'GRID_FLOOR_SLACK_PCT'] as const;
const savedEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
beforeEach(() => {
  resetReserveArbitrageRaised();
  resetChargeWriteHold();
  for (const k of ENV) delete process.env[k];
});
after(() => { for (const k of ENV) { if (savedEnv[k] == null) delete process.env[k]; else process.env[k] = savedEnv[k]; } });

/* ── 1. the state that changes ─────────────────────────────────────────────────────────── */

test('★★★ the reading after the raise, before an import is measured: pool 19 % over an owner floor of 16 % is a warning and not the critical', () => {
  const d = house(19, 50);
  const g = liveGridBackstop(d);
  assert.deepEqual([g.present, g.backstopping, g.shp2GridConnected, g.okUndisputed], [true, false, true, true], 'control: Grid OK on a fresh answer, no import, "not backstopping"');
  publish(record());
  const a = below(alertsOf(d))!;
  assert.deepEqual([a.severity, a.title, a.priority], ['warning', RAISED_TITLE, undefined]);
  assert.equal(a.detail, `Backup pool 19% is at or under the 50% reserve, which the night-charge plan raised from 16%, and within 10 points of that 16%. ${NOW_CLAUSE}`);
  publish(emptyActuationState());
  const b = below(alertsOf(d))!;
  assert.deepEqual([b.severity, b.title, b.detail], ['critical', 'Backup at or below reserve', 'Backup pool 19% is at or under the 50% reserve floor.'],
    'with no write of ours 50 % is a floor somebody set, and this is the critical');
});

test('★★★ the steps are measured from the OWNER floor, each edge on its side', () => {
  publish(record());
  const at = (pool: number): string => below(alertsOf(house(pool, 50)))!.severity;
  assert.deepEqual([50, 49, 27, 26].map(at), ['info', 'info', 'info', 'info'], '26 = 16 + 10 is clear of the owner floor');
  assert.deepEqual([25, 20, 17].map(at), ['warning', 'warning', 'warning'], 'inside the band');
  assert.deepEqual([16, 15, 5].map(at), ['critical', 'critical', 'critical'], '★ at or under the owner floor: the critical, as it always was');
  assert.deepEqual([26.4, 25.9, 16.4, 15.9].map(at), ['info', 'warning', 'warning', 'critical'], 'a fraction is compared as it is, not rounded to either side');
  assert.equal(below(alertsOf(house(49, 50)))!.detail,
    `Backup pool 49% is at or under the 50% reserve, which the night-charge plan raised from 16%. ${NOW_CLAUSE}`);
  assert.equal(below(alertsOf(house(16, 50)))!.detail, 'Backup pool 16% is at or under the 50% reserve floor.');
  assert.equal(RESERVE_NEAR_BAND_PCT, 10);
  // The band is the "approaching reserve" card's own: over a reserve of 16 that nobody raised, 25 % is approaching it and 26 % is not.
  publish(emptyActuationState());
  const approaching = (pool: number): boolean => alertsOf(house(pool, 16)).some((x) => x.id === 'shp2-near-reserve');
  assert.deepEqual([25, 26].map(approaching), [true, false]);
});

test('★★★ the point just over the raise is no louder than the raise itself, and its card names both reserves', () => {
  publish(record());
  const at = (pool: number): (string | undefined)[] => { const a = alertsOf(house(pool, 50)); return [below(a)?.severity, near(a)?.severity]; };
  assert.deepEqual([49, 50, 51, 52, 59, 60].map(at), [['info', undefined], ['info', undefined], [undefined, 'info'], [undefined, 'info'], [undefined, 'info'], [undefined, undefined]]);
  const a = near(alertsOf(house(51, 50)))!;
  assert.deepEqual([a.title, a.detail], ['Backup approaching reserve', 'Backup pool 51% is close to the 50% reserve, which the night-charge plan raised from 16%. The panel reports the grid connected.']);
  assert.equal(liveGridBackstop(house(51, 50)).backstopping, false, 'control: the resolver counts 51 % as the floor');
  // The band is measured from the owner floor, each edge on its side.
  const kept = (prior: number): string => { publish(record({ priorReservePct: prior, attemptBaselinePct: prior })); return near(alertsOf(house(51, 50)))!.severity; };
  assert.deepEqual([41, 42, 45].map(kept), ['info', 'warning', 'warning'], '51 = 41 + 10 is clear of it');
  publish(record({ priorReservePct: 45, attemptBaselinePct: 45 }));
  assert.equal(near(alertsOf(house(51, 50)))!.detail, 'Backup pool 51% is close to the 50% reserve floor.', 'near the owner floor: the warning of v1.225.0, word for word');
  publish(emptyActuationState());
  const b = near(alertsOf(house(51, 50)))!;
  assert.deepEqual([b.severity, b.detail], ['warning', 'Backup pool 51% is close to the 50% reserve floor.'], 'with no write of ours 50 % is a floor somebody set');
});

test('★★ what the card says of the grid holds for a trickle on the main too: under the import threshold it is a flow, and not one that carries the house', () => {
  publish(record());
  for (const gridWatt of [0, 1, 12, 24]) {
    const d = house(40, 50, { gridWatt });
    assert.equal(liveGridBackstop(d).importLive, false, `control: ${gridWatt} W is no measured import`);
    assert.deepEqual([below(alertsOf(d))!.severity, below(alertsOf(d))!.detail.endsWith(NOW_CLAUSE)], ['info', true], `${gridWatt} W`);
  }
  const importing = below(alertsOf(house(40, 50, { gridWatt: 25 })))!;
  assert.deepEqual([importing.severity, importing.title], ['info', 'Backup filling to arbitrage reserve'], 'from 25 W on it is an import, and the card of the charge window');
});

/* ── 2. what "reads Grid OK now, and nothing disputes it" is ─────────────────────────────── */

test('★★★ okUndisputed: a current Grid OK of the panel with nothing against it, and nothing else', () => {
  const ok = (o: PanelState & { cores?: CoreState }): boolean => liveGridBackstop(house(40, 50, o)).okUndisputed;
  assert.equal(ok({}), true);
  assert.equal(ok({ gridWatt: 15_500 }), true, 'with a measured import too: it says the grid is there');
  assert.equal(ok({ cores: { outW: 0 } }), true, 'the Cores report, and nothing flows');
  // The panel's own word
  assert.equal(ok({ gridConnected: false }), false, 'grid not detected');
  assert.equal(ok({ gridConnected: null }), false, 'an answer without the word');
  // A panel that is not being read, in each of the ways the store knows
  assert.equal(ok({ quotaAgeMs: 20 * MIN }), false, 'no answer for 20 minutes');
  assert.equal(ok({ replayedForMs: 6 * MIN }), false, 'the cloud repeats one answer');
  assert.equal(ok({ olderShownForMs: 10 * MIN }), false, 'the cloud went back to older answers, and the last new one is 10 minutes old');
  // The word itself: the answer is new, and the message with the word in it is not (uploadMark.test.ts has the store)
  assert.deepEqual([4 * MIN, 6 * MIN, 3 * HOUR, -6 * MIN].map((wordAgeMs) => ok({ wordAgeMs })), [true, false, false, false], '★ the pool moves beside a Grid OK of hours ago; one ahead of the clock says no more');
  assert.equal(ok({ wordAgeMs: null }), false, '★ an answer without an upload mark: nothing tells how old its word is');
  // Something else against it
  assert.equal(ok({ cores: { outW: 700 } }), false, '★ the Cores measure the pool draining at the held reserve');
  assert.equal(ok({ cores: { outW: 700, stream: false } }), true, 'the cloud\'s polled copy alone is no measurement: it goes on giving a pack\'s last non-zero reading after the grid has taken the house over');
  const by = (state: string, stale = false): boolean => resolveGridBackstop({
    devices: house(40, 50), gridEntity: { state } as never, gridEntityConfigured: true, gridAvailableFallback: false, gridEntityStale: stale, atReserveFloor: true,
  }).okUndisputed;
  assert.deepEqual([by('off'), by('on'), by('unavailable'), by('off', true)], [false, true, true, true], '★ a presence sensor that reads off disputes it; one that is not read says nothing');
  process.env.GRID_AVAILABLE = 'true';
  assert.equal(ok({ quotaAgeMs: 20 * MIN }), false, 'a declared grid is no reading of the panel');
});

test('★★★ v1.228.0 goneNow: "no grid" in a message of now, and not in one that stands still beside a pool that moves', () => {
  const gone = (o: PanelState, last?: { connected: boolean; ageMs: number }): boolean => {
    const d = house(40, 50, { gridConnected: false, ...o });
    if (last != null) d[PANEL] = { ...d[PANEL], lastGridReading: { connected: last.connected, sta: last.connected ? 1 : 0, atMs: Date.now() - last.ageMs } } as DeviceSnapshot;
    const g = liveGridBackstop(d);
    if (g.goneNow) assert.equal(g.present, false);
    return g.goneNow;
  };
  assert.equal(gone({}), true, 'grid not detected, on an answer of the minute');
  assert.deepEqual([6 * MIN, 24 * MIN, 26 * MIN, 3 * HOUR, -26 * MIN].map((wordAgeMs) => gone({ wordAgeMs })), [true, true, false, false, false], '★ its message stands still for 19 minutes and more; after 25 the word may be one of an outage that is over');
  assert.equal(gone({ wordAgeMs: null }), false, 'without an upload mark nothing tells how old it is');
  assert.equal(gone({ wordAgeMs: null }, { connected: false, ageMs: 0 }), false, '★ …and the time of the answer it stands in is not its own');
  // The latest answer leaves the word out: the last one counts, as old as its message, however lately an answer that bore it came.
  assert.deepEqual([[false, 24], [false, 26], [true, 2]].map(([connected, min]) => gone({ gridConnected: null, wordAgeMs: (min as number) * MIN }, { connected: connected as boolean, ageMs: MIN })), [true, false, false]);
  assert.equal(gone({ gridConnected: null, wordAgeMs: null }, { connected: false, ageMs: 0 }), false);
  // A panel that is not being read says nothing of now, and a grid that is measured or said to be there is not gone.
  assert.equal(gone({ quotaAgeMs: 20 * MIN, wordAgeMs: MIN }), false);
  assert.equal(gone({ replayedForMs: 6 * MIN }), false);
  assert.equal(gone({ gridWatt: 15_500 }), false, 'an import at the main');
  assert.equal(gone({ gridConnected: true }), false);
  const by = (state: string, stale = false): boolean => resolveGridBackstop({
    devices: house(40, 50, { gridConnected: null }), gridEntity: { state } as never, gridEntityConfigured: true, gridAvailableFallback: false, gridEntityStale: stale, atReserveFloor: true,
  }).goneNow;
  assert.deepEqual([by('off'), by('on'), by('unavailable'), by('off', true)], [true, false, false, false], 'a presence sensor is read with every answer of Home Assistant: off is off now');
});

test('★★★ v1.228.0 goneNow is the house panel\'s: a second panel without a grid of its own holds no raise back', () => {
  const two = (house_: PanelState, garage: PanelState): boolean => liveGridBackstop({ ...house(40, 50, house_), [GARAGE]: panel(GARAGE, 90, 16, ['COREXXX00XXX0009'], garage) }).goneNow;
  assert.equal(two({ gridConnected: false }, { gridConnected: false }), true, 'control');
  // The house panel's message stands still (its Grid OK, or a "no grid" of an outage that is over), and the garage panel reports none in one of now: its feed is off.
  for (const wordAgeMs of [MIN, 30 * MIN]) assert.equal(two({ gridConnected: null, wordAgeMs }, { gridConnected: false }), false, `the house panel's word left out, ${wordAgeMs}`);
  assert.equal(two({ gridConnected: false, wordAgeMs: 30 * MIN }, { gridConnected: false }), false);
  assert.equal(two({ gridConnected: true }, { gridConnected: false }), false);
});

test('★★★ v1.228.0 by day: "filling" only where an import is measured; on the panel\'s word alone the card says what is read', () => {
  publish(record());
  setDaytimeRaiseSource(() => true);
  try {
    assert.equal(getDaytimeRaise(), true);
    const card = (pool: number, o: PanelState & { cores?: CoreState } = {}): string[] => { const a = below(alertsOf(house(pool, 50, o)))!; return [a.severity, a.title, a.detail]; };
    const read = (pool: number, says = 'reports'): string[] => ['info', RAISED_TITLE, `Backup pool ${pool}% is at or under the 50% reserve, which the night-charge plan raised from 16%. The panel ${says} the grid connected; the grid is not measured carrying the house now.`];
    // A dim noon: the battery has carried the house down to the reserve, and nothing comes from the grid yet.
    for (const pool of [50, 49, 48.6]) assert.deepEqual(card(pool), read(pool), `${pool}%`);
    assert.deepEqual(card(49, { cores: { outW: 700 } }), read(49, 'last reported'), 'the Cores measure what they give: a word that something disputes is told as the last one');
    assert.deepEqual(card(49, { wordAgeMs: 3 * HOUR }), read(49, 'last reported'), '★ "this is the charge window filling, not a shortfall", over a battery that falls');
    // With the main carrying the house it is the card of the charge window; and the band of the owner's floor is a warning by day too.
    assert.deepEqual(card(49, { gridWatt: 15_500 }).slice(0, 2), ['info', 'Backup filling to arbitrage reserve']);
    // Clearly under the raise the verdict turns, and the word has to be one of now, as at night.
    assert.deepEqual([card(48, { wordAgeMs: 3 * HOUR })[0], card(48)[0]], ['critical', 'info']);
    // A panel that is not being read says nothing of the grid.
    process.env.GRID_AVAILABLE = 'true';
    assert.deepEqual(card(49, { quotaAgeMs: 6 * MIN }).slice(0, 2), ['critical', 'Backup at or below reserve']);
  } finally { setDaytimeRaiseSource(() => false); }
  delete process.env.GRID_AVAILABLE;
  assert.deepEqual(below(alertsOf(house(49, 50, { wordAgeMs: 3 * HOUR })))!.severity, 'critical', 'control: the same reading under a raise of the night');
});

/* ── 3. every other state, against v1.225.0 word for word ─────────────────────────────────── */

/** The two cards of v1.225.0, from its source (alerts.ts at 04ae415c): at or below the reserve, and within ten points over it. */
function releasedNear(pool: number, reserve: number, grid: AlertGrid | undefined): object | null {
  if (pool <= reserve || pool >= reserve + 10) return null;
  const onGrid = grid?.backstopping === true;
  return {
    severity: onGrid ? 'info' : 'warning', priority: undefined, title: 'Backup approaching reserve',
    detail: onGrid
      ? `Backup pool ${pool}% is close to the ${reserve}% reserve floor — ${gridBackupClause(grid)}, no action needed (${grid?.reason ?? 'grid present'}).`
      : `Backup pool ${pool}% is close to the ${reserve}% reserve floor.`,
  };
}
function released(pool: number, reserve: number, raised: boolean, grid: AlertGrid | undefined): object | null {
  if (pool > reserve) return null;
  const onGrid = grid?.backstopping === true;
  return {
    severity: onGrid ? (raised ? 'info' : 'warning') : 'critical',
    priority: onGrid && !raised ? 'medium' : undefined,
    title: raised && onGrid ? 'Backup filling to arbitrage reserve' : onGrid ? 'Backup at reserve — on grid' : 'Backup at or below reserve',
    detail: raised && onGrid
      ? `Backup pool ${pool}% is under the ${reserve}% floor because the night-charge plan raised it — this is the charge window filling, not a shortfall. It clears when the plan reverts the floor.`
      : onGrid
        ? `Backup pool ${pool}% is at or under the ${reserve}% reserve floor — ${gridBackupClause(grid)}, no action needed (${grid?.reason ?? 'grid present'}).`
        : `Backup pool ${pool}% is at or under the ${reserve}% reserve floor.`,
  };
}
const shown = (a: Alert | undefined): object | null => (a == null ? null : { severity: a.severity, priority: a.priority, title: a.title, detail: a.detail });

const WORDS: Record<string, PanelState & { cores?: CoreState }> = {
  'Grid OK, no import': {},
  'import measured': { gridWatt: 15_500 },
  'grid not detected': { gridConnected: false },
  'no grid word in the answer': { gridConnected: null },
  'no answer for 20 min': { quotaAgeMs: 20 * MIN },
  'no answer for 20 min, last one not detected': { quotaAgeMs: 20 * MIN, gridConnected: false },
  'one answer repeated': { replayedForMs: 6 * MIN },
  'older answers served': { olderShownForMs: 10 * MIN },
  'Grid OK in a message of three hours ago, the pool of now': { wordAgeMs: 3 * HOUR },
  'Grid OK in an answer without an upload mark': { wordAgeMs: null },
  'an older "not detected" served again': { gridConnected: false, bodyOlder: true },
  'Cores report, nothing flows': { cores: { outW: 0 } },
  'Cores measure a drain': { cores: { outW: 700 } },
  'Cores: a drain in the polled copy alone': { cores: { outW: 700, stream: false } },
  'Cores listed online, their figures frozen': { cores: { outW: 0, frozen: true } },
};
/** Grid OK now, no import, and "not backstopping" only because a drain of the pool can be neither seen nor ruled out. */
const UNMEASURED = ['Grid OK, no import', 'Cores: a drain in the polled copy alone', 'Cores listed online, their figures frozen'];
/** Our own raise is what the panel reports (a foreign value seen once and gone again leaves it ours). */
const OURS = ['our raise 16 to 50', 'our raise 16 to 50, a reserve of somebody else seen once'];
const HOLDS: Record<string, () => NightActuationState> = {
  'no write': emptyActuationState,
  'our raise 16 to 50': () => record(),
  'our raise 16 to 50, a reserve of somebody else seen once': () => record({ foreignReservePct: 30, foreignSeenAtMs: Date.now() - MIN }),
  'our raise, settled as somebody else\'s': () => record({ foreignReservePct: 30, foreignSeenAtMs: Date.now() - 10 * MIN, foreignSettledAtMs: Date.now() - 4 * MIN }),
  'restore sent an hour ago and never read back': () => record({ windowEndMs: Date.now() - HOUR, revertedAtMs: Date.now() - HOUR }),
  'a write the cloud never confirmed': () => record({ appliedAtMs: null, applyVerifiedAtMs: null, applyAttemptedAtMs: Date.now() - MIN }),
  'a night the panel granted only in part, 45 of 50': () => record({ targetPct: 45, requestedPct: 50 }),
};

test('★★★ every other state reads as it did in v1.225.0: panel, Cores, declared grid, whose reserve it is', () => {
  let changed = 0, same = 0;
  const changedWhere = new Set<string>();
  for (const declared of [false, true]) {
    if (declared) process.env.GRID_AVAILABLE = 'true'; else delete process.env.GRID_AVAILABLE;
    for (const [word, w] of Object.entries(WORDS)) for (const [holdName, make] of Object.entries(HOLDS)) for (const reserve of [16, 30, 45, 50]) for (const pool of [5, 16, 17, 25, 26, 40, 49, 50, 51, 52, 59]) {
      const s = make();
      publish(s);
      const d = house(pool, reserve, w);
      const grid = liveGridBackstop(d);
      const cards = alertsOf(d, grid);
      const now = [shown(below(cards)), shown(near(cards))];
      const was = [released(pool, reserve, isReserveArbitrageRaised(s), grid), releasedNear(pool, reserve, grid)];
      const where = `${word} | ${holdName} | reserve ${reserve} | pool ${pool} | declared ${declared}`;
      if (JSON.stringify(now) === JSON.stringify(was)) { same++; continue; }
      changed++;
      changedWhere.add(`${word} | ${holdName} | reserve ${reserve}`);
      assert.ok(pool > 16 && pool <= 51, `${where}: changed outside the span between the owner floor and the point over the raise`);
      if (pool === 51) {
        assert.deepEqual(was, [null, { severity: 'warning', priority: undefined, title: 'Backup approaching reserve', detail: 'Backup pool 51% is close to the 50% reserve floor.' }], `${where}: only the warning is taken back`);
        assert.deepEqual([now[0], (now[1] as { severity: string }).severity], [null, 'info'], where);
        continue;
      }
      assert.deepEqual(was, [{ severity: 'critical', priority: undefined, title: 'Backup at or below reserve', detail: `Backup pool ${pool}% is at or under the ${reserve}% reserve floor.` }, null], `${where}: only the critical is taken back`);
      assert.deepEqual([(now[0] as { title: string }).title, now[1]], [RAISED_TITLE, null], where);
    }
  }
  assert.deepEqual([...changedWhere].sort(), UNMEASURED.flatMap((w) => OURS.map((h) => `${w} | ${h} | reserve 50`)).sort(), 'Grid OK now with no import, and our own raise as the panel\'s reserve');
  const levels = 7; // 17, 25, 26, 40, 49, 50: above the owner floor, at or under the raise; and 51, the point over it
  assert.equal(changed, 2 * UNMEASURED.length * OURS.length * levels, 'each of them at every level between the two floors, with a declared grid and without');
  assert.equal(same + changed, 2 * Object.keys(WORDS).length * Object.keys(HOLDS).length * 4 * 11);
  assert.equal(same + changed, 9240, 'the count the release notes give');
});

test('★★★ in the readings that change, the raise never makes the reserve story quieter than the same house without it', () => {
  // The twin: the same pool, panel and Cores, with the reserve at the owner's 16 % and no write of ours. Every card that speaks of the pool's level counts.
  // (Where the grid counts as carrying the house, by a measured import or with every Core reporting and at rest, the card under a raise is the charge window's own, "filling", at every level: v1.113.0, not touched here.)
  const RANK = { critical: 3, warning: 2, info: 1 } as const;
  const loudest = (d: Record<string, DeviceSnapshot>): number =>
    Math.max(0, ...alertsOf(d).filter((x) => x.id === 'shp2-below-reserve' || x.id === 'shp2-near-reserve' || x.id.startsWith('backup-soc-')).map((x) => RANK[x.severity]));
  const seen = new Set<string>();
  for (const declared of [false, true]) {
    if (declared) process.env.GRID_AVAILABLE = 'true'; else delete process.env.GRID_AVAILABLE;
    for (const word of UNMEASURED) for (let pool = 1; pool <= 70; pool++) {
      publish(record());
      const raised = loudest(house(pool, 50, WORDS[word]));
      publish(emptyActuationState());
      const twin = loudest(house(pool, 16, WORDS[word]));
      seen.add(`${raised} ${twin}`);
      assert.ok(raised >= twin, `${word}, pool ${pool}, declared ${declared}: ${raised} with the raise, ${twin} without`);
    }
  }
  assert.deepEqual([...seen].sort(), ['0 0', '1 0', '1 1', '2 1', '2 2', '3 3'], 'and the walk meets each step: the critical at the owner floor, the warning over it, the notice');
});

test('★★★ nor for another floor of the owner\'s, nor on the way up: where the level card would be a warning, the reserve\'s card is one', () => {
  // The level card gives way within ten points of the reserve that the panel reports: under the raise, at every level up to 60 %.
  const RANK = { critical: 3, warning: 2, info: 1 } as const;
  const loudest = (pool: number, reserve: number, from: number | null, w: (typeof WORDS)[string]): number => {
    resetOnScreenSocBandForTesting();
    const of = (p: number): Alert[] => { const d = house(p, reserve, w); return computeAlerts(d, undefined, liveGridBackstop(d)); };
    if (from != null) of(from); // the level card holds its band for two points on the way up
    return Math.max(0, ...of(pool).filter((x) => x.id === 'shp2-below-reserve' || x.id === 'shp2-near-reserve' || x.id.startsWith('backup-soc-')).map((x) => RANK[x.severity]));
  };
  let warnedByLevel = 0;
  for (const word of UNMEASURED) for (const owner of [10, 11, 12, 13, 16, 20, 30, 45]) for (const up of [false, true]) for (let pool = 1; pool <= 70; pool += 0.5) {
    const from = up ? pool - 2 : null;
    publish(record({ priorReservePct: owner, attemptBaselinePct: owner }));
    const raised = loudest(pool, 50, from, WORDS[word]!);
    publish(emptyActuationState());
    const twin = loudest(pool, owner, from, WORDS[word]!);
    assert.ok(raised >= twin, `${word}, owner ${owner}, pool ${pool}${up ? ' on the way up' : ''}: ${raised} with the raise, ${twin} without`);
    if (twin === 2 && pool >= owner + RESERVE_NEAR_BAND_PCT) warnedByLevel++;
  }
  assert.ok(warnedByLevel > 0, 'the walk meets the level card\'s own warning clear of the owner\'s floor');
  publish(record({ priorReservePct: 10, attemptBaselinePct: 10 }));
  const card = (pool: number): Array<string | undefined> => { const a = below(alertsOf(house(pool, 50)))!; return [a.severity, a.detail]; };
  const says = (pool: number, more: string): string => `Backup pool ${pool}% is at or under the 50% reserve, which the night-charge plan raised from 10%${more}. ${NOW_CLAUSE}`;
  assert.deepEqual([19, 20, 22, 22.5, 23].map(card), [
    ['warning', says(19, ', and within 10 points of that 10%')], ['warning', says(20, ', and at or below the 20% medium-priority threshold')],
    ['warning', says(22, ', and near the 20% medium-priority threshold')], ['info', says(22.5, '')], ['info', says(23, '')],
  ], '★ 20 % over a floor of 10 is low in itself, and the card says why it is a warning');
});

test('★★ just over a raise that is itself low: the level card\'s warning is this card\'s there too', () => {
  // Raised from 10 to 20 (a small lift): 21 % is clear of the owner's floor by eleven points, and on the level ladder's 20 % band.
  publish(record({ targetPct: 20, priorReservePct: 10, attemptBaselinePct: 10 }));
  assert.deepEqual([21, 21.5, 22, 29].map((pool) => near(alertsOf(house(pool, 20)))?.severity), ['warning', 'warning', 'info', 'info'], 'from 22 on the grid counts by the panel\'s word alone (GRID_FLOOR_SLACK_PCT): v1.225.0');
  assert.equal(near(alertsOf(house(21, 20)))!.detail, 'Backup pool 21% is close to the 20% reserve floor.');
});

test('★★★ a reserve of 30 % set by somebody else during the hold is that person\'s floor: the critical at 28 %, with the text of v1.225.0', () => {
  publish(record({ foreignReservePct: 30, foreignSeenAtMs: Date.now() - MIN }));
  const a = below(alertsOf(house(28, 30)))!;
  assert.deepEqual([a.severity, a.detail], ['critical', 'Backup pool 28% is at or under the 30% reserve floor.'], 'the plan raised the reserve to 50, not to 30');
});

test('★★ the level card does not read the hold: the same with and without it', () => {
  const others = (d: Record<string, DeviceSnapshot>): Alert[] => alertsOf(d).filter((x) => x.id.startsWith('backup-soc-'));
  for (const w of Object.values(WORDS)) for (const pool of [15, 25, 40, 50, 51, 55, 60]) {
    publish(record());
    const held = others(house(pool, 50, w));
    publish(emptyActuationState());
    assert.deepEqual(held, others(house(pool, 50, w)), `pool ${pool} ${JSON.stringify(w)}`);
  }
});

/* ── 4. two panels ─────────────────────────────────────────────────────────────────────── */

test('★★★ a second panel that reports no grid disputes the house panel\'s Grid OK', () => {
  publish(record());
  const at = (garage: PanelState): Alert => {
    const d = { ...house(40, 50), [GARAGE]: panel(GARAGE, 90, 16, ['COREXXX00XXX0009'], garage) };
    return below(computeAlerts(d, undefined, liveGridBackstop(d), (sn) => livePoolGridBackstop(d, sn)))!; // as alertMonitor calls it
  };
  assert.equal(at({}).severity, 'info', 'control: both read Grid OK');
  assert.equal(at({ gridConnected: false }).severity, 'critical');
  assert.equal(at({ gridConnected: false, quotaAgeMs: 20 * MIN }).severity, 'critical', 'its last word, though it is no longer read');
  // One pool on a measured import, the house's own without one: the plant's verdict is then made of two (liveGridBackstop), and the
  // panels' words come through it as they were read.
  assert.equal(at({ gridWatt: 15_500 }).severity, 'info', 'the garage panel imports and reads Grid OK');
  assert.equal(at({ gridWatt: 15_500, gridConnected: null }).severity, 'info', 'it imports, and its answer has no grid word: nothing said against the house panel\'s');
  assert.equal(at({ gridWatt: 15_500, gridConnected: false }).severity, 'critical', 'its meter still shows the import while it reports no grid: the word stands against it');
  // The house panel's own word is three hours old, and the garage panel's is one of now: that one says nothing of the house's pool.
  const old = { ...house(40, 50, { wordAgeMs: 3 * HOUR }), [GARAGE]: panel(GARAGE, 90, 16, ['COREXXX00XXX0009'], {}) };
  assert.deepEqual([liveGridBackstop(old).okUndisputed, livePoolGridBackstop(old, PANEL).okUndisputed], [true, false], 'control: the plant\'s verdict has a word of now, the pool\'s own has none');
  assert.equal(below(computeAlerts(old, undefined, liveGridBackstop(old), (sn) => livePoolGridBackstop(old, sn)))!.severity, 'critical');
  // Each verdict on its own is not enough, whichever of the two says it (hand-made).
  const d = house(40, 50);
  const yes: AlertGrid = { present: true, backstopping: false, okUndisputed: true };
  const no: AlertGrid = { present: true, backstopping: false, okUndisputed: false };
  const by = (plant: AlertGrid, own: AlertGrid): string => below(computeAlerts(d, undefined, plant, () => own))!.severity;
  assert.deepEqual([by(yes, yes), by(yes, no), by(no, yes)], ['info', 'critical', 'critical']);
  const silent: AlertGrid = { present: true, backstopping: false }; // the field is missing: no answer, not a yes
  assert.deepEqual([by(yes, silent), by(silent, yes)], ['critical', 'critical']);
});

test('★★ a verdict without the field keeps the critical: a missing answer is never read as "undisputed" (hand-made verdicts)', () => {
  publish(record());
  const d = house(40, 50);
  assert.equal(below(alertsOf(d, { present: true, backstopping: false, okUndisputed: true }))!.severity, 'info', 'control');
  for (const grid of [{ present: true, backstopping: false }, { present: true, backstopping: false, okUndisputed: undefined }, { backstopping: false }] as AlertGrid[]) {
    assert.equal(below(alertsOf(d, grid))!.severity, 'critical', JSON.stringify(grid));
  }
  assert.equal(below(computeAlerts(d, undefined, undefined))!.severity, 'critical', 'no verdict at all');
});

/* ── 5. whose reserve it is ────────────────────────────────────────────────────────────── */

test('ownRaiseFloorPct: the floor from before our raise, while the panel reports that raise', () => {
  const h = chargeWriteHold(record())!;
  assert.equal(ownRaiseFloorPct(50, h), 16);
  assert.equal(ownRaiseFloorPct(50, null), null, 'no hold on record');
  assert.deepEqual([30, 45, 51].map((v) => ownRaiseFloorPct(v, h)), [null, null, null], 'a reserve that is not the one written');
  assert.equal(ownRaiseFloorPct(16, h), null, 'before the panel has taken the raise, and after the restore');
  assert.equal(ownRaiseFloorPct(12, h), null, 'a reserve under the owner\'s own');
  // A night the panel granted only in part: a value set by hand inside what the night asked for reads as the raise there (readsOwnRaise), so none does here.
  const partly = chargeWriteHold(record({ targetPct: 45, requestedPct: 50 }))!;
  assert.equal(partly.requestedPct, 50, 'control: the hold says that the night was granted in part');
  assert.deepEqual([20, 45, 48, 50, 51].map((v) => ownRaiseFloorPct(v, partly)), [null, null, null, null, null]);
  // A write that LOWERED the reserve (a prior above the target) raised nothing.
  assert.equal(ownRaiseFloorPct(20, chargeWriteHold(record({ targetPct: 20, priorReservePct: 40, attemptBaselinePct: 40 }))), null);
});

test('★★★ a posture without a hold on record, and a hold past its posture, both keep the critical', () => {
  setReserveArbitrageRaised(true); // the posture alone: nothing says what the reserve was raised from
  assert.equal(below(alertsOf(house(40, 50)))!.severity, 'critical');
  resetReserveArbitrageRaised();
  setChargeWriteHold(chargeWriteHold(record())); // the hold alone: a restore that did not take, past its settling
  assert.equal(below(alertsOf(house(40, 50)))!.severity, 'critical');
});

test('★★★ the raise is ours until the panel has read the restore back: while a restore is overdue, and in the minutes after it was sent', () => {
  const d = house(40, 50);
  const level = (s: NightActuationState): string => { publish(s, 50); return below(alertsOf(d))!.severity; };
  const now = Date.now();
  assert.equal(level(record({ windowEndMs: now - 2 * HOUR })), 'info', 'the window closed two hours ago and the cloud has taken no restore: 50 % is still the plan\'s');
  assert.equal(level(record({ windowEndMs: now - MIN, revertedAtMs: now - MIN })), 'info', 'sent a minute ago, and the panel still reports the old value');
  assert.equal(level(record({ windowEndMs: now - 6 * MIN, revertedAtMs: now - 6 * MIN })), 'critical', 'not taken after five minutes: the reserve is stuck, and the alarm stands at what the panel reads');
});

/* ── 6. the wiring ─────────────────────────────────────────────────────────────────────── */

test('the monitor hands the reserve alarm the resolver\'s whole verdict, plant and pool', () => {
  const monitor = readFileSync(new URL('../src/alertMonitor.ts', import.meta.url), 'utf8');
  assert.ok(monitor.includes('    const grid = liveGridBackstop(snap.devices);\n'));
  assert.ok(monitor.includes('      ...computeAlerts(snap.devices, connectivity, grid,\n        shp2Panels(snap.devices).sns.length > 1 ? (sn: string) => livePoolGridBackstop(snap.devices, sn) : undefined),'));
});
