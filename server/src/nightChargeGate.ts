/* ═══════════════════════════════════════════════════════════════════════════
 * nightChargeGate.ts — the night-charge WRITE-READINESS gate (WS3).
 *
 * v2 gate (v1.50.0, per docs/NIGHT_CHARGE_ARBITRAGE_DESIGN.md §5 as amended by
 * the 2026-07-31 supervised-write redesign). Still a PURE reduction over the
 * ONE durable ledger table (`night_charge_ledger`, §3.1), surfaced as one enum
 * + a boolean + a "what's blocking" list — but the evidence base is ACTUATED
 * nights (a bounded reserve write was applied and its delivery measured), not
 * the v1 clean-islanded-baseline nights that a grid-tied home can never
 * produce (overnight import props the SoC on every night, freezing
 * scoredDays=0 and making the v1 gate structurally unopenable).
 *
 * ★★ SAFETY POSTURE (binding):
 *  - The gate NEVER performs a write. `writeReady` gates only the AUTO mode
 *    (unattended writes). SUPERVISED mode is a separate, explicit owner
 *    action in the add-on configuration with a per-night cancel window; it is
 *    how the actuated evidence this gate reduces over gets produced at all.
 *  - FAIL-CLOSED (I13): missing/thin/young data ⇒ LEARNING / writeReady=false,
 *    never null-as-ready.
 *  - Engine-fault strikes hard-block AUTO. v2 strike semantics: a strike
 *    requires the plan to have CLAIMED it could hold floor+cushion
 *    (`cushion_shortfall` falsy — a NULL/legacy row still counts as claimed,
 *    fail-closed) AND either the plan's own simulated trajectory breached
 *    (§3.3) or an actuated night's REALIZED outcome breached. A plan that
 *    honestly disclosed `cushionShortfall` is physics, not fault — exempt.
 *    v1.186.0: the trajectory half counts only where it was graded on the
 *    trough the plan was SIZED against (see the strike rule below).
 *    v1.196.0: the realized half is graded on the claim the plan made — the
 *    pack at the close against its line on the islanded-outage and disabled
 *    bases (realizedCushionBreach).
 *  - Strikes live in a rolling 45-day window and are additionally cleared by
 *    14 consecutive strike-free actuated nights — escapable by demonstrated
 *    performance, never by waiting alone within the window.
 *  - Prior-`algo_version` rows are EXCLUDED (not merely tagged): a version bump
 *    (§0.2; the rule is at CURRENT_ALGO_VERSION) marks rows that can no longer
 *    judge the planner that runs now. v1.49.0's corrected charge-only-cap sizing
 *    model was such a change — hence CURRENT_ALGO_VERSION = 2, which also retires
 *    the v1-era strike rows that were scored against the broken sizing model.
 *
 * Pure reduction: no I/O, no clock reads (nowMs injected), no globals touched
 * except the explicit latest-readiness holder used by the delivery surfaces.
 * ═════════════════════════════════════════════════════════════════════════ */

import type { NightLedgerRow } from './recorder.js';
import { LINE_CLOSE_EDGE_EPS, PLAN_TRAJ_BREACH_TOLERANCE_PCT } from './nightChargeAdvisor.js';
import { siteYmd } from './siteTime.js';

const DAY_MS = 86_400_000;

// ── v1.39.0 pure site-date helpers for the expected-nights MNAR denominator ──
/** YYYY-MM-DD of an instant in the site zone. v1.39.1: built from en-US formatToParts — the house
 *  pattern — NOT the en-CA format() shortcut: on a Node whose ICU lacks en-CA the locale silently
 *  falls back to a non-ISO date shape, addDaysYmd then builds an Invalid Date, and toISOString()
 *  THROWS — swallowed by the fail-safe catches, leaving readiness permanently null on the live Pi
 *  while every full-ICU dev machine passed. en-US parts are locale-fallback-proof.
 *  v1.191.0 (T6) — the one implementation is siteTime.ts siteYmd (the third copy of this helper is
 *  gone); `phoenixYmd` stays as a deprecated alias for its importers. */
export { siteYmd as phoenixYmd } from './siteTime.js';
function ymdToUtcMs(ymd: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return NaN; // malformed — caller guards
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}
function addDaysYmd(ymd: string, days: number): string {
  const base = ymdToUtcMs(ymd);
  if (!Number.isFinite(base)) return ymd; // defensive: never throw from a date helper
  return new Date(base + days * DAY_MS).toISOString().slice(0, 10);
}
function daysBetweenYmdInclusive(a: string, b: string): number {
  return Math.round((ymdToUtcMs(b) - ymdToUtcMs(a)) / DAY_MS) + 1;
}
function maxYmd(a: string, b: string): string { return a >= b ? a : b; }

/* ── Pre-registered, FROZEN thresholds (§5.1/§5.2 as amended 2026-07-31).
 *    Never tuned on the season the gate gates (garden-of-forking-paths); a
 *    later re-tune bumps CURRENT_ALGO_VERSION and resets the readiness clock. ── */

