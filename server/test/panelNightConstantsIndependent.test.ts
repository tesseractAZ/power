/**
 * v1.211.0 — AN INDEPENDENT CHECK of the 7-day energy balance's night terms refitted on the panel's own nights, with the %-scale
 * guard (panelPvBasis.ts nightFitUsable, fitNightScale, fitNightConstants, withNightFit, assembleUcTable, windowBalance, upperCheck;
 * panelPvSelection.ts words, log line and ledger strings; analytics/panelBasisInputs.ts through the worker's own reads). Written
 * from the requirements, on made-up plants only (serials like PANEL0000000001), with an estimator and a scale of its own:
 *
 *  R1  while the Cores are dark the night terms follow the panel's own nights of [E−42, E−15] under E's Core; the day terms, counts
 *      and the no-constants clause stay the Core fit's; a fallback leaves the Core fit's night terms with the guard off;
 *  R2  an over-read reaches no input of the refit or the scale, and is refused no later than by the same check on current
 *      constants; a %-scale on the percent does not lower the guarded balance;
 *  R3  nothing reads Core telemetry; a Core fit that changes (a Core that reports again) is taken up with no switch, and a slot
 *      whose Core covers its daylight again leaves the balance; the kept file holds the Core fit only, across a restart;
 *  R4  the line, the 7-window rule, the lookback and the hold are unchanged; the guard can only raise R;
 *  R5  the 1.210.3 planned session rebuild is gone;
 *  R6  the refusal and pass words, the log line and the ledger strings say what was computed, with no serial.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BridgeWindowRow, ConstantsFit, NightDay, NightFit, PlantConstants, Pt, SlotDay, SlotHour, UcDay, UcSources, UcTable, UcVerdict,
} from '../src/panelPvBasis.js';
import type { MembershipHistory } from '../src/membershipHistory.js';
import type { Recorder } from '../src/recorder.js';

// The recorder (and every module that reads config) is loaded after DB_PATH points into a scratch directory.
const TMP = mkdtempSync(join(tmpdir(), 'ef-night-constants-indep-'));
process.env.DB_PATH = join(TMP, 'ecoflow.db');
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } });
const P = await import('../src/panelPvBasis.js');
const SEL = await import('../src/panelPvSelection.js');
const { addDaysYmd, siteDayStartMs } = await import('../src/siteTime.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const src = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8');

/* ─── a made-up plant ─────────────────────────────────────────────────────────────────────────── */

const H = 3_600_000;
const CAP = 30_720;
const PANEL = 'PANEL0000000001';
const CORE: Record<number, string> = { 1: 'CORE000000000001', 2: 'CORE000000000002', 3: 'CORE000000000003' };
const OTHER_CORE = 'CORE000000000009';
/** The Core fit (as fitted in the Core era): day and night terms. */
const KC: PlantConstants = { cd: 1.07, cn: 1.10, g: 0.92, ed: 80, en: 55, days: 49, firstDay: '2026-08-23', lastDay: '2026-10-13', chargeHours: 96, capacityWh: CAP };
const FIT: ConstantsFit = { constants: KC, days: 49, chargeHours: 96, dayList: [] };
interface Night { cn: number; gn: number; en: number }
const CORE_NIGHT: Night = { cn: KC.cn, gn: KC.g, en: KC.en };
const E = '2026-11-20';
const SERIAL_RUN = /[A-Z0-9]{16}/;

const dayIndex = (day: string): number => Math.round((siteDayStartMs(day) - siteDayStartMs('2026-01-01')) / 86_400_000);
const frac = (x: number): number => x - Math.floor(x);
/** A day's sky, 0.72–1.05, per slot (deterministic). */
const sky = (day: string, slot: number): number => 0.72 + 0.33 * frac(Math.sin(dayIndex(day) * 12.9898 + slot * 78.233) * 43_758.5453);

interface PlantOpts {
  slots?: number[];
  from: string;
  to: string;
  /** The plant's real night terms on a day (default: the Core fit's). */
  night?: (slot: number, day: string) => Night;
  /** Night hours of grid charge from 01:00 (default 0). */
  charge?: (slot: number, day: string) => number;
  /** A %-scale on the slot percent rows: v' = 50 + s·(v − 50), from a day on. */
  pct?: { s: number; fromDay?: string; slots?: number[] };
  /** The field's over-read factor on a slot-day (daylight). */
  over?: (slot: number, day: string) => number;
  /** Core rows on night hours (partial, under HOUR_COVER_MIN_S), as a dark Core's stray rows would be. */
  coreAtNight?: boolean;
  /** The slot's Core reports its own solar that day (every hour covered). */
  coreDay?: (slot: number, day: string) => boolean;
  /** One night hour (03:00) of the slot-day without its closing percent. */
  hole?: (slot: number, day: string) => boolean;
}
type Plant = Map<string, SlotHour[]>;

/** Every slot-hour of the plant: daylight 07:00–17:59 (11 hours), night the other 13; the percent follows the model exactly. */
function plant(o: PlantOpts): Plant {
  const out: Plant = new Map();
  for (const slot of o.slots ?? [1, 2]) {
    let level = 45;
    for (let day = o.from; day <= o.to; day = addDaysYmd(day, 1)) {
      const d = dayIndex(day);
      const nt = o.night?.(slot, day) ?? CORE_NIGHT;
      const nCharge = o.charge?.(slot, day) ?? 0;
      const f = o.over?.(slot, day) ?? 1;
      const coreDay = o.coreDay?.(slot, day) ?? false;
      const t0 = siteDayStartMs(day);
      const hours: SlotHour[] = [];
      for (let hod = 0; hod < 24; hod++) {
        const startMs = t0 + hod * H;
        const sun = hod >= 7 && hod <= 17;
        const pv = sun ? 3000 * Math.sin((Math.PI * (hod - 6)) / 12) * sky(day, slot) : 0;
        const charging = !sun && hod >= 1 && hod < 1 + nCharge;
        const inWh = charging ? 1500 + 80 * ((d + hod + slot) % 4) : 0;
        const outWh = charging ? 0 : sun ? 1000 + 300 * Math.cos(0.5 * hod + 1.3 * d + slot) : 420 + 260 * Math.cos(0.9 * hod + 0.7 * d + slot);
        const dE = sun ? pv - (KC.cd * outWh - KC.g * inWh + KC.ed) : -(nt.cn * outWh - nt.gn * inWh + nt.en);
        const p0 = level;
        const p1 = level + (dE / CAP) * 100;
        level = p1;
        const scaled = (v: number, ms: number): number => (o.pct != null && (o.pct.slots == null || o.pct.slots.includes(slot))
          && (o.pct.fromDay == null || ms >= siteDayStartMs(o.pct.fromDay)) ? 50 + o.pct.s * (v - 50) : v);
        const stray = o.coreAtNight && !sun ? { coreRawWh: 40 + 37 * ((d + hod) % 5), coreCovS: 1200 + 300 * ((d + hod) % 5) } : { coreRawWh: 0, coreCovS: 0 };
        hours.push({
          startMs, sun, pct0: scaled(p0, startMs), pct1: o.hole?.(slot, day) && hod === 3 ? null : scaled(p1, startMs + H),
          outWh, inWh, acInS: 0, fieldWh: sun ? pv * f : 0, fieldCovS: 3600, frozen: false,
          ...(coreDay ? { coreRawWh: pv, coreCovS: 3600 } : stray),
        });
      }
      out.set(`${slot}|${day}`, hours);
    }
  }
  return out;
}

interface World {
  plant: Plant;
  slots: number[];
  mapOfDay?: (day: string) => Record<number, string> | null;
  mapAsOf?: (asOfDay: string) => Record<number, string> | null;
  fit?: (slot: number, core: string) => ConstantsFit | null;
}
const fullMap = (slots: readonly number[]): Record<number, string> => Object.fromEntries(slots.map((s) => [s, CORE[s]]));

