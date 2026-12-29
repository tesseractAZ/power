/**
 * noCoreHeldTaperIndependent.test.ts — an independent check of two rules that keep the ledger and the mid-day shadow on the panel's
 * own readings while the Cores are dark.
 *
 * 1. HELD TELEMETRY withholds a figure only on the devices the figure reads. On a row planned on the panel basis the PV is the
 *    per-slot resolver: the panel's own reading for a P slot, the slot's Core's meter for a C slot. A Core no slot reads is not one
 *    of its devices, so its held span withholds nothing there, and the row comes out as it does with that Core simply dark. A device
 *    the figure does read, held for an hour or more, leaves the figure NULL (never a partial sum), even where its restated samples
 *    would pass the coverage minimum. The load is the panel's; a row on the Cores' basis reads every home Core, and its per-Core
 *    coverage gate and both of its log lines are untouched.
 * 2. THE CHARGE-TAPER CEILING (pv_saturated on the ledger, the mid-day cost leg's taper line) counts a Core's own chgMaxSoc only
 *    while that Core's projection is a fresh reading that carries one, else the default 100. The safe side for both consumers is the higher line: a
 *    day is marked saturated only where the Cores' true settings say so (a wrongly dropped day can raise the PV factor and lower
 *    the buy), and the cost leg's ceiling is never under the one the true settings give (a lower ceiling buys less).
 *
 * The scorer, the ceiling function, the held-telemetry repair and the shadow's re-measure sweep are compiled here as index.ts writes
 * them, each name they read resolved from the module index.ts imports it from. The recorder, the device store, the clock and the log
 * are stubs; nothing else is.
 *
 * With every Core fresh and reporting, and wherever no held span touches a device a row reads, the expected outputs below are the
 * previous release's outputs on the same inputs, to the letter.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { siteTimeZone, zonedWallTimeMs, addDaysYmd } from '../src/siteTime.js';
import { pvSaturationColumns, type PanelAdmission } from '../src/nightLedgerScoring.js';
import { costLegSizing, shadowCycleConfig } from '../src/middayShadow.js';
import { costModeTargetKwh } from '../src/nightChargeAdvisor.js';
import { saturationThresholdPct, meanChargeCeilingPct } from '../src/chargeTaper.js';
import { buildApsREvModel } from '../src/tariff.js';
import type { NightLedgerRow } from '../src/recorder.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

/* ─── the functions, as index.ts writes them ───────────────────────────────────────────────────── */

const INDEX = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

/** A top-level declaration of index.ts from its first line to the closing brace at column zero. */
function block(head: string): string {
  const at = INDEX.indexOf(`\n${head}`);
  assert.ok(at >= 0, `index.ts declares ${head}`);
  assert.equal(INDEX.indexOf(`\n${head}`, at + 1), -1, `${head} is declared once`);
  const end = INDEX.indexOf('\n}\n', at);
  return INDEX.slice(at + 1, end + 2);
}
/** A one-line top-level declaration of index.ts (a helper or a constant), with any `export` dropped. */
function line(re: RegExp): string {
  const m = re.exec(INDEX);
  assert.ok(m != null, `index.ts has ${re}`);
  return m[0].replace(/^export /, '');
}

const SOURCE = [
  line(/^function round2\(.*\}$/m),
  line(/^function round1\(.*\}$/m),
  line(/^export const PV_LEDGER_MIN_CORE_COVERAGE = .*;$/m),
  line(/^const LEDGER_BACKFILL_SWEEP_DAYS = .*;$/m),
  line(/^const shadowPvRemeasuredThisBoot = .*;$/m),
  block('function scoreNightRow('),
  block('function homeChgMaxSocPcts('),
  block('function remeasurePendingShadowPv('),
  block('function repairHeldNightOutcomes('),
].join('\n');

/** index.ts's named value imports: local name → its module and exported name. */
const IMPORTS = new Map<string, { mod: string; name: string }>();
for (const m of INDEX.matchAll(/^import\s+(type\s+)?\{([\s\S]*?)\}\s+from\s+'([^']+)';/gm)) {
  if (m[1] != null) continue;
  for (const raw of m[2].replace(/\/\/[^\n]*/g, '').split(',')) {
    const part = raw.trim();
    if (part === '' || part.startsWith('type ')) continue;
    const mm = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(part);
    assert.ok(mm != null, `an import index.ts writes: ${part}`);
    IMPORTS.set(mm[2] ?? mm[1], { mod: m[3], name: mm[1] });
  }
}
const WORDS = new Set(SOURCE.match(/\b[A-Za-z_$][\w$]*\b/g) ?? []);
const USED = [...IMPORTS].filter(([local]) => WORDS.has(local));
const resolved: Record<string, unknown> = {};
for (const [local, { mod, name }] of USED) {
  assert.ok(mod.startsWith('./') && mod.endsWith('.js'), `an add-on module: ${mod}`);
  const ns: Record<string, unknown> = await import(new URL(`../src/${mod.slice(2, -3)}.ts`, import.meta.url).href);
  assert.ok(name in ns, `${mod} exports ${name}`);
  resolved[local] = ns[name];
}

/* ─── the stubs: one world at a time ───────────────────────────────────────────────────────────── */

type Sample = { ts: number; value: number };
type Series = (ts: number) => number | null;
interface HeldSpan { sn: string; startMs: number; endMs: number }
interface World {
  devices: Record<string, any>;
  series: Map<string, Series>;
  held: HeldSpan[];
  restored: HeldSpan[];
  admission: PanelAdmission | null;
  clockMs: number;
}
interface Run {
  logs: Array<{ level: string; text: string }>;
  writes: Array<{ day: string; cols: Record<string, any> }>;
  row: Record<string, any>;
  reads: Set<string>;
}

const FIVE_MIN = 5 * 60_000;
const HOUR = 3_600_000;
let world: World | null = null;
let run: Run | null = null;
const overlaps = (h: HeldSpan, a: number, b: number): boolean => h.endMs > a && h.startMs < b;

