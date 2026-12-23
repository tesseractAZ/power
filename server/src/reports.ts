import type { Recorder } from './recorder.js';
import type { SnapshotStore, FleetSnapshot, DeviceSnapshot } from './snapshot.js';
import type { Alert } from './alerts.js';
import {
  getDayForecast,
  computeDegradation,
  computeRunway,
  computeRoundTripEfficiency,
  computeClipping,
  computeCurtailment,
  computeCurtailmentAlerts,
  computeBaselineAlerts,
  computeForecastAlerts,
  computeSelfConsumption,
  computeCarbonReport,
  computeTariffReport,
  computeThermalEvents,
  computeEquipmentHealth,
  computeShadeReport,
  computeSoilingDecomposition,
  computeStringMismatch,
  computeEvWindowPrediction,
  computeChargeCurveFingerprint,
  computeInternalResistance,
  computeForecastSkill,
  PV_BAND_CAL_WINDOW_DAYS,
  computeAmbientThermalForecast,
  computeProbabilisticForecast,
  computeMultiDayForecast,
  getPlanningForecast,
  panelSolarForCards,
  alarmForecastParts,
  alarmSolarPending,
  PANEL_BASIS_PENDING_MESSAGE,
  type DayForecast,
  unfittedDaylightHourTs,
  computeBayesianSolarModel,
  diurnalBaselinePredictor,
  forecastHourPvW,
  preferRealizedGhiRows,
  queryRealizedGhi,
  resetWorkerReportCaches,
  resetWorkerSampleCaches,
} from './analytics.js';
import { reportBasisKey } from './analytics/fleet.js';
import { advanceBasisGeneration, basisGeneration, runInBasisGeneration, resetBasisGenerationForTesting } from './analytics/flightBasis.js';
import { computeTotals, circuitHistoryByDay } from './aggregator.js';
import { siteHour } from './siteTime.js';
import { backtestPvForecast } from './backtest.js';

/**
 * v1.11.0 (review F24) — build the predictor for the REAL alarm-facing forecaster:
 * the learned GHI→PV solar model × recorded GHI, capped at the observed ceiling,
 * then multiplied by the same clamped pvBiasFactor computeRunway/probabilistic
 * consume. Historical GHI + cloud come from the recorder's durable `weather`
 * series. This is the model the alarm actually uses — the pre-v1.11.0 backtest
 * scored only the diurnal typical-day BASELINE (`model:'typical-day-baseline'`),
 * so the r²≈0.94 headline described a model nothing alarms on, and F5/F11's real
 * drift was invisible to the system's own health reporting.
 */
function alarmModelPredictor(
  fc: { solarModel: { hourly: Array<{ hour: number; coeff: number | null; observedMaxPvW: number }> }; pvBiasFactor?: number; typicalPvCurveWhPerHour?: number[] },
  recorder: Recorder,
  nowMs: number,
  hoursBack: number,
): (hourStartMs: number) => number {
  const windowStart = nowMs - hoursBack * 3_600_000;
  const ghiByHe = new Map<number, number>();
  const cloudByHe = new Map<number, number>();
  // v1.173.0 (GHI stage 2) — realized-first: this scores the MODEL, and `ghi_wm2` is a
  // ~3-4-day-lead forecast. cloud_pct stays first-write (it only feeds forecastHourPvW's
  // null-coeff night fallback, and no realized cloud capture exists).
  for (const r of preferRealizedGhiRows(
    recorder.query('weather', 'ghi_wm2', windowStart, nowMs, 3600),
    queryRealizedGhi(recorder, windowStart, nowMs),
  )) ghiByHe.set(Math.floor(r.ts / 3_600_000), r.value);
  for (const r of recorder.query('weather', 'cloud_pct', windowStart, nowMs, 3600)) cloudByHe.set(Math.floor(r.ts / 3_600_000), r.value);
  const bias = fc.pvBiasFactor ?? 1;
  const curve = fc.typicalPvCurveWhPerHour ?? [];
  return (hourStartMs: number): number => {
    const hod = siteHour(hourStartMs);
    const resp = fc.solarModel.hourly[hod];
    if (!resp) return 0;
    const he = Math.floor(hourStartMs / 3_600_000);
    const ghi = ghiByHe.get(he) ?? null;
    // clearnessHist=1: the modelled (coeff≠null) branch — the alarm's clear-day
    // path — ignores it; the fallback branch only runs for null-coeff night hours
    // where ghi≈0 and pv≈0 either way.
    const { pv } = forecastHourPvW(resp as any, ghi, cloudByHe.get(he) ?? null, curve[hod] ?? 0, 1);
    // Mirror getDayForecast's pvAlarm clamp: re-cap AFTER the bias multiply so an
    // under-predicting model can't project more PV than the array has produced.
    const hourCeil = resp.coeff != null ? resp.observedMaxPvW * 1.05 : null;
    return hourCeil != null ? Math.min(pv * bias, hourCeil) : pv * bias;
  };
}

