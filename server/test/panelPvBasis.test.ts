/**
 * v1.204.0 — panelPvBasis.ts on synthetic rows: the resolver (one source per slot-hour, never 0 W in a
 * daylight gap), the freeze detector, G11's charge proof, G3, the constants' fit, the balance window's
 * night clip, the map of record, admission. The recorded plant is replayed in panelPvBasisRecord.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOUR_COVER_MIN_S, UC_THRESHOLD, CONSTANTS_MIN_DAYS,
  acInSeconds, bridgeVerified, buildSlotDay, buildSlotHours, buildUcDay, chargeProofAt, fitPlantConstants, freezeSpans,
  hourEstimateWh, resolveSlotHour, siteHourStarts, slotDaySource, slotMapOfDay, slotMapOfRecord, windowBalance,
  admittedSlotDays, assembleUcTable, upperCheck,
  NIGHT_FIT_LAG_DAYS, NIGHT_FIT_WINDOW_DAYS, NIGHT_FIT_MIN_NIGHTS, NIGHT_FIT_FROZEN_NET_FRAC, UC_TABLE_DAYS,
  fitNightConstants, fitNightScale, nightFitSpan, nightFitUsable, ucTableDays, withNightFit,
  type ConstantsFit, type NightDay, type PlantConstants, type Pt, type SlotDay, type SlotHour, type SlotSeries, type UcDay, type UcReason, type UcSources, type UcTable,
} from '../src/panelPvBasis.js';
import { addDaysYmd, siteDayStartMs } from '../src/siteTime.js';
import type { MembershipHistory } from '../src/membershipHistory.js';
import { recordSources } from './fixtures/panelPvRecordFixtures.js';

const H = 3_600_000;
const DAY = '2026-11-02';
const T0 = siteDayStartMs(DAY);
const noonSun = (ms: number): boolean => { const h = ((ms - T0) / H) % 24; return h >= 7 && h < 17.5; };

const hour = (o: Partial<SlotHour> = {}): SlotHour => ({
  startMs: T0 + 12 * H, sun: true, pct0: 50, pct1: 52, outWh: 400, inWh: 0, acInS: 0,
  fieldWh: 2000, fieldCovS: 3600, frozen: false, coreRawWh: 0, coreCovS: 0, ...o,
});
const ctx = { g3: true, provedUnderCharge: false, admitted: true };

test('★★★ resolver: the Core wins with 3,500 s of its own pv_total and loses at 3,499 to a complete field hour', () => {
  const at = (cov: number) => resolveSlotHour(hour({ coreRawWh: 1900 * cov / 3600, coreCovS: cov }), ctx);
  assert.deepEqual(at(HOUR_COVER_MIN_S).source, 'core');
  assert.ok(Math.abs((at(HOUR_COVER_MIN_S).w as number) - 1900) < 1e-9, 'the Core hour is its mean over the covered part');
  assert.deepEqual(at(HOUR_COVER_MIN_S - 1), { source: 'field', w: 2000 });
});

test('★★★ resolver: a partial Core hour only without a field hour; a daylight gap is a gap, never 0 W', () => {
  assert.equal(resolveSlotHour(hour({ coreRawWh: 500, coreCovS: 1800 }), ctx).source, 'field');
  assert.deepEqual(resolveSlotHour(hour({ coreRawWh: 500, coreCovS: 1800, fieldWh: null, fieldCovS: 1200 }), ctx), { source: 'core-partial', w: 1000 });
  assert.deepEqual(resolveSlotHour(hour({ fieldWh: null, fieldCovS: 3499 }), ctx), { source: 'gap', w: null });
  assert.deepEqual(resolveSlotHour(hour(), { ...ctx, admitted: false }), { source: 'gap', w: null }, 'an unadmitted field day is a gap for the planning model');
  assert.deepEqual(resolveSlotHour(hour(), { ...ctx, g3: false }), { source: 'gap', w: null }, 'G3');
  assert.deepEqual(resolveSlotHour(hour({ frozen: true }), ctx), { source: 'gap', w: null }, 'a frozen daylight hour');
});

test('★★ resolver: night hours take the field as read', () => {
  assert.deepEqual(resolveSlotHour(hour({ sun: false, fieldWh: 0 }), ctx), { source: 'field', w: 0 });
  assert.deepEqual(resolveSlotHour(hour({ sun: false, fieldWh: 15 }), ctx), { source: 'field', w: 15 });
});

test('★★★ G11: an AC-in daylight hour is a gap before the slot is proved under charge, the field after', () => {
  const h = hour({ acInS: 61 });
  assert.equal(resolveSlotHour(h, ctx).source, 'gap');
  assert.equal(resolveSlotHour(h, { ...ctx, provedUnderCharge: true }).source, 'field');
  assert.equal(resolveSlotHour(hour({ acInS: 60 }), ctx).source, 'field', 'at most 60 s is not a charge hour');
  assert.equal(resolveSlotHour(hour({ acInS: 3000, sun: false, fieldWh: 0 }), ctx).source, 'field', 'G11 is a daylight rule');
  // The meter's AC in, seconds: rows above 25 W held until the next row.
  const pts: Pt[] = [{ ts: T0, value: 0 }, { ts: T0 + 100_000, value: 30 }, { ts: T0 + 400_000, value: 10 }, { ts: T0 + 1_400_000, value: 2000 }];
  assert.equal(acInSeconds(pts, T0, T0 + H), 300);
});

test('★★★ G11 proof: ≥ 30 min at ≥ 1 kW AC in, at night, with the field ≤ 20 W throughout', () => {
  const night = () => false;
  const run = (minutes: number, kw: number, fieldW: number, sun: (ms: number) => boolean = night): number | null => {
    const w: Pt[] = [];
    const f: Pt[] = [];
    for (let m = 0; m <= minutes; m += 5) { w.push({ ts: T0 + m * 60_000, value: kw * 1000 }); f.push({ ts: T0 + m * 60_000, value: fieldW }); }
    return chargeProofAt(w, f, sun);
  };
  assert.equal(run(30, 1.2, 0), T0 + 30 * 60_000);
  assert.equal(run(25, 1.2, 0), null, 'under 30 min');
  assert.equal(run(40, 0.9, 0), null, 'under 1 kW');
  assert.equal(run(40, 1.2, 35), null, 'the field read the charge');
  assert.equal(run(40, 1.2, 0, () => true), null, 'in daylight');
});

test('★★★ the freeze detector: 2,400 W restated every 300 s for 3 h is a gap from its second restatement; one restatement is not', () => {
  const sun = () => true;
  const rows: Pt[] = [];
  for (let k = 0; k <= 36; k++) rows.push({ ts: T0 + 9 * H + k * 300_000, value: 2400 });
  const spans = freezeSpans(rows, sun);
  assert.deepEqual(spans, [{ fromMs: T0 + 9 * H, toMs: T0 + 12 * H }]);
  assert.deepEqual(freezeSpans(rows.slice(0, 2), sun), [], 'one restatement pair');
  assert.deepEqual(freezeSpans(rows.slice(0, 3), sun), [{ fromMs: T0 + 9 * H, toMs: T0 + 9 * H + 600_000 }], 'the 10th minute');
  // A live field (it moves by ≥ 0.5 W), a dark one (≤ 50 W) and night rows are not frozen.
  assert.deepEqual(freezeSpans(rows.map((p, i) => ({ ...p, value: 2400 + (i % 2) })), sun), []);
  assert.deepEqual(freezeSpans(rows.map((p) => ({ ...p, value: 40 })), sun), []);
  assert.deepEqual(freezeSpans(rows, () => false), []);
  // In the hour table the frozen hours are gaps, on either MPPT field.
  const series = { pct: [{ ts: T0 - 60_000, value: 50 }], srcW: [], field: rows.map((p) => ({ ...p })), hv: rows, lv: [] };
  const hs = buildSlotHours([T0 + 9 * H, T0 + 10 * H, T0 + 12 * H, T0 + 13 * H], series, () => null, sun);
  assert.deepEqual(hs.map((h) => h.frozen), [true, true, true, false]);
  assert.equal(resolveSlotHour({ ...hs[0], fieldWh: 2400 }, ctx).source, 'gap');
});

test('★★★ G3: ≥ 80 % of the slot-day\'s daylight bridge windows measured for THAT day\'s Core, and the field trusted', () => {
  const rows = (measured: number, other: number, n: number) => [
    ...Array.from({ length: measured }, () => ({ sn: 'C2', panelSn: 'P', slot: 2, basis: 'measured' })),
    ...Array.from({ length: other }, () => ({ sn: 'C9', panelSn: 'P', slot: 2, basis: 'measured' })),
    ...Array.from({ length: n - measured - other }, () => ({ sn: 'C2', panelSn: 'P', slot: 2, basis: 'inferred' })),
    ...Array.from({ length: 50 }, () => ({ sn: 'C2', panelSn: 'P', slot: 2, basis: 'night' })),
  ];
  assert.equal(bridgeVerified(rows(80, 0, 100), 'P', 2, 'C2', true).g3, true);
  assert.equal(bridgeVerified(rows(79, 0, 100), 'P', 2, 'C2', true).g3, false, '0.79');
  assert.equal(bridgeVerified(rows(0, 100, 100), 'P', 2, 'C2', true).g3, false, 'windows booked for another Core');
  assert.equal(bridgeVerified(rows(100, 0, 100), 'P', 2, 'C2', false).g3, false, 'the field not trusted now');
  assert.equal(bridgeVerified(rows(100, 0, 100), 'P', 2, null, true).g3, false, 'no Core the record vouches for');
});

test('★★★ one Core per slot-day from the record: a swap day is off-roster; the map of record is the entry in force at the end of E−1', () => {
  const h: MembershipHistory = { entries: [
    { fp: 'A,B', atMs: siteDayStartMs('2026-10-01'), slots: { 'P:1': 'A', 'P:2': 'B' } },
    { fp: 'A,C', atMs: siteDayStartMs('2026-10-10') + 5 * H, slots: { 'P:1': 'A', 'P:2': 'C' } },
  ] };
  assert.deepEqual(slotMapOfDay(h, 'P', '2026-10-09'), { 1: 'A', 2: 'B' });
  assert.equal(slotMapOfDay(h, 'P', '2026-10-10'), null, 'the swap day');
  assert.deepEqual(slotMapOfDay(h, 'P', '2026-10-11'), { 1: 'A', 2: 'C' });
  assert.equal(slotMapOfDay(h, 'P', '2026-09-30'), null, 'before the record');
  assert.deepEqual(slotMapOfRecord(h, 'P', '2026-10-10'), { 1: 'A', 2: 'B' });
  assert.deepEqual(slotMapOfRecord(h, 'P', '2026-10-11'), { 1: 'A', 2: 'C' });
  // A flicker (a membership held under 15 min) is folded away: not a change.
  const f: MembershipHistory = { entries: [
    ...h.entries.slice(0, 1),
    { fp: 'A', atMs: siteDayStartMs('2026-10-05') + 3 * H, slots: { 'P:1': 'A' } },
    { fp: 'A,B', atMs: siteDayStartMs('2026-10-05') + 3 * H + 60_000, slots: { 'P:1': 'A', 'P:2': 'B' } },
  ] };
  assert.deepEqual(slotMapOfDay(f, 'P', '2026-10-05'), { 1: 'A', 2: 'B' });
  assert.deepEqual(slotMapOfRecord(f, 'P', '2026-10-06'), { 1: 'A', 2: 'B' });
});

/** Synthetic days of one slot whose constants are known: pv in daylight, a night charge, the percent
 *  following est = ΔE + c·O − g·I + e exactly (fractional percent). */
