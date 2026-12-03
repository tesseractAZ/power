import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { NightConstantsDisclosure, UcChecks } from '../src/panelPvBasis.js';

/**
 * v1.211.0 — THE LEDGER KEEPS THE BALANCE'S NIGHT TERMS BESIDE pv_upper_ratio.
 *
 * Five columns sit beside pv_upper_ratio: pv_upper_daylight_ratio, pv_upper_night_kwh, pv_night_basis, pv_upper_unguarded_ratio and
 * pv_upper_scale. Each is NULL where pv_upper_ratio is (a published night, an evening with no verdict as of its own day) and on every
 * row written before v1.211.0.
 *
 * What is tested here:
 *  1. THE MIGRATION: a v1.210.x database (pv_upper_ratio present, the five absent) gains the five on open; its row reads NULL in
 *     each, its pv_upper_ratio kept.
 *  2. THE ROUND-TRIP: a panel-basis night writes the daylight ratio, the night residual, '1:N,2:N,3:C', the unguarded ratio and
 *     the scale string (pvNightLedgerColumns over the verdict's checks); a published night writes NULL in all five.
 *  3. THE WIRING (index.ts is not reachable from a unit test): pvSelectionExtras nulls the five exactly where pv_upper_ratio is
 *     null, recordNightPlanRow writes each, and the recorder lists each in the column add and the allowlist.
 * Made-up samples only.
 */

const tmp = mkdtempSync(join(tmpdir(), 'ef-pv-night-ledger-'));
const DB = join(tmp, 'ecoflow.db');
process.env.DB_PATH = DB;
after(() => rmSync(tmp, { recursive: true, force: true }));

const FIVE = ['pv_upper_daylight_ratio', 'pv_upper_night_kwh', 'pv_night_basis', 'pv_upper_unguarded_ratio', 'pv_upper_scale'] as const;
const OLD_DAY = '2026-11-20';

