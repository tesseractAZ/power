/**
 * v1.216.7 — the degradation card's empty-state words, pure (run by server/test/batteryTabTruth.test.ts; no
 * browser imports).
 *
 * Every figure on the card is built from the Cores' own pack telemetry: State of Health per pack, the packs'
 * full and design capacity, and (round-trip efficiency) the home Cores' pack in/out energy. While no home Core
 * reports directly, nothing of it is gathering: the figures were not evaluated, and say so in the shared words
 * (notEvaluated.ts) instead of "gathering data" or "no firm trend yet". With the Cores reporting, the words are the
 * ones the card always had.
 *
 * `reportingCores` is the count ThermalPanel passes (homeCoresReporting); null/undefined when the card is drawn
 * without it, which keeps every caption as before.
 */
import { notEvaluatedCaption } from '../notEvaluated';

/** No home Core reports its own telemetry (a known count of 0). */
export function noCoreReporting(reportingCores: number | null | undefined): boolean {
  return reportingCores != null && reportingCores <= 0;
}

/** The round-trip efficiency tile's caption. A window with data keeps its figure's caption whoever reports now (the
 *  7-day figure WAS computed); an empty window says why: no Core reporting, or no charge/discharge cycles yet. */
export function rteCaption(
  rte: { daysWithData: number; windowDays: number } | null | undefined,
  reportingCores: number | null | undefined,
): string {
  if (rte != null && rte.daysWithData > 0) return `${rte.daysWithData}/${rte.windowDays}-day rolling · healthy ≈ 95–97%`;
  if (noCoreReporting(reportingCores)) return notEvaluatedCaption('cores');
  return 'gathering data — needs charge/discharge cycles';
}

/** The fleet capacity tile's caption when no pack pair reported (the figure is '—'). */
export function fleetCapacityEmptyCaption(reportingCores: number | null | undefined): string {
  return noCoreReporting(reportingCores) ? notEvaluatedCaption('cores') : 'capacity not reported';
}

/** The card's takeaway when no pack is projecting, none has a firm-trend banner and no capacity reported. */
export function emptyTakeaway(packCount: number, reportingCores: number | null | undefined): string {
  if (packCount === 0 && noCoreReporting(reportingCores)) {
    return `End-of-life projection ${notEvaluatedCaption('cores')}.`;
  }
  return 'Gathering per-pack State-of-Health history.';
}

/** The three projection tiles (packs projecting, soonest EOL, median fade) with no pack listed and no Core
 *  reporting: their caption, or null to keep each tile's own. */
export function projectionTilesCaption(packCount: number, reportingCores: number | null | undefined): string | null {
  return packCount === 0 && noCoreReporting(reportingCores) ? notEvaluatedCaption('cores') : null;
}

/** The line where the pack table would be, with no pack listed. */
export function noPacksText(reportingCores: number | null | undefined): string {
  return noCoreReporting(reportingCores) ? 'No battery packs reporting: no Core reports its own telemetry.' : 'No battery packs discovered.';
}
