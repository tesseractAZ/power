/**
 * v1.220.0 — the ALARM BASIS (analytics.ts alarmDayForecast, the 'alarmForecast' report): the off-grid runway, the projected low, the
 * alerts read off them and Home Assistant's forecast sensors count the solar the panel measured, for a Core the add-on cannot read.
 *
 * On the synthetic plant of test/helpers/panelBasisWorld.ts (real clock, in process), through the reports the alarms are served:
 *  - every Core dark: the series is the night plan's own panel basis, the runway is walked with it, and every figure
 *    shown or published is that one series;
 *  - every Core read and recording: nothing changes, to the byte;
 *  - each safety rule of the section's header, both ways: a refused check, one with too little evidence, a basis too old, a
 *    slot the panel no longer lists or lists with another Core, a Core out of the backup pool, another panel, no fresh reading;
 *  - the wait for the first basis: what is withheld, what rejects, what still sounds, and that it ends;
 *  - the day forecast the night plan reads is never changed.
 * Serials are placeholders.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPanelWorld, worldDevices, WORLD_CAP, WORLD_CORES, WORLD_PANEL } from './helpers/panelBasisWorld.js';
import {
  resetForecastCachesForTesting, resetWorkerReportCaches, resetWorkerSampleCaches, resetRunwayCache, resetForecastAlertsCache,
  panelSolarRefreshForTesting, forecastDayAlerts, alarmDayForecast, alarmSolarPending, alarmSolarWhyText, alarmSolarSourceText,
  computeRunway, getDayForecast, ALARM_BASIS_MAX_AGE_DAYS, PANEL_BASIS_WAIT_MAX_MS, PANEL_BASIS_PENDING_MESSAGE, PANEL_SOLAR_BASIS_TTL_MS,
  type AlarmSolar, type AlarmSolarWhy, type DayForecast, type RunwayProjection,
} from '../src/analytics.js';
import {
  setPanelBasisConstantsPathForTesting, setPanelBasisMembershipForTesting, setPanelBasisSunForTesting,
  setPanelBasisVendorForTesting, resetPanelBasisMemos, panelBasisInputs, panelBasisForSlots,
} from '../src/analytics/panelBasisInputs.js';
import { panelSlotsAccepted, upperCheck, UC_NEWEST_MAX_AGE_DAYS, type UcReason } from '../src/panelPvBasis.js';
import { setWeatherCacheForTesting } from '../src/weather.js';
import { buildReport, resetReportBasisForTesting, ALARM_PATH_REPORTS, WARM_REPORTS } from '../src/reports.js';
import { REPORT_CACHE_TTL_OVERRIDES_MS } from '../src/analyticsClient.js';
import { publishReadiness, withholdUnready } from '../src/publishReadiness.js';
import { buildCalendarIcs } from '../src/calendar.js';
import { createRunwayAlarm } from '../src/runwayAlarm.js';
import { addDaysYmd, siteDayStartMs, siteYmd } from '../src/siteTime.js';
import type { Recorder } from '../src/recorder.js';

type Any = any;
const H = 3_600_000;
const DAY = 24 * H;

interface Setup { world: ReturnType<typeof buildPanelWorld>; ctx: Any; logs: string[]; panel: Any }

function setup(o: {
  now?: number;
  darkFromDays?: Array<number | null>;
  startDays?: number;
  devices?: Omit<Parameters<typeof worldDevices>[0], 'now'>;
  recorder?: (r: Recorder, w: ReturnType<typeof buildPanelWorld>) => Recorder;
  vendor?: Map<string, number>;
  sources?: (s: Any[]) => Any[];
  poolWh?: number | null;
} = {}): Setup {
  const now = o.now ?? Date.now();
  const world = buildPanelWorld({ now, startDays: o.startDays ?? 60, darkFromDays: o.darkFromDays ?? [31, 31, 31] });
  setPanelBasisMembershipForTesting(world.membership);
  setPanelBasisVendorForTesting(o.vendor ?? world.vendor);
  setPanelBasisSunForTesting(world.sun);
  setWeatherCacheForTesting(world.weather(now) as Any);
  const logs: string[] = [];
  const devices = worldDevices({ now, ...(o.devices ?? {}) });
  const panel = devices[WORLD_PANEL];
  if (o.sources) panel.projection.sources = o.sources(panel.projection.sources);
  if (o.poolWh !== undefined) panel.projection.backupFullCapWh = o.poolWh;
  const recorder = o.recorder ? o.recorder(world.recorder, world) : world.recorder;
  return { world, ctx: { recorder, snapshot: { generatedAt: now, devices }, log: (m: string) => { logs.push(m); } }, logs, panel };
}

/** Ask once, let the background build settle, ask again. */
async function settled(ctx: Any): Promise<DayForecast> {
  await buildReport('alarmForecast', ctx);
  await panelSolarRefreshForTesting();
  return await buildReport('alarmForecast', ctx) as DayForecast;
}
const why = (f: { alarmSolar?: AlarmSolar }): AlarmSolarWhy | null => f.alarmSolar!.why;
/** The alarm-facing fields of a forecast. */
const series = (f: DayForecast) => ({
  hours: f.hours, next24: f.forecastPvWhNext24, typ: f.typicalPvWhPerDay, curve: f.typicalPvCurveWhPerHour,
  low: f.minProjectedSoc, lowTs: f.minProjectedSocTs, bias: f.pvBiasFactor, ceil: f.pvCeilingW,
});
/** Shift the clock the analytics module reads by `ms` for the length of `fn`. */
async function at<T>(ms: number, fn: () => Promise<T> | T): Promise<T> {
  const real = Date.now;
  Date.now = () => real() + ms;
  try { return await fn(); } finally { Date.now = real; }
}

let tmp: string | null = null;
beforeEach(() => {
  resetForecastCachesForTesting();
  resetWorkerReportCaches();
  resetWorkerSampleCaches();
  resetPanelBasisMemos();
  resetForecastCachesForTesting();
  resetRunwayCache();
  resetForecastAlertsCache();
  resetReportBasisForTesting();
  setPanelBasisConstantsPathForTesting(null);
});
afterEach(async () => {
  // Bounded: a test that failed while a build was held behind a promise it never released must fail, not hang the file
  // (the runner here has no per-test timeout).
  await Promise.race([panelSolarRefreshForTesting(), new Promise<void>((r) => { setTimeout(r, 10_000).unref(); })]);
  setPanelBasisMembershipForTesting(undefined);
  setPanelBasisVendorForTesting(undefined);
  setPanelBasisSunForTesting(undefined);
  setPanelBasisConstantsPathForTesting(undefined);
  setWeatherCacheForTesting(null as Any);
  if (tmp) { rmSync(tmp, { recursive: true, force: true }); tmp = null; }
});

/* ── every Core dark ─────────────────────────────────────────────────────────────────────────── */