/**
 * v0.10.0 — the report registry.
 *
 * Every recorder-backed analytics computation is registered here as a named
 * async builder. This is the single source of truth for "what each report
 * contains and what it depends on" (e.g. runway/clipping/multi-day all need
 * the day-forecast first — each builder fetches it via getDayForecast, which
 * is internally cached so the repeat calls are free).
 *
 * The registry runs INSIDE the analytics worker thread (analyticsWorker.ts)
 * against a read-only recorder, so these multi-second history scans never
 * touch the main event loop. It's also a plain module, so unit tests call
 * buildReport() directly with a synthetic recorder — no worker required.
 *
 * Pure assemblers that take already-computed inputs and no recorder
 * (computeConfidenceSnapshot, computeRepairIssues, computePackRiskScores/V2,
 * computeDispatchPlan, buildCalendarIcs) intentionally stay on the MAIN
 * thread — they're cheap and compose these reports there.
 */

export interface ReportCtx {
  recorder: Recorder;
  snapshot: FleetSnapshot;
  log: (m: string) => void;
}

export interface ReportArgs {
  days?: number;
  /** circuitHistory */
  sn?: string;
  ch?: number;
  metric?: string;
  /** totals */
  sinceMs?: number;
  untilMs?: number;
  /** v1.190.2 — totals: the home's figures as the lifetime counters book them, the energy bridge's
   *  windows included (aggregator.TotalsOptions.bridged; the Today card). */
  bridged?: boolean;
  /** backtest */
  dpuSns?: string[];
  hoursBack?: number;
  typicalWhPerHour?: number;
  /** v0.13.1 — 24-slot hour-of-day PV curve (Wh/h) for the diurnal baseline
   *  predictor; when present the backtest uses curve[hourOfDay] instead of the
   *  flat typicalWhPerHour scalar (fixes the R²≈0 flat-constant baseline). */
  typicalPvCurveWhPerHour?: number[];
  /** R5 (v1.189.0) — forecast, probabilisticForecast: the forecast is built on weather at most this
   *  old (getDayForecast's `maxWeatherAgeMs`; the morning refresh, plan §3.4). Absent: the worker's
   *  own caches, as before. */
  maxWeatherAgeMs?: number;
  /** v1.204.0 — planningForecast, planningProbabilisticForecast, multiDayForecast {basis: 'planning'}:
   *  E, the site day (YYYY-MM-DD) of the evening decision that owns the night window (the plan date). Every
   *  planning window ends at the start of that day, and the report echoes it. */
  asOfDay?: string;
  /** v1.204.0 — multiDayForecast: 'planning' rolls up the planning layer as of `asOfDay`. */
  basis?: 'planning';
}

/** R5 — the day forecast's weather-age option from a report's args (absent ⇒ none: the call is
 *  exactly the pre-R5 one). */
const weatherAgeOpts = (a: ReportArgs): { maxWeatherAgeMs: number } | undefined =>
  (a.maxWeatherAgeMs != null && Number.isFinite(a.maxWeatherAgeMs) ? { maxWeatherAgeMs: a.maxWeatherAgeMs } : undefined);

const devicesOf = (ctx: ReportCtx): Record<string, DeviceSnapshot> => ctx.snapshot.devices;

/** Minimal SnapshotStore shim — computeTotals only ever calls store.get(). */
const shimStore = (ctx: ReportCtx): SnapshotStore =>
  ({ get: () => ctx.snapshot } as unknown as SnapshotStore);

type Builder = (ctx: ReportCtx, args: ReportArgs) => unknown | Promise<unknown>;

/** v1.220.0 — the day forecast, and the same as the alarm path reads it (analytics.ts alarmForecastParts). A new panel basis is
 *  only asked for here, and built after the alarm-path reports in flight. */
async function alarmForecastOf(ctx: ReportCtx): Promise<{ fc: DayForecast; alarm: ReturnType<typeof alarmForecastParts> }> {
  const fc = await getDayForecast(devicesOf(ctx), ctx.recorder, ctx.log);
  return { fc, alarm: alarmForecastParts(devicesOf(ctx), ctx.recorder, fc, { log: ctx.log, afterAlarmReports }) };
}

