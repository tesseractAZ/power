/**
 * v1.212.0 — the low-solar allowance of the 7-day energy balance, checked from the rule's statement alone.
 *
 * Every table here is made up (whole watt-hours, aliases C1..C3): no recorded day and no fixture of the release is read, and the
 * expectations come from an oracle written in this file, not from the module's own figures. The requirements:
 *
 *   R1  a window is refused ⇔ its estimate is at or below 0, or its ratio is not a number, or
 *       solar − estimate > max((T − 1) × estimate, 630 Wh × field slots × field days);
 *   R2  at or above 12.6 kWh of estimate a field slot-day the verdict is the percent line's (refused above T), field for field;
 *   R3  the evening's verdict is refused exactly when a judged window is refused, and the admission reads the same rule;
 *   R4  the test seam can only narrow the allowance, and no production source sets it;
 *   R5  every other gate, the windows judged and the hold are untouched by the allowance;
 *   R6  the %-scale guard only raises the ratio and can only turn a pass into a refusal.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  UC_FLOOR_WH_PER_SLOT_DAY, UC_HYSTERESIS_WINDOWS, UC_LOOKBACK_DAYS, UC_THRESHOLD, UC_WINDOW_DAYS, UC_WINDOW_SPAN_DAYS, PLANNING_WINDOW_DAYS,
  admittedSlotDays, assembleUcTable, upperCheck, windowBalance,
  type ConstantsFit, type PlantConstants, type SlotDay, type UcDay, type UcSources, type UcTable, type UcVerdict,
} from '../src/panelPvBasis.js';
import { addDaysYmd } from '../src/siteTime.js';

/* ─── made-up tables ───────────────────────────────────────────────────────────────────────── */

interface Cell { truth: number; est: number; night?: number; dE?: number }
interface Spec {
  /** The site days that hold a record (each a field day unless a test spoils it). */
  days: readonly string[];
  slots: readonly number[];
  cell: (slot: number, day: string) => Cell;
  threshold?: number;
  kappa?: (slot: number) => number;
}
const UNSET = Symbol('no seam value');
type Seam = unknown;

const K: PlantConstants = { cd: 1.07, cn: 1.1, g: 0.92, ed: 80, en: 55, days: 30, firstDay: '2026-01-01', lastDay: '2026-01-30', chargeHours: 60, capacityWh: 30_720 };
const FIT: ConstantsFit = { constants: K, days: 30, chargeHours: 60, dayList: [] };

interface Draft {
  days: Map<string, UcDay>;
  map: Record<number, string>;
  mapAsOf: UcTable['mapAsOf'];
  constantsOf: UcTable['constantsOf'];
  capacityKnown: UcTable['capacityKnown'];
}

function slotDay(slot: number, day: string, c: Cell): SlotDay {
  return {
    slot, day, core: `C${slot}`, hours: 24, daylightHours: 10, g3: true, complete: true, incomplete: null,
    fieldDaylightHours: 10, coreDaylightHours: 0, truthWh: c.truth, truthDaylightWh: c.truth, estDayWh: c.est, estNightWh: c.night ?? 0,
    dEDayWh: c.dE ?? 0, estNightCoreWh: c.night ?? 0, nightMax: null, frozenHours: 0, acChargeHours: 0, unprovedAcChargeHours: 0,
    fieldAllWh: c.truth, overlap: { hours: 0, fieldWh: 0, coreWh: 0 },
  };
}

function mk(spec: Spec, seam: Seam = UNSET, spoil?: (d: Draft) => void): UcTable {
  const map: Record<number, string> = Object.fromEntries(spec.slots.map((s) => [s, `C${s}`]));
  const days = new Map<string, UcDay>();
  for (const day of spec.days) {
    const slots = new Map<number, SlotDay>();
    let sum = 0;
    for (const s of spec.slots) {
      const c = spec.cell(s, day);
      slots.set(s, slotDay(s, day, c));
      sum += c.truth;
    }
    days.set(day, { day, map, slots, vendorWh: sum, fieldAllWh: sum, vendorDiffWh: 0, vendorOk: true });
  }
  const draft: Draft = { days, map, mapAsOf: () => map, constantsOf: () => FIT, capacityKnown: () => true };
  spoil?.(draft);
  const table: UcTable = { days: draft.days, mapAsOf: draft.mapAsOf, constantsOf: draft.constantsOf, capacityKnown: draft.capacityKnown };
  if (spec.threshold !== undefined) table.threshold = spec.threshold;
  if (seam !== UNSET) (table as { floorWhPerSlotDay?: unknown }).floorWhPerSlotDay = seam;
  if (spec.kappa) table.scaleKappa = spec.kappa;
  return table;
}

/** n consecutive days ending on `last`, ascending. */
const run = (last: string, n: number): string[] => Array.from({ length: n }, (_, i) => addDaysYmd(last, -(n - 1 - i)));
const uniform = (c: Cell) => (): Cell => c;

/* ─── the oracle (this file's own statement of R1 and R4) ───────────────────────────────────── */

/** R4: no value → 630; a finite value above 0 → itself, never above 630; anything else → 0. */
function myFloorWh(seam: Seam, nSlots: number, nDays: number): number {
  const perSlotDay = seam === UNSET || seam === undefined || seam === null ? 630
    : typeof seam === 'number' && Number.isFinite(seam) && seam > 0 ? Math.min(seam, 630) : 0;
  return perSlotDay * nSlots * nDays;
}
/** The window's sums: Σ solar, and Σ per slot [Σ (daylight estimate − κ · max(0, ΔE)) + min(0, Σ night estimate)]. */
function mySums(spec: Spec, slots: readonly number[], days: readonly string[], guard = true): { truth: number; est: number } {
  let truth = 0;
  let est = 0;
  for (const s of slots) {
    const kappa = guard ? spec.kappa?.(s) ?? 0 : 0;
    let day = 0;
    let night = 0;
    for (const d of days) {
      const c = spec.cell(s, d);
      truth += c.truth;
      day += c.est - kappa * Math.max(0, c.dE ?? 0);
      night += c.night ?? 0;
    }
    est += day + Math.min(0, night);
  }
  return { truth, est };
}
/** R1. */
const myRefused = (truth: number, est: number, T: number, floorWh: number): boolean =>
  !(est > 0) || Number.isNaN(truth / est) || truth - est > Math.max((T - 1) * est, floorWh);
/** How far a window is from its line, Wh (above 0: refused). Verdicts are compared only where this is not a rounding. */
const marginWh = (truth: number, est: number, T: number, floorWh: number): number => truth - est - Math.max((T - 1) * est, floorWh);

/** The evening E on a table whose recorded days are all field days: the windows judged (those ending on the last 7 field days of
 *  E−14..E−1, each the 7 most recent field days within 14 days of its end) and the admission (every window ending in E−30..E−1). */
