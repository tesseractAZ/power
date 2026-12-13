/**
 * v1.188.1 — the energy bridge, driven through the REAL recorder (lifetime rollup, emitted totals,
 * BMS hand-over, restart). The transitions themselves (a dark flip between rollups, a blip, a
 * second dark span) are in recorderEnergyBridgeTransitions.test.ts.
 *
 * Live shape, 2026-10-14 23:52 → 10-16 MST: all home Cores cloud-offline, the Smart Home Panel 2
 * fresh, its three source slots metering ≈ −1145 / −1145 / −1119 W (the Cores supplying ~3.4 kW).
 * Home Assistant read battery in/out 0/0 and solar 0.0 kWh for 10-15 and 10-16. With the bridge:
 *  - at night the slots' outflow is battery out, at ~3.4 kWh/h; a night grid charge is battery in,
 *    never solar;
 *  - in daylight the PV that charges the Cores is inferred from the slots' net output plus the
 *    stored-energy rise (an unverified 0 W panel PV field is not "no PV"), or read from the field
 *    once it has been checked against that inferred lower bound (and dropped when it falls below);
 *  - when the Cores report again, their BMS counters jump by the dark days' throughput; the
 *    published totals do not jump (the bridge already counted it) and never step down — also when
 *    MQTT battery data still arrives while the cloud lists them offline, or arrives just before the
 *    online flip from early in the dark span;
 *  - the day/night test is judged at the configured install site;
 *  - a restart mid-outage keeps all of it.
 * Test serials are placeholders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  loadPlant, near, MIN, H, PANEL, CORES, PACKS, PACK_MAH_TO_WH, FULL_CAP_MAH, NAMEPLATE_WH, DISCHARGE_W,
} from './helpers/energyBridgePlant.js';

const { Plant, cleanup } = await loadPlant('ef-energy-bridge-');
const { BRIDGE_MAX_WINDOW_MS, BRIDGE_PV_EVIDENCE_STEPS, BRIDGE_PV_VERDICT_HOLD_MS, BRIDGE_PV_GENUINE_WH, bridgePvSeenKey, pvFieldTolerance } = await import('../src/energyBridge.js');
test.after(cleanup);

/* ── the 10-15 shape ─────────────────────────────────────────────────────── */

test('★★★ Cores dark at night, slots discharging 3.4 kW for 4 h → battery out rises ~3.4 kWh/h; battery in and PV stay flat', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    const before = p.read();
    p.goDark(DISCHARGE_W);
    p.run(240);
    const after = p.read();
    const expected = 3409 * 4 - 3409 / 60; // the first minute after the flip has no sample yet
    near(after.dsg - before.dsg, expected, expected * 0.01, 'battery out bridged');
    near(after.chg - before.chg, 0, 1, 'battery in');
    near(after.pv - before.pv, 0, 1, 'PV at night');
    const dbg = p.rec.batteryLifetimeDebug();
    near(dbg.bridge.dischargeWh, expected, expected * 0.01, 'the bridge row');
    assert.equal(dbg.bridge.markers.length, CORES.length * PACKS, 'every held pack is marked for the hand-over');
    assert.equal(p.logs.filter((l) => l.includes('metering its battery and solar at panel')).length, CORES.length, 'one line per Core');
  } finally { p.close(); }
});

test('★★★ daylight, grid 0, the Cores supplying 300 W each while PV charges them: battery in and PV production rise (an unverified 0 W field is not "no PV")', () => {
  const t0 = Date.parse('2026-10-15T09:00:00-07:00');
  const p = new Plant(t0);
  try {
    // The Cores' capacity ratio, measured while they reported (v1.207.0: the tracker's held ratio, not the recorded pack
    // rows): 56,000 of 60,000 mAh a pack, 28,672 Wh of the slot's 30,720 Wh nameplate.
    p.seedCapacityRatios(Object.fromEntries(CORES.map((sn) => [sn, FULL_CAP_MAH / 60_000])), t0 - H);
    p.darkAtFirstSight();
    p.frozenProjection = false; // the live case: dark since before the restart, no projection
    p.sourceWatts = [-300, -300, -300];
    p.pct = [40, 40, 40];
    p.panelSamples(t0);
    const before = p.read();
    // SoC +1 % every 8 min for 4 h: 40 → 70 %. The panel's PV field reads 0 throughout.
    let mins = 0;
    const rise = (): void => { mins += 1; p.pct = CORES.map(() => 40 + Math.floor(mins / 8)); };
    p.run(70, rise);
    // ★★ A field reading 0 against a bound past 2 kWh is a genuine shortfall (pvVerdictHolds): acted on
    // at the first verdict, not after the hour; the power sensors then withhold the slot.
    assert.equal(p.logs.filter((l) => l.includes('the field is not trusted (the inferred basis stays)')).length, CORES.length, 'the verdict within 70 min, on the 2 kWh margin');
    const mid = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([mid.ready, mid.fleetPv, mid.fleetBatteryNet], [false, null, null], 'a field found short is withheld from the power sensors');
    assert.deepEqual(mid.slots.map((s) => s.basis), ['unbridgeable', 'unbridgeable', 'unbridgeable']);
    p.run(170, rise);
    const after = p.read();
    const capWh = 5 * FULL_CAP_MAH * PACK_MAH_TO_WH; // 28,672 Wh
    const storedWh = (p.pct[0] - 40) / 100 * capWh;
    const perSlotPv = 300 * 4 + storedWh;
    near(after.pv - before.pv, 3 * perSlotPv, 3 * capWh / 100 + 30, 'PV production inferred');
    near(after.chg - before.chg, 3 * storedWh, 3 * capWh / 100 + 30, 'battery in');
    near(after.dsg - before.dsg, 0, 1, 'battery out: the 300 W the Cores supplied came from PV');
    assert.ok(after.pv - before.pv > 20_000, 'a 0 W reading from a field never seen working was not taken as PV = 0');
    const dbg = p.rec.batteryLifetimeDebug().bridge;
    assert.deepEqual(dbg.trustedSlots, [], 'a field reading 0 W under a rising charge is below the bound');
    assert.equal(dbg.lastRollup?.slots[0].basis, 'inferred');
    const verdicts = p.logs.filter((l) => l.includes('the field is not trusted (the inferred basis stays)'));
    assert.equal(verdicts.length, CORES.length, 'one verdict line per slot, with both figures');
    assert.match(verdicts[0], /PV field read 0\.00 kWh since \S+ against the inferred lower bound [\d.]+ kWh \(one SoC step 0\.29 kWh, tolerance [\d.]+ kWh\) — below it by more than the tolerance since \S+: the field is not trusted \(the inferred basis stays\) — the power sensors withhold the slot/);
  } finally { p.close(); }
});

/* ── the panel's PV field: checked against the inferred lower bound ─────────── */

/** Daylight, Cores dark since before the restart; each slot: PV `pvW` W, of which `outW` crosses
 *  to the panel and the rest charges the Core (its percent rising on the nameplate basis). */
function sunnyPlant(t0: number): InstanceType<typeof Plant> {
  const p = new Plant(t0);
  p.darkAtFirstSight();
  p.frozenProjection = false;
  p.pct = [40, 40, 40];
  return p;
}
const STEP_WH = NAMEPLATE_WH / 100; // 307.2 Wh, no pack capacity recorded
function sunny(p: InstanceType<typeof Plant>, minutes: number, slot: { outW: number; pvW: number; fieldW: number }, stored: { wh: number }): void {
  p.sourceWatts = [-slot.outW, -slot.outW, -slot.outW];
  p.pvW = [slot.fieldW, slot.fieldW, slot.fieldW];
  p.run(minutes, () => {
    stored.wh += (slot.pvW - slot.outW) / 60;
    p.pct = CORES.map(() => 40 + Math.floor(stored.wh / STEP_WH));
  });
}

test('★★★ a panel PV field that reads the solar the Cores take in is trusted once the inferred bound has risen enough, logged with both figures; then battery = slot net − PV', () => {
  const p = sunnyPlant(Date.parse('2026-10-15T11:00:00-07:00'));
  try {
    p.panelSamples(p.clock);
    const before = p.read();
    const stored = { wh: 0 };
    sunny(p, 5, { outW: 500, pvW: 2500, fieldW: 2500 }, stored);
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.trustedSlots, [], 'one reading proves nothing: inferred while the check is pending');
    assert.equal(p.rec.batteryLifetimeDebug().bridge.pvChecks[0].verdict, 'pending');
    assert.equal(p.rec.batteryLifetimeDebug().bridge.lastRollup?.slots[0].basis, 'inferred', 'the rollup books the inferred basis until the field is trusted');
    // v1.190.1 — the power sensors read the present field at once, unchecked: PV + battery = the slot meter.
    const early = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([early.ready, early.fleetPv, early.fleetBatteryNet], [true, 7500, 3 * 500 - 7500], 'published before the check, on the field');
    assert.deepEqual(early.slots.map((s) => s.basis), ['unchecked', 'unchecked', 'unchecked']);
    sunny(p, 145, { outW: 500, pvW: 2500, fieldW: 2500 }, stored);
    const after = p.read();
    const dbg = p.rec.batteryLifetimeDebug().bridge;
    assert.deepEqual(dbg.trustedSlots, [`${PANEL}_1`, `${PANEL}_2`, `${PANEL}_3`]);
    const lines = p.logs.filter((l) => l.includes('the field is trusted from now on'));
    assert.equal(lines.length, CORES.length);
    const m = /PV field read ([\d.]+) kWh since \S+ against the inferred lower bound ([\d.]+) kWh \(one SoC step 0\.31 kWh, tolerance ([\d.]+) kWh\) — within the tolerance since (\S+): the field is trusted/.exec(lines[0]);
    assert.ok(m, lines[0]);
    assert.ok(Number(m[2]) >= BRIDGE_PV_EVIDENCE_STEPS * STEP_WH / 1000 - 0.005, `trusted only after ${BRIDGE_PV_EVIDENCE_STEPS} steps of evidence: ${m[2]}`);
    assert.ok(Number(m[1]) >= Number(m[2]) - Number(m[3]), 'the field read at least the bound less the tolerance');
    near(Number(m[3]) * 1000, pvFieldTolerance(Number(m[2]) * 1000, STEP_WH), 6, 'the tolerance logged is max(two steps, 15 %)');
    // ★★ The verdict held one hour before it acted (a transient within the hour changes nothing).
    const heldSince = Date.parse(m[4]);
    const actedAt = p.clock - (145 - 120) * MIN; // trusted at about 2 h: 8 steps of evidence (~1 h) + the hour
    assert.ok(heldSince <= actedAt - BRIDGE_PV_VERDICT_HOLD_MS + MIN && heldSince >= p.clock - 150 * MIN, `held since ${m[4]}`);
    assert.equal(dbg.lastRollup?.slots[0].basis, 'measured');
    // 2½ hours: the early windows inferred (a lower bound, one step either way), the rest the field.
    near(after.pv - before.pv, 3 * 2500 * 2.5, 3 * STEP_WH + 30, 'PV');
    near(after.chg - before.chg, 3 * 2000 * 2.5, 3 * STEP_WH + 30, 'battery in = PV − slot output');
    near(after.dsg - before.dsg, 0, 1, 'battery out');
    // The power sensors follow the slots and the field.
    const f = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f.ready, f.fleetPv, f.fleetBatteryNet], [true, 7500, 3 * 500 - 7500]);
    // ★★ The trust is saved: after a restart the power sensors read the field at once.
    p.restart();
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.trustedSlots, [`${PANEL}_1`, `${PANEL}_2`, `${PANEL}_3`], 'trust survives the restart');
    const g = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([g.ready, g.fleetPv, g.fleetBatteryNet], [true, 7500, 3 * 500 - 7500]);
  } finally { p.close(); }
});

