## 3. Solar & PV Forecast Engine

This part of the add-on turns weather irradiance + recorded telemetry into a day-ahead (and
multi-day) projection of PV generation, house load and battery State-of-Charge (SoC). The runway
alarm, the MPC dispatch planner and the Solar/Forecast dashboard tiles all work from it.

All code lives in `server/src/analytics.ts` unless noted. Weather comes in through
`server/src/weather.ts` (Open-Meteo GHI) and `server/src/nws.ts` (NWS cloud ensemble). Everything
here is deterministic, and pure where marked. Many guards work against one class of bug: "missing
telemetry read as darkness".

Pipeline at a glance:

```
Open-Meteo (GHI, cloud, temp) ─┐
NWS NDFD cloud (opt-in) ────────┼─► getWeather() ─► ghiByEpoch / wxByHour
                                │
recorder pv_total / panel_load ─┴─► buildSolarResponse() ─► SolarResponseModel (per hour-of-day β)
                                        │
                                        ├─► computePvBiasCorrection() ─► pvBiasFactor [0.5,1.2]
                                        ▼
                            computeDayForecastUncached() ─► DayForecast (24h PV+load+projectedSoc)
                                        │
             ┌──────────────────────────┼──────────────────────────────┐
             ▼                          ▼                               ▼
   computeForecastSkill()   computeProbabilisticForecast()    computeMultiDayForecast()
   (/api/forecast-skill,     (/api/forecast/probabilistic)    (/api/forecast/multi-day)
    /api/confidence)
```

---

### 1. The GHI→PV response model (`buildSolarResponse`)

#### What it does + why

The core physical model is a learned linear map from **Global Horizontal Irradiance** (GHI, W/m²) to
**PV output** (watts). It is fit separately **for each hour-of-day (0–23)** of the site clock.

The site clock (`siteHour`) runs in `SITE_TIMEZONE`, else in the container's `TZ`, else in
`America/Phoenix`. Every hour-of-day slot and weekday in this chapter is the site's.

- **Why by hour of day:** The sun's angle of incidence changes over the day, and so may the shading.
  So a 9 AM W/m² and a 1 PM W/m² produce different watts even at equal irradiance.
- **Whole inverter and strings:** One fit is for the whole-inverter `pv_total`, the fleet-facing
  model. Per DPU there is also one for each MPPT string, `pv_high` (HV) and `pv_low` (LV), because
  the strings may face different directions.

#### Inputs

| Input | Source | Notes |
|---|---|---|
| `pvByEpoch` | recorder `pv_total` / `pv_high` / `pv_low` bucketed to hour-epochs | `Map<hourEpoch, meanWatts>`, hour-epoch = `floor(ts/3_600_000)` |
| `ghiByEpoch` | Open-Meteo `shortwave_radiation` + recorder-persisted GHI, realized-first (v1.173.0): each hour takes `ghi_wm2_realized` where it was captured, else the first-write forecast `ghi_wm2` | `Map<hourEpoch, W/m²>` |

Before pairing, PV is averaged into 5-min SQL buckets (`HOUR_CURVE_BUCKET_SEC = 300`) and then into
hourly means. This cuts the row count ~30× with no material change to the curve.

#### The calculation

For each hour-of-day `h`, the fit collects the pairs `{ghi, pv}` whose
`ghi > DAYLIGHT_GHI (20 W/m²)`. Anything below that is night or near-night and is discarded. With
fewer than `MIN_RESPONSE_PAIRS = 2` daylight pairs, the hour's `coeff = null` (honest "no fit").

Otherwise a **through-origin least-squares slope** is fit. The line is forced through 0,0, because
zero sun = zero watts:

```
coeff (β) = Σ(pv·ghi) / Σ(ghi²)          // W of PV per W/m² of GHI
```

`observedMaxPvW` is the highest PV recorded at that hour. Later steps use it as the physical
ceiling. A Pearson r² is also computed:

```
r² = cov(ghi,pv)² / (var(ghi)·var(pv))    // only when day.length ≥ 3, vg>0, vp>0; else 0
```

