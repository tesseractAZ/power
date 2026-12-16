/**
 * v1.216.7 — the Today card's battery, AC input and panel-load tiles, run against the pure module the
 * card renders from (web/src/cards/todayText.ts), on both bases.
 *
 * Live 2026-12-15 (every Core cloud-offline, the panel metering slots 1–3), the card read
 * "BATTERIES (NET) -37.94 kWh · charged · via panel" under "100% measured". That figure is the AC-side
 * residual at the slots: Solar 27.66 + slot AC input 30.72 − slot AC output 20.44 = 37.94 exactly,
 * while the pool rose about 25.4 kWh on the measured basis (the rest: the Cores' charging loss and
 * standby). The card showed no AC input at all, so a battery figure 10 kWh above the day's solar had
 * nothing beside it to account for it, and the server's sign (positive = out) went to the screen
 * beside a direction word. With the Cores on their own meters the figure is the pack flows and keeps
 * its label. Payload numbers are the 12-15 capture's; serials are placeholders.
 *
 * v1.216.7 review — and with the day's Solar on the bridge's inferred basis (the slots' PV field revoked or unchecked):
 * the inferred Solar is short by up to the Cores' own loss and standby draw and the figure by the same amount, so the
 * tile is not called measured and gives the bounds the stored energy lies in (premise replayed on energyBridge.ts below).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  todayBatteryTile, todayAcInTile, todayPanelLoadNote, todayBatteryBasis, batterySub, todayNotes, todaySolarInferred,
  type TodayFleet, type TodayBridged,
} from '../../web/src/cards/todayText.js';
import { fmtWh } from '../../web/src/format.js';
import { inferPvStep, windowSplit } from '../src/energyBridge.js';

const CORES = ['COREXXX00XXX0001', 'COREXXX00XXX0002', 'COREXXX00XXX0005'];

/** /api/summary/today fleet, 2026-12-15 20:11 MST: every figure the energy bridge's. */
const bridged: TodayBridged = {
  pvWh: 27656.61914416667,
  acOutWh: 20437.89988093703,
  acInWh: 30720.284388407516,
  chargeWh: 49699.53090706762,
  dischargeWh: 11760.527255430441,
  pvInferredWh: 0,
  windows: { night: 375, measured: 357, inferred: 0, unbridgeable: 0 },
  cores: CORES,
};
const DARK_DAY: TodayFleet = {
  pvWh: 27656.61914416667,
  acOutWh: 20437.89988093703,
  panelLoadWh: 26760.72061076389,
  batteryNetWh: -37939.003651637184,
  batteryChargeWh: 49699.53090706762,
  batteryDischargeWh: 11760.527255430441,
  homeCoverage: 0.9990509890873904,
  panelLoadCoverage: 1,
  bridged,
};

/** The same day with every Core on its own meters: pack flows, no bridged share (pre-v1.190.2 shape). */
const OWN_DAY: TodayFleet = {
  pvWh: 31200,
  acOutWh: 0,
  panelLoadWh: 26760,
  batteryNetWh: -5200,
  batteryChargeWh: 18400,
  batteryDischargeWh: 13200,
  homeCoverage: 1,
  panelLoadCoverage: 1,
};

test('★★★ every Core dark (the 12-15 payload): the tile names the AC-side measurement, a positive magnitude, and says loss and standby are in it', () => {
  assert.equal(todayBatteryBasis(DARK_DAY), 'ac');
  const t = todayBatteryTile(DARK_DAY);
  assert.equal(t.label, 'Into batteries (AC, net)');
  assert.equal(t.value, '37.94 kWh', 'a magnitude, no minus sign');
  assert.equal(t.sub, 'via panel · incl. loss and standby');
  assert.equal(t.accent, 'text-ok');
  assert.equal(
    t.title,
    "Measured on the AC side at the panel's battery slots: Solar + AC input − AC output. It includes the Cores' charging loss and standby draw, so less than this was stored in the packs.",
  );
  assert.ok(!t.value.startsWith('-') && !/charged/.test(t.sub ?? ''), 'no "-37.94 … charged" double sign');
});