test('★★★ a panel PV field that reads half the solar (e.g. only the battery-charging share) is never trusted: the inferred basis stays, and once the shortfall has held an hour the power sensors withhold it', () => {
  const p = sunnyPlant(Date.parse('2026-10-15T11:00:00-07:00'));
  try {
    p.panelSamples(p.clock);
    const before = p.read();
    const stored = { wh: 0 };
    sunny(p, 60, { outW: 500, pvW: 2500, fieldW: 1250 }, stored);
    // One hour in: the bound has just reached its 8 steps of evidence; the shortfall (half of ~2.5 kWh)
    // is over the tolerance but under the genuine 2 kWh, so the below verdict waits its hour. Until
    // then the field is read unchecked: the dashboard's consumption is the slot meter's either way.
    const hour = p.rec.batteryLifetimeDebug().bridge;
    assert.deepEqual(hour.trustedSlots, []);
    assert.ok(hour.pvChecks[0].verdict !== 'consistent', JSON.stringify(hour.pvChecks[0]));
    assert.ok(!p.logs.some((l) => l.includes('the field is not trusted')), 'no verdict acted on yet');
    const f1 = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f1.ready, f1.fleetPv, f1.fleetBatteryNet], [true, 3 * 1250, 3 * (500 - 1250)], 'published unchecked while the check runs');
    sunny(p, 90, { outW: 500, pvW: 2500, fieldW: 1250 }, stored);
    const after = p.read();
    const dbg = p.rec.batteryLifetimeDebug().bridge;
    assert.deepEqual(dbg.trustedSlots, []);
    assert.equal(dbg.lastRollup?.slots[0].basis, 'inferred');
    assert.equal(dbg.pvChecks[0].verdict, 'below');
    assert.equal(p.logs.filter((l) => l.includes('the field is not trusted (the inferred basis stays)')).length, CORES.length);
    // The inferred lower bound, not the half-reading field: PV within a step of the truth per slot.
    near(after.pv - before.pv, 3 * 2500 * 2.5, 3 * STEP_WH + 30, 'PV');
    const f = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f.ready, f.fleetPv, f.fleetBatteryNet], [false, null, null], 'a field found short is no instantaneous figure');
    assert.deepEqual(f.slots.map((s) => s.basis), ['unbridgeable', 'unbridgeable', 'unbridgeable']);
  } finally { p.close(); }
});

test('★★★ a trusted field that falls below the bound (PV passing through to the house is missing from it) is revoked, logged with both figures', () => {
  const p = sunnyPlant(Date.parse('2026-10-15T10:00:00-07:00'));
  try {
    // Trusted by an earlier day's check (the persisted row a previous process left).
    for (let s = 1; s <= 3; s++) p.putLifetime(bridgePvSeenKey(PANEL, s), 2000, p.clock - 24 * H);
    p.restart();
    assert.equal(p.rec.batteryLifetimeDebug().bridge.trustedSlots.length, 3);
    p.panelSamples(p.clock);
    const stored = { wh: 0 };
    sunny(p, 60, { outW: 500, pvW: 2500, fieldW: 2500 }, stored);
    const hour = p.rec.batteryLifetimeDebug().bridge.pvChecks[0];
    assert.ok(hour.verdict !== 'below' && hour.candidate !== 'below', `an honest hour: ${JSON.stringify(hour)}`);
    assert.ok(!p.logs.some((l) => l.includes('no longer trusted')));
    // The house draws 1500 W through each Core; the field now reads only the 1000 W into the battery.
    const before = p.read();
    sunny(p, 120, { outW: 1500, pvW: 2500, fieldW: 1000 }, stored);
    const after = p.read();
    const revoked = p.logs.filter((l) => l.includes('the field is no longer trusted (back to the inferred basis)'));
    assert.equal(revoked.length, CORES.length);
    assert.match(revoked[0], /PV field read [\d.]+ kWh since \S+ against the inferred lower bound [\d.]+ kWh \(one SoC step 0\.31 kWh, tolerance [\d.]+ kWh\) — below it by more than the tolerance since \S+: the field is no longer trusted \(back to the inferred basis\) — the power sensors withhold the slot/);
    const dbg = p.rec.batteryLifetimeDebug().bridge;
    assert.deepEqual(dbg.trustedSlots, []);
    assert.ok(!p.lifetimeKeys().some((k) => k.startsWith('bridge_pvseen_')), 'the persisted trust is deleted');
    assert.equal(dbg.lastRollup?.slots[0].basis, 'inferred');
    // What the field missed before the revocation is bounded by the genuine shortfall that acts at
    // once (2 kWh per slot) plus the inferred basis's step after it, not by the two hours.
    assert.ok(after.pv - before.pv > 3 * (2 * 2500 - BRIDGE_PV_GENUINE_WH - 2 * STEP_WH) - 60, `PV over the two hours ${(after.pv - before.pv).toFixed(0)} Wh`);
    const f = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.equal(f.ready, false, 'the power sensors no longer read the field');
    assert.deepEqual(f.slots.map((s) => s.basis), ['unbridgeable', 'unbridgeable', 'unbridgeable']);
  } finally { p.close(); }
});

test('★★★ 2026-10-18 replayed: an honest field reading 8 % under the bound all day stays trusted and both power sensors publish through the afternoon (the one-step rule had revoked each slot by 0.29-0.32 kWh and blanked the Energy dashboard from 11:15 to dusk); no counter steps down', () => {
  // Phoenix, 07:00 → 17:00 MST, every Core dark since before the restart. The field reads 92 % of the
  // solar, as the three live slots did against the bound (0.90-0.97 over the day): with a one-step
  // tolerance that is a shortfall once the bound passes ~3.8 kWh.
  const p = sunnyPlant(Date.parse('2026-10-18T07:00:00-07:00'));
  try {
    p.panelSamples(p.clock);
    const stored = { wh: 0 };
    // Morning to mid-afternoon: 2.5 kW of PV per Core, 1 kW of it to the house (the pool rising).
    sunny(p, 6 * 60, { outW: 1000, pvW: 2500, fieldW: 2300 }, stored);
    const midday = p.rec.batteryLifetimeDebug().bridge;
    assert.deepEqual(midday.trustedSlots, [`${PANEL}_1`, `${PANEL}_2`, `${PANEL}_3`], 'trusted by midday');
    const f1 = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f1.ready, f1.fleetPv, f1.fleetBatteryNet], [true, 3 * 2300, 3 * (1000 - 2300)]);
    // Afternoon: the house draws 3 kW through each Core while the PV falls to 1.5 kW (the pool 44 → 17 %).
    sunny(p, 4 * 60, { outW: 3000, pvW: 1500, fieldW: 1380 }, stored);
    const dusk = p.rec.batteryLifetimeDebug().bridge;
    assert.deepEqual(dusk.trustedSlots, [`${PANEL}_1`, `${PANEL}_2`, `${PANEL}_3`], 'still trusted at dusk');
    assert.ok(!p.logs.some((l) => l.includes('no longer trusted')), 'no revocation all day');
    assert.equal(dusk.lastRollup?.slots[0].basis, 'measured');
    const f2 = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f2.ready, f2.fleetPv, f2.fleetBatteryNet], [true, 3 * 1380, 3 * (3000 - 1380)], 'published through the afternoon');
    // The check's figures: 8 % under a bound past 15 kWh is over two steps (the one-step rule's
    // revocation) and within max(two steps, 15 %).
    const c = dusk.pvChecks[0];
    assert.equal(c.verdict, 'consistent');
    assert.ok(c.inferredWh > 15_000 && c.fieldWh / c.inferredWh > 0.9 && c.fieldWh / c.inferredWh < 0.95, `${c.fieldWh.toFixed(0)} / ${c.inferredWh.toFixed(0)}`);
    assert.ok(c.inferredWh - c.fieldWh > 2 * c.stepWh, 'the shortfall is over two steps: the fraction governs');
    assert.ok(c.inferredWh - c.fieldWh < c.toleranceWh, 'and within the tolerance');
  } finally { p.close(); }
});

