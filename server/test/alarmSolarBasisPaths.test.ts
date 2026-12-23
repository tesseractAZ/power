/**
 * v1.220.0 — the ALARM BASIS, the paths alarmSolarBasis.test.ts does not drive: a thin slot's earlier evening and its overlap
 * rule, a slot the verdict did not judge or a restart of the count with a last accepted basis standing by, the counted slots
 * changing under one forecast and one basis, the forecast alerts built on the series the runway counts (and their cache keyed
 * on it), a build superseded while the first basis is awaited, a field slot whose capacity reads 0 after the build, and the
 * overlay's restoredCoreCount where the raw forecast restores Cores.
 *
 * On the synthetic plant of test/helpers/panelBasisWorld.ts (real clock, in process). Serials are placeholders.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPanelWorld, worldDevices, WORLD_CAP, WORLD_CORES, WORLD_PANEL } from './helpers/panelBasisWorld.js';
import {
  resetForecastCachesForTesting, resetWorkerReportCaches, resetWorkerSampleCaches, resetRunwayCache, resetForecastAlertsCache,
  panelSolarRefreshForTesting, alarmDayForecast, getDayForecast, computeForecastAlerts, panelSolarWalkForTesting,
  type AlarmSolar, type DayForecast, type RunwayProjection,
} from '../src/analytics.js';
import {
  setPanelBasisConstantsPathForTesting, setPanelBasisMembershipForTesting, setPanelBasisSunForTesting,
  setPanelBasisVendorForTesting, resetPanelBasisMemos, panelBasisInputs, panelBasisForSlots,
} from '../src/analytics/panelBasisInputs.js';
import { panelSlotsAccepted, upperCheck, type UcTable, type UcDay, type SlotDay } from '../src/panelPvBasis.js';
import { setWeatherCacheForTesting } from '../src/weather.js';
import { buildReport, resetReportBasisForTesting } from '../src/reports.js';
import { advanceBasisGeneration } from '../src/analytics/flightBasis.js';
import { addDaysYmd, siteDayStartMs, siteYmd } from '../src/siteTime.js';
import type { Recorder } from '../src/recorder.js';

type Any = any;
const H = 3_600_000;

function setup(o: { darkFromDays?: Array<number | null>; devices?: Any; recorder?: (r: Recorder) => Recorder } = {}) {
  const now = Date.now();
  const world = buildPanelWorld({ now, startDays: 60, darkFromDays: o.darkFromDays ?? [31, 31, 31] });
  setPanelBasisMembershipForTesting(world.membership);
  setPanelBasisVendorForTesting(world.vendor);
  setPanelBasisSunForTesting(world.sun);
  setWeatherCacheForTesting(world.weather(now) as Any);
  const devices = worldDevices({ now, ...(o.devices ?? {}) });
  const recorder = o.recorder ? o.recorder(world.recorder) : world.recorder;
  return { world, now, ctx: { recorder, snapshot: { generatedAt: now, devices }, log: () => {} } as Any, panel: devices[WORLD_PANEL] };
}
/** Ask once, let the background build settle, ask again. */
async function settled(ctx: Any): Promise<DayForecast> {
  await buildReport('alarmForecast', ctx);
  await panelSolarRefreshForTesting();
  return await buildReport('alarmForecast', ctx) as DayForecast;
}
const why = (f: { alarmSolar?: AlarmSolar }) => f.alarmSolar!.why;
/** A recorder that answers for Core 1 from `other`. */
const core1From = (r: Recorder, other: Recorder): Recorder => ({
  ...r,
  query: (sn: string, m: string, a: number, b: number, sec?: number) => (sn === WORLD_CORES[0] ? other : r).query(sn, m, a, b, sec),
  queryMulti: (sn: string, ms: string[], a: number, b: number, sec?: number) => (sn === WORLD_CORES[0] ? other : r).queryMulti(sn, ms, a, b, sec),
}) as Recorder;