function myEvening(spec: Spec, E: string, seam: Seam): {
  gate: 'too-few' | 'stale' | null;
  windows: Array<{ end: string; days: string[]; truth: number; est: number; ratio: number; line: number; refused: boolean; marginWh: number }>;
  admitted: Map<number, string[]>;
} {
  const T = spec.threshold ?? 1.05;
  const field = new Set(spec.days);
  const windowOf = (end: string): string[] | null => {
    const w: string[] = [];
    for (let k = 0; k < 14 && w.length < 7; k++) { const d = addDaysYmd(end, -k); if (field.has(d)) w.push(d); }
    return w.length === 7 ? w.reverse() : null;
  };
  const judge = (end: string, days: string[]) => {
    const { truth, est } = mySums(spec, spec.slots, days);
    const floorWh = myFloorWh(seam, spec.slots.length, days.length);
    const line = est > 0 && floorWh > 0 ? Math.max(T, 1 + floorWh / est) : T;
    return { end, days, truth, est, ratio: est > 0 ? truth / est : Infinity, line, refused: myRefused(truth, est, T, floorWh), marginWh: marginWh(truth, est, T, floorWh) };
  };
  const fd: string[] = [];
  for (let k = 14; k >= 1; k--) { const d = addDaysYmd(E, -k); if (field.has(d)) fd.push(d); }
  const gate = fd.length < 7 ? 'too-few' : fd[fd.length - 1] < addDaysYmd(E, -2) ? 'stale' : null;
  const windows = gate != null ? [] : fd.slice(-7).flatMap((end) => { const w = windowOf(end); return w == null ? [] : [judge(end, w)]; });
  const judged = new Set<string>();
  const failed = new Set<string>();
  for (let k = 30; k >= 1; k--) {
    const end = addDaysYmd(E, -k);
    if (!field.has(end)) continue;
    const w = windowOf(end);
    if (w == null) continue;
    for (const d of w) (judge(end, w).refused ? failed : judged).add(d);
  }
  const admitted = new Map<number, string[]>();
  for (const s of spec.slots) {
    const out: string[] = [];
    for (let k = 30; k >= 1; k--) { const d = addDaysYmd(E, -k); if (field.has(d) && judged.has(d) && !failed.has(d)) out.push(d); }
    admitted.set(s, out);
  }
  return { gate, windows, admitted };
}
const admittedOf = (table: UcTable, E: string): Map<number, string[]> =>
  new Map([...admittedSlotDays(table, E)].map(([s, set]) => [s, [...set].sort()]));

/** A small deterministic generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (r: () => number, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));
const r4 = (v: number): number => Math.round(v * 1e4) / 1e4;

const E = '2026-03-20';
const SEAMS: Seam[] = [UNSET, undefined, null, 0, -0, 1, 300, 629, 630, 631, 700, 1e9, Infinity, -Infinity, NaN, -5, -630];

/* ─── R1 ────────────────────────────────────────────────────────────────────────────────────── */

test('R1 — the constants this file states the rule with: 630 Wh a field slot-day beside the 1.05 line, 7-day windows, 7 judged windows, a 14-day lookback', () => {
  assert.equal(UC_FLOOR_WH_PER_SLOT_DAY, 630);
  assert.equal(UC_THRESHOLD, 1.05);
  assert.deepEqual([UC_WINDOW_DAYS, UC_HYSTERESIS_WINDOWS, UC_LOOKBACK_DAYS, UC_WINDOW_SPAN_DAYS, PLANNING_WINDOW_DAYS], [7, 7, 14, 14, 30]);
  // 630 ÷ (1.05 − 1) = 12.6 kWh of estimate a slot-day: 264.6 kWh for 3 slots over 7 days, where the allowance is 13.23 kWh.
  assert.equal(630 * 3 * 7, 13_230);
  assert.equal(12_600 * 3 * 7, 264_600);
});

test('R1 — 6 000 made-up windows (1 to 3 field slots, 1 to 7 days, night terms of both signs, five seam values): refused exactly when the estimate is at or below 0 or solar − estimate is above max(5 % of the estimate, 630 Wh × slots × days)', () => {
  const r = rng(20261204);
  const tally = { refusedLow: 0, refusedHigh: 0, passedLow: 0, passedHigh: 0, estNotPositive: 0, passedAbove105: 0, skipped: 0 };
  for (let n = 0; n < 6000; n++) {
    const slots = [1, 2, 3].slice(0, int(r, 1, 3));
    const days = run(addDaysYmd(E, -1), int(r, 1, 7));
    const seam = [UNSET, UNSET, UNSET, 0, 300, 630, 700][int(r, 0, 6)];
    const level = [2_000, 6_000, 11_000, 12_600, 14_000, 18_000][int(r, 0, 5)];
    const factor = 0.93 + r() * 0.3;
    const nightBias = int(r, -4_000, 1_500);
    const cells = new Map<string, Cell>();
    for (const s of slots) for (const d of days) {
      const est = int(r, Math.round(level * 0.7), Math.round(level * 1.3));
      cells.set(`${s}|${d}`, { est, truth: Math.round(est * (factor + (r() - 0.5) * 0.06)), night: nightBias + int(r, -800, 800) });
    }
    const spec: Spec = { days, slots, cell: (s, d) => cells.get(`${s}|${d}`) as Cell };
    const { truth, est } = mySums(spec, slots, days);
    const floorWh = myFloorWh(seam, slots.length, days.length);
    const b = windowBalance(mk(spec, seam), days, slots);
    assert.equal(b.truthWh, truth);
    assert.equal(b.estWh, est);
    assert.equal(b.floorWh, floorWh, `the floor is the seam's Wh × ${slots.length} slots × ${days.length} days`);
    const line = est > 0 && floorWh > 0 ? Math.max(1.05, 1 + floorWh / est) : 1.05;
    assert.equal(b.line, line);
    assert.equal(b.ratio, est > 0 ? truth / est : Infinity);
    if (Math.abs(marginWh(truth, est, 1.05, floorWh)) < 1e-6 && est > 0) { tally.skipped++; continue; }
    const want = myRefused(truth, est, 1.05, floorWh);
    assert.equal(b.refused, want, `window ${n}: solar ${truth}, estimate ${est}, floor ${floorWh}`);
    if (!(est > 0)) tally.estNotPositive++;
    else if (want) (line > 1.05 ? tally.refusedLow++ : tally.refusedHigh++);
    else {
      (line > 1.05 ? tally.passedLow++ : tally.passedHigh++);
      if (truth / est > 1.05) tally.passedAbove105++;
    }
  }
  // The sweep is not one-sided: each class is well populated, and the allowance decided windows the percent line would refuse.
  for (const [k, v] of Object.entries(tally)) if (k !== 'skipped') assert.ok(v >= 60, `${k}: ${v}`);
  assert.ok(tally.skipped <= 5);
});

test('R1 — solar exactly at the line passes and 1 Wh over is refused, for 1, 2 and 3 field slots and 1 to 7 days (lines 1.125 and 1.0625, exact in binary)', () => {
  for (const [estPerSlotDay, line] of [[5_040, 1.125], [10_080, 1.0625]] as const) {
    for (const nSlots of [1, 2, 3]) {
      for (const nDays of [1, 2, 3, 4, 5, 6, 7]) {
        const slots = [1, 2, 3].slice(0, nSlots);
        const days = run(addDaysYmd(E, -1), nDays);
        const at: Spec = { days, slots, cell: uniform({ est: estPerSlotDay, truth: estPerSlotDay + 630 }) };
        const over: Spec = { ...at, cell: (s, d) => ({ est: estPerSlotDay, truth: estPerSlotDay + 630 + (s === slots[nSlots - 1] && d === days[0] ? 1 : 0) }) };
        const a = windowBalance(mk(at), days, slots);
        assert.deepEqual([a.floorWh, a.line, a.ratio, a.refused], [630 * nSlots * nDays, line, line, false], `${nSlots} slots × ${nDays} days at the line`);
        const o = windowBalance(mk(over), days, slots);
        assert.equal(o.truthWh - o.estWh, 630 * nSlots * nDays + 1);
        assert.equal(o.refused, true, `${nSlots} slots × ${nDays} days, 1 Wh over`);
        // The same windows on the percent line alone (seam 0) are both refused: the allowance is what passes the first.
        assert.equal(windowBalance(mk(at, 0), days, slots).refused, true);
      }
    }
  }
});