function syntheticDays(n: number, k: PlantConstants, chargeHoursPerNight: number, capWh = 30_720): Array<{ day: string; hours: SlotHour[] }> {
  const out: Array<{ day: string; hours: SlotHour[] }> = [];
  let pct = 40;
  for (let d = 0; d < n; d++) {
    const day = new Date(Date.UTC(2026, 7, 21 + d)).toISOString().slice(0, 10);
    const hours: SlotHour[] = [];
    for (const startMs of siteHourStarts(day)) {
      const hod = Math.round(((startMs - siteDayStartMs(day)) / H));
      const sun = hod >= 7 && hod <= 17;
      const pv = sun ? 3000 * Math.sin(Math.PI * (hod - 6) / 12) * (1 + 0.1 * Math.sin(d)) : 0;
      const out_ = 600 + 400 * Math.cos(hod + d) + (sun ? 200 : 0);
      const inn = !sun && hod >= 0 && hod < chargeHoursPerNight ? 1500 + 100 * (d % 3) : 0;
      const dE = pv - (sun ? k.cd : k.cn) * out_ + k.g * inn - (sun ? k.ed : k.en);
      const pct1 = pct + (dE / capWh) * 100;
      hours.push({ startMs, sun, pct0: pct, pct1, outWh: out_, inWh: inn, acInS: 0, fieldWh: pv, fieldCovS: 3600, frozen: false, coreRawWh: pv, coreCovS: 3600 });
      pct = pct1;
    }
    out.push({ day, hours });
  }
  return out;
}
const K: PlantConstants = { cd: 1.07, cn: 1.1, g: 0.92, ed: 80, en: 55, days: 0, firstDay: '', lastDay: '', chargeHours: 0, capacityWh: 30_720 };

test('★★★ the constants: recovered from rows that follow them; none below 21 days or 20 charge hours, or without a capacity', () => {
  const fit = fitPlantConstants(syntheticDays(25, K, 2), 30_720);
  const c = fit.constants!;
  assert.equal(fit.days, 25);
  assert.equal(fit.chargeHours, 50);
  for (const [a, b] of [[c.cd, K.cd], [c.cn, K.cn], [c.g, K.g], [c.ed, K.ed], [c.en, K.en]]) assert.ok(Math.abs(a - b) < 1e-6, `${a} vs ${b}`);
  assert.equal(fitPlantConstants(syntheticDays(CONSTANTS_MIN_DAYS - 1, K, 2), 30_720).constants, null, '20 days');
  assert.equal(fitPlantConstants(syntheticDays(25, K, 0), 30_720).constants, null, 'no night charge: g is not measured');
  const few = fitPlantConstants(syntheticDays(25, K, 2).map((d, i) => (i < 15 ? { ...d, hours: d.hours.map((h) => ({ ...h, inWh: 0 })) } : d)), 30_720);
  assert.equal(few.chargeHours, 20);
  assert.ok(few.constants != null, 'exactly 20 charge hours');
  const fewer = fitPlantConstants(syntheticDays(25, K, 2).map((d, i) => (i < 16 ? { ...d, hours: d.hours.map((h) => ({ ...h, inWh: 0 })) } : d)), 30_720);
  assert.equal(fewer.chargeHours, 18);
  assert.equal(fewer.constants, null, '18 charge hours: g is measured on too few (the fit would solve)');
  assert.equal(fitPlantConstants(syntheticDays(25, K, 2), null).constants, null, 'no capacity');
  // A day missing the Core's own meter in one hour is not a fit day.
  const days = syntheticDays(22, K, 2);
  days[3].hours[12] = { ...days[3].hours[12], coreCovS: 3000 };
  assert.equal(fitPlantConstants(days, 30_720).days, 21);
  // The estimate closes the balance on those rows: est − truth = 0.
  for (const h of days[5].hours) assert.ok(Math.abs((hourEstimateWh(h, K, 30_720) as number) - (h.sun ? h.coreRawWh : 0)) < 1e-6);
});