beforeEach(() => {
  resetForecastCachesForTesting(); resetWorkerReportCaches(); resetWorkerSampleCaches(); resetPanelBasisMemos();
  resetRunwayCache(); resetForecastAlertsCache(); resetReportBasisForTesting(); setPanelBasisConstantsPathForTesting(null);
});
afterEach(async () => {
  // Bounded: a test that failed while a build was held behind a promise it never released must fail, not hang the file
  // (the runner here has no per-test timeout).
  await Promise.race([panelSolarRefreshForTesting(), new Promise<void>((r) => { setTimeout(r, 10_000).unref(); })]);
  setPanelBasisMembershipForTesting(undefined); setPanelBasisVendorForTesting(undefined); setPanelBasisSunForTesting(undefined);
  setPanelBasisConstantsPathForTesting(undefined); setWeatherCacheForTesting(null as Any);
});

/* ── a thin slot: the newest earlier evening it was a field slot on, and the overlap rule ──────────────────────────────── */

/** The table with slot `s`'s slot-day patched on each day given. */
function patch(t: UcTable, s: number, edits: Record<string, (x: SlotDay) => Partial<SlotDay>>): UcTable {
  const days = new Map(t.days);
  for (const [day, f] of Object.entries(edits)) {
    const d = days.get(day) as UcDay;
    const slots = new Map(d.slots);
    const x = slots.get(s) as SlotDay;
    slots.set(s, { ...x, ...f(x) });
    days.set(day, { ...d, slots });
  }
  return { ...t, days };
}
/** The slot's Core covered the day's daylight itself, the panel reading the same figure beside it. */
const coreDay = (x: SlotDay): Partial<SlotDay> => ({ coreDaylightHours: x.daylightHours, overlap: { hours: x.daylightHours, coreWh: 20_000, fieldWh: 20_000 } });
/** The verdict at E on the other two slots (the returned Core's slot is no field slot of it). */
const passOn23 = (b: { verdict: Any }): Any => ({ ...b.verdict, state: 'pass', checks: { ...b.verdict.checks, fieldSlots: [2, 3] } });

test('★★★ a Core back for 5 days, the panel above its own figure on its first day back: overlap-hold for that day; at its figure, accepted', () => {
  const { ctx, world } = setup();
  const b = panelBasisInputs(ctx.snapshot.devices, ctx.recorder, world.E, { keepConstants: false })!;
  const E = world.E;
  const back: Record<string, (x: SlotDay) => Partial<SlotDay>> = {};
  for (let k = 1; k <= 5; k++) back[addDaysYmd(E, -k)] = coreDay;
  const clean = patch(b.table, 1, back);
  const over = patch(clean, 1, { [addDaysYmd(E, -5)]: (x) => ({ overlap: { hours: x.daylightHours, coreWh: 20_000, fieldWh: 25_000 } }) });
  // The newest evening slot 1 was a field slot is E-5, and its own check passes: its overlap window ends the day before, so only
  // the rule over the days after that evening sees the Core's first day back.
  assert.ok(!upperCheck(clean, addDaysYmd(E, -4)).checks.fieldSlots.includes(1));
  const e5 = upperCheck(over, addDaysYmd(E, -5));
  assert.deepEqual([e5.state, e5.checks.fieldSlots.includes(1)], ['pass', true], JSON.stringify(e5.reason));
  const r = panelSlotsAccepted(over, passOn23(b), { missing: [], thin: [1] });
  assert.equal(r.ok, false);
  assert.deepEqual([(r as Any).reason.code, (r as Any).reason.day], ['overlap-hold', addDaysYmd(E, -5)]);
  assert.deepEqual(panelSlotsAccepted(clean, passOn23(b), { missing: [], thin: [1] }), { ok: true });
});

test('★★★ a thin slot whose newest earlier field evening was refused is not accepted, though an older one passed', () => {
  const { ctx, world } = setup();
  const b = panelBasisInputs(ctx.snapshot.devices, ctx.recorder, world.E, { keepConstants: false })!;
  const E = world.E;
  const t = patch(b.table, 1, {
    [addDaysYmd(E, -1)]: coreDay,
    [addDaysYmd(E, -3)]: () => ({ nightMax: { w: 500, startMs: 0, acInWh: 0 } }),
  });
  const e1 = upperCheck(t, addDaysYmd(E, -1));
  const e3 = upperCheck(t, addDaysYmd(E, -3));
  assert.deepEqual([e1.state, e1.reason?.code, e1.checks.fieldSlots.includes(1)], ['refused', 'night-reading', true]);
  assert.deepEqual([e3.state, e3.checks.fieldSlots.includes(1)], ['pass', true]);
  const r = panelSlotsAccepted(t, passOn23(b), { missing: [], thin: [1] });
  assert.deepEqual([r.ok, (r as Any).reason?.code], [false, 'night-reading']);
});

