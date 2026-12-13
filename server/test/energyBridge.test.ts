/**
 * v1.188.1 — the energy bridge's pure parts (energyBridge.ts).
 *
 * 2026-10-14 23:52 MST every home Core went cloud-offline while the Smart Home Panel 2 stayed
 * online. Battery in/out and solar read 0 in Home Assistant for two days and the Now view's Power
 * usage read 0 W, while the panel's three source slots metered ~3.4 kW out of the Cores. The
 * bridge meters a dark Core at its slot: battery = slot net AC − PV, PV from the panel's own field
 * (once seen working), 0 at night, or inferred from the slot's net output plus the stored-energy
 * change. Test serials are placeholders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  darkHomeSlots, offlineHomeCores, ownEnergyUntil, sunUp, slotPvWatts, windowSplit, slotAcEnergy, valueAt, inferPvStep, slotMaxRiseWh, BRIDGE_PV_RISE_HEADROOM, BRIDGE_PV_REFUSAL_TOLERANCE_STEPS,
  bridgeFleetFlow, heldPackKeysOf, slotPowerBasis, pvFieldVerdict, bridgeSite, reportsSinceReturn, BRIDGE_DWELL_MS,
  BRIDGE_PV_EVIDENCE_STEPS, createEnergyBridge, bridgeOfflineKey, slotVerdicts, projectionPacksComplete,
  pvFieldTolerance, pvVerdictHolds, BRIDGE_PV_TOLERANCE_STEPS, BRIDGE_PV_TOLERANCE_FRACTION, BRIDGE_PV_VERDICT_HOLD_MS, BRIDGE_PV_GENUINE_WH,
  bridgePvSeenKey, BRIDGE_CHARGE_KEY,
  slotCapacity, slotCapacityLogText, heldAtText, bridgeSlotLabel, type BridgeCoreRatio, type BridgeSlotCapacity,
} from '../src/energyBridge.js';
import { aggregateFleetFlow } from '../src/shp2Membership.js';
import { publishReadiness } from '../src/publishReadiness.js';
import { config } from '../src/config.js';

type Any = any;

const PANEL = 'HD31XXX00XXX0001';
const C1 = 'Y711XXX00XXX0001';
const C2 = 'Y711XXX00XXX0002';
const C3 = 'Y711XXX00XXX0003';
/** 2026-10-15 01:00 MST (night) and 12:00 MST (noon), Phoenix. */
const NIGHT = Date.parse('2026-10-15T01:00:00-07:00');
const NOON = Date.parse('2026-10-15T12:00:00-07:00');
/** The options' default site (FORECAST_LAT / FORECAST_LON). */
const PHX = { lat: 33.4484, lon: -112.074 };

function panel(nowMs: number, sourceWatts: number[], over: Record<string, unknown> = {}, src: Array<Record<string, unknown>> = []): Any {
  return {
    sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: true,
    lastUpdated: nowMs, lastQuotaAtMs: nowMs - 30_000, contentStaleSinceMs: null,
    projection: {
      kind: 'shp2', circuits: [{ ch: 1, watts: 3400 }], pairedCircuits: [], gridWatt: 0, sourceWatts,
      sources: [C1, C2, C3].map((sn, i) => ({
        slot: i + 1, sn, isConnected: true, batteryPercentage: 80, fullCap: 30_720,
        pvWatts: 0, pvHighWatts: 0, pvLowWatts: 0, ...(src[i] ?? {}),
      })),
    },
    ...over,
  };
}
const core = (sn: string, online: boolean, projected = online): Any => ({
  sn, deviceName: sn, productName: 'DELTA Pro Ultra', online, lastUpdated: online ? NIGHT : 0,
  ...(projected ? { projection: { kind: 'dpu', soc: 80, pvTotalWatts: 1500, totalInWatts: 0, totalOutWatts: 0, acInWatts: 0, packs: [{ outputWatts: 900, inputWatts: 0 }] } } : {}),
});
/** A Core listed online that REPORTS at `at`: its content landed and changed then (the store's
 *  lastTelemetryAtMs / contentChangedAtMs). Without them, an online Core's projection is not a
 *  reading of its own (a restart's first body, a frozen meter). */
const live = (sn: string, at: number): Any => ({ ...core(sn, true), lastTelemetryAtMs: at, contentChangedAtMs: at });

/* ── which slots are dark ─────────────────────────────────────────────── */

test('★★★ a dark slot is exactly the complement of the Cores aggregateFleetFlow sums', () => {
  const devices = { [PANEL]: panel(NIGHT, [-1145, -1145, -1119]), [C1]: core(C1, false, false), [C2]: live(C2, NIGHT), [C3]: core(C3, false, true) };
  const dark = darkHomeSlots(devices, NIGHT);
  assert.deepEqual(dark.map((d) => [d.slot, d.sn, d.chW, d.darkSinceMs]), [[1, C1, -1145, null], [3, C3, -1119, null]]);
  assert.deepEqual([...offlineHomeCores(devices, NIGHT).keys()].sort(), [C1, C3]);
  // The summed Core is not dark; aggregateFleetFlow sums exactly it.
  assert.equal(aggregateFleetFlow(devices).fleetPv, 1500);
});

test('★★★ an online Core whose projection has not loaded (boot, or an online flip before its first quota) is not a reading: inside the dwell it withholds both power figures; an unlisted or unconnected one is not counted', () => {
  const p = panel(NIGHT, [-100, -100, -100]);
  p.projection.sources[2].isConnected = false;
  const devices = { [PANEL]: p, [C1]: core(C1, true, false) };
  assert.deepEqual(darkHomeSlots(devices, NIGHT), [], 'boot: online, no projection, no instant known — not bridged; C2 unlisted; C3 not connected');
  assert.deepEqual(offlineHomeCores(devices, NIGHT).get(C1), { offlineSinceMs: null, bridged: false });
  assert.deepEqual([...offlineHomeCores(devices, NIGHT).keys()], [C1], 'C2 (unlisted) and C3 (not connected) are not part of the fleet');
  const f = bridgeFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, devices, NIGHT, () => false, PHX);
  assert.deepEqual([f.ready, f.fleetBatteryNet, f.pending, f.ownCores], [false, null, [C1], 0], 'unknown, never a partial sum');
  // Its first sight starts the dwell (the bridge records it): bridged once it has passed.
  const seen = (sn: string): number | null => (sn === C1 ? NIGHT - BRIDGE_DWELL_MS : null);
  assert.deepEqual(darkHomeSlots(devices, NIGHT, seen).map((d) => [d.sn, d.darkSinceMs, d.listedOnline]), [[C1, NIGHT - BRIDGE_DWELL_MS, true]]);
  // A first body that only seeded the witness (no content change seen yet) is the same.
  const seeded = { [PANEL]: p, [C1]: { ...core(C1, true), lastTelemetryAtMs: NIGHT } };
  assert.deepEqual(offlineHomeCores(seeded, NIGHT).get(C1), { offlineSinceMs: null, bridged: false });
  assert.equal(offlineHomeCores({ [PANEL]: p, [C1]: live(C1, NIGHT) }, NIGHT).has(C1), false, 'its content changed: it reports');
});

test('★★ the panel reading must be fresh for a slot to be bridged', () => {
  const stale = { [PANEL]: panel(NIGHT, [-1000, 0, 0], { lastQuotaAtMs: NIGHT - 301_000 }), [C1]: core(C1, false) };
  assert.equal(darkHomeSlots(stale, NIGHT)[0].panelFresh, false);
  const shadow = { [PANEL]: panel(NIGHT, [-1000, 0, 0], { contentStaleSinceMs: NIGHT - 60_000 }), [C1]: core(C1, false) };
  assert.equal(darkHomeSlots(shadow, NIGHT)[0].panelFresh, false);
  assert.equal(darkHomeSlots({ [PANEL]: panel(NIGHT, [-1000, 0, 0]), [C1]: core(C1, false) }, NIGHT)[0].panelFresh, true);
});

test('★★★ a Core is bridged only once it has been offline for the dwell; inside it, it is neither summed nor bridged', () => {
  const at = (ago: number): Any => ({ ...core(C1, false), onlineChangedAtMs: NIGHT - ago });
  const devs = (ago: number): Any => ({ [PANEL]: panel(NIGHT, [-1145, -1145, -1119]), [C1]: at(ago), [C2]: live(C2, NIGHT), [C3]: live(C3, NIGHT) });
  // A 6 s /status flip and the 2026-10-03 ~92 s /device/list blip are not outages.
  for (const ago of [6_000, 92_000, BRIDGE_DWELL_MS - 1]) {
    assert.deepEqual(darkHomeSlots(devs(ago), NIGHT), [], `offline ${ago} ms`);
    assert.deepEqual(offlineHomeCores(devs(ago), NIGHT).get(C1), { offlineSinceMs: NIGHT - ago, bridged: false });
  }
  const dark = darkHomeSlots(devs(BRIDGE_DWELL_MS), NIGHT);
  assert.deepEqual(dark.map((d) => [d.sn, d.darkSinceMs]), [[C1, NIGHT - BRIDGE_DWELL_MS]], 'from the instant it went offline');
  // A flip stamped in the future (clock skew) is read as now: inside the dwell.
  assert.deepEqual(offlineHomeCores(devs(-60_000), NIGHT).get(C1), { offlineSinceMs: NIGHT, bridged: false });
  // The power sensors inside the dwell: the Core is neither summed nor bridged, so both figures
  // are withheld (unknown, never a partial sum: the review's 3-min dwell case).
  const f = bridgeFleetFlow({ fleetPv: 3000, fleetBatteryNet: 1800 }, devs(30_000), NIGHT, () => false, PHX);
  assert.deepEqual([f.ready, f.bridgedSlots, f.fleetBatteryNet, f.pending, f.ownCores], [false, 0, null, [C1], 2]);
  const g = bridgeFleetFlow({ fleetPv: 3000, fleetBatteryNet: 1800 }, devs(BRIDGE_DWELL_MS), NIGHT, () => false, PHX);
  assert.deepEqual([g.ready, g.bridgedSlots, g.fleetBatteryNet, g.pending], [true, 1, 1800 + 1145, []]);
});

test('★★★ after a restart a Core listed offline with no transition time takes the persisted hand-off instant; the store\'s own transition time wins', () => {
  const devs = (c1: Any): Any => ({ [PANEL]: panel(NOON, [-1145, -1145, -1119]), [C1]: c1, [C2]: live(C2, NOON), [C3]: live(C3, NOON) });
  const persisted = NOON - 4 * 60_000;
  const known = (sn: string): number | null => (sn === C1 ? persisted : null);
  // First sight after a restart: no transition time. Without the lookup it reads as offline since
  // before any run saw it (null); with it, the instant the crashed process saw.
  assert.deepEqual(offlineHomeCores(devs(core(C1, false, false)), NOON).get(C1), { offlineSinceMs: null, bridged: true });
  assert.deepEqual(offlineHomeCores(devs(core(C1, false, false)), NOON, known).get(C1), { offlineSinceMs: persisted, bridged: true });
  assert.deepEqual(darkHomeSlots(devs(core(C1, false, false)), NOON, known).map((d) => [d.sn, d.darkSinceMs]), [[C1, persisted]]);
  // A persisted instant inside the dwell is inside the dwell after the restart too.
  const recent = (sn: string): number | null => (sn === C1 ? NOON - 60_000 : null);
  assert.deepEqual(offlineHomeCores(devs(core(C1, false, false)), NOON, recent).get(C1), { offlineSinceMs: NOON - 60_000, bridged: false });
  assert.deepEqual(darkHomeSlots(devs(core(C1, false, false)), NOON, recent), []);
  // The store's transition time (this process saw the flip) wins over a persisted one.
  assert.deepEqual(offlineHomeCores(devs({ ...core(C1, false), onlineChangedAtMs: NOON - 10 * 60_000 }), NOON, known).get(C1), { offlineSinceMs: NOON - 10 * 60_000, bridged: true });
  // A Core that reports is not offline whatever was persisted for it.
  assert.equal(offlineHomeCores(devs(live(C1, NOON)), NOON, known).has(C1), false);
  // The power sensors read the same instant: inside the dwell the Core withholds both figures.
  const f = bridgeFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, devs(core(C1, false, false)), NOON, () => false, PHX, recent);
  assert.deepEqual([f.ready, f.bridgedSlots, f.pending], [false, 0, [C1]]);
});

