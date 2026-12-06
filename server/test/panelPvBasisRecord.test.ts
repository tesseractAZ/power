/**
 * v1.204.0 — the panel-measured solar basis replayed on the RECORDED plant (test/fixtures/panelPvRecord.json),
 * on the SPECIFIED basis: the panel's per-source fullCap (30,720 Wh nameplate per slot) in the constants' fit
 * and in the check, and the constants fitted on the days the membership record vouches each Core sat in its
 * slot (from 2026-08-21, the swap entry that carries the slot map). Every figure below is what the module
 * computes on the record; the replay pins it so a later change that moves one is seen.
 *
 * v1.207.1 — the line is 1.05 (1.04 from v1.204.0 through v1.207.0). The honest record does not move (no window of it reads above
 * either line). What a planted over-read does was re-measured at 1.05 and each test below states the figure at 1.04 beside it:
 * a wider line refuses a sustained over-read later, or not at all.
 *
 * v1.211.0 — the balance's night terms are refitted on the panel's own nights of [E−42, E−15] (c_n, g_n, e_n; the Core fit's day
 * terms kept), and each slot-day's daylight battery energy is read at the scale those nights show (κ = max(0, 1 − 1/ŝ)). On this
 * record every evening 10-16..11-07 refits on 24–27 usable nights a slot, so every balance figure below moved: the nights close at
 * about −0.95 kWh a night where the Core fit's own night terms read −1.65 (11-01), and the honest windows read about 0.01 lower. A
 * planted over-read is therefore refused later on this record than under v1.207.1–v1.210.3; each figure is re-pinned beside the
 * one it replaces.
 *
 * The evening E is the site day of the evening decision that owns the window (M1): Saturday's plan for the
 * Monday window is judged as of Saturday, and reads the same at Saturday 22:30, Sunday 00:30 and Sunday
 * 09:30. The record ends 2026-11-06 18:03 site time, so 2026-11-06 is never a whole day here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assembleUcTable, upperCheck, admittedSlotDays, windowBalance, isFieldDay, UC_THRESHOLD,
  type UcVerdict,
} from '../src/panelPvBasis.js';
import { pvBasisReasonText, type PvBasisReason } from '../src/panelPvSelection.js';
import { addDaysYmd } from '../src/siteTime.js';
import { EVENINGS, RECORD, eveningTimes, recordFit, recordSources, type RecordOptions } from './fixtures/panelPvRecordFixtures.js';

const run = (E: string, o: RecordOptions = {}) => {
  const { table } = assembleUcTable(recordSources(E, o), E);
  return { v: upperCheck(table, E), adm: admittedSlotDays(table, E), table };
};
const admCounts = (adm: Map<number, Set<string>>): number[] => [...adm.keys()].sort().map((s) => adm.get(s)!.size);

test('★★★ the constants on the specified basis (nameplate fullCap, the record-vouched days from 2026-08-21)', () => {
  const want: Record<number, [number, number, number, number, number, number, number]> = {
    // [days, chargeHours, cd, cn, g, ed, en]
    1: [51, 97, 1.0787, 1.0920, 0.9362, 51.4, 49.4],
    2: [51, 96, 1.0904, 1.1011, 0.9498, 83.3, 57.4],
    3: [51, 95, 1.0586, 1.1412, 0.9300, 150.7, 76.8],
  };
  for (const s of [1, 2, 3]) {
    const f = recordFit(s, `C${s}`);
    const k = f.constants!;
    assert.ok(k, `slot ${s} has constants`);
    const [days, ch, cd, cn, g, ed, en] = want[s];
    assert.equal(f.days, days, `slot ${s} days`);
    assert.equal(f.chargeHours, ch, `slot ${s} charge hours`);
    assert.equal(k.firstDay, '2026-08-21');
    assert.equal(k.lastDay, '2026-10-13', 'the last whole day of the Cores\' own meter (it stops 10-14 23:52)');
    assert.equal(k.capacityWh, 30_720);
    for (const [got, exp, name] of [[k.cd, cd, 'cd'], [k.cn, cn, 'cn'], [k.g, g, 'g']] as const) assert.ok(Math.abs(got - exp) < 1e-4, `slot ${s} ${name} ${got}`);
    for (const [got, exp, name] of [[k.ed, ed, 'ed'], [k.en, en, 'en']] as const) assert.ok(Math.abs(got - exp) < 0.06, `slot ${s} ${name} ${got}`);
  }
});

test('★★★ the evening table 10-16..11-07: refused while fewer than 7 field days (counted from 10-20), then the balance per evening', () => {
  // [state, reason code or ratio, field days, max7, admitted per slot]
  const want: Record<string, [UcVerdict['state'], string | number, number, number | null, number]> = {
    '2026-10-16': ['refused', 'too-few-field-days', 0, null, 0],
    '2026-10-17': ['refused', 'too-few-field-days', 0, null, 0],
    '2026-10-18': ['refused', 'too-few-field-days', 0, null, 0],
    '2026-10-19': ['refused', 'too-few-field-days', 0, null, 0],
    '2026-10-20': ['refused', 'too-few-field-days', 0, null, 0],
    '2026-10-21': ['refused', 'too-few-field-days', 1, null, 0],
    '2026-10-22': ['refused', 'too-few-field-days', 2, null, 0],
    '2026-10-23': ['refused', 'too-few-field-days', 3, null, 0],
    '2026-10-24': ['refused', 'too-few-field-days', 4, null, 0],
    '2026-10-25': ['refused', 'too-few-field-days', 4, null, 0],
    '2026-10-26': ['refused', 'too-few-field-days', 5, null, 0],
    '2026-10-27': ['refused', 'too-few-field-days', 6, null, 0],
    // v1.211.0 (night terms on the panel's own nights, the scale guard): 0.9882, 0.9997, 1.0044, 1.0044, 1.0247, 1.0285, 0.9954,
    // 1.0039, 1.0041, 1.0097, 1.0097 and max7 to 1.0285 before.
    '2026-10-28': ['pass', 0.9789, 7, 0.9789, 7],
    '2026-10-29': ['pass', 0.9893, 8, 0.9893, 8],
    '2026-10-30': ['pass', 0.9942, 9, 0.9942, 9],
    '2026-10-31': ['pass', 0.9951, 9, 0.9951, 9],
    '2026-11-01': ['pass', 1.0141, 10, 1.0141, 10],
    '2026-11-02': ['pass', 1.0205, 11, 1.0205, 11],
    '2026-11-03': ['pass', 0.9909, 12, 1.022, 12],
    '2026-11-04': ['pass', 0.9995, 12, 1.0223, 13],
    '2026-11-05': ['pass', 1.0015, 12, 1.0236, 14],
    '2026-11-06': ['pass', 1.0073, 12, 1.0245, 15],
    '2026-11-07': ['pass', 1.0089, 11, 1.026, 15],
  };
  assert.deepEqual(EVENINGS, Object.keys(want));
  for (const E of EVENINGS) {
    const { v, adm } = run(E);
    const [state, r, n, max7, a] = want[E];
    assert.equal(v.state, state, `${E} state`);
    assert.equal(v.basis, 'panel', `${E}: every slot takes the field`);
    assert.equal(v.checks.fieldDays, n, `${E} field days`);
    assert.equal(v.checks.max7, max7, `${E} max7`);
    assert.deepEqual(admCounts(adm), [a, a, a], `${E} admitted days per slot`);
    if (state === 'refused') {
      assert.equal(v.reason?.code, r, `${E} reason`);
      if (v.reason?.code === 'too-few-field-days') {
        assert.equal(v.reason.n, n);
        assert.equal(v.reason.firstFieldDay, n > 0 ? '2026-10-20' : null, 'the count names its first day');
      }
    } else {
      assert.equal(v.reason, null);
      assert.equal(v.checks.ratio, r, `${E} ratio`);
      assert.ok((v.checks.max7 as number) <= UC_THRESHOLD);
    }
  }
});

test('★★★ v1.211.0 the night terms per evening: every evening refits on the panel\'s own nights of [E−42, E−15] (24–27 usable nights a slot); ŝ and κ per slot', () => {
  // [usable nights per slot, ŝ per slot (4 decimals)]; g is fitted on every evening (the Core era's charge hours are in the span).
  const want: Record<string, [number[], number[]]> = {
    '2026-10-28': [[26, 26, 26], [1.007, 1.0081, 1.0038]],
    '2026-10-29': [[26, 25, 26], [1.0083, 1.0059, 1.004]],
    '2026-10-30': [[25, 24, 25], [1.0086, 1.0082, 1.0059]],
    '2026-10-31': [[25, 24, 25], [1.0093, 1.0116, 1.0085]],
    '2026-11-01': [[25, 24, 25], [1.0095, 1.0122, 1.0085]],
    '2026-11-02': [[25, 24, 25], [1.0098, 1.0124, 1.0102]],
    '2026-11-03': [[25, 24, 25], [1.0138, 1.0177, 1.0135]],
    '2026-11-04': [[26, 25, 26], [1.0143, 1.0183, 1.0134]],
    '2026-11-05': [[26, 25, 26], [1.0147, 1.021, 1.016]],
    '2026-11-06': [[26, 25, 26], [1.016, 1.0232, 1.016]],
    '2026-11-07': [[26, 25, 26], [1.0188, 1.027, 1.0161]],
  };
  for (const E of EVENINGS) {
    const { v, table } = run(E);
    const span = { from: addDaysYmd(E, -42), to: addDaysYmd(E, -15) };
    for (const s of [1, 2, 3]) {
      const nf = table.nightFits!.get(s)!;
      assert.equal(nf.basis, 'panel-nights', `${E} slot ${s}`);
      if (nf.basis !== 'panel-nights') continue;
      assert.ok(nf.gFitted && nf.nights >= 24 && nf.nights <= 27, `${E} slot ${s}: ${nf.nights} nights`);
      assert.ok(nf.firstNight >= span.from && nf.lastNight <= span.to, `${E} slot ${s}: ${nf.firstNight}..${nf.lastNight}`);
      assert.equal(nf.kappa, (nf.scale as number) > 1 ? 1 - 1 / (nf.scale as number) : 0, `${E} slot ${s} κ`);
    }
    const w = want[E];
    if (w == null) continue;
    assert.deepEqual([1, 2, 3].map((s) => table.nightFits!.get(s)!.nights), w[0], `${E} nights`);
    // The verdict carries ŝ as computed (unrounded; each surface rounds it once): pinned here to 4 decimals.
    assert.deepEqual([1, 2, 3].map((s) => v.checks.nightConstants![s].scale), [1, 2, 3].map((s) => table.nightFits!.get(s)!.scale), `${E} ŝ as computed`);
    assert.deepEqual([1, 2, 3].map((s) => Math.round((v.checks.nightConstants![s].scale as number) * 1e4) / 1e4), w[1], `${E} ŝ`);
    assert.deepEqual([1, 2, 3].map((s) => v.checks.nightConstants![s].basis), ['panel-nights', 'panel-nights', 'panel-nights']);
    assert.ok((v.checks.ratio as number) >= (v.checks.ratioUnguarded as number), `${E}: the guard only raises R`);
  }
});

test('★★ the honest record: 0 dark windows and 0 of the 45 Core-era windows above 1.05 (in sample for the Core era) — nor above the 1.04 of v1.204.0–v1.207.0', () => {
  const dark = EVENINGS.map((E) => run(E).v.checks.ratio).filter((r): r is number => r != null);
  assert.equal(Math.min(...dark), 0.9789, '0.9882 before v1.211.0');
  assert.equal(Math.max(...dark), 1.0205, '1.0285 before v1.211.0');
  // The Core era: every 7 consecutive whole days (within 14 site days) on which all three Cores covered
  // their daylight, the truth being the Cores' own meter.
  const t1 = run('2026-09-28').table;
  const t2 = run('2026-10-15').table;
  const days = new Map([...t1.days, ...t2.days]);
  const core = [...days.keys()].sort().filter((d) => [1, 2, 3].every((s) => {
    const x = days.get(d)!.slots.get(s);
    return x != null && x.complete && x.estDayWh != null && x.coreDaylightHours >= 0.8 * x.daylightHours;
  }));
  assert.equal(core.length, 51);
  const table = { ...t2, days };
  const ratios: number[] = [];
  for (let i = 6; i < core.length; i++) {
    const w = core.slice(i - 6, i + 1);
    if (addDaysYmd(w[0], 13) < w[6]) continue;
    ratios.push(windowBalance(table, w, [1, 2, 3]).ratio);
  }
  ratios.sort((a, b) => a - b);
  assert.equal(ratios.length, 45);
  // v1.211.0: 0.9900..1.0291 before. Those two evenings refit on 23 and 27 Core-era nights a slot with ŝ under 1 (the guard off).
  assert.ok(Math.abs(ratios[0] - 0.9900) < 5e-5 && Math.abs(ratios[ratios.length - 1] - 1.0327) < 5e-5, `${ratios[0]}..${ratios[ratios.length - 1]}`);
  for (const t of [t1, t2]) for (const s of [1, 2, 3]) assert.deepEqual([t.nightFits!.get(s)!.basis, t.nightFits!.get(s)!.kappa], ['panel-nights', 0]);
  assert.equal(ratios.filter((r) => r > UC_THRESHOLD).length, 0);
  // The largest honest window on the record (1.0327) is 0.017 under the line; it is 0.007 under 1.04.
  assert.equal([...ratios, ...dark].filter((r) => r > 1.04).length, 0);
});

test('★★★ M1: Saturday 10-31 judged as of Saturday passes at 0.9951 (1.0044 before v1.211.0) and reads the same at Sat 22:30, Sun 00:30 and Sun 09:30', () => {
  const t = eveningTimes('2026-10-31');
  const at = [t.t2130, t.t2230, t.t0030, t.nextDay0930].map((ms) => run('2026-10-31', { knownAtMs: ms }));
  for (const { v, adm } of at) {
    assert.equal(v.state, 'pass');
    assert.equal(v.checks.ratio, 0.9951);
    assert.deepEqual(v, at[0].v, 'one verdict, figures included');
    assert.deepEqual([...adm.entries()].map(([s, d]) => [s, [...d].sort()]), [...at[0].adm.entries()].map(([s, d]) => [s, [...d].sort()]));
  }
  // The window's own start day (Monday 11-02) as E would refuse that Saturday for staleness: the newest
  // whole day it can have seen is Thursday's (Friday's rows were partial), two days before E−2.
  const wrong = run('2026-11-02', { knownAtMs: t.t2230 }).v;
  assert.equal(wrong.state, 'refused');
  assert.equal(wrong.reason?.code, 'stale');
});

test('★★★ L3: 21:30, 22:30 and 00:30 of every evening read one verdict and one admitted set (data known at each instant)', () => {
  for (const E of EVENINGS) {
    const t = eveningTimes(E);
    const base = run(E, { knownAtMs: t.t2130 });
    for (const ms of [t.t2230, t.t0030]) {
      const x = run(E, { knownAtMs: ms });
      assert.deepEqual(x.v, base.v, `${E}`);
      assert.deepEqual(admCounts(x.adm), admCounts(base.adm));
    }
  }
});

test('★★★ M5: a judged-bad day planted on 11-03 refuses E+1..E+14 — G4 (a night field hour above 20 W) and G6 (the vendor 1.7 kWh below the field) each', () => {
  for (const [o, code] of [
    [{ nightReading: { slot: 2, day: '2026-11-03', w: 35 } }, 'night-reading'],
    [{ vendor: { '2026-11-03': 44_000 } }, 'vendor-mismatch'],
  ] as const) {
    assert.equal(run('2026-11-03', o).v.state, 'pass', 'the evening before the day is untouched');
    for (const E of ['2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07']) {
      const { v } = run(E, o);
      assert.equal(v.state, 'refused', `${code} ${E}`);
      assert.equal(v.reason?.code, code);
      assert.equal((v.reason as { day: string }).day, '2026-11-03');
      assert.equal((v.reason as { lastHeldDay: string }).lastHeldDay, '2026-11-17', 'the reason names the day the hold ends');
    }
  }
  const g4 = run('2026-11-04', { nightReading: { slot: 2, day: '2026-11-03', w: 35 } }).v.reason;
  assert.deepEqual(g4, { code: 'night-reading', slot: 2, day: '2026-11-03', hourStartMs: (g4 as { hourStartMs: number }).hourStartMs, w: 35, acInWh: 0, lastHeldDay: '2026-11-17' },
    'G4 carries the slot\'s AC in for that hour (the figure the reason prints beside the add-on\'s force-charge state)');
  // The hold runs its 14 days and no further: planted on 10-21, refused to 11-04, passing 11-05.
  const o = { nightReading: { slot: 2, day: '2026-10-21', w: 35 } };
  assert.equal(run('2026-10-22', o).v.reason?.code, 'night-reading', 'a hold outranks the count');
  assert.equal(run('2026-11-04', o).v.reason?.code, 'night-reading');
  assert.equal(run('2026-11-05', o).v.state, 'pass');
});

test('★★★ M4: with slot 1 treated as reporting through its Core on every dark day, G6 sums every slot\'s field: 0 judged-bad days, the other two slots judged', () => {
  const o = { coreSourced: { slots: [1], fromDay: '2026-10-20', toDay: '2026-11-05' } };
  // Through the evening after the last such day (11-06: E−1 = 11-05); on 11-06 slot 1 takes the field again.
  for (const E of EVENINGS.filter((e) => e >= '2026-10-28' && e <= '2026-11-06')) {
    const { v, table } = run(E, o);
    assert.equal(v.state, 'pass', E);
    assert.deepEqual(v.checks.fieldSlots, [2, 3]);
    assert.equal(v.basis, 'mixed');
    for (const d of table.days.values()) if (d.day >= '2026-10-20' && d.day <= '2026-11-05') assert.notEqual(d.vendorOk, false, `${d.day}: not judged bad`);
  }
});

test('★★ G10: a day the field reads 3 % above the slot\'s Core refuses that slot for 30 days; 1 % does not', () => {
  const hi = { coreSourced: { slots: [1], fromDay: '2026-10-26', toDay: '2026-10-26', fieldOverCore: 1.03 } };
  for (const E of ['2026-10-28', '2026-11-05']) {
    assert.deepEqual(run(E, hi).v.reason, { code: 'overlap-hold', slot: 1, day: '2026-10-26', ratio: 1.03, lastHeldDay: '2026-11-25' });
  }
  const lo = { coreSourced: { slots: [1], fromDay: '2026-10-26', toDay: '2026-10-26', fieldOverCore: 1.01 } };
  assert.equal(run('2026-11-05', lo).v.state, 'pass');
});

test('★★★ the hysteresis: a ×1.10 week (10-27..10-29) is refused from 11-01 at either line, and the refusal holds until 7 later windows pass', () => {
  const o = { fault: { scale: 1.10, fromDay: '2026-10-27', toDay: '2026-10-29' } };
  const states = (threshold?: number) => EVENINGS.filter((e) => e >= '2026-10-28').map((E) => {
    const { v } = run(E, { ...o, threshold });
    return `${E.slice(5)} ${v.state === 'pass' ? 'P' : 'R'} ${v.checks.ratio} ${v.checks.max7}`;
  });
  // v1.211.0: 1.0044, 1.0312, 1.0459, 1.0459, 1.0668, 1.077, … before. The windows re-judged as of each later evening read on that
  // evening's night fit and κ, so max7 moves while the same failed windows stay among the last 7.
  assert.deepEqual(states(), [
    '10-28 P 0.9949 0.9949',
    '10-29 P 1.0205 1.0205',
    '10-30 P 1.0352 1.0352',
    '10-31 P 1.0362 1.0362',
    '11-01 R 1.0558 1.0558',
    '11-02 R 1.0687 1.0687',
    '11-03 R 1.0381 1.0702',
    '11-04 R 1.0474 1.0706',
    '11-05 R 1.0314 1.0719',
    '11-06 R 1.0198 1.0729',
    '11-07 R 1.0214 1.0744',
  ], 'the current window reads under the line on 11-03 and from 11-05; the refusal holds while a failed one is among the last 7');
  // ★ The window holding all three faulted days reads 1.0352 and 1.0362 on 10-30 and 10-31, under 1.04 as well (1.0459 before
  // v1.211.0, refused there at 1.04): at 1.04 every verdict and figure is the same.
  assert.deepEqual(states(1.04), states(), 'at 1.04: the same evenings refused');
  // …and on those two evenings the three faulted days are in the planning model (9 admitted days a slot) at either line.
  for (const E of ['2026-10-30', '2026-10-31']) {
    const { adm } = run(E, o);
    assert.deepEqual(admCounts(adm), [9, 9, 9], E);
    for (const days of adm.values()) for (const d of ['2026-10-27', '2026-10-28', '2026-10-29']) assert.ok(days.has(d), `${E}: ${d} is admitted while its window passes`);
    assert.deepEqual(admCounts(run(E, { ...o, threshold: 1.04 }).adm), [9, 9, 9], `${E} at 1.04`);
  }
  // Admission once it is refused: no faulted day is in the planning model, and the windows that failed keep their days out.
  for (const E of EVENINGS.filter((e) => e >= '2026-11-01')) {
    for (const days of run(E, o).adm.values()) for (const d of ['2026-10-27', '2026-10-28', '2026-10-29']) assert.ok(!days.has(d), `${E}: ${d}`);
  }
  const { adm } = run('2026-11-07', o);
  for (const days of adm.values()) for (const d of ['2026-10-23', '2026-10-25', '2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-31', '2026-11-01']) assert.ok(!days.has(d), d);
  // v1.212.0: 7 a slot (10-20..10-22, 11-02..11-05); 5 before. The window ending 11-03 (10-27..11-03), re-judged as of 11-07, reads
  // 1.0517 on 254.34 kWh of estimate: a low-solar week, whose line is 1.0520, so it passes and no longer keeps 11-02 and 11-03 out
  // (the 1.05 line alone refused it). The faulted days stay out with the windows ending 10-31 and 11-01 (1.0647, 1.0744).
  // 4 at 1.04, where the window ending 10-29, re-judged as of 11-07 (1.0439), fails and keeps 10-22 out with it, and the windows
  // ending 11-02 and 11-03 fail as before (a test threshold reads the percent line alone).
  assert.deepEqual(admCounts(adm), [7, 7, 7]);
  for (const days of adm.values()) assert.deepEqual([...days].sort(), ['2026-10-20', '2026-10-21', '2026-10-22', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05']);
  assert.deepEqual(admCounts(run('2026-11-07', { ...o, floorWhPerSlotDay: 0 }).adm), [5, 5, 5], 'with the allowance at 0: the admission of v1.211.0');
  assert.deepEqual(admCounts(run('2026-11-07', { ...o, threshold: 1.04 }).adm), [4, 4, 4]);
});

test('★★★ planted step faults on the field (the vendor scaled with them, so G6 is blind), from each start 10-27..11-03: the first refusing evening — ×1.03 on every slot is not refused from any start by 11-07 (from 1 at 1.04), ×1.05 from 5 of 8 (7), ×1.10 and ×1.25 from all 8; ×1.10 on one slot from none of 8 (3)', () => {
  const starts = ['2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03'];
  /** The first refusing evening per start (null: none by 11-07), and the evenings accepted before it with the fault in their days. */
  const firstRefusal = (scale: number, slots?: number[], threshold?: number): { first: Array<string | null>; accepted: number[] } => {
    const first: Array<string | null> = [];
    const accepted: number[] = [];
    for (const s0 of starts) {
      let n = 0;
      let at: string | null = null;
      for (let E = addDaysYmd(s0, 1); E <= '2026-11-07' && at == null; E = addDaysYmd(E, 1)) {
        if (!run(E, { fault: { scale, fromDay: s0, slots }, threshold }).v.ok) at = E.slice(5); else n++;
      }
      first.push(at);
      accepted.push(n);
    }
    return { first, accepted };
  };
  // [label, scale, slots, the first refusing evening at the line (1.05), and at 1.04 (v1.204.0–v1.207.0)]. v1.211.0: with the night terms
  // on the panel's own nights the honest windows read about 0.01 lower on this record (the Core fit's night terms closed the nights
  // at −1.65 kWh a night on 11-01, the refit −0.95), so each step is refused the same evening or later than before; the figures before
  // are in the v1.210.3 tree.
  // v1.212.0: the weeks judged on the evenings 11-02..11-07 hold 251.7 to 259.2 kWh of estimate, under the 264.6 kWh at which 5 %
  // equals the allowance, so their lines are 1.0510 to 1.0526 and a window that reads between 1.05 and its own line passes: eight
  // starts are refused one evening later and one (×1.25 on slot 2 from 11-03) not by 11-07. Before, at the 1.05 line alone:
  // ×1.05 all 11-02, 11-05, 11-06, 11-06, 11-06, —, —, —; ×1.10 all 11-01, 11-01, 11-03, 11-04, 11-04, 11-05, 11-05, 11-06;
  // ×1.25 slots 1 and 3 from 11-01 on 11-05; ×1.25 slot 2 from 11-03 on 11-07. The 1.04 column reads the percent line alone.
  const table: Array<[string, number, number[] | undefined, Array<string | null>, Array<string | null>]> = [
    ['×1.03 all', 1.03, undefined, [null, null, null, null, null, null, null, null], ['11-03', null, null, null, null, null, null, null]],
    ['×1.05 all', 1.05, undefined, ['11-02', '11-06', '11-06', '11-07', '11-07', null, null, null], ['11-01', '11-02', '11-05', '11-06', '11-06', '11-06', '11-06', null]],
    ['×1.10 all', 1.10, undefined, ['11-01', '11-01', '11-04', '11-05', '11-05', '11-05', '11-05', '11-06'], ['11-01', '11-01', '11-02', '11-04', '11-04', '11-05', '11-05', '11-06']],
    ['×1.25 all', 1.25, undefined, ['10-29', '10-30', '11-01', '11-02', '11-02', '11-04', '11-04', '11-05'], ['10-29', '10-30', '11-01', '11-01', '11-01', '11-03', '11-04', '11-04']],
    ['×1.25 slot 1', 1.25, [1], ['11-01', '11-02', '11-04', '11-05', '11-05', '11-06', '11-06', '11-06'], ['11-01', '11-01', '11-02', '11-04', '11-04', '11-05', '11-05', '11-06']],
    ['×1.25 slot 2', 1.25, [2], ['11-01', '11-02', '11-05', '11-05', '11-05', '11-06', '11-06', null], ['11-01', '11-01', '11-02', '11-05', '11-05', '11-05', '11-05', '11-06']],
    ['×1.25 slot 3', 1.25, [3], ['11-01', '11-02', '11-04', '11-05', '11-05', '11-06', '11-06', '11-06'], ['11-01', '11-01', '11-02', '11-04', '11-04', '11-05', '11-05', '11-06']],
    ['×1.10 slot 1', 1.10, [1], [null, null, null, null, null, null, null, null], ['11-02', '11-05', '11-06', null, null, null, null, null]],
    ['×1.10 slot 2', 1.10, [2], [null, null, null, null, null, null, null, null], ['11-02', '11-07', '11-07', null, null, null, null, null]],
    ['×1.10 slot 3', 1.10, [3], [null, null, null, null, null, null, null, null], ['11-02', '11-06', '11-06', null, null, null, null, null]],
  ];
  const got = new Map<string, ReturnType<typeof firstRefusal>>();
  const got104 = new Map<string, ReturnType<typeof firstRefusal>>();
  for (const [label, scale, slots, want, was] of table) {
    const now = firstRefusal(scale, slots);
    got.set(label, now);
    assert.deepEqual(now.first, want, label);
    got104.set(label, firstRefusal(scale, slots, 1.04));
    assert.deepEqual(got104.get(label)!.first, was, `${label} at 1.04`);
    // The wider line never refuses a start earlier than 1.04 did, and never one 1.04 let through.
    now.first.forEach((d, i) => assert.ok(was[i] == null ? d == null : d == null || d >= was[i]!, `${label} from ${starts[i]}: ${d} against ${was[i]}`));
  }
  // The accepted evenings before a refusal, the least and the most over the starts that are refused (the reference chapter, the
  // performance record and the release notes state these ranges), at the line and at 1.04.
  const range = (label: string, of = got): [number, number] => {
    const g = of.get(label)!;
    const n = g.accepted.filter((_, i) => g.first[i] != null);
    return [Math.min(...n), Math.max(...n)];
  };
  // v1.211.0: [4, 7], [2, 4], [0, 2] at the line and [4, 4], [3, 6], [1, 3], [0, 2] at 1.04 before.
  // v1.212.0: [5, 7], [2, 4], [1, 2] at the line before (×1.05 and ×1.10 each pass one evening longer in the low-solar weeks).
  assert.deepEqual([range('×1.05 all'), range('×1.10 all'), range('×1.25 all')], [[5, 8], [2, 5], [1, 2]]);
  assert.deepEqual([range('×1.03 all', got104), range('×1.05 all', got104), range('×1.10 all', got104), range('×1.25 all', got104)], [[6, 6], [3, 6], [2, 4], [0, 2]]);
  assert.deepEqual([1, 2, 3].map((s) => range(`×1.25 slot ${s}`)), [[2, 5], [3, 6], [2, 5]], '×1.25 on one slot ([2, 5] on each before)');
  assert.deepEqual([1, 2, 3].map((s) => range(`×1.25 slot ${s}`, got104)), [[2, 4], [2, 5], [2, 4]]);
  // ★ ×1.03 from these starts is under the line on every evening to 11-07; the record ends there, so "never" is not measured.
  assert.deepEqual(got.get('×1.03 all')!.accepted, [11, 10, 9, 8, 7, 6, 5, 4]);
  // Sustained from the first field day (10-20) the same ×1.03 IS refused, from 11-03 (11-01 at 1.04): the two weeks to 10-31 and
  // 11-01 read 1.0445 and 1.0511 with every day faulted (1.0141 and 1.0205 honest). ×1.05 from 10-20 is refused from 11-01 (10-30).
  // v1.211.0: ×1.03 refused from 11-01 at either line (1.0555, 1.0593), ×1.05 from 10-30 (10-29) before.
  // v1.212.0: ×1.03 from 11-02 before. The week judged on 11-02 reads 1.0511 on a low-solar week whose line is 1.0520, so that
  // evening passes; on 11-03 the same week, re-judged, reads 1.0526 against 1.0521 and is refused (the newest week reads 1.0206).
  const sustained = (scale: number, threshold?: number) => EVENINGS.filter((e) => e >= '2026-10-28')
    .map((E) => run(E, { fault: { scale, fromDay: '2026-10-20' }, threshold }).v).map((v) => `${v.asOfDay.slice(5)} ${v.ok ? 'P' : 'R'} ${v.checks.ratio}`);
  assert.deepEqual(sustained(1.03).slice(0, 7), ['10-28 P 1.0083', '10-29 P 1.019', '10-30 P 1.024', '10-31 P 1.0249', '11-01 P 1.0445', '11-02 P 1.0511', '11-03 R 1.0206'], '×1.03 from 10-20 at the line');
  assert.equal(run('2026-11-02', { fault: { scale: 1.03, fromDay: '2026-10-20' } }).v.checks.line, 1.052, 'the line of the week judged on 11-02');
  assert.equal(run('2026-11-02', { fault: { scale: 1.03, fromDay: '2026-10-20' }, floorWhPerSlotDay: 0 }).v.ok, false, 'with the allowance at 0 that evening is refused, as in v1.211.0');
  assert.deepEqual(sustained(1.03, 1.04).slice(0, 6), ['10-28 P 1.0083', '10-29 P 1.019', '10-30 P 1.024', '10-31 P 1.0249', '11-01 R 1.0445', '11-02 R 1.0511'], '×1.03 from 10-20 at 1.04');
  assert.deepEqual(sustained(1.05).slice(0, 4), ['10-28 P 1.0278', '10-29 P 1.0388', '10-30 P 1.0439', '10-31 P 1.0448']);
  assert.deepEqual(sustained(1.05).slice(4, 5), ['11-01 R 1.0648']);
  assert.deepEqual(sustained(1.05, 1.04).slice(0, 3), ['10-28 P 1.0278', '10-29 P 1.0388', '10-30 R 1.0439']);
  assert.deepEqual(sustained(1.10).slice(0, 1), ['10-28 R 1.0768']);
});