/** The ledger's evidence version (§0.2). Prior-version rows are excluded and the
 *  evidence clock resets, so it is bumped only when a change leaves the earlier
 *  rows unable to judge the planner that runs now: a scored quantity redefined
 *  (v3), or plans sized by a model the ledger itself showed wrong (v2). A planner
 *  physics change that leaves every scored column's formula and sign as they were
 *  keeps the version: the v1.125.0 islanded-outage cushion, the v1.187.22
 *  expected-buy walks, R2's window spec and v1.194.0 — the charge leg on a PV
 *  surplus in every planner walk — all kept 3, and their nights count on the same
 *  readiness clock. So does v1.199.0, the islanded-outage cushion LINE counted on the
 *  packs' measured capacity (nightChargeAdvisor.ts cushionLineKwh): cushion_line_soc_pct
 *  is still the line the plan was sized on and wrote, now in the panel's own basis
 *  (cushion_pool_scale records the scale), and every verdict keeps its rule —
 *  plan_traj_floor_breached the sized trough against that line, buy_err_kwh its formula
 *  (the line moves the planned buy and the planner's own need together), cushion_breached
 *  the pool at the close against that line. A pool held at ⌈line⌉ reads at or above the
 *  line. v1.200.0 — so does a line above the 50% reserve envelope, which the 50% write cannot hold: such a
 *  charge plan ARMS the night force-charge, which runs to the window close in line mode
 *  (cushion_line_force_charge_pct records its ask), and is CARRIED, or DISCLOSED (cushion_shortfall = 1 with
 *  cushion_envelope_shortfall = 1: advisory mode, the backup leg (nothing armed); (A5) a line within 10 points of
 *  full or a walk closing under the line (armed: both columns set)), and a disclosed row is exempt like any other —
 *  except an ARMED row whose force-charge never switched on (force_charge_on_at_ms NULL) and that closed under its line
 *  (capped at a full pool): a strike (armedNeverRanUnder below). v1.200.0 also kept 3: no scored column's formula or sign
 *  moved — buy_err_kwh (the buy is unchanged), plan_traj_floor_breached (the SIZED trough against the line,
 *  never capped), cushion_breached (the close against the line), cushion_shortfall (still "the plan
 *  disclosed it cannot hold its line", now with more causes). A CARRIED night whose sizing held its line
 *  (cushion_shortfall 0) that closes under it — a run-time refusal (the ceiling refused, Charge Now already
 *  on, the grid unknown, vitals red), an ON that never took, or a pack slower than the start was timed
 *  for — remains a STRIKE, fail-closed; a carried night whose sizing fell short (cushion_shortfall 1, the
 *  caps note, cushion_envelope_shortfall 0) is exempt as any disclosed row is, unless its armed force-charge
 *  never switched on (armedNeverRanUnder). `lineForceChargeStrikes` counts the strikes with an ask so they
 *  read apart from the planner's. v1.201.0 — so does the islanded-outage cushion counting the Cores' standby
 *  draw for its hours (nightChargeAdvisor.ts cushionStandbyKwh), a physics change of the cushion's SIZE: cushion_kwh
 *  and cushion_line_soc_pct are still the cushion and the line the plan was sized on and wrote (cushion_standby_w /
 *  _basis / _kwh record the standby inside them), and every verdict keeps its rule on the row's own line — buy_err_kwh
 *  (the cushion moves the planned buy and the planner's own need together), plan_traj_floor_breached,
 *  cushion_breached. A pool held at ⌈line⌉ reads at or above the line; a line the standby lifts above the 50%
 *  envelope is carried or disclosed, as above. v1.202.0 — and so does the plan's pool counted on the packs' measured
 *  capacity with the walks draining the Cores' standby (nightChargeAdvisor.ts plannerPoolKwh): a physics change of the
 *  walks, not of any verdict's rule. buy_err_kwh is −netMiss/legEff (plannerSizingNeedBuyKwh), independent of the planned
 *  buy; the line behind cushion_breached is the same percent; a row's percents are of plan_pool_kwh, and rows straddling
 *  the release read apart by issued_at_ms. A cost-carried line night disclosed by its walk past the stop
 *  (cushion_envelope_shortfall 1) is exempt as any disclosed row is, unless its force-charge never switched on
 *  (armedNeverRanUnder). (v1.194.0 — the rule stated
 *  as practised; it read "bumped on ANY planner physics/algorithm change", which no change since v1.105.0
 *  followed.)
 *
 *  v1.194.0 — what the charge leg does to `buy_err_kwh`. The column keeps its
 *  formula, −netMiss/legEff (plannerSizingNeedBuyKwh), which converts every kWh of
 *  P50 miss at 1/legEff. The planner now stores a surplus hour's whole net,
 *  pv − load/dischargeEff, at legEff, so for a miss inside a surplus hour, solar or
 *  load, the column now reads 1/legEff (≈ 7.8 %) more against the planner's own
 *  re-sizing than it did before. A PV miss there moves the buy 1 kWh per kWh, not
 *  1/legEff: the column reads it 7.8 % larger (it read it exactly). A load miss there
 *  moves the buy 1/dischargeEff per kWh, not 1/(dischargeEff·legEff): the column
 *  reads it dischargeEff/legEff ≈ 1.4 % larger (it read it about 6 % smaller). A
 *  cloudier day or a heavier daytime house than forecast therefore scores a deeper
 *  under-buy than before (the under-buy rate errs toward blocking); a sunnier or
 *  lighter one a larger over-buy, and the mean sizing bias moves by the same
 *  factor on the surplus-hour part of the mean miss. Only misses in deficit hours
 *  read as before: a PV miss exactly, a load miss about 6 % small (dischargeEff of
 *  the planner's move). runwayChargeLeg.test.ts works each case on the planner.
 *
 *  v2: the v1.49.0 sizing correction (charge cap is CHARGE-ONLY; the home
 *  bypasses to grid during charge hours) — every v1 row's plan, trajectory, and
 *  strike verdict was produced by the superseded physics.
 *
 *  So does v1.212.1, the islanded walks draining the rest of the hour in progress where the
 *  horizon begins at the next hour (nightChargeAdvisor.ts islandedLeadHours): no scored
 *  column's formula or sign changes, the plans it moves are those whose margin was under one
 *  part-hour of P90 drain, and lead_stand_in_h tells such a row from an earlier one.
 *  v3 (v1.105.0): `buy_err_kwh` REDEFINED onto the planner-sizing basis. Every
 *  v2 row's value was `planBuy − (delivered + troughDeficit)` — a hybrid that
 *  answered neither "did the planner size right?" nor "did delivery meet the
 *  need?", counted the actuator's by-design over-delivery as under-buy, and
 *  anchored on a trough that is really the reverted reserve setpoint. Those
 *  values are not comparable with v3's, so they are excluded and the evidence
 *  clock resets to zero. This is the cost of the correction and it is
 *  deliberate: 16 nights of an unusable metric are worth less than a clean
 *  start on a sound one. */
export const CURRENT_ALGO_VERSION = 3;

/** v1.200.0 (Fix9 review 1) — how the ledger's arm_disposition opens on a leg whose apply window passed with no write (index.ts
 *  runMissedApplyStep): the gate reads it on a line night (lineWriteNeverHeld). */
export const MISSED_APPLY_DISPOSITION = 'missed — ';

/** v1.200.1 — how arm_disposition opens on a line night whose reserve already read the write (index.ts, the 'reserveStanding' action): no
 *  write went, so `actuated` stays unset and the night gives the graduation, the streak and the buy de-bias nothing, as
 *  MIN_ACTUATED_NIGHTS' "a bounded reserve write applied" says. It is graded all the same (lineReserveStood). The cancel route rewrites it
 *  on a record with no ON: a person's cancel is no strike. */
export const RESERVE_STOOD_DISPOSITION = 'reserve stood — ';

/** Graduation floor: scored ACTUATED nights (a bounded reserve write applied,
 *  delivery measured) before AUTO is considerable. ~3 weeks at one per night. */
const MIN_ACTUATED_NIGHTS = 21;

/** Enough actuated nights to even JUDGE the under-buy rate as a hard safety
 *  signal. Below this we are still LEARNING, not BLOCKED, on under-buy. */
const MIN_NIGHTS_TO_JUDGE_UNDERBUY = 5;

/** Under-buy is a SAFETY miss (§5.1 HARD, asymmetric): recommended kWh must be
 *  ≥ realized need on ≥90% of actuated nights → under-buy fraction ≤ 0.10. */
const MAX_UNDERBUY_RATE = 0.10;

/** v1.105.0 — kWh deadband on the under-buy classifier. Below this a negative
 *  residual is rounding noise, not a safety miss. */
const UNDERBUY_DEADBAND_KWH = 0.5;

/** Signed SIZING bias — the mean `buy_err_kwh` — must sit in a SLIGHT over-buy band
 *  (§5.1): never net under, never a gross over-buy. kWh at the meter. v1.187.10 — named
 *  for what it measures: since algo v3 (v1.105.0) `buy_err_kwh` is the planner-sizing
 *  error, −netMiss/legEff from the P50 PV/load forecast miss; delivered energy is not
 *  part of it. It was labelled "delivery bias", which pointed a reader at the actuator. */
const BUY_BIAS_MIN_KWH = 0;
const BUY_BIAS_MAX_KWH = 5;

