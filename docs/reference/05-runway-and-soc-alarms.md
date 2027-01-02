## 5. Runway, Depletion & Battery-SoC Alarms (safety-critical)

This cluster is the life-safety heart of the add-on. Its engines decide **when the home is at risk of losing power** and **when to make an audible alarm**. Eight cooperating modules are documented here:

| Module | File | Role |
| --- | --- | --- |
| Runway depletion sim | `analytics.ts` (`computeRunway`) | Hour-by-hour DC-pool depletion projection → `hoursToReserve` / `hoursToEmpty` |
| Runway audible alarm | `runwayAlarm.ts` (`classifyRunway`, `createRunwayAlarm`) | Maps a runway projection to an ISA priority and drives the dedicated audible path |
| Battery-SoC floor alarm | `batterySocAlarm.ts` | The 50/40/30/20/15/10/8/4/2 % descending-crossing ladder |
| SoC ladder wiring | `socLadders.ts` (`startSocLadders`) | The store tick that feeds the house ladder, one ladder per secondary panel and the grid-drop re-escalation. All wait behind the boot gate (§3.8) |
| SoC ladder feed | `ladderFeed.ts` (`ladderFeed`) | Decides the figure each ladder is fed: the panel's pool percent. While the panel is only keeping an old percent, it is the lower of that percent and the mean of the pool's Cores, as their own streams last sent them |
| Grid backstop resolver | `gridState.ts` (`resolveGridBackstop`, `liveGridBackstop`) | Answers "is the grid carrying the home right now?". The answer tells an islanded home (one without grid) from a grid-backed one, and drives the re-escalation |
| Load-shed advisor | `loadShedAdvisor.ts` | Advisory only. What shedding a load would gain: "shed X, runway extends to Y" |
| Grid dispatch helpers | `socGridDispatch.ts` | Pure functions: the lower SoC priority while the grid is there, and the re-escalation when the grid drops |

Two **safety invariants** govern the whole cluster. The source repeats them throughout:

1. **Conservative PV basis, never optimistic.** The depletion sim reads *only* the alarm-facing forecast PV series.
   - **What the series holds:** It holds the solar of the home Cores read since the start. Since v1.220.0 it also holds the panel basis for the slot of a dark Core, or of one just back.
   - **The panel basis:** This is the solar the panel *measured* at that slot. That Core's own records fill the hours of the 30-day window they cover. It is used while the night plan's checks accept it ([chapter 3](03-solar-forecast.md), the alarm basis).
   - **What would under-alarm:** A dark Core's own old records alone would lengthen the runway. So would any restored, estimated or scaled PV. Both would under-alarm during a wedge (a hung cloud session). `runwayPvBasisGuard.test.ts` and `alarmSolarBasis.test.ts` pin this.
2. **Fail toward "off-grid / still an emergency."** Every grid-presence signal defaults to *not present / not backstopping* when it is missing, stale or unknown. A false "grid is fine" that silences a real off-grid emergency is the one outcome the code refuses. An extra alert when the grid was actually fine is merely annoying.

---

### 1. The runway depletion simulation — `computeRunway`

#### 1.1 What it does + why

`computeRunway` (analytics.ts) projects the SHP2 backup pool forward, hour by hour, over a 24 h horizon. From the recent load and the forecast solar it reports **how many hours until the pool reaches its reserve floor (`hoursToReserve`) and until it hits empty (`hoursToEmpty`)**.

This is the "act now so we last until the sun comes back" signal. The SoC-threshold ladder (§3) cannot give it, because the ladder only fires once the pool has *already* fallen to a threshold. The runway sim fires while the pool is still healthy but the (PV − load) trajectory is headed below reserve before solar recovers.

#### 1.2 Inputs

| Input | Source | Notes |
| --- | --- | --- |
| `backupRemainWh`, `backupFullCapWh` | SHP2 projection (`backupIncreInfo` aggregate) | Pool remaining / full capacity, converted from Wh to kWh. Both are nameplate figures, so they are multiplied by `capacityScale` (v1.187.19, §1.3a) |
| `capacityScale`, `overheadW` | `runwayEnergyBasis` (`poolEnergyBasis.ts` + `runwayPoolOverheadW`) | The first is the measured full charge of the panel's connected Cores, divided by their nameplate. The second is the Cores' fixed drain (§1.3a) |
| `getOwnerReserveFloorPct()` → `backupReserveSoc` | Owner floor (night-charge actuator), else SHP2 projection | Reserve floor %. The owner's floor comes first (v1.115.0, §12h), then the live `backupReserveSoc`, then **15** |
| `panel_load` (last hour) | Recorder series on `shp2.sn` | Averaged over `RUNWAY_LOAD_WINDOW_MS` = 60 min |
| `forecast.hours[h].forecastPvW` | `getDayForecast` (reporting-only `solarModel`) | Per-hour PV, first 24 h |
| `forecast.hours[h].forecastLoadW` | `getDayForecast` diurnal/day-of-week load curve | Per-hour load |
| `forecast.hours[h].predictedEvLoadW` | `getDayForecast` EV window prediction | **Subtracted out** of the alarm load (see §1.5) |

**v1.99.0 — EV recurrence probability divides by CALENDAR days.** A mined charging pattern counts with the probability that it actually fires. A sparse charger therefore contributes its expected value, not its full plateau.

- **The old denominator**
  - The old denominator counted the days with ANY EV session, not the calendar days in the window. With 4-5 charging days in 30, every probability was ~7.5x too high.
  - Measured live, `recurrences: 3` reported `probability: 0.6`, where 3/30 = 0.10 is honest. From a 10.19 kW plateau that put `predictedEvLoadW: 7643` into four consecutive day-ahead hours.
  - This accounted for essentially the whole load-forecast bias (`loadBias` -0.241: the load was OVER-forecast by ~24%). The weekday-keyed branch had the same defect and is fixed the same way.
- **Young installs:** The denominator is bounded by the REAL history. A recorder that holds 10 days divides by 10, not 30. So a young install does not under-predict a genuinely frequent charger.
- **Effect on night charge:** The predicted load falls, so the planner buys less. The reserve write is clamped to `[10,50]` either way. A night's force charge can go above that, up to its own ceiling ([chapter 15.2](15-2-night-charge-writes.md)).

#### 1.3 The calculation, step by step

**Step 0 — cache.** Returns the cached projection if it is younger than `RUNWAY_TTL_MS` = 60 s.

**Step 1 — pool state** (v1.187.19: on the packs' measured energy, §1.3a).
```
basis              = runwayEnergyBasis(devices, shp2, now)   # same snapshot, no await between
backupRemainingKwh = backupRemainWh  · basis.capacityScale / 1000
backupFullKwh      = backupFullCapWh · basis.capacityScale / 1000
reservePct         = getOwnerReserveFloorPct() ?? backupReserveSoc ?? 15   # v1.115.0 — the owner's floor, not the night-charge hold
backupReserveKwh   = backupFullKwh * reservePct / 100
```
If the SHP2 or either capacity field is missing, the function returns early with `emptyRunway(..., 'SHP2 backup-pool capacity not yet reported')`. All hours are then null and `unavailable` is set.

**Step 2 — recent load anchor.** The function averages `panel_load` over the last hour. Fewer than 2 recorded samples can exist just after a restart. They can also be missing while the panel's reading is held, because since v1.188.1 the recorder writes only fresh readings. It then falls back, in this order, to:
1. The live SHP2 panel load = Σ circuit watts, which MQTT delivers immediately. It counts **only while the panel's projection is a reading** (v1.195.0).
   - The test is the recorder's own gate, `heldSamples.projectionRecordable`. The content must lie within `RECORD_FRESH_MS` = 3 min. The cloud-shadow latch must be clear, or its newest body new.
   - A held panel's channels are skipped and never extend the carry, the third source here.
2. A single recent recorded sample.
3. The previous compute's `recentLoadWatts`, kept in `runwayCarriedLoadW`. A reset of the result cache does not drop it.
   - It counts only while the last real panel reading is within `RUNWAY_LOAD_CARRY_MAX_MS` = 2 h (v1.175.0). A real reading is a recorded `panel_load` row or a live channel sum.

The projection's `recentLoadBasis` names the source used (`hour-mean` | `live` | `single-sample` | `carried`).

With none of these sources the function returns early with `emptyRunway(..., 'panel-load history insufficient — wait a few minutes')`. The fallbacks keep the sensor numeric. Without them it would flap to HA `unknown`/`unavailable` on an islanded home.

During a panel hold (a cloud replay, or a feed that stopped) the runway therefore uses a single recorded row first. Then it uses the carried load, for up to 2 h after the last real reading. After that it is unavailable until the panel reports again, and the alarm holds its state meanwhile (2.4).

- **The pool meanwhile:** All that time the pool figure is the panel's last reading, so these hours do not follow the pool down. The SoC ladder's stand-in, the mean of the Cores (3.7), is not read here.
- **Held circuits before v1.195.0**
  - Until v1.195.0 the first source summed the held circuits as the live load. It re-stamped the carry clock on every compute, for as long as the hold lasted. So the 2 h carry limit never came due.
  - Circuits held at 600 W hid a 6 kW house: 9.7 h to reserve instead of 5.3 h, so the alarm was low instead of medium.
  - Circuits held at 9 kW projected the floor in 2.8 h on a 2.4 kW house: a false high instead of 8.2 h, low.

**Step 3 — build the per-hour PV and load arrays** (24 entries each). PV = `forecastPvW/1000`. Load = `max(0, forecastLoadW − predictedEvLoadW)/1000`. A forecast hour without a modelled load takes the trailing average. Shorter arrays are padded to 24 h: PV with 0, load with the trailing average.

**Step 4 — degenerate-curve guard.** If the mean modelled load `curveMeanKw < LOAD_CURVE_MIN_PLAUSIBLE_KW` (0.05 kW = 50 W), the whole curve counts as a data failure. It means that a post-boot worker built the forecast from zero `panel_load` rows. The guard sets `loadModelDegraded = true` and fills the entire horizon with the observed load average. No real occupied home averages < 50 W.

**Step 5 — observed-load anchor blend** (near-term hours). For the first `RUNWAY_BLEND_HOURS` = 4 hours:
```
w = 1 − h/4               // 1, .75, .5, .25
loadByHour[h] = max(loadByHour[h], loadAvgKw*w + loadByHour[h]*(1−w))
```
Because of the `max()`, a lighter-than-modelled day never becomes *more* optimistic. A transient burst decays out by hour 4, so it cannot dominate the far horizon.

This closed a live failure. The day-of-week curve ignored a *sustained* real 5–9 kW draw against a ~3 kW modelled hour, and a recompute muted the alarm.

**Step 6 — the DC-bus depletion loop** (the core math). For each hour h ∈ [0,24):
```
delta   = chargeLegStep(pvKwh − runwayDrainW(loadKwhPerHour·1000, basis.overheadW) / 1000, η_c)
        # runwayDrainW(load, ovh) = max(load/η, ovh + load/η_m)   (v1.187.19; was load/η)
        # chargeLegStep(net, η_c) = net when net ≤ 0, net × η_c when net > 0   (v1.194.0)
        # η_c = RUNWAY_CHARGE_EFFICIENCY = √DISPATCH_ROUND_TRIP_EFFICIENCY = 0.927
nextState = stateKwh + delta
```
This is the **v1.26.0 DC-bus pool-drain accounting**. PV enters the DC bus at ~unity (MPPT). The AC home load is pulled through the inverter at `1/η_dis`. So the pool changes by `pv − load/η` per hour.

It is deliberately **not** `(pv−load)/η`. That would wrongly divide the PV credit by η and stay optimistic whenever pv>0. For example, `pv==load` must still drain at `load·(1−1/η)`.

**The charge leg (v1.194.0).** A leg is one direction of the conversion: charging or discharging. A deficit hour (`pv` below the drain) is the pool's own drain and is taken as it is. In a surplus hour the Cores push the residual energy into the cells, and charging loses energy too. That energy reaches the pool at `η_c`, not in full (`physics/chargeLeg.ts`).

- **The efficiency figure**
  - `η_c` has no option of its own. It is the per-leg figure of `DISPATCH_ROUND_TRIP_EFFICIENCY` (environment only, clamped 0.8–1, so `η_c` is 0.894–1). The dispatch plan and the night-charge planner charge at the same leg.
  - Setting it to 1 puts the runway's and the projections' surplus credit back at unity, as before v1.194.0; it also makes the dispatch plan's and the night-charge planner's charging lossless, so they buy less than before.
  - At 0.927 `η_c` sits just below the lowest of the 29 measured PV-surplus spans (1.3a below).
- **A worked example**
  - An 18 kWh pool on 92.16 kWh with a 16 % reserve has 9 kW of PV for two hours under a 3 kW house
    (270 W overhead).
  - It gains 2 × 5.54 × 0.927 = 10.27 kWh instead of 11.08. It reaches the reserve in 5.9 h instead of 6.1 h. That gives the medium runway alarm (a reserve crossing within 6 h) instead of the low one.
  - A day with 44 kWh of surplus brings the reserve crossing about an hour sooner. A horizon without a surplus hour is unchanged.

Crossings are captured with linear interpolation within the crossing hour:
```
if hoursToReserve==null and stateKwh > reserve and nextState <= reserve:
    frac = delta<0 ? (stateKwh − reserve)/(−delta) : 1
    hoursToReserve = h + clamp(frac, 0, 1)

if hoursToEmpty==null and stateKwh > 0 and nextState <= 0:
    frac = delta<0 ? stateKwh/(−delta) : 1
    hoursToEmpty = h + clamp(frac, 0, 1)

stateKwh = min(backupFullKwh, max(0, nextState))   # v1.32.0 — capped at capacity; the cap can only shorten runway
```
`totalForecastPv` and `totalLoad` add up the **raw** PV and load (the reporting basis). So the reported `forecastPvUsedKwh` / `loadHorizonKwh` stay on that basis, even though the drain uses the η-corrected delta.

**Step 7 — empty hysteresis** (see §1.6). `pubHoursToEmpty = basisPending ? hoursToEmpty : applyEmptyHysteresis(hoursToEmpty, runwayEmptyState)`.

- **While a Core is pending:** `homeBasisPending` (v1.187.10) marks a compute made while a home Core's first reading is pending. That Core is listed online but has no projection yet. This lasts at most 10 minutes after the analytics worker starts. A Core listed offline is not waited for.
  - Such a compute neither reads nor arms the latch, which holds the last finite value. It is not cached, and it is marked `basisPending: true`.
  - Its figures still reach the alarm, but the publishers withhold them (§1.8).
- **While panel solar is awaited:** Since v1.220.0 the same mark stands while the panel solar basis is awaited after a start (`alarmSolar.why` `pending`).
  - `runwayAlarm.ts` then acts on the projection only when it reads high or critical. Otherwise it holds the state it has.
  - So a projection that is short only for want of the panel's solar does not speak below high, and it clears nothing.
- **When the series changes:** The runway's 60 s cache is keyed on the solar series it counted. So when the panel basis is refused, the next compute already follows.
  - When the series changes from the Cores' own to the panel's, the latch is cleared. A to-empty crossing of the shorter series is no crossing of the longer.
  - In the other direction the latch is not cleared.

**Step 8 — ordering repair (v1.129.0, `coherentRunwayPair`).** Above the floor the pool drains through the reserve on its way to empty. A published `hoursToEmpty` earlier than `hoursToReserve` is therefore impossible.

In that case the reserve crossing is pulled back to the empty crossing, and the projection carries `runwayPairClamped: true`. The repair only ever shortens. At or below the floor the pair is left as computed.

#### 1.3a The measured energy basis (v1.187.19)

**Why.** The panel's pool percent (`backupBatPercent`, each source's `batteryPercentage`) is a
fraction of the packs' BMS full-charge capacity (Σ `fullCapMah`). But the panel converts it to
energy against nameplate: `backupRemainWh = pct × backupFullCapWh`, with 30,720 Wh per Core.