test('★★ M3: a planted ×1.10 refusal carries figures only — the balance, its daylight-only form and the night residual — and no cause', () => {
  const { v } = run('2026-11-01', { fault: { scale: 1.10, fromDay: '2026-10-28' } });
  // v1.211.0: ratio 1.0613 and night −1.65 before; the reason now also names the window without the scale guard, the night basis,
  // the span of the panel's nights the night terms were refitted on, and ŝ of each slot whose guard is on.
  // ŝ as computed (unrounded), pinned to 4 decimals.
  const sc = v.reason?.code === 'balance' ? v.reason.scale ?? {} : {};
  assert.deepEqual(Object.fromEntries(Object.entries(sc).map(([k, x]) => [k, Math.round((x as number) * 1e4) / 1e4])), { 1: 1.0095, 2: 1.0122, 3: 1.0085 });
  assert.deepEqual({ ...v.reason, scale: {} }, {
    code: 'balance', windowEnd: '2026-10-31', ratio: 1.0503, daylightRatio: 1.0207, nightResidualKwhPerNight: -0.95, threshold: 1.05,
    ratioUnguarded: 1.0436, nightBasis: 'panel-nights', nightPanelSlots: [1, 2, 3], nightCoreSlots: [], nightFrom: '2026-09-20', nightTo: '2026-10-17',
    scale: {},
    // v1.212.0 — the week's line and its energy figures. 293.858 kWh of estimate is above 264.6, so the line is 1.05 as before.
    line: 1.05, lowSolar: false, excessKwh: 14.786, allowedKwh: 14.693, estimateKwh: 293.858, lineUnguarded: 1.05,
  });
  // v1.211.0 — without the guard this week reads 1.0436, under the line: the words say the guard alone put it above.
  assert.match(pvBasisReasonText(v.reason as PvBasisReason), /\(slot 1 1\.010, slot 2 1\.012, slot 3 1\.009\); 1\.0436 with that energy read at the nameplate\); the readings/);
  const honest = run('2026-11-01').v.checks;
  assert.equal(honest.threshold, 1.05);
  assert.equal(honest.balanceDaylightRatio, 0.9855, 'the honest week reads below 1 on daylight alone; the nights carry the rest');
  assert.equal(honest.guardedDaylightRatio, 0.9917, 'daylight alone at the nights\' scale: no night constant can lower R below it');
  assert.equal(honest.nightResidualKwhPerNight, -0.95, 'on the panel\'s own nights (−1.65 before v1.211.0)');
  assert.equal(honest.nightResidualCoreFitKwhPerNight, -1.65, 'on the Core fit\'s own night terms, disclosed');
  assert.equal(honest.ratioUnguarded, 1.0076);
  assert.equal(honest.blindBandPct, 3.5, 'a sustained over-read below line/R − 1 is not caught: disclosed (2.5 before v1.211.0)');
  // ★ The blind band moves with the line: about one point wider on every evening of the record (1.9–6.2% at 1.04, 3.1–7.3% at the
  // line; 1.1–5.2% and 2.1–6.3% before v1.211.0).
  // v1.212.0: the band is line ÷ R − 1. On the six evenings 11-02..11-07 the week is a low-solar one (251.7 to 259.2 kWh of
  // estimate, lines 1.0510 to 1.0526), so the band is 0.1 to 0.3 points wider there: 2.9, 6, 5.1, 4.8, 4.2, 4.1 before (2.9–7.3%
  // over the record). The five evenings to 11-01 and every figure at 1.04 are the same.
  assert.equal(run('2026-11-01', { threshold: 1.04 }).v.checks.blindBandPct, 2.6, 'at 1.04');
  const bands = (threshold?: number): number[] => EVENINGS.filter((e) => e >= '2026-10-28').map((E) => run(E, { threshold }).v.checks.blindBandPct as number);
  assert.deepEqual(bands(), [7.3, 6.1, 5.6, 5.5, 3.5, 3.1, 6.1, 5.2, 5.1, 4.5, 4.3]);
  assert.deepEqual(EVENINGS.filter((e) => e >= '2026-10-28' && run(e).v.checks.lowSolar === true).map((E) => E.slice(5)), ['11-02', '11-03', '11-04', '11-05', '11-06', '11-07'], 'the low-solar evenings of the record');
  assert.deepEqual(EVENINGS.filter((e) => e >= '2026-10-28').map((E) => run(E, { floorWhPerSlotDay: 0 }).v.checks.blindBandPct), [7.3, 6.1, 5.6, 5.5, 3.5, 2.9, 6, 5.1, 4.8, 4.2, 4.1], 'with the allowance at 0: the bands of v1.211.0');
  assert.deepEqual(bands(1.04), [6.2, 5.1, 4.6, 4.5, 2.6, 1.9, 5, 4.1, 3.8, 3.2, 3.1]);
});