const BUILDERS: Record<string, Builder> = {
  // The day forecast on the Cores' own series. v1.220.0 — the PLANNING readers' report (the night plan, the dispatch plan, the
  // archive, the backtest): what the alarms, the publishers and the console read is 'alarmForecast'.
  forecast: (ctx, a) => getDayForecast(devicesOf(ctx), ctx.recorder, ctx.log, weatherAgeOpts(a)),
  // v1.220.0 — the day forecast as the runway counts it: the alert monitor's forecast feed, Home Assistant's forecast
  // sensors (both publishers), the calendar's dip event and the console (analytics.ts alarmDayForecast).
  alarmForecast: async (ctx) => (await alarmForecastOf(ctx)).alarm.forecast,
  // v1.218.0 — GET /api/forecast alone. v1.220.0 — 'alarmForecast', plus `panelSolar`: the forecast cards' solar on the panel's
  // own per-slot readings while no Core PV is in the window and the alarm series does not count those readings itself
  // (analytics.ts panelSolarForCards; null otherwise). When it does, the figures above ARE that solar and `panelSolar` is null:
  // a page loaded before v1.220.0 draws them as any forecast, without its line that the runway alarm counts none of it.
  // No basis is built on this request (afterAlarmReports).
  forecastCards: async (ctx) => {
    const { fc, alarm } = await alarmForecastOf(ctx);
    const panelSolar = alarm.panel ? null : panelSolarForCards(devicesOf(ctx), ctx.recorder, fc, { log: ctx.log, afterAlarmReports });
    return { ...alarm.forecast, panelSolar };
  },
  degradation: (ctx) => computeDegradation(devicesOf(ctx), ctx.recorder),
  runway: async (ctx) => computeRunway(devicesOf(ctx), ctx.recorder, (await alarmForecastOf(ctx)).alarm.forecast),
  roundTripEfficiency: (ctx, a) => computeRoundTripEfficiency(devicesOf(ctx), ctx.recorder, a.days ?? 7),
  clipping: async (ctx) => {
    const fc = await getDayForecast(devicesOf(ctx), ctx.recorder, ctx.log);
    return computeClipping(devicesOf(ctx), ctx.recorder, fc);
  },
  curtailment: (ctx) => computeCurtailment(devicesOf(ctx), ctx.recorder, ctx.log),
  curtailmentAlerts: (ctx) => computeCurtailmentAlerts(devicesOf(ctx), ctx.recorder, ctx.log),
  baselineAlerts: (ctx) => computeBaselineAlerts(devicesOf(ctx), ctx.recorder),
  forecastAlerts: async (ctx) => {
    // v0.41.0 — pass the depletion-aware day forecast so computeForecastAlerts can gate
    // the trailing-3h runtime alert on it (suppresses the false overnight depletion).
    // v1.220.0 — on the series the runway counts. While that waits for this worker's first panel basis the report REJECTS:
    // an alert list computed with no solar would raise and then clear an alert that neither basis calls for, and
    // the monitor keeps what it had on a failed read (alertMonitor.ts createLastGoodFeed).
    const { forecast } = (await alarmForecastOf(ctx)).alarm;
    if (alarmSolarPending(forecast)) throw new Error(PANEL_BASIS_PENDING_MESSAGE);
    return computeForecastAlerts(devicesOf(ctx), ctx.recorder, forecast);
  },
  selfConsumption: (ctx, a) => computeSelfConsumption(devicesOf(ctx), ctx.recorder, a.days ?? 7),
  carbon: (ctx, a) => computeCarbonReport(devicesOf(ctx), ctx.recorder, a.days ?? 7),
  tariff: (ctx, a) => computeTariffReport(devicesOf(ctx), ctx.recorder, a.days ?? 7),
  thermalEvents: (ctx) => computeThermalEvents(devicesOf(ctx), ctx.recorder),
  equipmentHealth: (ctx) => computeEquipmentHealth(devicesOf(ctx), ctx.recorder),
  shadeReport: (ctx) => computeShadeReport(devicesOf(ctx), ctx.recorder),
  soilingDecomposition: (ctx) => computeSoilingDecomposition(devicesOf(ctx), ctx.recorder),
  stringMismatch: (ctx) => computeStringMismatch(devicesOf(ctx), ctx.recorder),
  evWindowPrediction: (ctx) => computeEvWindowPrediction(devicesOf(ctx), ctx.recorder),
  // v1.187.20 — stale-while-revalidate (analytics.ts): a value past its refresh point is returned at
  // once and rebuilt in the background inside this flight's basis generation; a failed rebuild logs.
  chargeCurve: (ctx) => computeChargeCurveFingerprint(devicesOf(ctx), ctx.recorder, { log: ctx.log }),
  internalResistance: (ctx) => computeInternalResistance(devicesOf(ctx), ctx.recorder),
  forecastSkill: async (ctx, a) => {
    const fc = await getDayForecast(devicesOf(ctx), ctx.recorder, ctx.log);
    // v1.173.0 (GHI stage 2) — display/diagnostic skill (/api/forecast-skill, /api/confidence,
    // the forecast-bias repair card) scores the MODEL against realized irradiance.
    return computeForecastSkill(devicesOf(ctx), ctx.recorder, fc, a.days ?? 7, 'realized');
  },
  ambientThermal: (ctx) => computeAmbientThermalForecast(devicesOf(ctx), ctx.recorder),
  probabilisticForecast: async (ctx, a) => {
    const fc = await getDayForecast(devicesOf(ctx), ctx.recorder, ctx.log, weatherAgeOpts(a));
    // v1.30.0 — feed the band a 30-day skill window (PV_BAND_CAL_WINDOW_DAYS),
    // not the 7-day default: the F30 calibration gate needs ≥14 SCORED days,
    // which a 7-day report can never contain (bandSigmaCal sat pinned at 1 in
    // production since v1.23.0) and a 14-day window only reaches at 100%
    // weather/telemetry coverage (live: 9/14). One window serves BOTH skillFrac
    // and the calibration so the shrink ratio is measured on the same sample
    // the sigma was built from.
    // v1.173.0 (GHI stage 2) kept this on the first-write basis pending a policy decision:
    // this skill sets skillFrac, bandSigmaCal, bandCoveredDays / bandRealizedCoveragePct (the night-charge
    // basis gate) and realizedDailyErrHalfFrac (the multi-day P10/P90 widening that sizes
    // the buy). ★ v1.173.1 (2026-09-21) — policy: the calibrator uses the more accurate
    // data. It now scores on REALIZED irradiance: the band stops carrying a
    // ~3-4-day-lead weather-forecast error that is not the day-ahead band's own error, and
    // the multi-day widening narrows accordingly (~40% on the 2026-09 window) — weekend
    // carries buy somewhat less. Hours with no realized capture fall back to first-write.
    const skill = await computeForecastSkill(
      devicesOf(ctx), ctx.recorder, fc, PV_BAND_CAL_WINDOW_DAYS, 'realized',
    );
    return computeProbabilisticForecast(fc, skill);
  },
  multiDayForecast: async (ctx, a) => {
    const fc = await getDayForecast(devicesOf(ctx), ctx.recorder, ctx.log);
    if (a.basis === 'planning') {
      // v1.204.0 — the rollup on the planning layer as of E (null: no planning layer for that E).
      const p = await getPlanningForecast(devicesOf(ctx), ctx.recorder, ctx.log, a.asOfDay ?? '');
      if (p == null) return null;
      const md = await computeMultiDayForecast(devicesOf(ctx), ctx.recorder, fc, a.days ?? 3, p);
      return { ...md, basis: 'planning', asOfDay: p.asOfDay };
    }
    return computeMultiDayForecast(devicesOf(ctx), ctx.recorder, fc, a.days ?? 3);
  },
  // v1.204.0 — the planning layer as of E (getPlanningForecast): the panel-measured solar basis, its
  // verdict (the 7-day energy balance) and figures. Null for a malformed E, an E after today, or no
  // house panel. The night-charge planner's alone: no alarm and no published report reads it. (v1.218.0 — the
  // forecast cards read a layer built with the same derivation as of today, from their own caches: 'forecastCards'.)
  planningForecast: (ctx, a) => getPlanningForecast(devicesOf(ctx), ctx.recorder, ctx.log, a.asOfDay ?? ''),
  // v1.204.0 — the band on the planning layer as of E: the same 30-day realized-GHI skill window and
  // band math as 'probabilisticForecast', on the planning model, the resolver's per-slot actuals and
  // windows ending at the start of E. It echoes E with the verdict, the basis and the model's keys.
  planningProbabilisticForecast: async (ctx, a) => {
    const fc = await getDayForecast(devicesOf(ctx), ctx.recorder, ctx.log);
    const p = await getPlanningForecast(devicesOf(ctx), ctx.recorder, ctx.log, a.asOfDay ?? '');
    if (p == null) return null;
    const skill = await computeForecastSkill(
      devicesOf(ctx), ctx.recorder, fc, PV_BAND_CAL_WINDOW_DAYS, 'realized', undefined, { kind: 'planning', planning: p },
    );
    const band = await computeProbabilisticForecast(fc, skill, p);
    return {
      ...band,
      asOfDay: p.asOfDay,
      planningIdentity: p.identity,
      planningPvBasis: p.planningPvBasis,
      planningVerdict: p.planningVerdict,
      planningModelKeys: p.planningModelKeys,
      // v1.204.0 — the window mix the plan's basis sentence discloses (days of the 30 with an admitted panel reading).
      planningAdmittedDays: p.planningAdmittedDays,
      // v1.204.0 — and the admitted days per slot, for the ledger's panel-row PV actual (slot numbers only).
      planningAdmittedSlotDays: p.planningAdmittedSlotDays,
      // v1.204.0 (L5) — when the planning layer (its verdict and admitted set) was built: a panel row's PV actual reads the admitted
      // set only from a layer built after the morning its last span day's daily total comes in.
      planningGeneratedAt: p.generatedAt,
      // ★★★ v1.210.0 — the band's hours whose PV is the typical-day fallback while the sun may be up: the mid-day shadow sizes on no leg
      // whose hours fall on one (panelPvSelection.shadowPvBasis). The live overnight plan does not read it.
      planningUnfittedDaylightTs: unfittedDaylightHourTs(p.planningHours),
    };
  },
  bayesianSolar: (ctx) => computeBayesianSolarModel(devicesOf(ctx), ctx.recorder),
  totals: (ctx, a) => computeTotals(shimStore(ctx), ctx.recorder, a.sinceMs ?? 0, a.untilMs ?? Date.now(), { bridged: a.bridged === true }),
  circuitHistory: (ctx, a) => circuitHistoryByDay(ctx.recorder, a.sn ?? '', a.ch ?? 0, a.days ?? 7, a.metric),
  // v0.13.1 — we can't postMessage a function, so the worker reconstructs the
  // predictor from args: a 24-slot diurnal curve (curve[hourOfDay], night≈0 /
  // noon≈peak) when present, else the legacy flat scalar. The flat constant is
  // why the backtest scored R²≈0 — it predicted the same Wh for night and noon.
  backtest: async (ctx, a) => {
    const hoursBack = a.hoursBack ?? 168;
    const dpuSns = a.dpuSns ?? [];
    const baseline = backtestPvForecast({
      recorder: ctx.recorder,
      dpuSns,
      hoursBack,
      predict:
        a.typicalPvCurveWhPerHour && a.typicalPvCurveWhPerHour.length === 24
          ? diurnalBaselinePredictor(a.typicalPvCurveWhPerHour)
          : () => a.typicalWhPerHour ?? 0,
    });
    // v1.11.0 (review F24) — ALSO score the Cores' own fitted model, the one computeRunway consumes while the alarm basis
    // is 'cores'. v1.220.0 — under the panel basis the runway counts the panel's walk instead (analytics.ts THE ALARM
    // BASIS), which this score does not cover.
    let alarmModel: unknown = null;
    try {
      const fc: any = await getDayForecast(devicesOf(ctx), ctx.recorder, ctx.log);
      if (fc?.solarModel?.hourly?.length === 24) {
        alarmModel = backtestPvForecast({
          recorder: ctx.recorder,
          dpuSns,
          hoursBack,
          predict: alarmModelPredictor(fc, ctx.recorder, Date.now(), hoursBack),
        });
      }
    } catch { /* alarm-model score is best-effort; baseline still returned */ }
    // v1.11.0 (review F24) — spell out the two bias conventions so the seed
    // contradiction (backtest bias > 0 "over-forecast" vs pvBiasFactor > 1
    // "under-forecast") is reconciled, not just presented side by side.
    return {
      ...baseline,
      model: 'typical-day-baseline',
      alarmModel,
      biasConvention:
        "bias = mean(predicted − actual) Wh/h; POSITIVE = the model over-forecast PV. Distinct from /api/confidence.pvBiasFactor = Σactual/Σpredicted (a MULTIPLIER); pvBiasFactor > 1 = the raw model UNDER-produces and the alarm scales PV UP. The two describe the SAME error with opposite-signed conventions.",
    };
  },
};