const recorder = new Proxy({} as Record<string, unknown>, {
  get(_t, prop: string) {
    run!.reads.add(prop);
    switch (prop) {
      case 'query':
        return (sn: string, metric: string, a: number, b: number): Sample[] => {
          const f = world!.series.get(`${sn}|${metric}`);
          const out: Sample[] = [];
          if (f == null) return out;
          for (let ts = a; ts < b; ts += FIVE_MIN) { const v = f(ts); if (v != null) out.push({ ts, value: v }); }
          return out;
        };
      case 'heldSpans': return (a: number, b: number): HeldSpan[] => world!.held.filter((h) => overlaps(h, a, b));
      case 'restoredHeldSpans': return (a: number, b: number): HeldSpan[] => world!.restored.filter((h) => overlaps(h, a, b));
      case 'heldRowsWithin': return (): boolean => true;
      case 'recordNightOutcome':
        return (day: string, cols: Record<string, any>): void => { run!.writes.push({ day, cols }); Object.assign(run!.row, cols); };
      default: return undefined;
    }
  },
});
const log = (level: string) => (text: string): void => { run!.logs.push({ level, text }); };
class StubClock extends Date { static now(): number { return world!.clockMs; } }
const scope: Record<string, unknown> = {
  ...resolved,
  recorder,
  app: { log: { warn: log('warn'), info: log('info'), debug: log('debug'), error: log('error'), trace: log('trace'), fatal: log('fatal') } },
  store: { get: () => ({ devices: world!.devices }) },
  config: { retentionDays: 30 },
  Date: StubClock,
};
Object.defineProperty(scope, 'panelAdmissionMem', { get: () => world!.admission, enumerable: true });
const compiled = transformSync(SOURCE, { loader: 'ts' }).code;
// eslint-disable-next-line no-new-func
const fns = new Function('__s', `with (__s) { return (function () {\n${compiled}\nreturn { scoreNightRow, homeChgMaxSocPcts, `
  + 'remeasurePendingShadowPv, repairHeldNightOutcomes, shadowPvRemeasuredThisBoot }; })(); }')(
  new Proxy(scope, { has: (t, k) => typeof k === 'string' && k in t }),
) as {
  scoreNightRow: (y: NightLedgerRow, s: unknown, shp2Sn: string, nowMs: number, supersededBy?: string | null) => void;
  homeChgMaxSocPcts: () => Array<number | null>;
  remeasurePendingShadowPv: (rows: NightLedgerRow[], shp2Sn: string, nowMs: number) => void;
  repairHeldNightOutcomes: (rows: NightLedgerRow[], shp2Sn: string, nowMs: number) => boolean;
  shadowPvRemeasuredThisBoot: Set<string>;
};

/* ─── the site and one night ───────────────────────────────────────────────────────────────────── */

const TZ = siteTimeZone();
const D = '2026-11-17';
const D1 = addDaysYmd(D, 1);
const D2 = addDaysYmd(D, 2);
const at = (ymd: string, h: number, m = 0): number => zonedWallTimeMs(ymd, h, m, TZ);
const ISSUED = at(D, 21, 30);
const SPAN_END = ISSUED + 24 * HOUR;
const WIN_START = at(D, 23);
const WIN_END = at(D1, 5);
const SH_A = at(D1, 10);
const SH_B = at(D1, 15);
const NOW = at(D2, 10);

const PANEL = 'HP-7';
const CORE = ['CR-1', 'CR-2', 'CR-3'];
const NAME: Record<string, string> = { [PANEL]: 'House panel', [CORE[0]]: 'Core 1', [CORE[1]]: 'Core 2', [CORE[2]]: 'Core 3' };
/** The panel's per-slot solar, the Cores' own meters and the house load, watts (constant). */
const PW = [1000, 600, 400];
const CW = [500, 300, 200];
const LOAD_W = 900;
const ADMIT: PanelAdmission = { asOfDay: D2, builtAtMs: at(D2, 9, 30), slotDays: { 1: [D, D1], 2: [D, D1], 3: [D, D1] } };

/** A Core's state in the store: no projection at all (dark since before a restart: the live case), or a projection carrying
 *  `chgMaxSoc` with its content clock `ageMs` old at the world's clock (null: no change seen since the restart). */
type CoreState = 'none' | { chgMaxSoc?: unknown; ageMs: number | null };
interface Spec {
  cores?: Partial<Record<1 | 2 | 3, CoreState>>;
  /** Which Cores' meters have samples (pv_total), and stretches of a device with no sample (its held readings moved out). */
  meters?: number[];
  gaps?: Array<{ sn: string; metric?: string; a: number; b: number }>;
  held?: HeldSpan[];
  restored?: HeldSpan[];
  socPeak?: number;
  admission?: PanelAdmission | null;
  clockMs?: number;
  spare?: boolean;
}
function worldOf(o: Spec): World {
  const clockMs = o.clockMs ?? NOW;
  const devices: Record<string, any> = {
    [PANEL]: {
      sn: PANEL, deviceName: NAME[PANEL], housePanel: true, online: true,
      projection: { kind: 'shp2', sources: CORE.map((sn, i) => ({ slot: i + 1, sn, isConnected: true })) },
    },
  };
  CORE.forEach((sn, i) => {
    const st = o.cores?.[(i + 1) as 1 | 2 | 3] ?? 'none';
    devices[sn] = st === 'none'
      ? { sn, deviceName: NAME[sn], online: false }
      : {
        sn, deviceName: NAME[sn], online: true, projection: { kind: 'dpu', chgMaxSoc: st.chgMaxSoc },
        ...(st.ageMs != null ? { contentChangedAtMs: clockMs - st.ageMs } : {}),
      };
  });
  if (o.spare === true) devices['CR-9'] = { sn: 'CR-9', deviceName: 'Spare', online: true, projection: { kind: 'dpu', chgMaxSoc: 50 }, contentChangedAtMs: clockMs };
  const series = new Map<string, Series>();
  const peak = o.socPeak ?? 60;
  // The pool: 40 % overnight, a solar day to `socPeak` at 14:00 the next afternoon (on 5-min samples).
  series.set(`${PANEL}|backup_pct`, (ts) => (ts >= at(D1, 11) && ts < at(D1, 16) ? (ts >= at(D1, 13) && ts < at(D1, 15) ? peak : 50) : 40));
  series.set(`${PANEL}|panel_load`, () => LOAD_W);
  series.set(`${PANEL}|grid_home_w`, () => 0);
  PW.forEach((w, i) => series.set(`${PANEL}|src${i + 1}_pv_w`, () => w));
  for (const n of o.meters ?? []) series.set(`${CORE[n - 1]}|pv_total`, () => CW[n - 1]);
  for (const g of o.gaps ?? []) {
    for (const [key, f] of [...series]) {
      if (!key.startsWith(`${g.sn}|`) || (g.metric != null && key !== `${g.sn}|${g.metric}`)) continue;
      series.set(key, (ts) => (ts >= g.a && ts < g.b ? null : f(ts)));
    }
  }
  return { devices, series, held: o.held ?? [], restored: o.restored ?? [], admission: o.admission === undefined ? ADMIT : o.admission, clockMs };
}

