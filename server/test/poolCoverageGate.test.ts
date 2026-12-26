import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SPARE_DPU_SNS, homeCoreCoverage } from '../src/shp2Membership.js';
import { resolveGridBackstop, liveGridBackstop, livePoolGridBackstop } from '../src/gridState.js';

/* ===================================================================
 * v1.3.0 (audit rank 3) — the pool-discharge floor guard was blind to a wedged Core.
 *
 * `aggregateFleetFlow.fleetBatteryNet` sums only DPUs that are BOTH cloud-online and
 * SHP2-connected. A home Core that is cloud-wedged — a documented recurring event on this
 * fleet — drops out of the sum while it keeps physically discharging. The v0.98.0 guard
 * then read "net < 50 W, so the pool is not draining" and handed a stale/declared grid the
 * at-floor downgrade it exists to withhold, muting a real emergency.
 *
 * We can PROVE discharge from a partial sum. We can never DISPROVE it. So an incomplete
 * roster resolves toward "discharging" — the direction that keeps the alarm audible.
 * =================================================================== */

const [SPARE_CORE_4] = [...SPARE_DPU_SNS] as [string];
// Read from the literal rather than restated here.

function dpu(sn: string, online: boolean, packNetW = 0): any {
  return {
    sn, online, productName: 'Delta Pro Ultra', lastTelemetryAtMs: Date.now() - 10_000, contentChangedAtMs: Date.now() - 10_000, // v1.179.0 / v1.181.0
    projection: { kind: 'dpu', acInWatts: 0, packs: [{ inputWatts: packNetW < 0 ? -packNetW : 0, outputWatts: packNetW > 0 ? packNetW : 0 }] },
  };
}
/** sources carry isConnected, as the real SHP2 projection does (unlike older fixtures). */
function shp2(connectedSns: string[], gridConnected: boolean | null = true, online = true): any {
  return {
    sn: 'SHP2', online, productName: 'Smart Home Panel 2',
    lastQuotaAtMs: Date.now() - 20_000, // v1.179.0 — a fresh readback
    projection: {
      kind: 'shp2', chargeWattPower: 0, gridWatt: 0, gridConnected, circuits: [],
      sources: connectedSns.map((sn, i) => ({ slot: i + 1, sn, isConnected: true })),
    },
  };
}
const fleet = (...devs: any[]) => Object.fromEntries(devs.map((d) => [d.sn, d]));
const NO_DECL = { gridEntityConfigured: false, gridAvailableFallback: false, entityPresent: null } as any;

/* ── coverage ─────────────────────────────────────────────────────── */

test('coverage is complete when every SHP2-connected Core is reporting', () => {
  const f = fleet(shp2(['A', 'B', 'C']), dpu('A', true), dpu('B', true), dpu('C', true));
  assert.deepEqual(homeCoreCoverage(f), { connected: 3, reporting: 3, complete: true });
});

test('a cloud-wedged home Core makes coverage INCOMPLETE', () => {
  const f = fleet(shp2(['A', 'B', 'C']), dpu('A', true), dpu('B', true), dpu('C', false));
  assert.deepEqual(homeCoreCoverage(f), { connected: 3, reporting: 2, complete: false });
});

test('with no SHP2 roster we fall back to non-spare DPUs — and still notice an offline one', () => {
  // A cloud-offline SHP2 can lose sources[].isConnected. The roster path would then see an
  // EMPTY set and miss the wedged Core entirely; the spare-aware fallback still catches it.
  const f = fleet(dpu('A', true), dpu('B', false));
  assert.deepEqual(homeCoreCoverage(f), { connected: 2, reporting: 1, complete: false });
});

test('an offline BENCH SPARE never makes coverage incomplete', () => {
  const f = fleet(dpu('A', true), dpu(SPARE_CORE_4, false));
  assert.deepEqual(homeCoreCoverage(f), { connected: 1, reporting: 1, complete: true });
});

