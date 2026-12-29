/**
 * heldScopeAndTaperCeiling.test.ts — ★★★ v1.210.2: two of the ledger's remaining dependencies on the Cores' telemetry.
 *
 * 1. THE HELD VERDICT ON WHAT A FIGURE READS. Held telemetry withholds a figure only on the devices it reads: a panel row's PV
 *    (the per-slot resolver) reads the panel for a P slot and that slot's Core for a C slot, so a Core no slot of the row reads
 *    withholds nothing — on the row's own figure, its note, its log line, its shadow window, and the held repair, which must not
 *    reset such a row sweep after sweep, and still re-captures, once its span is restored, a row 1.210.1 left empty for such a
 *    Core. A Core a C slot reads, and the panel a P slot reads, still withhold it. With no home Core
 *    held, the scorer and the repair, as index.ts writes them, give 1.210.1's columns and log lines to the letter: the 1.210.1 text of
 *    each function is rebuilt from today's by undoing this release's hunks (each found exactly once) and run beside it.
 * 2. THE CHARGE-TAPER CEILING. A Core's own chgMaxSoc only while its projection is a fresh reading that carries one; a dark Core,
 *    and a fresh one that reports none, counts at 100, the most a ceiling can be (the panel reports no charge ceiling of its own:
 *    its force-charge ceiling is a different setting). Every Core fresh and reporting one: 1.210.1's array, element for element (its
 *    body is kept below verbatim). The consumers move only upward: the mid-day cost leg's taper line and ceiling, and fewer days
 *    marked saturated.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { siteTimeZone, zonedWallTimeMs, addDaysYmd } from '../src/siteTime.js';
import {
  ledgerPvHeldScope, panelRowPvScope, panelPvHeld, heldLedgerRepair, heldLedgerVerdict, heldSides, shadowWindowActuals, shadowWindowPanelPv,
  shadowWindowHeld,
  pvSaturationColumns, forecastSpanRecaptureHorizonMs, type PanelAdmission, type LedgerHeldSpan,
} from '../src/nightLedgerScoring.js';
import { middayShadowLedgerColumns, costLegSizing, shadowCycleConfig, type MiddayShadowRecord, type ShadowLegSummary } from '../src/middayShadow.js';
import { chargeCeilingPctsOf, meanChargeCeilingPct, saturationThresholdPct, DEFAULT_CHARGE_CEILING_PCT } from '../src/chargeTaper.js';
import { costCeilingKwh } from '../src/nightChargeAdvisor.js';
import { buildApsREvModel } from '../src/tariff.js';
import type { NightLedgerRow } from '../src/recorder.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

/* ─── index.ts functions, as the file writes them, each name resolved from the module index.ts imports it from ─── */

const srcUrl = (rel: string): URL => new URL(`../src/${rel}`, import.meta.url);
const INDEX = readFileSync(srcUrl('index.ts'), 'utf8');

function topLevelFunction(head: string): string {
  const at = INDEX.indexOf(`\n${head}`);
  assert.ok(at >= 0 && INDEX.indexOf(`\n${head}`, at + 1) < 0, `index.ts has one ${head}`);
  const end = INDEX.indexOf('\n}\n', at);
  return INDEX.slice(at + 1, end + 2);
}
const oneLine = (name: string): string => new RegExp(`^function ${name}\\(.*\\}$`, 'm').exec(INDEX)![0];
const IMPORTS = new Map<string, { mod: string; name: string }>();
for (const m of INDEX.matchAll(/^import\s+(type\s+)?\{([\s\S]*?)\}\s+from\s+'([^']+)';/gm)) {
  if (m[1] != null) continue;
  for (const raw of m[2].replace(/\/\/[^\n]*/g, '').split(',')) {
    const mm = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(raw.trim());
    if (mm != null) IMPORTS.set(mm[2] ?? mm[1], { mod: m[3], name: mm[1] });
  }
}
/** Every name of `text` index.ts imports from one of its own modules (the configuration excepted: a stub). */
async function importsOf(text: string): Promise<Record<string, unknown>> {
  const words = new Set(text.match(/\b[A-Za-z_$][\w$]*\b/g) ?? []);
  const out: Record<string, unknown> = {};
  for (const [local, { mod, name }] of IMPORTS) {
    if (!words.has(local) || local === 'config' || !mod.startsWith('./')) continue;
    const ns: Record<string, unknown> = await import(srcUrl(`${mod.slice(2, -3)}.ts`).href);
    assert.ok(name in ns, `${mod} exports ${name}`);
    out[local] = ns[name];
  }
  return out;
}
function compileIn<T>(text: string, fnName: string, scope: Record<string, unknown>): T {
  const proxy = new Proxy(scope, { has: (t, k) => typeof k === 'string' && k in t });
  // eslint-disable-next-line no-new-func
  return new Function('__scope', `with (__scope) { return (function () {\n${transformSync(text, { loader: 'ts' }).code}\nreturn ${fnName};\n})(); }`)(proxy) as T;
}
/** `text` with each [today, 1.210.1] hunk undone; each must be found exactly once. */
function undo(text: string, hunks: ReadonlyArray<readonly [string, string]>): string {
  let out = text;
  for (const [now, was] of hunks) {
    assert.equal(out.split(now).length, 2, `the 1.210.2 hunk is in index.ts once: ${now.slice(0, 90)}`);
    out = out.replace(now, was);
  }
  return out;
}