const PANEL_BAND_DISP = `backup: not armed — the cushion asks for nothing; cost: not armed — the shadow only (on the panel-measured planning band as of ${D})`;
const CORES_BAND_DISP = 'backup: not armed — the cushion asks for nothing; cost: not armed — the shadow only';
type Basis = { pv_basis: string; pv_basis_slots: string | null };
const CORES_ROW: Basis = { pv_basis: 'cores', pv_basis_slots: null };
const ALL_P: Basis = { pv_basis: 'panel', pv_basis_slots: '1:P,2:P,3:P' };
const MIXED: Basis = { pv_basis: 'mixed', pv_basis_slots: '1:P,2:C,3:P' };

function night(b: Basis, over: Record<string, unknown> = {}): NightLedgerRow {
  return {
    plan_date: D, issued_at_ms: ISSUED, algo_version: 3, objective: 'cost', confidence_tier: 'normal',
    window_start_ms: WIN_START, window_end_ms: WIN_END,
    min_proj_soc_pct: 35, target_soc_pct: 60, buy_kwh: 0, required_extra_kwh: 0,
    pv_p10_kwh: 20, pv_p50_kwh: 30, pv_p90_kwh: 48, load_p10_kwh: 15, load_p50_kwh: 20, load_p90_kwh: 26,
    reserve_floor_pct: 10, cushion_pct: 10, rationale: '', pv_model_sns: [...CORE].sort().join(','), pv_upper_ratio: 0.98,
    actual_pv_basis: null,
    shadow_cost_window_start_ms: SH_A, shadow_cost_window_end_ms: SH_B,
    shadow_arm_disposition: b.pv_basis === 'cores' ? CORES_BAND_DISP : PANEL_BAND_DISP,
    ...b, ...over,
  } as unknown as NightLedgerRow;
}
const SPANS = { windowStart: WIN_START, windowEnd: WIN_END, onpeak: null, scoreSpanEnd: WIN_END + 16 * HOUR, completeMs: WIN_END + 16 * HOUR, windowKnown: true };

function begin(o: Spec): void {
  world = worldOf(o);
  run = { logs: [], writes: [], row: {}, reads: new Set() };
}
function end(): Run { const r = run!; run = null; return r; }
function capture(b: Basis, o: Spec = {}, over: Record<string, unknown> = {}): Run {
  begin(o);
  fns.scoreNightRow(night(b, over), SPANS, PANEL, o.clockMs ?? NOW, null);
  return end();
}
function ceilings(o: Spec): Array<number | null> {
  begin(o);
  const v = fns.homeChgMaxSocPcts();
  end();
  return v;
}
const pvLogs = (r: Run): Array<{ level: string; text: string }> => r.logs.filter((l) => /actual_pv_kwh/.test(l.text));

/** A constant series' energy over [a, b) on 5-min samples from a, with the stretches given left out (the trapezoid bridges a gap of
 *  an hour or less and drops a longer one), kWh rounded as the ledger rounds it. */
function kwh(watts: number, a: number, b: number, gaps: Array<[number, number]> = []): number {
  const ts: number[] = [];
  for (let t = a; t < b; t += FIVE_MIN) if (!gaps.some(([x, y]) => t >= x && t < y)) ts.push(t);
  let wh = 0;
  for (let i = 1; i < ts.length; i++) { const dt = (ts[i] - ts[i - 1]) / HOUR; if (dt > 0 && dt <= 1) wh += watts * dt; }
  return Math.round(wh / 10) / 100;
}
const PANEL_SPAN = kwh(PW[0] + PW[1] + PW[2], ISSUED, SPAN_END);
const MIXED_SPAN = kwh(PW[0] + CW[1] + PW[2], ISSUED, SPAN_END);
const CORES_SPAN = kwh(CW[0] + CW[1] + CW[2], ISSUED, SPAN_END);
const LOAD_SPAN = kwh(LOAD_W, ISSUED, SPAN_END);
const PANEL_WINDOW = kwh(PW[0] + PW[1] + PW[2], SH_A, SH_B);
const CORES_WINDOW = kwh(CW[0] + CW[1] + CW[2], SH_A, SH_B);
const held = (n: 0 | 1 | 2 | 3, a: number, hours: number): HeldSpan => ({ sn: n === 0 ? PANEL : CORE[n - 1], startMs: a, endMs: a + hours * HOUR });
const gapOf = (h: HeldSpan, metric?: string): { sn: string; metric?: string; a: number; b: number } => ({ sn: h.sn, metric, a: h.startMs, b: h.endMs });
const FRESH = (chgMaxSoc: unknown): CoreState => ({ chgMaxSoc, ageMs: 20_000 });
const ALL_FRESH = (v: unknown = 95): Spec['cores'] => ({ 1: FRESH(v), 2: FRESH(v), 3: FRESH(v) });

/* ─── 0. the harness ───────────────────────────────────────────────────────────────────────────── */

test('the compiled functions read only the recorder, the store, the clock and the log, and write only ledger rows', () => {
  assert.equal(PANEL_SPAN, 47.83);
  assert.equal(CORES_SPAN, 23.92);
  for (const [local] of USED) assert.doesNotMatch(local, /^(set|send|push|publish|announce|arm|apply|force|speak|notify)/i, `${local} is not a write`);
  const r = capture(ALL_P, { cores: ALL_FRESH(), meters: [1, 2, 3] });
  assert.ok([...r.reads].every((p) => ['query', 'heldSpans', 'recordNightOutcome'].includes(p)), [...r.reads].join(','));
  assert.ok(r.writes.length >= 1 && r.writes.every((w) => w.day === D));
});

/* ─── 1. the charge-taper ceiling ──────────────────────────────────────────────────────────────── */

