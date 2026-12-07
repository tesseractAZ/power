import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { assembleUcTable, upperCheck, type SlotDay, type UcChecks, type UcDay, type UcTable, type UcVerdict } from '../src/panelPvBasis.js';
import {
  nightTermsLogKey, nightTermsLogText, panelPvBasisText, pvBasisPushText, pvBasisReasonCode, pvBasisReasonText, pvBasisRefusedText,
  pvNightLedgerColumns, type PvBasisReason,
} from '../src/panelPvSelection.js';
import * as web from '../../web/src/cards/nightChargeText.js';
import { DECEMBER_TEXT, decemberTable } from './fixtures/decemberBalanceTables.js';
import { recordSources } from './fixtures/panelPvRecordFixtures.js';

/**
 * v1.212.0 — THE WORDS AND THE RECORD OF A LOW-SOLAR WEEK, CHECKED FROM OUTSIDE THE RELEASE'S OWN TESTS.
 *
 * panelPvLowSolarAllowance.test.ts pins the sentences against the verdict's own figures. This file comes at them from three
 * other sides:
 *
 *  1. THE NUMBERS, from the table's day sums and not from the verdict: the week's solar, its estimate (each slot's daylight
 *     estimates less κ × the daylight battery energy gained, plus its night estimates where their sum is under 0), the line
 *     max(1.05, 1 + 630 Wh × slots × days ÷ estimate), the kWh over the estimate and the kWh the line allows are added up here from
 *     decemberBalanceTables.json, and every sentence, the card and the log line must print those.
 *  2. v1.211.0'S OWN BYTES: the sentences, the push, the card's line and the log line that v1.211.0's code (commit 03aad258)
 *     returned on the same table are written out below as literals. With the allowance at 0, and on a verdict or a reason that
 *     carries none of v1.212.0's figures, the release must return each of them byte for byte.
 *  3. index.ts's OWN CODE, RUN: the log line (logPvBasisOnChange) and the plan row's figures (pvSelectionExtras) are taken from
 *     the source as written and executed, the way ledgerOnFate.test.ts runs the stamp helpers. index.ts starts a server when
 *     imported, so the release's own test pins these two on the source text alone.
 *
 * And one property of the disclosure: each judged week is held to its own line, so on a passing evening the largest ratio of the
 * 7 weeks (max7) can sit above the newest week's line; max7OverLine is the figure that stays at or under 1.
 *
 * The tables carry slot numbers and the aliases C1..C3 only.
 */

const E3 = '2026-12-03';
const FLOOR_WH_PER_SLOT_DAY = 630;
const T_LINE = 1.05;

const off = (t: UcTable): UcTable => ({ ...t, floorWhPerSlotDay: 0 });
/** Checks as v1.211.0 built them: none of v1.212.0's figures. */
const beforeChecks = (c: UcChecks): UcChecks => {
  const o: Record<string, unknown> = { ...c };
  for (const k of ['line', 'lowSolar', 'excessKwh', 'allowedKwh', 'estimateKwh', 'max7OverLine']) delete o[k];
  return o as unknown as UcChecks;
};
/** A reason as v1.211.0 built it. */
const beforeReason = (r: PvBasisReason): PvBasisReason => {
  const o: Record<string, unknown> = { ...r };
  for (const k of ['line', 'lowSolar', 'excessKwh', 'allowedKwh', 'estimateKwh', 'lineUnguarded']) delete o[k];
  return o as unknown as PvBasisReason;
};
/** The same table with every slot-day's solar multiplied (the estimate reads no solar, so it does not move). */
const scaled = (t: UcTable, f: number): UcTable => {
  const days = new Map<string, UcDay>();
  for (const [d, day] of t.days) {
    const slots = new Map<number, SlotDay>();
    for (const [s, x] of day.slots) slots.set(s, { ...x, truthWh: x.truthWh * f, truthDaylightWh: x.truthDaylightWh * f });
    days.set(d, { ...day, slots });
  }
  return { ...t, days };
};

/* ── the week's sums, added up from the file ─────────────────────────────── */

