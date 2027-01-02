### 3. Carbon Accounting (`computeCarbonReport`)

#### 3.1 What & why

Estimates CO₂ **avoided** by not pulling kWh from the grid, over a rolling window
and lifetime. Two "useful kWh" categories — PV-direct-to-load and
battery-discharge (mostly originally PV) — but they must not double-count PV that
cycled through the battery.

#### 3.2 Constants & formula

| Constant | Value |
|---|---|
| `DEFAULT_GRID_CO2_LB_PER_MWH` | `1100` (an Arizona average, the reference plant's grid; add-on option `GRID_CO2_INTENSITY_LB_PER_MWH`) |
| `LB_PER_MWH_TO_KG_PER_KWH` | `0.4536 / 1000` |
| `KG_CO2_PER_MILE` | `0.404` (EPA avg passenger car) |
| `intensity` | `1100 · 0.0004536 ≈ 0.4990 kg/kWh` |

**Window carbon = grid you DIDN'T pull = `(load − whole-home grid)`** (v0.10.4 —
avoids the ~23 % overstatement of `pvToLoad + batteryDischarge`):

```
gridDisplacedKwh = sc.gridForKpiKwh != null ? max(0, sc.loadKwh − sc.gridForKpiKwh) : null
totalKg          = gridDisplacedKwh != null ? gridDisplacedKwh · intensity : null
pvToLoadKg       = min(sc.pvToLoadKwh · intensity, totalKg)      // capped so parts sum to total
batteryDischargeKg = max(0, totalKg − pvToLoadKg)
equivMilesNotDriven = round(totalKg / 0.404)
```

**Lifetime carbon** derives from the lifetime PV counter (unaffected by the grid
gate): `lifetimeKg = (fleet_pv_wh / 1000) · intensity` (lifetime PV ≈ grid
kWh avoided).

#### 3.3 Guards

- Reuses `computeSelfConsumption`'s **coverage-gated** `gridForKpiKwh`; window
  fields are **null** during the `grid_home_w` ramp (mirrors the solar-fraction
  gate) rather than overstating ~1.7×. Lifetime fields stay populated.
- Cache (`CARBON_TTL_MS = 15 min`) only latched when the fleet is **complete**
  (≥1 DPU *and* an SHP2), else the figure is returned uncached (v0.15.13; a zero while
  the panel is missing) and `carbon_kg_avoided_7d` publishes null (section 9). With no DPU
  projected it is rebuilt per read on a cached self-consumption (known dark, v1.191.3).

#### 3.4 Outputs — `GET /api/carbon?days=<1..30>` (default 7, cached 60 s)

`CarbonReport`: `pvToLoadKgAvoided`, `batteryDischargeKgAvoided`,
`totalKgAvoided`, `equivMilesNotDriven` (all `null` on the ramp), plus
`lifetimePvKwh`, `lifetimeKgAvoided`, `lifetimeMilesNotDriven`,
`gridCo2IntensityKgPerKwh`. → `/api/ha-state`: `carbon_kg_avoided_7d`,
`carbon_lifetime_kg_avoided`. MQTT: `ecoflow_carbon_kg_avoided_7d`,
`ecoflow_carbon_lifetime_kg` / `_miles` (`total_increasing`).

---

### 4. TOU Tariff Cost (`computeTariffReport`, `onPeakAt`, `parseRange`)

#### 4.1 What & why