test('ceiling, every home Core fresh: each one\'s own chgMaxSoc in the store\'s order, the default 100 where it is not a number above 0', () => {
  assert.deepEqual(ceilings({ cores: { 1: FRESH(95), 2: FRESH(80), 3: FRESH(100) } }), [95, 80, 100]);
  assert.deepEqual(ceilings({ cores: { 1: FRESH(undefined), 2: FRESH(Number.NaN), 3: FRESH('90') } }), [100, 100, 100]);
  assert.deepEqual(ceilings({ cores: { 1: FRESH(null), 2: FRESH(Number.POSITIVE_INFINITY), 3: FRESH(0) } }), [100, 100, 100]);
  assert.deepEqual(ceilings({ cores: { 1: FRESH(-1), 2: FRESH(0.5), 3: FRESH(85) } }), [100, 0.5, 85]);
  // A Core the house panel does not list is not a home Core, fresh or not.
  assert.deepEqual(ceilings({ cores: { 1: FRESH(70), 2: FRESH(70), 3: FRESH(70) }, spare: true }), [70, 70, 70]);
  // Fresh means the content clock moved within the last 5 minutes, boundary included.
  assert.deepEqual(ceilings({ cores: { 1: { chgMaxSoc: 60, ageMs: 300_000 }, 2: FRESH(60), 3: FRESH(60) } }), [60, 60, 60]);
});

test('ceiling, a Core that is not fresh: the default 100, never its cached setting, however recent the cache', () => {
  assert.deepEqual(ceilings({ cores: { 1: { chgMaxSoc: 60, ageMs: 300_001 }, 2: FRESH(80), 3: { chgMaxSoc: 70, ageMs: 2 * 86_400_000 } } }), [100, 80, 100]);
  // No change seen since the restart (a first body only seeds the witness): not fresh.
  assert.deepEqual(ceilings({ cores: { 1: { chgMaxSoc: 60, ageMs: null }, 2: FRESH(80), 3: FRESH(90) } }), [100, 80, 90]);
  // A Core with no projection at all, the live case since a restart.
  assert.deepEqual(ceilings({ cores: { 2: FRESH(80) } }), [100, 80, 100]);
});

test('ceiling, the live case (every Core dark with no projection): the same 90 % line as before', () => {
  const pcts = ceilings({});
  assert.equal(saturationThresholdPct(meanChargeCeilingPct(pcts)), 90);
  const soc = (v: number): Sample[] => [{ ts: 0, value: v }, { ts: FIVE_MIN, value: v }, { ts: 2 * FIVE_MIN, value: v }];
  assert.deepEqual(pvSaturationColumns({ socPts: soc(89.9), chgMaxSocPcts: pcts }), { actual_max_soc_pct: 89.9, pv_saturated: 0 });
  assert.deepEqual(pvSaturationColumns({ socPts: soc(90), chgMaxSocPcts: pcts }), { actual_max_soc_pct: 90, pv_saturated: 1 });
});

/** Every combination of three Cores' true settings, each one's cached value, and which are fresh (a fresh Core reports its true
 *  setting; a dark one shows its cache). */
function* ceilingCases(): Generator<{ truth: number[]; cache: Array<number | null>; fresh: boolean[] }> {
  const T = [50, 75, 90, 100];
  const K = [null, 50, 85, 100];
  for (const t1 of T) for (const t2 of T) for (const t3 of T) for (const k1 of K) for (const k2 of K) for (const k3 of K) for (let f = 0; f < 8; f++) {
    yield { truth: [t1, t2, t3], cache: [k1, k2, k3], fresh: [0, 1, 2].map((i) => ((f >> i) & 1) === 1) };
  }
}
function casePcts(c: { truth: number[]; cache: Array<number | null>; fresh: boolean[] }): Array<number | null> {
  const cores: Spec['cores'] = {};
  for (let i = 0; i < 3; i++) {
    cores[(i + 1) as 1 | 2 | 3] = c.fresh[i] ? FRESH(c.truth[i]) : { chgMaxSoc: c.cache[i] ?? undefined, ageMs: 6 * 3_600_000 };
  }
  return ceilings({ cores });
}

test('safe side, pv_saturated: never 1 where the Cores\' true settings say 0; exactly the true line with every Core fresh', () => {
  let cases = 0;
  for (const c of ceilingCases()) {
    const pcts = casePcts(c);
    const line = saturationThresholdPct(meanChargeCeilingPct(pcts));
    const trueLine = saturationThresholdPct(meanChargeCeilingPct(c.truth));
    if (c.fresh.every(Boolean)) assert.equal(line, trueLine);
    assert.ok(line >= trueLine - 1e-9, `line ${line} under the true ${trueLine}: ${JSON.stringify(c)}`);
    // On the ledger's own column: a pool that peaked just under the true line is not saturated.
    const peak = Math.round((trueLine - 0.1) * 10) / 10;
    const pts = [0, 1, 2].map((k) => ({ ts: k * FIVE_MIN, value: peak }));
    if (pvSaturationColumns({ socPts: pts, chgMaxSocPcts: c.truth }).pv_saturated === 0) {
      assert.equal(pvSaturationColumns({ socPts: pts, chgMaxSocPcts: pcts }).pv_saturated, 0, JSON.stringify(c));
    }
    cases += 1;
  }
  assert.equal(cases, 4 ** 3 * 4 ** 3 * 8);
});