> **r² is DIAGNOSTIC ONLY (v1.20.0, F21).** Within-slot r² tracks the *weather regime*, not the
> array. In a low-variance clear-sky climate (the reference plant's) the GHI of one hour slot is
> near-constant. So r² degenerates to ~0.00–0.15 even for an excellent model, whose *day-level*
> replay scores r²≈0.94. **Nothing may gate on within-slot r².**

#### `peakCoeff` (the headline "Peak response")

`peakCoeff` is the best hourly slope across the day, used as a single headline number. Since v1.20.0
(F21) its gate no longer asks for r² but for **brightness + samples**:

```
if (meanGhiWm2 ≥ PEAK_RESPONSE_MIN_GHI_WM2 && day.length ≥ 3 && coeff > peakCoeff)
    peakCoeff = coeff
```

`PEAK_RESPONSE_MIN_GHI_WM2` defaults to **300 W/m²**. It can be set by env; NaN or an empty value is
safe. It lies far above dawn light (~25 W/m²), where a poorly conditioned slope could otherwise win,
and below any productive mid-morning slot.

The model publishes `peakGateMinGhiWm2`, so that the frontend gates on the same threshold rather
than hardcoding 300.

> **No Bayesian recursive update in this model.** Each forecast build refits it by plain batched OLS
> (least squares) over the trailing 30-day window. No Kalman/Bayes state is kept per observation. A
> separate recursive posterior of the same response exists (`/api/forecast/bayesian`,
> [chapter 4](04-physics-and-bayes.md)). The curtailment report reads it, the forecast does not.

#### Output shape (`SolarResponseModel`)

```ts
interface HourResponse {
  hour: number;            // 0-23, site hour
  coeff: number | null;    // β = W per W/m²; null = insufficient data
  r2: number;              // DIAGNOSTIC ONLY
  samples: number;
  observedMaxPvW: number;  // historical peak PV this hour (×1.05 = ceiling)
  meanGhiWm2?: number;     // mean daylight GHI of the slot (feeds the peak gate)
}
interface SolarResponseModel {
  hourly: HourResponse[];  // length 24
  peakCoeff: number;
  peakGateMinGhiWm2: number;
  pairCount: number;       // total (GHI,PV) pairs used
  historyDays: number;
}
```

#### Constants

| Constant | Value | Meaning |
|---|---|---|
| `DAYLIGHT_GHI` | 20 W/m² | below = night, pair discarded |
| `MIN_RESPONSE_PAIRS` | 2 | min daylight pairs to fit an hour |
| `PEAK_RESPONSE_MIN_GHI_WM2` | 300 (env) | brightness floor for the peak headline |
| `HOUR_CURVE_BUCKET_SEC` | 300 | 5-min pre-average bucket |
| `TYPICAL_HISTORY_MS` | 30 days | training window |

#### Full-coverage fitting gate (`fullCoverageFleetPv`, v1.10.0 F11)

The **alarm-facing** fleet model is NOT fit on the simple sum of the Cores. In the 30-day review,
31% of the training pairs were missing ≥1 home Core (a cloud blackout). Such a pair sets the full
GHI against the PV of only part of the fleet. This lowered the coefficients by 11–23% (noon 8.25 vs
9.44 full-coverage). The result was a chronic ~-21% under-forecast on clear days.

`fullCoverageFleetPv(perCore)` sums the hourly PV maps of the Cores using **only hour-epochs where
every contributing core reported** (the intersection). A Core that was dark for the whole window is
not required. The returned `map` feeds `solarModel = buildSolarResponse(fleetFit.map, ghiByEpoch)`.

With fewer than `SOLAR_FIT_MIN_FULL_COVERAGE_HOURS = 72` (~3 days) full-coverage hours, it falls
back to the ungated union: the sum over every hour in which any Core reported. That was the behavior
before v1.10.0.

A separate **restored** model (`restoredSolarModel`) is DISPLAY/clipping-only and never feeds the
alarm. It is fit from the ungated union *plus* the own recorded `pv_total` of each Core that is
connected to the SHP2 but has no live data. This separate fit is made only while there is such a
Core.

With every connected Core reporting, `restoredSolarModel` IS `solarModel` (v1.177.0). Before that it
was refit on the ungated union. After any partial-fleet day in the window it then diverged from the
F11-gated alarm model. So the display and the alarm disagreed on a fully reporting fleet.

---

### 2. Day-ahead forecast (`getDayForecast` / `computeDayForecastUncached`)

#### What it does + why

This step builds the series for the next 24 hours: PV watts, load watts and projected battery SoC%
per hour. Every downstream forecast and alarm consumer starts from this object. *Who reads which*
below says which of them read it as built, and which with the panel's solar counted.

`getDayForecast` is the entry point. It is cached and single-flighted: callers at the same time
share one build. `computeDayForecastUncached` does the work.

#### Caching & single-flight

- `FORECAST_DAY_TTL_MS = 30 min` for a **complete** forecast.
- `INCOMPLETE_FORECAST_TTL_MS ≈ 150 s` (env `INCOMPLETE_FORECAST_TTL_MS`, default 150000) for a
  **structurally-incomplete** forecast. One example is an SHP2 that is offline in the cloud: no SoC
  basis, cold load history.
  - This short cache limits the cold rescan of the recorder, which takes more than 30 s, to once per
    ~150 s. Before, every `/api/ha-state` poll repeated it, up to a 30 s client timeout, a retry and
    an HTTP 500.
- `dayForecastFlights` lets concurrent callers that find no usable cache share one computation
  (v0.69.0). Since v1.187.18 there is one build in flight per device basis (`reportBasisKey`). So a
  caller on another device map never joins a build started on an older one.
- A fresh cached forecast is reused only while its home Cores are still those of the current map
  (`dayForecastCacheUsable`, v1.186.5). Its `solarModelSns` are the sorted SNs of the home Cores its
  solar model was fitted on. A forecast built at boot, before every Core was seen, is rebuilt
  instead of standing for the full 30-min TTL.
- A forecast is cached only when the map gives it a basis: a projected Core or (v1.191.2) the
  projected house panel. A device is projected once a reading of it was decoded. With the boot
  device list, which has neither, nothing is cached.
  - **Every Core dark at start:** The panel clause covers a process that starts while every home
    Core is dark, that is, offline in the cloud. Projections live in memory and an offline Core is
    never polled, so no Core is projected. The forecast is complete all the same: it is built on the
    panel's load and each connected Core's own recorded PV.
  - **When an entry is rejected:** The entry records the connected but unprojected Cores it
    re-added, and whether a home Core's first reading was pending (`homeBasisPending`).
    `dayForecastCacheUsable` rejects it when those Cores differ from the current map's. It also
    rejects it when the map is pending and the entry was not.
- Each connected but unprojected Core's 30-day `pv_total` is read once per build, for both the
  restored display curve and the restored fleet model (v1.191.2).
- Every forecast records when the weather it was built on was fetched (`weatherFetchedAtMs`,
  carried onto the probabilistic band).
  - **Asking for newer weather:** A caller may say how old the weather may be at most
    (`maxWeatherAgeMs`, an argument of the `forecast` and `probabilisticForecast` reports). When the
    2 h weather cache is older, it is fetched again (`getWeather`'s `maxAgeMs`). A cached or
    in-flight forecast built on other weather is rebuilt. If the fetch fails, the stale weather
    stays, and the forecast says so.
  - **Who asks:** Only the live morning refresh of an armed mid-day charge asks, and that refresh is
    switched off (`LIVE_MORNING_REFRESH`, v1.228.0; chapter 15 part 6, "The morning refresh"). Every
    other caller is served as before.

#### Inputs

| Input | Source |
|---|---|
| DPU `pv_total` / `pv_high` / `pv_low` | recorder, 30-day window; the fleet model and the typical curve sum home-connected DPUs only (`shp2ConnectedDpuSns`), the per-DPU `deviceModels[]` cover bench spares too |
| SHP2 `panel_load` | recorder. Weekdays and weekends have separate curves (`hourCurveByWeekday`). Newer samples weigh more (v1.9.0: half-life `FORECAST_LOAD_HALF_LIFE_DAYS`, 7 days) |
| GHI / cloud | `getWeather()` (live) + recorder backfill. GHI is realized-first: `ghi_wm2_realized`, else first-write `ghi_wm2` (v1.173.0). `cloud_pct` is still the first-write forecast |
| Backup pool | `shp2.projection.backupFullCapWh` / `backupRemainWh` / `backupReserveSoc` |
| EV load | `computeEvWindowPrediction` → `evLoadByHour` (expected-value watts). Each session is capped at `EV_MAX_LOAD_W` (11 520 W unset), then multiplied by its recurrence probability. Overlapping sessions take the MAX with one charger (`EV_CHARGER_COUNT` unset). With 2–4 chargers they take the SUM, capped at count × `EV_MAX_LOAD_W`. With 0 no circuit is classed as EV |
| Recent load | recorder `panel_load` over `FORECAST_RECENT_LOAD_WINDOW_MS` (3 h) |

#### The per-hour calculation

Loop over `k = 0..23`, `ts = ceil(now/1h) + k·1h`, `clock = siteHour(ts)` (the weekday is
`siteDow(ts)`):

**(a) PV projection** — via `forecastHourPvW(resp, ghi, cloud, fallbackCurveW, clearnessHist)`:

```
if resp.coeff != null and ghi != null:          // equipment-modelled
    pv = min(resp.coeff · ghi, resp.observedMaxPvW · 1.05)   // capped at physical ceiling
    modelled = true
else:                                            // fallback: typical-day curve × cloud derate
    pv = cloud != null
       ? fallbackCurveW · clamp(0.1, 1.3, (1 − 0.75·cloud/100) / clearnessHist)
       : fallbackCurveW
    modelled = false
```

`clearnessHist = max(0.2, 1 − 0.75·mean(pastCloud)/100)` says how clear the recent past was. It
normalizes the fallback derate only.

**(b) PV bias correction + re-clamp** (v0.93.0 #3 / v1.3.1 rank 11):

```
hourCeil = modelled ? resp.observedMaxPvW · 1.05 : null
pvAlarm  = hourCeil != null ? min(pv · pvBiasFactor, hourCeil) : pv · pvBiasFactor
```

The second clamp matters. `pvBiasFactor` lies in `[0.5, 1.2]`, and a model that UNDER-predicts has a
factor above 1. Multiplying by it could go past the observed ceiling and inflate the SoC slope, and
the runway would read LONG (unsafe). A factor below 1 is not clamped again, because that is the
conservative direction.

**(c) Load projection**:

```
rawBase = useSplitLoad ? (isWeekend ? weekend[clock] : weekday[clock]) : combined[clock]
trimmed = (nightTrimActive && isSameNightTrimWindow) ? blendNightLoad(rawBase, recentLoadW) : rawBase
baseLoad = anchorNearTermLoad(trimmed, recentLoadW, k, RUNWAY_BLEND_HOURS=4)
load = baseLoad + evLoad
```

- `useSplitLoad` requires ≥ `WEEKDAY_MIN_SAMPLES = 24` weekday and 24 weekend hourly samples.
  Otherwise the combined curve is used.
- **Night trim** (`blendNightLoad`) pulls an outdated, too high overnight curve toward the recently
  measured load. It only ever REDUCES the curve. Three gates limit it:
  1. Overnight band only: `FORECAST_NIGHT_START_HOUR` (21) .. 23 ∪ 0 .. `FORECAST_NIGHT_END_HOUR` (5).
  2. `shouldTrimNightCurve`: each build checks the premise ("curve over-predicts nights") again. It
     replays the curve on the last 7 days (a hindcast). The trim is enabled only when
     `meanBias > max(150 W, 25%·meanActual)` over ≥12 such night-hours. With fewer than 12 pairs the
     trim stays on, as in the original stale-curve regime.
  3. `isSameNightTrimWindow(anchorClock, clock, k)`: the recent load measured at build time (the
     anchor) may only trim hours of THIS night. Anchor and target must lie in the night band, with
     `0 ≤ hoursAhead ≤ 9`. So an idle anchor at 04:00 can't gut tomorrow evening's AC.

  The trim applies where `rawBase > ratio·recentLoadW`. Its formula is `max(rawBase·(1−blend) + recentLoadW·blend, rawBase·(1−maxTrim), min(rawBase, recentLoadW))`. The parameters are `blend = FORECAST_NIGHT_BLEND (0.6)`, `maxTrim = FORECAST_NIGHT_MAX_TRIM (0.5)` and the ratio `FORECAST_NIGHT_OVERPREDICT_RATIO (1.5)`.
- **Near-term anchor** (`anchorNearTermLoad`) pulls the first `RUNWAY_BLEND_HOURS = 4` hours UPWARD
  toward the observed load. Its weight falls linearly: `w = 1 − hoursAhead/blendHours`. The result
  is combined with `max`, so it never makes a light day more optimistic. It mirrors the v0.15.17
  runway fix.

**(d) SoC integration — v1.26.0 DC-bus balance.** Since v1.187.19 it runs on the measured basis,
with the Cores' overhead. Since v1.194.0 a surplus goes through the charge leg, which takes off the
loss of charging:

```
basis  = runwayEnergyBasis(devices, shp2, now)          # capacityScale, overheadW (§5.1.3a)
fullWh = backupFullCapWh · capacityScale                # published as poolFullWh
socWh  = backupRemainWh · capacityScale                 # starts at the live percent
socWh  = clamp(0, fullWh, socWh + chargeLegStep(pvAlarm − runwayDrainW(load, overheadW), η_c))
socPct = socWh / fullWh · 100
```

`chargeLegStep(net, η_c)` is `net` for a deficit and `net × η_c` for a surplus. Here
`η_c = RUNWAY_CHARGE_EFFICIENCY = √DISPATCH_ROUND_TRIP_EFFICIENCY` = 0.927. It is the runway's own
charge leg (chapter 5, step 6).

`runwayDrainW(load, overheadW) = max(load/η, overheadW + load/η_m)` is what a load takes out of the
pool. `computeRunway`, the multi-day sim and the probabilistic band use the same function (§5.1.3a).
It adds the Cores' fixed overhead to the loss by η, which is described next.

`RUNWAY_DISCHARGE_EFFICIENCY` (η) defaults to **0.94** (env `RUNWAY_DISCHARGE_EFFICIENCY`, clamped
`[0.80, 1.0]`). PV enters the DC bus almost without loss. The AC load is pulled through the inverter
at 1/η, so delivering 1 kWh costs the pack ~1/η kWh.

- **Direction and measurement:** The pool therefore drains ~6% faster than the raw load implies,
  which is the safe (shorter-runway) direction. A live measurement on 2026-07-14 confirmed it: the
  pool gave 6.22 kW gross for 5.88 kW delivered. The ratio of 0.945 is the measured efficiency of
  discharge from pack terminal to AC. v1.32.0 corrected an earlier reading of it as the 7-day RTE.
  That is a different quantity: it excludes both conversion legs.
- **Deficit and surplus hours**
  - The η term applies in every hour, not only on net-discharge hours. A deficit drains at `load/η`.
    A surplus charges by only `η_c` × the DC residual `pv − load/η`.
  - The factor `η_c` came with v1.194.0, because charging the cells loses energy too. On 29 measured
    surplus spans the pool gained 2–7 % less than the residual.
  - For every surplus, `η_c (pv − load/η) ≤ pv − load/η ≤ pv − load`. So the sim is never MORE
    optimistic than before v1.26, and across a sunny day it now reads lower than before v1.194.0.
    The outer `min(fullWh, …)` / `max(0, …)` is only the pool clamp.

`minProjectedSoc` / `minProjectedSocTs` hold the lowest SoC over the horizon. They feed the
forecast-soc-dip text. The runtime alert is shown only when this low is below the reserve, and never
with a time past the walk's own reserve crossing.

**What the stamp means.** The walk starts from the pool reading at the build (`generatedAt`) and
takes one full hour per row. So `hours[k].projectedSocPct` is the state at `generatedAt + (k+1) h`.

- **The stamp of a row:** The stamp `ts = startHour + k h` is the start of the hour whose PV and
  load the row carries. `startHour` is `generatedAt` rounded up to the whole hour. So a row's SoC
  applies up to an hour after its stamp. `minProjectedSocTs` is the stamp of the row the low falls
  in.
- **On the dashboard:** The chart draws each projected SoC at stamp + `socShiftMs`, and both
  forecast cards label the projected low there (`web/src/cards/forecastText.ts`, v1.216.7).
  - `socShiftMs` is `generatedAt + 1 h − hours[0].ts`, in (0, 1 h]. For a payload outside that range
    it is 0, so nothing is shifted.
  - The Solar tab's hour table keeps each row on its stamp. Its SoC column header names the offset:
    "Proj. SoC (hour + N min)".

#### Restored display basis (v0.78.0)

After the alarm loop, a second 24-hour loop re-runs `forecastHourPvW` with the `restoredSolarModel` +
`restoredPvCurve` (all SHP2-connected Cores including cloud-wedged ones) to produce `forecastPvWhNext24Display` /
`typicalPvWhPerDayDisplay` / `typicalPvCurveWhPerHourDisplay`.

- **How it is built:** The restored model and curve are built only by SUMMING real recorded PV by
  SN. Nothing is extrapolated.
  - Since v1.177.0 the display's next-24 h sum applies the same `pvBiasFactor` and per-hour
    `observedMaxPvW·1.05` ceiling as the alarm series. So `forecastPvWhNext24Display` equals
    `forecastPvWhNext24` exactly when no Core is missing. Before v1.177.0 it stayed raw and differed
    by the bias factor.
  - `typicalPvWhPerDayDisplay` / `typicalPvCurveWhPerHourDisplay` stay raw, like their
    reporting-basis counterparts.
- **Kept out of the alarm:** These figures NEVER feed the runway alarm. Since v1.220.0 the alarm
  basis below may count the panel's readings. Both sets then hold the one series that the alarm
  counts.

**Per hour, with a SoC walk (v1.195.0).** The same loop keeps each hour's restored PV:
`hoursDisplay[k].forecastPvW`, the hour's term of `forecastPvWhNext24Display`. It also walks a
second SoC trajectory on that PV (`hoursDisplay[k].projectedSocPct`). The lowest point is
`minProjectedSocDisplay` / `minProjectedSocTsDisplay`.

- **How the walk steps**
  - The walk starts where the alarm walk does (the same `socWhStart`) and uses the same hourly load,
    EV included.
  - It steps through the same function as the alarm walk in (d) above, the charge leg included:
    `stepSocWh(soc, full, pv, load) = max(0, min(full, soc + chargeLegStep(pv − runwayDrainW(load, overheadW), η_c)))`.
  - So with every home Core reporting, `hoursDisplay` equals `hours[]` (PV, SoC and the `modelled`
    flag) and `minProjectedSocDisplay` equals `minProjectedSoc`. The exception:
    `minProjectedSocDisplay` is null when `pvForecastUnavailable`, because there is no PV history to
    walk on. It is also null with no SoC basis.
- **Source of each hour:** Each hour's `modelled` is the restored model's own flag: a fitted hour,
  or the typical-day fallback. The detail card's source badge reads it. With every Core dark the
  alarm model has no Core to fit on, and its flag reads the fallback in every hour.
- **Count of restored Cores:** `restoredCoreCount` is the number of connected home Cores that do not
  report live and whose own recorded PV the display basis adds. An offline Core with no PV history
  in the window adds nothing and is not counted. (A history is more than one reading, as for
  `pvForecastUnavailable`.) So 0 means nothing was restored and the cards show the alarm basis.
- **With every Core dark**
  - When every home Core has been dark since the add-on started, the Cores' own series is 0 W in
    every hour. Its walk drains toward 0%.
  - Where the alarm basis below does not count the panel's readings in its place, the dashboard's
    forecast cards show the restored series. It is labelled, with the alarm-basis figures beside it.
    They do so while the Cores' own rows are in the 30-day window
    ([chapter 11](11-user-interfaces.md), ForecastCard).
- **Who does not read it:** The four fields sit outside `hours[]`, so `hours[].forecastPvW` stays
  the one alarm series. `forecastDisplayBasis.test.ts` pins this by behaviour and by source.
  - None of these reads the four fields: `computeRunway`, `computeForecastAlerts`,
    `forecastDayAlerts`, the multi-day and probabilistic forecasts, the dispatch plan, the
    night-charge planner.
  - Home Assistant's `projected_low_soc_percent` / `projected_low_soc_at` and the calendar's
    battery-dip event stay on the alarm basis.

**The alarm basis (v1.220.0).** The alarms and the publishers read the `alarmForecast` report
(`alarmForecastParts`, `alarmDayForecast`). It is the day forecast, with its alarm-facing series
replaced by the solar the panel measured. That happens only where the night plan's checks accept the
panel's readings.

- **Until v1.220.0** that series held only the panel-wired Cores read since the start. With every
  Core dark on the vendor cloud, the runway counted no sun, day after day, while the panel measured
  each slot's solar.
- **The replaced series** is the panel walk described below (the panel display basis), on the slots
  that may be counted. The display fields hold it too (`restoredCoreCount` 0,
  `pvForecastUnavailable` false). So every card, sensor, alert and calendar event shows the one
  series the alarm counts.

More solar means a longer runway, so in doubt each rule counts less:

| Rule | What it asks |
|---|---|
| Need | A connected slot needs the panel in two cases. Missing: its Core is not in `solarModelSns`. Thin: more of its daylight hours in the window came from the panel than from its Core, as with a Core just back. More below the table. |
| One panel | No other panel lists a connected source (`other-panel`): the basis reads the house panel alone |
| Accepted | `panelSlotsAccepted` (`panelPvBasis.ts`): the night plan's checks must have passed the panel's readings of the slot. More below the table. |
| Standing in | After a refusal for want of evidence alone (`too-few-field-days`, `stale`), the last accepted basis stands in while it is recent. It is judged again on the current map. More below the table. |
| Recent | As of at most `ALARM_BASIS_MAX_AGE_DAYS` (2) site days before today, the check's own allowance for its newest day |
| The slot | Listed connected now with the Core the basis has there |
| The pool | Slots are left out while the pool is short of what every connected slot holds: by Σ `fullCap` − the panel's pool capacity − 1,024 Wh. More below the table. |

**More on Need:**

- **When no basis is built**
  - With no slot missing or thin, the forecast is returned as built: every Core read and recording
    is the plant as before.
  - With every Core read, no basis is built while each Core's own PV covers at least `THIN_HISTORY_SHARE` (0.75) of the window. That share is of the daylight hours with sunlight data, read off the forecast's own build. So such a plant builds none at a start or a midnight.
  - The share is above the line at which the basis itself calls a slot thin (a half).
- **Hours covered in part:** For this share, an hour with any reading of the Core counts. The basis asks for nearly the whole hour. So a Core whose records cover its hours in part can be passed over, and its own series then stands.

**More on Accepted:**

- **A missing slot** must be a field slot (one judged on the panel's own reading) of a `pass`
  verdict as of the basis's day.
- **A thin slot** may instead stand on the newest earlier evening of 30 on which it was a field
  slot. That evening must have passed, and no day of the 30 may be an overlap day (the panel read
  above the Core's own figure).
- `not-needed` is no pass.
- **A refusal** drops the panel at once and ends the last accepted basis, unless it is for want of
  evidence alone. The basis is ended because a softer reason later can hide the refusal: the check
  tests the count and age of its days before the balance. Only a new pass then brings the panel back
  (as after a restart).

**More on Standing in:** Days left out because the energy bridge distrusts a slot's field are a want
of evidence too. The bridge withdraws its trust only from a field reading below the plant's own
energy, never above.

**More on The pool:**

- **How slots are counted:** A slot listed with another Core still holds its place. A slot that reads 0 is out of the pool, as the panel reports it. A slot whose capacity is not reported counts as a full Core, 30,720 Wh, or as the largest reported if that is more.
- **Which slots are left out:** It is not known which Cores are out. So each set of slots that could be out is tried: together they cover the shortfall, and would not without any one of them.
  - The set whose absence leaves the least solar over the forecast is left out. For this the remaining slots are walked together, as they would be counted.
  - A slot with no capacity is never counted.
- **Live capacity unknown:** With the live capacity null, the capacity the forecast was built on is used. With neither, no slot is counted (`pool-unknown`).
- **A Core that left:** The panel goes on listing a Core that left its pool as connected ([chapter 8.1](08-1-alerts.md), pool-out). The balance check cannot see it, because that Core's battery takes its own solar. The pool rule limits this basis alone. The Cores' own series, which every refusal goes back to, has no such rule.

The basis is the point forecast, with no further deduction. The check passes a panel that reads up
to about 2 kWh a day high on a winter week and up to 5 % high on a brighter one. On the reference
plant that is an hour or so of runway.

- **An input that trips:** When a solar input trips today, only the 7-day bias correction takes it
  out of the series.
- **The fields beside it:** `alarmSolar` (`AlarmSolar`, on the forecast and on the runway) carries
  counts and days, no serial. It says:
  - which series is counted (`basis`);
  - why the panel's is not (`why`, `code`, `days`, and `whyText`, the clause every text prints);
  - the slots connected, read and counted, and why a connected one is left out (`leftOutText`);
  - what is in the basis.

*The first basis.* The basis is built in the background and held in memory. So after a start there
is none for a while.

- **While it is pending**
  - `why` is `pending` from the first ask on a fresh panel reading until that build has settled,
    whatever it found. It is so for at most `PANEL_BASIS_WAIT_MAX_MS` (4 min).
  - That applies with a slot missing. It also applies with every Core read and one under the share
    above, so that this Core's few own hours are not served as final.
  - The figures then count no panel solar and carry `homeBasisPending`, so the publishers withhold
    them. The runway is not cached and leaves the to-empty hysteresis alone.
- **Alerts, calendar and advice while pending:** `forecastAlerts` and the monitor's forecast feed
  return an error, so the alert monitor keeps what it had.
  - While a feed is refused so, the alert counts wait out the 4 minutes and one more instead of
    their 90 s bound.
  - The calendar shows no dip, and the load-shed advice waits.
  - The runway alarm acts on such a projection only at high or critical
    ([chapter 5](05-runway-and-soc-alarms.md)).
- **After a failed build:** A build that throws is not tried again for 2 minutes.

*Who reads which.* The alert monitor, `/api/ha-state`, MQTT, the calendar and the console read
`alarmForecast`. The console keeps no pending forecast over a judged one and asks again after 30 s.
`runway`, `forecastAlerts` and `forecastCards` are built on `alarmForecast`.

- **Readers of the Cores' series:** `forecast` is the Cores' own series. Its readers are the
  night-charge planner, the dispatch plan, MPC, the archive, the skill report, the backtest,
  clipping, and the probabilistic and multi-day forecasts.
- **The planner's fallback:** The band of the Cores' series may fail its gate or not cover every
  connected slot, as with the Cores dark.
  - In a write mode (supervised or auto), the night-charge planner then takes its solar from the
    same hours walked on the panel's readings (`planningForecast`, v1.204.0,
    [chapter 15.5](15-5-night-charge-panel-solar-basis.md)). It counts none where those do not pass
    their own checks.
  - In advisory mode it then makes no plan.
- **Unchanged object and tests:** The object `forecast` returns is never changed
  (`planningGoldenIdentity.test.ts`), and no device write reads the alarm basis laid over it.
  `alarmSolarBasis.test.ts` drives each rule, and `alarmSolarText.test.ts` the cards' words.

**The panel display basis (v1.218.0, the forecast cards only).**

- **Why it exists**
  - The window may hold no home Core PV (`pvForecastUnavailable`) while the alarm series holds no Core. Its `solarModelSns` is then empty: no panel-wired Core was read since the add-on started.
  - In that case the cards had only "Solar not forecast" to show. Yet the house panel still reads each slot's solar, and the night plan derives a solar basis from those readings ([chapter 15.5](15-5-night-charge-panel-solar-basis.md)).
  - `panelSolarForCards` reads the same derivation as of today. It serves `GET /api/forecast` alone,
    through the `forecastCards` report, as `panelSolar`.
- **How it is computed**
  - Since v1.220.0 it does so only while the alarm basis above does not count these readings
    (`PanelSolarDisplay`). When the alarm basis counts them, they are the forecast's own figures.
  - For each of the forecast's own hours it gives the PV from a fitted response. It is fitted on
    each slot's resolved readings (`panelBasisInputs`) against the forecast's own GHI.
  - A slot's resolved reading is its Core's own `pv_total` where that covers the hour. Else it is
    the panel's reading, on a day the night plan's checks admitted. Else it is a gap. The PV is
    bias-corrected over the 7 days before today and capped as the alarm series is.
  - With it comes a SoC walk from the alarm walk's start, on the same load and step. This is the
    planning layer's walk (`getPlanningForecast`, not refactored). So with the planning layer built
    for today, the two are equal hour for hour.
- **What it carries**
  - It carries `pvWhNext24`, `typicalPvWhPerDay` and `minProjectedSoc` / `minProjectedSocTs` (the
    first of equal lows).
  - It carries the counts the cards print: `panelDays`, `coreHours`, and `slotsConnected` /
    `slotsWithReadings`. `panelDays` counts the site days with a daylight hour that resolved to the
    panel's reading.
  - It also carries:
    - `fit`: whether the response was fitted only on hours every slot covers;
    - `forecastTs`: the forecast it was walked on;
    - `basisBuiltAt` and `asOfDay`;
    - `basisDaysOld`: the site days from `asOfDay` to the forecast's own day.
- **When it is null**
  - It is null unless all of these hold:
    - `pvForecastUnavailable` is true and `solarModelSns` is empty;
    - no other panel lists a connected source;
    - the forecast is one this worker built;
    - at least one daylight hour resolved to the panel's reading;
    - the response holds a (GHI, PV) pair.
  - Tonight's verdict of the night plan is not asked. That verdict also tests how many field days
    there are and how recent they are, so it can refuse while days are admitted.
- **Building in the background**
  - The slot basis is built in the background, and only on a fresh reading of the house panel
    (`shp2ReadbackFresh`). Freshness is asked with the report and, on that same reading, again just
    before the build.
  - The build waits until the alarm-path reports in flight have settled (`reports.ts`
    `afterAlarmReports`: forecast, runway and the three alert feeds). It then reads one slot-day at
    a time with a macrotask yield, so other work runs in between (`prewarmPanelBasisMemos`).
  - These slot-days are the table's days and, while no fit is held, the days the constants are
    fitted on. So the build that follows queries no slot-day and no bridge day.
  - The build runs with `keepConstants: false`: it never writes `panel-pv-constants.json`. Its own
    fit is memoised apart from the night plan's.
- **Rebuild:** A fresh reading rebuilds the basis once it is 30 min old
  (`PANEL_SOLAR_BASIS_TTL_MS`), for another site day or for another slot listing. A fresh listing of
  other slots is not served the old basis.
- **No fresh reading:** A reading that is not fresh (replayed, offline, old) builds nothing. The
  last basis, while it is held, is then served with its own `basisBuiltAt`. The cards name its day
  once `basisDaysOld` is above 0.
- **Restart, reset and errors**
  - The basis is held in memory only. A restart drops it, and so do rows moved out of or back into
    `samples` (`resetWorkerSampleCaches`). Until a fresh reading has rebuilt it, `panelSolar` is
    null.
  - A new device basis (`resetWorkerReportCaches`, a Core arriving) drops only the walk and marks
    the slot basis due (v1.220.0). Before, it dropped both, which would have taken the runway to no
    solar and back.
  - An error yields null and one throttled log line that names no serial.
- **Who reads it**
  - `panelSolar` is not a `DayForecast` field, and nothing but the cards reads it. The runway, the
    alerts, Home Assistant and the calendar read the alarm basis above. The night plan reads the
    `forecast` report.
  - `planningGoldenIdentity.test.ts` runs with `panelSolar` built and compares with v1.216.7, every
    figure to ten digits. It compares the `forecast` report, the planning layer, and the runway and
    the forecast alerts computed on that report (see also `panelSolarDisplay.test.ts`).
  - The two caches of `panelSolar` (`panelSolarBasisCache`, `panelSolarCache`) are reset with the
    worker's report caches and written only under `cacheWritable()`.

#### Structural-incompleteness gate

```
loadCold        = loadRes.spanMs === 0            // no panel_load history (also true when SHP2 absent)
pvCold          = homeDpus.length > 0 && pvSpan === 0
socBasisMissing = fullWh == null                  // no SHP2 / incoherent backup pool
basisPending    = homeBasisPending(devices, now)  // v1.187.10: a connected home Core listed online whose first quota has not landed (boot race; only within HOME_BASIS_PENDING_MAX_MS = 10 min of analytics start)
structurallyIncomplete = loadCold || pvCold || socBasisMissing || basisPending || historyDays <= 0
```

The result is `DayForecast.structurallyIncomplete` (v0.77.0). ha-state/MQTT publish from it a
diagnostic "forecast basis incomplete" sensor. It also selects the short negative-cache TTL.

#### Output (`DayForecast`, key fields)

| Field | Meaning |
|---|---|
| `hours[]` | `{ts, forecastPvW, forecastLoadW, cloudCoverPct, ghiWm2, projectedSocPct, modelled, predictedEvLoadW?}`: the alarm-facing series, bias-corrected and of the reporting Cores only. `ts` is the hour's start. `projectedSocPct` is the state at the end of the row's one-hour step from `generatedAt` (above) |
| `forecastPvWhNext24` | Σ bias-corrected PV (alarm basis) |
| `typicalPvWhPerDay` | RAW historical hour-of-day avg — NEVER bias-corrected |
| `pvBiasFactor` | the applied factor (1.0 no-op until mature) |
| `typicalPvCurveWhPerHour[]` | 24-slot diurnal baseline (sums to typicalPvWhPerDay) |
| `pvCeilingW` | max `observedMaxPvW·1.05` over modelled hours (P90 clamp) |
| `minProjectedSoc` / `minProjectedSocTs` | the horizon's lowest SoC. The timestamp is its row's stamp (the hour's start); the state applies at the end of that row's step |
| `reserveSoc` | `ownerFloorOr(backupReserveSoc, 15)`: the owner's floor, never the night charge's raise (v1.227.0) |
| `solarModel` / `restoredSolarModel` | alarm vs display fleet fits |
| `deviceModels[]` | per-DPU whole-inverter + HV + LV models |
| `soiling` | `fleetSoilingFromDevices(...)` (per-Core median drop; null <6 clean days) |
| `*Display` fields | full-fleet display basis |
| `hoursDisplay[]` | v1.195.0: `{ts, forecastPvW, projectedSocPct, modelled}`, the restored display basis per hour. With it come its SoC walk (stamped as `hours[]`) and the restored model's flag. Display only, for the forecast cards |
| `minProjectedSocDisplay` / `minProjectedSocTsDisplay` | v1.195.0: the restored walk's low; null when `pvForecastUnavailable` or with no SoC basis |
| `restoredCoreCount` | v1.195.0: connected home Cores not reporting live whose own recorded PV the display basis adds. One with no PV history is not counted. At 0 the cards show the alarm basis |
| `homeDpusConnected/Reporting/CoveragePartial` | coverage caveat |
| `structurallyIncomplete` | basis incomplete (gate above); selects the short negative-cache TTL |
| `homeBasisPending` | v1.187.10: the forecast was built while a connected home Core's first reading was pending. Publishers then send the PV pair and Projected Low SoC as null |
| `pvForecastUnavailable` | v1.178.0: the display basis has no PV history at all (`restoredPvSpan === 0`). Publishers then send null (HA "unknown") instead of a 0 that no model stands behind |
| `alarmSolar` | v1.220.0: whose solar the alarm-facing fields count, and why the panel's readings are not counted (the alarm basis, above). Absent on the `forecast` report |
| `solarModelSns` | v1.186.5: sorted SNs of the home Cores the solar model was fitted on. They gate cache reuse and forecast-skill scoring |
| `poolFullWh` | v1.187.18: the backup pool's full capacity (Wh) the SoC trajectory was integrated against. Null with no SHP2 or an untrusted pool. The probabilistic band reads it. Since v1.187.19 it is `backupFullCapWh × poolCapacityScale`, the packs' measured capacity (before, the nameplate sum) |
| `poolCapacityScale` / `poolCapacityBasis` / `poolOverheadW` | v1.187.19: the measured basis and the drain overhead the trajectory used (§5.1.3a). A Core that is not reporting counts at its last ratio for 30 days, then at the lowest ratio known. `poolCapacityBasis` says which (`measured`, `held`, `min-known`, `nameplate`). The probabilistic band reads `poolOverheadW` |
| `weatherFetchedAtMs` | v1.189.0: when the weather the forecast was built on was fetched (null without weather). The `maxWeatherAgeMs` test above reads it |

#### Endpoint

`GET /api/forecast` → `analytics.report('forecastCards')` (v1.218.0), HTTP cache 60 s. Since v1.220.0 this is the `alarmForecast` report's day forecast plus `panelSolar`, above. The route adds `siteTimeZone` (v1.191.1), the zone the hours were computed in. The web labels each hour in that zone, never in the browser's.

The route is the only reader of `forecastCards`. The alarms, the publishers and the console read `alarmForecast`, the planning readers `forecast`.

---

### 3. PV bias correction (`computePvBiasCorrection`, v0.93.0 #3)

#### What + why

The GHI→PV model over-predicts on cloudy days (field factor ≈0.62). Left raw, over-predicted PV
shrinks the runway deficit, and the alarm may come too late once the grid is gone (latent islanding
UNDER-alarm).

This helper replays the reporting-only `solarModel` on the last 7 days and compares it with the
actual home-Core PV. It returns a **clamped, guarded scalar**. The alarm-facing PV is multiplied by
it before `computeRunway` / `computeMultiDayForecast` / `computeProbabilisticForecast` consume it.

#### Calculation

The helper goes through the last `windowDays = 7` days. It uses a day only if (a) it has any GHI
coverage (`dayHasGhiCoverage`) and (b) it is NOT a telemetry-gap day. By `coreCoverageByDay`, every
wired core must report ≥ `PV_COVERAGE_MIN_FRAC = 80%` of the day's daylight hours.

**One coverage rule for both consumers.** `coreCoverageByDay` holds every Core a day is measured on
to the same bar. A Core with no readings on a day is a gap that day, whatever the reason.

- **The bias factor** measures each day on every home Core read since the add-on started. So when
  one of them goes dark, every day it is dark fails. With fewer than 3 days left, the factor is its
  neutral 1.0 no-op. A Core not read since the start is in neither the model nor the measure.
- **The forecast skill** (section 4) measures each day on the Cores the membership record says
  were in the pool that day (`coresOn`, from `skillRosterByDay`).
- **Before v1.196.0**
  - Before v1.196.0 the skill path exempted a Core until its first in-window sample ("had not joined
    yet"). This was `skipBeforeJoin`, v1.93.0, made per-day in v1.94.0.
  - But a Core can also lack readings through a blackout already running when the window began, or
    when Cores return on different days after a fleet-wide outage. The dark Core's missing share was
    then scored as a forecast miss. That made +50% a day with one of three Cores dark, +200% with
    two.
  - The days 2026-08-11..08-19 were scored on the current Cores, with the dark and not-yet-pooled
    ones exempted. They read as 184–258% misses until they left the window around 09-19. PV band
    coverage fell to 72%, under the 78% needed, and the basis gate closed anyway.

**The hours of a daytime charge (v1.189.0).** The arrays back off beside a grid charge. So the hours
in which a super off-peak charge of the add-on held the pool are taken out of the Cores' PV before
the factor is measured. They run from the window's open to an hour past its close. Such a day then
misses the 80% bar and is left out. With fewer than 3 days left the factor is 1.0.

For each day that is left:

```
predWh = Σ_h  resp[hod].coeff · ghi(h)          // where coeff != null
actWh  = Σ_h  Σ_SN  mean(pv_total slice over the hour)   // per-SN hourly means are SUMMED (fleet total); an SN with no sample that hour adds 0
```

A day feeds the ratio only if **mature**: `predKwh > 0.5 && actKwh > 0.5 &&
predKwh ≥ 0.25·actKwh`. Then:

```
if matureDays < PV_BIAS_MIN_MATURE_DAYS (3) or totalPred ≤ 0.5:  return 1.0   // no-op
raw = totalAct / totalPred
return clamp(PV_BIAS_CLAMP_LO=0.5, PV_BIAS_CLAMP_HI=1.2, raw)
```

Within the `[0.5, 1.2]` clamp, a factor below 1 (over-prediction) shortens the runway, which is
safe. The 1.2 ceiling caps any correction that lengthens it. The factor is a no-op until the data
matures.

The per-core coverage gate (v1.10.0 F4) exists because missing telemetry had been scored as missing
sunlight. During the 06-29→07-02 cloud/wedge blackout that had crashed the factor to 0.63 (truth
~1.15).

---

### 4. Forecast skill (`computeForecastSkill`)

#### What + why

The report backtests the model: predicted vs actual **daily PV kWh** over a trailing window. It
yields the mean absolute error (MAE) and a `biasFactor`. It powers `/api/forecast-skill`,
`/api/confidence` and, via MAE→sigma, the width of the probabilistic band.

#### Calculation

The window is `windowDays`: default 7, clamped 1–30 at the route since v1.30.0. `/api/confidence`
and the band calibrator request 30. The report goes through each past day `i = windowDays..1`, with
`dayStart = todayStart − i·1d`.

First it settles which Cores each day is measured on (`skillRosterByDay`). The source is the pool
membership record (`membership-history.json`, membershipHistory.ts). The recorder writes the
connected-Core set there and, since v1.196.0, the panel slot each Core holds.

Memberships held under `MEMBERSHIP_GLITCH_MS` (15 min, the recorder's own bar for a change) are
folded away (`membershipsDuring`). So a one-poll `isConnect` flicker does not move a day. The record
is then compared with the current home Cores (`solarModelSns`):

| Verdict | When | Measured on |
|---|---|---|
| `off-roster` | One of three holds. A current home Core was neither in the pool nor had a predecessor (it was added through a slot nobody held, or recorded before slot maps). Or the day's Cores changed during the day. Or it would be a `predecessor` day that no fresh panel reading confirmed | not scored: `offRoster: true`, `errorPct` null |
| `on-roster` | every current home Core was in the pool all day. A pool with more Cores, before one left, counts too | the current home Cores |
| `predecessor` | A current home Core was not yet in the pool, but the Core that then held its panel slot was: a like-for-like swap. In it the incoming Core takes over the departing Core's PV array (`standInCores`). A fresh panel reading must also have confirmed the record through the day (`membershipConfirmedDuring`) | that day's Cores; the day is emitted `predecessorCores: true` |
| `unrecorded` | the day starts before the record (a fresh install, a lost file, entries past the 64-entry cap) | the current home Cores, on telemetry coverage alone; counted in `unrecordedRosterDays` |

On a fresh reading of every panel (`shp2ReadbackFresh`), the recorder stamps the newest entry
`confirmedMs`, at most once an hour (`MEMBERSHIP_CONFIRM_STEP_MS`). The stamp is needed because a
swap can go unseen: a cloud-offline panel keeps its last projection, and a stopped add-on reads
nothing. So a swap made in such a stretch is recorded only when the panel next reads fresh. Until
then the record still names the departed Core, by then on the bench.

- **A stand-in day** (`predecessor`) therefore needs the record confirmed through it, within
  `MEMBERSHIP_CONFIRM_SLACK_MS` (75 min). Otherwise it is `off-roster`.
- **On-roster and unrecorded days** need no stamp: they are measured on the current home Cores.

```
predWh = Σ_h  forecast.solarModel.hourly[hod].coeff · ghi(h)     // coeff != null
actWh  = Σ_h  Σ_{day's Cores}  mean(pv_total slice over the hour)
predKwh, actKwh = /1000;  errKwh = predKwh − actKwh
errPct = (weatherCovered && !coverageGap && !offRoster && actKwh>0.5) ? errKwh/actKwh·100 : null
```

Each day is emitted with these flags:

- `weatherCovered` (`dayHasGhiCoverage`);
- `coverageGap`: a Core the day is measured on reported under 80% of the daylight hours, or had no
  readings (`coreCoverageByDay`);
- `offRoster` and `predecessorCores`.

Only days that are weather-covered, NOT a coverage gap, NOT off-roster, AND mature
(`predKwh>0.5 && actKwh>0.5 && predKwh ≥ 0.25·actKwh`) feed the aggregate stats:

```
meanAbsErrorKwh = mean(|errKwh|)  over scored days
meanAbsErrorPct = mae / meanActual · 100   (when meanActual > 0.5)
biasFactor = totalActual / totalPredicted  (Σactual/Σpredicted; null if totalPred ≤ 0.5)
```

> `biasFactor` is the **multiplier convention**: above 1, the model UNDER-produces and the alarm
> scales PV up. `computePvBiasCorrection` clamps this same quantity. The bias of
> `/api/backtest/forecast` (the `backtest` report in `reports.ts`) is another figure:
> `mean(pred−actual) Wh/h`. That is the *additive* convention, with the opposite sign for the SAME
> error.

Actuals come from **SHP2-connected home DPUs only** (v0.21.0), matching the predictor's training
set. These are the current home Cores or, on a day before a like-for-like swap, the Cores then in
their slots. A bench Core never counts.

- **Cores added:** After a Core is ADDED (a slot nobody held), the days before it are off-roster.
  The scored window rebuilds from the day it joined.
- **Cores removed or swapped:** A removal keeps scoring. A like-for-like swap loses the day of the
  swap and any unconfirmed day before it.
- **Cache:** A report is cached for `FORECAST_SKILL_TTL_MS = 1 h`, keyed by
  `${windowDays}:${ghiBasis}`. It is valid only for the forecast it was scored against
  (`forecastTs === forecast.generatedAt`, v1.186.5).
- **Unscored forecasts:** A structurally incomplete forecast is never scored. Nor is one whose model
  was fitted on other home Cores than the current map's (`DayForecast.solarModelSns`). The report is
  then empty and uncached.
- **With the Cores dark:** Nothing is scored while no home Core has been read since the add-on
  started; the report is then empty. A Core that went dark later makes each of its dark days a
  coverage gap.
  - So with the Cores dark the report loses its scored days, `/api/confidence` its `forecastDayR2`,
    and the band below its calibration.
  - The planning layer has its own skill on the panel's readings
    ([chapter 15.5](15-5-night-charge-panel-solar-basis.md)).

Each report built on the forecast (skill, band, multi-day, runway, clipping, forecast alerts) reads
the forecast before its own cache. Since v1.191.2 that read is a cache hit, also with every home
Core dark. It takes about 0.5 µs on the development machine.

Checking a builder's own TTL first was evaluated for v1.191.3 and declined. It saves no forecast
build: the 30-min forecast TTL and the alarm feed's requests set their count. To save anything, it
would serve a skill, band or multi-day entry scored on a superseded forecast. See the dark-fleet
rebuilds section of `docs/PERFORMANCE.md`.

**Irradiance basis (v1.173.0, GHI stage 2).** `ghi(h)` depends on the `ghiBasis` argument.

- **The default basis:** `'first-write'` is the default and matches the pre-v1.173.0 behaviour
  exactly (`buildGhiByEpoch`). Recorder `ghi_wm2` wins over the live cache. It is the first value
  written for each hour, a ~3–4-day-lead forecast.
- **The realized basis:** `'realized'` scores the model against what the sun actually did. The precedence is
  `ghi_wm2_realized` > live cache > `ghi_wm2` (`buildRealizedGhiByEpoch`). The cache ranks above `ghi_wm2` so that the
  hours a restart leaves uncaptured use the provider's past-hour estimate, not the forecast. A persisted realized row
  ranks above the cache so that a restart cannot re-score a past day. A realized 0 removes the hour.
- **Reports on the realized basis**
  - The display report (`/api/forecast-skill`, `/api/confidence`, the forecast-bias repair card) passes `'realized'`.
    Since v1.173.1 the PV band calibrator (`probabilisticForecast`) also passes `'realized'` (a policy decision).
  - The calibrator's skill sets:
    - `skillFrac` and `bandSigmaCal`;
    - `bandRealizedCoveragePct` with its count `bandCoveredDays`. Since v1.216.6 the night-charge
      basis gate reads the exact share, `bandCoveredDays / calScoredDays`;
    - `realizedDailyErrHalfFrac`, the multi-day P10/P90 widening that sizes a buy.
  - On the realized basis the errors no longer contain the error of a weather forecast made ~3–4
    days ahead. The widening narrows by about 40% on the 2026-09 window. Neither basis is
    lead-matched to a day-ahead band.
- **Default and cache key:** No current caller uses the `'first-write'` function default. The cache key includes the
  basis so that a default-basis call can never be served a realized-basis score, or the reverse.
- **Other readers** of the stored series now take it realized-first, falling back to `ghi_wm2` hour by
  hour where no realized row exists: solar-model training, the soiling decomposition and the alarm-model backtest.
- **Start of the capture:** Realized capture began with v1.156.0 (on the reference plant, 2026-09-06 17:00 MST), and
  `past_days=7` cannot backfill earlier hours. A window that reaches back before the first capture therefore mixes the
  two bases until the older hours age out.
- **Cloud series and callers:** `cloud_pct` remains first-write. Every reader goes through `queryRealizedGhi`, and a
  parser-based test pins the exact set of its callers.

#### Output (`ForecastSkillReport`)

```ts
{ generatedAt, days: ForecastSkillDay[], meanAbsErrorKwh, meanAbsErrorPct,
  biasFactor, windowDays, ghiBasis?,       // ghiBasis: 'first-write' | 'realized'
  unrecordedRosterDays? }                  // window days before the membership record
ForecastSkillDay = { date, predictedKwh, actualKwh, errorKwh, errorPct|null,
                     weatherCovered, coverageGap?, offRoster?, predecessorCores? }
```

#### Endpoint

`GET /api/forecast-skill?days=N` (N clamped 1–30, default 7) →
`analytics.report('forecastSkill', {days})`, cache 60 s.

---

### 5. Confidence snapshot (`computeConfidenceSnapshot`)

#### What + why

A small, honest "how trustworthy is each engine" headline. It combines the diagnostics of
degradation, thermal and forecast skill.

#### The `forecastDayR2` metric (v1.20.0 F21)

It replaces the old within-slot median r² (`solarModelMedianR2`), which read a degenerate ~0.02
while the model's day-level replay scored ~0.94. The new metric is the **Pearson r² of predicted vs
actual daily PV kWh** across the skill report's scored days:

```
scored = skill.days.filter(weatherCovered && errorPct != null)
if scored.length ≥ 5:
    forecastDayR2 = cov(pred,act)² / (var(pred)·var(act))
else: null
```

`/api/confidence` deliberately requests a **30-day** skill window, the basis the r²≈0.94 premise was
validated on. In a 7-day clear-sky window the points vary so little that noise dominates their r².

#### Output (`ConfidenceSnapshot`)

```ts
{ generatedAt, degradationMedianR2, forecastDayR2, thermalMedianR2,
  forecastSkillBiasFactor, forecastSkillMaePct }
```

#### Endpoint

`GET /api/confidence` — fetches `degradation`, `ambientThermal`, and
`forecastSkill{days:30}`, cache 60 s.

---

### 6. Probabilistic P10/P90 SoC band (`computeProbabilisticForecast`)

#### What + why

The band wraps the deterministic forecast in a **coherent trajectory ensemble**: a set of paths
along which uncertainty compounds across the horizon. It gives P10/P50/P90 PV watts and SoC% per
hour, plus summary event probabilities.

It is cached for `PROB_TTL_MS = 15 min` and reused only for the day forecast it was built on
(`forecastTs === forecast.generatedAt`, v1.186.5). A band built on a structurally incomplete
forecast is served but never cached, because its skill is empty. Cached, it would keep the
night-charge basis gate failed for 15 min after the forecast became complete.

#### Per-hour sigma (raw, then calibrated)

For each forecast hour:

```
cloudStdev       = cloudVarByHour[hod]        // historical hour-of-day cloud stdev (fallback 0.25, capped 0.6)
disagreementFrac = ensembleDisagreementPct/100   // Open-Meteo vs NWS (v0.9.2)
skillFrac        = skill.meanAbsErrorPct/100  (fallback 0.15)
baseSigmaFrac    = sqrt(cloudStdev² + skillFrac² + disagreementFrac²)
horizonHours     = (h.ts − forecastStartTs)/1h
sf (raw)         = baseSigmaFrac · sqrt(1 + horizonHours/24)     // hour 24 ≈ 1.41× (variance ~linear in time)
```

#### Self-calibrating band width (v1.23.0 F30)

The raw band is much too wide. Live before the fix, its daily half-width was 76% against ~7%
realized error: ~100% coverage against a nominal 80%. So the band is **shrunk** toward the realized
error spread:

```
producedHalfFrac = Σ (p90−p10)/2  /  Σ p50            // raw band's daily half-width fraction
errs             = pvBandScoredErrs(skill.days, pvBiasFactor)
                   //  v1.31.0 — per scored day: |actual − pred·biasFactor| / (pred·biasFactor)
                   //  (bias-adjusted so the errors are of the SERIES THE BAND WRAPS —
                   //   hours[].forecastPvW carries pvBiasFactor — and %-of-PREDICTED,
                   //   matching how the half-width is applied to P50)
realizedHalfFrac = errs[k],  k = ceil(0.8·(n+1))       // v1.31.0 — E[coverage] = k/(n+1) ≥ 0.8 ∀n
if env PV_BAND_SIGMA_CAL set:  bandCal = clamp(0.1, 2, env)
elif realized & produced known: bandCal = clamp(PV_BAND_CAL_FLOOR=0.4, 1, realizedHalfFrac/producedHalfFrac)
else: bandCal = 1
sigmaFrac = sfRaw · bandCal
```

`pvBandRealizedHalfFrac` returns null below `PV_BAND_CAL_MIN_DAYS = 14` scored days. So a short
clear-sky window can't collapse the band: monsoon variability must be in the sample. The calibration
only shrinks, floored at 0.4.

The skill window feeding it is `PV_BAND_CAL_WINDOW_DAYS = 30` **calendar** days (v1.30.0), while the
gate counts *scored* days. At realistic ~50–65% weather/telemetry coverage, a 14-day window can
never reach 14 scored days. That left the calibration dormant from v1.23.0 to v1.30.0.

**Honest label:** The calibration is shrink-only (`min(1, …)`) and floored at 0.4. So the band
targets "**≥ 80% coverage, deliberately conservative**" (not "= 80%"), and only while the calibrator
is `shrunk` or `floor-pinned`.

- **Saturation:** When the realized error meets or exceeds the produced half-width, the calibrator
  is `saturated`. The band is then too narrow and the calibrator cannot widen it, so coverage can
  fall below 80%.
- **Published state:** `bandSigmaCalBasis` (v1.149.0) publishes which of the five states
  (`operator-override` / `shrunk` / `floor-pinned` / `saturated` / `uncalibrated`) produced
  `bandSigmaCal`.
- **Known gaps:** The floor is insurance for known gaps (v1.31.0 review). The calibrator's errors
  come from a *current-model hindcast against stored irradiance*:
  - (a) The errors are rewritten when the model re-learns.
  - (b) Since v1.173.1 they score against realized-first irradiance: `ghi_wm2_realized`, falling
    back hour by hour to the live weather cache, then to first-write `ghi_wm2`. So they carry none
    of the weather-forecast error that a day-ahead band's real error contains. The exception is
    hours that fall back to first-write: these still carry a ~3–4-day-lead forecast component (see
    §3.4, Irradiance basis, and §3.8).
  - (c) The errors apply `pvBiasFactor` as a plain daily multiply, while publication clamps each
    hour again at the physical ceiling. When the model *under-predicts* (`pvBiasFactor > 1`, ceiling
    pinned), the calibrator's basis sits above the published series. Its errors then under-state the
    published band's misses. This is dormant while `pvBiasFactor ≤ 1`, the current regime.
  - (d) The sample leaves out tail days. Days with `actualKwh ≤ 0.5` (errorPct null) or
    `adjPred ≤ 0.5` drop out rather than scoring as ≈100% misses.
- **Fragment day:** A day cut short by retention at the window's oldest edge can carry a phantom
  error. Its direction is conservative, because it inflates q80.
- **The proper fix:** All four gaps are resolved by archive-based out-of-sample scoring, not by
  patching the hindcast basis further.
- **Archive and diagnostics**
  - Since v1.31.0 the recorder keeps the *issued* forecasts in the archive series
    `forecast/pv_next24_wh`, so that a future release can score genuinely out-of-sample. The main
    process's GHI-persistence tick writes it.
  - Since v1.191.4 it is written only on a complete basis (`forecastArchivable`). So nothing is
    written while a home Core is restored from its records or none is read.
  - The published `calScoredDays` + `bandRealizedCoveragePct` diagnostics keep the coverage claim
    measurable at all times. A reading trending toward 80% is the signal to revisit the floor. A
    reading below 80% is a regression.
- **NOT an alarm input:** An exhaustive consumer census verified this (v1.30.0 audit). Wiring any
  field into mqttDiscovery/alerts/runwayAlarm requires auditing the calibration again.
- **Who uses the band**
  - The consumers are the route below (no card draws the band), the recommend-only MPC planner and
    the night-charge advisor (§15).
  - The advisor sizes a charge from the per-hour P10 PV and `realizedDailyErrHalfFrac` (multi-day
    widening). Its basis gate reads `bandCoveredDays` / `calScoredDays`. Until v1.216.6 it read the
    rounded `bandRealizedCoveragePct`.
  - The advisor takes this band only where the band passes that gate and covers the Core of every
    connected slot.
  - Otherwise, as with the Cores dark, the advisor makes no plan in advisory mode. In a write mode it takes the same figures from the band built on the panel's readings (`planningProbabilisticForecast`, v1.204.0, [chapter 15.5](15-5-night-charge-panel-solar-basis.md)) where its checks pass. Where they do not, it makes the cushion-only plan, in which no solar is counted (chapter 15 part 1).
- **With few scored days**
  - Below 14 scored days the band published here stays the raw one (`uncalibrated`), and
    `realizedDailyErrHalfFrac` is null.
  - From 4 scored days the night-charge advisor plans nevertheless. It uses a widened copy of this
    band's P10 that it keeps to itself, the provisional band
    ([chapter 15 part 1](15-1-night-charge-planning.md)).
  - Nothing published here moves. The route serves the band as it is, and the night ledger records
    the band the plan took unwidened. The advisor's coverage gate reads
    `bandCoveredDays / calScoredDays` on the unwidened band.

#### PV band per hour

```
p50 = h.forecastPvW
p10 = max(0, p50·(1 − Z10·sigmaFrac))       Z10 = 1.282
p90raw = p50·(1 + Z10·sigmaFrac)
p90 = pvCeilingW>0 ? min(p90raw, pvCeilingW) : p90raw   // clamp best case to physical ceiling (v0.14.1)
```

#### Coherent SoC ensemble (v1.16.0 F7)

The old design reset the band every hour. Overnight it collapsed to ±0.1 pt, while real nightly
minima spanned 9–38%.

Now `PROB_ENSEMBLE_Z` is **21 equal-probability quantiles** `Φ⁻¹((i+0.5)/21)` from −1.9808..+1.9808.
Every member draws ONE z and holds it for the whole window, because forecast errors are correlated
across hours: a cloudy day is cloudy all day. So the trajectory is monotone in z, and the z=∓1.282
paths are exact P10/P90 trajectories.

**Full capacity** (`fullKwh`): Since v1.187.18 a production forecast carries the capacity its trajectory was integrated against (`DayForecast.poolFullWh`), and that value is used directly. Since v1.187.19 it is the packs' measured capacity, `backupFullCapWh × poolCapacityScale`, on held ratios while a Core is not reporting.

The back-out below applies only to a forecast without that value (hand-built ones). It inverts the forecast's own SoC trajectory with the drain that built it, `runwayDrainW(load, poolOverheadW ?? 0)` (v1.187.19; `netKwh` in the code). So a forecast with no overhead is read with the pre-v1.187.19 `load/η`:

```
fullKwh = netKwh(cur.forecastPvW, cur.forecastLoadW)  /  (dSocPct/100)
rawNetKwh(pv, load) = (pv − runwayDrainW(load, poolOverheadW ?? 0)) / 1000
netKwh(pv, load)    = chargeLegStep(rawNetKwh(pv, load), η_c)    // v1.194.0: the trajectory's own charge leg
```

Without the charge leg, the inversion across a surplus hour would recover `poolFull / η_c` (8 %
larger) and narrow the band.

The back-out picks the hour with the largest unclamped `|dSocPct|`, which is the best conditioned.
It skips deltas under 0.05 pt, SoC within 0.5 of 0/100, a kwhDelta under 0.05 and a candidate
outside [5,1000] kWh.

The last resort applies when there is no pool value and no hour pair yields a usable inversion:
`homeCores · PACKS_PER_DPU(5) · PACK_KWH_NAMEPLATE(6.144)`, with
`homeCores = max(1, solarModelSns.length ?? deviceModels.length)`. Before v1.187.18 it counted every
DPU in `deviceModels`, bench Cores included. On the reference plant that made 153.6 kWh against its
92.16 kWh pool.

With no pool value `projectedSocPct` is null throughout and `fullKwh` is never read.

**Integration:** Each path, and the low/mid/high band paths, steps per hour:

```
sigmaPvKwh   = (p90 − p10)/2000/Z10
sigmaLoadKwh = PROB_LOAD_SIGMA_FRAC · max(0, forecastLoadW) / 1000    // 0.15 default (env PROB_LOAD_SIGMA_FRAC)
sigmaNetKwh  = sqrt(sigmaPvKwh² + sigmaLoadKwh²)                       // quadrature within the hour
dP50Kwh      = rawNetKwh(p50, forecastLoadW)                           // v1.26.0 DC-bus balance (v1.187.19: runwayDrainW)
stepPct(z)   = chargeLegStep(dP50Kwh + z·sigmaNetKwh, η_c)/fullKwh · 100  // v1.194.0: the leg AFTER the spread
path = clampSoc(path + stepPct(z))                                    // clamp 0..100 per path
```

The load-side sigma is essential. PV sigma is 0 at night, because it multiplies PV=0. Yet load
surprise (EV, HVAC) dominates the realized overnight spread.

The charge leg is applied per path, after the spread is added. A path whose net is a surplus stores
`η_c` of it. A path in deficit drains in full.

Across a sunny hour the spread itself is therefore stored at `η_c`. The band is about 7 % narrower
there than one stepped at unity. The median path reaches the full rail (the upper clamp) when the
anchor does.

The published SoC is anchored to the deterministic curve. The band carries only the OFFSET:

```
p50SocOut = anchorSoc (= h.projectedSocPct, carried across null/NaN hours)
p10SocOut = clampSoc(anchorSoc + lowSoc − midSoc)
p90SocOut = clampSoc(anchorSoc + highSoc − midSoc)
```

The ensemble starts ONE deterministic step behind the anchor, using hour-0's own `netKwh` delta. So
the raw median doesn't clamp a rail an hour early.

#### Summary probabilities (v1.16.0 F23)

These are min/max-over-path event probabilities over the equal-weight ensemble. They replace the old
fraction-of-hours count, which read "42% above reserve" while the median sat below reserve 11 h
straight:

```
pAboveReservePct = share of paths whose per-path MIN SoC ≥ reserveSoc    (null if no trajectory)
pFullCharge      = share of paths whose per-path MAX SoC ≥ 99
uncertaintyKwhStdev = Σ per-hour sigmaNetKwh
```

An hour with a non-finite PV or load sets `windowUnscored` and nulls the min/max summaries. This
fails safe: "never dips" is unknowable for a window that is not fully scored.

#### Output (`ProbabilisticForecast`)

```ts
{ generatedAt, hours: ForecastBand[], pAboveReservePct|null, pFullCharge|null,
  uncertaintyKwhStdev, bandSigmaCal?, bandSigmaCalBasis?,   // v1.149.0: which of five states produced bandSigmaCal
  realizedDailyErrHalfFrac?, calScoredDays?, bandRealizedCoveragePct?,   // v1.31.0 coverage diagnostics
  bandCoveredDays?,                                                       // v1.216.6 the count the gate reads
  weatherFetchedAtMs?,   // v1.189.0: when the weather of the forecast it was built on was fetched
  solarModelSns? }   // v1.187.0: Cores the day forecast's solar model was fitted on (null = unknown)
ForecastBand = { ts, p10W, p50W, p90W, p10SocPct|null, p50SocPct|null, p90SocPct|null }
```

#### Endpoint

`GET /api/forecast/probabilistic` → `analytics.report('probabilisticForecast')`, cache 60 s. The
recommend-only MPC planner (`/api/dispatch/recommend`) also consumes it, for a pessimistic P10 PV
envelope. So does the night-charge advisor (§15).

---

### 7. Multi-day horizon (`computeMultiDayForecast`)

#### What + why

This report extends the 24 h horizon to `horizonDays` (default 3, clamped 1–7 at route). It gives per-day rollups over site calendar days (`date` is the site date).

It is cached for `MULTI_DAY_TTL_MS = 30 min`, keyed by `horizonDays` (v1.33.0). Before, a `days=3` UI call answered the night-charge planner's `days=4` request and truncated its weekend lookahead. Since v1.187.18 an entry is reused only for the day forecast it was built on (`forecastTs`). One built on a structurally incomplete forecast is not cached.

#### Calculation

Hours **inside** the 24 h day-ahead window reuse the exact `ForecastHour` verbatim via
`forecastByHourEpoch` (v1.4.4 #50/#22): its bias-corrected PV and its weekday/EV/trim-aware load.
Nothing is derived again, so day-0 stays consistent with `getDayForecast`.

Hours **beyond** the window:

```
radiationWm2 = wx ? wx.radiationWm2 : climoRadiationWm2(hod)   // per-hour-of-day mean of the live Open-Meteo cache's non-zero radiation (past and forecast hours)
pv = min(min(resp.coeff·rad, observedMaxPvW·1.05)·pvBiasFactor, ceilW)   // same bias + re-clamp
load = useSplitLoad ? (weekend?weekend[hod]:weekday[hod]) : (loadByHod[hod] ?? fallbackLoad)
       + evLoad
```

The radiation climatology (v0.10.4), a mean per hour of day, prevents a horizon cliff. The forecast
fetched at the time covered 2 days. So day-3 hours had no `wx`, PV computed 0, and a phantom
"battery dead in 3 days" panic followed.

Since v1.35.0 the fetch requests `forecast_days=4` (UTC days). Real forecast radiation covers days
3–4, and the climatology fills only hours past the end of the cached forecast. `pvBiasFactor` is
reused from the day-ahead forecast (`forecast.pvBiasFactor ?? 1`).

SoC is integrated with the same DC-bus balance as the day forecast and clamped to `[0, fullWh]`:

- Since v1.187.19 it runs on the measured basis (`backupFullCapWh`/`backupRemainWh × capacityScale`)
  with `socWh + (pv − runwayDrainW(load, overheadW))`.
- Since v1.194.0 a surplus is stored at `η_c` (`chargeLegStep`).

Report-only, never an alarm gate. The night-charge planner reads only each hour's `pvW`/`loadW` from
this report, never `socPct`. On a night planned on the panel's readings (v1.204.0) it reads them
from the same rollup made on the planning layer (`basis: 'planning'`), which the route does not
serve.

#### Output (`MultiDayForecast`)

```ts
{ generatedAt, days: DayRollup[] }
DayRollup = { date, pvKwh, loadKwh, minProjectedSoc|null, minProjectedSocTs|null,
              hours: { ts, pvW, loadW, socPct|null }[] }   // v1.34.0: per-hour trajectory for the night-charge advisor; day 0 covers future hours only
```

#### Endpoint

`GET /api/forecast/multi-day?days=N` (default 3) →
`analytics.report('multiDayForecast', {days})`, cache 60 s.

---

### 8. Weather ingestion (`weather.ts` + `nws.ts`)

#### Open-Meteo (primary — GHI source)

`getWeather()` — TTL-cached (`TTL_MS = 2 h`), single-flighted. Fetches:

```
https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}
  &hourly=cloud_cover,shortwave_radiation,temperature_2m&forecast_days=4&past_days=7
```

With `past_days=7` (v0.13.1) one fetch backfills a week of irradiance into the recorder. `recordWeatherGhi` writes it. The 45-minute `ghiPersistTick` in `index.ts` (v0.13.3; skipped under critical host pressure) calls it, and so does each `/api/weather/ensemble` request. This serves forecast-skill days 4–7 and the soiling estimator beyond the in-memory window.

No timezone is requested, so Open-Meteo returns GMT times (`utc_offset_seconds` = 0) and `forecast_days` / `past_days` count UTC days. If an offset is ever sent, it is still applied. On fetch failure the stale cache is returned ("better than nothing").

**The stored `ghi_wm2` series is forecast irradiance, not the provider's past-hour estimate.**
`recordWeatherGhi` keeps the first value ever written for an hour. The first fetch that contains an
hour sees it roughly 3–4 days ahead (`forecast_days=4`). The later `past_days` value never replaces
it.

- **Readers before v1.173.0**
  - Before v1.173.0, recorder-backed readers therefore saw forecast irradiance. One was the
    forecast-skill hindcast, and through it the PV band calibration and the night-charge basis gate.
    Another was the backtest.
  - For days older than the live cache, solar-model training, the PV bias correction and soiling saw
    it too.
  - For the PV bias correction these are the hours of its oldest local day that fall before the
    cache's first UTC midnight. For installs west of UTC they lie in the local evening, e.g. from
    17:00 MST.
  - The recent pool of soiling is the last five well-covered clear days. They usually lie inside the
    cache but reach recorder days in a cloudy week. Soiling's p90 baseline sits mostly on the
    recorder.
- **The realized series**
  - Measured 2026-09-11 over hours 8–15: 3,180 W/m² stored vs 5,296 in the provider's past-hour
    values.
  - Since v1.156.0 the past-hour values are captured separately as `weather/ghi_wm2_realized`. Here
    "realized" means Open-Meteo's own estimate after the hour, not a measurement. Only hours whose
    whole interval had ended at the fetch's `fetchedAt` are captured.
  - Every hour is stored explicitly, even when it equals the one before, and later fetches revise it
    in place.
  - A value the provider did not send is never captured. It is flagged `radiationMissing` at parse
    time. The stand-in 0 still reaches the existing consumers exactly as before.
  - Stage 1 read nothing from the series.
- **Readers since v1.173.0:** Stage 2 (v1.173.0) switched training, soiling, the display skill
  report and the backtest to it, realized-first. The PV bias correction hindcasts on the training
  map, so it is realized-first too.
- **The band calibrator** also reads it realized-first since v1.173.1. This was a policy decision,
  because the calibrator's basis moves the night-charge basis gate and the P10 band that sizes a
  supervised reserve write (see §3.4, Irradiance basis).
- **How far back it reaches:** `past_days=7` is the capture horizon. An hour not captured within
  about seven UTC days cannot be recovered from this endpoint.

`WeatherHour = { ts, cloudCoverPct, radiationWm2, radiationMissing?, tempC, ensembleSources?, ensembleDisagreementPct? }`. When `radiationMissing` is true the provider sent no value for the hour and `radiationWm2` is a stand-in 0, not darkness.

`siteCoordinates()` (site.ts) gives the coordinates, for Open-Meteo and NWS alike:

- They are the add-on options `FORECAST_LAT` / `FORECAST_LON`. The defaults are a placeholder city
  centroid (Phoenix: 33.4484, -112.074).
- With `SITE_LOCATION_FROM_HA` on, they are Home Assistant's home location as saved by an earlier
  run. That location is read in the background after a start and applied from the next start. So the
  coordinates never change while the add-on runs.

#### NWS NDFD (opt-in — cloud ensemble)

Off by default; `NWS_ENABLED=1` (or `true`) turns it on. It covers the US only. NWS does not expose
shortwave radiation, so it contributes **only cloud cover** to an ensemble:

```
h.cloudCoverPct = (openMeteoCloud + nwsCloud) / 2       // ensemble mean
h.ensembleSources = 2
h.ensembleDisagreementPct = round(|openMeteoCloud − nwsCloud|)
```

The per-hour disagreement is a direct uncertainty signal. It goes into the probabilistic band's
`disagreementFrac`. NWS is read through `api.weather.gov/points/{lat},{lon}` →
`gridpoints/{office}/{x},{y}`. If that fails, the forecast goes on with Open-Meteo only.

`GET /api/weather/ensemble` returns the forecast with ensemble metadata and
persists GHI/cloud rows to the recorder.

---

### 9. Config knobs (env / config.yaml)

"Set as" says how a knob is reached:

- **Add-on:** An option on the add-on's Configuration tab. The run script exports it. An optional
  key with no default is exported only when set.
- **Env-only:** An environment variable the add-on never exports. On a Home Assistant install it
  always holds its default. Only a standalone run can set it.

| Env var | Set as | Default | Effect |
|---|---|---|---|
| `PEAK_RESPONSE_MIN_GHI_WM2` | env-only | 300 | brightness floor for `peakCoeff` headline |
| `RUNWAY_DISCHARGE_EFFICIENCY` | env-only | 0.94 (clamp 0.80–1.0) | η in DC-bus SoC balance `load/η` |
| `DISPATCH_ROUND_TRIP_EFFICIENCY` | env-only | 0.86 (clamp 0.80–1.0) | v1.194.0: its square root (0.927) is the charge leg `η_c`, the share of a surplus hour that is stored. The day and multi-day SoC walks, the band and the runway use it |
| `RUNWAY_POOL_OVERHEAD_FLOOR_W` | add-on (optional) | 270 (clamp 0–1500) | v1.187.19: the pool overhead added to `load/η` never falls below this while the panel reports a pool (§5.1.3a). It is the reference plant's figure, fitted on three Cores. The night charge counts the same figure in its outage cushion (v1.201.0) and its walks (v1.202.0) |
| `RUNWAY_CORE_OVERHEAD_W` | add-on (optional) | 90 (clamp 0–500) | v1.187.19: multiplied by the connected Cores. For a pool of more than three Cores it raises the overhead above the floor (§5.1.3a), in the night charge's figure too |
| `RUNWAY_DRAIN_MARGINAL_EFFICIENCY` | env-only | 0.94 (clamp 0.80–1.0) | v1.187.19 — η_m in `overheadW + load/η_m`; the `max()` keeps the drain ≥ `load/η` |
| `INCOMPLETE_FORECAST_TTL_MS` | env-only | 150000 | negative-cache TTL for incomplete forecast |
| `FORECAST_RECENT_LOAD_WINDOW_MS` | env-only | 3 h | recent-load trailing window |
| `FORECAST_NIGHT_START_HOUR` | add-on (optional) | 21 | night-band start, site time |
| `FORECAST_NIGHT_END_HOUR` | add-on (optional) | 5 | night-band end, site time |
| `FORECAST_NIGHT_OVERPREDICT_RATIO` | env-only | 1.5 | night-trim trigger ratio |
| `FORECAST_NIGHT_BLEND` | env-only | 0.6 | night-trim blend weight |
| `FORECAST_NIGHT_MAX_TRIM` | env-only | 0.5 | night-trim floor cap |
| `FORECAST_LOAD_HALF_LIFE_DAYS` | env-only | 7 | recency half-life of the load curves, in days; 0 or less = plain mean |
| `PROB_LOAD_SIGMA_FRAC` | env-only | 0.15 | load-side 1σ fraction in the ensemble |
| `PV_BAND_SIGMA_CAL` | env-only | (auto) | manual band-cal override, clamp 0.1–2 |
| `NWS_ENABLED` | add-on | off | enable NWS cloud ensemble |
| `FORECAST_LAT` / `FORECAST_LON` | add-on | 33.4484 / -112.074 (a placeholder) | weather location |
| `SITE_LOCATION_FROM_HA` | add-on (optional) | off | weather location from Home Assistant's home, applied from the next start |
| `SITE_TIMEZONE` | add-on (optional) | the container's `TZ`, else `America/Phoenix` | zone of every hour-of-day slot, weekday and site day; resolved once at start |
| `EV_MAX_LOAD_W` / `EV_CHARGER_COUNT` | add-on (optional) | 11520 / 1 | per-charger cap and charger count for the predicted EV load (Inputs above) |

No `PV_*` option reaches the forecast: the array enters only through its recorded PV. The `PV_*`
options describe the array to the clear-sky physics model and the Bayesian noise scale (chapter 4)
and to the Solar page (`/api/site`).

Hard-coded (non-env) constants:

- **Fit and load:** `DAYLIGHT_GHI=20`, `MIN_RESPONSE_PAIRS=2`, `HOUR_CURVE_BUCKET_SEC=300`, `TYPICAL_HISTORY_MS=30d`, `WEEKDAY_MIN_SAMPLES=24`, `RUNWAY_BLEND_HOURS=4`, `SOLAR_FIT_MIN_FULL_COVERAGE_HOURS=72`.
- **Bias:** `PV_COVERAGE_MIN_FRAC=0.8`, `PV_BIAS_CLAMP_LO/HI=0.5/1.2`, `PV_BIAS_MIN_MATURE_DAYS=3`.
- **Band:** `Z10=1.282`, `PV_BAND_CAL_MIN_DAYS=14`, `PV_BAND_CAL_FLOOR=0.4`, `PACK_KWH_NAMEPLATE=6.144`, `PACKS_PER_DPU=5`.
- **Cache times:** `FORECAST_DAY_TTL_MS=30m`, `MULTI_DAY_TTL_MS=30m` and the weather's `TTL_MS=2h`. `FORECAST_SKILL_TTL_MS=1h` and `PROB_TTL_MS=15m` are both bound to the forecast's `generatedAt` since v1.186.5.

---

### 10. Edge cases, guards, and honest-null behavior

- **Insufficient data → `coeff = null`, not a fabricated slope.** An hour with fewer than 2 daylight
  pairs is honestly unmodelled. `forecastHourPvW` then falls back to the typical-day curve × cloud
  derate.
- **Within-slot r² is degenerate by design** in a low-variance climate and gates nothing.
  `forecastDayR2` (day-level replay) is the honest confidence headline. It needs ≥5 scored days,
  else it is null.
- **Missing telemetry ≠ darkness** is the pervasive guard.
  - **Bias correction and skill scoring** EXCLUDE a day on which a wired Core reported under 80% of
    the daylight hours (`coreCoverageByDay`). Skill scoring marks such a day's
    `errorPct`/`coverageGap` rather than scoring a phantom over-forecast.
  - **The fleet fit** does EXCLUDE an hour in which a contributing Core has no reading
    (`fullCoverageFleetPv`), once enough full hours exist.
  - **The skill hindcast:** Since v1.196.0 it applies the same all-Cores rule as the bias factor,
    with no exemption until a Core's first reading. The Cores a day is measured on come from the
    membership record, not from the telemetry being checked.
  - **Held readings:** Since v1.188.1 the recorder writes no rows for a device whose readings are
    held (`projectionRecordable` in heldSamples.ts). It moves held stretches already written to
    `held_samples`. So these gates see a cloud-dark Core as a gap, not as its last reading restated
    as new.
- **PV bias factor is a no-op (1.0) until mature** (≥3 mature covered days) and clamped to
  `[0.5, 1.2]`. Deflation is safe and needs no second clamp. Inflation is clamped again to the
  physical ceiling.
- **Structural incompleteness** is surfaced (`structurallyIncomplete`) and cached only for a short
  time. Caching an incomplete forecast is alarm-neutral, because the SoC/floor alarms do not read
  the forecast. They read the live snapshot's `backupBatPercent` (or the Cores' percent in its
  place, v1.221.0, chapter 5).
- **An empty/cold load curve is never cached long.** The gate (v0.15.21 / v0.57.0 / v0.73.0) looks
  at input spans, never at output values. So a real zero-PV night still caches.
- **P90 clamped to the physical array ceiling** (`pvCeilingW`); P10 floored at 0.
- **The coherent ensemble compounds uncertainty.** A NaN/non-finite hour skips the step: the state
  carries over and the band recovers. That hour also nulls the safety-facing min/max summaries,
  rather than scoring only the clean prefix.
- **Multi-day radiation climatology** keeps PV from collapsing to 0 in hours past the end of
  Open-Meteo's cached forecast (`forecast_days=4` UTC days since v1.35.0). Such a collapse would
  bring a phantom depletion panic.
- **Fleet soiling** is the per-Core median drop (`fleetSoilingFromDevices`). It is immune to the
  coverage error of a fleet sum that lacks a Core, which once produced a false ~35% soiling alarm.
  - It is null until ≥2 home Cores each have a valid per-Core estimate (≥6 clear days of ≥3 clear
    hours each).
  - Well-covered (`recentCovered`) Cores are preferred. All valid estimates are pooled only when
    fewer than two are well-covered.


---