const SCORER = topLevelFunction('function scoreNightRow(');
const REPAIR = topLevelFunction('function repairHeldNightOutcomes(');
const SWEEP = topLevelFunction('function remeasurePendingShadowPv(');
const CEILINGS = topLevelFunction('function homeChgMaxSocPcts(');
const LOOKUP = 'houseSrc.find((x) => x.slot === slot && x.isConnected === true && typeof x.sn === \'string\')?.sn ?? null';
const SCORER_V1210_1 = undo(SCORER, [
  [`  // ★★★ v1.210.2 — over the devices the row's figures read (ledgerPvHeldScope): on a panel row the PV side is the Cores of its C
  // slots only, so a Core no slot reads withholds nothing; every home Core on every other row, as before. The slot lookup is the
  // house panel's own connector table, the one the per-slot resolver reads below.
  const houseSrc = (findShp2(store.get().devices)?.projection?.sources ?? []) as Array<{ slot?: number; sn?: string; isConnected?: boolean }>;
  const coreOfSlot = (slot: number): string | null => ${LOOKUP};
  const pvScope = ledgerPvHeldScope(y, [...homeSns], coreOfSlot);
`, ''],
  ['    coreSns: pvScope.coreSns, panelSn: shp2Sn, span: { startMs: fcSpanStart, endMs: fcSpanEnd },', '    coreSns: [...homeSns], panelSn: shp2Sn, span: { startMs: fcSpanStart, endMs: fcSpanEnd },'],
  ['  if (panelRow) {\n    panelPv = panelRowPvActual({', '  if (panelRow) {\n    const houseSrc = (findShp2(store.get().devices)?.projection?.sources ?? []) as Array<{ slot?: number; sn?: string; isConnected?: boolean }>;\n    panelPv = panelRowPvActual({'],
  ['      coreOfSlot,\n', `      coreOfSlot: (slot) => ${LOOKUP},\n`],
  [`    // ★★★ v1.210.2 — held on a device it reads: a C slot's Core (the verdict's PV side, over pvScope), or the panel where a P slot reads it.
    const held = panelPvHeld(pvScope, heldSide);`, '    const held = heldSide.pv || heldSide.load;'],
  [`    // v1.210.2 — the devices that withheld it: the Cores it reads, and the panel where a P slot reads it.
    const heldParts = heldVerdict != null && panelPvHeld(pvScope, heldSide)
      ? [...heldVerdict.pv, ...(pvScope.readsPanel ? heldVerdict.load : [])].map(`, `    const heldParts = heldVerdict != null && (heldSide.pv || heldSide.load)
      ? [...heldVerdict.pv, ...heldVerdict.load].map(`],
]);
const REPAIR_V1210_1 = undo(REPAIR, [
  ['    const homeCoreSns = [...shp2ConnectedDpuSns(store.get().devices)];', '    const coreSns = [...shp2ConnectedDpuSns(store.get().devices)];'],
  [`    // ★★★ v1.210.2 — per row, the Cores its PV actual reads (ledgerPvHeldScope, the scope its capture's verdict is taken over, on the
    // same connector table): a panel row is never reset, sweep after sweep, for a Core none of its slots reads. A restored span is read
    // on every home Core, as before: a row an earlier release left empty for a Core it does not read is re-captured once that span is
    // restored, and its re-capture then names no such Core.
    const houseSlots = (findShp2(store.get().devices)?.projection?.sources ?? []) as Array<{ slot?: number; sn?: string; isConnected?: boolean }>;
    const coreOfSlot = (slot: number): string | null => houseSlots.find((x) => x.slot === slot && x.isConnected === true && typeof x.sn === 'string')?.sn ?? null;
`, ''],
  ['      const coreSns = ledgerPvHeldScope(y, homeCoreSns, coreOfSlot).coreSns;\n', ''],
  ['{ spans, coreSns, restoredCoreSns: homeCoreSns, panelSn: shp2Sn,', '{ spans, coreSns, panelSn: shp2Sn,'],
]);
/** 1.210.1's homeChgMaxSocPcts, verbatim. */
const CEILINGS_V1210_1 = `function homeChgMaxSocPcts(): Array<number | null> {
  const devices = store.get().devices;
  const home = shp2ConnectedDpuSns(devices);
  return Object.values(devices)
    .filter((d) => home.has(d.sn))
    .map((d) => {
      const v = (d.projection as { chgMaxSoc?: unknown } | null | undefined)?.chgMaxSoc;
      return Number.isFinite(v) ? Number(v) : null;
    });
}
`;

/* ─── the world the functions read ─── */

type Sample = { ts: number; value: number };
interface World {
  devices: Record<string, Any>;
  series: Map<string, (ts: number) => number | null>;
  held: LedgerHeldSpan[];
  /** Held spans since restored to the history (recorder.restoredHeldSpans). */
  restored: LedgerHeldSpan[];
  admission: PanelAdmission | null;
}
interface Run { logs: Array<{ level: string; text: string }>; writes: Array<{ day: string; cols: Record<string, unknown> }>; row: Record<string, unknown> }
const FIVE_MIN = 5 * 60_000;
const HOUR = 3_600_000;
let world: World | null = null;
let current: Run | null = null;
const recorder = new Proxy({}, {
  get(_t, prop: string) {
    if (prop === 'query') {
      return (sn: string, metric: string, a: number, b: number): Sample[] => {
        const f = world!.series.get(`${sn}|${metric}`);
        const out: Sample[] = [];
        if (f != null) for (let ts = a; ts < b; ts += FIVE_MIN) { const v = f(ts); if (v != null) out.push({ ts, value: v }); }
        return out;
      };
    }
    if (prop === 'heldSpans') {
      return (a: number, b: number): LedgerHeldSpan[] => world!.held
        .filter((h) => h.endMs > a && h.startMs < b).map((h) => ({ ...h, startMs: Math.max(h.startMs, a), endMs: Math.min(h.endMs, b) }));
    }
    if (prop === 'restoredHeldSpans') return (a: number, b: number): LedgerHeldSpan[] => world!.restored.filter((h) => h.endMs > a && h.startMs < b);
    if (prop === 'heldRowsWithin') return (): boolean => true;
    if (prop === 'recordNightOutcome') {
      return (day: string, cols: Record<string, unknown>): void => { current!.writes.push({ day, cols }); Object.assign(current!.row, cols); };
    }
    return undefined;
  },
});
const log = (level: string) => (text: string): void => { current!.logs.push({ level, text }); };
const app = { log: { warn: log('warn'), info: log('info'), error: log('error'), debug: log('debug'), trace: log('trace'), fatal: log('fatal') } };
const store = { get: () => ({ devices: world!.devices }) };
const SWEEP_DAYS = Number(/^const LEDGER_BACKFILL_SWEEP_DAYS = (\d+);$/m.exec(INDEX)![1]);
const RETENTION_DAYS = 30;
const HORIZON_MS = forecastSpanRecaptureHorizonMs(RETENTION_DAYS, SWEEP_DAYS);
let bootMemo = new Set<string>();
async function scopeFor(text: string): Promise<Record<string, unknown>> {
  const s: Record<string, unknown> = {
    ...(await importsOf(text)), recorder, app, store, config: { retentionDays: RETENTION_DAYS }, LEDGER_BACKFILL_SWEEP_DAYS: SWEEP_DAYS,
    PV_LEDGER_MIN_CORE_COVERAGE: Number(/^export const PV_LEDGER_MIN_CORE_COVERAGE = ([\d.]+);$/m.exec(INDEX)![1]),
    homeChgMaxSocPcts: (): Array<number | null> => [],
  };
  Object.defineProperty(s, 'panelAdmissionMem', { get: () => world!.admission, enumerable: true });
  Object.defineProperty(s, 'shadowPvRemeasuredThisBoot', { get: () => bootMemo, enumerable: true });
  return s;
}
type Scorer = (y: NightLedgerRow, s: unknown, shp2Sn: string, nowMs: number, supersededBy?: string | null) => void;
type RowSweep = (rows: NightLedgerRow[], shp2Sn: string, nowMs: number) => unknown;
const helpers = `${oneLine('round2')}\n${oneLine('round1')}\n`;
const scoreNow = compileIn<Scorer>(`${helpers}${SCORER}`, 'scoreNightRow', await scopeFor(SCORER));
const scoreWas = compileIn<Scorer>(`${helpers}${SCORER_V1210_1}`, 'scoreNightRow', await scopeFor(SCORER_V1210_1));
const repairNow = compileIn<RowSweep>(REPAIR, 'repairHeldNightOutcomes', await scopeFor(REPAIR));
const repairWas = compileIn<RowSweep>(REPAIR_V1210_1, 'repairHeldNightOutcomes', await scopeFor(REPAIR_V1210_1));
const sweepNow = compileIn<RowSweep>(SWEEP, 'remeasurePendingShadowPv', await scopeFor(SWEEP));
const ceilingsNow = compileIn<() => Array<number | null>>(CEILINGS, 'homeChgMaxSocPcts', await scopeFor(CEILINGS));
const ceilingsWas = compileIn<() => Array<number | null>>(CEILINGS_V1210_1, 'homeChgMaxSocPcts', await scopeFor(CEILINGS_V1210_1));

