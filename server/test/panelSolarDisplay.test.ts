/**
 * v1.218.0 — the forecast cards' PANEL DISPLAY BASIS (analytics.ts panelSolarForCards, the 'forecastCards' report):
 * solar from the panel's own per-slot readings while no Core PV is in the forecast's window.
 *
 * Every state the decisions name, on the synthetic plant of test/helpers/panelBasisWorld.ts (real clock, in process):
 *  - the REAL state: every Core's last pv_total older than the forecast's 30-day window (pvForecastUnavailable),
 *    no Core projected — the basis is built in the background and served, walked as the night plan's planning
 *    layer walks (equal hour for hour to getPlanningForecast as of today);
 *  - off: PV history in the window (the restored world), a Core returned (solarModelSns not empty), another panel
 *    listing a connected source, a forecast this worker did not build, no admitted panel day, no (GHI, PV) pair;
 *  - the panel's reading not fresh (replayed, offline, old): no build; a built basis is served with its own build
 *    time; a fresh listing of other slots is not served the old basis;
 *  - the build waits for the alarm-path reports in flight, and an error in it or in the walk is null with a log
 *    line naming no serial;
 *  - it never writes panel-pv-constants.json, and the night plan still keeps its fit after it;
 *  - only GET /api/forecast reads 'forecastCards', and no alarm, alert or publisher reads `panelSolar`.
 * The byte-for-byte isolation of the alarm basis and the night plan from it is planningGoldenIdentity.test.ts.
 * Serials are placeholders.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPanelWorld, worldDevices, WORLD_PANEL, WORLD_CORES } from './helpers/panelBasisWorld.js';
import {
  resetForecastCachesForTesting, resetWorkerReportCaches, resetRunwayCache, panelSolarForCards, panelSolarWanted,
  panelSolarRefreshForTesting, getDayForecast, forecastDayAlerts, PANEL_SOLAR_BASIS_TTL_MS, panelSolarWalkForTesting,
  type DayForecast, type PanelSolarDisplay,
} from '../src/analytics.js';
import {
  setPanelBasisConstantsPathForTesting, setPanelBasisMembershipForTesting, setPanelBasisSunForTesting,
  setPanelBasisVendorForTesting, resetPanelBasisMemos, panelBasisInputs, prewarmPanelBasisMemos,
} from '../src/analytics/panelBasisInputs.js';
import { ucTableDays } from '../src/panelPvBasis.js';
import { advanceBasisGeneration, basisGeneration, runInBasisGeneration } from '../src/analytics/flightBasis.js';
import { setWeatherCacheForTesting } from '../src/weather.js';
import {
  buildReport, resetReportBasisForTesting, afterAlarmReports, ALARM_PATH_REPORTS, flightReportName, WARM_REPORTS,
  reportFlightsForTesting,
} from '../src/reports.js';
import { DEVICE_MAP_ALERT_FEEDS } from '../src/alertMonitor.js';
import { publishReadiness } from '../src/publishReadiness.js';
import { forecastArchivable } from '../src/forecastArchiveGate.js';
import { addDaysYmd, siteDayStartMs, siteYmd } from '../src/siteTime.js';
import type { Recorder } from '../src/recorder.js';

type Any = any;
const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '../src');

interface Setup { world: ReturnType<typeof buildPanelWorld>; ctx: Any; logs: string[] }

function setup(o: {
  darkFromDays?: Array<number | null>;
  startDays?: number;
  devices?: Parameters<typeof worldDevices>[0] extends infer D ? Omit<D, 'now'> : never;
  recorder?: (r: Recorder) => Recorder;
  vendor?: Map<string, number>;
} = {}): Setup {
  const now = Date.now();
  const world = buildPanelWorld({ now, startDays: o.startDays ?? 60, darkFromDays: o.darkFromDays ?? [31, 31, 31] });
  setPanelBasisMembershipForTesting(world.membership);
  setPanelBasisVendorForTesting(o.vendor ?? world.vendor);
  setPanelBasisSunForTesting(world.sun);
  setWeatherCacheForTesting(world.weather(now) as Any);
  const logs: string[] = [];
  const recorder = o.recorder ? o.recorder(world.recorder) : world.recorder;
  const ctx = { recorder, snapshot: { generatedAt: now, devices: worldDevices({ now, ...(o.devices ?? {}) }) }, log: (m: string) => { logs.push(m); } };
  return { world, ctx, logs };
}

/** The day forecast with the panel display basis beside it, as the 'forecastCards' report adds it. v1.220.0 — the report does
 *  so only while the alarm series does not count these readings itself (alarmSolarBasis.test.ts); the display's own rules hold
 *  either way, and are driven here on the 'forecast' report. */
async function cards(ctx: Any): Promise<Any> {
  const fc = await buildReport('forecast', ctx) as DayForecast;
  return { ...fc, panelSolar: panelSolarForCards(ctx.snapshot.devices, ctx.recorder, fc, { log: ctx.log, afterAlarmReports }) };
}

/** That twice: the first asks for the basis in the background, the second (after the background build) serves it. */
async function cardsAfterBuild(ctx: Any): Promise<{ first: Any; second: Any }> {
  const first = await cards(ctx);
  await panelSolarRefreshForTesting();
  const second = await cards(ctx);
  return { first, second };
}

let tmp: string | null = null;
beforeEach(() => {
  resetForecastCachesForTesting();
  resetWorkerReportCaches();
  resetPanelBasisMemos();
  resetRunwayCache();
  resetReportBasisForTesting();
  setPanelBasisConstantsPathForTesting(null);
});
afterEach(async () => {
  await panelSolarRefreshForTesting();
  setPanelBasisMembershipForTesting(undefined);
  setPanelBasisVendorForTesting(undefined);
  setPanelBasisSunForTesting(undefined);
  setPanelBasisConstantsPathForTesting(undefined);
  setWeatherCacheForTesting(null as Any);
  if (tmp) { rmSync(tmp, { recursive: true, force: true }); tmp = null; }
});

/* ── the real state ─────────────────────────────────────────────────────────────────────────── */