Estimates dollars actually spent on grid import **and** dollars saved (the price
you'd have paid for the load served from solar+battery), over 7 days and today,
at TOU rates.

#### 4.2 Tariff constants (add-on options)

All of these are read through `legacyTariffFromEnv` (tariff.ts), the one reader the cost
figures, the dispatch planner and the MPC share since v1.191.0.

| Reader | Add-on option (optional, exported only when set) | Unset |
|---|---|---|
| `TARIFF_FLAT_CENTS` (`flatCents`) | `TARIFF_FLAT_CENTS_PER_KWH` | `17` (`TARIFF_FLAT_DEFAULT_CENTS`, config.ts) |
| `kpi.onPeak` | `TARIFF_ON_PEAK_CENTS` | = flat (17); only a value above zero counts |
| `kpi.offPeak` | `TARIFF_OFF_PEAK_CENTS` | = flat (17); only a value above zero counts |
| `TARIFF_ON_PEAK_HOURS_ENV` | `TARIFF_ON_PEAK_HOURS` | `"15-20"`; with a plan other than `aps_r_ev` and neither window option set, the plan's own on-peak period (`legacyOnPeakWindow`) |
| `TARIFF_ON_PEAK_DAYS_ENV` | `TARIFF_ON_PEAK_DAYS` | `"1-5"` (Mon–Fri); likewise |

> **v0.9.58:** defaults to a **flat** rate — the prior 25¢/8¢ split implied a TOU plan most
> utility customers lack and silently overstated both cost and solar value.
>
> - **The plans:** The tariff model is chosen with `TARIFF_PLAN` (v1.191.0,
>   `tariffModelFromEnv`; the old `apsREvModelFromEnv` is an alias of it). Unset or `aps_r_ev`
>   is the built-in APS R-EV preset, priced with the `TARIFF_APS_*_CENTS` options. `flat` is
>   `TARIFF_FLAT_CENTS_PER_KWH` every hour. `two_tier` is one on-peak period,
>   `TARIFF_ON_PEAK_HOURS` on `TARIFF_ON_PEAK_DAYS`, at `TARIFF_ON_PEAK_CENTS` /
>   `TARIFF_OFF_PEAK_CENTS` (the MPC's `…_CENTS_PER_KWH` names are accepted as aliases there
>   only). `custom` is a period table in `TARIFF_PERIODS` with `TARIFF_RATES`.
> - **Options of every plan:** Every plan takes `TARIFF_SUMMER_MONTHS` (`4-9` unset),
>   `TARIFF_HOLIDAYS` (unset: `aps` for the preset, `none` otherwise) and
>   `TARIFF_FIXED_DAILY_CENTS`. Its rates count as confirmed with `TARIFF_RATES_CONFIRMED`, or
>   `TARIFF_APS_RATES_CONFIRMED` while that is unset (`tariffRatesConfirmation`, §4.2b).
> - **A spec that fails:** A spec that does not parse fails closed (`failClosedTariffModel`: no
>   periods, no rates, nothing confirmed, no cheap window), so the cost figures price at the
>   flat fallback and a repair issue names the option; it never falls back to the R-EV table.
> - **Currency:** `TARIFF_CURRENCY` (USD unset; EUR, GBP, CAD or AUD) sets the unit of the money
>   sensors below.
>
> The table above pins the **unconfigured-install** contract. On an install that
> has confirmed its utility's rate table, §4.2b supersedes it — do not read the
> `= flat (17)` rows as what a configured system prices at.

#### 4.2b Rate resolution — `resolveTariffCents(nowMs)` (v1.52.0)

Before v1.52.0 the cost engine and the dispatch planner each closed over their own
module constants, so a confirmed utility rate table configured for the night-charge
work priced correctly there and nowhere else. `resolveTariffCents` is the single
exported resolver both now call; it returns `{ onPeak, offPeak, basis }` (cents)
and picks the first tier that applies:

> **Superseded in part by v1.136.0.** `resolveTariffCents` returns TWO tiers, and both call sites used to price
> every hour as `onPeakAt(t) ? onPeak : offPeak`.
>
> - **Four priced periods:** The APS R-EV preset has **four** priced periods, so every overnight kWh was billed
>   at the off-peak rate — 16.91¢ instead of 12.59¢ on the reference plant's rates.
> - **What prices an hour now:** The KPI tally and the dispatch planner now call `hourlyRateCents(tsMs,
>   fallback)` and `isOnPeakHour(tsMs)`, which read the confirmed rate table's period for that hour and fall back
>   to the two-tier answer only when no table is configured. `resolveTariffCents` remains correct for the
>   two-tier fallback it describes; it is no longer the whole story for a configured install.

| # | Tier | `basis` | Condition |
|---|---|---|---|
| 1 | Explicit override | `'explicit-override'` | `TARIFF_ON_PEAK_CENTS` and `TARIFF_OFF_PEAK_CENTS` both set above zero |
| 2 | Confirmed seasonal table of the plan in effect | `'<plan>-<season>'`: `'aps_r_ev-summer'` / `'aps_r_ev-winter'` with the APS R-EV preset, likewise `flat-…`, `two_tier-…`, `custom-…` | The plan's rates confirmed (`TARIFF_RATES_CONFIRMED`, else `TARIFF_APS_RATES_CONFIRMED`) and both cents of `twoTierPairOf` (the in-season on-peak period's, the off-peak's) above zero; season from `seasonAt` (tariff.ts §3) |
| 3 | Flat default | `'flat-default'` | neither of the above |

The resolved basis is published as `tariffBasis` on `/api/tariff` (§4.4) and is
shared by the dispatch planner (§5), so the two engines can no longer disagree
about what a kWh costs.

**Seasonality** is a usage-month test from the tariff model's own season
(`apsSeasonIsSummer` → `seasonAt(tariffModelFromEnv(), nowMs)`, tariff.ts §3): the
summer table applies to usage in April through September, the winter table to
October through March — the APS billing-cycle seasons, which `TARIFF_SUMMER_MONTHS` replaces
when set (v1.187.10; it was a separate
calendar May–October test). For a plan generated in one season and a window that opens
in the next, this pair resolves at *generation* time; a confirmed table prices each hour in
that hour's own season (`hourlyRateCents`).

★ **Edge worth knowing:** a half-set legacy override — one side configured, the
other not — does not make tier 1. Where tier 2 applies it is ignored; otherwise
tier 3 takes `override ?? flat` per side, so the side that is set is honoured
while `basis` reports `'flat-default'`: the label names the tier that supplied
the pair, not the values that won.

`onPeakAt(ts)`: the site's hour and weekday (`siteHour` / `siteDow`, v1.191.0;
the host's `getHours` / `getDay` before), `dow` mapped 1=Mon…7=Sun; both hour and
day ranges support wrap-around (`hStart > hEnd`). Returns `dayOk && hourOk`.

#### 4.3 Calculation

Prefetch each metric once for the full window at 60 s bucket, then walk **hourly**
calling `integrateWh` per hour (cuts ~960 SQL round-trips to ~5). Scope = SHP2
home DPUs only. Since v1.191.3 each call gets only that hour's samples and the one before
(`windowIntegrator`: binary search on a sorted series; one out of order or with a NaN `ts`
is integrated whole), with an identical result. Per hour:

```
rate  = hourlyRateCents(t, resolveTariffCents(now))/100   # v1.136.0 — the confirmed table's period for the hour; two-tier onPeakAt fallback when unconfirmed
gridWh = Σ integrateWh(ac_in_series[d], t, tEnd)            // home DPUs
loadWh = integrateWh(panel_load_series, t, tEnd)            // SHP2
if shp2 && gridHomeTrusted:  gridWh = max(gridWh, integrateWh(grid_home_w, t, tEnd))   // audit #5
gridCost  += (gridWh/1000)·rate
loadValue += (max(0, loadWh − gridWh)/1000)·rate           // v0.10.4 — value only the non-grid load
```

`gridHomeTrusted` uses the **same** coverage ≥ `GRID_HOME_MIN_COVERAGE` (0.9)
test as self-consumption. `tally()` runs for `since` (window) and `todayStart`.

> **v0.93.0 audit #5:** without the whole-home superset, an SHP2 home reported
> `gridImportCost=$0` (ac_in ~0) and credited ALL `panel_load` as solar value.

#### 4.4 Outputs — `GET /api/tariff?days=<1..30>` (default 7, cached 60 s)

`TariffReport`: `onPeakCents`, `offPeakCents`, `onPeakHours`, `onPeakDays`,
`overnightCents`, `superOffPeakCents`, `pricingBasis`, `tariffBasis`,
`gridImportCostDollars`, `solarLoadValueDollars`,
`netSavingsDollars = solarLoadValue − gridCost`, `todayGridImportCostDollars`,
`todaySolarLoadValueDollars`. → `/api/ha-state`:
`tariff_net_savings_7d_dollars`, `tariff_today_grid_cost_dollars`,
`tariff_today_solar_value_dollars`. MQTT: `ecoflow_tariff_today_cost`,
`ecoflow_tariff_today_saved`, `ecoflow_tariff_savings_7d` (unit `USD`, or the
`TARIFF_CURRENCY` code: `currencyUnit`, mqttDiscovery.ts; the `_dollars` field names stay).

Cache latched only when `dpus.length > 0 && shp2 != null` (v0.15.13 — `&&`, not
`||`; a boot-partial snapshot once produced net_savings −$4.36). With no DPU projected (a
bench spare counts) it is rebuilt per read: a dark Core has no restored `ac_in`. v1.191.3 cut
the rebuild's cost.

**The stated window and rates are the ones that price (v1.187.0, `tariffPricingView`).** The window and cents fields
come from the table the tally above is priced with, mirroring `hourlyRateCents` / `isOnPeakHour`.

- **With confirmed rates**
  - With the plan's rates confirmed (`pricingBasis: 'rate-table'`) they are the tariff model's (the APS R-EV preset's
    while `TARIFF_PLAN` is unset). `onPeakHours` / `onPeakDays` come from its on-peak period (`onPeakWindowStrings`,
    tariff.ts).
  - Hours are `start-end` local and end-exclusive, days on the 1=Mon…7=Sun scale: `16-19`, `1-5` on the preset, and the
    legacy window for a plan with none. The cents are the current season's `onPeakCents`, `offPeakCents`,
    `overnightCents` and `superOffPeakCents`.
  - The last two are the in-season periods with the ids `overnight` / `super_off_peak`: winter only on the preset. Each
    falls back to the two-tier figure exactly where `hourlyRateCents` does (a period with no rate this season;
    `overnightCents` null then).
- **Without confirmed rates:** Otherwise (`pricingBasis: 'two-tier'`) the report carries the two-tier pair and the
  legacy `TARIFF_ON_PEAK_HOURS` / `TARIFF_ON_PEAK_DAYS` window it is priced with (defaults `15-20`, `1-5`; a plan other
  than the preset with neither set, its own on-peak period), and `overnightCents` / `superOffPeakCents` are null.
- **Before v1.187.0** the report printed the legacy `15-20` default on a confirmed install — two hours
  of "on-peak" nothing charged — and omitted the overnight rate.
- **Basis, holidays, HA fields:** `tariffBasis` still names the two-tier tier (`resolveTariffCents`, §4.2). Observed
  holidays (all-day off-peak in the model) are not expressible in the window strings. The HA `tariff_on_peak_cents` /
  `tariff_off_peak_cents` fields read the same values. Test: `tariffReportHonest.test.ts`.

---

### 5. Greedy Dispatch Plan (`computeDispatchPlan`) — advisory only

#### 5.1 What & why

A day-ahead, hour-by-hour **advisory** plan showing what to do with the battery
(charge from PV / discharge to load / grid-import / hold) to minimize TOU cost,
plus estimated savings vs an all-grid baseline. **Advisory only** — issues no
writes.

#### 5.2 Round-trip efficiency (v1.27.0)

The runway sims draw the load at their own measured leg (`RUNWAY_DISCHARGE_EFFICIENCY`
0.94) plus the Cores' fixed overhead (v1.187.19); this planner counts no overhead, and
charges and discharges on one **round-trip** loss, split **symmetrically** across the two legs:

```
DISPATCH_ROUND_TRIP_EFFICIENCY = clamp[0.80, 1.0]( env DISPATCH_ROUND_TRIP_EFFICIENCY ?? 0.86 )
legEff = √DISPATCH_ROUND_TRIP_EFFICIENCY ≈ 0.927       // η_chg = η_dis; net round-trip = RTE
```

> The default is 0.86 since v1.32.0 (it was 0.945, a pack-terminal reading that
> excludes both conversion legs; the full PV/grid-in → pack → AC-out path composes
> ~0.97 × ~0.91 × 0.945 ≈ 0.83–0.86). Invariant (pinned by test): `legEff ≤
> RUNWAY_DISCHARGE_EFFICIENCY` — a round trip's per-leg efficiency never exceeds the
> measured single discharge leg.

Since v1.194.0 the same `legEff` is also the charge leg of the runway (the alarm path), the day
and multi-day SoC projections and the probabilistic band (`RUNWAY_CHARGE_EFFICIENCY` in
`analytics.ts`), and of every night-charge planner walk: a surplus hour's net reaches the cells
at `legEff` there too (`physics/chargeLeg.ts`). One source, no option of its own; this plan's
own charge leg (surplus × `legEff` into the pack) is unchanged.

#### 5.3 Inputs & state

From the SHP2 projection: `backupFullCapWh` → `fullKwh`, `backupRemainWh` →
`socKwh`, `backupReserveSoc` → `reservePct` (default 15; `ownerFloorOr`, v1.227.0: the
owner's floor, not the raise of the add-on's own charge). Returns `empty()` if
either capacity or remaining is null. `reserveKwh = fullKwh·reservePct/100`;
`targetPrePeakSocPct = 80` → `targetPrePeakKwh`. PV/load come from the day-ahead
`forecast.hours` (`forecastPvW`, `forecastLoadW`). That solar is the projected Cores' own: with
every home Core dark since a restart it is 0 W in every hour, and neither this plan nor the
recommender in section 6 counts the solar the runway then reads from the panel (v1.220.0,
[chapter 3](03-solar-forecast.md)).

#### 5.4 Per-hour greedy branches

```
if pvKwh > loadKwh:                              // surplus PV → charge
    surplus = pvKwh − loadKwh;  room = fullKwh − socKwh
    stored  = min(surplus·legEff, room)          // pack GAINS legEff of PV surplus
    socKwh += stored;  flow = stored/legEff;  action = charge_from_pv
else:                                            // deficit
    deficit = loadKwh − pvKwh;  drawn = deficit/legEff   // pack DRAWS deficit/legEff
    if onPeak && socKwh − drawn ≥ reserveKwh:    action = discharge_to_load (saves most $)
    elif topOff[i] && socKwh < targetPrePeakKwh: // off-peak top-off before peak (v1.187.10)
        need = min(deficit + (targetPrePeakKwh − socKwh)·0.1, deficit + 1)
        hourlyCost = need·rate;  action = grid_import
        socKwh = min(fullKwh, socKwh + (need − deficit)·legEff)
    elif socKwh − drawn ≥ reserveKwh:            action = discharge_to_load
    else:                                        action = grid_import (forced; battery at reserve)
allGridCost += loadKwh·rate;  plannedCost += hourlyCost
```

The **reserve guard** always tests the *drawn* amount (`socKwh − drawn ≥
reserveKwh`) so a discharge can never dip the pack below reserve.

**The top-off hours** (v1.187.10, `dispatchTopOffHours`): an off-peak hour may top off only when an
on-peak hour lies later in the horizon, and only at the cheapest rate of the off-peak run before that
on-peak hour (from the previous on-peak hour or the horizon start); a run with no on-peak after it inside
the horizon never tops off.

- **Before v1.187.10** every off-peak deficit hour below the 80% target imported. On a
  weekend the APS R-EV preset has no on-peak and no overnight tier. The reference plant's 2026-10-03 plan
  imported for 12 h at 16.91¢ with the pack at 76–79% ($6.55, "savings" $6.20). Sunday PV later filled it
  to 100% and the night-charge engine bought nothing. A weekday evening imported 19:00–23:00 at 16.91¢
  ahead of the 12.59¢ overnight tier.
- **Unconfirmed table, top-off size:** On an unconfirmed table every off-peak hour carries the same
  fallback rate, so every off-peak hour ahead of an on-peak hour qualifies. The 80% target and the
  `min(deficit + 10% of the gap, deficit + 1 kWh)` top-off size are unchanged. Tests:
  `dispatchTopOff.test.ts`.

#### 5.5 Outputs — `GET /api/dispatch-plan` (cached 60 s at the route; 30 min engine)

`DispatchPlan`: `horizon`, `hours[]` (`{ts, pvW, loadW, socStartPct, socEndPct,
onPeak, action, flowW, hourlyCostDollars}`),
`estimatedSavingsDollars = allGridCost − plannedCost`, `targetPrePeakSocPct`
(80). Route: `computeDispatchPlan(store.get().devices, forecast)`. Returns
`empty()` when no forecast or no SHP2 capacity. The engine's 30-min cache is reused only
for the forecast it was planned on (its `generatedAt`, v1.187.18), so it is reused for as
long as the day forecast is cached — since v1.191.2 that includes a fleet whose every Core
is cloud-dark while the panel reports.

---

### 6. MPC Dispatch Recommender (`server/src/dispatch/mpc.ts::recommendDispatch`)

#### 6.1 What & why

A **discrete dynamic-programming** optimizer (Track B, v0.9.27) that produces a
recommended 24-hour reserve-setpoint + battery-flow schedule minimizing a cost
function trading grid-import $, cycling-degradation $, and reserve-dip risk.
**Recommend-only** — issues no writes; scored against a do-nothing baseline.

#### 6.2 State, actions, cost

- **State:** `(hour, SoC bucket)` over `SOC_BUCKETS` = `0,5,…,100` (21 buckets),
  horizon `H = 24`. `nearestBucket(soc) = round(soc/5)·5`.
- **Actions** (6): `lower` (Δreserve −10), `maintain` (0), `raise` (+15),
  `dischargeMax` (flow −MAX_C_RATE), `chargeFromGrid` (flow +MAX_C_RATE),
  `idleHold` (0). The DP-allowable reserve is floored at the operator's real
  `reserveFloorPct` and capped at 50 (**v0.93.0 audit #12** — the legacy `lower`
  action could otherwise drive reserve to 0 and the planner would recommend
  emptying the battery with no penalty).
- **`simulateHour`** enforces the balance
  `PV + grid_import + batt_discharge = load + batt_charge + grid_export` with
  three flow modes (charge-from-grid / discharge-max / passive), C-rate cap
  (`maxFlowKwh = MAX_C_RATE·capacity`), reserve headroom, and physical SoC
  bounds. Cost per hour:
  ```
  gridKwh·tariff − exportKwh·exportTariff + cycleKwh·cyclingCost + dipPenalty
  cycleKwh = charge + discharge   // round-trips penalized twice (correct)
  dipPenalty = max(0, reserveEnergy − endEnergy)·reserveDipPenalty
  ```
- **Risk-averse branch:** inside an on-peak window (tariff > median+2¢) or one
  imminent within 3 h, the DP uses the **P10** PV forecast (pessimistic) when
  sizing; the public per-hour view re-simulates on **P50**.
- Forward pass fills `dp[h+1][endBucket]` with the min-cost parent; back-walk
  from the cheapest `dp[H]` endpoint reconstructs the schedule; a separate
  baseline (always `maintain` at current floor, no arbitrage flow) gives
  `savingsVsBaselineUsd = baselineCost − optimizedCost`.

#### 6.3 Constants (env-overridable)

| Constant | Env | Set as | Default |
|---|---|---|---|
| `TARIFF_FALLBACK_CENTS` | `TARIFF_FLAT_CENTS_PER_KWH` | add-on (optional) | 17 |
| `ROUND_TRIP_EFFICIENCY` | `MPC_ROUND_TRIP_EFFICIENCY` | env-only | 0.9 *(declared; surfaced in `notes` — the energy balance is modeled directly in `simulateHour`, not via this scalar)* |
| `MAX_C_RATE` | `MPC_MAX_C_RATE` | env-only | 0.25 (frac of pool/hour) |
| `EXPORT_TARIFF_CENTS` | `TARIFF_EXPORT_CENTS_PER_KWH` | add-on (optional) | 0 (no net-metering) |

#### 6.4 Degrade detection

`detectDegradeReason` returns `'no-tou-spread'` (tariff max−min < 1¢/kWh) or
`'flat-forecast'` (PV & load range < 5 % of mean) — the DP still runs (callers
want the shape) but `expectedSavingsUsd` is zeroed.

#### 6.5 Endpoint — `GET /api/dispatch/recommend` (cached 300 s)

Returns `503 {error:'SHP2 not online'}` if no SHP2, and (v1.187.18) `503 {error:'backup pool unknown'}` when
`mpcPoolBasis` (`dispatch/mpc.ts`) returns null: `backupFullCapWh` missing, not finite or ≤ 0, or `backupBatPercent`
missing, not finite or outside 0–100 (0 % is valid).

- **Before v1.187.18** the route substituted a 60 kWh pool at 50 % and served that plan with a 200.
- **Inputs** are assembled in `index.ts`: `currentSocPct` and `capacityKwh` from `mpcPoolBasis` (no substitute
  values), `reserveFloorPct = ownerFloorOr(backupReserveSoc, 20)` (v1.227.0), per-hour `pvP50`/`pvP10` (from forecast +
  probabilistic bands), `loadForecast` and `tariffByHour`.
- **Tariff by hour:** The tariff is `hourlyRateCents` for each hour of the local day in site time, falling back to the
  two-tier pair `TARIFF_ON_PEAK_CENTS_PER_KWH` / `TARIFF_OFF_PEAK_CENTS_PER_KWH`, default the flat rate, when the rate
  table is unconfirmed (v1.136.0). Since v1.191.0 the pair is `mpcFallbackPair`, which with `TARIFF_PLAN` set is the
  cost figures' own pair, `resolveTariffCents`. So an unconfirmed `two_tier` plan's hours are priced at its two rates,
  not at the flat default.
- **Grid available:** The last input is **`gridAvailable = process.env.GRID_AVAILABLE === 'true'`** (default **false** —
  v0.15.2 off-grid honesty). A hardcoded `true` let the optimizer "assume away" reserve dips via imports that don't
  physically exist on an islanded site.
- **Cycling cost and response:** `cyclingCostUsdPerKwh` is fed **live** from RTE: `baseWear
  (CYCLING_BASE_WEAR_USD_PER_KWH, an add-on option, 0.015) + (1−effFrac)·(flatCents/100)`, fallback 0.02. Response = `{
  inputs, ...MpcResult }` where `MpcResult` carries `steps[]`, `totalCostUsd`, `costBreakdown`, `savingsVsBaselineUsd`,
  `expectedSavingsUsd`, `setpointSchedule[]`, `degradeReason`, `notes[]`.

---

### 7. Inverter Clipping (`computeClipping`)

#### 7.1 What & why

Detects PV **lost to the inverter hardware ceiling**: the array wanted to produce
more than the MPPT/inverter could pass, so the excess was clipped. (Contrast §8
curtailment, the opposite — batteries full.)

#### 7.2 Inputs, constants

| Item | Value / source |
|---|---|
| `pv_total` per home DPU (today) | recorder, 60 s bucket → per-hour buckets |
| GHI per hour | `getWeather()` (Open-Meteo, cached) |
| Solar model | `forecast.restoredSolarModel ?? forecast.solarModel` (`hourly[hod].coeff`, `observedMaxPvW`) |
| `arrayPeakW` | `max(observedMaxPvW over hours)` |
| `CLIPPING_PEAK_FRAC` | `0.95` ("at peak" ≥ 0.95·arrayPeak) |
| `DAYLIGHT_GHI` | `20` W/m² |
| `CLIPPING_TTL_MS` | `5 min` |

Scope = SHP2-connected home cores **plus** the connected SNs with no projection (absent from
the device map, or dark since a restart; v0.78.0
display-basis restore), read straight from each SN's own recorded `pv_total`
(anti-fabrication). A dark Core records nothing, so its hours are missing from `observedW`
while `arrayPeakW` stays the whole array's, and clipping in them goes unseen.

#### 7.3 Per-hour calculation

```
observedW = Σ mean(pv_total bucket[h]) over clippingSns    // skip empty buckets
modelW    = (wx.radiationWm2 > DAYLIGHT_GHI && coeff!=null) ? coeff·radiationWm2 : null
atPeak    = observedW ≥ CLIPPING_PEAK_FRAC·arrayPeakW
if atPeak && modelW!=null && modelW>observedW:
    clippedW    = modelW − observedW
    clippedKwh += (clippedW/1000)·elapsedHrs     // current partial hour weighted
```

`nowMs` is an injectable clock for the elapsed-hour/local-day determination only;
cache freshness stays on the real wall clock (v0.99.0). Returns `empty()` on no
forecast / no DPUs / `arrayPeakW ≤ 0` / no weather.

#### 7.4 Outputs — `GET /api/clipping` (cached 60 s)

`ClippingEstimate`: `todayKwh`, `perHour[] ({hour, observedW, modelW, clippedW})`,
`arrayPeakW`, `hoursAtPeak`. → `/api/ha-state`: `pv_clipped_kwh_today`
(=`todayKwh`). MQTT: `ecoflow_pv_clipped_kwh_today` (kWh with no device class,
`state_class: total` with `last_reset` — v1.187.10; see the curtailment figure below for
both), `ecoflow_pv_array_peak_watts` (diagnostic). They publish null while `arrayPeakW` is 0
(`publishReadiness`): on every `empty()` above, and so with no Core projected.

---

### 8. SoC-Saturation Curtailment (`computeCurtailment`)

#### 8.1 What & why

Detects PV **rejected at the array because there's nowhere for it to go** —
batteries at/near their charge ceiling and home load low, so the DPUs throttle
their MPPTs to match `(load + standby)`. The curtailed watts are never directly
observed; they're inferred as `expectedPV − actualPV`.

#### 8.2 Signal chain & guards

`predictExpectedPv` uses the **Bayesian** solar model
(`computeBayesianSolarModel`) posterior `μ[hour]·GHI` (requires ≥
`CURTAIL_MIN_BAYES_SAMPLES = 3` samples). Curtailment is called active when, for
the current hour, **all** hold:

| Guard | Constant |
|---|---|
| SoC ≥ saturation threshold | `saturationThresholdPct(ceiling)` = `(ceiling or 100) − CURTAIL_TAPER_BAND_PCT(10)` (`chargeTaper.ts`, shared with the mid-day charge ceiling) |
| PV actually producing | `CURTAIL_MIN_PV_W = 200` |
| meaningful gap (expected − actual) | `CURTAIL_MIN_SURPLUS_W = 300` |
| daylight | `CURTAIL_MIN_GHI_WM2 = 100` |
| posterior support | `CURTAIL_MIN_BAYES_SAMPLES = 3` |
| PV matched to load (not bulk-charge) | PV ≤ load·`CURTAIL_PV_MATCH_LOAD_FACTOR(2.0)` |
| load measured (v1.188.1; the hour walks, not the live state) | the hour has a `panel_load` sample |

**A missing load is unknown, not 0 W (v1.188.1).** `sampleCurtailmentHour` does not count an hour
with no `panel_load` sample. Since the freshness gate (architecture chapter, section 4.3) a panel the
EcoFlow cloud lists offline, or whose shadow is latched, writes no rows while the Cores keep
streaming. Read as 0 W, the missing load skipped the weather-verified PV-exceeds-load disqualifier,
so an hour of a full pool and a held panel was counted as curtailed and could be frozen into its day.

> **v0.9.78/79 taper insight:** the "battery full" threshold is **not** a fixed
> 96 %. DPUs charge to a *configured* `chgMaxSoc` (Storm Guard raises it to 100),
> and real PV rejection begins in the CV/absorption **taper ~10 % below** the
> ceiling, not at it — hence `ceiling − 10`. `homeChargeCeilingPct` = **mean**
> `chgMaxSoc` across home DPUs (mean, not min: the pool is saturated only when the
> average has reached the average ceiling).

`inactiveReason` enumerates why it's *not* firing: `soc-too-low` | `pv-too-low` |
`no-daylight` | `no-model` | `small-gap` | `pv-exceeds-load` | `no-shp2` |
`no-home-dpus`.

**With the Cores dark.** SoC, PV and the charge limit are the Cores' own readings; the panel's
slot readings do not stand in for them.

- **No home Core projected:** With no home Core projected (every one dark since a restart) the
  report is the empty one (`no-home-dpus`, `basisComplete` false) and its HA figures read
  unknown.
- **Dark while the add-on runs:** A Core that goes dark while the add-on runs keeps its last SoC
  and PV in the live state; the hour walks find no rows for it, and do not count an hour in which
  fewer than half of the home Cores recorded PV. In an hour they do count, that Core's missing
  solar reads as surplus.
- **On the dashboard card:** While no Core reports, the dashboard's card withholds the live state
  and marks the totals as recorded hours only (v1.216.7, [chapter 11](11-user-interfaces.md)); on
  the empty report it withholds both.

#### 8.3 History & outputs — `GET /api/curtailment` (cached 60 s route; `CURTAIL_TTL_MS = 5 min` engine)

`today` walks past hours with weather and is always live; `recent7d` (`CURTAIL_HISTORY_DAYS = 7`) covers
the 7 finished local days before today.

- **Weather-verified hours**
  - An hour is weather-verified when the analytics worker's own Open-Meteo cache (`past_days=7`, UTC days)
    holds a value the provider sent for it: below `CURTAIL_MIN_GHI_WM2` such an hour is dark or cloudy,
    never curtailment (v1.186.2), and otherwise it needs posterior support.
  - Only an hour with no such value takes the heuristic path: load ≥ 100 W with PV ≤
    `CURTAIL_PV_MATCH_LOAD_FACTOR` × load, and expected PV = μ × `curtailGhiCapWm2()` (site.ts) — 900 W/m²
    while no `PV_*` key is set, the site's own clear-sky noon GHI (never above 900) once one is
    (v1.191.0).
- **Frozen days (v1.186.1, `curtailmentFreeze.ts`).** A finished day is walked only until it *settles*:
  the weather in hand was fetched at least `CURTAIL_SETTLE_LAG_MS` (12 h) after the day ended. So none of
  its hours is a forecast value and the provider's past-hour revisions are done.
- Past hours are stitched from each model run's first hours; the slowest listed model is ingested ~7.2 h
  after initialisation. Every hour of the day is in that cache with a value the provider sent (no
  `radiationMissing`). A posterior exists.
- And the home roster is sound for that day (v1.186.2, `curtailmentMembershipSound`: the same all day and
  now, every Core on it projected at the walk and recorded at least once that day, so a day a home Core
  was dark throughout stays live).
- **What a frozen day keeps:** The walk that first finds a day settled freezes its kWh and curtailed hours
  (hour of day, surplus W); from then on `recent7dKwh`, `recent7dHoursCount` and `hourlyHistogram` read
  the frozen record, whatever the posterior or the weather cache later says. A stale cache (every fetch
  failing) keeps its old `fetchedAt`, so the days after it stay live.
- **Where frozen days are stored:** Frozen days persist in `curtailment-days.json` next to the database
  (atomic; `CURTAILMENT_DAYS_PATH` overrides; memory only outside the add-on) and are pruned once they
  leave the window, so the figure changes between midnights only while an unsettled day is still being
  estimated, and by one step at local midnight when the window slides.
- **Report fields and alerts**
  - `CurtailmentReport` fields: `active`, `currentSurplusW`, `current{socAvg, pvActualW, pvExpectedW,
    loadW, ghiWm2, bayesianSamples, chargeCeilingPct, saturationThresholdPct}`, `inactiveReason`,
    `todayKwh`, `todayHours[]`, `recent7dKwh`, `recent7dHoursCount`, `recent7dSettledDays` (days read
    frozen), `hourlyHistogram[]` (hour-of-day siting for opportunistic loads), and `opportunisticLoads[]`
    (the add-on option `OPPORTUNISTIC_LOADS`, `<id>:<watts>:<category>[:<label>]` comma-separated, or
    while it is unset the reference plant's suggestions — pool pump 1800 W, dehumidifier 700 W, AC
    pre-cool 3500 W, water heater 4500 W, EV full-rate 7200 W — each with `fitsInSurplus`).
  - `computeCurtailmentAlerts` wraps this for the alert monitor.

→ `/api/ha-state`: `pv_curtailment_active`, `pv_curtailment_kwh_today` (=`todayKwh`). MQTT:
`ecoflow_pv_curtailment_active` (binary — ON means "we are curtailing", not power-present),
`ecoflow_pv_curtailment_surplus_watts`, `ecoflow_pv_curtailment_kwh_today` (kWh with no device
class, `state_class: total` with `last_reset`), `ecoflow_pv_curtailment_kwh_7d`,
`ecoflow_charge_ceiling` (diagnostic).

- **Why today's figures can fall**
  - *v1.187.10:* today's curtailed and clipped kWh are re-estimated on every walk, so they go
    down as well as up. Each hour of today is re-walked on the current posterior and weather
    cache, the partial hour included.
  - On 2026-10-02 PV Curtailed Today read 3.54 → 3.03 kWh after curtailment had ended, then 3.79.
    As `total_increasing`, Home Assistant reads a drop of 10 % or more as a meter reset and
    counts the day again, and a smaller one as a negative delta.
- **The daily reset:** Both are now `state_class: total` with `last_reset_value_template` on
  `pv_curtailment_kwh_today_since` / `pv_clipped_kwh_today_since` (also on `/api/ha-state`):
  the local midnight that starts the day the report covers, ISO 8601, taken from the report's
  `generatedAt` (`dailyFigureResetIso`), never the publish clock, so a report from before
  midnight republished after it keeps its own day. A revision is then a correction, and only a
  new day is a reset. Neither carries `expire_after`.
- **The table audit** (`auditDiscoveryTables`, rule
  `daily-figure-needs-total-with-reset`) refuses a `_today` figure declared
  `total_increasing`, or `total` without a `last_reset_value_template`.
- **Upgrading to v1.187.10:** Upgrade effect of v1.187.10: the existing statistics rows carry
  no `last_reset`, and the first state after the update carries the day's midnight, which Home
  Assistant's statistics compiler treats as a new cycle — so the long-term sum may count the
  update day's value up to the update a second time, once (not verified against Home
  Assistant).