test('R1 — on every whole-watt-hour estimate under 12.6 kWh a slot-day: 1 Wh over the allowance is refused and 1 Wh under passes; exactly at it the comparison is within one rounding step of the line', () => {
  let n = 0;
  let atPassed = 0;
  for (const [nSlots, nDays] of [[3, 7], [2, 7], [1, 7], [3, 4]] as const) {
    const slots = [1, 2, 3].slice(0, nSlots);
    const days = run(addDaysYmd(E, -1), nDays);
    const floorWh = 630 * nSlots * nDays;
    for (let est = 2_003; est < 12_600 * nSlots * nDays; est += 4_871) {
      // The whole estimate and the whole solar sit on one slot-day; the others read 0.
      const at = (extra: number): UcTable => mk({ days, slots, cell: (s, d) => (s === 1 && d === days[0] ? { est, truth: est + floorWh + extra } : { est: 0, truth: 0 }) });
      n++;
      assert.equal(windowBalance(at(1), days, slots).refused, true, `estimate ${est}: 1 Wh over`);
      assert.equal(windowBalance(at(-1), days, slots).refused, false, `estimate ${est}: 1 Wh under`);
      const b = windowBalance(at(0), days, slots);
      if (!b.refused) atPassed++;
      else assert.ok(b.ratio - b.line <= 4 * Number.EPSILON * b.line, `estimate ${est}: at the line, refused by more than a rounding (${b.ratio} against ${b.line})`);
    }
  }
  assert.ok(n >= 100);
  assert.ok(atPassed >= 0.9 * n, `${atPassed} of ${n} windows exactly at the line pass`);
});

test('R1 — where the estimate is above 12.6 kWh a slot-day the 5 % is the larger term: 13 231 Wh over a 315 000 Wh estimate passes (the allowance is 13 230), 15 750 passes, 15 751 is refused', () => {
  const days = run(addDaysYmd(E, -1), 7);
  const slots = [1, 2, 3];
  const withExcess = (wh: number): UcTable => mk({ days, slots, cell: (s, d) => ({ est: 15_000, truth: 15_000 + (s === 2 && d === days[3] ? wh : 0) }) });
  for (const [wh, refused] of [[13_230, false], [13_231, false], [15_750, false], [15_751, true]] as const) {
    const b = windowBalance(withExcess(wh), days, slots);
    assert.deepEqual([b.estWh, b.floorWh, b.line, b.refused], [315_000, 13_230, 1.05, refused], `${wh} Wh over`);
  }
});

test('R1 — an estimate at or below 0, an estimate that is not a number and solar that is not a number are refused whatever the seam; the ratio then reads ∞, never NaN', () => {
  const days = run(addDaysYmd(E, -1), 7);
  const slots = [1, 2, 3];
  const cases: Array<[string, Spec]> = [
    ['estimate 0, solar 0', { days, slots, cell: uniform({ est: 0, truth: 0 }) }],
    ['estimate 0, solar 5 Wh', { days, slots, cell: uniform({ est: 0, truth: 5 }) }],
    ['estimate below 0 (the nights take more than the days give)', { days, slots, cell: uniform({ est: 1_000, truth: 100, night: -1_500 }) }],
    ['estimate below 0, solar 0', { days, slots, cell: uniform({ est: 1_000, truth: 0, night: -1_001 }) }],
    ['estimate exactly 0 after the night term', { days, slots, cell: uniform({ est: 1_000, truth: 0, night: -1_000 }) }],
    ['solar not a number on one slot-day', { days, slots, cell: (s, d) => ({ est: 9_000, truth: s === 2 && d === days[2] ? NaN : 9_000 }) }],
    ['solar not a number on every slot-day', { days, slots, cell: uniform({ est: 9_000, truth: NaN }) }],
    ['estimate not a number', { days, slots, cell: (s, d) => ({ est: s === 1 && d === days[0] ? NaN : 9_000, truth: 9_000 }) }],
    ['estimate and solar not numbers', { days, slots, cell: uniform({ est: NaN, truth: NaN }) }],
    ['solar +∞', { days, slots, cell: (s, d) => ({ est: 9_000, truth: s === 3 && d === days[6] ? Infinity : 9_000 }) }],
  ];
  for (const [what, spec] of cases) {
    for (const seam of SEAMS) {
      const b = windowBalance(mk(spec, seam), days, slots);
      assert.equal(b.refused, true, `${what}, seam ${String(seam)}`);
      assert.equal(b.ratio, Infinity, `${what}, seam ${String(seam)}: the ratio`);
      const v = upperCheck(mk(spec, seam), E);
      assert.deepEqual([v.state, v.ok, v.reason?.code], ['refused', false, 'balance'], `${what}, seam ${String(seam)}: the verdict`);
      assert.equal(admittedSlotDays(mk(spec, seam), E).get(1)!.size, 0, `${what}, seam ${String(seam)}: nothing admitted`);
    }
  }
  // The control: the same table with honest numbers passes and admits its 7 days.
  const honest: Spec = { days, slots, cell: uniform({ est: 9_000, truth: 9_000 }) };
  assert.equal(upperCheck(mk(honest), E).state, 'pass');
  assert.equal(admittedSlotDays(mk(honest), E).get(1)!.size, 7);
});

test('R1 — a small estimate passes on energy whatever its ratio: 21 kWh of estimate against 34 kWh of solar passes (13 kWh over, 13.23 allowed), 34.24 kWh is refused; the percent line alone refuses both', () => {
  const days = run(addDaysYmd(E, -1), 7);
  const slots = [1, 2, 3];
  const week = (solar: number, seam: Seam = UNSET): ReturnType<typeof windowBalance> =>
    windowBalance(mk({ days, slots, cell: (s, d) => ({ est: 1_000, truth: s === 1 && d === days[0] ? solar : 0 }) }, seam), days, slots);
  assert.deepEqual([week(34_000).estWh, week(34_000).refused, week(34_230).refused, week(34_231).refused], [21_000, false, false, true]);
  assert.ok(week(34_000).ratio > 1.6 && week(34_000).line > week(34_000).ratio);
  assert.deepEqual([week(34_000, 0).refused, week(22_050, 0).refused, week(22_051, 0).refused], [true, false, true]);
});

/* ─── R2 ────────────────────────────────────────────────────────────────────────────────────── */