{
  // A v1.210.x ledger: the v1.204.0 solar-basis columns present, the v1.211.0 five absent.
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
    pv_basis TEXT, pv_basis_slots TEXT, pv_basis_refused_by TEXT, pv_upper_ratio REAL, actual_pv_basis TEXT
  )`);
  db.prepare('INSERT INTO night_charge_ledger (plan_date, issued_at_ms, buy_kwh, pv_basis, pv_basis_slots, pv_upper_ratio) VALUES (?, ?, ?, ?, ?, ?)')
    .run(OLD_DAY, 1, 30.5, 'panel', '1:P,2:P,3:P', 1.0123);
  db.close();
}

const { createRecorder } = await import('../src/recorder.js');
const { SnapshotStore } = await import('../src/snapshot.js');
const { pvNightLedgerColumns } = await import('../src/panelPvSelection.js');

const base = (d: string) => ({ plan_date: d, issued_at_ms: 1, algo_version: '3', posture: 'auto', objective: 'resilience_cushion', rationale: 'x',
  confidence_tier: 'forecast', horizon_hours: 30, soc_now_pct: 30, target_soc_pct: 33.3, buy_kwh: 26.22, required_extra_kwh: 24.3,
  reserve_floor_pct: 16, cushion_pct: 15, cushion_kwh: 15.02, binding_cap: 'requirement' });

/** A made-up verdict's night constants: slots 1 and 2 refitted on the panel's nights (slot 2 with the guard on), slot 3 on the Cores' fit. */
const night = (basis: 'panel-nights' | 'core-fit', scale: number | null, kappa: number): NightConstantsDisclosure => ({
  basis, nights: basis === 'panel-nights' ? 26 : 9, firstNight: '2026-10-19', lastNight: '2026-11-15', gFitted: basis === 'panel-nights',
  ...(basis === 'core-fit' ? { why: 'too-few-nights' as const } : {}), scale, kappa,
});
const CHECKS = {
  fieldSlots: [1, 2, 3],
  nightConstants: { 1: night('panel-nights', 0.9921, 0), 2: night('panel-nights', 1.0452, 1 - 1 / 1.0452), 3: night('core-fit', null, 0) },
} as Pick<UcChecks, 'fieldSlots' | 'nightConstants'>;

test('★★★ v1.211.0 the five columns: added to a v1.210.x ledger, NULL on its row (pv_upper_ratio kept), a panel night round-trips, a published night writes NULL', () => {
  const rec = createRecorder(new SnapshotStore(), () => {});
  try {
    const at = (d: string) => rec.readNightLedger(3650).find((r) => r.plan_date === d) as unknown as Record<string, unknown>;
    // 1. The migration.
    const old = at(OLD_DAY);
    assert.ok(old != null);
    assert.equal(old.pv_upper_ratio, 1.0123, 'the earlier column is kept');
    for (const c of FIVE) {
      assert.ok(c in old, c);
      assert.equal(old[c], null, `${c}: unknown on a row written before v1.211.0, never fabricated`);
    }
    // 2. A panel-basis night: the ledger strings come from the verdict's checks.
    const cols = pvNightLedgerColumns(CHECKS);
    assert.deepEqual(cols, { pvNightBasis: '1:N,2:N,3:C', pvUpperScale: '1:-,2:1.0452,3:-' });
    rec.recordNightPlan({ ...base('2026-12-01'), pv_basis: 'panel', pv_basis_slots: '1:P,2:P,3:P', pv_upper_ratio: 1.0287,
      pv_upper_daylight_ratio: 0.9874, pv_upper_night_kwh: -1.13, pv_night_basis: cols.pvNightBasis,
      pv_upper_unguarded_ratio: 1.0412, pv_upper_scale: cols.pvUpperScale } as never);
    const r = at('2026-12-01');
    assert.deepEqual(FIVE.map((c) => r[c]), [0.9874, -1.13, '1:N,2:N,3:C', 1.0412, '1:-,2:1.0452,3:-']);
    assert.equal(r.pv_upper_ratio, 1.0287);
    // A published night: none of the five (as pv_upper_ratio), and a re-issued plan replaces the earlier figures.
    rec.recordNightPlan({ ...base('2026-12-01'), issued_at_ms: 2, pv_basis: 'published', pv_basis_slots: null, pv_upper_ratio: null,
      pv_upper_daylight_ratio: null, pv_upper_night_kwh: null, pv_night_basis: null, pv_upper_unguarded_ratio: null, pv_upper_scale: null } as never);
    assert.deepEqual(FIVE.map((c) => at('2026-12-01')[c]), [null, null, null, null, null]);
    assert.equal(at('2026-12-01').pv_upper_ratio, null);
  } finally { rec.close(); }
  // The columns exist on the database itself, with their types.
  const db = new DatabaseSync(DB);
  try {
    const cols = new Map((db.prepare('PRAGMA table_info(night_charge_ledger)').all() as { name: string; type: string }[]).map((c) => [c.name, c.type]));
    assert.deepEqual(FIVE.map((c) => cols.get(c)), ['REAL', 'REAL', 'TEXT', 'REAL', 'TEXT']);
  } finally { db.close(); }
});

test('★★★ v1.211.0 pvNightLedgerColumns: no field slots → both NULL; slot numbers only; "-" wherever the guard is off', () => {
  assert.deepEqual(pvNightLedgerColumns({ fieldSlots: [], nightConstants: CHECKS.nightConstants }), { pvNightBasis: null, pvUpperScale: null });
  assert.deepEqual(pvNightLedgerColumns({ fieldSlots: [2] } as never), { pvNightBasis: '2:C', pvUpperScale: '2:-' });
  // A slot with ŝ above 1 but κ 0 (the Cores' fit) reads '-': the guard is off there, whatever the scale.
  const coreWithScale = { fieldSlots: [1], nightConstants: { 1: { ...night('core-fit', 1.08, 0) } } } as Pick<UcChecks, 'fieldSlots' | 'nightConstants'>;
  assert.deepEqual(pvNightLedgerColumns(coreWithScale), { pvNightBasis: '1:C', pvUpperScale: '1:-' });
});

test('★★ v1.211.0 wiring (index.ts is not reachable from a unit test): the five are NULL exactly where pv_upper_ratio is, each written, each in the recorder', () => {
  const idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const ex = idx.slice(idx.indexOf('function pvSelectionExtras('), idx.indexOf('\n}\n', idx.indexOf('function pvSelectionExtras(')));
  assert.ok(ex.includes('const upper = v != null && !sel.published ? (v.checks.ratio ?? null) : null;'), 'the same condition as pvUpperRatio');
  assert.ok(ex.includes('pvUpperRatio: v != null && !sel.published ? (v.checks.ratio ?? null) : null,'));
  assert.ok(ex.includes("{ pvUpperDaylightRatio: null, pvUpperNightKwh: null, pvNightBasis: null, pvUpperUnguardedRatio: null, pvUpperScale: null }"));
  assert.match(ex, /\.\.\.\(upper == null \|\| v == null\n\s+\? \{ pvUpperDaylightRatio: null/);
  for (const [k, src] of [['pvUpperDaylightRatio', 'v.checks.balanceDaylightRatio ?? null'], ['pvUpperNightKwh', 'v.checks.nightResidualKwhPerNight ?? null'],
    ['pvNightBasis', 'pvNightLedgerColumns(v.checks).pvNightBasis'], ['pvUpperUnguardedRatio', 'v.checks.ratioUnguarded ?? null'],
    ['pvUpperScale', 'pvNightLedgerColumns(v.checks).pvUpperScale']] as const) {
    assert.ok(ex.includes(`${k}: ${src},`), k);
  }
  const fn = idx.slice(idx.indexOf('function recordNightPlanRow('), idx.indexOf('\n}\n', idx.indexOf('function recordNightPlanRow(')));
  for (const [col, k] of [['pv_upper_daylight_ratio', 'pvUpperDaylightRatio'], ['pv_upper_night_kwh', 'pvUpperNightKwh'], ['pv_night_basis', 'pvNightBasis'],
    ['pv_upper_unguarded_ratio', 'pvUpperUnguardedRatio'], ['pv_upper_scale', 'pvUpperScale']] as const) {
    assert.equal(fn.split(`    ${col}: extras.pvSelection?.${k} ?? null,\n`).length - 1, 1, col);
  }
  const rec = readFileSync(new URL('../src/recorder.ts', import.meta.url), 'utf8');
  assert.ok(rec.includes("    'pv_upper_daylight_ratio REAL', 'pv_upper_night_kwh REAL', 'pv_night_basis TEXT', 'pv_upper_unguarded_ratio REAL', 'pv_upper_scale TEXT',\n"),
    'the column add for a deployed ledger');
  assert.ok(rec.includes("  'pv_upper_daylight_ratio', 'pv_upper_night_kwh', 'pv_night_basis', 'pv_upper_unguarded_ratio', 'pv_upper_scale',\n"),
    'the allowlist the upsert reads');
});
