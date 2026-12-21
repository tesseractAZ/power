/**
 * v1.218.0 — the night plan's planning layer and the alarm basis, built on four fixed panel worlds, for
 * planningGoldenIdentity.test.ts.
 *
 *   node --import tsx test/fixtures/planningGoldenCapture.ts            (cwd server/, TZ=America/Phoenix)
 *   node --import tsx test/fixtures/planningGoldenCapture.ts --digest   the golden file's form
 *
 * Writes one JSON object to stdout: per world, the reports the night-charge planner reads (planningForecast,
 * planningProbabilisticForecast, multiDayForecast {basis: 'planning'}) and the alarm-basis reports (forecast,
 * runway, forecastAlerts, clipping, probabilisticForecast, multiDayForecast), each through the worker's report
 * chokepoint (reports.ts buildReport), and the alert monitor's forecastDayAlerts on that forecast. v1.220.0 — the 'runway' and
 * 'forecastAlerts' reports count the panel's readings where the checks accept them (alarmSolarBasis.test.ts); here both are
 * computed on the 'forecast' report, the Cores' own series, which every world's figures are still those of v1.216.7 on. The worlds
 * (test/helpers/panelBasisWorld.ts), all with the clock frozen at one instant before any analytics module loads:
 *  - dark: every Core's own meter stops at E−19; the panel's field reads the solar after that (the
 *    planningForecast.test.ts world);
 *  - mixed: Core 1 keeps reporting (projected, its own meter to E), Cores 2 and 3 dark from E−19;
 *  - identity: every Core projected and metering its own solar to E (no field hour);
 *  - real: every Core dark from E−31, so no Core PV is in the forecast's 30-day window (pvForecastUnavailable),
 *    the state the v1.218.0 panel display basis runs in.
 *
 * planningGolden.v12167.json is this script's --digest output on v1.216.7 (3d9bbaa9): the tree of that commit with
 * this file, planningGoldenDigest.ts and panelBasisWorld.ts copied in. The test holds the current tree to it.
 * Re-capture only on a tree whose night plan or alarm basis is meant to change, never to make the test pass.
 * v1.218.0 reworded forecastDayAlerts' dip explanation and solar fact and dropped its clear-sky ceiling; of that alert
 * the capture keeps the id, level, title and the other figures, not those words. Test serials are placeholders.
 *
 * With CAPTURE_WITH_DISPLAY=1 it first builds the panel solar basis in each world ('forecastCards', its background build
 * awaited), then what is read off it: the 'alarmForecast' and 'runway' reports, and the display (panelSolarForCards); and
 * then the same reports: the output is
 * { reports, display, variants }, where `reports` must still equal the golden (the display changes no alarm or
 * night-plan figure), `display` is each world's served display and `alarm` its alarm basis (proof it was built where it
 * should be), and
 * `variants` holds worlds the golden has no capture of (the panel replayed, offline or old after the basis was
 * built, a Core returned, a second panel listing a connected source), each built twice — `plain` and
 * `withDisplay` — which must be equal.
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
const {
  resetForecastCachesForTesting, resetWorkerReportCaches, resetWorkerSampleCaches, resetRunwayCache, resetForecastAlertsCache, forecastDayAlerts,
  computeRunway, computeForecastAlerts, panelSolarForCards,
} = await import('../../src/analytics.js');
const { digestWorlds, formatDigests } = await import('./planningGoldenDigest.js');
const {
  setPanelBasisConstantsPathForTesting, setPanelBasisMembershipForTesting, setPanelBasisSunForTesting, setPanelBasisVendorForTesting,
  resetPanelBasisMemos,
} = await import('../../src/analytics/panelBasisInputs.js');
const { setWeatherCacheForTesting } = await import('../../src/weather.js');
const { buildReport, resetReportBasisForTesting } = await import('../../src/reports.js');
const { panelSolarRefreshForTesting } = await import('../../src/analytics.js');

type Any = any;
const WORLDS: Record<string, { startDays: number; darkFromDays: Array<number | null>; projected: boolean[] }> = {
  dark: { startDays: 44, darkFromDays: [19, 19, 19], projected: [false, false, false] },
  mixed: { startDays: 44, darkFromDays: [null, 19, 19], projected: [true, false, false] },
  identity: { startDays: 44, darkFromDays: [null, null, null], projected: [true, true, true] },
  real: { startDays: 60, darkFromDays: [31, 31, 31], projected: [false, false, false] },
};

type World = ReturnType<typeof buildPanelWorld>;
function prepare(world: World): void {
  resetForecastCachesForTesting();
  resetWorkerReportCaches();
  resetWorkerSampleCaches();
  resetPanelBasisMemos();
  resetRunwayCache();
  resetReportBasisForTesting();
  setPanelBasisMembershipForTesting(world.membership);
  setPanelBasisVendorForTesting(world.vendor);
  setPanelBasisConstantsPathForTesting(null);
  setPanelBasisSunForTesting(world.sun);
  setWeatherCacheForTesting(world.weather(NOW) as Any);
}
const ctxOf = (world: World, devices: Any) => ({ recorder: world.recorder, snapshot: { generatedAt: NOW, devices } as Any, log: () => {} });
/** forecastDayAlerts of a forecast, the projected dip without the words and the figure v1.218.0 changed (see above). */
function dayAlerts(fc: Any): unknown {
  return (forecastDayAlerts(fc) as Any[]).map((alert) => {
    if (alert.id !== 'forecast-soc-dip') return alert;
    const { detail: _words, facts, ...a } = alert;
    return { ...a, figures: facts.filter((f: Any) => f.label !== 'Clear-sky ceiling').map((f: Any) => f.value) };
  });
}
async function reportsOf(world: World, ctx: Any): Promise<Record<string, unknown>> {
  const r: Record<string, unknown> = {};
  r.forecast = await buildReport('forecast', ctx);
  // On the Cores' own series, from no state of a projection on the panel's.
  resetRunwayCache();
  resetForecastAlertsCache();
  r.runway = computeRunway(ctx.snapshot.devices, ctx.recorder, r.forecast as Any);
  r.forecastAlerts = computeForecastAlerts(ctx.snapshot.devices, ctx.recorder, r.forecast as Any);
  r.forecastDayAlerts = dayAlerts(r.forecast);
  r.clipping = await buildReport('clipping', ctx);
  r.probabilisticForecast = await buildReport('probabilisticForecast', ctx);
  r.multiDayForecast = await buildReport('multiDayForecast', ctx, { days: 3 });
  r.planningForecast = await buildReport('planningForecast', ctx, { asOfDay: world.E });
  r.planningProbabilisticForecast = await buildReport('planningProbabilisticForecast', ctx, { asOfDay: world.E });
  r.planningMultiDayForecast = await buildReport('multiDayForecast', ctx, { days: 3, basis: 'planning', asOfDay: world.E });
  return r;
}
/** The panel solar basis built (its background build awaited), the reports that count it built, and the display on `ctx`. */
async function display(ctx: Any): Promise<{ panel: unknown; alarm: unknown }> {
  await buildReport('forecastCards', ctx);
  await panelSolarRefreshForTesting();
  await buildReport('forecastCards', ctx);
  await buildReport('runway', ctx);
  const alarm = ((await buildReport('alarmForecast', ctx)) as Any).alarmSolar;
  return { panel: panelSolarForCards(ctx.snapshot.devices, ctx.recorder, await buildReport('forecast', ctx) as Any), alarm };
}