test('no home Cores at all → nothing to observe, coverage is vacuously complete', () => {
  // There is no pool, so there is no pool drain we are failing to see. This is NOT the
  // "empty set looks fine" trap: the subjects are absent, not the observations.
  assert.deepEqual(homeCoreCoverage(fleet(shp2([]))), { connected: 0, reporting: 0, complete: true });
});

/* ── the guard ────────────────────────────────────────────────────── */

test('gridSta=OK at the floor with ALL Cores reporting and packs idle → still backstopping', () => {
  const g = resolveGridBackstop({
    devices: fleet(shp2(['A', 'B']), dpu('A', true, 0), dpu('B', true, 0)),
    ...NO_DECL, atReserveFloor: true,
  });
  assert.equal(g.backstopping, true, 'full coverage + no observed drain → the v0.89.0 burst-gap fix still holds');
});

test('gridSta=OK at the floor while a home Core is WEDGED → NOT backstopping (the fix)', () => {
  // Core B is wedged and invisible. The visible net is 0 W — under the 50 W threshold — so
  // pre-v1.3.0 this downgraded a real at-floor critical to a low advisory and muted audibles.
  const g = resolveGridBackstop({
    devices: fleet(shp2(['A', 'B']), dpu('A', true, 0), dpu('B', false, 4000)),
    ...NO_DECL, atReserveFloor: true,
  });
  assert.equal(g.backstopping, false, 'an unobservable pool at the reserve floor must not be backstopped');
  assert.match(g.reason, /1\/2 home Cores are reporting/);
  assert.match(g.reason, /unobservable/);
});

test('the coverage gate is FLOOR-SCOPED — a wedged Core away from the floor changes nothing', () => {
  const g = resolveGridBackstop({
    devices: fleet(shp2(['A', 'B']), dpu('A', true, 0), dpu('B', false, 4000)),
    ...NO_DECL, atReserveFloor: false,
  });
  assert.equal(g.backstopping, true, 'normal daily cycling with a wedged Core must not nuisance-escalate');
});

test('an OBSERVED drain at the floor still reports the observed-discharge reason, not coverage', () => {
  const g = resolveGridBackstop({
    devices: fleet(shp2(['A', 'B']), dpu('A', true, 3000), dpu('B', true, 3000)),
    ...NO_DECL, atReserveFloor: true,
  });
  assert.equal(g.backstopping, false);
  assert.match(g.reason, /still discharging at the reserve floor/);
  assert.ok(!/unobservable/.test(g.reason), 'a proven drain must not be reported as a coverage gap');
});

test('a live measured import overrides everything — a wedged Core cannot fake an outage', () => {
  const wedged = dpu('B', false, 4000);
  const importing = dpu('A', true, 0);
  importing.projection.acInWatts = 3000;
  const g = resolveGridBackstop({
    devices: fleet(shp2(['A', 'B']), importing, wedged), ...NO_DECL, atReserveFloor: true,
  });
  assert.equal(g.importLive, true);
  assert.equal(g.backstopping, true, 'proven grid flow is proof; coverage cannot veto it');
});

/* ── v1.188.1 review: a Core listed online on a FROZEN meter is not reporting ── */

/** A Core listed online whose readings stopped changing `agoMs` ago (its quota keeps failing, or
 *  the cloud replays its cached body): its pack figures are the held ones. */
function frozenDpu(sn: string, packNetW = 0, agoMs = 30 * 60_000): any {
  const d = dpu(sn, true, packNetW);
  d.lastTelemetryAtMs = Date.now() - agoMs;
  d.contentChangedAtMs = Date.now() - agoMs;
  return d;
}

test('★★★ coverage with a clock: a Core listed online on a frozen meter is NOT reporting (the timers, the bridge and the sensors already read it so)', () => {
  const f = fleet(shp2(['A', 'B', 'C']), frozenDpu('A'), dpu('B', true), dpu('C', true));
  assert.deepEqual(homeCoreCoverage(f, undefined, Date.now()), { connected: 3, reporting: 2, complete: false });
  // A Core whose content has not changed since a restart is not vouched for either.
  const boot = dpu('A', true);
  delete boot.contentChangedAtMs;
  assert.equal(homeCoreCoverage(fleet(shp2(['A']), boot), undefined, Date.now()).complete, false);
  // Without a clock the roster-only answer is unchanged (the console's quality flag).
  assert.deepEqual(homeCoreCoverage(f), { connected: 3, reporting: 3, complete: true });
});