/** The callbacks the worker builds (analytics/panelBasisInputs.ts), over the made-up plant. */
function sources(w: World, asOf: string): UcSources {
  const map = (day: string): Record<number, string> | null => (w.mapOfDay ? w.mapOfDay(day) : fullMap(w.slots));
  return {
    panelSn: PANEL,
    days: P.ucTableDays(asOf),
    slots: w.slots,
    mapOfDay: map,
    mapAsOf: (e) => (w.mapAsOf ? w.mapAsOf(e) : map(addDaysYmd(e, -1))),
    hoursOf: (slot, day) => w.plant.get(`${slot}|${day}`) ?? [],
    bridgeRowsOf: (day) => w.slots.map((s): BridgeWindowRow => ({ sn: map(day)?.[s] ?? OTHER_CORE, panelSn: PANEL, slot: s, basis: 'measured' })),
    trusted: () => true,
    provedUnderCharge: () => false,
    capacityOf: () => CAP,
    fitOf: (slot, core) => (w.fit ? w.fit(slot, core) : FIT),
    vendorOf: (day) => {
      let wh = 0;
      for (const s of w.slots) for (const h of w.plant.get(`${s}|${day}`) ?? []) wh += h.fieldWh ?? 0;
      return wh;
    },
  };
}
function judge(w: World, asOf: string = E): { table: UcTable; v: UcVerdict } {
  const { table } = P.assembleUcTable(sources(w, asOf), asOf);
  return { table, v: P.upperCheck(table, asOf) };
}
const hoursOf = (w: World, slot: number, day: string): SlotHour[] => w.plant.get(`${slot}|${day}`) ?? [];
const daysBack = (asOf: string, from: number, to: number): string[] => {
  const out: string[] = [];
  for (let k = from; k >= to; k--) out.push(addDaysYmd(asOf, -k));
  return out;
};
const nightsOf = (w: World, slot: number, days: readonly string[]): NightDay[] => days.map((day) => ({ day, hours: hoursOf(w, slot, day) }));
const fitsOf = (t: UcTable): Array<[number, NightFit]> => [...(t.nightFits ?? new Map<number, NightFit>()).entries()].sort((a, b) => a[0] - b[0]);
const near = (a: number | null | undefined, b: number, tol: number, what: string): void => {
  assert.ok(a != null && Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (±${tol})`);
};

/* ─── an estimator and a scale of this file's own (not the module's) ──────────────────────────────── */

const dEOf = (h: SlotHour): number => (((h.pct1 as number) - (h.pct0 as number)) * CAP) / 100;
const myHourEst = (h: SlotHour, n: Night): number => (h.sun
  ? dEOf(h) + KC.cd * (h.outWh as number) - KC.g * (h.inWh as number) + KC.ed
  : dEOf(h) + n.cn * (h.outWh as number) - n.gn * (h.inWh as number) + n.en);
/** ŝ of a slot as of E on its nights of [E−42, E−15] (every night of the made-up plants is usable unless holed). */
function myScale(w: World, slot: number, asOf: string): number {
  let num = 0;
  let den = 0;
  for (const day of daysBack(asOf, 42, 15)) {
    const hs = hoursOf(w, slot, day).filter((h) => !h.sun);
    if (hs.length === 0 || hs.some((h) => h.pct0 == null || h.pct1 == null)) continue;
    for (const h of hs) {
      const y = -dEOf(h);
      const p = KC.cn * (h.outWh as number) - KC.g * (h.inWh as number) + KC.en;
      num += y * p;
      den += p * p;
    }
  }
  return num / den;
}
/** R of a window on this file's sums: night terms per slot, the daylight battery gain read at κ per slot (0: no guard). */
function myRatio(w: World, days: readonly string[], slots: readonly number[], night: (s: number) => Night, kappa: (s: number) => number): { ratio: number; dayOnly: number; nightKwh: number } {
  let truth = 0;
  let truthDay = 0;
  let est = 0;
  let estDay = 0;
  let nightAll = 0;
  for (const s of slots) {
    let eDay = 0;
    let eNight = 0;
    for (const day of days) {
      let dE = 0;
      for (const h of hoursOf(w, s, day)) {
        truth += h.fieldWh as number;
        if (h.sun) { truthDay += h.fieldWh as number; eDay += myHourEst(h, night(s)); dE += dEOf(h); } else eNight += myHourEst(h, night(s));
      }
      eDay -= kappa(s) * Math.max(0, dE);
    }
    estDay += eDay;
    nightAll += eNight;
    est += eDay + Math.min(0, eNight);
  }
  return { ratio: truth / est, dayOnly: truthDay / estDay, nightKwh: nightAll / days.length / 1000 };
}
const kappaOf = (s: number): number => (s > 1 ? 1 - 1 / s : 0);

/* ─── R1/R4 the constants of the refit and of the check ───────────────────────────────────────────── */

test('★★★ R1/R4 the refit is four weeks of nights ending 15 days before the evening, inside the table; the line, the windows, the lookback and the hold rules are the earlier ones', () => {
  assert.equal(P.NIGHT_FIT_WINDOW_DAYS, 28);
  assert.equal(P.NIGHT_FIT_LAG_DAYS, 14);
  assert.equal(P.NIGHT_FIT_MIN_NIGHTS, 14);
  assert.equal(P.NIGHT_FIT_MIN_CHARGE_HOURS, 20);
  assert.deepEqual([...P.NIGHT_FIT_CN_RANGE], [1.0, 1.4]);
  assert.deepEqual([...P.NIGHT_FIT_G_RANGE], [0.8, 1.0]);
  assert.deepEqual([...P.NIGHT_FIT_EN_RANGE_W], [0, 400]);
  assert.equal(P.NIGHT_FIT_FROZEN_NET_FRAC, 0.03);
  assert.deepEqual(P.nightFitSpan(E), { from: '2026-10-09', to: '2026-11-05' });
  const tableDays = P.ucTableDays(E);
  assert.ok(tableDays[0] <= P.nightFitSpan(E).from && tableDays[tableDays.length - 1] === addDaysYmd(E, -1), 'the refit reads only the table\'s own days');
  // The judged lookback (E−14..E−1) and the refit's nights do not meet.
  assert.ok(P.nightFitSpan(E).to < addDaysYmd(E, -P.UC_LOOKBACK_DAYS));
  // Unchanged: the line (strict, the constant), the window, its span, the lookback, the newest age and the 7-window rule.
  assert.deepEqual([P.UC_THRESHOLD, P.UC_WINDOW_DAYS, P.UC_WINDOW_SPAN_DAYS, P.UC_LOOKBACK_DAYS, P.UC_NEWEST_MAX_AGE_DAYS, P.UC_HYSTERESIS_WINDOWS, P.UC_TABLE_DAYS],
    [1.05, 7, 14, 14, 2, 7, 44]);
  assert.deepEqual([P.CONSTANTS_MIN_DAYS, P.CONSTANTS_MIN_CHARGE_HOURS, P.CONSTANTS_CHARGE_HOUR_MIN_WH, P.JUDGED_BAD_HOLD_DAYS, P.G10_HOLD_DAYS], [21, 20, 300, 14, 30]);
});

/* ─── R1 the refit, pure ─────────────────────────────────────────────────────────────────────────── */

test('★★★ R1 the refit recovers a plant\'s own night terms: c_n, g_n and e_n on ≥ 20 charge hours, c_n and e_n with the Core fit\'s g below; never a day term', () => {
  const days = daysBack(E, 42, 15);
  const real: Night = { cn: 1.13, gn: 0.95, en: 90 };
  const w: World = { plant: plant({ from: days[0], to: days[days.length - 1], night: () => real, charge: () => 3 }), slots: [1, 2] };
  const f = P.fitNightConstants(nightsOf(w, 1, days), KC, CAP);
  assert.equal(f.basis, 'panel-nights');
  if (f.basis !== 'panel-nights') return;
  near(f.cn, real.cn, 1e-6, 'c_n');
  near(f.gn, real.gn, 1e-6, 'g_n');
  near(f.en, real.en, 1e-4, 'e_n');
  assert.deepEqual([f.gFitted, f.nights, f.chargeHours, f.firstNight, f.lastNight], [true, 28, 84, days[0], days[days.length - 1]]);
  // The overlay touches the night terms only: the day terms, the counts and the day list stay the Core fit's, and the Core fit
  // itself is not written to (the worker keeps it and memoises it).
  const before = JSON.stringify(FIT);
  const o = P.withNightFit(FIT, f);
  assert.equal(JSON.stringify(FIT), before, 'the Core fit is not mutated');
  assert.deepEqual([o.days, o.chargeHours, o.dayList], [FIT.days, FIT.chargeHours, FIT.dayList]);
  const k = o.constants as PlantConstants;
  assert.deepEqual([k.cd, k.g, k.ed, k.days, k.firstDay, k.lastDay, k.capacityWh], [KC.cd, KC.g, KC.ed, KC.days, KC.firstDay, KC.lastDay, KC.capacityWh]);
  assert.deepEqual([k.cn, k.gn, k.en], [f.cn, f.gn, f.en]);
  // A daylight hour reads the same estimate on either; a night hour reads the refit's terms (and gn over g).
  const day = hoursOf(w, 1, days[3]);
  for (const h of day) {
    const a = P.hourEstimateWh(h, KC, CAP) as number;
    const b = P.hourEstimateWh(h, k, CAP) as number;
    if (h.sun) assert.equal(a, b);
    else near(b, myHourEst(h, { cn: f.cn, gn: f.gn, en: f.en }), 1e-9, 'a night hour on the refit');
  }
  // 19 charge hours: g is held at the Core fit's; c_n and e_n recovered on a plant whose g is the Core fit's.
  const held: World = { plant: plant({ from: days[0], to: days[days.length - 1], night: () => ({ cn: 1.13, gn: KC.g, en: 90 }), charge: (_s, d) => (d === days[0] ? 1 : days.indexOf(d) < 10 ? 2 : 0) }), slots: [1] };
  const fh = P.fitNightConstants(nightsOf(held, 1, days), KC, CAP);
  assert.equal(fh.chargeHours, 19);
  assert.equal(fh.basis, 'panel-nights');
  if (fh.basis === 'panel-nights') {
    assert.equal(fh.gFitted, false);
    assert.equal(fh.gn, KC.g);
    near(fh.cn, 1.13, 1e-6, 'c_n with g held');
    near(fh.en, 90, 1e-4, 'e_n with g held');
  }
  const at20: World = { plant: plant({ from: days[0], to: days[days.length - 1], night: () => ({ cn: 1.13, gn: KC.g, en: 90 }), charge: (_s, d) => (days.indexOf(d) < 10 ? 2 : 0) }), slots: [1] };
  const f20 = P.fitNightConstants(nightsOf(at20, 1, days), KC, CAP);
  assert.deepEqual([f20.chargeHours, f20.basis === 'panel-nights' && f20.gFitted], [20, true], 'exactly 20 charge hours frees g');
});

test('★★★ R1 a usable night: every night hour complete (daylight gaps do not matter), not a frozen percent; 14 usable nights, never 13', () => {
  const T0 = siteDayStartMs('2026-10-20');
  const mk = (hod: number, o: Partial<SlotHour> = {}): SlotHour => ({
    startMs: T0 + hod * H, sun: hod >= 7 && hod <= 17, pct0: 50, pct1: 49, outWh: 92.16, inWh: 0, acInS: 0, fieldWh: 0, fieldCovS: 3600, frozen: false, coreRawWh: 0, coreCovS: 0, ...o,
  });
  const all = Array.from({ length: 24 }, (_, hod) => mk(hod));
  assert.equal(P.nightFitUsable(all, CAP), true);
  assert.equal(P.nightFitUsable(all.map((h, i) => (i === 2 ? { ...h, pct1: null } : h)), CAP), false, 'a night hour without its closing percent');
  assert.equal(P.nightFitUsable(all.map((h, i) => (i === 20 ? { ...h, outWh: null } : h)), CAP), false, 'an evening hour without the meter');
  assert.equal(P.nightFitUsable(all.map((h, i) => (i === 21 ? { ...h, inWh: null } : h)), CAP), false);
  assert.equal(P.nightFitUsable(all.map((h, i) => (i === 12 ? { ...h, pct1: null, outWh: null } : h)), CAP), true, 'a daylight gap leaves the night usable');
  assert.equal(P.nightFitUsable(all.filter((h) => h.sun), CAP), false, 'no night hour');
  // Frozen: the percent never moves over the night while the net draw is ≥ 3 % of C (921.6 Wh, in one hour; the rest 0).
  const frozen = (netWh: number): SlotHour[] => all.map((h, i) => (h.sun ? h : { ...h, pct0: 50, pct1: 50, outWh: i === 2 ? netWh : 0 }));
  assert.equal(P.nightFitUsable(frozen(0.03 * CAP), CAP), false, '3.0 % of C, the percent frozen');
  assert.equal(P.nightFitUsable(frozen(0.029 * CAP), CAP), true, '2.9 %');
  assert.equal(P.nightFitUsable(all.map((h, i) => (h.sun ? h : { ...h, pct0: 50, pct1: 50, outWh: 0, inWh: i === 2 ? 0.03 * CAP : 0 })), CAP), false, 'a net charge of 3 % with the percent frozen');
  assert.equal(P.nightFitUsable(frozen(0.03 * CAP).map((h, i) => (i === 4 ? { ...h, pct1: 49 } : h)), CAP), true, 'one hour moved');
  // 14 usable nights stand, 13 fall back to the Core fit's night terms with the guard off and ŝ still disclosed.
  const days = daysBack(E, 42, 15);
  const w: World = { plant: plant({ from: days[0], to: days[days.length - 1], night: () => ({ cn: 1.12, gn: KC.g, en: 80 }), hole: (_s, d) => days.indexOf(d) >= 14 }), slots: [1] };
  const f14 = P.fitNightConstants(nightsOf(w, 1, days), KC, CAP);
  assert.deepEqual([f14.basis, f14.nights, f14.firstNight, f14.lastNight], ['panel-nights', 14, days[0], days[13]]);
  const f13 = P.fitNightConstants(nightsOf(w, 1, days).filter((n) => n.day !== days[0]), KC, CAP);
  assert.equal(f13.basis, 'core-fit');
  if (f13.basis === 'core-fit') {
    assert.deepEqual([f13.why, f13.kappa, f13.nights], ['too-few-nights', 0, 13]);
    assert.ok(typeof f13.scale === 'number' && f13.scale > 1, 'ŝ is disclosed on a fallback');
  }
});

test('★★★ R1 a fit out of its bounds or singular falls back whole (never clamped), with the guard off', () => {
  const days = daysBack(E, 42, 15);
  const fitWith = (n: Night, charge = 3): NightFit => P.fitNightConstants(nightsOf({ plant: plant({ from: days[0], to: days[days.length - 1], night: () => n, charge: () => charge }), slots: [1] }, 1, days), KC, CAP);
  for (const [n, what] of [[{ cn: 1.45, gn: 0.92, en: 55 }, 'c_n 1.45'], [{ cn: 0.98, gn: 0.92, en: 55 }, 'c_n 0.98'], [{ cn: 1.1, gn: 1.03, en: 55 }, 'g 1.03'],
    [{ cn: 1.1, gn: 0.78, en: 55 }, 'g 0.78'], [{ cn: 1.1, gn: 0.92, en: -10 }, 'e_n −10 W'], [{ cn: 1.1, gn: 0.92, en: 420 }, 'e_n 420 W']] as Array<[Night, string]>) {
    const f = fitWith(n);
    assert.equal(f.basis, 'core-fit', what);
    if (f.basis !== 'core-fit') continue;
    assert.deepEqual([f.why, f.kappa], ['bounds', 0], what);
    assert.ok(f.rejected != null, what);
    near(f.rejected?.cn, n.cn, 1e-6, `${what}: the rejected c_n is the fitted one, not a clamp`);
    near(f.rejected?.en, n.en, 1e-3, `${what}: e_n`);
    assert.equal(P.withNightFit(FIT, f), FIT, 'the Core fit stands');
  }
  for (const [n, what] of [[{ cn: 1.399, gn: 0.92, en: 55 }, 'c_n 1.399'], [{ cn: 1.001, gn: 0.92, en: 55 }, 'c_n 1.001'], [{ cn: 1.1, gn: 0.999, en: 55 }, 'g 0.999'],
    [{ cn: 1.1, gn: 0.801, en: 55 }, 'g 0.801'], [{ cn: 1.1, gn: 0.92, en: 399 }, 'e_n 399 W'], [{ cn: 1.1, gn: 0.92, en: 0.5 }, 'e_n 0.5 W']] as Array<[Night, string]>) {
    assert.equal(fitWith(n).basis, 'panel-nights', `${what}: inside the bounds`);
  }
  // O constant and no charge: c_n and e_n cannot be told apart.
  const flat: NightDay[] = days.map((day) => ({
    day,
    hours: siteDayStartMsHours(day).map((startMs, hod) => ({ startMs, sun: hod >= 7 && hod <= 17, pct0: 50, pct1: 50 - (600 * 100) / CAP, outWh: 500, inWh: 0, acInS: 0, fieldWh: 0, fieldCovS: 3600, frozen: false, coreRawWh: 0, coreCovS: 0 })),
  }));
  const s = P.fitNightConstants(flat, KC, CAP);
  assert.deepEqual([s.basis, s.basis === 'core-fit' ? s.why : null, s.kappa], ['core-fit', 'singular', 0]);
});
function siteDayStartMsHours(day: string): number[] { return P.siteHourStarts(day); }

test('★★★ R2 the nights\' scale ŝ = Σ y·p / Σ p² against the Core fit\'s night prediction, on usable nights only; κ = 1 − 1/ŝ above 1, else 0', () => {
  const days = daysBack(E, 42, 15);
  for (const s of [1.03, 0.97]) {
    const w: World = { plant: plant({ from: addDaysYmd(days[0], -2), to: days[days.length - 1], charge: () => 2, pct: { s } }), slots: [1] };
    const sc = P.fitNightScale(nightsOf(w, 1, days), KC, CAP) as number;
    near(sc, s, 1e-9, `a %-scale ${s} on every percent row reads ŝ = ${s}`);
    near(sc, myScale(w, 1, E), 1e-12, 'this file\'s own ŝ');
    const f = P.fitNightConstants(nightsOf(w, 1, days), KC, CAP);
    assert.equal(f.basis, 'panel-nights');
    near(f.kappa, kappaOf(s), 1e-12, `κ at ŝ ${s}`);
  }
  // A holed night is left out of ŝ as of the refit; no usable night: null.
  const holed: World = { plant: plant({ from: days[0], to: days[days.length - 1], night: (_s, d) => (d === days[5] ? { cn: 1.1, gn: 0.92, en: 2000 } : CORE_NIGHT), hole: (_s, d) => d === days[5] }), slots: [1] };
  near(P.fitNightScale(nightsOf(holed, 1, days), KC, CAP), 1, 1e-9, 'the holed night with a 2 kW draw is not read');
  assert.equal(P.fitNightScale([], KC, CAP), null);
});

/* ─── R1 through the table ───────────────────────────────────────────────────────────────────────── */

const DRIFT: Night = { cn: 1.1, gn: 0.92, en: 155 };

test('★★★ R1 an honest dark plant whose night draw rose since the Core era: refused on the Core fit\'s night terms, passed on its own nights; the figures are the window\'s own', () => {
  const w: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), night: () => DRIFT, charge: () => 3 }), slots: [1, 2] };
  const { table, v } = judge(w);
  const newest = daysBack(E, 7, 1);
  const frozen = myRatio(w, newest, [1, 2], () => CORE_NIGHT, () => 0);
  assert.ok(frozen.ratio > 1.05, `the Core fit's night terms refuse the honest week (${frozen.ratio})`);
  assert.equal(v.state, 'pass', JSON.stringify(v.reason));
  const sc = { 1: myScale(w, 1, E), 2: myScale(w, 2, E) } as Record<number, number>;
  const mine = myRatio(w, newest, [1, 2], () => DRIFT, (s) => kappaOf(sc[s]));
  near(v.checks.ratio, mine.ratio, 1e-4, 'R: the refit\'s night terms and the guard, on this file\'s own sums');
  near(v.checks.ratioUnguarded, myRatio(w, newest, [1, 2], () => DRIFT, () => 0).ratio, 1e-4, 'R without the guard');
  near(v.checks.balanceDaylightRatio, 1, 1e-4, 'the daylight ratio');
  near(v.checks.nightResidualKwhPerNight, 0, 0.005, 'the nights close on the refit');
  near(v.checks.nightResidualCoreFitKwhPerNight, frozen.nightKwh, 0.005, 'the residual on the Core fit\'s night terms, disclosed');
  assert.ok((v.checks.ratio as number) >= (v.checks.ratioUnguarded as number), 'the guard only raises R');
  for (const s of [1, 2]) {
    const nc = v.checks.nightConstants?.[s];
    assert.deepEqual([nc?.basis, nc?.nights, nc?.firstNight, nc?.lastNight, nc?.gFitted], ['panel-nights', 28, addDaysYmd(E, -42), addDaysYmd(E, -15), true]);
    near(nc?.scale, sc[s], 1e-4, `slot ${s} ŝ disclosed`);
    near(nc?.kappa, kappaOf(sc[s]), 1e-9, `slot ${s} κ`);
    const k = table.constantsOf(s, CORE[s])?.constants as PlantConstants;
    assert.deepEqual([k.cd, k.g, k.ed], [KC.cd, KC.g, KC.ed], 'the day terms stay the Core fit\'s');
    near(k.cn, DRIFT.cn, 1e-6, 'c_n');
    near(k.gn, DRIFT.gn, 1e-6, 'g_n');
    near(k.en, DRIFT.en, 1e-4, 'e_n');
    assert.deepEqual(v.checks.constants[s], { days: FIT.days, chargeHours: FIT.chargeHours }, 'the counts are the Core fit\'s');
  }
  // Admission sees the same table: every field slot-day of a passing window is admitted.
  const adm = P.admittedSlotDays(table, E);
  assert.ok((adm.get(1)?.size ?? 0) >= 7 && (adm.get(2)?.size ?? 0) >= 7);
});