/** Realized PV/load in-band fraction must land in [78%, 92%] (§5.1), judged
 *  over captured forecast-tier nights once the sample is large enough to mean
 *  anything. */
const BAND_COVERAGE_MIN = 0.78;
const BAND_COVERAGE_MAX = 0.92;
const MIN_COVERAGE_NIGHTS = 14;

/** Engine-fault strikes: rolling evidence window, and the demonstrated-
 *  performance escape (consecutive strike-free actuated nights). */
const STRIKE_WINDOW_DAYS = 45;
const STRIKE_CLEAR_STREAK = 14;

export type NightChargeReadinessState =
  | 'LEARNING'
  | 'READY_TO_CONSIDER_WRITES'
  | 'BLOCKED';

export interface NightChargeReadiness {
  state: NightChargeReadinessState;
  writeReady: boolean;
  /** Human-readable reasons the gate is not READY (empty iff READY). */
  blocking: string[];
  /** v2: count of scored ACTUATED nights (the gate's evidence base). */
  scoredDays: number;
  /** Autocorrelation-adjusted independent nights (§5.2), off the PV residual
   *  series of captured forecast nights — diagnostic. */
  effectiveN: number;
  /** All computed sub-metrics; null where the sample cannot support them. */
  metrics: Record<string, number | null>;
}

export interface NightChargeReadinessOpts {
  /** Override the current algo version (rows with a different algo_version are
   *  excluded). Defaults to CURRENT_ALGO_VERSION. */
  algoVersion?: number;
  /** v1.191.0 (S6) — how long after its local midnight a plan date's night is complete: the
   *  schedule's fallbackNight.completeMin (nightSchedule.ts). Defaults to the APS R-EV 45 h. */
  completeAfterMs?: number;
}

/** ★★★ v1.204.0 — a row planned on the panel's own per-slot readings (pv_basis 'panel' / 'mixed') or captured on a panel actual
 *  (actual_pv_basis with a P slot): kept apart from the actuated pool, the under-buy rate, the sizing bias and the PV statistics.
 *  nightLedgerScoring.isPanelBasisRow, restated here (this module reads no scorer). PURE. */
export function panelApart(r: Partial<Pick<NightLedgerRow, 'pv_basis' | 'actual_pv_basis'>>): boolean {
  return r.pv_basis === 'panel' || r.pv_basis === 'mixed' || (typeof r.actual_pv_basis === 'string' && /:P\b/.test(r.actual_pv_basis));
}
/** v1.204.0 — panelBasisUnderBuyNights' threshold, kWh: a panel row's buy_err below minus this is published as a diagnostic. */
export const PANEL_UNDERBUY_DIAG_KWH = 0.5;

/* ── Defensive coercion — ledger booleans may persist as 0/1 or true/false ─── */
function asNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function truthy(v: unknown): boolean {
  return v === true || v === 1;
}
function mean(xs: number[]): number | null {
  if (xs.length === 0) return null;
  return xs.reduce((s, x) => s + x, 0) / xs.length;
}

/* ── v1.196.0 — THE REALIZED HALF OF THE STRIKE, ON THE CLAIM THE PLAN MADE ─────────────
 *
 * v1.125.0 moved the cushion to an outage that starts at the window close: on the
 * islanded-outage basis (and the disabled one) the plan claims only that the pack AT THE CLOSE
 * holds the reserve floor plus the cushion as applied (`cushion_line_soc_pct`). The realized
 * check kept grading the lowest pool over [close, close + 16 h) against the legacy flat band
 * (reserve_floor_pct + cushion_pct), after the reserve has reverted to the floor and the house
 * runs from the pack — a claim no such plan makes. v1.186.0 moved the trajectory half onto the
 * sizing line; the 50% write masked the realized half until v1.196.0 wrote the line itself
 * (⌈line⌉): 32% for a 31.13% line, whose P50 morning low (~24%) is under 16 + 15, and a 2.0 kW
 * island's 28% write is under 31% at the close with no drain at all. Every actuated resilience
 * night was then an engine-fault strike, and the gate read BLOCKED for good.
 *
 * Now, on an overnight row whose line is not the legacy band, the realized verdict is the pool
 * measured at the close (`window_close_soc_pct`) against that line. A row without the reading
 * (captured before v1.196.0, or with no reading in the last 15 minutes of the window) is judged
 * clean only when its lowest pool after the close (`actual_min_soc_pct`, a span that starts at
 * the close, so a lower bound on the pool there) is at or above the line; otherwise it is
 * unknown, and the gate keeps the stored flag (fail-closed). The legacy band (`legacy-pct`
 * sizes on the whole-house trough over the same span) and the mid-day two-leg row (its legs are
 * set on their walks, and its trough spans the backup and post spans by design) keep the
 * legacy verdict.
 * ═════════════════════════════════════════════════════════════════════════════════════ */

/** v1.196.0 — the close reading is persisted to 0.1 (measuredWindowCloseSocPct): half its step
 *  is rounding, not a pool under its line. The written reserve is the line asked to the whole
 *  percent above it, so a pool held at the reserve reads at or above the line. v1.203.0 — the panel
 *  holds the pool one point UNDER a reserve it charged up to (hwSpec PANEL_RESERVE_HOLD_UNDERSHOOT_PCT:
 *  11 of 11 charge-ups to 50 closed at 49), so the write is the line's whole percent and one point
 *  more, and the pool the panel holds — the reserve less that point — reads at or above the line. */
export const REALIZED_CLOSE_TOLERANCE_PCT = 0.05;
/** v1.200.0 (A5) — PURE. A reading at or above the line less REALIZED_CLOSE_TOLERANCE_PCT, the edge itself included
 *  (LINE_CLOSE_EDGE_EPS: in binary 50.35 − 0.05 is 50.300000000000004, so a 50.3 close read as under a 50.35 line). */
const holdsLineAtClose = (readingPct: number, linePct: number): boolean =>
  readingPct >= linePct - REALIZED_CLOSE_TOLERANCE_PCT - LINE_CLOSE_EDGE_EPS;

/** v1.196.0 — how close a recorded line must sit to reserve_floor_pct + cushion_pct to be the
 *  legacy band: on `legacy-pct` the line is round2(floor + cushionPct) by construction. An
 *  islanded line that happened to land within it is graded on the legacy rule — the stricter,
 *  fail-closed side. */
const LEGACY_LINE_MATCH_PCT = 0.01;

/**
 * v1.196.0 — is this row's cushion claim the pack AT THE WINDOW CLOSE? True on an overnight row
 * (window_kind not 'super_off_peak') that recorded its sizing line (v1.186.0+) where that line is
 * not the legacy flat band: the islanded-outage and disabled bases. PURE.
 */
export function cushionClaimAtClose(
  r: Pick<NightLedgerRow, 'reserve_floor_pct' | 'cushion_pct' | 'cushion_line_soc_pct'> & Partial<Pick<NightLedgerRow, 'window_kind'>>,
): boolean {
  if (r.window_kind === 'super_off_peak') return false;
  const line = asNum(r.cushion_line_soc_pct);
  const floor = asNum(r.reserve_floor_pct);
  const band = asNum(r.cushion_pct);
  if (line == null || floor == null || band == null) return false;
  return Math.abs(line - (floor + band)) > LEGACY_LINE_MATCH_PCT;
}

