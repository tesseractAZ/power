/**
 * v1.216.7 — the Overview digest (AdvancedInsightsCard: Self-consumption, Model fit, the Internal
 * resistance empty state), run against the pure module it renders from (web/src/cards/insightsText.ts).
 *
 * Live 2026-12-15 (every Core cloud-offline for about 62 days, the panel metering slots 1–3) the
 * Self-consumption block read PV GEN 0.0 kWh, TO BATTERY 0.0 kWh, BAT DISCHARGE 0.0 kWh beside
 * SOLAR FRACTION 46 %: the first three are integrated from the Cores' own telemetry only, and the
 * server's homeDpusReporting 0 / homeDpusCoveragePartial true never reached the card (the web type
 * dropped them). "TO BATTERY" was the PV-only share. Model fit read "—" three times with no reason,
 * and the Battery tab's Internal resistance read "No usable V/A history yet." over an empty report.
 * Payloads are the 12-15 captures' figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  selfConsumptionTiles, selfConsumptionCoreState, modelFitTiles, irNoHistoryText, coresDark,
} from '../../web/src/cards/insightsText.js';
import type { SelfConsumption, ConfidenceSnapshot } from '../../web/src/types.js';

/** /api/self-consumption, 2026-12-15 20:10 MST. */
const DARK: SelfConsumption = {
  generatedAt: 1797390055191,
  windowDays: 7,
  pvKwh: 0,
  loadKwh: 251.11,
  batteryChargeKwh: 0,
  batteryDischargeKwh: 0,
  gridImportKwh: 0,
  gridToHomeKwh: 135.62,
  pvToLoadKwh: 0,
  pvToBatteryKwh: 0,
  solarFractionOfLoadPct: 46,
  directUseRatioPct: null,
  gridForKpiKwh: 135.62,
  gridHomeCoverageFrac: 1,
  homeDpusConnected: 3,
  homeDpusReporting: 0,
  homeDpusCoveragePartial: true,
};

/** The same week with the three Cores reporting (figures of a normal week). */
const REPORTING: SelfConsumption = {
  ...DARK,
  pvKwh: 189.9,
  batteryChargeKwh: 120.4,
  batteryDischargeKwh: 96.2,
  pvToBatteryKwh: 120.4,
  pvToLoadKwh: 69.5,
  directUseRatioPct: 36.6,
  homeDpusReporting: 3,
  homeDpusCoveragePartial: false,
};

/** /api/confidence, 2026-12-15 20:13 MST. */
const CONF_NULL: ConfidenceSnapshot = {
  generatedAt: 1797390795948,
  degradationMedianR2: null,
  forecastDayR2: null,
  thermalMedianR2: null,
  forecastSkillBiasFactor: null,
  forecastSkillMaePct: null,
};

const byLabel = (tiles: ReturnType<typeof selfConsumptionTiles>) => Object.fromEntries(tiles.map((t) => [t.label, t]));

test('★★★ every Core dark (the 12-15 payload): PV gen, PV to battery, Bat discharge and Direct use are not evaluated, not 0.0 kWh; the panel\'s figures keep their readings', () => {
  assert.deepEqual(selfConsumptionCoreState(DARK), { kind: 'not-evaluated', caption: 'not evaluated · Cores not reporting' });
  const t = byLabel(selfConsumptionTiles(DARK));
  for (const label of ['PV gen', 'PV to battery', 'Bat discharge', 'Direct use']) {
    assert.equal(t[label].value, '—', `${label}: no measured-looking zero`);
    assert.equal(t[label].sub, 'not evaluated · Cores not reporting', label);
  }
  assert.deepEqual([t['Load'].value, t['Load'].sub], ['251.1 kWh', undefined]);
  assert.deepEqual([t['Grid import'].value, t['Grid import'].sub], ['135.6 kWh', 'whole-home @ SHP2 main']);
  assert.deepEqual([t['Solar fraction'].value, t['Solar fraction'].sub], ['46%', 'load not from grid']);
  assert.equal(t['Solar fraction'].title, '(load − grid import) ÷ load, both measured at the panel.');
  assert.deepEqual(selfConsumptionTiles(DARK).map((x) => x.label), ['PV gen', 'Load', 'PV to battery', 'Bat discharge', 'Grid import', 'Solar fraction', 'Direct use']);
});