test('★★★ R1 placement and lag: nights E−42 and E−15 are read, E−43 and E−14 are not, and the judged weeks never feed their own night terms', () => {
  const base: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3 }), slots: [1, 2] };
  const ref = fitsOf(judge(base).table);
  assert.equal(ref.length, 2);
  for (const [k, moves] of [[43, false], [42, true], [15, true], [14, false]] as Array<[number, boolean]>) {
    const day = addDaysYmd(E, -k);
    const w: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: (_s, d) => (d === day ? { cn: 1.1, gn: 0.92, en: 355 } : CORE_NIGHT) }), slots: [1, 2] };
    const got = fitsOf(judge(w).table);
    // A night's draw also moves every later percent level (not its hours' ΔE): equal to rounding, or moved by far more.
    const gap = Math.max(...got.map(([s, f], i) => {
      const r = ref[i][1];
      assert.equal(s, ref[i][0]);
      assert.deepEqual([f.basis, f.nights, f.firstNight, f.lastNight], [r.basis, r.nights, r.firstNight, r.lastNight]);
      if (f.basis !== 'panel-nights' || r.basis !== 'panel-nights') return 0;
      return Math.max(Math.abs(f.cn - r.cn), Math.abs(f.gn - r.gn), Math.abs(f.en - r.en) / 100, Math.abs((f.scale as number) - (r.scale as number)));
    }));
    if (moves) assert.ok(gap > 1e-3, `a 300 W night on E−${k} enters the refit (${gap})`);
    else assert.ok(gap < 1e-9, `a 300 W night on E−${k} does not enter the refit (${gap})`);
  }
  // A +300 W step on the judged week: the refit and ŝ are unmoved; the residual shows it and R rises (conservative).
  const step: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: (_s, d) => (d >= addDaysYmd(E, -7) ? { cn: 1.1, gn: 0.92, en: 355 } : CORE_NIGHT) }), slots: [1, 2] };
  const j = judge(step);
  assert.deepEqual(fitsOf(j.table), ref);
  near(j.v.checks.nightResidualKwhPerNight, -2 * 0.3 * 13, 0.01, 'two slots × 13 night hours × 300 W');
  assert.ok((j.v.checks.ratio as number) > (judge(base).v.checks.ratio as number));
});