test('★★★ gridSta=OK at the floor with a home Core listed online on a FROZEN meter (held pack net 0 W) → NOT backstopping', () => {
  // The review case: 23:00, the reserve floor, the panel fresh with gridSta=1 and its main at 0 W,
  // CORE A frozen for 30 min with a held pack net of 0 W while its slot delivers 1.1 kW. The timers
  // and the Battery Net sensor read that Core from its slot (a 1.2 kW drain); the guard read "every
  // Core reporting, 0 W" and downgraded the at-floor critical to a low advisory.
  const g = resolveGridBackstop({
    devices: fleet(shp2(['A', 'B', 'C']), frozenDpu('A', 0), dpu('B', true, 0), dpu('C', true, 0)),
    ...NO_DECL, atReserveFloor: true,
  });
  assert.equal(g.backstopping, false, 'the frozen 0 W does not disprove the drain');
  assert.match(g.reason, /only 2\/3 home Cores are reporting at the reserve floor/);
});

test('★★★ every home Core frozen online at the floor (the reconnection’s first list cycle) → NOT backstopping, as with them offline', () => {
  const frozen = resolveGridBackstop({
    devices: fleet(shp2(['A', 'B', 'C']), frozenDpu('A'), frozenDpu('B'), frozenDpu('C')),
    ...NO_DECL, atReserveFloor: true,
  });
  const offline = resolveGridBackstop({
    devices: fleet(shp2(['A', 'B', 'C']), dpu('A', false), dpu('B', false), dpu('C', false)),
    ...NO_DECL, atReserveFloor: true,
  });
  assert.equal(offline.backstopping, false, 'control: the same Cores offline');
  assert.equal(frozen.backstopping, false, 'frozen online reads the same as offline');
  // Away from the floor nothing changes (normal cycling with a frozen Core does not escalate).
  const away = resolveGridBackstop({
    devices: fleet(shp2(['A', 'B', 'C']), frozenDpu('A'), dpu('B', true), dpu('C', true)),
    ...NO_DECL, atReserveFloor: false,
  });
  assert.equal(away.backstopping, true);
});

test('a Core that changed 4 min ago is on a fresh meter: full coverage, the v0.89.0 burst-gap backstop holds', () => {
  const g = resolveGridBackstop({
    devices: fleet(shp2(['A', 'B']), frozenDpu('A', 0, 4 * 60_000), dpu('B', true, 0)),
    ...NO_DECL, atReserveFloor: true,
  });
  assert.equal(g.backstopping, true);
});

/* ── v1.221.0 — is the grid KNOWN to be gone, or is nothing heard? ─── */

/** A Core heard once in this process: online, its meter not yet seen to change (the first poll after every start). */
function heardOnce(sn: string, packNetW = 0): any {
  const d = dpu(sn, true, packNetW);
  delete d.contentChangedAtMs;
  return d;
}

/** A Core on a fresh meter, idle, that draws `acIn` W from the grid through its own AC input. */
function acDpu(sn: string, acIn = 1000): any {
  const d = dpu(sn, true);
  d.projection.acInWatts = acIn;
  return d;
}