test('★★★ the real state: the cards get the panel basis, built in the background and walked as the night plan walks', async () => {
  const { world, ctx } = setup();
  const { first, second } = await cardsAfterBuild(ctx);
  // The first answer never waits for the basis: null, and the build runs behind it.
  assert.equal(first.panelSolar, null, 'no basis yet: the first answer is served without one');
  const fc = await buildReport('forecast', ctx) as DayForecast;
  assert.equal(fc.pvForecastUnavailable, true, 'no Core PV in the window');
  assert.deepEqual(fc.solarModelSns, [], 'no Core counted');
  const ps = second.panelSolar as PanelSolarDisplay;
  assert.ok(ps, 'served once built');
  assert.equal(ps.forecastTs, fc.generatedAt, 'walked on this forecast');
  assert.equal(ps.asOfDay, world.E);
  assert.equal(ps.basisDaysOld, 0, 'built on the forecast\'s own day');
  assert.deepEqual(ps.hours.map((h) => h.ts), fc.hours.map((h) => h.ts), 'the forecast own hours');
  // The same derivation as the night plan's planning layer as of today, hour for hour.
  const pf = await buildReport('planningForecast', ctx, { asOfDay: world.E }) as Any;
  assert.equal(pf.identity, false);
  assert.deepEqual(ps.hours.map((h) => h.forecastPvW), pf.planningHours.map((h: Any) => h.forecastPvW), 'PV per hour');
  assert.deepEqual(ps.hours.map((h) => h.projectedSocPct), pf.planningHours.map((h: Any) => h.projectedSocPct), 'SoC per hour');
  assert.deepEqual(ps.hours.map((h) => h.modelled), pf.planningHours.map((h: Any) => h.modelled === true), 'model flag per hour');
  assert.equal(ps.minProjectedSoc, pf.planningMinProjectedSoc);
  assert.equal(ps.typicalPvWhPerDay, Math.round(pf.planningPvCurve.reduce((a: number, b: number) => a + b, 0)));
  assert.deepEqual(ps.typicalPvCurveWhPerHour, pf.planningPvCurve.map((w: number) => Math.round(w)));
  assert.ok(Math.abs(ps.pvWhNext24 - pf.planningHours.reduce((s: number, h: Any) => s + h.forecastPvW, 0)) <= ps.hours.length, 'the 24-h total');
  assert.ok(ps.pvWhNext24 > 10_000, 'a real solar day');
  assert.equal(ps.pairCount, pf.planningSolarModel.pairCount);
  assert.ok(ps.pairCount > 0);
  // The low is the FIRST of equal lows, as the alarm walk's.
  const lows = ps.hours.filter((h) => h.projectedSocPct != null);
  const lowest = Math.min(...lows.map((h) => h.projectedSocPct as number));
  assert.equal(ps.minProjectedSocTs, lows.find((h) => h.projectedSocPct === lowest)!.ts);
  // The counts the badge prints: days and hours that resolved to the panel's reading, slots.
  assert.equal(ps.panelDays, 30, 'every day of the window');
  assert.equal(ps.coreHours, 0, 'no Core record in the window');
  assert.equal(ps.slotsConnected, 3);
  assert.equal(ps.slotsWithReadings, 3);
  assert.ok(ps.panelHours > 30 * 3 * 10, `daylight field hours (${ps.panelHours})`);
  assert.ok(ps.basisBuiltAt <= Date.now() && ps.basisBuiltAt > Date.now() - 600_000);
  // The forecast fields are the 'forecast' report's, and pvForecastUnavailable keeps its meaning.
  const { panelSolar: _ps, ...rest } = second;
  assert.deepEqual(rest, fc, 'the forecast is not changed by it');
  assert.equal(rest.pvForecastUnavailable, true);
  assert.ok(!('panelSolar' in fc), "the 'forecast' report carries no panelSolar");
  // Home Assistant's forecast pair and the forecast archive stay withheld while the cards show the basis.
  for (const f of [fc, second]) {
    assert.equal(publishReadiness({ devices: ctx.snapshot.devices, alerts: [], speakerLastProbeAt: null, forecast: f, runway: null, clipping: null, curtailment: null, carbon: null, tariff: null, degradation: null }).forecastPv, false);
    assert.equal(forecastArchivable(f), false);
  }
});

test('★★ panelDays counts days with a daylight hour that RESOLVED to the panel, not admitted slot-days', async () => {
  const { world } = setup();
  const devices = worldDevices({ now: Date.now() });
  const inputs = panelBasisInputs(devices, world.recorder, world.E, { keepConstants: false })!;
  assert.ok(inputs);
  // Every day listed has a field daylight hour; the per-slot counts add to the hours.
  for (const d of inputs.fieldDaylightDays) assert.ok(d < world.E && d >= addDaysYmd(world.E, -30), d);
  assert.deepEqual(inputs.fieldDaylightDays, [...inputs.fieldDaylightDays].sort(), 'ascending');
  assert.equal(new Set(inputs.fieldDaylightDays).size, inputs.fieldDaylightDays.length, 'each day once');
  let n = 0;
  for (const v of inputs.fieldDaylightHoursBySlot.values()) n += v;
  // Daylight only: the field's night hours (it reads 0 W then) resolve to the panel too, and are not counted.
  assert.ok(n > 0 && n < inputs.hourSources.field, `daylight field hours (${n}) are some of the field hours (${inputs.hourSources.field})`);
  assert.deepEqual([...inputs.fieldDaylightHoursBySlot.keys()].sort(), [1, 2, 3]);
  // A window half dark: the Cores meter their own solar until E−10, so only the last 10 days resolve to the panel.
  resetPanelBasisMemos();
  const half = setup({ darkFromDays: [10, 10, 10], startDays: 60 });
  const halfInputs = panelBasisInputs(worldDevices({ now: Date.now() }), half.world.recorder, half.world.E, { keepConstants: false })!;
  assert.equal(halfInputs.fieldDaylightDays.length, 10, 'days with a field daylight hour');
  assert.equal(halfInputs.fieldDaylightDays[0], addDaysYmd(half.world.E, -10));
  assert.ok(halfInputs.hourSources.core > 0, 'the Cores own hours before');
});

test('★★★ the prewarm reads every slot-day and bridge day of the build, a slot-day a turn, so the build itself reads none', async () => {
  const { world } = setup();
  const devices = worldDevices({ now: Date.now() });
  let reads = 0;
  let bridgeReads = 0;
  let mostInOneTurn = 0;
  let inTurn = 0;
  const rec = {
    ...world.recorder,
    queryMulti: (...a: Any[]) => { reads++; mostInOneTurn = Math.max(mostInOneTurn, ++inTurn); return (world.recorder.queryMulti as Any)(...a); },
    bridgeLedger: (...a: Any[]) => { bridgeReads++; return (world.recorder.bridgeLedger as Any)(...a); },
  } as Recorder;
  resetPanelBasisMemos();
  const cold = panelBasisInputs(devices, rec, world.E, { keepConstants: false });
  const coldReads = reads;
  const coldBridgeReads = bridgeReads;
  assert.ok(coldBridgeReads > 0, 'a cold build reads the bridge ledger');
  assert.equal(coldReads, 3 * 60, 'every slot-day of the record: the table and the days the constants are fitted on');
  assert.ok(ucTableDays(world.E).length < 60, 'some of them before the table');
  resetPanelBasisMemos();
  reads = 0; bridgeReads = 0; inTurn = 0; mostInOneTurn = 0;
  await prewarmPanelBasisMemos(devices, rec, world.E, async () => { inTurn = 0; });
  assert.equal(reads, coldReads, 'the same slot-days');
  assert.equal(bridgeReads, coldBridgeReads, 'the same bridge days');
  assert.equal(mostInOneTurn, 1, 'one slot-day per turn');
  reads = 0; bridgeReads = 0;
  const warm = panelBasisInputs(devices, rec, world.E, { keepConstants: false });
  assert.equal(reads, 0, 'the build reads them all from the memos');
  assert.equal(bridgeReads, 0, 'and the bridge days');
  // The table carries closures (a fresh one per build); everything else is data.
  const data = (b: typeof cold) => ({ ...b!, table: Object.fromEntries(Object.entries(b!.table).filter(([, v]) => typeof v !== 'function')) });
  assert.deepEqual(data(warm), data(cold), 'and builds the same basis');
});