test('★★★ R1 only nights under E\'s Core in the slot count: another Core\'s nights in the span are left out, and a Core new to the slot starts on the Core fit\'s night terms', () => {
  const other = new Set(daysBack(E, 30, 26));
  const mapOfDay = (day: string): Record<number, string> => (other.has(day) ? { 1: OTHER_CORE, 2: CORE[2] } : fullMap([1, 2]));
  const w: World = {
    plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: (s, d) => (s === 1 && other.has(d) ? { cn: 1.3, gn: 0.85, en: 380 } : DRIFT) }),
    slots: [1, 2], mapOfDay, mapAsOf: () => fullMap([1, 2]),
  };
  const { table } = judge(w);
  const f1 = table.nightFits?.get(1) as NightFit;
  assert.equal(f1.nights, 23, '28 nights less the 5 under another Core');
  const mine = P.fitNightConstants(nightsOf(w, 1, daysBack(E, 42, 15).filter((d) => !other.has(d))), KC, CAP);
  assert.deepEqual(f1, mine, 'the refit on the remaining nights');
  assert.equal(f1.basis, 'panel-nights');
  if (f1.basis === 'panel-nights') near(f1.en, DRIFT.en, 1e-4, 'the other Core\'s 380 W nights left no trace');
  // A Core swapped into slot 1 nine days ago: 0 of its nights in the span, the Core fit's night terms, the guard off.
  const swapDay = addDaysYmd(E, -9);
  const swapped: World = {
    plant: w.plant, slots: [1, 2],
    mapOfDay: (day) => (day < swapDay ? fullMap([1, 2]) : day === swapDay ? null : { 1: OTHER_CORE, 2: CORE[2] }),
    mapAsOf: () => ({ 1: OTHER_CORE, 2: CORE[2] }),
  };
  const s1 = judge(swapped).table.nightFits?.get(1) as NightFit;
  assert.deepEqual([s1.basis, s1.basis === 'core-fit' ? s1.why : null, s1.kappa, s1.nights], ['core-fit', 'too-few-nights', 0, 0]);
  // A new Core with no Core fit: the overlay is not computed and the check refuses on the constants, as before.
  const noFit: World = { ...swapped, fit: (slot, core) => (core === OTHER_CORE ? { constants: null, days: 0, chargeHours: 0, dayList: [] } : FIT) };
  const nf = judge(noFit);
  assert.deepEqual([nf.table.nightFits?.get(1)?.basis, (nf.table.nightFits?.get(1) as { why?: string }).why], ['core-fit', 'no-core-fit']);
  assert.equal(nf.v.state, 'refused');
  assert.equal(nf.v.reason?.code === 'restart' || nf.v.reason?.code === 'no-constants', true, `${nf.v.reason?.code}`);
});

/* ─── R2 over-read ───────────────────────────────────────────────────────────────────────────────── */

test('★★★ R2 an over-read reaches no input of the refit or the scale: the night fits are identical, and R rises by the over-read', () => {
  const honest: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: () => DRIFT }), slots: [1, 2] };
  const h = judge(honest);
  for (const f of [1.08, 1.25]) {
    // The over-read covers the refit's own span and the judged weeks.
    const over: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: () => DRIFT, over: (_s, d) => (d >= addDaysYmd(E, -40) ? f : 1) }), slots: [1, 2] };
    const o = judge(over);
    assert.deepEqual(fitsOf(o.table), fitsOf(h.table), `×${f}: the night fits, ŝ and κ`);
    near((o.v.checks.ratio as number) / (h.v.checks.ratio as number), f, 2e-4, `×${f}: R`);
    assert.equal(o.v.state, 'refused');
    assert.equal(o.v.reason?.code, 'balance');
  }
});

/** The first evening from `from` refused on the balance (null: none to `to`). */
function firstRefusal(w: World, from: string, to: string): { first: string | null; ratios: Array<[string, number | null]> } {
  const ratios: Array<[string, number | null]> = [];
  let first: string | null = null;
  for (let e = from; e <= to; e = addDaysYmd(e, 1)) {
    const { v } = judge(w, e);
    ratios.push([e, v.checks.ratio]);
    if (first == null && v.state === 'refused' && v.reason?.code === 'balance') first = e;
  }
  return { first, ratios };
}