type SlotDayRow = [number, string | null, number, number, number, 0 | 1, number, number, number | null, number | null, number | null, ...unknown[]];
type DayRow = [string, unknown, number | null, number | null, number | null, boolean | null, SlotDayRow[]];
interface EveningFile { nightFits: Record<string, { kappa: number }>; days: DayRow[] }
interface WeekSums { days: string[]; slots: number[]; truthWh: number; estWh: number; estUnguardedWh: number; line: number; lineUnguarded: number }
/**
 * The newest 7 days of the evening's table on which the vendor's total agrees and every slot is complete with both estimates, and
 * their sums. The estimate is the balance's as chapter 15 part 5 states it: per slot, Σ (daylight estimate − κ × max(0, daylight
 * battery energy)) + min(0, Σ night estimate).
 */
function weekSums(E: string, solarFactor = 1): WeekSums {
  const ev = (JSON.parse(DECEMBER_TEXT) as { evenings: Record<string, EveningFile> }).evenings[E];
  const whole = ev.days.filter((d) => d[5] === true && d[6].every((r) => r[5] === 1 && r[8] != null && r[9] != null));
  const week = whole.slice(-7);
  const slots = week[0][6].map((r) => r[0]);
  let truthWh = 0; let estWh = 0; let estUnguardedWh = 0;
  for (const s of slots) {
    const kappa = ev.nightFits[String(s)].kappa;
    let day = 0; let dayUnguarded = 0; let night = 0;
    for (const d of week) {
      const r = d[6].find((x) => x[0] === s)!;
      truthWh += r[6] * solarFactor;
      day += (r[8] as number) - kappa * Math.max(0, r[10] as number);
      dayUnguarded += r[8] as number;
      night += r[9] as number;
    }
    estWh += day + Math.min(0, night);
    estUnguardedWh += dayUnguarded + Math.min(0, night);
  }
  const lineOf = (est: number): number => Math.max(T_LINE, 1 + (FLOOR_WH_PER_SLOT_DAY * slots.length * week.length) / est);
  return { days: week.map((d) => d[0]), slots, truthWh, estWh, estUnguardedWh, line: lineOf(estWh), lineUnguarded: lineOf(estUnguardedWh) };
}

/* ── index.ts's own code, run ────────────────────────────────────────────── */