Neither figure carries a device class. Both are estimates of solar energy the array did not
deliver, and Home Assistant 2026.12 offers every sensor with device class `energy` and a sum
statistic that is not yet on the Energy dashboard as a meter to add to it: added as solar,
either would count energy never produced.

- **Effect on the statistics:** The class does not carry the statistics. With no class, Home
  Assistant takes the statistics' unit class from the unit (kWh, energy) and the sum from
  `state_class: total`, and the statistics metadata holds no device class, so dropping the
  class from both has no upgrade effect on the statistics: the existing rows continue in the
  same series and no repair is raised.
- **Without a restart:** Home Assistant takes the change from the republished discovery config
  with no restart of its own: the state that config update writes has no `device_class`, and
  the same write refreshes the entity registry's original device class.
- **Display unit, table audit:** A display unit chosen for either sensor no longer applies,
  since Home Assistant converts a sensor's display unit only when it has a device class; the
  value shows in kWh. The table audit's rule `energy-class-needs-total-increasing` keeps device
  class `energy` to counters that only rise.

---

### 9. Cross-cutting: conservation, caching, honest-null

- **Energy conservation.** The self-consumption decomposition is internally
  consistent: `pvKwh = pvToLoadKwh + pvToBatteryKwh` and
  `gridForKpiKwh = gridToBatteryKwh + (load served by grid)`; carbon's
  `pvToLoadKg + batteryDischargeKg = totalKg` by the capping construction.