const TZ = siteTimeZone();
const D = '2026-11-24';
const D1 = addDaysYmd(D, 1);
const D2 = addDaysYmd(D, 2);
const at = (ymd: string, h: number, m = 0): number => zonedWallTimeMs(ymd, h, m, TZ);
const ISSUED = at(D, 21, 30);
const WIN_START = at(D, 23);
const WIN_END = at(D1, 5);
const SHADOW_START = at(D1, 10);
const SHADOW_END = at(D1, 15);
const NOW = at(D2, 10);
const PANEL = 'PANEL-A';
const CORES = ['CORE-1', 'CORE-2', 'CORE-3'];
const W = { p: [1000, 500, 250], c: [600, 400, 200], load: 800 };
const kwhOver = (watts: number, a: number, b: number): number => (watts * ((Math.ceil((b - a) / FIVE_MIN) - 1) * FIVE_MIN)) / HOUR / 1000;
const r2 = (x: number): number => Math.round(x * 100) / 100;
const SPAN_END = ISSUED + 24 * HOUR;
const ADMIT_ALL: PanelAdmission = { asOfDay: D2, builtAtMs: at(D2, 9, 30), slotDays: { 1: [D, D1], 2: [D, D1], 3: [D, D1] } };
const NOT_PASSED: PanelAdmission = { ...ADMIT_ALL, slotDays: { ...ADMIT_ALL.slotDays, 1: [D1] } };

interface Telemetry {
  /** The Cores whose pv_total is recorded (1-based); the panel's own readings are always there. */
  cores?: number[];
  held?: LedgerHeldSpan[];
  restored?: LedgerHeldSpan[];
  /** src3_pv_w missing over the first 40 five-minute buckets (a slot thin over the night). */
  slot3Thin?: boolean;
}
function worldOf(t: Telemetry, admission: PanelAdmission | null): World {
  const series = new Map<string, (ts: number) => number | null>();
  W.p.forEach((w, k) => series.set(`${PANEL}|src${k + 1}_pv_w`, (ts) => (t.slot3Thin && k === 2 && ts < ISSUED + 40 * FIVE_MIN ? null : w)));
  series.set(`${PANEL}|panel_load`, () => W.load);
  series.set(`${PANEL}|backup_pct`, () => 60);
  series.set(`${PANEL}|grid_home_w`, () => 0);
  for (const n of t.cores ?? []) series.set(`${CORES[n - 1]}|pv_total`, () => W.c[n - 1]);
  const devices: Record<string, Any> = {
    [PANEL]: { sn: PANEL, deviceName: 'House panel', projection: { kind: 'shp2', sources: CORES.map((sn, i) => ({ slot: i + 1, sn, isConnected: true })) } },
    ...Object.fromEntries(CORES.map((sn, i) => [sn, { sn, deviceName: `Core ${i + 1}` }])),
  };
  return { devices, series, held: t.held ?? [], restored: t.restored ?? [], admission };
}
function leg(role: 'backup' | 'cost', panelPvAsOfDay?: string): ShadowLegSummary {
  return {
    role, kind: role === 'cost' ? 'midday' : 'overnight', windowStartMs: role === 'cost' ? SHADOW_START : WIN_START,
    windowEndMs: role === 'cost' ? SHADOW_END : WIN_END, basisComplete: false, chargeTonight: false, reservePct: null, reserveBasis: null,
    levelPct: null, buyKwh: null, expectedBuyKwh: null, wouldArm: false, disposition: 'not armed — the plan basis is incomplete',
    windowPvP50Kwh: 9.1, windowLoadP50Kwh: 4.2, ...(panelPvAsOfDay != null ? { panelPvAsOfDay } : {}),
  } as unknown as ShadowLegSummary;
}
const SHADOW = middayShadowLedgerColumns({
  version: 1, day: D, computedAtMs: at(D, 21, 40), why: 'midday', mode: 'advisory', backup: leg('backup', D), backupB: null,
  cost: leg('cost', D), refresh: null, note: null,
} as unknown as MiddayShadowRecord);

type Basis = { pv_basis: string; pv_basis_slots: string | null };
const CORES_ROW: Basis = { pv_basis: 'cores', pv_basis_slots: null };
const PANEL_ROW: Basis = { pv_basis: 'panel', pv_basis_slots: '1:P,2:P,3:P' };
/** Slot 2 on its Core's meter (CORE-2). */
const MIXED_ROW: Basis = { pv_basis: 'mixed', pv_basis_slots: '1:P,2:C,3:P' };
/** Slot 1 on its Core's meter (CORE-1): CORE-2 is a P slot's Core here. */
const MIXED_ROW_1C: Basis = { pv_basis: 'mixed', pv_basis_slots: '1:C,2:P,3:P' };

function rowOf(basis: Basis): NightLedgerRow {
  return {
    plan_date: D, issued_at_ms: ISSUED, algo_version: 3, objective: 'cost', confidence_tier: 'normal',
    window_start_ms: WIN_START, window_end_ms: WIN_END, min_proj_soc_pct: 35, target_soc_pct: 60, buy_kwh: 0, required_extra_kwh: 0,
    pv_p10_kwh: 20, pv_p50_kwh: 30, pv_p90_kwh: 45, load_p10_kwh: 15, load_p50_kwh: 19, load_p90_kwh: 25,
    reserve_floor_pct: 10, cushion_pct: 10, rationale: '', pv_model_sns: [...CORES].sort().join(','), pv_upper_ratio: 0.97,
    actual_pv_basis: null, ...basis, ...SHADOW,
  } as unknown as NightLedgerRow;
}
function capture(scorer: Scorer, basis: Basis, t: Telemetry, admission: PanelAdmission | null = ADMIT_ALL, nowMs = NOW): Run {
  world = worldOf(t, admission);
  current = { logs: [], writes: [], row: {} };
  const spans = { windowStart: WIN_START, windowEnd: WIN_END, onpeak: null, scoreSpanEnd: WIN_END + 16 * HOUR, completeMs: WIN_END + 16 * HOUR, windowKnown: true };
  scorer(rowOf(basis), spans, PANEL, nowMs, null);
  const run = current;
  current = null;
  return run;
}
function sweep(fn: RowSweep, rows: NightLedgerRow[], t: Telemetry, admission: PanelAdmission | null = ADMIT_ALL): Run & { ret: unknown } {
  world = worldOf(t, admission);
  current = { logs: [], writes: [], row: {} };
  const ret = fn(rows, PANEL, NOW);
  const run = current;
  current = null;
  return { ...run, ret };
}
const captured = (basis: Basis, t: Telemetry, admission: PanelAdmission | null = ADMIT_ALL, nowMs = NOW): NightLedgerRow =>
  ({ ...rowOf(basis), ...capture(scoreNow, basis, t, admission, nowMs).row }) as unknown as NightLedgerRow;
