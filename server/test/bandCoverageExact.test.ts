/**
 * v1.216.6 — the night-charge solar-basis gate judges the band's EXACT coverage.
 *
 * The gate read bandRealizedCoveragePct / 100, a whole percent: a band with 21 of 27 scored days inside it (77.8 %, under the 78 %
 * bar, BASIS_MIN_BAND_COVERAGE) read 78 and passed. The 2026-12-14 evening's panel-basis band passed on 21 or 22 of 27 (not logged). These tests hold the gate
 * to the count (bandCoverageFracOf), the refusal text to a figure that reads below the bar, and the evening's plan-row line to the
 * margin it passed or failed by.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bandCoverageFracOf } from '../src/analytics.js';
import {
  BASIS_MIN_BAND_COVERAGE, coveragePctText, planBandLogText, solarBasisGate,
} from '../src/nightChargeAdvisor.js';

const gate = (bandCoverageFrac: number, calScoredDays = 27) => solarBasisGate({
  forecastPresent: true, confidenceTier: 'forecast', calScoredDays, minCalScoredDays: 14, provisionalMinCalScoredDays: 4,
  bandCoverageFrac,
});

test('★★★ 21 of 27 days (77.8 %) FAILS the gate: the share is exact, never the rounded 78', () => {
  const band = { calScoredDays: 27, bandCoveredDays: 21, bandRealizedCoveragePct: 78 };
  const frac = bandCoverageFracOf(band);
  assert.equal(frac, 21 / 27);
  assert.ok(frac < BASIS_MIN_BAND_COVERAGE);
  const g = gate(frac);
  assert.equal(g.basisComplete, false);
  assert.equal(g.basisBlockedBy, 'PV band coverage 77.8% < 78% (forecast present, tier=forecast, calDays 27/14)');
  // The defect: the rounded percent read 0.78 and passed.
  assert.equal(gate(band.bandRealizedCoveragePct / 100).basisComplete, true);
});

test('★★ 22 of 27 (81.5 %) passes; a share exactly at the bar (39 of 50) passes', () => {
  assert.equal(gate(bandCoverageFracOf({ calScoredDays: 27, bandCoveredDays: 22, bandRealizedCoveragePct: 81 })).basisComplete, true);
  assert.equal(gate(bandCoverageFracOf({ calScoredDays: 50, bandCoveredDays: 39, bandRealizedCoveragePct: 78 }), 50).basisComplete, true);
});

test('★★ bandCoverageFracOf: the count when it has one; else the percent, as before; else 0', () => {
  assert.equal(bandCoverageFracOf({ calScoredDays: 27, bandCoveredDays: 21, bandRealizedCoveragePct: 78 }), 21 / 27);
  assert.equal(bandCoverageFracOf({ calScoredDays: 27, bandRealizedCoveragePct: 85 }), 0.85, 'a band built without the count');
  assert.equal(bandCoverageFracOf({ calScoredDays: 27, bandCoveredDays: null, bandRealizedCoveragePct: 85 }), 0.85);
  assert.equal(bandCoverageFracOf({ calScoredDays: 0, bandCoveredDays: 0, bandRealizedCoveragePct: null }), 0, 'no scored day');
  assert.equal(bandCoverageFracOf({ calScoredDays: 0, bandCoveredDays: null, bandRealizedCoveragePct: null }), 0);
  assert.equal(bandCoverageFracOf(null), 0);
  assert.equal(bandCoverageFracOf(undefined), 0);
});

test('★★ the refusal never prints a figure at the bar: one decimal under it, whole percents elsewhere as before', () => {
  assert.equal(coveragePctText(21 / 27), '77.8');
  assert.equal(coveragePctText(0.7799), '77.9', 'rounded to one decimal it would read 78.0: cut down');
  assert.equal(coveragePctText(0.775), '77.5');
  assert.equal(coveragePctText(0.774), '77', 'rounds below the bar: the whole percent, as before');
  assert.equal(coveragePctText(0.72), '72');
  assert.equal(coveragePctText(0.67), '67');
  assert.equal(coveragePctText(0.78), '78');
  assert.equal(coveragePctText(0.85), '85');
  assert.equal(coveragePctText(Number.NaN), 'NaN');
  for (let n = 1; n <= 60; n++) {
    for (let k = 0; k <= n; k++) {
      const f = k / n;
      if (f >= BASIS_MIN_BAND_COVERAGE) continue;
      assert.ok(Number(coveragePctText(f)) < 78, `${k}/${n} reads ${coveragePctText(f)} %`);
    }
  }
});

test('★★ the plan-row line gives the band\'s margin and σ-cal', () => {
  assert.equal(planBandLogText({ calScoredDays: 27, bandCoveredDays: 21, bandSigmaCal: 1, bandSigmaCalBasis: 'saturated' }),
    ' bandCoverage=21/27 (77.8%; the solar basis needs 78%) bandSigmaCal=1 (saturated)');
  assert.equal(planBandLogText({ calScoredDays: 27, bandCoveredDays: 23, bandSigmaCal: 0.62, bandSigmaCalBasis: null }),
    ' bandCoverage=23/27 (85.2%; the solar basis needs 78%) bandSigmaCal=0.62');
  assert.equal(planBandLogText({ calScoredDays: 27, bandCoveredDays: 23, bandSigmaCal: null }),
    ' bandCoverage=23/27 (85.2%; the solar basis needs 78%) bandSigmaCal=null');
  assert.equal(planBandLogText({ calScoredDays: 0, bandCoveredDays: null, bandSigmaCal: null }), '', 'no scored day');
  assert.equal(planBandLogText({ calScoredDays: 27, bandCoveredDays: null, bandSigmaCal: 1 }), '', 'a snapshot without the count');
  assert.equal(planBandLogText({ calScoredDays: 27, bandSigmaCal: 1 }), '');
});

/* ══ wiring (index.ts has no seam a unit test can drive) — SOURCE PINS, labelled ══ */
test('★★ SOURCE PIN: both gate inputs read the exact share, and the plan-row line carries the band', () => {
  const idx = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8');
  assert.ok(!idx.includes('bandRealizedCoveragePct ?? 0) / 100'), 'no gate input reads the rounded percent');
  assert.ok(idx.includes('bandCoverageFrac: bandCoverageFracOf(p),'), 'the basis selector\'s gate (bandGateOf)');
  assert.ok(idx.includes('const bandCoverageFrac = bandCoverageFracOf(prob);'), 'the planner\'s gate');
  assert.ok(idx.includes('bandCoveredDays: prob?.bandCoveredDays ?? null,'));
  assert.ok(idx.includes('window=${winStr}${planBandLogText(fresh.extras)}`'));
});