test('R2 — exactly 12.6 kWh of estimate a slot-day (1, 2 and 3 slots): the line is 1.05 itself, the week is not low-solar, 5 % over passes and 1 Wh more is refused "above 1.05"; 1 Wh of estimate less and the allowance sets the line', () => {
  for (const nSlots of [1, 2, 3]) {
    const slots = [1, 2, 3].slice(0, nSlots);
    const days = run(addDaysYmd(E, -1), 7);
    const spec = (extraTruth: number, lessEst = 0): Spec => ({
      days, slots,
      cell: (s, d) => ({ est: 12_600 - (s === 1 && d === days[0] ? lessEst : 0), truth: 13_230 + (s === 1 && d === days[6] ? extraTruth : 0) }),
    });
    const at = windowBalance(mk(spec(0)), days, slots);
    assert.deepEqual([at.estWh, at.floorWh, at.line, at.ratio, at.refused], [88_200 * nSlots, 4_410 * nSlots, 1.05, 1.05, false]);
    const vAt = upperCheck(mk(spec(0)), E);
    assert.deepEqual([vAt.state, vAt.checks.ratio, vAt.checks.line, vAt.checks.lowSolar, vAt.checks.blindBandPct, vAt.checks.max7], ['pass', 1.05, 1.05, false, 0, 1.05]);
    const vOver = upperCheck(mk(spec(1)), E);
    assert.equal(vOver.state, 'refused');
    assert.equal(vOver.reason?.code, 'balance');
    if (vOver.reason?.code === 'balance') assert.deepEqual([vOver.reason.threshold, vOver.reason.line, vOver.reason.lowSolar, vOver.reason.windowEnd], [1.05, 1.05, false, days[6]]);
    // At the 12.6 kWh point the verdict does not move with the seam: the whole object is the percent line's.
    for (const x of [0, 1]) assert.deepEqual(upperCheck(mk(spec(x)), E), upperCheck(mk(spec(x), 0), E));
    // 100 Wh of estimate less: 1 + floor ÷ estimate is above 1.05. A week 2 Wh under the allowance there is 3 Wh over 5 % of its
    // estimate: it passes, and the percent line alone refuses it.
    const below = windowBalance(mk(spec(-102, 100)), days, slots);
    assert.equal(below.truthWh - below.estWh, 4_410 * nSlots - 2);
    assert.ok(below.line > 1.05 && below.line < 1.0501, String(below.line));
    assert.equal(below.refused, false);
    assert.equal(upperCheck(mk(spec(-102, 100)), E).checks.lowSolar, true);
    assert.equal(windowBalance(mk(spec(-102, 100), 0), days, slots).refused, true);
    // 1 Wh of estimate less is enough for the allowance to set the line.
    assert.ok(windowBalance(mk(spec(0, 1)), days, slots).line > 1.05);
  }
});

test('R2 — 300 made-up evenings whose every judged week holds at least 12.6 kWh of estimate a slot-day: state, decisive week, ratio, largest of 7, blind band and admission are those of "refused when the largest of the last 7 ratios is above 1.05", and the whole verdict equals the one with the allowance at 0', () => {
  const r = rng(77);
  let refused = 0;
  let passed = 0;
  for (let n = 0; n < 300; n++) {
    const nSlots = int(r, 1, 3);
    const slots = [1, 2, 3].slice(0, nSlots);
    const days = run(addDaysYmd(E, -1), 24);
    const drift = 0.99 + r() * 0.07;
    const cells = new Map<string, Cell>();
    for (const s of slots) for (const d of days) {
      const est = int(r, 12_600, 21_000);
      cells.set(`${s}|${d}`, { est, truth: Math.round(est * (drift + (r() - 0.5) * 0.1)), night: int(r, 0, 900) });
    }
    const spec: Spec = { days, slots, cell: (s, d) => cells.get(`${s}|${d}`) as Cell };
    const v = upperCheck(mk(spec), E);
    // The percent rule, stated here: the windows ending on the last 7 days, the largest ratio (the first of equals) against 1.05.
    const ends = days.slice(-7);
    const ratios = ends.map((end) => { const { truth, est } = mySums(spec, slots, run(end, 7)); return truth / est; });
    const max = Math.max(...ratios);
    if (Math.abs(max - 1.05) < 1e-9) continue;
    const newest = ratios[6];
    assert.equal(v.state, max > 1.05 ? 'refused' : 'pass', `evening ${n}`);
    assert.deepEqual(
      [v.checks.ratio, v.checks.max7, v.checks.blindBandPct, v.checks.threshold, v.checks.line, v.checks.lowSolar, v.checks.fieldDays, v.checks.newestFieldDay],
      [r4(newest), r4(max), Math.round((1.05 / newest - 1) * 1000) / 10, 1.05, 1.05, false, 14, days[23]],
    );
    if (max > 1.05) {
      refused++;
      assert.equal(v.reason?.code, 'balance');
      if (v.reason?.code === 'balance') assert.deepEqual([v.reason.windowEnd, v.reason.ratio, v.reason.threshold], [ends[ratios.indexOf(max)], r4(max), 1.05]);
    } else { passed++; assert.equal(v.reason, null); }
    assert.deepEqual(v, upperCheck(mk(spec, 0), E), `evening ${n}: the allowance at 0`);
    assert.deepEqual(admittedOf(mk(spec), E), admittedOf(mk(spec, 0), E));
    assert.deepEqual(admittedOf(mk(spec), E), myEvening(spec, E, 0).admitted);
  }
  assert.ok(refused >= 60 && passed >= 60, `${refused} refused, ${passed} passed`);
});

/* ─── R3 ────────────────────────────────────────────────────────────────────────────────────── */

test('R3 — 500 made-up evenings (weeks on both sides of 12.6 kWh a slot-day, missing days, 1 to 3 slots): the verdict is refused exactly when one of the judged weeks is refused by R1, the reason names a refused week, and the admitted days are those held by a judged week and by no refused one', () => {
  const r = rng(424242);
  const tally = { refused: 0, passed: 0, passedWithMax7Above105: 0, refusedOldOnly: 0, gated: 0, lowSolar: 0, admittedSome: 0, admittedDiffersFromPercent: 0 };
  for (let n = 0; n < 500; n++) {
    const nSlots = int(r, 1, 3);
    const slots = [1, 2, 3].slice(0, nSlots);
    const missing = new Set<string>();
    const sparse = r() < 0.12;
    for (let k = sparse ? 1 : 3; k <= 40; k++) if (r() < (sparse ? (k <= 2 ? 0.7 : 0.45) : 0.12)) missing.add(addDaysYmd(E, -k));
    const days = run(addDaysYmd(E, -1), 44).filter((d) => !missing.has(d));
    const level = [4_000, 8_000, 11_500, 13_500, 17_000][int(r, 0, 4)];
    const factor = 1.0 + r() * 0.09;
    const cells = new Map<string, Cell>();
    for (const d of days) {
      const dayLevel = level * (0.5 + r());
      const dayFactor = factor + (r() - 0.5) * 0.12;
      for (const s of slots) {
        const est = Math.max(500, Math.round(dayLevel * (0.8 + r() * 0.4)));
        cells.set(`${s}|${d}`, { est, truth: Math.round(est * dayFactor), night: int(r, -900, 600) });
      }
    }
    const spec: Spec = { days, slots, cell: (s, d) => cells.get(`${s}|${d}`) as Cell };
    const mine = myEvening(spec, E, UNSET);
    const table = mk(spec);
    const v = upperCheck(table, E);
    if (mine.gate != null) {
      tally.gated++;
      assert.equal(v.reason?.code, mine.gate === 'too-few' ? 'too-few-field-days' : 'stale', `evening ${n}`);
      assert.deepEqual(v, upperCheck(mk(spec, 0), E), `evening ${n}: a gate before the balance does not read the allowance`);
      continue;
    }
    if (mine.windows.some((w) => Math.abs(w.marginWh) < 1e-6)) continue;
    const any = mine.windows.some((w) => w.refused);
    assert.equal(v.state, any ? 'refused' : 'pass', `evening ${n}: ${mine.windows.map((w) => `${w.end} ${w.ratio.toFixed(4)}/${w.line.toFixed(4)}`).join(' ')}`);
    const newest = mine.windows.find((w) => w.end === days[days.length - 1]);
    assert.equal(v.checks.max7, r4(Math.max(...mine.windows.map((w) => w.ratio))));
    if (newest != null) {
      assert.deepEqual([v.checks.ratio, v.checks.line, v.checks.lowSolar], [r4(newest.ratio), r4(newest.line), newest.line > 1.05]);
      assert.equal(v.checks.blindBandPct, Math.round((newest.line / newest.ratio - 1) * 1000) / 10);
      assert.equal(v.checks.excessKwh, Math.round(newest.truth - newest.est) / 1000);
      assert.equal(v.checks.estimateKwh, Math.round(newest.est) / 1000);
      assert.equal(v.checks.allowedKwh, Math.round((newest.line - 1) * newest.est) / 1000);
      if (newest.line > 1.05) tally.lowSolar++;
    }
    if (any) {
      tally.refused++;
      assert.equal(v.reason?.code, 'balance');
      if (v.reason?.code === 'balance') {
        const reason = v.reason;
        const named = mine.windows.find((w) => w.end === reason.windowEnd);
        assert.ok(named?.refused, `evening ${n}: the reason names ${reason.windowEnd}, which is not refused`);
        // The week furthest over its own line.
        const furthest = [...mine.windows].filter((w) => w.refused).sort((a, b) => b.ratio / b.line - a.ratio / a.line)[0];
        assert.equal(reason.windowEnd, furthest.end, `evening ${n}`);
        assert.deepEqual([reason.ratio, reason.line, reason.lowSolar, reason.threshold], [r4(furthest.ratio), r4(furthest.line), furthest.line > 1.05, 1.05]);
        assert.equal(v.checks.max7OverLine, r4(furthest.ratio / furthest.line));
        if (newest != null && !newest.refused) tally.refusedOldOnly++;
      }
    } else {
      tally.passed++;
      assert.equal(v.reason, null);
      if ((v.checks.max7 as number) > 1.05) tally.passedWithMax7Above105++;
      assert.ok((v.checks.max7OverLine as number) <= 1);
    }
    const adm = admittedOf(table, E);
    assert.deepEqual(adm, mine.admitted, `evening ${n}: the admission`);
    if ([...adm.values()].some((d) => d.length > 0)) tally.admittedSome++;
    if (JSON.stringify([...adm]) !== JSON.stringify([...myEvening(spec, E, 0).admitted])) tally.admittedDiffersFromPercent++;
  }
  // Every class the claim speaks of was met many times (so none of the assertions above is idle).
  for (const [k, v] of Object.entries(tally)) assert.ok(v >= 20, `${k}: ${v}`);
});