test('★★★ the bridge persists each hand-off instant once, reads it back in a new process, and deletes it once the Core reports again', () => {
  const rows = new Map<string, { wh: number; ts: number }>();
  const writes: string[] = [];
  const deps: Any = {
    readLifetime: (k: string) => rows.get(k) ?? { wh: 0, ts: 0 },
    writeLifetime: (k: string, wh: number, ts: number) => { rows.set(k, { wh, ts }); writes.push(k); },
    deleteLifetime: (k: string) => { rows.delete(k); },
    listLifetimeKeys: () => [...rows.keys()],
    query: () => [],
    coreRatio: () => null,
    site: () => PHX,
    log: () => {},
  };
  const flip = NOON - 5 * 60_000;
  const devs = (c1: Any): Any => ({ [PANEL]: panel(NOON, [-1145, -1145, -1119]), [C1]: c1, [C2]: live(C2, NOON), [C3]: live(C3, NOON) });
  const a = createEnergyBridge(deps);
  assert.deepEqual(a.offlineHomeCores(devs({ ...core(C1, false), onlineChangedAtMs: flip }), NOON).get(C1), { offlineSinceMs: flip, bridged: true });
  assert.deepEqual(rows.get(bridgeOfflineKey(C1)), { wh: 1, ts: flip });
  a.offlineHomeCores(devs({ ...core(C1, false), onlineChangedAtMs: flip }), NOON + 30_000);
  assert.deepEqual(writes, [bridgeOfflineKey(C1)], 'written once, not on every read');
  // A new process (a crash restart): the store lists C1 offline with no transition time.
  const b = createEnergyBridge(deps);
  assert.deepEqual(b.offlineHomeCores(devs(core(C1, false, false)), NOON + 60_000).get(C1), { offlineSinceMs: flip, bridged: true });
  assert.deepEqual(b.debug(devs(core(C1, false, false)), NOON + 60_000).offlineSince, [{ sn: C1, sinceMs: flip }]);
  // Listed online with no reading of its own yet (the flip before the first quota): still dark,
  // from the same instant.
  assert.deepEqual(b.offlineHomeCores(devs({ ...core(C1, true, false), onlineChangedAtMs: NOON + 80_000 }), NOON + 80_000).get(C1), { offlineSinceMs: flip, bridged: true });
  assert.equal(rows.get(bridgeOfflineKey(C1))?.ts, flip);
  // It reports again: deleted, so a later first sight offline does not reuse it.
  b.offlineHomeCores(devs({ ...live(C1, NOON + 90_000), onlineChangedAtMs: NOON + 85_000 }), NOON + 90_000);
  assert.equal(rows.has(bridgeOfflineKey(C1)), false);
  assert.deepEqual(b.offlineHomeCores(devs(core(C1, false, false)), NOON + 120_000).get(C1), { offlineSinceMs: null, bridged: true });
  assert.equal(rows.has(bridgeOfflineKey(C1)), false, 'no transition time, nothing persisted');
});

test('★★★ how far a Core\'s own pv_total / ac_in count: a read cuts at the instant it went offline at once, a rollup only once it is bridged', () => {
  const inDwell = { offlineSinceMs: NIGHT - 60_000, bridged: false };
  const bridged = { offlineSinceMs: NIGHT - 600_000, bridged: true };
  const sinceBoot = { offlineSinceMs: null, bridged: true };
  assert.equal(ownEnergyUntil(undefined, 'read'), undefined, 'a Core that reports: no limit');
  assert.equal(ownEnergyUntil(undefined, 'rollup'), undefined);
  assert.equal(ownEnergyUntil(inDwell, 'read'), NIGHT - 60_000, 'a read never shows what the next rollup may not keep');
  assert.equal(ownEnergyUntil(inDwell, 'rollup'), undefined, 'a rollup inside the dwell still counts the Core itself');
  assert.equal(ownEnergyUntil(bridged, 'rollup'), NIGHT - 600_000, 'the bridge\'s window starts there');
  assert.equal(ownEnergyUntil(bridged, 'read'), NIGHT - 600_000);
  assert.equal(ownEnergyUntil(sinceBoot, 'read'), null, 'offline since before this process: not at all');
  assert.equal(ownEnergyUntil(sinceBoot, 'rollup'), null);
});

test('★★★ the panel PV field against the inferred lower bound: pending until the bound has risen enough, then at least the bound less max(two steps, 15 %)', () => {
  const step = 286.72;
  const evidence = BRIDGE_PV_EVIDENCE_STEPS * step;
  assert.equal(BRIDGE_PV_EVIDENCE_STEPS, 8);
  assert.deepEqual([BRIDGE_PV_TOLERANCE_STEPS, BRIDGE_PV_TOLERANCE_FRACTION], [2, 0.15]);
  assert.equal(pvFieldTolerance(evidence, step), 2 * step, 'at a small bound the two steps of quantization');
  assert.equal(pvFieldTolerance(20_000, step), 3000, 'at a large one the fraction');
  assert.equal(pvFieldVerdict(5_000, evidence - 1, step), 'pending', 'one reading, or a little sun, proves nothing');
  assert.equal(pvFieldVerdict(evidence, evidence, step), 'consistent');
  assert.equal(pvFieldVerdict(evidence - 2 * step, evidence, step), 'consistent', 'the bound carries a step of quantization at each end');
  assert.equal(pvFieldVerdict(evidence - 2 * step - 1, evidence, step), 'below');
  assert.equal(pvFieldVerdict(0, evidence, step), 'below', 'a field reading 0 under a rising charge');
  assert.equal(pvFieldVerdict(evidence / 2, evidence, step), 'below', 'half the solar (the battery-charging share alone): 4 of 8 steps against 6');
  assert.equal(pvFieldVerdict(0.75 * evidence, evidence, step), 'consistent', 'the first verdict passes r ≥ 0.75, as before');
  assert.equal(pvFieldVerdict(3 * evidence, evidence, step), 'consistent', 'a field reading high is not caught (the bound is a lower one)');
  assert.equal(pvFieldVerdict(10, 10_000, 0), 'pending', 'no capacity: no verdict');
  // At a large bound the fraction governs: 16 % short is below, 14 % is not.
  assert.equal(pvFieldVerdict(8_400, 10_000, step), 'below');
  assert.equal(pvFieldVerdict(8_600, 10_000, step), 'consistent');
});

test('★★★ 2026-10-18 as logged: the three honest fields the one-step rule revoked (2.67 vs 2.99, 7.37 vs 7.66, 9.25 vs 9.54 kWh) are consistent, and so is the day\'s end (9.51 vs 10.53); a field half the solar is still below', () => {
  // (field kWh, bound kWh, one SoC step kWh) from the add-on log and the replay of the recorded series.
  const live: Array<[number, number, number, string]> = [
    [2.67, 2.99, 0.30, 'slot 3 at 11:16 (1.05 steps short)'],
    [7.37, 7.66, 0.29, 'slot 1 at 14:36 (1.00 step short)'],
    [9.25, 9.54, 0.28, 'slot 2 at 17:51 (1.01 steps short)'],
    [9.36, 10.14, 0.29, 'slot 1 at dusk (2.70 steps, 7.7 %)'],
    [9.51, 10.53, 0.30, 'slot 3 at dusk (3.40 steps, 9.6 %)'],
    [5.36, 5.98, 0.30, 'slot 3 at 13:26, one window at 10.4 %'],
    [1.07, 1.20, 0.30, 'slot 3 at 09:46 (0.43 steps): pending now, 4 steps of evidence'],
  ];
  for (const [f, b, s, why] of live) {
    const v = pvFieldVerdict(f * 1000, b * 1000, s * 1000);
    assert.equal(v, b * 1000 < BRIDGE_PV_EVIDENCE_STEPS * s * 1000 ? 'pending' : 'consistent', why);
  }
  for (const [f, b, s, why] of live) {
    if (b * 1000 < BRIDGE_PV_EVIDENCE_STEPS * s * 1000) continue;
    assert.equal(pvFieldVerdict(f * 500, b * 1000, s * 1000), 'below', `half of ${why}`);
  }
});

test('★★★ a verdict takes effect after one full hour, or at once on a genuine margin of 2 kWh in its direction — the same rule both ways', () => {
  const t0 = NOON;
  assert.equal(BRIDGE_PV_VERDICT_HOLD_MS, 60 * 60_000);
  assert.equal(BRIDGE_PV_GENUINE_WH, 2000);
  assert.equal(pvVerdictHolds('below', t0, t0 + 59 * 60_000, 4_000, 5_000), false, '1 kWh short for 59 min: not yet');
  assert.equal(pvVerdictHolds('below', t0, t0 + 60 * 60_000, 4_000, 5_000), true, 'the hour');
  assert.equal(pvVerdictHolds('below', t0, t0, 3_000, 5_000), true, '2 kWh short: at once');
  assert.equal(pvVerdictHolds('below', t0, t0, 7_000, 5_000), false, 'a field ABOVE the bound never holds a below verdict early');
  assert.equal(pvVerdictHolds('consistent', t0, t0 + 59 * 60_000, 5_000, 5_000), false);
  assert.equal(pvVerdictHolds('consistent', t0, t0 + 60 * 60_000, 5_000, 5_000), true);
  assert.equal(pvVerdictHolds('consistent', t0, t0, 7_000, 5_000), true, '2 kWh above the bound: at once');
  assert.equal(pvVerdictHolds('consistent', t0, t0, 3_000, 5_000), false, 'a shortfall never holds a consistent verdict early');
});