test('★★★ every Core dark: the alarm series is the panel basis, hour for hour the night plan\'s, and every shown figure is that series', async () => {
  const { ctx, world } = setup();
  const f = await settled(ctx);
  const raw = await buildReport('forecast', ctx) as DayForecast;
  assert.equal(raw.forecastPvWhNext24, 0, 'the Cores\' own series counts no solar');
  assert.equal(raw.alarmSolar, undefined, 'the planning readers\' report carries no alarm basis');
  const a = f.alarmSolar!;
  assert.deepEqual(
    { basis: a.basis, why: a.why, whyText: a.whyText, conn: a.slotsConnected, read: a.slotsRead, counted: a.slotsCounted, un: a.coresPvUnavailable, day: a.asOfDay, days: a.panelDays, core: a.coreHours },
    { basis: 'panel', why: null, whyText: null, conn: 3, read: 0, counted: 3, un: true, day: world.E, days: 30, core: 0 },
  );
  const pf = await buildReport('planningForecast', ctx, { asOfDay: world.E }) as Any;
  assert.equal(pf.planningBasis?.verdict?.state ?? 'pass', 'pass');
  assert.deepEqual(f.hours.map((h) => h.forecastPvW), pf.planningHours.map((h: Any) => h.forecastPvW), 'PV per hour');
  assert.deepEqual(f.hours.map((h) => h.projectedSocPct), pf.planningHours.map((h: Any) => h.projectedSocPct), 'SoC per hour');
  assert.ok(f.forecastPvWhNext24 > 10_000, 'a real solar day');
  assert.equal(f.pvBiasFactor, pf.planningPvBiasFactor ?? f.pvBiasFactor);
  assert.ok(f.pvCeilingW! >= Math.max(...f.hours.map((h) => h.forecastPvW)), 'the walk\'s own ceiling');
  // One series: the display fields the sensors and the cards read are the alarm's.
  assert.equal(f.forecastPvWhNext24Display, f.forecastPvWhNext24);
  assert.equal(f.typicalPvWhPerDayDisplay, f.typicalPvWhPerDay);
  assert.deepEqual(f.typicalPvCurveWhPerHourDisplay, f.typicalPvCurveWhPerHour);
  assert.equal(f.minProjectedSocDisplay, f.minProjectedSoc);
  assert.equal(f.minProjectedSocTsDisplay, f.minProjectedSocTs);
  assert.deepEqual(f.hoursDisplay!.map((h) => [h.ts, h.forecastPvW, h.projectedSocPct, h.modelled]), f.hours.map((h) => [h.ts, h.forecastPvW, h.projectedSocPct, h.modelled]));
  assert.equal(f.restoredCoreCount, 0);
  assert.equal(f.pvForecastUnavailable, false, 'a forecast, so the publishers send it');
  // Everything else is the day forecast's.
  assert.deepEqual(f.solarModelSns, raw.solarModelSns);
  assert.deepEqual([f.poolFullWh, f.reserveSoc, f.generatedAt, f.structurallyIncomplete, f.homeBasisPending], [raw.poolFullWh, raw.reserveSoc, raw.generatedAt, raw.structurallyIncomplete, raw.homeBasisPending]);
});

test('★★★ the runway counts it: walked on the alarm series, longer than on none, and it says whose solar it counts', async () => {
  const { ctx } = setup();
  const f = await settled(ctx);
  const r = await buildReport('runway', ctx) as RunwayProjection;
  assert.equal(r.unavailable, null);
  assert.equal(r.basisPending, undefined);
  assert.ok(r.forecastPvUsedKwh > 10, `${r.forecastPvUsedKwh} kWh counted`);
  assert.deepEqual(r.alarmSolar, f.alarmSolar);
  const raw = await buildReport('forecast', ctx) as DayForecast;
  resetRunwayCache();
  const without = computeRunway(ctx.snapshot.devices, ctx.recorder, raw);
  assert.equal(without.forecastPvUsedKwh, 0);
  assert.equal(without.alarmSolar, undefined);
  assert.ok(r.troughKwh! > without.troughKwh! + 1 || r.endKwh! > without.endKwh! + 1, 'more in the pool with the sun counted');
});

test('★★★ the day forecast the night plan reads is never changed, and shares no array the alarm copy could change', async () => {
  const { ctx } = setup();
  const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
  const before = structuredClone(raw);
  alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {});
  await panelSolarRefreshForTesting();
  const f = alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {});
  assert.equal(f.alarmSolar!.basis, 'panel');
  f.hours[12].forecastPvW = -1;
  f.hoursDisplay![12].forecastPvW = -1;
  f.typicalPvCurveWhPerHour = [];
  assert.deepEqual(raw, before);
  // Nor the memoised walk: the next copy is whole.
  const g = alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {});
  assert.ok(g.hours[12].forecastPvW >= 0 && g.hoursDisplay![12].forecastPvW >= 0);
});

/* ── the Cores read ──────────────────────────────────────────────────────────────────────────── */

test('★★★ every Core read and recording: the series is the Cores\' own, to the byte, and says so', async () => {
  const { ctx } = setup({ darkFromDays: [null, null, null], devices: { projected: [true, true, true] } });
  const f = await settled(ctx);
  const raw = await buildReport('forecast', ctx) as DayForecast;
  const { alarmSolar, ...rest } = f;
  assert.deepEqual(rest, raw);
  assert.deepEqual([alarmSolar!.basis, alarmSolar!.why, alarmSolar!.slotsRead, alarmSolar!.slotsCounted], ['cores', null, 3, 0]);
  assert.ok(f.forecastPvWhNext24 > 10_000);
});

/** A recorder that counts the panel basis's reads (a build reads the bridge ledger; nothing else on these paths does). */
const counting = (box: { reads: number }) => (r: Recorder): Recorder =>
  new Proxy(r as Any, { get: (t, k) => k === 'bridgeLedger' ? (...a: Any[]) => { box.reads++; return t.bridgeLedger(...a); } : t[k] }) as Recorder;

test('★★★ every Core read, each with most of the window\'s daylight of its own: no basis is built, at the start or after', async () => {
  const box = { reads: 0 };
  const { ctx } = setup({ darkFromDays: [null, null, null], devices: { projected: [true, true, true] }, recorder: counting(box) });
  const first = await buildReport('alarmForecast', ctx) as DayForecast;
  assert.deepEqual([why(first), first.homeBasisPending === true], [null, false], 'not pending at a start');
  await settled(ctx);
  assert.equal(box.reads, 0, 'no build');
  await at(PANEL_SOLAR_BASIS_TTL_MS + 60_000, async () => {
    ctx.snapshot.devices[WORLD_PANEL].lastQuotaAtMs = Date.now();
    const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
    assert.equal(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {}).alarmSolar!.why, null);
    await panelSolarRefreshForTesting();
  });
  assert.equal(box.reads, 0, 'none past a basis age either');
});