test('★★★ a trusted field that lags the slot meter by ten minutes across a 1 → 5 kW ramp reads short of the tolerance for a while: a below CANDIDATE the growing tolerance absorbs within the hour — not revoked, the sensors keep publishing', () => {
  const p = sunnyPlant(Date.parse('2026-10-15T09:00:00-07:00'));
  try {
    for (let s = 1; s <= 3; s++) p.putLifetime(bridgePvSeenKey(PANEL, s), 2000, p.clock - 24 * H);
    p.restart();
    p.panelSamples(p.clock);
    const stored = { wh: 0 };
    sunny(p, 60, { outW: 200, pvW: 1000, fieldW: 1000 }, stored);
    // The ramp: 5 kW into each Core, 1 kW of it to the house; the field reports the old 1 kW for ten more minutes.
    sunny(p, 10, { outW: 1000, pvW: 5000, fieldW: 1000 }, stored);
    sunny(p, 20, { outW: 1000, pvW: 5000, fieldW: 5000 }, stored);
    const mid = p.rec.batteryLifetimeDebug().bridge;
    assert.equal(mid.pvChecks[0].candidate, 'below', `a candidate, not a verdict: ${JSON.stringify(mid.pvChecks[0])}`);
    assert.notEqual(mid.pvChecks[0].verdict, 'below');
    assert.deepEqual(mid.trustedSlots, [`${PANEL}_1`, `${PANEL}_2`, `${PANEL}_3`]);
    const f1 = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f1.ready, f1.fleetPv], [true, 15_000], 'the sensors keep the field');
    sunny(p, 60, { outW: 1000, pvW: 5000, fieldW: 5000 }, stored);
    const later = p.rec.batteryLifetimeDebug().bridge;
    assert.ok(!p.logs.some((l) => l.includes('no longer trusted')), 'the transient never revoked the field');
    assert.deepEqual(later.trustedSlots, [`${PANEL}_1`, `${PANEL}_2`, `${PANEL}_3`]);
    assert.notEqual(later.pvChecks[0].candidate, 'below', 'the candidate was dropped as the tolerance grew past the lag');
    assert.equal(later.lastRollup?.slots[0].basis, 'measured');
  } finally { p.close(); }
});

/* ── v1.213.3: a percent that moves without the energy (the packs' BMS recalibrating near full) ── */

/** sunny(), with the three packs' percent stepping up `jump.perMin` steps a minute over the first `jump.minutes` minutes on top of
 *  the stored energy (the BMS recalibrating: 2026-12-11, 86 → 99 % in minutes under a steady field), the offset kept after. */
function sunnyWithJump(
  p: InstanceType<typeof Plant>, minutes: number, slot: { outW: number; pvW: number; fieldW: number }, stored: { wh: number },
  bms: { steps: number }, jump: { perMin: number; minutes: number },
): void {
  p.sourceWatts = [-slot.outW, -slot.outW, -slot.outW];
  p.pvW = [slot.fieldW, slot.fieldW, slot.fieldW];
  p.run(minutes, (_t, m) => {
    stored.wh += (slot.pvW - slot.outW) / 60;
    if (m <= jump.minutes) bms.steps += jump.perMin;
    p.pct = CORES.map(() => 40 + Math.floor(stored.wh / STEP_WH) + bms.steps);
  });
}
const RISE_LINE = /^energy bridge: slot (\d)'s state of charge read (\d+) → (\d+) % over (\d+) min, a rise of ([\d.]+) kWh where its solar can make at most ([\d.]+) kWh — the window is not inferred: the inferred bound restarts from (\d+) % and the PV field check (restarts|keeps its below verdict)$/;

function trustedJumpDay(): { p: InstanceType<typeof Plant>; stored: { wh: number }; bms: { steps: number } } {
  const p = sunnyPlant(Date.parse('2026-12-11T10:00:00-07:00'));
  for (let s = 1; s <= 3; s++) p.putLifetime(bridgePvSeenKey(PANEL, s), 2000, p.clock - 24 * H);
  p.restart();
  p.panelSamples(p.clock);
  const stored = { wh: 0 };
  // Two honest hours: 2.5 kW of PV per Core, 500 W of it to the house; the field reads the solar. The bound reaches ~5 kWh.
  sunny(p, 120, { outW: 500, pvW: 2500, fieldW: 2500 }, stored);
  return { p, stored, bms: { steps: 0 } };
}

test('★★★ v1.213.3 — 2026-12-11 replayed through the recorder: the packs\' percent jumps 12 steps in 3 minutes under an honest, steady field; the window is refused as a rise the strings cannot make (logged per slot), and the trusted field is NOT revoked — it was, at 12:39 / 13:24 / 14:19', () => {
  const { p, stored, bms } = trustedJumpDay();
  try {
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.trustedSlots, [`${PANEL}_1`, `${PANEL}_2`, `${PANEL}_3`]);
    const before = p.read();
    const n0 = p.logs.length;
    // The jump (3.69 kWh of percent in one window), then 90 minutes more of the same sun: the hour a below verdict would hold.
    sunnyWithJump(p, 95, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 4, minutes: 3 });
    const after = p.read();
    const lines = p.logs.slice(n0).filter((l) => l.startsWith('energy bridge: slot ') && l.includes('state of charge read'));
    assert.equal(lines.length, CORES.length, `one refused window per slot: ${lines.join(' | ')}`);
    for (const [i, l] of lines.entries()) {
      const m = RISE_LINE.exec(l);
      assert.ok(m, l);
      assert.equal(Number(m[1]), i + 1);
      const d = Number(m[3]) - Number(m[2]);
      assert.ok(d === 12 || d === 13, `the 12 steps of the jump, and the step the sun may have made in the window: ${d}`);
      assert.equal(m[7], m[3], 'the bound restarts from the window\'s end');
      // The ceiling logged: today's strings (5.6 kW) at 1.25 over the 5-minute window, plus one step of the slot's capacity.
      near(Number(m[6]) * 1000, 5600 * 1.25 * 5 / 60 + STEP_WH, 6, 'at most');
      assert.ok(Number(m[5]) > 12 * STEP_WH / 1000, `the rise refused: ${m[5]} kWh`);
    }
    assert.ok(!p.logs.some((l) => l.includes('no longer trusted')), 'the honest field is not revoked');
    const dbg = p.rec.batteryLifetimeDebug().bridge;
    assert.deepEqual(dbg.trustedSlots, [`${PANEL}_1`, `${PANEL}_2`, `${PANEL}_3`]);
    assert.equal(dbg.lastRollup?.slots[0].basis, 'measured');
    assert.notEqual(dbg.pvChecks[0].verdict, 'below');
    // The field is the solar booked: 95 minutes of 2.5 kW per slot, none of the jump.
    near(after.pv - before.pv, 3 * 2500 * 95 / 60, 3 * 30, 'PV');
    const f = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f.ready, f.fleetPv], [true, 7500], 'the power sensors keep publishing');
  } finally { p.close(); }
});

test('★★★ v1.213.3 — the ceiling is each slot\'s own strings (PV_STRINGS, read by the recorder, a slot override included): on an array large enough to make the jump, the same day revokes the honest field as v1.213.2 did — the false revocation the ceiling prevents', () => {
  const saved = process.env.PV_STRINGS;
  // 200 kW a Core (no window's rise is beyond it), except slot 2: today's 10 + 4 × 400 W.
  process.env.PV_STRINGS = 'hv=100x2000,lv=0; slot2=hv=10x400,lv=4x400';
  try {
    const { p, stored, bms } = trustedJumpDay();
    try {
      const n0 = p.logs.length;
      sunnyWithJump(p, 95, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 4, minutes: 3 });
      const refused = p.logs.slice(n0).filter((l) => l.includes('state of charge read'));
      assert.equal(refused.length, 1, refused.join(' | '));
      assert.match(refused[0], /^energy bridge: slot 2's state of charge read/);
      const revoked = p.logs.filter((l) => l.includes('the field is no longer trusted (back to the inferred basis)'));
      assert.deepEqual(revoked.map((l) => /slot (\d)/.exec(l)?.[1]), ['1', '3'], 'the jump revokes the honest fields of the slots it does not exceed');
      assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.trustedSlots, [`${PANEL}_2`]);
    } finally { p.close(); }
  } finally {
    if (saved === undefined) delete process.env.PV_STRINGS; else process.env.PV_STRINGS = saved;
  }
});

test('★★★ v1.213.3 — before the field is trusted, a jump is not booked as solar: the refused window books nothing at the slot and the inferred basis resumes from the new percent', () => {
  const p = sunnyPlant(Date.parse('2026-12-11T09:00:00-07:00'));
  try {
    p.panelSamples(p.clock);
    const stored = { wh: 0 };
    const bms = { steps: 0 };
    sunny(p, 40, { outW: 500, pvW: 2500, fieldW: 2500 }, stored);
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.trustedSlots, [], 'still pending: the inferred basis');
    const before = p.read();
    const n0 = p.logs.length;
    sunnyWithJump(p, 5, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 4, minutes: 3 });
    const mid = p.read();
    assert.equal(p.logs.slice(n0).filter((l) => RISE_LINE.test(l)).length, CORES.length);
    const r = p.rec.batteryLifetimeDebug().bridge.lastRollup;
    assert.equal(r?.slots[0].basis, 'unbridgeable');
    assert.equal(r?.slots[0].reason, 'the state of charge rose by more than the slot\'s solar can make (re-anchored)');
    // v1.213.2 booked the jump: 12 steps (3.7 kWh) of solar a slot. Now the window books none.
    near(mid.pv - before.pv, 0, 1, 'no solar booked in the refused window');
    sunnyWithJump(p, 30, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
    const after = p.read();
    near(after.pv - mid.pv, 3 * 2500 * 30 / 60, 3 * STEP_WH + 30, 'the inferred basis resumes: 30 minutes of 2.5 kW a slot, within a step');
  } finally { p.close(); }
});