interface Sel { use: 'planning' | 'published'; published: boolean; transient: boolean; verdict: UcVerdict | null }
interface FromIndex {
  pvSelectionExtras(sel: Sel, reason: PvBasisReason | null, asOfDay: string): Record<string, unknown>;
  logPvBasisOnChange(sel: Sel, reason: PvBasisReason | null, asOfDay: string, plan: { cushionOnly: unknown }): void;
}
/** A file's code lines: every line that is only a comment is dropped (the idiom of ledgerOnFate.test.ts). */
const codeOf = (text: string): string => text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
const INDEX = codeOf(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'));
const fnText = (head: string): string => {
  const at = INDEX.indexOf(head);
  assert.ok(at >= 0, `${head} is in the source`);
  const end = INDEX.indexOf('\n}\n', at);
  assert.ok(end > at, `${head} closes`);
  return INDEX.slice(at, end + 3);
};
/** pvSelectionExtras and logPvBasisOnChange as index.ts has them (types stripped), over a log handed in and the real helpers. */
const makeFromIndex = new Function(`${transformSync(
  `function __make(app, nightTermsLogText, nightTermsLogKey, pvBasisReasonCode, pvBasisReasonText, pvNightLedgerColumns) {
let lastLoggedPvBasisKey = null;
${fnText('function pvSelectionExtras(')}
${fnText('function logPvBasisOnChange(')}
return { pvSelectionExtras, logPvBasisOnChange };
}`, { loader: 'ts' }).code}\nreturn __make;`)() as (...deps: unknown[]) => FromIndex;
function fromIndex(): { fns: FromIndex; lines: string[] } {
  const lines: string[] = [];
  const fns = makeFromIndex({ log: { info: (m: string) => { lines.push(m); } } }, nightTermsLogText, nightTermsLogKey, pvBasisReasonCode, pvBasisReasonText, pvNightLedgerColumns);
  return { fns, lines };
}
const logLine = (sel: Sel, reason: PvBasisReason | null, asOfDay: string, cushionOnly: unknown = null): string => {
  const { fns, lines } = fromIndex();
  fns.logPvBasisOnChange(sel, reason, asOfDay, { cushionOnly });
  assert.equal(lines.length, 1, 'one line is logged');
  return lines[0];
};
const extrasOf = (sel: Sel, reason: PvBasisReason | null, asOfDay: string): Record<string, unknown> => fromIndex().fns.pvSelectionExtras(sel, reason, asOfDay);
const planning = (v: UcVerdict): Sel => ({ use: 'planning', published: false, transient: false, verdict: v });
const refusedSel = (v: UcVerdict): Sel => ({ use: 'published', published: false, transient: false, verdict: v });

const plan = (v: UcVerdict, lang?: 'en' | 'es'): string => panelPvBasisText({ verdict: v, calScoredDays: 22, admittedDays: 29 }, lang);
const push = (c: UcChecks, lang?: 'en' | 'es'): string => pvBasisPushText({ pvBasis: 'panel', pvBasisChecks: c, pvBasisRefusedBy: null }, lang);
const card = (c: UcChecks): { value: string | null; sub: string } | null => web.panelBasisStat({ pvBasis: 'panel', pvBasisChecks: c });

/* ── v1.211.0's own output on the 12-03 table (commit 03aad258), written out ── */

const V1211 = {
  planEn: " SOLAR FROM THE PANEL'S READINGS: slots 1, 2 and 3 take their solar from the panel's own reading of each Core's chargers (their Cores did not report their own solar on 2026-12-02); the band is calibrated on 22 scored days (the panel's readings stand in on 29 of the last 30 days), and the 7-day energy balance reads 1.0413 on the week to 2026-12-02: the panel's solar against what the plant's own metered flows account for over 7 whole days, on daylight constants measured against each Core's own solar meter and night constants refitted on the panel's own nights of 2026-10-22 to 2026-11-18; the daylight battery energy read at the scale those nights show (slot 1 1.027, slot 2 1.043, slot 3 1.028) (refused above 1.05). The runway alarm does not read these readings: it counts only the solar of Cores that report their own.",
  planEs: " SOLAR DE LAS LECTURAS DEL PANEL: las ranuras 1, 2 y 3 toman su solar de la lectura propia del panel sobre los cargadores de cada Core (sus Cores no informaron su propia solar el 2026-12-02); la banda está calibrada en 22 días puntuados (las lecturas del panel cubren 29 de los últimos 30 días), y el balance de energía de 7 días lee 1.0413 en la semana hasta el 2026-12-02: la solar del panel frente a lo que explican los flujos medidos de la propia planta en 7 días completos, con constantes diurnas medidas contra el propio medidor solar de cada Core y constantes nocturnas reajustadas sobre las propias noches del panel del 2026-10-22 al 2026-11-18; la energía diurna de la batería leída a la escala que muestran esas noches (ranura 1 1.027, ranura 2 1.043, ranura 3 1.028) (se rechaza por encima de 1.05). La alarma de autonomía no lee estas lecturas: solo cuenta la solar de los Cores que informan la suya.",
  pushEn: " Solar from the panel's readings (7-day energy balance 1.0413, refused above 1.05).",
  pushEs: " Solar de las lecturas del panel (balance de energía de 7 días 1.0413, se rechaza por encima de 1.05).",
  cardSub: "balance 1.0413 ≤ 1.05",
  log: "night-charge: solar basis as of 2026-12-03 — the panel's own per-slot readings (panel) — slot 1 the panel's reading, slot 2 the panel's reading, slot 3 the panel's reading; 7-day energy balance 1.0413 (max of the last 7 windows 1.0413, refused above 1.05; 14 whole field days, the newest 2026-12-02); daylight alone 1.0240 (1.0338 at the nights' scale), nights −0.18 kWh a night on the panel's own nights (slot 1 26 nights, slot 2 26, slot 3 26, 2026-10-22..2026-11-18; −1.37 on the Cores' fit); scale slot 1 1.027, slot 2 1.043, slot 3 1.028; 1.0313 without the scale guard",
  // every slot-day's solar × 1.08
  refusalEn: "the 7-day energy balance read 1.1246 on the week to 2026-12-02, above 1.05 (1.1060 on daylight hours alone; its nights closed at −0.18 kWh a night against night constants refitted on the panel's own nights of 2026-10-22 to 2026-11-18; the daylight battery energy read at the scale those nights show (slot 1 1.027, slot 2 1.043, slot 3 1.028)); the readings are not used again before the weeks ending on 7 later whole days have all passed",
  refusalEs: "el balance de energía de 7 días leyó 1.1246 en la semana hasta el 2026-12-02, por encima de 1.05 (1.1060 solo en horas de sol; sus noches cerraron en −0.18 kWh por noche frente a constantes nocturnas reajustadas sobre las propias noches del panel del 2026-10-22 al 2026-11-18; la energía diurna de la batería leída a la escala que muestran esas noches (ranura 1 1.027, ranura 2 1.043, ranura 3 1.028)); las lecturas no vuelven a usarse antes de que pasen todas las semanas que terminan en 7 días completos posteriores",
  refusedEn: " The panel's own solar readings are not used tonight: the 7-day energy balance read 1.1246 on the week to 2026-12-02, above 1.05 (1.1060 on daylight hours alone; its nights closed at −0.18 kWh a night against night constants refitted on the panel's own nights of 2026-10-22 to 2026-11-18; the daylight battery energy read at the scale those nights show (slot 1 1.027, slot 2 1.043, slot 3 1.028)); the readings are not used again before the weeks ending on 7 later whole days have all passed.",
  refusalLog: "night-charge: solar basis as of 2026-12-03 — the panel's own readings are not used: the 7-day energy balance read 1.1246 on the week to 2026-12-02, above 1.05 (1.1060 on daylight hours alone; its nights closed at −0.18 kWh a night against night constants refitted on the panel's own nights of 2026-10-22 to 2026-11-18; the daylight battery energy read at the scale those nights show (slot 1 1.027, slot 2 1.043, slot 3 1.028)); the readings are not used again before the weeks ending on 7 later whole days have all passed — slot 1 the panel's reading, slot 2 the panel's reading, slot 3 the panel's reading; 7-day energy balance 1.1246 (max of the last 7 windows 1.1246, refused above 1.05; 14 whole field days, the newest 2026-12-02); daylight alone 1.1060 (1.1165 at the nights' scale), nights −0.18 kWh a night on the panel's own nights (slot 1 26 nights, slot 2 26, slot 3 26, 2026-10-22..2026-11-18; −1.37 on the Cores' fit); scale slot 1 1.027, slot 2 1.043, slot 3 1.028; 1.1138 without the scale guard",
};

test('★★★ v1.212.0 the 12-03 week added up from the table\'s day sums — 187.149 kWh of solar on 179.732 kWh of estimate: R 1.0413 on a line of 1.0736, with 7.417 kWh over the estimate and 13.23 allowed — is what the verdict carries, and the plan\'s sentence, the push, the card and the log line (index.ts\'s own code, run) print those figures, in English and Spanish', () => {
  const w = weekSums(E3);
  assert.deepEqual(w.days, ['2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']);
  assert.deepEqual(w.slots, [1, 2, 3]);
  const allowedWh = (w.line - 1) * w.estWh;
  assert.deepEqual(
    [(w.truthWh / 1000).toFixed(3), (w.estWh / 1000).toFixed(3), (w.truthWh / w.estWh).toFixed(4), w.line.toFixed(4), ((w.truthWh - w.estWh) / 1000).toFixed(3), (allowedWh / 1000).toFixed(3)],
    ['187.149', '179.732', '1.0413', '1.0736', '7.417', '13.230']);
  assert.ok(w.estWh < 12_600 * 3 * 7, 'under 12.6 kWh of estimate a slot-day: a low-solar week');
  const v = upperCheck(decemberTable(E3), E3);
  const c = v.checks;
  assert.equal(v.state, 'pass');
  assert.deepEqual(
    [c.ratio?.toFixed(4), c.line?.toFixed(4), c.lowSolar, c.excessKwh?.toFixed(3), c.allowedKwh?.toFixed(3), c.estimateKwh?.toFixed(3), c.newestFieldDay, c.fieldSlots],
    [(w.truthWh / w.estWh).toFixed(4), w.line.toFixed(4), true, ((w.truthWh - w.estWh) / 1000).toFixed(3), (allowedWh / 1000).toFixed(3), (w.estWh / 1000).toFixed(3), w.days[6], w.slots]);
  // the largest ratio of a judged week to its own line, and the share that passes unseen (line ÷ R − 1)
  assert.ok(c.max7OverLine != null && c.max7OverLine <= 1);
  assert.equal(c.blindBandPct, Math.round((w.line / (w.truthWh / w.estWh) - 1) * 1000) / 10);
  // every figure a reader is shown, formatted here from the sums
  const R = (w.truthWh / w.estWh).toFixed(4); const L = w.line.toFixed(4);
  const a1 = (allowedWh / 1000).toFixed(1); const a2 = (allowedWh / 1000).toFixed(2); const e1 = (w.estWh / 1000).toFixed(1);
  const en = plan(v); const es = plan(v, 'es');
  assert.ok(en.includes(`the 7-day energy balance reads ${R} on the week to ${w.days[6]}: `), en);
  assert.ok(en.includes(` (refused above ${L} this week: with little solar the line allows ${a1} kWh over the estimate instead of 5%). `), en);
  assert.ok(es.includes(`el balance de energía de 7 días lee ${R} en la semana hasta el ${w.days[6]}: `), es);
  assert.ok(es.includes(` (se rechaza por encima de ${L} esta semana: con poca solar la línea admite ${a1} kWh sobre la estimación en lugar del 5 %). `), es);
  assert.equal(push(c), ` Solar from the panel's readings (7-day energy balance ${R}, refused above ${L} in this low-solar week).`);
  assert.equal(push(c, 'es'), ` Solar de las lecturas del panel (balance de energía de 7 días ${R}, se rechaza por encima de ${L} en esta semana de poca solar).`);
  assert.deepEqual(card(c), { value: 'panel solar', sub: `balance ${R} ≤ ${L} (low-solar week)` });
  const line = logLine(planning(v), null, E3);
  assert.ok(line.includes(`; 7-day energy balance ${R} (max of the last 7 windows ${R}, refused above ${L} (low-solar week: ${a2} kWh allowed on an estimate of ${e1} kWh; 1.05 otherwise); 14 whole field days, the newest ${w.days[6]})`), line);
  // The low-solar words are the only difference from v1.211.0's sentence, push, card and log line.
  assert.equal(en.replace(`(refused above ${L} this week: with little solar the line allows ${a1} kWh over the estimate instead of 5%)`, '(refused above 1.05)'), V1211.planEn);
  assert.equal(es.replace(`(se rechaza por encima de ${L} esta semana: con poca solar la línea admite ${a1} kWh sobre la estimación en lugar del 5 %)`, '(se rechaza por encima de 1.05)'), V1211.planEs);
  assert.equal(push(c).replace(`refused above ${L} in this low-solar week`, 'refused above 1.05'), V1211.pushEn);
  assert.equal(push(c, 'es').replace(`se rechaza por encima de ${L} en esta semana de poca solar`, 'se rechaza por encima de 1.05'), V1211.pushEs);
  assert.equal(line.replace(`refused above ${L} (low-solar week: ${a2} kWh allowed on an estimate of ${e1} kWh; 1.05 otherwise)`, 'refused above 1.05'), V1211.log);
  // The Spanish names no English word of the new clause.
  for (const s of [es, push(c, 'es')]) assert.ok(!/low-solar|this week|refused|allows|allowed|estimate\b|instead/.test(s), s);
});

test('★★★ v1.212.0 a week that is not a low-solar one reads v1.211.0\'s own bytes: with the allowance at 0, and on a verdict that carries none of v1.212.0\'s figures, the plan\'s sentence, the push, the card and the log line are the literals v1.211.0 returned on the same table (EN and ES)', () => {
  const T = decemberTable(E3);
  const v = upperCheck(T, E3);
  const v0 = upperCheck(off(T), E3);
  assert.deepEqual([v.checks.lowSolar, v0.checks.lowSolar, v0.checks.line, v0.checks.ratio], [true, false, 1.05, v.checks.ratio]);
  const asBuiltBefore: UcVerdict = { ...v, checks: beforeChecks(v.checks) };
  for (const [name, x] of [['the allowance at 0', v0], ['none of the new figures', asBuiltBefore], ['lowSolar false beside a higher line', { ...v, checks: { ...v.checks, lowSolar: false } }],
    ['lowSolar true and no line', { ...v, checks: { ...v.checks, line: null } }]] as Array<[string, UcVerdict]>) {
    assert.equal(plan(x), V1211.planEn, name);
    assert.equal(plan(x, 'es'), V1211.planEs, name);
    assert.equal(push(x.checks), V1211.pushEn, name);
    assert.equal(push(x.checks, 'es'), V1211.pushEs, name);
    assert.deepEqual(card(x.checks), { value: 'panel solar', sub: V1211.cardSub }, name);
    assert.equal(logLine(planning(x), null, E3), V1211.log, name);
  }
  // The log line is written once per state: the same selection again logs nothing.
  const { fns, lines } = fromIndex();
  fns.logPvBasisOnChange(planning(v), null, E3, { cushionOnly: null });
  fns.logPvBasisOnChange(planning(v), null, E3, { cushionOnly: null });
  assert.equal(lines.length, 1);
});

test('★★★ v1.212.0 a refusal in a low-solar week (every slot-day\'s solar × 1.08 on the 12-03 table): R, the line, the kWh over the estimate and the kWh allowed in the sentence and the log line are those of the day sums; with the allowance at 0, and on a reason that carries none of the new figures, the refusal is v1.211.0\'s own bytes', () => {
  const w = weekSums(E3, 1.08);
  const T = scaled(decemberTable(E3), 1.08);
  const v = upperCheck(T, E3);
  const r = v.reason!;
  assert.equal(v.state, 'refused');
  assert.equal(r.code, 'balance');
  const R = (w.truthWh / w.estWh).toFixed(4); const L = w.line.toFixed(4);
  const over = ((w.truthWh - w.estWh) / 1000).toFixed(2); const allowed = (((w.line - 1) * w.estWh) / 1000).toFixed(2);
  assert.deepEqual([R, L, over, allowed], ['1.1246', '1.0736', '22.39', '13.23']);
  // without the %-scale guard the week is over its own line as well (1.1138 on 1.0729): no "guard alone" clause
  assert.ok(w.truthWh / w.estUnguardedWh > w.lineUnguarded);
  const en = pvBasisReasonText(r); const es = pvBasisReasonText(r, 'es');
  assert.ok(en.startsWith(`the 7-day energy balance read ${R} on the week to ${w.days[6]}, above ${L} (the line of a low-solar week: ${over} kWh over the estimate, ${allowed} allowed; `), en);
  assert.ok(es.startsWith(`el balance de energía de 7 días leyó ${R} en la semana hasta el ${w.days[6]}, por encima de ${L} (la línea de una semana de poca solar: ${over} kWh sobre la estimación, ${allowed} admitidos; `), es);
  assert.ok(!/low-solar|allowed|over the estimate|the line of/.test(es), es);
  // The clause is the only difference from v1.211.0's refusal.
  assert.equal(en.replace(`above ${L} (the line of a low-solar week: ${over} kWh over the estimate, ${allowed} allowed; `, 'above 1.05 ('), V1211.refusalEn);
  assert.equal(es.replace(`por encima de ${L} (la línea de una semana de poca solar: ${over} kWh sobre la estimación, ${allowed} admitidos; `, 'por encima de 1.05 ('), V1211.refusalEs);
  const line = logLine(refusedSel(v), r, E3, {});
  assert.ok(line.includes(`the panel's own readings are not used: ${en} — slot 1 the panel's reading`), line);
  assert.ok(line.includes(`; 7-day energy balance ${R} (max of the last 7 windows ${R}, refused above ${L} (low-solar week: ${allowed} kWh allowed on an estimate of ${(w.estWh / 1000).toFixed(1)} kWh; 1.05 otherwise); `), line);
  // v1.211.0's bytes: the allowance at 0, and a reason and a verdict built before the figures existed.
  const v0 = upperCheck(off(T), E3);
  const r0 = v0.reason!;
  assert.deepEqual([v0.state, r0.code], ['refused', 'balance']);
  for (const [name, x] of [['the allowance at 0', r0], ['none of the new figures', beforeReason(r)]] as Array<[string, PvBasisReason]>) {
    assert.equal(pvBasisReasonText(x), V1211.refusalEn, name);
    assert.equal(pvBasisReasonText(x, 'es'), V1211.refusalEs, name);
    assert.equal(pvBasisRefusedText(x), V1211.refusedEn, name);
  }
  assert.equal(logLine(refusedSel(v0), r0, E3, {}), V1211.refusalLog);
  assert.equal(logLine(refusedSel({ ...v, checks: beforeChecks(v.checks) }), beforeReason(r), E3, {}), V1211.refusalLog);
});

test('★★★ v1.212.0 the plan row\'s figures (index.ts\'s pvSelectionExtras, run): the week\'s line and estimate are carried exactly where the ratio is — on a plan on the readings and on a refused one — and are null on a published night, on a verdict of another evening, on a verdict with no ratio and on one built before the figures existed; no other key of the row moves', () => {
  const w = weekSums(E3);
  const T = decemberTable(E3);
  const v = upperCheck(T, E3);
  const fig = (x: Record<string, unknown>): unknown[] => [x.pvUpperRatio, x.pvUpperLine, x.pvUpperEstimateKwh];
  const onReadings = extrasOf(planning(v), null, E3);
  assert.deepEqual(fig(onReadings), [1.0413, 1.0736, 179.732]);
  assert.deepEqual(fig(onReadings), [Number((w.truthWh / w.estWh).toFixed(4)), Number(w.line.toFixed(4)), Number((w.estWh / 1000).toFixed(3))]);
  const vr = upperCheck(scaled(T, 1.08), E3);
  assert.deepEqual(fig(extrasOf(refusedSel(vr), vr.reason, E3)), [1.1246, 1.0736, 179.732], 'a refused evening carries the line it was refused above');
  const v0 = upperCheck(off(T), E3);
  assert.deepEqual(fig(extrasOf(planning(v0), null, E3)), [1.0413, 1.05, 179.732], 'not a low-solar week: the line is 1.05');
  // null exactly where the ratio is
  assert.deepEqual(fig(extrasOf({ use: 'published', published: true, transient: false, verdict: v }, null, E3)), [null, null, null], 'a published night');
  assert.deepEqual(fig(extrasOf(planning(v), null, '2026-12-05')), [null, null, null], 'a verdict of another evening');
  assert.deepEqual(fig(extrasOf({ use: 'published', published: false, transient: true, verdict: null }, null, E3)), [null, null, null], 'no verdict');
  const noRatio: UcVerdict = { ...v, checks: { ...v.checks, ratio: null } };
  assert.deepEqual(fig(extrasOf(refusedSel(noRatio), null, E3)), [null, null, null], 'a verdict with no ratio keeps no line beside it');
  const built1211 = extrasOf(planning({ ...v, checks: beforeChecks(v.checks) }), null, E3);
  assert.deepEqual(fig(built1211), [1.0413, null, null], 'a verdict built before v1.212.0: null, never undefined');
  assert.ok('pvUpperLine' in built1211 && 'pvUpperEstimateKwh' in built1211);
  // every other key is what the same verdict gives without the figures
  const strip = (x: Record<string, unknown>): Record<string, unknown> => { const o = { ...x }; delete o.pvUpperLine; delete o.pvUpperEstimateKwh; return o; };
  assert.deepEqual(strip(onReadings), strip(built1211));
  assert.deepEqual(Object.keys(onReadings).filter((k) => !(k in strip(onReadings))), ['pvUpperLine', 'pvUpperEstimateKwh']);
});

test('★★ v1.212.0 each judged week is held to its own line: on the kept record, ×1.03 on every slot from 10-20 through 10-31 passes on the evening of 11-03 with the largest ratio of the 7 weeks (1.0513, a week on a line of 1.0520) above the newest week\'s line (1.0510); max7OverLine (0.9999) is the figure at or under 1, and the 1.05 line alone refuses that evening', () => {
  const E = '2026-11-03';
  const table = assembleUcTable(recordSources(E, { fault: { scale: 1.03, fromDay: '2026-10-20', toDay: '2026-10-31' } }), E).table;
  const v = upperCheck(table, E);
  const c = v.checks;
  assert.equal(v.state, 'pass');
  assert.deepEqual([c.ratio, c.max7, c.line, c.lowSolar, c.max7OverLine], [1.0141, 1.0513, 1.051, true, 0.9999]);
  assert.ok(c.max7! > c.line! && c.max7OverLine! <= 1, 'max7 is not compared with the newest week\'s line');
  // The card and the push compare the newest week with its own line, which holds.
  assert.deepEqual(card(c), { value: 'panel solar', sub: 'balance 1.0141 ≤ 1.0510 (low-solar week)' });
  const v0 = upperCheck(off(table), E);
  assert.deepEqual([v0.state, v0.reason?.code, v0.checks.max7], ['refused', 'balance', 1.0513]);
});