test('★★★ every Core dark: the AC input the panel metered is on the card, so Solar + AC input − AC output = the battery figure', () => {
  const a = todayAcInTile(DARK_DAY);
  assert.deepEqual(a, { label: 'AC input', value: '30.72 kWh', sub: 'via panel', title: 'AC energy into the Cores at their panel slots.' });
  // 27.66 + 30.72 − 20.44 = 37.94: the four figures reconcile as the card prints them (Solar produced and AC output are
  // fmtWh of the fleet figures in TodaySummary.tsx). The identity itself is checked on the aggregator's output in
  // todayBridge.test.ts.
  assert.ok(a);
  const kWh = (s: string): number => {
    const m = /^(\d+\.\d{2}) kWh$/.exec(s);
    assert.ok(m, s);
    return Number(m[1]);
  };
  const printed = kWh(fmtWh(DARK_DAY.pvWh)) + kWh(a.value) - kWh(fmtWh(DARK_DAY.acOutWh));
  assert.equal(printed.toFixed(2), kWh(todayBatteryTile(DARK_DAY).value).toFixed(2), 'Solar + AC input − AC output = the battery tile');
  // The panel load beyond the Cores' AC output (26.76 − 20.44): with the AC input, the day's grid.
  assert.equal(todayPanelLoadNote(DARK_DAY), '6.32 kWh not from the Cores');
});

test('★★★ Cores on their own meters: "Batteries (net)", the pack basis — no AC input tile, no panel-load note; the sign is a word', () => {
  assert.equal(todayBatteryBasis(OWN_DAY), 'pack');
  const t = todayBatteryTile(OWN_DAY);
  assert.equal(t.label, 'Batteries (net)');
  assert.equal(t.value, '5.20 kWh');
  assert.equal(t.sub, 'charged');
  assert.equal(t.accent, 'text-ok');
  assert.equal(t.title, "From the Cores' own pack readings: energy into the packs and out of them, netted.");
  const out = todayBatteryTile({ ...OWN_DAY, batteryNetWh: 3100 });
  assert.deepEqual([out.label, out.value, out.sub, out.accent], ['Batteries (net)', '3.10 kWh', 'discharged', 'text-bad']);
  assert.equal(todayAcInTile(OWN_DAY), null, 'no AC input figure exists on the pack basis');
  assert.equal(todayPanelLoadNote(OWN_DAY), undefined, "a Core's own AC-output reading is not the slot exchange");
  // A bridged share that booked nothing (every window unbridgeable) is still the pack basis.
  const unbooked = { ...OWN_DAY, bridged: { ...bridged, pvWh: 0, acOutWh: 0, acInWh: 0, chargeWh: 0, dischargeWh: 0, windows: { night: 0, measured: 0, inferred: 0, unbridgeable: 4 } } };
  assert.equal(todayBatteryBasis(unbooked), 'pack');
  assert.equal(todayBatteryTile(unbooked).label, 'Batteries (net)');
  assert.equal(todayAcInTile(unbooked), null, 'nothing booked at the slots: no AC input tile');
});

test('★★ a net of exactly 0 (or one that prints as 0 Wh) reads "no net flow", never "charged"', () => {
  assert.equal(batterySub(0, null), 'no net flow');
  assert.equal(batterySub(0.4, 'via panel'), 'no net flow · via panel');
  assert.equal(batterySub(-0.4, null), 'no net flow');
  assert.equal(batterySub(-1, null), 'charged');
  assert.equal(batterySub(1, null), 'discharged');
  const zeroOwn = todayBatteryTile({ ...OWN_DAY, batteryNetWh: 0 });
  assert.deepEqual([zeroOwn.value, zeroOwn.sub, zeroOwn.accent], ['0 Wh', 'no net flow', undefined]);
  const zeroAc = todayBatteryTile({ ...DARK_DAY, batteryNetWh: 0, batteryChargeWh: 100, batteryDischargeWh: 100, bridged: { ...bridged, chargeWh: 100, dischargeWh: 100 } });
  assert.deepEqual([zeroAc.label, zeroAc.value, zeroAc.sub], ['Batteries (AC, net)', '0 Wh', 'no net flow · via panel']);
});