test('R3 — three weeks on different lines: a refused older week on the 1.05 line decides although a newer low-solar week reads a larger ratio under its own line; alone, that larger ratio passes', () => {
  const days = run(addDaysYmd(E, -1), 13);
  const slots = [1, 2, 3];
  // The 6 oldest days are high-solar, the 7 newest low-solar. The window ending on days[6] (E−7) holds 6 high days and 1 low one.
  const spec = (oldFactor: number): Spec => ({
    days, slots,
    cell: (_s, d) => (days.indexOf(d) < 6 ? { est: 20_000, truth: Math.round(20_000 * oldFactor) } : { est: 6_000, truth: 6_480 }),
  });
  // Honest old days: every window is under its line; the newest reads 1.08 against 1 + 13 230 ÷ 126 000 = 1.105.
  const quiet = upperCheck(mk(spec(1.0)), E);
  assert.deepEqual([quiet.state, quiet.checks.ratio, quiet.checks.line, quiet.checks.lowSolar, quiet.checks.max7], ['pass', 1.08, 1.105, true, 1.08]);
  assert.ok((quiet.checks.max7OverLine as number) < 1);
  assert.deepEqual(admittedOf(mk(spec(1.0)), E).get(2), days);
  // The same table on the percent line alone is refused: the two newest weeks read 1.0514 and 1.08, and only the 5 days neither
  // holds stay admitted.
  const pct = upperCheck(mk(spec(1.0), 0), E);
  assert.equal(pct.state, 'refused');
  if (pct.reason?.code === 'balance') assert.deepEqual([pct.reason.windowEnd, pct.reason.ratio], [days[12], 1.08]);
  assert.deepEqual(admittedOf(mk(spec(1.0), 0), E).get(2), days.slice(0, 5));
  // Old days at ×1.06. The judged weeks, oldest first (ratio against its own line):
  //   1.0610/1.05  1.0621/1.05  1.0637/1.05  1.0657/1.0525  1.0686/1.0630  1.0729/1.0788  1.0800/1.1050
  // Five are refused. The one named is the week furthest over ITS OWN line (the third: 1.0637 ÷ 1.05 = 1.0130), which is neither
  // the largest ratio of the seven (the newest, 1.08, passing) nor the largest refused ratio (the fifth, 1.0686 ÷ 1.0630 = 1.0052).
  const v = upperCheck(mk(spec(1.06)), E);
  assert.equal(v.state, 'refused');
  assert.equal(v.reason?.code, 'balance');
  if (v.reason?.code === 'balance') {
    assert.deepEqual([v.reason.windowEnd, v.reason.ratio, v.reason.line, v.reason.lowSolar], [days[8], r4((4 * 63_600 + 3 * 19_440) / 294_000), 1.05, false]);
    assert.equal(v.reason.ratio, 1.0637);
  }
  assert.deepEqual([v.checks.ratio, v.checks.max7, v.checks.line, v.checks.lowSolar, v.checks.max7OverLine], [1.08, 1.08, 1.105, true, r4(((4 * 63_600 + 3 * 19_440) / 294_000) / 1.05)]);
  assert.deepEqual(myEvening(spec(1.06), E, UNSET).windows.map((w) => [r4(w.ratio), r4(w.line), w.refused]), [
    [1.061, 1.05, true], [1.0621, 1.05, true], [1.0637, 1.05, true], [1.0657, 1.0525, true], [1.0686, 1.063, true], [1.0729, 1.0788, false], [1.08, 1.105, false],
  ]);
  // The admission follows the same weeks: every day held by a refused week is out, the days held only by passing weeks are in.
  const mine = myEvening(spec(1.06), E, UNSET);
  const refusedEnds = mine.windows.filter((w) => w.refused).map((w) => w.end);
  assert.equal(refusedEnds.length, 5, refusedEnds.join(','));
  assert.deepEqual(admittedOf(mk(spec(1.06)), E), mine.admitted);
  // The two newest days are held by the two passing weeks alone.
  assert.deepEqual(admittedOf(mk(spec(1.06)), E).get(1), days.slice(11));
});

test('R3 — a first judged week whose solar is not a number is refused and decides, whatever the weeks after it read (×1.5, or honest), with the allowance at 0 as well', () => {
  const days = run(addDaysYmd(E, -1), 13);
  const slots = [1, 2];
  for (const laterFactor of [1.0, 1.5]) {
    const spec: Spec = {
      days, slots,
      // days[0] (E−13) is held by the first judged window alone.
      cell: (s, d) => ({ est: 14_000, truth: d === days[0] && s === 1 ? NaN : d === days[0] ? 14_000 : Math.round(14_000 * laterFactor) }),
    };
    for (const seam of [UNSET, 0]) {
      const v = upperCheck(mk(spec, seam), E);
      assert.equal(v.state, 'refused', `later weeks ×${laterFactor}, seam ${String(seam)}`);
      assert.equal(v.reason?.code, 'balance');
      const adm = admittedOf(mk(spec, seam), E).get(1) as string[];
      if (laterFactor === 1.0) {
        // Only the first week is refused: it is the one named, and the days it does not hold are admitted.
        if (v.reason?.code === 'balance') assert.deepEqual([v.reason.windowEnd, v.reason.ratio], [days[6], Infinity]);
        assert.deepEqual(adm, days.slice(7));
      } else assert.deepEqual(adm, []);
    }
  }
});