/* ── no stand-in after a slot the verdict did not judge, or a restart of the count ─────────────────────────────────────── */

test('★★★ accepted, then Core 1 covered its own slot until today and is not read now: not judged, and the last basis does not stand in', async () => {
  const s = setup();
  const ok = await settled(s.ctx);
  assert.equal(ok.alarmSolar!.basis, 'panel');
  const w2 = buildPanelWorld({ now: s.now, startDays: 60, darkFromDays: [null, 31, 31] });
  s.ctx.recorder = core1From(s.ctx.recorder, w2.recorder);
  resetPanelBasisMemos();
  resetWorkerReportCaches();
  const f = await settled(s.ctx);
  assert.deepEqual([f.alarmSolar!.basis, why(f), f.forecastPvWhNext24], ['cores', 'not-judged', 0]);
});

test('★★★ accepted, then the record lists a fourth slot until four days ago: the count restarts, and the last basis does not stand in', async () => {
  const s = setup();
  const ok = await settled(s.ctx);
  assert.equal(ok.alarmSolar!.basis, 'panel');
  const cur = s.world.membership.entries[0];
  const from = siteDayStartMs(addDaysYmd(s.world.E, -4));
  // A slot set changed (a Core swapped into a slot would be refused first for want of its own fitted constants).
  const oldSlots = { ...cur.slots, [`${WORLD_PANEL}:4`]: 'COREXXX00XXX0019' };
  setPanelBasisMembershipForTesting({ entries: [
    { ...cur, fp: Object.values(oldSlots).sort().join(','), slots: oldSlots, confirmedMs: from - 1 },
    { ...cur, atMs: from },
  ] } as Any);
  resetPanelBasisMemos();
  resetWorkerReportCaches();
  const v = panelBasisInputs(s.ctx.snapshot.devices, s.ctx.recorder, s.world.E, { keepConstants: false })!.verdict;
  assert.deepEqual([v.state, v.reason?.code], ['refused', 'restart']);
  const f = await settled(s.ctx);
  assert.deepEqual([f.alarmSolar!.basis, why(f), f.alarmSolar!.code, f.forecastPvWhNext24], ['cores', 'slots-changed', 'restart', 0]);
  // The basis last accepted was the old map's: a want of days after the restart does not bring it back.
  setPanelBasisMembershipForTesting(s.world.membership);
  setPanelBasisVendorForTesting(new Map());
  resetPanelBasisMemos();
  resetWorkerReportCaches();
  const after = await settled(s.ctx);
  assert.deepEqual([after.alarmSolar!.basis, why(after), after.forecastPvWhNext24], ['cores', 'few-days', 0]);
});

/* ── the counted slots change under one forecast and one basis ─────────────────────────────────────────────────────────── */

test('★★★ a Core leaving the pool after the walk is memoised: the figures and the runway drop its slot at once', async () => {
  const { ctx, panel } = setup();
  await settled(ctx);
  const r3 = await buildReport('runway', ctx) as RunwayProjection;
  const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
  const f3 = alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {});
  assert.equal(f3.alarmSolar!.slotsCounted, 3);
  panel.projection.backupFullCapWh = 2 * WORLD_CAP; // 2026-11-14: the panel still lists the three, its pool is two Cores'
  const f2 = alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {});
  assert.equal(f2.alarmSolar!.slotsCounted, 2);
  assert.ok(f2.forecastPvWhNext24 < 0.8 * f3.forecastPvWhNext24, `the walk on two slots: ${f2.forecastPvWhNext24} of ${f3.forecastPvWhNext24}`);
  const r2 = await buildReport('runway', ctx) as RunwayProjection;
  assert.equal(r2.alarmSolar!.slotsCounted, 2);
  assert.ok(r2.forecastPvUsedKwh < 0.8 * r3.forecastPvUsedKwh, `the runway within its minute: ${r2.forecastPvUsedKwh} of ${r3.forecastPvUsedKwh}`);
});