test('★★★ knownGone: "not backstopping" at the floor for want of a drain reading is not a grid known to be gone; a grid measured absent is; a fresh Grid OK outweighs a drain', () => {
  const at = (devices: any, extra: object = {}) => {
    const g = resolveGridBackstop({ devices, ...NO_DECL, atReserveFloor: true, ...extra });
    return [g.present, g.backstopping, g.knownGone, g.presenceUnknown];
  };
  const panel = shp2(['A', 'B', 'C']);
  // The first poll after every start of the add-on: gridSta=1, no import, every Core heard once.
  assert.deepEqual(at(fleet(panel, heardOnce('A'), heardOnce('B'), heardOnce('C'))), [true, false, false, false]);
  // One of the three is enough: listed offline, frozen, or not heard twice; and none at all (the plant whose Cores are dark).
  for (const third of [heardOnce('C'), dpu('C', false), frozenDpu('C')]) {
    assert.deepEqual(at(fleet(panel, dpu('A', true), dpu('B', true), third)), [true, false, false, false]);
  }
  assert.deepEqual(at(fleet(panel, dpu('A', false), dpu('B', false), dpu('C', false))), [true, false, false, false]);
  assert.deepEqual(at(fleet(panel, dpu('A', true), dpu('B', true), dpu('C', true))), [true, true, false, false], 'every meter heard and idle: backstopping');
  // A drain is measured, and the panel says Grid OK now: the pool goes on giving for a moment while the panel hands over.
  assert.deepEqual(at(fleet(panel, dpu('A', true, 900), dpu('B', true, 900), dpu('C', true, 900))), [true, false, false, false]);
  // The grid measured absent, at the floor and away from it, whatever the Cores say.
  for (const atReserveFloor of [true, false]) {
    assert.deepEqual(at(fleet(shp2(['A', 'B', 'C'], false), heardOnce('A'), heardOnce('B'), heardOnce('C')), { atReserveFloor }), [false, false, true, false]);
  }
  // Reported absent by the presence entity, with nothing from the panel; and against the panel's own fresh Grid OK.
  const off = { gridEntityConfigured: true, gridEntity: { state: 'off' } as any };
  assert.deepEqual(at(fleet(shp2(['A', 'B', 'C'], null), heardOnce('A'), heardOnce('B'), heardOnce('C')), off), [false, false, true, false]);
  assert.deepEqual(at(fleet(panel, heardOnce('A'), heardOnce('B'), heardOnce('C')), off), [true, false, false, false], 'the panel measures it present');
  // Backstopping is never gone: an import measured beside an entity that says off.
  assert.deepEqual(at(fleet(shp2(['A', 'B', 'C'], null), acDpu('A'), dpu('B', true), dpu('C', true)), off), [true, true, false, false]);
});

/** v1.221.0 — a Core whose own stream sent each pack's power (watts out of it; negative: into it) `agoMs` ago. Its polled
 *  copy goes on showing `polledW` out of the first pack. */
function streamed(sn: string, packs: Array<number | null>, polledW = 0, agoMs = 60_000, nowMs = Date.now()): any {
  const d = dpu(sn, true);
  const atMs = nowMs - agoMs;
  d.projection.packs = packs.map((w, i) => ({
    num: i + 1, inputWatts: 0, outputWatts: i === 0 ? polledW : 0,
    ...(w != null ? { streamOutputW: { w: Math.max(0, w), atMs }, streamInputW: { w: Math.max(0, -w), atMs } } : {}),
  }));
  return d;
}