test('★★ a trusted field that freezes low is booked on the \'measured\' basis until the revocation acts — the shortfall past the tolerance, then the hour or 2 kWh — and is not booked back: the inferred basis resumes from the envelope, no total steps down', () => {
  // One dark Core (28.9 kWh) on slot 1, its field trusted on an earlier day. 3 kW of solar, 1 kW to
  // the house through the slot and 150 W of the Core's own draw, so the Core charges 1.85 kW and the
  // bound rises 2.85 kW an hour. At `freezeAt` the panel's per-slot PV field freezes at 500 W while
  // the Core keeps charging; 5-min rollups from 07:00 to 14:00.
  const CAP_WH = 28_900;
  const MIN = 60_000;
  const START = Date.parse('2026-10-15T07:00:00-07:00');
  const END = Date.parse('2026-10-15T14:00:00-07:00');
  interface Win { at: number; basis: string; pvWh: number; inWh: number; outWh: number; fleetPv: number | null; candidate: string | null }
  const replay = (freezeAt: number) => {
    const pct = (t: number) => Math.floor(40 + ((3000 - 1000 - 150) / CAP_WH) * 100 * ((t - START) / 3_600_000));
    const fieldW = (t: number) => (t < freezeAt ? 3000 : 500);
    const rows: Record<string, Array<{ ts: number; value: number }>> = { src1_w: [], src1_pct: [], src1_pv_w: [] };
    for (let t = START - 15 * MIN; t <= END; t += MIN) {
      rows.src1_w.push({ ts: t, value: -1000 });
      rows.src1_pct.push({ ts: t, value: pct(t) });
      rows.src1_pv_w.push({ ts: t, value: fieldW(t) });
    }
    const store = new Map<string, { wh: number; ts: number }>([
      [bridgePvSeenKey(PANEL, 1), { wh: 1, ts: START - 86_400_000 }],
      [BRIDGE_CHARGE_KEY, { wh: 0, ts: START }],
    ]);
    const logs: string[] = [];
    const b = createEnergyBridge({
      readLifetime: (k) => store.get(k) ?? { wh: 0, ts: 0 },
      writeLifetime: (k, wh, ts) => { store.set(k, { wh, ts }); },
      deleteLifetime: (k) => { store.delete(k); },
      listLifetimeKeys: () => [...store.keys()],
      query: (sn, metric, since, until) => (sn === PANEL ? (rows[metric] ?? []).filter((p) => p.ts >= since && p.ts <= until) : []),
      coreRatio: () => ({ ratio: CAP_WH / 30_720, basis: 'held', atMs: START - 86_400_000 }),
      site: () => PHX,
      log: (m) => { logs.push(m); },
    });
    const windows: Win[] = [];
    let revokedAt: number | null = null;
    let prev = b.totals();
    for (let now = START + 5 * MIN; now <= END; now += 5 * MIN) {
      const src = [{ batteryPercentage: pct(now), pvHighWatts: fieldW(now), pvLowWatts: 0 }, { isConnected: false }, { isConnected: false }];
      const devices = { [PANEL]: panel(now, [-1000, 0, 0], {}, src), [C1]: core(C1, false), [C2]: core(C2, false), [C3]: core(C3, false) };
      const before = logs.length;
      const r = b.rollup({ generatedAt: now, devices } as Any, now);
      const f = b.flow({ fleetPv: 0, fleetBatteryNet: 0 } as Any, devices, now);
      const w = r.slots[0];
      windows.push({ at: now, basis: w.basis, pvWh: w.pvWh, inWh: w.inWh, outWh: w.outWh, fleetPv: f.fleetPv, candidate: b.debug(devices, now).pvChecks[0]?.candidate ?? null });
      if (revokedAt == null && logs.slice(before).some((m) => m.includes('no longer trusted'))) revokedAt = now;
      const t = b.totals();
      for (const k of ['pvWh', 'chargeWh', 'dischargeWh', 'gridImportWh'] as const) assert.ok(t[k] >= prev[k], `${k} never steps down`);
      prev = t;
    }
    assert.ok(revokedAt != null, 'the frozen field is revoked');
    assert.equal(logs.filter((l) => l.includes('no longer trusted')).length, 1);
    const at = revokedAt as number;
    // Before the freeze every window books the honest field: 3 kW × 5 min, the Core charging.
    for (const w of windows.filter((w) => w.at < freezeAt)) assert.ok(w.basis === 'measured' && Math.abs(w.pvWh - 250) < 1 && w.inWh > 160 && w.outWh === 0 && w.fleetPv === 3000, JSON.stringify(w));
    // Until the verdict acts the frozen field is still booked on the 'measured' basis: 500 W × 5 min of
    // solar, and the slot's 1 kW outflow less that read as battery OUT while the Core charged 1.85 kW.
    const held = windows.filter((w) => w.at > freezeAt && w.at < at);
    for (const w of held) assert.ok(w.basis === 'measured' && Math.abs(w.pvWh - 500 / 12) < 1 && w.outWh > 40 && w.inWh === 0 && w.fleetPv === 500, JSON.stringify(w));
    // The revocation's figures: the shortfall is at least the tolerance (the candidate needed it) and at
    // most the larger of the tolerance and the 2 kWh margin, plus a window's rise and a step of quantization.
    const line = logs.find((m) => m.includes('the field is no longer trusted (back to the inferred basis)'));
    const m = /PV field read ([\d.]+) kWh since \S+ against the inferred lower bound ([\d.]+) kWh \(one SoC step ([\d.]+) kWh, tolerance ([\d.]+) kWh\)/.exec(line ?? '');
    assert.ok(m, line);
    const short = Number(m![2]) - Number(m![1]);
    const step = Number(m![3]);
    const tol = Number(m![4]);
    assert.ok(short >= tol - 0.01, `the shortfall ${short.toFixed(2)} kWh had to exceed the tolerance ${tol}`);
    assert.ok(short <= Math.max(tol, BRIDGE_PV_GENUINE_WH / 1000) + 2 * step + 0.01, `the shortfall ${short.toFixed(2)} kWh against max(tolerance ${tol}, 2 kWh) + 2 × ${step}`);
    // From the revocation on, the inferred basis; the sensors withhold the slot. Nothing is booked back:
    // the envelope rose through the held windows, so each inferred window books its own rise (2.85 kW ×
    // 5 min, a step of quantization either way), never the shortfall the field left.
    const after = windows.filter((w) => w.at >= at);
    assert.ok(after.length >= 12);
    for (const w of after) assert.ok(w.basis === 'inferred' && w.fleetPv == null && w.pvWh < 1000, JSON.stringify(w));
    const hourAfter = after.slice(0, 12).reduce((a, w) => a + w.pvWh, 0);
    assert.ok(Math.abs(hourAfter - 2850) < 2 * 289, `the hour after the revocation books ${hourAfter.toFixed(0)} Wh, not the ${(short * 1000).toFixed(0)} Wh the field missed`);
    return { held, minutes: (at - freezeAt) / MIN, short, tol, pending: held.filter((w) => w.candidate === 'below') };
  };
  // 08:30: the bound is 4.3 kWh, the tolerance two steps (0.6 kWh). The below candidate appears within
  // half an hour and is HELD — those windows still book the frozen field — until the shortfall reaches
  // the 2 kWh margin, before the hour is up.
  const early = replay(Date.parse('2026-10-15T08:30:00-07:00'));
  assert.ok(early.pending.length >= 4 && early.pending.length < 12, `${early.pending.length} windows with the candidate pending`);
  assert.ok(early.tol < 2 && early.short >= 2 - 0.01, `the margin acted: ${early.short.toFixed(2)} kWh short, tolerance ${early.tol}`);
  assert.ok(early.minutes >= 45 && early.minutes <= 75, `${early.minutes} min after the freeze`);
  // 11:00: the bound is 11.4 kWh and the tolerance 15 % of it, past 2 kWh by the time the shortfall
  // reaches it: the candidate appears only then, more than an hour after the freeze, and acts at once.
  const late = replay(Date.parse('2026-10-15T11:00:00-07:00'));
  assert.equal(late.pending.length, 0, 'no window carried a pending candidate: at a 2 kWh tolerance the margin acts as the candidate appears');
  assert.ok(late.tol > 2 && late.minutes >= 60 && late.held.length >= 12, `${late.minutes} min after the freeze, ${late.held.length} windows booked on the frozen field, tolerance ${late.tol}`);
});

test('★★★ the power-sensor basis of a dark slot in daylight: the field trusted is measured, present but unchecked is unchecked, found below or absent is unbridgeable', () => {
  const src = [{ pvHighWatts: 2000, pvLowWatts: 500 }, { pvWatts: null, pvHighWatts: null, pvLowWatts: null }, { pvHighWatts: 0, pvLowWatts: 0 }];
  const devices = { [PANEL]: panel(NOON, [-500, -800, 300], {}, src), [C1]: core(C1, false), [C2]: core(C2, false), [C3]: core(C3, false) };
  const [s1, s2, s3] = darkHomeSlots(devices, NOON);
  assert.equal(slotPowerBasis(s1, NOON, true, PHX), 'measured');
  assert.equal(slotPowerBasis(s1, NOON, false, PHX), 'unchecked');
  assert.equal(slotPowerBasis(s1, NOON, 'below', PHX), 'unbridgeable', 'a field found short of the bound today is withheld');
  assert.equal(slotPowerBasis(s2, NOON, false, PHX), 'unbridgeable', 'no field at all');
  assert.equal(slotPowerBasis(s2, NOON, true, PHX), 'unbridgeable', 'trusted or not, an absent field is no figure');
  assert.equal(slotPowerBasis(s3, NOON, false, PHX), 'unchecked', 'a field reading 0 W is present');
  assert.equal(slotPowerBasis(s1, NIGHT, 'below', PHX), 'night', 'at night the field does not matter');
});

/* ── the pieces ──────────────────────────────────────────────────────────── */

test('sun geometry: Phoenix at 01:00 MST is night, at noon it is day', () => {
  assert.equal(sunUp(NIGHT, PHX), false);
  assert.equal(sunUp(NOON, PHX), true);
  assert.equal(sunUp(Date.parse('2026-10-15T05:30:00-07:00'), PHX), false, 'before sunrise');
  assert.equal(sunUp(Date.parse('2026-10-15T18:45:00-07:00'), PHX), false, 'after sunset');
});

const BERLIN = { lat: 52.52, lon: 13.405 };
const SYDNEY = { lat: -33.8688, lon: 151.2093 };

test('★★★ the sun test is judged at the given site, not Phoenix\'s clock', () => {
  const berlin10 = Date.parse('2026-10-15T10:00:00+02:00'); // 01:00 in Phoenix
  const berlin02 = Date.parse('2026-10-15T02:00:00+02:00'); // 17:00 in Phoenix (sun up there)
  const sydney13 = Date.parse('2026-10-15T13:00:00+11:00'); // 19:00 in Phoenix
  assert.equal(sunUp(berlin10, BERLIN), true, '10:00 in Berlin is daylight');
  assert.equal(sunUp(berlin02, BERLIN), false, '02:00 in Berlin is night');
  assert.equal(sunUp(sydney13, SYDNEY), true, '13:00 in Sydney is daylight');
  assert.equal(sunUp(berlin10, { lat: 33.4484, lon: -112.074 }), false, 'the same instant is night in Phoenix');
});

test('★★★ the bridge\'s site is the configured location (FORECAST_LAT / FORECAST_LON); Phoenix when it is not a coordinate', () => {
  assert.deepEqual(bridgeSite({ forecastLat: BERLIN.lat, forecastLon: BERLIN.lon }), BERLIN);
  assert.deepEqual(bridgeSite(config), { lat: config.forecastLat, lon: config.forecastLon }, 'the options\' value as configured');
  const devices = { [PANEL]: panel(NOON, [-1000, -1000, -1000]), [C1]: core(C1, false), [C2]: core(C2, false), [C3]: core(C3, false) };
  // 12:00 in Phoenix is 21:00 in Berlin: night at the site, so the power sensors read the slots.
  const f = bridgeFleetFlow(ONLINE, devices, NOON, () => false, BERLIN);
  assert.deepEqual([f.ready, f.fleetPv, f.fleetBatteryNet], [true, 0, 3000]);
  assert.deepEqual(f.slots.map((s) => s.basis), ['night', 'night', 'night']);
  assert.deepEqual(bridgeFleetFlow(ONLINE, devices, NOON, () => false, PHX).slots.map((s) => s.basis), ['unchecked', 'unchecked', 'unchecked'], 'noon in Phoenix: daylight, the field is read');
  assert.equal(bridgeFleetFlow(ONLINE, devices, NOON, () => 'below', PHX).ready, false, 'noon in Phoenix with the field found short: no figure');
  for (const [lat, lon] of [[Number.NaN, 13.4], [52.5, Number.NaN], [91, 0], [0, 181]]) {
    assert.deepEqual(bridgeSite({ forecastLat: lat, forecastLon: lon }), PHX, `${lat},${lon}`);
  }
});

test('★★★ a Core has reported since its return only when its content changed at or after its online flip (or at all, online since first sight)', () => {
  const t = NIGHT;
  assert.equal(reportsSinceReturn({ online: true, onlineChangedAtMs: t, contentChangedAtMs: t + 1 }), true, 'fresh data after the flip');
  assert.equal(reportsSinceReturn({ online: true, onlineChangedAtMs: t, contentChangedAtMs: t }), true, 'data landing with the flip');
  assert.equal(reportsSinceReturn({ online: true, onlineChangedAtMs: t, contentChangedAtMs: t - 1 }), false, 'MQTT data from before the flip; a frozen projection');
  assert.equal(reportsSinceReturn({ online: true, onlineChangedAtMs: t }), false, 'no content change seen');
  assert.equal(reportsSinceReturn({ online: false, onlineChangedAtMs: t, contentChangedAtMs: t + 1 }), false, 'listed offline: MQTT data while dark');
  assert.equal(reportsSinceReturn({ online: true, contentChangedAtMs: t }), true, 'online since first sight, its content changed since');
  assert.equal(reportsSinceReturn({ online: true }), false, 'after a restart the first body only seeds the witness: it may be a replay');
});