test('safe side, the mid-day cost leg: its taper line and cost target never under what the true settings give', () => {
  const model = buildApsREvModel();
  const cfg = shadowCycleConfig('cost', 90);
  const leg = { role: 'cost' as const, kind: 'super_off_peak' as const, startMs: at(D1, 10), endMs: at(D1, 15) };
  const memo = new Map<string, number>();
  const curtail = (pcts: ReadonlyArray<number | null>): number => {
    const k = JSON.stringify(pcts);
    if (!memo.has(k)) memo.set(k, costLegSizing(model, leg, cfg, { chgMaxSocPcts: pcts, backupHold: null }).spec.curtailFromPct!);
    return memo.get(k)!;
  };
  const target = (curtailFromPct: number, surplus: number): number => costModeTargetKwh({
    fullKwh: 30, reserveKwh: 3, morningPvSurplusKwh: surplus, maxSocPct: 95, resilienceTargetKwh: 6, curtailFromPct,
  }).targetKwh;
  let n = 0;
  for (const c of ceilingCases()) {
    if ((n++ % 5) !== 0) continue; // a fifth of the cases here; the line itself is held over all of them above
    const now = curtail(casePcts(c));
    const truth = curtail(c.truth);
    assert.ok(now >= truth - 1e-9, `curtailFromPct ${now} under ${truth}: ${JSON.stringify(c)}`);
    if (c.fresh.every(Boolean)) assert.equal(now, truth);
    for (const surplus of [0, 4, 9, 20]) assert.ok(target(now, surplus) >= target(truth, surplus) - 1e-9, JSON.stringify({ c, surplus }));
  }
  // The readers of the ceiling take this one function: the capture, the daytime evening (v1.228.0), the shadow's evening and refresh, and
  // the live morning refresh of a mid-day cost leg. The overnight plan's sizing is not among them.
  const callers = [...INDEX.matchAll(/(?<!function )homeChgMaxSocPcts\(\)/g)].map((m) => {
    const before = INDEX.slice(0, m.index);
    const from = Math.max(before.lastIndexOf('\nfunction '), before.lastIndexOf('\nasync function '));
    return /^\n(?:async )?function (\w+)\(/.exec(before.slice(from))?.[1];
  });
  assert.deepEqual(callers, ['scoreNightRow', 'sizeMiddayEvening', 'runMiddayShadowTickInner', 'runMiddayShadowTickInner', 'runMorningRefreshTickInner']);
});

test('a fresh Core with no ceiling of its own counts at the default, so the line never falls under the true one', () => {
  // Core 1 fresh at 60, Core 2 fresh with no chgMaxSoc in its projection (its true setting 100), Core 3 dark (true 100).
  const pcts = ceilings({ cores: { 1: FRESH(60), 2: FRESH(undefined), 3: { chgMaxSoc: 100, ageMs: 86_400_000 } } });
  const line = saturationThresholdPct(meanChargeCeilingPct(pcts));
  const trueLine = saturationThresholdPct(meanChargeCeilingPct([60, 100, 100]));
  assert.ok(line >= trueLine, `line ${line} under the true ${trueLine}`);
});

/* ─── 2. a row on the Cores' basis: as before, to the letter ───────────────────────────────────── */

test('Cores basis, every Core fresh, nothing held: the Cores\' sum, scored, no PV line, the taper on their own settings', () => {
  const r = capture(CORES_ROW, { cores: ALL_FRESH(80), meters: [1, 2, 3], socPeak: 75 });
  assert.equal(r.row.actual_pv_kwh, CORES_SPAN);
  assert.equal(r.row.actual_pv_basis, null);
  assert.equal(r.row.actual_load_kwh, LOAD_SPAN);
  assert.equal(r.row.scored, 1);
  assert.match(r.row.score_notes, /^scored — planner-sizing basis/);
  assert.deepEqual(pvLogs(r), []);
  // 80 % ceilings: the taper line at 70, and the pool's 75 % is saturated.
  assert.equal(r.row.actual_max_soc_pct, 75);
  assert.equal(r.row.pv_saturated, 1);
  assert.equal(r.row.shadow_window_pv_kwh, CORES_WINDOW);
});

test('Cores basis, a Core held 2 h: NULL, not scored, the held line and note naming it, the others\' readings notwithstanding', () => {
  const h = held(2, at(D1, 1), 2);
  const r = capture(CORES_ROW, { cores: ALL_FRESH(), meters: [1, 2, 3], held: [h], gaps: [gapOf(h)] });
  assert.equal(r.row.actual_pv_kwh, null);
  assert.equal(r.row.actual_load_kwh, LOAD_SPAN);
  assert.equal(r.row.scored, 0);
  assert.match(r.row.score_notes, /^not scored — telemetry held: PV — Core 2 2\.0 h of the 24 h span had no fresh readings/);
  assert.deepEqual(r.logs, [{
    level: 'warn',
    text: `night-charge ledger: actual_pv_kwh WITHHELD for ${D} — Core 2 2.0 h of the span had no fresh readings (held telemetry)`,
  }]);
});

test('Cores basis, the per-Core coverage gate: one Core dark or thin leaves the figure NULL with its coverage, never a partial sum', () => {
  const warn = (cov: string): string => `night-charge ledger: actual_pv_kwh WITHHELD — worst per-core PV coverage ${cov} < 0.9 over the scored span; `
    + 'a fleet sum across a dark core under-counts and this column is durable';
  const dark = capture(CORES_ROW, { cores: { 1: FRESH(95), 3: FRESH(95) }, meters: [1, 3] });
  assert.equal(dark.row.actual_pv_kwh, null);
  assert.equal(dark.row.actual_pv_coverage ?? null, null);
  assert.deepEqual(dark.logs, [{ level: 'warn', text: warn('0.00') }]);
  const thin = capture(CORES_ROW, { cores: ALL_FRESH(), meters: [1, 2, 3], gaps: [{ sn: CORE[0], metric: 'pv_total', a: at(D1, 2), b: at(D1, 2) + 3.6 * HOUR }] });
  assert.equal(thin.row.actual_pv_kwh, null);
  assert.deepEqual(thin.logs, [{ level: 'warn', text: warn('0.85') }]);
  // The panel's own readings are present and never stand in on this row.
  assert.equal(capture(CORES_ROW, {}).row.actual_pv_kwh, null);
});

test('Cores basis, an unread device does not exist here: any home Core held withholds, as before, and the panel withholds the load only', () => {
  const h1 = held(1, at(D1, 3), 1.5);
  const r = capture(CORES_ROW, { cores: ALL_FRESH(), meters: [1, 2, 3], held: [h1], gaps: [gapOf(h1)] });
  assert.equal(r.row.actual_pv_kwh, null);
  assert.match(r.row.score_notes, /telemetry held: PV — Core 1 1\.5 h/);
  const hp = held(0, at(D1, 3), 2);
  const p = capture(CORES_ROW, { cores: ALL_FRESH(), meters: [1, 2, 3], held: [hp], gaps: [gapOf(hp, 'panel_load')] });
  assert.equal(p.row.actual_pv_kwh, CORES_SPAN);
  assert.equal(p.row.actual_load_kwh, null);
  assert.match(p.row.score_notes, /^not scored — telemetry held: load — House panel 2\.0 h .* the load actual is left empty/);
});

/* ─── 3. a row on the panel basis ──────────────────────────────────────────────────────────────── */

test('panel basis, the Cores dark since a restart (no projection, no samples, no span): the panel\'s figure, scored, nothing said', () => {
  const r = capture(ALL_P, {});
  assert.equal(r.row.actual_pv_kwh, PANEL_SPAN);
  assert.equal(r.row.actual_pv_basis, '1:P,2:P,3:P');
  assert.equal(r.row.actual_load_kwh, LOAD_SPAN);
  assert.equal(r.row.scored, 1);
  assert.doesNotMatch(r.row.score_notes, /telemetry held/i);
  assert.deepEqual(r.logs, []);
  assert.equal(r.row.shadow_window_pv_kwh, PANEL_WINDOW);
  assert.equal(r.row.pv_saturated, 0);
});

test('panel basis, every slot the panel\'s: a Core held for hours withholds nothing, and the row is the one it is with that Core dark', () => {
  // Core 2 reported after a local reset, then its cloud restated a stale reading for 5 h of the span, and over the shadow's window.
  const h = { sn: CORE[1], startMs: at(D1, 8), endMs: at(D1, 13) };
  const heldRun = capture(ALL_P, { cores: { 2: { chgMaxSoc: 90, ageMs: 9 * HOUR } }, meters: [2], held: [h], gaps: [gapOf(h)] });
  const darkRun = capture(ALL_P, { cores: { 2: { chgMaxSoc: 90, ageMs: 9 * HOUR } }, meters: [2], gaps: [gapOf(h)] });
  assert.equal(heldRun.row.actual_pv_kwh, PANEL_SPAN);
  assert.equal(heldRun.row.scored, 1);
  assert.doesNotMatch(heldRun.row.score_notes, /telemetry held/i);
  assert.equal(heldRun.row.shadow_window_pv_kwh, PANEL_WINDOW);
  assert.deepEqual(heldRun.logs, []);
  assert.deepEqual(heldRun.writes, darkRun.writes);
  // Every Core held, and the shadow's window inside all three spans: still the panel's figures.
  const all = [1, 2, 3].map((n) => ({ sn: CORE[n - 1], startMs: at(D1, 6), endMs: at(D1, 16) }));
  const r = capture(ALL_P, { held: all });
  assert.equal(r.row.actual_pv_kwh, PANEL_SPAN);
  assert.equal(r.row.shadow_window_pv_kwh, PANEL_WINDOW);
  assert.equal(r.row.scored, 1);
});

test('panel basis, the panel held 2 h where its slots read it: PV and load NULL, the panel named, never a partial sum', () => {
  const h = held(0, at(D1, 1), 2);
  const r = capture(ALL_P, { held: [h], gaps: [gapOf(h)] });
  assert.equal(r.row.actual_pv_kwh, null);
  assert.equal(r.row.actual_load_kwh, null);
  assert.equal(r.row.actual_pv_basis, '1:P,2:P,3:P');
  assert.equal(r.row.scored, 0);
  assert.match(r.row.score_notes, /^not scored — telemetry held: load — House panel 2\.0 h of the 24 h span/);
  assert.match(r.row.score_notes, /PV actual withheld \(held telemetry over the span\)/);
  assert.deepEqual(pvLogs(r), [{
    level: 'warn',
    text: `night-charge ledger: actual_pv_kwh WITHHELD for ${D} (actual_pv_basis 1:P,2:P,3:P) — held telemetry over the span (House panel 2.0 h with no fresh readings)`,
  }]);
});

test('mixed basis, the Core of its C slot held 2 h with its stale readings still on file: NULL though they cover the span', () => {
  // The restated samples are not removed here: coverage alone would pass (1.00); the held verdict must still withhold.
  const h = held(2, at(D1, 1), 2);
  const r = capture(MIXED, { cores: { 2: FRESH(95) }, meters: [2], held: [h] });
  assert.equal(r.row.actual_pv_kwh, null);
  assert.equal(r.row.actual_pv_basis, '1:P,2:C,3:P');
  assert.equal(r.row.actual_load_kwh, LOAD_SPAN);
  assert.equal(r.row.scored, 0);
  assert.match(r.row.score_notes, /^not scored — telemetry held: PV — Core 2 2\.0 h of the 24 h span/);
  assert.deepEqual(pvLogs(r), [{
    level: 'warn',
    text: `night-charge ledger: actual_pv_kwh WITHHELD for ${D} (actual_pv_basis 1:P,2:C,3:P) — held telemetry over the span (Core 2 2.0 h with no fresh readings)`,
  }]);
});

test('mixed basis, a Core no slot reads held: the figure is the panel\'s slots plus the read Core\'s meter, and only read devices are named', () => {
  const h1 = held(1, at(D1, 1), 4);
  const ok = capture(MIXED, { cores: { 2: FRESH(95) }, meters: [1, 2], held: [h1], gaps: [gapOf(h1)] });
  assert.equal(ok.row.actual_pv_kwh, MIXED_SPAN);
  assert.equal(ok.row.scored, 1);
  assert.doesNotMatch(ok.row.score_notes, /telemetry held/i);
  assert.deepEqual(pvLogs(ok), []);
  // Core 1 (unread) and Core 2 (read) both held: NULL, and only Core 2 is named, in the note and in the line.
  const h2 = held(2, at(D1, 2), 1.5);
  const both = capture(MIXED, { cores: { 2: FRESH(95) }, meters: [1, 2], held: [h1, h2], gaps: [gapOf(h1), gapOf(h2)] });
  assert.equal(both.row.actual_pv_kwh, null);
  assert.match(both.row.score_notes, /^not scored — telemetry held: PV — Core 2 1\.5 h of the 24 h span/);
  assert.doesNotMatch(both.row.score_notes, /Core 1/);
  assert.deepEqual(pvLogs(both).map((l) => l.text.replace(/^.* — /, '')), ['held telemetry over the span (Core 2 1.5 h with no fresh readings)']);
  // The panel held as well, on a row with P slots: it is named after the Core.
  const hp = held(0, at(D1, 5), 1);
  const three = capture(MIXED, { cores: { 2: FRESH(95) }, meters: [1, 2], held: [h1, h2, hp], gaps: [gapOf(h1), gapOf(h2), gapOf(hp)] });
  assert.equal(three.row.actual_pv_kwh, null);
  assert.equal(three.row.actual_load_kwh, null);
  assert.deepEqual(pvLogs(three).map((l) => l.text.replace(/^.* — /, '')),
    ['held telemetry over the span (Core 2 1.5 h, House panel 1.0 h with no fresh readings)']);
});

test('a dark Core and a held Core on a C slot: both NULL, the dark one for its coverage with no hold stated, the held one for the hold', () => {
  const dark = capture(MIXED, {});
  assert.equal(dark.row.actual_pv_kwh, null);
  assert.equal(dark.row.scored, 0);
  assert.doesNotMatch(dark.row.score_notes, /telemetry held/i);
  assert.match(dark.row.score_notes, /PV actual withheld \(worst per-slot PV coverage 0\.00 < 0\.9\)/);
  assert.deepEqual(pvLogs(dark), [{
    level: 'warn', text: `night-charge ledger: actual_pv_kwh WITHHELD for ${D} (actual_pv_basis 1:P,2:C,3:P) — worst per-slot PV coverage 0.00 < 0.9`,
  }]);
  const h = { sn: CORE[1], startMs: ISSUED, endMs: SPAN_END };
  const stale = capture(MIXED, { cores: { 2: { chgMaxSoc: 95, ageMs: 30 * HOUR } }, meters: [2], held: [h] });
  assert.equal(stale.row.actual_pv_kwh, null);
  assert.match(stale.row.score_notes, /^not scored — telemetry held: PV — Core 2 24\.0 h/);
});

test('a hold under an hour on a read Core withholds nothing (the trapezoid bridges it), as before', () => {
  const h = held(2, at(D1, 1), 0.75);
  const r = capture(MIXED, { cores: { 2: FRESH(95) }, meters: [2], held: [h], gaps: [gapOf(h)] });
  assert.equal(r.row.actual_pv_kwh, MIXED_SPAN);
  assert.equal(r.row.scored, 1);
});

test('panel row whose slots do not resolve: the resolver withholds it, and every home Core\'s hold is stated, as before', () => {
  const h1 = held(1, at(D1, 1), 3);
  const r = capture({ pv_basis: 'mixed', pv_basis_slots: '1:P,2:N,3:P' }, { meters: [1], held: [h1], gaps: [gapOf(h1)] });
  assert.equal(r.row.actual_pv_kwh, null);
  assert.equal(r.row.actual_pv_basis, '1:P,2:N,3:P');
  assert.match(r.row.score_notes, /^not scored — telemetry held: PV — Core 1 3\.0 h/);
  // A C slot whose Core the panel does not list connected: the same.
  begin({ meters: [1], held: [h1], gaps: [gapOf(h1)] });
  world!.devices[PANEL].projection.sources[1].isConnected = false;
  fns.scoreNightRow(night(MIXED), SPANS, PANEL, NOW, null);
  const c = end();
  assert.equal(c.row.actual_pv_kwh, null);
  assert.match(c.row.score_notes, /^not scored — telemetry held: PV — Core 1 3\.0 h/);
  assert.match(c.row.score_notes, /held telemetry over the span/);
});

/* ─── 4. pv_saturated through the scorer ───────────────────────────────────────────────────────── */

test('pv_saturated on the ledger: a fresh Core\'s own setting; a dark Core\'s cached one is not read; the default line otherwise', () => {
  // Fresh at 80: the line at 70, a 75 % pool saturated (as before).
  assert.equal(capture(ALL_P, { cores: ALL_FRESH(80), socPeak: 75 }).row.pv_saturated, 1);
  // The same 80 cached on Cores dark for two days: the default line (90), and 75 % is not saturated.
  const cached = { chgMaxSoc: 80, ageMs: 2 * 86_400_000 };
  const r = capture(ALL_P, { cores: { 1: cached, 2: cached, 3: cached }, socPeak: 75 });
  assert.equal(r.row.actual_max_soc_pct, 75);
  assert.equal(r.row.pv_saturated, 0);
  // One fresh at 80, two dark: mean (80, 100, 100) → line ≈ 83.3; 85 % saturated, 83 % not.
  const mix = { 1: FRESH(80), 2: cached, 3: cached };
  assert.equal(capture(ALL_P, { cores: mix, socPeak: 85 }).row.pv_saturated, 1);
  assert.equal(capture(ALL_P, { cores: mix, socPeak: 83 }).row.pv_saturated, 0);
  // No projection at all: 90, as before.
  assert.equal(capture(ALL_P, { socPeak: 92 }).row.pv_saturated, 1);
  assert.equal(capture(ALL_P, { socPeak: 89 }).row.pv_saturated, 0);
});

/* ─── 5. the mid-day shadow's window ───────────────────────────────────────────────────────────── */

test('shadow window on the panel band: an unread Core held over it withholds nothing; a read device held over it does', () => {
  const w2 = { sn: CORE[1], startMs: at(D1, 9), endMs: at(D1, 16) };
  assert.equal(capture(ALL_P, { held: [w2] }).row.shadow_window_pv_kwh, PANEL_WINDOW);
  const m = capture(MIXED, { cores: { 2: FRESH(95) }, meters: [2], held: [w2] });
  assert.equal(m.row.shadow_window_pv_kwh, null);
  const wp = { sn: PANEL, startMs: at(D1, 11), endMs: at(D1, 12, 30) };
  const p = capture(ALL_P, { held: [wp] });
  assert.equal(p.row.shadow_window_pv_kwh, null);
  assert.equal(p.row.shadow_window_load_kwh, null);
});

test('shadow window on the Cores\' band: the Cores\' meter, every home Core read, any one held withholds it; set aside on a panel row', () => {
  const w2 = { sn: CORE[1], startMs: at(D1, 9), endMs: at(D1, 16) };
  assert.equal(capture(CORES_ROW, { cores: ALL_FRESH(), meters: [1, 2, 3], held: [w2] }).row.shadow_window_pv_kwh, null);
  // An hour of the window is the minimum: 30 minutes of it held withholds nothing, 90 minutes does.
  const w1 = (endH: number, endM: number): HeldSpan => ({ sn: CORE[0], startMs: at(D1, 9), endMs: at(D1, endH, endM) });
  assert.equal(capture(CORES_ROW, { cores: ALL_FRESH(), meters: [1, 2, 3], held: [w1(10, 30)] }).row.shadow_window_pv_kwh, CORES_WINDOW);
  assert.equal(capture(CORES_ROW, { cores: ALL_FRESH(), meters: [1, 2, 3], held: [w1(11, 30)] }).row.shadow_window_pv_kwh, null);
  // A panel row whose cost leg was sized on the Cores' band: the row's PV set-aside nulls the Cores' figure, held or not.
  const over = { shadow_arm_disposition: CORES_BAND_DISP };
  assert.equal(capture(ALL_P, { cores: ALL_FRESH(), meters: [1, 2, 3] }, over).row.shadow_window_pv_kwh, null);
  assert.equal(capture(ALL_P, { cores: ALL_FRESH(), meters: [1, 2, 3] }, over).row.shadow_window_load_kwh, kwh(LOAD_W, SH_A, SH_B));
});

/** A panel row as the capture left it before the window's day was judged: its own PV settled, its window NULL. */
function settledRow(b: Basis): NightLedgerRow {
  return night(b, {
    outcome_captured_at_ms: at(D2, 8), actual_pv_basis: b.pv_basis_slots, shadow_window_pv_kwh: null, actual_pv_kwh: null,
    score_notes: 'not scored — PV actual withheld (worst per-slot PV coverage 0.85 < 0.9).',
  });
}
function sweep(rows: NightLedgerRow[], o: Spec): Run {
  begin(o);
  fns.shadowPvRemeasuredThisBoot.clear();
  fns.remeasurePendingShadowPv(rows, PANEL, NOW);
  return end();
}

test('the shadow\'s re-measure sweep: an unread Core held over the window, the panel\'s figure is written; a read one, nothing', () => {
  const w2 = { sn: CORE[1], startMs: at(D1, 9), endMs: at(D1, 16) };
  const a = sweep([settledRow(ALL_P)], { held: [w2] });
  assert.deepEqual(a.writes, [{ day: D, cols: { shadow_window_pv_kwh: PANEL_WINDOW } }]);
  assert.equal(a.logs.length, 1);
  assert.equal(a.logs[0].level, 'info');
  const b = sweep([settledRow(MIXED)], { cores: { 2: FRESH(95) }, meters: [2], held: [w2] });
  assert.deepEqual(b.writes, []);
  assert.deepEqual(b.logs, [{ level: 'debug', text: `night-charge ledger: shadow_window_pv_kwh for ${D} stays NULL (actual_pv_basis 1:P,2:C,3:P) — held telemetry over the window` }]);
  // Nothing held: the read Core's meter and the panel's slots, written.
  const c = sweep([settledRow(MIXED)], { cores: { 2: FRESH(95) }, meters: [2] });
  assert.deepEqual(c.writes, [{ day: D, cols: { shadow_window_pv_kwh: kwh(PW[0] + CW[1] + PW[2], SH_A, SH_B) } }]);
});

/* ─── 6. the held-telemetry repair ─────────────────────────────────────────────────────────────── */

function repair(rows: NightLedgerRow[], o: Spec): Run {
  begin(o);
  fns.repairHeldNightOutcomes(rows, PANEL, NOW);
  return end();
}
/** The row a capture left, as the ledger now holds it. */
const captured = (b: Basis, r: Run): NightLedgerRow => ({ ...night(b), ...r.row }) as unknown as NightLedgerRow;

test('repair: a panel row captured with an unread Core held is never reset; capture and sweep settle in one pass', () => {
  const h = held(2, at(D1, 1), 3);
  const o: Spec = { meters: [2], held: [h], gaps: [gapOf(h)] };
  const row = captured(ALL_P, capture(ALL_P, o));
  assert.equal(row.actual_pv_kwh, PANEL_SPAN);
  assert.deepEqual(repair([row], o).writes, []);
  // A row captured before the scan found the hold (no held clause in its notes): still nothing owed.
  const early = captured(ALL_P, capture(ALL_P, { meters: [2] }));
  assert.deepEqual(repair([early], o).writes, []);
});

test('repair: a hold found after the capture on a device the row reads resets it, as before', () => {
  const h2 = held(2, at(D1, 1), 3);
  // A mixed row (Core 2 on its C slot), captured with a figure before the hold was found.
  const mixed = captured(MIXED, capture(MIXED, { cores: { 2: FRESH(95) }, meters: [2] }));
  const r = repair([mixed], { meters: [2], held: [h2] });
  assert.equal(r.writes.length, 1);
  assert.equal(r.writes[0].cols.actual_pv_kwh, null);
  assert.match(r.writes[0].cols.score_notes, /^reset — the PV actual had been integrated from held readings \(PV — Core 2 3\.0 h/);
  // A Cores-basis row: every home Core is read.
  const cores = captured(CORES_ROW, capture(CORES_ROW, { cores: ALL_FRESH(), meters: [1, 2, 3] }));
  const c = repair([cores], { meters: [1, 2, 3], held: [h2] });
  assert.equal(c.writes.length, 1);
  assert.match(c.writes[0].cols.score_notes, /PV — Core 2 3\.0 h/);
  // An all-P row, the panel's own hold found after the capture: the load and the PV both read it.
  const allP = captured(ALL_P, capture(ALL_P, {}));
  const hp = held(0, at(D1, 1), 2);
  const p = repair([allP], { held: [hp] });
  assert.equal(p.writes.length, 1);
  assert.match(p.writes[0].cols.score_notes, /load — House panel 2\.0 h/);
});

test('repair: a panel row withheld by the previous release for a Core it does not read is re-captured once that span is restored', () => {
  // As the previous release captured it: PV withheld, the unread Core 2 named. Core 2's span has since been restored.
  const row = night(ALL_P, {
    outcome_captured_at_ms: at(D2, 8), actual_pv_kwh: null, actual_pv_basis: '1:P,2:P,3:P', scored: 0,
    score_notes: 'not scored — telemetry held: PV — Core 2 3.0 h of the 24 h span had no fresh readings (the EcoFlow cloud listed the device offline or replayed its last reading); the PV actual is left empty rather than integrated from held readings. PV actual withheld (held telemetry over the span).',
  });
  const r = repair([row], { restored: [held(2, at(D1, 1), 3)] });
  assert.equal(r.writes.length, 1, 'the row is reset and re-captured on the panel\'s readings');
});
