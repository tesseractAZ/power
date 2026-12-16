/**
 * v1.216.7 — what a 1-hour sparkline plots and on what y-range. Pure, so the server suite runs it
 * (server/test/sparklineModel.test.ts); Sparkline.tsx applies it and stays a thin renderer.
 *
 * SIGN. The panel records each source slot's power (`src{n}_w`, recorder.ts) in its own sign
 * convention, the slot's `chWatt`: NEGATIVE while the slot's Core delivers into the panel, positive
 * while the panel charges it. The cards print that figure sign-flipped (positive = delivering), but
 * the slot's "Contribution (1h)" and a Core card's "Output (1h) · via SHP2" sparklines plotted the
 * raw series, so the trace was upside down beside a positive number: a 616 W peak drew as the
 * lowest point. Those series are now negated for display (`negate`). The Core's own `total_out`
 * (direct telemetry) is already positive and is plotted unchanged.
 *
 * Y-RANGE. The y-axis auto-fits dataMin..dataMax, so a 2-point move of a percent series (backup
 * 81 → 79 %) filled the full height and read like a collapse. A percent series now spans at least
 * PERCENT_MIN_SPAN points, centred on its data and kept inside 0..100. Other series keep the
 * auto-fit. Explicit minY / maxY still win.
 */

export interface SparkPoint {
  ts: number;
  value: number;
}

/** The smallest y-range a percent sparkline shows, in percentage points. */
export const PERCENT_MIN_SPAN = 10;

/** One sparkline: which device's history, which metric, and how to draw it. */
export interface SparkSpec {
  sn: string;
  metric: string;
  /** Plot the negated series (a panel slot's chWatt, negative while delivering). */
  negate?: boolean;
  /** A 0..100 percent series: minimum visible span, clamped to 0..100. */
  percent?: boolean;
}

/** The series as drawn: negated when `negate`, else the points unchanged (the same array). */
export function sparklineDisplayPoints(points: ReadonlyArray<SparkPoint>, negate: boolean | undefined): SparkPoint[] {
  if (negate !== true) return points as SparkPoint[];
  return points.map((p) => ({ ts: p.ts, value: p.value === 0 ? 0 : -p.value }));
}

export type SparkDomain = [number | 'dataMin', number | 'dataMax'];

/**
 * The y-axis domain. Not a percent series: [minY ?? 'dataMin', maxY ?? 'dataMax'], the auto-fit
 * it always had. A percent series: the data's own range when it is at least PERCENT_MIN_SPAN wide,
 * otherwise PERCENT_MIN_SPAN centred on the data's midpoint, shifted (not squeezed) to stay inside
 * 0..100. An explicit minY / maxY replaces its end.
 */
export function sparklineYDomain(
  values: ReadonlyArray<number>,
  opts: { percent?: boolean; minY?: number; maxY?: number } = {},
): SparkDomain {
  const auto: SparkDomain = [opts.minY ?? 'dataMin', opts.maxY ?? 'dataMax'];
  if (opts.percent !== true) return auto;
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!(lo <= hi)) return auto;
  if (hi - lo < PERCENT_MIN_SPAN) {
    // Only data inside 0..100 is held inside it; an out-of-range point is never clipped off.
    const inRange = lo >= 0 && hi <= 100;
    const mid = (lo + hi) / 2;
    lo = mid - PERCENT_MIN_SPAN / 2;
    hi = mid + PERCENT_MIN_SPAN / 2;
    if (inRange && lo < 0) { hi -= lo; lo = 0; }
    if (inRange && hi > 100) { lo -= hi - 100; hi = 100; }
  }
  return [opts.minY ?? lo, opts.maxY ?? hi];
}

/** A panel source slot's power history, drawn positive while the slot's Core delivers. */
export function slotWattsSpark(panelSn: string, slot: number): SparkSpec {
  return { sn: panelSn, metric: `src${slot}_w`, negate: true };
}

/** A panel source slot's SoC history (percent). */
export function slotSocSpark(panelSn: string, slot: number): SparkSpec {
  return { sn: panelSn, metric: `src${slot}_pct`, percent: true };
}

/**
 * A Core card's two sparklines. With direct telemetry: the Core's own `soc` and `total_out`
 * (positive), exactly as before. Without it but on a panel slot: the slot's SoC and its power,
 * sign-flipped so output plots positive. Neither: null (the card says "no data").
 */
export function dpuSparkSpecs(
  directOk: boolean,
  coreSn: string,
  viaShp2: { shp2Sn: string; source: { slot: number } } | undefined,
): { soc: SparkSpec | null; output: SparkSpec | null } {
  if (directOk) {
    return {
      soc: { sn: coreSn, metric: 'soc', percent: true },
      output: { sn: coreSn, metric: 'total_out' },
    };
  }
  if (viaShp2) {
    return {
      soc: slotSocSpark(viaShp2.shp2Sn, viaShp2.source.slot),
      output: slotWattsSpark(viaShp2.shp2Sn, viaShp2.source.slot),
    };
  }
  return { soc: null, output: null };
}