test('★★★ every Core read, dark for the last 6 days: enough of the window that has passed is their own, whatever the hour, and no basis is built', async () => {
  // Their own daylight is 23 or 24 days of the 30 passed (over the share) and under it of the window and the forecast's days together.
  const box = { reads: 0 };
  const f = await settled(setup({ darkFromDays: [6, 6, 6], devices: { projected: [true, true, true] }, recorder: counting(box) }).ctx);
  assert.deepEqual([f.alarmSolar!.basis, why(f), box.reads], ['cores', null, 0]);
});

test('★★★ a Core just back (read, with no solar of its own in the window): its slot is thin, and the panel still counts', async () => {
  const { ctx } = setup({ devices: { projected: [true, true, true] } });
  // A start with every Core read again: nothing is missing, but their own solar cannot stand alone, so the figures wait for the
  // basis (not served as final on the Cores' few hours).
  const first = await buildReport('alarmForecast', ctx) as DayForecast;
  assert.deepEqual([why(first), first.homeBasisPending, first.forecastPvWhNext24], ['pending', true, 0]);
  const f = await settled(ctx);
  const raw = await buildReport('forecast', ctx) as DayForecast;
  assert.equal(raw.solarModelSns!.length, 3, 'all three read');
  assert.equal(raw.forecastPvWhNext24, 0, 'and none with solar in the window: the step this rule removes');
  assert.deepEqual([f.alarmSolar!.basis, f.alarmSolar!.slotsRead, f.alarmSolar!.slotsCounted], ['panel', 3, 3]);
  assert.ok(f.forecastPvWhNext24 > 10_000);
});

// At noon of the site day, whatever hour the tests run at: one step below moves the clock past a basis age within the day.
test('★★ thin ends on like daylight hours: a slot whose window is mostly its Core\'s own needs no panel', () => at(siteDayStartMs(siteYmd(Date.now())) + 12 * H - Date.now(), async () => {
  // Dark for the last 10 days of 30: the Cores' own daylight hours are twice the panel's; read again now. Under the share a Core
  // must have to pass without a basis (THIN_HISTORY_SHARE), so one is built, and it finds no slot thin.
  const box = { reads: 0 };
  const { ctx } = setup({ darkFromDays: [10, 10, 10], devices: { projected: [true, true, true] }, recorder: counting(box) });
  const f = await settled(ctx);
  assert.deepEqual([f.alarmSolar!.basis, f.alarmSolar!.why], ['cores', null]);
  assert.ok(box.reads > 0, 'a build');
  // That basis settles that no slot is thin: past its age, on a fresh reading the same site day, none is built again (a build
  // starts with the afterAlarmReports hook; the bridge days are memoised by then, so its reads would not show one).
  let builds = 0;
  const count = { afterAlarmReports: async () => { builds++; } };
  await at(PANEL_SOLAR_BASIS_TTL_MS + 60_000, async () => {
    ctx.snapshot.devices[WORLD_PANEL].lastQuotaAtMs = Date.now();
    const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
    assert.equal(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, count).alarmSolar!.why, null);
    await panelSolarRefreshForTesting();
  });
  assert.equal(builds, 0, 'no rebuild');
  // Dark for the last 5: over that share, so none is built.
  resetForecastCachesForTesting();
  const five = { reads: 0 };
  const g5 = await settled(setup({ darkFromDays: [5, 5, 5], devices: { projected: [true, true, true] }, recorder: counting(five) }).ctx);
  assert.deepEqual([g5.alarmSolar!.basis, g5.alarmSolar!.why, five.reads], ['cores', null, 0]);
  // The same window with the Cores NOT read: missing, so the panel counts, with the Cores' own hours beside it.
  resetForecastCachesForTesting();
  const g = await settled(setup({ darkFromDays: [10, 10, 10] }).ctx);
  assert.equal(g.alarmSolar!.basis, 'panel');
  assert.ok(g.alarmSolar!.coreHours! > 0);
  assert.equal(g.alarmSolar!.panelDays, 10);
}));

test('★★★ one Core read and recording, two dark: the panel for their slots, the Core\'s own records for its own', async () => {
  // The panel reads every slot's solar, Core 1's too; Core 1 keeps metering its own.
  const now = Date.now();
  const mixed = buildPanelWorld({ now, startDays: 60, darkFromDays: [null, 19, 19] });
  const { ctx } = setup({
    now, darkFromDays: [19, 19, 19], devices: { projected: [true, false, false] },
    recorder: (r) => ({
      ...r,
      query: (sn: string, m: string, a: number, b: number, sec?: number) => (sn === WORLD_CORES[0] ? mixed.recorder : r).query(sn, m, a, b, sec),
      queryMulti: (sn: string, ms: string[], a: number, b: number, sec?: number) => (sn === WORLD_CORES[0] ? mixed.recorder : r).queryMulti(sn, ms, a, b, sec),
    }) as Recorder,
  });
  const raw = await buildReport('forecast', ctx) as DayForecast;
  assert.deepEqual(raw.solarModelSns, [WORLD_CORES[0]]);
  const f = await settled(ctx);
  assert.deepEqual([f.alarmSolar!.basis, f.alarmSolar!.slotsRead, f.alarmSolar!.slotsCounted, f.alarmSolar!.slotsConnected], ['panel', 1, 3, 3], JSON.stringify(f.alarmSolar));
  assert.ok(raw.forecastPvWhNext24 > 5_000, 'the Core\'s own solar alone');
  assert.ok(f.forecastPvWhNext24 > 2.5 * raw.forecastPvWhNext24 && f.forecastPvWhNext24 < 3.6 * raw.forecastPvWhNext24, `three slots of like size: ${f.forecastPvWhNext24} against ${raw.forecastPvWhNext24}`);
});

/* ── the safety rules ────────────────────────────────────────────────────────────────────────── */

test('★★★ a refused check counts nothing: the Cores\' own series, with the reason', async () => {
  const s = setup();
  // The vendor's daily solar far off the panel's own sum, on the newest days.
  const vendor = new Map(s.world.vendor);
  for (let k = 1; k <= 3; k++) vendor.set(addDaysYmd(s.world.E, -k), (vendor.get(addDaysYmd(s.world.E, -k)) ?? 0) * 0.5);
  setPanelBasisVendorForTesting(vendor);
  const f = await settled(s.ctx);
  assert.deepEqual([f.alarmSolar!.basis, why(f), f.alarmSolar!.code], ['cores', 'refused', 'vendor-mismatch']);
  assert.match(f.alarmSolar!.whyText!, /daily total/);
  const raw = await buildReport('forecast', s.ctx) as DayForecast;
  assert.deepEqual(series(f), series(raw));
  assert.equal(f.pvForecastUnavailable, true, 'the sensors stay unknown');
  const r = await buildReport('runway', s.ctx) as RunwayProjection;
  assert.equal(r.forecastPvUsedKwh, 0);
  assert.equal(r.alarmSolar!.why, 'refused');
});