test('★★★ R2 refused no later than by the same check on current constants: steps, a slow ramp and clear days only, on a plant whose night draw rose and on one whose did not', () => {
  const S = '2026-11-21';
  const LAST = addDaysYmd(S, 20);
  const shapes: Array<[string, (slot: number, day: string) => number]> = [
    ['step ×1.03', (_s, d) => (d >= S ? 1.03 : 1)],
    ['step ×1.05', (_s, d) => (d >= S ? 1.05 : 1)],
    ['step ×1.06', (_s, d) => (d >= S ? 1.06 : 1)],
    ['step ×1.08', (_s, d) => (d >= S ? 1.08 : 1)],
    ['ramp to ×1.10 over 14 days', (_s, d) => (d >= S ? 1 + 0.10 * Math.min(1, (dayIndex(d) - dayIndex(S) + 1) / 14) : 1)],
    ['×1.09 on clear days only', (s, d) => (d >= S && sky(d, s) >= 0.88 ? 1.09 : 1)],
    ['×1.07 on slot 2 only', (s, d) => (d >= S && s === 2 ? 1.07 : 1)],
  ];
  const fmt = (x: string | null): string => x ?? 'never';
  for (const [name, over] of shapes) {
    const current: World = { plant: plant({ from: addDaysYmd(E, -50), to: LAST, charge: () => 3, over }), slots: [1, 2] };
    const drifted: World = { plant: plant({ from: addDaysYmd(E, -50), to: LAST, charge: () => 3, over, night: () => DRIFT }), slots: [1, 2] };
    const a = firstRefusal(current, addDaysYmd(S, 1), addDaysYmd(LAST, 1));
    const b = firstRefusal(drifted, addDaysYmd(S, 1), addDaysYmd(LAST, 1));
    // On current constants the refit IS the Core fit's night terms and ŝ is 1: R is the earlier check's, to rounding.
    for (const [e, r] of a.ratios) {
      if (r == null) continue;
      const days = daysBack(e, 7, 1);
      near(r, myRatio(current, days, [1, 2], () => CORE_NIGHT, () => 0).ratio, 1e-4, `${name} ${e}: R on current constants`);
    }
    const order = (x: string | null): number => (x == null ? Infinity : dayIndex(x));
    assert.ok(order(b.first) <= order(a.first), `${name}: the drifted plant is refused on ${fmt(b.first)}, the current one on ${fmt(a.first)}`);
  }
  // And a sustained step at the line's own size is refused by the 7th night on current constants.
  const r = firstRefusal({ plant: plant({ from: addDaysYmd(E, -50), to: LAST, charge: () => 3, over: (_s, d) => (d >= S ? 1.08 : 1) }), slots: [1, 2] }, addDaysYmd(S, 1), addDaysYmd(LAST, 1));
  assert.ok(r.first != null && dayIndex(r.first) - dayIndex(S) <= 7, `×1.08 refused on ${r.first}`);
});

test('★★★ R2 a %-scale on every percent row does not lower the guarded balance; without the guard it would', () => {
  for (const s of [1.02, 1.05]) {
    for (const charge of [0, 3]) {
      const plain: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => charge }), slots: [1, 2] };
      const scaled: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => charge, pct: { s } }), slots: [1, 2] };
      const a = judge(plain);
      const b = judge(scaled);
      const newest = daysBack(E, 7, 1);
      const wa = P.windowBalance(a.table, newest, [1, 2]);
      const wb = P.windowBalance(b.table, newest, [1, 2]);
      const what = `s ${s}, ${charge} charge hours a night`;
      for (const sl of [1, 2]) near(b.v.checks.nightConstants?.[sl]?.scale, s, 1e-4, `${what}: ŝ slot ${sl}`);
      near(wb.guardedDaylightRatio, wa.guardedDaylightRatio as number, 1e-9, `${what}: the guarded daylight ratio is where it was`);
      assert.ok(wb.ratio >= wa.ratio - 1e-9, `${what}: R ${wb.ratio} vs ${wa.ratio}`);
      assert.ok(wb.ratioUnguarded < wa.ratio - 0.003, `${what}: without the guard R would fall (${wb.ratioUnguarded} vs ${wa.ratio})`);
      // An over-read of 6 % on the scaled plant is refused.
      const over: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => charge, pct: { s }, over: (_x, d) => (d >= addDaysYmd(E, -7) ? 1.06 : 1) }), slots: [1, 2] };
      assert.equal(judge(over).v.reason?.code, 'balance', `${what}: ×1.06`);
    }
  }
  // A daylight that drew the battery down is not corrected (it would lower R): R ≥ the plain one there too.
  const cloudy = (s: number) => plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), pct: { s }, over: () => 1, night: () => CORE_NIGHT, charge: () => 0 });
  const wDim = (s: number): World => {
    const pl = cloudy(s);
    // Re-shade one judged day to a 20 % sky: the battery falls by day.
    for (const sl of [1, 2]) {
      const key = `${sl}|${addDaysYmd(E, -3)}`;
      const hs = pl.get(key) as SlotHour[];
      let shift = 0;
      pl.set(key, hs.map((h) => {
        if (!h.sun) return { ...h, pct0: (h.pct0 as number) + shift, pct1: (h.pct1 as number) + shift };
        const cut = (h.fieldWh as number) * 0.8;
        const p0 = (h.pct0 as number) + shift;
        shift -= (s * cut * 100) / CAP;
        return { ...h, fieldWh: (h.fieldWh as number) - cut, pct0: p0, pct1: (h.pct1 as number) + shift };
      }));
    }
    return { plant: pl, slots: [1, 2] };
  };
  const dimPlain = judge(wDim(1));
  const dimScaled = judge(wDim(1.05));
  const sd = dimScaled.table.days.get(addDaysYmd(E, -3))?.slots.get(1) as SlotDay;
  assert.ok((sd.dEDayWh as number) < 0, 'that day the battery fell in daylight');
  assert.ok((dimScaled.v.checks.ratio as number) >= (dimPlain.v.checks.ratio as number) - 1e-4);
});

/* ─── R3 no Core telemetry; a Core that reports again ────────────────────────────────────────────── */

test('★★★ R3 no Core reading reaches the refit or the scale: stray Core rows at night, and any field, Core or freeze value, leave the night fits unchanged', () => {
  const a: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: () => DRIFT }), slots: [1, 2] };
  const b: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: () => DRIFT, coreAtNight: true }), slots: [1, 2] };
  assert.deepEqual(fitsOf(judge(b).table), fitsOf(judge(a).table));
  const days = daysBack(E, 42, 15);
  const junk = nightsOf(a, 1, days).map((n, i) => ({ ...n, hours: n.hours.map((h) => ({ ...h, fieldWh: h.sun ? 9999 : 3 * i, fieldCovS: 17, coreRawWh: 777 + i, coreCovS: 3600, acInS: 3600, frozen: true })) }));
  assert.deepEqual(P.fitNightConstants(junk, KC, CAP), P.fitNightConstants(nightsOf(a, 1, days), KC, CAP));
  assert.equal(P.fitNightScale(junk, KC, CAP), P.fitNightScale(nightsOf(a, 1, days), KC, CAP));
  // And in the code: the refit's functions name no field, Core or freeze reading.
  const code = src('server/src/panelPvBasis.ts');
  const body = code.slice(code.indexOf('export function nightFitUsable('), code.indexOf('export function withNightFit('));
  assert.ok(body.length > 1000);
  for (const banned of ['fieldWh', 'coreRawWh', 'coreCovS', 'fieldCovS', 'frozen:', 'acInS', '.frozen']) assert.ok(!body.includes(banned), `the refit reads ${banned}`);
});

test('★★★ R3 a Core fit that changes (a Core reporting again) is taken up with no switch: the new day terms, the same panel night terms, ŝ against the new fit; a slot whose Core covers its daylight again leaves the balance', () => {
  const w: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: () => DRIFT }), slots: [1, 2] };
  const before = judge(w);
  const K2: PlantConstants = { ...KC, cd: 1.05, ed: 95, g: 0.9, cn: 1.2, en: 70, days: 52, lastDay: addDaysYmd(E, -1) };
  const after = judge({ ...w, fit: () => ({ constants: K2, days: 52, chargeHours: 99, dayList: [] }) });
  for (const s of [1, 2]) {
    const k = after.table.constantsOf(s, CORE[s])?.constants as PlantConstants;
    assert.deepEqual([k.cd, k.ed, k.g], [K2.cd, K2.ed, K2.g], 'the new day terms');
    const a = before.table.nightFits?.get(s) as NightFit;
    const b = after.table.nightFits?.get(s) as NightFit;
    assert.equal(a.basis, 'panel-nights');
    assert.equal(b.basis, 'panel-nights');
    if (a.basis !== 'panel-nights' || b.basis !== 'panel-nights') continue;
    assert.deepEqual([b.cn, b.gn, b.en, b.nights], [a.cn, a.gn, a.en, a.nights], 'the night terms are the panel\'s own, whatever the Core fit');
    assert.notEqual(b.scale, a.scale, 'ŝ is measured against the fit in force');
    assert.deepEqual(after.v.checks.constants[s], { days: 52, chargeHours: 99 });
  }
  // Slot 1's Core reports its own daylight on E−1: slot 1 takes its Core, slot 2 stays on the panel's reading.
  const back1: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: () => DRIFT, coreDay: (s, d) => s === 1 && d === addDaysYmd(E, -1) }), slots: [1, 2] };
  const j1 = judge(back1);
  assert.deepEqual(j1.v.sources, [{ slot: 1, source: 'core' }, { slot: 2, source: 'panel' }]);
  assert.deepEqual(j1.v.checks.fieldSlots, [2]);
  assert.deepEqual(Object.keys(j1.v.checks.nightConstants ?? {}), ['2']);
  const both = judge({ plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: () => DRIFT, coreDay: (_s, d) => d === addDaysYmd(E, -1) }), slots: [1, 2] });
  assert.equal(both.v.state, 'not-needed');
});

/* ─── R3/R1 through the worker's own reads (analytics/panelBasisInputs.ts) ───────────────────────── */