test('★★★ a field slot whose capacity reads 0 after the basis was built is dropped by the pool rule, the check having passed', async () => {
  const { ctx, panel } = setup();
  const f3 = await settled(ctx);
  assert.deepEqual([f3.alarmSolar!.basis, f3.alarmSolar!.slotsCounted], ['panel', 3]);
  const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
  panel.projection.sources = panel.projection.sources.map((x: Any) => (x.slot === 1 ? { ...x, fullCap: 0 } : x));
  panel.projection.backupFullCapWh = 2 * WORLD_CAP;
  const f = alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {});
  assert.deepEqual([f.alarmSolar!.basis, why(f), f.alarmSolar!.slots], ['panel', null, [2, 3]]);
});

/* ── the forecast alerts: on the series the runway counts, and their cache keyed on it ─────────────────────────────────── */

test('★★★ the forecastAlerts report is computed on the series the runway counts, not on the Cores\' own', async () => {
  const s = setup();
  // The pool falling 1 % an hour over the last 3 h (the runtime alert's measured rate needs 8 points or more).
  const r0 = s.ctx.recorder;
  s.ctx.recorder = { ...r0, query: (sn: string, m: string, a: number, b: number, sec?: number) =>
    (sn === WORLD_PANEL && m === 'backup_pct'
      ? Array.from({ length: 13 }, (_, k) => ({ ts: s.now - (12 - k) * (H / 4), value: s.panel.projection.backupBatPercent + 3 - k / 4 }))
      : r0.query(sn, m, a, b, sec)) } as Recorder;
  const runtime = (alerts: Any[]) => alerts.filter((a) => a.id.startsWith('forecast-runtime-')).map((a) => `${a.severity} ${a.title}`);
  let differs = 0;
  for (const [remain, pct] of [[24_000, 26], [36_000, 39], [46_000, 50]] as const) {
    resetForecastCachesForTesting(); resetWorkerReportCaches(); resetForecastAlertsCache(); resetRunwayCache();
    s.panel.projection.backupRemainWh = remain; s.panel.projection.backupBatPercent = pct;
    const f = await settled(s.ctx);
    assert.equal(f.alarmSolar!.basis, 'panel');
    const raw = await buildReport('forecast', s.ctx) as DayForecast;
    resetForecastAlertsCache();
    const report = runtime(await buildReport('forecastAlerts', s.ctx) as Any[]);
    resetForecastAlertsCache();
    assert.deepEqual(report, runtime(computeForecastAlerts(s.ctx.snapshot.devices, s.ctx.recorder, f)), `pool ${pct} %`);
    resetForecastAlertsCache();
    if (JSON.stringify(report) !== JSON.stringify(runtime(computeForecastAlerts(s.ctx.snapshot.devices, s.ctx.recorder, raw)))) differs++;
  }
  assert.ok(differs > 0, 'on these pools the two series give another runtime alert');
});

test('★★★ the forecast alerts\' cache is keyed on the series: a switch recomputes though the depletion gate reads the same', async () => {
  const { ctx } = setup();
  const f = await settled(ctx);
  assert.equal(f.alarmSolar!.basis, 'panel');
  const raw = await buildReport('forecast', ctx) as DayForecast;
  const gate = (x: DayForecast): DayForecast => ({ ...x, minProjectedSoc: 90 });
  const cores = gate({ ...raw, alarmSolar: { ...f.alarmSolar!, basis: 'cores', why: 'refused', slots: [] } });
  resetForecastAlertsCache();
  const a1 = computeForecastAlerts(ctx.snapshot.devices, ctx.recorder, gate(f));
  const a2 = computeForecastAlerts(ctx.snapshot.devices, ctx.recorder, cores);
  assert.notEqual(a1, a2, 'recomputed on the other series');
  assert.equal(computeForecastAlerts(ctx.snapshot.devices, ctx.recorder, cores), a2, 'and cached on it');
});