const pvLines = (r: Run): string[] => r.logs.filter((l) => /actual_pv_kwh/.test(l.text)).map((l) => `${l.level}: ${l.text}`);
const night = (sn: string, h = 2): LedgerHeldSpan => ({ sn, startMs: ISSUED + HOUR, endMs: ISSUED + (1 + h) * HOUR });
const inWindow = (sn: string, h = 2): LedgerHeldSpan => ({ sn, startMs: SHADOW_START + HOUR, endMs: SHADOW_START + (1 + h) * HOUR });
const PANEL_SPAN_KWH = r2(kwhOver(W.p[0] + W.p[1] + W.p[2], ISSUED, SPAN_END));
const MIXED_SPAN_KWH = r2(kwhOver(W.p[0] + W.c[1] + W.p[2], ISSUED, SPAN_END));
const PANEL_WINDOW_KWH = r2(kwhOver(W.p[0] + W.p[1] + W.p[2], SHADOW_START, SHADOW_END));

/* ══ 1. the scope, pure ════════════════════════════════════════════════════════════════════════════════════════════════════════ */

const SLOT_CORE = (slot: number): string | null => CORES[slot - 1] ?? null;

test('★★★ ledgerPvHeldScope: a panel row\'s PV reads the Cores of its C slots and the panel where a P slot reads it; every other row, every home Core', () => {
  const row = (b: Partial<NightLedgerRow>) => ({ pv_basis: null, ...b }) as Pick<NightLedgerRow, 'pv_basis'> & Partial<NightLedgerRow>;
  assert.deepEqual(ledgerPvHeldScope(row(PANEL_ROW), CORES, SLOT_CORE), { coreSns: [], readsPanel: true });
  assert.deepEqual(ledgerPvHeldScope(row(MIXED_ROW), CORES, SLOT_CORE), { coreSns: ['CORE-2'], readsPanel: true });
  assert.deepEqual(ledgerPvHeldScope(row({ pv_basis: 'mixed', pv_basis_slots: '3:C,1:C,2:P' }), CORES, SLOT_CORE), { coreSns: ['CORE-1', 'CORE-3'], readsPanel: true });
  assert.deepEqual(ledgerPvHeldScope(row({ pv_basis: null, actual_pv_basis: '1:P,2:C', pv_basis_slots: '1:P,2:C' }), CORES, SLOT_CORE), { coreSns: ['CORE-2'], readsPanel: true },
    'a row captured as a panel row is one');
  assert.deepEqual(panelRowPvScope('1:C,2:C', SLOT_CORE), { coreSns: ['CORE-1', 'CORE-2'], readsPanel: false });
  // As before (every home Core; either side withholds a panel figure): a Cores row, a row before the panel basis, and every case the
  // resolver withholds on the slots alone.
  const before = { coreSns: CORES, readsPanel: true };
  for (const b of [CORES_ROW, { pv_basis: null, pv_basis_slots: '1:P,2:P,3:P' }, { pv_basis: 'panel', pv_basis_slots: null },
    { pv_basis: 'panel', pv_basis_slots: '' }, { pv_basis: 'panel', pv_basis_slots: '1:P,2:N,3:P' }, { pv_basis: 'panel', pv_basis_slots: '1:X' },
    { pv_basis: 'panel', pv_basis_slots: '1:P,x' }] as Array<Partial<NightLedgerRow>>) {
    assert.deepEqual(ledgerPvHeldScope(row(b), CORES, SLOT_CORE), before, JSON.stringify(b));
  }
  assert.deepEqual(ledgerPvHeldScope(row(MIXED_ROW), CORES, (s) => (s === 2 ? null : SLOT_CORE(s))), before, 'a C slot whose Core is not connected');
  // panelPvHeld: the PV side, or the panel where a P slot reads it.
  for (const pv of [false, true]) {
    for (const load of [false, true]) {
      assert.equal(panelPvHeld({ readsPanel: true }, { pv, load }), pv || load);
      assert.equal(panelPvHeld({ readsPanel: false }, { pv, load }), pv);
    }
  }
});

/* ══ 1. every home Core fresh: 1.210.1 to the letter ═══════════════════════════════════════════════════════════════════════════ */

test('★★★ SOURCE PIN: the rebuilt 1.210.1 functions differ from today\'s only by this release\'s hunks', () => {
  assert.notEqual(SCORER, SCORER_V1210_1);
  assert.ok(!SCORER_V1210_1.includes('pvScope') && !SCORER_V1210_1.includes('panelPvHeld') && !REPAIR_V1210_1.includes('ledgerPvHeldScope'));
  assert.ok(REPAIR_V1210_1.includes('      const r = heldLedgerRepair(y, { spans, coreSns, panelSn: shp2Sn, nowMs, horizonMs, restored });'));
  // The four callers of the ceilings read the same function, unchanged: the ledger's saturation, the shadow's evening and its refresh,
  // and the live morning refresh of a mid-day cost leg. v1.228.0 — and the daytime evening, which sizes the same two legs.
  assert.equal(INDEX.split('homeChgMaxSocPcts()').length - 1, 6, 'its definition and five calls');
  assert.ok(INDEX.includes('nowMs, day, model, cfg, mode: NIGHT_CHARGE_MODE, chgMaxSocPcts: homeChgMaxSocPcts(),'));
  assert.ok(INDEX.includes("socPts: recorder.query(shp2Sn, 'backup_pct', fcSpanStart, fcSpanEnd),\n    chgMaxSocPcts: homeChgMaxSocPcts(),"));
  assert.ok(INDEX.includes('nowMs, day: today, model, cfg, mode: NIGHT_CHARGE_MODE, chgMaxSocPcts: homeChgMaxSocPcts(),'));
  assert.ok(INDEX.includes('const sizing = refreshSizing(model, cur, cfg, homeChgMaxSocPcts());'));
  assert.ok(INDEX.includes('{ chgMaxSocPcts: homeChgMaxSocPcts(), backupHold: null });'));
});

test('★★★ no home Core held: every column, note and log line of the capture is 1.210.1\'s, on every basis, admission and panel state', () => {
  const telemetry: Array<[string, Telemetry]> = [
    ['every Core reporting', { cores: [1, 2, 3] }],
    ['the Cores dark (no samples, nothing held)', { cores: [] }],
    ['one Core dark', { cores: [1, 3] }],
    ['the panel held two hours', { cores: [1, 2, 3], held: [night(PANEL)] }],
    ['the panel held two hours, the Cores dark', { cores: [], held: [night(PANEL)] }],
    ['the panel held half an hour', { cores: [1, 2, 3], held: [night(PANEL, 0.5)] }],
    ['slot 3 thin over the night', { cores: [1, 2, 3], slot3Thin: true }],
    ['the panel held inside the window', { cores: [1, 2, 3], held: [inWindow(PANEL)] }],
  ];
  let n = 0;
  for (const basis of [CORES_ROW, PANEL_ROW, MIXED_ROW, MIXED_ROW_1C]) {
    for (const [label, t] of telemetry) {
      for (const admission of [ADMIT_ALL, null, NOT_PASSED]) {
        const now = capture(scoreNow, basis, t, admission);
        const was = capture(scoreWas, basis, t, admission);
        assert.deepEqual(now, was, `${basis.pv_basis_slots ?? 'cores'} / ${label} / ${admission?.asOfDay ?? 'pending'}`);
        n++;
      }
    }
  }
  assert.equal(n, 96);
  // The cases are not vacuous: figures, NULLs and both kinds of line occur among them.
  assert.equal(capture(scoreNow, PANEL_ROW, { cores: [] }).row.actual_pv_kwh, PANEL_SPAN_KWH);
  assert.equal(capture(scoreNow, MIXED_ROW, { cores: [1, 2, 3] }).row.actual_pv_kwh, MIXED_SPAN_KWH);
  assert.deepEqual(pvLines(capture(scoreNow, PANEL_ROW, { cores: [1, 2, 3], held: [night(PANEL)] })),
    [`warn: night-charge ledger: actual_pv_kwh WITHHELD for ${D} (actual_pv_basis 1:P,2:P,3:P) — held telemetry over the span (House panel 2.0 h with no fresh readings)`]);
});