export type ReportName = keyof typeof BUILDERS;

export function isReportName(name: string): name is ReportName {
  return Object.prototype.hasOwnProperty.call(BUILDERS, name);
}

/**
 * v1.186.0 — worker-side single-flight, keyed by report name + args.
 *
 * Log 2026-09-23: 'report:degradation' timed out after 6 of 7 boots. The builders check their
 * TTL cache on entry and fill it only at the end, and nothing serialised the worker's async
 * message handler, so the self-warm loop's cold 'degradation', the HA publish's request and
 * the analytics client's retry after a 30 s timeout each ran their own full scan on the one
 * worker thread — the retry started a third copy while the worker was at its busiest.
 *
 * A caller whose key is already in flight now joins that computation and receives its result.
 * The key is EXACT (sorted keys, numbers untruncated — unlike the client's cache key): a join
 * must return precisely what was asked for. The slot clears when the flight settles, success
 * or failure, so a rejection is never cached. A flight older than FLIGHT_MAX_JOIN_MS is presumed
 * wedged and is not joined: the longest builder runs ~20 s, and a hung promise must not
 * silence an alarm-path report (forecast, runway, the alert reports) for the life of the
 * process — before v1.186.0 every request computed independently, and that stays the fallback.
 */
export const FLIGHT_MAX_JOIN_MS = 5 * 60_000;

