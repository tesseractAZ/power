/**
 * v1.216.0 — Battery Energy from Grid / from Solar: the pure parts (batterySources.ts).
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
  darkSlotSources, pvIntoPackWh, outletsUncovered, reportingCoreSolar, capPanelGrid, darkWindowSources, createSourcesEpisodes, sourcesPanelLabel,
  addSpan, spansOutside, sourcesEpisodePlace, sourcesEpisodeKey, SOURCES_EPS_WH, SOURCES_MAX_HOLD_MS,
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

test('T9b (review rv4-docs-2) outletsUncovered: the Core\'s own outlets (total_out less ac_out) its PV did not cover, over the spans with a total_out reading only', () => {
  const H = 60 * MIN;
  // 1 kW at the Core's own outlets, no PV, an hour: 1 kWh, and the whole window has a reading.
  const r = outletsUncovered([], series([[0, 0]]), series([[0, 1_000]]), [], T0, T0 + H, H + MIN);
  near(r.wh, 1_000, 1e-9, 'the outlets');
  assert.deepEqual([r.known, r.missing], [[[T0, T0 + H]], []]);
  // The AC output to the panel is not an outlet: of 1.5 kW out, 0.5 kW goes to the panel.
  near(outletsUncovered([], series([[0, 500]]), series([[0, 1_500]]), [], T0, T0 + H, H + MIN).wh, 1_000, 1e-9, 'less ac_out');
  // ac_out above total_out (a total_out row late to rise): no outlets, never negative.
  assert.equal(outletsUncovered([], series([[0, 1_200]]), series([[0, 900]]), [], T0, T0 + H, H + MIN).wh, 0);
  // The Core's PV serves its outlets first: 600 W of PV leaves 400 W of a 1 kW load to the intake; PV above it leaves none.
  near(outletsUncovered(series([[0, 600]]), series([[0, 0]]), series([[0, 1_000]]), [], T0, T0 + H, H + MIN).wh, 400, 1e-9, 'PV first');
  assert.equal(outletsUncovered(series([[0, 2_000]]), series([[0, 0]]), series([[0, 1_000]]), [], T0, T0 + H, H + MIN).wh, 0);
  // No ac_out or pv_total reading counts as 0: the most the outlets could have taken.
  near(outletsUncovered([], [], series([[0, 1_000]]), [], T0, T0 + H, H + MIN).wh, 1_000, 1e-9, 'no ac_out, no PV');
  // Step-wise on the union of the row instants, the value at the start from a row before the window.
  near(outletsUncovered(series([[-3, 0], [20, 300]]), series([[-4, 0]]), series([[-2, 1_000], [40, 0]]), [], T0, T0 + H, H + MIN).wh,
    (1_000 * 20 + 700 * 20) / 60, 1e-9, 'steps');
  // A reading counts for 10 min at most. Every reading of the Core's own stops at minute 0: 10 min known, then the Core is
  // dark (neither list).
  const dark = outletsUncovered(series([[0, 0]]), series([[0, 0]]), series([[0, 1_000]]), [], T0, T0 + 30 * MIN);
  near(dark.wh, (1_000 * 10) / 60, 1e-9, 'ten minutes');
  assert.deepEqual([dark.known, dark.missing], [[[T0, T0 + 10 * MIN]], []]);
  // total_out stops while PV (or ac_out) reads on: the Core reports, its outlets not known there.
  const gone = outletsUncovered(series([[0, 0], [10, 0], [20, 0]]), [], series([[0, 1_000]]), [], T0, T0 + 30 * MIN);
  assert.deepEqual([gone.known, gone.missing], [[[T0, T0 + 10 * MIN]], [[T0 + 10 * MIN, T0 + 30 * MIN]]]);
  assert.deepEqual(outletsUncovered([], series([[5, 0], [15, 0]]), [], [], T0, T0 + 30 * MIN).missing, [[T0 + 5 * MIN, T0 + 25 * MIN]], 'ac_out alone');
  // A gap in every reading in the middle: two known spans, the gap dark.
  const gap = outletsUncovered(series([[0, 0], [5, 0], [25, 0]]), [], series([[0, 0], [5, 0], [25, 0]]), [], T0, T0 + 30 * MIN);
  assert.deepEqual([gap.known, gap.missing], [[[T0, T0 + 15 * MIN], [T0 + 25 * MIN, T0 + 30 * MIN]], []]);
  // No row of the Core's own at all: dark throughout; an empty window is nothing.
  assert.deepEqual(outletsUncovered([], [], [], [], T0, T0 + 30 * MIN), { wh: 0, known: [], missing: [] });
  assert.deepEqual(outletsUncovered([], [], series([[0, 0]]), [], T0, T0), { wh: 0, known: [], missing: [] });
});

test('T9c (review rv5-outlets-1) outletsUncovered: at each step only what the Core\'s own AC input could have carried to its outlets', () => {
  const H = 60 * MIN;
  // 1 kW at the outlets for an hour; the Core takes AC in only over the last 20 min: 20 min of it, not the hour.
  near(outletsUncovered([], series([[0, 0]]), series([[0, 1_000]]), series([[0, 0], [40, 3_000]]), T0, T0 + H, H + MIN).wh,
    (1_000 * 20) / 60, 1e-9, 'battery-fed load is not intake');
  // An AC input below the load carries only itself: 400 W of a 1 kW load.
  near(outletsUncovered([], series([[0, 0]]), series([[0, 1_000]]), series([[0, 400]]), T0, T0 + H, H + MIN).wh, 400, 1e-9, 'up to ac_in');
  // After PV: 600 W of PV, 1 kW load, 300 W in: 300 W.
  near(outletsUncovered(series([[0, 600]]), series([[0, 0]]), series([[0, 1_000]]), series([[0, 300]]), T0, T0 + H, H + MIN).wh, 300, 1e-9, 'after PV');
  // Steps on ac_in's own row instants too, each held 10 min at most: an ac_in row at minute 0 caps [0, 10) only.
  const every5 = (w: number): Array<[number, number]> => Array.from({ length: 12 }, (_, i) => [i * 5, w]);
  near(outletsUncovered([], series(every5(0)), series(every5(1_000)), series([[0, 0]]), T0, T0 + H).wh,
    (1_000 * 50) / 60, 1e-9, 'no ac_in reading after its hold: uncapped');
  // No ac_in reading at all: uncapped (the most), as before v1.216.3; a negative reading counts as 0.
  near(outletsUncovered([], series([[0, 0]]), series([[0, 1_000]]), [], T0, T0 + H, H + MIN).wh, 1_000, 1e-9, 'no ac_in');
  assert.equal(outletsUncovered([], series([[0, 0]]), series([[0, 1_000]]), series([[0, -50]]), T0, T0 + H, H + MIN).wh, 0);
  // The spans are those of total_out alone, whatever ac_in reads.
  const r = outletsUncovered([], series([[0, 0]]), series([[0, 1_000]]), series([[0, 0]]), T0, T0 + H, H + MIN);
  assert.deepEqual([r.known, r.missing], [[[T0, T0 + H]], []]);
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

/** A small deterministic generator (mulberry32), so a failing case can be replayed. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const inSpans = (spans: ReadonlyArray<readonly [number, number]>, t: number): boolean => spans.some(([a, b]) => a <= t && t < b);

test('T15 spans: addSpan keeps the bridge\'s windows ascending, merging what overlaps or touches, and covers exactly what was added', () => {
  const r = rng(1254);
  for (let n = 0; n < 400; n++) {
    let spans: Array<[number, number]> = [];
    const added: Array<[number, number]> = [];
    for (let i = 0, k = 1 + Math.floor(r() * 6); i < k; i++) {
      const a = Math.floor(r() * 60);
      const b = a + Math.floor(r() * 20);
      added.push([a, b]);
      spans = addSpan(spans, a, b);
    }
    for (let i = 0; i < spans.length; i++) {
      assert.ok(spans[i][0] < spans[i][1], `case ${n}: an empty span kept ${JSON.stringify(spans)}`);
      if (i > 0) assert.ok(spans[i - 1][1] < spans[i][0], `case ${n}: not ascending and apart ${JSON.stringify(spans)}`);
    }
    for (let t = -0.5; t < 81; t += 0.5) assert.equal(inSpans(spans, t), inSpans(added, t), `case ${n} at ${t}: ${JSON.stringify(added)} → ${JSON.stringify(spans)}`);
  }
  assert.deepEqual(addSpan([[0, 5]], 5, 10), [[0, 10]], 'a window that starts where the last ended merges into it');
  assert.deepEqual(addSpan([[0, 10]], 2, 4), [[0, 10]], 'a span inside another leaves it whole');
  assert.deepEqual(addSpan([[0, 5]], 7, 7), [[0, 5]], 'an empty window adds nothing');
});

test('T16 spans: spansOutside and the bridge\'s windows partition any reporting window, wherever the windows start (re-review N1/N1b)', () => {
  const r = rng(4339);
  for (let n = 0; n < 400; n++) {
    let covered: Array<[number, number]> = [];
    for (let i = 0, k = Math.floor(r() * 5); i < k; i++) {
      const a = Math.floor(r() * 60) - 10;
      covered = addSpan(covered, a, a + Math.floor(r() * 25));
    }
    const since = Math.floor(r() * 40);
    const until = since + Math.floor(r() * 40);
    const parts = spansOutside(covered, since, until);
    for (let i = 0; i < parts.length; i++) {
      assert.ok(since <= parts[i][0] && parts[i][0] < parts[i][1] && parts[i][1] <= until, `case ${n}: ${JSON.stringify(parts)} outside [${since}, ${until}]`);
      if (i > 0) assert.ok(parts[i - 1][1] <= parts[i][0], `case ${n}: not ascending ${JSON.stringify(parts)}`);
    }
    for (let t = since + 0.25; t < until; t += 0.5) {
      assert.notEqual(inSpans(parts, t), inSpans(covered, t), `case ${n} at ${t}: each instant once, by one of the two (${JSON.stringify(covered)} → ${JSON.stringify(parts)} over [${since}, ${until}])`);
    }
  }
  // The reporting window [0, 10] (its watermark lags the bridge's by the held window [0, 5]):
  assert.deepEqual(spansOutside([[2, 10]], 0, 10), [[0, 2]], 'N1: the bridge took the Core over at its dark instant (2): the span before it');
  assert.deepEqual(spansOutside([[5, 10]], 0, 10), [[0, 5]], 'N1b: the bridge\'s window starts at its watermark (5), after the dark instant: the dwell span too');
  assert.deepEqual(spansOutside([[-5, 5]], 0, 10), [[5, 10]], 'back from dark at 5: from the bridge\'s last window on');
  assert.deepEqual(spansOutside([[1, 2], [4, 6]], 0, 10), [[0, 1], [2, 4], [6, 10]], 'between windows');
  assert.deepEqual(spansOutside([[-5, 15]], 0, 10), [], 'the bridge\'s throughout: nothing');
  assert.deepEqual(spansOutside([], 0, 10), [[0, 10]], 'no window: the whole span');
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

test('(review rv4-long-episodes-restart) createSourcesEpisodes: the rows kept hold a place, never a label nor a Core\'s serial; read back, they log nothing and count on', () => {
  const lines: string[] = [];
  const ep = createSourcesEpisodes((m) => lines.push(m));
  const listed = (sn: string) => (sn === 'CORE-A' ? { panelSn: 'P', slot: 2 } : null);
  ep.note('unmetered', 'P#1', T0, 'Garage slot 1', 'open unmetered');
  ep.note('cut', 'P', T0, 'Garage', 'open cut', 60, 50);
  ep.note('not-listed', '', T0, '2 Core(s)', 'open not-listed');
  ep.note('no-out', 'CORE-A', T0, 'Garage slot 2', 'open A');
  ep.note('no-out', 'CORE-B', T0, 'a Core not listed at a panel slot', 'open B');
  ep.note('cut', 'P', T0 + 5 * MIN, 'Garage', 'open cut', 10, 50);
  const rows = ep.rows(listed);
  assert.deepEqual(rows.map((r) => [r.kind, r.panelSn, r.slot, r.rollups, r.wh, r.logged]), [
    ['unmetered', 'P', 1, 1, 0, true],
    ['cut', 'P', 0, 2, 70, true],
    ['not-listed', '', 0, 1, 0, true],
    ['no-out', 'P', 2, 1, 0, true],
  ], 'a Core listed at no slot is not kept');
  assert.ok(!JSON.stringify(rows).includes('CORE-') && !JSON.stringify(rows).includes('Garage'), 'no Core serial, no label');

  const back: string[] = [];
  const ep2 = createSourcesEpisodes((m) => back.push(m));
  ep2.restore(rows);
  assert.deepEqual(ep2.list().map((e) => e.label), ['', '', '', ''], 'unlabelled until relabel');
  ep2.relabel((kind, key) => `${kind}@${key}`);
  assert.deepEqual(ep2.list().map((e) => e.label), ['unmetered@P#1', 'cut@P', 'not-listed@', 'no-out@P#2']);
  ep2.rekey('no-out', 'P#2', 'CORE-A');
  ep2.note('unmetered', 'P#1', T0 + 10 * MIN, 'Garage slot 1', 'open unmetered');
  ep2.note('no-out', 'CORE-A', T0 + 10 * MIN, 'Garage slot 2', 'open A');
  ep2.note('cut', 'P', T0 + 10 * MIN, 'Garage', 'open cut', 5, 50);
  assert.deepEqual(back, [], 'nothing logged again');
  ep2.close('cut', 'P', (e) => `close ${e.wh} over ${e.rollups} since ${e.sinceMs - T0}`);
  ep2.close('no-out', 'CORE-A', (e) => `close A ${e.rollups}`);
  assert.deepEqual(back, ['close 75 over 3 since 0', 'close A 2'], 'the end lines count every rollup, from the true start');

  // A restored Core's episode not yet moved to its Core, beside one the Core opened since: one row for the place (the
  // earliest), never two (the table's key), and the move keeps the Core's own.
  const ep3 = createSourcesEpisodes(() => {});
  ep3.restore([{ kind: 'no-out', panelSn: 'P', slot: 2, sinceMs: T0, rollups: 4, wh: 0, logged: true }]);
  ep3.note('no-out', 'CORE-A', T0 + MIN, 'slot 2', 'open');
  assert.deepEqual(ep3.rows(listed).map((r) => [r.kind, r.panelSn, r.slot, r.sinceMs - T0]), [['no-out', 'P', 2, 0]]);
  ep3.rekey('no-out', 'P#2', 'CORE-A');
  assert.deepEqual(ep3.list().map((e) => [e.kind, e.rollups]), [['no-out', 1]]);

  assert.deepEqual(sourcesEpisodePlace('dark-split', 'x', listed), null, 'a key of no known shape is not kept');
  assert.deepEqual(sourcesEpisodePlace('cut', 'P#1', listed), null);
  assert.deepEqual(sourcesEpisodePlace('unmetered', 'CORE-A', listed), null);
  assert.equal(sourcesEpisodeKey('no-out', 'P', 2), 'P#2');
  assert.equal(sourcesEpisodeKey('cap-skipped', 'P', 0), 'P');
  assert.equal(sourcesEpisodeKey('solar-over-pv', '', 0), '');
});

test('(review rv5-ep-2) createSourcesEpisodes: a rollup\'s lines wait for its write; one that did not commit logs none and leaves the episodes as they were', () => {
  const lines: string[] = [];
  const ep = createSourcesEpisodes((m) => lines.push(m));
  ep.note('cut', 'P', T0, 'Garage', 'open cut', 60, 50);
  ep.note('unmetered', 'P#1', T0, 'slot 1', 'open unmetered');
  assert.deepEqual(lines, ['open cut', 'open unmetered'], 'outside a rollup, at once');
  ep.hold();
  ep.close('cut', 'P', (e) => `close cut ${e.rollups}`);
  ep.note('unmetered', 'P#1', T0 + 5 * MIN, 'slot 1', 'open unmetered');
  ep.note('own-grid', 'P#2', T0 + 5 * MIN, 'slot 2', 'open own');
  assert.deepEqual(lines, ['open cut', 'open unmetered'], 'held');
  ep.release(false);
  assert.deepEqual(lines, ['open cut', 'open unmetered'], 'dropped');
  assert.deepEqual(ep.list().map((e) => [e.kind, e.rollups]), [['cut', 1], ['unmetered', 1]], 'as before the rollup');
  ep.hold();
  ep.close('cut', 'P', (e) => `close cut ${e.rollups}`);
  ep.note('own-grid', 'P#2', T0 + 10 * MIN, 'slot 2', 'open own');
  ep.release(true);
  assert.deepEqual(lines, ['open cut', 'open unmetered', 'close cut 1', 'open own'], 'logged once the write commits');
  assert.deepEqual(ep.list().map((e) => e.kind), ['unmetered', 'own-grid']);
  ep.release(false);
  assert.deepEqual(ep.list().map((e) => e.kind), ['unmetered', 'own-grid'], 'a release with no hold changes nothing');
});

test('(review rv5-ep-5) createSourcesEpisodes: with the places listed, only a listed panel\'s episodes are kept, and a Core\'s only at a slot that lists a Core', () => {
  const ep = createSourcesEpisodes(() => {});
  const coreSlot = (sn: string) => (sn === 'CORE-A' ? { panelSn: 'P', slot: 2 } : null);
  ep.note('cut', 'P', T0, 'Garage', 'open cut');
  ep.note('cap-skipped', 'GONE', T0, 'panel', 'open skipped');
  ep.note('unmetered', 'GONE#1', T0, 'slot 1', 'open unmetered');
  ep.note('dark-split', '', T0, 'dark slots', 'open split');
  ep.note('no-out', 'CORE-A', T0, 'slot 2', 'open A');
  ep.restore([{ kind: 'no-out', panelSn: 'P', slot: 3, sinceMs: T0, rollups: 2, wh: 0, logged: true }]);
  const place = (r: { kind: string; panelSn: string; slot: number }) => [r.kind, r.panelSn, r.slot];
  assert.deepEqual(ep.rows(coreSlot).map(place).sort(), [['cap-skipped', 'GONE', 0], ['cut', 'P', 0], ['dark-split', '', 0], ['no-out', 'P', 2], ['no-out', 'P', 3], ['unmetered', 'GONE', 1]].sort(), 'without a list: every place');
  assert.deepEqual(ep.rows(coreSlot, { panels: new Set(['P']), coreSlots: new Set(['P#2']) }).map(place).sort(),
    [['cut', 'P', 0], ['dark-split', '', 0], ['no-out', 'P', 2]].sort(), 'a panel not listed, and a slot that lists no Core, are not kept');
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