- **One grid gate, three consumers.** Self-consumption, carbon, and tariff all
  gate the whole-home grid term on `coverageMs(grid_home_w) /
  coverageMs(panel_load) ≥ GRID_HOME_MIN_COVERAGE (0.9)`. Below it they publish
  `null` (KPIs) or fall back to `ac_in` (tariff) rather than a wrong number.
- **Cache TTLs:** self-consumption 15 min, carbon 15 min (reuses warm
  self-consumption), tariff 15 min, dispatch-plan 30 min, clipping 5 min,
  curtailment 5 min; every route additionally wraps `cached(...)` with a
  hash-etag + short `Cache-Control` (60 s typical; lifetime-energy 15 s;
  dispatch/recommend 300 s).
- **No poison-cache of zeros.** All device-integrating engines require a
  *structurally complete* fleet (≥1 DPU **and** the SHP2) before latching, so a
  post-restart boot-partial snapshot is returned once but never cached. Self-consumption
  also latches with every home Core known dark (v1.191.3); carbon and tariff do not, so with
  no DPU projected (a bench spare counts) their window figures stay withheld (below).
  Since v1.178.0 the carbon, tariff and curtailment reports also carry
  `basisComplete`:
  - carbon: a DPU and the panel are projected;
  - tariff: DPUs, plus the panel unless none is listed;
  - curtailment: home Cores, the panel, weather and a solar posterior.

  While it is false the HA publishers send the governed fields as null
  (`publishReadiness`):
  - `carbon_kg_avoided_7d`;
  - the three `tariff_*_dollars` figures;
  - `pv_curtailment_active` / `_surplus_watts` / `_kwh_today` / `_kwh_7d`.

  A model-less boot 0 therefore never reaches a sensor.