export const buildFlightKey = (name: string, args: ReportArgs): string => {
  const keys = Object.keys(args ?? {}).sort();
  if (keys.length === 0) return name;
  const canon: Record<string, unknown> = {};
  for (const k of keys) canon[k] = (args as Record<string, unknown>)[k];
  return name + ' ' + JSON.stringify(canon);
};

export interface KeyedFlights {
  run<T>(key: string, fn: () => T | Promise<T>): Promise<T>;
  size(): number;
  /** v1.218.0 — the flights in progress whose key passes `pick` (each settles, success or failure). */
  inFlight(pick: (key: string) => boolean): Array<Promise<unknown>>;
}

export function keyedSingleFlight(maxJoinMs: number = FLIGHT_MAX_JOIN_MS, now: () => number = Date.now): KeyedFlights {
  const flights = new Map<string, { p: Promise<unknown>; startedMs: number }>();
  return {
    run<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
      const t = now();
      const flying = flights.get(key);
      if (flying && t - flying.startedMs < maxJoinMs) return flying.p as Promise<T>;
      // The builder starts on a microtask AFTER the slot is registered, so a builder that
      // throws synchronously still settles through the same finally and frees its slot.
      const p: Promise<T> = Promise.resolve()
        .then(fn)
        .finally(() => { if (flights.get(key)?.p === p) flights.delete(key); });
      flights.set(key, { p, startedMs: t });
      return p;
    },
    size: () => flights.size,
    inFlight: (pick) => [...flights].filter(([k]) => pick(k)).map(([, f]) => f.p),
  };
}