test('R3 — a slot leaving the field: from the evening after its Core covers its daylight the remaining slots are judged with their own allowance (630 Wh × 2 slots × 7 days = 8.82 kWh), and the admission judges each earlier week with the field slots of that week\'s own evening', () => {
  const days = run(addDaysYmd(E, -1), 40);
  const y = addDaysYmd(E, -1);
  const slots = [1, 2, 3];
  /** Slot 3's daylight of E−1 on its own Core's meter: slot 3 is a field slot on the evening E−1 and is not one on the evening E. */
  const gone = (d: Draft): void => {
    const ud = d.days.get(y) as UcDay;
    const m = new Map(ud.slots);
    m.set(3, { ...(m.get(3) as SlotDay), coreDaylightHours: 10, fieldDaylightHours: 0 });
    d.days.set(y, { ...ud, slots: m });
  };
  // (a) 8 kWh of estimate a slot-day; slot 1 reads 1.3 kWh a day over it, 9.1 kWh a week. Three field slots are allowed 13.23 kWh
  // and the week passes; the two that stay are allowed 8.82 and the same readings are refused.
  const a: Spec = { days, slots, cell: (s) => ({ est: 8_000, truth: s === 1 ? 9_300 : 8_000 }) };
  const [three, two] = [mySums(a, [1, 2, 3], days.slice(-7)), mySums(a, [1, 2], days.slice(-7))];
  assert.deepEqual([three.truth - three.est, two.truth - two.est, myFloorWh(UNSET, 3, 7), myFloorWh(UNSET, 2, 7)], [9_100, 9_100, 13_230, 8_820]);
  assert.deepEqual([myRefused(three.truth, three.est, 1.05, myFloorWh(UNSET, 3, 7)), myRefused(two.truth, two.est, 1.05, myFloorWh(UNSET, 2, 7))], [false, true]);
  const before = upperCheck(mk(a, UNSET, gone), y);
  assert.deepEqual([before.state, before.checks.fieldSlots, before.checks.ratio, before.checks.line, before.checks.excessKwh, before.checks.allowedKwh],
    ['pass', [1, 2, 3], 1.0542, 1.0788, 9.1, 13.23]);
  const after = upperCheck(mk(a, UNSET, gone), E);
  assert.deepEqual([after.state, after.reason?.code, after.checks.fieldSlots, after.checks.ratio, after.checks.line, after.checks.excessKwh, after.checks.allowedKwh],
    ['refused', 'balance', [1, 2], 1.0813, 1.0788, 9.1, 8.82]);
  // The percent line alone refuses both (1.0542 and 1.0813 are above 1.05).
  assert.deepEqual([upperCheck(mk(a, 0, gone), y).state, upperCheck(mk(a, 0, gone), E).state], ['refused', 'refused']);
  // 1.2 kWh a day (8.4 kWh a week) is under both allowances: accepted before and after.
  const b: Spec = { days, slots, cell: (s) => ({ est: 8_000, truth: s === 1 ? 9_200 : 8_000 }) };
  assert.deepEqual([upperCheck(mk(b, UNSET, gone), y).state, upperCheck(mk(b, UNSET, gone), E).state], ['pass', 'pass']);

  // (b) Slot 3 reads 2 kWh a day over (14 kWh a week, above 13.23) and slots 1 and 2 read their estimate. While slot 3 is a field
  // slot every week is refused and nothing is admitted. On the evening E the two remaining slots pass at once (their weeks hold no
  // excess) — and the admission still judges each earlier week on the three slots its own evening had: of the weeks' days only E−1
  // (held by no refused week) is admitted, for slots 1 and 2; slot 3's E−1 is its Core's day.
  const c: Spec = { days, slots, cell: (s) => ({ est: 8_000, truth: s === 3 ? 10_000 : 8_000 }) };
  for (const seam of [UNSET, 0]) {
    const vy = upperCheck(mk(c, seam, gone), y);
    assert.deepEqual([vy.state, vy.reason?.code, vy.checks.fieldSlots], ['refused', 'balance', [1, 2, 3]], `seam ${String(seam)}`);
    assert.deepEqual([...admittedOf(mk(c, seam, gone), y).values()], [[], [], []]);
    const ve = upperCheck(mk(c, seam, gone), E);
    assert.deepEqual([ve.state, ve.checks.fieldSlots, ve.checks.ratio, ve.basis], ['pass', [1, 2], 1, 'mixed'], `seam ${String(seam)}`);
    assert.deepEqual([...admittedOf(mk(c, seam, gone), E)], [[1, [y]], [2, [y]], [3, []]], `seam ${String(seam)}: each week by the field slots of its own evening`);
  }
});

/* ─── R4────────────────────────────────────────────────────────────────────────────────────── */

test('R4 — the seam: no value, undefined and null read 630; 300 reads 300; 630, 631, 700 and 1e9 read 630; 0, −0, a negative value, ±∞ and NaN read 0 (the percent line alone)', () => {
  const days = run(addDaysYmd(E, -1), 7);
  const slots = [1, 2, 3];
  const spec: Spec = { days, slots, cell: uniform({ est: 4_000, truth: 4_300 }) };
  const want: Array<[Seam, number]> = [
    [UNSET, 630], [undefined, 630], [null, 630], [630, 630], [631, 630], [700, 630], [1e9, 630], [Number.MAX_VALUE, 630],
    [300, 300], [629, 629], [1, 1], [0.5, 0.5],
    [0, 0], [-0, 0], [-5, 0], [-630, 0], [Infinity, 0], [-Infinity, 0], [NaN, 0],
    ['700', 0], [true, 0], [{}, 0],
  ];
  for (const [seam, perSlotDay] of want) {
    const b = windowBalance(mk(spec, seam), days, slots);
    assert.equal(b.floorWh, perSlotDay * 21, `seam ${String(seam)}`);
    assert.equal(b.line, perSlotDay === 0 ? 1.05 : Math.max(1.05, 1 + (perSlotDay * 21) / 84_000), `seam ${String(seam)}: the line`);
  }
  // 84 kWh of estimate, 90.3 kWh of solar (R 1.075): passes at 630 (line 1.1575) and exactly at 300's line (1.075); refused at 299 and at 0.
  assert.deepEqual([UNSET, 700, 1e9, 300, 299, 0, NaN, Infinity, -5].map((s) => windowBalance(mk(spec, s), days, slots).refused),
    [false, false, false, false, true, true, true, true, true]);
});

test('R4 — no seam value widens the allowance: over 3 000 made-up windows and 17 seam values the line is never above the default line and every window the default refuses is refused', () => {
  const r = rng(99);
  let narrowed = 0;
  let flipped = 0;
  for (let n = 0; n < 3000; n++) {
    const slots = [1, 2, 3].slice(0, int(r, 1, 3));
    const days = run(addDaysYmd(E, -1), int(r, 1, 7));
    const level = int(r, 800, 16_000);
    const factor = 0.97 + r() * 0.25;
    const cells = new Map<string, Cell>();
    for (const s of slots) for (const d of days) { const est = int(r, level, level + 3_000); cells.set(`${s}|${d}`, { est, truth: Math.round(est * factor) }); }
    const spec: Spec = { days, slots, cell: (s, d) => cells.get(`${s}|${d}`) as Cell };
    const def = windowBalance(mk(spec), days, slots);
    const extra = [r() * 2_000 - 500, r() * 1e7, -r() * 100];
    for (const seam of [...SEAMS, ...extra]) {
      const b = windowBalance(mk(spec, seam), days, slots);
      assert.ok(b.floorWh <= def.floorWh && b.floorWh >= 0, `seam ${String(seam)}: floor ${b.floorWh} against ${def.floorWh}`);
      assert.ok(b.line <= def.line && b.line >= 1.05, `seam ${String(seam)}: line ${b.line} against ${def.line}`);
      if (def.refused) assert.equal(b.refused, true, `seam ${String(seam)} passes a window the default refuses`);
      if (b.line < def.line) narrowed++;
      if (b.refused && !def.refused) flipped++;
      assert.deepEqual([b.ratio, b.truthWh, b.estWh], [def.ratio, def.truthWh, def.estWh], 'the seam moves the line only');
    }
  }
  assert.ok(narrowed >= 1000 && flipped >= 100, `${narrowed} narrowed lines, ${flipped} windows refused by a narrower seam only`);
});