test('★★★ no home Core held: the held repair does exactly what 1.210.1\'s did, row for row', () => {
  const rows: Array<[string, NightLedgerRow, Telemetry]> = [];
  for (const basis of [CORES_ROW, PANEL_ROW, MIXED_ROW]) {
    // Captured clean; the panel found held over the night after the capture (its load and a P slot's PV).
    rows.push([`${basis.pv_basis} clean, then the panel held`, captured(basis, { cores: [1, 2, 3] }), { cores: [1, 2, 3], held: [night(PANEL)] }]);
    rows.push([`${basis.pv_basis} clean, nothing held`, captured(basis, { cores: [1, 2, 3] }), { cores: [1, 2, 3] }]);
    rows.push([`${basis.pv_basis} captured held`, captured(basis, { cores: [1, 2, 3], held: [night(PANEL)] }), { cores: [1, 2, 3], held: [night(PANEL)] }]);
  }
  for (const [label, row, t] of rows) assert.deepEqual(sweep(repairNow, [row], t), sweep(repairWas, [row], t), label);
  const reset = sweep(repairNow, [rows[0][1]], rows[0][2]);
  assert.equal(reset.ret, true, 'the cases include a reset');
});

/* ══ 1. a held Core withholds only what reads it ═══════════════════════════════════════════════════════════════════════════════ */

test('★★★ a Core no slot of a panel row reads, held two hours: the panel\'s figure, scored, no PV line, no held note (1.210.1: NULL, not scored)', () => {
  for (const [basis, sn, kwh] of [[PANEL_ROW, 'CORE-2', PANEL_SPAN_KWH], [MIXED_ROW_1C, 'CORE-2', r2(kwhOver(W.c[0] + W.p[1] + W.p[2], ISSUED, SPAN_END))],
    [MIXED_ROW, 'CORE-3', MIXED_SPAN_KWH]] as Array<[Basis, string, number]>) {
    const t: Telemetry = { cores: [1, 2, 3], held: [night(sn)] };
    const now = capture(scoreNow, basis, t);
    assert.equal(now.row.actual_pv_kwh, kwh, basis.pv_basis_slots!);
    assert.equal(now.row.scored, 1);
    assert.deepEqual(pvLines(now), []);
    assert.doesNotMatch(String(now.row.score_notes), /telemetry held/i);
    // What the row is with that Core dark and absent (no projection, nothing held): the same row.
    assert.deepEqual(now.row, capture(scoreNow, basis, { cores: [1, 2, 3] }).row, `${basis.pv_basis_slots}: as if it were not held`);
    const was = capture(scoreWas, basis, t);
    assert.equal(was.row.actual_pv_kwh, null);
    assert.equal(was.row.scored, 0);
    assert.match(String(was.row.score_notes), new RegExp(`telemetry held: PV — Core ${sn.slice(-1)} 2\\.0 h`));
  }
});

test('★★★ a Core a C slot reads, held: NULL, not scored, its note and its line name it, as 1.210.1; the panel a P slot reads, held: NULL', () => {
  const t: Telemetry = { cores: [1, 2, 3], held: [night('CORE-2')] };
  const now = capture(scoreNow, MIXED_ROW, t);
  assert.equal(now.row.actual_pv_kwh, null);
  assert.equal(now.row.scored, 0);
  assert.match(String(now.row.score_notes), /telemetry held: PV — Core 2 2\.0 h of the 24 h span/);
  assert.deepEqual(pvLines(now), [`warn: night-charge ledger: actual_pv_kwh WITHHELD for ${D} (actual_pv_basis 1:P,2:C,3:P) — held telemetry over the span (Core 2 2.0 h with no fresh readings)`]);
  assert.deepEqual(now, capture(scoreWas, MIXED_ROW, t), 'that case was already right: unchanged');
  // The panel and an unread Core held together: withheld for the panel, and only the panel is named.
  const both = capture(scoreNow, PANEL_ROW, { cores: [1, 2, 3], held: [night(PANEL), night('CORE-2', 3)] });
  assert.equal(both.row.actual_pv_kwh, null);
  assert.equal(both.row.actual_load_kwh, null);
  assert.deepEqual(pvLines(both), [`warn: night-charge ledger: actual_pv_kwh WITHHELD for ${D} (actual_pv_basis 1:P,2:P,3:P) — held telemetry over the span (House panel 2.0 h with no fresh readings)`]);
  assert.match(String(both.row.score_notes), /telemetry held: load — House panel 2\.0 h of the 24 h span/);
  assert.doesNotMatch(String(both.row.score_notes), /PV — Core/);
  // A row whose every slot reads its Core (the writer never makes one: a panel basis has a P slot): the panel's hold is not its.
  const allC: Basis = { pv_basis: 'mixed', pv_basis_slots: '1:C,2:C,3:C' };
  const coresSum = r2(kwhOver(W.c[0] + W.c[1] + W.c[2], ISSUED, SPAN_END));
  assert.equal(capture(scoreNow, allC, { cores: [1, 2, 3], held: [night(PANEL)] }).row.actual_pv_kwh, coresSum);
  assert.deepEqual(pvLines(capture(scoreNow, allC, { cores: [1, 2, 3], held: [night(PANEL), night('CORE-1')] })),
    [`warn: night-charge ledger: actual_pv_kwh WITHHELD for ${D} (actual_pv_basis 1:C,2:C,3:C) — held telemetry over the span (Core 1 2.0 h with no fresh readings)`]);
  // A Cores row: every home Core, as before (the per-Core gate and its held line).
  const cores = capture(scoreNow, CORES_ROW, { cores: [1, 2, 3], held: [night('CORE-3')] });
  assert.deepEqual(cores, capture(scoreWas, CORES_ROW, { cores: [1, 2, 3], held: [night('CORE-3')] }));
  assert.deepEqual(pvLines(cores), [`warn: night-charge ledger: actual_pv_kwh WITHHELD for ${D} — Core 3 2.0 h of the span had no fresh readings (held telemetry)`]);
});