test('★★ every Core dark, a net out at the slots: "Out of batteries (AC, net)" — the packs supplied more', () => {
  const night: TodayFleet = {
    ...DARK_DAY, pvWh: 0, acOutWh: 9400, batteryNetWh: 9400, batteryChargeWh: 0, batteryDischargeWh: 9400,
    bridged: { ...bridged, pvWh: 0, acOutWh: 9400, acInWh: 0, chargeWh: 0, dischargeWh: 9400, windows: { night: 200, measured: 0, inferred: 0, unbridgeable: 0 } },
  };
  assert.equal(todayBatteryBasis(night), 'ac');
  const t = todayBatteryTile(night);
  assert.deepEqual([t.label, t.value, t.sub, t.accent], ['Out of batteries (AC, net)', '9.40 kWh', 'via panel · packs supplied more', 'text-bad']);
  assert.match(t.title ?? '', /so the packs supplied more than this\.$/);
});

test('★★ a mixed day (Cores on their own meters for part of it): "Batteries (net)" partly AC side; AC input for the panel-metered Cores only; no panel-load note', () => {
  const mixed: TodayFleet = {
    ...DARK_DAY,
    pvWh: DARK_DAY.pvWh + 4000,
    batteryNetWh: DARK_DAY.batteryNetWh - 2000,
    batteryChargeWh: DARK_DAY.batteryChargeWh! + 6000,
    batteryDischargeWh: DARK_DAY.batteryDischargeWh! + 4000,
  };
  assert.equal(todayBatteryBasis(mixed), 'mixed');
  const t = todayBatteryTile(mixed);
  assert.deepEqual([t.label, t.value, t.sub], ['Batteries (net)', '39.94 kWh', 'net in · partly AC side, via panel']);
  assert.equal(
    t.title,
    "The reporting Cores' own pack readings, plus, for the Cores metered at the panel, the AC-side figure at their slots (Solar + AC input − AC output), which includes their charging loss and standby draw.",
  );
  assert.equal(todayAcInTile(mixed)?.sub, 'via panel · panel-metered Cores only');
  assert.equal(todayPanelLoadNote(mixed), undefined);
});

test('★★ a mixed day, net out of the batteries or no net flow: the direction word matches the sign (and the accent)', () => {
  const mixed: TodayFleet = {
    ...DARK_DAY,
    pvWh: DARK_DAY.pvWh + 4000,
    batteryChargeWh: DARK_DAY.batteryChargeWh! + 6000,
    batteryDischargeWh: DARK_DAY.batteryDischargeWh! + 4000,
  };
  const out = { ...mixed, batteryNetWh: 9400 };
  assert.equal(todayBatteryBasis(out), 'mixed');
  const o = todayBatteryTile(out);
  assert.deepEqual([o.label, o.value, o.sub, o.accent], ['Batteries (net)', '9.40 kWh', 'net out · partly AC side, via panel', 'text-bad']);
  const inn = todayBatteryTile({ ...mixed, batteryNetWh: -9400 });
  assert.deepEqual([inn.sub, inn.accent], ['net in · partly AC side, via panel', 'text-ok']);
  for (const net of [0, 0.4, -0.4]) {
    const z = { ...mixed, batteryNetWh: net };
    assert.equal(todayBatteryBasis(z), 'mixed');
    const t = todayBatteryTile(z);
    assert.deepEqual([t.value, t.sub, t.accent], ['0 Wh', 'no net flow · partly AC side, via panel', undefined], `net ${net}`);
  }
});

/**
 * v1.216.7 review — an all-bridged ('ac') day from the bridge's share: every fleet figure is the bridge's, and the battery net
 * (positive = out) is AC output − AC input − Solar, as windowSplit books it per window. Charge and discharge are illustrative.
 */