test('★★★ a slot the membership record names and the panel no longer lists connected: the prewarm reads it too, so the build reads none', async () => {
  const { world } = setup();
  const devices = worldDevices({ now: Date.now(), slot3Connected: false });
  let reads = 0;
  const rec = { ...world.recorder, queryMulti: (...a: Any[]) => { reads++; return (world.recorder.queryMulti as Any)(...a); } } as Recorder;
  resetPanelBasisMemos();
  await prewarmPanelBasisMemos(devices, rec, world.E, async () => {});
  assert.ok(reads > 0);
  reads = 0;
  const built = panelBasisInputs(devices, rec, world.E, { keepConstants: false })!;
  assert.deepEqual(built.slots, [1, 2], 'slot 3 is not connected now');
  assert.equal(reads, 0, 'the table\'s days of slot 3 were read a turn at a time, not in the build');
});

test('★★★ the background build itself gives the worker a macrotask turn between two slot-day reads', async () => {
  const { ctx } = setup();
  const fc = await getDayForecast(ctx.snapshot.devices, ctx.recorder);
  let reads = 0;
  let sinceTurn = 0;
  let most = 0;
  const recorder = { ...ctx.recorder, queryMulti: (...a: Any[]) => { reads++; most = Math.max(most, ++sinceTurn); return (ctx.recorder.queryMulti as Any)(...a); } } as Recorder;
  // As a queued worker message would run: a macrotask of its own, once per turn of the loop while the build runs.
  let running = true;
  const beat = () => { sinceTurn = 0; if (running) setImmediate(beat); };
  setImmediate(beat);
  assert.equal(panelSolarForCards(ctx.snapshot.devices, recorder, fc), null, 'asked for');
  await panelSolarRefreshForTesting();
  running = false;
  assert.equal(reads, 3 * 60, 'every slot-day of a cold build');
  assert.equal(most, 1, 'never two slot-days in one turn');
  assert.ok(panelSolarForCards(ctx.snapshot.devices, recorder, fc), 'and built');
});

test('★★ the constants are fitted once for the display: a rebuild and its prewarm look for no fit days', async () => {
  const { world } = setup();
  const devices = worldDevices({ now: Date.now() });
  let looked = 0; // the first and last slot-percent rows are read only to list the days of a fit
  const rec = { ...world.recorder, queryFirstLast: (sn: string, m: string, a: number, b: number) => { if (/^src\d_pct$/.test(m)) looked++; return world.recorder.queryFirstLast!(sn, m, a, b); } } as Recorder;
  resetPanelBasisMemos();
  const first = panelBasisInputs(devices, rec, world.E, { keepConstants: false })!;
  assert.equal(looked, 3, 'three slots fitted');
  looked = 0;
  await prewarmPanelBasisMemos(devices, rec, world.E, async () => {});
  const again = panelBasisInputs(devices, rec, world.E, { keepConstants: false })!;
  assert.equal(looked, 0, 'the fits are held');
  assert.deepEqual(again.verdict, first.verdict);
  // The night plan's own call does not take them: it fits (and keeps) as before.
  panelBasisInputs(devices, rec, world.E);
  assert.equal(looked, 3);
  // A record that holds the fits (panel-pv-constants.json, on a fresh start): the prewarm reads the table's days only.
  tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'panel-solar-'));
  setPanelBasisConstantsPathForTesting(join(tmp, 'panel-pv-constants.json'));
  resetPanelBasisMemos();
  panelBasisInputs(devices, rec, world.E);
  resetPanelBasisMemos();
  looked = 0;
  let turns = 0;
  await prewarmPanelBasisMemos(devices, rec, world.E, async () => { turns++; });
  assert.equal(looked, 0, 'the kept fits are held');
  assert.equal(turns, 3 * ucTableDays(world.E).length);
});

test('★★★ the walk: null with no daylight hour on the panel\'s reading; the counts the cards print; the first of equal lows', async () => {
  const { world, ctx } = setup();
  const fc = await getDayForecast(ctx.snapshot.devices, ctx.recorder);
  const inputs = panelBasisInputs(ctx.snapshot.devices, ctx.recorder, world.E, { keepConstants: false })!;
  assert.ok(inputs);
  const basis = { asOfDay: world.E, builtAt: 1 };
  const real = panelSolarWalkForTesting(fc, inputs, basis)!;
  assert.ok(real && real.pairCount > 0);
  // No site day with a daylight hour on the panel's reading, or no such hour: not shown, whatever else is fitted.
  assert.equal(panelSolarWalkForTesting(fc, { ...inputs, fieldDaylightDays: [] }, basis), null);
  assert.equal(panelSolarWalkForTesting(fc, { ...inputs, fieldDaylightHoursBySlot: new Map([...inputs.fieldDaylightHoursBySlot.keys()].map((k) => [k, 0])) }, basis), null);
  // The hours the response is fitted on: every slot covers each of them here.
  const whole = inputs.slotMaps.get(`${WORLD_PANEL}#1`)!.size;
  assert.ok(whole >= 30 * 23, `the window's hours (${whole})`);
  assert.deepEqual(real.fit, { usedFullCoverageOnly: true, fullHours: whole, unionHours: whole });
  // Slot 3 read in 40 hours only, too few for a fit on whole hours: fitted on every hour any slot covers, and served
  // as such (the popover then says its hours can read low).
  const short = panelSolarWalkForTesting(fc, {
    ...inputs, slotMaps: new Map([...inputs.slotMaps].map(([k, m]) => [k, k === `${WORLD_PANEL}#3` ? new Map([...m].slice(0, 40)) : m])),
  }, basis)!;
  assert.deepEqual(short.fit, { usedFullCoverageOnly: false, fullHours: 40, unionHours: whole });
  // The counts: the Cores' own hours (whole and partial), the slots with any reading.
  const counted = panelSolarWalkForTesting(fc, {
    ...inputs,
    hourSources: { ...inputs.hourSources, core: 5, 'core-partial': 3 },
    slotMaps: new Map([...inputs.slotMaps].map(([k, m], i) => [k, i === 2 ? new Map<number, number>() : m])),
  }, basis)!;
  assert.equal(counted.coreHours, 8);
  assert.equal(counted.slotsConnected, 3);
  assert.equal(counted.slotsWithReadings, 2);
  assert.equal(counted.panelHours, [...inputs.fieldDaylightHoursBySlot.values()].reduce((a, b) => a + b, 0));
  assert.equal(counted.panelDays, inputs.fieldDaylightDays.length);
  assert.equal(panelSolarWalkForTesting(fc, inputs, { asOfDay: addDaysYmd(world.E, -3), builtAt: 1 })!.basisDaysOld, 3);
  assert.equal(panelSolarWalkForTesting(fc, inputs, { asOfDay: addDaysYmd(world.E, 1), builtAt: 1 })!.basisDaysOld, 0, 'a basis built just after midnight on a forecast from before it');
  // An empty pool under a load above any solar, whatever the hour the test runs: the SoC sits at 0; the low is the
  // FIRST of the equal lows.
  const empty = panelSolarWalkForTesting(fc, inputs, basis, { socWhStart: 0, loadWs: fc.hours.map(() => 50_000) })!;
  assert.ok(empty.hours.every((h) => h.projectedSocPct === 0));
  assert.equal(empty.minProjectedSoc, 0);
  assert.equal(empty.minProjectedSocTs, fc.hours[0].ts);
});