test('★★★ the shadow\'s window: a Core no slot reads, held inside it, withholds nothing; the Core of a C slot, or the panel, does', () => {
  const unread = capture(scoreNow, PANEL_ROW, { cores: [], held: [inWindow('CORE-1')] });
  assert.equal(unread.row.shadow_window_pv_kwh, PANEL_WINDOW_KWH);
  // 1.210.1's rule (either side, over every home Core) held it: NULL.
  const over = heldSides(heldLedgerVerdict({ spans: [inWindow('CORE-1')], coreSns: CORES, panelSn: PANEL, span: { startMs: SHADOW_START, endMs: SHADOW_END } }));
  assert.equal(over.pv || over.load, true);
  const read = capture(scoreNow, MIXED_ROW, { cores: [1, 2, 3], held: [inWindow('CORE-2')] });
  assert.equal(read.row.shadow_window_pv_kwh, null);
  assert.equal(read.row.shadow_window_load_kwh, r2(kwhOver(W.load, SHADOW_START, SHADOW_END)));
  assert.equal(capture(scoreNow, MIXED_ROW, { cores: [1, 2, 3], held: [inWindow('CORE-1')] }).row.shadow_window_pv_kwh,
    r2(kwhOver(W.p[0] + W.c[1] + W.p[2], SHADOW_START, SHADOW_END)), 'slot 1 reads the panel');
  assert.equal(capture(scoreNow, PANEL_ROW, { cores: [], held: [inWindow(PANEL)] }).row.shadow_window_pv_kwh, null);
  // The pure path: a panel row whose slots do not resolve keeps 1.210.1's rule (either side), and never reaches the panel figure.
  const q = (sn: string, metric: string, a: number, b: number): Sample[] => (sn === PANEL && /^src\d_pv_w$/.test(metric)
    ? Array.from({ length: Math.ceil((b - a) / FIVE_MIN) }, (_, k) => ({ ts: a + k * FIVE_MIN, value: 1000 })) : []);
  const base = {
    row: { ...rowOf(PANEL_ROW), pv_basis_slots: '1:P,2:N' }, nowMs: NOW, homeSns: CORES, queryPv: () => [], queryLoad: () => [],
    held: { spans: () => [inWindow('CORE-1')], panelSn: PANEL },
    panel: { bandAsOfDay: D, panelSn: PANEL, coreOfSlot: SLOT_CORE, query: q, admission: ADMIT_ALL },
  };
  assert.equal(shadowWindowActuals(base)!.pvKwh, null);
  const sides = shadowWindowHeld({ homeSns: CORES, held: base.held }, SHADOW_START, SHADOW_END);
  const pv = (slots: string) => shadowWindowPanelPv({
    row: { ...base.row, pv_basis_slots: slots }, a: SHADOW_START, b: SHADOW_END, held: sides, panel: base.panel,
    heldOn: (coreSns) => shadowWindowHeld({ homeSns: coreSns, held: base.held }, SHADOW_START, SHADOW_END),
  })!;
  assert.equal(pv('1:P,2:N').why, 'held telemetry over the window', 'unresolved: either side over every home Core, as before');
  assert.equal(pv('1:P,2:P,3:P').pvKwh, r2(kwhOver(3000, SHADOW_START, SHADOW_END)), 'resolved: CORE-1 is no slot\'s, the panel\'s figure');
});

test('★★★ the sweep measures a window alone on the same rule: written past an unread Core\'s hold, NULL (debug) for the Core a C slot reads', () => {
  const nightThin: Telemetry = { cores: [1, 2, 3], slot3Thin: true };
  // Unread Core held inside the window, the row's own actual withheld at its capture (slot 3 thin at night).
  const unread: Telemetry = { ...nightThin, held: [inWindow('CORE-1')] };
  const EARLY: PanelAdmission = { asOfDay: D1, builtAtMs: at(D1, 21, 35), slotDays: { 1: [D], 2: [D], 3: [D] } };
  const row = captured(PANEL_ROW, unread, EARLY, at(D1, 22));
  assert.equal(row.actual_pv_kwh, null);
  assert.equal(row.shadow_window_pv_kwh, null);
  bootMemo = new Set();
  assert.deepEqual(sweep(sweepNow, [row], unread).writes, [{ day: D, cols: { shadow_window_pv_kwh: PANEL_WINDOW_KWH } }]);
  const read: Telemetry = { ...nightThin, held: [inWindow('CORE-2')] };
  const mrow = captured(MIXED_ROW, read, EARLY, at(D1, 22));
  bootMemo = new Set();
  const r = sweep(sweepNow, [mrow], read);
  assert.deepEqual(r.writes, []);
  assert.deepEqual(r.logs, [{ level: 'debug', text: `night-charge ledger: shadow_window_pv_kwh for ${D} stays NULL (actual_pv_basis 1:P,2:C,3:P) — held telemetry over the window` }]);
});

test('★★★ the held repair: a panel row captured past an unread Core\'s hold is never reset (1.210.1\'s Cores would reset it every sweep); a read Core found held after the capture resets it', () => {
  const t: Telemetry = { cores: [1, 2, 3], held: [night('CORE-2')] };
  const row = captured(PANEL_ROW, t);
  assert.equal(row.actual_pv_kwh, PANEL_SPAN_KWH);
  for (let k = 0; k < 3; k++) assert.deepEqual(sweep(repairNow, [row], t), { logs: [], writes: [], row: {}, ret: false }, `sweep ${k + 1}: nothing`);
  // The home Cores' scope (1.210.1's call): the row owes a re-capture for the PV side, which the capture would write again: a loop.
  const asBefore = heldLedgerRepair(row, { spans: t.held!, coreSns: CORES, panelSn: PANEL, nowMs: NOW, horizonMs: HORIZON_MS });
  assert.deepEqual([asBefore?.action, asBefore?.added], ['recapture', ['PV']]);
  assert.equal(sweep(repairWas, [row], t).ret, true);
  // A row 1.210.1 left NULL for an unread Core ("telemetry held: PV — Core 2"): kept as captured, never reset round and round.
  const old = { ...rowOf(PANEL_ROW), ...capture(scoreWas, PANEL_ROW, t).row } as unknown as NightLedgerRow;
  assert.equal(old.actual_pv_kwh, null);
  assert.deepEqual(sweep(repairNow, [old], t).writes, []);
  // A mixed row past the hold of a Core on one of its P slots: not reset either.
  const mixedUnread = captured(MIXED_ROW, { cores: [1, 2, 3], held: [night('CORE-1')] });
  assert.equal(mixedUnread.actual_pv_kwh, MIXED_SPAN_KWH);
  assert.deepEqual(sweep(repairNow, [mixedUnread], { cores: [1, 2, 3], held: [night('CORE-1')] }).writes, []);
  // The Core a C slot reads, found held after a clean capture: reset, the PV side named.
  const mixed = captured(MIXED_ROW, { cores: [1, 2, 3] });
  assert.equal(mixed.actual_pv_kwh, MIXED_SPAN_KWH);
  const found = sweep(repairNow, [mixed], t);
  assert.equal(found.ret, true);
  assert.equal(found.writes.length, 1);
  assert.match(found.logs.map((l) => l.text).join('\n'), new RegExp(`night-charge: reset ${D} for re-capture — the PV actual had been integrated from held readings`));
  assert.deepEqual(found, sweep(repairWas, [mixed], t), 'as 1.210.1 did');
  // And the verdict the repair reads is the capture's: over the scope, the same sides.
  const span = { startMs: ISSUED, endMs: ISSUED + 24 * HOUR };
  assert.deepEqual(heldSides(heldLedgerVerdict({ spans: t.held!, coreSns: ledgerPvHeldScope(row, CORES, SLOT_CORE).coreSns, panelSn: PANEL, span })), { pv: false, load: false });
});

