/**
 * v1.215.0 — Battery Energy from Grid / from Solar: the pure parts (batterySources.ts).
 *
 * Home Assistant 2026.12's per-direction home battery takes the battery's charge by source. The two counters book each
 * part from the meter that measures it: a dark slot's window is split from the energy bridge's own figures (the slot's AC
 * intake is grid, the rest of Battery Energy In is the PV the bridge booked, served to the slot's output first), a
 * reporting Core's solar from its own pv_total less its outputs, and each panel's slots together are held to the panel
 * main's import. Test serials are placeholders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  darkSlotSources, pvIntoPackWh, reportingCoreSolar, capPanelGrid, darkWindowSources, createSourcesEpisodes, sourcesPanelLabel,
  SOURCES_EPS_WH, SOURCES_MAX_HOLD_MS,
} from '../src/batterySources.js';
import { windowSplit, type BridgeBasis, type BridgeRollupResult, type BridgeSlotWindow } from '../src/energyBridge.js';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 12, 19, 0, 0);
const near = (a: number, b: number, tol: number, msg: string): void =>
  assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a.toFixed(3)} vs ${b.toFixed(3)} (±${tol})`);
const BASES: BridgeBasis[] = ['night', 'measured', 'unchecked', 'inferred'];
const GRID = [0, 0.5, 1, 7, 250, 1_000, 4_000];

test('T1 dark split: from Grid + from Solar + not split = Battery In for every (acIn, acOut, pv, basis) on a grid', () => {
  for (const basis of BASES) for (const acIn of GRID) for (const acOut of GRID) for (const pv of GRID) {
    const s = darkSlotSources({ acInWh: acIn, acOutWh: acOut, pvWh: pv, basis });
    const inWh = windowSplit(acOut, acIn, basis === 'night' ? 0 : pv).inWh;
    near(s.inWh, inWh, 1e-9, `${basis} ${acIn}/${acOut}/${pv}: the bridge's Battery In`);
    near(s.gridWh + s.solarWh + s.unattributedWh, s.inWh, 1e-9, `${basis} ${acIn}/${acOut}/${pv}: the parts`);
  }
});

test('T2 dark split: 0 ≤ from Grid ≤ slot AC in and 0 ≤ from Solar ≤ PV', () => {
  for (const basis of BASES) for (const acIn of GRID) for (const acOut of GRID) for (const pv of GRID) {
    const s = darkSlotSources({ acInWh: acIn, acOutWh: acOut, pvWh: pv, basis });
    assert.ok(s.gridWh >= 0 && s.gridWh <= acIn + 1e-9, `${basis} ${acIn}/${acOut}/${pv}: grid ${s.gridWh}`);
    assert.ok(s.solarWh >= 0 && s.solarWh <= pv + 1e-9, `${basis} ${acIn}/${acOut}/${pv}: solar ${s.solarWh}`);
    assert.ok(s.unattributedWh >= 0, 'never negative');
  }
  // Not finite or negative figures count as 0.
  const s = darkSlotSources({ acInWh: Number.NaN, acOutWh: -5, pvWh: Number.POSITIVE_INFINITY, basis: 'measured' });
  assert.deepEqual(s, { inWh: 0, gridWh: 0, solarWh: 0, unattributedWh: 0 });
});

test('T3 dark split: a window with AC in and AC out serves the output from PV first', () => {
  // 600 Wh of PV, 400 Wh out to the panel, 300 Wh in from it: in = 600 + 300 − 400 = 500. PV serves the 400 out first, so
  // 200 of PV and the 300 of intake stay in the battery.
  const s = darkSlotSources({ acInWh: 300, acOutWh: 400, pvWh: 600, basis: 'measured' });
  assert.deepEqual([s.inWh, s.gridWh, s.solarWh, s.unattributedWh], [500, 300, 200, 0]);
  // Output above PV: the intake is netted by the output PV could not serve, so the battery's charge is all grid.
  const t = darkSlotSources({ acInWh: 300, acOutWh: 500, pvWh: 400, basis: 'measured' });
  assert.deepEqual([t.inWh, t.gridWh, t.solarWh], [200, 200, 0]);
});

test('T4 dark split: the night basis books 0 solar whatever PV is passed', () => {
  const s = darkSlotSources({ acInWh: 800, acOutWh: 0, pvWh: 5_000, basis: 'night' });
  assert.deepEqual([s.inWh, s.gridWh, s.solarWh, s.unattributedWh], [800, 800, 0, 0]);
});

test('T5 dark split: an inferred window beside AC intake books 0 solar and leaves its PV share unsplit', () => {
  const s = darkSlotSources({ acInWh: 500, acOutWh: 0, pvWh: 700, basis: 'inferred' });
  assert.deepEqual([s.inWh, s.gridWh, s.solarWh, s.unattributedWh], [1_200, 500, 0, 700]);
  // Intake at or below the noise floor is no intake: the inferred PV is solar.
  const n = darkSlotSources({ acInWh: SOURCES_EPS_WH, acOutWh: 0, pvWh: 700, basis: 'inferred' });
  assert.deepEqual([n.gridWh, n.solarWh, n.unattributedWh], [SOURCES_EPS_WH, 700, 0]);
  // The measured basis is a meter, not an inference: its PV beside intake is solar.
  const m = darkSlotSources({ acInWh: 500, acOutWh: 0, pvWh: 700, basis: 'measured' });
  assert.deepEqual([m.gridWh, m.solarWh, m.unattributedWh], [500, 700, 0]);
});

test('T6 dark split: a measured mid-day charge books field PV as solar and slot intake as grid', () => {
  // An hour at 2.4 kW grid intake and 3.1 kW on the PV field, nothing out.
  const s = darkSlotSources({ acInWh: 2_400, acOutWh: 0, pvWh: 3_100, basis: 'measured' });
  assert.deepEqual([s.inWh, s.gridWh, s.solarWh, s.unattributedWh], [5_500, 2_400, 3_100, 0]);
});

const series = (rows: Array<[number, number]>) => rows.map(([m, value]) => ({ ts: T0 + m * MIN, value }));

test('T7 pvIntoPack: a span with pv_total but no ac_out or total_out books nothing', () => {
  const pv = series([[0, 2_000], [5, 2_000], [10, 2_000]]);
  const r = pvIntoPackWh(pv, [], [], T0, T0 + 10 * MIN);
  assert.deepEqual([r.wh, r.coveredMs, r.noOutMs], [0, 0, 10 * MIN]);
  // An output reading for the second half only: only that half books.
  const half = pvIntoPackWh(pv, series([[5, 500]]), [], T0, T0 + 10 * MIN);
  near(half.wh, (1_500 * 5) / 60, 1e-9, 'the half with an output reading');
  assert.equal(half.noOutMs, 5 * MIN);
  // No PV: nothing to book, and no span without an output counted.
  assert.equal(pvIntoPackWh(series([[0, 0]]), [], [], T0, T0 + 10 * MIN).noOutMs, 0);
});

test('T8 pvIntoPack: the larger of ac_out and total_out is subtracted', () => {
  const pv = series([[0, 3_000]]);
  // total_out (every output, the Core's own outlets included) above ac_out.
  near(pvIntoPackWh(pv, series([[0, 500]]), series([[0, 900]]), T0, T0 + 60 * MIN, 61 * MIN).wh, 2_100, 1e-9, 'total_out above');
  // ac_out above total_out (a total_out row late to rise).
  near(pvIntoPackWh(pv, series([[0, 1_200]]), series([[0, 900]]), T0, T0 + 60 * MIN, 61 * MIN).wh, 1_800, 1e-9, 'ac_out above');
  // One of the two missing: the other is used.
  near(pvIntoPackWh(pv, [], series([[0, 900]]), T0, T0 + 60 * MIN, 61 * MIN).wh, 2_100, 1e-9, 'ac_out missing');
  // Output above PV: nothing, never negative.
  assert.equal(pvIntoPackWh(pv, series([[0, 4_000]]), [], T0, T0 + 60 * MIN, 61 * MIN).wh, 0);
  // Step-wise on the union of the row instants: the output changes at minute 20.
  near(pvIntoPackWh(pv, series([[0, 0], [20, 1_000]]), [], T0, T0 + 60 * MIN, 61 * MIN).wh, (3_000 * 20 + 2_000 * 40) / 60, 1e-9, 'a step');
  // The value in force at the window's start comes from a row before it (a heartbeat-spaced output).
  near(pvIntoPackWh(series([[-3, 2_000], [2, 2_000]]), series([[-4, 400]]), [], T0, T0 + 5 * MIN).wh, (1_600 * 5) / 60, 1e-9, 'held from before the window');
});

test('T9 pvIntoPack: a reading held past 10 min stops counting', () => {
  assert.equal(SOURCES_MAX_HOLD_MS, 10 * MIN);
  // PV and output last read at minute 0: they count for 10 min, then nothing.
  const r = pvIntoPackWh(series([[0, 2_000]]), series([[0, 500]]), [], T0, T0 + 30 * MIN);
  near(r.wh, (1_500 * 10) / 60, 1e-9, 'ten minutes');
  assert.equal(r.coveredMs, 10 * MIN);
  // An output held past its limit while PV reads on: the span is one with no output reading.
  const s = pvIntoPackWh(series([[0, 2_000], [10, 2_000], [20, 2_000]]), series([[0, 500]]), [], T0, T0 + 30 * MIN);
  near(s.wh, (1_500 * 10) / 60, 1e-9, 'the output held ten minutes only');
  assert.equal(s.noOutMs, 20 * MIN);
});

test('T10 reporting: sun down at both edges books 0 solar whatever pv_total reads', () => {
  assert.equal(reportingCoreSolar({ pvBookedWh: 40, pvIntoPackWh: 40, sunDown: true }), 0);
  assert.equal(reportingCoreSolar({ pvBookedWh: 40, pvIntoPackWh: 40, sunDown: false }), 40);
});

test('T11 reporting: from Solar never exceeds the Core’s PV Production share', () => {
  assert.equal(reportingCoreSolar({ pvBookedWh: 150, pvIntoPackWh: 166.7, sunDown: false }), 150, 'the trapezoid below the step');
  assert.equal(reportingCoreSolar({ pvBookedWh: 150, pvIntoPackWh: 90, sunDown: false }), 90, 'outputs served');
  assert.equal(reportingCoreSolar({ pvBookedWh: Number.NaN, pvIntoPackWh: 90, sunDown: false }), 0, 'no PV booked: none');
});

test('T12 capPanelGrid: the slots’ grid never exceeds the panel grid; the cut is pro rata and reported', () => {
  assert.deepEqual(capPanelGrid([300, 100], 1_000), { booked: [300, 100], cutWh: 0, skipped: false });
  assert.deepEqual(capPanelGrid([300, 100], 400), { booked: [300, 100], cutWh: 0, skipped: false }, 'at the cap: nothing cut');
  const c = capPanelGrid([300, 100], 200);
  assert.deepEqual(c.booked, [150, 50]);
  assert.equal(c.cutWh, 200);
  assert.equal(c.skipped, false);
  assert.deepEqual(capPanelGrid([300, 100], 0), { booked: [0, 0], cutWh: 400, skipped: false }, 'no import: all cut');
  assert.deepEqual(capPanelGrid([0, 0], 0), { booked: [0, 0], cutWh: 0, skipped: false });
});

test('T13 capPanelGrid: no panel grid reading → skipped, nothing cut', () => {
  assert.deepEqual(capPanelGrid([300, 100], null), { booked: [300, 100], cutWh: 0, skipped: true });
  assert.deepEqual(capPanelGrid([0], null), { booked: [0], cutWh: 0, skipped: false }, 'no intake: nothing to check');
});

const win = (w: Partial<BridgeSlotWindow> & { slot: number }): BridgeSlotWindow => ({
  panelSn: 'HD31XXX00XXX0001', sn: `Y711XXX00XXX000${w.slot}`, sinceMs: T0, basis: 'measured', acOutWh: 0, acInWh: 0, pvWh: 0, outWh: 0, inWh: 0, ...w,
});
const rollup = (slots: BridgeSlotWindow[], extra: Partial<BridgeRollupResult> = {}): BridgeRollupResult => {
  const r: BridgeRollupResult = { sinceMs: T0, untilMs: T0 + 60 * MIN, pvWh: 0, gridImportWh: 0, chargeWh: 0, dischargeWh: 0, slots, ...extra };
  for (const w of slots) if (w.basis !== 'unbridgeable') {
    const s = windowSplit(w.acOutWh, w.acInWh, w.pvWh);
    w.inWh = s.inWh;
    w.outWh = s.outWh;
    r.chargeWh += s.inWh;
  } else if (w.own === true) r.chargeWh += w.inWh;
  return r;
};

test('T14 mid-day charge, full Core exporting PV: from Solar = the charging Cores’ own PV; PV crossing the bus is cut, never solar', () => {
  // An hour: slot 1's Core is full and exports its 2 kW of PV to the panel; slot 2's Core takes those 2 kW and its own
  // 1 kW of PV; the panel main imports nothing.
  const br = rollup([
    win({ slot: 1, acOutWh: 2_000, pvWh: 2_000 }),
    win({ slot: 2, acInWh: 2_000, pvWh: 1_000 }),
  ]);
  const d = darkWindowSources(br);
  near(d.inWh, br.chargeWh, 1e-9, 'the split covers Battery Energy In');
  assert.equal(d.solarWh, 1_000, 'the charging Core’s own PV, not the exported PV it took in');
  assert.deepEqual(d.grid.map((g) => g.gridWh), [0, 2_000]);
  assert.deepEqual(d.grid.map((g) => g.pvOutWh), [2_000, 0], 'slot 1’s output was served by its PV');
  const cap = capPanelGrid(d.grid.map((g) => g.gridWh), 0);
  assert.deepEqual([cap.booked.reduce((a, b) => a + b, 0), cap.cutWh], [0, 2_000], 'the PV crossing the bus is cut from grid');
  assert.equal(d.solarWh, 1_000, 'and the cut is not solar');
});

test('darkWindowSources: a held rollup books nothing; unbridgeable windows are reported, not split, whatever AC they carry', () => {
  const held = rollup([win({ slot: 1, acInWh: 900 })], { held: true });
  assert.deepEqual(darkWindowSources(held).grid, [], 'held: the merged window comes back');
  const r = rollup([
    win({ slot: 1, basis: 'unbridgeable', reason: 'the window cannot be inferred (re-anchored)', acInWh: 900, acOutWh: 100 }),
    win({ slot: 2, basis: 'unbridgeable', own: true, inWh: 250 }),
    win({ slot: 3, basis: 'night', acInWh: 600, sinceMs: T0 + 60 * MIN }),
  ]);
  const d = darkWindowSources(r);
  assert.deepEqual(d.grid, [], 'a refused window’s intake is not booked, nor a window with no time');
  assert.equal(d.inWh, 0);
  assert.deepEqual(d.unmetered.map((u) => [u.slot, u.reason]), [[1, 'the window cannot be inferred (re-anchored)']]);
  assert.deepEqual(d.own.map((o) => [o.slot, o.inWh]), [[2, 250]]);
});

test('createSourcesEpisodes: one line when a condition starts, one when the caller saw it end; nothing else closes it', () => {
  const lines: string[] = [];
  const ep = createSourcesEpisodes((m) => lines.push(m));
  ep.note('unmetered', 'P#1', T0, 'slot 1', 'open 1');
  ep.note('unmetered', 'P#1', T0 + 5 * MIN, 'slot 1', 'open 1 again');
  assert.deepEqual(lines, ['open 1'], 'one open line');
  assert.deepEqual(ep.keys('unmetered'), ['P#1']);
  assert.deepEqual(ep.keys('cut'), []);
  // No rollup that did not see the condition end closes it: there is no sweep.
  assert.deepEqual(ep.list().map((e) => [e.kind, e.label, e.rollups]), [['unmetered', 'slot 1', 2]]);
  ep.close('unmetered', 'P#2', () => 'never');
  ep.close('cut', 'P#1', () => 'never');
  assert.deepEqual(lines, ['open 1'], 'another key or kind closes nothing');
  ep.close('unmetered', 'P#1', (e) => `close ${e.rollups}`);
  assert.deepEqual(lines, ['open 1', 'close 2']);
  assert.deepEqual(ep.list(), []);
});

test('createSourcesEpisodes: with a threshold the open line waits for the episode\'s energy to pass it, then states the total; every rollup adds; an episode never logged closes silently', () => {
  const lines: string[] = [];
  const ep = createSourcesEpisodes((m) => lines.push(m));
  const open = (e: { wh: number; rollups: number }) => `open ${e.wh.toFixed(1)} over ${e.rollups}`;
  ep.note('cut', 'P', T0, 'the panel', open, 30, 50);
  assert.deepEqual(lines, [], '30 Wh: not yet');
  ep.note('cut', 'P', T0, 'the panel', open, 20, 50);
  assert.deepEqual(lines, [], 'exactly 50 Wh: not past it');
  ep.note('cut', 'P', T0, 'the panel', open, 41.7, 50);
  assert.deepEqual(lines, ['open 91.7 over 3'], 'past 50 Wh: the line, with every rollup\'s energy');
  ep.note('cut', 'P', T0, 'the panel', open, 66.6, 50);
  assert.deepEqual(lines, ['open 91.7 over 3'], 'logged once');
  ep.close('cut', 'P', (e) => `close ${e.wh.toFixed(1)} over ${e.rollups}`);
  assert.deepEqual(lines, ['open 91.7 over 3', 'close 158.3 over 4'], 'the close line totals every cut');
  ep.note('cut', 'P', T0, 'the panel', open, 49, 50);
  ep.close('cut', 'P', () => 'a close for an episode never announced');
  assert.deepEqual(lines, ['open 91.7 over 3', 'close 158.3 over 4'], 'below the threshold throughout: no line either way');
  assert.deepEqual(ep.list(), []);
});

test('sourcesPanelLabel: "the panel" with one; with more, the panel’s name, never a serial', () => {
  assert.equal(sourcesPanelLabel([{ sn: 'HD31XXX00XXX0001', deviceName: 'House' }], 'HD31XXX00XXX0001'), 'the panel');
  const two = [{ sn: 'HD31XXX00XXX0001', deviceName: 'House' }, { sn: 'HD31XXX00XXX0002', deviceName: 'Smart Home Panel 2-HD31XXX00XXX0002' }];
  assert.equal(sourcesPanelLabel(two, 'HD31XXX00XXX0001'), 'House');
  assert.equal(sourcesPanelLabel(two, 'HD31XXX00XXX0002'), 'panel');
});

test('each published field reads its own row: the MQTT state and both HTTP routes map from Grid and from Solar to their keys', () => {
  // The two fields are built from the row keys by name in three places; a swap would publish each counter under the other's
  // entity, and both rise, so nothing downstream would notice.
  const src = (f: string) => readFileSync(join(import.meta.dirname, '..', 'src', f), 'utf8');
  const map = (text: string) => [...text.matchAll(/battery_from_(grid|solar)_lifetime_kwh: \w+\('fleet_battery_from_(grid|solar)_wh'\)/g)].map((m) => [m[1], m[2]]);
  const mqtt = map(src('mqttDiscovery.ts'));
  const http = map(src('index.ts'));
  assert.deepEqual(mqtt, [['grid', 'grid'], ['solar', 'solar']]);
  assert.deepEqual(http, [['grid', 'grid'], ['solar', 'solar'], ['grid', 'grid'], ['solar', 'solar']]);
});