test('★★★ every Core reporting: the figures print as before, no caption', () => {
  assert.deepEqual(selfConsumptionCoreState(REPORTING), { kind: 'full' });
  const t = byLabel(selfConsumptionTiles(REPORTING));
  assert.deepEqual([t['PV gen'].value, t['PV gen'].sub], ['189.9 kWh', undefined]);
  assert.deepEqual([t['PV to battery'].value, t['PV to battery'].sub], ['120.4 kWh', undefined]);
  assert.deepEqual([t['Bat discharge'].value, t['Bat discharge'].sub], ['96.2 kWh', undefined]);
  assert.deepEqual([t['Direct use'].value, t['Direct use'].sub], ['36.6%', undefined]);
  // A payload without the coverage fields (the screenshot fixture) reads as full coverage.
  const { homeDpusConnected: _c, homeDpusReporting: _r, homeDpusCoveragePartial: _p, ...rest } = REPORTING;
  const bare: SelfConsumption = rest;
  assert.deepEqual(selfConsumptionCoreState(bare), { kind: 'full' });
  assert.equal(byLabel(selfConsumptionTiles(bare))['PV gen'].value, '189.9 kWh');
  assert.equal(modelFitTiles(CONF_NULL, bare)[0].sub, 'no pack has a fade fit');
});

test('★★ some Cores reporting, or none now but the window still holding their record: the figures with a "partial · k of n" caption', () => {
  const one = { ...REPORTING, homeDpusReporting: 1, homeDpusCoveragePartial: true };
  assert.deepEqual(selfConsumptionCoreState(one), { kind: 'partial', caption: 'partial · 1 of 3 Cores reporting' });
  const t = byLabel(selfConsumptionTiles(one));
  assert.deepEqual([t['PV gen'].value, t['PV gen'].sub], ['189.9 kWh', 'partial · 1 of 3 Cores reporting']);
  assert.deepEqual([t['Load'].value, t['Load'].sub], ['251.1 kWh', undefined], 'the panel figures carry no Core caption');
  // Gone dark two days ago: five days of their own record are in the window. Partial, not empty.
  const recentlyDark = { ...REPORTING, pvKwh: 135.2, homeDpusReporting: 0, homeDpusCoveragePartial: true };
  assert.deepEqual(selfConsumptionCoreState(recentlyDark), { kind: 'partial', caption: 'partial · 0 of 3 Cores reporting' });
  assert.equal(byLabel(selfConsumptionTiles(recentlyDark))['PV gen'].value, '135.2 kWh');
  // The panel lists no connected Core (its sources table empty): not "Cores not reporting".
  const none = { ...DARK, homeDpusConnected: 0 };
  assert.deepEqual(selfConsumptionCoreState(none), { kind: 'not-evaluated', caption: 'not evaluated · the panel lists no connected Cores' });
});