test('★★★ the held repair: a panel row 1.210.1 left NULL for a Core it does not read is re-captured once that Core\'s span is restored, as 1.210.1 did; then it settles', () => {
  const old = { ...rowOf(PANEL_ROW), ...capture(scoreWas, PANEL_ROW, { cores: [1, 2, 3], held: [night('CORE-2')] }).row } as unknown as NightLedgerRow;
  assert.equal(old.actual_pv_kwh, null);
  assert.match(String(old.score_notes), /^not scored — telemetry held: PV — Core 2 2\.0 h/);
  // Core 2's span since restored to the history: no held span left, the restored one inside the row's span.
  const back: Telemetry = { cores: [1, 2, 3], restored: [night('CORE-2')] };
  const r = sweep(repairNow, [old], back);
  assert.equal(r.ret, true);
  assert.equal(r.writes.length, 1);
  assert.equal(r.writes[0].cols.outcome_captured_at_ms, null);
  assert.equal(r.writes[0].cols.score_notes, 'reset — the PV actual had been left empty for a hold whose readings were since restored to the history; re-captured by the backfill sweep.');
  assert.deepEqual(r, sweep(repairWas, [old], back), 'as 1.210.1 did');
  // A restored span outside the row's span owes nothing.
  assert.deepEqual(sweep(repairNow, [old], { cores: [1, 2, 3], restored: [{ sn: 'CORE-2', startMs: SPAN_END + HOUR, endMs: SPAN_END + 3 * HOUR }] }).writes, []);
  // The re-capture: the panel's figure, scored, no held clause; the next sweeps owe nothing (no loop), the restored span notwithstanding.
  const again = captured(PANEL_ROW, back);
  assert.equal(again.actual_pv_kwh, PANEL_SPAN_KWH);
  assert.doesNotMatch(String(again.score_notes), /telemetry held/);
  for (let k = 0; k < 2; k++) assert.deepEqual(sweep(repairNow, [again], back).writes, [], `sweep ${k + 1}: nothing`);
  // A mixed row left NULL for the Core its C slot reads, that span restored: re-captured too (the scope's own Core), as 1.210.1.
  const mixedOld = { ...rowOf(MIXED_ROW), ...capture(scoreWas, MIXED_ROW, { cores: [1, 2, 3], held: [night('CORE-2')] }).row } as unknown as NightLedgerRow;
  assert.equal(mixedOld.actual_pv_kwh, null);
  assert.deepEqual(sweep(repairNow, [mixedOld], back), sweep(repairWas, [mixedOld], back));
  assert.equal(sweep(repairNow, [mixedOld], back).writes.length, 1);
});

/* ══ 2. the charge-taper ceiling ═══════════════════════════════════════════════════════════════════════════════════════════════ */

const FRESH = (): number => Date.now() - 30_000;
const STALE = (): number => Date.now() - 6 * 60_000;
function ceilingWorld(cores: Array<{ chgMaxSoc?: unknown; changedAt?: number | null; projection?: boolean; connected?: boolean }>, panelExtra: Record<string, unknown> = {}): void {
  const devices: Record<string, Any> = {
    [PANEL]: {
      sn: PANEL, projection: {
        kind: 'shp2', sources: cores.map((c, i) => ({ slot: i + 1, sn: CORES[i], isConnected: c.connected !== false })), ...panelExtra,
      },
    },
  };
  cores.forEach((c, i) => {
    devices[CORES[i]] = {
      sn: CORES[i], ...(c.changedAt != null ? { contentChangedAtMs: c.changedAt } : {}),
      projection: c.projection === false ? null : { kind: 'dpu', ...('chgMaxSoc' in c ? { chgMaxSoc: c.chgMaxSoc } : {}) },
    };
  });
  devices['SPARE'] = { sn: 'SPARE', contentChangedAtMs: FRESH(), projection: { kind: 'dpu', chgMaxSoc: 50 } };
  world = { devices, series: new Map(), held: [], restored: [], admission: null };
}

test('★★★ chargeCeilingPctsOf: a fresh Core\'s own setting, exactly as before; a dark Core, or a fresh one that reports none, counts at 100', () => {
  assert.equal(DEFAULT_CHARGE_CEILING_PCT, 100);
  assert.deepEqual(chargeCeilingPctsOf([
    { chgMaxSoc: 90, fresh: true }, { chgMaxSoc: 80, fresh: false }, { chgMaxSoc: undefined, fresh: true }, { chgMaxSoc: null, fresh: true },
    { chgMaxSoc: Number.NaN, fresh: true }, { chgMaxSoc: 0, fresh: true }, { chgMaxSoc: undefined, fresh: false }, { chgMaxSoc: '95', fresh: true },
    { chgMaxSoc: -5, fresh: true }, { chgMaxSoc: Infinity, fresh: true }, { chgMaxSoc: 0.5, fresh: true }, { chgMaxSoc: 101, fresh: true },
  ]), [90, 100, 100, 100, 100, 100, 100, 100, 100, 100, 0.5, 101]);
  assert.deepEqual(chargeCeilingPctsOf([]), []);
  // What meanChargeCeilingPct counts as reported (a number above 0) is the Core's own; the rest is 100. Every fresh value it counts
  // reaches it unchanged, so the mean over Cores that all report one is 1.210.1's.
  for (const v of [1, 50, 72.5, 90, 100]) assert.equal(meanChargeCeilingPct(chargeCeilingPctsOf([{ chgMaxSoc: v, fresh: true }])), v);
});

