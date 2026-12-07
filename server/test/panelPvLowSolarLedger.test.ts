import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { transformSync } from 'esbuild';

/**
 * v1.212.0 — THE LEDGER KEEPS THE LINE OF THE WEEK'S BALANCE AND THE WEEK'S ESTIMATE BESIDE pv_upper_ratio.
 *
 * Two columns sit beside pv_upper_ratio: pv_upper_line (the line the week's balance was refused above: 1.05, or the week's own
 * line in a low-solar week) and pv_upper_estimate_kwh (the week's estimate). Each is NULL where pv_upper_ratio is (a published
 * night, an evening with no verdict as of its own day) and on every row written before v1.212.0. With the ratio R of the same row
 * the week's excess is (R − 1) × estimate and what the line allowed is (line − 1) × estimate.
 *
 * What is tested here:
 *  1. THE MIGRATION: a v1.211.x database (pv_upper_ratio and the five v1.211.0 columns present, the two absent) gains the two on
 *     open; its row reads NULL in each, every earlier figure kept.
 *  2. THE ROUND-TRIP: a panel-basis night writes the line and the estimate of the verdict's checks (here the December fixture's
 *     evening 2026-12-03, a low-solar week); a published night writes NULL in both, and a re-issued plan replaces the figures.
 *  3. THE WIRING (index.ts is not reachable from a unit test): pvSelectionExtras nulls the two exactly where pv_upper_ratio is
 *     null, recordNightPlanRow writes each, and the recorder lists each in the column add and the allowlist.
 *  4. index.ts's OWN CODE, RUN: pvSelectionExtras and recordNightPlanRow are taken from the source as written and executed over
 *     the 12-03 verdict; the row they hand the recorder is written and read back.
 */

const tmp = mkdtempSync(join(tmpdir(), 'ef-pv-low-solar-ledger-'));
const DB = join(tmp, 'ecoflow.db');
process.env.DB_PATH = DB;
after(() => rmSync(tmp, { recursive: true, force: true }));

const TWO = ['pv_upper_line', 'pv_upper_estimate_kwh'] as const;
const FIVE = ['pv_upper_daylight_ratio', 'pv_upper_night_kwh', 'pv_night_basis', 'pv_upper_unguarded_ratio', 'pv_upper_scale'] as const;
const OLD_DAY = '2026-12-02';