test('★★★ knownGone: with no fresh word of the panel, a drain MEASURED by the Cores\' own streams with the pool at its reserve says it, beyond what each Core draws for itself', () => {
  const at = (cores: any[], extra: object = {}, panel: any = shp2(['A', 'B', 'C'], true, false)) => {
    const g = resolveGridBackstop({ devices: fleet(panel, ...cores), ...NO_DECL, atReserveFloor: true, atReserve: true, ...extra });
    return [g.backstopping, g.knownGone];
  };
  const three = (w: number, polledW = 0) => ['A', 'B', 'C'].map((sn) => streamed(sn, [w], polledW));
  assert.deepEqual(at(three(500)), [false, true], 'the house on the pool, the panel dark');
  assert.deepEqual(at([streamed('A', [500]), dpu('B', false), heardOnce('C')]), [false, true], 'one Core heard says it for the pool');
  // Standby and losses, 65-85 W a Core: a pool that stands idle at its floor on the grid. Judged by the guard's 50 W for the
  // whole pool, it would be "discharging".
  assert.deepEqual(at(three(100)), [false, false], '300 W of three Cores: no more than they may draw for themselves');
  assert.deepEqual(at([streamed('A', [101]), streamed('B', [101]), streamed('C', [100])]), [false, true]);
  // ONE CORE'S OWN SOCKETS ARE NOT THE POOL: of two or more Cores measured, two must give more than their own draw.
  for (const [a, b, c, gone, what] of [
    [900, 60, 60, false, 'a load on one Core'], [900, 100, 100, false, 'the others at no more than they may draw for themselves'], [900, 60, null, false, 'and one Core not heard'],
    [900, 900, -60, true, 'two carry the house and the third rests'], [150, 150, 1, true, 'two are enough'], [900, null, null, true, 'the only one heard speaks for the pool'],
    [400, 400, -700, false, 'two that charge the third: the pool gives next to nothing'],
    [140, 140, 5, false, 'two a little over their own draw: together no more than three may draw for themselves'],
  ] as const) {
    assert.deepEqual(at([['A', a], ['B', b], ['C', c]].map(([sn, w]) => (w == null ? dpu(String(sn), false) : streamed(String(sn), [Number(w)])))), [false, gone], what);
  }
  assert.deepEqual(at([streamed('A', [101]), dpu('B', false), dpu('C', false)]), [false, true], 'counted by the Cores measured, not by the roster');
  assert.deepEqual(at([streamed('A', [100]), dpu('B', false), dpu('C', false)]), [false, false]);
  // THE POLLED POWER IS NO MEASUREMENT: the cloud's copy goes on giving each pack's last non-zero reading after the grid took the house.
  assert.deepEqual(at([dpu('A', true, 900), dpu('B', true, 900), dpu('C', true, 900)]), [false, false], 'polled alone');
  assert.deepEqual(at(three(0, 900)), [false, false], 'the streams at 0 W beside it');
  assert.deepEqual(at([streamed('A', [60]), dpu('B', true, 900), dpu('C', true, 900)]), [false, false], 'nor added to a Core that is measured');
  // What a stream sent more than two and a half minutes ago says nothing of now; nor does a reading of the future (a clock set back).
  for (const [agoMs, gone] of [[0, true], [149_000, true], [151_000, false], [3_600_000, false], [-60_000, false]] as const) {
    assert.deepEqual(at(['A', 'B', 'C'].map((sn) => streamed(sn, [500], 0, agoMs))), [false, gone], `${agoMs / 1000} s ago`);
  }
  // To the millisecond, on a clock the test sets.
  const nowMs = Date.now();
  for (const [agoMs, gone] of [[150_000, true], [150_001, false]] as const) {
    assert.deepEqual(at(['A', 'B', 'C'].map((sn) => streamed(sn, [500], 0, agoMs, nowMs)), { nowMs }), [false, gone], `${agoMs} ms ago`);
  }
  // Two packs of an idle Core that feed one another; and one of a Core's packs not heard: that Core is not measured.
  assert.deepEqual(at(['A', 'B', 'C'].map((sn) => streamed(sn, [400, -390]))), [false, false]);
  assert.deepEqual(at(['A', 'B', 'C'].map((sn) => streamed(sn, [400, null]))), [false, false]);
  assert.deepEqual(at([streamed('A', [400, null]), streamed('B', [150]), dpu('C', true)]), [false, true]);
  assert.deepEqual(at([streamed('A', [150]), streamed('B', []), dpu('C', false)]), [false, true], 'a Core that shows no pack is not measured either: it does not raise what the others must give');
  // BACKSTOPPING IS NEVER GONE: one Core draws 1.5 kW from the grid while the pool gives more than it takes.
  const drawing = streamed('A', [500]);
  drawing.projection.acInWatts = 1500;
  assert.deepEqual(at([drawing, streamed('B', [500]), streamed('C', [500])]), [true, false]);
  // A Core of no pool: a spare on the bench under load. It is on no panel's roster.
  assert.deepEqual(at([...three(0), streamed('X', [900])]), [false, false]);
  assert.deepEqual(at([streamed('A', [900]), streamed('B', [60]), streamed('C', [60]), streamed('X', [900])]), [false, false], 'nor is it the second Core that gives, beside a load on one Core\'s own sockets');
  assert.deepEqual(at([...three(101), streamed('X', [0])]), [false, true], 'and idle it does not raise what the pool\'s own Cores must give');
  // Above its reserve a discharging pool is the plant's everyday state, inside the slack of the floor as well.
  assert.deepEqual(at(three(500), { atReserve: false }), [false, false]);
  assert.deepEqual(at(three(500), { atReserve: undefined }), [false, false], 'a caller that does not say');
  assert.deepEqual(at(three(500), { atReserveFloor: false, atReserve: false }), [false, false]);
  // A grid only DECLARED does not contradict it, and with every Core heard and idle is not known to be gone.
  const declared = { gridAvailableFallback: true };
  const pooled = (w: number) => ['A', 'B', 'C'].map((sn) => streamed(sn, [w], w));
  assert.deepEqual(at(pooled(500), declared), [false, true]);
  assert.deepEqual(at(pooled(0), declared), [false, false], 'declared, no flow measured, no drain: nothing says it is gone');
  assert.deepEqual(at(pooled(500), declared, shp2(['A', 'B', 'C'], null)), [false, true], 'a panel that does not report its grid');
  // The panel says Grid OK now: the pool goes on giving for a moment while the panel hands over.
  assert.deepEqual(at(pooled(500), {}, shp2(['A', 'B', 'C'])), [false, false]);
});