/** v1.228.0 — how the row of an evening that planned the next day's daytime charge in place of tonight's says so (backup_arm_disposition,
 *  middayEvening.middayRowColumns). */
export const BACKUP_NOT_NEEDED_DISPOSITION = 'not needed';

/** ★★ v1.228.0 — the line such an evening passed the night on: the outage backup's own, with nothing bought. Its claim is that the pool stays over
 *  that line until the daytime charge; the flat band is another figure (31% beside a line of 26.6%), and a night within the claim was a strike.
 *  null on every other row. PURE. */
export function nightWithoutChargeLinePct(
  r: Partial<Pick<NightLedgerRow, 'window_kind' | 'backup_arm_disposition' | 'backup_cushion_line_soc_pct'>>,
): number | null {
  if (r.window_kind !== 'super_off_peak' || !String(r.backup_arm_disposition ?? '').startsWith(BACKUP_NOT_NEEDED_DISPOSITION)) return null;
  return asNum(r.backup_cushion_line_soc_pct);
}

/**
 * v1.196.0 — the realized cushion verdict from a row's own columns: 1 breached, 0 held, null
 * unknown. The scorer writes it as `cushion_breached`; the gate derives it again from the
 * columns. PURE.
 *  - claim at the close (cushionClaimAtClose): the close reading under the line (less
 *    REALIZED_CLOSE_TOLERANCE_PCT); with no close reading, 0 when the lowest pool after the
 *    close holds the line, else null;
 *  - v1.228.0 — a night left without a charge (nightWithoutChargeLinePct): the lowest pool over the scored spans under that line;
 *  - otherwise (legacy band, mid-day two-leg row, a row without its line): the lowest pool over
 *    the scored span under reserve_floor_pct + cushion_pct, as before.
 */
export function realizedCushionBreach(
  r: Pick<NightLedgerRow, 'reserve_floor_pct' | 'cushion_pct' | 'cushion_line_soc_pct' | 'actual_min_soc_pct'>
    & Partial<Pick<NightLedgerRow, 'window_kind' | 'window_close_soc_pct' | 'backup_arm_disposition' | 'backup_cushion_line_soc_pct'>>,
): 0 | 1 | null {
  const low = asNum(r.actual_min_soc_pct);
  const night = nightWithoutChargeLinePct(r);
  if (night != null) return low == null ? null : holdsLineAtClose(low, night) ? 0 : 1;
  if (!cushionClaimAtClose(r)) {
    const floor = asNum(r.reserve_floor_pct);
    const band = asNum(r.cushion_pct);
    return low == null || floor == null || band == null ? null : (low < floor + band ? 1 : 0);
  }
  const line = asNum(r.cushion_line_soc_pct)!;
  const close = asNum(r.window_close_soc_pct);
  if (close != null) return holdsLineAtClose(close, line) ? 0 : 1;
  return low != null && holdsLineAtClose(low, line) ? 0 : null;
}

/** Autocorrelation-adjusted effective sample size (§5.2). Positive lag-1
 *  autocorrelation deflates the count (correlated cloudy runs are NOT
 *  independent evidence); negative autocorrelation is clamped to 0 so it can
 *  only ever REDUCE, never inflate, the evidence (fail-safe). */
function effectiveSampleSize(series: number[]): number {
  const n = series.length;
  if (n < 2) return n;
  const m = mean(series)!;
  let den = 0;
  for (const x of series) den += (x - m) * (x - m);
  if (den <= 0) return n; // constant series → no autocorrelation signal
  let num = 0;
  for (let i = 0; i < n - 1; i++) num += (series[i] - m) * (series[i + 1] - m);
  let r1 = num / den;
  r1 = Math.max(0, Math.min(0.99, r1));
  return (n * (1 - r1)) / (1 + r1);
}

function round(n: number, dp = 3): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

/**
 * PURE readiness reduction over the night-charge ledger (§5, v2 semantics).
 *
 * Evidence pools (all current-`algo_version` only — prior-version rows are
 * EXCLUDED, §5.2):
 *  - ACTUATED pool: rows with `actuated` AND `scored` truthy — a bounded
 *    reserve write was applied and its delivery measured. Feeds the under-buy
 *    rate, the sizing bias, and the graduation night count. No clean-
 *    baseline requirement: since algo v3 (v1.105.0) `buy_err_kwh` is the
 *    planner-sizing error (the P50 PV/load forecast miss over one leg's
 *    efficiency), with no delivered-energy or trough term.
 *  - FORECAST pool: outcome-captured forecast-tier rows — feeds PV/load
 *    accuracy and band coverage (those columns are recorded on every captured
 *    night regardless of the realized-need `scored` flag).
 *
 * States:
 *  - BLOCKED  — a HARD safety metric fails: engine-fault strikes active in the
 *               rolling window (uncleared), or an over-threshold under-buy rate
 *               with enough actuated nights to judge it.
 *  - LEARNING — fail-closed: too few actuated nights, or any graduation metric
 *               unmet / uncomputable.
 *  - READY_TO_CONSIDER_WRITES — every graduation criterion passes
 *               (writeReady=true). This unlocks AUTO-mode consideration only;
 *               the write path itself stays behind the owner's mode selection
 *               and the safety spine (§6).
 */
