import { zonedParts } from '../siteTime';

/**
 * v1.183.0 — chart axis ticks. Pure (run by server/test/auditLastThree.test.ts).
 *
 * The Forecast chart's watt axis printed `${(v / 1000).toFixed(0)}k`: no unit, and neighbouring
 * ticks rounded to the same label (1500 and 2000 both "2k"), so the axis read uneven. The trend
 * charts printed the unit on every tick (" W") inside a fixed 48 px axis, and "10000 W" wrapped
 * the unit onto a stray second line. Ticks are now compact numbers and the unit is the axis label.
 */

/** At most `d` decimals, trailing zeros dropped: 1.50 → "1.5", 2.00 → "2". */
export function trimDecimals(v: number, d = 1): string {
  return String(Number(v.toFixed(d)));
}

/** 950 → "950", 1500 → "1.5k", 1950 → "1.95k", -2000 → "-2k". Two decimals, trimmed: recharts
 *  steps in multiples of 50 W (650, 1300, 1950 …), which one decimal still rounded unevenly. */
export function compactTick(v: number): string {
  return Math.abs(v) >= 1000 ? `${trimDecimals(v / 1000, 2)}k` : trimDecimals(v);
}

/** A watt value shown on a kW axis: 1500 → "1.5", 2000 → "2", 650 → "0.65", 1950 → "1.95". */
export function kwTick(watts: number): string {
  return trimDecimals(watts / 1000, 2);
}

const QUARTER_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;

/**
 * v1.216.7 — explicit time-axis ticks on whole hours of `zone`, so an hour-only label names the instant
 * its gridline marks (server/test/axisTicks.test.ts). recharts spaced a numeric time axis in even steps
 * from its first value — 25,000,000 ms (6 h 56 min 40 s) over 24 h — and the forecast chart printed the
 * hour alone, so "2 AM", "9 AM" and "4 PM" sat on 02:56:40, 09:53:20 and 16:50:00.
 *
 * The ticks are the first and the last whole local hour inside [minMs, maxMs], and between them every
 * whole hour whose local hour is a multiple of `everyHours`, except one closer than everyHours / 2 to
 * either end (so two labels do not crowd). Whole hours are found on the zone's own clock (a quarter-hour
 * scan: offsets such as +5:30 put them off the UTC hour). undefined without a zone, for an empty or
 * inverted range, or when no whole hour falls inside it: the chart then keeps recharts' own ticks.
 */
export function wholeHourTicks(
  minMs: number,
  maxMs: number,
  everyHours: number,
  zone: string | null | undefined,
): number[] | undefined {
  if (!zone || !Number.isFinite(minMs) || !Number.isFinite(maxMs) || maxMs <= minMs || !(everyHours >= 1)) return undefined;
  const whole: Array<{ ts: number; hour: number }> = [];
  try {
    for (let t = Math.ceil(minMs / QUARTER_MS) * QUARTER_MS; t <= maxMs; t += QUARTER_MS) {
      const p = zonedParts(t, zone);
      if (p.minute === 0) whole.push({ ts: t, hour: p.hour });
    }
  } catch {
    return undefined;
  }
  if (whole.length === 0) return undefined;
  const first = whole[0].ts;
  const last = whole[whole.length - 1].ts;
  const minGapMs = (everyHours / 2) * HOUR_MS;
  const ticks = [first];
  for (const w of whole) {
    if (w.hour % everyHours !== 0 || w.ts - first < minGapMs || last - w.ts < minGapMs) continue;
    ticks.push(w.ts);
  }
  if (last !== first) ticks.push(last);
  return ticks;
}