test('★★★ R3/R1 through the worker\'s reads: a Core era then dark nights that drew more; the kept file holds the Core fit only, a restart reads the same verdict, and a Core that reports again is taken up', async () => {
  const PBI = await import('../src/analytics/panelBasisInputs.js');
  const EB = await import('../src/energyBridge.js');
  const EE = '2026-11-20';
  const FIRST = addDaysYmd(EE, -70);
  const CORE_LAST = addDaysYmd(EE, -47);
  const slots = [1, 2];
  // The site zone keeps no daylight saving: the hour of the site day from a fixed origin.
  const ORIGIN = siteDayStartMs('2026-01-01');
  const sunUp = (ms: number): boolean => { const hod = Math.floor((((ms - ORIGIN) % 86_400_000) + 86_400_000) % 86_400_000 / H); return hod >= 7 && hod < 18; };
  // Raw rows: every value held over its hour (rows each 5 min and one at the hour's last millisecond, so the hour's integral is
  // its value), the percent linear through the hour. Core era: each Core's own pv_total over every hour; then dark.
  type Series = Map<string, Pt[]>;
  const build = (coreBackOn: string | null): Series => {
    const m: Series = new Map();
    const push = (k: string, p: Pt): void => { const a = m.get(k); if (a) a.push(p); else m.set(k, [p]); };
    for (const s of slots) {
      let level = 45;
      for (let day = FIRST; day <= EE; day = addDaysYmd(day, 1)) {
        const d = dayIndex(day);
        const dark = day > CORE_LAST;
        const nt = dark ? DRIFT : CORE_NIGHT;
        const coreOn = !dark || (coreBackOn != null && day >= coreBackOn);
        const t0 = siteDayStartMs(day);
        for (let hod = 0; hod < 24; hod++) {
          const h = t0 + hod * H;
          const sun = sunUp(h) || sunUp(h + H);
          const pv = hod >= 7 && hod <= 17 ? 3000 * Math.sin((Math.PI * (hod - 6)) / 12) * sky(day, s) : 0;
          const charging = !sun && hod >= 1 && hod < 4;
          const inWh = charging ? 1500 + 80 * ((d + hod + s) % 4) : 0;
          const outWh = charging ? 0 : sun ? 1000 + 300 * Math.cos(0.5 * hod + 1.3 * d + s) : 420 + 260 * Math.cos(0.9 * hod + 0.7 * d + s);
          const dE = sun ? pv - (KC.cd * outWh - KC.g * inWh + KC.ed) : -(nt.cn * outWh - nt.gn * inWh + nt.en);
          const p0 = level;
          level += (dE / CAP) * 100;
          const w = charging ? inWh : -outWh;
          for (let k = 0; k < 12; k++) {
            const ts = h + k * 300_000;
            push(`${PANEL}|src${s}_pct`, { ts, value: p0 + ((level - p0) * k) / 12 });
            push(`${PANEL}|src${s}_w`, { ts, value: w });
            push(`${PANEL}|src${s}_pv_w`, { ts, value: pv });
            if (coreOn) push(`${CORE[s]}|pv_total`, { ts, value: pv });
          }
          push(`${PANEL}|src${s}_w`, { ts: h + H - 1, value: w });
          push(`${PANEL}|src${s}_pv_w`, { ts: h + H - 1, value: pv });
          if (coreOn) push(`${CORE[s]}|pv_total`, { ts: h + H - 1, value: pv });
        }
      }
      push(`${PANEL}|src${s}_pct`, { ts: siteDayStartMs(addDaysYmd(EE, 1)), value: level });
    }
    return m;
  };
  const lo = (a: readonly Pt[], x: number): number => { let l = 0; let r = a.length; while (l < r) { const k = (l + r) >>> 1; if (a[k].ts < x) l = k + 1; else r = k; } return l; };
  const range = (m: Series, sn: string, metric: string, a: number, z: number): Pt[] => {
    const arr = m.get(`${sn}|${metric}`) ?? [];
    return arr.slice(lo(arr, a), lo(arr, z + 1));
  };
  const recorder = (m: Series): Recorder => ({
    query: (sn: string, metric: string, a: number, z: number) => range(m, sn, metric, a, z),
    queryMulti: (sn: string, metrics: string[], a: number, z: number) => new Map(metrics.map((k) => [k, range(m, sn, k, a, z)])),
    queryFirstLast: (sn: string, metric: string, a: number, z: number) => { const r = range(m, sn, metric, a, z); return r.length === 0 ? [] : [r[0], r[r.length - 1]]; },
    bridgeLedger: (a: number, z: number) => {
      const rows = [];
      for (let day = FIRST; day <= EE; day = addDaysYmd(day, 1)) {
        const until = siteDayStartMs(day) + 12 * H;
        if (until < a || until >= z) continue;
        for (const s of slots) rows.push({ sn: CORE[s], panelSn: PANEL, slot: s, sinceMs: until - 300_000, untilMs: until, basis: 'measured', pvWh: 0, acOutWh: 0, acInWh: 0, chargeWh: 0, dischargeWh: 0, coveredMs: 300_000 });
      }
      return { rows, watermarkMs: z };
    },
    listLifetimeKeys: () => slots.map((s) => EB.bridgePvSeenKey(PANEL, s)),
  }) as unknown as Recorder;
  const devices = { [PANEL]: { sn: PANEL, housePanel: true, projection: { kind: 'shp2', sources: slots.map((s) => ({ slot: s, sn: CORE[s], isConnected: true, fullCap: CAP })) } } };
  const membership: MembershipHistory = { entries: [{ fp: slots.map((s) => CORE[s]).sort().join(','), atMs: siteDayStartMs(addDaysYmd(EE, -90)), slots: Object.fromEntries(slots.map((s) => [`${PANEL}:${s}`, CORE[s]])) }] };
  const vendorOf = (m: Series): Map<string, number> => {
    const v = new Map<string, number>();
    for (let day = FIRST; day <= EE; day = addDaysYmd(day, 1)) {
      let wh = 0;
      for (let hod = 7; hod <= 17; hod++) for (const s of slots) wh += 3000 * Math.sin((Math.PI * (hod - 6)) / 12) * sky(day, s);
      v.set(day, wh);
    }
    void m;
    return v;
  };
  const keptPath = join(TMP, 'panel-pv-constants.json');
  try {
    PBI.setPanelBasisSunForTesting(sunUp);
    PBI.setPanelBasisMembershipForTesting(membership);
    PBI.setPanelBasisConstantsPathForTesting(keptPath);
    const dark = build(null);
    PBI.setPanelBasisVendorForTesting(vendorOf(dark));
    PBI.resetPanelBasisMemos();
    const a = PBI.panelBasisInputs(devices as never, recorder(dark), EE);
    assert.ok(a != null);
    if (a == null) return;
    const v = a.verdict;
    assert.equal(v.state, 'pass', JSON.stringify(v.reason));
    for (const s of slots) {
      assert.equal(v.checks.nightConstants?.[s]?.basis, 'panel-nights');
      assert.equal(v.checks.nightConstants?.[s]?.nights, 28);
    }
    near(v.checks.nightResidualKwhPerNight, 0, 0.02, 'the dark nights close on their own refit');
    near(v.checks.nightResidualCoreFitKwhPerNight, -2 * 0.1 * 12, 0.03, 'on the Core era\'s night terms they close at 2 slots × 12 night hours × 100 W');
    // On those night terms the same week is refused: R over the newest window from the table\'s own slot-days.
    {
      let truth = 0;
      let est = 0;
      for (const s of slots) {
        let day = 0;
        let night = 0;
        for (const d of daysBack(EE, 7, 1)) {
          const x = a.table.days.get(d)?.slots.get(s) as SlotDay;
          truth += x.truthWh;
          day += x.estDayWh as number;
          night += x.estNightCoreWh as number;
        }
        est += day + Math.min(0, night);
      }
      assert.ok(truth / est > 1.05, `the Core fit\'s night terms read ${truth / est}`);
    }
    // The kept file: the Core fit only (its night terms the Core era's), no night refit and no g_n.
    assert.ok(existsSync(keptPath));
    const kept = readFileSync(keptPath, 'utf8');
    assert.ok(!kept.includes('"gn"'), 'no night refit is kept');
    const fits = (JSON.parse(kept) as { fits: Record<string, { fit: ConstantsFit }> }).fits;
    assert.equal(Object.keys(fits).length, 2);
    for (const f of Object.values(fits)) {
      const k = f.fit.constants as PlantConstants;
      near(k.cn, KC.cn, 1e-3, 'the kept c_n is the Core era\'s');
      near(k.en, KC.en, 1, 'the kept e_n is the Core era\'s');
      near(k.cd, KC.cd, 1e-3, 'c_d');
      assert.equal(f.fit.dayList[f.fit.dayList.length - 1], CORE_LAST);
    }
    // A restart: memos cleared, the kept file read back: the same verdict.
    PBI.resetPanelBasisMemos();
    const b = PBI.panelBasisInputs(devices as never, recorder(dark), EE);
    assert.deepEqual(b?.verdict, v);
    // And the same from the rows alone (the kept file gone).
    rmSync(keptPath);
    PBI.resetPanelBasisMemos();
    assert.deepEqual(PBI.panelBasisInputs(devices as never, recorder(dark), EE)?.verdict, v);
    // The Cores report again from day E: the Core fit refits on its own (its last row moved), the slots take their Cores, and the
    // check is not needed. No option, no flag.
    const back = build(EE);
    PBI.setPanelBasisVendorForTesting(vendorOf(back));
    PBI.resetPanelBasisMemos();
    const E1 = addDaysYmd(EE, 1);
    const c = PBI.panelBasisInputs(devices as never, recorder(back), E1);
    assert.equal(c?.verdict.state, 'not-needed');
    assert.deepEqual(c?.verdict.sources, [{ slot: 1, source: 'core' }, { slot: 2, source: 'core' }]);
    const refit = (JSON.parse(readFileSync(keptPath, 'utf8')) as { fits: Record<string, { fit: ConstantsFit }> }).fits;
    for (const f of Object.values(refit)) assert.equal(f.fit.dayList[f.fit.dayList.length - 1], EE, 'the Core fit now includes the day the Core reported');
  } finally {
    PBI.setPanelBasisSunForTesting(undefined);
    PBI.setPanelBasisMembershipForTesting(undefined);
    PBI.setPanelBasisConstantsPathForTesting(undefined);
    PBI.setPanelBasisVendorForTesting(undefined);
    PBI.resetPanelBasisMemos();
  }
});