test('★★ capacity: fit and check both on the held per-Core capacities move a window ≤ 1.1 % from nameplate; a lost pack on one slot ≤ 0.9 %', () => {
  let maxHeld = 0;
  let maxLost = 0;
  for (const E of EVENINGS.filter((e) => e >= '2026-10-28')) {
    const a = run(E).v.checks.ratio!;
    const b = run(E, { capacity: 'held' }).v.checks.ratio!;
    const c = run(E, { evalCapacity: { 1: 30_720, 2: 30_720 * 1.25, 3: 30_720 } }).v.checks.ratio!;
    maxHeld = Math.max(maxHeld, Math.abs(b / a - 1));
    maxLost = Math.max(maxLost, Math.abs(c / a - 1));
    assert.equal(run(E, { capacity: 'held' }).v.state, 'pass');
  }
  assert.ok(maxHeld < 0.011 && maxHeld > 0.009, `held vs nameplate ${maxHeld}`);
  // v1.211.0: 0.6–0.8 % before; the night refit and ŝ read the same capacity as the check, so a lost pack moves both.
  assert.ok(maxLost < 0.009 && maxLost > 0.007, `lost pack ${maxLost}`);
});

test('★★ slot 3 removed on 10-28: a restart (whole days count again from 10-29), then the two-slot balance', () => {
  const o = { removed: { slots: [3], fromDay: '2026-10-28' } };
  assert.equal(run('2026-10-28', o).v.state, 'pass', 'as of 10-28 the record still had slot 3 at the end of 10-27');
  for (const E of ['2026-10-29', '2026-11-04', '2026-11-05']) {
    assert.deepEqual(run(E, o).v.reason, { code: 'restart', slot: null, day: '2026-10-29', kind: 'slot-set-changed' }, E);
  }
  const { v, adm } = run('2026-11-06', o);
  assert.equal(v.state, 'pass');
  assert.deepEqual(v.checks.fieldSlots, [1, 2]);
  assert.equal(v.checks.ratio, 1.0199, '1.0151 before v1.211.0');
  assert.deepEqual([...adm.keys()].sort(), [1, 2], 'admission is for the slots of the map of record');
});