/* ── which slots a short pool leaves out ───────────────────────────────────────────────────────────────────────────────── */

/** Slot `read`'s Core read and recording all window, the two others dark and on the panel's readings; the pool holds `poolSlots`.
 *  `week`: that Core's feed off on the days E-7..E-3 and its solar scaled, the sunlight data of the last 7 days scaled. */
async function oneRead(read: 1 | 3, missingDaysBack: number[], poolSlots = 2, week: { core: number; ghi: number } | null = null) {
  const dark: Array<number | null> = [31, 31, 31];
  dark[read - 1] = null;
  const mixed = buildPanelWorld({ now: Date.now(), startDays: 60, darkFromDays: dark });
  const own = WORLD_CORES[read - 1];
  const back = (ms: number): number => Math.round((siteDayStartMs(mixed.E) - siteDayStartMs(siteYmd(ms))) / (24 * H));
  const inWeek = (ms: number): boolean => back(ms) >= 1 && back(ms) <= 7;
  const s = setup({
    devices: { projected: [1, 2, 3].map((x) => x === read) },
    recorder: (r) => {
      const query = (sn: string, m: string, a: number, b: number, sec?: number) => {
        const rows = (sn === own ? mixed.recorder : r).query(sn, m, a, b, sec);
        if (week && sn === 'weather' && m === 'ghi_wm2') return rows.map((x) => (inWeek(x.ts) ? { ...x, value: x.value * week.ghi } : x));
        if (week && sn === own && m === 'pv_total') return rows.filter((x) => back(x.ts) < 3 || back(x.ts) > 7).map((x) => ({ ...x, value: x.value * week.core }));
        return rows;
      };
      return { ...r, query, queryMulti: (sn: string, ms: string[], a: number, b: number, sec?: number) => new Map(ms.map((m) => [m, query(sn, m, a, b, sec)])) } as Recorder;
    },
  });
  if (week) {
    const wx = s.world.weather(s.now) as Any;
    setWeatherCacheForTesting({ ...wx, hours: wx.hours.map((h: Any) => (inWeek(h.ts) ? { ...h, radiationWm2: h.radiationWm2 * week.ghi } : h)) } as Any);
  }
  const vendor = new Map(s.world.vendor);
  for (const k of missingDaysBack) vendor.delete(addDaysYmd(s.world.E, -k));
  setPanelBasisVendorForTesting(vendor);
  s.panel.projection.backupFullCapWh = poolSlots * WORLD_CAP;
  return { f: await settled(s.ctx), s };
}

test('★★★ a pool one slot short, the dark slots with fewer days on record: the slot with the most sun goes, not the one with the most days', async () => {
  // Slot 1 makes the least sun and has all 30 days; the panel's readings of slots 2 and 3 lack 4 of them, so over the window
  // slot 1 sums to more than either.
  const { f, s } = await oneRead(1, [30, 29, 28, 27]);
  const b = panelBasisInputs(s.ctx.snapshot.devices, s.ctx.recorder, s.world.E, { keepConstants: false })!;
  const total = (slot: number): number => [...b.slotMaps.get(`${WORLD_PANEL}#${slot}`)!.values()].reduce((x, w) => x + w, 0);
  assert.ok(total(1) > total(3) && total(3) > total(2), JSON.stringify([1, 2, 3].map(total)));
  assert.deepEqual([f.alarmSolar!.basis, f.alarmSolar!.slots], ['panel', [1, 2]]);
});

test('★★★ a pool one slot short, the slot with the most sun on its own Core\'s records: it is the one left out all the same', async () => {
  const { f } = await oneRead(3, []);
  assert.deepEqual([f.alarmSolar!.basis, f.alarmSolar!.slots], ['panel', [1, 2]]);
});

test('★★★ a pool two slots short, one Core read: the one slot with the least sun is counted, a read Core\'s slot compared like the others', async () => {
  const { f } = await oneRead(3, [], 1);
  assert.deepEqual([f.alarmSolar!.basis, f.alarmSolar!.slots], ['panel', [1]]);
});