test('★★★ a build whose basis generation moved on writes nothing (and none starts in a superseded flight)', async () => {
  const { world, ctx } = setup();
  let reads = 0;
  let edges = 0; // the first/last reads: the prewarm's and, in a build, the constants' own
  const recorder = { ...ctx.recorder, queryMulti: (...a: Any[]) => { reads++; return (ctx.recorder.queryMulti as Any)(...a); }, queryFirstLast: (...a: Any[]) => { edges++; return (ctx.recorder.queryFirstLast as Any)(...a); } } as Recorder;
  const devices = ctx.snapshot.devices;
  const fc = await getDayForecast(devices, recorder);
  const old = basisGeneration();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  runInBasisGeneration(old, () => panelSolarForCards(devices, recorder, fc, { afterAlarmReports: () => gate }));
  const p = panelSolarRefreshForTesting();
  assert.ok(p, 'a build was asked for');
  advanceBasisGeneration();
  reads = 0;
  edges = 0;
  release();
  await p;
  assert.equal(reads, 3 * 60, 'the closed slot-days were read');
  const dropped = edges;
  assert.equal(panelSolarForCards(devices, recorder, fc), null, 'nothing was written');
  // The build that call asked for runs whole, its slot-days held: the same prewarm, then the basis. The dropped one
  // stopped before the basis (its constants' first/last reads never ran).
  edges = 0;
  await panelSolarRefreshForTesting();
  assert.ok(panelSolarForCards(devices, recorder, fc), 'built on the live generation');
  assert.equal(reads, 3 * 60, 'no slot-day read twice');
  assert.equal(dropped, 3 * 2, 'the prewarm\'s two per slot');
  assert.equal(edges, 2 * dropped, 'the prewarm\'s, then the constants\' own');
  // Asked from inside a superseded flight: no build starts.
  resetForecastCachesForTesting();
  const fc2 = await getDayForecast(devices, recorder);
  runInBasisGeneration(old, () => panelSolarForCards(devices, recorder, fc2));
  assert.equal(panelSolarRefreshForTesting(), null);
});

test('★★ a slot with no reading at all: the checks refuse the basis, and the cards stay as before', async () => {
  // Slot 3's Core meters its own solar to E−31 and the panel holds no row of slot 3 after (it lists it): the
  // night plan's checks have no constants for it and refuse the whole basis, so no day is admitted.
  const { ctx } = setup({
    recorder: (r) => ({
      ...r,
      queryMulti: (sn: string, metrics: string[], a: number, b: number, sec?: number) => {
        const m = r.queryMulti(sn, metrics, a, b, sec);
        if (sn === WORLD_PANEL) for (const k of [...m.keys()]) if (/^src3_/.test(k)) m.set(k, []);
        return m;
      },
    }) as Recorder,
  });
  const { second } = await cardsAfterBuild(ctx);
  assert.equal(second.panelSolar, null);
  assert.equal(second.pvForecastUnavailable, true, 'solar not forecast, as before');
});

test('★★★ tonight\'s verdict is not asked: refused, with days its earlier windows admitted, the basis is still shown', async () => {
  // The vendor's daily solar is missing for the last days: the night plan refuses the panel basis tonight, while the
  // windows that closed before them were judged and passed.
  const now = Date.now();
  const world = buildPanelWorld({ now, startDays: 60, darkFromDays: [31, 31, 31] });
  const vendor = new Map(world.vendor);
  for (const n of [1, 2, 3, 4, 5, 6]) vendor.delete(addDaysYmd(world.E, -n));
  const { ctx } = setup({ vendor });
  const { second } = await cardsAfterBuild(ctx);
  const pf = await buildReport('planningForecast', ctx, { asOfDay: world.E }) as Any;
  assert.equal(pf.planningVerdict.state, 'refused', JSON.stringify(pf.planningVerdict.reason));
  const ps = second.panelSolar as PanelSolarDisplay;
  assert.ok(ps, 'shown on the admitted days');
  assert.equal(ps.panelDays, 24, 'the days its checks admitted, not the 30 of the window');
  assert.deepEqual(ps.hours.map((h) => h.forecastPvW), pf.planningHours.map((h: Any) => h.forecastPvW));
});

/* ── off ─────────────────────────────────────────────────────────────────────────────────────── */

test('★★★ PV history in the window (the restored world): no panel basis, and none is built', async () => {
  const { ctx } = setup({ darkFromDays: [19, 19, 19], startDays: 44 });
  const { first, second } = await cardsAfterBuild(ctx);
  const fc = await buildReport('forecast', ctx) as DayForecast;
  assert.equal(fc.pvForecastUnavailable, false);
  assert.ok((fc.restoredCoreCount ?? 0) > 0, 'the restored basis shows instead');
  assert.equal(first.panelSolar, null);
  assert.equal(second.panelSolar, null);
  assert.equal(panelSolarRefreshForTesting(), null, 'no background build was asked for');
});

test('★★★ a Core returned (read since the add-on started): no panel basis', async () => {
  const { ctx } = setup({ devices: { projected: [true, false, false] } });
  const { second } = await cardsAfterBuild(ctx);
  const fc = await buildReport('forecast', ctx) as DayForecast;
  assert.deepEqual(fc.solarModelSns, [WORLD_CORES[0]]);
  assert.equal(second.panelSolar, null);
  assert.equal(panelSolarRefreshForTesting(), null);
});

test('★★★ two panels: off while another panel lists a connected source, on when it lists none', async () => {
  const two = setup({ devices: { secondPanel: { connected: true } } });
  const a = await cardsAfterBuild(two.ctx);
  assert.equal(a.second.panelSolar, null, 'a connected source on the other panel');
  assert.equal(panelSolarRefreshForTesting(), null);
  resetForecastCachesForTesting(); resetWorkerReportCaches(); resetPanelBasisMemos(); resetReportBasisForTesting();
  const idle = setup({ devices: { secondPanel: { connected: false } } });
  const b = await cardsAfterBuild(idle.ctx);
  assert.ok(b.second.panelSolar, 'the other panel lists no connected source');
});

test('★★ the gate reads only a forecast this worker built, with the house panel', async () => {
  const { ctx } = setup();
  const fc = await getDayForecast(ctx.snapshot.devices, ctx.recorder);
  assert.equal(panelSolarWanted(ctx.snapshot.devices, fc), true, 'the real state');
  // A copy (an older payload, a hand-built object): its build inputs are not this worker's.
  assert.equal(panelSolarWanted(ctx.snapshot.devices, { ...fc }), false);
  assert.equal(panelSolarForCards(ctx.snapshot.devices, ctx.recorder, { ...fc }), null);
  // Each clause alone.
  assert.equal(panelSolarWanted(ctx.snapshot.devices, Object.assign(Object.create(null), fc)), false);
  const devNoPanel = { ...ctx.snapshot.devices };
  delete devNoPanel[WORLD_PANEL];
  assert.equal(panelSolarWanted(devNoPanel, fc), false, 'no house panel');
  const real = fc.pvForecastUnavailable;
  try {
    (fc as Any).pvForecastUnavailable = false;
    assert.equal(panelSolarWanted(ctx.snapshot.devices, fc), false, 'PV in the window');
    (fc as Any).pvForecastUnavailable = true;
    (fc as Any).solarModelSns = [WORLD_CORES[0]];
    assert.equal(panelSolarWanted(ctx.snapshot.devices, fc), false, 'a Core counted');
    (fc as Any).solarModelSns = undefined;
    assert.equal(panelSolarWanted(ctx.snapshot.devices, fc), false, 'no Core list (not known)');
  } finally {
    (fc as Any).pvForecastUnavailable = real;
    (fc as Any).solarModelSns = [];
  }
  assert.equal(panelSolarWanted(ctx.snapshot.devices, fc), true);
});