export function computeNightChargeReadiness(
  rows: NightLedgerRow[],
  nowMs: number,
  opts?: NightChargeReadinessOpts,
): NightChargeReadiness {
  const algoVersion = opts?.algoVersion ?? CURRENT_ALGO_VERSION;
  const list = Array.isArray(rows) ? rows : [];

  // Current-algo rows only (prior-version rows are EXCLUDED, not tagged — §5.2).
  // Compare as STRINGS: recordNightPlan persists algo_version as SQLite TEXT
  // ("2"), so a numeric compare would never match a real row.
  const currentAlgo = list.filter((r) => String(r.algo_version) === String(algoVersion));

  // Rows that reached an outcome (night fully complete).
  const withOutcome = currentAlgo.filter((r) => asNum(r.outcome_captured_at_ms) != null);

  // ── MNAR exclusion diagnostic (§3.5): expected nights vs captured-and-scored
  // nights over the current-algo era (trailing 120 d, latest COMPLETE plan date
  // = site date of now−45 h). Published as a diagnostic so a growing hole in
  // the record is visible; the v2 graduation criteria are the five approved
  // ones (2026-07-31), which do not include it. ──
  let exclusionFrac: number | null = null;
  {
    const scoredRows = withOutcome.filter((r) => truthy(r.scored));
    const dates = currentAlgo
      .map((r) => String(r.plan_date))
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort();
    if (dates.length) {
      const lastComplete = siteYmd(nowMs - (opts?.completeAfterMs ?? 45 * 3_600_000));
      const rangeStart = maxYmd(dates[0], addDaysYmd(lastComplete, -119));
      if (lastComplete >= rangeStart) {
        const expected = daysBetweenYmdInclusive(rangeStart, lastComplete);
        const scoredInRange = new Set(
          scoredRows
            .map((r) => String(r.plan_date))
            .filter((d) => d >= rangeStart && d <= lastComplete),
        ).size;
        if (expected > 0) exclusionFrac = Math.max(0, expected - scoredInRange) / expected;
      }
    }
  }

  // ── FORECAST pool: PV/load accuracy + band coverage over captured
  // forecast-tier nights. ──
  const forecastPool = withOutcome.filter((r) => r.confidence_tier === 'forecast');
  const forecastBasisPct =
    withOutcome.length > 0 ? (forecastPool.length / withOutcome.length) * 100 : null;

  // v1.187.0 — the PV statistics read only rows whose PV verdict is forecast-skill
  // evidence. `pv_verdict_set_aside` marks a band built for OTHER Cores than the actual
  // PV it was graded against (the 2026-09-27 plan: a one-Core restart forecast graded
  // against three Cores, counted "in band"). ★ Narrow on purpose: an incomplete-basis
  // night is NOT set aside for that alone — a plan refused for a lasting forecast failure
  // (2026-09-11, "PV band coverage 72% < 78%") is exactly what this gate must see, and
  // dropping such nights would bias PV coverage upward. The load verdicts are untouched
  // (the load band is the panel's own history, not the Core map). Counted, never silent.
  // ★★★ v1.204.0 — and a row planned on the panel's own per-slot readings is kept apart (panelApart, below) whatever its tag says.
  const pvEvidence = (r: NightLedgerRow): boolean => r.pv_verdict_set_aside == null && !panelApart(r);
  const pvPool = forecastPool.filter(pvEvidence);
  const pvVerdictsSetAside = forecastPool.length - pvPool.length;

  const pvErrs = pvPool.map((r) => asNum(r.pv_err_frac)).filter((v): v is number => v != null);
  const loadErrs = forecastPool.map((r) => asNum(r.load_err_frac)).filter((v): v is number => v != null);
  const pvMae = mean(pvErrs.map(Math.abs));
  const pvBias = mean(pvErrs);
  const loadMae = mean(loadErrs.map(Math.abs));
  const loadBias = mean(loadErrs);

  // Band coverage. v1.106.0 — graded PER MARGINAL, not on their AND.
  //
  // `pv_in_band` and `load_in_band` are each measured against a P10-P90 band,
  // which by construction contains the actual ~80% of the time when calibrated.
  // The gate took the AND of the two and graded THAT against [78%, 92%] — a
  // marginal target applied to a joint statistic. For two independent
  // 80%-calibrated marginals the joint is 0.64, and the Fréchet bounds put it in
  // [0.60, 0.80] — so the entire upper half of the target, 0.80-0.92, was
  // UNREACHABLE by construction and a perfectly calibrated pair could never pass.
  //
  // They are also two separate questions: whether the PV band is well-sized has
  // nothing to do with whether the load band is. Conflating them hid WHICH input
  // was broken — the live joint read 9.5% while the marginals were PV 57% and
  // load 14%, and only the second is badly wrong.
  const pvFlags = pvPool.filter((r) => r.pv_in_band != null).map((r) => truthy(r.pv_in_band));
  const loadFlags = forecastPool.filter((r) => r.load_in_band != null).map((r) => truthy(r.load_in_band));
  const frac = (f: boolean[]): number | null => (f.length > 0 ? f.filter(Boolean).length / f.length : null);
  const pvBandCoverage = frac(pvFlags);
  const loadBandCoverage = frac(loadFlags);
  // Nights with BOTH verdicts still define the sample size, and the joint is kept
  // as an informational figure — it is no longer graded. v1.187.0: a set-aside PV verdict
  // is not a verdict, so such a night counts toward neither.
  const coverageNights = pvPool.filter((r) => r.pv_in_band != null && r.load_in_band != null).length;
  const bandCoverage = coverageNights > 0
    ? pvPool.filter((r) => truthy(r.pv_in_band) && truthy(r.load_in_band)).length / coverageNights
    : null;

  // ── ACTUATED pool (chronological; YYYY-MM-DD sorts lexically = by date). ──
  // ★★★ v1.204.0 — `&& !panelApart(r)`: a night planned on the panel's own per-slot readings ('panel' / 'mixed', or captured on a
  // panel actual) is kept out of the actuated pool, and with it the under-buy rate, the sizing bias and the strike-free streak: a
  // high reading raises the actual, lowers the realized need and hides an under-buy, moving every criterion toward graduating, and
  // no independent meter vouches for it while the Cores are dark. Its strikes still count (the strike rule reads currentAlgo), and
  // a panel night cannot clear one. Counted (panelApartNights), never silent; panelBasisUnderBuyNights says what they would show.
  const actuated = currentAlgo
    .filter((r) => truthy(r.actuated) && truthy(r.scored) && !panelApart(r))
    .sort((a, b) => String(a.plan_date).localeCompare(String(b.plan_date)));
  const actuatedNights = actuated.length;
  const panelApartRows = currentAlgo.filter((r) => panelApart(r));
  const panelApartNights = panelApartRows.length;
  const panelBasisUnderBuyNights = panelApartRows.filter((r) => {
    const e = asNum(r.buy_err_kwh);
    return e != null && e < -PANEL_UNDERBUY_DIAG_KWH;
  }).length;

  // v1.104.0 — a night whose plan DISCLOSED it could not meet the cushion is not
  // evidence that the engine under-bought. The strike rule fifteen lines below
  // already says exactly this — `if (truthy(r.cushion_shortfall)) return false;
  // // disclosed — physics, not fault` — but the under-buy rule had no such
  // exemption, so one and the same night was "physics, not fault" for strikes
  // and "a life-safety miss" for under-buy.
  //
  // On the live ledger all four actuated+scored nights carry
  // cushion_shortfall = 1: the planner said up front that charge/pool caps
  // prevented meeting the cushion, and was then scored down for not delivering
  // what it had explicitly declared undeliverable. That produced the 56%
  // under-buy rate blocking promotion.
  //
  // This does NOT open the gate. With the pool empty `underBuyRate` becomes
  // null, which the graduation criteria below treat as blocking ("under-buy
  // rate uncomputable"), so the state falls from a FALSE hard BLOCKED to
  // LEARNING — fail-closed, and honest about having no evidence rather than
  // asserting bad evidence. No write behaviour changes.
  const underBuyPool = actuated.filter((r) => !truthy(r.cushion_shortfall));
  const buyErrs = underBuyPool.map((r) => asNum(r.buy_err_kwh)).filter((v): v is number => v != null);
  // v1.105.0 — DEADBAND. `e < 0` was untoleranced, so a −0.01 kWh rounding
  // residual scored as a life-safety miss identical to a −31 kWh one. A safety
  // metric needs a threshold below which the miss is not physically meaningful:
  // UNDERBUY_DEADBAND_KWH is well under any real margin but comfortably above
  // the round2() noise floor of the inputs.
  const underBuyCount = buyErrs.filter((e) => e < -UNDERBUY_DEADBAND_KWH).length;
  const underBuyRate = buyErrs.length > 0 ? underBuyCount / buyErrs.length : null;
  const buyBiasKwh = mean(buyErrs);
  /** v1.104.0 — actuated nights excluded from the under-buy judgement as disclosed shortfalls. */
  const underBuyExcluded = actuated.length - underBuyPool.length;

  // ── Engine-fault strikes (v2 §5.1). A strike requires the plan to have
  // CLAIMED hold (`cushion_shortfall` falsy — NULL counts as claimed,
  // fail-closed) AND either the plan's own simulated trajectory breached
  // (forecast-tier plans only, §3.3) or an actuated night's REALIZED outcome
  // breached floor+cushion (any tier — a delivered buy that still breached is
  // fault evidence regardless of the forecast basis). ──
  //
  // v1.186.0 — a trajectory verdict counts only when it was graded on the trough
  // the plan was SIZED against. From v1.125.0 to v1.185.x the scorer graded the
  // whole-house DISCLOSURE trough (`min_proj_soc_pct`, ~0% on this plant every
  // night) against the legacy flat band, so every night whose plan held the cushion
  // was stored as breached: four such rows (actual minimum SoC 60-74%, cushion never
  // breached) held the gate hard-BLOCKED and hid the graduation criteria it was
  // actually failing.
  //  - `cushion_trough_soc_pct` present: graded by the v1.186.0 scorer on the sizing
  //    trough — counts.
  //  - `cushion_shortfall` NULL (pre-v1.50.0): no plan-time verdict to weigh against
  //    the flag — counts, fail-closed as before.
  //  - otherwise (explicit `cushion_shortfall` = 0, no sizing trough): SET ASIDE. The
  //    stored flag is not evidence about the sizing trough, and the one piece of
  //    evidence the row does carry about it is the plan's own `cushion_shortfall` =
  //    0, computed from that trough at plan time — on the legacy basis from the very
  //    figure the flag was graded on, so the pair could not disagree there.
  // The REALIZED half still judges every actuated night, set aside or not. Set-aside
  // flags are counted in `trajStrikesSetAside`, never dropped silently.
  // v1.196.0 — and the realized half is graded on the claim the plan made too: the pack
  // at the close against its line where that is the claim (realizedCushionBreach, above);
  // stored flags that verdict overrules are counted in `realizedStrikesSetAside`.
  const trajGradedOnSizingTrough = (r: NightLedgerRow): boolean =>
    asNum(r.cushion_trough_soc_pct) != null || r.cushion_shortfall == null;
  const trajFlagged = (r: NightLedgerRow): boolean =>
    r.confidence_tier === 'forecast' && truthy(r.plan_traj_floor_breached);
  // v1.186.0 — where the row carries BOTH sizing columns, the verdict is DERIVED from them
  // (the scorer's own rule), never read from the stored flag: the flag says only what some
  // scorer version wrote. A row planned under v1.186.0 but captured by reverted pre-v1.186
  // code carries the trough and line AND a disclosure-trough flag of 1 — trusting that flag
  // brought the phantom engine-fault BLOCK back. Otherwise the stored flag, as before.
  const trajBreached = (r: NightLedgerRow): boolean => {
    if (r.confidence_tier !== 'forecast') return false;
    const trough = asNum(r.cushion_trough_soc_pct);
    const line = asNum(r.cushion_line_soc_pct);
    if (trough != null && line != null) return trough < line - PLAN_TRAJ_BREACH_TOLERANCE_PCT;
    return truthy(r.plan_traj_floor_breached);
  };
  // v1.196.0 — the realized half on the claim the plan made (realizedCushionBreach): where the
  // claim is the pack at the close, the verdict DERIVED from the row's columns; where they cannot
  // say (no close reading, a low under the line), the stored flag, fail-closed. Elsewhere the
  // stored flag, as before.
  const realizedBreached = (r: NightLedgerRow): boolean => {
    if (!cushionClaimAtClose(r)) return truthy(r.cushion_breached);
    const derived = realizedCushionBreach(r);
    return derived == null ? truthy(r.cushion_breached) : derived === 1;
  };
  // v1.200.0 (A5, M3) — an ARMED line the plan disclosed (cushion_line_force_charge_pct set beside cushion_shortfall:
  // 'nearFull', 'closeUnder') whose force-charge never switched on, closing under its line capped at a full pool: a
  // run-time fault (a refused ceiling, Charge Now already on, the grid unknown, vitals red, an ON that never went), not
  // the physics the plan disclosed — a strike, fail-closed. With no close reading, the realized verdict as for any row
  // (the lowest pool after the close where it holds, else the stored flag). The owner's cancel after the apply is not
  // told apart (the ledger records no cancel: actuation_reverted_at_ms is every early restore's), so such a night is
  // struck as a carried one is; a cancel before the apply is not actuated. An ON sent that never took is not seen here:
  // the ON-failure push is its run-time word. (v1.209.0 — the ledger now records the ON's fate, force_charge_on_verified_at_ms
  // and the columns beside it, and this gate does not READ them: "it ran" is still force_charge_on_at_ms, an ON that was
  // sent. The rule is unchanged.) Any other disclosed row stays exempt.
  // v1.200.0 (Fix9 review 1) — the night's reserve write never held a line it armed (lineWriteNeverHeld): a write the cloud accepted
  // and the panel never took (actuated 0, applyFailed) or one that never went or was never confirmed (the missed push's disposition,
  // on a record with a line ask), with no force-charge of ours on. A run-time refusal, graded like any actuated night; a night
  // cancelled before the write, or never armed, is neither.
  const lineWriteNeverHeld = (r: NightLedgerRow): boolean => asNum(r.cushion_line_force_charge_pct) != null && !truthy(r.actuated)
    && r.force_charge_on_at_ms == null && (asNum(r.actuated) === 0 || String(r.arm_disposition ?? '').startsWith(MISSED_APPLY_DISPOSITION));
  // v1.200.1 — a line night that rode a standing reserve: no write went, and it is graded as a written one is. Unlike lineWriteNeverHeld it
  // does not ask for no ON: a ride that ran stays graded by the realized strike, and armedNeverRanUnder keeps its own ON check.
  const lineReserveStood = (r: NightLedgerRow): boolean => asNum(r.cushion_line_force_charge_pct) != null && !truthy(r.actuated)
    && String(r.arm_disposition ?? '').startsWith(RESERVE_STOOD_DISPOSITION);
  const armedNeverRanUnder = (r: NightLedgerRow): boolean => {
    if (asNum(r.cushion_line_force_charge_pct) == null || !(truthy(r.actuated) || lineWriteNeverHeld(r) || lineReserveStood(r)) || r.force_charge_on_at_ms != null) return false;
    const line = asNum(r.cushion_line_soc_pct);
    const close = asNum(r.window_close_soc_pct);
    if (line != null && close != null) return !holdsLineAtClose(close, Math.min(line, 100));
    return realizedBreached(r);
  };
  const strikeRows = currentAlgo.filter((r) => {
    if (truthy(r.cushion_shortfall)) return armedNeverRanUnder(r); // disclosed — physics, not fault (A5: unless armed and never ran)
    const trajStrike = trajBreached(r) && trajGradedOnSizingTrough(r);
    const realizedStrike = (truthy(r.actuated) || lineWriteNeverHeld(r) || lineReserveStood(r)) && realizedBreached(r);
    return trajStrike || realizedStrike;
  });
  const strikeWindowStart = siteYmd(nowMs - STRIKE_WINDOW_DAYS * DAY_MS);
  const windowStrikes = strikeRows.filter((r) => String(r.plan_date) >= strikeWindowStart);
  /** v1.200.0 — in-window strikes on rows whose plan armed its line with the night force-charge
   *  (cushion_line_force_charge_pct set: carried, or (A5) disclosed and never switched on): diagnostic, so a line
   *  night's miss reads apart. Already in activeStrikes — never exempted. */
  const lineForceChargeStrikes = windowStrikes.filter((r) => asNum(r.cushion_line_force_charge_pct) != null).length;
  /** v1.186.0 — in-window trajectory flags set aside as graded on the disclosure trough. */
  // v1.186.0 — a stored flag the sizing columns overrule is set aside too, and counted.
  const trajStrikesSetAside = currentAlgo.filter((r) =>
    !truthy(r.cushion_shortfall) && trajFlagged(r) && !(trajBreached(r) && trajGradedOnSizingTrough(r))
    && String(r.plan_date) >= strikeWindowStart,
  ).length;
  /** v1.196.0 — in-window realized flags (actuated, claimed hold) graded on the legacy band that
   *  the row's own columns show held the claim at the close. Counted, never dropped silently. */
  const realizedStrikesSetAside = currentAlgo.filter((r) =>
    !truthy(r.cushion_shortfall) && truthy(r.actuated) && truthy(r.cushion_breached) && !realizedBreached(r)
    && String(r.plan_date) >= strikeWindowStart,
  ).length;
  // Demonstrated-performance escape: actuated nights AFTER the newest in-window
  // strike are strike-free by construction (the newest strike is the max
  // strike date); ≥ STRIKE_CLEAR_STREAK of them clears the window.
  let strikeFreeStreak = 0;
  let strikesCleared = false;
  if (windowStrikes.length > 0) {
    const lastStrikeDate = windowStrikes.map((r) => String(r.plan_date)).sort().at(-1)!;
    strikeFreeStreak = actuated.filter((r) => String(r.plan_date) > lastStrikeDate).length;
    strikesCleared = strikeFreeStreak >= STRIKE_CLEAR_STREAK;
  }
  const activeStrikes = strikesCleared ? 0 : windowStrikes.length;

  // ── Autocorrelation-adjusted effective N (§5.2) — diagnostic. ──
  const effSeries = pvErrs.length >= 2 ? pvErrs : loadErrs.length >= 2 ? loadErrs : [];
  const effectiveN = effSeries.length >= 2 ? effectiveSampleSize(effSeries) : actuatedNights;

  const metrics: Record<string, number | null> = {
    scoredDays: actuatedNights,
    actuatedNights,
    // R4 (v1.189.0) — the graduation count per window kind (plan §6 "Readiness"). Every criterion
    // and hard block above and below stays POOLED; these say how much of the evidence each kind of
    // cycle contributed, so a mid-day stratum can be graduated on its own nights before 'auto' runs
    // it unattended. A row written before the charge cycle record (no window_kind) is overnight.
    actuatedNightsOvernight: actuated.filter((r) => r.window_kind !== 'super_off_peak').length,
    actuatedNightsMidday: actuated.filter((r) => r.window_kind === 'super_off_peak').length,
    effectiveN: round(effectiveN, 2),
    activeStrikes,
    strikeFreeStreak,
    strikesCleared: strikesCleared ? 1 : 0,
    underBuyRate: underBuyRate != null ? round(underBuyRate) : null,
    underBuyExcluded, // v1.104.0 — actuated nights dropped as disclosed cushion shortfalls
    // v1.123.0 — MEASURABILITY, published beside the measurements.
    //
    // `cushion_shortfall` is the exemption key for three separate mechanisms
    // (this under-buy pool, the buy de-bias learner, and the strike detector
    // below), and on this plant it is pinned TRUE by arithmetic: the pool holds
    // 92.16 kWh while the worst-case day the planner sizes against drains
    // 128-152 kWh, so the cushion cannot be met from ANY starting SoC and the
    // flag is a constant, not a signal. With every actuated night exempt,
    // `underBuyRate` and `activeStrikes` are not "clean" — they are UNMEASURED.
    // A detector that cannot fire and a detector that found nothing publish
    // identical telemetry, so the difference is published explicitly rather than
    // left for a reader to infer from a null.
    //
    // This deliberately does NOT loosen any criterion: re-scoping the cushion is
    // a policy decision, and until it is made, fail-closed with an honest
    // label is the correct posture.
    underBuyMeasurable: actuatedNights > 0 && underBuyPool.length > 0 ? 1 : 0,
    // v1.200.0 (A5) — a disclosed row the strike rule still grades counts too: an ARMED, actuated one
    // (armedNeverRanUnder), so a real 0 beside armed line nights does not read as "cannot count".
    strikesMeasurable: currentAlgo.length > 0 && currentAlgo.some((r) => !truthy(r.cushion_shortfall)
      || (asNum(r.cushion_line_force_charge_pct) != null && (truthy(r.actuated) || lineWriteNeverHeld(r) || lineReserveStood(r)))) ? 1 : 0,
    trajStrikesSetAside, // v1.186.0 — see the strike rule
    realizedStrikesSetAside, // v1.196.0 — see realizedCushionBreach
    lineForceChargeStrikes, // v1.200.0 — see the strike rule
    // ★★★ v1.204.0 — rows kept apart as planned on the panel's own readings, and those among them whose buy_err reads an under-buy
    // of more than PANEL_UNDERBUY_DIAG_KWH (a diagnostic: they decide nothing).
    panelApartNights,
    panelBasisUnderBuyNights,
    buyBiasKwh: buyBiasKwh != null ? round(buyBiasKwh) : null,
    pvMae: pvMae != null ? round(pvMae) : null,
    pvBias: pvBias != null ? round(pvBias) : null,
    loadMae: loadMae != null ? round(loadMae) : null,
    loadBias: loadBias != null ? round(loadBias) : null,
    bandCoverage: bandCoverage != null ? round(bandCoverage) : null,
    pvBandCoverage: pvBandCoverage != null ? round(pvBandCoverage) : null,
    loadBandCoverage: loadBandCoverage != null ? round(loadBandCoverage) : null,
    bandCoveragePct: bandCoverage != null ? round(bandCoverage * 100, 1) : null,
    coverageNights,
    pvVerdictsSetAside, // v1.187.0 — forecast-pool rows whose PV verdict describes another fleet
    forecastBasisPct: forecastBasisPct != null ? round(forecastBasisPct, 1) : null,
    exclusionFrac: exclusionFrac != null ? round(exclusionFrac) : null,
    minActuatedNights: MIN_ACTUATED_NIGHTS,
    strikeWindowDays: STRIKE_WINDOW_DAYS,
    strikeClearStreak: STRIKE_CLEAR_STREAK,
  };

  // ── HARD failures → BLOCKED (writeReady false), evaluated first. ──
  const hard: string[] = [];
  if (activeStrikes > 0) {
    hard.push(
      `${activeStrikes} engine-fault floor strike(s) in the trailing ${STRIKE_WINDOW_DAYS} d (plan claimed hold; trajectory or realized outcome breached floor+cushion) — clears after ${STRIKE_CLEAR_STREAK} consecutive strike-free actuated nights (${strikeFreeStreak} so far) (§5.1 HARD).`,
    );
  }
  if (
    underBuyRate != null &&
    actuatedNights >= MIN_NIGHTS_TO_JUDGE_UNDERBUY &&
    underBuyRate > MAX_UNDERBUY_RATE
  ) {
    hard.push(
      `under-buy rate ${(underBuyRate * 100).toFixed(0)}% exceeds the ${(MAX_UNDERBUY_RATE * 100).toFixed(0)}% cap over ${actuatedNights} actuated night(s) — under-buy is a safety miss (§5.1 HARD).`,
    );
  }
  if (hard.length > 0) {
    return { state: 'BLOCKED', writeReady: false, blocking: hard, scoredDays: actuatedNights, effectiveN: round(effectiveN, 2), metrics };
  }

  // ── Graduation criteria (approved 2026-07-31). Any unmet →
  // fail-closed to LEARNING (§5.3, I13). ──
  const blocking: string[] = [];

  if (actuatedNights < MIN_ACTUATED_NIGHTS) {
    blocking.push(`only ${actuatedNights} scored actuated night(s); need ≥ ${MIN_ACTUATED_NIGHTS}.`);
  }
  if (underBuyRate == null) {
    blocking.push(
      underBuyExcluded > 0 && underBuyExcluded === actuatedNights
        ? `under-buy rate UNREACHABLE, not merely thin — all ${underBuyExcluded} of ${actuatedNights} actuated night(s) `
          + 'disclosed a cushion shortfall and are therefore exempt from the sizing judgement (§5.1). The cushion '
          + 'requirement is not satisfiable on this plant (the worst-case day drains more than the pool holds), so '
          + 'the flag is a constant and more nights will not change this. Re-scoping the cushion is a policy decision; '
          + 'until then this criterion cannot be met and the gate stays closed.'
        : underBuyExcluded > 0
          ? `under-buy rate uncomputable — all ${underBuyExcluded} actuated night(s) disclosed a cushion shortfall, so none is evidence about sizing (§5.1).`
          : 'under-buy rate uncomputable (no actuated buy errors yet).',
    );
  } else if (underBuyRate > MAX_UNDERBUY_RATE) {
    blocking.push(`under-buy rate ${(underBuyRate * 100).toFixed(0)}% exceeds ${(MAX_UNDERBUY_RATE * 100).toFixed(0)}%.`);
  }
  if (buyBiasKwh == null || buyBiasKwh < BUY_BIAS_MIN_KWH || buyBiasKwh > BUY_BIAS_MAX_KWH) {
    blocking.push(
      `sizing bias ${buyBiasKwh != null ? buyBiasKwh.toFixed(2) : 'n/a'} kWh outside the slight-over-buy band [${BUY_BIAS_MIN_KWH}, ${BUY_BIAS_MAX_KWH}] `
      + '(mean buy_err_kwh: the P50 PV/load forecast miss in kWh; delivered energy is not part of it).',
    );
  }
  if (coverageNights < MIN_COVERAGE_NIGHTS) {
    blocking.push(
      `band coverage judged on ${coverageNights} captured forecast night(s); need ≥ ${MIN_COVERAGE_NIGHTS}.`,
    );
  } else if (
    pvBandCoverage == null || pvBandCoverage < BAND_COVERAGE_MIN || pvBandCoverage > BAND_COVERAGE_MAX
    || loadBandCoverage == null || loadBandCoverage < BAND_COVERAGE_MIN || loadBandCoverage > BAND_COVERAGE_MAX
  ) {
    blocking.push(
      `band coverage outside [${(BAND_COVERAGE_MIN * 100).toFixed(0)}%, ${(BAND_COVERAGE_MAX * 100).toFixed(0)}%] — `
      + `PV ${pvBandCoverage != null ? (pvBandCoverage * 100).toFixed(0) + '%' : 'n/a'}, `
      + `load ${loadBandCoverage != null ? (loadBandCoverage * 100).toFixed(0) + '%' : 'n/a'} `
      + `(graded per marginal since v1.106.0; the joint reads ${bandCoverage != null ? (bandCoverage * 100).toFixed(0) + '%' : 'n/a'}).`,
    );
  }

  if (blocking.length === 0) {
    return {
      state: 'READY_TO_CONSIDER_WRITES',
      writeReady: true,
      blocking,
      scoredDays: actuatedNights,
      effectiveN: round(effectiveN, 2),
      metrics,
    };
  }

  return { state: 'LEARNING', writeReady: false, blocking, scoredDays: actuatedNights, effectiveN: round(effectiveN, 2), metrics };
}