- **What the old count missed:** Every kWh the runway counted was therefore high by the packs'
  capacity ratio (0.944 on 2026-10-01). The drain `load/η` also omitted the Cores' own consumption,
  which never appears in `panel_load`.
- **Replay on past spans:** Both methods were replayed against 30 clean pack-only discharge spans
  (2026-09-02..10-11). Their loads were 2.1–7.7 kW, their capacity ratios 0.981, 0.970, 0.959 and
  0.944.
  - The old runway overstated the hours in every span, by +7.0 % to +18.7 % (worst at low load).
  - The measured basis below predicts all 30 within −2.6 % to +1.5 % (`docs/PERFORMANCE.md` §4a,
    `test/runwayReplayBacktest.test.ts`).

**Capacity scale** (`poolEnergyBasis.ts`). The scale is taken over the Cores the panel lists as
connected sources (`sources[].isConnected`).

- **Which Cores are left out:** The scale does not use the online DPUs or a spare list. A bench
  Core's fresher packs must not lend the pool capacity.
- **How the scale is computed:** Each Core's ratio is Σ `fullCapMah` / Σ `designCapMah` over its
  packs. The scale is the mean of these ratios, weighted by capacity (`sources[].fullCap`). With
  every Core reporting it equals Σ `fullCapMah` × 102.4 V ÷ `backupFullCapWh`. It is clamped to
  `[0.80, 1.00]`, never above nameplate.
- **An incomplete Core**
  - A Core that has not reported or is offline is incomplete. A pack with `fullCapMah` null, ≤ 0 or
    above 1.1 × its design makes its Core incomplete too. So does a pack count that disagrees with
    the Core's `packCount`.
  - An incomplete Core uses its last complete ratio. That ratio is persisted
    (`POOL_ENERGY_BASIS_DIR`) and valid for 30 days. Without a valid one, the Core takes the lowest
    ratio known for any Core.
  - Plain nameplate (1.0) is used only when no ratio has ever been measured.
- **When a new scale applies**
  - A lower scale applies at once. A higher one applies only after it has held 24 h, and then at the
    lowest figure seen during the hold.
  - Only a complete measurement (every connected Core reporting) moves the applied scale or its
    hold. A figure built on substitutes is answered as `min(applied, figure)` and not recorded.
  - So a partial map at boot does not lengthen the runway. Nor does it plant a low figure that the
    first full map must wait 24 h out.
- **Reset:** The worker's basis reset (`resetWorkerReportCaches`) leaves this state alone, because
  it is a persisted measurement and not a report result.
- **Basis name:** `capacityBasis` names the worst input used: `measured` | `held` | `min-known` |
  `nameplate`.
- **House panel:** The house runway and the forecasts read only the tracker of the analytics worker.
- **Secondary panel:** Its drain runway (`panelRunway.ts`, main thread) has its own tracker and
  file. It applies the scale only, because its drain is measured at the packs and already contains
  the Cores' overhead.

**Drain.** The pool's drain is `runwayDrainW(load, overheadW) = max(load/η, overheadW + load/η_m)`.
Here
`overheadW = max(RUNWAY_POOL_OVERHEAD_FLOOR_W (270 W) while the panel reports a pool, RUNWAY_CORE_OVERHEAD_W (90 W) × connected Cores)`,
and `η_m = RUNWAY_DRAIN_MARGINAL_EFFICIENCY` (0.94).

- **The fit:** The figures were fitted on the same 30 spans of the reference plant. On the measured
  capacity the pool's DC drain is ≈ 267 W + load/0.94 (residual sd 40 W). A two-term fit, 245 W +
  1.070 × load, is indistinguishable over 2–8 kW.
  - Every one of those spans had the same three Cores connected. So the fit is a POOL figure and
    cannot say how it splits.
- **Each Core's share:** Each Core's own stream can show the split, as `Σ pack_out − ac_out/0.94`
  over the same spans. That is 17–75 W on SHP2 slot 1, 21–82 W on slot 2 and 128–200 W on slot 3.
  The means are 41 / 52 / 175 W and sum to 269 W.
- **Floor and options**
  - The overhead is therefore not even per Core, and the 270 W is a FLOOR while the pool is
    reported. It stays when a Core leaves the panel, or when a partial reading lists no connected
    source. That is conservative by up to ~230 W when only a slot-1/2 Core remains.
  - The 90 W × Cores only raises the overhead for a pool of more than three Cores.
  - Both are add-on options, optional and hidden until set. A plant with fewer than three Cores sets
    the floor to about 90 W per connected Core.
- **Why a constant:** The overhead is a constant, not a live measurement, because neither live
  figure serves.
  - The panel-side figure (pack drain − `panel_load`) mixes the Cores' 10 s stream with the panel's
    60 s frame.
  - The single-stream figure per Core works only while islanded. Grid-tied, `ac_out` reads 0,
    because the Cores feed the house through the panel link.
- **Hours of surplus**
  - The overhead applies in every hour, by day too. In PV-surplus hours of the same history the pool
    charged 8–19 % less than `pv − load/η` predicts on the measured capacity. With the overhead
    counted it was 2–7 % less.
  - The rest is the charge leg, modelled since v1.194.0. A surplus reaches the cells at
    `η_c = √DISPATCH_ROUND_TRIP_EFFICIENCY` = 0.927. That is below every one of those spans
    (0.93–0.98 with the overhead removed).
- **Why it only shortens**
  - The `max()` holds the drain at or above `load/η`, the drain before v1.187.19, for any
    configuration. With the scale ≤ 1 the runway can therefore only shorten.
  - `poolEnergyBasis.test.ts` checks 400 random pools, loads and PV curves. For a pool already below
    its floor it does not compare the hours to the reserve, because there the floor alarm decides.
  - ∂delta/∂pv is 1 on a deficit hour and `η_c` on a surplus hour. So delta stays monotone in PV,
    and the `runwayPvBasisGuard` monotonicity holds.

**Published.** `RunwayProjection` carries `capacityScale`, `capacityBasis` and `overheadW` (also on
`/api/runway`). Its `backupRemainingKwh` / `backupFullKwh` / `backupReserveKwh` / `troughKwh` /
`endKwh` are on the measured basis.

The HA sensors `backup_full_capacity_kwh` / `backup_remaining_kwh` / `backup_pool_percent` keep the
panel's own figures. The runway hours and `projected_low_soc_percent` carry the corrected values.

**Not changed, with three exceptions.** Apart from these, the change is scoped to the runway and its
alarms. The night-charge planner, its cushion, the JIT force-charge, the MPC/dispatch
recommendations and `RUNWAY_DISCHARGE_EFFICIENCY` itself stay as they were.

- **The planner's inputs:** Of the forecast, the planner reads only the per-hour PV/load and the
  band's PV percentiles. These do not depend on the basis. `runwayBasisContracts.test.ts` builds
  every report on the old and the new basis. It requires the planner's inputs and its plan to be
  identical.
- **First exception, the cushion line**
  - The first exception (v1.199.0) is the cushion LINE. The cushion is the energy planned for an
    islanded outage. The panel's reserve percent is a share of the packs' measured capacity. So the
    planner converts the cushion's energy to a percent on the house pool's measured capacity scale.
  - That scale reaches the planner through one pinned door, `measuredCushionScale` in index.ts. It
    comes from a third tracker, on the main thread, with its own file,
    `pool-energy-basis-cushion.json`.
  - No other consumer reads the scale under any spelling. `runwayBasisContracts.test.ts` pins every
    source line that names the plan's scale, the ledger helper that returns it or the ledger's
    `cushion_pool_scale` columns. The file is named only where its tracker is built.
- **Energy bridge:** The energy bridge reads per-Core ratios, never a scale. They come from a fourth
  tracker that the recorder keeps (`pool-energy-basis-bridge.json`, chapter 7). The same contract
  pins its construction line, and that `coreRatios` is called nowhere else.
- **Walks before v1.202.0:** Until then every planner walk (its hour-by-hour run of the pool) stayed
  on nameplate kWh per percent.
- **Second exception, the standby**
  - The second exception (v1.201.0) is the cushion's STANDBY. An islanded-outage cushion counts the
    Cores' standby draw for its hours. That draw is the runway's overhead figure for the Cores the
    cushion tracker counted.
  - It reaches the planner as one number through a second pinned door (`cushionStandbyOverheadW` in
    index.ts).
  - The number is `runwayPoolOverheadW` of that count, evaluated right after the scale from the same
    snapshot, before the first `await`.
  - The planner reads the number once (`plausibleStandbyW`) and adds it for the cushion's hours. It
    neither multiplies it by the safety factor nor divides it by η. The cushion's load leg keeps
    `RUNWAY_DISCHARGE_EFFICIENCY`, and η_m stays the runway's own.
- **What the contract pins**
  - The contract pins the door character for character. It also pins every spelling of the standby:
    the inputs' and the plan's fields, the ledger helper and the `cushion_standby_*` columns.
  - It pins the callers of `runwayPoolOverheadW` (analytics.ts and index.ts only).
  - Its forbidden list names the overhead rule, both overhead options and η_m.
  - Each option and η_m is named twice: as analytics.ts's constant, and as the `limits` getter the
    constant is read from. The getters are `runwayPoolOverheadFloorW`, `runwayCoreOverheadW` and
    `runwayDrainMarginalEfficiency`. index.ts could reach them through its own `limits` import.
  - Two inventories across the source pin who names the options at all. The getters appear in
    limits.ts and analytics.ts only. The option names appear in config.ts, limits.ts and
    analytics.ts only.
- **Third exception, the walks:** Until v1.202.0 every planner walk drained `load/η` with no
  overhead. Since v1.202.0 the night-charge plan's WALKS use the same two doors. The plan counts its
  pool on the measured capacity and drains that standby figure on every discharge leg (chapter 15
  part 1, "The plan on the packs' measured capacity").

#### 1.4 Key constants

| Constant | Value | Meaning |
| --- | --- | --- |
| `RUNWAY_HORIZON_HOURS` | 24 | Projection horizon |
| `RUNWAY_LOAD_WINDOW_MS` | 60 min | Recent-load averaging window |
| `RUNWAY_TTL_MS` | 60 s | Recompute throttle |
| `RUNWAY_BLEND_HOURS` | 4 | Observed-load anchor decay length |
| `LOAD_CURVE_MIN_PLAUSIBLE_KW` | 0.05 kW | Degenerate-curve threshold |
| `RUNWAY_DISCHARGE_EFFICIENCY` | 0.94 (default) | DC→AC discharge efficiency η; `min(1, max(0.8, env ?? 0.94))`, env `RUNWAY_DISCHARGE_EFFICIENCY` |
| `RUNWAY_CHARGE_EFFICIENCY` | 0.927 (√0.86) | v1.194.0 — η_c, the share of a surplus hour that reaches the cells. It is `√DISPATCH_ROUND_TRIP_EFFICIENCY` (environment only, clamped 0.8–1), with no option of its own |
| `RUNWAY_POOL_OVERHEAD_FLOOR_W` | 270 (default, clamp 0–1500) | v1.187.19 — the floor of the pool overhead while the panel reports a pool (§1.3a). Add-on option; the default is the fit of the reference plant's three Cores. Since v1.201.0 it is also the outage cushion's standby, for its hours |
| `RUNWAY_CORE_OVERHEAD_W` | 90 (default, clamp 0–500) | v1.187.19 — the overhead is `max(floor, this × connected Cores)` (§1.3a). Add-on option. It also counts in the cushion's standby |
| `RUNWAY_DRAIN_MARGINAL_EFFICIENCY` | 0.94 (default, clamp 0.80–1.0) | v1.187.19 — η_m in `overheadW + load/η_m`; environment only. The outage cushion does not use it: its load leg keeps η. Set below 0.94, the runway drains faster than the cushion assumes. Set above it, the runway's `max()` sheds the overhead at high loads |
| `CAPACITY_SCALE_MIN` / `CAPACITY_SCALE_MAX` | 0.80 / 1.00 | v1.187.19 — the clamp of the capacity scale. The minimum is the add-on option `CAPACITY_SCALE_MIN`, clamped 0.5–1. It is 0.80 while the option is unset or unreadable |
| `CAPACITY_INCREASE_HOLD_MS` / `HELD_RATIO_MAX_AGE_MS` | 24 h / 30 d | v1.187.19 — how long an increase is held; how long a held per-Core ratio stays valid |
| `RUNWAY_EMPTY_CLEAR_SAMPLES` | 3 (default) | Empty-hysteresis latch length; env `RUNWAY_EMPTY_CLEAR_SAMPLES` |
| `RUNWAY_NO_DEPLETION_SENTINEL_H` | 999 | Published when the pool is healthy and no depletion is projected |