/* ─── R4 the guard only raises R; the hold ───────────────────────────────────────────────────────── */

test('★★★ R4 the guard can only raise R: on any night terms and any κ ≥ 0, R ≥ R without it, and R ≥ the guarded daylight ratio ≥ the plain one (seeded)', () => {
  let seed = 20261202;
  const rnd = (): number => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
  const days = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  for (let it = 0; it < 500; it++) {
    const slots = [1, 2, 3].slice(0, 1 + Math.floor(rnd() * 3));
    const kap: Record<number, number> = Object.fromEntries(slots.map((s) => [s, rnd() < 0.3 ? 0 : rnd() * 0.3]));
    const ucDays = new Map<string, UcDay>(days.map((day) => [day, {
      day, map: null, vendorWh: null, fieldAllWh: null, vendorDiffWh: null, vendorOk: true,
      slots: new Map(slots.map((s) => {
        const truthDay = 5_000 + rnd() * 20_000;
        const x = {
          truthWh: truthDay + (rnd() < 0.2 ? rnd() * 50 : 0), truthDaylightWh: truthDay, estDayWh: 4_000 + rnd() * 22_000,
          estNightWh: (rnd() - 0.6) * 4_000, dEDayWh: (rnd() - 0.2) * 9_000, estNightCoreWh: (rnd() - 0.7) * 4_000,
        };
        return [s, x as unknown as SlotDay];
      })),
    }]));
    const t: UcTable = { days: ucDays, mapAsOf: () => null, constantsOf: () => null, capacityKnown: () => true, scaleKappa: (s) => kap[s] ?? 0 };
    const b = P.windowBalance(t, days, slots);
    const tag = `#${it}`;
    if (!Number.isFinite(b.ratio)) continue;
    assert.ok(b.ratio >= b.ratioUnguarded - 1e-12, `${tag} ${b.ratio} < ${b.ratioUnguarded}`);
    assert.ok(b.ratio >= (b.guardedDaylightRatio as number) - 1e-12, `${tag} R ≥ the guarded daylight ratio`);
    assert.ok((b.guardedDaylightRatio as number) >= (b.daylightRatio as number) - 1e-12, `${tag} the guarded daylight ratio ≥ the plain one`);
    // κ = 0 on every slot: the earlier balance exactly.
    const t0: UcTable = { ...t, scaleKappa: () => 0 };
    const b0 = P.windowBalance(t0, days, slots);
    assert.equal(b0.ratio, b0.ratioUnguarded);
    assert.equal(b0.ratio, b.ratioUnguarded);
  }
  // A table without the refit (a fixture) reads κ = 0 and the Core fit's night basis.
  const plainT: UcTable = { days: new Map(), mapAsOf: () => null, constantsOf: () => null, capacityKnown: () => true };
  assert.equal(plainT.scaleKappa, undefined);
});

test('★★★ R4 the hold: one over-read day is refused on every evening whose last 7 windows hold it, and passes the evening after, as before', () => {
  const X = addDaysYmd(E, -20);
  const w: World = { plant: plant({ from: addDaysYmd(E, -60), to: addDaysYmd(E, 5), charge: () => 3, night: () => DRIFT, over: (_s, d) => (d === X ? 1.6 : 1) }), slots: [1, 2] };
  for (let k = 1; k <= 14; k++) {
    const e = addDaysYmd(X, k);
    const { v } = judge(w, e);
    if (k <= 13) {
      assert.equal(v.state, 'refused', `X+${k}`);
      assert.equal(v.reason?.code, 'balance', `X+${k}`);
    } else assert.equal(v.state, 'pass', `X+${k}: the weeks ending on 7 later whole days have all passed`);
  }
});

/* ─── R6 words, log line, ledger strings ─────────────────────────────────────────────────────────── */

test('★★★ R6 the refusal and pass words name the panel\'s nights, their span and each slot\'s scale as computed, in English and Spanish, with no serial', () => {
  const over: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: () => DRIFT, over: (_s, d) => (d >= addDaysYmd(E, -7) ? 1.1 : 1) }), slots: [1, 2] };
  const { v } = judge(over);
  assert.equal(v.reason?.code, 'balance');
  if (v.reason?.code !== 'balance') return;
  const r = v.reason;
  assert.deepEqual([r.nightBasis, r.nightFrom, r.nightTo, r.nightPanelSlots, r.nightCoreSlots], ['panel-nights', addDaysYmd(E, -42), addDaysYmd(E, -15), [1, 2], []]);
  const sc = { 1: v.checks.nightConstants?.[1]?.scale as number, 2: v.checks.nightConstants?.[2]?.scale as number };
  assert.deepEqual(r.scale, sc);
  near(r.ratioUnguarded, myRatio(over, daysBack(E, 7, 1), [1, 2], () => DRIFT, () => 0).ratio, 1e-4, 'the refusing window without the guard');
  const en = SEL.pvBasisReasonText(r, 'en');
  const es = SEL.pvBasisReasonText(r, 'es');
  assert.ok(en.includes(`kWh a night against night constants refitted on the panel's own nights of ${addDaysYmd(E, -42)} to ${addDaysYmd(E, -15)}; the daylight battery energy read at the scale those nights show (slot 1 ${sc[1].toFixed(3)}, slot 2 ${sc[2].toFixed(3)})`), en);
  assert.ok(en.includes(`read ${(v.checks.max7 as number).toFixed(4)} on the week to ${r.windowEnd}, above 1.05`), en);
  assert.ok(es.includes(`frente a constantes nocturnas reajustadas sobre las propias noches del panel del ${addDaysYmd(E, -42)} al ${addDaysYmd(E, -15)}`), es);
  assert.ok(es.includes(`ranura 1 ${sc[1].toFixed(3)}`), es);
  for (const t of [en, es]) assert.ok(!SERIAL_RUN.test(t), t);
  // A reason built before v1.211.0 (no night basis) reads as it did.
  const old = { code: 'balance' as const, windowEnd: '2026-11-30', ratio: 1.059, daylightRatio: 1.0107, nightResidualKwhPerNight: -1.38, threshold: 1.05 };
  assert.ok(SEL.pvBasisReasonText(old, 'en').includes('kWh a night against the measured constants); the readings are not used again'));
  // The pass sentence.
  const honest = judge({ plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: () => DRIFT }), slots: [1, 2] }).v;
  const pass = SEL.panelPvBasisText({ verdict: honest, calScoredDays: 30, admittedDays: 20 }, 'en');
  assert.ok(pass.includes(`on daylight constants measured against each Core's own solar meter and night constants refitted on the panel's own nights of ${addDaysYmd(E, -42)} to ${addDaysYmd(E, -15)}`), pass);
  assert.ok(pass.includes(`reads ${(honest.checks.ratio as number).toFixed(4)} on the week to ${honest.checks.newestFieldDay}`), pass);
  assert.ok(!SERIAL_RUN.test(pass) && !SERIAL_RUN.test(SEL.panelPvBasisText({ verdict: honest, calScoredDays: 30, admittedDays: 20 }, 'es')));
});