test('★★★ a refusal drops the panel at once: the runway is not served from the longer series', async () => {
  const s = setup();
  await settled(s.ctx);
  assert.ok((await buildReport('runway', s.ctx) as RunwayProjection).forecastPvUsedKwh > 10);
  const vendor = new Map(s.world.vendor);
  for (let k = 1; k <= 3; k++) vendor.set(addDaysYmd(s.world.E, -k), (vendor.get(addDaysYmd(s.world.E, -k)) ?? 0) * 0.5);
  setPanelBasisVendorForTesting(vendor);
  resetPanelBasisMemos();
  resetWorkerReportCaches(); // marks the basis due and clears the result caches
  await buildReport('runway', s.ctx);
  await panelSolarRefreshForTesting();
  // Within the runway's own minute: the cache is keyed on the series.
  const r = await buildReport('runway', s.ctx) as RunwayProjection;
  assert.deepEqual([r.forecastPvUsedKwh, r.alarmSolar!.why], [0, 'refused']);
});

test('★★★ a refusal ends the last accepted basis: a softer reason after it does not bring it back, as after a restart', async () => {
  const s = setup();
  assert.equal((await settled(s.ctx)).alarmSolar!.basis, 'panel');
  const vendor = new Map(s.world.vendor);
  for (let k = 1; k <= 3; k++) vendor.set(addDaysYmd(s.world.E, -k), (vendor.get(addDaysYmd(s.world.E, -k)) ?? 0) * 0.5);
  setPanelBasisVendorForTesting(vendor);
  resetPanelBasisMemos();
  resetWorkerReportCaches();
  const refused = await settled(s.ctx);
  assert.deepEqual([refused.alarmSolar!.basis, why(refused)], ['cores', 'refused']);
  // Then the vendor's totals stop arriving: the check tests the count of whole days before the balance, so it now reads "too few".
  setPanelBasisVendorForTesting(new Map());
  resetPanelBasisMemos();
  resetWorkerReportCaches();
  const after = await settled(s.ctx);
  assert.deepEqual([after.alarmSolar!.basis, why(after), after.forecastPvWhNext24], ['cores', 'few-days', 0]);
  // A worker started now gives the same answer on the same rows.
  resetForecastCachesForTesting();
  const fresh = await settled(s.ctx);
  assert.deepEqual([fresh.alarmSolar!.basis, why(fresh)], ['cores', 'few-days']);
});

test('★★ the energy bridge no longer trusting the slots\' fields leaves too few days, a want of evidence: the accepted basis stands in', async () => {
  // The bridge withdraws its trust only from a field reading BELOW the plant's own energy, so the basis kept overstates nothing; a
  // refusal here would drop the runway's solar on each of the bridge's false withdrawals.
  let trusted = true;
  const s = setup({ recorder: (r) => new Proxy(r as Any, { get: (t, k) => k === 'listLifetimeKeys' ? (...a: Any[]) => (trusted ? t.listLifetimeKeys(...a) : []) : t[k] }) as Recorder });
  const ok = await settled(s.ctx);
  assert.equal(ok.alarmSolar!.basis, 'panel');
  trusted = false;
  resetPanelBasisMemos();
  resetWorkerReportCaches();
  const v = panelBasisInputs(s.ctx.snapshot.devices, s.ctx.recorder, s.world.E, { keepConstants: false })!.verdict;
  assert.deepEqual([v.state, v.reason!.code], ['refused', 'too-few-field-days']);
  const f = await settled(s.ctx);
  assert.deepEqual([f.alarmSolar!.basis, f.alarmSolar!.basisBuiltAt], ['panel', ok.alarmSolar!.basisBuiltAt]);
});

test('★★★ too few whole days: not counted, with the count; the last basis that passed stands in only while it is recent', async () => {
  const few = await settled(setup({ darkFromDays: [3, 3, 3] }).ctx);
  assert.deepEqual([why(few), few.alarmSolar!.code], ['few-days', 'too-few-field-days']);
  assert.ok(few.alarmSolar!.days!.n < few.alarmSolar!.days!.need);
  assert.match(few.alarmSolar!.whyText!, new RegExp(`${few.alarmSolar!.days!.n} of the ${few.alarmSolar!.days!.need} whole days`));

  // Accepted, then the vendor's totals stop arriving (missing evidence, no contrary evidence).
  resetForecastCachesForTesting();
  const s = setup();
  const ok = await settled(s.ctx);
  assert.equal(ok.alarmSolar!.basis, 'panel');
  const builtAt = ok.alarmSolar!.basisBuiltAt;
  setPanelBasisVendorForTesting(new Map());
  resetPanelBasisMemos();
  resetWorkerReportCaches();
  const f = await settled(s.ctx);
  assert.equal(f.alarmSolar!.basis, 'panel', 'the last accepted basis');
  assert.equal(f.alarmSolar!.basisBuiltAt, builtAt);
  // Totals missing for the newest days alone (days enough, the newest too old): the same.
  setPanelBasisVendorForTesting(new Map([...s.world.vendor].filter(([d]) => d < addDaysYmd(s.world.E, -2))));
  resetPanelBasisMemos();
  resetWorkerReportCaches();
  const stale = await settled(s.ctx);
  assert.deepEqual([stale.alarmSolar!.basis, stale.alarmSolar!.basisBuiltAt], ['panel', builtAt]);
  // Older than its bound it counts nothing.
  const raw = await getDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, () => {});
  const late = await at((ALARM_BASIS_MAX_AGE_DAYS + 1) * DAY, () => alarmDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, raw, {}));
  assert.equal(late.alarmSolar!.basis, 'cores');
  assert.equal(late.forecastPvWhNext24, 0);
});

test('★★★ a basis is counted while it is at most two site days old, whatever the panel\'s freshness, and not after', async () => {
  assert.equal(ALARM_BASIS_MAX_AGE_DAYS, UC_NEWEST_MAX_AGE_DAYS, "the check's own allowance for its newest day");
  const { ctx, world } = setup();
  await settled(ctx);
  const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
  ctx.snapshot.devices[WORLD_PANEL].contentStaleSinceMs = Date.now() - H; // replayed: nothing newer is built
  const twoDays = await at(ALARM_BASIS_MAX_AGE_DAYS * DAY, () => alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {}));
  assert.deepEqual([twoDays.alarmSolar!.basis, twoDays.alarmSolar!.asOfDay], ['panel', world.E]);
  const three = await at((ALARM_BASIS_MAX_AGE_DAYS + 1) * DAY, () => alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {}));
  assert.deepEqual([three.alarmSolar!.basis, why(three)], ['cores', 'old']);
});

