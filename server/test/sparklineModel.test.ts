/**
 * v1.216.7 — what the 1-hour sparklines plot (web/src/charts/sparklineModel.ts), and the wiring
 * that makes the cards use it.
 *
 * Live on 2026-12-15 every Core was cloud-offline, so the Core cards and the panel's slot boxes drew
 * "Output (1h) · via SHP2" / "Contribution (1h) · via SHP2" from the panel's per-slot power `src{n}_w`.
 * The panel records that in its own sign: NEGATIVE while the slot's Core delivers (slot 1 over the
 * hour: −616 … −383 W). The number beside each trace was sign-flipped (+383 W) but the trace was
 * not, so the 616 W peak drew as the lowest point. And a percent series auto-fit dataMin..dataMax:
 * the pool's 81 → 79 % filled the sparkline's full height.
 *
 * Fixtures are synthetic (serials TESTSN…).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sparklineDisplayPoints, sparklineYDomain, dpuSparkSpecs, slotWattsSpark, slotSocSpark, PERCENT_MIN_SPAN,
} from '../../web/src/charts/sparklineModel.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(resolve(here, '..', '..', rel), 'utf8');

const CORE = 'TESTSN0000000001';
const PANEL = 'TESTSN0000000009';
const T0 = Date.UTC(2026, 11, 16, 2, 11);
const MIN = 60_000;

/* ══ 1. the sign ═════════════════════════════════════════════════════════════ */

test('★★★ a slot delivering into the panel plots POSITIVE — its 616 W peak is the highest point, not the lowest', () => {
  const raw = [
    { ts: T0, value: -616 },
    { ts: T0 + MIN, value: -500 },
    { ts: T0 + 2 * MIN, value: -383.33 },
  ];
  const shown = sparklineDisplayPoints(raw, true);
  assert.deepEqual(shown.map((p) => p.value), [616, 500, 383.33]);
  assert.deepEqual(shown.map((p) => p.ts), [T0, T0 + MIN, T0 + 2 * MIN], 'timestamps unchanged');
  const peak = shown.reduce((a, b) => (b.value > a.value ? b : a));
  assert.equal(peak.ts, T0, 'the peak output is the top of the trace');
  // Charging through the slot (the panel's positive) draws below zero.
  assert.deepEqual(sparklineDisplayPoints([{ ts: T0, value: 1200 }, { ts: T0 + MIN, value: 0 }], true).map((p) => p.value), [-1200, 0]);
  assert.equal(Object.is(sparklineDisplayPoints([{ ts: T0, value: 0 }], true)[0].value, -0), false, 'no −0');
});

test('a series not marked for negation is drawn exactly as recorded', () => {
  const raw = [{ ts: T0, value: 1144.125 }, { ts: T0 + MIN, value: 900 }];
  assert.equal(sparklineDisplayPoints(raw, undefined), raw);
  assert.equal(sparklineDisplayPoints(raw, false), raw);
});

test('★★★ a Core WITH direct telemetry plots its own soc and total_out, unnegated — the reporting path is unchanged', () => {
  const via = { shp2Sn: PANEL, source: { slot: 1 } };
  const s = dpuSparkSpecs(true, CORE, via);
  assert.deepEqual(s.output, { sn: CORE, metric: 'total_out' });
  assert.equal(s.output?.negate, undefined, 'total_out is already positive');
  assert.deepEqual(s.soc, { sn: CORE, metric: 'soc', percent: true });
});

test('★★★ a Core WITHOUT direct telemetry on a panel slot plots the slot, its power negated', () => {
  const s = dpuSparkSpecs(false, CORE, { shp2Sn: PANEL, source: { slot: 2 } });
  assert.deepEqual(s.output, { sn: PANEL, metric: 'src2_w', negate: true });
  assert.deepEqual(s.soc, { sn: PANEL, metric: 'src2_pct', percent: true });
});

test('a Core with neither direct telemetry nor a panel slot has no sparkline', () => {
  assert.deepEqual(dpuSparkSpecs(false, CORE, undefined), { soc: null, output: null });
});

test('the panel card’s slot sparklines: src{n}_w negated, src{n}_pct as a percent', () => {
  assert.deepEqual(slotWattsSpark(PANEL, 3), { sn: PANEL, metric: 'src3_w', negate: true });
  assert.deepEqual(slotSocSpark(PANEL, 3), { sn: PANEL, metric: 'src3_pct', percent: true });
});

/* ══ 2. the y-range ═════════════════════════════════════════════════════════ */