The `RUNWAY_DISCHARGE_EFFICIENCY` default of 0.94 is marginally conservative. The leg from the pack terminals to AC was measured at ~0.945 (6.22 kW drawn for 5.88 kW delivered). That figure only numerically coincided with a 7-day pack-plane RTE reading, which is a different quantity (v1.32.0).

- **Bounds:** The value is clamped to `[0.80, 1.0]`. So a bad env can neither lengthen the runway beyond the true (unity) reading nor collapse it to an untrusted extreme.
- **Why it only shortens:** η divides the load term in every hour, surplus hours included. Since v1.194.0 a surplus is stored at `η_c ≤ 1` (`chargeLegStep(net) ≤ net` for every net). So `delta ≤` the pre-v1.26 unity delta for all pv,load, and the **runway can only ever shorten-or-equal**.
  - This preserves the `runwayPvBasisGuard` "monotonic in forecastPvW" invariant (∂delta/∂pv ∈ {η_c, 1}).
  - A test pins `RUNWAY_CHARGE_EFFICIENCY ≤ RUNWAY_DISCHARGE_EFFICIENCY`, as it does for the dispatch leg.

#### 1.5 The PV-basis and predicted-EV safety invariants

Two deliberate exclusions keep the alarm evidence-based and never optimistic:

- **One alarm-facing PV series (v0.78.0 invariant, v1.220.0).** `pvByHour` reads *exclusively* `forecast.hours[h].forecastPvW`. The forecast builds that series from the reporting-only `solarModel`. In the `alarmForecast` copy that the `runway` report hands in, it is the panel's measured readings where the checks accept them ([chapter 3](03-solar-forecast.md), the alarm basis).
  - **The display basis:** The higher *display* basis exists **solely** for the display and must never be read here. A higher PV input lengthens the runway and would under-alarm during a wedge. These fields are the display basis:
    - `forecastPvWhNext24Display`, `typicalPvWhPerDayDisplay` and `restoredSolarModel`.
    - Since v1.195.0 the per-hour `hoursDisplay`, `minProjectedSocDisplay` / `minProjectedSocTsDisplay` and `restoredCoreCount`, which the forecast cards show.
    - Since v1.218.0 the cards' panel display basis, `panelSolar` from `panelSolarForCards`, which only the `forecastCards` report carries.
  - **Tests:** `forecastDisplayBasis.test.ts` pins this by behaviour and by source. `planningGoldenIdentity.test.ts` compares with v1.216.7, every figure to ten digits. It holds the `forecast` report to that version, and with it the runway and the runtime alert computed on it. It does so with the panel solar basis built and counted by the `runway` report.
- **Predicted-EV stripped (v0.15.21).** The forecast folds speculative EV sessions into `forecastLoadW`, which is right for planning. The sim subtracts `predictedEvLoadW`, so it never treats "the car usually charges tonight" as certain load.
  - **Why:** Counted as certain, that load roughly doubled the modelled draw on nights the EV never plugged in. It produced a false red voice alarm.
  - **If the car *is* charging:** The observed-load anchor (Step 5) carries the real draw, and the 60 s recompute keeps it current.

#### 1.6 Empty hysteresis — `applyEmptyHysteresis`

This is an asymmetric latch on the `hoursToEmpty → 999 sentinel` transition **only**. A finite empty crossing sits at the far edge of the 24 h horizon. Minute-to-minute jitter tips it across the boundary ~30×/window, which churns the recorder and the history UI.

```
applyEmptyHysteresis(hoursToEmpty, state, clearSamples=3):
  if hoursToEmpty != null:            # real depletion → publish immediately, arm latch
      state.streak = 0; state.lastFinite = hoursToEmpty; return hoursToEmpty
  if state.lastFinite != null:        # optimistic finite→none direction
      if ++state.streak < clearSamples: return state.lastFinite   # hold
      state.lastFinite = null          # streak satisfied → release to sentinel
  return null
```
The latch **only damps the optimistic direction** (finite→none). A real depletion (none→finite) is published immediately and never delayed. A stale finite value that is briefly held is *pessimistic* (it over-warns), never optimistic.

#### 1.7 Degenerate / honest-null behavior

| Condition | Output |
| --- | --- |
| SHP2 or capacity missing | `emptyRunway`, `unavailable='SHP2 backup-pool capacity not yet reported'`, all hours null |
| < 2 load samples and no live fallback | `emptyRunway`, `unavailable='panel-load history insufficient — wait a few minutes'` |
| Degenerate load curve (< 50 W mean) | Runs whole horizon on observed load; `loadModelDegraded=true` |
| Healthy, no depletion projected | `hoursToReserve`/`hoursToEmpty` = `null`. `runwayHoursForPublish` publishes them as **999**, so HA can tell "plenty of runway" from the `unknown` of a data loss |
| Genuinely unavailable | Hours = `null` (HA shows `unknown`) |

`runwayHoursForPublish(hours, unavailable)` returns `hours` if it is finite. Otherwise it returns `999` when `unavailable==null` (healthy, no depletion), else `null` (a real outage → HA `unknown`).

#### 1.8 Outputs + endpoint

This is the `RunwayProjection` shape (analytics.ts). Besides the fields below, it carries:
- `recentLoadBasis` (see Step 2).
- `troughKwh` / `troughAtMs` / `endKwh`: the islanded trajectory's minimum and end, for reporting only (v1.177.0).
- `runwayPairClamped?` (Step 8, v1.129.0) and `basisPending?` (Step 7, v1.187.10).
- `capacityScale` / `capacityBasis` / `overheadW` (v1.187.19, §1.3a): null when the SHP2 or its capacity is not reported. The kWh fields are on the measured basis.
- `drainEfficiency`: η_m, or null where η_m is above η (v1.216.7).
- `alarmSolar?`: whose solar the projection counts (v1.220.0).
```
{
  generatedAt, backupRemainingKwh, backupReserveKwh, backupFullKwh,
  recentLoadWatts, hoursToReserve, hoursToEmpty, reserveAtMs, emptyAtMs,
  forecastPvUsedKwh, loadHorizonKwh, horizonHours, unavailable, loadModelDegraded
}
```

| Sink | Where |
| --- | --- |
| REST | `GET /api/runway` → `analytics.report('runway')`. The route attaches two fields: `belowReserveFloor` (null when undeterminable) and the live `grid` backstop (`liveGridBackstop`). 30 s HTTP cache (index.ts) |
| MQTT | `runway_to_reserve_hours` / `runway_to_empty_hours` in `/api/ha-state` (index.ts) and the MQTT state payload (`buildState`, mqttDiscovery.ts), via `runwayHoursForPublish`. Both are null when no runway report was served that cycle (v1.186.0). They are also withheld (null) while the projection is `basisPending`. That rule is `publishReadiness` `runwayBasis` (v1.187.10). It also governs `runway_recent_load_watts` and `runway_forecast_pv_used_kwh` |
| HA sensors | `sensor.power_runway_to_reserve` (`ecoflow_runway_to_reserve_hours`, unit h, mdi:timer-sand); `sensor.power_runway_to_empty` (`ecoflow_runway_to_empty_hours`, unit h, mdi:timer-off). The names are those of a fresh install; an older one keeps the entity_id it got |
| Audible alarm | Consumed by `runwayAlarm.update` on a 2-min tick (§2) |
| Load-shed advisor | Consumed by `loadShedAdvisor.update` (§5) |

---

### 2. The runway audible alarm — `classifyRunway` + grid-aware severity

#### 2.1 What it does

`runwayAlarm.ts` maps a `RunwayProjection` to an ISA `AlarmPriority` (low/medium/high/critical). It drives a **dedicated audible path** (`broadcast.announce` directly), not the alert→condition→broadcast pipeline. So it still annunciates when the operator's broadcast min-severity is `critical`.

The matching on-screen alert is `forecast-runtime-*` (analytics.ts §4). It is excluded from the broadcast condition, so the two never double-chime.

#### 2.2 The severity ladder — `classifyRunway(p, grid?)`

Two special cases first, then the standard ladder:

**At/below the reserve floor** (`belowReserveFloor`: `backupRemainingKwh <= backupReserveKwh`, both non-null, reserve > 0):
- grid **backstopping** → `low` (advisory: the pool transferred to mains, which is a non-event)
- otherwise → `critical` (the genuine "no backstop at the floor" emergency — the SHP2 cuts non-backup circuits here)

This fixed a real regression. The old ranking *de-escalated* to `high` once the floor crossing was behind us ("high — reserve in 18.8 h" while pinned at the floor).

**Not yet at the floor:**
- grid **backstopping** → `null`. It stays silent, because the grid will carry the load once the pool reaches the floor. The on-screen "approaching reserve" alert still shows.
- otherwise, the standard escalation-by-urgency ladder:

| Condition | Priority |
| --- | --- |
| `hoursToEmpty ≤ 3` | **critical** |
| `hoursToEmpty ≤ 8` | **high** |
| `hoursToReserve ≤ 6` | **medium** |
| `hoursToReserve` finite (any) | **low** |
| else / `unavailable != null` | `null` |

EMPTY escalates harder than RESERVE because empty is the harder failure. `unavailable != null` always returns `null`: there is no alarm on a data outage. `update()` then holds the latch, the priority it last announced (2.4).

#### 2.3 Grid presence — how it re-escalates islanded vs grid-backed

Every tick resolves the `grid?: GridContext` argument (`{present, backstopping}`) live, by `livePoolGridBackstop(devices, houseSnOf(devices))` (§4), and passes it in. On a multi-panel plant that is the house pool's own verdict. With one panel it is identical to `liveGridBackstop(devices)`.

**Omitted ⇒ treated as off-grid** (the safe default: floor stays critical).

- **Above the reserve floor:** What matters is `backstopping` (4.3), not merely `present`. Above the floor two things count as backstopping even while the pool discharges: a declared grid that no panel reading vetoes, and the panel's own fresh Grid OK. The ladder is then silent down to the floor, because the grid is expected to carry the house there.
- **At the floor**
  - The floor zone begins `GRID_FLOOR_SLACK_PCT` above the panel's reserve and reaches on down. Under a reserve that a daytime charge holds raised it can begin lower (4.4).
  - With no import measured, nothing counts as backstopping there while the pool still drains or not all of its Cores are reporting. A grid that is only declared does not count at all. The full ladder then runs, critical at or under the owner's reserve.
  - The full ladder also runs wherever no grid is declared or read, and where the panel's last
    reading of no grid vetoes a declared one.

#### 2.4 The alarm state machine — `createRunwayAlarm`

`update(p, grid)` returns at once on an **unavailable** projection (`p.unavailable != null`, v1.195.0). The latch, its last announcement and its de-escalation clock then stand. A secondary panel's alarm already did the same (index.ts skips its update on such a projection).

- **Why it holds its state:** The house runway reads unavailable only on a data outage: no panel capacity, or no load reading it can vouch for (Step 2). Before v1.195.0 the alarm read that as a recovery. It re-armed an announced alarm and stopped its hourly reminder for the rest of the outage. After a blip it announced again as "entering".
- **When a projection returns:** If the depletion persisted past `reannounceMs`, the next available projection announces it again. On a real recovery that projection re-arms the alarm.

Otherwise it computes `desired = classifyRunway(p, grid)` and:

- **`desired == null`** (recovered) → the alarm re-arms, so the next descent announces fresh, **but not during warm-up**. For the first `REARM_WARMUP_MS` = 10 min after process start, a null projection must NOT re-arm. Projections after a boot are computed from half-warm inputs and had been silently clearing active alarms.
- **entering / escalated / stale** → the alarm announces.
  - `entering` = no prior priority.
  - `escalated` = `RANK[desired] > RANK[announced]`.
  - `stale` = `now − lastAnnouncedAt ≥ reannounceMs`. This cadence, `RUNWAY_ALARM_REANNOUNCE_MS`, is `max(1, BATTERY_RUNWAY_ALARM_REANNOUNCE_MIN ?? 60) × 60 s` (default 60 min).
- **de-escalation** (`RANK[desired] < RANK[announced]`) is held: a calmer tier must persist `ALARM_DEESCALATE_HOLD_MS` = 10 min before the latch steps down. Escalations are always immediate.
  - The hold stopped a repetition. A projection hovered at the critical↔high boundary, with `hoursToEmpty` oscillating around 3.0 h while the EV charged. It re-announced the *same* critical message on every re-cross (4+ times in under an hour).

The state (`{announcedPriority, lastAnnouncedAt, calmerSinceMs}`) is persisted atomically to `runway-alarm.json` (env `BATTERY_RUNWAY_ALARM_PATH`). So a restart mid-event does not re-announce. The clock is the projection's own `generatedAt`, which makes it deterministic under test.

#### 2.5 Spoken messages

`runwayAlarmMessage(p, priority, grid)` builds the English words for the situation. `runwayAlarmMessageEs` builds the Spanish second pass:
- floor + grid backstopping → *"Advisory. Backup pool reached the reserve floor. The grid is available as backup; no action needed."* Only while measured grid import flows (`GridContext.importLive`, v1.186.3) the end is *"…Now drawing from grid power; no action needed."*
- critical + at floor → *"Critical alarm. Critical alarm. Backup pool is at the reserve floor. Non-backup circuits may lose power. Shed load or start the generator."*
- critical + `hoursToEmpty` → *"…projected empty in about N hours before solar recovers. Shed load immediately."*
- high + `hoursToEmpty` → *"…projected to deplete in about N hours… Reduce load now."*
- else → *"…projected to reach reserve in about N hours at the forecast load. Reduce consumption…"* (severity prefix leads).

#### 2.6 Reaching the audible path (index.ts)

A 2-min `setInterval` (index.ts) runs these steps in order:
1. Refresh the HA state cache (TTL-gated) when a grid-presence or host-power entity is configured.
2. In its own try block, update every secondary panel's drain-measured runway alarm (`panelRunway.ts`, v1.185.0). Its words say "at the current drain".
   - That drain exists only while every Core the panel lists as connected is online and reporting.
   - With one of them dark, or the panel's own reading not fresh, no hours are projected and the alarm holds its state. Only a pool at or under its reserve on a fresh panel reading is still announced.
   - The panel's SoC ladder and reserve alerts do not depend on this drain.