test('★★★ a Core out of the backup pool: the panel still lists it, its slot is not counted, the one with the most solar first', async () => {
  const { ctx, world } = setup({ poolWh: 2 * WORLD_CAP }); // 61.44 of 92.16 kWh, as on 2026-11-14
  const f = await settled(ctx);
  assert.deepEqual([f.alarmSolar!.basis, f.alarmSolar!.slotsConnected, f.alarmSolar!.slotsCounted], ['panel', 3, 2]);
  assert.equal(f.alarmSolar!.leftOutText, alarmSolarWhyText('pool-short', null), 'and why it is left out');
  // Slot 3 makes the most sun in this world: the series is that of slots 1 and 2.
  const inputs = panelBasisInputs(ctx.snapshot.devices, ctx.recorder, world.E, { keepConstants: false })!;
  const kept = panelBasisForSlots(inputs, [1, 2]);
  const sum = (b: typeof inputs) => [...b.slotMaps.values()].reduce((s, m) => s + [...m.values()].reduce((x, w) => x + w, 0), 0);
  assert.ok(sum(kept) < sum(inputs) * 2 / 3, 'the two smaller slots');
  resetForecastCachesForTesting();
  const whole = await settled(setup().ctx);
  assert.ok(f.typicalPvWhPerDay < whole.typicalPvWhPerDay * 2 / 3, `${f.typicalPvWhPerDay} of ${whole.typicalPvWhPerDay}`);
  // Within the tolerance of the pool-out alarm it is the whole pool; one Wh past it, a slot goes.
  for (const [short, counted] of [[1024, 3], [1025, 2]] as const) {
    resetForecastCachesForTesting();
    const g = await settled(setup({ poolWh: 3 * WORLD_CAP - short }).ctx);
    assert.equal(g.alarmSolar!.slotsCounted, counted, `${short} Wh short`);
  }
  // No room for any: nothing counted.
  resetForecastCachesForTesting();
  const none = await settled(setup({ poolWh: 10_000 }).ctx);
  assert.deepEqual([none.alarmSolar!.basis, why(none)], ['cores', 'pool-short']);
});

test('★★★ the pool figure reads null: the pool the forecast was built on still leaves the Core out; with neither, no slot counts', async () => {
  const s = setup({ poolWh: 2 * WORLD_CAP });
  const f = await settled(s.ctx);
  assert.deepEqual([f.alarmSolar!.slotsCounted, f.alarmSolar!.slots], [2, [1, 2]]);
  const raw = await getDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, () => {});
  s.panel.projection.backupFullCapWh = null;
  const g = alarmDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, raw, {});
  assert.deepEqual([g.alarmSolar!.basis, g.alarmSolar!.slots, g.forecastPvWhNext24], ['panel', [1, 2], f.forecastPvWhNext24]);
  // A forecast built with no pool figure either: nothing tells whether a Core is out.
  resetForecastCachesForTesting();
  const h = await settled(setup({ poolWh: null }).ctx);
  assert.deepEqual([h.alarmSolar!.basis, why(h), h.alarmSolar!.slotsCounted], ['cores', 'pool-unknown', 0]);
  assert.equal(h.alarmSolar!.whyText, alarmSolarWhyText('pool-unknown', null));
});

test('★★★ a Core out of the pool and another slot\'s Core swapped: the swapped slot still takes its place in the pool', async () => {
  const s = setup({ poolWh: 2 * WORLD_CAP });
  const f = await settled(s.ctx);
  assert.deepEqual(f.alarmSolar!.slots, [1, 2], 'slot 3, the most sun, left out');
  const raw = await getDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, () => {});
  const src = s.panel.projection.sources;
  s.panel.projection.sources = src.map((x: Any) => (x.slot === 1 ? { ...x, sn: 'COREXXX00XXX0019' } : x));
  const g = alarmDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, raw, {});
  // The pool is still a slot short: of the two the basis still has, the one with the most sun goes.
  assert.deepEqual([g.alarmSolar!.basis, g.alarmSolar!.slotsConnected, g.alarmSolar!.slots], ['panel', 3, [2]]);
  assert.equal(g.alarmSolar!.leftOutText, alarmSolarWhyText('pool-short', null));
  assert.ok(g.forecastPvWhNext24 < f.forecastPvWhNext24 * 0.75);
  // The runway's cache is keyed on WHICH slots are counted: two sets of two, one basis, one minute.
  s.panel.projection.backupFullCapWh = 3 * WORLD_CAP;
  const a = alarmDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, raw, {});
  s.panel.projection.sources = src.map((x: Any) => (x.slot === 3 ? { ...x, sn: 'COREXXX00XXX0019' } : x));
  const b = alarmDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, raw, {});
  assert.deepEqual([a.alarmSolar!.slots, b.alarmSolar!.slots, a.alarmSolar!.basisBuiltAt === b.alarmSolar!.basisBuiltAt], [[2, 3], [1, 2], true]);
  resetRunwayCache();
  const ra = computeRunway(s.ctx.snapshot.devices, s.ctx.recorder, a);
  const rb = computeRunway(s.ctx.snapshot.devices, s.ctx.recorder, b);
  assert.notEqual(rb.forecastPvUsedKwh, ra.forecastPvUsedKwh);
  // A connected slot whose capacity the panel does not report holds the largest one reported: with slot 3 out, slot 1 unknown.
  s.panel.projection.backupFullCapWh = 2 * WORLD_CAP;
  s.panel.projection.sources = src.map((x: Any) => (x.slot === 1 ? { ...x, sn: 'COREXXX00XXX0019', fullCap: null } : x));
  assert.deepEqual(alarmDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, raw, {}).alarmSolar!.slots, [2]);
});

test('★★★ a Core out of the pool whose slot capacity reads 0 with the pool\'s is not counted either', async () => {
  const { ctx } = setup({ poolWh: 2 * WORLD_CAP, sources: (s) => s.map((x) => (x.slot === 1 ? { ...x, fullCap: 0 } : x)) });
  const f = await settled(ctx);
  // The check has no capacity to balance that slot on, so it refuses, and a refusal is the plant's: nothing is counted.
  assert.deepEqual([f.alarmSolar!.basis, why(f), f.alarmSolar!.code], ['cores', 'refused', 'no-capacity']);
});

test('★★★ a slot the panel lists with another Core, or no longer lists, is not counted', async () => {
  const s = setup();
  await settled(s.ctx);
  const raw = await getDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, () => {});
  const src = s.panel.projection.sources;
  // Not fresh, so no basis for the new listing can be built: the old one is judged on the map as it is.
  s.panel.contentStaleSinceMs = Date.now() - H;
  s.panel.projection.sources = src.map((x: Any) => (x.slot === 1 ? { ...x, sn: 'COREXXX00XXX0019' } : x));
  const swapped = alarmDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, raw, {});
  assert.deepEqual([swapped.alarmSolar!.basis, swapped.alarmSolar!.slotsCounted], ['panel', 2]);
  assert.match(swapped.alarmSolar!.leftOutText!, /^a slot, or the Core on it, changed/);
  s.panel.projection.sources = src.map((x: Any) => (x.slot === 3 ? { ...x, isConnected: false } : x));
  s.panel.projection.backupFullCapWh = 2 * WORLD_CAP;
  const gone = alarmDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, raw, {});
  assert.deepEqual([gone.alarmSolar!.slotsConnected, gone.alarmSolar!.slotsCounted], [2, 2]);
  assert.equal(gone.alarmSolar!.leftOutText, null, 'every connected slot is counted');
  assert.ok(gone.forecastPvWhNext24 < swapped.forecastPvWhNext24 * 1.2);
  // Every slot another Core: nothing of the basis stands.
  s.panel.projection.sources = src.map((x: Any, i: number) => ({ ...x, sn: `COREXXX00XXX002${i}` }));
  const all = alarmDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, raw, {});
  assert.deepEqual([all.alarmSolar!.basis, why(all)], ['cores', 'slots-changed']);
});