function bridgedDay(pvWh: number, pvInferredWh: number, windows: TodayBridged['windows'], acInWh = bridged.acInWh, acOutWh = bridged.acOutWh): TodayFleet {
  const net = acOutWh - acInWh - pvWh;
  const b: TodayBridged = {
    ...bridged, pvWh, acOutWh, acInWh, pvInferredWh, windows, chargeWh: Math.max(0, -net) + 5000, dischargeWh: Math.max(0, net) + 5000,
  };
  return { ...DARK_DAY, pvWh, acOutWh, batteryNetWh: net, batteryChargeWh: b.chargeWh, batteryDischargeWh: b.dischargeWh, bridged: b };
}
/** Every daylight window on the inferred basis: the slots' PV field revoked or unchecked (energyBridge.ts, as on 2026-10-18). */
const ALL_INFERRED = { night: 375, measured: 0, inferred: 357, unbridgeable: 0 };
/** Some daylight windows measured, some inferred (the field trusted for part of the day, or for some of the slots). */
const PART_INFERRED = { night: 375, measured: 200, inferred: 157, unbridgeable: 0 };
const IN_INFERRED_TITLE = "On the AC side at the panel's battery slots: Solar + AC input − AC output. Solar is inferred from the slots' net AC output and state-of-charge rise, short by up to the Cores' own loss and standby draw, so the packs stored at most this, and at least this less that loss and draw, give or take the 1 % steps of the state-of-charge readings and the error in the packs' capacity figure.";