test('★★★ the balance window: a positive night total is clipped, a negative one kept (the nights may only lower the estimate)', () => {
  const mk = (estDay: number, estNight: number, truth: number) => ({ estDayWh: estDay, estNightWh: estNight, truthWh: truth, truthDaylightWh: truth });
  const table = (night: number): UcTable => ({
    days: new Map(['a', 'b'].map((d) => [d, { day: d, map: { 1: 'C' }, slots: new Map([[1, mk(10_000, night, 10_000) as never]]), vendorWh: null, fieldAllWh: null, vendorDiffWh: null, vendorOk: true }])),
    mapAsOf: () => ({ 1: 'C' }), constantsOf: () => null, capacityKnown: () => true,
  });
  assert.equal(windowBalance(table(+500), ['a', 'b'], [1]).ratio, 1, 'a positive night total is clipped to 0');
  assert.equal(windowBalance(table(-500), ['a', 'b'], [1]).ratio, 20_000 / 19_000, 'a negative one lowers the estimate');
  assert.equal(windowBalance(table(-500), ['a', 'b'], [1]).nightResidualKwhPerNight, -0.5);
  assert.equal(windowBalance(table(+500), ['a', 'b'], [1]).daylightRatio, 1);
});

test('★★ a slot-day: complete only when every hour resolves with the slot\'s percent and meter; the source of its daylight', () => {
  const hours = siteHourStarts(DAY).map((startMs) => hour({ startMs, sun: noonSun(startMs) || noonSun(startMs + H), fieldWh: noonSun(startMs) ? 2000 : 0 }));
  const ok = buildSlotDay(1, DAY, hours, { core: 'C', g3: true, provedUnderCharge: false, constants: K, capacityWh: 30_720 });
  assert.equal(ok.complete, true);
  assert.equal(slotDaySource(ok), 'panel');
  const gap = buildSlotDay(1, DAY, hours.map((h, i) => (i === 12 ? { ...h, fieldWh: null, fieldCovS: 3000 } : h)), { core: 'C', g3: true, provedUnderCharge: false, constants: K, capacityWh: 30_720 });
  assert.equal(gap.complete, false);
  assert.deepEqual(gap.incomplete, { startMs: hours[12].startMs, cause: 'coverage' });
  assert.equal(gap.estDayWh, null, 'no estimate on an incomplete day');
  const core = buildSlotDay(1, DAY, hours.map((h) => ({ ...h, coreRawWh: h.fieldWh as number, coreCovS: 3600 })), { core: 'C', g3: false, provedUnderCharge: false, constants: K, capacityWh: 30_720 });
  assert.equal(core.complete, true, 'its Core resolves every hour');
  assert.equal(slotDaySource(core), 'core');
  const night = buildSlotDay(1, DAY, hours.map((h, i) => (i === 2 ? { ...h, fieldWh: 35 } : h)), { core: 'C', g3: true, provedUnderCharge: false, constants: K, capacityWh: 30_720 });
  assert.deepEqual(night.nightMax, { w: 35, startMs: hours[2].startMs, acInWh: 0 });
  // G6 sums every slot's field (M4), whatever source the resolver chose; absent with a field gap.
  const d = buildUcDay(DAY, { 1: 'C', 2: 'D' }, new Map([[1, ok], [2, core]]), (ok.fieldAllWh as number) * 2);
  assert.equal(d.vendorOk, true);
  assert.equal(buildUcDay(DAY, { 1: 'C', 2: 'D' }, new Map([[1, ok], [2, gap]]), 1).vendorOk, null, 'not evaluable: never a pass');
  assert.equal(buildUcDay(DAY, { 1: 'C' }, new Map([[1, ok]]), null).vendorOk, null, 'no vendor row: never a pass');
});

test('★★★ admission: an unjudged day, day E and later never enter; a day in a failed window never enters', () => {
  // On the record (fixtures): as of 10-27 there are 6 field days and no judged window — none admitted.
  const as = (E: string, o = {}) => { const { table } = assembleUcTable(recordSources(E, o), E); return admittedSlotDays(table, E); };
  for (const days of as('2026-10-27').values()) assert.equal(days.size, 0);
  const at28 = as('2026-10-28');
  for (const days of at28.values()) {
    assert.deepEqual([...days].sort(), ['2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23', '2026-10-25', '2026-10-26', '2026-10-27']);
    for (const d of days) assert.ok(d < '2026-10-28', 'day E never enters');
  }
  // A ×1.25 burst from 10-30. v1.211.0: with the night terms refitted on the panel's own nights, the window to
  // 10-31 (one faulted field day in seven) reads 1.0404 on 11-01, under the line, and admits 10-31; the window to
  // 11-01 is refused (1.0615) on 11-02, and no faulted day is admitted from then: E's table re-judges the older window.
  assert.ok([...as('2026-11-01', { fault: { scale: 1.25, fromDay: '2026-10-30' } }).get(1)!].includes('2026-10-31'));
  for (const E of ['2026-11-02', '2026-11-03', '2026-11-05']) {
    for (const days of as(E, { fault: { scale: 1.25, fromDay: '2026-10-30' } }).values()) {
      for (const d of days) assert.ok(d < '2026-10-30' || d > '2026-11-30', `${E}: ${d} is faulted`);
    }
  }
});

test('★★★ (owner) the line is strict AT 1.05 ITSELF (the constant, no test threshold): one window of 7 field days whose solar is 105,000 Wh on an estimate of 100,000 Wh reads exactly 1.05 and passes, and its days are admitted; 10 Wh more reads 1.0501, is refused "above 1.05", and no day of it is admitted', () => {
  const E = '2026-11-08';
  const days = [7, 6, 5, 4, 3, 2, 1].map((k) => addDaysYmd(E, -k));
  const EST = [14_000, 14_000, 14_000, 14_000, 14_000, 15_000, 15_000];
  assert.equal(EST.reduce((a, b) => a + b, 0), 100_000);
  /** Whole watt-hours, so every sum is exact and the ratio is the one double nearest 1.05: the literal the constant is. */
  const table = (extraWh: number): UcTable => {
    const slotDay = (day: string, i: number): SlotDay => {
      const truthWh = 15_000 + (i === 6 ? extraWh : 0);
      return {
        slot: 1, day, core: 'C', hours: 24, daylightHours: 10, g3: true, complete: true, incomplete: null, fieldDaylightHours: 10, coreDaylightHours: 0,
        truthWh, truthDaylightWh: truthWh, estDayWh: EST[i], estNightWh: 0, nightMax: null, frozenHours: 0, acChargeHours: 0, unprovedAcChargeHours: 0,
        fieldAllWh: truthWh, overlap: { hours: 0, fieldWh: 0, coreWh: 0 },
      };
    };
    const ucDays = new Map<string, UcDay>(days.map((day, i) => {
      const x = slotDay(day, i);
      return [day, { day, map: { 1: 'C' }, slots: new Map([[1, x]]), vendorWh: x.truthWh, fieldAllWh: x.truthWh, vendorDiffWh: 0, vendorOk: true }];
    }));
    const fit: ConstantsFit = { constants: K, days: 51, chargeHours: 97, dayList: [] };
    return { days: ucDays, mapAsOf: () => ({ 1: 'C' }), constantsOf: () => fit, capacityKnown: () => true };
  };
  assert.equal(table(0).threshold, undefined, 'no test threshold: the verdict reads UC_THRESHOLD');
  assert.equal(windowBalance(table(0), days, [1]).ratio, UC_THRESHOLD, 'exactly the line, not a rounding of it');
  const at = upperCheck(table(0), E);
  assert.deepEqual([at.state, at.reason, at.checks.threshold, at.checks.ratio, at.checks.max7, at.checks.blindBandPct, at.checks.fieldDays], ['pass', null, 1.05, 1.05, 1.05, 0, 7]);
  assert.deepEqual([...admittedSlotDays(table(0), E).get(1)!].sort(), days, 'a window at the line admits its days');
  const over = upperCheck(table(10), E);
  assert.equal(over.state, 'refused');
  // v1.211.0: the reason also names the night basis (a table with no night fit reads the Core fit's, guard off).
  // v1.212.0: and the week's line with its energy figures. One slot for 7 days is 4.41 kWh of allowance, under 5 % of
  // this week's 100 kWh, so the line here is still 1.05 and the verdict is the one above.
  assert.deepEqual(over.reason, {
    code: 'balance', windowEnd: days[6], ratio: 1.0501, daylightRatio: 1.0501, nightResidualKwhPerNight: 0, threshold: 1.05,
    ratioUnguarded: 1.0501, nightBasis: 'core-fit', nightPanelSlots: [], nightCoreSlots: [1], nightFrom: null, nightTo: null, scale: {},
    line: 1.05, lowSolar: false, excessKwh: 5.01, allowedKwh: 5, estimateKwh: 100, lineUnguarded: 1.05,
  });
  assert.equal(admittedSlotDays(table(10), E).get(1)!.size, 0, 'a window above the line admits none of its days');
  // One watt-hour under: passes (the line is an upper bound only).
  assert.equal(upperCheck(table(-1), E).state, 'pass');
});

