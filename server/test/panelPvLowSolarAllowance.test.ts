/**
 * v1.212.0 — THE LOW-SOLAR ALLOWANCE OF THE 7-DAY ENERGY BALANCE.
 *
 * A judged week is refused when its solar runs above its estimate by more than
 *   max(5 % of the estimate, UC_FLOOR_WH_PER_SLOT_DAY × field slots × field days)
 * so its line is max(1.05, 1 + allowance ÷ estimate): 1.05 exactly at or above 12.6 kWh of estimate a field slot-day (264.6 kWh
 * over 3 slots × 7 days), and above 1.05 under it (a LOW-SOLAR week). An estimate at or below 0 is refused whatever the allowance,
 * and so is a week whose ratio is not a number.
 *
 * What is tested here:
 *   1. windowBalance: the line, the allowance in Wh and the refusal, on made-up weeks of whole Wh;
 *   2. the test seam (floorWhPerSlotDay) can only NARROW the allowance;
 *   3. upperCheck and admittedSlotDays judge by the same rule, and the verdict is refused exactly when a judged week is;
 *      the DECISIVE week (the one a refusal names) is the one furthest over its own line;
 *   4. the recorded plant to 2026-11-07 with the allowance at 0 reads the figures pinned for v1.211.0;
 *   5–11. the December evenings (fixtures/decemberBalanceTables.ts: the reference plant's balance tables as of 2026-12-03 and
 *      2026-12-04, and of 2026-12-05, the evening v1.211.0 refused; at day level, Cores as aliases): the pins, the honest weeks that must pass, and — named LIMIT in their
 *      titles — what the allowance lets through: tests 7, 8 and 9 pin what the balance does NOT see, so that a change to it is seen;
 *   12. the words (the refusal, the plan's sentence, the push, the card's label), English and Spanish, and that each reads exactly
 *      as before while the week is not a low-solar one;
 *   13. what the independent checks found: a week on an estimate so close above 0 that its line reads ∞ (the rule read in energy),
 *      the clauses only a test threshold reaches, the words of a refusal whose ratio is not finite, and the log line (index.ts's
 *      own code, run) where the largest ratio of the 7 weeks is not the newest week's;
 *   the ledger's two columns are in panelPvLowSolarLedger.test.ts.
 *
 * Faults are planted as the design planted them: a slot-day's solar (and its daylight part) moves by ΔWh; the estimate, the
 * field-day tests and the vendor's check stand (a fault of the panel's own solar reading moves the vendor's daily figure with it).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import {
  UC_FLOOR_WH_PER_SLOT_DAY, UC_HYSTERESIS_WINDOWS, UC_LOOKBACK_DAYS, UC_THRESHOLD, UC_WINDOW_DAYS, UC_WINDOW_SPAN_DAYS,
  admittedSlotDays, assembleUcTable, fieldSlotsAsOf, isFieldDay, upperCheck, windowBalance,
  type SlotDay, type UcDay, type UcReason, type UcTable, type UcVerdict,
} from '../src/panelPvBasis.js';
import {
  nightTermsLogKey, nightTermsLogText, panelPvBasisText, pvBasisPushText, pvBasisReasonCode, pvBasisReasonText, pvNightLedgerColumns,
  type PvBasisReason,
} from '../src/panelPvSelection.js';
import { addDaysYmd } from '../src/siteTime.js';
import * as web from '../../web/src/cards/nightChargeText.js';
import { DECEMBER_EVENINGS, DECEMBER_REFUSED_EVENING, DECEMBER_TEXT, decemberTable } from './fixtures/decemberBalanceTables.js';
import { EVENINGS, recordSources, type RecordOptions } from './fixtures/panelPvRecordFixtures.js';

const D = (md: string): string => `2026-${md}`;
const E3 = '2026-12-03';
const E4 = '2026-12-04';
type Balance = ReturnType<typeof windowBalance>;
type BalanceReason = Extract<UcReason, { code: 'balance' }>;

/** The table with the allowance at 0: the percent line alone (the rule of v1.211.0). */
const off = (t: UcTable): UcTable => ({ ...t, floorWhPerSlotDay: 0 });
/** A copy of the table with every slot-day passed through fn. */
function mapSlotDays(table: UcTable, fn: (x: SlotDay, day: string, slot: number) => SlotDay): UcTable {
  const days = new Map<string, UcDay>();
  for (const [day, d] of table.days) {
    const slots = new Map<number, SlotDay>();
    for (const [s, x] of d.slots) slots.set(s, fn(x, day, s));
    days.set(day, { ...d, slots });
  }
  return { ...table, days };
}
/** ΔWh of one slot-day (an over-read). */
type Fault = (day: string, slot: number, x: SlotDay) => number;
const inScope = (day: string, s: number, from: string, slots?: readonly number[], to?: string): boolean =>
  day >= from && (to == null || day <= to) && (slots == null || slots.includes(s));
/** A factor on the daylight solar from a day on (to a day; on some slots). */
const mult = (f: number, from: string, slots?: readonly number[], to?: string): Fault =>
  (day, s, x) => (inScope(day, s, from, slots, to) ? (f - 1) * x.truthDaylightWh : 0);