test('the panel PV figure: the two MPPT fields when either is reported, else pvChargeWatts, else unknown', () => {
  assert.equal(slotPvWatts({ pvWatts: 999, pvHighWatts: 1200, pvLowWatts: 300 }), 1500);
  assert.equal(slotPvWatts({ pvWatts: 999, pvHighWatts: 1200, pvLowWatts: null }), 1200);
  assert.equal(slotPvWatts({ pvWatts: 700, pvHighWatts: null, pvLowWatts: null }), 700);
  assert.equal(slotPvWatts({ pvWatts: null, pvHighWatts: null, pvLowWatts: null }), null);
  assert.equal(slotPvWatts({}), null);
});

test('★★★ the window split keeps grid + PV + out − in equal to the panel load (AC basis)', () => {
  // Night: the Core supplies 1145 W for an hour → all of it is battery out.
  assert.deepEqual(windowSplit(1145, 0, 0), { outWh: 1145, inWh: 0 });
  // Day: the Core supplies 300 W while PV makes 2300 W → 2000 Wh into the battery.
  assert.deepEqual(windowSplit(300, 0, 2300), { outWh: 0, inWh: 2000 });
  // Night grid charge: 2 kWh into the Core from the panel → battery in, no PV.
  assert.deepEqual(windowSplit(0, 2000, 0), { outWh: 0, inWh: 2000 });
  // Day: the Core supplies 1500 W, PV 1000 W → 500 out.
  assert.deepEqual(windowSplit(1500, 0, 1000), { outWh: 500, inWh: 0 });
});

test('the slot meter integrates each direction separately (negative = the Core supplies the panel)', () => {
  const t0 = NIGHT;
  const pts = [0, 1, 2, 3, 4, 5].map((m) => ({ ts: t0 + m * 60_000, value: m < 3 ? -1200 : 600 }));
  const r = slotAcEnergy(pts, t0, t0 + 5 * 60_000);
  // −1200 W for 2 min, a sign change over minute 2→3 (a trapezoid each way), +600 W for 2 min:
  // out = (1200 + 1200 + 600) W·min = 50 Wh, in = (300 + 600 + 600) W·min = 25 Wh.
  assert.ok(Math.abs(r.acOutWh - 50) < 1e-9, String(r.acOutWh));
  assert.ok(Math.abs(r.acInWh - 25) < 1e-9, String(r.acInWh));
  assert.equal(valueAt(pts, t0 + 150_000), -1200);
  assert.equal(valueAt(pts, t0 - 1), null);
});

test('★★★ inferred PV: slot output plus the stored-energy rise, a monotone envelope from the day\'s anchor', () => {
  const cap = 28_672;
  // First daylight window: anchor at 40 %, the Core supplied 25 Wh, SoC still 40 % → PV 25 Wh.
  let r = inferPvStep(undefined, { pctStart: 40, pctEnd: 40, acNetWh: 25, capWh: cap, covered: true });
  assert.equal(r.pvWh, 25);
  // SoC steps to 41 %: PV = 25 + 286.72 for this window.
  r = inferPvStep(r.state, { pctStart: 40, pctEnd: 41, acNetWh: 25, capWh: cap, covered: true });
  assert.ok(Math.abs((r.pvWh as number) - (25 + cap / 100)) < 1e-9, String(r.pvWh));
  // SoC falls back (quantisation): the envelope holds — no negative PV.
  r = inferPvStep(r.state, { pctStart: 41, pctEnd: 40, acNetWh: 25, capWh: cap, covered: true });
  assert.equal(r.pvWh, 0);
  // A grid charge in daylight: 2 kWh in at the slot, SoC +7 % (≈ 2 kWh): no PV booked.
  const g = inferPvStep({ anchorPct: 50, cumAcNetWh: 0, envWh: 0 }, { pctStart: 50, pctEnd: 57, acNetWh: -2010, capWh: cap, covered: true });
  assert.equal(g.pvWh, 0, 'grid charging is not solar');
});

test('★★ an uncovered window (restart, panel gap) is not inferred: it re-anchors instead of landing the SoC change', () => {
  const r = inferPvStep({ anchorPct: 40, cumAcNetWh: 0, envWh: 0 }, { pctStart: 40, pctEnd: 55, acNetWh: 0, capWh: 28_672, covered: false });
  assert.equal(r.pvWh, null);
  assert.deepEqual(r.state, { anchorPct: 55, cumAcNetWh: 0, envWh: 0 });
  assert.equal(inferPvStep(undefined, { pctStart: null, pctEnd: 55, acNetWh: 10, capWh: 1, covered: true }).pvWh, null, 'no anchor reading');
  assert.equal(inferPvStep(undefined, { pctStart: 50, pctEnd: null, acNetWh: 10, capWh: 1, covered: true }).pvWh, null, 'no SoC reading');
});

/* ── v1.213.3: the envelope's rise ceiling ───────────────────────────────── */

test('★★★ v1.213.3 — pvFieldVerdict\'s below margin (after a refused window) widens only the below side: between the tolerance and the margin no verdict is reached', () => {
  assert.equal(BRIDGE_PV_REFUSAL_TOLERANCE_STEPS, 3);
  const step = 300;
  const bound = 10 * step; // 3 kWh: past the evidence; tolerance max(2 steps, 15 %) = 600 Wh
  const m = BRIDGE_PV_REFUSAL_TOLERANCE_STEPS * step; // 900 Wh
  assert.equal(pvFieldVerdict(bound - 600, bound, step, m), 'consistent', 'at the tolerance: consistent, with the margin or not');
  assert.equal(pvFieldVerdict(bound - 601, bound, step), 'below', 'without the margin: below');
  assert.equal(pvFieldVerdict(bound - 601, bound, step, m), 'pending', 'in the band: no verdict, neither trust nor revoke');
  assert.equal(pvFieldVerdict(bound - 1500, bound, step, m), 'pending', 'at the tolerance and the margin: still none');
  assert.equal(pvFieldVerdict(bound - 1501, bound, step, m), 'below', 'beyond both: below');
  assert.equal(pvFieldVerdict(0, bound, step, m), 'below', 'a field reading 0 is found below once the bound has its evidence');
  assert.equal(pvFieldVerdict(bound - 601, bound, step, -900), 'below', 'a negative margin is none (the consistent side is judged first)');
  assert.equal(pvFieldVerdict(0, 7 * step, step, m), 'pending', 'short of the evidence: pending, as before');
});