test('★★ the threshold is the code constant 1.05 (not an option), and the module reads no owner option', () => {
  // v1.207.1 — 1.04 until then. The week to 2026-11-15 read 1.0410 (1.0069 on daylight hours alone), the first refusal
  // since v1.204.0, with one Core out of the panel's pool on its last day (from 2026-11-14 23:35); the week to 2026-11-16 read 1.0307.
  assert.equal(UC_THRESHOLD, 1.05);
  const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/panelPvBasis.ts'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  for (const banned of ['config.js', 'limits.js', 'option(', 'process.env', 'RUNWAY_', 'DISPATCH_', 'runwayDrainW', 'runwayPoolOverheadW', 'analytics']) {
    assert.ok(!code.includes(banned), `panelPvBasis.ts reads ${banned}`);
  }
  // And so the verdict on the record does not move with an option: the same at any RUNWAY_POOL_OVERHEAD_FLOOR_W.
  const E = '2026-11-05';
  const { table } = assembleUcTable(recordSources(E), E);
  const before = upperCheck(table, E);
  const prev = process.env.RUNWAY_POOL_OVERHEAD_FLOOR_W;
  try {
    for (const w of ['0', '270', '400', '1500']) {
      process.env.RUNWAY_POOL_OVERHEAD_FLOOR_W = w;
      const { table: t } = assembleUcTable(recordSources(E), E);
      assert.deepEqual(upperCheck(t, E), before);
    }
  } finally {
    if (prev === undefined) delete process.env.RUNWAY_POOL_OVERHEAD_FLOOR_W; else process.env.RUNWAY_POOL_OVERHEAD_FLOOR_W = prev;
  }
});

/* ─── v1.211.0: the night refit and the %-scale guard, on made-up plants (no recorded data) ──────────────────────────── */

const CAP = 30_720;
const PANEL = 'PANEL0000000001';
const CORE_A = 'CORE000000000001';
const CORE_B = 'CORE000000000002';
/** The made-up plant's Core fit: its day terms make every daylight estimate the true solar; its night terms are the baseline. */
const KC: PlantConstants = { cd: 1.07, cn: 1.1, g: 0.92, ed: 80, en: 55, days: 60, firstDay: '2026-08-01', lastDay: '2026-09-29', chargeHours: 40, capacityWh: CAP };
const KFIT: ConstantsFit = { constants: KC, days: 60, chargeHours: 40, dayList: [] };

interface Plant {
  /** The plant's true night terms (default the Core fit's). */
  night?: { cn: number; g: number; en: number };
  /** Every percent row read as 50 + s·(v − 50): a %-to-Wh scale s. */
  s?: number;
  /** Night hours with AC in (hours 1..n of the day). */
  chargeHours?: number;
  /** Extra night draw over the day's night, Wh, by day. */
  extraNightWh?: (day: string) => number;
  /** The daylight field reads ×f, by day (an over-read). */
  over?: (day: string) => number;
  /** The Core in slot 1, by day. */
  coreOf?: (day: string) => string;
  /** A night hour without its meter, by day (that night is skipped whole). */
  meterGap?: (day: string) => boolean;
}

const dayNo = (day: string): number => Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse('2026-01-01T00:00:00Z')) / 86_400_000);
const hodOf = (day: string, ms: number): number => (ms - siteDayStartMs(day)) / H;

/** One made-up site day of slot 1: daylight hours 7..17, the field reading the true solar and the battery following the Core fit's
 *  day terms; night hours following −ΔE = c_n·O − g·I + e_n (+ the extra draw); a fractional percent from 50 each morning. */
function plantHours(day: string, p: Plant = {}): SlotHour[] {
  const d = dayNo(day);
  const t = p.night ?? KC;
  const s = p.s ?? 1;
  const extra = (p.extraNightWh?.(day) ?? 0) / 13;
  const f = p.over?.(day) ?? 1;
  let v = 50;
  return siteHourStarts(day).map((startMs) => {
    const hod = Math.round(hodOf(day, startMs));
    const sun = hod >= 7 && hod <= 17;
    const pv = sun ? 2000 * Math.sin((Math.PI * (hod - 6)) / 12) * (1 + 0.1 * Math.sin(d)) : 0;
    const outWh = sun ? 700 + 150 * Math.cos(hod + d) : 450 + 120 * Math.cos(1.3 * hod + 0.7 * d);
    const inWh = !sun && hod >= 1 && hod <= (p.chargeHours ?? 0) ? 1200 + 150 * Math.sin(d + hod) : 0;
    const dE = sun ? pv - KC.cd * outWh - KC.ed : -(t.cn * outWh - t.g * inWh + t.en + extra);
    const v1 = v + (dE / CAP) * 100;
    const h: SlotHour = {
      startMs, sun, pct0: 50 + s * (v - 50), pct1: 50 + s * (v1 - 50), outWh: p.meterGap?.(day) && hod === 2 ? null : outWh, inWh, acInS: 0,
      fieldWh: pv * f, fieldCovS: 3600, frozen: false, coreRawWh: 0, coreCovS: 0,
    };
    v = v1;
    return h;
  });
}

/** n made-up nights (whole site days) from `from`. */
const nightDays = (n: number, p: Plant = {}, from = '2026-09-01'): NightDay[] =>
  Array.from({ length: n }, (_, i) => { const day = addDaysYmd(from, i); return { day, hours: plantHours(day, p) }; });

type PlantSrc = Plant & { fit?: (core: string) => ConstantsFit | null; hoursOf?: (day: string) => readonly SlotHour[] };