test('★★ a 2-point percent move is drawn on at least 10 points of height, centred on the data', () => {
  assert.equal(PERCENT_MIN_SPAN, 10);
  assert.deepEqual(sparklineYDomain([81, 80, 79], { percent: true }), [75, 85]);
  assert.deepEqual(sparklineYDomain([80, 80], { percent: true }), [75, 85], 'a flat line sits mid-height');
});

test('the minimum span stays inside 0..100 by shifting, not squeezing', () => {
  assert.deepEqual(sparklineYDomain([98, 99.5], { percent: true }), [90, 100]);
  assert.deepEqual(sparklineYDomain([1, 2], { percent: true }), [0, 10]);
});

test('a percent move already wider than the minimum keeps its own range', () => {
  assert.deepEqual(sparklineYDomain([40, 62, 55], { percent: true }), [40, 62]);
});

test('non-percent series keep the auto-fit; explicit minY / maxY still win', () => {
  assert.deepEqual(sparklineYDomain([383, 616]), ['dataMin', 'dataMax']);
  assert.deepEqual(sparklineYDomain([383, 616], { minY: 0 }), [0, 'dataMax']);
  assert.deepEqual(sparklineYDomain([79, 81], { percent: true, minY: 0, maxY: 100 }), [0, 100]);
  assert.deepEqual(sparklineYDomain([], { percent: true }), ['dataMin', 'dataMax'], 'no data: the auto-fit');
  assert.deepEqual(sparklineYDomain([Number.NaN], { percent: true }), ['dataMin', 'dataMax']);
});

/* ══ 3. the wiring ══════════════════════════════════════════════════════════ */

test('★★ Sparkline draws the model’s series on the model’s domain, with x by time', () => {
  const sp = src('web/src/charts/Sparkline.tsx');
  assert.ok(sp.includes('sparklineDisplayPoints(points, negate)'), 'the sign is the model’s');
  assert.ok(sp.includes('sparklineYDomain(shown.map((p) => p.value), { percent, minY, maxY })'), 'the y-range is the model’s');
  assert.ok(sp.includes('<LineChart data={shown}'), 'the chart draws the transformed series');
  assert.ok(sp.includes(`<XAxis hide dataKey="ts" type="number" domain={['dataMin', 'dataMax']} />`), 'x is a time axis, not the point index');
  assert.ok(sp.includes('<YAxis hide domain={yDomain} />'));
});

test('★★ no card plots a raw src{n}_w series any more', () => {
  const dpu = src('web/src/cards/DpuCard.tsx');
  const shp2 = src('web/src/cards/Shp2Card.tsx');
  for (const [name, card] of [['DpuCard', dpu], ['Shp2Card', shp2]] as const) {
    assert.ok(!card.includes('metric={`src${slot}_w`}'), `${name}: no raw slot-watts sparkline`);
    assert.ok(!card.includes('metric={`src${slot}_pct`}'), `${name}: the slot SoC goes through the model too`);
  }
  assert.ok(dpu.includes('const sparks = dpuSparkSpecs(directOk, d.sn, viaShp2);'));
  assert.ok(dpu.includes('<Sparkline {...sparks.output} color={HUES.soc} />'));
  assert.ok(dpu.includes('<Sparkline {...sparks.soc} color={HUES.battery} />'));
  // v1.217.0 — the panel card's sparklines come from shp2CardModel (a sparkline, or the not-fresh note in its place).
  const model = src('web/src/cards/shp2CardModel.ts');
  assert.ok(model.includes('watts: sparkOr(fresh, slotWattsSpark(panelSn, s.slot), note),'));
  assert.ok(model.includes('soc: sparkOr(fresh, slotSocSpark(panelSn, s.slot), note),'));
  assert.ok(shp2.includes('<SparkSlot v={detail.watts} color={HUES.violet} />'));
  assert.ok(shp2.includes('return <Sparkline {...v.spark} color={color} height={height} />;'));
  assert.ok(model.includes("{ sn: d.sn, metric: 'backup_pct', percent: true }"), 'the pool % sparkline has the minimum span');
});

test('v1.216.7 review — the percent span never clips a point outside 0..100 off the sparkline', () => {
  // Data inside 0..100 is held inside it; data outside it keeps its own centred span.
  assert.deepEqual(sparklineYDomain([-1, 1], { percent: true }), [-5, 5]);
  assert.deepEqual(sparklineYDomain([101, 103], { percent: true }), [97, 107]);
});