test('★★★ another panel listing a connected source: not counted; a second panel with none changes nothing', async () => {
  const f = await settled(setup({ devices: { secondPanel: { connected: true } } }).ctx);
  assert.deepEqual([f.alarmSolar!.basis, why(f)], ['cores', 'other-panel']);
  resetForecastCachesForTesting();
  assert.equal((await settled(setup({ devices: { secondPanel: { connected: false } } }).ctx)).alarmSolar!.basis, 'panel');
});

test('★★★ no fresh panel reading and no basis: nothing is built, nothing counted, and it is not "pending"', async () => {
  const box = { reads: 0 };
  const f = await settled(setup({ devices: { panel: { contentStaleSinceMs: Date.now() - H } }, recorder: counting(box) }).ctx);
  assert.deepEqual([f.alarmSolar!.basis, why(f), f.homeBasisPending], ['cores', 'no-fresh-reading', false]);
  assert.equal(box.reads, 0, 'no build started (its first step would read the bridge days)');
});

test('★★ a forecast this worker did not build, or no house panel: the object given comes back', async () => {
  const { ctx } = setup();
  const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
  const other = structuredClone(raw);
  assert.equal(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, other, {}), other);
  const { [WORLD_PANEL]: _p, ...noPanel } = ctx.snapshot.devices;
  assert.equal(alarmDayForecast(noPanel as Any, ctx.recorder, raw, {}), raw);
});

test('★★ an error in the pick counts nothing, and logs no serial', async () => {
  const { ctx, logs } = setup();
  const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
  await panelSolarRefreshForTesting();
  alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {});
  await panelSolarRefreshForTesting();
  const real = Map.prototype.values;
  let f: DayForecast;
  try {
    (Map.prototype as Any).values = function () { throw new TypeError(`bad ${WORLD_CORES[0]}`); };
    f = alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, { log: (m) => logs.push(m) });
  } finally { Map.prototype.values = real; }
  assert.deepEqual([f!.alarmSolar!.basis, why(f!)], ['cores', 'not-built']);
  assert.ok(logs.some((l) => l.includes('not counted in the alarm forecast (TypeError)')), logs.join('\n'));
  assert.ok(!logs.join('\n').includes('XXX00'));
});

/* ── the per-slot check ──────────────────────────────────────────────────────────────────────── */

test('★★★ panelSlotsAccepted: "not needed" is no acceptance, and a slot the verdict did not judge is not covered by its pass', () => {
  const { ctx, world } = setup({ darkFromDays: [31, 31, 31] });
  const b = panelBasisInputs(ctx.snapshot.devices, ctx.recorder, world.E, { keepConstants: false })!;
  assert.equal(b.verdict.state, 'pass');
  assert.deepEqual(panelSlotsAccepted(b.table, b.verdict, { missing: [1, 2, 3], thin: [] }), { ok: true });
  assert.deepEqual(panelSlotsAccepted(b.table, b.verdict, { missing: [1, 4], thin: [] }), { ok: false, reason: null });
  const notNeeded = { ...b.verdict, state: 'not-needed' as const, checks: { ...b.verdict.checks, fieldSlots: [] } };
  assert.deepEqual(panelSlotsAccepted(b.table, notNeeded as Any, { missing: [1], thin: [] }), { ok: false, reason: null });
  // Thin under "not needed": the newest earlier evening the slot was the panel's, re-judged on the same table.
  assert.equal(upperCheck(b.table, addDaysYmd(world.E, -1)).state, 'pass');
  assert.deepEqual(panelSlotsAccepted(b.table, notNeeded as Any, { missing: [], thin: [1, 2, 3] }), { ok: true });
  const reason: UcReason = { code: 'stale', newest: 'a', minNewest: 'b' };
  assert.deepEqual(panelSlotsAccepted(b.table, { ...b.verdict, state: 'refused', reason } as Any, { missing: [], thin: [1] }), { ok: false, reason });
});

test('★★ panelBasisForSlots: the counts and maps of the slots kept, the same object for all of them', () => {
  const { ctx, world } = setup({ darkFromDays: [31, 10, 31] });
  const b = panelBasisInputs(ctx.snapshot.devices, ctx.recorder, world.E, { keepConstants: false })!;
  assert.equal(panelBasisForSlots(b, [3, 2, 1]), b);
  assert.equal([...b.coreHoursBySlot.values()].reduce((x, n) => x + n, 0), b.hourSources.core + b.hourSources['core-partial']);
  assert.ok(b.coreHoursBySlot.get(2)! > 0 && b.coreHoursBySlot.get(1) === 0);
  assert.ok(b.coreDaylightHoursBySlot.get(2)! > 0 && b.coreDaylightHoursBySlot.get(2)! < b.coreHoursBySlot.get(2)!, 'daylight only');
  const two = panelBasisForSlots(b, [1, 3]);
  assert.deepEqual([two.slots, [...two.slotMaps.keys()], two.keys], [[1, 3], [`${WORLD_PANEL}#1`, `${WORLD_PANEL}#3`], [`${WORLD_PANEL}#1`, `${WORLD_PANEL}#3`]]);
  assert.equal(two.hourSources.core, 0);
  assert.equal(panelBasisForSlots(b, [2]).fieldDaylightDays.length, 10);
  assert.equal(panelBasisForSlots(b, [2]).hourSources.core, b.coreHoursBySlot.get(2));
});

/* ── the wait for the first basis ────────────────────────────────────────────────────────────── */

test('★★★ pending: figures without the panel\'s solar, marked for every publisher, and it ends when the build has settled', async () => {
  const { ctx } = setup();
  const f = await buildReport('alarmForecast', ctx) as DayForecast;
  assert.deepEqual([f.alarmSolar!.basis, why(f), f.homeBasisPending, f.structurallyIncomplete], ['cores', 'pending', true, true]);
  assert.equal(f.forecastPvWhNext24, 0);
  const r = await buildReport('runway', ctx) as RunwayProjection;
  assert.equal(r.basisPending, true);
  assert.equal(r.alarmSolar!.why, 'pending');
  const ready = publishReadiness({ devices: ctx.snapshot.devices, alerts: [], speakerLastProbeAt: null, forecast: f, runway: r, clipping: null, curtailment: null, carbon: null, tariff: null, degradation: null } as Any);
  assert.deepEqual([ready.forecastPv, ready.runwayBasis], [false, false]);
  const out = withholdUnready({ forecast_pv_next_24h_kwh: 0, projected_low_soc_percent: 12, runway_to_reserve_hours: 9 } as Any, ready);
  assert.deepEqual(out, { forecast_pv_next_24h_kwh: null, projected_low_soc_percent: null, runway_to_reserve_hours: null });
  // The calendar has no dip event from it.
  const ics = (x: DayForecast) => buildCalendarIcs({ devices: ctx.snapshot.devices, forecast: { ...x, minProjectedSoc: 3, minProjectedSocTs: Date.now(), reserveSoc: 16 }, evWindow: null, nwsAlerts: [] });
  assert.ok(!ics(f).includes('Battery dip'));
  await panelSolarRefreshForTesting();
  const g = await buildReport('alarmForecast', ctx) as DayForecast;
  assert.deepEqual([g.alarmSolar!.basis, g.homeBasisPending, g.structurallyIncomplete], ['panel', false, false]);
  assert.ok(ics(g).includes('Battery dip'));
  // The pending runway was not kept for its minute.
  assert.ok((await buildReport('runway', ctx) as RunwayProjection).forecastPvUsedKwh > 10);
});