const reportFlights = keyedSingleFlight();

/** Test-only seam: the worker's report flights (to hold one in flight). */
export function reportFlightsForTesting(): KeyedFlights { return reportFlights; }

/**
 * v1.218.0 — the reports the alarm path asks the worker for: the alert monitor's feeds (forecast, curtailmentAlerts,
 * baselineAlerts, forecastAlerts; alertMonitor.ts DEVICE_MAP_ALERT_FEEDS) and the runway. v1.220.0 — its forecast feed asks for
 * 'alarmForecast'; 'forecast' stays (the day forecast all of them are built on).
 */
export const ALARM_PATH_REPORTS: readonly string[] = ['forecast', 'alarmForecast', 'runway', 'curtailmentAlerts', 'baselineAlerts', 'forecastAlerts'];

/** v1.218.0 — the report name of a flight key (`name`, `name {args}`, then ` @basis #gen`). */
export const flightReportName = (key: string): string => key.split(' ')[0];

/**
 * v1.218.0 — resolves once every alarm-path report in flight NOW has settled, and then a macrotask turn later: the
 * forecast cards' panel display basis is built after them (analytics.ts panelSolarForCards), never ahead of one.
 */
export async function afterAlarmReports(): Promise<void> {
  await Promise.allSettled(reportFlights.inFlight((k) => ALARM_PATH_REPORTS.includes(flightReportName(k))));
  await yieldTurn();
}