test('★★ L1: one reason per clause, in precedence — the record, the capacity, the constants (before a restart), a restart, a stale or missing vendor day', () => {
  assert.deepEqual(run('2026-11-05', { noMembership: true }).v.reason, { code: 'no-membership-record' });
  assert.deepEqual(run('2026-11-05', { capacity: { 1: 30_720, 2: 30_720 } }).v.reason, { code: 'no-capacity', slot: 3 });
  // A Core swapped into slot 2 on 10-30: it has no constants (no whole day of its own meter in the slot),
  // and that, not the restart, is the reason.
  assert.deepEqual(run('2026-11-05', { entries: [{ fromDay: '2026-10-30', slots: { 1: 'C1', 2: 'C9', 3: 'C3' } }] }).v.reason,
    { code: 'no-constants', slot: 2, days: 0, chargeHours: 0, needDays: 21, needChargeHours: 20 });
  // Another Core in slot 2 for 10-25..10-26, then the measured Core back: a restart from 10-27.
  const back = { entries: [{ fromDay: '2026-10-25', slots: { 1: 'C1', 2: 'C9', 3: 'C3' } }, { fromDay: '2026-10-27', slots: { 1: 'C1', 2: 'C2', 3: 'C3' } }] };
  assert.deepEqual(run('2026-10-28', back).v.reason, { code: 'restart', slot: 2, day: '2026-10-27', kind: 'core-changed' });
  assert.equal(run('2026-11-03', back).v.state, 'pass');
  // Staleness: the vendor rows of 11-04 and 11-05 missing.
  assert.deepEqual(run('2026-11-07', { vendor: { '2026-11-04': null, '2026-11-05': null } }).v.reason, { code: 'stale', newest: '2026-11-03', minNewest: '2026-11-05' });
  // A missing vendor row is not a pass: the day is not counted, and the count names why.
  const nv = run('2026-10-28', { vendor: { '2026-10-27': null } }).v;
  assert.equal(nv.reason?.code, 'too-few-field-days');
  assert.deepEqual((nv.reason as { uncounted: Array<{ day: string; cause: string }> }).uncounted.find((u) => u.day === '2026-10-27'), { day: '2026-10-27', cause: 'no-vendor-row' });
});