test('★★★ pending: the forecastAlerts report rejects (the monitor keeps what it had), then answers', async () => {
  const { ctx } = setup();
  await assert.rejects(async () => { await buildReport('forecastAlerts', ctx); }, { message: PANEL_BASIS_PENDING_MESSAGE });
  await panelSolarRefreshForTesting();
  assert.ok(Array.isArray(await buildReport('forecastAlerts', ctx)));
});

test('★★★ pending ends without a basis too: a build that finds none, and one that never settles within its bound', async () => {
  // No admitted panel day: the build settles with a basis nobody can walk.
  const none = await settled(setup({ vendor: new Map() }).ctx);
  assert.notEqual(why(none), 'pending');
  assert.equal(none.homeBasisPending, false);
  // A build error.
  resetForecastCachesForTesting();
  const err = setup({ recorder: (r) => ({ ...r, bridgeLedger: () => { throw new Error('x'); }, queryMulti: () => { throw new Error('x'); } }) as Recorder });
  const e = await settled(err.ctx);
  assert.deepEqual([why(e), e.homeBasisPending], ['not-built', false]);
  // The alarm path asks every few seconds: the failed build is not started again at once, and is later.
  const boom = err.logs.filter((l) => /panel solar display/.test(l)).length;
  const errRaw = await getDayForecast(err.ctx.snapshot.devices, err.ctx.recorder, () => {});
  await panelSolarRefreshForTesting(); // no build in flight, so 'one at a time' decides nothing below
  let builds = 0;
  const count = { afterAlarmReports: async () => { builds++; } };
  alarmDayForecast(err.ctx.snapshot.devices, err.ctx.recorder, errRaw, count);
  await panelSolarRefreshForTesting();
  assert.equal(builds, 0, `one failed build (${boom} logged), none at once after it`);
  await at(2 * 60_000 + 1_000, async () => { alarmDayForecast(err.ctx.snapshot.devices, err.ctx.recorder, errRaw, count); await panelSolarRefreshForTesting(); });
  assert.equal(builds, 1);
  // One held behind an alarm report for good: pending for PANEL_BASIS_WAIT_MAX_MS, then not.
  resetForecastCachesForTesting();
  const { ctx } = setup();
  const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
  let release = (): void => {};
  const held = { afterAlarmReports: () => new Promise<void>((r) => { release = r; }) };
  try {
    assert.equal(why(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, held)), 'pending');
    assert.equal(why(await at(PANEL_BASIS_WAIT_MAX_MS - 5_000, () => alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, held))), 'pending');
    assert.equal(why(await at(PANEL_BASIS_WAIT_MAX_MS + 5_000, () => alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, held))), 'not-built');
  } finally { release(); }
});

test('★★★ a device arrival keeps the basis (the runway does not drop to no solar and back); rows that moved drop it', async () => {
  const { ctx } = setup();
  const f = await settled(ctx);
  const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
  resetWorkerReportCaches();
  const kept = alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {});
  assert.deepEqual([kept.alarmSolar!.basis, kept.alarmSolar!.basisBuiltAt], ['panel', f.alarmSolar!.basisBuiltAt]);
  await panelSolarRefreshForTesting(); // and a new one was asked for
  const next = alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {});
  assert.ok(next.alarmSolar!.basisBuiltAt! > f.alarmSolar!.basisBuiltAt!, 'rebuilt');
  await panelSolarRefreshForTesting();
  assert.equal(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {}).alarmSolar!.basisBuiltAt, next.alarmSolar!.basisBuiltAt, 'once');
  resetWorkerSampleCaches();
  assert.equal(why(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {})), 'pending');
});

test('★★★ the runway alarm on a pending projection: high and critical act, anything less holds the state', () => {
  tmp = mkdtempSync(join(tmpdir(), 'runway-pending-'));
  const heard: string[] = [];
  const alarm = (name: string) => createRunwayAlarm({ statePath: join(tmp!, `${name}.json`), rearmWarmupMs: 0, onTrigger: (p) => heard.push(p) });
  const p = (o: Partial<RunwayProjection>, pending = true): Any => ({ generatedAt: Date.now(), hoursToReserve: null, hoursToEmpty: null, unavailable: null, backupRemainingKwh: 40, backupReserveKwh: 13, ...(pending ? { alarmSolar: { why: 'pending' } } : {}), ...o });
  const a = alarm('a');
  a.update(p({ hoursToReserve: 12 }));
  a.update(p({ hoursToReserve: 5 }));
  assert.deepEqual(heard, [], 'low and medium wait');
  a.update(p({ hoursToReserve: 5, hoursToEmpty: 7 }));
  a.update(p({ hoursToReserve: 1, hoursToEmpty: 2 }));
  assert.deepEqual(heard, ['high', 'critical']);
  a.update(p({}));
  assert.equal(a.state().announcedPriority, 'critical', 'no re-arm on it');
  a.update(p({}, false));
  assert.equal(a.state().announcedPriority, null, 'the next real projection re-arms');
  // At the floor with no grid: critical, at once.
  const b = alarm('b');
  heard.length = 0;
  b.update(p({ backupRemainingKwh: 12 }));
  assert.deepEqual(heard, ['critical']);
  // The same without the mark: as ever.
  const c = alarm('c');
  heard.length = 0;
  c.update(p({ hoursToReserve: 12 }, false));
  assert.deepEqual(heard, ['low']);
});

test('★★★ the to-empty hysteresis does not carry a crossing of the Cores\' series into the panel\'s', async () => {
  const { ctx, panel } = setup();
  await settled(ctx);
  // A pool the night empties with no sun, and the panel's sun carries.
  panel.projection.backupRemainWh = 24_000;
  panel.projection.backupBatPercent = 26;
  const raw = await buildReport('forecast', ctx) as DayForecast;
  resetRunwayCache();
  const cores = computeRunway(ctx.snapshot.devices, ctx.recorder, { ...raw, alarmSolar: { basis: 'cores', why: 'refused' } as Any });
  assert.ok(cores.hoursToEmpty != null, 'empties with no sun');
  const sunny = { ...raw, hours: raw.hours.map((h) => ({ ...h, forecastPvW: 6000 })), alarmSolar: { basis: 'panel', asOfDay: 'x', basisBuiltAt: 1, slotsCounted: 3, why: null } as Any };
  const p = computeRunway(ctx.snapshot.devices, ctx.recorder, sunny);
  assert.deepEqual([p.hoursToEmpty, p.hoursToReserve, p.runwayPairClamped ?? false], [null, null, false]);
  // The other way the crossing is new, and published at once.
  const back = computeRunway(ctx.snapshot.devices, ctx.recorder, { ...raw, alarmSolar: { basis: 'cores', why: 'refused' } as Any });
  assert.equal(back.hoursToEmpty, cores.hoursToEmpty);
});