test('★★★ slotMaxRiseWh: the strings\' solar over the window at the headroom, plus one SoC step; strings set to none allow the step alone; no ceiling without a strings figure or a positive capacity', () => {
  assert.equal(BRIDGE_PV_RISE_HEADROOM, 1.25);
  // Today's layout (10 + 4 × 400 W = 5.6 kW) on a 28.89 kWh slot over 5 minutes: 583.33 + 288.9 Wh.
  const five = slotMaxRiseWh(5600, 5 * 60_000, 28_890) as number;
  assert.ok(Math.abs(five - (5600 * 1.25 * 5 / 60 + 288.9)) < 1e-9, String(five));
  // It scales with the window and the strings; a zero-length window still allows the step.
  assert.ok(Math.abs((slotMaxRiseWh(5600, 15 * 60_000, 28_890) as number) - (5600 * 1.25 / 4 + 288.9)) < 1e-9);
  assert.ok(Math.abs((slotMaxRiseWh(9000, 5 * 60_000, 28_890) as number) - (9000 * 1.25 * 5 / 60 + 288.9)) < 1e-9);
  assert.equal(slotMaxRiseWh(5600, 0, 28_890), 288.9);
  // A Core set to hv=0,lv=0 makes no solar: one step a window, whatever the window's length (the 12-11 jump on such a Core is refused).
  assert.equal(slotMaxRiseWh(0, 300_000, 28_890), 288.9);
  assert.equal(slotMaxRiseWh(0, 900_000, 28_890), 288.9);
  for (const w of [null, undefined, -1, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(slotMaxRiseWh(w, 300_000, 28_890), null, `strings ${w}`);
  for (const c of [null, undefined, 0, -5, Number.NaN]) assert.equal(slotMaxRiseWh(5600, 300_000, c), null, `capacity ${c}`);
});

test('★★★ 2026-12-11 replayed on the step: near full the percent jumps 91 → 99 % in one window with no grid input — a rise the strings cannot make is refused and re-anchored, not booked as solar; the next windows infer from the new anchor', () => {
  const cap = 28_230; // slot 2's capacity that day
  const max = slotMaxRiseWh(5600, 5 * 60_000, cap) as number; // 865.6 Wh
  // The day so far: the envelope at 3.9 kWh, the percent at 91 %, the Core supplying 150 Wh in the window.
  const st = { anchorPct: 80, cumAcNetWh: 790, envWh: 3_900 };
  const before = inferPvStep(st, { pctStart: 91, pctEnd: 91, acNetWh: 150, capWh: cap, covered: true, maxRiseWh: max });
  assert.ok(before.pvWh != null && before.refusedRiseWh === undefined, 'an ordinary window passes');
  const jump = inferPvStep(before.state, { pctStart: 91, pctEnd: 99, acNetWh: 150, capWh: cap, covered: true, maxRiseWh: max });
  assert.equal(jump.pvWh, null, 'the 8 steps are not solar');
  assert.deepEqual(jump.state, { anchorPct: 99, cumAcNetWh: 0, envWh: 0 }, 're-anchored at the window\'s end, as an uncovered window is (a representation pin: keeping the envelope instead behaves the same)');
  const expectedRise = (before.state as { cumAcNetWh: number }).cumAcNetWh + 150 + ((99 - 80) / 100) * cap - (before.state as { envWh: number }).envWh;
  assert.ok(Math.abs((jump.refusedRiseWh as number) - expectedRise) < 1e-6 && (jump.refusedRiseWh as number) > max, `refused ${jump.refusedRiseWh}`);
  // Without the ceiling the same window books the jump as solar (the shipped v1.213.2 behaviour).
  const old = inferPvStep(before.state, { pctStart: 91, pctEnd: 99, acNetWh: 150, capWh: cap, covered: true });
  assert.ok(Math.abs((old.pvWh as number) - expectedRise) < 1e-6 && old.refusedRiseWh === undefined);
  // After the re-anchor: the Core supplies 150 Wh and holds 99 % → 150 Wh of solar, nothing of the jump.
  const next = inferPvStep(jump.state, { pctStart: 99, pctEnd: 99, acNetWh: 150, capWh: cap, covered: true, maxRiseWh: max });
  assert.equal(next.pvWh, 150);
});

test('★★ the ceiling judges the ENVELOPE\'s rise: a percent that climbs back to where the envelope stands is not refused, a rise at the ceiling passes, one Wh over it does not; null, absent or non-finite is no ceiling', () => {
  const cap = 28_672;
  // The envelope stands 2 kWh above the current figure (the Core ran the house from its battery since).
  const st = { anchorPct: 50, cumAcNetWh: 0, envWh: 2_000 };
  // +10 % (2.87 kWh) in a window: the figure ends 0.87 kWh above the envelope — the envelope rises 0.87 kWh.
  const r = inferPvStep(st, { pctStart: 50, pctEnd: 60, acNetWh: 0, capWh: cap, covered: true, maxRiseWh: 900 });
  assert.ok(Math.abs((r.pvWh as number) - (2_867.2 - 2_000)) < 1e-6, String(r.pvWh));
  // At the ceiling exactly: passes. One Wh under the rise: refused. (The rise as the step computes it, to the last bit.)
  const rise = 0 + ((60 - 50) / 100) * cap - 2_000;
  assert.ok(inferPvStep(st, { pctStart: 50, pctEnd: 60, acNetWh: 0, capWh: cap, covered: true, maxRiseWh: rise }).pvWh != null);
  const over = inferPvStep(st, { pctStart: 50, pctEnd: 60, acNetWh: 0, capWh: cap, covered: true, maxRiseWh: rise - 1 });
  assert.equal(over.pvWh, null);
  assert.ok(Math.abs((over.refusedRiseWh as number) - rise) < 1e-6);
  for (const m of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const x = inferPvStep(st, { pctStart: 50, pctEnd: 90, acNetWh: 0, capWh: cap, covered: true, maxRiseWh: m });
    assert.ok(x.pvWh != null && x.pvWh > 9_000 && x.refusedRiseWh === undefined, `no ceiling for ${m}`);
  }
  // An uncovered window is re-anchored whatever the ceiling, and refuses no rise.
  const u = inferPvStep(st, { pctStart: 50, pctEnd: 90, acNetWh: 0, capWh: cap, covered: false, maxRiseWh: 1 });
  assert.equal(u.refusedRiseWh, undefined);
});

/* ── the two power sensors ───────────────────────────────────────────────── */

const ONLINE = { fleetPv: 0, fleetBatteryNet: 0 };

test('★★★ at night every dark slot is bridged: Battery Net = Σ −chW, Fleet PV = 0, ready', () => {
  const devices = { [PANEL]: panel(NIGHT, [-1145, -1145, -1119]), [C1]: core(C1, false), [C2]: core(C2, false), [C3]: core(C3, false) };
  const f = bridgeFleetFlow(ONLINE, devices, NIGHT, () => false, PHX);
  assert.equal(f.ready, true);
  assert.equal(f.bridgedSlots, 3);
  assert.equal(f.fleetBatteryNet, 3409);
  assert.equal(f.fleetPv, 0);
  assert.deepEqual(f.slots.map((s) => s.basis), ['night', 'night', 'night']);
});

test('★★★ in daylight the PV field is the solar figure and battery = −chW − pv, trusted or unchecked; a field found below, or absent, is no figure at all', () => {
  const src = [{ pvHighWatts: 2000, pvLowWatts: 500 }, { pvHighWatts: 0, pvLowWatts: 0 }, { pvHighWatts: 1000, pvLowWatts: 0 }];
  const devices = { [PANEL]: panel(NOON, [-500, -800, 300], {}, src), [C1]: core(C1, false), [C2]: core(C2, false), [C3]: core(C3, false) };
  const trusted = bridgeFleetFlow({ fleetPv: 100, fleetBatteryNet: 50 }, devices, NOON, () => true, PHX);
  assert.equal(trusted.ready, true);
  assert.equal(trusted.fleetPv, 100 + 2500 + 0 + 1000);
  // battery: 50 + (500 − 2500) + (800 − 0) + (−300 − 1000) = −2450 (charging)
  assert.equal(trusted.fleetBatteryNet, 50 - 2000 + 800 - 1300);
  assert.deepEqual(trusted.slots.map((s) => s.basis), ['measured', 'measured', 'measured']);
  // Unchecked: the same figures (the two sum to the slot meter whatever the field reads).
  const unchecked = bridgeFleetFlow({ fleetPv: 100, fleetBatteryNet: 50 }, devices, NOON, () => false, PHX);
  assert.deepEqual([unchecked.ready, unchecked.fleetPv, unchecked.fleetBatteryNet], [true, 3600, -2450], 'a present field publishes before its check');
  assert.deepEqual(unchecked.slots.map((s) => s.basis), ['unchecked', 'unchecked', 'unchecked']);
  assert.equal((unchecked.fleetPv as number) + (unchecked.fleetBatteryNet as number), 150 + 500 + 800 - 300, 'PV + battery = Σ −chW + the online sums: the consumption the dashboard derives');
  // Found below today: withheld.
  const below = bridgeFleetFlow(ONLINE, devices, NOON, () => 'below', PHX);
  assert.equal(below.ready, false, 'a field the check has found short is not published');
  assert.equal(below.fleetPv, null);
  assert.equal(below.fleetBatteryNet, null);
  const oneBelow = bridgeFleetFlow(ONLINE, devices, NOON, (_p, slot) => (slot === 2 ? 'below' : slot === 1), PHX);
  assert.equal(oneBelow.ready, false, 'one unbridgeable slot withholds both figures');
  assert.deepEqual(oneBelow.slots.map((s) => s.basis), ['measured', 'unbridgeable', 'unchecked']);
  // Absent: withheld, trusted or not.
  const bare = panel(NOON, [-500, -800, 300], {}, [{ pvWatts: null, pvHighWatts: null, pvLowWatts: null }, {}, {}]);
  const absent = bridgeFleetFlow(ONLINE, { ...devices, [PANEL]: bare }, NOON, () => true, PHX);
  assert.deepEqual([absent.ready, absent.fleetPv, absent.fleetBatteryNet, absent.slots[0].basis], [false, null, null, 'unbridgeable'], 'no field: no figure, never a made-up 0');
});

test('★★★ two panels: a second panel that drops off the cloud with its Core leaves that slot out; the house figures still publish', () => {
  const GARAGE = 'HD31XXX00XXX0002';
  const CG = 'Y711XXX00XXX0009';
  const garage: Any = {
    ...panel(NOON, [-300]), sn: GARAGE, online: false, lastQuotaAtMs: NIGHT - 60 * 60_000,
  };
  garage.projection = { ...garage.projection, sources: [{ slot: 1, sn: CG, isConnected: true, batteryPercentage: 50, fullCap: 30_720, pvWatts: null, pvHighWatts: null, pvLowWatts: null }] };
  const house = panel(NOON, [-500, -500, 0]);
  house.projection.sources = house.projection.sources.slice(0, 2);
  const plant = (at: number): Any => {
    const devices: Any = {
      [PANEL]: house, [GARAGE]: garage,
      [C1]: { ...live(C1, at), lastQuotaAtMs: at },
      [C2]: { ...live(C2, at), lastQuotaAtMs: at },
      [CG]: { ...core(CG, false, true), onlineChangedAtMs: NIGHT - 60 * 60_000 },
    };
    devices[C1].projection = { ...devices[C1].projection, pvTotalWatts: 2000 };
    devices[C2].projection = { ...devices[C2].projection, pvTotalWatts: 1500 };
    return devices;
  };
  const agg = aggregateFleetFlow(plant(NOON));
  assert.equal(agg.fleetPv, 3500, 'the two house Cores');
  for (const at of [NOON, NIGHT]) {
    const devices = plant(at);
    const f = bridgeFleetFlow({ fleetPv: agg.fleetPv, fleetBatteryNet: agg.fleetBatteryNetDisplay }, devices, at, () => true, PHX);
    assert.deepEqual([f.ready, f.fleetPv, f.fleetBatteryNet, f.bridgedSlots], [true, 3500, agg.fleetBatteryNetDisplay, 0], new Date(at).toISOString());
    assert.deepEqual(f.slots.map((s) => [s.panelSn, s.sn, s.basis, s.leftOut]), [[GARAGE, CG, 'unbridgeable', true]]);
    const r = publishReadiness({ devices, alerts: [], alertsComplete: true, speakerLastProbeAt: 1, forecast: null, runway: null, clipping: null,
      curtailment: null, carbon: null, tariff: null, degradation: null, nowMs: at, flowBridge: f } as Any);
    assert.equal(r.flowBridged, true, 'Fleet PV and Battery Net publish the house Cores');
  }
  // A single panel that is itself cloud-offline with every Core dark: nothing is summed, both withheld (as before the bridge).
  const alone: Any = { [GARAGE]: garage, [CG]: plant(NIGHT)[CG] };
  const g = bridgeFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, alone, NIGHT, () => true, PHX);
  assert.deepEqual([g.ready, g.bridgedSlots], [true, 0]);
  const r = publishReadiness({ devices: alone, alerts: [], alertsComplete: true, speakerLastProbeAt: 1, forecast: null, runway: null, clipping: null,
    curtailment: null, carbon: null, tariff: null, degradation: null, nowMs: NIGHT, flowBridge: g } as Any);
  assert.equal(r.flowBridged, false);
});

test('★★ a stale panel bridges nothing; an all-online fleet is unchanged by the bridge', () => {
  const stale = { [PANEL]: panel(NIGHT, [-1145, -1145, -1119], { lastQuotaAtMs: NIGHT - 400_000 }), [C1]: core(C1, false), [C2]: live(C2, NIGHT), [C3]: live(C3, NIGHT) };
  const f = bridgeFleetFlow({ fleetPv: 0, fleetBatteryNet: 1800 }, stale, NIGHT, () => true, PHX);
  assert.equal(f.ready, false);
  assert.equal(f.fleetBatteryNet, null);
  assert.equal(slotPowerBasis(darkHomeSlots(stale, NIGHT)[0], NIGHT, true, PHX), 'unbridgeable');
  const online = { [PANEL]: panel(NIGHT, [-1145, -1145, -1119]), [C1]: live(C1, NIGHT), [C2]: live(C2, NIGHT), [C3]: live(C3, NIGHT) };
  const g = bridgeFleetFlow({ fleetPv: 4500, fleetBatteryNet: 2700 }, online, NIGHT, () => false, PHX);
  assert.deepEqual([g.fleetPv, g.fleetBatteryNet, g.bridgedSlots, g.ready, g.ownCores], [4500, 2700, 0, true, 3]);
});

test('held pack keys of a Core: both persisted shapes, and no other Core\'s rows', () => {
  const keys = [
    `pack_lastwhid_${C1}:${C1}-P1_chg`, `pack_lastwhid_${C1}:${C1}-P1_dsg`, `pack_lastwh_${C1}_3_chg`,
    `pack_lastwhid_${C2}:${C2}-P1_chg`, `pack_base_${C1}_3_chg`, 'fleet_pv_wh', `bridge_dark_${C1}:${C1}-P1`,
  ];
  assert.deepEqual(heldPackKeysOf(C1, keys), [`${C1}:${C1}-P1`, `${C1}|3`]);
});

test('★★ every home Core listed offline but its own MQTT data arriving after the flip: each counts at its own reading, and both power figures publish', () => {
  const off = (sn: string): Any => ({ ...live(sn, NIGHT), online: false, onlineChangedAtMs: NIGHT - 60_000 });
  const devices: Any = { [PANEL]: panel(NIGHT, [-1145, -1145, -1119]), [C1]: off(C1), [C2]: off(C2), [C3]: off(C3) };
  const agg = aggregateFleetFlow(devices);
  assert.deepEqual([agg.fleetPv, agg.fleetBatteryNetDisplay], [0, 0], 'precondition: none is listed online');
  const f = bridgeFleetFlow({ fleetPv: agg.fleetPv, fleetBatteryNet: agg.fleetBatteryNetDisplay }, devices, NIGHT, () => false, PHX);
  assert.deepEqual([f.ready, f.ownCores, f.bridgedSlots, f.fleetPv, f.fleetBatteryNet], [true, 3, 0, 4500, 2700]);
  assert.deepEqual(darkHomeSlots(devices, NIGHT), [], 'not dark: their own readings arrive');
  const r = publishReadiness({ devices, alerts: [], alertsComplete: true, speakerLastProbeAt: 1, forecast: null, runway: null, clipping: null,
    curtailment: null, carbon: null, tariff: null, degradation: null, nowMs: NIGHT, flowBridge: f } as Any);
  assert.equal(r.flow, false, 'the Cores-only flows: none listed online');
  assert.equal(r.flowBridged, true, 'Fleet PV and Battery Net: every figure a reading');
  // Data from BEFORE the flip is its last report, not a reading after it: dark at the flip.
  const stale: Any = { ...devices, [C1]: { ...off(C1), onlineChangedAtMs: NIGHT + 1 } };
  assert.deepEqual(offlineHomeCores(stale, NIGHT + 2).get(C1), { offlineSinceMs: NIGHT + 1, bridged: false });
});

/* ══ v1.188.1 review round 2 ════════════════════════════════════════════════ */

test('★★★ the flow sensors (AC Import, Fleet Total In / Out) on the same notion as Battery Net: every Core frozen online mid grid-charge, the slots at 0 W — not 15 kW of held AC input', () => {
  // Each Core's quota began failing during a 5 kW grid charge; the charge has ended and the slots read 0 W.
  const frozen = (sn: string): Any => ({
    ...core(sn, true), lastTelemetryAtMs: NIGHT - 30 * 60_000, contentChangedAtMs: NIGHT - 30 * 60_000,
    projection: { kind: 'dpu', soc: 80, pvTotalWatts: 0, totalInWatts: 5000, totalOutWatts: 0, acInWatts: 5000, packs: [{ outputWatts: 0, inputWatts: 4800 }] },
  });
  const devices: Any = { [PANEL]: panel(NIGHT, [0, 0, 0]), [C1]: frozen(C1), [C2]: frozen(C2), [C3]: frozen(C3) };
  const agg = aggregateFleetFlow(devices);
  assert.equal(agg.acIn, 15000, 'precondition: the online sums carry the held figures');
  const f = bridgeFleetFlow({ fleetPv: agg.fleetPv, fleetBatteryNet: agg.fleetBatteryNetDisplay, acIn: agg.acIn, fleetIn: agg.fleetIn, fleetOut: agg.fleetOut }, devices, NIGHT, () => false, PHX);
  assert.equal(f.bridgedSlots, 3);
  assert.deepEqual([f.acIn, f.fleetIn, f.fleetOut, f.fleetBatteryNet], [0, 0, 0, 0], 'the slots: no AC exchange, nothing held');
  // Cores dark delivering through their slots at night: AC out and no input.
  const dark: Any = { [PANEL]: panel(NIGHT, [-1145, -1145, -1119]), [C1]: core(C1, false, false), [C2]: core(C2, false, false), [C3]: core(C3, false, false) };
  const g = bridgeFleetFlow({ fleetPv: 0, fleetBatteryNet: 0, acIn: 0, fleetIn: 0, fleetOut: 0 }, dark, NIGHT, () => false, PHX);
  assert.deepEqual([g.acIn, g.fleetIn, g.fleetOut], [0, 0, 3409]);
  // A force charge through the slots: AC input, which Fleet Total In carries too.
  const charging: Any = { ...dark, [PANEL]: panel(NIGHT, [5300, 5300, 5300]) };
  const h = bridgeFleetFlow({ fleetPv: 0, fleetBatteryNet: 0, acIn: 0, fleetIn: 0, fleetOut: 0 }, charging, NIGHT, () => false, PHX);
  assert.deepEqual([h.acIn, h.fleetIn, h.fleetOut], [15900, 15900, 0]);
});

test('★★ the flow sensors: a dark slot on a stale panel withholds them (unknown, never a partial sum); in daylight with the PV field found short Fleet Total In is unknown, AC Import and Fleet Total Out are the slots', () => {
  const dark = (p: Any): Any => ({ [PANEL]: p, [C1]: core(C1, false, false), [C2]: core(C2, false, false), [C3]: core(C3, false, false) });
  const online = { fleetPv: 0, fleetBatteryNet: 0, acIn: 0, fleetIn: 0, fleetOut: 0 };
  const stale = bridgeFleetFlow(online, dark(panel(NIGHT, [-1000, -1000, -1000], { lastQuotaAtMs: NIGHT - 400_000 })), NIGHT, () => false, PHX);
  assert.deepEqual([stale.acIn, stale.fleetIn, stale.fleetOut], [null, null, null]);
  const day = bridgeFleetFlow(online, dark(panel(NOON, [-500, -500, 200])), NOON, () => 'below', PHX);
  assert.deepEqual([day.acIn, day.fleetIn, day.fleetOut, day.fleetPv], [200, null, 1000, null]);
  const unchecked = bridgeFleetFlow(online, dark(panel(NOON, [-500, -500, 200])), NOON, () => false, PHX);
  assert.deepEqual([unchecked.acIn, unchecked.fleetIn, unchecked.fleetOut, unchecked.fleetPv], [200, 200, 1000, 0], 'the field present (0 W), unchecked: Fleet Total In adds it');
  // No such input given (a caller that passes only the two power figures): null, never a 0.
  const bare = bridgeFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, dark(panel(NIGHT, [-1000, -1000, -1000])), NIGHT, () => false, PHX);
  assert.deepEqual([bare.acIn, bare.fleetIn, bare.fleetOut], [null, null, null]);
});