test('★★★ v1.213.3 — a field already found below stays withheld across a refused jump: the verdict in force stands (the first build published it unchecked from the jump on), and its sums go on past the window', () => {
  const p = sunnyPlant(Date.parse('2026-12-11T09:00:00-07:00'));
  try {
    p.panelSamples(p.clock);
    const stored = { wh: 0 };
    const bms = { steps: 0 };
    // The half-reading field: found below once the shortfall has held its hour.
    sunny(p, 150, { outW: 500, pvW: 2500, fieldW: 1250 }, stored);
    const held = p.rec.batteryLifetimeDebug().bridge.pvChecks;
    assert.deepEqual(held.map((c) => c.verdict), ['below', 'below', 'below']);
    const n0 = p.logs.length;
    sunnyWithJump(p, 5, { outW: 500, pvW: 2500, fieldW: 1250 }, stored, bms, { perMin: 4, minutes: 3 });
    const lines = p.logs.slice(n0).filter((l) => RISE_LINE.test(l));
    assert.equal(lines.length, CORES.length, 'the jump is refused at each slot');
    assert.deepEqual(lines.map((l) => RISE_LINE.exec(l)?.[8]), ['keeps its below verdict', 'keeps its below verdict', 'keeps its below verdict']);
    const kept = p.rec.batteryLifetimeDebug().bridge.pvChecks;
    assert.deepEqual(kept.map((c) => c.verdict), ['below', 'below', 'below'], 'the verdict in force stands');
    for (let i = 0; i < kept.length; i++) {
      assert.equal(kept[i].sinceMs, held[i].sinceMs, 'the same check');
      assert.equal(kept[i].fieldWh, held[i].fieldWh, 'the refused window\'s field is not counted');
      near(kept[i].inferredWh, held[i].inferredWh, 1e-6, 'the bound\'s rise so far is kept, not restarted at 0');
    }
    const f = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f.ready, f.fleetPv, f.fleetBatteryNet], [false, null, null], 'a field found short is still no instantaneous figure');
    // The windows after it count on from where both sums stood: 30 minutes of 2.5 kW against a field of 1.25.
    sunnyWithJump(p, 30, { outW: 500, pvW: 2500, fieldW: 1250 }, stored, bms, { perMin: 0, minutes: 0 });
    const on = p.rec.batteryLifetimeDebug().bridge.pvChecks;
    for (let i = 0; i < on.length; i++) {
      assert.equal(on[i].sinceMs, held[i].sinceMs);
      near(on[i].fieldWh - kept[i].fieldWh, 1250 * 30 / 60, 30, 'the field counts on');
      near(on[i].inferredWh - kept[i].inferredWh, 2500 * 30 / 60, STEP_WH + 30, 'the bound counts on from its kept rise');
      assert.equal(on[i].verdict, 'below');
    }
  } finally { p.close(); }
});

/** Five minutes of an honest day with `steps` BMS steps added in its first minute (0: none). */
function window5(p: InstanceType<typeof Plant>, stored: { wh: number }, bms: { steps: number }, steps: number): void {
  sunnyWithJump(p, 5, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: steps, minutes: steps > 0 ? 1 : 0 });
}

