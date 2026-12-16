/**
 * v1.216.7 — one wording for a figure the add-on did not compute.
 *
 * Several tiles are built only from the Cores' own telemetry (pack flows, Core PV, MPPT channels). While no Core
 * reports directly, those figures are not zero; they were never evaluated. A tile prints NOT_EVALUATED_VALUE as
 * its value and a caption from notEvaluatedCaption(), never a 0 that reads like a measurement. Figures the panel
 * measures itself (pool %, load, slot watts, grid) are unaffected and keep their readings.
 */

/** The value a not-evaluated tile shows. */
export const NOT_EVALUATED_VALUE = '—';

/** The caption under a not-evaluated tile: says why, in the same words everywhere. */
export function notEvaluatedCaption(reason: 'cores' | 'no-data' = 'cores'): string {
  return reason === 'cores' ? 'not evaluated · Cores not reporting' : 'not evaluated · no data yet';
}