test('★★★ knownGone by a drain: the pool KNOWN to stand at its reserve itself NOW, as the caller says; the percent its panel shows does not say it, and a point above the reserve the pool gives as on every evening', () => {
  const pool = (sn: string, cores: string[], pct: number): any => {
    const p = shp2(cores, null, false); // dark: nothing fresh from it
    Object.assign(p, { sn, deviceName: sn });
    Object.assign(p.projection, { backupFullCapWh: 30_720, backupRemainWh: 307.2 * pct, backupReserveSoc: 10 });
    return p;
  };
  const keep = { ...process.env };
  delete process.env.GRID_PRESENCE_ENTITY;
  delete process.env.GRID_FLOOR_SLACK_PCT;
  process.env.GRID_AVAILABLE = 'true';
  try {
    /** The panel shows `pct`; its ladder is fed `coresPct` or not, and knows the pool to stand at `atMost` or not. */
    const one = (pct: number, coresPct: number | null, atMost: number | null) => {
      const g = livePoolGridBackstop(fleet(pool('SHP2', ['A'], pct), streamed('A', [700], 700)), 'SHP2', coresPct, atMost);
      return [g.backstopping, g.knownGone];
    };
    assert.deepEqual(one(10, null, 10), [false, true]);
    assert.deepEqual(one(10.5, null, 10.5), [false, false], 'inside the slack: not trusted, and not known to be gone');
    assert.deepEqual(one(12, null, 12), [true, false]);
    assert.deepEqual(one(60, 9, 10), [false, true], 'the panel keeps 60 %, its Cores stand under the reserve');
    assert.deepEqual(one(60, 10, 11), [false, false], 'at 10 % by the Cores the panel can stand at 11 yet, and gives');
    assert.deepEqual(one(8, null, null), [false, false], 'a percent the panel only keeps, and no word of its Cores: where the pool stands now is not known');
    assert.deepEqual(one(8, null, 44), [false, false], 'the Cores read 43 %: it gives as on every evening');
    // A plant with two pools: each by its own word and its own Cores; the plant's own verdict is told of no level.
    const two = fleet(pool('HOUSE', ['A'], 10), pool('GARAGE', ['B'], 60), streamed('A', [700], 700), streamed('B', [0], 0));
    assert.equal(livePoolGridBackstop(two, 'HOUSE', null, 10).knownGone, true);
    assert.equal(livePoolGridBackstop(two, 'GARAGE', null, 10).knownGone, false, 'the garage pool\'s own Core gives nothing');
    assert.equal(liveGridBackstop(two).knownGone, false);
    // No reserve to stand at: a panel that reports none, no panel at all.
    const bare = pool('SHP2', ['A'], 10);
    bare.projection.backupReserveSoc = null;
    assert.equal(livePoolGridBackstop(fleet(bare, streamed('A', [700], 700)), 'SHP2', null, 0).knownGone, false);
    assert.equal(livePoolGridBackstop(fleet(streamed('A', [700], 700)), 'SHP2', null, 0).knownGone, false);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }
});