test('R4 — production never sets the seam: assembleUcTable carries what its sources give (nothing, unless a test gives one), and no source file outside panelPvBasis.ts names it', () => {
  const src = (over: Partial<UcSources> = {}): UcSources => ({
    panelSn: 'P1', days: [], slots: [], mapOfDay: () => null, mapAsOf: () => null, hoursOf: () => [], bridgeRowsOf: () => [],
    trusted: () => true, provedUnderCharge: () => false, capacityOf: () => null, fitOf: () => null, vendorOf: () => null, ...over,
  });
  const plain = assembleUcTable(src(), E).table;
  assert.equal(plain.floorWhPerSlotDay, undefined);
  assert.equal(plain.threshold, undefined);
  assert.equal(assembleUcTable(src({ floorWhPerSlotDay: 0 }), E).table.floorWhPerSlotDay, 0);
  assert.equal(assembleUcTable(src({ floorWhPerSlotDay: 250 }), E).table.floorWhPerSlotDay, 250);

  const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx|mts|js|mjs)$/.test(name)) files.push(p);
    }
  };
  walk(srcDir);
  assert.ok(files.length > 50, `${files.length} source files read`);
  const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const naming = files.filter((f) => /floorWhPerSlotDay|UC_FLOOR_WH_PER_SLOT_DAY|ucFloorWhPerSlotDay/.test(strip(readFileSync(f, 'utf8'))));
  assert.deepEqual(naming.map((f) => f.slice(srcDir.length + 1)), ['panelPvBasis.ts']);
  // Inside the module the seam is declared twice (table, sources), carried once and read once; the constant has one reader.
  const code = strip(readFileSync(join(srcDir, 'panelPvBasis.ts'), 'utf8'));
  assert.deepEqual(code.match(/.*floorWhPerSlotDay.*/g)?.map((l) => l.trim()), [
    'floorWhPerSlotDay?: number;',
    'const floorWh = ucFloorWhPerSlotDay(table.floorWhPerSlotDay) * F.length * days.length;',
    'floorWhPerSlotDay?: number;',
    'floorWhPerSlotDay: src.floorWhPerSlotDay,',
  ]);
  assert.equal(code.match(/ucFloorWhPerSlotDay\(/g)?.length, 2, 'the reader: its definition and one call');
  // The one production caller of assembleUcTable builds its sources without a threshold or an allowance.
  const callers = files.filter((f) => !f.endsWith('panelPvBasis.ts') && /assembleUcTable\(/.test(strip(readFileSync(f, 'utf8'))));
  assert.deepEqual(callers.map((f) => f.slice(srcDir.length + 1)), ['analytics/panelBasisInputs.ts']);
  const caller = strip(readFileSync(callers[0], 'utf8'));
  const call = caller.slice(caller.indexOf('assembleUcTable({'), caller.indexOf('}, asOfDay)'));
  assert.ok(call.length > 100 && call.includes('vendorOf'), 'the call was found');
  assert.ok(!/threshold|floor/i.test(call), call);
});

/* ─── R5 ────────────────────────────────────────────────────────────────────────────────────── */

test('R5 — every gate before the balance answers as it did, whatever the seam: on a low-solar table that would pass, each spoiled input gives its own reason, the same object at the default, at 0 and at 300, and no figure of a line', () => {
  const days = run(addDaysYmd(E, -1), 20);
  const slots = [1, 2, 3];
  // 6 kWh of estimate a slot-day, solar 7 % over: passes under the allowance (line 1.105), refused on the percent line alone.
  const spec: Spec = { days, slots, cell: uniform({ est: 6_000, truth: 6_420 }) };
  assert.equal(upperCheck(mk(spec), E).state, 'pass');
  assert.equal(upperCheck(mk(spec, 0), E).state, 'refused');
  const y = addDaysYmd(E, -1);
  const patch = (d: Draft, day: string, slot: number, over: Partial<SlotDay>): void => {
    const ud = d.days.get(day) as UcDay;
    const m = new Map(ud.slots);
    m.set(slot, { ...(m.get(slot) as SlotDay), ...over });
    d.days.set(day, { ...ud, slots: m });
  };
  const gates: Array<[string, (d: Draft) => void]> = [
    ['no-membership-record', (d) => { d.mapAsOf = () => null; }],
    ['no-capacity', (d) => { d.capacityKnown = (s) => s !== 2; }],
    ['no-constants', (d) => { d.constantsOf = (s) => (s === 3 ? { constants: null, days: 3, chargeHours: 1, dayList: [] } : FIT); }],
    ['overlap-hold', (d) => patch(d, addDaysYmd(E, -20), 1, { overlap: { hours: 10, fieldWh: 12_000, coreWh: 11_000 } })],
    ['night-reading', (d) => patch(d, addDaysYmd(E, -9), 2, { nightMax: { w: 45, startMs: 0, acInWh: 0 } })],
    ['vendor-mismatch', (d) => { const ud = d.days.get(addDaysYmd(E, -5)) as UcDay; d.days.set(ud.day, { ...ud, vendorWh: 1_000, vendorDiffWh: (ud.fieldAllWh as number) - 1_000, vendorOk: false }); }],
    ['too-few-field-days', (d) => { for (let k = 7; k <= 20; k++) d.days.delete(addDaysYmd(E, -k)); }],
    ['stale', (d) => { for (const k of [1, 2]) patch(d, addDaysYmd(E, -k), 1, { complete: false, incomplete: { startMs: 0, cause: 'no-hours' as never } }); d.days.set(y, { ...(d.days.get(y) as UcDay) }); }],
    ['restart', (d) => { for (let k = 4; k <= 20; k++) { const ud = d.days.get(addDaysYmd(E, -k)) as UcDay; d.days.set(ud.day, { ...ud, map: { 1: 'C1', 2: 'C2', 3: 'C9' } }); } }],
  ];
  for (const [code, spoil] of gates) {
    const v = upperCheck(mk(spec, UNSET, spoil), E);
    assert.deepEqual([v.state, v.reason?.code], ['refused', code]);
    for (const seam of [0, 300, 1e9, NaN]) assert.deepEqual(upperCheck(mk(spec, seam, spoil), E), v, `${code}: seam ${String(seam)}`);
    const c = v.checks;
    assert.deepEqual([c.ratio, c.max7, c.line, c.lowSolar, c.excessKwh, c.allowedKwh, c.estimateKwh, c.max7OverLine, c.blindBandPct], [null, null, null, null, null, null, null, null, null], code);
    assert.equal(c.threshold, 1.05);
  }
  // Every slot on its Core: the check is not needed, whatever the seam.
  const cores = (d: Draft): void => { for (const s of slots) patch(d, y, s, { coreDaylightHours: 10, fieldDaylightHours: 0 }); };
  for (const seam of [UNSET, 0]) assert.deepEqual([upperCheck(mk(spec, seam, cores), E).state, upperCheck(mk(spec, seam, cores), E).reason], ['not-needed', null]);
});