const withDisplay = process.env.CAPTURE_WITH_DISPLAY === '1';
const out: Record<string, Record<string, unknown>> = {};
const shown: Record<string, unknown> = {};
const alarms: Record<string, unknown> = {};
for (const [name, w] of Object.entries(WORLDS)) {
  const world = buildPanelWorld({ now: NOW, startDays: w.startDays, darkFromDays: w.darkFromDays });
  prepare(world);
  const ctx = ctxOf(world, worldDevices({ now: NOW, projected: w.projected }));
  if (withDisplay) { const d = await display(ctx); shown[name] = d.panel; alarms[name] = d.alarm; }
  out[name] = await reportsOf(world, ctx);
}
if (!withDisplay) {
  process.stdout.write(process.argv.includes('--digest') ? formatDigests(digestWorlds(out)) : JSON.stringify(out, null, 1) + '\n');
} else {
  // The variants: the display built on the real state with a fresh panel, then the device map moves on.
  const REAL = WORLDS.real;
  const VARIANTS: Record<string, Any> = {
    replayed: { panel: { contentStaleSinceMs: NOW - 60_000 } },
    offline: { panel: { online: false } },
    oldReading: { panel: { lastQuotaAtMs: NOW - 3_600_000 } },
    coreReturned: { projected: [true, false, false] },
    secondPanel: { secondPanel: { connected: true } },
  };
  const variants: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(VARIANTS)) {
    const world = buildPanelWorld({ now: NOW, startDays: REAL.startDays, darkFromDays: REAL.darkFromDays });
    prepare(world);
    const plain = await reportsOf(world, ctxOf(world, worldDevices({ now: NOW, ...v })));
    prepare(world);
    const builtOn = await display(ctxOf(world, worldDevices({ now: NOW })));
    const after = ctxOf(world, worldDevices({ now: NOW, ...v }));
    const served = await display(after);
    variants[name] = { plain, withDisplay: await reportsOf(world, after), builtOn: builtOn.panel != null, served: served.panel != null, alarm: served.alarm };
  }
  process.stdout.write(JSON.stringify({ reports: out, display: shown, alarm: alarms, variants }) + '\n');
}

// A module (top-level await); every import above is dynamic, so it runs after the clock is frozen.
export {};