{
  // A v1.211.x ledger with one made-up row: the v1.204.0 solar-basis columns and the v1.211.0 five present, the v1.212.0 two absent.
  const db = new DatabaseSync(DB);
  db.exec(`CREATE TABLE night_charge_ledger (
    plan_date TEXT PRIMARY KEY, issued_at_ms INTEGER, algo_version TEXT, posture TEXT, objective TEXT,
    rationale TEXT, confidence_tier TEXT, horizon_hours REAL, soc_now_pct REAL, soc_at_window_start_pct REAL,
    target_soc_pct REAL, buy_kwh REAL, required_extra_kwh REAL, reserve_floor_pct REAL, cushion_pct REAL,
    cushion_kwh REAL, binding_cap TEXT, pv_p10_kwh REAL, pv_p50_kwh REAL, pv_p90_kwh REAL, load_p10_kwh REAL,
    load_p50_kwh REAL, load_p90_kwh REAL, ev_p90_session_kwh REAL, ev_session_count INTEGER,
    min_proj_soc_pct REAL, min_proj_soc_ts_ms INTEGER, pool_full_kwh REAL, band_sigma_cal REAL,
    cal_scored_days INTEGER, forecast_basis TEXT, weather_covered INTEGER, tariff_snapshot TEXT,
    outcome_captured_at_ms INTEGER, actual_pv_kwh REAL, actual_load_kwh REAL, actual_window_import_kwh REAL,
    actual_grid_to_battery_kwh REAL, actual_onpeak_import_kwh REAL, onpeak_import_occurred INTEGER,
    actual_min_soc_pct REAL, actual_min_soc_ts_ms INTEGER, plan_traj_floor_breached INTEGER,
    cushion_breached INTEGER, grid_home_coverage_frac REAL, outage_during_day INTEGER, scored INTEGER,
    score_notes TEXT, pv_err_frac REAL, pv_in_band INTEGER, load_err_frac REAL, load_in_band INTEGER,
    buy_err_kwh REAL, soc_min_err_pct REAL, realized_cost_cents REAL, counterfactual_cost_cents REAL,
    realized_savings_cents REAL, demand_charge_savings_cents REAL, would_have_peak_imported INTEGER,
    pv_basis TEXT, pv_basis_slots TEXT, pv_basis_refused_by TEXT, pv_upper_ratio REAL, actual_pv_basis TEXT,
    pv_upper_daylight_ratio REAL, pv_upper_night_kwh REAL, pv_night_basis TEXT, pv_upper_unguarded_ratio REAL, pv_upper_scale TEXT
  )`);
  db.prepare(`INSERT INTO night_charge_ledger (plan_date, issued_at_ms, buy_kwh, pv_basis, pv_basis_slots, pv_upper_ratio,
    pv_upper_daylight_ratio, pv_upper_night_kwh, pv_night_basis, pv_upper_unguarded_ratio, pv_upper_scale) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(OLD_DAY, 1, 30.5, 'panel', '1:P,2:P,3:P', 1.029, 1.0146, -0.21, '1:N,2:N,3:N', 1.0187, '1:1.0267,2:1.0433,3:1.0276');
  db.close();
}

const { createRecorder } = await import('../src/recorder.js');
const { SnapshotStore } = await import('../src/snapshot.js');
const { upperCheck } = await import('../src/panelPvBasis.js');
const { decemberTable } = await import('./fixtures/decemberBalanceTables.js');
const { pvBasisReasonCode, pvBasisReasonText, pvNightLedgerColumns } = await import('../src/panelPvSelection.js');

const base = (d: string) => ({ plan_date: d, issued_at_ms: 1, algo_version: '3', posture: 'auto', objective: 'resilience_cushion', rationale: 'x',
  confidence_tier: 'forecast', horizon_hours: 30, soc_now_pct: 30, target_soc_pct: 33.3, buy_kwh: 26.22, required_extra_kwh: 24.3,
  reserve_floor_pct: 16, cushion_pct: 15, cushion_kwh: 15.02, binding_cap: 'requirement' });

test('★★★ v1.212.0 the two columns: added to a v1.211.x ledger, NULL on its row (every earlier figure kept), a panel night round-trips the week\'s line and estimate beside pv_upper_ratio, a published night writes NULL', () => {
  const rec = createRecorder(new SnapshotStore(), () => {});
  try {
    const at = (d: string) => rec.readNightLedger(3650).find((r) => r.plan_date === d) as unknown as Record<string, unknown>;
    // 1. The migration.
    const old = at(OLD_DAY);
    assert.ok(old != null);
    assert.equal(old.pv_upper_ratio, 1.029, 'the earlier column is kept');
    assert.deepEqual(FIVE.map((c) => old[c]), [1.0146, -0.21, '1:N,2:N,3:N', 1.0187, '1:1.0267,2:1.0433,3:1.0276'], 'and the five of v1.211.0');
    for (const c of TWO) {
      assert.ok(c in old, c);
      assert.equal(old[c], null, `${c}: unknown on a row written before v1.212.0, never fabricated`);
    }
    // 2. A panel-basis night of a low-solar week: the figures are the verdict's own (the evening 2026-12-03).
    const c = upperCheck(decemberTable('2026-12-03'), '2026-12-03').checks;
    assert.deepEqual([c.ratio, c.line, c.estimateKwh, c.lowSolar], [1.0413, 1.0736, 179.732, true]);
    rec.recordNightPlan({ ...base('2026-12-03'), pv_basis: 'panel', pv_basis_slots: '1:P,2:P,3:P', pv_upper_ratio: c.ratio,
      pv_upper_line: c.line, pv_upper_estimate_kwh: c.estimateKwh } as never);
    const r = at('2026-12-03');
    assert.deepEqual([r.pv_upper_ratio, ...TWO.map((k) => r[k])], [1.0413, 1.0736, 179.732]);
    // The row reproduces the week's energy figures: its excess and what its line allowed, to the rounding of the three figures
    // (7.417 and 13.23 kWh on the verdict).
    const [R, line, est] = [r.pv_upper_ratio as number, r.pv_upper_line as number, r.pv_upper_estimate_kwh as number];
    assert.ok(Math.abs((R - 1) * est - (c.excessKwh as number)) < 0.01 && Math.abs((line - 1) * est - (c.allowedKwh as number)) < 0.01);
    // A week on the percent line carries 1.05 itself.
    rec.recordNightPlan({ ...base('2026-12-04'), pv_basis: 'panel', pv_basis_slots: '1:P,2:P,3:P', pv_upper_ratio: 1.0141, pv_upper_line: 1.05, pv_upper_estimate_kwh: 293.858 } as never);
    assert.deepEqual(TWO.map((k) => at('2026-12-04')[k]), [1.05, 293.858]);
    // A published night: neither (as pv_upper_ratio), and a re-issued plan replaces the earlier figures.
    rec.recordNightPlan({ ...base('2026-12-03'), issued_at_ms: 2, pv_basis: 'published', pv_basis_slots: null, pv_upper_ratio: null,
      pv_upper_line: null, pv_upper_estimate_kwh: null } as never);
    assert.deepEqual([at('2026-12-03').pv_upper_ratio, ...TWO.map((k) => at('2026-12-03')[k])], [null, null, null]);
    // A row written without the two keys at all reads NULL in both.
    rec.recordNightPlan({ ...base('2026-12-05'), pv_basis: 'panel', pv_basis_slots: '1:P,2:P,3:P', pv_upper_ratio: 1.01 } as never);
    assert.deepEqual(TWO.map((k) => at('2026-12-05')[k]), [null, null]);
  } finally { rec.close(); }
  // The columns exist on the database itself, with their types, and the migrated row's earlier figures are untouched there too.
  const db = new DatabaseSync(DB);
  try {
    const cols = new Map((db.prepare('PRAGMA table_info(night_charge_ledger)').all() as { name: string; type: string }[]).map((c) => [c.name, c.type]));
    assert.deepEqual(TWO.map((c) => cols.get(c)), ['REAL', 'REAL']);
    const row = db.prepare('SELECT buy_kwh, pv_upper_ratio, pv_upper_line, pv_upper_estimate_kwh FROM night_charge_ledger WHERE plan_date = ?').get(OLD_DAY) as Record<string, unknown>;
    assert.deepEqual({ ...row }, { buy_kwh: 30.5, pv_upper_ratio: 1.029, pv_upper_line: null, pv_upper_estimate_kwh: null });
  } finally { db.close(); }
});

test('★★ v1.212.0 wiring (index.ts is not reachable from a unit test): the two are NULL exactly where pv_upper_ratio is, each written, each in the recorder', () => {
  const idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const ex = idx.slice(idx.indexOf('function pvSelectionExtras('), idx.indexOf('\n}\n', idx.indexOf('function pvSelectionExtras(')));
  assert.ok(ex.includes('const upper = v != null && !sel.published ? (v.checks.ratio ?? null) : null;'), 'the same condition as pvUpperRatio');
  for (const [k, src] of [['pvUpperLine', 'v.checks.line ?? null'], ['pvUpperEstimateKwh', 'v.checks.estimateKwh ?? null']] as const) {
    assert.equal(ex.split(`    ${k}: upper == null || v == null ? null : (${src}),\n`).length - 1, 1, k);
  }
  const type = idx.slice(idx.indexOf('interface NightPlanExtras {'), idx.indexOf('function pvSelectionExtras('));
  assert.ok(type.includes('    pvUpperLine: number | null;\n    pvUpperEstimateKwh: number | null;\n'));
  const fn = idx.slice(idx.indexOf('function recordNightPlanRow('), idx.indexOf('\n}\n', idx.indexOf('function recordNightPlanRow(')));
  for (const [col, k] of [['pv_upper_line', 'pvUpperLine'], ['pv_upper_estimate_kwh', 'pvUpperEstimateKwh']] as const) {
    assert.equal(fn.split(`    ${col}: extras.pvSelection?.${k} ?? null,\n`).length - 1, 1, col);
  }
  const rec = readFileSync(new URL('../src/recorder.ts', import.meta.url), 'utf8');
  assert.ok(rec.includes("    'pv_upper_line REAL', 'pv_upper_estimate_kwh REAL',\n"), 'the column add for a deployed ledger');
  assert.ok(rec.includes("  'pv_upper_line', 'pv_upper_estimate_kwh',\n"), 'the allowlist the upsert reads');
  assert.ok(rec.includes('  pv_upper_line: number | null;\n  pv_upper_estimate_kwh: number | null;\n'), 'the row type');
});

/** index.ts starts a server when imported: the two functions are taken from the source as written (comment lines dropped, types
 *  stripped) and run. The plan row's other column helpers are stood in by ones that add nothing; the recorder is handed in. */
const INDEX_CODE = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
const fnText = (head: string): string => {
  const at = INDEX_CODE.indexOf(head);
  const end = INDEX_CODE.indexOf('\n}\n', at);
  assert.ok(at >= 0 && end > at, head);
  return INDEX_CODE.slice(at, end + 3);
};
type Row = Record<string, unknown>;
const makeFromIndex = new Function(`${transformSync(
  `function __make(recorder, pvBasisReasonCode, pvBasisReasonText, pvNightLedgerColumns) {
const CURRENT_ALGO_VERSION = 3;
const NIGHT_CHARGE_MODE = 'auto';
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const none = () => ({});
const costSurplusLedgerColumns = none, cushionPoolScaleLedgerColumns = none, cushionStandbyLedgerColumns = none;
const planPoolLedgerColumns = none, lineForceChargeLedgerColumns = none, expectedBuyLedgerColumns = none, leadStandInLedgerColumns = none;
${fnText('function pvSelectionExtras(')}
${fnText('function recordNightPlanRow(')}
return { pvSelectionExtras, recordNightPlanRow };
}`, { loader: 'ts' }).code}\nreturn __make;`)() as (...deps: unknown[]) => {
  pvSelectionExtras(sel: unknown, reason: unknown, asOfDay: string): Row;
  recordNightPlanRow(planDate: string, plan: unknown, extras: unknown): void;
};

test('★★★ v1.212.0 index.ts\'s own code, run: pvSelectionExtras and recordNightPlanRow carry the verdict\'s line and estimate into the row the recorder is handed — the 12-03 evening writes 1.0736 and 179.732 beside 1.0413, a published night and a plan with no selection write NULL in both — and the ledger reads them back', () => {
  const rows: Row[] = [];
  const fns = makeFromIndex({ recordNightPlan: (r: Row) => { rows.push(r); } }, pvBasisReasonCode, pvBasisReasonText, pvNightLedgerColumns);
  const E = '2026-12-03';
  const v = upperCheck(decemberTable(E), E);
  const plan = { generatedAt: 5, objective: 'resilience_cushion', rationale: 'x', confidenceTier: 'forecast', targetSocPct: 33.3, buyKwh: 26.22,
    requiredExtraKwh: 24.3, reserveFloorPct: 16, cushionPct: 15, bindingCap: 'requirement' };
  const extras = (pvSelection: Row | undefined): Row => ({ horizonHours: 30, socNowPct: 30, cushionKwh: 15.02, fullKwh: 92.16, pvP10Kwh: 1, pvP50Kwh: 2, pvP90Kwh: 3,
    loadP10Kwh: 1, loadP50Kwh: 2, loadP90Kwh: 3, evP90SessionKwh: null, evSessionCount: 0, bandSigmaCal: 1, calScoredDays: 22, forecastBasis: 'x',
    weatherCovered: 1, tariffSnapshot: 'x', pvSelection });
  const sel = (o: Row): Row => ({ use: 'planning', published: false, transient: false, verdict: v, ...o });
  fns.recordNightPlanRow('2026-12-10', plan, extras(fns.pvSelectionExtras(sel({}), null, E)));
  fns.recordNightPlanRow('2026-12-11', plan, extras(fns.pvSelectionExtras(sel({ use: 'published', published: true }), null, E)));
  fns.recordNightPlanRow('2026-12-12', plan, extras(undefined));
  assert.equal(rows.length, 3);
  const three = (r: Row): unknown[] => [r.pv_upper_ratio, r.pv_upper_line, r.pv_upper_estimate_kwh];
  assert.deepEqual(rows.map(three), [[1.0413, 1.0736, 179.732], [null, null, null], [null, null, null]]);
  for (const r of rows) for (const c of TWO) assert.ok(c in r, `${c} is written on every row, as NULL where there is no figure`);
  assert.deepEqual([rows[0].pv_basis, rows[0].pv_basis_slots, rows[1].pv_basis], ['panel', '1:P,2:P,3:P', 'cores']);
  // The ledger keeps what the row carries.
  const rec = createRecorder(new SnapshotStore(), () => {});
  try {
    for (const r of rows) rec.recordNightPlan(r as never);
    const at = (d: string) => rec.readNightLedger(3650).find((r) => r.plan_date === d) as unknown as Row;
    assert.deepEqual(['2026-12-10', '2026-12-11', '2026-12-12'].map((d) => three(at(d))), [[1.0413, 1.0736, 179.732], [null, null, null], [null, null, null]]);
  } finally { rec.close(); }
});