test('★★★ (owner) the line is strict: a window reading exactly the threshold passes, a hair above refuses (on the record, the threshold set to the window\'s own ratio; at 1.05 itself in panelPvBasis.test.ts)', () => {
  const E = '2026-10-28';
  const { table } = assembleUcTable(recordSources(E), E);
  const v = upperCheck(table, E);
  assert.equal(v.state, 'pass');
  // The one full window as of 10-28 (7 field days): its exact ratio.
  const M = table.mapAsOf(E)!;
  const F = v.checks.fieldSlots;
  const days: string[] = [];
  for (let d = addDaysYmd(E, -1); days.length < 7; d = addDaysYmd(d, -1)) if (isFieldDay(table.days.get(d), F, M)) days.unshift(d);
  const exact = windowBalance(table, days, F).ratio;
  assert.equal(Math.round(exact * 1e4) / 1e4, v.checks.max7);
  const at = (threshold: number) => { const t = assembleUcTable(recordSources(E, { threshold }), E).table; return upperCheck(t, E); };
  assert.equal(at(exact).state, 'pass', 'at the threshold: refused only ABOVE it');
  assert.equal(at(exact - 1e-9).reason?.code, 'balance', 'a hair above: refused');
});

test('★★★ a day a slot\'s Core covered is no field day for that slot, though the panel read it too (the window counts field days only)', () => {
  // Slot 1 on its Core 10-21..10-23 (the panel's field present and the vendor row matching); E−1 on the field, so slot 1 takes it.
  const v = run('2026-10-28', { coreSourced: { slots: [1], fromDay: '2026-10-21', toDay: '2026-10-23' } }).v;
  assert.equal(v.reason?.code, 'too-few-field-days');
  const r = v.reason as { n: number; uncounted: Array<{ day: string; cause: string; slot?: number }> };
  assert.equal(r.n, 4);
  for (const day of ['2026-10-21', '2026-10-22', '2026-10-23']) assert.deepEqual(r.uncounted.find((u) => u.day === day), { day, cause: 'core-day', slot: 1 });
  assert.equal(run('2026-10-28').v.state, 'pass', 'the same evening on the record: 7 field days');
});