test('★★★ knownGone on a two-panel plant is the POOL\'s: the plant\'s verdict carries it from the pool that withholds "backstopping"', () => {
  /** A panel with its pool at `pct` over a 10 % reserve. */
  const pool = (sn: string, cores: string[], pct: number, gridConnected: boolean | null = true): any => {
    const p = shp2(cores, gridConnected);
    Object.assign(p, { sn, deviceName: sn });
    Object.assign(p.projection, { backupFullCapWh: 30_720, backupRemainWh: 307.2 * pct, backupReserveSoc: 10 });
    return p;
  };
  const live = (devices: any) => {
    const keep = { ...process.env };
    delete process.env.GRID_PRESENCE_ENTITY;
    delete process.env.GRID_AVAILABLE;
    try {
      const say = (g: any) => [g.present, g.backstopping, g.knownGone];
      return { house: say(livePoolGridBackstop(devices, 'HOUSE')), garage: say(livePoolGridBackstop(devices, 'GARAGE')), plant: say(liveGridBackstop(devices)) };
    } finally { Object.assign(process.env, keep); }
  };
  // The garage pool at its floor, its Core heard once; the house pool at 60 %.
  assert.deepEqual(live(fleet(pool('HOUSE', ['A'], 60), pool('GARAGE', ['B'], 10), dpu('A', true), heardOnce('B'))),
    { house: [true, true, false], garage: [true, false, false], plant: [true, false, false] });
  // The plant withholds nothing itself (the house Core's import is live grid flow); the garage panel measures its grid absent.
  assert.deepEqual(live(fleet(pool('HOUSE', ['A'], 60), pool('GARAGE', ['B'], 10, false), acDpu('A'), dpu('B', true, 300))),
    { house: [true, true, false], garage: [false, false, true], plant: [true, false, true] });
});

/* ── v1.221.0 — the reserve floor read by the pool's Cores ─── */

test('★★★ livePoolGridBackstop: a pool its Cores read at the reserve floor is AT the floor, whatever percent the panel keeps; a grid only declared is not trusted there', () => {
  const plant = (reserve: number | null, pct = 80): any => {
    const p = shp2(['A'], null, false); // dark: nothing fresh from it
    Object.assign(p.projection, { backupFullCapWh: 30_720, backupRemainWh: 307.2 * pct, backupReserveSoc: reserve });
    return fleet(p, dpu('A', true, 900));
  };
  const keep = { ...process.env };
  delete process.env.GRID_PRESENCE_ENTITY;
  delete process.env.GRID_FLOOR_SLACK_PCT;
  process.env.GRID_AVAILABLE = 'true';
  try {
    const at = (coresPct: number | null | undefined, reserve: number | null = 10, pct = 80) => livePoolGridBackstop(plant(reserve, pct), 'SHP2', coresPct).backstopping;
    assert.equal(at(undefined), true, 'the panel\'s own kept 80 %: away from the floor, a declared grid is trusted');
    assert.equal(at(null), true);
    assert.equal(at(11.5), false, 'a point and a half above the reserve is the floor (floorSlackPct)');
    assert.equal(at(11.6), true);
    assert.equal(at(2), false);
    assert.equal(at(2, null), true, 'the reserve not known: no floor to judge by, as with the panel\'s own figure');
    assert.equal(at(80, 10, 10), false, 'the panel\'s own figure at the floor: at the floor by either');
    // A pool named that is not among the devices: the plant\'s verdict, no floor by a percent that is none of its panels\'.
    assert.equal(livePoolGridBackstop(plant(10), 'GONE', 2).backstopping, true);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }
});