/* ── words and wiring ────────────────────────────────────────────────────────────────────────── */

test('★★★ the dip alert names the panel\'s readings, or the reason they are not counted', async () => {
  const { ctx } = setup();
  const f = await settled(ctx);
  const dip = (x: DayForecast) => forecastDayAlerts({ ...x, minProjectedSoc: 3, minProjectedSocTs: Date.now() + 9 * H, reserveSoc: 16 }).find((a) => a.id === 'forecast-soc-dip')!;
  const d = dip(f);
  assert.match(d.detail!, new RegExp(`counts ~${(f.forecastPvWhNext24 / 1000).toFixed(1)} kWh of solar over the next 24 h, from the panel's own solar readings\\.`));
  assert.doesNotMatch(d.detail!, /not read since it started/);
  const refused = dip({ ...(await buildReport('forecast', ctx) as DayForecast), alarmSolar: { ...f.alarmSolar!, basis: 'cores', why: 'refused', whyText: alarmSolarWhyText('refused', null) } });
  assert.match(refused.detail!, /counts no solar from Cores the add-on has not read since it started/);
  assert.match(refused.detail!, /The panel's own solar readings are not counted: the check cannot be made on the records so far\.$/);
  const plain = dip(await buildReport('forecast', ctx) as DayForecast);
  assert.doesNotMatch(plain.detail!, /not counted:/);
});

test('★★ whose solar, in words: the Cores\' own records, some slots, another day', () => {
  const a: AlarmSolar = { basis: 'panel', why: null, code: null, days: null, whyText: null, slotsConnected: 3, slotsRead: 0, slotsCounted: 3, slots: [1, 2, 3], leftOutText: null, coresPvUnavailable: true, coresPending: false, asOfDay: '2026-12-21', basisDaysOld: 0, basisBuiltAt: 1, panelDays: 30, coreHours: 0, partialFit: false };
  assert.equal(alarmSolarSourceText(a), "the panel's own solar readings");
  assert.equal(alarmSolarSourceText({ ...a, coreHours: 5, slotsCounted: 2, leftOutText: 'x', asOfDay: '2026-12-19', basisDaysOld: 2 }), "the panel's own solar readings and the Cores' own records on 2 of its 3 connected slots (x), as of 2026-12-19");
});

test('★★ every reason has its own sentence, and none promises when it ends', () => {
  const whys: AlarmSolarWhy[] = ['pending', 'no-fresh-reading', 'not-built', 'old', 'other-panel', 'few-days', 'slots-changed', 'refused', 'not-judged', 'pool-short', 'pool-unknown', 'no-readings'];
  const all = [
    ...whys.map((w) => alarmSolarWhyText(w, null)),
    ...(['balance', 'overlap-hold', 'night-reading', 'vendor-mismatch'] as const).map((code) => alarmSolarWhyText('refused', { code } as Any)),
    alarmSolarWhyText('few-days', { code: 'too-few-field-days', n: 3, need: 5 } as Any),
  ];
  assert.equal(new Set(all).size, all.length);
  for (const t of all) { assert.doesNotMatch(t, /\bwill\b|\bsoon\b|[.]$/); assert.ok(t.length < 110, t); }
});

test('★★★ GET /api/forecast: the alarm\'s figures, and panelSolar only while they do not count it', async () => {
  const { ctx } = setup();
  const f = await settled(ctx);
  const c = await buildReport('forecastCards', ctx) as Any;
  assert.equal(c.panelSolar, null);
  const { panelSolar: _p, ...rest } = c;
  assert.deepEqual(rest, f);
  // Not counted (a slot out of the check's reach), still shown as v1.218.0 did.
  resetForecastCachesForTesting();
  const g = await (async () => { const s = setup({ poolWh: 10_000 }); await settled(s.ctx); return buildReport('forecastCards', s.ctx); })() as Any;
  assert.equal(g.alarmSolar.why, 'pool-short');
  assert.ok(g.panelSolar.pvWhNext24 > 10_000);
  assert.equal(g.forecastPvWhNext24, 0);
});

test('★★ the TUI keeps no pending forecast over a judged one and asks again soon; its typical solar is a dash with none (source pins)', () => {
  const dp = readFileSync(new URL('../src/console/dataProvider.ts', import.meta.url), 'utf8');
  assert.match(dp, /if \(alarmSolarPending\(f\)\) \{ if \(forecast == null\) forecast = f; return false; \}\n\s+if \(f\.historyDays > 0/);
  assert.match(dp, /scheduleForecast\(good \? 5 \* 60_000 : 30_000\)/);
  const pv = readFileSync(new URL('../src/console/plant/pv.ts', import.meta.url), 'utf8');
  assert.match(pv, /'   TYPICAL '\) \+ c\.white\(fc\.pvForecastUnavailable \? '—' : `\$\{\(\(fc\.typicalPvWhPerDayDisplay \?\? fc\.typicalPvWhPerDay\) \/ 1000\)/);
});

test('★★ the load-shed advisor is not given a pending runway (source pin: the tick is inline in index.ts)', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const tick = src.slice(src.indexOf('const loadShedTick = setInterval('), src.indexOf('loadShedTick.unref()'));
  const ask = tick.indexOf("await analytics.report('runway')");
  const guard = tick.indexOf('if (alarmSolarPending(r)) return;');
  const use = tick.indexOf('loadShedAdvisor.update(r,');
  assert.ok(ask > 0 && guard > ask && use > guard, `${ask} ${guard} ${use}`);
});

test('★★★ the report is on the alarm path: its cache time, the background build behind it, the warm list', () => {
  assert.equal(REPORT_CACHE_TTL_OVERRIDES_MS.alarmForecast, REPORT_CACHE_TTL_OVERRIDES_MS.forecast);
  assert.ok(ALARM_PATH_REPORTS.includes('alarmForecast') && ALARM_PATH_REPORTS.includes('forecast'));
  assert.ok(WARM_REPORTS.indexOf('alarmForecast' as Any) > WARM_REPORTS.indexOf('forecast' as Any));
  assert.equal(alarmSolarPending(null), false);
  assert.equal(alarmSolarPending({ alarmSolar: { why: 'pending' } as Any }), true);
  assert.equal(alarmSolarPending({ alarmSolar: { why: 'old' } as Any }), false);
});
