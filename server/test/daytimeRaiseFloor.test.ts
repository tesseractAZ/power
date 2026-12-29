/**
 * v1.228.0 — THE GRID'S VERDICT OVER A RESERVE THAT A DAYTIME CHARGE HOLDS RAISED (gridState.ts floorLevelPct).
 *
 * At a pool's reserve floor a grid that shows no current is not believed: the panel hands the house to the grid there, so no current means no grid. The
 * floor counts from a point and a half above the reserve, as the early warning. Over a reserve of 50 % that a daytime charge holds, the battery carries the
 * house by design until the pool has come down to it: on a dim noon that is an hour with a grid that is there and no current from it, and for all of that
 * hour the runway was spoken, a warning went out and the lighting turned amber; with the Cores reporting, "Backup at or below reserve" was a critical.
 *
 * What must not be lost: a grid that is gone while the panel's word for it is stuck. Clearly under a raised reserve a pool that gives is one the
 * grid does not carry, and it is said there, long before the owner's own floor. And of a panel that is not being read, or whose last word is no Grid OK,
 * nothing is known: there the level is the ordinary one.
 *
 * The verdict is the resolver's own, on a made-up plant whose Cores do not report (as this one's do not) and on one whose Cores do.
 */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { liveGridBackstop, livePoolGridBackstop } from '../src/gridState.js';
import {
  getDaytimeRaise, resetOwnerReserveFloorPct, resetReserveArbitrageRaised, setDaytimeRaiseSource, setOwnerReserveFloorPct, setReserveArbitrageRaised,
} from '../src/nightChargeActuator.js';

const now = () => Date.now();
const FULL_WH = 92_000;
/** The panel, its pool at `pct` over `reserve`, Grid OK, and `mainW` through the main line. */
const panel = (pct: number, reserve: number, mainW = 0, sn = 'PANELA', cores = ['COREA', 'COREB']): any => ({
  sn, deviceName: sn, online: true, productName: 'Smart Home Panel 2', lastQuotaAtMs: now() - 20_000, gridWordAtMs: now() - 20_000,
  projection: {
    kind: 'shp2', chargeWattPower: 0, gridWatt: mainW, gridConnected: true, circuits: [], backupFullCapWh: FULL_WH, backupRemainWh: (FULL_WH * pct) / 100, backupReserveSoc: reserve,
    sources: cores.map((c, i) => ({ slot: i + 1, sn: c, isConnected: true })),
  },
});
const core = (sn: string, outW: number): any => ({
  sn, online: true, productName: 'Delta Pro Ultra', lastTelemetryAtMs: now() - 10_000, contentChangedAtMs: now() - 10_000,
  projection: { kind: 'dpu', acInWatts: 0, packs: [{ inputWatts: 0, outputWatts: outW }] },
});
const fleet = (...d: any[]): any => Object.fromEntries(d.map((x) => [x.sn, x]));

type Raise = 'day' | 'night' | null;
function raise(kind: Raise, ownersPct = 16): void {
  setReserveArbitrageRaised(kind != null);
  setDaytimeRaiseSource(() => kind === 'day');
  setOwnerReserveFloorPct(ownersPct);
}
afterEach(() => { resetReserveArbitrageRaised(); resetOwnerReserveFloorPct(); setDaytimeRaiseSource(() => false); });

test('★★★ over the raised reserve of a daytime charge the battery carries the house by design: no current at the main says nothing of the grid', () => {
  raise('day');
  assert.equal(getDaytimeRaise(), true);
  for (const pct of [55, 51.5, 51.3, 50.2, 50, 49.2, 48.6]) {
    assert.equal(liveGridBackstop(fleet(panel(pct, 50))).backstopping, true, `${pct}%, no Core reporting`);
    assert.equal(liveGridBackstop(fleet(panel(pct, 50), core('COREA', 700), core('COREB', 700))).backstopping, true, `${pct}%, the Cores measure what they give`);
  }
});

test('★★★ clearly under it a pool that shows no current is one the grid does not carry, whatever the panel says of the grid', () => {
  raise('day');
  for (const pct of [48.5, 45, 30, 16]) {
    const g = liveGridBackstop(fleet(panel(pct, 50)));
    assert.deepEqual([g.present, g.backstopping], [true, false], `${pct}%`);
    assert.equal(liveGridBackstop(fleet(panel(pct, 50), core('COREA', 700), core('COREB', 700))).backstopping, false, `${pct}%, the Cores reporting`);
    // The charge itself: the main carries it.
    assert.equal(liveGridBackstop(fleet(panel(pct, 50, 18_500))).backstopping, true, `${pct}%, charging`);
  }
});

