/**
 * v1.217.0 — the night plan's planning layer and the alarm basis, built on four fixed panel worlds, for
 * planningGoldenIdentity.test.ts.
 *
 *   node --import tsx test/fixtures/planningGoldenCapture.ts      (cwd server/, TZ=America/Phoenix)
 *
 * Writes one JSON object to stdout: per world, the reports the night-charge planner reads (planningForecast,
 * planningProbabilisticForecast, multiDayForecast {basis: 'planning'}) and the alarm-basis reports (forecast,
 * runway, forecastAlerts, probabilisticForecast, multiDayForecast), each through the worker's report chokepoint
 * (reports.ts buildReport). The worlds (test/helpers/panelBasisWorld.ts), all with the clock frozen at one
 * instant before any analytics module loads:
 *  - dark: every Core's own meter stops at E−19; the panel's field reads the solar after that (the
 *    planningForecast.test.ts world);
 *  - mixed: Core 1 keeps reporting (projected, its own meter to E), Cores 2 and 3 dark from E−19;
 *  - identity: every Core projected and metering its own solar to E (no field hour);
 *  - real: every Core dark from E−31, so no Core PV is in the forecast's 30-day window (pvForecastUnavailable),
 *    the state the v1.217.0 panel display basis runs in.
 *
 * planningGolden.v12167.json is this script's output on v1.216.7 (3d9bbaa9), captured BEFORE the v1.217.0
 * change touched analytics/panelBasisInputs.ts; the test holds the current tree to it byte for byte. Re-capture
 * only on a tree whose night plan or alarm basis is meant to change, never to make the test pass. Test serials
 * are placeholders.
 */
const NOW = Date.UTC(2026, 11, 17, 2, 30); // Tue 2026-12-16 19:30 at the site (America/Phoenix, UTC−7)
const RealDate = Date;
class FrozenDate extends RealDate {
  constructor(...a: unknown[]) {
    if (a.length === 0) super(NOW);
    else super(...(a as [number]));
  }
  static override now(): number { return NOW; }
}
(globalThis as { Date: DateConstructor }).Date = FrozenDate as unknown as DateConstructor;

const { buildPanelWorld, worldDevices } = await import('../helpers/panelBasisWorld.js');
const { resetForecastCachesForTesting, resetWorkerReportCaches, resetRunwayCache } = await import('../../src/analytics.js');
const {
  setPanelBasisConstantsPathForTesting, setPanelBasisMembershipForTesting, setPanelBasisSunForTesting, setPanelBasisVendorForTesting,
  resetPanelBasisMemos,
} = await import('../../src/analytics/panelBasisInputs.js');
const { setWeatherCacheForTesting } = await import('../../src/weather.js');
const { buildReport, resetReportBasisForTesting } = await import('../../src/reports.js');

type Any = any;
const WORLDS: Record<string, { startDays: number; darkFromDays: Array<number | null>; projected: boolean[] }> = {
  dark: { startDays: 44, darkFromDays: [19, 19, 19], projected: [false, false, false] },
  mixed: { startDays: 44, darkFromDays: [null, 19, 19], projected: [true, false, false] },
  identity: { startDays: 44, darkFromDays: [null, null, null], projected: [true, true, true] },
  real: { startDays: 60, darkFromDays: [31, 31, 31], projected: [false, false, false] },
};

const out: Record<string, Record<string, unknown>> = {};
for (const [name, w] of Object.entries(WORLDS)) {
  const world = buildPanelWorld({ now: NOW, startDays: w.startDays, darkFromDays: w.darkFromDays });
  resetForecastCachesForTesting();
  resetWorkerReportCaches();
  resetPanelBasisMemos();
  resetRunwayCache();
  resetReportBasisForTesting();
  setPanelBasisMembershipForTesting(world.membership);
  setPanelBasisVendorForTesting(world.vendor);
  setPanelBasisConstantsPathForTesting(null);
  setPanelBasisSunForTesting(world.sun);
  setWeatherCacheForTesting(world.weather(NOW) as Any);
  const ctx = { recorder: world.recorder, snapshot: { generatedAt: NOW, devices: worldDevices({ now: NOW, projected: w.projected }) } as Any, log: () => {} };
  const r: Record<string, unknown> = {};
  r.forecast = await buildReport('forecast', ctx);
  r.runway = await buildReport('runway', ctx);
  r.forecastAlerts = await buildReport('forecastAlerts', ctx);
  r.probabilisticForecast = await buildReport('probabilisticForecast', ctx);
  r.multiDayForecast = await buildReport('multiDayForecast', ctx, { days: 3 });
  r.planningForecast = await buildReport('planningForecast', ctx, { asOfDay: world.E });
  r.planningProbabilisticForecast = await buildReport('planningProbabilisticForecast', ctx, { asOfDay: world.E });
  r.planningMultiDayForecast = await buildReport('multiDayForecast', ctx, { days: 3, basis: 'planning', asOfDay: world.E });
  out[name] = r;
}
process.stdout.write(JSON.stringify(out, null, 1) + '\n');

// A module (top-level await); every import above is dynamic, so it runs after the clock is frozen.
export {};