test('★★★ v1.213.3 — a check begun shortly before a jump does not carry the climb around it: the windows on either side of a BMS jump rise under the ceiling, and the check restarts at each refusal, so an honest trusted field is not revoked (carried across, it was: the review\'s 2026-12-11 replay)', () => {
  const { p, stored, bms } = trustedJumpDay();
  try {
    // An add-on restart: trust is persisted, the check is not — it begins again 45 minutes before the jump.
    p.restart();
    p.panelSamples(p.clock);
    sunnyWithJump(p, 45, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
    const n0 = p.logs.length;
    // 12-11's shape at slot 3: a step over the solar in each of two windows, under the ceiling; the jump (refused); a step more
    // under it; a second jump (refused); a step more in each of two windows. Five steps over the solar that the ceiling passes.
    for (const steps of [1, 1, 8, 1, 4, 1, 1]) window5(p, stored, bms, steps);
    const lines = p.logs.slice(n0).filter((l) => RISE_LINE.test(l));
    assert.equal(lines.length, 2 * CORES.length, lines.join(' | '));
    assert.ok(lines.every((l) => RISE_LINE.exec(l)?.[8] === 'restarts'), 'no below verdict was in force');
    sunnyWithJump(p, 120, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
    assert.deepEqual(p.logs.filter((l) => l.includes('the field is no longer trusted')), [], 'no honest field revoked');
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.trustedSlots, CORES.map((_, i) => `${PANEL}_${i + 1}`));
  } finally { p.close(); }
});

test('★★★ v1.213.3 — a consistent verdict in force is not carried across a refused window either: with the climb around the jump, a check kept with its sums revokes an honest trusted field (round three\'s probe)', () => {
  const { p, stored, bms } = trustedJumpDay();
  try {
    window5(p, stored, bms, 1);
    window5(p, stored, bms, 1);
    const before = p.rec.batteryLifetimeDebug().bridge.pvChecks;
    assert.deepEqual(before.map((c) => c.verdict), ['consistent', 'consistent', 'consistent'], 'a verdict in force at the jump, not a candidate');
    for (const steps of [8, 1, 4, 1, 1]) window5(p, stored, bms, steps);
    sunnyWithJump(p, 180, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
    assert.deepEqual(p.logs.filter((l) => l.includes('the field is no longer trusted')), [], 'no honest field revoked');
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.trustedSlots, CORES.map((_, i) => `${PANEL}_${i + 1}`));
  } finally { p.close(); }
});

test('★★★ v1.213.3 — the climb after a refused jump lands in a restarted check: a check begun just after it needs 3 steps more before a below verdict, so three windows a step over the solar do not revoke an honest field (they did, at the two-step floor), on a young check or a mature one', () => {
  for (const shape of [{ morning: 0, windows: [8, 1, 1, 1] }, { morning: 120, windows: [3, 1, 1, 1] }]) {
    const { p, stored, bms } = trustedJumpDay();
    try {
      // A mature check (4 hours) loses its 15 % tolerance at the refusal as a young one does.
      sunnyWithJump(p, shape.morning, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
      const n0 = p.logs.length;
      for (const steps of shape.windows) window5(p, stored, bms, steps);
      assert.equal(p.logs.slice(n0).filter((l) => RISE_LINE.test(l)).length, CORES.length, `the jump of ${shape.windows[0]} steps is refused once a slot`);
      sunnyWithJump(p, 180, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
      assert.deepEqual(p.logs.filter((l) => l.includes('the field is no longer trusted')), [], JSON.stringify(shape));
      const checks = p.rec.batteryLifetimeDebug().bridge.pvChecks;
      assert.ok(checks.length === CORES.length && checks.every((c) => Math.abs(c.belowMarginWh - 3 * c.stepWh) < 1e-9), JSON.stringify(checks));
    } finally { p.close(); }
  }
});

test('★★★ v1.213.3 — the refusal is remembered across a window the panel does not cover: the climb after the gap still needs the margin', () => {
  const { p, stored, bms } = trustedJumpDay();
  try {
    window5(p, stored, bms, 8);
    // 15 minutes with no fresh panel reading: the bound and the check restart after it.
    p.panelStale = true;
    sunnyWithJump(p, 15, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
    p.panelStale = false;
    window5(p, stored, bms, 0);
    for (const steps of [1, 1, 1]) window5(p, stored, bms, steps);
    sunnyWithJump(p, 180, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
    assert.deepEqual(p.logs.filter((l) => l.includes('the field is no longer trusted')), [], 'no honest field revoked');
    const checks = p.rec.batteryLifetimeDebug().bridge.pvChecks;
    assert.ok(checks.length === CORES.length && checks.every((c) => c.belowMarginWh > 0), JSON.stringify(checks));
  } finally { p.close(); }
});

test('★★★ v1.213.3 — a check begun more than 30 minutes after a refused window carries no margin: a field reading 80 % of the solar is found below as on any day (with the margin it would stand all afternoon)', () => {
  const { p, stored, bms } = trustedJumpDay();
  try {
    window5(p, stored, bms, 8);
    sunnyWithJump(p, 20, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
    // 40 minutes with no fresh panel reading: the check after it begins an hour after the refusal.
    p.panelStale = true;
    sunnyWithJump(p, 40, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
    p.panelStale = false;
    sunnyWithJump(p, 180, { outW: 500, pvW: 2500, fieldW: 2000 }, stored, bms, { perMin: 0, minutes: 0 });
    const checks = p.rec.batteryLifetimeDebug().bridge.pvChecks;
    assert.ok(checks.length === CORES.length && checks.every((c) => c.belowMarginWh === 0), JSON.stringify(checks));
    const revoked = p.logs.filter((l) => l.includes('the field is no longer trusted (back to the inferred basis)'));
    assert.equal(revoked.length, CORES.length, 'found below at each slot');
    assert.ok(revoked.every((l) => !l.includes('steps more before a below verdict')), revoked[0]);
  } finally { p.close(); }
});

test('★★ v1.213.3 — the margin\'s window is measured from the refused window\'s end to the check\'s start, 30 minutes inclusive: a check begun 30 minutes after the refusal carries it, one begun 35 minutes after does not', () => {
  for (const [staleMin, sinceMin, margin] of [[25, 30, true], [30, 35, false]] as const) {
    const { p, stored, bms } = trustedJumpDay();
    try {
      window5(p, stored, bms, 8);
      const refusedAt = p.clock;
      p.panelStale = true;
      sunnyWithJump(p, staleMin, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
      p.panelStale = false;
      sunnyWithJump(p, 30, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
      const checks = p.rec.batteryLifetimeDebug().bridge.pvChecks;
      assert.equal(checks.length, CORES.length);
      for (const c of checks) {
        assert.equal(c.sinceMs - refusedAt, sinceMin * 60_000, `the check begins ${sinceMin} min after the refused window`);
        assert.equal(c.belowMarginWh, margin ? 3 * c.stepWh : 0, JSON.stringify(c));
      }
    } finally { p.close(); }
  }
});

test('★★ v1.213.3 — a refusal while a below verdict is in force is not recorded: the field is already known short, so the check begun after a gap just past the jump carries no margin', () => {
  const p = sunnyPlant(Date.parse('2026-12-11T09:00:00-07:00'));
  try {
    p.panelSamples(p.clock);
    const stored = { wh: 0 };
    const bms = { steps: 0 };
    sunny(p, 150, { outW: 500, pvW: 2500, fieldW: 1250 }, stored);
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.pvChecks.map((c) => c.verdict), ['below', 'below', 'below']);
    sunnyWithJump(p, 5, { outW: 500, pvW: 2500, fieldW: 1250 }, stored, bms, { perMin: 4, minutes: 3 });
    p.panelStale = true;
    sunnyWithJump(p, 15, { outW: 500, pvW: 2500, fieldW: 1250 }, stored, bms, { perMin: 0, minutes: 0 });
    p.panelStale = false;
    sunnyWithJump(p, 30, { outW: 500, pvW: 2500, fieldW: 1250 }, stored, bms, { perMin: 0, minutes: 0 });
    const checks = p.rec.batteryLifetimeDebug().bridge.pvChecks;
    assert.ok(checks.length === CORES.length && checks.every((c) => c.belowMarginWh === 0 && c.sinceMs > p.clock - 40 * 60_000), JSON.stringify(checks));
  } finally { p.close(); }
});

test('★★★ v1.213.3 — after a refused jump a field that reads short is still found below (by more than the tolerance and the 3-step margin), logged with the margin; the margin is gone the next morning', () => {
  const { p, stored, bms } = trustedJumpDay();
  try {
    window5(p, stored, bms, 8);
    // The field now reads half the solar.
    sunnyWithJump(p, 150, { outW: 500, pvW: 2500, fieldW: 1250 }, stored, bms, { perMin: 0, minutes: 0 });
    const revoked = p.logs.filter((l) => l.includes('the field is no longer trusted (back to the inferred basis)'));
    assert.equal(revoked.length, CORES.length, 'found below at each slot');
    assert.ok(revoked.every((l) => l.includes(', 3 steps more before a below verdict after a refused window)')), revoked[0]);
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.trustedSlots, []);
    // Night, then an honest morning: the next day's checks carry no margin.
    sunnyWithJump(p, 18 * 60, { outW: 500, pvW: 0, fieldW: 0 }, stored, bms, { perMin: 0, minutes: 0 });
    sunnyWithJump(p, 60, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 0, minutes: 0 });
    const next = p.rec.batteryLifetimeDebug().bridge.pvChecks;
    assert.ok(next.length === CORES.length && next.every((c) => c.belowMarginWh === 0), JSON.stringify(next));
  } finally { p.close(); }
});

test('★★ v1.213.3 — a below candidate not yet acted on is dropped with the sums at a refused window: the check restarts, and only a verdict in force is kept', () => {
  const p = sunnyPlant(Date.parse('2026-12-11T09:00:00-07:00'));
  try {
    p.panelSamples(p.clock);
    const stored = { wh: 0 };
    const bms = { steps: 0 };
    // A field reading 60 % of the solar: below the bound, the shortfall under the genuine margin, so it waits its hour.
    sunny(p, 135, { outW: 600, pvW: 1500, fieldW: 900 }, stored);
    const before = p.rec.batteryLifetimeDebug().bridge.pvChecks;
    assert.deepEqual(before.map((c) => [c.verdict, c.candidate]), CORES.map(() => ['pending', 'below']), JSON.stringify(before));
    const n0 = p.logs.length;
    sunnyWithJump(p, 5, { outW: 600, pvW: 1500, fieldW: 900 }, stored, bms, { perMin: 4, minutes: 3 });
    const lines = p.logs.slice(n0).filter((l) => RISE_LINE.test(l));
    assert.deepEqual(lines.map((l) => RISE_LINE.exec(l)?.[8]), CORES.map(() => 'restarts'));
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.pvChecks, [], 'the checks restart at the refused window');
  } finally { p.close(); }
});

test('★★ v1.213.3 — a PV_STRINGS entry keyed by a Core\'s name sets that Core\'s ceiling: the recorder looks up the slot\'s own Core', () => {
  const saved = process.env.PV_STRINGS;
  // 200 kW a Core, except the Core in slot 2 (by its name): today's 10 + 4 × 400 W.
  process.env.PV_STRINGS = `hv=100x2000,lv=0; ${CORES[1]}=hv=10x400,lv=4x400`;
  try {
    const { p, stored, bms } = trustedJumpDay();
    try {
      const n0 = p.logs.length;
      sunnyWithJump(p, 95, { outW: 500, pvW: 2500, fieldW: 2500 }, stored, bms, { perMin: 4, minutes: 3 });
      const refused = p.logs.slice(n0).filter((l) => RISE_LINE.test(l));
      assert.deepEqual(refused.map((l) => RISE_LINE.exec(l)?.[1]), ['2'], refused.join(' | '));
      assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.trustedSlots, [`${PANEL}_2`]);
    } finally { p.close(); }
  } finally {
    if (saved === undefined) delete process.env.PV_STRINGS; else process.env.PV_STRINGS = saved;
  }
});

test('★★★ a night grid charge: battery in rises with the slot inflow, PV production does not; Grid to Battery Charge follows it', () => {
  const p = new Plant(Date.parse('2026-10-15T23:00:00-07:00'));
  try {
    p.establishHeld();
    const before = p.read();
    p.goDark([2000, 2000, 2000]);
    p.run(240);
    const after = p.read();
    const expected = 6000 * 4 - 6000 / 60;
    near(after.chg - before.chg, expected, expected * 0.01, 'battery in');
    near(after.pv - before.pv, 0, 1, 'no PV at night');
    near(after.dsg - before.dsg, 0, 1, 'battery out');
    near(after.gridImport - before.gridImport, expected, expected * 0.01, 'the Cores\' AC input, metered at the panel');
  } finally { p.close(); }
});

/* ── the return ──────────────────────────────────────────────────────────── */

for (const [label, jumpWh, bms] of [
  ['under one pack\'s capacity', 3_000, 'the BMS counted 2.00 kWh in / 6.00 kWh out while dark'],
  ['over one pack\'s capacity', 20_000, 'the BMS counted 13.33 kWh in / 40.00 kWh out while dark'],
] as const) {
  test(`★★★ the Cores report again with their counters ${label} ahead: the published totals do not jump, then count on; both return lines state the figures`, () => {
    const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
    try {
      p.establishHeld();
      p.goDark(DISCHARGE_W);
      p.run(120);
      const beforeReturn = p.read();
      const bridgedCores = p.rec.batteryLifetimeDebug().bridge.cores;
      // Back: each pack's discharge register is `jumpWh` ahead, charge a third of it.
      const dMah = jumpWh / PACK_MAH_TO_WH;
      p.coresOnline = true;
      p.regs = { chg: p.regs!.chg + dMah / 3, dsg: p.regs!.dsg + dMah };
      const atReturn = p.read();
      near(atReturn.dsg, beforeReturn.dsg, 1, 'battery out on return (the dark throughput is absorbed)');
      near(atReturn.chg, beforeReturn.chg, 1, 'battery in on return');
      p.run(15);
      const settled = p.read();
      near(settled.dsg, beforeReturn.dsg, 1, 'no jump on the following rollups either');
      // Counting resumes from the held value: +500 mAh per pack, both Cores' packs.
      p.regs = { chg: p.regs.chg, dsg: p.regs.dsg + 500 };
      p.run(5);
      const resumed = p.read();
      near(resumed.dsg - settled.dsg, CORES.length * PACKS * 500 * PACK_MAH_TO_WH, 0.01, 'live counting resumed');
      const dbg = p.rec.batteryLifetimeDebug().bridge;
      assert.deepEqual(dbg.markers, [], 'every marker cleared');
      assert.deepEqual(dbg.cores, {}, 'the per-Core accumulators are cleared once handed over and logged');
      const lines = p.logs.filter((l) => l.includes('energy-bridge hand-over'));
      assert.equal(lines.length, CORES.length, 'one hand-over line per Core');
      for (const sn of CORES) {
        const b = bridgedCores[sn];
        assert.ok(b && b.dischargeWh > 2_000, `${sn} was bridged: ${JSON.stringify(b)}`);
        const panelFig = `${(b.chargeWh / 1000).toFixed(2)} kWh in / ${(b.dischargeWh / 1000).toFixed(2)} kWh out`;
        const hand = lines.find((l) => l.includes(`sn=${sn}:`));
        assert.ok(hand, sn);
        // The figures the statistics repair reads: what the BMS counted while dark, and what the bridge published.
        assert.ok(hand.includes(`re-baselined on return — ${bms} (absorbed, not published)`), hand);
        assert.ok(hand.includes(`the panel bridge counted ${panelFig} (AC basis at the slot, or the Core's own pack meters where the slot could not be read; already published)`), hand);
        // ★★ The "no longer bridged" line follows the hand-over (a read ran it first) and still has them.
        const gone = p.logs.find((l) => l.includes(`Core ${sn} is no longer bridged`));
        assert.ok(gone, sn);
        assert.ok(gone.endsWith(`— bridged ${panelFig} while dark`), gone);
      }
    } finally { p.close(); }
  });
}

test('★★ the first pass after the return is a rollup: the "no longer bridged" line comes first, with the same figures as the hand-over line', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    p.goDark(DISCHARGE_W);
    p.run(60);
    const before = p.read();
    p.coresOnline = true;
    p.regs = { chg: p.regs!.chg + 9_000, dsg: p.regs!.dsg + 27_000 };
    p.clock += MIN;
    p.rec.rollupLifetime();
    near(p.read().dsg, before.dsg, 1, 'absorbed');
    for (const sn of CORES) {
      const gone = p.logs.findIndex((l) => l.includes(`Core ${sn} is no longer bridged`));
      const hand = p.logs.findIndex((l) => l.includes(`hand-over sn=${sn}:`));
      assert.ok(gone >= 0 && hand > gone, `${sn}: ${gone} then ${hand}`);
      const fig = /bridged ([\d.]+ kWh in \/ [\d.]+ kWh out) while dark/.exec(p.logs[gone])![1];
      assert.ok(p.logs[hand].includes(`the panel bridge counted ${fig}`), p.logs[hand]);
      assert.ok(!fig.startsWith('0.00 kWh in / 0.00'), fig);
    }
    p.run(5);
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.cores, {}, 'cleared at the next rollup');
  } finally { p.close(); }
});

test('★★★ after the hand-over and a restart no marker row is left: the next movement is counted, not absorbed again', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    p.goDark(DISCHARGE_W);
    p.run(30);
    p.coresOnline = true;
    p.regs = { chg: p.regs!.chg + 9_000, dsg: p.regs!.dsg + 27_000 };
    p.read();
    p.run(10);
    assert.equal(p.logs.filter((l) => l.includes('energy-bridge hand-over')).length, CORES.length);
    p.restart();
    assert.deepEqual(p.lifetimeKeys().filter((k) => k.startsWith('bridge_dark_')), [], 'the marker rows went with the markers');
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.markers, []);
    const before = p.read();
    p.regs = { chg: p.regs.chg, dsg: p.regs.dsg + 500 };
    p.run(5);
    near(p.read().dsg - before.dsg, CORES.length * PACKS * 500 * PACK_MAH_TO_WH, 0.01, 'counted');
    assert.equal(p.logs.filter((l) => l.includes('energy-bridge hand-over')).length, CORES.length, 'no second hand-over');
  } finally { p.close(); }
});

