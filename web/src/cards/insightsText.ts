import type { ConfidenceSnapshot, SelfConsumption } from '../types';
import { NOT_EVALUATED_VALUE, notEvaluatedCaption } from '../notEvaluated';

/**
 * v1.216.7 — the Overview digest's wording (AdvancedInsightsCard: Self-consumption, Model fit,
 * the Internal resistance empty state), as pure functions of the payloads, so the server suite
 * runs them (server/test/insightsDigestText.test.ts). The card only lays these out.
 *
 * The 7-day PV, battery charge / discharge and direct-use figures are integrated from the Cores'
 * own telemetry only (analytics.ts computeSelfConsumption: pv_total, pack in / out). With every
 * Core cloud-offline they were printed as "0.0 kWh" beside a 46 % solar fraction the panel had
 * measured, which they cannot coexist with. Load, grid import and the solar fraction are the
 * panel's own meters and keep their readings.
 */

/** One digest tile's text. */
export interface InsightTile {
  label: string;
  value: string;
  sub?: string;
  /** The tile's tooltip. */
  title?: string;
}

type Coverage = Pick<SelfConsumption, 'homeDpusConnected' | 'homeDpusReporting'>;

/** The panel lists Cores and none of them reports its own telemetry. false without the payload, or
 *  with no Core listed (then whether they report is not known here). */
export function coresDark(sc: Coverage | null | undefined): boolean {
  return sc != null && (sc.homeDpusConnected ?? 0) > 0 && sc.homeDpusReporting === 0;
}

export type CoreFigureState =
  | { kind: 'full' }
  | { kind: 'partial'; caption: string }
  | { kind: 'not-evaluated'; caption: string };

/**
 * The state of the Cores-only 7-day figures. Partial when the server flags its coverage partial
 * (homeDpusCoveragePartial). Not evaluated when, on top of that, no Core reports and the Cores-only
 * integrals are all zero: nothing was integrated (a window that still holds a Core's own record from
 * before it went dark is partial, not empty, and keeps its figures).
 */
export function selfConsumptionCoreState(sc: SelfConsumption): CoreFigureState {
  if (sc.homeDpusCoveragePartial !== true) return { kind: 'full' };
  const connected = sc.homeDpusConnected ?? 0;
  const reporting = sc.homeDpusReporting ?? 0;
  const nothingIntegrated = sc.pvKwh === 0 && sc.batteryChargeKwh === 0 && sc.batteryDischargeKwh === 0;
  if (reporting === 0 && nothingIntegrated) {
    return {
      kind: 'not-evaluated',
      caption: connected > 0 ? notEvaluatedCaption('cores') : 'not evaluated · the panel lists no connected Cores',
    };
  }
  return {
    kind: 'partial',
    caption: connected > 0 ? `partial · ${reporting} of ${connected} Cores reporting` : 'partial · the panel lists no connected Cores',
  };
}

const kwh = (x: number): string => `${x.toFixed(1)} kWh`;

const PV_GEN_TITLE = 'Integrated from the Cores\' own PV readings over 7 days; the panel\'s slot readings are not counted here.';
/** The PV-to-battery split (analytics.ts computeSelfConsumption gridToBatteryKwh) subtracts the panel's trusted grid
 *  figure beyond the load when a panel is present and its grid_home_w covers at least GRID_HOME_MIN_COVERAGE of what
 *  panel_load covers in the window, else the home Cores' own ac_in. Both are said, as the payload does not name which
 *  one applied; the tooltip had described the panel split alone. */
const PV_TO_BATTERY_FALLBACK =
  " Without a trusted panel grid reading (no panel, or the panel's grid history covers too little of what its load history covers), the Cores' own AC input is subtracted instead.";
const PV_TO_BATTERY_TITLE =
  'Battery charge less the grid import beyond the load over the window (the grid is taken to serve the load first), '
  + 'from the Cores\' own pack readings. Grid that charged the batteries while the window\'s load exceeded its grid import is counted as PV here.'
  + PV_TO_BATTERY_FALLBACK;
const SOLAR_FRACTION_TITLE = '(load − grid import) ÷ load, both measured at the panel.';

/** The Self-consumption (7-day) tiles, in the card's order. */
export function selfConsumptionTiles(sc: SelfConsumption): InsightTile[] {
  const s = selfConsumptionCoreState(sc);
  const core = (value: string): { value: string; sub?: string } =>
    s.kind === 'not-evaluated' ? { value: NOT_EVALUATED_VALUE, sub: s.caption }
      : s.kind === 'partial' ? { value, sub: s.caption }
        : { value };
  return [
    { label: 'PV gen', ...core(kwh(sc.pvKwh)), title: PV_GEN_TITLE },
    { label: 'Load', value: kwh(sc.loadKwh) },
    // v1.216.7 (EA-6) — it was "To battery", over the PV-only share.
    { label: 'PV to battery', ...core(kwh(sc.pvToBatteryKwh)), title: PV_TO_BATTERY_TITLE },
    { label: 'Bat discharge', ...core(kwh(sc.batteryDischargeKwh)) },
    {
      label: 'Grid import',
      value: sc.gridForKpiKwh != null ? kwh(sc.gridForKpiKwh) : '—',
      sub: sc.gridForKpiKwh != null && sc.gridToHomeKwh > 0 ? 'whole-home @ SHP2 main' : undefined,
    },
    {
      label: 'Solar fraction',
      value: sc.solarFractionOfLoadPct != null ? `${sc.solarFractionOfLoadPct}%` : '—',
      sub: sc.solarFractionOfLoadPct != null ? 'load not from grid' : undefined,
      title: SOLAR_FRACTION_TITLE,
    },
    { label: 'Direct use', ...core(sc.directUseRatioPct != null ? `${sc.directUseRatioPct}%` : '—') },
  ];
}

/**
 * The Model fit (R²) tiles. A null R² says why (EA-7): with the Cores dark, each is not evaluated
 * (all three are fitted on Core telemetry: pack State-of-Health, pack temperature, the Cores' own
 * daily PV); otherwise the server's own null condition (analytics.ts computeConfidenceSnapshot).
 */
export function modelFitTiles(conf: ConfidenceSnapshot, sc: Coverage | null | undefined): InsightTile[] {
  const dark = coresDark(sc);
  const r2 = (v: number | null, whyNull: string): { value: string; sub?: string } =>
    v != null ? { value: v.toFixed(2) } : { value: NOT_EVALUATED_VALUE, sub: dark ? notEvaluatedCaption('cores') : whyNull };
  return [
    { label: 'Degradation R²', ...r2(conf.degradationMedianR2, 'no pack has a fade fit') },
    { label: 'Forecast day R²', ...r2(conf.forecastDayR2, 'under 5 scored days, or no spread') },
    { label: 'Thermal R²', ...r2(conf.thermalMedianR2, 'no pack has a temperature fit') },
  ];
}

/**
 * The Internal resistance empty state's last branch (no device tracking, learning or held at the
 * poll cadence). "No usable V/A history yet." implied history accruing; with no Core in the report,
 * or none reporting, nothing accrues and it is not evaluated (F15). The Cores-reporting wording is
 * unchanged.
 */
export function irNoHistoryText(deviceCount: number, sc: Coverage | null | undefined): string {
  return deviceCount === 0 || coresDark(sc) ? notEvaluatedCaption('cores') : 'No usable V/A history yet.';
}