/* ── Latest-readiness holder for the delivery surfaces (mirror the advisor's
 *    get/set holder pattern; the evening job recomputes and sets this). ─────── */

let latestReadiness: NightChargeReadiness | null = null;
export function getLatestReadiness(): NightChargeReadiness | null {
  return latestReadiness;
}
export function setLatestReadiness(r: NightChargeReadiness): void {
  latestReadiness = r;
}

/**
 * Flat fields the integrator publishes into the MQTT/HA state payload for the
 * `ecoflow_night_charge_readiness` (string) + `ecoflow_night_charge_write_ready`
 * (binary) entities plus the §5.3 diagnostic sub-metric sensors.
 *
 * v2: `night_charge_plan_nights_scored` now counts scored ACTUATED nights (the
 * gate's evidence base) — on a grid-tied home the v1 clean-baseline count was
 * structurally 0.
 *
 * FAIL-CLOSED: on a null readiness, `night_charge_write_ready` is strictly false
 * (never null-as-true) and every diagnostic key is null (basis incomplete).
 */
export function nightChargeGateFields(r: NightChargeReadiness | null): {
  night_charge_readiness: string;
  night_charge_write_ready: boolean;
  night_charge_under_buy_rate: number | null;
  night_charge_band_coverage_pct: number | null;
  night_charge_plan_nights_scored: number | null;
  night_charge_effective_n: number | null;
  night_charge_forecast_basis_pct: number | null;
  night_charge_exclusion_fraction: number | null;
} {
  if (!r) {
    return {
      night_charge_readiness: 'unknown',
      night_charge_write_ready: false,
      night_charge_under_buy_rate: null,
      night_charge_band_coverage_pct: null,
      night_charge_plan_nights_scored: null,
      night_charge_effective_n: null,
      night_charge_forecast_basis_pct: null,
      night_charge_exclusion_fraction: null,
    };
  }
  return {
    night_charge_readiness: r.state,
    night_charge_write_ready: r.writeReady === true,
    night_charge_under_buy_rate: r.metrics.underBuyRate ?? null,
    night_charge_band_coverage_pct: r.metrics.bandCoveragePct ?? null,
    night_charge_plan_nights_scored: r.scoredDays,
    night_charge_effective_n: r.effectiveN,
    night_charge_forecast_basis_pct: r.metrics.forecastBasisPct ?? null,
    night_charge_exclusion_fraction: r.metrics.exclusionFrac ?? null,
  };
}
