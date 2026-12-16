/**
 * v1.216.7 — time-axis ticks on whole hours (web/src/charts/axisFormat.ts wholeHourTicks).
 *
 * The forecast chart's x axis was labelled "8 PM, 2 AM, 9 AM, 4 PM, 7 PM": recharts put the middle gridlines
 * at 02:56:40, 09:53:20 and 16:50:00 (its 25,000,000 ms step from the first value) and the formatter printed
 * the hour alone, so each middle label marked a point 50-57 min later than it said. The chart now passes
 * explicit ticks on whole hours of the site zone.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { wholeHourTicks } from '../../web/src/charts/axisFormat.js';
import { zonedParts, fmtLocaleIn } from '../../web/src/siteTime.js';

const H = 3_600_000;
const ZONE = 'America/Phoenix';
/** The live forecast chart's x range: Tue 20:00 MST to the last SoC point, Wed 19:45:45 MST. */
const MIN = Date.UTC(2026, 11, 16, 3, 0);
const MAX = Date.UTC(2026, 11, 17, 2, 45, 45, 130);

test('★★★ the forecast chart\'s ticks: the first and last whole hour, and every 3 h between, all on whole hours', () => {
  const ticks = wholeHourTicks(MIN, MAX, 3, ZONE)!;
  assert.deepEqual(ticks, [
    Date.UTC(2026, 11, 16, 3, 0), // Tue 8 PM
    Date.UTC(2026, 11, 16, 7, 0), // Wed 12 AM
    Date.UTC(2026, 11, 16, 10, 0), // 3 AM
    Date.UTC(2026, 11, 16, 13, 0), // 6 AM
    Date.UTC(2026, 11, 16, 16, 0), // 9 AM
    Date.UTC(2026, 11, 16, 19, 0), // 12 PM
    Date.UTC(2026, 11, 16, 22, 0), // 3 PM
    Date.UTC(2026, 11, 17, 2, 0), // 7 PM
  ]);
  assert.ok(ticks.every((t) => zonedParts(t, ZONE).minute === 0), 'every gridline is on a whole hour');
  // Hour-only labels now name the gridline's own instant (9 PM and 6 PM, an hour from an end, are left out).
  assert.deepEqual(ticks.map((t) => fmtLocaleIn(t, ZONE, { hour: 'numeric' })!.replace(/\s/g, ' ')),
    ['8 PM', '12 AM', '3 AM', '6 AM', '9 AM', '12 PM', '3 PM', '7 PM']);
});

test('★★ whole hours of the ZONE: a +5:30 site is ticked on its own hours, not on the UTC hour', () => {
  const start = Date.UTC(2026, 0, 1, 0, 0); // 05:30 IST
  assert.deepEqual(wholeHourTicks(start, start + 6 * H, 3, 'Asia/Kolkata'), [
    Date.UTC(2026, 0, 1, 0, 30), // 06:00 IST
    Date.UTC(2026, 0, 1, 3, 30), // 09:00
    Date.UTC(2026, 0, 1, 5, 30), // 11:00
  ]);
});

test('no zone, an empty range or one with no whole hour: undefined (recharts keeps its own ticks)', () => {
  assert.equal(wholeHourTicks(MIN, MAX, 3, undefined), undefined);
  assert.equal(wholeHourTicks(MAX, MIN, 3, ZONE), undefined);
  assert.equal(wholeHourTicks(MIN + 10 * 60_000, MIN + 50 * 60_000, 3, ZONE), undefined);
  assert.equal(wholeHourTicks(MIN, MAX, 0, ZONE), undefined);
  assert.equal(wholeHourTicks(MIN, MAX, 3, 'Not/AZone'), undefined);
});

test('SOURCE PIN: the forecast chart and the trend chart pass their ticks to the x axis', () => {
  const card = readFileSync(new URL('../../web/src/cards/ForecastCard.tsx', import.meta.url), 'utf8');
  assert.ok(card.includes('wholeHourTicks(chartRows[0].ts, chartRows[chartRows.length - 1].ts, 3, zone)'));
  assert.match(card, /domain=\{\['dataMin', 'dataMax'\]\}\s*ticks=\{xTicks\}/);
  const trend = readFileSync(new URL('../../web/src/charts/TrendChart.tsx', import.meta.url), 'utf8');
  assert.match(trend, /domain=\{\['dataMin', 'dataMax'\]\}\s*ticks=\{xTicks\}/);
});

test('SOURCE PIN: the trend chart takes whole-hour ticks only for a window of 6 h or more (a shorter one keeps recharts\' own)', () => {
  // A 1 h window ticked every 3 whole hours has at most one gridline. The gate is inline in the component (no React
  // render here), so it is pinned by source.
  const trend = readFileSync(new URL('../../web/src/charts/TrendChart.tsx', import.meta.url), 'utf8');
  assert.ok(trend.includes('if (windowMs < 6 * 3_600_000 || merged.length === 0) return undefined;'), 'the 6 h gate');
  assert.ok(trend.includes('return wholeHourTicks(merged[0].ts as number, merged[merged.length - 1].ts as number, 3, Intl.DateTimeFormat().resolvedOptions().timeZone);'),
    'every 3 h on the browser\'s clock, the zone its HH:MM labels are written in');
  assert.ok(trend.includes('}, [merged, windowMs]);'), 'recomputed when the window changes');
});