3. `r = analytics.report('runway')`.
4. `runwayGridForTick = livePoolGridBackstop(store.get().devices, houseSnOf(store.get().devices))`. It is assigned synchronously *before* the update, so `onTrigger` reads the same grid state the classifier saw.
5. `runwayAlarm.update(r, runwayGridForTick)`.

`onTrigger(priority, message, messageEs)`:
1. `if (!isPriorityEnabled(priority)) return;` — honours the per-priority Alert-Settings annunciation toggles.
2. **`if (shouldGateRunwayAudible(runwayGridForTick)) return;`** — `shouldGateRunwayAudible` returns `grid.backstopping === true`. This second safeguard mutes the **audible only** while the grid actively backstops, in case a transient `backstopping=false` let the classifier reach critical. Push + on-screen are untouched. Off-grid it does nothing.
3. `broadcast.announce(priority, message, messageEs)`.

Enabled unless `BATTERY_RUNWAY_ALARM_ENABLED=false`.

---

### 3. The battery-SoC floor alarm — `batterySocAlarm.ts`

#### 3.1 What it does

When the SHP2 backup-pool SoC crosses **down** through a threshold, this module makes an audible announcement. The priority rises as the reserve gets lower.

Like the runway alarm it is a **dedicated audible path** (`broadcast.announce` directly). The normal pipeline only chimes for warning/critical, and the 40 %/30 % (low-priority) crossings are to be audible too. `alerts.ts` emits the matching on-screen alert. It is excluded from the broadcast condition, so it never double-chimes.

The ladders and the store tick that feeds them live in `server/src/socLadders.ts` (`startSocLadders`, v1.187.22). Before, they were in index.ts, which now only starts them. The file holds:
- the house ladder with its grid-downgrade record (§4.5)
- one ladder per secondary panel
- the grid-drop re-escalation pass

`server/src/ladderFeed.ts` decides the figure each ladder is fed on a tick (v1.221.0; *SHP2-blind failover* below).

#### 3.2 The SoC ladder — `BATTERY_SOC_THRESHOLDS`

The table below is the built-in ladder (`DEFAULT_BATTERY_SOC_THRESHOLDS`). Each line of it is a
rung: a percent and its priority. The audit-#24 reasoning under the table holds for the built-in
ladder only.

The add-on option `BATTERY_SOC_LADDER` replaces the built-in ladder when at least one of its rungs
parses (`parseSocLadder`, limits.ts). It is a comma-separated list of `<percent>:<priority>`:
- The percent is 1–99. The priority is `low`, `medium`, `high` or `critical`.
- The rungs are ordered highest percent first.
- A repeated percent keeps its first entry.

| SoC % | Priority |
| --- | --- |
| 50 | low |
| 40 | low |
| 30 | low |
| 20 | medium |
| 15 | medium |
| 10 | **critical** |
| 8 | **critical** |
| 4 | **critical** |
| 2 | **critical** |