- **Advisory ≠ control.** `computeDispatchPlan` and `recommendDispatch` are both
  recommend-only and touch no safety alarm or device write.

### 10. On-peak grid-to-battery detection (`server/src/peakGridDraw.ts`)

**v1.80.0 — the cause is read, not inferred.** `ch{n}ForceCharge` (PD303 quota)
is the per-channel force-charge switch = the app's "Charge Now". The verdict
carries `forceChargeOn` (labels with FORCE_CHARGE_ON, `[]` = all off, `null` =
not reported → the inference wording remains as fallback). Slot → Core naming
via `Shp2EnergySource.sn` against the device roster.

Detects the plant importing grid energy **into the battery** during the tariff's
on-peak window — energy the overnight charge window buys at a fraction of the price.

**Derivation.** The grid only has to cover what PV does not:

```
gridToBatteryW = max(0, gridImportW - max(0, panelLoadW - pvW)) + slotIntakeW
```

Grid import, PV and `slotIntakeW` come from `peakDrawFlows` in `alertMonitor.ts`, the panel load from
`aggregateFleetFlow(devices)`, and SoC/reserve from `findShp2().projection` (`backupBatPercent`,
`strategy.backupReserveSoc`).

- **Cores that report:** Grid import and PV are sums over the Cores that report: online in the EcoFlow
  cloud, and in a panel slot only with a reading that changed in the last 5 minutes
  (`dpuContentFresh`; the device list can go on calling a Core online that sends nothing any more).