test('★★★ every home Core fresh and reporting a ceiling: homeChgMaxSocPcts is 1.210.1\'s, element for element, so every consumer is', () => {
  const maps: Array<Parameters<typeof ceilingWorld>[0]> = [
    [{ chgMaxSoc: 100 }, { chgMaxSoc: 100 }, { chgMaxSoc: 100 }],
    [{ chgMaxSoc: 90 }, { chgMaxSoc: 95 }, { chgMaxSoc: 80 }],
    [{ chgMaxSoc: 85 }, { chgMaxSoc: 85, connected: false }, { chgMaxSoc: 70 }],
    [{ chgMaxSoc: 60 }],
    [],
  ];
  for (const m of maps) {
    ceilingWorld(m.map((c) => ({ ...c, changedAt: FRESH() })), { forceChargeCeilingSoc: 80, strategy: { timeTask: { chargeCeilingSoc: 60 } } });
    const now = ceilingsNow();
    assert.deepEqual(now, ceilingsWas(), JSON.stringify(m));
    for (const peak of [55, 70, 75, 85.5, 88, 90, 99]) {
      const sat = (pcts: Array<number | null>) => pvSaturationColumns({ socPts: [{ ts: 1, value: peak }], chgMaxSocPcts: pcts });
      assert.deepEqual(sat(now), sat(ceilingsWas()));
    }
  }
  // Fresh, but with no ceiling of its own (none in its projection, 0, not a number): 100, where 1.210.1 left it out of the mean. The
  // line is then never under 1.210.1's, nor under the one the true settings give whatever that Core is set to; with no Core reporting
  // one it is the same 90.
  const unreported: Array<[Parameters<typeof ceilingWorld>[0], Array<number | null>, Array<number | null>]> = [
    [[{ chgMaxSoc: 90 }, {}, { chgMaxSoc: 0 }], [90, 100, 100], [90, null, 0]],
    [[{ chgMaxSoc: null }, { chgMaxSoc: 'x' }], [100, 100], [null, null]],
    [[{ chgMaxSoc: 60 }, {}, { chgMaxSoc: 100, changedAt: STALE() }], [60, 100, 100], [60, null, 100]],
  ];
  for (const [m, want, was] of unreported) {
    ceilingWorld(m.map((c) => ({ changedAt: FRESH(), ...c })));
    assert.deepEqual(ceilingsNow(), want, JSON.stringify(m));
    assert.deepEqual(ceilingsWas(), was, JSON.stringify(m));
    const line = (pcts: Array<number | null>) => saturationThresholdPct(meanChargeCeilingPct(pcts));
    assert.ok(line(ceilingsNow()) >= line(ceilingsWas()), JSON.stringify(m));
  }
  // The checker's case: Core 1 fresh at 60, Core 2 fresh with none (set to 100), Core 3 dark (set to 100). 1.210.1 and the first cut
  // of this release: the line at 70, under the true 76.7, and a pool that peaked at 72 % marked saturated.
  ceilingWorld([{ chgMaxSoc: 60, changedAt: FRESH() }, { changedAt: FRESH() }, { chgMaxSoc: 100, changedAt: STALE() }]);
  assert.equal(saturationThresholdPct(meanChargeCeilingPct(ceilingsNow())), saturationThresholdPct(meanChargeCeilingPct([60, 100, 100])));
  assert.equal(pvSaturationColumns({ socPts: [{ ts: 1, value: 72 }], chgMaxSocPcts: ceilingsNow() }).pv_saturated, 0);
  assert.equal(pvSaturationColumns({ socPts: [{ ts: 1, value: 72 }], chgMaxSocPcts: [60, null, 100] }).pv_saturated, 1);
  // The panel's force-charge ceiling and its scheduled charge task's ceiling are other settings: never read as the Cores'.
  ceilingWorld([{ chgMaxSoc: 90, changedAt: FRESH() }], { forceChargeCeilingSoc: 80, strategy: { timeTask: { chargeCeilingSoc: 60 } } });
  assert.deepEqual(ceilingsNow(), [90]);
  assert.ok(!topLevelFunction('function homeChgMaxSocPcts(').includes('forceChargeCeilingSoc'));
});

test('★★★ a dark Core\'s cached ceiling is not read: 100 while its projection is not a fresh reading', () => {
  ceilingWorld([{ chgMaxSoc: 80, changedAt: FRESH() }, { chgMaxSoc: 80, changedAt: STALE() }, { chgMaxSoc: 70, changedAt: null }]);
  assert.deepEqual(ceilingsNow(), [80, 100, 100]);
  assert.deepEqual(ceilingsWas(), [80, 80, 70], '1.210.1: the cached settings, however old');
  ceilingWorld([{ chgMaxSoc: 95, changedAt: FRESH() }, { projection: false, changedAt: FRESH() }]);
  assert.deepEqual(ceilingsNow(), [95, 100], 'fresh with no projection: unknown, so 100 (1.210.1 left it out of the mean)');
  assert.deepEqual(ceilingsWas(), [95, null]);
  // The live case: the Cores dark since before the restart, no projection at all. The taper line is today's (the default's).
  ceilingWorld([{ projection: false }, { projection: false }, { projection: false }]);
  assert.deepEqual(ceilingsNow(), [100, 100, 100]);
  assert.deepEqual(ceilingsWas(), [null, null, null]);
  assert.equal(saturationThresholdPct(meanChargeCeilingPct(ceilingsNow())), saturationThresholdPct(meanChargeCeilingPct(ceilingsWas())));
  assert.equal(saturationThresholdPct(meanChargeCeilingPct(ceilingsNow())), 90);
});

test('★★★ the consumers move only upward: the taper line is never under the one the Cores\' true settings give; fewer days saturated; the cost leg\'s ceiling never lower', () => {
  const MODEL = buildApsREvModel();
  const CFG = shadowCycleConfig('cost', 90);
  const cost = { role: 'cost' as const, kind: 'super_off_peak' as const, startMs: at(D1, 10), endMs: at(D1, 15) };
  const curtail = (pcts: Array<number | null>): number => costLegSizing(MODEL, cost, CFG, { chgMaxSocPcts: pcts, backupHold: null }).spec.curtailFromPct!;
  for (const cached of [50, 70, 85, 95, 100]) {
    for (const truth of [50, 70, 85, 95, 100]) {
      for (const freshOther of [null, 80, 100]) {
        // One Core dark (cached `cached`, really set to `truth`), another fresh (or none).
        const others = freshOther == null ? [] : [freshOther];
        const now = [...others, ...chargeCeilingPctsOf([{ chgMaxSoc: cached, fresh: false }])];
        const actual = [...others, truth];
        assert.ok(curtail(now) >= curtail(actual), `taper ${curtail(now)} ≥ the true one ${curtail(actual)} (${cached}/${truth}/${freshOther})`);
        const c = (pcts: Array<number | null>) => costCeilingKwh({ fullKwh: 90, morningPvSurplusKwh: 12, maxSocPct: 100, curtailFromPct: curtail(pcts) }).ceilingKwh;
        assert.ok(c(now) >= c(actual), 'C_mid never lower: the buy can only grow');
        for (const max of [60, 75, 85, 89.9, 90, 95]) {
          const s = (pcts: Array<number | null>) => pvSaturationColumns({ socPts: [{ ts: 1, value: max }], chgMaxSocPcts: pcts }).pv_saturated;
          assert.ok(s(now)! <= s(actual)!, 'never saturated where the true setting says not');
        }
      }
    }
  }
  // Against 1.210.1's cached reading: a dark Core cached at 80 marked a day at 75 % saturated (dropped from the PV factor) and capped
  // the cost leg at the 70 % line; now neither.
  const was = [80];
  const now = chargeCeilingPctsOf([{ chgMaxSoc: 80, fresh: false }]);
  assert.equal(pvSaturationColumns({ socPts: [{ ts: 1, value: 75 }], chgMaxSocPcts: was }).pv_saturated, 1);
  assert.equal(pvSaturationColumns({ socPts: [{ ts: 1, value: 75 }], chgMaxSocPcts: now }).pv_saturated, 0);
  assert.equal(curtail(was), 70);
  assert.equal(curtail(now), 90);
});