/** The sources of a made-up one-slot plant as of E (the table's 44 days); the Core fit KFIT unless `fit` says otherwise. */
function plantSources(E: string, p: PlantSrc = {}): UcSources {
  const coreOf = p.coreOf ?? ((): string => CORE_A);
  const memo = new Map<string, readonly SlotHour[]>();
  const hours = (day: string): readonly SlotHour[] => {
    let h = memo.get(day);
    if (h == null) memo.set(day, (h = p.hoursOf ? p.hoursOf(day) : plantHours(day, p)));
    return h;
  };
  return {
    panelSn: PANEL, days: ucTableDays(E), slots: [1],
    mapOfDay: (d) => ({ 1: coreOf(d) }),
    mapAsOf: (e) => ({ 1: coreOf(addDaysYmd(e, -1)) }),
    hoursOf: (_s, d) => hours(d),
    bridgeRowsOf: (d) => [{ sn: coreOf(d), panelSn: PANEL, slot: 1, basis: 'measured' }],
    trusted: () => true, provedUnderCharge: () => false, capacityOf: () => CAP,
    fitOf: (_s, c) => (p.fit ? p.fit(c) : KFIT),
    vendorOf: (d) => hours(d).reduce((a, h) => a + (h.fieldWh ?? 0), 0),
  };
}
const E1 = '2026-12-01';
const build = (p: PlantSrc = {}, E = E1): UcTable => assembleUcTable(plantSources(E, p), E).table;
const lastWeek = (E = E1): string[] => [7, 6, 5, 4, 3, 2, 1].map((k) => addDaysYmd(E, -k));
const near = (a: number, b: number, eps: number, what: string): void => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} vs ${b}`);

test('★★★ (v1.211.0 a) the night refit recovers planted night terms; g is fitted only on ≥ 20 charge hours, else held at the Core fit\'s', () => {
  const planted = { cn: 1.12, g: 0.95, en: 90 };
  const f = fitNightConstants(nightDays(14, { night: planted, chargeHours: 2 }), KC, CAP);
  assert.ok(f.basis === 'panel-nights');
  assert.deepEqual([f.gFitted, f.chargeHours, f.nights, f.firstNight, f.lastNight], [true, 28, 14, '2026-09-01', '2026-09-14']);
  near(f.cn, 1.12, 1e-9, 'c_n');
  near(f.gn, 0.95, 1e-9, 'g_n');
  near(f.en, 90, 1e-9, 'e_n');
  assert.deepEqual(fitNightConstants(nightDays(14, { night: planted, chargeHours: 2 }).reverse(), KC, CAP), f, 'offered in any order');
  // 19 charge hours: g held at the Core fit's (its term moves to the target) and c_n, e_n still recovered; 20: g fitted.
  const f19 = fitNightConstants(nightDays(19, { night: { cn: 1.12, g: KC.g, en: 90 }, chargeHours: 1 }), KC, CAP);
  assert.ok(f19.basis === 'panel-nights');
  assert.deepEqual([f19.gFitted, f19.chargeHours, f19.gn], [false, 19, KC.g]);
  near(f19.cn, 1.12, 1e-9, 'c_n, g held');
  near(f19.en, 90, 1e-9, 'e_n, g held');
  const f20 = fitNightConstants(nightDays(20, { night: planted, chargeHours: 1 }), KC, CAP);
  assert.ok(f20.basis === 'panel-nights');
  assert.deepEqual([f20.gFitted, f20.chargeHours], [true, 20]);
  near(f20.gn, 0.95, 1e-9, 'g_n at 20 charge hours');
});

test('★★★ (v1.211.0 b) a usable night: every night hour with its percent and meter, and not frozen; 13 usable nights fall back, 14 fit', () => {
  const [n] = nightDays(1);
  assert.equal(nightFitUsable(n.hours, CAP), true);
  const at = (i: number, o: Partial<SlotHour>): SlotHour[] => n.hours.map((h, j) => (j === i ? { ...h, ...o } : h));
  assert.equal(nightFitUsable(at(2, { pct1: null }), CAP), false, 'a night hour without pct1');
  assert.equal(nightFitUsable(at(2, { pct0: null }), CAP), false, 'without pct0');
  assert.equal(nightFitUsable(at(2, { outWh: null }), CAP), false, 'without its meter out');
  assert.equal(nightFitUsable(at(2, { inWh: null }), CAP), false, 'without its meter in');
  assert.equal(nightFitUsable(at(12, { pct1: null }), CAP), true, 'a daylight hour is not the night\'s');
  assert.equal(nightFitUsable(n.hours.filter((h) => h.sun), CAP), false, 'no night hour');
  // Frozen: the percent unchanged in every night hour while the net draw is at least 3 % of C (a feed restating one value).
  const night = n.hours.filter((h) => !h.sun);
  const still = (netWh: number, moveOne = false): SlotHour[] => night.map((h, i) => ({
    ...h, pct0: 60, pct1: moveOne && i === 3 ? 59 : 60, outWh: i === 0 ? Math.max(0, netWh) : 0, inWh: i === 0 ? Math.max(0, -netWh) : 0,
  }));
  assert.equal(nightFitUsable(still(NIGHT_FIT_FROZEN_NET_FRAC * CAP), CAP), false, '3 % of C drawn');
  assert.equal(nightFitUsable(still(-NIGHT_FIT_FROZEN_NET_FRAC * CAP), CAP), false, '3 % of C charged in');
  assert.equal(nightFitUsable(still(0.029 * CAP), CAP), true, '2.9 %');
  assert.equal(nightFitUsable(still(0.1 * CAP, true), CAP), true, 'the percent moved in one hour');
  // A night skipped whole does not count: 14 nights with one gapped hour fit on 13, too few; a frozen night likewise.
  assert.equal(NIGHT_FIT_MIN_NIGHTS, 14);
  const fourteen = nightDays(14);
  assert.equal(fitNightConstants(fourteen, KC, CAP).basis, 'panel-nights');
  const gapped = fourteen.map((x, i) => (i === 5 ? { ...x, hours: x.hours.map((h, j) => (j === 2 ? { ...h, outWh: null } : h)) } : x));
  const f13 = fitNightConstants(gapped, KC, CAP);
  assert.deepEqual([f13.basis, f13.basis === 'core-fit' ? f13.why : null, f13.nights, f13.kappa], ['core-fit', 'too-few-nights', 13, 0]);
  const frozen = fourteen.map((x, i) => (i === 5 ? { ...x, hours: x.hours.map((h) => (h.sun ? h : { ...h, pct0: 60, pct1: 60 })) } : x));
  assert.equal(fitNightConstants(frozen, KC, CAP).nights, 13);
});

test('★★★ (v1.211.0 c) out-of-range night terms fall back to the Core fit\'s, never clamped, with the guard off; so does a singular system', () => {
  const at = (night: { cn: number; g: number; en: number }) => fitNightConstants(nightDays(14, { night, chargeHours: 2 }), KC, CAP);
  const cases: Array<[string, { cn: number; g: number; en: number }]> = [
    ['c_n 1.5', { cn: 1.5, g: 0.95, en: 90 }], ['g 1.05', { cn: 1.12, g: 1.05, en: 90 }],
    ['e_n −20', { cn: 1.12, g: 0.95, en: -20 }], ['e_n 450', { cn: 1.12, g: 0.95, en: 450 }],
  ];
  for (const [what, night] of cases) {
    const f = at(night);
    assert.ok(f.basis === 'core-fit', what);
    assert.deepEqual([f.why, f.kappa, f.nights], ['bounds', 0, 14], what);
    near(f.rejected!.cn, night.cn, 1e-6, `${what}: c_n rejected`);
    near(f.rejected!.gn, night.g, 1e-6, `${what}: g_n rejected`);
    near(f.rejected!.en, night.en, 1e-6, `${what}: e_n rejected`);
    assert.ok(f.scale != null, `${what}: ŝ disclosed`);
  }
  assert.equal(at({ cn: 1.39, g: 0.81, en: 5 }).basis, 'panel-nights', 'inside every range');
  // No AC out and no AC in: c_n is not measured.
  const flat = nightDays(14).map((x) => ({ ...x, hours: x.hours.map((h) => (h.sun ? h : { ...h, outWh: 0, inWh: 0 })) }));
  const s = fitNightConstants(flat, KC, CAP);
  assert.deepEqual([s.basis, s.basis === 'core-fit' ? s.why : null, s.kappa], ['core-fit', 'singular', 0]);
});

test('★★★ (v1.211.0 d) the refit\'s terms reach night hours only; a night hour reads g_n (g when absent); the day terms and counts stay the Core fit\'s', () => {
  const [n] = nightDays(1, { chargeHours: 2 });
  const day = n.hours[12];
  const night = n.hours[1];
  assert.ok(day.sun && !night.sun && (night.inWh as number) > 0);
  const other: PlantConstants = { ...KC, cn: 1.39, gn: 0.81, en: 399 };
  const { gn: _gn, ...noGn } = other;
  assert.equal(hourEstimateWh(day, other, CAP), hourEstimateWh(day, KC, CAP), 'a daylight hour');
  // A daylight hour with AC in reads the Core fit's g, never g_n.
  const dayIn: SlotHour = { ...day, inWh: 900 };
  assert.equal(hourEstimateWh(dayIn, other, CAP), hourEstimateWh(dayIn, KC, CAP), 'a daylight hour with AC in');
  near(hourEstimateWh(dayIn, other, CAP) as number, (((dayIn.pct1 as number) - (dayIn.pct0 as number)) * CAP) / 100 + KC.cd * (dayIn.outWh as number) - KC.g * 900 + KC.ed, 1e-9, 'g by day');
  const dE = (((night.pct1 as number) - (night.pct0 as number)) * CAP) / 100;
  near(hourEstimateWh(night, other, CAP) as number, dE + 1.39 * (night.outWh as number) - 0.81 * (night.inWh as number) + 399, 1e-9, 'g_n at night');
  near(hourEstimateWh(night, noGn, CAP) as number, dE + 1.39 * (night.outWh as number) - KC.g * (night.inWh as number) + 399, 1e-9, 'g without g_n');
  const nf = fitNightConstants(nightDays(14, { night: { cn: 1.12, g: 0.95, en: 90 }, chargeHours: 2 }), KC, CAP);
  const o = withNightFit(KFIT, nf);
  assert.deepEqual({ ...o.constants!, cn: 0, gn: 0, en: 0 }, { ...KC, cn: 0, gn: 0, en: 0 }, 'the day terms are the Core fit\'s');
  assert.ok(nf.basis === 'panel-nights' && o.constants!.cn === nf.cn && o.constants!.gn === nf.gn && o.constants!.en === nf.en);
  assert.deepEqual([o.days, o.chargeHours, o.dayList], [KFIT.days, KFIT.chargeHours, KFIT.dayList]);
  assert.equal(withNightFit(KFIT, fitNightConstants(nightDays(13), KC, CAP)), KFIT, 'Core-fit nights: the fit itself');
  assert.equal(withNightFit(KFIT, undefined), KFIT);
});

test('★★★ (v1.211.0 e) the refit reads the nights of [E−42, E−15] only: a step in the judged week moves the night residual, not the fit; a step inside the span moves the fit and ŝ', () => {
  assert.deepEqual(nightFitSpan(E1), { from: addDaysYmd(E1, -42), to: addDaysYmd(E1, -15) });
  const base = build();
  const nf = base.nightFits!.get(1)!;
  assert.ok(nf.basis === 'panel-nights');
  assert.deepEqual([nf.nights, nf.firstNight, nf.lastNight], [28, addDaysYmd(E1, -42), addDaysYmd(E1, -15)]);
  const week = new Set(lastWeek());
  const late = build({ extraNightWh: (d) => (week.has(d) ? 600 : 0) });
  assert.deepEqual(late.nightFits, base.nightFits, 'the judged week does not enter the fit');
  near(upperCheck(base, E1).checks.nightResidualKwhPerNight as number, 0, 0.005, 'honest nights');
  near(upperCheck(late, E1).checks.nightResidualKwhPerNight as number, -0.6, 0.005, 'the step shows as the night residual');
  const inSpan = build({ extraNightWh: (d) => (d >= addDaysYmd(E1, -30) && d <= addDaysYmd(E1, -20) ? 600 : 0) });
  const nf2 = inSpan.nightFits!.get(1)!;
  assert.ok(nf2.basis === 'panel-nights');
  assert.ok(nf2.en > nf.en + 10, `e_n follows the step: ${nf2.en} vs ${nf.en}`);
  assert.ok((nf2.scale as number) > 1.01 && (nf2.scale as number) > (nf.scale as number), `and ŝ: ${nf2.scale}`);
  // Nights of the table's first two days (before the span) never enter either.
  const early = build({ extraNightWh: (d) => (d < addDaysYmd(E1, -42) ? 5000 : 0) });
  assert.deepEqual(early.nightFits, base.nightFits);
});

test('★★★ (v1.211.0 f) the floor: on any table, night terms and κ ≥ 0, R ≥ the guarded daylight ratio ≥ the plain one, and R ≥ R without the guard', () => {
  let seed = 20_261_202;
  const rnd = (): number => { seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0; return seed / 2 ** 32; };
  const days = lastWeek('2026-11-08');
  for (let trial = 0; trial < 400; trial++) {
    const F = [1, 2, 3].slice(0, 1 + Math.floor(rnd() * 3));
    const kappa = new Map(F.map((s) => [s, rnd() < 0.25 ? 0 : rnd() * 0.2]));
    const ucDays = new Map<string, UcDay>(days.map((day) => {
      const slots = new Map<number, SlotDay>(F.map((s) => {
        const truthDay = 4000 + rnd() * 16_000;
        // Any night terms, in or out of the refit's ranges: the night estimate takes either sign.
        const x: SlotDay = {
          slot: s, day, core: 'C', hours: 24, daylightHours: 11, g3: true, complete: true, incomplete: null, fieldDaylightHours: 11, coreDaylightHours: 0,
          truthWh: truthDay + (rnd() < 0.5 ? 0 : rnd() * 60), truthDaylightWh: truthDay,
          estDayWh: truthDay * (0.85 + rnd() * 0.3), estNightWh: -1500 + rnd() * 3000, dEDayWh: -8000 + rnd() * 14_000, estNightCoreWh: -1500 + rnd() * 3000,
          nightMax: null, frozenHours: 0, acChargeHours: 0, unprovedAcChargeHours: 0, fieldAllWh: truthDay, overlap: { hours: 0, fieldWh: 0, coreWh: 0 },
        };
        return [s, x];
      }));
      return [day, { day, map: { 1: 'C' }, slots, vendorWh: null, fieldAllWh: null, vendorDiffWh: null, vendorOk: true }];
    }));
    const table: UcTable = { days: ucDays, mapAsOf: () => null, constantsOf: () => null, capacityKnown: () => true, scaleKappa: (s) => kappa.get(s) ?? 0 };
    const b = windowBalance(table, days, F);
    const tag = `trial ${trial}`;
    assert.ok(Number.isFinite(b.ratio), tag);
    assert.ok(b.ratio >= (b.guardedDaylightRatio as number) - 1e-12, `${tag}: R ${b.ratio} under the guarded floor ${b.guardedDaylightRatio}`);
    assert.ok((b.guardedDaylightRatio as number) >= (b.daylightRatio as number) - 1e-12, `${tag}: the guard lowered the daylight ratio`);
    assert.ok(b.ratio >= b.ratioUnguarded - 1e-12, `${tag}: the guard lowered R`);
    // R without the guard is the same table's R with every κ 0, exactly (the night clip kept); there the two coincide.
    const b0 = windowBalance({ ...table, scaleKappa: () => 0 }, days, F);
    assert.equal(b.ratioUnguarded, b0.ratio, `${tag}: R without the guard`);
    assert.equal(b0.ratioUnguarded, b0.ratio, `${tag}: κ 0`);
    assert.equal(b0.guardedDaylightRatio, b0.daylightRatio, `${tag}: κ 0, daylight`);
  }
});

/** Made-up raw rows of one plant day (5-minute rows from 10 min before it, and one 1 ms before each hour's end so each hour holds its
 *  own value): the slot meter and the solar field held through each hour, the percent moving linearly through it, the two MPPT fields
 *  splitting the solar with a 2 W alternation (no restated run). `over` scales the daylight field (pv_w and both MPPT series). */
function plantSeries(day: string, over: number): SlotSeries {
  const hrs = plantHours(day);
  const t0 = siteDayStartMs(day);
  const pct: Pt[] = [];
  const srcW: Pt[] = [];
  const field: Pt[] = [];
  const hv: Pt[] = [];
  const lv: Pt[] = [];
  const push = (ts: number, h: SlotHour, level: number, j: number): void => {
    const pv = (h.fieldWh as number) * (h.sun ? over : 1);
    pct.push({ ts, value: level });
    srcW.push({ ts, value: -(h.outWh as number) });
    field.push({ ts, value: pv });
    hv.push({ ts, value: pv > 0 ? 0.55 * pv + 2 * (j % 2) : 0 });
    lv.push({ ts, value: pv > 0 ? 0.45 * pv + 2 * (j % 2) : 0 });
  };
  push(t0 - 600_000, hrs[0], hrs[0].pct0 as number, 0);
  push(t0 - 300_000, hrs[0], hrs[0].pct0 as number, 1);
  for (const h of hrs) {
    const [a, b] = [h.pct0 as number, h.pct1 as number];
    for (let m = 0; m < 12; m++) push(h.startMs + m * 300_000, h, a + (m / 12) * (b - a), m);
    push(h.startMs + H - 1, h, b, 12);
  }
  const lastH = hrs[hrs.length - 1];
  for (let m = 0; m <= 2; m++) push(lastH.startMs + H + m * 300_000, lastH, lastH.pct1 as number, m);
  return { pct, srcW, field, hv, lv };
}

test('★★★ (v1.211.0 g) an over-read cannot move the night terms: slot-hours built by buildSlotHours from rows whose daylight field reads ×1.08 give the same night fit, and R rises', () => {
  const realPath = (over: number) => (day: string): readonly SlotHour[] =>
    buildSlotHours(siteHourStarts(day), plantSeries(day, over), () => null, (ms) => { const x = hodOf(day, ms); return x > 7 && x < 18; });
  const honest = build({ hoursOf: realPath(1) });
  const high = build({ hoursOf: realPath(1.08) });
  const nf = honest.nightFits!.get(1)!;
  assert.ok(nf.basis === 'panel-nights', `the honest rows fit: ${JSON.stringify(nf)}`);
  assert.deepEqual(high.nightFits, honest.nightFits, 'constants, ŝ and κ');
  const r0 = upperCheck(honest, E1);
  const r1 = upperCheck(high, E1);
  assert.equal(r0.state, 'pass');
  assert.ok((r1.checks.ratio as number) > (r0.checks.ratio as number) + 0.05, `${r1.checks.ratio} vs ${r0.checks.ratio}`);
  assert.equal(r1.state, 'refused');
});

test('★★★ (v1.211.0 h) a Core swap: nights under another Core never enter; 9 nights of the new Core fall back with the guard off; a new Core with no Core fit refuses no-constants and gets no overlay', () => {
  const swap = addDaysYmd(E1, -23);
  const coreOf = (d: string): string => (d < swap ? CORE_A : CORE_B);
  const t = build({ coreOf, s: 1.05 });
  const nf = t.nightFits!.get(1)!;
  assert.deepEqual([nf.basis, nf.basis === 'core-fit' ? nf.why : null, nf.nights, nf.firstNight, nf.lastNight, nf.kappa],
    ['core-fit', 'too-few-nights', 9, swap, addDaysYmd(E1, -15), 0]);
  near(nf.scale as number, 1.05, 1e-9, 'ŝ still disclosed');
  assert.equal(t.constantsOf(1, CORE_B), KFIT, 'the Core fit itself');
  assert.equal(t.constantsOf(1, CORE_A), null, 'not E\'s Core');
  const v = upperCheck(t, E1);
  assert.equal(v.checks.ratio, v.checks.ratioUnguarded);
  const none = build({ coreOf, fit: (c) => (c === CORE_B ? { constants: null, days: 9, chargeHours: 0, dayList: [] } : KFIT) });
  assert.deepEqual(none.nightFits!.get(1), { basis: 'core-fit', why: 'no-core-fit', scale: null, kappa: 0, nights: 0, chargeHours: 0, firstNight: null, lastNight: null });
  const r = upperCheck(none, E1);
  assert.deepEqual([r.state, r.reason?.code], ['refused', 'no-constants']);
});

test('★★ (v1.211.0 i) the refit\'s span lies inside the table\'s own days', () => {
  assert.ok(NIGHT_FIT_LAG_DAYS + NIGHT_FIT_WINDOW_DAYS <= UC_TABLE_DAYS);
  assert.deepEqual([NIGHT_FIT_LAG_DAYS, NIGHT_FIT_WINDOW_DAYS, UC_TABLE_DAYS], [14, 28, 44]);
  const span = nightFitSpan(E1);
  const days = ucTableDays(E1);
  assert.ok(days.includes(span.from) && days.includes(span.to));
});

test('★★ (v1.211.0 j) two builds of the same sources give the same verdict, night fits and admission', () => {
  const p: PlantSrc = { s: 1.03, over: (d) => (d >= addDaysYmd(E1, -3) ? 1.1 : 1) };
  const a = build(p);
  const b = build(p);
  assert.deepEqual(upperCheck(a, E1), upperCheck(b, E1));
  assert.deepEqual(a.nightFits, b.nightFits);
  assert.deepEqual(admittedSlotDays(a, E1), admittedSlotDays(b, E1));
});

test('★★★ (v1.211.0 k) disclosure: each field slot\'s night basis, nights, span, ŝ and κ; the balance reason names them; the Core fit\'s own night residual', () => {
  const week = new Set(lastWeek());
  const t = build({ s: 1.03, over: (d) => (week.has(d) ? 1.2 : 1) });
  const v = upperCheck(t, E1);
  const nc = v.checks.nightConstants![1];
  assert.deepEqual({ ...nc, scale: 0, kappa: 0 }, { basis: 'panel-nights', nights: 28, firstNight: addDaysYmd(E1, -42), lastNight: addDaysYmd(E1, -15), gFitted: false, scale: 0, kappa: 0 });
  // ŝ and κ as computed, unrounded: every surface rounds them once.
  assert.equal(nc.scale, t.nightFits!.get(1)!.scale, 'ŝ exactly as fitted');
  assert.equal(nc.kappa, t.nightFits!.get(1)!.kappa, 'κ exactly as fitted');
  near(nc.scale as number, 1.03, 1e-9, 'ŝ');
  near(nc.kappa, 1 - 1 / 1.03, 1e-9, 'κ');
  assert.equal(v.state, 'refused');
  const r = v.reason as Extract<UcReason, { code: 'balance' }>;
  assert.deepEqual(
    [r.code, r.windowEnd, r.nightBasis, r.nightPanelSlots, r.nightCoreSlots, r.nightFrom, r.nightTo, r.scale],
    ['balance', addDaysYmd(E1, -1), 'panel-nights', [1], [], addDaysYmd(E1, -42), addDaysYmd(E1, -15), { 1: nc.scale }],
  );
  assert.ok((r.ratioUnguarded as number) < r.ratio, 'the guard raised R');
  assert.deepEqual([v.checks.ratio, v.checks.ratioUnguarded], [r.ratio, r.ratioUnguarded]);
  assert.ok((v.checks.guardedDaylightRatio as number) > (v.checks.balanceDaylightRatio as number));
  // The newest window's night residual under the Core fit's own night terms, computed apart (a disclosure, never a decision).
  let core = 0;
  for (const d of lastWeek()) for (const h of plantHours(d, { s: 1.03 })) if (!h.sun) core += hourEstimateWh(h, KC, CAP) as number;
  assert.equal(v.checks.nightResidualCoreFitKwhPerNight, Math.round((core / 7 / 1000) * 100) / 100);
  assert.ok((v.checks.nightResidualCoreFitKwhPerNight as number) < -0.1, 'a scale shows there as a negative residual');
  near(v.checks.nightResidualKwhPerNight as number, 0, 0.005, 'and not on the panel\'s own nights');
  // Two slots: slot 1 on its own nights, slot 2 with a night hour gapped on every night before E−27 (13 usable nights: the Core
  // fit's night terms, its ŝ disclosed and its guard off). The refusal names the mixed basis and only slot 1's scale.
  const over = (d: string): number => (week.has(d) ? 1.2 : 1);
  const one = plantSources(E1, { s: 1.03, over });
  const gapped = plantSources(E1, { s: 1.03, over, meterGap: (d) => d < addDaysYmd(E1, -27) });
  const two: UcSources = {
    ...one, slots: [1, 2],
    mapOfDay: () => ({ 1: CORE_A, 2: CORE_B }), mapAsOf: () => ({ 1: CORE_A, 2: CORE_B }),
    hoursOf: (s, d) => (s === 1 ? one : gapped).hoursOf(1, d, CORE_A),
    bridgeRowsOf: (d) => [...one.bridgeRowsOf(d), { sn: CORE_B, panelSn: PANEL, slot: 2, basis: 'measured' }],
    vendorOf: (d) => (one.vendorOf(d) as number) + (gapped.vendorOf(d) as number),
  };
  const m = upperCheck(assembleUcTable(two, E1).table, E1);
  assert.deepEqual([m.checks.nightConstants![1].basis, m.checks.nightConstants![2].basis, m.checks.nightConstants![2].kappa], ['panel-nights', 'core-fit', 0]);
  near(m.checks.nightConstants![2].scale as number, 1.03, 1e-4, 'slot 2\'s ŝ disclosed');
  assert.equal(m.state, 'refused');
  const mr = m.reason as Extract<UcReason, { code: 'balance' }>;
  assert.deepEqual([mr.nightBasis, mr.nightPanelSlots, mr.nightCoreSlots, mr.nightFrom, mr.nightTo, mr.scale],
    ['mixed', [1], [2], addDaysYmd(E1, -42), addDaysYmd(E1, -15), { 1: m.checks.nightConstants![1].scale }]);
  near(mr.scale?.[1] as number, 1.03, 1e-9, 'slot 1\'s ŝ in the reason');
});

test('★★★ (v1.211.0 l) the nights\' scale: ŝ recovers a planted %-scale with and without charge hours; κ = 1 − 1/ŝ, never below 0', () => {
  for (const chargeHours of [0, 2]) {
    const nights = nightDays(14, { s: 1.03, chargeHours });
    near(fitNightScale(nights, KC, CAP) as number, 1.03, 1e-9, `ŝ, ${chargeHours} charge hours a night`);
    const f = fitNightConstants(nights, KC, CAP);
    assert.ok(f.basis === 'panel-nights');
    near(f.scale as number, 1.03, 1e-9, 'ŝ disclosed');
    near(f.kappa, 1 - 1 / 1.03, 1e-9, 'κ');
  }
  const low = fitNightConstants(nightDays(14, { s: 0.97 }), KC, CAP);
  assert.ok(low.basis === 'panel-nights');
  near(low.scale as number, 0.97, 1e-9, 'ŝ 0.97');
  assert.equal(low.kappa, 0, 'a daylight estimate is never raised');
  // Σ p² = 0: no scale and no guard.
  const zero: PlantConstants = { ...KC, cn: 0, g: 0, en: 0 };
  assert.equal(fitNightScale(nightDays(14), zero, CAP), null);
  assert.equal(fitNightConstants(nightDays(14), zero, CAP).kappa, 0);
});

test('★★★ (v1.211.0 m) a planted %-scale does not lower the guarded R: the guarded daylight ratio is unchanged and R does not fall', () => {
  const W = lastWeek();
  const b0 = windowBalance(build(), W, [1]);
  near(b0.ratio, 1, 1e-9, 'the honest plant reads 1');
  for (const s of [1.02, 1.05]) {
    const t = build({ s });
    const nf = t.nightFits!.get(1)!;
    assert.ok(nf.basis === 'panel-nights');
    near(nf.scale as number, s, 1e-9, `ŝ at s ${s}`);
    const b = windowBalance(t, W, [1]);
    near(b.guardedDaylightRatio as number, b0.guardedDaylightRatio as number, 1e-9, `the guarded daylight ratio at s ${s}`);
    assert.ok(b.ratio >= b0.ratio - 1e-9, `R at s ${s}: ${b.ratio} vs ${b0.ratio}`);
    // Without the guard the scale lowers R by about (1 − 1/s) × the daylight ΔE share (about 0.4 here).
    assert.ok(b.ratioUnguarded < b0.ratio - 0.25 * (s - 1), `unguarded at s ${s}: ${b.ratioUnguarded}`);
  }
});

test('★★★ (v1.211.0 n) on the Core fit\'s night terms the guard is off: the windows equal the unguarded ones exactly, and ŝ is still disclosed', () => {
  const early = addDaysYmd(E1, -27);
  const cases: Array<[string, UcTable]> = [
    ['13 usable nights', build({ s: 1.05, meterGap: (d) => d < early })],
    ['out of bounds', build({ s: 1.05, night: { cn: 1.5, g: KC.g, en: 55 } })],
  ];
  for (const [what, t] of cases) {
    const nf = t.nightFits!.get(1)!;
    assert.equal(nf.basis, 'core-fit', what);
    assert.equal(nf.kappa, 0, what);
    assert.ok((nf.scale as number) > 1.04, `${what}: ŝ disclosed (${nf.scale})`);
    assert.equal(t.scaleKappa!(1), 0, what);
    assert.equal(t.constantsOf(1, CORE_A), KFIT, `${what}: the Core fit's own constants`);
    const b = windowBalance(t, lastWeek(), [1]);
    assert.equal(b.ratio, b.ratioUnguarded, what);
    assert.equal(b.guardedDaylightRatio, b.daylightRatio, what);
    const v = upperCheck(t, E1);
    assert.equal(v.checks.nightConstants![1].kappa, 0, what);
    assert.equal(v.checks.ratio, v.checks.ratioUnguarded, what);
  }
  assert.equal(cases[0][1].nightFits!.get(1)!.nights, 13);
});