test('★★★ a pool one slot short, one Core\'s feed off for most of the last week: the slots counted are the pair that gives the least together', async () => {
  // The last week made less than its sunlight says, so the 7-day correction lowers each dark slot's figure. A pair with slot 1
  // gets no correction (its days are not whole), so slots 1 and 2 give more together than 2 and 3, though less one by one.
  const { f, s } = await oneRead(1, [], 2, { core: 0.83, ghi: 1 / 0.75 });
  assert.equal(f.alarmSolar!.basis, 'panel', JSON.stringify(f.alarmSolar));
  const raw = await getDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, () => {});
  const b = panelBasisInputs(s.ctx.snapshot.devices, s.ctx.recorder, s.world.E, { keepConstants: false })!;
  const wh = (slots: number[]): number => panelSolarWalkForTesting(raw, panelBasisForSlots(b, slots), { asOfDay: s.world.E, builtAt: 1 })!.pvWhNext24;
  assert.ok(wh([2, 3]) < 0.95 * wh([1, 2]) && wh([2, 3]) < 0.95 * wh([1, 3]), JSON.stringify([wh([1, 2]), wh([1, 3]), wh([2, 3])]));
  assert.deepEqual([f.alarmSolar!.slots, f.forecastPvWhNext24], [[2, 3], wh([2, 3])]);
});

test('★★★ a slot whose capacity the panel stops reporting is not counted, a Core out of the pool', async () => {
  const s = setup();
  s.panel.projection.backupFullCapWh = 2 * WORLD_CAP;
  const f = await settled(s.ctx);
  assert.deepEqual(f.alarmSolar!.slots, [1, 2]);
  const raw = await getDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, () => {});
  s.panel.projection.sources = s.panel.projection.sources.map((x: Any) => (x.slot === 1 ? { ...x, fullCap: null } : x));
  const g = alarmDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, raw, {});
  assert.deepEqual(g.alarmSolar!.slots, [2]);
  assert.ok(g.forecastPvWhNext24 < f.forecastPvWhNext24);
  // Two small Cores and slot 1's capacity unreported: it takes a full Core's place, so a pool of 43,008 Wh has one small one out.
  s.panel.projection.sources = s.panel.projection.sources.map((x: Any) => ({ ...x, fullCap: x.slot === 1 ? null : 12_288 }));
  s.panel.projection.backupFullCapWh = WORLD_CAP + 12_288;
  assert.deepEqual(alarmDayForecast(s.ctx.snapshot.devices, s.ctx.recorder, raw, {}).alarmSolar!.slots, [2]);
});

/* ── Cores coming back one by one ──────────────────────────────────────────────────────────────────────────────────────── */

test('★★★ two Cores recording all window, the third read again today: the figures wait for the basis, then count the panel for its slot', async () => {
  const mixed = buildPanelWorld({ now: Date.now(), startDays: 60, darkFromDays: [null, null, 31] });
  const two = new Set<string>([WORLD_CORES[0], WORLD_CORES[1]]);
  const { ctx } = setup({
    devices: { projected: [true, true, true] },
    recorder: (r) => ({
      ...r,
      query: (sn: string, m: string, a: number, b: number, sec?: number) => (two.has(sn) ? mixed.recorder : r).query(sn, m, a, b, sec),
      queryMulti: (sn: string, ms: string[], a: number, b: number, sec?: number) => (two.has(sn) ? mixed.recorder : r).queryMulti(sn, ms, a, b, sec),
    }) as Recorder,
  });
  const first = await buildReport('alarmForecast', ctx) as DayForecast;
  assert.deepEqual([why(first), first.homeBasisPending], ['pending', true], 'not served as final on two Cores\' solar');
  const raw = await buildReport('forecast', ctx) as DayForecast;
  assert.equal(raw.solarModelSns!.length, 3, 'all three read');
  const f = await settled(ctx);
  assert.deepEqual([f.alarmSolar!.basis, f.alarmSolar!.slotsRead], ['panel', 3]);
  assert.ok(f.forecastPvWhNext24 > raw.forecastPvWhNext24 * 1.25, `${f.forecastPvWhNext24} against ${raw.forecastPvWhNext24}`);
});