test('★★★ an online flip before the first fresh quota does not spend the marker: the jump is still absorbed when it lands', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    p.goDark(DISCHARGE_W);
    p.run(30);
    const before = p.read();
    p.coresOnline = true; // online, the projection still the frozen one (registers = held)
    p.run(5);
    assert.equal(p.rec.batteryLifetimeDebug().bridge.markers.length, CORES.length * PACKS, 'markers kept');
    p.regs = { chg: p.regs!.chg + 10_000, dsg: p.regs!.dsg + 30_000 }; // the fresh quota
    const after = p.read();
    near(after.dsg, before.dsg, 1, 'absorbed');
  } finally { p.close(); }
});

type Regs = { chg: number; dsg: number };
const copyRegs = (p: InstanceType<typeof Plant>): Record<string, Regs> =>
  Object.fromEntries(CORES.map((sn) => [sn, { ...p.trueRegs[sn] }]));
/** Night, every Core discharging into its slot (the 10-15 shape), the BMS registers moving with it. */
function dischargingNight(): { p: InstanceType<typeof Plant>; before: ReturnType<InstanceType<typeof Plant>['read']>; atDark: Record<string, Regs> } {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  p.establishHeld();
  p.coreBatW = DISCHARGE_W.map((w) => -w);
  p.run(5);
  const before = p.read();
  const atDark = copyRegs(p);
  p.goDark(DISCHARGE_W);
  return { p, before, atDark };
}
const TRUE_4H = 3409 * 4;

test('★★★ MQTT battery data still arriving after the Cores are listed offline is their own reading: the BMS counts it and the bridge stays off; once it stops the bridge meters the slot, and the return counts the dark span once', () => {
  const { p, before } = dischargingNight();
  try {
    // The store translates DPU battery data whatever the online flag: 10 min of it after the
    // offline flag, past the dwell. Its content changes after the flip: a reading of its own.
    p.run(10, () => p.mqttWhileOffline());
    const mid = p.rec.batteryLifetimeDebug().bridge;
    assert.deepEqual(mid.markers, [], 'not dark: no marker');
    assert.equal(mid.dischargeWh, 0, 'nothing bridged');
    assert.deepEqual(mid.lastRollup?.slots, [], 'no dark slot');
    near(p.read().dsg - before.dsg, 3409 * 9 / 60, 3409 / 60 + 1, 'the BMS counted what the MQTT data carried');
    // What the last MQTT data carried: the BMS has counted up to it.
    const atStop: Record<string, Regs> = Object.fromEntries(CORES.map((sn) => [sn, { ...p.shown[sn] }]));
    const stopAt = CORES.map((sn) => p.contentAt[sn]);
    p.run(230);
    const dark = p.rec.batteryLifetimeDebug().bridge;
    assert.equal(dark.markers.length, CORES.length * PACKS, 'its data stopped: bridged, every held pack marked');
    assert.deepEqual(dark.offlineSince.map((o) => o.sinceMs), stopAt, 'dark from its last own reading, not from the earlier offline flip');
    // Online again before any fresh data: the projection is still the one MQTT left.
    p.setOnline(true, CORES, p.clock, false);
    p.clock += 30_000;
    p.read();
    assert.equal(p.rec.batteryLifetimeDebug().bridge.markers.length, CORES.length * PACKS, 'the flip does not spend the markers');
    p.clock += 30_000;
    p.land();
    const after = p.read();
    near(after.dsg - before.dsg, TRUE_4H, TRUE_4H * 0.01, 'battery out over the 4 h: the BMS while MQTT carried it, then the bridge — never both');
    near(after.chg - before.chg, 0, 1, 'battery in');
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.markers, []);
    assert.ok(!p.lifetimeKeys().some((k) => k.startsWith('bridge_absorbed_')), 'nothing absorbed before the return');
    // The hand-over line states what the BMS counted while dark: from the last MQTT data on.
    CORES.forEach((sn) => {
      const line = p.logs.find((l) => l.includes(`hand-over sn=${sn}:`));
      assert.ok(line, sn);
      const m = /the BMS counted ([\d.]+) kWh in \/ ([\d.]+) kWh out while dark/.exec(line)!;
      const dsgKwh = (p.trueRegs[sn].dsg - atStop[sn].dsg) * PACKS * PACK_MAH_TO_WH / 1000;
      near(Number(m[2]), dsgKwh, 0.015, `${sn} BMS discharge while dark (kWh)`);
      near(Number(m[1]), 0, 0.005, `${sn} BMS charge while dark (kWh)`);
    });
  } finally { p.close(); }
});

test('★★★ a reconnect burst of queued MQTT data from early in the dark span, just before the online flip, is not the return: the marker waits for data after the flip', () => {
  const { p, before } = dischargingNight();
  try {
    let early: Record<string, Regs> = {};
    p.run(240, (_t, m) => { if (m === 20) early = copyRegs(p); });
    // The Cores reconnect: the broker delivers battery data queued 20 min into the outage, and
    // seconds later the cloud lists them online. No read runs in between.
    p.mqttWhileOffline(CORES, early);
    p.clock += 5_000;
    p.setOnline(true, CORES, p.clock, false);
    p.clock += 10_000;
    p.read();
    assert.equal(p.rec.batteryLifetimeDebug().bridge.markers.length, CORES.length * PACKS, 'not spent on data from before the flip');
    p.clock += 20_000;
    p.land();
    near(p.read().dsg - before.dsg, TRUE_4H, TRUE_4H * 0.01, 'battery out: the dark span once');
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.markers, []);
  } finally { p.close(); }
});

test('★★★ a content change without pack data right after the online flip: what MQTT moved while the Cores were listed offline was absorbed then, so the markers wait for the real jump', () => {
  const { p, before } = dischargingNight();
  try {
    // Bridged first (every pack marked), then 10 min of MQTT battery data while still listed offline.
    p.run(30);
    p.run(10, () => p.mqttWhileOffline());
    p.run(200);
    p.setOnline(true, CORES, p.clock, false);
    p.clock += 5_000;
    p.touch(); // e.g. an output-power message: the content witness moves, the packs' registers do not
    p.clock += 25_000;
    p.read();
    assert.equal(p.rec.batteryLifetimeDebug().bridge.markers.length, CORES.length * PACKS, 'nothing moved since the return');
    p.clock += 30_000;
    p.land();
    near(p.read().dsg - before.dsg, TRUE_4H, TRUE_4H * 0.01, 'battery out: the dark span once');
    assert.equal(p.logs.filter((l) => l.includes('energy-bridge hand-over')).length, CORES.length);
  } finally { p.close(); }
});

test('★★★ after a restart a Core listed online at first sight hands over only once its content changes: a first body that replays one from the dark span does not spend the marker', () => {
  const { p, before } = dischargingNight();
  try {
    let early: Record<string, Regs> = {};
    p.run(120, (_t, m) => { if (m === 30) early = copyRegs(p); });
    const bridged = p.read();
    // The add-on restarts while the Cores come back: online at first sight (no transition time, the
    // content witness only seeded), the cloud's first body a cached one from 30 min into the outage.
    p.restart();
    for (const sn of CORES) { p.online[sn] = true; p.shown[sn] = { ...early[sn] }; }
    p.clock += 30_000;
    near(p.read().dsg, bridged.dsg, 60, 'absorbed (the final rollup at the stop may add its minute)');
    assert.equal(p.rec.batteryLifetimeDebug().bridge.markers.length, CORES.length * PACKS, 'kept: no content change seen yet');
    p.clock += 30_000;
    p.land(); // the Cores stream: their content changes, with their current registers
    const after = p.read();
    near(after.dsg, bridged.dsg, 60, 'the rest of the dark span is absorbed too');
    assert.deepEqual(p.rec.batteryLifetimeDebug().bridge.markers, []);
    near(after.dsg - before.dsg, 3409 * 2, 3409 * 2 * 0.02, 'battery out: the two bridged hours');
  } finally { p.close(); }
});

/* ── the install site ───────────────────────────────────────────────────── */

test('★★★ the day/night test is judged at the configured site: 10:00 in Berlin is daylight (the solar the Cores pass on is PV, not battery out); 23:00 there is night for the power sensors', async () => {
  const { config } = await import('../src/config.js');
  const saved = [config.forecastLat, config.forecastLon];
  config.forecastLat = 52.52;
  config.forecastLon = 13.405;
  const t0 = Date.parse('2026-10-15T10:00:00+02:00'); // 01:00 in Phoenix
  const p = new Plant(t0);
  try {
    p.seedCapacityRatios(Object.fromEntries(CORES.map((sn) => [sn, FULL_CAP_MAH / 60_000])), t0 - H);
    p.darkAtFirstSight();
    p.frozenProjection = false;
    p.sourceWatts = [-300, -300, -300];
    p.pct = [40, 40, 40];
    p.panelSamples(t0);
    const before = p.read();
    p.run(120, (_t, m) => { p.pct = CORES.map(() => 40 + Math.floor(m / 8)); });
    const after = p.read();
    assert.equal(p.rec.batteryLifetimeDebug().bridge.lastRollup?.slots[0].basis, 'inferred');
    assert.ok(after.pv - before.pv > 3 * 300 * 2, `solar booked: ${(after.pv - before.pv).toFixed(0)} Wh`);
    near(after.dsg - before.dsg, 0, 1, 'the 300 W the Cores supplied came from PV, not the battery');
    // 23:00 in Berlin is 14:00 in Phoenix.
    p.clock = Date.parse('2026-10-15T23:00:00+02:00');
    p.sourceWatts = [-1000, -1000, -1000];
    const f = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f.ready, f.fleetPv, f.fleetBatteryNet], [true, 0, 3000]);
    assert.deepEqual(f.slots.map((s) => s.basis), ['night', 'night', 'night'], 'night at the site, not Phoenix daylight (where the 0 W field, found short, would withhold)');
  } finally {
    p.close();
    config.forecastLat = saved[0];
    config.forecastLon = saved[1];
  }
});