test('★★★ (v1.211.0 o) a held g is not judged by the bounds: the Core fit\'s own g out of range, held below 20 charge hours, leaves the refit standing; a fitted g out of range still falls back', () => {
  const odd: PlantConstants = { ...KC, g: 1.05 };
  const held = fitNightConstants(nightDays(14, { night: { cn: 1.12, g: 1.05, en: 90 }, chargeHours: 1 }), odd, CAP);
  assert.ok(held.basis === 'panel-nights', 'g held at 1.05 (14 charge hours): the refit stands');
  assert.deepEqual([held.gFitted, held.chargeHours, held.gn], [false, 14, 1.05]);
  near(held.cn, 1.12, 1e-9, 'c_n');
  near(held.en, 90, 1e-9, 'e_n');
  // A fitted c_n or e_n out of range still falls back with g held.
  const heldBad = fitNightConstants(nightDays(14, { night: { cn: 1.12, g: 1.05, en: 450 }, chargeHours: 1 }), odd, CAP);
  assert.deepEqual([heldBad.basis, heldBad.basis === 'core-fit' ? heldBad.why : null], ['core-fit', 'bounds']);
  // On ≥ 20 charge hours g is fitted, and a fitted g of 1.05 falls back.
  const fitted = fitNightConstants(nightDays(14, { night: { cn: 1.12, g: 1.05, en: 90 }, chargeHours: 2 }), KC, CAP);
  assert.deepEqual([fitted.basis, fitted.basis === 'core-fit' ? fitted.why : null], ['core-fit', 'bounds']);
  near(fitted.basis === 'core-fit' ? fitted.rejected!.gn : 0, 1.05, 1e-6, 'the fitted g rejected');
});

test('★★ (v1.211.0 p) a slot with a Core fit and no known capacity is disclosed as \'no-capacity\', not \'no-core-fit\'; the check refuses it on the capacity', () => {
  const src: UcSources = { ...plantSources(E1), capacityOf: () => null };
  const t = assembleUcTable(src, E1).table;
  assert.deepEqual(t.nightFits!.get(1), { basis: 'core-fit', why: 'no-capacity', scale: null, kappa: 0, nights: 0, chargeHours: 0, firstNight: null, lastNight: null });
  const v = upperCheck(t, E1);
  assert.deepEqual([v.state, v.reason?.code], ['refused', 'no-capacity']);
  assert.equal(v.checks.nightConstants![1].why, 'no-capacity');
  // No Core fit at all: 'no-core-fit', whatever the capacity.
  const none = assembleUcTable({ ...src, fitOf: () => ({ constants: null, days: 3, chargeHours: 0, dayList: [] }) }, E1).table;
  assert.equal((none.nightFits!.get(1) as { why?: string }).why, 'no-core-fit');
});