test('★★★ R6 mixed and fallback: the words, the log line and the ledger strings say which slot is on which night terms and why', () => {
  // Slot 2 holed on 20 of the span's nights: 8 usable, the Core fit's night terms; slot 1 on its own.
  const span = new Set(daysBack(E, 42, 15).slice(0, 20));
  const w: World = { plant: plant({ from: addDaysYmd(E, -50), to: addDaysYmd(E, -1), charge: () => 3, night: () => DRIFT, hole: (s, d) => s === 2 && span.has(d), over: (_s, d) => (d >= addDaysYmd(E, -7) ? 1.12 : 1) }), slots: [1, 2] };
  const { v } = judge(w);
  assert.equal(v.reason?.code, 'balance');
  if (v.reason?.code !== 'balance') return;
  assert.deepEqual([v.reason.nightBasis, v.reason.nightPanelSlots, v.reason.nightCoreSlots], ['mixed', [1], [2]]);
  assert.deepEqual(Object.keys(v.reason.scale ?? {}), ['1'], 'the guard is on slot 1 only');
  assert.equal(v.checks.nightConstants?.[2]?.kappa, 0);
  assert.equal(v.checks.nightConstants?.[2]?.why, 'too-few-nights');
  const en = SEL.pvBasisReasonText(v.reason, 'en');
  assert.ok(en.includes(`against night constants refitted on the panel's own nights (${v.reason.nightFrom} to ${v.reason.nightTo}) for slot 1 and the measured constants for slot 2`), en);
  const log = SEL.nightTermsLogText(v.checks);
  const c = v.checks;
  assert.ok(log.includes(`daylight alone ${(c.balanceDaylightRatio as number).toFixed(4)} (${(c.guardedDaylightRatio as number).toFixed(4)} at the nights' scale)`), log);
  assert.ok(log.includes(`slot 1 28 nights, slot 2 the Cores' fit (too few nights: 8)`), log);
  assert.ok(log.includes(`${(c.ratioUnguarded as number).toFixed(4)} without the scale guard`), log);
  assert.ok(log.includes(`slot 1 ${(c.nightConstants?.[1]?.scale as number).toFixed(3)}, slot 2 ${(c.nightConstants?.[2]?.scale as number).toFixed(3)} (off)`), log);
  assert.ok(!SERIAL_RUN.test(log));
  const cols = SEL.pvNightLedgerColumns(c);
  assert.equal(cols.pvNightBasis, '1:N,2:C');
  assert.equal(cols.pvUpperScale, `1:${(c.nightConstants?.[1]?.scale as number).toFixed(4)},2:-`);
  // The change key moves with the basis and with each κ.
  const k1 = SEL.nightTermsLogKey(c);
  const k2 = SEL.nightTermsLogKey({ ...c, nightConstants: { ...c.nightConstants, 2: { ...(c.nightConstants?.[2] as NonNullable<typeof c.nightConstants>[number]), basis: 'panel-nights', kappa: 0.02 } } });
  assert.notEqual(k1, k2);
});

test('★★★ R6 the ledger: five columns beside pv_upper_ratio, migrated onto an older ledger, NULL where it is, round-tripped', async () => {
  const idx = src('server/src/index.ts');
  const ext = idx.slice(idx.indexOf('function pvSelectionExtras('), idx.indexOf('\n}\n', idx.indexOf('function pvSelectionExtras(')));
  assert.ok(ext.includes('const upper = v != null && !sel.published ? (v.checks.ratio ?? null) : null;'));
  assert.ok(ext.includes('pvUpperRatio: v != null && !sel.published ? (v.checks.ratio ?? null) : null,'), 'the guard of pv_upper_ratio is the same expression');
  const rec = src('server/src/recorder.ts');
  for (const [col, type] of [['pv_upper_daylight_ratio', 'REAL'], ['pv_upper_night_kwh', 'REAL'], ['pv_night_basis', 'TEXT'], ['pv_upper_unguarded_ratio', 'REAL'], ['pv_upper_scale', 'TEXT']]) {
    assert.ok(rec.includes(`'${col} ${type}'`), `${col} is added to a deployed ledger`);
    assert.ok(rec.includes(`'${col}'`), `${col} is in the column list`);
    assert.ok(idx.includes(`    ${col}: extras.pvSelection?.`), `${col} is written`);
  }
  // An older ledger: the base table as first created, with a row, before any column was added to it.
  const create = /CREATE TABLE IF NOT EXISTS night_charge_ledger \([\s\S]*?\n\s*\);/.exec(rec)?.[0];
  assert.ok(create != null && !create.includes('pv_upper'), 'the base table holds none of the later columns');
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(process.env.DB_PATH as string);
  old.exec(create as string);
  old.prepare('INSERT INTO night_charge_ledger (plan_date, issued_at_ms) VALUES (?, ?)').run('2026-11-30', 1);
  old.close();
  const { createRecorder } = await import('../src/recorder.js');
  const { SnapshotStore } = await import('../src/snapshot.js');
  const r = createRecorder(new SnapshotStore(), () => {});
  try {
    const base = { issued_at_ms: 1, algo_version: '3', posture: 'supervised', objective: 'resilience_cushion', rationale: 'x', confidence_tier: 'forecast', horizon_hours: 30, soc_now_pct: 17, target_soc_pct: 28.4, buy_kwh: 12, required_extra_kwh: 11,
      reserve_floor_pct: 16, cushion_pct: 15, cushion_kwh: 10.4, binding_cap: 'requirement', cushion_shortfall: 0, pool_full_kwh: 92.16 };
    r.recordNightPlan({ ...base, plan_date: '2026-12-03', pv_upper_ratio: 1.029, pv_upper_daylight_ratio: 1.0107, pv_upper_night_kwh: -0.18, pv_night_basis: '1:N,2:N,3:N', pv_upper_unguarded_ratio: 1.0168, pv_upper_scale: '1:1.0269,2:1.0450,3:1.0285' } as never);
    r.recordNightPlan({ ...base, plan_date: '2026-12-04', pv_upper_ratio: null } as never);
    const row = (d: string) => r.readNightLedger(3650).find((x) => x.plan_date === d) as unknown as Record<string, unknown>;
    assert.deepEqual(
      ['pv_upper_ratio', 'pv_upper_daylight_ratio', 'pv_upper_night_kwh', 'pv_night_basis', 'pv_upper_unguarded_ratio', 'pv_upper_scale'].map((k) => row('2026-12-03')[k]),
      [1.029, 1.0107, -0.18, '1:N,2:N,3:N', 1.0168, '1:1.0269,2:1.0450,3:1.0285'],
    );
    for (const k of ['pv_upper_daylight_ratio', 'pv_upper_night_kwh', 'pv_night_basis', 'pv_upper_unguarded_ratio', 'pv_upper_scale']) {
      assert.equal(row('2026-12-04')[k], null, k);
      assert.ok(Object.hasOwn(row('2026-11-30'), k) && row('2026-11-30')[k] === null, `${k}: the older row reads NULL`);
    }
  } finally {
    (r as unknown as { close?: () => void }).close?.();
  }
});

/* ─── R5 the 1.210.3 planned session rebuild is gone ─────────────────────────────────────────────── */

test('★★★ R5 the planned session rebuild is gone: no module, scheduler, write counter, tick or claim; the self-heal\'s rebuild is the 1.210.2 one', () => {
  assert.ok(!existsSync(resolve(ROOT, 'server/src/plannedSessionRebuild.ts')));
  assert.ok(!existsSync(resolve(ROOT, 'server/test/plannedSessionRebuild.test.ts')));
  assert.ok(!existsSync(resolve(ROOT, 'server/test/mqttPlannedReconnectIndependent.test.ts')));
  const idx = src('server/src/index.ts');
  for (const gone of ['plannedSessionRebuild', 'PlannedRebuildScheduler', 'plannedRebuild', 'plannedEveningSpan', 'mqttSessionOpenedAtMs', 'mqttSessionClient', 'deviceWriteActivity', 'blindRemediationPhase', 'tariffWindowNear', 'nightChargeHold', 'panelForceChargeOn', 'plannedHourStart']) {
    assert.ok(!idx.includes(gone), `index.ts still names ${gone}`);
  }
  assert.equal((idx.match(/tariffModelFromEnv\(\)/g) ?? []).length, 14, 'the thirteen call sites (v1.228.0: the daytime evening, and the night it leaves without a charge) and the schedule\'s default');
  const fn = idx.slice(idx.indexOf('function rebuildMqttSession(): void {'), idx.indexOf('\n}\n', idx.indexOf('function rebuildMqttSession(): void {')));
  assert.equal(fn, [
    'function rebuildMqttSession(): void {',
    '  try { stopMqtt?.(); } catch (e: any) {',
    '    app.log.warn(`self-heal: old MQTT stop threw (continuing): ${e?.message ?? e}`);',
    '  }',
    '  stopMqtt = null;',
    '  void startMqttWithRetry();',
  ].join('\n'));
  const cmd = src('server/src/ecoflow/commands.ts');
  for (const gone of ['writesInFlight', 'lastWriteEndedAtMs', 'deviceWriteActivity', 'runCommandCounted']) assert.ok(!cmd.includes(gone), `commands.ts: ${gone}`);
  assert.ok(cmd.includes('async function runCommand(action: string, req: CommandRequest): Promise<CommandResult> {\n  const t0 = Date.now();'));
  assert.ok(!src('server/src/blindRemediation.ts').includes('export function blindRemediationPhase'));
  for (const rel of ['README.md', 'ecoflow_panel/DOCS.md', 'docs/reference/02-1-cloud-protocol-and-snapshot.md', 'docs/reference/02-2-home-assistant-wiring.md', 'docs/reference/README.md']) {
    const t = src(rel);
    assert.ok(!/planned (daily )?(session )?rebuild|PlannedRebuild|plannedSessionRebuild|renewed once a day/i.test(t), `${rel} still claims the planned rebuild`);
  }
  // v1.212.0 — the 1.211.0 entry is no longer the newest one: it is found by its heading (in the changelog, or in the archive once
  // it is rolled there), and the add-on's version is 1.211.0 or later.
  const entry = `\n${src('ecoflow_panel/CHANGELOG.md')}\n${src('ecoflow_panel/CHANGELOG-ARCHIVE.md')}`.split('\n## ').find((e) => e.startsWith('1.211.0\n'));
  assert.ok(entry != null, 'the 1.211.0 entry');
  assert.ok(entry.includes('The planned daily rebuild is removed'));
  const version = /^version: "(\d+)\.(\d+)\.(\d+)"$/m.exec(src('ecoflow_panel/config.yaml'));
  assert.ok(version != null && (Number(version[1]) > 1 || (Number(version[1]) === 1 && Number(version[2]) >= 211)), 'the release that removed it, or a later one');
});