- **Cores read at the slot**
  - Any other connected Core is read at its panel slot (v1.231.0): `sourceWatts` above 0 is what the
    Core takes in, below 0 what it supplies to the house.
  - `slotIntakeW` is the sum of what the slots of a panel take in, held to what that panel's main
    draws from the grid (`gridWatt`), since anything above that came from another Core.
  - It goes in as it stands: the slot's meter reads what the Core takes, so no house load is taken off
    it. With every home Core dark it is the whole figure.
- **Until v1.230.1** only the Cores' own readings counted, and with all of them dark
  the residual was 0.

**A slot that is not read.** Such a Core is one of `unreadCores` while no body of its panel has come for
5 minutes (`shp2ReadbackFresh`; the panel's online flag is no reading), while the panel answers with an
old copy, or while it leaves the figure out.

- **Whether the notice stands**
  - If the rest is enough for the condition, the notice stands on it.
  - If it is not, and one of the Cores that took the power in is among them, the verdict carries the
    last reading (`unread`): the notice stays on the list with those figures and says that they are the
    last ones read, its start is kept, no "Resolved" goes out, and the Charge Now responder ([chapter
    12](12-configuration-deployment-security.md)) decides nothing.
  - It ends when these Cores are read again, or with the on-peak hours.
- **After a restart** the boot sweep holds a notice pushed before it while the charging
  goes on, or cannot be read.

> **Basis caveat (documented, not incidental).** This subtracts an SHP2-measured house
> load from a DPU-measured grid import. Those are different meters, and this codebase
> has previously been bitten by treating `fleet_grid_import_wh` (DPU `ac_in`) and
> `fleet_grid_home_wh` (SHP2 `gridWatt`) as interchangeable. The residual therefore
> carries both meters' error, which is why `minChargeW` sits well above nuisance level.
> This is a "several kW of deliberate charging" detector, **not** an energy-balance
> instrument, and must not be repurposed as one.

**Tariff source.** `tariffModelFromEnv()` in `tariff.ts` (the plan `TARIFF_PLAN` names;
v1.191.0, `apsREvModelFromEnv` before) — the single model shared with `index.ts`, so no
second reader can drift on when on-peak begins. On-peak resolves via
`rateAt(model, ts).isOnPeak` in the site zone (the APS R-EV preset: 16:00–19:00, Mon–Fri,
year-round). A plan with no on-peak period (`flat`, or a spec that failed closed) is never
on-peak, so this detector and the idle-pool one below stay `off-peak`.

**Suppression conditions** (`PeakDrawVerdict.suppressed`), each a deliberate silence:

| Value | Meaning |
|---|---|
| `outage` | `gridPresent` false — there is nothing to buy |
| `off-peak` | Charging then is the desired behaviour |
| `insufficient-data` | Any of import / load / PV is null — no verdict is fabricated |
| `below-reserve` | SoC ≤ reserve + `reserveHeadroomPct` — **see below** |

> **The below-reserve guard is a safety property, not a tuning choice.** At or near the
> reserve, buying on-peak is *correct*: the plant is restoring its own outage protection,
> which outranks the bill. An alert in that state would be advising the operator to trade
> away outage margin for money. Removing this guard makes the detector strictly more
> sensitive and is therefore invisible in review — it is covered by mutant `iii` of the
> committed harness for exactly that reason.

**Against the owner's floor while a night-charge restore has not taken (heldByChargeWrite).** The guard protects
the owner's floor.

- **What a missed restore leaves:** A night-charge restore that did not take, or a daytime charge's (v1.228.0),
  leaves the charge's target (at most 50%) as the panel's reserve, and a pool refilling to it at the on-peak
  rate then reads "near the reserve".
- **Which floor is used:** While a write of ours is past its restore with the restore not read back
  (`chargeWriteHold`, published by the actuator) and the panel still reads its target, `moneyDetectorReservePct`
  hands this detector and the idle-pool detector below the prior floor. On a partly granted night the panel may
  read any value within what was asked for. Each alert names the reserve the panel reads and the one to restore
  (`heldByChargeWriteText`).
- **When it applies:** It applies only once the restore has had its readback grace (`heldFromMs`: 5 minutes
  after the restore fell due, or after it was accepted when that came within those 5 minutes), so a restore that
  goes to plan, whose panel echoes the old value for a minute after the window's close, never engages it.
- **What it does not reach:** It does not reach the runway alarms, which read the owner's floor until a restore
  has been accepted, and for five minutes after that, and then the live value; nor the below-reserve card, which
  keeps the live value but for one state (v1.226.0, [chapter 12](12-configuration-deployment-security.md)).

**Tuning** (env, all with defaults — no add-on config option):

| Env | Default | Purpose |
|---|---|---|
| `PEAK_DRAW_MIN_CHARGE_W` | `800` | Floor below which the residual is meter noise |
| `PEAK_DRAW_DWELL_MS` | `600000` | Hold time before alerting (a load step is not a buying pattern) |
| `PEAK_DRAW_RESERVE_HEADROOM_PCT` | `10` | Band above the reserve still treated as outage preparation |

**Entry point.** `evaluatePeakDraw(inputs, tariff, cfg)` is the only call sites should
use. Assessing needs an onset, but whether the condition holds is known only *from* an
assessment; `evaluatePeakDraw` resolves that internally (probe → `trackOnset` → assess).
A caller that instead passed `onsetMs: null` each tick would leave the dwell permanently
unmet and the alert permanently silent, with every unit test still green — mutant `xii`.

**Alert.** Id `peak-grid-draw`, severity `warning`, category `Grid`, priority `low`.
Deliberately below every physical-risk condition: this reports spend, not danger, and
placing money in the critical tier devalues the tier that must never be discounted. Cost
is emitted as `null` — never a guess — when `ratesConfirmed` is false. The cost is the
on-peak spend rate, `centsPerHour` = kW into the pack × the current period's rate, and the
detail states it as that ("about $X per hour", in the `TARIFF_CURRENCY` symbol: `fmtMoney`); until v1.187.22 it was worded as the premium
over buying the same energy overnight, which nothing subtracts.

**Causing setting: "Charge Now", which is PER-DPU.** Enabled on individual Delta Pro
Ultra units in the EcoFlow app, which is why the observed draw reached ~16 kW — several
Cores charging at once, not one panel-level decision.

> **Corrected in v1.71.0.** v1.70.0 attributed this to `smartBackupMode: 2` on the SHP2.
> That was wrong. When Charge Now was switched off, grid import fell 16.6 kW → 0 W while
> `smartBackupMode` stayed at `2` and every other field in the SHP2 strategy blob was
> byte-identical. The setting is not on the panel.

**Detection is a power residual; the cause is read when reported.** The detector fires on
the measured residual. Since v1.80.0, the panel quota's per-channel `ch{n}ForceCharge`
(Charge Now) is read into `forceChargeOn`:
- named channels: the alert names the units with Charge Now on;
- `[]`: it says Charge Now reads off on all channels and points to another setting;
- `null` (not reported this tick): it falls back to the inferred wording (`forceChargeText`).

**Per-Core attribution.** `attributeCores(draws)` names the units actually drawing,
largest first, from each DPU's `acInWatts` (the same field `aggregateFleetFlow` sums into
`acIn`, so parts reconcile with the total), and for a Core that is offline in the cloud from what its
slot takes in. Cores below `CORE_ATTRIBUTION_MIN_W` (500 W)
are standby and are not named; when none qualify the fact reads `no single Core dominant`.

