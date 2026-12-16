/**
 * v1.216.7 — the "Array sunlight response (learned)" card's wording.
 *
 * The response model is fitted from each Core's own PV output (recorder `pv_total`) paired with
 * hourly sunlight (server/src/analytics.ts buildSolarResponse). While no Core reports directly no
 * pair is added, yet the card read "Learning your arrays — needs a bit more paired sunlight + output
 * history" beside "30.0 days": the forecast's `historyDays`, the longer of the PV and the load
 * history, so 30 days of load beside a fit over 0 days of PV. The header now gives the fit's own
 * PV span (`solarModel.historyDays`, the hours that had both a PV reading and a sunlight figure),
 * and the empty and preliminary states say so plainly when no Core reports.
 *
 * `coresReporting` is the Solar tab's count of array Cores reporting directly; null/undefined when
 * not known (the wording is then as before).
 * Pure, so the server suite runs it (server/test/solarDisplayTruth.test.ts).
 */

import type { DayForecast } from '../types';
import { notEvaluatedCaption } from '../notEvaluated';

const capFirst = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);

/** The header's history figure: the learned fit's PV span, never the load history. */
export function arrayHistoryLabel(fc: Pick<DayForecast, 'solarModel'> | null): string {
  if (!fc) return '—';
  const days = fc.solarModel?.historyDays;
  if (typeof days !== 'number' || !Number.isFinite(days)) return '';
  return `${days.toFixed(1)} days of PV`;
}

/** The body while the model has no paired hour (or the forecast has not loaded). */
export function arrayNotReadyText(loaded: boolean, coresReporting?: number | null): string {
  if (!loaded) return 'Loading…';
  if (coresReporting != null && coresReporting <= 0) {
    return `${capFirst(notEvaluatedCaption('cores'))} — the response is fitted from each Core's own PV output paired with sunlight data.`;
  }
  return 'Learning your arrays — needs a bit more paired sunlight + output history.';
}

/** The caveat under a model whose thinnest hour has fewer than 5 samples. `coresReporting` counts
 *  array Cores only, and a bench spare online is a Core reporting, so the dark text names the array
 *  Cores. */
export function arrayPreliminaryText(coresReporting?: number | null): string {
  if (coresReporting != null && coresReporting <= 0) {
    return 'Still preliminary — fewer than 5 samples in at least one fitted hour. No Core with a solar array is reporting directly, so no new pairs are being added.';
  }
  return 'Still preliminary — the curves firm up over the next couple of weeks as more paired sunlight + output history accrues.';
}