/** A constant offset in W over the slot-day's daylight hours. */
const addW = (w: number, from: string): Fault => (day, s, x) => (inScope(day, s, from) ? w * x.daylightHours : 0);
/** A factor growing by r a day from a day on (r on the first day). */
const ramp = (r: number, from: string): Fault => (day, _s, x) =>
  (day < from ? 0 : r * (Math.round((Date.parse(`${day}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1) * x.truthDaylightWh);
function plant(table: UcTable, fault: Fault): { table: UcTable; delta: Map<string, number> } {
  const delta = new Map<string, number>();
  const out = mapSlotDays(table, (x, day, s) => {
    const dw = fault(day, s, x);
    if (!dw) return x;
    delta.set(`${s}|${day}`, dw);
    return { ...x, truthWh: x.truthWh + dw, truthDaylightWh: x.truthDaylightWh + dw };
  });
  return { table: out, delta };
}
/** The table with some days replaced by copies of other days of it (a week made of the record's own days). */
function relabel(table: UcTable, repl: ReadonlyArray<{ day: string; donor: string }>): UcTable {
  const days = new Map(table.days);
  for (const { day, donor } of repl) {
    const d = table.days.get(donor) as UcDay;
    const slots = new Map<number, SlotDay>();
    for (const [s, x] of d.slots) slots.set(s, { ...x, day });
    days.set(day, { ...d, day, slots });
  }
  return { ...table, days };
}
/** The weeks the verdict judges as of E (those ending on the last 7 field days), each with its balance. */
function judged(table: UcTable, E: string): Array<{ end: string; days: string[]; b: Balance }> {
  const M = table.mapAsOf(E) as Readonly<Record<number, string>>;
  const F = fieldSlotsAsOf(table, E, M);
  const fieldDays: string[] = [];
  for (let d = addDaysYmd(E, -UC_LOOKBACK_DAYS); d < E; d = addDaysYmd(d, 1)) if (isFieldDay(table.days.get(d), F, M)) fieldDays.push(d);
  const out: Array<{ end: string; days: string[]; b: Balance }> = [];
  for (const end of fieldDays.slice(-UC_HYSTERESIS_WINDOWS)) {
    const w: string[] = [];
    for (let k = 0; k < UC_WINDOW_SPAN_DAYS && w.length < UC_WINDOW_DAYS; k++) {
      const d = addDaysYmd(end, -k);
      if (isFieldDay(table.days.get(d), F, M)) w.unshift(d);
    }
    if (w.length === UC_WINDOW_DAYS) out.push({ end, days: w, b: windowBalance(table, w, F) });
  }
  return out;
}
const k3 = (wh: number): number => Math.round(wh) / 1000;
const r2 = (n: number): number => Math.round(n * 100) / 100;
/** The least headroom over the judged weeks, kWh: what the line allows minus the week's excess (below 0: refused). */
const headroom = (table: UcTable, E: string): number =>
  r2(Math.min(...judged(table, E).map(({ b }) => k3((b.line - 1) * b.estWh) - k3(b.truthWh - b.estWh))));
const combos = <X,>(arr: readonly X[], k: number): X[][] => (k === 0 ? [[]] : arr.flatMap((v, i) => combos(arr.slice(i + 1), k - 1).map((c) => [v, ...c])));
/** P: accepted; R: refused by the balance; anything else is another gate's refusal. */
const st = (v: UcVerdict): string => (v.state === 'pass' ? 'P' : v.reason?.code === 'balance' ? 'R' : `G(${v.reason?.code})`);
const evenings = (first: string, last: string): string[] => {
  const out: string[] = [];
  for (let e = first; e <= last; e = addDaysYmd(e, 1)) out.push(e);
  return out;
};
const admCounts = (adm: Map<number, Set<string>>): number[] => [...adm.keys()].sort((a, b) => a - b).map((s) => (adm.get(s) as Set<string>).size);
const balanceReason = (v: UcVerdict): BalanceReason => {
  assert.equal(v.reason?.code, 'balance');
  return v.reason as BalanceReason;
};

// ---------------------------------------------------------------------------------------------------------------------------------
// 1. windowBalance on made-up weeks: 3 slots × 7 days, every slot-day's estimate `estPerSlotDay` Wh, the week's solar on one slot-day.
// ---------------------------------------------------------------------------------------------------------------------------------
const WEEK = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'];
/** A day record holding only what windowBalance reads: its slot-days. */
const bareDay = (day: string, slots: Map<number, SlotDay>): UcDay => ({ day, slots, map: null, vendorWh: null, fieldAllWh: null, vendorDiffWh: null, vendorOk: null });
function week(estPerSlotDay: number, solarWh: number, o: { threshold?: number; floorWhPerSlotDay?: number } = {}, slots: readonly number[] = [1, 2, 3]): Balance {
  const days = new Map<string, UcDay>();
  WEEK.forEach((day, i) => {
    const sl = new Map<number, SlotDay>();
    for (const s of slots) {
      const w = i === 0 && s === slots[0] ? solarWh : 0;
      sl.set(s, { truthWh: w, truthDaylightWh: w, estDayWh: estPerSlotDay, estNightWh: 0, dEDayWh: 0 } as SlotDay);
    }
    days.set(day, bareDay(day, sl));
  });
  return windowBalance({ days, ...o } as unknown as UcTable, WEEK, slots);
}

test('★★★ v1.212.0 windowBalance: the line is max(1.05, 1 + 630 Wh × slots × days ÷ estimate) — 1.05 at or above 12.6 kWh a slot-day, above it under; solar at the line passes, 1 Wh above refuses', () => {
  assert.equal(UC_FLOOR_WH_PER_SLOT_DAY, 630);
  assert.equal(UC_THRESHOLD, 1.05);
  // (i) 13 kWh a slot-day (273 kWh): 5 % is 13.65 kWh, above the 13.23 kWh allowance, so the line is the threshold and the refusal
  // is "ratio above 1.05", as before.
  const hi = week(13_000, 286_650);
  assert.deepEqual([hi.estWh, hi.truthWh, hi.floorWh, hi.line, hi.ratio, hi.refused], [273_000, 286_650, 13_230, 1.05, 1.05, false]);
  for (const solar of [273_000, 286_650, 286_651, 286_671, 300_000]) {
    const b = week(13_000, solar);
    assert.equal(b.line, UC_THRESHOLD);
    assert.equal(b.refused, b.ratio > UC_THRESHOLD, `${solar} Wh`);
  }
  assert.equal(week(13_000, 286_651).refused, true, '1 Wh above 5 %');
  // (ii) exactly 12.6 kWh a slot-day (264.6 kWh): the two terms are equal, the line is 1.05 itself.
  const eq = week(12_600, 277_830);
  assert.deepEqual([eq.estWh, eq.floorWh, eq.line, eq.ratio, eq.refused], [264_600, 13_230, 1.05, 1.05, false]);
  assert.equal(week(12_600, 277_831).refused, true);
  // (iii) under it the allowance sets the line: 1 + 13 230 ÷ estimate.
  const lo = week(10_000, 223_230);
  assert.deepEqual([lo.estWh, lo.floorWh, lo.line, lo.ratio, lo.refused], [210_000, 13_230, 1.063, 1.063, false], 'solar exactly at the line passes');
  assert.equal(week(10_000, 223_231).refused, true, '1 Wh above the line refuses');
  assert.equal(week(10_000, 223_229).refused, false);
  assert.equal(week(10_000, 220_501).refused, false, 'above 1.05, under the week\'s own line');
  const just = week(12_599, 264_579);
  assert.equal(just.line, 1 + 13_230 / 264_579);
  assert.ok(just.line > UC_THRESHOLD && just.line < 1.05001, '21 Wh of estimate under 264.6 kWh: the line is already above 1.05');
  // The allowance counts the week's field slot-days: 2 slots × 7 days carry 8.82 kWh.
  const two = week(5_000, 78_820, {}, [1, 2]);
  assert.deepEqual([two.estWh, two.floorWh, two.line, two.refused], [70_000, 8_820, 1.126, false]);
  assert.equal(week(5_000, 78_821, {}, [1, 2]).refused, true);
  // (vii) a small estimate passes on energy, whatever its ratio: 21 kWh of estimate against 34 kWh of solar reads 1.619 under a
  // line of 1.63 (the 1.05 line refused it); 34.5 kWh is refused.
  const small = week(1_000, 34_000);
  assert.deepEqual([small.estWh, small.line, small.refused], [21_000, 1.63, false]);
  assert.equal(Math.round(small.ratio * 1000) / 1000, 1.619);
  assert.equal(week(1_000, 34_000, { floorWhPerSlotDay: 0 }).refused, true, 'the percent line alone refuses it');
  assert.equal(week(1_000, 34_500).refused, true);
  assert.equal(week(1_000, 34_230).refused, false, 'at the line');
  assert.equal(week(1_000, 34_231).refused, true);
});

test('★★★ v1.212.0 windowBalance: an estimate at or below 0 is refused whatever the allowance (its line stays the threshold); solar that is not a number reads as ∞ and is refused', () => {
  // (iv) the estimate at 0 and below it, with and without the allowance, and whatever the solar.
  for (const o of [{}, { floorWhPerSlotDay: 0 }, { floorWhPerSlotDay: 300 }]) {
    for (const [est, solar] of [[0, 0], [0, 5], [-100, 5], [-100, -5_000], [-100, -100_000]]) {
      const b = week(est, solar, o);
      assert.equal(b.refused, true, `estimate ${est} Wh a slot-day, solar ${solar} Wh`);
      assert.equal(b.ratio, Infinity);
      assert.equal(b.line, UC_THRESHOLD, 'no allowance is read against an estimate that is not above 0');
      assert.equal(b.lineUnguarded, UC_THRESHOLD);
    }
  }
  assert.equal(week(-100, 5).estWh, -2_100);
  // (vi) solar that is not a number on one slot-day: the ratio reads ∞, never "not a number", and the week is refused.
  for (const o of [{}, { floorWhPerSlotDay: 0 }]) {
    const b = week(10_000, NaN, o);
    assert.ok(Number.isNaN(b.truthWh));
    assert.equal(b.ratio, Infinity);
    assert.equal(b.refused, true);
  }
  assert.equal(week(10_000, NaN).line, 1.063, 'the line is the estimate\'s own');
});

test('★★★ v1.212.0 the seam floorWhPerSlotDay can only NARROW the allowance: above 630 it reads as 630; 0, a negative or a value that is not finite reads as the percent line alone (for a threshold under 1 as well)', () => {
  // The allowance in Wh over 21 slot-days, and the line of a 210 kWh week, per seam value.
  const at = (v: number | undefined): [number, number] => {
    const b = week(10_000, 223_230, { floorWhPerSlotDay: v });
    return [b.floorWh, b.line];
  };
  assert.deepEqual(at(undefined), [13_230, 1.063], 'production: the constant');
  for (const v of [630, 700, 1e9]) assert.deepEqual(at(v), [13_230, 1.063], `${v}: the constant, never more`);
  assert.deepEqual(at(629), [13_209, 1.0629], 'a smaller allowance is taken');
  assert.deepEqual(at(300), [6_300, 1.05], '6.3 kWh is under 5 % of 210 kWh: the percent line');
  for (const v of [0, -5, -Infinity, Infinity, NaN]) assert.deepEqual(at(v), [0, 1.05], `${v}: the percent line alone`);
  // (v) with the allowance at 0 the line is the threshold itself, for a threshold under 1 as well (1 + 0 ÷ estimate is not read).
  const under = week(10_000, 205_800, { floorWhPerSlotDay: 0, threshold: 0.98 });
  assert.deepEqual([under.line, under.lineUnguarded, under.ratio, under.refused], [0.98, 0.98, 0.98, false]);
  assert.equal(week(10_000, 205_801, { floorWhPerSlotDay: 0, threshold: 0.98 }).refused, true);
  assert.equal(week(10_000, 220_500, { floorWhPerSlotDay: 0 }).refused, false, 'exactly 1.05 passes');
  assert.equal(week(10_000, 220_501, { floorWhPerSlotDay: 0 }).refused, true);
  // A threshold under the allowance's line does not lower it: the larger of the two is the line.
  assert.equal(week(10_000, 205_801, { threshold: 0.98 }).line, 1.063);
  assert.equal(week(13_000, 273_000, { threshold: 0.98 }).line, 1 + 13_230 / 273_000);
  // On the December table (12-03): the constant's line from 700 and 1e9; the percent line from 0, 300, ∞, a value that is not a
  // number and a negative. A fault of ×1.02 passes only under the allowance, ×1.035 under neither.
  const T = decemberTable(E3);
  const x = (f: number, v: number | undefined): UcVerdict => upperCheck({ ...plant(T, mult(f, D('10-01'))).table, floorWhPerSlotDay: v }, E3);
  for (const v of [undefined, 630, 700, 1e9]) {
    assert.deepEqual([x(1, v).checks.line, x(1, v).checks.lowSolar, x(1.02, v).state, x(1.02, v).checks.ratio, x(1.035, v).state], [1.0736, true, 'pass', 1.0621, 'refused'], String(v));
  }
  for (const v of [0, 300, Infinity, NaN, -5]) {
    assert.deepEqual([x(1, v).checks.line, x(1, v).checks.lowSolar, x(1.02, v).state, x(1.02, v).checks.ratio, x(1.035, v).state], [1.05, false, 'refused', 1.0621, 'refused'], String(v));
  }
});

test('★★ v1.212.0 LIMIT of "solar exactly at the line passes": the line and the ratio are two divisions, so a week whose solar is its estimate plus the allowance to the Wh reads refused on 147 of 6584 whole-Wh estimates under 264.6 kWh (never 1 Wh under it; always 1 Wh over); on the percent line exactly 1.05 always passes', () => {
  let n = 0;
  let atLine = 0;
  for (let est = 21_000; est <= 264_600; est += 37) {
    n++;
    // The whole estimate on one slot-day, so the sums are exact.
    const mk = (solar: number): Balance => {
      const days = new Map<string, UcDay>();
      WEEK.forEach((day, i) => {
        const sl = new Map<number, SlotDay>();
        for (const s of [1, 2, 3]) sl.set(s, { truthWh: i === 0 && s === 1 ? solar : 0, truthDaylightWh: 0, estDayWh: i === 0 && s === 1 ? est : 0, estNightWh: 0, dEDayWh: 0 } as SlotDay);
        days.set(day, bareDay(day, sl));
      });
      return windowBalance({ days } as unknown as UcTable, WEEK, [1, 2, 3]);
    };
    if (mk(est + 13_230).refused) atLine++;
    assert.equal(mk(est + 13_229).refused, false, `${est}: 1 Wh under the allowance`);
    assert.equal(mk(est + 13_231).refused, true, `${est}: 1 Wh over the allowance`);
  }
  assert.deepEqual([n, atLine], [6584, 147]);
  let pct = 0;
  for (let est = 13_000; est <= 28_000; est += 20) if (week(est, est * 21 * 1.05).refused) pct++;
  assert.equal(pct, 0, 'a week at exactly 1.05 on the percent line');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// 3. The verdict and the admission judge by one rule.
// ---------------------------------------------------------------------------------------------------------------------------------
test('★★★ v1.212.0 upperCheck and admittedSlotDays agree under the allowance: a week between 1.05 and its own line passes and its days are admitted; above its line it is refused and they are not', () => {
  const T = decemberTable(E3);
  const newest = judged(T, E3).at(-1) as { end: string; days: string[]; b: Balance };
  assert.deepEqual([newest.end, newest.days[0]], [D('12-02'), D('11-26')]);
  assert.deepEqual(admCounts(admittedSlotDays(T, E3)), [29, 29, 29]);
  // ×1.02 on every day: the newest week reads 1.0621 against 1.0736.
  const a = plant(T, mult(1.02, D('10-01'))).table;
  const va = upperCheck(a, E3);
  assert.deepEqual([va.state, va.checks.ratio, va.checks.line, va.checks.max7, va.checks.max7OverLine], ['pass', 1.0621, 1.0736, 1.0621, 0.9893]);
  const adA = admittedSlotDays(a, E3);
  assert.deepEqual(admCounts(adA), [29, 29, 29], 'every day the honest table admits');
  for (const days of adA.values()) for (const d of newest.days) assert.ok(days.has(d), d);
  // …and with the allowance at 0 (the rule of v1.211.0) the same table is refused and the days of its refused weeks are out.
  assert.equal(upperCheck(off(a), E3).state, 'refused');
  const adA0 = admittedSlotDays(off(a), E3);
  assert.deepEqual(admCounts(adA0), [22, 22, 22]);
  for (const days of adA0.values()) for (const d of newest.days) assert.ok(!days.has(d), d);
  // ×1.035: 1.0777 against 1.0736 — refused, and no day of the week is admitted.
  const b = plant(T, mult(1.035, D('10-01'))).table;
  const vb = upperCheck(b, E3);
  assert.deepEqual([vb.state, vb.reason?.code, vb.checks.ratio, vb.checks.max7OverLine], ['refused', 'balance', 1.0777, 1.0038]);
  const adB = admittedSlotDays(b, E3);
  assert.deepEqual(admCounts(adB), [9, 9, 9]);
  for (const days of adB.values()) for (const d of newest.days) assert.ok(!days.has(d), d);
  // A week at 12.6 kWh a slot-day exactly (every day of the table): 1.05 is the line, the week is not a low-solar one, solar at 1.05
  // passes with every day admitted and 1 Wh a slot-day more is refused with none.
  const flat = (est: number, solar: number): UcTable => mapSlotDays(T, (s) => ({ ...s, truthWh: solar, truthDaylightWh: solar, estDayWh: est, estNightWh: 0, dEDayWh: 0, estNightCoreWh: 0 }));
  const c = upperCheck(flat(12_600, 13_230), E3).checks;
  assert.deepEqual([c.ratio, c.line, c.lowSolar, c.excessKwh, c.allowedKwh, c.estimateKwh, c.max7OverLine, c.blindBandPct], [1.05, 1.05, false, 13.23, 13.23, 264.6, 1, 0]);
  assert.deepEqual(admCounts(admittedSlotDays(flat(12_600, 13_230), E3)), [29, 29, 29]);
  const over = upperCheck(flat(12_600, 13_231), E3);
  assert.equal(over.state, 'refused');
  assert.deepEqual([balanceReason(over).line, balanceReason(over).lowSolar, balanceReason(over).allowedKwh, balanceReason(over).estimateKwh], [1.05, false, 13.23, 264.6]);
  assert.deepEqual(admCounts(admittedSlotDays(flat(12_600, 13_231), E3)), [0, 0, 0]);
  // Above 12.6 kWh a slot-day what the line allows is 5 % of the estimate, not the allowance: 13.65 kWh on 273 kWh (the allowance
  // is 13.23), on a week that passes and on one that is refused.
  const hi = upperCheck(flat(13_000, 13_500), E3);
  assert.deepEqual([hi.state, hi.checks.ratio, hi.checks.line, hi.checks.lowSolar, hi.checks.excessKwh, hi.checks.allowedKwh, hi.checks.estimateKwh, hi.checks.blindBandPct],
    ['pass', 1.0385, 1.05, false, 10.5, 13.65, 273, 1.1]);
  const hiOver = balanceReason(upperCheck(flat(13_000, 13_700), E3));
  assert.deepEqual([hiOver.ratio, hiOver.line, hiOver.lowSolar, hiOver.excessKwh, hiOver.allowedKwh, hiOver.estimateKwh], [1.0538, 1.05, false, 14.7, 13.65, 273]);
  // 1 Wh of estimate a slot-day under it the week IS a low-solar one (the line prints as 1.05 to 4 decimals).
  assert.deepEqual([upperCheck(flat(12_599, 12_599), E3).checks.lowSolar, upperCheck(flat(12_599, 12_599), E3).checks.line], [true, 1.05]);
  // At 10 kWh a slot-day the line is 1.063: at it the week passes, 1 Wh a slot-day above it is refused.
  const d = upperCheck(flat(10_000, 10_630), E3);
  assert.deepEqual([d.state, d.checks.ratio, d.checks.line, d.checks.lowSolar, d.checks.max7OverLine], ['pass', 1.063, 1.063, true, 1]);
  assert.deepEqual(admCounts(admittedSlotDays(flat(10_000, 10_630), E3)), [29, 29, 29]);
  assert.equal(upperCheck(flat(10_000, 10_631), E3).state, 'refused');
  assert.deepEqual(admCounts(admittedSlotDays(flat(10_000, 10_631), E3)), [0, 0, 0]);
  // An estimate below 0 on every day: refused with nothing allowed and nothing admitted, with the allowance and without.
  for (const t of [flat(-100, 50), off(flat(-100, 50))]) {
    const v = upperCheck(t, E3);
    const r = balanceReason(v);
    assert.deepEqual([v.state, r.ratio, r.line, r.lowSolar, r.allowedKwh, r.estimateKwh, v.checks.allowedKwh, v.checks.estimateKwh, v.checks.max7, v.checks.max7OverLine],
      ['refused', Infinity, 1.05, false, 0, -2.1, 0, -2.1, Infinity, Infinity]);
    assert.deepEqual(admCounts(admittedSlotDays(t, E3)), [0, 0, 0]);
  }
});

test('★★★ v1.212.0 the verdict is refused exactly when a judged week is — a first week whose solar is not a number included, alone or followed by weeks at ×1.5 (v1.211.0 passed both)', () => {
  const T = decemberTable(E3);
  // Solar that is not a number on one slot-day of 11-20: only the first judged week (11-20..11-26) holds that day.
  const nan = mapSlotDays(T, (x, day, s) => (day === D('11-20') && s === 1 ? { ...x, truthWh: NaN } : x));
  const nanThenFault = plant(nan, mult(1.5, D('11-27'))).table;
  for (const [t, admitted, newestRatio] of [[nan, [16, 16, 16], 1.0413], [nanThenFault, [10, 10, 10], 1.4749]] as Array<[UcTable, number[], number]>) {
    const v = upperCheck(t, E3);
    const r = balanceReason(v);
    assert.deepEqual([v.state, r.windowEnd, r.ratio, v.checks.ratio, v.checks.max7, v.checks.max7OverLine], ['refused', D('11-26'), Infinity, newestRatio, Infinity, Infinity]);
    assert.deepEqual(admCounts(admittedSlotDays(t, E3)), admitted, 'no day of a week that is not a number is admitted');
    for (const days of admittedSlotDays(t, E3).values()) assert.ok(!days.has(D('11-20')));
  }
  // Over honest, planted and re-made tables, on both evenings: refused by the balance ⇔ some judged week is refused; a pass ⇔ none.
  let n = 0;
  let refused = 0;
  for (const E of DECEMBER_EVENINGS) {
    const base = decemberTable(E);
    const nanE = mapSlotDays(base, (x, day, s) => (day === D('11-20') && s === 1 ? { ...x, truthWh: NaN } : x));
    const tables: UcTable[] = [base, nanE, plant(nanE, mult(1.5, D('11-27'))).table];
    for (const f of [1.02, 1.03, 1.035, 1.05, 1.08, 1.1]) for (const from of ['10-01', '11-10', '11-24', '11-28', '12-01']) tables.push(plant(base, mult(f, D(from))).table);
    for (const f of [1.1, 1.25]) for (const from of ['11-17', '11-20', '11-24']) for (const len of [1, 3, 5]) tables.push(plant(base, mult(f, D(from), undefined, addDaysYmd(D(from), len - 1))).table);
    for (const s of [1, 2, 3]) tables.push(plant(base, mult(1.15, D('11-10'), [s])).table);
    for (const t0 of tables) for (const t of [t0, off(t0)]) {
      const v = upperCheck(t, E);
      const any = judged(t, E).some((j) => j.b.refused);
      assert.equal(v.state === 'refused', any, `${E}: ${st(v)}`);
      if (any) assert.equal(v.reason?.code, 'balance');
      n++;
      if (any) refused++;
    }
  }
  assert.deepEqual([n, refused], [216, 140]);
});

test('★★★ v1.212.0 the decisive week is the one furthest over its OWN line, not the largest ratio; two weeks on one line compare by their ratios alone (the first judged stays on a tie); an estimate at or below 0 is over any line', () => {
  const T = decemberTable(E3);
  // ×1.10 on the 5 days 11-20..11-24: the weeks ending 11-26 and 11-27 are both refused. The larger ratio is 11-26's (1.0706 on a
  // line of 1.0601); the week further over its own line is 11-27's (1.0704 on 1.0595), and the refusal names that one.
  const t = plant(T, mult(1.1, D('11-20'), undefined, D('11-24'))).table;
  const js = judged(t, E3);
  assert.deepEqual(js.filter((j) => j.b.refused).map((j) => j.end), [D('11-26'), D('11-27')]);
  assert.equal(js.reduce((m, j) => (j.b.ratio > m.b.ratio ? j : m)).end, D('11-26'), 'the largest ratio');
  const v = upperCheck(t, E3);
  const r = balanceReason(v);
  assert.deepEqual([r.windowEnd, r.ratio, r.line, r.lowSolar], [D('11-27'), 1.0704, 1.0595, true]);
  assert.deepEqual([v.checks.max7, v.checks.max7OverLine], [1.0706, 1.0103], 'max7 stays the largest ratio of the 7 weeks; max7OverLine is the decisive week\'s ratio ÷ line');
  // Every judged week alike (each day the same): the first judged week is the decisive one, on the percent line and on a low-solar line.
  const flat = (est: number, solar: (day: string, slot: number) => number): UcTable =>
    mapSlotDays(T, (x, day, s) => ({ ...x, truthWh: solar(day, s), truthDaylightWh: solar(day, s), estDayWh: est, estNightWh: 0, dEDayWh: 0, estNightCoreWh: 0 }));
  for (const [est, solar, line, low] of [[13_000, 15_600, 1.05, false], [1_000, 2_000, 1.63, true]] as Array<[number, number, number, boolean]>) {
    const rr = balanceReason(upperCheck(flat(est, () => solar), E3));
    assert.deepEqual([rr.windowEnd, rr.line, rr.lowSolar], [D('11-26'), line, low]);
  }
  // Two weeks on one line whose ratios are one step apart and whose ratio ÷ line is the SAME number: the larger ratio decides, as it
  // did before the line could differ. All the solar sits on slot 1 of 11-20 (in the first judged week only) and of 11-27 (in the
  // other six); 13 kWh of estimate a slot-day puts every week on the 1.05 line.
  const EST = 13_000 * 21;
  const nextUp = (n: number): number => {
    const f = new Float64Array([n]);
    new BigUint64Array(f.buffer)[0] += 1n;
    return f[0];
  };
  const [lo, hi] = [300_012, nextUp(300_012)];
  assert.ok(hi / EST > lo / EST && hi / EST / 1.05 === lo / EST / 1.05, 'the pair: one step apart as ratios, equal as ratio ÷ line');
  const tie = (first: number, later: number): string =>
    balanceReason(upperCheck(flat(13_000, (day, s) => (s !== 1 ? 0 : day === D('11-20') ? first : day === D('11-27') ? later : 0)), E3)).windowEnd;
  assert.equal(tie(lo, hi), D('11-27'), 'the later weeks read one step higher: the first of them is decisive');
  assert.equal(tie(hi, lo), D('11-26'), 'the first week reads one step higher: it stays');
  // An estimate below 0 in the FIRST judged week (11-20), every later week refused at ×1.5 on its own low-solar line: the first stays.
  const neg = (day: string): UcTable => mapSlotDays(T, (x, d) => (d === day ? { ...x, estDayWh: -400_000, estNightWh: 0, dEDayWh: 0 } : x));
  const first = upperCheck(plant(neg(D('11-20')), mult(1.5, D('11-27'))).table, E3);
  assert.deepEqual([balanceReason(first).windowEnd, balanceReason(first).ratio, balanceReason(first).line, balanceReason(first).allowedKwh, first.checks.max7OverLine, first.checks.ratio, first.checks.line],
    [D('11-26'), Infinity, 1.05, 0, Infinity, 1.4749, 1.0736]);
  // …and in the NEWEST week (12-02), after a first week refused on its low-solar line: the newest takes over.
  const last = upperCheck(plant(neg(D('12-02')), mult(1.5, D('11-20'), undefined, D('11-22'))).table, E3);
  assert.deepEqual([balanceReason(last).windowEnd, balanceReason(last).ratio, last.checks.max7OverLine, last.checks.allowedKwh], [D('12-02'), Infinity, Infinity, 0]);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// 4. The recorded plant to 2026-11-07 (the hourly fixture) with the allowance at 0: the figures pinned for v1.211.0.
// ---------------------------------------------------------------------------------------------------------------------------------
test('★★★ v1.212.0 the record with the allowance at 0 reads the figures of v1.211.0: every honest evening\'s verdict and admission, the first refusing evening of each planted step that moved, the admission after a ×1.10 week', () => {
  const run = (E: string, o: RecordOptions = {}): { v: UcVerdict; adm: Map<number, Set<string>> } => {
    const { table } = assembleUcTable(recordSources(E, o), E);
    return { v: upperCheck(table, E), adm: admittedSlotDays(table, E) };
  };
  // The honest evenings: [state, ratio, max7, admitted a slot] as pinned for v1.211.0 (panelPvBasisRecord.test.ts), under the
  // allowance and with it at 0 — on the honest record no verdict and no admission moves; the six new figures do.
  const want: Array<[string, number, number, number]> = [
    ['10-28', 0.9789, 0.9789, 7], ['10-29', 0.9893, 0.9893, 8], ['10-30', 0.9942, 0.9942, 9], ['10-31', 0.9951, 0.9951, 9], ['11-01', 1.0141, 1.0141, 10],
    ['11-02', 1.0205, 1.0205, 11], ['11-03', 0.9909, 1.022, 12], ['11-04', 0.9995, 1.0223, 13], ['11-05', 1.0015, 1.0236, 14], ['11-06', 1.0073, 1.0245, 15], ['11-07', 1.0089, 1.026, 15],
  ];
  assert.deepEqual(EVENINGS.filter((e) => e >= '2026-10-28').map((e) => e.slice(5)), want.map((w) => w[0]));
  const lines: number[] = [];
  for (const [md, ratio, max7, a] of want) {
    for (const o of [{}, { floorWhPerSlotDay: 0 }]) {
      const { v, adm } = run(D(md), o);
      assert.deepEqual([v.state, v.checks.ratio, v.checks.max7, admCounts(adm)], ['pass', ratio, max7, [a, a, a]], `${md} ${JSON.stringify(o)}`);
      if ('floorWhPerSlotDay' in o) assert.deepEqual([v.checks.line, v.checks.lowSolar], [1.05, false], `${md}: the percent line alone`);
      else lines.push(v.checks.line as number);
    }
  }
  // Under the allowance the six evenings 11-02..11-07 are low-solar weeks (251.7 to 259.2 kWh of estimate).
  assert.deepEqual(lines, [1.05, 1.05, 1.05, 1.05, 1.05, 1.052, 1.051, 1.0518, 1.0524, 1.0525, 1.0526]);
  // The planted steps whose first refusing evening moved in v1.212.0, per start 10-27..11-03, at the allowance 0: v1.211.0's rows.
  const starts = ['10-27', '10-28', '10-29', '10-30', '10-31', '11-01', '11-02', '11-03'].map(D);
  const first = (scale: number, slots?: number[]): Array<string | null> => starts.map((s0) => {
    for (let E = addDaysYmd(s0, 1); E <= '2026-11-07'; E = addDaysYmd(E, 1)) if (!run(E, { fault: { scale, fromDay: s0, slots }, floorWhPerSlotDay: 0 }).v.ok) return E.slice(5);
    return null;
  });
  assert.deepEqual(first(1.05), ['11-02', '11-05', '11-06', '11-06', '11-06', null, null, null], '×1.05 on every slot');
  assert.deepEqual(first(1.10), ['11-01', '11-01', '11-03', '11-04', '11-04', '11-05', '11-05', '11-06'], '×1.10 on every slot');
  assert.deepEqual(first(1.25, [1]), ['11-01', '11-02', '11-04', '11-05', '11-05', '11-05', '11-06', '11-06'], '×1.25 on slot 1');
  assert.deepEqual(first(1.25, [2]), ['11-01', '11-02', '11-05', '11-05', '11-05', '11-06', '11-06', '11-07'], '×1.25 on slot 2');
  assert.deepEqual(first(1.25, [3]), ['11-01', '11-02', '11-04', '11-05', '11-05', '11-05', '11-06', '11-06'], '×1.25 on slot 3');
  // ×1.03 from the first field day: refused from 11-02 (1.0511), where the allowance's line (1.052) passes it one evening longer.
  const sustained = (o: RecordOptions): string[] => ['11-01', '11-02', '11-03'].map((md) => {
    const { v } = run(D(md), { fault: { scale: 1.03, fromDay: '2026-10-20' }, ...o });
    return `${md} ${v.ok ? 'P' : 'R'} ${v.checks.ratio}`;
  });
  assert.deepEqual(sustained({ floorWhPerSlotDay: 0 }), ['11-01 P 1.0445', '11-02 R 1.0511', '11-03 R 1.0206']);
  assert.deepEqual(sustained({}), ['11-01 P 1.0445', '11-02 P 1.0511', '11-03 R 1.0206']);
  // The admission after a ×1.10 week (10-27..10-29), as of 11-07: 5 days a slot, as v1.211.0 (7 under the allowance).
  const week = { fault: { scale: 1.10, fromDay: '2026-10-27', toDay: '2026-10-29' } };
  assert.deepEqual(admCounts(run('2026-11-07', { ...week, floorWhPerSlotDay: 0 }).adm), [5, 5, 5]);
  assert.deepEqual(admCounts(run('2026-11-07', week).adm), [7, 7, 7]);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// 5–11. The December evenings.
// ---------------------------------------------------------------------------------------------------------------------------------
test('the December fixture carries slot numbers and aliases only, and its loader hands out a fresh table on every call', () => {
  assert.ok(!/[A-Z0-9]{16}/.test(DECEMBER_TEXT), 'no serial-length token');
  const file = JSON.parse(DECEMBER_TEXT) as { _about: string; evenings: Record<string, { maps: Array<[string, string, Record<string, string>]>; constants: Record<string, { core: string }>; days: Array<[string, Record<string, string> | null, ...unknown[]]> }> };
  assert.deepEqual(Object.keys(file.evenings), [...DECEMBER_EVENINGS, DECEMBER_REFUSED_EVENING]);
  assert.match(file._about, /Cores are aliases \(C1\.\.C3\); the panel is not named\./);
  const cores = new Set<string>();
  for (const f of Object.values(file.evenings)) {
    for (const [, , m] of f.maps) for (const c of Object.values(m)) cores.add(c);
    for (const c of Object.values(f.constants)) cores.add(c.core);
    for (const d of f.days) {
      for (const c of Object.values(d[1] ?? {})) cores.add(c);
      for (const row of d[6] as Array<[number, string | null]>) if (row[1] != null) cores.add(row[1]);
    }
  }
  assert.deepEqual([...cores].sort(), ['C1', 'C2', 'C3']);
  // 44 site days an evening (E−44..E−1), every one with the three slots.
  for (const E of [...DECEMBER_EVENINGS, DECEMBER_REFUSED_EVENING]) {
    const t = decemberTable(E);
    assert.deepEqual([t.days.size, [...t.days.keys()].sort()[0], [...t.days.keys()].sort().at(-1)], [44, addDaysYmd(E, -44), addDaysYmd(E, -1)]);
    for (const d of t.days.values()) assert.deepEqual([...d.slots.keys()].sort(), [1, 2, 3]);
    assert.notEqual(decemberTable(E).days, t.days, 'a test may edit its copy');
    assert.equal(t.floorWhPerSlotDay, undefined, 'the tables carry no allowance of their own: the constant applies');
    assert.equal(t.threshold, undefined);
  }
});

test('★★★ v1.212.0 a low-solar pin: the evening 2026-12-03 reads R 1.0413 on a line of 1.0736 — 7.417 kWh over an estimate of 179.732 kWh, 13.23 allowed — and 12-04 1.0403 on 1.0735; with the allowance at 0 both pass with 1.6 and 1.7 kWh to spare', () => {
  const pin = (E: '2026-12-03' | '2026-12-04'): Array<string | number | boolean | null | undefined> => {
    const { state, checks: c } = upperCheck(decemberTable(E), E);
    return [state, c.ratio, c.line, c.lowSolar, c.allowedKwh, c.excessKwh, c.estimateKwh, c.max7, c.max7OverLine, c.blindBandPct, c.threshold, c.newestFieldDay];
  };
  assert.deepEqual(pin(E3), ['pass', 1.0413, 1.0736, true, 13.23, 7.417, 179.732, 1.0413, 0.9699, 3.1, 1.05, '2026-12-02']);
  // As of 12-04 the newest whole field day is still 12-02 (12-03 is not a whole day on the record): the same week, on the night terms
  // and the scale of the later evening.
  assert.deepEqual(pin(E4), ['pass', 1.0403, 1.0735, true, 13.23, 7.247, 179.902, 1.0403, 0.969, 3.2, 1.05, '2026-12-02']);
  // The seven weeks judged on 12-03, oldest first: each on its own line, the estimate falling as the days shorten and dull.
  assert.deepEqual(judged(decemberTable(E3), E3).map((j) => `${j.end.slice(5)} ${j.b.ratio.toFixed(4)} ${j.b.line.toFixed(4)} ${(j.b.estWh / 1000).toFixed(1)}`), [
    '11-26 0.9994 1.0601 220.0', '11-27 1.0109 1.0595 222.5', '11-28 1.0111 1.0608 217.5', '11-29 1.0254 1.0626 211.4',
    '11-30 1.0281 1.0638 207.4', '12-01 1.0283 1.0661 200.2', '12-02 1.0413 1.0736 179.7',
  ]);
  // With the allowance at 0 (the rule of v1.211.0): the same ratio against 1.05, a blind band of 0.8 and 0.9 %.
  for (const [E, blind, overLine, spare, spare0, admitted] of [[E3, 0.8, 0.9917, 5.81, 1.57, 29], [E4, 0.9, 0.9907, 5.98, 1.75, 28]] as Array<['2026-12-03' | '2026-12-04', number, number, number, number, number]>) {
    const T = decemberTable(E);
    const c0 = upperCheck(off(T), E).checks;
    assert.deepEqual([upperCheck(off(T), E).state, c0.ratio, c0.line, c0.lowSolar, c0.blindBandPct, c0.max7OverLine], ['pass', upperCheck(T, E).checks.ratio, 1.05, false, blind, overLine]);
    assert.deepEqual([headroom(T, E), headroom(off(T), E)], [spare, spare0], `${E}: the least kWh to spare over the judged weeks`);
    // On the honest record the admission is the same under both rules.
    assert.deepEqual([admCounts(admittedSlotDays(T, E)), admCounts(admittedSlotDays(off(T), E))], [[admitted, admitted, admitted], [admitted, admitted, admitted]]);
  }
});

test('★★★ v1.212.0 the evening v1.211.0 refused: on 2026-12-05 the week to 12-04 reads 1.0515 — refused on the 1.05 line (the allowance at 0), as the plant refused it, with 66 slot-days left admitted — and passes on its own line of 1.0809: 8.423 kWh over an estimate of 163.607 kWh, 13.23 allowed, 87 admitted', () => {
  const E = DECEMBER_REFUSED_EVENING;
  const T = decemberTable(E);
  const v = upperCheck(T, E);
  const c = v.checks;
  assert.deepEqual([v.state, c.ratio, c.line, c.lowSolar, c.allowedKwh, c.excessKwh, c.estimateKwh, c.max7, c.max7OverLine, c.blindBandPct, c.threshold, c.newestFieldDay],
    ['pass', 1.0515, 1.0809, true, 13.23, 8.423, 163.607, 1.0515, 0.9728, 2.8, 1.05, '2026-12-04']);
  // The seven weeks judged that evening, oldest first, each on its own line.
  assert.deepEqual(judged(T, E).map((j) => `${j.end.slice(5)} ${j.b.ratio.toFixed(4)} ${j.b.line.toFixed(4)} ${(j.b.estWh / 1000).toFixed(1)}`), [
    '11-28 1.0077 1.0606 218.2', '11-29 1.0220 1.0624 212.1', '11-30 1.0250 1.0636 208.0', '12-01 1.0266 1.0660 200.5',
    '12-02 1.0382 1.0734 180.3', '12-03 1.0374 1.0754 175.5', '12-04 1.0515 1.0809 163.6',
  ]);
  // The rule of v1.211.0 (the allowance at 0): the same week is refused, with the figures the plant served that evening.
  const v0 = upperCheck(off(T), E);
  const r = v0.reason as unknown as Record<string, unknown>;
  assert.deepEqual([v0.state, r.code, r.windowEnd, r.ratio, r.threshold, r.line, r.lowSolar, r.daylightRatio, r.nightResidualKwhPerNight, r.ratioUnguarded, r.excessKwh, r.allowedKwh, r.estimateKwh],
    ['refused', 'balance', '2026-12-04', 1.0515, 1.05, 1.05, false, 1.0358, -0.08, 1.044, 8.423, 8.18, 163.607]);
  // The least kWh to spare over the judged weeks: 4.81 under the allowance; with it at 0 the newest week is 0.24 kWh over its line.
  assert.deepEqual([headroom(T, E), headroom(off(T), E)], [4.81, -0.24]);
  // The admission: every slot-day stays admitted under the allowance; the refusal took the newest week's days out.
  assert.deepEqual([admCounts(admittedSlotDays(T, E)), admCounts(admittedSlotDays(off(T), E))], [[29, 29, 29], [22, 22, 22]]);
});

test('★★★ v1.212.0 honest low-solar weeks pass: the week judged on 12-03 with 2 more days like 12-02 or like 11-13 in it (every choice of days: 1.52 and 2.62 kWh to spare; the 1.05 line refused all 30), and without its grid-charge nights (3.51 kWh; with 2 more days like 12-02, 1.32)', () => {
  const T = decemberTable(E3);
  const SIX = ['11-26', '11-27', '11-28', '11-29', '11-30', '12-01'].map(D);
  // The week's three grid-charge nights replaced by days of the record that carry none.
  const NO_CHARGE: Record<string, string> = { [D('11-27')]: D('11-28'), [D('11-30')]: D('11-29'), [D('12-01')]: D('11-28') };
  const recorded = (low: string[], donor: string): Array<{ day: string; donor: string }> => low.map((day) => ({ day, donor }));
  const noCharge = (low: string[], donor: string): Array<{ day: string; donor: string }> =>
    SIX.flatMap((day) => (low.includes(day) ? [{ day, donor }] : NO_CHARGE[day] ? [{ day, donor: NO_CHARGE[day] }] : []));
  /** Over every choice of k of the six days: [choices, refused, least kWh to spare, refused with the allowance at 0, least to spare there]. */
  const over = (k: number, donor: string, mk: typeof recorded): number[] => {
    const rs = combos(SIX, k).map((ch) => {
      const t = relabel(T, mk(ch, D(donor)));
      return { ok: upperCheck(t, E3).ok, ok0: upperCheck(off(t), E3).ok, h: headroom(t, E3), h0: headroom(off(t), E3) };
    });
    return [rs.length, rs.filter((r) => !r.ok).length, Math.min(...rs.map((r) => r.h)), rs.filter((r) => !r.ok0).length, Math.min(...rs.map((r) => r.h0))];
  };
  // The week as recorded (three grid-charge nights in it).
  assert.deepEqual(over(2, '12-02', recorded), [15, 0, 1.52, 15, -4.55], '2 more days like 12-02');
  assert.deepEqual(over(2, '11-13', recorded), [15, 0, 2.62, 15, -2.82], '2 more days like 11-13');
  assert.deepEqual(over(3, '12-02', recorded), [20, 0, 0.26, 20, -6.55], '3 more days like 12-02');
  assert.deepEqual(over(3, '11-13', recorded), [20, 0, 1.9, 20, -3.96]);
  assert.deepEqual(over(4, '11-13', recorded), [15, 0, 1.35, 15, -5.07]);
  // Without its grid-charge nights the night clip is larger: 3.51 kWh to spare where the 1.05 line refuses it by 0.69.
  assert.deepEqual(over(0, '12-02', noCharge), [1, 0, 3.51, 1, -0.69]);
  assert.deepEqual(over(2, '12-02', noCharge), [15, 0, 1.32, 15, -4.69]);
  assert.deepEqual(over(2, '11-13', noCharge), [15, 0, 2.41, 15, -2.96]);
  assert.deepEqual(over(3, '12-02', noCharge), [20, 0, 0.22, 20, -6.69]);
  // ★ LIMIT: four more days like 12-02 (a week holding five) IS refused — 6 of the 15 choices of days, by up to 0.84 kWh; all 15
  // without grid-charge nights. An honest winter week can still be refused.
  assert.deepEqual(over(4, '12-02', recorded), [15, 6, -0.84, 15, -8.52]);
  assert.deepEqual(over(4, '12-02', noCharge), [15, 15, -0.84, 15, -8.66]);
});

test('★★★ v1.212.0 LIMIT (the admission): an over-read the allowance accepts reaches the planning model — as of 12-04, ×1.10 on every slot for the 5 days 11-17..11-21 leaves 12 over-read slot-days admitted and ×1.03 from 11-24 leaves 27 (0 and 0 with the allowance at 0)', () => {
  for (const E of DECEMBER_EVENINGS) {
    const T = decemberTable(E);
    /** [verdict, over-read slot-days admitted, their over-read in kWh] under the allowance, then with it at 0. */
    const left = (fault: Fault): Array<string | number> => {
      const { table, delta } = plant(T, fault);
      const count = (t: UcTable): [number, number] => {
        let n = 0;
        let wh = 0;
        for (const [s, set] of admittedSlotDays(t, E)) for (const d of set) { const dw = delta.get(`${s}|${d}`); if (dw) { n++; wh += dw; } }
        return [n, k3(wh)];
      };
      return [st(upperCheck(table, E)), ...count(table), st(upperCheck(off(table), E)), ...count(off(table))];
    };
    assert.deepEqual(left(mult(1.10, D('11-17'), undefined, D('11-21'))), ['P', 12, 13.046, 'P', 0, 0], `${E}: ×1.10 for 5 days, then honest`);
    assert.deepEqual(left(mult(1.03, D('11-24'))), ['P', 27, 7.575, 'R', 0, 0], `${E}: ×1.03 from 11-24`);
    assert.deepEqual(left(mult(1.03, D('11-10'))), ['P', 66, 19.959, 'R', 36, 11.39], `${E}: ×1.03 from 11-10`);
    assert.deepEqual(left(addW(25, D('11-10'))), ['P', 66, 18.3, 'R', 36, 10.05], `${E}: +25 W a slot in daylight from 11-10`);
  }
});

test('★★★ v1.212.0 LIMIT (fault shapes the balance does not see in low-solar weeks): +25 W a slot from 11-10 and slot 1 alone at ×1.10 from 11-10 are not refused by 12-04; a factor growing 0.25 % a day from 11-03 is first refused on evening 25; ×1.10 for the 3 days 11-17..11-19 never; ×1.10 for the 7 days 11-17..11-23 on evenings 7 to 15, released on 16', () => {
  // The 12-04 table judged as of each evening from the fault's first evening on (evening 1 is the day after the fault's first day).
  const T = decemberTable(E4);
  const series = (start: string, fault: Fault, t: (x: UcTable) => UcTable = (x) => x): string => {
    const planted = t(plant(T, fault).table);
    return evenings(addDaysYmd(start, 1), E4).map((e) => st(upperCheck(planted, e))).join('');
  };
  const P = (n: number): string => 'P'.repeat(n);
  const R = (n: number): string => 'R'.repeat(n);
  assert.equal(series(D('11-10'), addW(25, D('11-10'))), P(24), '+25 W a slot in daylight: 24 evenings, none refused');
  assert.equal(series(D('11-10'), mult(1.10, D('11-10'), [1])), P(24), 'slot 1 alone at ×1.10: none refused');
  assert.equal(series(D('11-03'), ramp(0.0025, D('11-03'))), P(24) + R(7), 'a factor growing 0.25 % a day: first refused on evening 25 (11-28)');
  assert.equal(series(D('11-17'), mult(1.10, D('11-17'), undefined, D('11-19'))), P(17), '×1.10 for 3 days: never refused');
  assert.equal(series(D('11-17'), mult(1.10, D('11-17'), undefined, D('11-23'))), P(6) + R(9) + P(2), '×1.10 for 7 days: evenings 7..15, released on 16');
  // With the allowance at 0 (the rule of v1.211.0) on the same table: the growing factor from evening 17, the 3-day step on
  // evenings 3..9, the 7-day step from evening 3 to the end, and the offset and the one-slot step refused by 12-04.
  assert.equal(series(D('11-03'), ramp(0.0025, D('11-03')), off), P(16) + R(15));
  assert.equal(series(D('11-17'), mult(1.10, D('11-17'), undefined, D('11-19')), off), P(2) + R(7) + P(8));
  assert.equal(series(D('11-17'), mult(1.10, D('11-17'), undefined, D('11-23')), off), P(2) + R(15));
  assert.equal(series(D('11-10'), addW(25, D('11-10')), off).at(-1), 'R');
  assert.equal(series(D('11-10'), mult(1.10, D('11-10'), [1]), off).at(-1), 'R');
});

test('★★★ v1.212.0 LIMIT (a dull spell): 14 days like 11-14, 11-16, 11-29, 11-20 repeating after 12-02 — honest, no evening is refused; ×1.08 on every slot from the spell\'s first day is NOT refused on any of the 14 evenings (0.05 kWh to spare at the least; the 1.05 line refused all 14); ×1.10 is refused from the third', () => {
  const T = decemberTable(E3);
  const M0 = T.mapAsOf(E3);
  const spell = (donors: string[]): UcTable => {
    const t = relabel(T, Array.from({ length: 14 }, (_, i) => ({ day: addDaysYmd(E3, i), donor: D(donors[i % donors.length]) })));
    // The spell's evenings are after the table's own: the map of record of 12-03 stands for them.
    return { ...t, mapAsOf: (e: string) => (e > E3 ? M0 : T.mapAsOf(e)) };
  };
  const evs = evenings(addDaysYmd(E3, 1), addDaysYmd(E3, 14));
  assert.equal(evs.length, 14);
  /** [the 14 evenings under the allowance, with it at 0, the least kWh to spare under the allowance]. */
  const run = (t: UcTable): [string, string, number] =>
    [evs.map((e) => st(upperCheck(t, e))).join(''), evs.map((e) => st(upperCheck(off(t), e))).join(''), Math.min(...evs.map((e) => headroom(t, e)))];
  const dull = spell(['11-14', '11-16', '11-29', '11-20']);
  assert.deepEqual(run(dull), ['P'.repeat(14), 'P'.repeat(14), 5.81], 'honest');
  assert.deepEqual(run(plant(dull, mult(1.08, E3)).table), ['P'.repeat(14), 'R'.repeat(14), 0.05], '×1.08: not refused through the spell');
  assert.deepEqual(run(plant(dull, mult(1.05, E3)).table), ['P'.repeat(14), `P${'R'.repeat(10)}PPP`, 3.17], '×1.05');
  assert.deepEqual(run(plant(dull, mult(1.10, E3)).table), [`PP${'R'.repeat(12)}`, 'R'.repeat(14), -3.5], '×1.10');
  // An overcast spell (12-02, 11-13, 12-01 repeating) runs the other way: honest, the 1.05 line refuses every evening and the
  // allowance none (0.71 kWh to spare at the least); ×1.08 from its first day is refused from the third evening.
  const overcast = spell(['12-02', '11-13', '12-01']);
  assert.deepEqual(run(overcast), ['P'.repeat(14), 'R'.repeat(14), 0.71]);
  assert.deepEqual(run(plant(overcast, mult(1.08, E3)).table).slice(0, 2), [`PP${'R'.repeat(12)}`, 'R'.repeat(14)]);
});

test('★★★ v1.212.0 LIMIT (the night bases at low solar): with slot 3 on the Core-fit night terms the 12-03 week passes by 2.28 kWh and is refused by 1.44 with 2 more days like 12-02; with every slot on them it is refused by 0.73', () => {
  const T = decemberTable(E3);
  /** The slots' night estimate on the Core fit's own night terms, and no %-scale guard on them (the fallback's form). */
  const onCoreFit = (slots: readonly number[]): UcTable => {
    const t = mapSlotDays(T, (x, _day, s) => (slots.includes(s) && x.estNightCoreWh != null ? { ...x, estNightWh: x.estNightCoreWh } : x));
    return { ...t, scaleKappa: (s: number) => (slots.includes(s) ? 0 : T.scaleKappa?.(s) ?? 0) };
  };
  const twoMore = (t: UcTable): UcTable => relabel(t, [{ day: D('11-26'), donor: D('12-02') }, { day: D('11-27'), donor: D('12-02') }]);
  /** [the week as recorded, kWh to spare; with 2 more days like 12-02 (11-26 and 11-27), kWh to spare]. */
  const at = (slots: readonly number[]): Array<string | number> => {
    const t = onCoreFit(slots);
    return [st(upperCheck(t, E3)), headroom(t, E3), st(upperCheck(twoMore(t), E3)), headroom(twoMore(t), E3)];
  };
  assert.deepEqual(at([]), ['P', 5.81, 'P', headroom(twoMore(T), E3)], 'every slot on the panel\'s own nights (as recorded)');
  assert.deepEqual(at([3]), ['P', 2.28, 'R', -1.44]);
  assert.deepEqual(at([1]), ['P', 4.7, 'P', 1.05]);
  assert.deepEqual(at([2]), ['P', 3.91, 'P', 0.25]);
  assert.deepEqual(at([1, 2, 3]), ['R', -0.73, 'R', -4.74]);
});

test('★★★ v1.212.0 the %-scale guard under the allowance: on every judged week, refused on the unguarded estimate implies refused on the guarded one (the guard only lowers the estimate, so its line is never under the unguarded line)', () => {
  let n = 0;
  let unguardedRefused = 0;
  let guardedOnly = 0;
  for (const E of DECEMBER_EVENINGS) {
    const T = decemberTable(E);
    for (const e of evenings(addDaysYmd(E, -20), E)) for (const f of [1, 1.03, 1.05, 1.08, 1.1]) {
      const t = f === 1 ? T : plant(T, mult(f, D('10-20'))).table;
      for (const { b } of judged(t, e)) {
        n++;
        const refusedUnguarded = !(b.ratioUnguarded <= b.lineUnguarded);
        if (refusedUnguarded) { unguardedRefused++; assert.equal(b.refused, true); }
        else if (b.refused) guardedOnly++;
        assert.ok(b.lineUnguarded <= b.line && b.ratioUnguarded <= b.ratio);
      }
    }
  }
  assert.deepEqual([n, unguardedRefused, guardedOnly], [1470, 606, 169], 'the guard alone decides 169 of these weeks; the other way never');
});

// ---------------------------------------------------------------------------------------------------------------------------------
// 12. The words.
// ---------------------------------------------------------------------------------------------------------------------------------
/** A verdict's checks, or a refusal's reason, as built before v1.212.0: without the six new figures. */
const before = <X extends object>(x: X): X => {
  const o = { ...x } as Record<string, unknown>;
  for (const k of ['line', 'lowSolar', 'excessKwh', 'allowedKwh', 'estimateKwh', 'max7OverLine', 'lineUnguarded']) delete o[k];
  return o as X;
};

test('★★★ v1.212.0 the plan\'s sentence, the push and the card in a low-solar week name the week\'s own line (EN and ES); with the allowance at 0, and on a verdict built before v1.212.0, each reads as it did', () => {
  const T = decemberTable(E3);
  const v = upperCheck(T, E3);
  const v0 = upperCheck(off(T), E3);
  assert.deepEqual([v.checks.lowSolar, v0.checks.lowSolar], [true, false]);
  const plan = (x: UcVerdict, lang?: 'en' | 'es'): string => panelPvBasisText({ verdict: x, calScoredDays: 22, admittedDays: 29 }, lang);
  // The low-solar week: only the parenthesis after the constants differs from the sentence of the percent line.
  const en = plan(v);
  const es = plan(v, 'es');
  assert.ok(en.includes(', and the 7-day energy balance reads 1.0413 on the week to 2026-12-02: '));
  assert.ok(en.endsWith(' (refused above 1.0736 this week: with little solar the line allows 13.2 kWh over the estimate instead of 5%). The runway alarm does not read these readings: it counts only the solar of Cores that report their own.'), en);
  assert.ok(es.endsWith(' (se rechaza por encima de 1.0736 esta semana: con poca solar la línea admite 13.2 kWh sobre la estimación en lugar del 5 %). La alarma de autonomía no lee estas lecturas: solo cuenta la solar de los Cores que informan la suya.'), es);
  assert.equal(en, plan(v0).replace('(refused above 1.05)', '(refused above 1.0736 this week: with little solar the line allows 13.2 kWh over the estimate instead of 5%)'));
  assert.equal(es, plan(v0, 'es').replace('(se rechaza por encima de 1.05)', '(se rechaza por encima de 1.0736 esta semana: con poca solar la línea admite 13.2 kWh sobre la estimación en lugar del 5 %)'));
  assert.ok(plan(v0).includes(' (refused above 1.05). The runway alarm') && plan(v0, 'es').includes(' (se rechaza por encima de 1.05). La alarma'));
  // Not a low-solar week (lowSolar false), or a verdict built before v1.212.0 (the figures absent): the same bytes.
  for (const lang of ['en', 'es'] as const) {
    assert.equal(plan({ ...v0, checks: before(v0.checks) }, lang), plan(v0, lang), lang);
    assert.equal(plan({ ...v, checks: before(v.checks) }, lang), plan(v0, lang), `${lang}: without the figures the sentence is the percent line's`);
    assert.equal(plan({ ...v, checks: { ...v.checks, lowSolar: null } }, lang), plan(v0, lang));
    assert.equal(plan({ ...v, checks: { ...v.checks, line: null } }, lang), plan(v0, lang));
    assert.equal(plan({ ...v, checks: { ...v.checks, allowedKwh: null } }, lang), plan(v0, lang));
  }
  // The push.
  const push = (c: UcVerdict['checks'], lang?: 'en' | 'es'): string => pvBasisPushText({ pvBasis: 'panel', pvBasisChecks: c, pvBasisRefusedBy: null }, lang);
  assert.equal(push(v.checks), " Solar from the panel's readings (7-day energy balance 1.0413, refused above 1.0736 in this low-solar week).");
  assert.equal(push(v.checks, 'es'), ' Solar de las lecturas del panel (balance de energía de 7 días 1.0413, se rechaza por encima de 1.0736 en esta semana de poca solar).');
  assert.equal(push(v0.checks), " Solar from the panel's readings (7-day energy balance 1.0413, refused above 1.05).");
  assert.equal(push(v0.checks, 'es'), ' Solar de las lecturas del panel (balance de energía de 7 días 1.0413, se rechaza por encima de 1.05).');
  for (const lang of ['en', 'es'] as const) {
    assert.equal(push(before(v.checks), lang), push(v0.checks, lang));
    assert.equal(push({ ...v.checks, lowSolar: null }, lang), push(v0.checks, lang));
    assert.equal(push({ ...v.checks, line: null }, lang), push(v0.checks, lang));
  }
  // The card's Basis stat.
  assert.deepEqual(web.panelBasisStat({ pvBasis: 'panel', pvBasisChecks: v.checks }), { value: 'panel solar', sub: 'balance 1.0413 ≤ 1.0736 (low-solar week)' });
  assert.deepEqual(web.panelBasisStat({ pvBasis: 'mixed', pvBasisChecks: v.checks }), { value: 'Cores + panel solar', sub: 'balance 1.0413 ≤ 1.0736 (low-solar week)' });
  assert.deepEqual(web.panelBasisStat({ pvBasis: 'panel', pvBasisChecks: v0.checks }), { value: 'panel solar', sub: 'balance 1.0413 ≤ 1.05' });
  assert.deepEqual(web.panelBasisStat({ pvBasis: 'panel', pvBasisChecks: before(v.checks) }), { value: 'panel solar', sub: 'balance 1.0413 ≤ 1.05' });
  assert.deepEqual(web.panelBasisStat({ pvBasis: 'panel', pvBasisChecks: { ...v.checks, line: null } }), { value: 'panel solar', sub: 'balance 1.0413 ≤ 1.05' });
  assert.deepEqual(web.panelBasisStat({ pvBasis: 'panel', pvBasisChecks: { ratio: 1.0413, threshold: 1.05, line: 1.0736, lowSolar: false } }), { value: 'panel solar', sub: 'balance 1.0413 ≤ 1.05' });
});

test('★★★ v1.212.0 a refusal above the line of a low-solar week names that line and the kWh behind it (EN and ES); the "guard alone" clause reads the unguarded week against ITS line; with the allowance at 0 the refusal reads as it did', () => {
  const T = decemberTable(E3);
  // ×1.035 on every day: 1.0777 against 1.0736. Without the %-scale guard the week reads 1.0674 against 1.0729: the guard alone decides.
  const t = plant(T, mult(1.035, D('10-01'))).table;
  const r = balanceReason(upperCheck(t, E3));
  assert.deepEqual({ ...r, scale: {} }, {
    code: 'balance', windowEnd: '2026-12-02', ratio: 1.0777, daylightRatio: 1.0599, nightResidualKwhPerNight: -0.18, threshold: 1.05,
    line: 1.0736, lowSolar: true, excessKwh: 13.968, allowedKwh: 13.23, estimateKwh: 179.732, lineUnguarded: 1.0729,
    ratioUnguarded: 1.0674, nightBasis: 'panel-nights', nightPanelSlots: [1, 2, 3], nightCoreSlots: [], nightFrom: '2026-10-22', nightTo: '2026-11-18', scale: {},
  });
  assert.equal(pvBasisReasonText(r as PvBasisReason),
    "the 7-day energy balance read 1.0777 on the week to 2026-12-02, above 1.0736 (the line of a low-solar week: 13.97 kWh over the estimate, 13.23 allowed; 1.0599 on daylight hours alone; its nights closed at −0.18 kWh a night against night constants refitted on the panel's own nights of 2026-10-22 to 2026-11-18; the daylight battery energy read at the scale those nights show (slot 1 1.027, slot 2 1.043, slot 3 1.028); 1.0674 with that energy read at the nameplate); the readings are not used again before the weeks ending on 7 later whole days have all passed");
  assert.equal(pvBasisReasonText(r as PvBasisReason, 'es'),
    'el balance de energía de 7 días leyó 1.0777 en la semana hasta el 2026-12-02, por encima de 1.0736 (la línea de una semana de poca solar: 13.97 kWh sobre la estimación, 13.23 admitidos; 1.0599 solo en horas de sol; sus noches cerraron en −0.18 kWh por noche frente a constantes nocturnas reajustadas sobre las propias noches del panel del 2026-10-22 al 2026-11-18; la energía diurna de la batería leída a la escala que muestran esas noches (ranura 1 1.027, ranura 2 1.043, ranura 3 1.028); 1.0674 con esa energía leída a la capacidad nominal); las lecturas no vuelven a usarse antes de que pasen todas las semanas que terminan en 7 días completos posteriores');
  // ×1.06: without the guard the week (1.0932) is over its own line too (1.0729): no "guard alone" clause.
  const r5 = balanceReason(upperCheck(plant(T, mult(1.06, D('10-01'))).table, E3));
  assert.deepEqual([r5.ratio, r5.line, r5.ratioUnguarded, r5.lineUnguarded, r5.excessKwh], [1.1037, 1.0736, 1.0932, 1.0729, 18.646]);
  for (const lang of ['en', 'es'] as const) {
    assert.ok(!pvBasisReasonText(r5 as PvBasisReason, lang).includes(lang === 'en' ? 'with that energy read at the nameplate' : 'con esa energía leída a la capacidad nominal'), lang);
    assert.ok(pvBasisReasonText(r5 as PvBasisReason, lang).includes(lang === 'en' ? 'above 1.0736 (the line of a low-solar week: 18.65 kWh over the estimate, 13.23 allowed; ' : 'por encima de 1.0736 (la línea de una semana de poca solar: 18.65 kWh sobre la estimación, 13.23 admitidos; '), lang);
  }
  // ×1.0406: without the guard the week reads 1.0732 — under the guarded line (1.0736) but over its own (1.0729): no clause either.
  // The unguarded week is read against the unguarded estimate's line, not the guarded one's.
  const r4 = balanceReason(upperCheck(plant(T, mult(1.0406, D('10-01'))).table, E3));
  assert.deepEqual([r4.ratio, r4.line, r4.ratioUnguarded, r4.lineUnguarded], [1.0835, 1.0736, 1.0732, 1.0729]);
  assert.ok(!pvBasisReasonText(r4 as PvBasisReason).includes('with that energy read at the nameplate'));
  assert.ok(!pvBasisReasonText(r4 as PvBasisReason, 'es').includes('con esa energía leída a la capacidad nominal'));
  // With the allowance at 0 the same table is refused above 1.05 and the words are those of v1.211.0: no line of a low-solar week,
  // no kWh clause, and (1.0674 being above 1.05) no "guard alone" clause.
  const r0 = balanceReason(upperCheck(off(t), E3));
  assert.deepEqual([r0.line, r0.lowSolar, r0.excessKwh, r0.allowedKwh, r0.lineUnguarded], [1.05, false, 13.968, 8.987, 1.05]);
  const text0 = pvBasisReasonText(r0 as PvBasisReason);
  assert.equal(text0,
    "the 7-day energy balance read 1.0777 on the week to 2026-12-02, above 1.05 (1.0599 on daylight hours alone; its nights closed at −0.18 kWh a night against night constants refitted on the panel's own nights of 2026-10-22 to 2026-11-18; the daylight battery energy read at the scale those nights show (slot 1 1.027, slot 2 1.043, slot 3 1.028)); the readings are not used again before the weeks ending on 7 later whole days have all passed");
  for (const lang of ['en', 'es'] as const) {
    assert.equal(pvBasisReasonText(before(r0) as PvBasisReason, lang), pvBasisReasonText(r0 as PvBasisReason, lang), `${lang}: a reason built before v1.212.0`);
    // Without the figures (a reason kept from before the update) a low-solar refusal falls back to the threshold's words.
    assert.equal(pvBasisReasonText(before(r) as PvBasisReason, lang), pvBasisReasonText(r0 as PvBasisReason, lang), lang);
    for (const k of ['line', 'excessKwh', 'allowedKwh'] as const) {
      assert.ok(pvBasisReasonText({ ...r, [k]: undefined } as PvBasisReason, lang).includes(lang === 'en' ? ', above 1.05 (1.0599 on daylight hours alone; ' : ', por encima de 1.05 (1.0599 solo en horas de sol; '), `${lang} ${k}`);
    }
    assert.ok(pvBasisReasonText({ ...r, lowSolar: false } as PvBasisReason, lang).includes(lang === 'en' ? ', above 1.05 (1.0599 on daylight hours alone; ' : ', por encima de 1.05 (1.0599 solo en horas de sol; '), lang);
  }
  // The push carries the refusal's words.
  assert.equal(pvBasisPushText({ pvBasis: null, pvBasisChecks: null, pvBasisRefusedBy: r as PvBasisReason }), ` Panel solar not used: ${pvBasisReasonText(r as PvBasisReason)}.`);
});

test('★★ v1.212.0 wiring (index.ts is not reachable from a unit test): the log line names the week\'s own line only in a low-solar week, and the plan carries the line and the estimate exactly where it carries the ratio', () => {
  const idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const log = idx.slice(idx.indexOf('function logPvBasisOnChange('), idx.indexOf('\n}\n', idx.indexOf('function logPvBasisOnChange(')));
  assert.ok(log.includes("  const refusedAbove = v == null ? '' : v.checks.lowSolar === true && v.checks.line != null\n"));
  assert.ok(log.includes('    ? `refused above ${v.checks.line.toFixed(4)} (low-solar week: ${v.checks.allowedKwh?.toFixed(2)} kWh allowed on an estimate of ${v.checks.estimateKwh?.toFixed(1)} kWh; ${v.checks.threshold.toFixed(2)} otherwise)`\n'));
  assert.ok(log.includes('    : `refused above ${v.checks.threshold.toFixed(2)}`;\n'), 'the line of v1.211.0 otherwise');
  assert.ok(log.includes("(max of the last 7 windows ${v.checks.max7?.toFixed(4) ?? '—'}, ${ownLine}${refusedAbove}; ${v.checks.fieldDays} whole field days, the newest ${v.checks.newestFieldDay})"));
  const ex = idx.slice(idx.indexOf('function pvSelectionExtras('), idx.indexOf('\n}\n', idx.indexOf('function pvSelectionExtras(')));
  assert.ok(ex.includes('const upper = v != null && !sel.published ? (v.checks.ratio ?? null) : null;'), 'the same condition as pvUpperRatio');
  assert.ok(ex.includes('    pvUpperLine: upper == null || v == null ? null : (v.checks.line ?? null),\n'));
  assert.ok(ex.includes('    pvUpperEstimateKwh: upper == null || v == null ? null : (v.checks.estimateKwh ?? null),\n'));
});

// ---------------------------------------------------------------------------------------------------------------------------------
// 13. What the independent checks found.
// ---------------------------------------------------------------------------------------------------------------------------------
test('★★★ v1.212.0 windowBalance on an estimate so close above 0 that the line reads ∞: the rule is read in energy — solar within the allowance passes, 1 Wh over it is refused, and so is solar that is not a number; the estimates on either side of the overflow judge alike', () => {
  const MIN = Number.MIN_VALUE;
  // 5e-324 Wh a slot-day: the estimate is above 0, 1 + 13 230 ÷ estimate overflows, and the ratio of any solar reads ∞ as well.
  const b = week(MIN, 13_230);
  assert.deepEqual([b.estWh > 0, b.line, b.ratio, b.floorWh, b.refused], [true, Infinity, Infinity, 13_230, false], 'solar at the allowance passes');
  assert.deepEqual([week(MIN, 0).ratio, week(MIN, 0).refused, week(MIN, 13_229).refused], [0, false, false]);
  for (const solar of [13_231, 20_000, 1e9, Infinity, NaN]) assert.equal(week(MIN, solar).refused, true, `solar ${solar} Wh (∞ <= ∞ would pass it)`);
  // The line overflows under 7.4e-305 Wh of estimate (3 slots × 7 days): 6.3e-305 reads ∞, 8.4e-305 and 2.1e-299 a finite line.
  // Each passes at the allowance and is refused 1 Wh over it.
  for (const [est, finite] of [[3e-306, false], [4e-306, true], [1e-300, true]] as Array<[number, boolean]>) {
    assert.equal(Number.isFinite(week(est, 13_230).line), finite, String(est));
    assert.deepEqual([week(est, 13_230).refused, week(est, 13_231).refused], [false, true], String(est));
  }
  // With the allowance at 0 the line of such a week is the threshold: any solar on it is refused.
  const o = { floorWhPerSlotDay: 0 };
  assert.deepEqual([week(MIN, 1, o).line, week(MIN, 1, o).refused, week(MIN, 0, o).refused], [1.05, true, false]);
});

test('★★ v1.212.0 the clauses only a test threshold reaches: under a threshold of ∞ an estimate below 0 is refused by the first clause alone and an estimate above 0 passes whatever its solar; under a threshold that is not a number every week is refused', () => {
  // A threshold of ∞: the line reads ∞ and so does the ratio of an estimate at or below 0, so R <= line holds; the energy reading
  // holds too while solar − estimate is within the allowance. "The estimate at or below 0" is what refuses.
  const neg = week(-1, 0, { threshold: Infinity });
  assert.deepEqual([neg.estWh, neg.line, neg.ratio, neg.truthWh - neg.estWh <= neg.floorWh, neg.refused], [-21, Infinity, Infinity, true, true]);
  for (const [est, solar] of [[-1, 13_209], [-1_000, 5], [0, 0], [0, 5]]) assert.equal(week(est, solar, { threshold: Infinity }).refused, true, `${est} / ${solar}`);
  for (const [est, solar] of [[13_000, 273_000], [13_000, 400_000], [1, 1e12]]) assert.equal(week(est, solar, { threshold: Infinity }).refused, false, `${est} / ${solar}`);
  // A threshold that is not a number: neither is the line, and no ratio is "at or below" it — !(R <= line), where R > line would pass.
  for (const o of [{ threshold: NaN }, { threshold: NaN, floorWhPerSlotDay: 0 }]) {
    for (const [est, solar] of [[13_000, 273_000], [13_000, 0], [1_000, 0]]) {
      const w = week(est, solar, o);
      assert.ok(Number.isNaN(w.line));
      assert.equal(w.refused, true, `${est} / ${solar}`);
    }
  }
  // On an evening: a week whose estimate is below 0 is over any line, a threshold of ∞ included (max7OverLine ∞, not "not a number").
  const T = decemberTable(E3);
  const negNewest: UcTable = { ...mapSlotDays(T, (x, d) => (d === D('12-02') ? { ...x, estDayWh: -400_000, estNightWh: 0, dEDayWh: 0 } : x)), threshold: Infinity };
  const v = upperCheck(negNewest, E3);
  assert.deepEqual([v.state, balanceReason(v).windowEnd, balanceReason(v).ratio, v.checks.max7OverLine], ['refused', D('12-02'), Infinity, Infinity]);
  assert.deepEqual(judged(negNewest, E3).map((j) => j.b.refused), [false, false, false, false, false, false, true]);
  assert.equal(upperCheck({ ...T, threshold: Infinity }, E3).state, 'pass');
});

test('★★★ v1.212.0 an evening with weeks whose line reads ∞: solar within the allowance passes with every day admitted, 1 Wh a slot-day over it is refused with none; a refused week decides before a passing one whose ratio ÷ line is not a number, whichever is judged first', () => {
  const T = decemberTable(E3);
  const MIN = Number.MIN_VALUE;
  const flat = (est: (day: string) => number, solar: (day: string) => number): UcTable =>
    mapSlotDays(T, (x, day) => ({ ...x, truthWh: solar(day), truthDaylightWh: solar(day), estDayWh: est(day), estNightWh: 0, dEDayWh: 0, estNightCoreWh: 0 }));
  // Every slot-day on 5e-324 Wh of estimate: every judged week's line reads ∞ and its allowance is 13.23 kWh (630 Wh a slot-day).
  const at = upperCheck(flat(() => MIN, () => 630), E3);
  assert.deepEqual([at.state, at.checks.ratio, at.checks.line, at.checks.excessKwh], ['pass', Infinity, Infinity, 13.23]);
  assert.deepEqual(admCounts(admittedSlotDays(flat(() => MIN, () => 630), E3)), [29, 29, 29]);
  const over = upperCheck(flat(() => MIN, () => 631), E3);
  assert.deepEqual([over.state, balanceReason(over).windowEnd, balanceReason(over).ratio, balanceReason(over).excessKwh], ['refused', D('11-26'), Infinity, 13.251]);
  assert.deepEqual(admCounts(admittedSlotDays(flat(() => MIN, () => 631), E3)), [0, 0, 0]);
  assert.equal(upperCheck(flat(() => MIN, () => 1e9), E3).state, 'refused');
  // The first judged week (to 11-26) on such an estimate and within its allowance, every later week refused on a finite line (10 kWh
  // of estimate and 12 kWh of solar a slot-day from 11-27): the verdict is refused, by the week furthest over its line.
  const firstPasses = flat((d) => (d <= D('11-26') ? MIN : 10_000), (d) => (d <= D('11-26') ? 600 : 12_000));
  assert.deepEqual(judged(firstPasses, E3).map((j) => j.b.refused), [false, true, true, true, true, true, true]);
  const v1 = upperCheck(firstPasses, E3);
  assert.deepEqual([v1.state, balanceReason(v1).windowEnd, balanceReason(v1).ratio, balanceReason(v1).line, v1.checks.max7, v1.checks.max7OverLine], ['refused', D('12-02'), 1.21, 1.0735, Infinity, 1.1272]);
  // The other order: six weeks that pass, then the newest on such an estimate and 1.47 kWh over its allowance (700 Wh a slot-day).
  const lastRefused = flat((d) => (d >= D('11-26') ? MIN : 10_000), (d) => (d >= D('11-26') ? 700 : 10_000));
  assert.deepEqual(judged(lastRefused, E3).map((j) => j.b.refused), [false, false, false, false, false, false, true]);
  const v2 = upperCheck(lastRefused, E3);
  assert.deepEqual([v2.state, balanceReason(v2).windowEnd, balanceReason(v2).ratio, balanceReason(v2).excessKwh], ['refused', D('12-02'), Infinity, 14.7]);
  assert.deepEqual(admCounts(admittedSlotDays(lastRefused, E3)), [22, 22, 22]);
});

test('★★★ v1.212.0 a refusal whose ratio is not finite — solar that is not a number, an estimate at or below 0 — is said without the week\'s figures (EN and ES): no "Infinity" and no "NaN" in the sentence, the push or the plan\'s words', () => {
  const T = decemberTable(E3);
  const nanSolar = mapSlotDays(T, (x, d, s) => (d === D('12-02') && s === 1 ? { ...x, truthWh: NaN, truthDaylightWh: NaN } : x));
  const negEst = mapSlotDays(T, (x, d) => (d === D('12-02') ? { ...x, estDayWh: -400_000, estNightWh: 0, dEDayWh: 0 } : x));
  const EN = 'the 7-day energy balance could not be read on the week to 2026-12-02 (a week whose estimate is at or below 0, or whose solar or estimate is not a number, is refused); the readings are not used again before the weeks ending on 7 later whole days have all passed';
  const ES = 'el balance de energía de 7 días no pudo leerse en la semana hasta el 2026-12-02 (se rechaza una semana cuya estimación es 0 o menos, o cuya solar o estimación no es un número); las lecturas no vuelven a usarse antes de que pasen todas las semanas que terminan en 7 días completos posteriores';
  for (const [name, t] of [['solar not a number', nanSolar], ['an estimate below 0', negEst], ['solar not a number, the allowance at 0', off(nanSolar)], ['an estimate below 0, the allowance at 0', off(negEst)]] as Array<[string, UcTable]>) {
    const r = balanceReason(upperCheck(t, E3));
    assert.deepEqual([r.windowEnd, r.ratio], [D('12-02'), Infinity], name);
    assert.equal(pvBasisReasonText(r as PvBasisReason), EN, name);
    assert.equal(pvBasisReasonText(r as PvBasisReason, 'es'), ES, name);
    assert.equal(pvBasisPushText({ pvBasis: null, pvBasisChecks: null, pvBasisRefusedBy: r as PvBasisReason }), ` Panel solar not used: ${EN}.`, name);
    // A reason read back from JSON carries null where it held ∞: the same words.
    const kept = JSON.parse(JSON.stringify(r)) as PvBasisReason;
    assert.equal(pvBasisReasonText(kept), EN, name);
    assert.equal(pvBasisReasonText(kept, 'es'), ES, name);
  }
  // The figures of such a week are what the sentence would have printed: the ratio ∞, and for solar that is not a number the kWh over
  // the estimate and the daylight ratio as well.
  const r = balanceReason(upperCheck(nanSolar, E3));
  assert.ok(Number.isNaN(r.excessKwh) && Number.isNaN(r.daylightRatio) && r.lowSolar === true);
  // A finite ratio one step from it keeps the sentence with figures.
  assert.ok(pvBasisReasonText({ ...r, ratio: 1.7976931348623157e308 } as PvBasisReason).startsWith('the 7-day energy balance read '));
});

/** index.ts starts a server when imported: logPvBasisOnChange is taken from the source as written (comment lines dropped, types
 *  stripped) and run over a log handed in and the real helpers — the idiom of lowSolarWordsIndependent.test.ts. */
const INDEX_CODE = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
const makeBasisLog = new Function(`${transformSync(
  `function __make(app, nightTermsLogText, nightTermsLogKey, pvBasisReasonCode, pvBasisReasonText, pvNightLedgerColumns) {
let lastLoggedPvBasisKey = null;
${INDEX_CODE.slice(INDEX_CODE.indexOf('function logPvBasisOnChange('), INDEX_CODE.indexOf('\n}\n', INDEX_CODE.indexOf('function logPvBasisOnChange(')) + 3)}
return logPvBasisOnChange;
}`, { loader: 'ts' }).code}\nreturn __make;`)() as (...deps: unknown[]) => (sel: unknown, reason: UcReason | null, asOfDay: string, plan: unknown) => void;
/** The figures of the basis line the log writes for a verdict: from "; 7-day energy balance" to the night terms. */
function basisLogFigures(v: UcVerdict, E: string): string {
  const lines: string[] = [];
  const log = makeBasisLog({ log: { info: (m: string) => { lines.push(m); } } }, nightTermsLogText, nightTermsLogKey, pvBasisReasonCode, pvBasisReasonText, pvNightLedgerColumns);
  const refused = v.state === 'refused';
  log({ use: refused ? 'published' : 'planning', published: false, transient: false, verdict: v }, v.reason, E, { cushionOnly: refused ? {} : null });
  assert.equal(lines.length, 1, 'one line is logged');
  const from = lines[0].indexOf('; 7-day energy balance');
  const to = lines[0].indexOf('; daylight alone');
  assert.ok(from > 0);
  return lines[0].slice(from, to > 0 ? to : undefined);
}

test('★★★ v1.212.0 the log line (index.ts\'s own code, run): where the largest ratio of the 7 weeks is not comparable with the line printed (the newest week\'s) the line says each week is held to its own and gives the furthest week\'s share of its own line; where it is comparable the line reads as it did', () => {
  const T = decemberTable(E3);
  const LOW = 'refused above 1.0736 (low-solar week: 13.23 kWh allowed on an estimate of 179.7 kWh; 1.05 otherwise)';
  const tail = '; 14 whole field days, the newest 2026-12-02)';
  const own = (share: string): string => `each week held to its own line: the one furthest over its own reads ${share} of it, refused above 1; this week `;
  const fig = (t: UcTable, E = E3): string => basisLogFigures(upperCheck(t, E), E);
  const step = (f: number): UcTable => plant(T, mult(f, D('11-20'), undefined, D('11-24'))).table;
  // The largest ratio is the newest week's own, or sits beside it on the same side of the line and within rounding: no clause.
  assert.equal(fig(T), `; 7-day energy balance 1.0413 (max of the last 7 windows 1.0413, ${LOW}${tail}`);
  assert.equal(fig(decemberTable(E4), E4), '; 7-day energy balance 1.0403 (max of the last 7 windows 1.0403, refused above 1.0735 (low-solar week: 13.23 kWh allowed on an estimate of 179.9 kWh; 1.05 otherwise); 13 whole field days, the newest 2026-12-02)');
  assert.equal(fig(plant(T, mult(1.08, D('10-01'))).table), `; 7-day energy balance 1.1246 (max of the last 7 windows 1.1246, ${LOW}${tail}`);
  // ×1.08 on the 5 days 11-20..11-24 passes: the largest ratio (1.0585) is an older week's, at 0.9991 of its own narrower line; read
  // against the newest week's line it would look 1.4 % under it.
  const p = upperCheck(step(1.08), E3).checks;
  assert.deepEqual([upperCheck(step(1.08), E3).state, p.ratio, p.line, p.max7, p.max7OverLine], ['pass', 1.0413, 1.0736, 1.0585, 0.9991]);
  assert.equal(fig(step(1.08)), `; 7-day energy balance 1.0413 (max of the last 7 windows 1.0585, ${own('0.9991')}${LOW}${tail}`);
  // ×1.085 on the same days is refused by the week to 11-27 (1.0614 on 1.0595): the largest ratio printed is UNDER the line printed.
  const r = upperCheck(step(1.085), E3);
  assert.deepEqual([r.state, balanceReason(r).windowEnd, r.checks.max7, r.checks.line, r.checks.max7OverLine], ['refused', D('11-27'), 1.0614, 1.0736, 1.0019]);
  assert.equal(fig(step(1.085)), `; 7-day energy balance 1.0413 (max of the last 7 windows 1.0614, ${own('1.0019')}${LOW}${tail}`);
  // With the allowance at 0 every week is on one line: the largest ratio is comparable with it and the line reads as v1.211.0's.
  for (const f of [1, 1.08, 1.085]) {
    const v0 = upperCheck(off(step(f)), E3);
    assert.equal(basisLogFigures(v0, E3), `; 7-day energy balance 1.0413 (max of the last 7 windows ${(v0.checks.max7 as number).toFixed(4)}, refused above 1.05${tail}`, String(f));
  }
  // The kept record, ×1.03 from 10-20 through 10-31, on the evening of 11-03: the week passes while the largest ratio (1.0513) is ABOVE
  // the newest week's line (1.0510). The two shares are 0.0004 apart, inside their rounding: the side of the line alone decides.
  const E = '2026-11-03';
  const rec = assembleUcTable(recordSources(E, { fault: { scale: 1.03, fromDay: '2026-10-20', toDay: '2026-10-31' } }), E).table;
  const c = upperCheck(rec, E).checks;
  assert.deepEqual([upperCheck(rec, E).state, c.max7, c.line, c.max7OverLine], ['pass', 1.0513, 1.051, 0.9999]);
  assert.ok(Math.abs((c.max7 as number) / (c.line as number) - (c.max7OverLine as number)) < 0.0005);
  assert.equal(fig(rec, E), `; 7-day energy balance 1.0141 (max of the last 7 windows 1.0513, ${own('0.9999')}refused above 1.0510 (low-solar week: 13.23 kWh allowed on an estimate of 259.2 kWh; 1.05 otherwise); 12 whole field days, the newest 2026-11-02)`);
  assert.equal(fig(off(rec), E), '; 7-day energy balance 1.0141 (max of the last 7 windows 1.0513, refused above 1.05; 12 whole field days, the newest 2026-11-02)');
  // A verdict that carries no share of its own line, or one that is not finite (a week over any line, a line of ∞), reads without
  // the clause: the share is never printed as "Infinity" or "NaN".
  const noShare: UcVerdict = { ...upperCheck(step(1.08), E3), checks: { ...p, max7OverLine: null } };
  assert.equal(basisLogFigures(noShare, E3), `; 7-day energy balance 1.0413 (max of the last 7 windows 1.0585, ${LOW}${tail}`);
  for (const share of [Infinity, NaN]) {
    assert.equal(basisLogFigures({ ...noShare, checks: { ...p, max7OverLine: share } }, E3), `; 7-day energy balance 1.0413 (max of the last 7 windows 1.0585, ${LOW}${tail}`, String(share));
  }
  // …and a week whose solar is not a number, as the table gives it: the largest ratio prints as it did for an estimate at or below 0.
  const nan = mapSlotDays(T, (x, d, s) => (d === D('11-20') && s === 1 ? { ...x, truthWh: NaN } : x));
  assert.equal(fig(nan), `; 7-day energy balance 1.0413 (max of the last 7 windows Infinity, ${LOW}${tail}`);
});