test('★★ no panel day admitted (the vendor\'s daily solar missing): null', async () => {
  const { ctx } = setup({ vendor: new Map() });
  const { second } = await cardsAfterBuild(ctx);
  assert.equal(second.panelSolar, null);
});

test('★★ no (GHI, PV) pair to fit: null', async () => {
  const { world, ctx } = setup({
    recorder: (r) => ({ ...r, query: (sn: string, m: string, a: number, b: number, sec?: number) => (sn === 'weather' ? [] : r.query(sn, m, a, b, sec)) }) as Recorder,
  });
  // No GHI history and no weather hour before now: nothing pairs with the panel's readings.
  const now = Date.now();
  const wx = world.weather(now);
  setWeatherCacheForTesting({ ...wx, hours: wx.hours.filter((h: Any) => h.ts >= now) } as Any);
  const { second } = await cardsAfterBuild(ctx);
  assert.equal(second.panelSolar, null);
});

/* ── freshness ───────────────────────────────────────────────────────────────────────────────── */

for (const [name, panel] of [
  ['replayed (contentStaleSinceMs set)', { contentStaleSinceMs: Date.now() - 60_000 }],
  ['offline', { online: false }],
  ['an old reading', { lastQuotaAtMs: Date.now() - 3_600_000 }],
] as const) {
  test(`★★★ the panel's reading ${name}: no basis is built from it`, async () => {
    const { ctx } = setup({ devices: { panel } });
    const { first, second } = await cardsAfterBuild(ctx);
    assert.equal(first.panelSolar, null);
    assert.equal(second.panelSolar, null);
    assert.equal(panelSolarRefreshForTesting(), null, 'no build was asked for');
  });
}

test('★★★ a built basis is served while the panel is not fresh, with its own build time, and rebuilt once fresh and old', async () => {
  const { ctx } = setup();
  const { second } = await cardsAfterBuild(ctx);
  const built = (second.panelSolar as PanelSolarDisplay).basisBuiltAt;
  const realNow = Date.now;
  try {
    const later = realNow() + PANEL_SOLAR_BASIS_TTL_MS + 60_000;
    Date.now = () => later;
    // Past the basis's age (and the forecast's, so a new one is built) but the panel's reading is old: no rebuild,
    // the last basis served on the new forecast.
    const stale = { ...ctx, snapshot: { generatedAt: later, devices: worldDevices({ now: later, panel: { lastQuotaAtMs: later - 3_600_000 } }) } };
    setWeatherCacheForTesting(buildPanelWorld({ now: later, startDays: 60, darkFromDays: [31, 31, 31] }).weather(later) as Any);
    const s1 = await cards(stale) as Any;
    assert.equal(panelSolarRefreshForTesting(), null, 'no build on a stale reading');
    assert.ok(s1.panelSolar, 'the last basis is served');
    assert.equal(s1.panelSolar.basisBuiltAt, built, 'with its own build time');
    assert.equal(s1.panelSolar.forecastTs, s1.generatedAt, 'walked on the new forecast');
    // Fresh and past the age: rebuilt behind the answer.
    const fresh = { ...ctx, snapshot: { generatedAt: later, devices: worldDevices({ now: later }) } };
    const f1 = await cards(fresh) as Any;
    assert.equal(f1.panelSolar.basisBuiltAt, built, 'served the last until the new one lands');
    assert.ok(panelSolarRefreshForTesting(), 'a build was asked for');
    await panelSolarRefreshForTesting();
    const f2 = await cards(fresh) as Any;
    assert.equal(f2.panelSolar.basisBuiltAt, later, 'the new basis');
    assert.equal(f2.panelSolar.basisDaysOld, 0);
    // Two days on with the panel offline since: the last basis, and the cards are told how old its day is.
    const days2 = later + 2 * 86_400_000;
    Date.now = () => days2;
    const gone = { ...ctx, snapshot: { generatedAt: days2, devices: worldDevices({ now: days2, panel: { online: false } }) } };
    const g = await cards(gone) as Any;
    assert.equal(g.panelSolar.forecastTs, days2, 'a new forecast');
    assert.equal(g.panelSolar.basisBuiltAt, later);
    assert.equal(g.panelSolar.asOfDay, f2.panelSolar.asOfDay);
    assert.equal(g.panelSolar.basisDaysOld, 2);
  } finally {
    Date.now = realNow;
  }
});

test('★★ a new site day rebuilds the basis on a fresh reading, even within its age', async () => {
  const realNow = Date.now;
  // Ten minutes before the next site midnight, then ten minutes after it.
  const midnight = siteDayStartMs(addDaysYmd(siteYmd(realNow()), 1));
  try {
    Date.now = () => midnight - 600_000;
    const { ctx } = setup();
    await cardsAfterBuild(ctx);
    assert.equal(panelSolarRefreshForTesting(), null);
    Date.now = () => midnight + 600_000;
    const next = { ...ctx, snapshot: { generatedAt: Date.now(), devices: worldDevices({ now: Date.now() }) } };
    await cards(next);
    assert.ok(panelSolarRefreshForTesting(), 'a build for the new day');
  } finally {
    Date.now = realNow;
  }
});

test('★★★ a panel reading that grows too old while the background build waits: nothing is built', async () => {
  const { ctx } = setup();
  const fc = await getDayForecast(ctx.snapshot.devices, ctx.recorder);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  assert.equal(panelSolarForCards(ctx.snapshot.devices, ctx.recorder, fc, { afterAlarmReports: () => gate }), null);
  const p = panelSolarRefreshForTesting();
  assert.ok(p, 'a build was asked for on a fresh reading');
  // The build judges the reading it was asked with again: an hour on, it is old. (A later snapshot is a new object in
  // the worker, so a replay that begins during the wait is not seen here.)
  const realNow = Date.now;
  const later = realNow() + 3_600_000;
  try {
    Date.now = () => later;
    release();
    await p;
  } finally {
    Date.now = realNow;
  }
  assert.equal(panelSolarForCards(ctx.snapshot.devices, ctx.recorder, fc, { afterAlarmReports: () => new Promise<void>((r) => setImmediate(r)) }), null, 'nothing was built');
});

test('★★★ the background build reads nothing until the alarm-path reports have settled', async () => {
  const { ctx } = setup();
  let reads = 0;
  const recorder = { ...ctx.recorder, queryMulti: (...a: Any[]) => { reads++; return (ctx.recorder.queryMulti as Any)(...a); } } as Recorder;
  const fc = await getDayForecast(ctx.snapshot.devices, recorder);
  reads = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  assert.equal(panelSolarForCards(ctx.snapshot.devices, recorder, fc, { afterAlarmReports: () => gate }), null);
  const p = panelSolarRefreshForTesting();
  assert.ok(p);
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
  assert.equal(reads, 0, 'no slot read while an alarm report is in flight');
  release();
  await p;
  assert.ok(reads > 0, 'read once they settled');
  assert.ok(panelSolarForCards(ctx.snapshot.devices, recorder, fc), 'and built');
  // The report passes the worker's own wait (reports.ts afterAlarmReports).
  assert.match(readFileSync(resolve(SRC, 'reports.ts'), 'utf8'),
    /const panelSolar = alarm\.panel \? null : panelSolarForCards\(devicesOf\(ctx\), ctx\.recorder, fc, \{ log: ctx\.log, afterAlarmReports \}\);/);
});

