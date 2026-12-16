/**
 * v1.216.7 — what the Solar curtailment card says, from the report and whether any Core reports.
 *
 * Curtailment is computed from the Cores' own telemetry (each Core's SoC, PV and charge limit;
 * server/src/analytics.ts computeCurtailment). While no home Core has a reading of its
 * own the server returns its empty stub (`inactiveReason` 'no-home-dpus', every figure 0,
 * `basisComplete` false). The card printed that stub as readings: a green NOT CURTAILING, "SoC 0%,
 * PV 0 W, load 0 W" and 0.00 kWh lost, none of them measured. A figure that was not computed now
 * reads "not evaluated" (../notEvaluated.ts) under a neutral badge.
 *
 * The live state (badge, live line, active body) and the totals (Today lost, Past 7d lost, Hours
 * seen, and the hour-of-day histogram drawn from the same hours) are judged apart:
 *   - live: not evaluated on the server's stub ('no-home-dpus' / 'no-shp2'), or while no Core with
 *     a solar array reports directly (`coresReporting` 0, the Solar tab's own count). A report the
 *     server built from a dark Core's retained projection is not a live reading.
 *   - totals: not evaluated on the stub, or with `basisComplete` false (the weather feed or the
 *     learned solar model is missing, so every hour samples nothing; the server publishes them as
 *     null then). Otherwise they stand while no Core reports now: the server walked recorded hours
 *     and read settled days from its frozen store. The histogram follows the totals, so the card
 *     never draws one while it withholds the other.
 *   - the badge is green / amber only when both are evaluated; with the Cores reporting and a
 *     complete basis the card is exactly as before.
 * Pure, so the server suite runs it (server/test/solarDisplayTruth.test.ts).
 */

import type { CurtailmentReport } from '../types';
import { NOT_EVALUATED_VALUE, notEvaluatedCaption } from '../notEvaluated';

/** The report as the server sends it: `basisComplete` (v1.178.0) is absent from an older server. */
export type CurtailmentWire = CurtailmentReport & { basisComplete?: boolean };

export interface CurtailmentStat {
  value: string;
  subtitle?: string;
}

export interface CurtailmentView {
  /** Render the active ("~N W rejected at the panels right now") body. */
  active: boolean;
  badge: { label: string; cls: string };
  /** The not-evaluated caption that replaces the live "SoC …, PV …, load …" line; null = print the readings. */
  liveNotEvaluated: string | null;
  /** The inactive-state reason line. */
  reason: string;
  todayLost: CurtailmentStat;
  past7dLost: CurtailmentStat;
  hoursSeen: CurtailmentStat;
  /** Draw the hour-of-day histogram: only beside evaluated totals (it is drawn from the same hours). */
  histogram: boolean;
}

/** The server's stub ('no-home-dpus'): no home Core has a reading of its own, so
 *  nothing was computed. */
export const CORES_DARK_REASON =
  'Curtailment is computed from the Cores\' own telemetry (SoC, PV and charge limit), and no home Core has a reading of its own.';

/** Why the live state was not evaluated while no Core with a solar array reports directly (the
 *  Solar tab's count; a bench spare online is not one). */
export const NO_ARRAY_CORE_REASON =
  'Curtailment is computed from the Cores\' own telemetry (SoC, PV and charge limit), and no Core with a solar array is reporting directly.';

/** The caption under a figure the no-panel stub ('no-shp2') did not compute: without a panel it is
 *  not computed at all, so not "no data yet". */
export const NO_PANEL_CAPTION = 'not evaluated · no panel in this snapshot';

/** The caption under a figure the 'no-home-dpus' stub did not compute while the Solar tab counts an
 *  array Core reporting (one off the panel): "Cores not reporting" would be false beside its watts. */
export const NO_WIRED_CORE_CAPTION = 'not evaluated · no panel-wired Core reporting';

/** The reason line for an inactive report. 'no-home-dpus' is the server's stub: no Core wired to the
 *  panel has a reading of its own, so nothing was computed. */