/* ── restarts ───────────────────────────────────────────────────────────── */

test('★★★ a restart mid-outage: the bridged totals, the markers and the watermark persist; nothing steps down; the return is absorbed', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    p.goDark(DISCHARGE_W);
    p.run(60);
    const beforeRestart = p.read();
    p.frozenProjection = false; // after the restart the dark Cores have no projection (the live case)
    p.restart();
    const afterRestart = p.read();
    near(afterRestart.dsg, beforeRestart.dsg, 60, 'no step at the restart (the final rollup may add its minute)');
    p.run(60);
    const afterHour = p.read();
    near(afterHour.dsg - afterRestart.dsg, 3409, 3409 * 0.02, 'the bridge carries on after the restart');
    assert.equal(p.rec.batteryLifetimeDebug().bridge.markers.length, CORES.length * PACKS, 'markers survived the restart');
    p.coresOnline = true;
    p.regs = { chg: p.regs!.chg + 9_000, dsg: p.regs!.dsg + 27_000 };
    const atReturn = p.read();
    near(atReturn.dsg, afterHour.dsg, 1, 'absorbed after a restart too');
  } finally { p.close(); }
});

test('★★★ the Cores come back while the add-on is down: the persisted markers absorb the jump at the first read after boot', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    p.goDark(DISCHARGE_W);
    p.run(30);
    const beforeRestart = p.read();
    // Down for 20 minutes; the Cores return in that window with their dark-span jump.
    p.rec.close();
    p.db.close();
    p.clock += 20 * MIN;
    p.coresOnline = true;
    p.regs = { chg: p.regs!.chg + 9_000, dsg: p.regs!.dsg + 27_000 };
    p.open();
    near(p.read().dsg, beforeRestart.dsg, 60, 'no jump at the first read after boot (no bridge rollup has run yet)');
  } finally { p.close(); }
});

test('★★★ a restart across dusk: the first window after boot spans at most 15 min, so it is judged on the part the samples cover (night)', () => {
  const p = new Plant(Date.parse('2026-10-15T16:00:00-07:00'));
  try {
    p.darkAtFirstSight();
    p.frozenProjection = false;
    p.sourceWatts = [-1000, -1000, -1000];
    p.run(60);
    // Stopped at 17:00 (sun up), started at 19:00 (dark).
    p.rec.close();
    p.db.close();
    p.clock += 2 * H;
    p.open();
    const before = p.read();
    p.run(5);
    const r = p.rec.batteryLifetimeDebug().bridge.lastRollup!;
    assert.ok(r.untilMs - r.sinceMs <= BRIDGE_MAX_WINDOW_MS, `window ${(r.untilMs - r.sinceMs) / MIN} min`);
    assert.equal(r.slots[0].basis, 'night');
    // Samples from 19:01: four minutes of 3 kW out of the slots.
    near(p.read().dsg - before.dsg, 3000 * 4 / 60, 5, 'battery out on the night basis');
  } finally { p.close(); }
});

test('★★★ more than the v1.98.0 re-seed gap bridged: the floor is not involved, so nothing steps down', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    const before = p.read();
    p.goDark(DISCHARGE_W);
    p.run(180); // ≈ 10 kWh bridged against a 5 kWh re-seed gap; every read asserted non-decreasing
    const after = p.read();
    assert.ok(after.dsg - before.dsg > 9_500, `bridged ${(after.dsg - before.dsg).toFixed(0)} Wh`);
    assert.ok(!p.logs.some((l) => l.includes('v1.98.0 lifetime battery floor sat')), 'the floor-gap re-seed never fired');
  } finally { p.close(); }
});

/* ── what is not bridged ─────────────────────────────────────────────────── */

test('★★ a stale panel bridges nothing', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    const before = p.read();
    p.goDark(DISCHARGE_W);
    p.panelStale = true;
    p.run(60);
    const after = p.read();
    near(after.dsg - before.dsg, 0, 1, 'battery out');
    assert.equal(p.rec.batteryLifetimeDebug().bridge.lastRollup?.slots[0].reason, 'the panel reading is not fresh');
    const f = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f.ready, f.fleetBatteryNet], [false, null]);
  } finally { p.close(); }
});

test('★★ no double count: a dark Core\'s held pv_total rows are not integrated beside the bridge', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    const before = p.read();
    p.goDark(DISCHARGE_W);
    // The held sample a frozen projection re-records every 5 minutes (the recorder's heartbeat).
    p.run(60, (t, m) => { if (m % 5 === 0) for (const sn of CORES) { p.sample(sn, 'pv_total', 3000, t); p.sample(sn, 'ac_in', 900, t); } });
    const after = p.read();
    near(after.pv - before.pv, 0, 1, 'PV: night, and the held 3 kW is not a reading');
    near(after.gridImport - before.gridImport, 0, 1, 'the held ac_in is not a reading either');
  } finally { p.close(); }
});

test('★★ the read-only debug pass writes nothing, and reports the held value for a returned, marked pack', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    p.goDark(DISCHARGE_W);
    p.run(30);
    const before = p.read();
    p.coresOnline = true;
    p.regs = { chg: p.regs!.chg + 10_000, dsg: p.regs!.dsg + 30_000 };
    const rowsBefore = p.rows();
    const dbg = p.rec.batteryLifetimeDebug();
    assert.equal(p.rows(), rowsBefore, 'the lifetime table is byte-identical');
    near(dbg.emittedDischargeWh, before.dsg, 1, 'debug reports held + bridged');
    assert.equal(dbg.bridge.markers.length, CORES.length * PACKS, 'the markers are untouched');
    near(p.read().dsg, before.dsg, 1, 'and the first mutating pass then absorbs the jump');
  } finally { p.close(); }
});

test('★★ the power sensors at night follow the slots while bridged; the readiness verdict follows the bridge', async () => {
  const { publishReadiness } = await import('../src/publishReadiness.js');
  const p = new Plant(Date.parse('2026-10-16T20:15:00-07:00'));
  try {
    p.darkAtFirstSight();
    p.frozenProjection = false;
    p.sourceWatts = [-627, -623, -625];
    const devices = p.store.get().devices;
    const f = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, devices, p.clock);
    assert.deepEqual([f.ready, f.fleetPv, f.fleetBatteryNet, f.bridgedSlots], [true, 0, 1875, 3]);
    const base = {
      devices, alerts: [], alertsComplete: true, speakerLastProbeAt: 1, forecast: null, runway: null, clipping: null,
      curtailment: null, carbon: null, tariff: null, degradation: null, nowMs: p.clock,
    };
    const r = publishReadiness({ ...base, flowBridge: f });
    assert.equal(r.flow, false, 'no online home Core: the Cores\' own in/out/ac-import sums stay withheld');
    assert.equal(r.flowBridged, true, 'Fleet PV and Battery Net publish');
    assert.equal(publishReadiness({ ...base, flowBridge: { bridgedSlots: 3, ready: false } }).flowBridged, false);
    assert.equal(publishReadiness(base).flowBridged, false, 'without a bridged flow it reads as flow');
  } finally { p.close(); }
});

/* ── v1.188.1 review: a Core with no reading of its OWN is dark, whatever its online flag ───────── */

const TRUE_W = 3409;
const markerCount = (p: InstanceType<typeof Plant>): number => p.rec.batteryLifetimeDebug().bridge.markers.length;

test('★★★ the Cores listed online again on a FROZEN meter (their quota failing, no fresh body) stay dark: the bridge books that hour, and the hand-over absorbs only what it booked', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    p.coreBatW = DISCHARGE_W.map((w) => -w);
    p.run(5);
    const before = p.read();
    p.goDark(DISCHARGE_W);
    p.run(240);
    const atReturn = p.read();
    // Listed online; the quota keeps failing (setDeviceError): the projection is the held one.
    for (const sn of CORES) p.frozen.add(sn);
    p.setOnline(true, CORES, p.clock, false);
    p.run(60);
    const afterHour = p.read();
    near(afterHour.dsg - atReturn.dsg, TRUE_W, TRUE_W * 0.02, 'the hour listed online with no reading of their own is bridged (it booked nothing)');
    assert.equal(markerCount(p), CORES.length * PACKS, 'not handed back: no reading of their own since the return');
    assert.equal(p.rec.batteryLifetimeDebug().bridge.lastRollup?.slots.length, CORES.length, 'every slot metered');
    // The first fresh body: the BMS jump (the dark span and the hour) lands and is absorbed at the
    // next read (the publishers read every 30 s).
    p.frozen.clear();
    p.land();
    p.read();
    p.run(10);
    const end = p.read();
    const trueWh = TRUE_W * 310 / 60;
    near(end.dsg - before.dsg, trueWh, trueWh * 0.01, 'battery out: every hour once, none twice');
    assert.equal(markerCount(p), 0);
    assert.equal(p.logs.filter((l) => l.includes('energy-bridge hand-over')).length, CORES.length);
  } finally { p.close(); }
});