test('★★★ every Core dark, Solar inferred (the PV field revoked or unchecked): the battery tile is not called measured and does not claim the loss and standby are in it', () => {
  const day = bridgedDay(22_400, 22_400, ALL_INFERRED);
  assert.equal(todayBatteryBasis(day), 'ac');
  assert.equal(todaySolarInferred(day.bridged), 'all');
  assert.equal(todayNotes(day.bridged).solar, 'via panel · lower bound', 'the Solar tile says the same');
  const t = todayBatteryTile(day);
  assert.deepEqual([t.label, t.value, t.sub, t.accent], ['Into batteries (AC, net)', '32.68 kWh', 'via panel · solar inferred', 'text-ok']);
  assert.equal(t.title, IN_INFERRED_TITLE);
  assert.doesNotMatch(t.title ?? '', /Measured|It includes the Cores'|less than this was stored/);
  // The same day without the night windows (a Core dark since mid-morning): the same text, the bounds hold either way.
  assert.equal(todayBatteryTile(bridgedDay(22_400, 22_400, { ...ALL_INFERRED, night: 0 })).title, IN_INFERRED_TITLE);
  // The AC input tile and the identity are the same on this basis.
  assert.equal(todayAcInTile(day)?.value, '30.72 kWh');
});

test('★★ every Core dark, Solar partly inferred (some windows measured): "solar partly inferred", the same bounds', () => {
  const day = bridgedDay(DARK_DAY.pvWh, 9_000, PART_INFERRED);
  assert.equal(todayBatteryBasis(day), 'ac');
  assert.equal(todaySolarInferred(day.bridged), 'part');
  assert.equal(todayNotes(day.bridged).solar, 'via panel · partly a lower bound', 'the Solar tile says the same');
  const t = todayBatteryTile(day);
  assert.deepEqual([t.label, t.value, t.sub, t.accent], ['Into batteries (AC, net)', '37.94 kWh', 'via panel · solar partly inferred', 'text-ok']);
  assert.equal(t.title,
    "On the AC side at the panel's battery slots: Solar + AC input − AC output. Part of the Solar is inferred from the slots' net AC output and state-of-charge rise, short by up to the Cores' own loss and standby draw, so the packs stored at most this, and at least this less that loss and draw, give or take the 1 % steps of the state-of-charge readings and the error in the packs' capacity figure.");
});

test('★★ every Core dark, Solar inferred, a net out or no net flow: no "measured", and the out text gives the bounds', () => {
  const out = bridgedDay(3_000, 3_000, ALL_INFERRED, 0, 15_000);
  assert.equal(todayBatteryBasis(out), 'ac');
  const o = todayBatteryTile(out);
  assert.deepEqual([o.label, o.value, o.sub, o.accent], ['Out of batteries (AC, net)', '12.00 kWh', 'via panel · solar inferred', 'text-bad']);
  assert.equal(o.title,
    "On the AC side at the panel's battery slots: AC output − AC input − Solar. Solar is inferred from the slots' net AC output and state-of-charge rise, short by up to the Cores' own loss and standby draw, so the packs supplied at least this, and at most this plus that loss and draw, give or take the 1 % steps of the state-of-charge readings and the error in the packs' capacity figure.");
  const partOut = todayBatteryTile(bridgedDay(3_000, 1_000, PART_INFERRED, 0, 15_000));
  assert.equal(partOut.sub, 'via panel · solar partly inferred');
  assert.match(partOut.title ?? '', /^On the AC side at the panel's battery slots: AC output − AC input − Solar\. Part of the Solar is inferred /);
  const none = todayBatteryTile(bridgedDay(5_000, 5_000, ALL_INFERRED, 0, 5_000));
  assert.deepEqual([none.label, none.value, none.sub, none.accent], ['Batteries (AC, net)', '0 Wh', 'no net flow · via panel', undefined]);
  assert.equal(none.title,
    "On the AC side at the panel's battery slots: Solar + AC input − AC output. Solar is inferred from the slots' net AC output and state-of-charge rise, short by up to the Cores' own loss and standby draw, give or take the 1 % steps of the state-of-charge readings and the error in the packs' capacity figure.");
});

test('★★★ inferred windows that booked no Solar (the envelope flat) are the inferred basis all the same: no "measured", and the Solar tile marks a lower bound', () => {
  // v1.216.7 review — the envelope stays flat every morning until the true PV exceeds the Cores' own draw, and all day when it
  // never does (overcast): those windows book 0 Wh of Solar while the true Solar there may exceed it by up to the draw (the
  // premise test below), so the figure does not include the whole loss and standby, and the 0 is a lower bound. The
  // trigger is the inferred windows, not the inferred Solar (pvInferredWh 0 in every case here).
  const overcast = bridgedDay(0, 0, ALL_INFERRED);
  assert.equal(todayBatteryBasis(overcast), 'ac');
  assert.equal(todaySolarInferred(overcast.bridged), 'all');
  assert.equal(todayNotes(overcast.bridged).solar, 'via panel · lower bound', 'the Solar tile: 0 Wh, a lower bound');
  const t = todayBatteryTile(overcast);
  assert.deepEqual([t.label, t.value, t.sub, t.accent], ['Into batteries (AC, net)', '10.28 kWh', 'via panel · solar inferred', 'text-ok']);
  assert.equal(t.title, IN_INFERRED_TITLE);
  // Some windows measured, the inferred ones flat (a morning on the inferred basis before the field was trusted): "partly".
  const flatWindows = { night: 375, measured: 300, inferred: 57, unbridgeable: 0 };
  const flat = bridgedDay(DARK_DAY.pvWh, 0, flatWindows);
  assert.equal(todaySolarInferred(flat.bridged), 'part');
  assert.equal(todayNotes(flat.bridged).solar, 'via panel · partly a lower bound');
  const p = todayBatteryTile(flat);
  assert.equal(p.sub, 'via panel · solar partly inferred');
  assert.match(p.title ?? '', /^On the AC side at the panel's battery slots: Solar \+ AC input − AC output\. Part of the Solar is inferred /);
  const out = todayBatteryTile(bridgedDay(3_000, 0, flatWindows, 0, 15_000));
  assert.deepEqual([out.label, out.sub], ['Out of batteries (AC, net)', 'via panel · solar partly inferred']);
  assert.doesNotMatch(out.title ?? '', /Measured|are not in it/);
  // No inferred window (the 12-15 payload): the measured-basis texts, and the Solar tile reads "via panel".
  assert.equal(todaySolarInferred(DARK_DAY.bridged), 'none');
  assert.equal(todayNotes(DARK_DAY.bridged).solar, 'via panel');
  assert.equal(todayBatteryTile(DARK_DAY).sub, 'via panel · incl. loss and standby');
  assert.equal(todaySolarInferred(null), 'none');
  // The boundary: exactly one inferred daylight window (a trusted-field day with one window revoked) already counts.
  const one = { ...DARK_DAY.bridged!, windows: { night: 375, measured: 0, inferred: 1, unbridgeable: 0 } };
  assert.equal(todaySolarInferred(one), 'all');
  assert.equal(todayNotes(one).solar, 'via panel · lower bound');
  const onePart = { ...DARK_DAY.bridged!, windows: { night: 375, measured: 356, inferred: 1, unbridgeable: 0 } };
  assert.equal(todaySolarInferred(onePart), 'part');
  assert.equal(todayBatteryTile({ ...DARK_DAY, bridged: onePart }).sub, 'via panel · solar partly inferred');
});

test('★★ a mixed day (a Core reporting beside dark ones) with the dark ones\' Solar inferred: the AC part is not said to include the loss and standby', () => {
  const dark = bridgedDay(22_400, 22_400, ALL_INFERRED);
  const mixed: TodayFleet = {
    ...dark,
    pvWh: dark.pvWh + 4000,
    batteryNetWh: dark.batteryNetWh - 2000,
    batteryChargeWh: dark.batteryChargeWh! + 6000,
    batteryDischargeWh: dark.batteryDischargeWh! + 4000,
  };
  assert.equal(todayBatteryBasis(mixed), 'mixed');
  const t = todayBatteryTile(mixed);
  assert.deepEqual([t.label, t.value, t.sub], ['Batteries (net)', '34.68 kWh', 'net in · partly AC side, via panel']);
  const MIXED_INFERRED_TITLE = "The reporting Cores' own pack readings, plus, for the Cores metered at the panel, the AC-side figure at their slots (Solar + AC input − AC output), which includes at most their own loss and standby draw: their Solar is inferred from the slots' net AC output and state-of-charge rise, short by up to that loss and draw, give or take the 1 % steps of the state-of-charge readings and the error in the packs' capacity figure.";
  assert.equal(t.title, MIXED_INFERRED_TITLE);
  const part = todayBatteryTile({ ...mixed, bridged: { ...mixed.bridged!, windows: PART_INFERRED } });
  assert.match(part.title ?? '', /which includes at most their own loss and standby draw: part of their Solar is inferred /);
  // v1.216.7 review — the inferred windows decide it, not the Solar they booked: a flat envelope (0 Wh inferred) reads the same.
  assert.equal(todayBatteryTile({ ...mixed, bridged: { ...mixed.bridged!, pvInferredWh: 0 } }).title, MIXED_INFERRED_TITLE);
});

test('★★ every inferred-basis tooltip names both errors of the bound: the 1 % state-of-charge steps and the capacity figure', () => {
  // v1.216.7 review — the inferred Solar is Δpct × capacity plus the slots' net AC output (energyBridge.ts): it carries the
  // readings' quantization and the capacity figure's error, so the bounds hold give or take both, in every direction and on
  // the mixed basis too. No measured-basis tooltip carries it.
  const HEDGE = /, give or take the 1 % steps of the state-of-charge readings and the error in the packs' capacity figure\.$/;
  const dark = bridgedDay(22_400, 22_400, ALL_INFERRED);
  const mixed: TodayFleet = { ...dark, pvWh: dark.pvWh + 4000, batteryChargeWh: dark.batteryChargeWh! + 6000 };
  assert.equal(todayBatteryBasis(mixed), 'mixed');
  const inferredDays = [dark, bridgedDay(3_000, 3_000, ALL_INFERRED, 0, 15_000), bridgedDay(5_000, 5_000, ALL_INFERRED, 0, 5_000), mixed];
  assert.deepEqual(inferredDays.map((f) => todayBatteryTile(f).label),
    ['Into batteries (AC, net)', 'Out of batteries (AC, net)', 'Batteries (AC, net)', 'Batteries (net)']);
  for (const f of inferredDays) assert.match(todayBatteryTile(f).title ?? '', HEDGE, todayBatteryTile(f).label);
  assert.doesNotMatch(todayBatteryTile(DARK_DAY).title ?? '', /give or take/);
});

/**
 * v1.216.7 review — the premise of the inferred-basis text, on the bridge's own booking functions: a dark slot's daylight
 * windows replayed through inferPvStep (the inferred Solar) and windowSplit (the battery split), as the rollup books them.
 * True Solar + AC input = AC output + the stored-energy change S + the Cores' own draw D. capWh 10 kWh and changes in whole
 * 100 Wh steps, so the state-of-charge readings carry no quantization here.
 */
function replayInferred(windows: Array<{ pv: number; acIn: number; acOut: number; draw: number }>) {
  const capWh = 10_000;
  let state: Parameters<typeof inferPvStep>[0];
  let pct = 40;
  const r = { F: 0, Fmeasured: 0, S: 0, D: 0, pvInferred: 0, pvTrue: 0 };
  for (const w of windows) {
    const dS = w.pv + w.acIn - w.acOut - w.draw;
    const next = pct + (dS / capWh) * 100;
    const step = inferPvStep(state, { pctStart: pct, pctEnd: next, acNetWh: w.acOut - w.acIn, capWh, covered: true });
    state = step.state;
    assert.ok(step.pvWh != null, 'every window inferred');
    const split = windowSplit(w.acOut, w.acIn, step.pvWh);
    const measured = windowSplit(w.acOut, w.acIn, w.pv);
    r.F += split.inWh - split.outWh;
    r.Fmeasured += measured.inWh - measured.outWh;
    r.S += dS;
    r.D += w.draw;
    r.pvInferred += step.pvWh;
    r.pvTrue += w.pv;
    pct = next;
  }
  return r;
}

test('★★★ the premise: on the inferred basis the AC-side figure lies between the stored-energy change and that plus the Cores\' draw; measured, it is the change plus the draw', () => {
  // A morning grid charge (the envelope flat: its loss booked on the AC side), then sun to the end (the envelope rises past it).
  const sunny = replayInferred([
    { pv: 0, acIn: 3000, acOut: 0, draw: 300 },
    { pv: 2000, acIn: 0, acOut: 500, draw: 200 },
    { pv: 3000, acIn: 0, acOut: 1000, draw: 200 },
  ]);
  assert.equal(sunny.S, 5800);
  assert.equal(sunny.F, sunny.S, 'the envelope ends at its maximum: the figure is the stored-energy rise, none of the draw in it');
  assert.equal(sunny.Fmeasured, sunny.S + sunny.D, 'measured Solar: the figure includes the whole draw (the measured-basis text)');
  // The sun fades after the peak: the draw beyond it is booked on the AC side and not paid back.
  const fading = replayInferred([
    { pv: 3000, acIn: 0, acOut: 1000, draw: 200 },
    { pv: 100, acIn: 0, acOut: 1000, draw: 300 },
  ]);
  assert.ok(fading.F > fading.S && fading.F < fading.S + fading.D, JSON.stringify(fading));
  // v1.216.7 review — the envelope flat throughout (the sun below the Cores' draw: a morning, or an overcast day): every
  // window is inferred and books 0 Wh of Solar while the true Solar is above 0, so the figure is not the change plus the
  // whole draw (the measured-basis text) and the 0 is a lower bound.
  const flat = replayInferred([
    { pv: 200, acIn: 1000, acOut: 0, draw: 300 },
    { pv: 250, acIn: 0, acOut: 100, draw: 300 },
  ]);
  assert.equal(flat.pvInferred, 0, 'no Solar booked');
  assert.equal(flat.pvTrue, 450);
  assert.ok(flat.F < flat.S + flat.D, `the figure is short of the change plus the draw: ${JSON.stringify(flat)}`);
  for (const r of [sunny, fading, flat]) {
    assert.ok(r.S <= r.F && r.F <= r.S + r.D, `S ≤ F ≤ S + D: ${JSON.stringify(r)}`);
    assert.ok(r.pvInferred <= r.pvTrue && r.pvInferred >= r.pvTrue - r.D, 'inferred Solar is short by up to the draw');
    assert.equal(r.Fmeasured - r.F, r.pvTrue - r.pvInferred, 'the figure is short by what Solar is short by');
  }
});

test('★ the panel-load note needs both figures over the whole day, and something left over', () => {
  assert.equal(todayPanelLoadNote({ ...DARK_DAY, panelLoadCoverage: 0.6 }), undefined, 'a partial load figure');
  assert.equal(todayPanelLoadNote({ ...DARK_DAY, homeCoverage: 0.8 }), undefined, 'the slot meter covered part of the day');
  assert.equal(todayPanelLoadNote({ ...DARK_DAY, panelLoadWh: DARK_DAY.acOutWh }), undefined, 'nothing beyond the Cores');
  assert.equal(todayPanelLoadNote(null), undefined);
});

/** The AC basis with the slots' output `acOutWh` and a panel load of `loadWh` (the bridged share matches, so it stays 'ac'). */
const acDay = (acOutWh: number, loadWh: number): TodayFleet => ({ ...DARK_DAY, acOutWh, panelLoadWh: loadWh, bridged: { ...bridged, acOutWh } });

test('★★ the panel-load note: a difference within the meters\' non-closure (1 % of the load) is not printed as energy "not from the Cores"', () => {
  // A day on the Cores alone: the load meter and the slot meters do not close exactly (energyBridge.ts, 10-15: 47.95 kWh
  // load against 47.82 kWh, 130 Wh apart). With the 0.5 Wh floor alone the card would read "130 Wh not from the Cores".
  assert.equal(todayBatteryBasis(acDay(47_820, 47_950)), 'ac');
  assert.equal(todayPanelLoadNote(acDay(47_820, 47_950)), undefined, '130 Wh of 47.95 kWh: within the non-closure');
  assert.equal(todayPanelLoadNote(acDay(47_471, 47_950)), undefined, '479 Wh: under 1 % of the load');
  assert.equal(todayPanelLoadNote(acDay(47_470, 47_950)), '480 Wh not from the Cores', '480 Wh: at 1 % of the load, shown');
  assert.equal(todayPanelLoadNote(acDay(40_000, 47_950)), '7.95 kWh not from the Cores');
  // v1.216.7 review — a light day: the 130 Wh may be a fixed offset (~5 W all day), so a 250 Wh floor holds below 25 kWh.
  assert.equal(todayPanelLoadNote(acDay(9_870, 10_000)), undefined, '130 Wh of a 10 kWh day: within the fixed floor');
  assert.equal(todayPanelLoadNote(acDay(9_751, 10_000)), undefined, '249 Wh: under the floor');
  assert.equal(todayPanelLoadNote(acDay(9_750, 10_000)), '250 Wh not from the Cores', '250 Wh: at the floor, shown');
  assert.equal(todayPanelLoadNote(acDay(29.4, 30)), undefined, 'a tiny load: nothing printed');
});

test('★ no payload yet: the placeholder tile reads as before', () => {
  assert.deepEqual(todayBatteryTile(null), { label: 'Batteries (net)', value: '—' });
  assert.equal(todayAcInTile(undefined), null);
});

test('★★ the card renders these: the battery tile, the AC input tile and the panel-load note come from todayText.ts', () => {
  const card = readFileSync(new URL('../../web/src/cards/TodaySummary.tsx', import.meta.url), 'utf8');
  assert.ok(card.includes('const battery = todayBatteryTile(data?.fleet);') && card.includes('<Tile {...battery} />'), 'the battery tile');
  assert.ok(card.includes('const acIn = todayAcInTile(data?.fleet);') && card.includes('{acIn && <Tile {...acIn} />}'), 'the AC input tile');
  assert.ok(card.includes("sub={panelUnmeasured ? 'not measured today' : todayPanelLoadNote(data?.fleet)}"), 'the panel-load note');
  assert.ok(card.includes('title={title}'), 'the tooltip reaches the tile');
  assert.ok(!card.includes('fmtWh(data?.fleet.batteryNetWh)'), 'the signed figure is not printed');
});