test('★★★ a dark Core listed connected by two panels (one panel\u2019s source list stale) is metered once, at one slot: Battery Net and the rollup count it once', () => {
  const P2 = 'HD31XXX00XXX0002';
  const twoPanels = (staleFirst: boolean): Any => {
    const a = panel(NIGHT, [-1000, 0, 0]);
    const b = { ...panel(NIGHT, [-1000, 0, 0]), sn: P2, ...(staleFirst ? {} : { lastQuotaAtMs: NIGHT - 400_000 }) };
    if (staleFirst) a.lastQuotaAtMs = NIGHT - 400_000;
    for (const p of [a, b]) for (const s of p.projection.sources) if (s.sn !== C1) s.isConnected = false;
    return { [PANEL]: a, [P2]: b, [C1]: core(C1, false, false) };
  };
  const fresh = twoPanels(false);
  fresh[P2].lastQuotaAtMs = NIGHT - 30_000;
  assert.equal(darkHomeSlots(fresh, NIGHT).length, 1, 'one slot, not two');
  const f = bridgeFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, fresh, NIGHT, () => false, PHX);
  assert.deepEqual([f.fleetBatteryNet, f.bridgedSlots], [1000, 1], 'not 2000 W');
  // The listing on the panel whose reading is fresh is the one read, whatever the device map's order.
  for (const staleFirst of [true, false]) {
    const ds = twoPanels(staleFirst);
    const slots = darkHomeSlots(ds, NIGHT);
    assert.equal(slots.length, 1);
    assert.equal(slots[0].panelSn, staleFirst ? P2 : PANEL, 'the fresh panel\u2019s listing');
    assert.equal(slots[0].panelFresh, true);
    assert.deepEqual(bridgeFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, ds, NIGHT, () => false, PHX).fleetBatteryNet, 1000, 'bridgeable at the fresh listing');
  }
  // The rollup books one window: 10 min at 1 kW out.
  const rows = new Map<string, { wh: number; ts: number }>();
  const samples = (sn: string, metric: string, since: number, until: number) =>
    metric === 'src1_w' && (sn === PANEL || sn === P2) ? Array.from({ length: 11 }, (_, i) => ({ ts: NIGHT - 10 * 60_000 + i * 60_000, value: -1000 })).filter((p) => p.ts >= since && p.ts <= until) : [];
  rows.set('bridge_battery_charge_wh', { wh: 0, ts: NIGHT - 10 * 60_000 });
  const b = createEnergyBridge({
    readLifetime: (k) => rows.get(k) ?? { wh: 0, ts: 0 }, writeLifetime: (k, wh, ts) => { rows.set(k, { wh, ts }); }, deleteLifetime: (k) => { rows.delete(k); },
    listLifetimeKeys: () => [...rows.keys()], query: samples, coreRatio: () => null, site: () => PHX, log: () => {},
  });
  const r = b.rollup({ generatedAt: NIGHT, devices: fresh }, NIGHT);
  assert.equal(r.slots.length, 1);
  assert.ok(Math.abs(r.dischargeWh - 1000 * 10 / 60) < 0.5, `one window booked: ${r.dischargeWh.toFixed(1)} Wh`);
});

test('★★ slotVerdicts: the Cores counted at their own reading, and the PV of each slot wherever the sensors read the field (trusted or unchecked), not where it was found short', () => {
  const devices: Any = { [PANEL]: panel(NOON, [-500, -500, -500], {}, [{ pvHighWatts: 2000 }, { pvHighWatts: 2000 }, {}]), [C1]: core(C1, false, false), [C2]: core(C2, false, false), [C3]: live(C3, NOON) };
  const f = bridgeFleetFlow({ fleetPv: 1500, fleetBatteryNet: 900 }, devices, NOON, (_p, slot) => (slot === 1 ? true : 'below'), PHX);
  const v = slotVerdicts(f);
  assert.deepEqual([...v.own], [C3]);
  assert.deepEqual([...v.measuredPvW.entries()], [[`${PANEL}#1`, 2000]], 'slot 1 trusted; slot 2 found short, so not measured');
  const g = bridgeFleetFlow({ fleetPv: 1500, fleetBatteryNet: 900 }, devices, NOON, (_p, slot) => slot === 1, PHX);
  assert.deepEqual([...slotVerdicts(g).measuredPvW.entries()], [[`${PANEL}#1`, 2000], [`${PANEL}#2`, 2000]], 'slot 2 unchecked: the card and the timers read what the sensors publish');
});

test('projectionPacksComplete: the pack count is known and met', () => {
  const d = (packs: number, count: number | null): Any => ({ sn: C1, projection: { kind: 'dpu', packCount: count, packs: Array.from({ length: packs }, (_, i) => ({ num: i + 1 })) } });
  assert.equal(projectionPacksComplete(d(2, 2)), true);
  assert.equal(projectionPacksComplete(d(1, 2)), false, 'a pack not reported yet');
  assert.equal(projectionPacksComplete(d(2, null)), false, 'the count unknown');
  assert.equal(projectionPacksComplete({ sn: C1 } as Any), false, 'no projection');
});

test('★★ held pack keys with the device map: the packs the projection carries; with none, every row but a pack another chassis carries now', () => {
  const keys = [`pack_lastwhid_${C1}:${C1}-P1_chg`, `pack_lastwhid_${C1}:${C1}-POLD_chg`, `pack_lastwhid_${C1}:MOVED_chg`, `pack_lastwh_${C1}_3_chg`];
  const withProj: Any = { [C1]: { sn: C1, projection: { kind: 'dpu', packs: [{ num: 1, packSn: `${C1}-P1` }, { num: 3, packSn: null }] } } };
  assert.deepEqual(heldPackKeysOf(C1, keys, withProj), [`${C1}:${C1}-P1`, `${C1}|3`]);
  const noProj: Any = { [C1]: { sn: C1 }, [C2]: { sn: C2, projection: { kind: 'dpu', packs: [{ num: 1, packSn: 'MOVED' }] } } };
  assert.deepEqual(heldPackKeysOf(C1, keys, noProj), [`${C1}:${C1}-P1`, `${C1}:${C1}-POLD`, `${C1}|3`], 'the pack now in another chassis is not marked');
});

/* ── v1.207.0: the capacity a dark slot is counted on ─────────────────────── */

const NAMEPLATE = 30_720;
const HELD_AT = Date.parse('2026-10-14T23:52:00-07:00');