test('★★★ the live path: a restart while dark, then the Cores listed online with no projection (the first quota 30 min late) — the half hour is bridged', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    p.coreBatW = DISCHARGE_W.map((w) => -w);
    p.run(5);
    p.goDark(DISCHARGE_W);
    p.run(60);
    p.restart(); // the deploy: the store sees every Core afresh
    p.frozenProjection = false; // no quota is fetched for a device listed offline
    p.run(60);
    const atReturn = p.read();
    for (const sn of CORES) { p.frozen.add(sn); p.unprojected.add(sn); }
    p.setOnline(true, CORES, p.clock, false); // /status: online, the quota not answering yet
    p.run(30);
    const afterHalf = p.read();
    near(afterHalf.dsg - atReturn.dsg, TRUE_W / 2, TRUE_W / 2 * 0.02, 'online with no projection is not a reading: the slots are metered');
    const f = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f.ready, f.bridgedSlots, f.fleetBatteryNet], [true, 3, TRUE_W], 'Battery Net: every slot, not a partial sum');
    p.unprojected.clear();
    p.frozen.clear();
    p.land(); // the first quota
    p.read();
    p.run(10);
    const end = p.read();
    near(end.dsg - afterHalf.dsg, TRUE_W / 6, TRUE_W / 6 * 0.05, 'after the hand-over the BMS counts; the jump is absorbed, not added');
    assert.equal(markerCount(p), 0);
  } finally { p.close(); }
});

test('★★★ daylight, no outage, the Cores listed online with their quota failing for 2 h: PV and the charge are metered at the slots, and recovery lands no lump', () => {
  const t0 = Date.parse('2026-10-15T10:00:00-07:00');
  const p = new Plant(t0);
  try {
    p.establishHeld();
    p.corePv = [2500, 2500, 2500];
    p.coreBatW = [-2000, -2000, -2000]; // charging 2 kW each from PV; 500 W each crosses to the panel
    p.sourceWatts = [-500, -500, -500];
    p.run(10);
    const before = p.read();
    for (const sn of CORES) p.frozen.add(sn);
    const stored = { wh: 0 };
    const STEP = NAMEPLATE_WH / 100;
    p.run(120, () => {
      stored.wh += 2000 / 60;
      p.pct = CORES.map(() => 60 + Math.floor(stored.wh / STEP));
    });
    const after = p.read();
    near(after.pv - before.pv, 3 * 2500 * 2, 3 * STEP + 3 * 2500 / 12, 'PV production: the inferred lower bound from the slots, not the 10-min tail of the last row');
    near(after.chg - before.chg, 3 * 2000 * 2, 3 * STEP + 3 * 2000 / 12, 'battery in: booked as it happened');
    assert.equal(p.rec.batteryLifetimeDebug().bridge.lastRollup?.slots[0].basis, 'inferred');
    for (const sn of CORES) p.frozen.delete(sn);
    p.land();
    p.read();
    p.run(10);
    const end = p.read();
    near(end.chg - after.chg, 3 * 2000 * 10 / 60, 3 * 2000 / 60 * 2, 'the 12 kWh register jump is absorbed, not landed as one lump');
  } finally { p.close(); }
});

test('★★ a marked Core whose own MQTT data comes back while the cloud still lists it offline, the panel reading not fresh: its measured PV counts, not nothing', () => {
  const p = new Plant(Date.parse('2026-10-15T10:00:00-07:00'));
  try {
    p.establishHeld();
    p.corePv = [2500, 2500, 2500];
    p.run(10);
    p.goDark([-500, -500, -500]);
    p.run(30, (_t, m) => { p.pct = CORES.map(() => 60 + Math.floor(m / 10)); });
    assert.equal(markerCount(p), CORES.length * PACKS, 'bridged: every held pack marked');
    const before = p.read();
    p.panelStale = true;
    // Each minute a content change (its MQTT stream) and the pv_total row the gate writes for it.
    p.run(60, (t) => { for (const sn of CORES) { p.touch([sn]); p.sample(sn, 'pv_total', 2500, t); } });
    const after = p.read();
    const last = p.rec.batteryLifetimeDebug().bridge.lastRollup;
    assert.equal(last?.slots[0].reason, 'the panel reading is not fresh');
    near(after.pv - before.pv, 3 * 2500, 3 * 2500 * 0.05, 'the Cores\' own pv_total rows count where the bridge booked nothing');
  } finally { p.close(); }
});

test('★★ a Core whose cloud replays its cached body while listed online is dark once its content clock is stale: its replayed PV is not integrated', () => {
  const p = new Plant(Date.parse('2026-10-15T11:00:00-07:00'));
  try {
    p.establishHeld();
    p.corePv = [2600, 0, 0];
    p.sourceWatts = [-1100, -600, -600];
    p.run(10);
    const before = p.read();
    p.replay.add(CORES[0]);
    p.run(90, () => { p.corePv = [2600, 0, 0]; });
    const after = p.read();
    const own = p.rec.query(CORES[0], 'pv_total', p.clock - 84 * MIN, p.clock).length;
    assert.equal(own, 0, 'the gate wrote nothing past its window');
    const slots = p.rec.batteryLifetimeDebug().bridge.lastRollup?.slots ?? [];
    assert.deepEqual(slots.map((s) => s.sn), [CORES[0]], 'the replaying Core is metered at its slot');
    assert.ok(after.pv - before.pv < 2600 * 90 / 60 * 0.5, `no phantom solar from the replay: ${(after.pv - before.pv).toFixed(0)} Wh`);
  } finally { p.close(); }
});

test('★★★ a bridged Core whose MQTT battery data resumes while the cloud still lists it offline stays dark until it hands back: the bridge keeps metering its slot, the data is absorbed, battery out counts once', () => {
  const { p, before, atDark } = dischargingNight();
  const darkAt = p.clock;
  try {
    p.run(60);
    assert.equal(markerCount(p), CORES.length * PACKS, 'bridged, every pack marked');
    const mid = p.read();
    // The Cores' MQTT stream comes back (their content changes after the flip); the cloud still
    // lists them offline, so they have not reported since a return.
    p.run(30, () => p.mqttWhileOffline());
    const after = p.read();
    near(after.dsg - mid.dsg, TRUE_W / 2, TRUE_W / 2 * 0.02, 'the half hour: the bridge, once (the movement absorbed)');
    assert.equal(markerCount(p), CORES.length * PACKS, 'not handed back while listed offline');
    const dbg = p.rec.batteryLifetimeDebug().bridge;
    assert.deepEqual(dbg.offlineSince.map((o) => o.sinceMs), CORES.map(() => darkAt), 'the dark span keeps the instant it began');
    assert.equal(dbg.absorbed.length, CORES.length * PACKS, 'the movement is absorbed as it arrives, the markers kept');
    assert.ok(p.lifetimeKeys().some((k) => k.startsWith('bridge_absorbed_')), 'and persisted for the hand-over line');
    p.setOnline(true, CORES, p.clock, false);
    p.clock += 30_000;
    p.land();
    const end = p.read();
    near(end.dsg - before.dsg, TRUE_W * 1.5, TRUE_W * 1.5 * 0.01, 'battery out over the 90 dark minutes, once');
    assert.equal(markerCount(p), 0);
    assert.ok(!p.lifetimeKeys().some((k) => k.startsWith('bridge_absorbed_')), 'the absorbed rows go with the markers');
    // The hand-over line states everything the BMS counted while dark, the part absorbed before the return included.
    CORES.forEach((sn) => {
      const line = p.logs.find((l) => l.includes(`hand-over sn=${sn}:`));
      assert.ok(line, sn);
      const m = /the BMS counted ([\d.]+) kWh in \/ ([\d.]+) kWh out while dark/.exec(line)!;
      const dsgKwh = (p.trueRegs[sn].dsg - atDark[sn].dsg) * PACKS * PACK_MAH_TO_WH / 1000;
      near(Number(m[2]), dsgKwh, 0.015, `${sn} BMS discharge while dark (kWh)`);
    });
  } finally { p.close(); }
});

test('★★★ after a restart a Core listed online whose quota keeps failing (it never reports) is bridged once the dwell from its first sight has passed — not at once, so a live Core reporting seconds later never is', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    p.coreBatW = DISCHARGE_W.map((w) => -w);
    p.sourceWatts = DISCHARGE_W;
    p.run(5);
    p.restart();
    for (const sn of CORES) p.frozen.add(sn); // listed online, no content after the restart
    const atRestart = p.read();
    p.run(2);
    const inDwell = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([inDwell.ready, inDwell.bridgedSlots, [...inDwell.pending].sort()], [false, 0, [...CORES].sort()], 'inside the dwell from first sight: withheld, not bridged');
    assert.equal(markerCount(p), 0);
    p.run(30); // rollups at +7 … +32 min
    const after = p.read();
    near(after.dsg - atRestart.dsg, TRUE_W * 32 / 60, TRUE_W * 32 / 60 * 0.02, 'bridged from its first sight once the dwell passed');
    const f = p.rec.bridgedFleetFlow({ fleetPv: 0, fleetBatteryNet: 0 }, p.store.get().devices, p.clock);
    assert.deepEqual([f.ready, f.bridgedSlots, f.fleetBatteryNet], [true, 3, TRUE_W]);
  } finally { p.close(); }
});

test('★★ a frozen Core whose pack registers move without its readings changing (BMS data alone) is not handed back: the movement is absorbed while the bridge meters it', () => {
  const p = new Plant(Date.parse('2026-10-15T00:00:00-07:00'));
  try {
    p.establishHeld();
    p.coreBatW = DISCHARGE_W.map((w) => -w);
    p.sourceWatts = DISCHARGE_W;
    p.run(5);
    for (const sn of CORES) p.frozen.add(sn); // listed online, its readings stop
    p.run(30);
    assert.equal(markerCount(p), CORES.length * PACKS, 'bridged');
    const before = p.read();
    p.run(30, () => { for (const sn of CORES) p.shown[sn] = { ...p.trueRegs[sn] }; }, { readEach: true });
    const after = p.read();
    near(after.dsg - before.dsg, TRUE_W / 2, TRUE_W / 2 * 0.03, 'the half hour once: the bridge; the register movement absorbed, never counted beside it');
    assert.equal(markerCount(p), CORES.length * PACKS, 'not handed back: no reading of its own');
  } finally { p.close(); }
});