test('★★★ every other reserve keeps its level: an overnight raise, one the owner has set, and the value it goes back to', () => {
  for (const [kind, reserve] of [['night', 50], [null, 50], [null, 16]] as const) {
    raise(kind);
    assert.equal(getDaytimeRaise(), false);
    assert.equal(liveGridBackstop(fleet(panel(reserve + 1.6, reserve))).backstopping, true, `${kind} ${reserve}`);
    assert.equal(liveGridBackstop(fleet(panel(reserve + 1.4, reserve))).backstopping, false, `${kind} ${reserve}`);
  }
  // The record is a daytime charge's, and its reserve is not raised (yet, or any more).
  setReserveArbitrageRaised(false); setDaytimeRaiseSource(() => true);
  assert.equal(getDaytimeRaise(), false);
  assert.equal(liveGridBackstop(fleet(panel(17.4, 16))).backstopping, false);
});

test('★★★ on the word of a panel that is being read, and whose last word is Grid OK, however long that message stands still', () => {
  raise('day');
  const saved = process.env.GRID_AVAILABLE;
  process.env.GRID_AVAILABLE = 'true'; // a declared grid: the one that speaks where the panel's own word does not
  try {
    const at = (o: object, pct = 50): boolean => liveGridBackstop(fleet({ ...panel(pct, 50), ...o })).backstopping;
    assert.deepEqual([at({ gridWordAtMs: now() - 40 * 60_000 }), at({ gridWordAtMs: now() - 3 * 3_600_000 }), at({ gridWordAtMs: undefined })], [true, true, true],
      'its message stands still for more than half an hour with the grid there: a level by its age would sound an alarm on a day in order');
    // Not read: the cloud repeats one answer, or none has come. The declaration alone does not lower the level.
    assert.equal(at({ lastQuotaAtMs: now() - 6 * 60_000 }), false);
    assert.equal(at({ online: false }), false);
    assert.equal(at({ lastQuotaAtMs: now() - 6 * 60_000 }, 51.6), true, 'the ordinary level, a point and a half above the reserve');
    // The answer leaves the word out: the last one that bore it.
    const without = { projection: { ...panel(50, 50).projection, gridConnected: null } };
    assert.equal(at({ ...without, lastGridReading: { connected: true, sta: 1, atMs: now() - 3 * 60_000 } }), true);
    assert.equal(at({ ...without, lastGridReading: { connected: false, sta: 0, atMs: now() - 3 * 60_000 } }), false);
    assert.equal(at(without), false, 'and with no word at all nothing is known of the grid');
  } finally { if (saved == null) delete process.env.GRID_AVAILABLE; else process.env.GRID_AVAILABLE = saved; }
});

test('★★ a raise of a few points never takes the level under the owner\'s own', () => {
  raise('day', 16);
  assert.equal(liveGridBackstop(fleet(panel(17.4, 17))).backstopping, false, 'the owner\'s floor and its slack: 17.5%');
  assert.equal(liveGridBackstop(fleet(panel(17.6, 17))).backstopping, true);
  assert.equal(liveGridBackstop(fleet(panel(18.4, 20))).backstopping, false, 'a point and a half under the raise');
  assert.equal(liveGridBackstop(fleet(panel(18.6, 20))).backstopping, true);
});

test('★★ the pool as its Cores read it goes by the same level; another panel\'s reserve is its owner\'s', () => {
  raise('day');
  const house = panel(60, 50);
  assert.equal(livePoolGridBackstop(fleet(house), 'PANELA', 49).backstopping, true);
  assert.equal(livePoolGridBackstop(fleet(house), 'PANELA', 48).backstopping, false);
  const other = panel(51, 50, 0, 'PANELB', ['COREC']);
  assert.equal(livePoolGridBackstop(fleet(panel(51, 50), other), 'PANELA').backstopping, true);
  assert.equal(livePoolGridBackstop(fleet(panel(51, 50), other), 'PANELB').backstopping, false, 'its map holds that panel alone, and it is not the house panel for that');
  assert.equal(liveGridBackstop(fleet(panel(51, 50), other)).backstopping, false, 'nor is the plant backstopped then');
  // With current through the house panel the plant as a whole has its grid, and each pool is asked for itself.
  const fed = liveGridBackstop(fleet(panel(51, 50, 1_500), other));
  assert.equal(fed.backstopping, false, 'the other pool stands at its owner\'s reserve, and no current of its own says that the grid carries it');
  assert.match(fed.reason, /^PANELB: /);
  assert.equal(liveGridBackstop(fleet(panel(51, 50), panel(80, 50, 0, 'PANELB', ['COREC']))).backstopping, true, 'and well above its own it is no hindrance');
});