/* ── a build superseded while the first basis is awaited ───────────────────────────────────────────────────────────────── */

for (const [label, reset] of [
  ['a device arrival', () => resetWorkerReportCaches()],
  ['rows moved', () => resetWorkerSampleCaches()],
] as const) {
  test(`★★★ ${label} while the first build is in flight: still pending once the superseded build settles, then the new basis`, async () => {
    const { ctx } = setup();
    const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
    let rel1 = (): void => {};
    let rel2 = (): void => {};
    try {
      const h1 = { afterAlarmReports: () => new Promise<void>((r) => { rel1 = r; }) };
      assert.equal(why(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, h1)), 'pending');
      const old = panelSolarRefreshForTesting()!;
      advanceBasisGeneration(); // as noteReportBasis / noteSamplesGeneration do
      reset();
      const h2 = { afterAlarmReports: () => new Promise<void>((r) => { rel2 = r; }) };
      assert.equal(why(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, h2)), 'pending');
      rel1();
      await old;
      assert.equal(why(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, h2)), 'pending', 'the superseded build did not end the wait');
      rel2();
      await panelSolarRefreshForTesting();
      assert.equal(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {}).alarmSolar!.basis, 'panel');
    } finally {
      // A held build left in flight would hold every later test's build ('one at a time').
      rel1();
      rel2();
    }
  });
}

test('★★★ a superseded build that fails late does not hold back the build of the new basis', async () => {
  const { ctx } = setup();
  const raw = await getDayForecast(ctx.snapshot.devices, ctx.recorder, () => {});
  let failing = false;
  const failed = new Proxy(ctx.recorder, { get: (t: Any, k) => (typeof t[k] !== 'function' ? t[k]
    : (...a: Any[]) => { if (failing) throw new Error('recorder error'); return t[k](...a); }) }) as Recorder;
  let release = (): void => {};
  try {
    const held = { afterAlarmReports: () => new Promise<void>((r) => { release = r; }) };
    assert.equal(why(alarmDayForecast(ctx.snapshot.devices, failed, raw, held)), 'pending');
    const old = panelSolarRefreshForTesting()!;
    advanceBasisGeneration();
    resetWorkerSampleCaches();
    failing = true;
    release();
    await old;
    assert.equal(why(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {})), 'pending');
    assert.ok(panelSolarRefreshForTesting(), 'its build has started');
    await panelSolarRefreshForTesting();
    assert.equal(alarmDayForecast(ctx.snapshot.devices, ctx.recorder, raw, {}).alarmSolar!.basis, 'panel');
  } finally {
    release();
  }
});

/* ── the overlay where the raw forecast restores Cores ─────────────────────────────────────────────────────────────────── */

test('★★ a mixed plant (Core 1 read, two dark 19 days): the raw forecast restores two Cores, the overlay counts the panel and none', async () => {
  const now = Date.now();
  const mixed = buildPanelWorld({ now, startDays: 60, darkFromDays: [null, 19, 19] });
  const { ctx } = setup({ darkFromDays: [19, 19, 19], devices: { projected: [true, false, false] }, recorder: (r) => core1From(r, mixed.recorder) });
  const raw = await buildReport('forecast', ctx) as DayForecast;
  const f = await settled(ctx);
  assert.ok((raw.restoredCoreCount ?? 0) > 0, `raw restores ${raw.restoredCoreCount}`);
  assert.deepEqual([f.alarmSolar!.basis, f.restoredCoreCount], ['panel', 0]);
});

/* ── source pins: the background build waits for the alarm-path reports ───────────────────────────────────────────────── */

test('★★ the alarm forecast asks for its basis behind the alarm-path reports in flight (source pin, reports.ts)', () => {
  const src = readFileSync(new URL('../src/reports.ts', import.meta.url), 'utf8');
  assert.match(src, /alarmForecastParts\(devicesOf\(ctx\), ctx\.recorder, fc, \{ log: ctx\.log, afterAlarmReports \}\)/);
});