test('★★ "To battery" is "PV to battery" (the PV-only share), and its tooltip states the split it rests on', () => {
  const t = byLabel(selfConsumptionTiles(REPORTING));
  assert.ok(!('To battery' in t));
  assert.equal(
    t['PV to battery'].title,
    "Battery charge less the grid import beyond the load over the window (the grid is taken to serve the load first), from the Cores' own pack readings. Grid that charged the batteries while the window's load exceeded its grid import is counted as PV here."
      + " Without a trusted panel grid reading (no panel, or the panel's grid history covers too little of what its load history covers), the Cores' own AC input is subtracted instead.",
  );
  // analytics.ts computeSelfConsumption subtracts the panel's grid beyond the load only with a panel whose grid_home_w is
  // trusted; with no panel (a Cores-only install), or its grid history short of the load's, it subtracts the Cores'
  // own ac_in. The payload does not name which applied, so the tooltip states both, on every payload.
  const panelless: SelfConsumption = { ...REPORTING, loadKwh: 0, gridToHomeKwh: 0, gridForKpiKwh: 4.2, gridImportKwh: 4.2, gridHomeCoverageFrac: 0 };
  const untrusted: SelfConsumption = { ...REPORTING, gridForKpiKwh: null, gridHomeCoverageFrac: 0.4 };
  for (const sc of [REPORTING, DARK, panelless, untrusted]) {
    assert.match(byLabel(selfConsumptionTiles(sc))['PV to battery'].title ?? '', /the Cores' own AC input is subtracted instead\.$/);
  }
  assert.equal(t['PV gen'].title, "Integrated from the Cores' own PV readings over 7 days; the panel's slot readings are not counted here.");
});

test('★★★ Model fit: each "—" says why — not evaluated with the Cores dark, the server\'s own null condition otherwise; a fitted R² prints as before', () => {
  const dark = modelFitTiles(CONF_NULL, DARK);
  assert.deepEqual(dark.map((t) => [t.label, t.value, t.sub]), [
    ['Degradation R²', '—', 'not evaluated · Cores not reporting'],
    ['Forecast day R²', '—', 'not evaluated · Cores not reporting'],
    ['Thermal R²', '—', 'not evaluated · Cores not reporting'],
  ]);
  const reporting = modelFitTiles(CONF_NULL, REPORTING);
  assert.deepEqual(reporting.map((t) => t.sub), ['no pack has a fade fit', 'under 5 scored days, or no spread', 'no pack has a temperature fit']);
  // The self-consumption payload not loaded yet: whether the Cores report is not known, so the
  // server's own condition is the reason.
  assert.equal(modelFitTiles(CONF_NULL, null)[1].sub, 'under 5 scored days, or no spread');
  const fitted = modelFitTiles({ ...CONF_NULL, degradationMedianR2: 0.912, forecastDayR2: 0.94, thermalMedianR2: 0.5 }, DARK);
  assert.deepEqual(fitted.map((t) => [t.value, t.sub]), [['0.91', undefined], ['0.94', undefined], ['0.50', undefined]], 'a fitted R² from history is shown even with the Cores dark');
});

test('★★ Internal resistance: an empty report, or no Core reporting, is not evaluated; the Cores-reporting wording is unchanged', () => {
  assert.equal(irNoHistoryText(0, DARK), 'not evaluated · Cores not reporting');
  assert.equal(irNoHistoryText(0, null), 'not evaluated · Cores not reporting', 'no Core in the report at all');
  assert.equal(irNoHistoryText(3, DARK), 'not evaluated · Cores not reporting');
  assert.equal(irNoHistoryText(3, REPORTING), 'No usable V/A history yet.');
  assert.equal(coresDark({ homeDpusConnected: 0, homeDpusReporting: 0 }), false, 'no Core listed: not known here');
});

test('★★ the card renders these: the self-consumption, model-fit and internal-resistance text come from insightsText.ts', () => {
  const card = readFileSync(new URL('../../web/src/cards/AdvancedInsightsCard.tsx', import.meta.url), 'utf8');
  assert.ok(card.includes('{selfConsumptionTiles(sc).map((t) => <Tile key={t.label} {...t} />)}'), 'Self-consumption');
  assert.ok(card.includes('{modelFitTiles(conf, sc).map((t) => <Tile key={t.label} {...t} />)}'), 'Model fit');
  assert.ok(card.includes(': irNoHistoryText(ir.devices.length, sc)}'), 'Internal resistance');
  assert.ok(!card.includes("'No usable V/A history yet.'"), 'the old literal is not rendered directly');
  assert.ok(!card.includes('sc.pvKwh.toFixed(1)'), 'no Cores-only figure printed unconditionally');
  assert.ok(card.includes('title={title}'), 'the tooltip reaches the tile');
  const types = readFileSync(new URL('../../web/src/types.ts', import.meta.url), 'utf8');
  const sc = types.slice(types.indexOf('export interface SelfConsumption {'));
  const body = sc.slice(0, sc.indexOf('\n}'));
  for (const f of ['homeDpusConnected?: number;', 'homeDpusReporting?: number;', 'homeDpusCoveragePartial?: boolean;']) assert.ok(body.includes(f), f);
});
