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
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  todayBatteryTile, todayAcInTile, todayPanelLoadNote, todayBatteryBasis, batterySub, type TodayFleet, type TodayBridged,
} from '../../web/src/cards/todayText.js';

const CORES = ['TESTSN0000000001', 'TESTSN0000000002', 'TESTSN0000000005'];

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
  // 27.66 + 30.72 − 20.44 = 37.94: the four figures now reconcile on the card.
  const sum = DARK_DAY.pvWh + DARK_DAY.bridged!.acInWh - DARK_DAY.acOutWh;
  assert.equal((sum / 1000).toFixed(2), '37.94');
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