test('R5 — the windows judged and the hold: an over-read day refuses the 13 evenings after it (7 with the newest week holding it, 6 more while an older judged week does) and no other, at the default and at 0 alike; a day 14 back is in the lookback and in no judged week', () => {
  const D = '2026-03-10';
  const days = run(addDaysYmd(D, 20), 45);
  const slots = [1, 2, 3];
  // High-solar days (15 kWh a slot-day, so both rules read the 1.05 line); day D alone reads ×1.5: +22.5 kWh on a 315 kWh week.
  const spec: Spec = { days, slots, cell: (_s, d) => ({ est: 15_000, truth: d === D ? 22_500 : 15_000 }) };
  for (const seam of [UNSET, 0]) {
    const refusedOn: string[] = [];
    for (let j = -5; j <= 20; j++) {
      const V = addDaysYmd(D, j);
      const v = upperCheck(mk(spec, seam), V);
      if (v.state === 'refused') { refusedOn.push(V); assert.equal(v.reason?.code, 'balance'); } else assert.equal(v.state, 'pass');
    }
    assert.deepEqual(refusedOn, Array.from({ length: 13 }, (_, i) => addDaysYmd(D, i + 1)), `seam ${String(seam)}`);
    // On the 13th evening the week named is the oldest judged one (it ends on D+6); the newest reads 1.
    const last = upperCheck(mk(spec, seam), addDaysYmd(D, 13));
    if (last.reason?.code === 'balance') assert.deepEqual([last.reason.windowEnd, last.checks.ratio], [addDaysYmd(D, 6), 1]);
    // The admission as of D+14 (the verdict passes again): the days of every week that held D stay out.
    assert.deepEqual(admittedOf(mk(spec, seam), addDaysYmd(D, 14)).get(1), myEvening(spec, addDaysYmd(D, 14), seam).admitted.get(1));
  }
  // The same shape at low solar (6 kWh a slot-day, day D +9 kWh on a 126 kWh week): refused on the same 13 evenings at 0, on none
  // at the default (9 kWh is under the 13.23 kWh allowance): the allowance moves the line, not the weeks judged.
  const low: Spec = { days, slots, cell: (_s, d) => ({ est: 6_000, truth: d === D ? 9_000 : 6_000 }) };
  const on = (seam: Seam): string[] => Array.from({ length: 26 }, (_, i) => addDaysYmd(D, i - 5)).filter((V) => upperCheck(mk(low, seam), V).state === 'refused');
  assert.deepEqual(on(0), Array.from({ length: 13 }, (_, i) => addDaysYmd(D, i + 1)));
  assert.deepEqual(on(UNSET), []);
  // +13.5 kWh on the day (over the allowance by 270 Wh): the same 13 evenings at the default.
  const low2: Spec = { ...low, cell: (_s, d) => ({ est: 6_000, truth: d === D ? 10_500 : 6_000 }) };
  assert.deepEqual(Array.from({ length: 26 }, (_, i) => addDaysYmd(D, i - 5)).filter((V) => upperCheck(mk(low2), V).state === 'refused'),
    Array.from({ length: 13 }, (_, i) => addDaysYmd(D, i + 1)));
});

/* ─── R6 ────────────────────────────────────────────────────────────────────────────────────── */

test('R6 — the %-scale guard under the allowance: over 4 000 made-up windows the guarded estimate is never above the plain one, the ratio never below, and no window refused without the guard passes with it; the guard alone refuses some, low-solar ones among them', () => {
  const r = rng(31337);
  const tally = { guardAlone: 0, guardAloneLow: 0, both: 0, neither: 0, estToZero: 0 };
  for (let n = 0; n < 4000; n++) {
    const slots = [1, 2, 3].slice(0, int(r, 1, 3));
    const days = run(addDaysYmd(E, -1), int(r, 2, 7));
    const level = [1_500, 5_000, 9_000, 12_600, 16_000][int(r, 0, 4)];
    const factor = 0.98 + r() * 0.12;
    const kap = slots.map(() => (r() < 0.25 ? 0 : r() * 0.12));
    const cells = new Map<string, Cell>();
    for (const s of slots) for (const d of days) {
      const est = int(r, Math.round(level * 0.6), Math.round(level * 1.4));
      cells.set(`${s}|${d}`, { est, truth: Math.round(est * factor), night: int(r, -1_200, 800), dE: int(r, -6_000, n % 40 === 0 ? 400_000 : 20_000) });
    }
    const spec: Spec = { days, slots, cell: (s, d) => cells.get(`${s}|${d}`) as Cell, kappa: (s) => kap[s - 1] };
    const plainSpec: Spec = { ...spec, kappa: undefined };
    const g = windowBalance(mk(spec), days, slots);
    const p = windowBalance(mk(plainSpec), days, slots);
    assert.equal(g.estWh, mySums(spec, slots, days).est);
    assert.equal(p.estWh, mySums(spec, slots, days, false).est);
    assert.ok(g.estWh <= p.estWh, 'the guard never raises the estimate');
    assert.ok(g.ratio >= p.ratio, `the guard never lowers the ratio (${g.ratio} against ${p.ratio})`);
    assert.equal(g.ratioUnguarded, p.ratio);
    assert.equal(g.lineUnguarded, p.line, 'the unguarded line is the line of the same window without the guard');
    if (p.estWh > 0 && Math.abs(marginWh(p.truthWh, p.estWh, 1.05, p.floorWh)) < 1e-6) continue;
    if (p.refused) { assert.equal(g.refused, true, `window ${n}: refused without the guard, passed with it`); tally.both++; }
    else if (g.refused) { tally.guardAlone++; if (g.line > 1.05) tally.guardAloneLow++; if (!(g.estWh > 0)) tally.estToZero++; }
    else tally.neither++;
  }
  for (const [k, v] of Object.entries(tally)) assert.ok(v >= (k === 'estToZero' ? 3 : 40), `${k}: ${v}`);
});

test('R6 — one low-solar week in figures: 126 kWh of estimate and 138 kWh of solar passes (12 kWh over, 13.23 allowed); a guard that takes 2 kWh off the estimate refuses it (14 kWh over) although the line rose from 1.105 to 1.1067', () => {
  const days = run(addDaysYmd(E, -1), 7);
  const slots = [1, 2, 3];
  const cell = (s: number, d: string): Cell => ({ est: 6_000, truth: 6_000 + (s === 1 && d === days[0] ? 12_000 : 0), dE: s === 3 ? 10_000 : -4_000 });
  const plain = windowBalance(mk({ days, slots, cell }), days, slots);
  // κ = 1/35 on slot 3 only: 7 days × 10 000 Wh × 1/35 = 2 000 Wh off its estimate; slots 1 and 2 fell in daylight (no correction).
  const guarded = windowBalance(mk({ days, slots, cell, kappa: (s) => (s === 3 ? 1 / 35 : 0.5) }), days, slots);
  assert.deepEqual([plain.estWh, plain.truthWh, plain.line, plain.refused], [126_000, 138_000, 1.105, false]);
  assert.equal(Math.round(guarded.estWh), 124_000);
  assert.ok(guarded.line > plain.line && Math.abs(guarded.line - (1 + 13_230 / 124_000)) < 1e-12);
  assert.equal(guarded.refused, true);
  assert.deepEqual([guarded.ratioUnguarded, guarded.lineUnguarded], [plain.ratio, plain.line]);
  const v: UcVerdict = upperCheck(mk({ days, slots, cell, kappa: (s) => (s === 3 ? 1 / 35 : 0.5) }), E);
  assert.equal(v.state, 'refused');
  if (v.reason?.code === 'balance') {
    assert.deepEqual([v.reason.excessKwh, v.reason.allowedKwh, v.reason.estimateKwh, v.reason.lowSolar, v.reason.lineUnguarded], [14, 13.23, 124, true, 1.105]);
    assert.ok((v.reason.ratioUnguarded as number) <= (v.reason.lineUnguarded as number), 'without the guard the week is under its own line');
  } else assert.fail('a balance refusal');
});
