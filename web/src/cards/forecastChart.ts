/**
 * v1.216.7 — the rows the dashboard's forecast chart draws (ForecastCard.tsx). PURE (run by
 * server/test/forecastSolarBasisText.test.ts).
 *
 * Each forecast hour carries two kinds of figure on two different clocks. Solar and load are the
 * hour's own figures, plotted at the hour's stamp as before. The projected SoC is the state at the END
 * of a one-hour step counted from the build time, socShiftMs after the stamp (forecastText.ts): the chart
 * drew it on the stamp, so the whole SoC curve ran up to an hour early. Each hour now gives a flow row on
 * its stamp and a SoC row at stamp + shift; rows on the same instant are merged (a zero shift — an older
 * payload — gives one row per hour, exactly the rows drawn before). The series draw with connectNulls,
 * so a row that lacks a series' key does not break its line.
 *
 * With no solar forecast (`solarShown` false) the rows carry no solar key at all: the chart draws no
 * Solar series instead of a 0 W area that reads as a forecast of none.
 */

export interface ForecastChartHour {
  ts: number;
  forecastPvW: number;
  forecastLoadW: number;
  projectedSocPct: number | null;
  /** The runway alarm's own SoC path (cardText.forecastView), null unless on the restored basis. */
  alarmSocPct?: number | null;
}

export interface ForecastChartRow {
  ts: number;
  forecastPvW?: number;
  forecastLoadW?: number;
  projectedSocPct?: number | null;
  alarmSocPct?: number | null;
}

export function forecastChartRows(
  hours: ReadonlyArray<ForecastChartHour>,
  shiftMs: number,
  solarShown: boolean,
): ForecastChartRow[] {
  const byTs = new Map<number, ForecastChartRow>();
  const row = (ts: number): ForecastChartRow => {
    let r = byTs.get(ts);
    if (!r) {
      r = { ts };
      byTs.set(ts, r);
    }
    return r;
  };
  for (const h of hours) {
    const flow = row(h.ts);
    flow.forecastLoadW = h.forecastLoadW;
    if (solarShown) flow.forecastPvW = h.forecastPvW;
    const soc = row(h.ts + shiftMs);
    soc.projectedSocPct = h.projectedSocPct;
    soc.alarmSocPct = h.alarmSocPct ?? null;
  }
  return [...byTs.values()].sort((a, b) => a.ts - b.ts);
}

/** v1.216.7 — some hour shown was made by the fitted response model (the "model" source badge). */
export function anyModelledHour(hours: ReadonlyArray<{ modelled?: boolean }>): boolean {
  return hours.some((h) => h.modelled === true);
}