**Proof.** `scripts/mutate-peak-grid-draw.mjs`, 28 anchor-asserted mutants, 28/28 killed.

#### 10.1 On-peak grid while the house pool sits idle (`peakGridDraw.ts`, v1.187.0)

The detector above watches grid flowing **into** the pack. It cannot see the opposite waste:
the grid carrying the house on-peak while the pool, well above its reserve, does nothing.

- **The afternoon of 2026-09-28:** On Mon 2026-09-28 the house bought 4.27 kWh at 44.2¢
  (16:00–19:00) with the pool at 26% against a 16% reserve and every SHP2 channel at 0 W.
- **The re-entry band:** The measured cause is the panel's **re-entry band**: after the pool
  stops at its reserve, the SHP2 resumes discharging only once the pool has climbed back
  roughly 20 points above it (36–38% against 16 on 2026-09-13, 09-14 and 09-27); a pool that
  refills only part of the way on solar holds in between.

**Condition** (`classifyIdlePool`, one tick, pure): grid present; `rateAt(model, now).isOnPeak`;
the house panel's reading live (`deviceEvidencePositive`) and of now (`shp2AnswerCurrent`,
v1.225.0: an answer the cloud sends again, or that stays on show while it goes back to older
ones, is no reading after five minutes, so one of them is not ten minutes of buying); SHP2 `gridWatt` ≥
`IDLE_MIN_IMPORT_W` (300 W); the pool idle — Σ|`sourceWatts`| (per-channel `chWatt`: negative
discharging, positive charging) ≤ `IDLE_MAX_POOL_FLOW_W` (150 W); and SoC above
`strategy.backupReserveSoc + IDLE_HEADROOM_PCT` (5). Suppressions: `outage`, `off-peak`,
`insufficient-data`, `near-reserve`, `pool-active`, `low-import`, `fired-today`.