/**
 * v1.187.18 — a report is served only on the device basis it was computed on.
 *
 * 2026-10-11 12:23 (the v1.187.17 restart): the worker's first warm pass ran on a boot-time map
 * where one bench Core had a projection and the panel did not, and every report it built was
 * cached for its full TTL. Degradation read 4 packs of 24 until 12:53 (HA: packs_total 4,
 * projecting 0, no soonest EOL); a sweep found 13 of the 25 worker reports could latch such a
 * basis the same way. The v1.186.3 hydration guard clears only the main thread's 20 s report
 * cache, never the worker's own caches; and a request on the hydrated map JOINED a flight that
 * had started on the partial one (4/4/4 packs where 4/24/24 was right).
 *
 * Now every request computes the basis (reportBasisKey: projected Cores | projected panels |
 * panel-listed Cores) from the snapshot it runs on:
 *  - when an element ARRIVES, the worker's result caches are reset (resetWorkerReportCaches) and
 *    the basis generation moves on (analytics/flightBasis.ts);
 *  - the basis is part of the flight key, so a request on a new basis never joins a flight that
 *    started on an old one;
 *  - each flight runs in the generation it was asked in, and a flight whose generation has been
 *    superseded writes no cache (cacheWritable): what it computes after the reset reaches only
 *    its own caller (the readiness-vs-value-across-an-await pattern). A flight on the current
 *    basis keeps everything it caches.
 *
 * An element that LEAVES does not reset (what is cached was built on more than the map now
 * holds; the TTLs and the forecast's own model check bound it). Only the panel's source list can
 * flicker (projections survive a cloud-offline transition), so a RE-arrival (an element already
 * seen in this worker's life) resets at most once per BASIS_REARRIVAL_RESET_MIN_MS: the first one
 * at once, later ones deferred to the end of that window, never dropped. A first sighting — the
 * boot fill, a Core new to the account — always resets at once. A flapping source therefore costs
 * at most one cold pass per window, and what was built during a dip is served for at most a window.
 */
export const BASIS_REARRIVAL_RESET_MIN_MS = 5 * 60_000;

interface BasisState {
  key: string | null;
  parts: Set<string>;
  seen: Set<string>;
  lastRearrivalResetMs: number;
  pending: boolean;
}
const freshBasis = (): BasisState => ({
  key: null, parts: new Set(), seen: new Set(), lastRearrivalResetMs: -Infinity, pending: false,
});
let basis = freshBasis();

/** `dpus|panels|home` → tagged elements (`0:sn` a projected Core, `1:sn` a panel, `2:sn` a home Core). */
const basisParts = (key: string): string[] =>
  key.split('|').flatMap((seg, i) => (seg ? seg.split(',').map((sn) => `${i}:${sn}`) : []));

const countsOf = (key: string | null): string => {
  const [d = '', p = '', h = ''] = (key ?? '').split('|');
  const n = (seg: string) => (seg ? seg.split(',').length : 0);
  return `${n(d)} Cores, ${n(p)} panels, ${n(h)} home`;
};

function resetBasisCaches(): void {
  advanceBasisGeneration();
  basis.pending = false;
  resetWorkerReportCaches();
}

/** v1.187.18 — note the basis a request runs on, resetting the worker's result caches when an
 *  element arrives (see above). Returns the generation the request runs in. Exported for tests. */
export function noteReportBasis(key: string, nowMs: number = Date.now(), log: (m: string) => void = () => {}): number {
  if (key === basis.key && !basis.pending) return basisGeneration();
  const parts = basisParts(key);
  const arrived = parts.filter((e) => !basis.parts.has(e));
  const firstSight = arrived.some((e) => !basis.seen.has(e));
  const prev = basis.key;
  for (const e of parts) basis.seen.add(e);
  basis.key = key;
  basis.parts = new Set(parts);
  if (firstSight) {
    resetBasisCaches();
    log(`analytics-worker: report basis ${countsOf(prev)} → ${countsOf(key)}: report caches reset (generation ${basisGeneration()})`);
  } else if (arrived.length > 0 || basis.pending) {
    if (nowMs - basis.lastRearrivalResetMs >= BASIS_REARRIVAL_RESET_MIN_MS) {
      basis.lastRearrivalResetMs = nowMs;
      resetBasisCaches();
      log(`analytics-worker: report basis ${countsOf(prev)} → ${countsOf(key)} (a source returned): report caches reset (generation ${basisGeneration()})`);
    } else if (!basis.pending) {
      basis.pending = true;
      log(`analytics-worker: report basis ${countsOf(prev)} → ${countsOf(key)} (a source returned within ${BASIS_REARRIVAL_RESET_MIN_MS / 60_000} min of the last): reset deferred`);
    }
  }
  return basisGeneration();
}

/**
 * v1.188.1 (review) — the samples generation this worker last built on (null before its first
 * report). heldSamples.ts SAMPLES_GENERATION_SQL: it moves whenever rows leave `samples` (a
 * held-sample move) or come back (a restore).
 */