test('★★ within its age, a fresh panel does not rebuild the basis', async () => {
  assert.equal(PANEL_SOLAR_BASIS_TTL_MS, 30 * 60_000, 'the age the reference docs give');
  const { ctx } = setup();
  await cardsAfterBuild(ctx);
  await cards(ctx);
  assert.equal(panelSolarRefreshForTesting(), null);
});

/** The device map with Core 3 listed on slot 4 (the same Cores, so the same report basis: no cache reset). */
function core3OnSlot4(now: number, panel?: Any): Any {
  const d = worldDevices({ now, panel });
  d[WORLD_PANEL].projection.sources = d[WORLD_PANEL].projection.sources.map((x: Any) => (x.slot === 3 ? { ...x, slot: 4 } : x));
  return d;
}

test('★★★ a fresh listing of other slots is not served the old basis, and a new one is asked for', async () => {
  const { ctx } = setup();
  const { second } = await cardsAfterBuild(ctx);
  assert.equal(second.panelSolar.slotsConnected, 3);
  const built = second.panelSolar.basisBuiltAt;
  // Not fresh: the listing is not trusted, and the last basis is served.
  const stale = { ...ctx, snapshot: { ...ctx.snapshot, devices: core3OnSlot4(Date.now(), { online: false }) } };
  const s = await cards(stale) as Any;
  assert.equal(s.panelSolar?.basisBuiltAt, built, 'a stale listing: the last basis');
  assert.equal(panelSolarRefreshForTesting(), null);
  // Fresh: the basis lists slots 1–3 as they were, so it is not served.
  const moved = { ...ctx, snapshot: { ...ctx.snapshot, devices: core3OnSlot4(Date.now()) } };
  const a = await cards(moved) as Any;
  assert.equal(a.panelSolar, null, 'the old basis describes slot 3');
  assert.ok(panelSolarRefreshForTesting(), 'a build for the new listing');
});

/* ── the build: after the alarm path, never blocking it, errors contained ───────────────────── */

test('★★★ the build waits for the alarm-path reports in flight', async () => {
  const { ctx } = setup();
  let runwayDone = false;
  const runway = buildReport('runway', ctx).then(() => { runwayDone = true; });
  await afterAlarmReports();
  assert.equal(runwayDone, true, 'the runway in flight settled first');
  await runway;
  // With none in flight it still gives queued macrotasks (the worker's messages) a turn before the build's first read.
  let turned = false;
  setImmediate(() => { turned = true; });
  await afterAlarmReports();
  assert.equal(turned, true, 'a macrotask queued before the ask ran first');
  // Held in flight: each alarm-path report (as its flight key is written), then a report off the path.
  const flights = reportFlightsForTesting();
  const turns = async (n: number) => { for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r)); };
  for (const name of ALARM_PATH_REPORTS) {
    let release!: () => void;
    const held = flights.run(`${name} @PANEXXX00XXX0001 #7`, () => new Promise<void>((r) => { release = r; }));
    let done = false;
    const waited = afterAlarmReports().then(() => { done = true; });
    await turns(10);
    assert.equal(done, false, `waits for ${name}`);
    release();
    await held;
    await waited;
    assert.equal(done, true, `and resolves once ${name} settled`);
  }
  // One that fails while a second is in flight: the failure neither ends the wait nor fails it.
  let fail!: (e: Error) => void;
  let releaseSecond!: () => void;
  const failing = flights.run('forecast @PANEXXX00XXX0001 #8', () => new Promise<void>((_r, rej) => { fail = rej; }));
  const second = flights.run('runway @PANEXXX00XXX0001 #8', () => new Promise<void>((r) => { releaseSecond = r; }));
  let settled = false;
  const both = afterAlarmReports().then(() => { settled = true; });
  await turns(10);
  fail(new Error('a report failed'));
  await assert.rejects(failing);
  await turns(10);
  assert.equal(settled, false, 'still waits for the second');
  releaseSecond();
  await second;
  await both;
  assert.equal(settled, true, 'and resolves, the failure contained');
  let releaseOther!: () => void;
  const other = flights.run('multiDayForecast {"days":3} @PANEXXX00XXX0001 #7', () => new Promise<void>((r) => { releaseOther = r; }));
  const raced = await Promise.race([afterAlarmReports().then(() => 'resolved'), turns(50).then(() => 'still waiting')]);
  assert.equal(raced, 'resolved', 'a report off the alarm path is not waited for');
  releaseOther();
  await other;
  // The names: every alert feed the alarm monitor reads, and the runway.
  for (const f of DEVICE_MAP_ALERT_FEEDS) assert.ok(ALARM_PATH_REPORTS.includes(f), f);
  assert.ok(ALARM_PATH_REPORTS.includes('runway'));
  assert.ok(!ALARM_PATH_REPORTS.includes('forecastCards'));
  assert.equal(flightReportName('runway @basis #1'), 'runway');
  assert.equal(flightReportName('multiDayForecast {"days":3} @basis #1'), 'multiDayForecast');
  // Last in the self-warm list.
  assert.equal(WARM_REPORTS[WARM_REPORTS.length - 1], 'forecastCards');
});

test('★★★ the cards answer before the basis is built (the build is behind the answer)', async () => {
  const { ctx } = setup();
  let built = false;
  const first = await cards(ctx) as Any;
  const p = panelSolarRefreshForTesting();
  assert.ok(p, 'a build was asked for');
  await cards(ctx);
  assert.equal(panelSolarRefreshForTesting(), p, 'one build at a time: a second ask joins it');
  void p!.then(() => { built = true; });
  assert.equal(built, false, 'answered while the build runs');
  assert.equal(first.panelSolar, null);
  await p;
  assert.equal(built, true);
});

test('★★ an error in the background build: null, the forecast served, a log line naming no serial', async () => {
  const { ctx, logs } = setup({
    recorder: (r) => ({ ...r, bridgeLedger: () => { throw new Error(`boom ${WORLD_PANEL}`); }, queryMulti: () => { throw new Error(`boom ${WORLD_PANEL}`); } }) as Recorder,
  });
  const { first, second } = await cardsAfterBuild(ctx);
  assert.equal(first.panelSolar, null);
  assert.equal(second.panelSolar, null);
  assert.ok(Array.isArray(second.hours), 'the forecast itself is served');
  const line = logs.find((l) => /panel solar display/.test(l));
  assert.ok(line, 'a log line');
  assert.ok(!line!.includes('PANEXXX') && !line!.includes('COREXXX'), line);
});

test('★★ an error in the walk: null and a log line naming no serial', async () => {
  const { ctx } = setup();
  const fc = await getDayForecast(ctx.snapshot.devices, ctx.recorder);
  const logs: string[] = [];
  const devices = { ...ctx.snapshot.devices };
  const panel = { ...devices[WORLD_PANEL], projection: { ...devices[WORLD_PANEL].projection } };
  Object.defineProperty(panel.projection, 'sources', { get() { throw new TypeError(`bad ${WORLD_PANEL}`); } });
  devices[WORLD_PANEL] = panel;
  assert.equal(panelSolarForCards(devices, ctx.recorder, fc, { log: (m) => logs.push(m) }), null);
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes('PANEXXX'), logs[0]);
  // Throttled: the same error on the next report adds no line.
  assert.equal(panelSolarForCards(devices, ctx.recorder, fc, { log: (m) => logs.push(m) }), null);
  assert.equal(logs.length, 1, 'one line per throttle window');
});

/* ── nothing kept ────────────────────────────────────────────────────────────────────────────── */