test('★★★ slotCapacity: the ratio × the nameplate, capped at the nameplate; no answer keeps the figure last resolved, else none — never the nameplate in place of a known ratio; no nameplate, no figure', () => {
  const held: BridgeCoreRatio = { ratio: 28_227 / NAMEPLATE, basis: 'held', atMs: HELD_AT };
  const a = slotCapacity(NAMEPLATE, held, undefined);
  assert.ok(Math.abs((a.wh as number) - 28_227) < 1e-6, `${a.wh}`);
  assert.deepEqual([a.basis, a.atMs, a.ratio], ['held', HELD_AT, 28_227 / NAMEPLATE]);
  // A pack list reading above its design is not a slot larger than its nameplate.
  assert.deepEqual(slotCapacity(NAMEPLATE, { ratio: 1.05, basis: 'measured', atMs: NOON }, undefined), { wh: NAMEPLATE, ratio: 1, basis: 'measured', atMs: NOON });
  // The tracker did not answer: the figure last resolved stands.
  assert.deepEqual(slotCapacity(NAMEPLATE, null, a), { wh: a.wh, ratio: a.ratio, basis: 'unavailable', atMs: HELD_AT });
  // ... and with none there is no figure: never the nameplate.
  assert.deepEqual(slotCapacity(NAMEPLATE, null, undefined), { wh: null, ratio: null, basis: 'unavailable', atMs: null });
  // An answer that is not a positive number is no answer.
  for (const bad of [0, -0.9, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(slotCapacity(NAMEPLATE, { ratio: bad, basis: 'held', atMs: HELD_AT }, a), { wh: a.wh, ratio: a.ratio, basis: 'unavailable', atMs: HELD_AT }, `${bad}`);
    assert.equal(slotCapacity(NAMEPLATE, { ratio: bad, basis: 'held', atMs: HELD_AT }, undefined).wh, null, `${bad}`);
  }
  // The panel reports no capacity for the slot: no figure, whatever was resolved before.
  for (const np of [null, 0, -1, Number.NaN]) {
    assert.deepEqual(slotCapacity(np, held, a), { wh: null, ratio: null, basis: 'no-nameplate', atMs: null }, `${np}`);
  }
});

test('★★ bridgeSlotLabel: "slot 2" on one panel; the panel\'s name with two; never a serial (a panel named by its serial, or unnamed, reads "panel")', () => {
  const P2 = 'HD31XXX00XXX0002';
  const one: Any = { [PANEL]: panel(NOON, [0, 0, 0]) };
  assert.equal(bridgeSlotLabel(one, PANEL, 2), 'slot 2');
  const two: Any = { [PANEL]: panel(NOON, [0, 0, 0], { deviceName: 'Garage panel' }), [P2]: { ...panel(NOON, [0, 0, 0]), sn: P2, deviceName: P2 } };
  assert.equal(bridgeSlotLabel(two, PANEL, 2), 'Garage panel slot 2');
  assert.equal(bridgeSlotLabel(two, P2, 3), 'panel slot 3', 'a name that is the serial is not printed');
  assert.equal(bridgeSlotLabel({ ...two, [P2]: { ...two[P2], deviceName: `SHP2 ${P2}` } }, P2, 3), 'panel slot 3', 'nor a name that carries it');
  assert.equal(bridgeSlotLabel({ ...two, [P2]: { ...two[P2], deviceName: '  ' } }, P2, 1), 'panel slot 1');
  assert.equal(bridgeSlotLabel(two, 'HD31XXX00XXX0009', 1), 'panel slot 1', 'a panel not in the device map');
});

test('★★★ slotCapacityLogText: each basis word for word; a held instant outside the Date range prints "at an unknown time" and never throws', () => {
  const cap = (over: Partial<BridgeSlotCapacity>): BridgeSlotCapacity => ({ wh: 28_227, ratio: 28_227 / NAMEPLATE, basis: 'held', atMs: HELD_AT, ...over });
  assert.equal(slotCapacityLogText('slot 2', cap({}), NAMEPLATE),
    'energy bridge: slot 2 is counted on 28.23 kWh — ×0.9188 of its 30.72 kWh nameplate, its Core\'s last measured ratio, of 2026-10-15T06:52:00.000Z (held)');
  assert.equal(slotCapacityLogText('slot 2', cap({ basis: 'measured', atMs: NOON }), NAMEPLATE),
    'energy bridge: slot 2 is counted on 28.23 kWh — ×0.9188 of its 30.72 kWh nameplate, the ratio in its Core\'s listed pack figures (measured)');
  assert.equal(slotCapacityLogText('slot 2', cap({ basis: 'min-known', atMs: null }), NAMEPLATE),
    'energy bridge: slot 2 is counted on 28.23 kWh — ×0.9188 of its 30.72 kWh nameplate, the lowest ratio the capacity tracker holds: it holds none for this slot\'s Core (min-known)');
  assert.equal(slotCapacityLogText('slot 2', { wh: NAMEPLATE, ratio: 1, basis: 'nameplate', atMs: null }, NAMEPLATE),
    'energy bridge: slot 2 is counted on its 30.72 kWh nameplate — the capacity tracker holds no ratio for any Core (nameplate)');
  assert.equal(slotCapacityLogText('slot 2', cap({ basis: 'unavailable' }), NAMEPLATE),
    'energy bridge: slot 2 stays counted on 28.23 kWh — the capacity tracker did not answer (unavailable)');
  assert.equal(slotCapacityLogText('slot 2', { wh: null, ratio: null, basis: 'unavailable', atMs: null }, NAMEPLATE),
    'energy bridge: slot 2 has no capacity figure — the capacity tracker did not answer; the inferred basis and the PV-field check do not run for it (unavailable)');
  assert.equal(slotCapacityLogText('slot 2', { wh: null, ratio: null, basis: 'no-nameplate', atMs: null }, null),
    'energy bridge: slot 2 has no capacity figure — the panel reports no capacity for the slot; the inferred basis and the PV-field check do not run for it');
  // A finite instant new Date() cannot print (toISOString throws RangeError past ±8.64e15 ms): words, not a throw.
  assert.throws(() => new Date(9e15).toISOString(), RangeError);
  for (const bad of [9e15, -9e15, Number.NaN, Number.POSITIVE_INFINITY, null]) {
    assert.equal(heldAtText(bad), 'at an unknown time', `${bad}`);
    assert.equal(slotCapacityLogText('slot 2', cap({ atMs: bad }), NAMEPLATE),
      'energy bridge: slot 2 is counted on 28.23 kWh — ×0.9188 of its 30.72 kWh nameplate, its Core\'s last measured ratio, at an unknown time (held)', `${bad}`);
  }
  assert.equal(heldAtText(8.64e15), 'of +275760-09-13T00:00:00.000Z', 'the last instant a Date holds still prints');
});

/** One dark Core on slot 1 (cloud-offline since before this process saw it), metered at night every 5 minutes from `T0`;
 *  `answers[i]` is the tracker's answer at rollup i (the last one repeats). */
function capacityRun(answers: Array<BridgeCoreRatio | null>, opts: {
  t0?: number; devices?: (now: number, i: number) => Any; log?: (m: string, logs: string[]) => void; rollups?: number; pct?: (t: number) => number;
  /** The slot's PV field, W (default 0), and whether an earlier day's check left it trusted (the persisted row). */
  fieldW?: number; trusted?: boolean;
  /** No panel row exists in [from, to] (the recorder writes none while the panel's reading is held). */
  rowGap?: [number, number];
} = {}) {
  const t0 = opts.t0 ?? NIGHT;
  const MIN = 60_000;
  const store = new Map<string, { wh: number; ts: number }>([[BRIDGE_CHARGE_KEY, { wh: 0, ts: t0 }]]);
  if (opts.trusted) store.set(bridgePvSeenKey(PANEL, 1), { wh: 2000, ts: t0 - 86_400_000 });
  const logs: string[] = [];
  const asked: Array<[string, string]> = [];
  let i = 0;
  const series = (metric: string, t: number): number | null =>
    metric === 'src1_w' ? -1000 : metric === 'src1_pct' ? (opts.pct ?? (() => 50))(t) : metric === 'src1_pv_w' ? (opts.fieldW ?? 0) : null;
  const b = createEnergyBridge({
    readLifetime: (k) => store.get(k) ?? { wh: 0, ts: 0 },
    writeLifetime: (k, wh, ts) => { store.set(k, { wh, ts }); },
    deleteLifetime: (k) => { store.delete(k); },
    listLifetimeKeys: () => [...store.keys()],
    query: (sn, metric, since, until) => {
      if (sn !== PANEL || series(metric, t0) == null) return [];
      const out: Array<{ ts: number; value: number }> = [];
      for (let t = t0 - 15 * MIN; t <= until; t += MIN) {
        if (t >= since && !(opts.rowGap && t >= opts.rowGap[0] && t <= opts.rowGap[1])) out.push({ ts: t, value: series(metric, t) as number });
      }
      return out;
    },
    coreRatio: (panelSn, sn) => { asked.push([panelSn, sn]); return answers[Math.min(i, answers.length - 1)]; },
    site: () => PHX,
    log: (m) => { if (opts.log) opts.log(m, logs); else logs.push(m); },
  });
  const one = (now: number): Any => ({ [PANEL]: panel(now, [-1000, 0, 0], {}, [{}, { isConnected: false }, { isConnected: false }]), [C1]: core(C1, false) });
  const results: Any[] = [];
  let devices: Any = one(t0);
  const n = opts.rollups ?? answers.length;
  for (i = 0; i < n; i++) {
    const now = t0 + (i + 1) * 5 * MIN;
    devices = (opts.devices ?? one)(now, i);
    results.push(b.rollup({ generatedAt: now, devices } as Any, now));
  }
  const capLines = (): string[] => logs.filter((l) => / counted on | has no capacity figure /.test(l));
  return { b, logs, capLines, results, asked, devices, store, end: t0 + n * 5 * MIN };
}

test('★★★ T3 — the capacity basis is logged once, and on every change of basis or figure; never a serial', () => {
  const lo = 28_227 / NAMEPLATE;
  const hi = 29_879 / NAMEPLATE;
  const r = capacityRun([
    { ratio: lo, basis: 'held', atMs: HELD_AT },
    { ratio: lo, basis: 'held', atMs: HELD_AT },          // the same: no line
    { ratio: lo, basis: 'measured', atMs: NIGHT },        // the same figure on another basis: a line
    { ratio: hi, basis: 'measured', atMs: NIGHT },        // another figure: a line
    null,                                                 // the tracker does not answer: the figure stands, a line
    { ratio: 1, basis: 'nameplate', atMs: null },
    { ratio: lo, basis: 'min-known', atMs: null },
  ]);
  assert.deepEqual(r.capLines(), [
    'energy bridge: slot 1 is counted on 28.23 kWh — ×0.9188 of its 30.72 kWh nameplate, its Core\'s last measured ratio, of 2026-10-15T06:52:00.000Z (held)',
    'energy bridge: slot 1 is counted on 28.23 kWh — ×0.9188 of its 30.72 kWh nameplate, the ratio in its Core\'s listed pack figures (measured)',
    'energy bridge: slot 1 is counted on 29.88 kWh — ×0.9726 of its 30.72 kWh nameplate, the ratio in its Core\'s listed pack figures (measured)',
    'energy bridge: slot 1 stays counted on 29.88 kWh — the capacity tracker did not answer (unavailable)',
    'energy bridge: slot 1 is counted on its 30.72 kWh nameplate — the capacity tracker holds no ratio for any Core (nameplate)',
    'energy bridge: slot 1 is counted on 28.23 kWh — ×0.9188 of its 30.72 kWh nameplate, the lowest ratio the capacity tracker holds: it holds none for this slot\'s Core (min-known)',
  ]);
  for (const l of r.capLines()) assert.ok(!l.includes(PANEL) && !l.includes(C1), `a serial in: ${l}`);
  assert.deepEqual(r.asked[0], [PANEL, C1], 'the tracker is asked for the slot\'s Core on its panel');
  assert.equal(r.asked.length, 7, 'at every rollup: no cache');
  // The debug block carries the figure last resolved, per slot.
  assert.deepEqual(r.b.debug(r.devices, r.end).capacity, [{ slot: `${PANEL}_1`, wh: lo * NAMEPLATE, ratio: lo, basis: 'min-known', atMs: null }]);
  // With more than one panel the line names the panel, by name.
  const P2 = 'HD31XXX00XXX0002';
  const two = capacityRun([{ ratio: lo, basis: 'held', atMs: HELD_AT }], {
    devices: (now) => ({
      [PANEL]: panel(now, [-1000, 0, 0], { deviceName: 'Garage panel' }, [{}, { isConnected: false }, { isConnected: false }]),
      [P2]: { ...panel(now, [0, 0, 0], {}, [{ isConnected: false }, { isConnected: false }, { isConnected: false }]), sn: P2, deviceName: 'House panel' },
      [C1]: core(C1, false),
    }),
  });
  assert.deepEqual(two.capLines(), ['energy bridge: Garage panel slot 1 is counted on 28.23 kWh — ×0.9188 of its 30.72 kWh nameplate, its Core\'s last measured ratio, of 2026-10-15T06:52:00.000Z (held)']);
});

test('★★★ a tracker that never answers: no capacity figure, logged once — the window is not inferred on the nameplate; and a slot the panel reports no capacity for is not asked about', () => {
  // Daylight, the percent rising a point every 5 minutes, the field untrusted: only the inferred basis could book solar.
  const pct = (t: number): number => 50 + Math.floor((t - NOON) / 300_000);
  const r = capacityRun([null], { t0: NOON, rollups: 4, pct });
  assert.deepEqual(r.capLines(), ['energy bridge: slot 1 has no capacity figure — the capacity tracker did not answer; the inferred basis and the PV-field check do not run for it (unavailable)']);
  for (const w of r.results.map((x) => x.slots[0])) assert.deepEqual([w.basis, w.reason, w.pvWh], ['unbridgeable', 'no capacity for the slot', 0]);
  assert.deepEqual(r.b.debug(r.devices, r.end).capacity, [{ slot: `${PANEL}_1`, wh: null, ratio: null, basis: 'unavailable', atMs: null }]);
  assert.deepEqual(r.b.debug(r.devices, r.end).pvChecks, []);
  // The same windows with an answer are inferred on it: one step is 1 % of the capacity counted on.
  const ok = capacityRun([{ ratio: 28_227 / NAMEPLATE, basis: 'held', atMs: HELD_AT }], { t0: NOON, rollups: 4, pct });
  assert.equal(ok.results[3].slots[0].basis, 'inferred');
  assert.ok(Math.abs(ok.b.debug(ok.devices, ok.end).pvChecks[0].stepWh - 282.27) < 1e-9);
  // No nameplate for the slot: no figure, and the tracker is not asked.
  const none = capacityRun([{ ratio: 0.95, basis: 'held', atMs: HELD_AT }], {
    t0: NOON, rollups: 2, pct,
    devices: (now) => ({ [PANEL]: panel(now, [-1000, 0, 0], {}, [{ fullCap: null }, { isConnected: false }, { isConnected: false }]), [C1]: core(C1, false) }),
  });
  assert.deepEqual(none.capLines(), ['energy bridge: slot 1 has no capacity figure — the panel reports no capacity for the slot; the inferred basis and the PV-field check do not run for it']);
  assert.deepEqual(none.asked, []);
  assert.equal(none.results[1].slots[0].reason, 'no capacity for the slot');
});

test('★★★ the figure a daylight window counts on is the one resolved at that rollup: a changed figure is used in the window it changes in, and no answer keeps the last figure in use (the inferred basis and the check go on)', () => {
  const lo = 28_227 / NAMEPLATE;
  const hi = 29_879 / NAMEPLATE;
  // Daylight, the percent rising a point every 5 minutes, the field untrusted: the window is inferred on the capacity in use.
  const pct = (t: number): number => 50 + Math.floor((t - NOON) / 300_000);
  const heldLo: BridgeCoreRatio = { ratio: lo, basis: 'held', atMs: HELD_AT };
  const stepOf = (r: ReturnType<typeof capacityRun>): number => r.b.debug(r.devices, r.end).pvChecks[0].stepWh;
  const base = capacityRun([heldLo, heldLo, heldLo], { t0: NOON, pct });
  assert.equal(stepOf(base), (lo * NAMEPLATE) / 100, 'three rollups on the held figure: one step is 1 % of it');
  // The fourth answer is another figure: the window of that same rollup counts on it, as its line and the debug block say.
  const changed = capacityRun([heldLo, heldLo, heldLo, { ratio: hi, basis: 'held', atMs: NOON }], { t0: NOON, pct });
  assert.equal(changed.capLines().length, 2);
  assert.match(changed.capLines()[1], /^energy bridge: slot 1 is counted on 29\.88 kWh — ×0\.9726 /);
  assert.equal(changed.b.debug(changed.devices, changed.end).capacity[0].wh, hi * NAMEPLATE);
  assert.equal(stepOf(changed), (hi * NAMEPLATE) / 100, 'the check\'s step at the rollup the figure changed at is 1 % of the NEW figure, never the previous one');
  assert.equal(changed.results[3].slots[0].basis, 'inferred');
  // The tracker stops answering in daylight: the last figure stays IN USE, not only in the line.
  const silent = capacityRun([heldLo, heldLo, heldLo, null, null], { t0: NOON, pct });
  assert.deepEqual(silent.capLines().slice(1), ['energy bridge: slot 1 stays counted on 28.23 kWh — the capacity tracker did not answer (unavailable)']);
  for (const i of [3, 4]) assert.deepEqual([silent.results[i].slots[0].basis, silent.results[i].slots[0].reason], ['inferred', undefined], `rollup ${i}: still inferred on the kept figure`);
  assert.equal(stepOf(silent), (lo * NAMEPLATE) / 100, 'the check runs on the kept figure');
  assert.ok(silent.results[4].slots[0].pvWh > 0, 'and the window books its inferred solar');
});

test('★★ a figure that moves by less than a whole Wh logs no line, and the window still counts on the figure as resolved', () => {
  const lo = 28_227 / NAMEPLATE;
  const pct = (t: number): number => 50 + Math.floor((t - NOON) / 300_000);
  const r = capacityRun([
    { ratio: lo, basis: 'held', atMs: HELD_AT }, { ratio: lo, basis: 'held', atMs: HELD_AT }, { ratio: lo, basis: 'held', atMs: HELD_AT },
    { ratio: (28_227 + 0.4) / NAMEPLATE, basis: 'held', atMs: HELD_AT },
  ], { t0: NOON, pct });
  assert.equal(r.capLines().length, 1, 'one line: 28,227.0 and 28,227.4 Wh are the same whole Wh');
  assert.ok(Math.abs(r.b.debug(r.devices, r.end).pvChecks[0].stepWh - 282.274) < 1e-9, 'the figure in use is the one resolved, to the fraction');
});

test('★★ a trusted field with no capacity figure is still booked as measured: the tracker never answers, so nothing is inferred and no check runs, and the field\'s own integral is the solar', () => {
  const pct = (t: number): number => 50 + Math.floor((t - NOON) / 300_000);
  const r = capacityRun([null], { t0: NOON, rollups: 3, pct, fieldW: 1200, trusted: true });
  assert.deepEqual(r.capLines(), ['energy bridge: slot 1 has no capacity figure — the capacity tracker did not answer; the inferred basis and the PV-field check do not run for it (unavailable)']);
  for (const x of r.results) {
    assert.equal(x.slots[0].basis, 'measured');
    assert.ok(Math.abs(x.slots[0].pvWh - 1200 * 5 / 60) < 0.5, `the field's integral: ${x.slots[0].pvWh}`);
  }
  assert.deepEqual(r.b.debug(r.devices, r.end).pvChecks, [], 'no check without a capacity');
  assert.equal(r.b.isTrusted(PANEL, 1), true, 'and the trust stands');
  // The same field untrusted: nothing to book it on.
  const u = capacityRun([null], { t0: NOON, rollups: 3, pct, fieldW: 1200 });
  for (const x of u.results) assert.deepEqual([x.slots[0].basis, x.slots[0].reason, x.slots[0].pvWh], ['unbridgeable', 'no capacity for the slot', 0]);
});

test('★★ a rollup that holds its window resolves no capacity and logs no line: the line follows at the first rollup that books the slot', () => {
  const held: BridgeCoreRatio = { ratio: 28_227 / NAMEPLATE, basis: 'held', atMs: HELD_AT };
  // No panel row from the watermark to the first rollup (the last one 6 minutes old: a gap the next window can bridge).
  const r = capacityRun([held], { rollups: 1, rowGap: [NIGHT, NIGHT + 5 * 60_000] });
  assert.equal(r.results[0].held, true, 'precondition: the first rollup holds its window');
  assert.deepEqual([r.capLines(), r.asked.length, r.b.debug(r.devices, r.end).capacity], [[], 0, []], 'nothing resolved, nothing logged');
  const two = capacityRun([held], { rollups: 2, rowGap: [NIGHT, NIGHT + 5 * 60_000] });
  assert.deepEqual([two.results[0].held === true, two.results[1].held === true], [true, false]);
  assert.deepEqual(two.capLines(), ['energy bridge: slot 1 is counted on 28.23 kWh — ×0.9188 of its 30.72 kWh nameplate, its Core\'s last measured ratio, of 2026-10-15T06:52:00.000Z (held)']);
  assert.equal(two.asked.length, 1);
});

test('★★★ a second dark span of the same slot logs its capacity line again; and nothing is resolved or logged while the slot is not dark', () => {
  const held: BridgeCoreRatio = { ratio: 28_227 / NAMEPLATE, basis: 'held', atMs: HELD_AT };
  const darkAt = (now: number): Any => ({ [PANEL]: panel(now, [-1000, 0, 0], {}, [{}, { isConnected: false }, { isConnected: false }]), [C1]: core(C1, false) });
  const liveAt = (now: number): Any => ({ ...darkAt(now), [C1]: live(C1, now) });
  // Rollups 0-1 dark, 2-3 the Core reports, 4-5 dark again.
  const r = capacityRun([held], { rollups: 6, devices: (now, i) => (i === 2 || i === 3 ? liveAt(now) : darkAt(now)) });
  const line = 'energy bridge: slot 1 is counted on 28.23 kWh — ×0.9188 of its 30.72 kWh nameplate, its Core\'s last measured ratio, of 2026-10-15T06:52:00.000Z (held)';
  assert.deepEqual(r.capLines(), [line, line], 'one line per dark span');
  assert.equal(r.asked.length, 4, 'asked at the four dark rollups only');
  // While the Core reports the slot has no capacity entry.
  const mid = capacityRun([held], { rollups: 3, devices: (now, i) => (i === 2 ? liveAt(now) : darkAt(now)) });
  assert.deepEqual(mid.b.debug(mid.devices, mid.end).capacity, []);
  // A fleet that never goes dark: the tracker is never asked and no line is logged.
  const never = capacityRun([held], { rollups: 3, devices: (now) => liveAt(now) });
  assert.deepEqual([never.asked.length, never.logs.length], [0, 0]);
});

test('★★ a capacity line that cannot be logged does not stop the rollup: the figure is recorded, the window is booked, and the line is not retried', () => {
  const held: BridgeCoreRatio = { ratio: 28_227 / NAMEPLATE, basis: 'held', atMs: HELD_AT };
  let thrown = 0;
  const r = capacityRun([held], {
    rollups: 3,
    log: (m, logs) => { if (m.includes(' counted on ')) { thrown += 1; throw new Error('log sink failed'); } logs.push(m); },
  });
  assert.equal(thrown, 1, 'the line was attempted once');
  assert.equal(r.results.length, 3, 'every rollup returned');
  for (const x of r.results) assert.ok(Math.abs(x.dischargeWh - 1000 * 5 / 60) < 0.5, `the window is booked: ${x.dischargeWh}`);
  assert.deepEqual(r.b.debug(r.devices, r.end).capacity.map((c) => [c.basis, Math.round(c.wh as number)]), [['held', 28_227]]);
});