export function inactiveReasonText(reason: CurtailmentReport['inactiveReason'], ceiling: number | null): string {
  const limitPhrase = ceiling != null ? `${ceiling}% charge limit` : 'configured charge limit';
  switch (reason) {
    case 'soc-too-low': return `Batteries below the ${limitPhrase} — every watt is being absorbed.`;
    case 'pv-too-low': return 'PV is too low to matter right now.';
    case 'no-daylight': return 'Outside meaningful daylight — no curtailment possible.';
    case 'no-model': return 'Bayesian solar posterior doesn\'t yet have enough samples for this hour. Will fill in as the day progresses.';
    case 'small-gap': return 'Expected and actual PV are close — no meaningful surplus.';
    case 'pv-exceeds-load': return 'PV is meaningfully above load — energy is flowing through to the home, not being rejected.';
    case 'no-shp2': return 'No SHP2 in this snapshot — curtailment requires the home panel.';
    case 'no-home-dpus': return CORES_DARK_REASON;
    case null: return 'Active.';
  }
}

/** v1.216.7 review — the coverage note on a total computed while no Core reports. */
export const RECORDED_HOURS_ONLY = 'recorded hours only · Cores not reporting';

/**
 * The card's view. `coresReporting` is how many array-equipped Cores report directly (the Solar
 * tab's count); undefined/null when the caller does not know, and then the report alone decides.
 */
export function curtailmentView(r: CurtailmentWire, coresReporting?: number | null): CurtailmentView {
  const coresDark = coresReporting != null && coresReporting <= 0;
  const stub = r.inactiveReason === 'no-home-dpus' || r.inactiveReason === 'no-shp2';
  // Nothing on the card was computed from a live Core reading.
  const nothingEvaluated = stub || coresDark;
  // The kWh totals: the stub computed none, and without weather or a solar model no hour was walked.
  // A dark Core does not withdraw them: they are recorded hours and settled days.
  const totalsEvaluated = !stub && r.basisComplete !== false;

  // Each stub says what it lacks; every other not-evaluated line says the Cores are dark.
  const caption = r.inactiveReason === 'no-shp2'
    ? NO_PANEL_CAPTION
    : r.inactiveReason === 'no-home-dpus' && coresReporting != null && coresReporting > 0
      ? NO_WIRED_CORE_CAPTION
      : notEvaluatedCaption('cores');
  const totalsCaption = stub ? caption : notEvaluatedCaption('no-data');

  // `active` implies a complete basis server-side (it needs the weather and the posterior).
  const badge = !nothingEvaluated && totalsEvaluated
    ? (r.active ? { label: 'curtailing now', cls: 'badge-warn' } : { label: 'not curtailing', cls: 'badge-ok' })
    : { label: 'not evaluated', cls: 'badge-muted' };

  const reason = coresDark && !stub
    ? NO_ARRAY_CORE_REASON
    : inactiveReasonText(r.inactiveReason, r.current.chargeCeilingPct);

  const notEvaluated: CurtailmentStat = { value: NOT_EVALUATED_VALUE, subtitle: totalsCaption };
  // v1.216.7 review — while no Core reports, the totals cover only the hours recorded before they went dark: the
  // recorder writes no SoC/PV row for a dark Core and an hour with none is not walked, so a bare "0.00 kWh" would read
  // as the whole day's figure.
  const coverage = coresDark ? ` · ${RECORDED_HOURS_ONLY}` : '';
  return {
    active: r.active && !nothingEvaluated,
    badge,
    liveNotEvaluated: nothingEvaluated ? caption : null,
    reason,
    todayLost: totalsEvaluated
      ? { value: `${r.todayKwh.toFixed(2)} kWh`, ...(coresDark ? { subtitle: RECORDED_HOURS_ONLY } : {}) }
      : notEvaluated,
    past7dLost: totalsEvaluated
      ? { value: `${r.recent7dKwh.toFixed(2)} kWh`, ...(coresDark ? { subtitle: RECORDED_HOURS_ONLY } : {}) }
      : notEvaluated,
    hoursSeen: totalsEvaluated
      ? { value: `${r.todayHours.length + r.recent7dHoursCount}`, subtitle: `today + last 7d${coverage}` }
      : notEvaluated,
    histogram: totalsEvaluated && r.hourlyHistogram.some((b) => b.samples > 0),
  };
}