test('★★★ the display never writes panel-pv-constants.json, and the night plan still keeps its fit after it', async () => {
  tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'panel-solar-'));
  const file = join(tmp, 'panel-pv-constants.json');
  setPanelBasisConstantsPathForTesting(file);
  const { world, ctx } = setup();
  const { second } = await cardsAfterBuild(ctx);
  assert.ok(second.panelSolar, 'the display was built (its constants fitted)');
  assert.equal(existsSync(file), false, 'nothing written by the display');
  assert.deepEqual(readdirSync(tmp), []);
  // The night plan's own call fits and keeps them, as before (the display memoised no fit it did not keep).
  await buildReport('planningForecast', ctx, { asOfDay: world.E });
  assert.equal(existsSync(file), true, 'kept by the night plan');
  assert.ok(Object.keys(JSON.parse(readFileSync(file, 'utf8')).fits).length > 0);
});

/* ── who reads it ────────────────────────────────────────────────────────────────────────────── */

const read = (rel: string) => readFileSync(resolve(SRC, rel), 'utf8');
function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...srcFiles(p));
    else if (/\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

test("★★★ only GET /api/forecast reads 'forecastCards'; the alarms and the publishers read 'alarmForecast', the planning readers 'forecast'", () => {
  const hits: string[] = [];
  for (const f of srcFiles(SRC)) {
    const t = readFileSync(f, 'utf8');
    for (const m of t.matchAll(/report[^(]*\(\s*'forecastCards'/g)) hits.push(`${f.slice(SRC.length + 1)}@${m.index}`);
  }
  assert.equal(hits.length, 1, hits.join(', '));
  assert.match(hits[0], /^index\.ts@/);
  const idx = read('index.ts');
  const at = idx.indexOf("app.get('/api/forecast',");
  assert.ok(at >= 0);
  const handler = idx.slice(at, idx.indexOf('\n});', at));
  assert.match(handler, /report<.*>\('forecastCards'\)/, 'the route reads forecastCards');
  assert.doesNotMatch(handler, /'forecast'\)/, 'with no fallback to the forecast report (no second wait)');
  // v1.220.0 — the alarm monitor and the publishers read 'alarmForecast' (alarmSolarBasis.test.ts drives what it holds): a
  // read left on 'forecast' would alarm on one series and publish the other. The night plan, the archive, the backtest and
  // the debug page keep 'forecast'.
  const code = (rel: string): string => read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  for (const [rel, n] of [['alertMonitor.ts', 1], ['mqttDiscovery.ts', 1], ['console/dataProvider.ts', 1], ['index.ts', 2]] as Array<[string, number]>) {
    assert.equal([...code(rel).matchAll(/'alarmForecast'/g)].length, n, rel);
  }
  assert.doesNotMatch(code('alertMonitor.ts'), /report\('forecast'\)/);
  assert.doesNotMatch(code('mqttDiscovery.ts'), /'forecast',/);
  assert.doesNotMatch(code('console/dataProvider.ts'), /report\('forecast'\)/);
  for (const route of ["app.get('/api/calendar.ics'", "app.get('/api/ha-state'"]) {
    const i = idx.indexOf(route);
    assert.ok(i >= 0, route);
    assert.match(idx.slice(i, idx.indexOf('\n});', i)), /analytics\.report\('alarmForecast'\)/, route);
  }
});

test('★★★ no alarm, alert, publisher or night-plan path names the panel display basis', () => {
  // panelBasisInputs.ts builds the basis; what it hands out is the same for every reader.
  const allowed = new Set(['analytics.ts', 'analytics/panelBasisInputs.ts', 'reports.ts', 'index.ts']);
  const offenders: string[] = [];
  for (const f of srcFiles(SRC)) {
    const rel = f.slice(SRC.length + 1);
    if (allowed.has(rel)) continue;
    if (/panelSolar|PanelSolar|forecastCards/.test(readFileSync(f, 'utf8'))) offenders.push(rel);
  }
  assert.deepEqual(offenders, []);
  // In analytics.ts: the alarm builders and forecastDayAlerts never call it.
  const a = read('analytics.ts');
  const body = (name: string): string => {
    const i = a.search(new RegExp(`^(export )?(async )?function ${name}\\b`, 'm'));
    assert.ok(i >= 0, name);
    const end = a.indexOf('\n}\n', i);
    assert.ok(end > i, name);
    return a.slice(i, end);
  };
  for (const fn of ['computeRunway', 'computeDayForecastUncached', 'forecastDayAlerts', 'getPlanningForecast', 'planningDayForecast']) {
    assert.doesNotMatch(body(fn), /panelSolar|PanelSolar|forecastCards/, fn);
  }
  // In reports.ts, only the forecastCards builder calls it.
  const r = read('reports.ts');
  assert.equal([...r.matchAll(/panelSolarForCards\(/g)].length, 1);
});

/* ── the dip alert's wording: what the projection counts, and no cause ───────────────────────── */

const dipOf = (df: DayForecast): Any => forecastDayAlerts(df).find((a) => a.id === 'forecast-soc-dip');
const factOf = (alert: Any, label: string): string | undefined => (alert.facts ?? []).find((f: Any) => f.label === label)?.value;
/** The explanation with solar counted, whole: the solar, whose it is, and the average cloud cover when there is one. */
const counts = (df: DayForecast, cloud: string): string =>
  ` — below the ${df.reserveSoc}% reserve. The projection counts ~${(df.forecastPvWhNext24 / 1000).toFixed(1)} kWh of solar over the next 24 h, from the panel-wired Cores the add-on has read since it started.${cloud}`;
const FACTS = ['Projected low SoC', 'Reserve floor', 'Hours below reserve (islanded)', 'Expected at', 'Solar counted (runway alarm basis)', 'Avg cloud cover', 'History depth'];
/** The world's weather with this cloud cover in every hour. */
const cloudy = (world: Setup['world'], pct: number): Any => {
  const wx = world.weather(Date.now());
  return { ...wx, hours: wx.hours.map((h: Any) => ({ ...h, cloudCoverPct: pct })) };
};

test('★★ forecast-soc-dip with no Core counted: no cloud explanation, the counted solar labelled', async () => {
  const { ctx } = setup();
  const fc = await getDayForecast(ctx.snapshot.devices, ctx.recorder);
  const df = { ...fc, minProjectedSoc: 5, minProjectedSocTs: fc.hours[10].ts, reserveSoc: 16 } as DayForecast;
  const dip = dipOf(df);
  assert.ok(dip);
  assert.doesNotMatch(dip.detail, /cloud|clear sky|Sunny/i, dip.detail);
  assert.match(dip.detail, /counts no solar from Cores the add-on has not read since it started/);
  assert.deepEqual(dip.facts.map((f: Any) => f.label), FACTS);
  assert.equal(factOf(dip, 'Solar counted (runway alarm basis)'), '0.0 kWh');
  // A Core counted with solar on record: how much, whose, and the cloud cover.
  const solar = { ...df, typicalPvWhPerDay: 15_000, forecastPvWhNext24: 16_500, hours: df.hours.map((h) => ({ ...h, cloudCoverPct: 80 })) };
  const counted = dipOf({ ...solar, solarModelSns: [WORLD_CORES[0]] } as DayForecast);
  assert.ok(counted.detail.endsWith(' The projection counts ~16.5 kWh of solar over the next 24 h, from the panel-wired Cores the add-on has read since it started. Forecast cloud cover averages ~80%.'), counted.detail);
  assert.deepEqual(counted.facts.map((f: Any) => f.label), FACTS);
  // An older forecast without the list: not taken as one that counts no Core.
  const older = dipOf({ ...solar, solarModelSns: undefined } as DayForecast);
  assert.equal(older.detail, counted.detail);
  // The severity and the title are untouched.
  assert.equal(dip.severity, counted.severity);
  assert.equal(dip.title, counted.title);
});

test('★★★ forecast-soc-dip with a Core back and no solar of its own in the window: no cloud explanation, whatever the other Cores hold', async () => {
  // Core 1 is read again after 31 days dark. Its records are out of the window: the alarm series counts no solar. In the
  // second world the other Cores' own records are in it, so pvForecastUnavailable is false there.
  for (const [dark, unavailable] of [[[31, 31, 31], true], [[31, 19, 19], false]] as Array<[number[], boolean]>) {
    resetForecastCachesForTesting();
    const { world, ctx } = setup({ darkFromDays: dark, devices: { projected: [true, false, false] } });
    setWeatherCacheForTesting(cloudy(world, 80));
    const fc = await getDayForecast(ctx.snapshot.devices, ctx.recorder);
    assert.deepEqual(fc.solarModelSns, [WORLD_CORES[0]]);
    assert.equal(fc.pvForecastUnavailable, unavailable);
    const dip = dipOf(fc);
    assert.ok(dip, 'the dip is projected');
    assert.match(dip.detail, / The projection counts no solar: the Cores it counts had no solar production on record in the 30 days before it was built\. The dip follows from the projected load and the battery's starting point\.$/);
    assert.doesNotMatch(dip.detail, /cloud|clear|has read no panel-wired Core/i);
    assert.equal(factOf(dip, 'Solar counted (runway alarm basis)'), '0.0 kWh');
    assert.deepEqual(dip.facts.map((f: Any) => f.label), FACTS);
  }
});

/** Core 1 back after 31 days dark, with one hour of its own PV on record: yesterday noon, 2.5 kW. */
const backOneHour = (r: Recorder): Recorder => {
  const noon = siteDayStartMs(addDaysYmd(siteYmd(Date.now()), -1)) + 12 * 3_600_000;
  const rows = Array.from({ length: 12 }, (_, i) => ({ ts: noon + i * 300_000, value: 2500 }));
  const own = (sn: string, m: string, a: number, b: number) => (sn === WORLD_CORES[0] && m === 'pv_total' ? rows.filter((p) => p.ts >= a && p.ts <= b) : null);
  return {
    ...r,
    query: (sn: string, m: string, a: number, b: number, sec?: number) => own(sn, m, a, b) ?? r.query(sn, m, a, b, sec),
    queryMulti: (sn: string, ms: string[], a: number, b: number, sec?: number) => new Map([...r.queryMulti(sn, ms, a, b, sec)].map(([m, pts]) => [m, own(sn, m, a, b) ?? pts])),
  } as Recorder;
};

test('★★★ forecast-soc-dip with a Core just back, or one of three counted: the solar counted and whose it is, no cause and no clear-sky figure, at any cloud cover', async () => {
  for (const [name, o] of [
    ['a Core back with one recorded hour', { devices: { projected: [true, false, false] }, recorder: backOneHour }],
    ['one of three Cores counted', { darkFromDays: [null, 12, 12], devices: { projected: [true, false, false] } }],
  ] as Array<[string, Parameters<typeof setup>[0]]>) {
    for (const pct of [20, 40, 80]) {
      resetForecastCachesForTesting();
      const { world, ctx } = setup(o);
      setWeatherCacheForTesting(cloudy(world, pct));
      const fc = await getDayForecast(ctx.snapshot.devices, ctx.recorder);
      assert.deepEqual(fc.solarModelSns, [WORLD_CORES[0]]);
      assert.ok(fc.forecastPvWhNext24 > 500, `${name}: some solar counted (${fc.forecastPvWhNext24} Wh)`);
      const df = { ...fc, minProjectedSoc: 5, minProjectedSocTs: fc.hours[10].ts } as DayForecast;
      const dip = dipOf(df);
      assert.ok(dip.detail.endsWith(counts(df, ` Forecast cloud cover averages ~${pct}%.`)), `${name}, ${pct}%: ${dip.detail}`);
      assert.deepEqual(dip.facts.map((f: Any) => f.label), FACTS, `${name}, ${pct}%`);
      assert.equal(factOf(dip, 'Avg cloud cover'), `${pct}%`);
    }
  }
});

test('★★★ the alerts\' cloud cover is averaged over the hours that have one; with none it is not known, never 0%', async () => {
  const { world, ctx } = setup({ darkFromDays: [null, 12, 12], devices: { projected: [true, false, false] } });
  const wx = cloudy(world, 80);
  // No weather on hand: no cloud figure in the words, and the fact says so.
  setWeatherCacheForTesting({ ...wx, hours: [] });
  const none = { ...await getDayForecast(ctx.snapshot.devices, ctx.recorder), minProjectedSoc: 5, minProjectedSocTs: Date.now() } as DayForecast;
  assert.equal(none.hasWeather, false);
  assert.ok(none.forecastPvWhNext24 > 0);
  assert.ok(dipOf(none).detail.endsWith(counts(none, '')), dipOf(none).detail);
  assert.equal(factOf(dipOf(none), 'Avg cloud cover'), 'not known');
  // A weather forecast that ends within the 24 hours: the hours it covers, not the others as 0%.
  resetForecastCachesForTesting();
  const until = Date.now() + 6 * 3_600_000;
  setWeatherCacheForTesting({ ...wx, hours: wx.hours.filter((h: Any) => h.ts < until) });
  const part = { ...await getDayForecast(ctx.snapshot.devices, ctx.recorder), minProjectedSoc: 5, minProjectedSocTs: Date.now() } as DayForecast;
  const covered = part.hours.filter((h) => h.cloudCoverPct != null).length;
  assert.ok(covered > 0 && covered < 12, `${covered} hours covered`);
  assert.ok(dipOf(part).detail.endsWith(counts(part, ' Forecast cloud cover averages ~80%.')), dipOf(part).detail);
  assert.equal(factOf(dipOf(part), 'Avg cloud cover'), '80%');
  // The low-solar alert reads the same average, in its explanation and in its fact.
  for (const [pct, why] of [
    [75, 'Cloud cover ~75% (vs typical ~30%) is the dominant driver — this is weather, not equipment.'],
    [50, 'Cloud cover ~50% explains most of the gap. Some shortfall (~30 pp) is unaccounted-for — check the soiling estimate.'],
    [20, 'Cloud cover is modest (~20%); the shortfall is unexpected. Check for soiling, shading, or under-performing MPPT strings.'],
  ] as Array<[number, string]>) {
    const hours = part.hours.map((h) => ({ ...h, cloudCoverPct: h.cloudCoverPct == null ? null : pct }));
    const low: Any = forecastDayAlerts({ ...part, hours, forecastPvWhNext24: 0.4 * part.typicalPvWhPerDay * (part.pvBiasFactor ?? 1) }).find((a) => a.id === 'forecast-low-solar');
    assert.ok(low?.detail.endsWith(`. ${why}`), low?.detail);
    assert.equal(factOf(low, 'Avg cloud cover'), `${pct}%`);
  }
});