10 % and 8 % are **critical, not high** (audit #24). While off-grid, the `shp2-below-reserve` classifier of `alerts.ts` treats any SoC at or under the default `backupReserveSoc ?? 15` floor as critical, and 10 %/8 % sit below 15 %. A `high` here would have let a user who muted only "High" go silent on a genuinely reserve-floor-critical SoC. The two were reconciled upward only.

`backupReserveSoc` is user-configurable. With a reserve far from the 15 % default, this fixed ladder can still diverge from the floor classifier at other percents. The change targets the off-grid disagreement of the default config.

#### 3.3 Crossing detection, arming & hysteresis

`update(socPct, nowMs, beside, borneOut)`:
1. **Null/non-finite SoC → no-op** (return).
2. **Coherence / slew guard** (see §3.4).
3. **First real reading with no persisted state** → arm only thresholds the battery is currently *above*, set the baseline, persist, return. So a boot at 18 % does not re-announce 40/30/20.
4. **Gather all newly-crossed armed thresholds this tick.** A band is crossed when `armed && soc <= t.pct`; it is then disarmed. A band **re-arms** when `!armed && soc >= t.pct + REARM_MARGIN_PCT` (`REARM_MARGIN_PCT` = 2). The 2-point margin stops a value sitting exactly on a boundary from chattering.
5. **Announce ONCE for the most-severe band crossed** (v0.75.0). Since thresholds descend by pct, the last crossed entry is the lowest pct = highest priority.
   - **Calls per band:** `onCross(t, isPrimary)` still fires for **every** crossed band, so the bookkeeping per band stays complete. `isPrimary=true` is set only on the worst band, and the consumer announces only when `isPrimary`.
   - **What becomes one announcement:** Several bands crossed in the same tick become a single audible. Examples: a long-offline source returning at low SoC, a fast discharge spanning bands in one ~60 s poll.
   - **A gradual discharge:** A normal gradual discharge (one band per tick) is unchanged, and **this collapse never drops the most-severe crossed band**.
   - **What can silence it:** Later stages can still silence it: a priority switched off in Alert Settings, quiet hours and the broadcast's storm gates (section 6).

Since v1.221.0 one reading still speaks one line, and `spokenCrossing` in `socGridDispatch.ts` decides which. Its percent is where the pool is: the deepest rung crossed. A reading can also come from the pool's stand-in, the mean of its Cores (*SHP2-blind failover* below). Its percent is then the deepest rung the pool stands at by it (`rungStoodAt`).

- **Which level is named:** At a stand-in reading the panel's kept figure can cross a rung that the Cores passed long before. In one case the plausibility guard refused one body of 11 %, and it was taken ten minutes later, with the pool read at 8 % by then. "Medium priority alarm. Backup pool at 15 percent." was announced a minute after the critical for 8 %. Such a reading is now announced at 8 %.
- **Which priority is used**
  - The line's priority is that of the deepest crossed rung whose priority is switched on in Alert Settings. The words and the tone follow it.
  - On the grid a critical rung is announced as a low-priority advisory, while a medium rung keeps its priority. So with the low priority switched off, a reading through 20, 15 and 10 % once said nothing. It is now a medium alarm at 10 %.
  - With every priority on, a reading of the panel's own figure speaks at the deepest rung's own
    priority, as before.
- **A reading of the stand-in**
  - A reading of the stand-in can arrive far below a kept figure. Its priority is the highest one switched on among the rungs crossed and the one the pool stands at. This holds with every priority switched on too.
  - On the grid, 20, 15 and 10 % in one reading are a medium alarm at 10 %. The same fall read rung by rung speaks the medium alarm at 15 % and the advisory at 10 %.
- **The log line:** One log line says so where the line is not the deepest rung's own, or where no crossed rung's priority is switched on. Examples: `soc-alarm: 10% is announced with medium priority, a shallower rung's that this reading crossed too …`, `soc-alarm: nothing is announced for 10% — no priority this reading crossed is switched on in Alert Settings`.

**Everything the panel's own figure crosses is crossed (v1.221.0).** The engine keeps two arming maps. One is its own. The other (`panelArmed`) is that of a ladder fed the panel's figure alone, which is what the version before was.

- **What a crossing says:** A rung that the second map crosses at a reading is crossed, whether or not the stand-in crossed it before. The reason is that a crossing says nothing of whether anyone heard it. Announced in quiet hours it is refused. With its priority switched off it is not made. On the grid it is an advisory whose critical waits for the grid to go.
- **What is spoken again:** So what the version before spoke is spoken at the same reading. A level spoken on the Cores' word is spoken once more when the panel itself reads it. It is not repeated if those words are the last message the broadcast played, less than ten minutes before (`SAME_MESSAGE_GAP_MS`, [chapter 10](10-audible-broadcast.md)).
- **The record of each rung:** For each rung `onCross` says which of the two maps crossed it (`own`: the panel's figure did). The record of what is still owed needs this (*Grid-aware priority downgrade* below).

#### 3.4 Coherence guard vs. transient zero (v0.54.4)

The physical-plausibility guard is against a false zero. On an EcoFlow-cloud reconnect the SHP2's `backupIncreInfo` can briefly read 0. Without the guard that ladders the whole 50→2 % cascade (as it did on 2026-06-21 18:12).

An ignored drop is not fired, and the baseline is **not** advanced. So the ladder self-heals the instant a real read returns. A single-tick drop is ignored when **all** of these hold:
```
initialized && lastSoc != null && lastSocAtMs != null
&& nowMs − lastSocAtMs <= SLEW_BASELINE_MAX_AGE_MS   (10 min)
&& lastSoc >= HEALTHY_BASELINE_PCT                    (30 %)
&& lastSoc − soc > MAX_PLAUSIBLE_DROP_PCT             (25, env BATTERY_SOC_MAX_DROP_PCT)
```
The guard **only** fires from a *fresh, healthy* baseline. A real deep discharge reaches 0 from an already-low (< 30 %) baseline, where the guard is inactive and the critical bands must still fire. And a real discharge is gradual, each tick well under the cap.

- **After a gap**
  - After a gap the baseline is stale. A gap is more than ten minutes in which the ladder was fed no figure. Either the add-on was stopped, or there was no pool figure and no Core to read. The `SLEW_BASELINE_MAX_AGE_MS` bound then keeps the guard from trusting that baseline. The first fresh read re-baselines instead of being wrongly rejected.
  - A panel that is dark with its last percent still on show is no such gap, because that percent is fed at every tick. The borne-out fall below covers its return.
- **What it backs up:** The guard is the depth backstop for the rare perfectly coherent zero. The source coherence gate (`ecoflow/project.ts coherentBackupPool`) can't distinguish it from a real empty pool.

Since v1.221.0 this guard does not hold back a reading taken from the pool's stand-in (*SHP2-blind failover* below). `beside` is the panel figure that the stand-in is read beside. The guard is against one false body of the panel.

- **Why the stand-in passes:** The stand-in is a mean of every Core of the pool and has stood for ninety seconds. It is never above the panel's figure, and it can stand far below a figure the panel has kept for hours. When the guard refused it, it went unread for ten more minutes.
- **The baseline stays the panel's**
  - The baseline stays the panel's. With the ladder on the stand-in, the guard judges the kept figure, and takes that for its baseline or not. So the baseline in memory and on file is, reading for reading, that of a ladder fed the panel's figure alone.
  - The reason is the end of an outage. It ends with the panel's reconnect, and that is where the false zero comes. Judged against a stand-in of 24 %, under the healthy floor, a first body of 0 % would have spoken "at 2 percent". The kept 80 % refuses it.
- **Readings the Cores confirm**
  - The Cores can bear out a reading the guard would refuse. It must be no more than `STAND_IN_CONFIRMS_PCT` (5 points) below the figure last taken from them (`taken`). Such a reading is taken at once, and the baseline stays where it was.
  - It is then itself the figure last taken. So a run of such readings is taken, each within five points of the one before. The first reading that the guard does not refuse ends the run, if it is the panel's own figure or the fallback mean.
- **Another house panel:** When the house role moves to another panel, the figure last taken is forgotten. The rungs crossed on the first pool's Cores' word are armed again (`forgetCores`). One pool's Cores bear out nothing of another's and spend none of its rungs.
- **All other readings:** A reading of the panel's own figure, new or kept, and the fallback mean are otherwise guarded as before.

Since v1.225.0 a fall that the panel itself bears out is taken (`LadderFeed.borneOut`, from `DeviceSnapshot.poolRead`). Three different bodies over ninety seconds or more must give the percent. The pool must also have been last read more than ten minutes before the first of them (snapshot chapter, *Grace-hold + slew guard*).

- **The delay before**
  - The age of this guard's baseline is that of the last tick. Through an outage of hours the kept percent is fed at every tick, so the baseline never grows old.
  - Take a pool that had fallen from 80 to 9 % while the panel was not read. The guard refused that fall for ten minutes after the panel's return. That came on top of the ten for which the store still showed 80, and only then was its critical spoken.
  - Such a fall is now the new baseline at once.
- **Still guarded:** One body, a shorter run, and a run over a pool read within the last ten minutes are guarded as before. One single answer between the last reading and the run does not count as a reading, for ten minutes at the most.

#### 3.5 State persistence

The state `{armed: Record<pct,bool>, lastSoc, lastSocAtMs}` is persisted atomically to `battery-soc-alarm.json` (env `BATTERY_SOC_ALARM_PATH`). It is written on any crossing or re-arm, and otherwise on the `BASELINE_PERSIST_THROTTLE_MS` = 5 min throttle.

The throttle keeps the on-disk baseline fresher than `SLEW_BASELINE_MAX_AGE_MS`. So the slew guard stays active across a quick restart (SHP2 reconnects often coincide with add-on restart boundaries).

Since v1.221.0 the file says what is known beside the panel's own figure as well.

- **The ladder's own entries:** `armed`, `lastSoc` and `lastSocAtMs` are those of a ladder fed the panel's figure alone, and are saved when that ladder saves them. So an earlier version, put back, stands where it would have.
- **Entries about the Cores:** `early` lists the rungs crossed on the Cores' word besides. `taken` is the figure last taken from the Cores (*Coherence guard* above).
- **The consumer's entries:** Three entries belong to the consumer (`socLadders.ts`):
  - `downgraded`: the rungs whose own alarm is still owed for the moment the grid goes (*Grid-aware priority downgrade* below).
  - `told`: those of them already spoken once on the Cores' word (the same section).
  - `standIn`: what the ladder holds of the pool's Cores beside a kept panel figure (*SHP2-blind failover* below).
- **When the entries are written**
  - The consumer's entries are written with every save of the engine. So a crossing that disarms a rung and records its advisory is one atomic write. When they change between crossings, the consumer writes them itself with `save()`.
  - Such a change can be a record that the grid-drop pass spoke, marked or dropped. It can also be a stand-in that moved to the other side of a rung, or that is held beside another figure or panel (`holdKey`).
  - Neither a rung crossed on the Cores' word nor `save()` moves the baseline on file. After a restart the guard above is measured from that baseline's age.
  - `save()` writes nothing before the first reading.
- **At a start** a record is taken back only for a rung of the ladder that is disarmed. A stand-in is taken back only beside a complete arming state. A file of an earlier version reads as none of these.
  - Before v1.221.0 the records lived in memory. A pool that crossed 10 % on the grid, then a restart, then a grid drop, said nothing until 8 %.

#### 3.6 On-screen banding helpers (pure, consumed by alerts.ts)

- `activeSocBand(socPct)` returns the lowest threshold the SoC is at or below. That is the single
  on-screen "backup low" band.
- `activeSocBandWithHysteresis(socPct, prevBandPct)` (v1.17.0/F15) adds the ladder's 2 % re-arm margin to the on-screen band. A deeper crossing takes effect immediately. The held band clears/ascends only once SoC climbs *above* `band + 2`.
  - Pure banding had 399 on-screen rises in 30 days vs ~115 real crossings (3.5× churn). They polluted the cleared-history and the auto-silencer's training data.
- `socAlertSeverity(priority)` stamps `{severity, source:'threshold', priority}`, so the web/TUI `priorityOf()` derives the same ISA tier as the audible. It is always `source:'threshold'`: a real measurement, not a learned forecast. An explicit `priority` field carries Medium, rather than faking `source:'learned'`.

#### 3.7 SHP2-blind failover (`socLadders.ts`, v1.8.0/F3)

The ladder normally reads the SHP2 backup-pool %. When `backupBatPercent` is null, the ladder tick (`socLadders.ts`) falls back to `housePoolFallbackSoc(devices, lastKnownRoster)`, a mean of the pool's Cores (the pool *is* those batteries). The 30-day review found two blackouts (42.2 h, 25.8 h) in which the pool crossed 50/40/30/20 % while the ladder sat dark for 17.8–20.8 h.

- **Which Cores are averaged**
  - With one panel the fallback is `homeFleetMeanSoc`. It takes the pool's Cores from the first of these that is known:
    - the live roster;
    - the persisted last-known roster (v1.117.0);
    - every Core that is not on the bench-spare floor, the list of spare units (`benchSpareFloor`). When `BENCH_SPARE_SNS` is set, it replaces the built-in `SPARE_DPU_SNS` list; it does not add to it (v1.191.0).
  - On a two-panel plant it is the mean of the house panel's own Cores only (v1.185.0).
  - It returns null only when no Core is reporting. `update(null)` then safely does nothing, and the reserve-blind warning and the offline alerts are the signal.
- **Outages with a kept percent**
  - The field is not null in every outage. The store keeps a panel's last projection in three cases:
    - while the panel is listed offline (an offline device is asked for no quota);
    - while its quota fails;
    - while the cloud replays one body.
  - Until v1.221.0 the ladder went on being fed that kept percent. With a panel dark at 80 % and its Cores falling through 40, 30 and 20 %, no rung sounded.
- **When the percent is gone:** This happens in two cases only:
  - after a restart, because the add-on starts with no projection of a panel it has not read;
  - when bodies come without a usable pool figure for longer than the store's three-minute grace hold (`BACKUP_POOL_GRACE_HOLD_MS`). A figure is not usable if it is missing, or if the percent stands more than five points from the body's own remaining energy over capacity (`coherentBackupPool`).

**The stand-in beside a kept figure (`ladderFeed.ts`, v1.221.0).** The stand-in is the mean of the pool's Cores as their own streams report them. While a panel's pool figure is only kept, `ladderFeed` feeds its ladder the lower of that figure and the stand-in. The rule is the same for the house panel's ladder and every other panel's. Each uses its own figure and Cores:

- *Kept.* The store stamps the percent it shows with the arrival of the body that brought it (`DeviceSnapshot.poolRead`, [chapter 2.1](02-1-cloud-protocol-and-snapshot.md)).
  - **What leaves the stamp alone:** The stamp does not move for any of these:
    - a replayed body;
    - an old body served again after others (the last 64 answers are kept, each with the time it first arrived);
    - a failed quota;
    - a change of the online flag;
    - a body over which the store shows the figure it holds.
  - **From when it is kept**
    - A figure counts as kept in any of these cases:
      - `LADDER_PANEL_KEPT_MS` (10 min) have passed since the stamp.
      - This process has no stamp for it, because the figure is of before the restart (`panelPoolFigureKept`).
      - Since v1.225.0: the cloud has begun to serve an older body after it (`DeviceSnapshot.shownBodySinceMs`). The store then keeps the newer figure on show.
    - Until then the panel's figure is read alone, so a few missed polls change nothing. A stamp ahead of the host clock (the clock was set back) reads as not kept. The figure is then read alone, as before this version.
- *The stand-in* is the mean of every Core of the pool's roster (`poolCoresMeanNow`), each at the percent its own MQTT stream last carried (`coreStreamPercent`, `DeviceSnapshot.stream`).
  - **When a Core counts:** All of these must hold:
    - The Core is listed online.
    - A message in the present unbroken run of its stream carried the unit percent, and something bore that percent out (next item).
    - That run has not been silent for more than `SHP2_READBACK_STALE_MS` (5 min), and no stamp lies ahead of the clock.
    - The Core's projection, which REST bodies also write, shows the same percent within `CORE_PERCENT_AGREE_PCT` (1 point).
  - **What bears a percent out**
    - One of four things bears a percent out (`coreStream.ts`):
      - It stands no more than `STREAM_STEP_PCT` (2 points) from the percent last taken in the run.
      - It stands within a point of what the Core showed just before.
      - It stands no more than two points from what the percent message before it carried. The stream has then said it twice.
      - A later REST body shows it within a point.
    - Until then the Core is not read at all, because its newest word differs from the percent last taken. The percent last taken counts again once a REST body with new content shows it: the odd message was then the wrong one. A body served again proves nothing of the kind.
  - **One wrong message** moves a Core by two points at the most, and the mean of three equal Cores by two thirds of a point. In a pool of one Core it moves the whole figure. There it can have a level announced two points early, or one just announced said once more, as one wrong body of the panel can.
  - **REST bodies alone** never make a Core count. The cloud can serve a body again, and such a body cannot be told from a reading.
  - **Whose Cores are read**
    - The roster is the panel's own:
      - **House pool:** `housePoolRoster` gives the live connected sources, else the remembered roster. On a plant with several panels it is the house panel's own.
      - **Another panel:** `panelRoster` gives that panel's Cores.
    - With no roster known, no stand-in is read. The fallback above would then average every Core that is not a bench spare.
    - No mean is read if a single Core of the roster is not read in this way. None is read either if a Core of the roster belongs to another panel, by what that panel lists now or listed last.
  - **Panels with empty slots:** If another panel's last body says that its slots are empty, that panel has no Cores (`coresOfOther`). This holds however old the body is, because it is newer than what the panel listed before. It does not hold while the cloud is serving an old body of that panel again.
- *Weighed as the panel weighs it.* Each Core counts by the full capacity that the panel's last body gives its slot.
  - **When the mean is read:** Only if that body gives every Core of the roster a capacity. These must also add up to the capacity of the pool its percent is of, within `POOL_OUT_CAP_TOLERANCE_WH` (1,024 Wh). A panel can list a Core as connected and still leave it out of its pool. Its percent is then that of the other Cores alone.
  - **Rounding:** The mean is rounded to a whole percent as the panel rounds its own (`standInPercent`); a half goes down.
- *Ninety seconds.* The stand-in is the highest value that the complete mean had at any moment of the last `STAND_IN_CONFIRM_MS` (90 s). So one low reading among true ones drives no rung.
  - **When it exists:** Only once all Cores have been read for that long without a break (`watchStandIn`, `confirmedStandIn`).
  - **No extra wait:** The Cores are watched while the panel still reports, so the ninety seconds are already over when the figure is first only kept.
- *Held for thirty minutes, beside its own panel.* Between complete readings the ladder holds the last stand-in (`LadderStandIn`), saved in the ladder's state file (*State persistence* above).
  - **What is held:** The ladder holds the percent, the time it was read, the panel figure it is held beside, and the panel whose Cores it is the mean of.
  - **Why it is held:** Going back up to the panel's older figure re-armed the rungs between the two. They were spoken again when the Cores were next read.
  - **A higher reading:** If a complete reading stands above the held stand-in, the stand-in follows it on the same tick (`standInSeenNow`). It goes down only once the lower value has stood, and up at once.
  - **When it is dropped**
    - The panel's own figure is read from a new body.
    - The stand-in is older than the body that brought the figure now shown.
    - `STAND_IN_HOLD_MS` (30 min) have passed since the last tick that read a mean which had stood its ninety seconds, or one above the stand-in.
    - The ladder now reads another panel's figure (the house role moved).
    - The stand-in was restored from the file, and the panel no longer shows the percent it was held beside.
  - **With the cloud out:** With the whole cloud out, nothing ticks a ladder. Whoever asks what it reads is answered by the clock (`feedAsOf`). A stand-in that no tick has renewed for thirty minutes is not reported as held, and no grid verdict is taken on it.
- *No pool figure.* With `backupBatPercent` null the feed is the fallback above, unchanged, and so is the grid verdict that judges it. A held stand-in waits through such ticks for the figure it stands beside. It is dropped only if the fallback mean stands `REARM_MARGIN_PCT` or more above it.

The fed figure is never above the panel's own. Besides, the engine crosses every rung that the panel's figure alone would cross (*Crossing detection* above).

- **When a rung is spoken**
  - Beside a kept figure, a rung is spoken at the same tick as before this version or sooner, never later. What the kept figure owes is still spoken on it. There are two such cases:
    - **A refused drop:** The engine was refusing a drop as implausible when the outage began. It accepts the drop once its ten-minute guard has run out.
    - **An advisory turned critical:** A rung was already spoken as an advisory. Its critical form is spoken when the grid drops.
- **The reserve floor:** While the Cores stand in, the grid verdict judges the reserve floor by their percent as well as by the kept one (*Staleness fail-safe* below).
- **With no Core heard:** If no Core is heard on its own stream and nothing is held of an earlier reading, the feed is the kept figure on every tick, as before. So it is on every plant with no Core reporting.

The limits of the rule:

- During an outage the ladder cannot follow the pool back up, because it is never fed more than the kept figure. A rung re-arms two points above its level. So a rung at or above the kept figure, or less than two points under it, re-arms only when the panel reports.
- A level spoken on the Cores' word is spoken once more when the panel reads it. So it is when the panel answers without a pool figure and the fallback mean is read in its place. It is also spoken once more each time a hold has run out and the Cores are next read under it.
  - **After a far fall:** The panel may come back more than 25 points under the percent it last showed. The guard above then keeps the figure from the panel's own map for ten minutes, and the level is spoken after that. Since v1.225.0 the wait is shorter if three different bodies over ninety seconds bear the fall out. The pool must then not have been read for more than ten minutes.
  - **Borne out by the Cores:** That first reading is then taken at once, and a rung it crosses is spoken then as well.
- A held stand-in can stand below the pool, for thirty minutes at most. That is so if a Core goes unheard while the pool recharges. `reserve-alarm-blind` then says that the ladder is holding it, with its age ([chapter 8.1](08-1-alerts.md)).
- No stand-in is read while a Core's stream is not heard, however good its REST bodies are.
  - **Other cases without one:**
    - The outage began with a slot out of the panel's pool, or with a last body that gives a slot no capacity.
    - After a restart with the panel offline, until ninety seconds after the panel's first body.
    - Another panel that does not report listed a Core of this pool in its last body.
  - **What is read instead:** As before this version, the ladder reads the kept figure. After such a restart, if the panel shows none, it at once reads the mean of the Cores listed online. What the file holds waits beside that mean, unless the mean stands two points or more above it.
- The cloud can serve one old body of a Core while its stream goes on. Such a Core is read only from a percent message to the next poll, because the old body then shows another percent.
  - **Effect on the mean:** No complete mean stands ninety seconds while the pool moves. So the ladder follows such a pool up and not down.
  - **After thirty minutes:** It holds until then, and after that it reads the panel's last figure. The log and the card say so.
- Two showings of a Core's percent that agree are believed. So a wrong percent is a reading if both stream and REST body carry it, or if the stream sends it twice.
- A false body of the panel is believed if it lies within five points of the figure last taken from the Cores. With the Cores last read at 5 % or less, one body of 0 % speaks the 2 % rung.
- With the panel dark, often nothing at all is heard of the grid, since the panel can be its only source. A rung of 10 % or below crossed on the Cores' word is then announced as critical, whether the grid is there or not. The ladder does so wherever it knows nothing of the grid. Before this version it said nothing until the panel came back.
- The panel's upload mark tells an old body from a new one ([chapter 2](02-1-cloud-protocol-and-snapshot.md), *Cloud shadows and the sticky clocks*). It does not help where the answers carry none, or for the first answer after a restart that found no `shadow-witness.json`. An old body of a grid loss that is over is then taken at its word, and a critical still owed is announced with the grid there.
- An announcement on the Cores' word goes through the same broadcast as every other. While no speaker answers, that keeps one refused announcement for another try ([chapter 10](10-audible-broadcast.md)).
  - **What can be displaced:** One of these can take the place of another alarm's waiting line, or keep it from a later one, the ladder's own next level included.
  - **Example:** During a restart of Home Assistant the speakers were away for three and a half minutes. A 10 % read on the Cores was heard five minutes late. The 8 % that the panel itself read in between was not heard.

The on-screen `backup-soc` band and its push stay on the panel's figure. If an announcement on the Cores' word is refused, the log says so (`… — this is the Cores' reading: the battery card and its push read the panel's own figure`).

- **Log: stand-in read or held**
  - One log line marks each change of what a ladder reads beside a kept figure.
  - It reads `soc-ladder: <panel>: its pool figure (…) was read 10 min ago or longer, or before the add-on started, or before the older bodies the cloud serves — its SoC ladder reads the mean of its Cores (…), which is lower`.
  - Or it reads `… holds the mean of its Cores read <n> min ago (…), which is lower`. Another form is `… no newer mean of its Cores has stood for 90 s — its SoC ladder still holds the one read <n> min ago (…) …`.
  - Another is `… its SoC ladder reads the mean of its Cores again (…) …`.
- **Log: other readings**
  - A further form of the log line is `… the mean of its Cores (…) is not below the panel's last figure (…) — its SoC ladder reads that figure`.
  - It can also be `… no mean of its Cores from the last 30 min is held — its SoC ladder reads the panel's last figure (…)`.
  - It can be `… the panel shows no pool figure now — its SoC ladder reads the mean of its Cores listed online (…)`, or `… reads nothing`. At the end it is `… its SoC ladder reads the panel's own figure alone again (…)`.
  - Each line says what the ladder reads, and gives no more of the reason than the rule knows. A
    plant with no Core heard writes none of these lines.

**v1.92.0 — pool membership comes from the SHP2's own connected-source roster, not from the static `SPARE_DPU_SNS` list in the code.**

- **How membership is resolved:** `isHomePoolDpu(sn, connectedOrDevices)` returns `connected.has(sn)` when the roster is known. It falls back only when the roster is empty, that is when the panel itself is cloud-dark:
  - **First** to the last-known roster (since v1.117.0).
  - **Then** to "not on the bench-spare floor". That floor was the spare list in the code; since v1.191.0 it is `BENCH_SPARE_SNS` when set. This step errs toward *including* a device.
- **The incident behind it**
  - A physical reconfiguration moved a bench unit on the static list onto a panel slot and a home Core off it. The list then said the opposite.
  - The filter, which knew only the list, averaged the bench unit and dropped a live pool member. A bench unit charges independently, so the reported mean could not fall below `benchSoc / 3`.
  - With the bench unit measured at 63 %, the fallback could not read below 21 %. So the 15/10/8/4/2 % rungs, every critical one among them, were unreachable in exactly the SHP2-blind window the fallback exists for.
- **Guards:** Mutation tests prove that each guard is needed (`scripts/mutate-pool-membership.mjs`, 6/6). One of them reproduces the shipped defect verbatim.
- **Second use:** The same function now chooses the devices for the automatic audit after a reconnect (§12e). That audit had exempted a live home Core while watching a bench unit.

#### 3.8 Boot gate (`socLadders.ts`, v1.187.22)

Until the first poll has settled, a tick reads a partial device map. The device list has landed, but only the devices that already answered carry a projection. The first poll has settled, and the store is hydrated, once every listed-online device was asked for its quota (`SnapshotStore.firstPollSettledAt`).

- **The reboot of 2026-10-12:** After this host reboot the first tick carried no panel pool % and only one of the three roster Cores. The fallback mean (§3.7) read 49 % against a real 52 %, and the armed 50 % rung was spoken. The real crossing was spoken again twenty minutes later.
- **What the gate holds**
  - The ladders are a dedicated audible path (`broadcast.announce`) that does not pass the broadcast's boot holds, so they now gate themselves (`socLadderBootGate`). Three things are fed only once the first poll has settled: the house ladder, every other panel's ladder and the grid-drop re-escalation (§4.5). Once open, the gate stays open.
  - The wait is bounded by `BOOT_HYDRATION_MAX_MS` from the start, the same bound as the alert monitor's. The default is 30 s (`ALERT_BOOT_HYDRATION_MAX_MS`; `0` disables the wait). Past the bound the ladders are fed the data that exists, exactly as before. So a cloud outage at boot never holds a real alarm for good.
- **When it opens:** The `hydrated` event and the bound each run a tick. So the first hydrated value is evaluated at once, not on the next change. The live roster is still noted on a withheld tick.
- **Log lines:** One log line is written when the gate first withholds a tick, and another when it opens:
  - **Withheld:** `soc-ladder: withholding the SoC ladders until the first poll settles …`, with what the house pool, or its fallback, reads.
  - **Opened by the poll:** `soc-ladder: the first poll settled <n> ms after start …`.
  - **Opened by the bound:** a WARNING, `no complete poll within <n> s of start …`.

---

### 4. Grid backstop resolver — `gridState.ts`

#### 4.1 What it does + why

The resolver was built (v0.23.0) on the premise that the SHP2 cloud telemetry exposes no grid-presence field. Two signals remained. One was grid *import* in watts, which is zero whenever PV or the battery covers the load, even with live mains. The other was a Home Assistant entity from the operator, corroborated by live import.

- **The panel's own flag:** v0.89.0 found the panel's own flag (`pd303_mc.masterIncreInfo.gridSta`; only the value 1 means Grid OK). When it reads Grid OK, it is one more sign that the grid is there. Since v1.178.0 it vetoes a declared grid when it does not (4.2).
- **The question it answers:** `resolveGridBackstop` answers one question for the floor, runway and SoC alarms: **is the grid backstopping the home right now?** If it is, a pool that reaches its reserve floor merely transfers to mains, which is a non-event. If not, the home risks a local outage, which is an emergency.

#### 4.2 Signals combined (`resolveGridBackstop`)

| Signal | Function | Threshold |
| --- | --- | --- |
| DPU AC-in import | `computeGridImportWatts` | `GRID_IMPORT_WATTS` = 5 W. Counts **only** SHP2 source SNs, and **0 if they are unknown**: a wall-charging spare must not pass for house grid. A Core's content-change clock (`contentChangedAtMs`, v1.181.0; `lastTelemetryAtMs` in v1.179.0) must be within `SHP2_READBACK_STALE_MS`. The sources of any panel freshly reporting no grid are dropped (v1.181.0, per panel since v1.185.0) |
| SHP2 main-line grid | `computeHomeGridWatts` (`wattInfo.gridWatt`) | `HOME_GRID_IMPORT_WATTS` = 25 W. **0 unless the readback is fresh** (`shp2ReadbackFresh`, v1.179.0): a frozen sample must not fabricate presence. Before v1.179.0 only an offline or shadowed panel gave 0 |
| SHP2 own grid flag | `computeShp2GridConnected` (`pd303_mc.masterIncreInfo.gridSta`, value-1-only) | true = Grid OK, false = islanded, null = unknown. **Null unless the readback is fresh** (`shp2ReadbackFresh`, v1.179.0): the panel is online, a REST quota came within `SHP2_READBACK_STALE_MS` = 5 min, and the panel is not shadowed. Before v1.179.0 online and not shadowed was enough. Gaps between charge bursts do not disturb it |
| HA entity | `interpretGridEntity(GRID_PRESENCE_ENTITY)` | on/true/home/… means present. A numeric voltage >50 means present. unavailable/unknown gives null |
| Standing declaration | `GRID_AVAILABLE=true` | Coarse fallback when no entity configured |

Derived flags:
```
importLive = importWatts ≥ 5 OR homeGridWatts ≥ 25          # positive, unambiguous
declaredRaw = entity configured ? (entityPresent === true) : gridAvailableFallback
declared    = declaredRaw AND NOT gridMeasuredAbsent   # v1.178.0 veto: ANY panel's LAST not-OK reading (panelVetoes; v1.185.0 all panels by identity; a reading at or before a v1.184.0 operator clear does not count), or the persisted reading when no panel device exists (v1.180.0)
present     = importLive OR declared OR shp2GridConnected===true
```

**Measured-absent veto (v1.178.0).** A declaration is an operator's statement. A panel reading other
than "Grid OK" is a measurement, and it now outranks the declaration everywhere, not only at the
reserve floor.

- **The codes:** Only the value 1 of `gridSta` is "Grid OK". 0 means that the grid was not detected.
  2 means that it is out of spec, and the panel islands onto the batteries. An undocumented code is
  not "Grid OK" either.

- **Before the veto:** A toggle left ON through a surprise outage kept the resolver `backstopping`
  until the pool neared the floor. The runway audible was gated silent,
  `runway_projection_islanded_only` read ON and `off_grid` OFF. The hours of warning in which to
  shed load or start a generator were lost.

The veto reads the panel's **last** reading (`projection.gridConnected`). If the latest reply
omitted the `pd303_mc` subtree, it falls back to `lastGridReading`, the last REST reply that carried
`gridSta`. It does not read `shp2GridConnected`, which counts only while the panel is online.

- **What clears it:** The veto clears on evidence, never on silence. Evidence is a newer reading of
  Grid OK, or the operator's "Grid is back — clear" while the panel is not being read ("Surviving a
  restart" below). Measured flow (`importLive`) proves the grid while it flows, whatever `gridSta`
  says, but does not clear the veto.
- **While the panel is silent:** The last not-OK reading keeps vetoing, across an add-on restart too
  (v1.180.0, "Surviving a restart" below). So it is for a panel that is offline, cloud-shadowed
  (`contentStaleSinceMs`), unrefreshed or just reconnected, and for replies without `gridSta`.
- **Lifting it on silence**
  - Four ways of lifting the veto on silence were tried, and each republished "grid present" in the
    middle of an outage:
    - on a cloud-replay shadow latch (2–4 a day on the reference plant, up to 16 min);
    - on a cloud-offline panel (an outage that also takes the ISP down);
    - on the wall-clock age of an unrefreshed reading;
    - on a 6 s `/status` blip.
  - Each one dropped `off_grid` and gated the runway audible again. Each also dropped
    `load_shed_recommended`, so automations could restore shed loads.
- **The accepted cost:** If the grid returns while the panel is dark, a stale "no grid" remains.
  That gives an early alarm, the accepted direction.
- **Fields that assert nothing:** A field the panel never reported (no reply ever carried `gridSta`)
  vetoes nothing. For the presence term the opposite value asserts nothing: a stale "1" (see
  Presence freshness, below).
- **The reason text:** The resolver's reason names the code the panel reported. It also says when
  that is only a last reading: the panel is offline, its data is replayed, or the latest reply came
  without `gridSta`. Example: "grid declared present but the SHP2 reports grid not detected
  (gridSta=0) (last reading; panel offline) — not backstopping".

**Presence freshness (v1.179.0).** Before this version `computeShp2GridConnected` returned the
panel's flag whenever the panel was online and not shadowed. It did not look at the reading's age.

- **How it went stale**
  - A stale "Grid OK" asserted presence, the direction in which an alarm is missed. This came about
    in two ways:
    - An OFFLINE→ONLINE `/status` flip shows the sample from before the offline time again, before
      any quota lands (`setDeviceOnline` never touches the projection or `lastQuotaAtMs`).
    - A quota fetch that keeps failing while the panel stays listed online left the old sample
      standing indefinitely.
  - Either made `present` and `gridStaBackstop` true with no grid. The runway audible was gated, SoC
    crossings were spoken as "drawing from grid power", `off_grid` was OFF and `shp2_grid_connected`
    ON.
- **What the flag needs now:** The flag needs `shp2ReadbackFresh`, the shared gate and window of the night-charge readbacks. Since v1.225.0 it also refuses a body that first came longer ago than the window and is on show because the cloud goes back to old ones ([chapter 2.1](02-1-cloud-protocol-and-snapshot.md)). Before that every poll was answered, and an import of an hour ago counted as live.
- **Measured flow**
  - The measured-flow terms had the same hole with a stronger effect, since `importLive` is exempt
    from both floor guards. A `gridWatt` frozen in the middle of a charge (7–8 kW at the floor)
    muted an at-floor outage outright.
  - `computeHomeGridWatts` takes the same gate, and `computeGridImportWatts` counts a Core only while
    its content is fresh within the same window.
  - Since v1.181.0 a Core's content is fresh by the content-CHANGE clock `contentChangedAtMs`. It
    moves only when `dpuContentWitness` differs (power and pack flows, SoC, battery volts/amps). The
    reason: a REST 200 that replays a cached body still advances `lastTelemetryAtMs`.
  - A fresh panel reading of no grid sets Core import to zero outright, since the Cores draw grid
    only through the panel.
- **Poll cadence and timeouts**
  - Quotas arrive every ~60 s, so the gaps between charge bursts are bridged as before.
  - The window assumes that this cadence holds. undici's default request timeouts (300 s, equal to
    the window) would let a single hung read hold the serial poll loop past it. That is a risk, not
    an observed incident: the one 540 s `/device/list` gap in the log was a connect-timeout outage
    on the normal cadence.
  - EcoFlow READS carry `ECOFLOW_REST_TIMEOUT_MS` = 30 s, so a hang is an ordinary poll failure.
- **Writes keep the defaults:** WRITES (`PUT`, `sendCommand`) keep undici's defaults, because a slow
  reply may still mean that the command landed. A reserve revert failed at 30 s and re-sent three
  times would escalate to a spoken "reserve stuck" critical with the panel already restored.
- **A short status blip:** A 6 s `/status` blip does not drop a reading that is still fresh.
  Dropping it would remove the gridSta backstop at the floor between charge bursts: the false
  critical this term exists to prevent.
- **Residual, cost and veto**
  - **Residual:** A "1" from before the outage can still assert presence until the next successful
    quota, at most `SHP2_READBACK_STALE_MS` after the last good one. This holds whether the panel
    went dark or its polls began failing as the outage began. The at-floor pool-discharge guard
    still applies.
  - **Cost on a healthy grid:** A REST outage of more than 5 minutes at the floor during a grid
    charge withdraws the gridSta backstop. The floor alarm then speaks, because nothing can vouch
    for the grid.
  - **The declared-grid veto** is unaffected: it reads the last reading, however stale.

`presenceUnknown` (v1.179.0) is true when `present` is false only because nothing can be heard: no
veto reading, no fresh not-OK reading and no usable entity reading off. The night-charge actuator
and force-charge then receive `gridPresent: null`, not false. Both treat null as "do nothing". So a
stale panel no longer ends a night's buy or switches force-charge OFF on no evidence.

`staleWord` (v1.225.0) is true when `present` is false on a stale word alone. All that reports the
grid absent is then the last word of a panel that is not being read now (no fresh readback).

- **How it comes about:** One of these has happened:
  - The panel fell silent on that word.
  - The word is from before a restart.
  - The word is the "grid not detected" of a power cut that took the internet along. When both are
    back, the cloud goes on answering with it, for up to 13 minutes on record.
- **The night charge** gets `gridPresent: null` then as well. Before, such an answer ended the night
  for good although the grid was there. The reserve was written back, and force-charge was switched
  OFF or never came ON.
- **A loss that is read**
  - A loss that is read ends the night at once, as ever. So does the last word of a panel that is
    being read but says nothing of the grid any more.
  - An end that has begun goes on (`revertGridLossAbort` on the night's record). The restore of the
    reserve may not get out, because the cut has taken the way out too. It is then retried until it
    is written or the grid reads present.

`okUndisputed` (v1.226.0) is true when the panel says Grid OK on an answer that is a fresh readback
now, and nothing else read here is against it. The word itself must have been sent no more than five
minutes ago (`gridWordAtMs`, [chapter 2.1](02-1-cloud-protocol-and-snapshot.md)), because the rest
of an answer can be younger than it.

- **Evidence that would stand against it:**
  - A panel's last word is an absent grid (the declared-grid veto).
  - A usable presence entity reads off.
  - The Cores measure a drain (`coresMeasureDrain`, below).
- **What it says:** It says that the grid is there in a reading without a measured import, never
  that the grid carries the house (`backstopping`). It is false for a panel that is not being read.
- **Its limit:** If a panel says Grid OK with the grid gone and no Core reports, only the falling
  pool tells.
- **Who reads it:** Only the reserve alarm, and only under a reserve this add-on raised
  ([chapter 12](12-configuration-deployment-security.md)).

`goneNow` (v1.228.0) is the other side of `okUndisputed`: `present` is false, and something reports
the grid absent as of now.

- **What reports it absent:** One of two things:
  - a usable presence entity that reads off;
  - the house panel, to which every charge is written, while it is being read. Its "no grid" must
    have been sent in the last 25 minutes (`GRID_GONE_WORD_MS`) by `gridWordAtMs`. This also counts
    when the latest answer leaves the word out (`gridWordRead`).
- **Why a word's age counts**
  - The pool and the watts of an answer can move on beside a word of an outage that is over. The age
    limit lies between two figures. The lower one is how long the panel's message with the word
    stands still: half of the time it is more than five minutes, and it can be longer
    ([chapter 2.1](02-1-cloud-protocol-and-snapshot.md)).
  - The upper one is the half an hour by which a charge may start late. A raise that waits on a word
    which only stands still therefore goes all the same. The exception is a word sent later than
    five minutes after the window's opening.
- **Who reads it:** The raise of a reserve reads it ([chapter 15.2](15-2-night-charge-writes.md)),
  because an old word would have held the raise back all night. The reason given for a charge that
  did not start reads it too. What ends a running charge asks for no age, as before.

`knownGone` (v1.221.0) tells apart the two reasons for which `backstopping` can be false: the grid
is known to be gone, or that is only the safe answer.

- **Nothing reports the grid present**
  - It is true when the grid is known not to carry the pool: nothing reports it present and
    something reports it absent. That something is a panel's last reading not Grid OK, a fresh
    not-OK reading, or a usable entity reading off.
  - A body of the panel that the cloud has served again after a newer one (`bodyOlder`,
    [chapter 2.1](02-1-cloud-protocol-and-snapshot.md)) is not enough by itself. Since v1.225.0 such
    a body is on show only if there is no newer one to show, as a rule after a restart.
  - Such a body says what the panel saw then, in a grid loss that may be over. It vetoes a declared
    grid as before, but `oldWord` is true and nothing is known of the grid now.
- **The Cores measure a drain**
  - It is also true when all of these hold:
    - The pool is known to stand at or under its reserve now.
    - No fresh reading of the panel says Grid OK.
    - The Cores measure a drain (`coresMeasureDrain`).
  - The Cores counted are those of the panels' rosters whose own stream has sent the power of every
    one of their packs within `DRAIN_STREAM_FRESH_MS` (150 s). Together they must give more than
    `SLOT_UNMETERED_DRAW_W` (100 W) for each Core counted. A Core draws 65 to 85 W from its packs
    for itself.
  - If two or more Cores are heard, at least two must give that much each. The three Cores did so in
    98.8 % of 24,132 recorded minutes in which they carried the house, and in 99.6 % at 30 % and
    below.
- **Where the pool stands now**
  - The ladder says where the pool stands now (`atMostPct`, from `poolAtMostPct` in
    `ladderFeed.ts`). While the ladder reads the panel's own figure, that figure counts.
  - Otherwise the mean of the Cores counts, which the ladder reads or holds beside the kept figure,
    plus one point (`CORES_MEAN_SLACK_PCT`). Over 70,171 recorded minutes the two stood within one
    point of each other in 99.9 %.
  - Either counts only if its reading is no older than those of the drain may be
    (`POOL_LEVEL_NOW_MS`, 150 s). An older percent says nothing of now.
- **Why an older percent misleads**
  - **With the percent the panel kept:** A pool was restarted at 8 %, and its panel stayed dark from
    then on. The next evening the pool stood at 43 %, but by the kept percent it was still at its
    reserve. That evening's ordinary discharge counted as a grid gone, and a critical for 8 % was
    spoken.
  - **With a percent of five minutes before,** the same was said at sunrise. The cloud's copy of the
    panel stood still at 10 % while the sun lifted the pool to 11 % and the panel gave the house
    back to it.
  - With neither percent, and if the panel shows no figure at all, a drain says nothing.
- **The reserve without slack:** The reserve is taken without the slack of the floor test
  (`atReserve`). Between the reserve and the slack above it, the panel has not handed the house over
  yet. The pool goes on giving there with the grid present, as every evening.
- **What is no drain**
  - What one Core of several gives to its own sockets, or to another Core that it charges, is no
    drain of the pool.
  - If only one Core is heard, or the pool has only one, such a load cannot be told from the house.
    At the reserve it can then pass for a grid gone while the grid carries the house.
  - The polled pack power is not read, because the cloud's REST body goes on giving each pack's last non-zero reading
    after a handover to the grid.
- **Where nothing is heard**
  - `knownGone` is false when "not backstopping" is only the safe answer to nothing heard. There are
    two cases:
    - The panel is dark.
    - The pool stands at its floor with no import measured, and a drain can be neither seen nor
      ruled out.
  - The second case arises in the first poll after every start of the add-on, and all the time if no
    Core reports.
  - `knownGone` can be true beside `presenceUnknown`: no source says a word of the grid, and the
    Cores measure the drain at the reserve.
- **Who reads it:** Only the SoC ladders, for a critical still owed from before (*Grid-aware
  priority downgrade* below). Every other reader goes by `backstopping`.

`panelFresh` (v1.179.0) is the server's `shp2ReadbackFresh` verdict on the panel (null with no
panel). The Energy flow card treats `panelFresh === false` as frozen, like an offline or shadowed
panel. The server has already zeroed that panel's grid reading, and a clock in the browser would
bring clock differences back.

**Surviving a restart (v1.180.0).** The last not-OK reading is saved per panel serial in
`grid-reading.json` next to the database.
- **Path:** `GRID_READING_PATH` overrides it. Saving is off by default outside the add-on, so test
  processes never share a file.
- **When it is written:** Only when the reading changes. The entry is deleted the moment the panel
  reports Grid OK, and the file never holds a Grid OK reading.
- **How it is written:** The write is atomic (temp file + rename). A failed write is logged once and
  retried on every later panel reading.

The store loads the file when it is constructed. Two restart cases then keep the veto:
- **The cloud is reachable but the panel is dark.** On first sight `setDeviceList` puts the reading
  back on the panel as `lastGridReading`, logged once. A panel listed offline is never polled, so it
  has no projection, and nothing else would restore the reading. The resolver finds such a panel by
  product identity.
- **The cloud itself is unreachable** (an outage that also takes the internet down). No
  `/device/list` succeeds, `setDeviceList` never runs, and there is no panel device at all.
  `SnapshotStore.persistedGridAbsent()` then hands the reading to `liveGridBackstop`
  (`GridBackstopInput.persistedGridAbsent`, registered in `index.ts`).

The hand-over is per serial and needs evidence:
- **Until its own panel appears in a list**, a saved reading is served from the file. From then on
  it lives on the panel's device.
- **A list that comes back empty or without the panel** is a cloud-side glitch, not evidence
  (v1.145.0). It leaves the reading standing.
- **Three lists in a row that show a different panel and not this one** (`PANEL_ABSENT_LISTS`,
  v1.185.0) are evidence that the old panel was replaced or removed. They delete its entry. A stale
  reading then cannot veto a later restart made while the cloud is unreachable.

Before v1.180.0 a restart (watchdog, host reboot, update) during an outage, with the toggle ON and
the panel cloud-dark, brought "grid present" back for as long as the panel stayed dark.

- **No age limit:** There is none, because the veto clears on evidence, not silence. The cost is a
  stale "no grid" after a long dark period in which the grid returned.
- **How it clears:** It clears when the panel first reports. While the panel stays dark, the
  dashboard's "Grid is back — clear" (v1.184.0, `POST /api/grid-veto/clear`) sets it aside until the
  panel's next reading. The reason marks such a reading in one of three ways:
  - "(last reading from before a restart; panel offline)"
  - "(…; nothing since)"
  - "(…; the device list is unreachable)"
- **Grid state at boot:** A saved reading never feeds presence, which still needs a fresh readback.
  With nothing saved, the grid-state fields at boot follow the declaration as before: the operator's
  statement is then the best information. Without it `off_grid` would stay unknown for the whole of
  a long cloud outage.

#### 4.3 The `backstopping` decision (stricter than `present`)

`backstopping` means that it is safe to downgrade the floor to an advisory. It requires the grid to actually be **carrying** the load. Two guards that act only at the floor distrust a merely declared grid:

- **`poolDischargingAtFloor`** — `poolDischarging && atReserveFloor`. `poolDischarging = (aggregateFleetFlow.fleetBatteryNet > POOL_DISCHARGE_WATTS=50) OR !homeCoreCoverage.complete`.
  - **A drain at the floor:** At the reserve floor a present grid must have taken the house over, and the pool must stop draining. If it keeps draining, the declared grid isn't really there. The same is assumed if the roster is incomplete, because a drain is then unobservable (v1.3.0 coverage gate): "we can PROVE discharge from a partial sum but never DISPROVE it".
  - **The old power check:** The old `chargeWattPower < −50` check could never fire. That field is a non-negative configured charge *limit*, ~7.2 kW per connected battery, even when idle.
  - **Cores on a frozen meter**
    - The coverage is judged with the resolver's clock (v1.188.1). A Core listed online on a frozen meter does not count as reporting. The backup timers, the energy bridge and the Battery Net sensor read it so too.
    - A meter is frozen when its content has not changed for `SHP2_READBACK_STALE_MS`. This happens when a quota keeps failing, when the cloud replays a cached body, and in the first list cycle after an online flip.
    - Before v1.188.1 the held pack net of 0 W read as "every Core reporting, not draining". At the floor, with gridSta = Grid OK and that Core's slot delivering 1.1 kW, the guard backstopped. The SoC-ladder and runway alarms were downgraded. The same Cores offline kept them critical.
- **`floorWithoutFlow`** — `atReserveFloor && importWatts==0 && homeGridWatts==0`. A stale "grid available" toggle with no measured flow must not mute a real at-floor outage.
- **`atReserveFloor` has a slack that you can set** (v1.74.0). `GRID_FLOOR_SLACK_PCT` sets how many
  points above the reserve the pool counts as "at the floor" (one exception, 4.4). Lighting
  austerity can pre-arm from the same point.
  - **Values:** The default is 1.5, clamped to 0–10. A blank or garbage value falls back to 1.5
    (`floorSlackPct()`, tested against the `Number("")===0` trap). 0 arms only at the reserve
    itself.
  - **The trade-off:** At a typical evening drain (~7 %/h) each point gives ≈9 min of pre-arm
    warning. The option description explains the trade-off (en+es).

```
gridStaBackstop = shp2GridConnected===true && !poolDischargingAtFloor   # exempt from floorWithoutFlow (live device signal)
backstopping    = importLive
               OR gridStaBackstop
               OR (declared && !poolDischargingAtFloor && !floorWithoutFlow)
```
Away from the floor, a declared grid without measured flow remains a valid backstop: it is available and not yet needed. Otherwise a self-consumption home would get a needless alarm every evening.

#### 4.4 Staleness fail-safe (`liveGridBackstop`)

`liveGridBackstop(devices)` reads the environment options and the cache of Home Assistant states.

- **Home Assistant unreachable:** A configured grid entity older than `GRID_ENTITY_MAX_AGE_MS` = 120 s is treated as **UNKNOWN, not its frozen value**. The age is `getCacheAgeMs`, counted since the last *successful* fetch. HA can be unreachable after a Pi reboot, a network partition or a token expiry, exactly when the grid may be down. Replaying a stale "on" then is the one false "grid is fine" the safety posture forbids.
- **The reserve floor:** `atReserveFloor` is true when any panel's `socPct = backupRemainWh/backupFullCapWh × 100 ≤ backupReserveSoc + floorSlackPct()` (`GRID_FLOOR_SLACK_PCT`, default 1.5, see §4.3). The slack absorbs SoC quantisation jitter.
- **Under a raised reserve (v1.228.0):** While a daytime charge holds the house panel's reserve raised, another level applies (`floorLevelPct`, [chapter 15.6](15-6-night-charge-daytime-cycle.md)). It is 1.5 points under the raised reserve, or the owner's own reserve plus the slack if that is higher. This applies only while the panel is being read and its last word on the grid is Grid OK.
- **Floor by the Cores' percent**
  - Since v1.221.0 a pool is at its floor by its Cores' percent too (`livePoolGridBackstop`, `coresPct`). This holds while its SoC ladder reads the Cores in place of a figure the panel is only keeping (`coresPctOf` in `ladderFeed.ts`).
  - Before that, a kept 80 % never reached the floor in an outage. With a grid that was only declared, the ladder then announced 10, 8, 4 and 2 % as "the grid is available as backup".
  - The ladders pass the Cores' percent. So does the alert monitor for the alarm that says what the ladder reads (`reserve-alarm-blind`, `ConnectivityContext.ladderGridOf`). So card and voice go by one verdict. Every other reader is judged by the panel's own percent.

#### 4.5 Grid-aware priority downgrade + SoC dispatch (`socGridDispatch.ts`)

`downgradePriorityForGrid(p, backstopping)` turns `critical` and `high` into `low` while the grid is backstopping. Medium and low stay as they are, since they are no emergencies.

- `socGridCrossDecision(t, backstopping)` → `{priority, onGrid}` where `onGrid = priority !== t.priority`. With `onGrid=true` the consumer must **record** the crossing's true priority in the `socDowngraded` map, so that a later grid drop can restore it.
- `noteCrossing(t, own, onGrid, before, records, marks)` (v1.221.0) — records one crossed rung, or clears its record, and marks what is known of it (below).
- `reEscalateGridDrop(socDowngraded, soc, backstopping, isPriorityEnabled, armed, {marks, now, before, own, older, mean})` — the grid-drop re-escalation pass.
  - **What a pass does**
    - It deletes a band's record once its rung has re-armed, two points above the threshold (`REARM_MARGIN_PCT`). `armed` is the engine's map after this tick's reading.
    - When the grid is **not** backstopping, it returns every recorded band that the figure is at or under, and deletes the record. Marked records follow the rules below. The consumer then announces each band again at its **true** priority. The shallowest comes first, so the last one heard is the deepest.
    - A rung that the same reading crosses is announced before them, as before. If a record comes due while its priority is switched off, it is used up without a line, as before.
  - **A figure above the band:** If the figure reads above a record's band but inside the two points, the record is kept and not spoken. Until v1.221.0 a record was dropped at the first reading above the threshold itself, while its rung stayed disarmed. A pool read at 10 % on the grid, then 11 %, then 10 % again with the grid down, said nothing until 8 %.
  - **The gap it closes:** The SoC ladder fires once per downward crossing. Without this pass, a grid drop while the pool sits in a downgraded band would never sound again.

In `socLadders.ts` (index.ts before v1.187.22) the SoC alarm's `onCross` uses `socGridCrossDecision`. It records or clears `socDowngraded` for **every** crossed band, not just the primary one. The store-change tick runs `reEscalateGridDrop` each time, once the boot gate is open (§3.8). The REST poll emits 'change' every ~60 s regardless, so the pass works even in a total MQTT stall.

The records are kept in the ladder's state file (*State persistence* above, v1.221.0), so a restart no longer forgets a critical that is owed. The file is updated as soon as the pass removes or marks a record.

What a record waits for depends on what is known of it (`RecordMarks`). The marks go with the record, and a rung crossed anew begins without them. "The version before" below is the ladder before v1.221.0, which was fed the panel's figure alone:

- *No mark*: the version before holds the record too. It is spoken at the first "not backstopping", whatever that rests on, for its own rung, as before.
- *`kept`*: the version before would no longer hold the record. Either it was read back from the file at a start. Or a figure has since read above its band: the one the ladder is fed, or the panel's own (`own`).
  - **The panel's own figure** is the one the version before is fed. With the panel dark at 11 %, that version lets go of a critical owed at 10 %, while the ladder stays on its Cores' 10.
  - **When it is spoken**
    - A `kept` record is spoken only when the grid is known to be gone (`gridKnownGone`, the resolver's `knownGone` in *Signals combined* above).
    - "Not backstopping" is also the resolver's answer when nothing is heard. With records spoken on that answer, a restart with the pool at its reserve floor said "Critical alarm. Backup pool at 10 percent. Restore charge immediately." within ten seconds, for a grid that had never failed.
    - With no Core reporting, a night at the floor with one restart in it said the same in the morning. It came at the first moment the sun carried the house and the main line read 0 W.
    - No time limit takes the place of evidence.
  - **While it waits:** The ladder goes on, and a deeper rung is announced as it is crossed. So the waiting record is spoken for the deepest rung the pool is at, in one line however many records wait. The line has that rung's priority if that is the higher one and switched on. A rung crossed anew in the first poll is still announced by the verdict of that poll, as before.
  - **Where the pool is:** Beside a figure the panel only keeps, it is the higher of the figure fed and the mean of its Cores (`mean`). While they read the pool above the record's band, the record waits. So no critical for 8 % is spoken of a pool that has recharged to 43 %.
  - **Older body of the panel**
    - Any record waits like this, without being marked, while the cloud serves an older body of the panel whose percent is above its band (`older`, v1.225.0). The store does not show that body, and it says nothing of the pool as it is.
    - The record is what it was before again when one of these holds:
      - The panel has given its next own answer.
      - The panel is listed offline.
      - The panel has given no answer for five minutes.
- *`cores`*: the record's rung was crossed on the Cores' word alone, in this process. The version
  before has never had it.
  - **What it is spoken on**
    - It is spoken at the first "not backstopping" that something says. That is not so when nothing at all is heard of the grid (`presenceUnknown`), or only from a body older than the panel's last (`oldWord`). With the panel dark, a restart of Home Assistant is no grid loss.
    - A drain that the Cores measure with the pool at its reserve is a word on the grid (`knownGone`, beside `presenceUnknown`). The record is spoken then.
  - **One line, deepest rung:** Like a `kept` record, it is spoken in one line for the deepest rung the pool is at. A deeper critical can have been announced while it waited. Spoken for its own rung, "Backup pool at 8 percent." was then the last critical the house heard, with the pool at 4 %.
  - **Readings above its band:** The panel's own figure above the band says nothing of this record, which was never crossed by that figure. Once its Cores have read above its band, the record is `kept` as well. From then on it waits for a grid known to be gone, as those do.
- *`told`*: the record's alarm has been spoken on the Cores' word, and the version before still
  holds it.
  - **Two verdicts in a tick:** While the ladder reads the Cores, a tick has two verdicts (`GridVerdicts`). The ladder goes by the first, which judges the reserve floor by the Cores' percent too. The second is the one the version before reaches by the kept figure alone. At the reserve floor the first distrusts a grid that is only declared, while the second still trusts it.
  - **The record after speaking:** The critical is spoken once on the first verdict and stays on record for the second. Used up at the first and refused by the broadcast in quiet hours, it was missing in the morning, when the panel came back and reported the grid gone.
  - **Also `kept`:** A `told` record can also be `kept`, after a restart or because a figure has read above its band since. It then waits until the second verdict knows the grid to be gone.

If two records come to one percent, they are one line with the higher of their priorities. A record without a mark is spoken for the percent the panel keeps, even if its Cores read the pool higher, as before this version.

A record is not announced in words that the same reading has just been announced in (`houseSaid`;
`said` for another panel's ladder).

- **Two records, one rung:** A pool stood at 9 % before a restart and was read at 5 % after it with the grid gone. That reading crossed the 8 % rung, and the kept record of the 10 % rung was spoken for it too. "Critical alarm. Backup pool at 8 percent." was requested twice at one reading.
- **Record use and scope:** The record is used up or marked either way, as if it had been spoken. The comparison covers that one reading only. Words spoken at an earlier one are left to the broadcast's own ten-minute rule (chapter 10).

---

### 5. Load-shed advisor — `loadShedAdvisor.ts`

#### 5.1 What it does

The advisor only advises and **never actuates**. It reads the runway projection, the live HA device state and the SHP2 circuit watts, and splits the load into its parts. It then recommends, for example, *"shed pool pump + EVSE, runway extends from ~3.5 h to up to ~8 h."* The operator's own HA automations act on it.
- **Same bands as the alarm:** It **reuses `classifyRunway()` verbatim**, so the shed bands line up exactly with the audible runway alarm.
- **Same grid verdict:** It is passed the same live grid backstop.

#### 5.2 The counterfactual — `computeRunwayWithShedOffset`

Given `shedWatts`, the function derives the average net pool-drain rate from the projection's own energy and time. It then works out the time without the shed power. The result is an **UPPER BOUND**, because it assumes the shed load drew across the whole horizon. Results are labeled `isUpperBound` and phrased "up to".
```
shedKw = max(0, shedWatts)/1000
netKw  = energyKwh / hours                       # gross pool-drain rate (delivered/η)
newNetKw = netKw − shedKw / RUNWAY_DISCHARGE_EFFICIENCY   # v1.26 pool-basis consistency
if newNetKw <= 0.001: return null                # shedding ≥ net draw → no depletion
return round((energyKwh / newNetKw), 1)
```
The `/η` on the shed term is essential. Since v1.26 `hours` is the η-corrected pool-drain countdown, so `netKw` is the *gross pool-drain* rate. Shedding `shedKw` of **delivered** load reduces the pool drain by `shedKw/η`, not by `shedKw`. Dividing by η puts both terms on the same pool basis. Else the shed benefit is under-counted by ~1/η. `hoursToReserve` uses `remain − reserve`; `hoursToEmpty` uses `remain`.

#### 5.3 Composition & recommendation

`buildLoadComposition` picks the best watt source per allowlisted entity, in this order: **SHP2 circuit (authoritative) → HA power sensor → operator estimate**. An entity that is missing, unavailable or unknown in HA is flagged `available:false` and not silently counted. It is a phantom candidate, e.g. a dead device still on the allowlist.

`computeAdvisory` recommends a shed only if the runway is **in an actionable band** (`classifyRunway` returns medium/high/critical) **AND below** `thresholdHours`.

- **How loads are added up:** It goes through the loads in shed-first order and adds up those that are currently ON with positive watts. It stops when the (upper-bound) runway after the shed clears `thresholdHours + restoreMarginHours`, or when the list is exhausted.
- **What a shed must achieve:** `actionable` also requires the shed to **materially help**. Either it clears the depletion, or it extends `hoursToReserve` by ≥ `MIN_SHED_BENEFIT_HOURS` = 0.25 h. A 70 W shed off a 6 kW draw is cosmetic, and a "shed now" prompt would mislead.
- **With the grid backstopping:** `classifyRunway` then returns null above the reserve floor and `low` at it, never an actionable band. No shed is recommended, matching the audible alarm.

**An unavailable runway holds the advisory (v1.195.0).** While `runway.unavailable` is set, `createLoadShedAdvisor.update` returns its last advisory built on an available runway, unchanged, its `generatedAt` included. The runway alarm holds its latch in the same way (2.4).
- **Why:** `classifyRunway` reads an unavailable runway as no band. So the advisor had called the runway healthy and cleared `load_shed_recommended` in the middle of a depletion.
- **Since v1.195.0** a panel hold makes the house runway unavailable 2 h after its last recorded load (Step 2), so every longer hold reached that fault.
- **Before the first available runway** the note reads "Runway projection unavailable — no shed recommended.", never "healthy".

#### 5.4 Config, outputs & endpoints

| Env | Default | Meaning |
| --- | --- | --- |
| `LOAD_SHEDDING_ADVISORY_ENABLED` | `true` | Master enable (set `false` to disable) |
| `LOAD_SHEDDING_RUNWAY_THRESHOLD_H` | 4.0 | Only advise when runway ≤ this |
| `LOAD_SHEDDING_RESTORE_MARGIN_H` | 2.0 | Extra margin the shed must buy past the threshold |
| `LOAD_SHEDDING_SHED_ENTITIES` | (empty) | Allowlist (empty ⇒ advisory inactive, zero overhead) |

- REST: `GET /api/load-shedding/status` → `{enabled, mode:'advisory', candidatesConfigured, haStateCacheAgeMs, advisory}`.
- MQTT (via `advisoryStateFields`): `load_shed_recommended` (bool), `load_shed_recommended_count`, `load_shed_recommended_watts`, `runway_to_reserve_if_shed_hours`.
- A 2-min tick drives the advisor (index.ts, `loadShedTick`). It does nothing in two cases:
  - No candidates are configured. Installs that do not use the advisor pay zero cost.
  - The runway still waits for the panel's solar basis after a start (`alarmSolarPending`, v1.220.0).

> `..._runway_to_reserve_if_shed` reading `unknown` is **by design** on a healthy fleet. With no depletion in the horizon `projectedAfterShed.hoursToReserve` is null, and `advisoryStateFields` publishes it as null. It is no broken sensor.

---

### 6. Cross-cutting: the audible path

All three alarms (runway, SoC, and the grid-drop re-escalation) end in `broadcast.announce(priority, message, messageEs)`. This **dedicated** audible path bypasses the alert→condition pipeline, so they sound even at a broadcast minimum severity of `critical`.

- **What gates an announcement**
  - Every announcement passes `isPriorityEnabled(priority)`, the per-priority switches in Alert Settings. For the runway, `shouldGateRunwayAudible` comes on top: it mutes the alarm while the grid is backstopping.
  - Inside `announce` the broadcast's storm gates apply as well ([chapter 10](10-audible-broadcast.md)). Unless the announcement is an escalation over the last level played, two rules hold:
    - The text played last is not repeated within 10 minutes.
    - Nothing is spoken within 2 minutes of an alert broadcast of the same or a higher level.
  - What the storm gates hold back is not tried again (the log says `audible suppressed`). A
    playback that fails is tried again.
- **Languages:** Each message carries an English text and a second pass in Latin-American Spanish. The Spanish pass is spoken only while `BROADCAST_BILINGUAL` is on and a Spanish voice is named. Since v1.191.0 that option ships off on a new install; a saved configuration keeps its value.
- **On-screen alerts:** The matching alerts (`forecast-runtime-*` for runway, the `alerts.ts` reserve band for SoC) are excluded from the broadcast condition, so nothing chimes twice.
- **Maintenance windows:** A Core's maintenance window (v1.197.0; the alert monitor's maintenance windows) holds only that Core's own alerts. It never touches these three paths, nor the reserve-floor, near-reserve and reserve-blind alerts.
- **Priority switches:** The Alert Settings priority switches do gate these three paths and those alerts, for the whole plant and with no expiry.

> **Quiet hours.** Inside `BROADCAST_QUIET_HOURS` (default `22-06`) the audible broadcast is silent, both the condition broadcast and the dedicated `announce` path. The exception is `CRITICAL_BREAKS_QUIET_HOURS` (default off). With it on, a red condition still sounds, and on the `announce` path a high or critical priority does.
>
> - **Pushes:** Pushes have their own window, `NOTIFY_QUIET_HOURS` (default `22-06`). Warnings and info are held for the morning digest. Critical is held too, unless the same option is on (§8, 4.2).
> - **Clock:** Both windows are judged on the site's hour (`inQuietWindow` reads `siteHour`, v1.191.0).
> - **Screen:** On-screen alerts are unaffected.
> - **Off-grid sites:** On an off-grid site with quiet hours set and `CRITICAL_BREAKS_QUIET_HOURS` off, the add-on logs a boot warning naming the trade-off.


---