> **The near-reserve band is a safety property.** At or within 5 points of the reserve a
> held pool is the panel defending the owner's floor; advising otherwise would be advising
> to spend outage margin — the same reason as the grid-to-battery detector's below-reserve
> band. Mutant `xxii` of `scripts/mutate-v1187-d.mjs`.

**Episode** (`stepIdlePool`, pure): active after `IDLE_DWELL_MS` (10 min) of continuous holding.

- **When it ends:** An active episode ends at once when on-peak ends or the grid goes. Otherwise it ends only after the
  condition has been absent for `IDLE_CLEAR_MS` (10 min), so a load dip is not a resolution. A tick on which the panel
  is not read is neither an outage nor an absence (v1.220.2: the episode stands, and is not shown, while unread).
- **One episode per day**
  - At most **one episode per on-peak day** (the local date it rose).
  - The episode is in memory, but the day it rose is not: the monitor restores it at start-up from
    `idle-pool-state.json` beside the database (`IDLE_POOL_STATE_PATH` overrides; `loadIdlePoolFiredDay` /
    `restoreIdlePoolFiredDay`) and writes it whenever it changes (`persistIdlePoolFiredDay`), so a restart inside an
    on-peak afternoon re-earns the dwell but cannot push the notice a second time that day.
  - A missing or malformed file restores nothing.
- **Restart before the push:** The day is written on the tick the notice rises, so a restart inside the push debounce
  that follows (about a minute) loses that day's notice. The wiring is pinned by running the real monitor twice on the
  same state files (`peakIdlePoolRestart.test.ts`).
- **The boot orphan sweep:** Because the episode is not carried, the boot orphan sweep (`orphanedNotifiedIds`) **drops**
  a pushed `peak-idle-pool` record without a "Resolved:", as it does `msg-rate-floor-`: ten minutes after an auto-update
  the id is absent while the house may still be buying on-peak, and there is no evidence the condition ended. The card
  then stands until the next notice (same id, updated in place) or a manual dismissal.

**Alert.** Id `peak-idle-pool`, severity `warning` (so it pushes), priority `low`, category
`Grid`; the detail names the pool, the reserve, the kWh held above it, the import and its on-peak
cost per hour, describes the re-entry band, and says the add-on changes no setting.

- **Energy above the reserve:** The kWh held above the reserve is (SoC − reserve)% of the pool's **measured**
  capacity, the capacity the panel's percent is a share of (v1.187.19): the day forecast's
  `poolFullWh` (`backupFullCapWh × poolCapacityScale`, §5.1.3a), which the monitor reads from its
  forecast feed each pass and hands `idlePoolInputsFrom` together with the forecast's own
  `poolCapacityBasis`.
- **Which capacity counts as measured**
  - The forecast's figure counts as measured only when that basis is `measured`, `held` or
    `min-known` (an allowlist, §5.1.3a); with basis `nameplate` — no Core capacity ratio ever
    measured, as on a fresh install or with packs that never report `fullCapMah`/`designCapMah` —
    the forecast's figure is the nameplate itself, and a forecast with no basis vouches for
    nothing.
  - The forecast can be up to its day TTL old, and the worker resets its report caches when a Core
    joins the pool but not when one leaves, so a measured figure is also taken only while it lies
    between `CAPACITY_SCALE_MIN` (0.8) and 1 × the panel's live nameplate: outside that band it
    describes a different pool.
- **On the nameplate**
  - The panel's nameplate `backupFullCapWh` is used only when no measured capacity is available:
    no forecast delivered yet after a start, one with no pool, one whose basis is not a measured
    one, or one outside the live-pool band.
  - The alert then names it: "(about 9.2 kWh above it on the nameplate capacity)". The card's *Above
    reserve* fact then reads "9.2 kWh (nameplate capacity)" (`poolCapacityBasis` on the inputs and
    the verdict).
  - Until v1.187.23 the figure was always on the nameplate, high by the packs' whole measured fade
    (~6% at a 0.944 scale). Pinned through the real monitor in
    `peakIdlePoolMeasuredCapacity.test.ts`.
- **Never audible**: the alert carries `audible: false`, which is what keeps it off the speakers —
  `speakableAlerts` (broadcast.ts) drops it from the array the condition count and the spoken
  message are both built from, and `pickPrimaryAlert` refuses it, so it neither raises the chime
  nor becomes the alert a yellow raised by another warning names aloud.
- (Until the v1.187.0 log review only the id exclusion in `conditionFromAlerts` applied: it kept
  the notice out of the count, but when the alarm host running hot raised a yellow on an on-peak
  afternoon this unlocated Grid notice outranked that Connectivity warning and was the alert
  voiced.) The id exclusion stays as a second guard.
- The card and the `[Low]` push remain (`risingEdgePushes` reads `annunciate` only).
- **Alert family and panel:** A device-derived family (`DEVICE_ALERT_ID_PREFIXES`). No device
  write. On a multi-panel plant it reads the house panel only: the inputs are assembled by
  `idlePoolInputsFrom` (alertMonitor.ts) from `findShp2`, and `fresh` is `deviceEvidencePositive`
  on that panel — a cloud-dark panel's kept projection is never read as an idle pool.

**Counts like the grid-to-battery notice.** It carries no `source`, so while active it counts
in the HA `alert_warning_count` (**Warning Alerts**, `makeAlertCounter`) and — through its
explicit priority — `alert_low_count` (**Low Priority Alarms (P4)**), exactly as
`peak-grid-draw` (§7.10, also warning / low) does, and the warning-tier auto-tune rules apply
to it (it is not an `ENERGY_STATE_FAMILIES` member). An automation keyed to
`alert_warning_count` therefore sees an on-peak spend notice as one warning; the priority
counts place it in P4. Tests: `peakIdlePool.test.ts`.


---