test('★★ Core-only days never count, and a day with partial rows names its cause', () => {
  const v = run('2026-10-27').v;
  assert.equal(v.reason?.code, 'too-few-field-days');
  const u = (v.reason as { uncounted: Array<{ day: string; cause: string; slot?: number; what?: string }> }).uncounted;
  assert.deepEqual(u.find((x) => x.day === '2026-10-13'), { day: '2026-10-13', cause: 'core-day', slot: 1 });
  assert.deepEqual(u.find((x) => x.day === '2026-10-24'), { day: '2026-10-24', cause: 'slot-incomplete', slot: 1, what: 'meter', frozenHours: 0 });
  assert.deepEqual(u.find((x) => x.day === '2026-10-19'), { day: '2026-10-19', cause: 'slot-incomplete', slot: 1, what: 'bridge', frozenHours: 0 }, 'G3: no bridge windows before 10-20');
});

test('★★ the record\'s own panel series: no frozen hour; no daylight AC-in hour since the Cores went dark, and no G11 proof yet (the field has never been seen under AC charge)', () => {
  const dark = Date.UTC(2026, 9, 15, 7);
  for (const s of ['1', '2', '3']) {
    assert.equal(RECORD.hours[s].filter((h) => h[9] === 1).length, 0, `slot ${s} frozen hours`);
    assert.equal(RECORD.hours[s].filter((h) => h[0] >= dark && h[1] === 1 && h[6] > 60).length, 0, `slot ${s} daylight AC-in hours since 10-15`);
    assert.ok(RECORD.hours[s].filter((h) => h[0] < dark && h[1] === 1 && h[6] > 60).length >= 4, `slot ${s}: the Core era's mid-day charge (10-10) is in the record`);
    assert.deepEqual(RECORD.proofDays[s], []);
  }
});

test('the fixture carries slot numbers and aliases only', () => {
  const txt = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'panelPvRecord.json'), 'utf8');
  const cores = new Set<string>();
  for (const e of RECORD.membership.entries) for (const v of Object.values(e.slots ?? {})) cores.add(v);
  for (const rows of Object.values(RECORD.bridge)) for (const r of rows) cores.add(r[1]);
  assert.deepEqual([...cores].sort(), ['C1', 'C2', 'C3']);
  assert.equal(RECORD.panel, 'P1');
  assert.ok(!/[A-Z0-9]{16}/.test(txt), 'no serial-length token');
});