let samplesGen: number | null = null;

/**
 * v1.188.1 (review) — note the samples generation a request runs on. When it has moved since the
 * last request, the rows some cached figure was built on are gone (or back): the closed-day memos
 * and every result cache are reset (resetWorkerSampleCaches) and the basis generation moves on, so
 * a flight still running on the old rows writes no cache (cacheWritable). The first request only
 * records it (a fresh worker's caches are empty). Returns true when it reset. Exported for tests.
 */
export function noteSamplesGeneration(gen: number, log: (m: string) => void = () => {}): boolean {
  if (samplesGen === null || gen === samplesGen) {
    samplesGen = gen;
    return false;
  }
  const prev = samplesGen;
  samplesGen = gen;
  advanceBasisGeneration();
  resetWorkerSampleCaches();
  log(`analytics-worker: rows were moved out of (or back into) samples (generation ${prev} → ${gen}): closed-day memos and report caches reset (generation ${basisGeneration()})`);
  return true;
}

/** Test seam: forget the basis (a fresh worker's state). */
export function resetReportBasisForTesting(): void { basis = freshBasis(); samplesGen = null; resetBasisGenerationForTesting(); }

export async function buildReport(name: string, ctx: ReportCtx, args: ReportArgs = {}): Promise<unknown> {
  const b = BUILDERS[name];
  if (!b) throw new Error(`unknown report '${name}'`);
  const key = reportBasisKey(devicesOf(ctx));
  // v1.188.1 (review) — read BEFORE the report runs: a move that commits while it runs is seen by
  // the next request, which then clears whatever this one memoised.
  const sgen = ctx.recorder.samplesGeneration?.() ?? 0;
  noteSamplesGeneration(sgen, ctx.log);
  // The generation is fixed when the report is ASKED: a flight scheduled before a reset in the
  // same turn still belongs to the basis it was asked on.
  const gen = noteReportBasis(key, Date.now(), ctx.log);
  // The samples generation is part of the flight key too: a request after a move never joins a
  // flight that started on the rows it removed.
  return reportFlights.run(`${buildFlightKey(name, args)} @${key} #${sgen}`, () => runInBasisGeneration(gen, () => b(ctx, args)));
}

/** v1.186.0 — give queued macrotasks (the worker's 'message' events) a turn. Awaiting a
 *  synchronous builder only resumes as a microtask, which never lets a message in. */
export const yieldTurn = (): Promise<void> => new Promise<void>((r) => setImmediate(r));

/**
 * v1.186.0 — one self-warm pass over `names`, yielding a macrotask turn after every report.
 *
 * The pass awaited 22 builders back to back, and for the synchronous ones `await` resumes as a
 * microtask: when several TTLs expired in the same 4-min cycle they ran as one uninterrupted
 * block, and the alarm path's requests (forecast, runway, curtailmentAlerts, baselineAlerts,
 * forecastAlerts) queued behind all of them. A failing report is logged and the pass goes on.
 */
export async function warmReports(
  build: (name: ReportName) => unknown,
  onError: (name: ReportName, e: unknown) => void,
  names: readonly ReportName[] = WARM_REPORTS,
): Promise<void> {
  for (const name of names) {
    try { await build(name); }
    catch (e) { onError(name, e); }
    await yieldTurn();
  }
}

/**
 * Reports the self-warm loop precomputes every cycle to keep the worker's
 * internal TTL caches hot — the no-argument reports that /api/ha-state and the
 * dashboard tabs hit on every poll. Argument-parameterised reports
 * (circuitHistory, totals, and the {days}-overridable ones) are computed
 * on demand; their default-arg form is still warmed via this list.
 */
export const WARM_REPORTS: ReportName[] = [
  'forecast',
  'alarmForecast', // v1.220.0 — the walk over 'forecast'; it asks for its slot readings basis in the background
  'degradation',
  'runway',
  'roundTripEfficiency',
  'clipping',
  'curtailment',
  'selfConsumption',
  'carbon',
  'tariff',
  'thermalEvents',
  'equipmentHealth',
  'shadeReport',
  'soilingDecomposition',
  'stringMismatch',
  'evWindowPrediction',
  'chargeCurve',
  'internalResistance',
  'forecastSkill',
  'ambientThermal',
  'probabilisticForecast',
  'multiDayForecast',
  'bayesianSolar',
  // v1.218.0 — last: it serves at once and asks for its slot readings basis in the background, after the
  // alarm-path reports in flight (afterAlarmReports).
  'forecastCards',
];

export type { Alert };
