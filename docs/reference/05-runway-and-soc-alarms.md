## 5. Runway, Depletion & Battery-SoC Alarms (safety-critical)

This cluster is the life-safety heart of the add-on: the engines that decide **when the home is at risk of losing power** and **when to make an audible alarm**. Eight cooperating modules are documented here:

| Module | File | Role |
| --- | --- | --- |
| Runway depletion sim | `analytics.ts` (`computeRunway`) | Hour-by-hour DC-pool depletion projection → `hoursToReserve` / `hoursToEmpty` |
| Runway audible alarm | `runwayAlarm.ts` (`classifyRunway`, `createRunwayAlarm`) | Maps a runway projection to an ISA priority and drives the dedicated audible path |
| Battery-SoC floor alarm | `batterySocAlarm.ts` | The 50/40/30/20/15/10/8/4/2 % descending-crossing ladder |
| SoC ladder wiring | `socLadders.ts` (`startSocLadders`) | The store tick that feeds the house ladder, one ladder per secondary panel and the grid-drop re-escalation, behind the boot gate (§3.8) |
| SoC ladder feed | `ladderFeed.ts` (`ladderFeed`) | The figure each ladder is fed: the panel's pool percent and, beside a percent the panel is only keeping, the lower of it and the mean of the pool's Cores as their own streams last sent them |
| Grid backstop resolver | `gridState.ts` (`resolveGridBackstop`, `liveGridBackstop`) | Answers "is the grid carrying the home right now?" — the input that re-escalates islanded vs grid-backed |
| Load-shed advisor | `loadShedAdvisor.ts` | Advisory-only counterfactual: "shed X, runway extends to Y" |
| Grid dispatch helpers | `socGridDispatch.ts` | Pure SoC grid-downgrade + grid-drop re-escalation logic |

Two overarching **safety invariants** govern the whole cluster and are repeated throughout the source:

1. **Conservative PV basis, never optimistic.** The depletion sim reads *only* the alarm-facing forecast PV series.
   - **What the series holds:** That is the home Cores read since the start and, since v1.220.0, the panel basis for the slot of a dark Core, or of one just back. The panel basis is the solar the panel *measured* there, with that Core's own records for the hours of the 30-day window they cover, while the night plan's checks accept it ([chapter 3](03-solar-forecast.md), the alarm basis).
   - **What would under-alarm:** A dark Core's own old records alone, or any restored, estimated or scaled PV, would lengthen runway and under-alarm during a wedge. This is pinned by `runwayPvBasisGuard.test.ts` and `alarmSolarBasis.test.ts`.
2. **Fail toward "off-grid / still an emergency."** Every grid-presence signal defaults to *not present / not backstopping* when missing, stale, or unknown. A false "grid is fine" that silences a real off-grid emergency is the one outcome the code refuses; an extra alert when the grid was actually fine is merely annoying.

---

### 1. The runway depletion simulation — `computeRunway`

#### 1.1 What it does + why

`computeRunway` (analytics.ts) projects the SHP2 backup pool forward hour-by-hour over a 24 h horizon and reports **how many hours until the pool reaches its reserve floor (`hoursToReserve`) and until it hits empty (`hoursToEmpty`)**, given the recent load and the forecast solar. This is the "act now so we last until the sun comes back" signal that the SoC-threshold ladder (§3) cannot give — the ladder only fires once the pool has *already* fallen to a threshold, whereas the runway sim fires while the pool is still healthy but the (PV − load) trajectory is headed below reserve before solar recovers.

#### 1.2 Inputs

| Input | Source | Notes |
| --- | --- | --- |
| `backupRemainWh`, `backupFullCapWh` | SHP2 projection (`backupIncreInfo` aggregate) | Pool remaining / full capacity, Wh → kWh; nameplate, so × `capacityScale` (v1.187.19, §1.3a) |
| `capacityScale`, `overheadW` | `runwayEnergyBasis` (`poolEnergyBasis.ts` + `runwayPoolOverheadW`) | Measured full-charge / nameplate ratio of the panel's connected Cores; the Cores' fixed drain (§1.3a) |
| `getOwnerReserveFloorPct()` → `backupReserveSoc` | Owner floor (night-charge actuator), else SHP2 projection | Reserve floor %: the owner's floor first (v1.115.0, §12h), else the live `backupReserveSoc`, else **15** |
| `panel_load` (last hour) | Recorder series on `shp2.sn` | Averaged over `RUNWAY_LOAD_WINDOW_MS` = 60 min |
| `forecast.hours[h].forecastPvW` | `getDayForecast` (reporting-only `solarModel`) | Per-hour PV, first 24 h |
| `forecast.hours[h].forecastLoadW` | `getDayForecast` diurnal/day-of-week load curve | Per-hour load |
| `forecast.hours[h].predictedEvLoadW` | `getDayForecast` EV window prediction | **Subtracted out** of the alarm load (see §1.5) |

**v1.99.0 — EV recurrence probability divides by CALENDAR days.** A mined pattern is confidence-weighted by how often it actually fires, so a sparse charger contributes its expected value rather than its full plateau.

- **The old denominator**
  - The denominator counted days on which ANY EV session occurred, not calendar days in the window — with 4-5 charging days in 30, every probability was ~7.5x too high (measured live: `recurrences: 3` reporting `probability: 0.6` where 3/30 = 0.10 is honest, putting `predictedEvLoadW: 7643` from a 10.19 kW plateau into four consecutive day-ahead hours).
  - This accounted for essentially the whole load-forecast bias (`loadBias` -0.241, load OVER-forecast by ~24%). The weekday-keyed branch carried the identical defect and is fixed the same way.
- **Young installs:** The denominator is bounded by REAL history — a recorder holding 10 days divides by 10, not 30, so a young install does not under-predict a genuinely frequent charger.
- **Effect on night charge:** Net effect on night-charge sizing: predicted load falls, so the planner buys less; the reserve write is clamped to `[10,50]` either way (a night's force charge can go above it, up to its own ceiling, [chapter 15.2](15-2-night-charge-writes.md)).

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
If the SHP2 or either capacity field is missing → early return `emptyRunway(..., 'SHP2 backup-pool capacity not yet reported')` (all hours null, `unavailable` set).

**Step 2 — recent load anchor.** Average `panel_load` over the last hour. If fewer than 2 recorded samples exist (a sparse post-restart window, or a panel whose reading is held: since v1.188.1 the recorder writes only fresh readings), fall back in order to:
1. Live SHP2 panel load = Σ circuit watts (available from MQTT immediately), **only while the panel's projection is a reading** (v1.195.0): the recorder's own gate, `heldSamples.projectionRecordable` — content within `RECORD_FRESH_MS` = 3 min, and the cloud-shadow latch clear or its newest body new. A held panel's channels are skipped and never extend the carry,
2. a single recent recorded sample,
3. the previous compute's `recentLoadWatts`, kept in `runwayCarriedLoadW` (a reset of the result cache does not drop it), but only while the last real panel reading (a recorded `panel_load` row or a live channel sum) is within `RUNWAY_LOAD_CARRY_MAX_MS` = 2 h (v1.175.0). The projection's `recentLoadBasis` names the source used (`hour-mean` | `live` | `single-sample` | `carried`),

With none of these it early-returns `emptyRunway(..., 'panel-load history insufficient — wait a few minutes')`. This keeps the sensor numeric instead of flapping to HA `unknown`/`unavailable` on an islanded home.

During a panel hold (a cloud replay, or a feed that stopped) the runway therefore falls through to a single recorded row, then the carried load for up to 2 h after the last real reading, then unavailable until the panel reports again; the alarm holds its state meanwhile (2.4).

- **The pool meanwhile:** The pool it counts from is the panel's last reading all that time, so these hours do not follow the pool down; the SoC ladder's stand-in (3.7) is not read here.
- **Held circuits before v1.195.0**
  - Until v1.195.0 rung 1 summed the held circuits as the live load and re-stamped the carry clock on every compute, for as long as the hold lasted. Circuits held at 600 W hid a 6 kW house (9.7 h to reserve instead of 5.3 h: low instead of medium).
  - Circuits held at 9 kW projected the floor in 2.8 h on a 2.4 kW house (a false high instead of 8.2 h, low). The 2 h carry limit never came due.

**Step 3 — build the per-hour PV and load arrays** (24 entries each). PV = `forecastPvW/1000`. Load = `max(0, forecastLoadW − predictedEvLoadW)/1000`, falling back to the trailing average when a forecast hour carries no modelled load. Arrays are padded to 24 h (PV→0, load→trailing average).

**Step 4 — degenerate-curve guard.** If the mean modelled load `curveMeanKw < LOAD_CURVE_MIN_PLAUSIBLE_KW` (0.05 kW = 50 W), the whole curve is data failure (a post-boot worker built the forecast from zero `panel_load` rows). Set `loadModelDegraded = true` and fill the entire horizon with the observed load average. No real occupied home averages < 50 W.

**Step 5 — observed-load anchor blend** (near-term hours). For the first `RUNWAY_BLEND_HOURS` = 4 hours:
```
w = 1 − h/4               // 1, .75, .5, .25
loadByHour[h] = max(loadByHour[h], loadAvgKw*w + loadByHour[h]*(1−w))
```
The `max()` means a lighter-than-modelled day never becomes *more* optimistic, and a transient burst decays out by hour 4 so it cannot dominate the far horizon. This closed a live failure where the day-of-week curve ignored a *sustained* real 5–9 kW draw against a ~3 kW modelled hour and a recompute muted the alarm.

**Step 6 — the DC-bus depletion loop** (the core math). For each hour h ∈ [0,24):
```
delta   = chargeLegStep(pvKwh − runwayDrainW(loadKwhPerHour·1000, basis.overheadW) / 1000, η_c)
        # runwayDrainW(load, ovh) = max(load/η, ovh + load/η_m)   (v1.187.19; was load/η)
        # chargeLegStep(net, η_c) = net when net ≤ 0, net × η_c when net > 0   (v1.194.0)
        # η_c = RUNWAY_CHARGE_EFFICIENCY = √DISPATCH_ROUND_TRIP_EFFICIENCY = 0.927
nextState = stateKwh + delta
```
This is the **v1.26.0 DC-bus pool-drain accounting**: PV enters the DC bus at ~unity (MPPT); the AC home load is pulled through the inverter at `1/η_dis`; so the pool changes by `pv − load/η` per hour. It is deliberately **not** `(pv−load)/η` — that would wrongly divide the PV credit by η and stay optimistic whenever pv>0 (e.g. `pv==load` must still drain at `load·(1−1/η)`).

**The charge leg (v1.194.0).** A deficit hour (`pv` below the drain) is the pool's own drain and is taken as it is. A surplus hour's residual is energy the Cores push into the cells, and charging loses energy too: it reaches the pool at `η_c`, not in full (`physics/chargeLeg.ts`).

- **The efficiency figure**
  - `η_c` has no option of its own: it is the per-leg figure of `DISPATCH_ROUND_TRIP_EFFICIENCY` (environment only, clamped 0.8–1, so `η_c` is 0.894–1), the same leg the dispatch plan and the night-charge planner charge at.
  - Setting it to 1 puts the runway's and the projections' surplus credit back at unity, as before v1.194.0; it also makes the dispatch plan's and the night-charge planner's charging lossless, so they buy less than before.
  - At 0.927 it sits just below the lowest of the 29 measured PV-surplus spans (1.3a below).
- **A worked example**
  - Worked: an 18 kWh pool on 92.16 kWh with a 16 % reserve has 9 kW of PV for two hours under a 3 kW house (270 W overhead).
  - It gains 2 × 5.54 × 0.927 = 10.27 kWh instead of 11.08, and reaches the reserve in 5.9 h instead of 6.1 h. That is the medium runway alarm (a reserve crossing within 6 h) instead of the low one.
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
`totalForecastPv` and `totalLoad` accumulate the **raw** (reporting-basis) PV/load, so the reported `forecastPvUsedKwh` / `loadHorizonKwh` stay on the reporting basis even though the drain uses the η-corrected delta.

**Step 7 — empty hysteresis** (see §1.6). `pubHoursToEmpty = basisPending ? hoursToEmpty : applyEmptyHysteresis(hoursToEmpty, runwayEmptyState)`.

- **While a Core is pending:** A compute made while a home Core's first reading is pending (`homeBasisPending`, v1.187.10: a Core listed online with no projection yet, for at most 10 minutes after the analytics worker starts; a Core listed offline is not waited for) neither reads nor arms the latch, is not cached, and is marked `basisPending: true`. Its figures still reach the alarm, but the publishers withhold them (§1.8).
- **While panel solar is awaited:** v1.220.0 — the same mark stands while the panel solar basis is awaited after a start (`alarmSolar.why` `pending`). `runwayAlarm.ts` then acts on the projection only when it reads high or critical, and otherwise holds the state it has. So a projection that is short only for want of the panel's solar neither speaks nor clears anything below high.
- **When the series changes:** The runway's 60 s cache is keyed on the series it counted, so a refusal takes effect on the next compute; when the series changes from the Cores' own to the panel's, the latch is cleared (a to-empty crossing of the shorter series is no crossing of the longer), and not the other way round.

**Step 8 — ordering repair (v1.129.0, `coherentRunwayPair`).** Above the floor the pool drains through the reserve on its way to empty, so a published `hoursToEmpty` earlier than `hoursToReserve` is impossible. In that case the reserve crossing is pulled back to the empty crossing (the repair only ever shortens) and the projection carries `runwayPairClamped: true`. At or below the floor the pair is left as computed.

#### 1.3a The measured energy basis (v1.187.19)

**Why.** The panel's pool percent (`backupBatPercent`, each source's `batteryPercentage`) is a
fraction of the packs' BMS full-charge capacity (Σ `fullCapMah`), but the panel converts it to
energy against nameplate (`backupRemainWh = pct × backupFullCapWh`, 30,720 Wh per Core).

- **What the old count missed:** Every kWh the runway counted was therefore high by the packs'
  capacity ratio (0.944 on 2026-10-01). And the drain `load/η` omitted the Cores' own
  consumption, which never appears in `panel_load`.
- **Replay on past spans:** Replayed against 30 clean pack-only discharge spans
  (2026-09-02..10-11; loads 2.1–7.7 kW; capacity ratios 0.981, 0.970, 0.959, 0.944) the old
  runway overstated the hours in every span, by +7.0 % to +18.7 % (worst at low load); the
  measured basis below predicts all 30 within −2.6 % to +1.5 % (`docs/PERFORMANCE.md` §4a,
  `test/runwayReplayBacktest.test.ts`).

**Capacity scale** (`poolEnergyBasis.ts`). The scale is taken over the Cores the panel lists as
connected sources (`sources[].isConnected`).

- **How the scale is computed:** These are not the online DPUs, and not a spare list: a bench
  Core's fresher packs must not lend the pool capacity. Each Core's ratio is Σ `fullCapMah` / Σ
  `designCapMah` over its packs. The scale is their capacity-weighted (`sources[].fullCap`) mean,
  which with every Core reporting equals Σ `fullCapMah` × 102.4 V ÷ `backupFullCapWh`. Clamped
  `[0.80, 1.00]` — never above nameplate.
- **An incomplete Core**
  - A pack with `fullCapMah` null, ≤ 0 or above 1.1 × its design makes its Core incomplete. So
    does a pack count that disagrees with the Core's `packCount`, and a Core that is offline or
    has not reported is incomplete too.
  - An incomplete Core uses its last complete ratio (persisted, `POOL_ENERGY_BASIS_DIR`, valid 30
    days), else the lowest ratio known for any Core. Plain nameplate (1.0) is used only when no
    ratio has ever been measured.
- **When a new scale applies**
  - A lower scale applies at once; a higher one only after it has held 24 h (the lowest figure
    seen during the hold is applied).
  - Only a complete measurement (every connected Core reporting) moves the applied scale or its
    hold: a figure built on substitutes is answered as `min(applied, figure)` and not recorded, so
    a partial boot map neither lengthens the runway nor plants a low figure that the first full
    map must wait 24 h out.
- **Reset and basis name:** The worker's basis reset (`resetWorkerReportCaches`) leaves this state
  alone: it is persisted measurement, not a report result. `capacityBasis` names the worst input
  used: `measured` | `held` | `min-known` | `nameplate`.
- **House and secondary panel:** The analytics worker's tracker is the only one the house runway
  and the forecasts read; a secondary panel's drain runway (`panelRunway.ts`, main thread) has its
  own tracker and file and applies the scale only — its drain is measured at the packs and already
  contains the Cores' overhead.

**Drain.** `runwayDrainW(load, overheadW) = max(load/η, overheadW + load/η_m)`, with `overheadW =
max(RUNWAY_POOL_OVERHEAD_FLOOR_W (270 W) while the panel reports a pool, RUNWAY_CORE_OVERHEAD_W (90 W) × connected
Cores)` and `η_m = RUNWAY_DRAIN_MARGINAL_EFFICIENCY` (0.94).

- **The fit:** Fitted on the same 30 spans of the reference plant: on the measured capacity the pool's DC drain is ≈
  267 W + load/0.94 (residual sd 40 W; a two-term fit, 245 W + 1.070 × load, is indistinguishable over 2–8 kW). Every
  one of those spans had the same three Cores connected, so the fit is a POOL figure and cannot say how it splits.
- **Each Core's share:** Each Core's own stream can: `Σ pack_out − ac_out/0.94` over the same spans is 17–75 W on
  SHP2 slot 1, 21–82 W on slot 2 and 128–200 W on slot 3 (means 41 / 52 / 175 W, summing to 269 W).
- **Floor and options**
  - The overhead is therefore not even per Core, and the 270 W is a FLOOR while the pool is reported. A Core leaving
    the panel, or a partial reading that lists no connected source, keeps it (conservative by up to ~230 W when only
    a slot-1/2 Core remains).
  - The 90 W × Cores only raises it for a pool of more than three. Both are add-on options (optional, hidden until
    set): a plant with fewer than three Cores sets the floor to about 90 W per connected Core.
- **Why a constant:** The overhead is a constant, not a live measurement: the panel-side figure (pack drain −
  `panel_load`) mixes the Cores' 10 s stream with the panel's 60 s frame, and the single-stream per-Core figure works
  only while islanded — grid-tied, `ac_out` reads 0 because the Cores feed the house through the panel link.
- **Hours of surplus**
  - It applies in every hour — in PV-surplus hours of the same history the pool charged 8–19 % less than `pv −
    load/η` predicts on the measured capacity (2–7 % less with the overhead), so the overhead is present by day too.
  - The rest is the charge leg, modelled since v1.194.0: a surplus reaches the cells at `η_c =
    √DISPATCH_ROUND_TRIP_EFFICIENCY` = 0.927, below every one of those spans (0.93–0.98 with the overhead removed).
- **Why it only shortens**
  - The `max()` holds the drain at or above the pre-v1.187.19 `load/η` for any configuration, so with the scale ≤ 1
    the runway can only shorten.
  - `poolEnergyBasis.test.ts` checks 400 random pools, loads and PV curves (a pool already below its floor is the
    floor alarm's, not the hours'). ∂delta/∂pv is 1 on a deficit hour and `η_c` on a surplus hour, so delta stays
    monotone in PV and the `runwayPvBasisGuard` monotonicity holds.

**Published.** `RunwayProjection.capacityScale`, `capacityBasis`, `overheadW` (also on
`/api/runway`); `backupRemainingKwh` / `backupFullKwh` / `backupReserveKwh` / `troughKwh` /
`endKwh` are on the measured basis. The HA sensors `backup_full_capacity_kwh` /
`backup_remaining_kwh` / `backup_pool_percent` keep the panel's own figures; the runway hours and
`projected_low_soc_percent` carry the corrected values.

**Not changed (the change is scoped to the runway and its alarms), with three exceptions.** The night-charge
planner, its cushion, the JIT force-charge, the MPC/dispatch recommendations and
`RUNWAY_DISCHARGE_EFFICIENCY` itself.

- **The planner's inputs:** The planner reads only the forecast's per-hour PV/load and the band's PV
  percentiles, which do not depend on the basis; `runwayBasisContracts.test.ts` builds every report on the
  old and the new basis and requires the planner's inputs and its plan to be identical.
- **First exception, the cushion line**
  - The exception (v1.199.0) is the cushion LINE: the panel's reserve percent is a share of the packs'
    measured capacity, so the planner converts an islanded-outage cushion's energy to a percent on the house
    pool's measured capacity scale, which reaches it through one pinned door (`measuredCushionScale` in
    index.ts, a third tracker on the main thread with its own file, `pool-energy-basis-cushion.json`).
  - No other consumer reads the scale under any spelling: `runwayBasisContracts.test.ts` pins every source
    line that names the plan's scale, the ledger helper that returns it or the ledger's `cushion_pool_scale`
    columns, and the tracker's file is named only where its tracker is built.
- **Energy bridge and walks:** The energy bridge reads per-Core ratios, never a scale, from a fourth tracker
  that the recorder keeps (`pool-energy-basis-bridge.json`, chapter 7); the same contract pins its
  construction line and that `coreRatios` is called nowhere else. Until v1.202.0 every planner walk stayed
  on nameplate kWh per percent.
- **Second exception, the standby**
  - The second exception (v1.201.0) is the cushion's STANDBY: an islanded-outage cushion counts the Cores'
    standby draw for its hours. That draw is the runway's overhead figure for the Cores the cushion tracker
    counted. It reaches the planner as one number through a second pinned door (`cushionStandbyOverheadW` in
    index.ts).
  - The number is `runwayPoolOverheadW` of that count, evaluated right after the scale from the same
    snapshot, before the first `await`.
  - The planner reads it once (`plausibleStandbyW`) and adds it for the cushion's hours, not multiplied by
    the safety factor and not divided by η; its load leg keeps `RUNWAY_DISCHARGE_EFFICIENCY`, and η_m stays
    the runway's own.
- **What the contract pins**
  - The contract pins the door character for character, every spelling of the standby (the inputs' and the
    plan's fields, the ledger helper, the `cushion_standby_*` columns), and the callers of
    `runwayPoolOverheadW` (analytics.ts and index.ts only). Its forbidden list names the overhead rule, both
    overhead options and η_m.
  - Each is named as analytics.ts's constant and as the `limits` getter the constant is read from
    (`runwayPoolOverheadFloorW`, `runwayCoreOverheadW`, `runwayDrainMarginalEfficiency`, which index.ts
    could reach through its own `limits` import).
  - Two inventories across the source pin who names the options at all: the getters in limits.ts and
    analytics.ts only, the option names in config.ts, limits.ts and analytics.ts only.
- **Third exception, the walks:** Until v1.202.0 every planner walk drained `load/η` with no overhead. The
  third exception (v1.202.0) is the night-charge plan's WALKS: through the same two doors the plan counts
  its pool on the measured capacity and drains that standby figure on every discharge leg (chapter 15 part
  1, "The plan on the packs' measured capacity").

#### 1.4 Key constants

| Constant | Value | Meaning |
| --- | --- | --- |
| `RUNWAY_HORIZON_HOURS` | 24 | Projection horizon |
| `RUNWAY_LOAD_WINDOW_MS` | 60 min | Recent-load averaging window |
| `RUNWAY_TTL_MS` | 60 s | Recompute throttle |
| `RUNWAY_BLEND_HOURS` | 4 | Observed-load anchor decay length |
| `LOAD_CURVE_MIN_PLAUSIBLE_KW` | 0.05 kW | Degenerate-curve threshold |
| `RUNWAY_DISCHARGE_EFFICIENCY` | 0.94 (default) | DC→AC discharge efficiency η; `min(1, max(0.8, env ?? 0.94))`, env `RUNWAY_DISCHARGE_EFFICIENCY` |
| `RUNWAY_CHARGE_EFFICIENCY` | 0.927 (√0.86) | v1.194.0 — the charge leg η_c a surplus hour reaches the cells at; `√DISPATCH_ROUND_TRIP_EFFICIENCY` (environment only, clamped 0.8–1), no option of its own |
| `RUNWAY_POOL_OVERHEAD_FLOOR_W` | 270 (default, clamp 0–1500) | v1.187.19 — the pool overhead's floor while the panel reports a pool (§1.3a); add-on option, the reference plant's three-Core fit. v1.201.0 — also the outage cushion's standby, for its hours |
| `RUNWAY_CORE_OVERHEAD_W` | 90 (default, clamp 0–500) | v1.187.19 — the overhead is `max(floor, this × connected Cores)` (§1.3a); add-on option; also the cushion's standby |
| `RUNWAY_DRAIN_MARGINAL_EFFICIENCY` | 0.94 (default, clamp 0.80–1.0) | v1.187.19 — η_m in `overheadW + load/η_m`; environment only. Not in the outage cushion, whose load leg keeps η: set below 0.94 the runway drains faster than the cushion assumes, above it the runway's `max()` sheds the overhead at high loads |
| `CAPACITY_SCALE_MIN` / `CAPACITY_SCALE_MAX` | 0.80 / 1.00 | v1.187.19 — the capacity-scale clamp; the minimum is the add-on option `CAPACITY_SCALE_MIN` (clamped 0.5–1; 0.80 while unset or unreadable) |
| `CAPACITY_INCREASE_HOLD_MS` / `HELD_RATIO_MAX_AGE_MS` | 24 h / 30 d | v1.187.19 — increase hold; validity of a held per-Core ratio |
| `RUNWAY_EMPTY_CLEAR_SAMPLES` | 3 (default) | Empty-hysteresis latch length; env `RUNWAY_EMPTY_CLEAR_SAMPLES` |
| `RUNWAY_NO_DEPLETION_SENTINEL_H` | 999 | Healthy-but-no-depletion publish sentinel |

`RUNWAY_DISCHARGE_EFFICIENCY` default 0.94 is marginally conservative vs. the measured ~0.945 pack-terminal→AC discharge-conversion leg (6.22 kW drawn for 5.88 kW delivered). That figure only numerically coincided with a 7-day pack-plane RTE reading, which is a different quantity (v1.32.0).

- **Bounds:** It is clamped to `[0.80, 1.0]` so a bad env can never lengthen runway beyond the true (unity) reading or collapse it to an untrusted extreme.
- **Why it only shortens:** Because η divides the load term in every hour (surplus hours included), and since v1.194.0 a surplus is stored at `η_c ≤ 1` (`chargeLegStep(net) ≤ net` for every net), `delta ≤` the pre-v1.26 unity delta for all pv,load, **runway can only ever shorten-or-equal** — preserving the `runwayPvBasisGuard` "monotonic in forecastPvW" invariant (∂delta/∂pv ∈ {η_c, 1}). `RUNWAY_CHARGE_EFFICIENCY ≤ RUNWAY_DISCHARGE_EFFICIENCY` is pinned by test, as the dispatch leg is.

#### 1.5 The PV-basis and predicted-EV safety invariants

Two deliberate exclusions keep the alarm evidence-based and never optimistic:

- **One alarm-facing PV series (v0.78.0 invariant, v1.220.0).** `pvByHour` reads *exclusively* `forecast.hours[h].forecastPvW`: built from the reporting-only `solarModel`, or, in the `alarmForecast` copy the `runway` report hands in, the panel's measured readings where the checks accept them ([chapter 3](03-solar-forecast.md), the alarm basis).
  - **The display basis:** The higher *display* basis is `forecastPvWhNext24Display`, `typicalPvWhPerDayDisplay`, `restoredSolarModel`, and since v1.195.0 the per-hour `hoursDisplay`, `minProjectedSocDisplay` / `minProjectedSocTsDisplay` and `restoredCoreCount` the forecast cards show. Since v1.218.0 it is also the cards' panel display basis, `panelSolar` from `panelSolarForCards`, which only the `forecastCards` report carries. It exists **solely** for the display and must never be read here: a higher PV input lengthens runway and would under-alarm during a wedge.
  - **Tests:** `forecastDisplayBasis.test.ts` pins this by behaviour and by source. `planningGoldenIdentity.test.ts` holds the `forecast` report, and the runway and runtime alert computed on it, to those of v1.216.7, every figure to ten digits. It does so with the panel solar basis built and counted by the `runway` report.
- **Predicted-EV stripped (v0.15.21).** The forecast folds speculative EV sessions into `forecastLoadW` (right for planning), but the sim subtracts `predictedEvLoadW` so it never treats "the car usually charges tonight" as certain load — that roughly doubled the modelled draw on nights the EV never plugged in and produced a false red voice alarm. If the car *is* charging, the observed-load anchor (Step 5) carries the real draw and the 60 s recompute keeps it current.

#### 1.6 Empty hysteresis — `applyEmptyHysteresis`

Asymmetric latch on the `hoursToEmpty → 999 sentinel` transition **only**. A finite empty crossing sits at the far edge of the 24 h horizon, so minute-to-minute jitter tips it across the boundary ~30×/window, churning the recorder and history UI.

```
applyEmptyHysteresis(hoursToEmpty, state, clearSamples=3):
  if hoursToEmpty != null:            # real depletion → publish immediately, arm latch
      state.streak = 0; state.lastFinite = hoursToEmpty; return hoursToEmpty
  if state.lastFinite != null:        # optimistic finite→none direction
      if ++state.streak < clearSamples: return state.lastFinite   # hold
      state.lastFinite = null          # streak satisfied → release to sentinel
  return null
```
It **only damps the optimistic direction** (finite→none): a real depletion (none→finite) publishes immediately and is never delayed. A briefly-held stale finite is *pessimistic* (over-warns), never optimistic.

#### 1.7 Degenerate / honest-null behavior

| Condition | Output |
| --- | --- |
| SHP2 or capacity missing | `emptyRunway`, `unavailable='SHP2 backup-pool capacity not yet reported'`, all hours null |
| < 2 load samples and no live fallback | `emptyRunway`, `unavailable='panel-load history insufficient — wait a few minutes'` |
| Degenerate load curve (< 50 W mean) | Runs whole horizon on observed load; `loadModelDegraded=true` |
| Healthy, no depletion projected | `hoursToReserve`/`hoursToEmpty` = `null`; published via `runwayHoursForPublish` as **999** so HA can distinguish "plenty of runway" from data-loss `unknown` |
| Genuinely unavailable | Hours = `null` (HA shows `unknown`) |

`runwayHoursForPublish(hours, unavailable)`: returns `hours` if finite; else `999` when `unavailable==null` (healthy no-depletion), else `null` (real outage → HA `unknown`).

#### 1.8 Outputs + endpoint

`RunwayProjection` shape (analytics.ts). Besides the fields below, it carries `recentLoadBasis` (see Step 2), `troughKwh` / `troughAtMs` / `endKwh` (the islanded trajectory's minimum and end; reporting only, v1.177.0), `runwayPairClamped?` (Step 8, v1.129.0), `basisPending?` (Step 7, v1.187.10) and `capacityScale` / `capacityBasis` / `overheadW` (v1.187.19, §1.3a — null when the SHP2 or its capacity is not reported; the kWh fields are on the measured basis):
```
{
  generatedAt, backupRemainingKwh, backupReserveKwh, backupFullKwh,
  recentLoadWatts, hoursToReserve, hoursToEmpty, reserveAtMs, emptyAtMs,
  forecastPvUsedKwh, loadHorizonKwh, horizonHours, unavailable, loadModelDegraded
}
```

| Sink | Where |
| --- | --- |
| REST | `GET /api/runway` → `analytics.report('runway')`, with two fields attached at the route: `belowReserveFloor` (null when undeterminable) and the live `grid` backstop (`liveGridBackstop`). 30 s HTTP cache (index.ts) |
| MQTT | `runway_to_reserve_hours` / `runway_to_empty_hours` in `/api/ha-state` (index.ts) and the MQTT state payload (`buildState`, mqttDiscovery.ts), via `runwayHoursForPublish`. Both are null when no runway report was served that cycle (v1.186.0), and are withheld (null) while the projection is `basisPending` (`publishReadiness` `runwayBasis`, v1.187.10, which also governs `runway_recent_load_watts` and `runway_forecast_pv_used_kwh`) |
| HA sensors | `sensor.power_runway_to_reserve` (`ecoflow_runway_to_reserve_hours`, unit h, mdi:timer-sand); `sensor.power_runway_to_empty` (`ecoflow_runway_to_empty_hours`, unit h, mdi:timer-off). The names are those of a fresh install; an older one keeps the entity_id it got |
| Audible alarm | Consumed by `runwayAlarm.update` on a 2-min tick (§2) |
| Load-shed advisor | Consumed by `loadShedAdvisor.update` (§5) |

---

### 2. The runway audible alarm — `classifyRunway` + grid-aware severity

#### 2.1 What it does

`runwayAlarm.ts` maps a `RunwayProjection` to an ISA `AlarmPriority` (low/medium/high/critical) and drives a **dedicated audible path** (`broadcast.announce` directly), not the alert→condition→broadcast pipeline — so it still annunciates when the operator's broadcast min-severity is `critical`. The matching on-screen alert is `forecast-runtime-*` (analytics.ts §4), which is excluded from the broadcast condition so the two never double-chime.

#### 2.2 The severity ladder — `classifyRunway(p, grid?)`

Two special cases first, then the standard ladder:

**At/below the reserve floor** (`belowReserveFloor`: `backupRemainingKwh <= backupReserveKwh`, both non-null, reserve > 0):
- grid **backstopping** → `low` (advisory: pool transferred to mains, non-event)
- otherwise → `critical` (the genuine "no backstop at the floor" emergency — the SHP2 cuts non-backup circuits here)

This fixed a real regression where the old ranking *de-escalated* to `high` once the floor crossing was behind us ("high — reserve in 18.8 h" while pinned at the floor).

**Not yet at the floor:**
- grid **backstopping** → `null` (silent audible; the grid will carry the load once the pool reaches the floor — the on-screen "approaching reserve" alert still shows).
- otherwise, the standard escalation-by-urgency ladder:

| Condition | Priority |
| --- | --- |
| `hoursToEmpty ≤ 3` | **critical** |
| `hoursToEmpty ≤ 8` | **high** |
| `hoursToReserve ≤ 6` | **medium** |
| `hoursToReserve` finite (any) | **low** |
| else / `unavailable != null` | `null` |

EMPTY escalates harder than RESERVE because empty is the harder failure. `unavailable != null` always returns `null` (no alarm on a data outage), and `update()` holds the latch on it (2.4).

#### 2.3 Grid presence — how it re-escalates islanded vs grid-backed

The `grid?: GridContext` argument (`{present, backstopping}`) is resolved live by `livePoolGridBackstop(devices, houseSnOf(devices))` (§4) and passed in on every tick. That is the house pool's own verdict on a multi-panel plant, and identical to `liveGridBackstop(devices)` with one panel.

**Omitted ⇒ treated as off-grid** (the safe default: floor stays critical).

- **Above the reserve floor:** The distinction that matters is `backstopping` (4.3), not merely `present`. Above the reserve floor a declared grid that no panel reading vetoes, or the panel's own fresh Grid OK, counts as backstopping even while the pool discharges: the ladder is then silent down to the floor, because the grid is expected to carry the house there.
- **At the floor**
  - At the floor (from `GRID_FLOOR_SLACK_PCT` above the panel's reserve on down), with no import measured, nothing counts as backstopping while the pool still drains or not all of its Cores are reporting, and a grid that is only declared does not count at all: the full ladder then runs, critical at or under the owner's reserve.
  - It also runs wherever no grid is declared or read, and where the panel's last reading of no grid vetoes a declared one.

#### 2.4 The alarm state machine — `createRunwayAlarm`

`update(p, grid)` first returns on an **unavailable** projection (`p.unavailable != null`, v1.195.0): the latch, its last announcement and its de-escalation clock stand, as a secondary panel's already did (index.ts skips its update on one).

- **Why it holds its state:** The house runway reads unavailable only on a data outage — no panel capacity, or no load reading it can vouch for (Step 2) — and read as a recovery it re-armed an announced alarm, stopped its hourly reminder for the rest of the outage, and re-announced after a blip as "entering".
- **When a projection returns:** The next available projection re-announces a depletion that persisted past `reannounceMs`, or re-arms on a real recovery.

Otherwise it computes `desired = classifyRunway(p, grid)` and:

- **`desired == null`** (recovered) → re-arm so the next descent announces fresh, **but not during warm-up**: for the first `REARM_WARMUP_MS` = 10 min after process start, a null projection must NOT re-arm (post-boot projections are computed from half-warm inputs and had been silently clearing active alarms).
- **entering / escalated / stale** → announce. `entering` = no prior priority; `escalated` = `RANK[desired] > RANK[announced]`; `stale` = `now − lastAnnouncedAt ≥ reannounceMs`. Re-announce cadence `RUNWAY_ALARM_REANNOUNCE_MS` = `max(1, BATTERY_RUNWAY_ALARM_REANNOUNCE_MIN ?? 60) × 60 s` (default 60 min).
- **de-escalation** (`RANK[desired] < RANK[announced]`) is held: a calmer tier must persist `ALARM_DEESCALATE_HOLD_MS` = 10 min before the latch steps down. This stopped a projection hovering at the critical↔high boundary (`hoursToEmpty` oscillating around 3.0 h while the EV charged) from re-announcing the *same* critical message on every re-cross (household heard it 4+ times in under an hour). Escalations are always immediate.

State (`{announcedPriority, lastAnnouncedAt, calmerSinceMs}`) is persisted atomically to `runway-alarm.json` (env `BATTERY_RUNWAY_ALARM_PATH`) so a restart mid-event doesn't re-announce. The clock uses the projection's own `generatedAt`, making it deterministic under test.

#### 2.5 Spoken messages

`runwayAlarmMessage(p, priority, grid)` produces context-appropriate speech (English + a Spanish second pass via `runwayAlarmMessageEs`):
- floor + grid backstopping → *"Advisory. Backup pool reached the reserve floor. The grid is available as backup; no action needed."* — or *"…Now drawing from grid power; no action needed."* only while measured grid import flows (`GridContext.importLive`, v1.186.3)
- critical + at floor → *"Critical alarm. Critical alarm. Backup pool is at the reserve floor. Non-backup circuits may lose power. Shed load or start the generator."*
- critical + `hoursToEmpty` → *"…projected empty in about N hours before solar recovers. Shed load immediately."*
- high + `hoursToEmpty` → *"…projected to deplete in about N hours… Reduce load now."*
- else → *"…projected to reach reserve in about N hours at the forecast load. Reduce consumption…"* (severity prefix leads).

#### 2.6 Reaching the audible path (index.ts)

A 2-min `setInterval` (index.ts) runs these steps in order:
1. Refresh the HA state cache (TTL-gated) when a grid-presence or host-power entity is configured.
2. In its own try block, update every secondary panel's drain-measured runway alarm (`panelRunway.ts`, v1.185.0, "at the current drain"). That drain exists only while every Core the panel lists as connected is online and reporting: with one of them dark, or the panel's own reading not fresh, no hours are projected and the alarm holds its state; only a pool at or under its reserve on a fresh panel reading is still announced. The panel's SoC ladder and reserve alerts do not depend on it.
3. `r = analytics.report('runway')`.
4. `runwayGridForTick = livePoolGridBackstop(store.get().devices, houseSnOf(store.get().devices))` (assigned synchronously *before* update so `onTrigger` reads the same grid state the classifier saw).
5. `runwayAlarm.update(r, runwayGridForTick)`.

`onTrigger(priority, message, messageEs)`:
1. `if (!isPriorityEnabled(priority)) return;` — honours the per-priority Alert-Settings annunciation toggles.
2. **`if (shouldGateRunwayAudible(runwayGridForTick)) return;`** — `shouldGateRunwayAudible` returns `grid.backstopping === true`. This is a belt-and-braces **audible-only** mute while the grid actively backstops (in case a transient `backstopping=false` let the classifier reach critical). Push + on-screen are untouched; off-grid → no-op.
3. `broadcast.announce(priority, message, messageEs)`.

Enabled unless `BATTERY_RUNWAY_ALARM_ENABLED=false`.

---

### 3. The battery-SoC floor alarm — `batterySocAlarm.ts`

#### 3.1 What it does

Fires an escalating audible announcement when the SHP2 backup-pool SoC crosses **down** through a threshold, with priority rising as the reserve gets lower. Like the runway alarm it is a **dedicated audible path** (`broadcast.announce` directly), because the normal pipeline only chimes for warning/critical and the user wants the 40 %/30 % (low-priority) crossings audible too. The matching on-screen alert is emitted by `alerts.ts` (and excluded from the broadcast condition so it never double-chimes).

The ladders and the store tick that feeds them live in `server/src/socLadders.ts` (`startSocLadders`, v1.187.22; index.ts before, which now only starts it): the house ladder with its grid-downgrade record (§4.5), one ladder per secondary panel, and the grid-drop re-escalation pass. The figure each ladder is fed on a tick is decided in `server/src/ladderFeed.ts` (v1.221.0; *SHP2-blind failover* below).

#### 3.2 The SoC ladder — `BATTERY_SOC_THRESHOLDS`

The built-in ladder below (`DEFAULT_BATTERY_SOC_THRESHOLDS`); the add-on option
`BATTERY_SOC_LADDER` (`<percent>:<priority>`, comma-separated; percent 1–99, priority `low`,
`medium`, `high` or `critical`, ordered highest percent first, a repeated percent keeping its
first entry; `parseSocLadder`, limits.ts) replaces it when at least one rung parses. The
audit-#24 reasoning below holds for the built-in ladder only.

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

10 % and 8 % are **critical, not high** (audit #24): `alerts.ts`'s `shp2-below-reserve` classifier treats any SoC under the default `backupReserveSoc ?? 15` floor as critical while off-grid, and 10 %/8 % sit below 15 %. A `high` here would have let a user who muted only "High" go silent on a genuinely reserve-floor-critical SoC. Reconciled upward only. (Note: `backupReserveSoc` is user-configurable; a reserve set far from the 15 % default can still let this fixed ladder diverge from the floor classifier at other pcts — this targets the concrete default-config off-grid disagreement.)

#### 3.3 Crossing detection, arming & hysteresis

`update(socPct, nowMs, beside)`:
1. **Null/non-finite SoC → no-op** (return).
2. **Coherence / slew guard** (see §3.4).
3. **First real reading with no persisted state** → arm only thresholds the battery is currently *above* (so a boot at 18 % doesn't re-announce 40/30/20), set baseline, persist, return.
4. **Gather all newly-crossed armed thresholds this tick.** A band is crossed when `armed && soc <= t.pct` (then disarmed). A band **re-arms** when `!armed && soc >= t.pct + REARM_MARGIN_PCT` (`REARM_MARGIN_PCT` = 2). The 2-point margin stops a value sitting exactly on a boundary from chattering.
5. **Announce ONCE for the most-severe band crossed** (v0.75.0). Since thresholds descend by pct, the last crossed entry is the lowest pct = highest priority.
   - **Calls per band:** `onCross(t, isPrimary)` still fires for **every** crossed band (so per-band bookkeeping stays complete) with `isPrimary=true` only on the worst; the consumer announces only when `isPrimary`. This collapses a same-tick multi-band crossing (a long-offline source returning at low SoC, or a fast discharge spanning bands in one ~60 s poll) to a single audible.
   - **A gradual discharge:** A normal gradual discharge (one band per tick) is unchanged, and **this collapse never drops the most-severe crossed band**.
   - **What can silence it:** What can still keep it silent comes after it: a priority switched off in Alert Settings, quiet hours and the broadcast's storm gates (section 6).

Since v1.221.0 one reading still speaks one line, and `socGridDispatch.ts` `spokenCrossing` decides which. Its percent is where the pool is: the deepest rung crossed, or, for a reading of the pool's stand-in (*SHP2-blind failover* below), the deepest one the pool stands at by it (`rungStoodAt`).

- **Which level is named:** At such a reading the panel's kept figure can cross a rung that the Cores passed long before: one body of 11 % refused by the plausibility guard and taken ten minutes later, with the pool read at 8 % by then, was announced as "Medium priority alarm. Backup pool at 15 percent." a minute after the critical for 8 %. It is now announced at 8 %.
- **Which priority is used**
  - Its priority, and with it the words and the tone, is that of the deepest crossed rung whose priority is switched on in Alert Settings.
  - On the grid a critical rung is announced as a low-priority advisory while a medium rung keeps its priority, so with the low priority switched off a reading through 20, 15 and 10 % said nothing; it is now a medium alarm at 10 %.
  - With every priority on, that is the deepest rung itself, as before, for a reading of the panel's own figure.
- **A reading of the stand-in**
  - A reading of the stand-in can arrive far below a kept figure. For it the priority is the highest one switched on among the rungs crossed and the one the pool stands at, with every priority switched on too.
  - On the grid, 20, 15 and 10 % in one reading are a medium alarm at 10 %. The same fall read rung by rung speaks the medium alarm at 15 % and the advisory at 10 %.
- **The log line:** Where the line is not the deepest rung's own, or no crossed rung's priority is switched on, one log line says so (`soc-alarm: 10% is announced with medium priority, a shallower rung's that this reading crossed too …`, `soc-alarm: nothing is announced for 10% — no priority this reading crossed is switched on in Alert Settings`).

**Everything the panel's own figure crosses is crossed (v1.221.0).** The engine keeps two arming maps: its own, and that of a ladder fed the panel's figure alone (`panelArmed`), which is what the version before was.

- **What a crossing says:** A rung the second one crosses at a reading is crossed, whether or not the stand-in crossed it before. A crossing says nothing of whether anyone heard it: announced in quiet hours it is refused, with its priority switched off it is not made, and on the grid it is an advisory whose critical waits for the grid to go.
- **What is spoken again:** So what the version before spoke is spoken at the same reading, and a level spoken on the Cores' word is spoken once more when the panel itself reads it, unless those words are the last message the broadcast played and that was less than ten minutes before (`SAME_MESSAGE_GAP_MS`, [chapter 10](10-audible-broadcast.md)).
- **The record of each rung:** `onCross` says of each rung which of the two crossed it (`own`: the panel's figure did), for the record of what is still owed (*Grid-aware priority downgrade* below).

#### 3.4 Coherence guard vs. transient zero (v0.54.4)

The physical-plausibility guard prevents the SHP2's `backupIncreInfo` briefly reading 0 on an EcoFlow-cloud reconnect from laddering the whole 50→2 % cascade (as it did on 2026-06-21 18:12). A single-tick drop is ignored (not fired, and the baseline is **not** advanced, so it self-heals the instant a real read returns) when **all** of:
```
initialized && lastSoc != null && lastSocAtMs != null
&& nowMs − lastSocAtMs <= SLEW_BASELINE_MAX_AGE_MS   (10 min)
&& lastSoc >= HEALTHY_BASELINE_PCT                    (30 %)
&& lastSoc − soc > MAX_PLAUSIBLE_DROP_PCT             (25, env BATTERY_SOC_MAX_DROP_PCT)
```
The guard **only** fires from a *fresh, healthy* baseline: a real deep discharge reaches 0 from an already-low (< 30 %) baseline where the guard is inactive and the critical bands must still fire; and a real discharge is gradual (each tick well under the cap).

- **After a gap**
  - The `SLEW_BASELINE_MAX_AGE_MS` bound means that after a gap of more than ten minutes in which the ladder was fed no figure (the add-on stopped, or no pool figure and no Core to read) the stale baseline is not trusted — the first fresh read re-baselines instead of being wrongly rejected.
  - A panel that is dark with its last percent still on show is no such gap: that percent is fed at every tick (the borne-out fall below is for its return).
- **What it backs up:** This is the depth backstop for the rare perfectly-coherent zero the source coherence gate (`ecoflow/project.ts coherentBackupPool`) can't distinguish from a real empty pool.

A reading taken from the pool's stand-in (*SHP2-blind failover* below, v1.221.0) is not held back by this guard; `beside` is the panel figure it is read beside. The guard is against one false body of the panel.

- **Why the stand-in passes:** The stand-in is a mean of every Core of the pool that has stood for ninety seconds, is never above the panel's figure, and can stand far below a figure the panel has kept for hours; refused, it went unread for ten more minutes.
- **The baseline stays the panel's**
  - The baseline stays the panel's: with the ladder on the stand-in it is the kept figure that the guard judges, and takes for its baseline or not, so the baseline in memory and on file is, reading for reading, that of a ladder fed the panel's figure alone.
  - An outage ends with the panel's reconnect, and that is where the false zero comes: judged against a stand-in of 24 %, under the healthy floor, a first body of 0 % would have spoken "at 2 percent"; the kept 80 % refuses it.
- **Readings the Cores confirm**
  - The Cores can bear out a reading the guard would refuse: one no more than `STAND_IN_CONFIRMS_PCT` (5 points) below the figure last taken from them (`taken`) is taken at once, and the baseline stays where it was.
  - It is then itself the figure last taken, so a run of such readings is taken, each within five points of the one before. The first reading of the panel's own figure, or of the fallback mean, that the guard does not refuse ends it.
- **Another house panel:** When the house role moves to another panel that figure is forgotten and the rungs crossed on the first pool's Cores' word are armed again (`forgetCores`): one pool's Cores bear out nothing of another's, and spend none of its rungs.
- **All other readings:** A reading of the panel's own figure, new or kept, and the fallback mean are otherwise guarded as before.

A fall the panel itself bears out is taken since v1.225.0 (`LadderFeed.borneOut`, from `DeviceSnapshot.poolRead`): three different bodies over ninety seconds or more give the percent, and the pool had last been read more than ten minutes before the first of them (snapshot chapter, *Grace-hold + slew guard*).

- **The delay before**
  - The age of this guard's baseline is that of the last tick, and through an outage of hours the kept percent is fed at every one.
  - A pool that had fallen from 80 to 9 % while the panel was not read was therefore refused for ten minutes after its return, on top of the ten for which the store still showed 80, and its critical was spoken only then.
  - Such a fall is now the new baseline at once.
- **Still guarded:** One body, a shorter run, and a run over a pool read within the last ten minutes are guarded as before; one single answer between the last reading and the run does not count as a reading, for ten minutes at the most.

#### 3.5 State persistence

`{armed: Record<pct,bool>, lastSoc, lastSocAtMs}` persisted atomically to `battery-soc-alarm.json` (env `BATTERY_SOC_ALARM_PATH`). Persisted on any crossing/re-arm, or on the `BASELINE_PERSIST_THROTTLE_MS` = 5 min throttle so the on-disk baseline stays fresher than `SLEW_BASELINE_MAX_AGE_MS`, keeping the slew guard active across a quick restart (SHP2 reconnects often coincide with add-on restart boundaries).

Since v1.221.0 the file says what is known beside the panel's own figure as well.

- **The ladder's own entries:** `armed`, `lastSoc` and `lastSocAtMs` are those of a ladder fed the panel's figure alone, saved when that ladder saves them, so an earlier version, put back, stands where it would have stood. `early` lists the rungs crossed on the Cores' word besides, and `taken` is the figure last taken from the Cores (*Coherence guard* above).
- **The consumer's entries:** Three entries are the consumer's: `downgraded`, the rungs whose own alarm is still owed for the moment the grid goes, `told`, those of them already spoken once on the Cores' word (*Grid-aware priority downgrade* below, both), and `standIn`, what the ladder holds of the pool's Cores beside a kept panel figure (*SHP2-blind failover* below).
- **When the entries are written**
  - These entries are written with every save of the engine, so a crossing that disarms a rung and records its advisory is one atomic write. The consumer writes them itself with `save()` when they change between crossings.
  - Such a change is a record spoken, marked or dropped by the grid-drop pass, or a stand-in that moved to the other side of a rung or is held beside another figure or panel (`holdKey`).
  - Neither a rung crossed on the Cores' word nor `save()` moves the baseline on file: after a restart the guard above is measured from its age. `save()` writes nothing before the first reading.
- **At a start** a record is taken back only for a rung of the ladder that is disarmed, and a stand-in only beside a complete arming state; a file of an earlier version reads as none of these. Before, the records lived in memory: a pool that crossed 10 % on the grid, then a restart, then a grid drop, said nothing until 8 %.

#### 3.6 On-screen banding helpers (pure, consumed by alerts.ts)

- `activeSocBand(socPct)` — the lowest threshold the SoC is at or below (the single on-screen "backup low" band).
- `activeSocBandWithHysteresis(socPct, prevBandPct)` (v1.17.0/F15) — adds the ladder's 2 % re-arm margin to the on-screen band. A deeper crossing takes effect immediately; the held band clears/ascends only once SoC climbs *above* `band + 2`. Pure banding had 399 on-screen rises in 30 days vs ~115 real crossings (3.5× churn) polluting cleared-history and the auto-silencer's training data.
- `socAlertSeverity(priority)` — stamps `{severity, source:'threshold', priority}` so the web/TUI `priorityOf()` derives the same ISA tier as the audible. Always `source:'threshold'` (a real measurement, not a learned forecast); Medium is carried by an explicit `priority` field rather than faking `source:'learned'`.

#### 3.7 SHP2-blind failover (`socLadders.ts`, v1.8.0/F3)

The ladder's own figure is the SHP2 backup-pool %; the 30-day review found blackouts (42.2 h, 25.8 h) in which the pool crossed 50/40/30/20 % while the ladder sat dark for 17.8–20.8 h. When `backupBatPercent` is null, the ladder tick (`socLadders.ts`) falls back to `housePoolFallbackSoc(devices, lastKnownRoster)` (the pool *is* those batteries).

- **Which Cores are averaged**
  - With one panel that is `homeFleetMeanSoc`, whose membership comes from the live roster, then the persisted last-known roster (v1.117.0), then every Core off the bench-spare floor (`benchSpareFloor`: `BENCH_SPARE_SNS` when set, which replaces the built-in `SPARE_DPU_SNS` literal rather than adding to it, v1.191.0).
  - On a two-panel plant it is the house panel's own Cores only (v1.185.0). It returns null only when no Core is reporting, where `update(null)` is a safe no-op and the reserve-blind warning + offline alerts are the signal.
- **Outages with a kept percent**
  - The field is not null in every outage. The store keeps a panel's last projection while the panel is listed offline (no quota is asked of an offline device), while its quota fails and while the cloud replays one body.
  - Until v1.221.0 the ladder went on being fed that kept percent. With a panel dark at 80 % and its Cores falling through 40, 30 and 20 %, no rung sounded.
- **When the percent is gone:** The percent is gone only after a restart, which starts with no projection of a panel it has not read, or, past the store's three-minute grace hold (`BACKUP_POOL_GRACE_HOLD_MS`), with bodies that lack a pool figure or whose percent stands more than five points from their own remaining energy over capacity (`coherentBackupPool`).

**The stand-in beside a kept figure (`ladderFeed.ts`, v1.221.0).** While a panel's pool figure is only kept, its ladder is fed the lower of that figure and the pool's stand-in (`ladderFeed`). The rule is the same for the house panel's ladder and for every other panel's, each on its own figure and its own Cores:

- *Kept.* The store stamps the percent it shows with the arrival of the body that brought it (`DeviceSnapshot.poolRead`, [chapter 2.1](02-1-cloud-protocol-and-snapshot.md)).
  - **What leaves the stamp alone:** A replayed body, an old one served again after others (the last 64 answers are kept, each with the time it first arrived), a failed quota, the online flag and a body over which the store shows the figure it holds do not move the stamp.
  - **From when it is kept**
    - A figure is kept from `LADDER_PANEL_KEPT_MS` (10 min) after the stamp, or where this process has no stamp for it (a figure of before the restart, `panelPoolFigureKept`), and, since v1.225.0, from the first older body on that the cloud serves after it (`DeviceSnapshot.shownBodySinceMs`): the store keeps the newer figure on show over that one.
    - Until then it is read alone, so a few missed polls change nothing. A stamp ahead of the host clock (the clock set back) reads as not kept: the figure is read alone, as before this version.
- *The stand-in* is the mean of every Core of the pool's roster (`poolCoresMeanNow`), each at the percent its own MQTT stream last carried (`coreStreamPercent`, `DeviceSnapshot.stream`).
  - **When a Core counts:** A Core counts while it is listed online, and a message of the present unbroken run of its stream carried the unit percent and something bore that percent out. That run must not have been silent for more than `SHP2_READBACK_STALE_MS` (5 min), and no stamp may lie ahead of the clock. Its projection, which REST bodies also write, must show the same percent within `CORE_PERCENT_AGREE_PCT` (1 point).
  - **What bears a percent out**
    - A percent is borne out (`coreStream.ts`) when it stands no more than `STREAM_STEP_PCT` (2 points) from the one last taken in the run, or within a point of what the Core showed just before the message.
    - It is also borne out when it stands no more than two points from what the percent message before it carried (the stream has said it twice), or when a later REST body shows it within a point.
    - Until then the Core is not read at all: its newest word is another than the percent last taken. That one counts again where a REST body with new content shows it (the odd message was the wrong one); a body served again says nothing of the kind.
  - **One wrong message:** So one wrong message moves a Core by two points at the most, and the mean of three equal Cores by two thirds of a point. In a pool of one Core it moves the whole figure: there it can have a level announced two points early, or one just announced said once more, as one wrong body of the panel can.
  - **REST bodies alone:** A REST body alone never counts: the cloud can serve a body again, and such a body cannot be told from a reading.
  - **Whose Cores are read**
    - The roster is the panel's own (`housePoolRoster` for the house pool: its live connected sources, else the remembered roster, and on a plant with several panels the house panel's own; `panelRoster` for another panel); with no roster known no stand-in is read, where the fallback above would average every Core that is not a bench spare.
    - With one Core of the roster not so read no mean is read, and neither where a Core of the roster is one of another panel's, as that panel lists them now or listed them last.
  - **Panels with empty slots:** A panel whose last body says that its slots are empty has none, however old that body is, because it is newer than what the panel listed before it (`coresOfOther`; not where the cloud is serving an old body of that panel again).
- *Weighed as the panel weighs it.* Each Core counts by the full capacity the panel's last body gives its slot, and the mean is read only where that body gives every Core of the roster one and they add up to the capacity of the pool its percent is of, within `POOL_OUT_CAP_TOLERANCE_WH` (1,024 Wh): a panel can list a Core as connected and leave it out of its pool, and its percent is then of the others alone. The mean is rounded to a whole percent as the panel shows its own (`standInPercent`, a half going down).
- *Ninety seconds.* The stand-in is the highest value the complete mean had at any moment of the last `STAND_IN_CONFIRM_MS` (90 s), and exists only once the Cores have been read complete for that long without a break (`watchStandIn`, `confirmedStandIn`): one low reading among true ones drives no rung. The Cores are watched while the panel still reports, so the ninety seconds are already behind the stand-in when the figure is first only kept.
- *Held for thirty minutes, beside its own panel.* Between complete readings the ladder holds the last stand-in (`LadderStandIn`), saved in the ladder's state file (*State persistence* above).
  - **What is held, and why:** It holds the percent, when it was read, the panel figure it is held beside, and the panel whose Cores it is the mean of. Going back up to the panel's older figure re-armed the rungs between the two, and they were spoken again when the Cores were next read.
  - **A higher reading:** A held stand-in follows a complete reading above it on the tick it is read (`standInSeenNow`: down only once it has stood, up at once).
  - **When it is dropped**
    - It is dropped when the panel's own figure is read from a new body. When it is older than the body that brought the figure now shown. `STAND_IN_HOLD_MS` (30 min) after the last tick that read a mean which had stood its ninety seconds, or one above it.
    - Beside another panel's figure (the house role moved). And, restored from the file, when the panel no longer shows the percent it was held beside.
  - **With the cloud out:** With the whole cloud out nothing ticks a ladder, so whoever asks what it reads is answered by the clock (`feedAsOf`): a stand-in no tick has renewed for thirty minutes is not reported as held, and no grid verdict is taken on it.
- *No pool figure.* With `backupBatPercent` null the feed is the fallback above, unchanged, and so is the grid verdict it is judged by. What is held waits through such ticks for the figure it stands beside, unless the fallback mean stands `REARM_MARGIN_PCT` or more above it.

The fed figure is never above the panel's own, and the engine crosses besides whatever the panel's figure alone would cross (*Crossing detection* above).

- **When a rung is spoken**
  - So beside a kept figure a rung is spoken at the same tick as before or sooner, never later, and what the kept figure owes is still spoken on it.
  - One such case is a drop the engine was refusing as implausible when the outage began, accepted once its ten-minute guard has run out. The other is the critical form of a rung already spoken as an advisory, when the grid drops.
- **The reserve floor:** While the Cores stand in, the reserve floor of the grid verdict is judged by their percent as well as by the kept one (*Staleness fail-safe* below).
- **With no Core heard** on its own stream, which is every plant with no Core reporting, and nothing held of an earlier reading, the feed is the kept figure on every tick, as before.

The limits of the rule:

- The ladder cannot follow the pool back up during an outage: it is never fed more than the kept figure, and a rung re-arms two points above its level, so a rung at or above the kept figure, or less than two points under it, re-arms only when the panel reports.
- A level spoken on the Cores' word is spoken once more when the panel reads it, or answers without a pool figure and the fallback mean is read in its place; and once more each time a hold has run out and the Cores are next read under it.
  - **After a far fall:** The panel may come back more than 25 points under the percent it last showed. The guard above then keeps the figure from the panel's own map for ten minutes, or, since v1.225.0, until three different bodies over ninety seconds bear out a fall of a pool not read for more than ten minutes. The level is spoken after that.
  - **Borne out by the Cores:** Where the Cores bear that first reading out it is taken at once, and a rung it crosses is spoken then as well.
- A held stand-in can stand below the pool, for thirty minutes at most, where a Core goes unheard while the pool recharges. `reserve-alarm-blind` then says that the ladder is holding it, with its age ([chapter 8.1](08-1-alerts.md)).
- No stand-in is read where a Core's stream is not heard, however good its REST bodies.
  - **Other cases without one:** Where the outage began with a slot out of the panel's pool, or with a last body that gives a slot no capacity. After a restart with the panel offline, until ninety seconds after the panel's first body. And where another panel that does not report listed a Core of this pool in its last body.
  - **What is read instead:** The ladder then reads what it read before this version: the kept figure, or after such a restart, where the panel shows none, the mean of the Cores listed online, at once. What the file holds waits beside that mean, unless the mean stands two points or more above it.
- A Core whose stream goes on while the cloud serves one old body of it is read only from a percent message to the next poll: the old body then shows another percent. No complete mean stands ninety seconds while the pool moves, so the ladder follows such a pool up and not down: it holds, and after thirty minutes reads the panel's last figure, and the log and the card say so.
- Two showings of a Core's percent that agree are believed: a wrong percent that both its stream and its REST body carry, or that its stream sends twice, is a reading.
- A false body of the panel within five points of the figure last taken from the Cores is believed: with the Cores last read at 5 % or less, one body of 0 % speaks the 2 % rung.
- With the panel dark often nothing at all is heard of the grid, since the panel can be its only source. A rung of 10 % or below crossed on the Cores' word is then announced as critical, with the grid there or not, as this ladder announces it wherever it knows nothing of the grid. Before this version the ladder said nothing there until the panel came back.
- An old body of the panel is told from a new one by the panel's upload mark ([chapter 2](02-1-cloud-protocol-and-snapshot.md), *Cloud shadows and the sticky clocks*). Where its answers carry none, and for the first answer after a restart that found no `shadow-witness.json`, one of a grid loss that is over is taken at its word, and a critical still owed is announced with the grid there.
- An announcement on the Cores' word goes through the same broadcast as every other. That keeps one refused announcement for another try while no speaker answers ([chapter 10](10-audible-broadcast.md)), so one of these can take the place of another alarm's line that was waiting, or keep it from a later one, the ladder's own next level included. In a restart of Home Assistant with the speakers away for three and a half minutes, a 10 % read on the Cores was heard five minutes late, and the 8 % that the panel itself read in between was not heard.

The on-screen `backup-soc` band and its push stay on the panel's figure; where an announcement on the Cores' word is refused, the log says so (`… — this is the Cores' reading: the battery card and its push read the panel's own figure`).

- **Log: stand-in read or held**
  - One log line marks each change of what a ladder reads beside a kept figure.
  - It reads `soc-ladder: <panel>: its pool figure (…) was read 10 min ago or longer, or before the add-on started, or before the older bodies the cloud serves — its SoC ladder reads the mean of its Cores (…), which is lower`.
  - Or it reads `… holds the mean of its Cores read <n> min ago (…), which is lower`. Another form is `… no newer mean of its Cores has stood for 90 s — its SoC ladder still holds the one read <n> min ago (…) …`.
  - Another is `… its SoC ladder reads the mean of its Cores again (…) …`.
- **Log: other readings**
  - A further form of the log line is `… the mean of its Cores (…) is not below the panel's last figure (…) — its SoC ladder reads that figure`.
  - It can also be `… no mean of its Cores from the last 30 min is held — its SoC ladder reads the panel's last figure (…)`.
  - It can be `… the panel shows no pool figure now — its SoC ladder reads the mean of its Cores listed online (…)`, or `… reads nothing`. At the end it is `… its SoC ladder reads the panel's own figure alone again (…)`.
  - Each says what the ladder reads and no more of why than the rule knows; a plant with no Core heard writes none.

**v1.92.0 — pool membership is resolved from the SHP2's own connected-source roster, not from the static `SPARE_DPU_SNS` literal.**

- **How membership is resolved:** `isHomePoolDpu(sn, connectedOrDevices)` returns `connected.has(sn)` when the roster is known and falls back only when it is empty (the panel itself cloud-dark): to the last-known roster since v1.117.0, then to "not on the bench-spare floor" (the spare literal then; `BENCH_SPARE_SNS` when set since v1.191.0), which errs toward *including* a device.
- **The incident behind it**
  - Motivating incident: a physical reconfiguration moved an allowlisted bench unit onto a panel slot and a home Core off it, inverting the literal.
  - The allowlist-only filter then averaged the bench unit and dropped a live pool member — and because a bench unit charges independently, the reported mean acquired a hard floor of `benchSoc / 3`.
  - Measured with the bench unit at 63 %, the fallback could not read below 21 %, so the 15/10/8/4/2 % rungs — the entire critical half of the ladder — were unreachable during exactly the SHP2-blind window the fallback exists to cover.
- **Guards and second use:** Guards are mutation-proven load-bearing (`scripts/mutate-pool-membership.mjs`, 6/6), including an exemplar that reproduces the shipped defect verbatim. The same resolver now gates the reconnect auto-audit's device set (§12e), which previously exempted a live home Core while watching a bench unit.

#### 3.8 Boot gate (`socLadders.ts`, v1.187.22)

Until the store is hydrated (`SnapshotStore.firstPollSettledAt`: the first poll has asked every listed-online device for its quota), a tick reads a partial device map: the device list has landed, but only the devices that already answered carry a projection.

- **The reboot of 2026-10-12:** After a host reboot on 2026-10-12 the first tick carried no panel pool % and only one of the three roster Cores; the fallback mean (§3.7) read 49 % against a real 52 %, the armed 50 % rung was spoken, and the real crossing was spoken again twenty minutes later.
- **What the gate holds**
  - The ladders are a dedicated audible path (`broadcast.announce`), outside the broadcast's boot holds, so they now gate themselves. The house ladder, every other panel's ladder and the grid-drop re-escalation (§4.5) are fed only once the first poll has settled (`socLadderBootGate`; the gate latches open).
  - The wait is bounded by `BOOT_HYDRATION_MAX_MS` from start, the alert monitor's bound, default 30 s (`ALERT_BOOT_HYDRATION_MAX_MS`; `0` disables the wait). Past the bound the ladders are fed the data that exists, exactly as before, so a cloud outage at boot never holds a real alarm for good.
- **When it opens:** The `hydrated` event and the bound each run a tick, so the first hydrated value is evaluated at once, not on the next change; the live roster is still noted on a withheld tick.
- **Log lines:** One log line is written when the gate first withholds a tick (`soc-ladder: withholding the SoC ladders until the first poll settles …`, with what the house pool, or its fallback, reads). Another is written when it opens (`soc-ladder: the first poll settled <n> ms after start …`, or a WARNING when the bound opened it: `no complete poll within <n> s of start …`).

---

### 4. Grid backstop resolver — `gridState.ts`

#### 4.1 What it does + why

The resolver was built (v0.23.0) on the premise that the SHP2 cloud telemetry exposes no grid-presence field. That left grid *import* watts, zero whenever PV/battery covers the load even when the mains are live, and an operator-provided HA entity, corroborated by live import.

- **The panel's own flag:** v0.89.0 found the panel's own flag (`pd303_mc.masterIncreInfo.gridSta`, value-1-only). It is additive when it reads Grid OK, and since v1.178.0 a veto on a declared grid when it does not (4.2).
- **The question it answers:** `resolveGridBackstop` answers one question for the floor/runway/SoC alarms: **is the grid backstopping the home right now**, such that the pool reaching its reserve floor merely transfers to mains (non-event) rather than risking a local outage (emergency)?

#### 4.2 Signals combined (`resolveGridBackstop`)

| Signal | Function | Threshold |
| --- | --- | --- |
| DPU AC-in import | `computeGridImportWatts` | `GRID_IMPORT_WATTS` = 5 W; scoped **strictly** to SHP2 source SNs; **0 if source identity unknown** (a wall-charging spare must not masquerade as house grid); only Cores whose content-change clock (`contentChangedAtMs`, v1.181.0; `lastTelemetryAtMs` in v1.179.0) is within `SHP2_READBACK_STALE_MS`. The sources of any panel freshly reporting no grid are dropped (v1.181.0, applied per panel since v1.185.0) |
| SHP2 main-line grid | `computeHomeGridWatts` (`wattInfo.gridWatt`) | `HOME_GRID_IMPORT_WATTS` = 25 W; **0 unless a fresh readback** (`shp2ReadbackFresh`, v1.179.0; offline/shadowed only before — a frozen sample must not fabricate presence) |
| SHP2 own grid flag | `computeShp2GridConnected` (`pd303_mc.masterIncreInfo.gridSta`, value-1-only) | true=Grid OK / false=islanded / null=unknown; **null unless a fresh readback** (`shp2ReadbackFresh`: online, a REST quota within `SHP2_READBACK_STALE_MS` = 5 min, not shadowed — v1.179.0; online-and-unshadowed only before); burst-gap immune |
| HA entity | `interpretGridEntity(GRID_PRESENCE_ENTITY)` | on/true/home/…→present; numeric voltage >50→present; unavailable/unknown→null |
| Standing declaration | `GRID_AVAILABLE=true` | Coarse fallback when no entity configured |

Derived flags:
```
importLive = importWatts ≥ 5 OR homeGridWatts ≥ 25          # positive, unambiguous
declaredRaw = entity configured ? (entityPresent === true) : gridAvailableFallback
declared    = declaredRaw AND NOT gridMeasuredAbsent   # v1.178.0 veto: ANY panel's LAST not-OK reading (panelVetoes; v1.185.0 all panels by identity; a reading at or before a v1.184.0 operator clear does not count), or the persisted reading when no panel device exists (v1.180.0)
present     = importLive OR declared OR shp2GridConnected===true
```

**Measured-absent veto (v1.178.0).** A declaration is an operator's statement; a panel reading other than "Grid OK"
(value-1-only: `gridSta` 0 = grid not detected, 2 = out of spec, the panel islands onto the batteries; an undocumented
code is not "Grid OK" either) is a measurement, and it now outranks the declaration everywhere, not only at the reserve
floor.

- **Before the veto:** Before, a toggle left ON through a surprise outage kept the resolver `backstopping` until the
  pool neared the floor: the runway audible was gated silent, `runway_projection_islanded_only` read ON and `off_grid`
  OFF — the hours of warning in which to shed load or start a generator were lost.

The veto reads the panel's **last** reading (`projection.gridConnected`). It falls back to `lastGridReading`, the last
REST reply that carried `gridSta`, when the latest reply omitted the `pd303_mc` subtree. It does not read
`shp2GridConnected`, which is online-gated.

- **What clears it:** The veto clears on evidence, never on silence: a newer reading of Grid OK, or the operator's
  "Grid is back — clear" while the panel is not being read ("Surviving a restart" below). Measured flow (`importLive`)
  proves the grid regardless of `gridSta` while it flows, but does not clear the veto.
- **While the panel is silent:** Offline, cloud-shadowed (`contentStaleSinceMs`), unrefreshed and just-reconnected
  panels, and replies without `gridSta`, all keep vetoing on the last not-OK reading — across an add-on restart too
  (v1.180.0, "Surviving a restart" below).
- **Lifting it on silence**
  - Every way of lifting the veto on silence that was tried republished "grid present" in the middle of an outage: a
    cloud-replay shadow latch (2–4 a day on the reference plant, up to 16 min), a cloud-offline panel (an outage that
    also takes the ISP down), a wall-clock age on an unrefreshed reading, and a 6 s `/status` blip.
  - Each one dropped `off_grid`, dropped `load_shed_recommended` (so automations could restore shed loads) and
    re-gated the runway audible.
- **The accepted cost:** The cost of stickiness is a stale "no grid" if the grid returns while the panel is dark: an
  early alarm, the accepted direction.
- **Fields that assert nothing:** A field the panel never reported (no reply ever carried `gridSta`) vetoes nothing.
  The presence term is the opposite: a stale "1" asserts nothing (see Presence freshness, below).
- **The reason text:** The resolver's reason names the code the panel reported and says when it is a last reading —
  panel offline, data replayed, or the latest reply without `gridSta` ("grid declared present but the SHP2 reports
  grid not detected (gridSta=0) (last reading; panel offline) — not backstopping").

**Presence freshness (v1.179.0).** `computeShp2GridConnected` returned the panel's flag whenever the
panel was online and not shadowed, with no look at the reading's age.

- **How it went stale**
  - So a stale "Grid OK" asserted presence, the missed-alarm direction, on two paths. An
    OFFLINE→ONLINE `/status` flip re-exposes the pre-offline sample before any quota lands
    (`setDeviceOnline` never touches the projection or `lastQuotaAtMs`). And a quota fetch that keeps
    failing with the panel still listed online left it standing indefinitely.
  - Either made `present` and `gridStaBackstop` true with no grid: the runway audible gated, SoC
    crossings spoken as "drawing from grid power", `off_grid` OFF, `shp2_grid_connected` ON.
- **What the flag needs now:** The flag now needs `shp2ReadbackFresh` — the same shared gate (and
  window) the night-charge readbacks use. Since v1.225.0 it also refuses a body that first came
  longer ago than the window, on show because the cloud goes back to old ones ([chapter 2.1](02-1-cloud-protocol-and-snapshot.md)):
  every poll was answered, and an import of an hour ago counted as live.
- **Measured flow**
  - The measured-flow terms had the same hole and a stronger effect, since `importLive` is exempt
    from both floor guards: a `gridWatt` frozen mid-charge (7–8 kW at the floor) muted an at-floor
    outage outright.
  - `computeHomeGridWatts` takes the same gate, and `computeGridImportWatts` counts a Core only while
    its content is fresh within the same window.
  - Since v1.181.0 that is the content-CHANGE clock `contentChangedAtMs` (moved only when
    `dpuContentWitness` — power and pack flows, SoC, battery volts/amps — differs), because a REST
    200 replaying a cached Core body still advances `lastTelemetryAtMs`; and a fresh panel reading of
    no grid zeroes Core import outright, since the Cores draw grid only through the panel.
- **Poll cadence and timeouts**
  - Quotas arrive every ~60 s, so the burst-gap behaviour is untouched.
  - The window assumes that cadence holds, and undici's default request timeouts (300 s, equal to the
    window) would let a single hung read hold the serial poll loop past it — a risk, not an observed
    incident (the one 540 s `/device/list` gap in the log was a connect-timeout outage on the normal
    cadence).
  - EcoFlow READS now carry `ECOFLOW_REST_TIMEOUT_MS` = 30 s, so a hang is an ordinary poll failure.
- **Writes keep the defaults:** WRITES (`PUT`, `sendCommand`) keep undici's defaults: a slow reply
  may still mean the command landed, and a reserve revert failed at 30 s and re-sent three times
  would escalate to a spoken "reserve stuck" critical with the panel already restored.
- **A short status blip:** A 6 s `/status` blip does not drop a reading that is still fresh: dropping
  it would remove the gridSta backstop at the floor between charge bursts, the false critical this
  term exists to close.
- **Residual, cost and veto**
  - Residual: a pre-outage "1" can still assert presence until the next successful quota, at most
    `SHP2_READBACK_STALE_MS` after the last good one, whether the panel went dark or its polls began
    failing as the outage began; the at-floor pool-discharge guard still applies.
  - The cost runs the other way on a healthy grid: a REST outage of more than 5 minutes at the floor
    during a grid charge withdraws the gridSta backstop, and the floor alarm speaks, because nothing
    can vouch for the grid.
  - The declared-grid veto is unaffected: it reads the last reading, however stale.

`presenceUnknown` (v1.179.0) is true when `present` is false only because nothing can be
heard — no veto reading, no fresh not-OK reading, no usable entity reading off. The
night-charge actuator and force-charge receive `gridPresent: null` then, not false: both treat
null as "do nothing", so a stale panel no longer ends a night's buy or switches force-charge
OFF on no evidence.

`staleWord` (v1.225.0): `present` is false, and all that reports the grid absent is the last word of a
panel that is not being read now (no fresh readback).

- **How it comes about:** It fell silent on it, it is from before a restart, or it is the "grid not
  detected" of a power cut that took the internet along: the cloud goes on answering with that one when
  both are back, for up to 13 minutes on record.
- **The night charge** gets `gridPresent: null` then as well. Before, such an answer
  ended the night for good, with the grid there: the reserve was written back, and force-charge was
  switched OFF or never came ON.
- **A loss that is read**
  - A loss that is read ends the night at once, as ever, and so does the last word of a panel that is read
    and says nothing of the grid any more.
  - An end that has begun goes on: where the restore of the reserve does not get out, the cut having taken
    the way out too, it is tried again until it is written or the grid reads present (`revertGridLossAbort`
    on the night's record).

`okUndisputed` (v1.226.0): the panel says Grid OK on an answer that is a fresh readback now, the word itself was
sent no more than five minutes ago (`gridWordAtMs`, [chapter 2.1](02-1-cloud-protocol-and-snapshot.md): the rest
of an answer can be younger than it), and nothing else read here is against it.

- **Evidence that stands against it:** That is: no panel's last word is an absent grid (the declared-grid veto),
  a usable presence entity does not read off, and the Cores do not measure a drain (`coresMeasureDrain`, below).
- **What it says and where:** It says that the grid is there in a reading without a measured import, never that
  the grid carries the house (`backstopping`), and it is false for a panel that is not being read. A panel that
  says Grid OK with the grid gone is told only by the falling pool where no Core reports. One reader: the reserve
  alarm, under a reserve this add-on raised ([chapter 12](12-configuration-deployment-security.md)).

`goneNow` (v1.228.0) is the other side of it: `present` is false, and something reports the grid absent as of now.

- **What reports it absent:** That is a usable presence entity that reads off, or the house panel, to which every charge
  is written, while it is being read and its "no grid" was sent in the last 25 minutes (`GRID_GONE_WORD_MS`) by
  `gridWordAtMs`, also where the latest answer leaves the word out (`gridWordRead`).
- **Why a word's age counts**
  - The pool and the watts of an answer can move on beside a word of an outage that is over. The limit lies between two
    figures. The panel's message with the word stands still for more than five minutes half of the time and longer
    ([chapter 2.1](02-1-cloud-protocol-and-snapshot.md)).
  - And a charge may start up to half an hour late, so a raise that waits on a word which only stands still goes all the
    same, unless that word was sent later than five minutes after the window's opening.
- **Who reads it:** It is read by the raise of a reserve ([chapter 15.2](15-2-night-charge-writes.md)), which such a
  word would have held back all night, and for the reason given where a charge did not start. What ends a charge that
  runs asks for no age, as before.

`knownGone` (v1.221.0) tells the two reasons for `backstopping` false apart.

- **Nothing reports the grid present**
  - It is true where the grid is known not to carry the pool: nothing reports it present and something reports it
    absent. That something is a panel's last reading not Grid OK, a fresh not-OK reading, or a usable entity reading
    off.
  - It is not enough if it is only a body of the panel that the cloud has served again after a newer one (`bodyOlder`,
    [chapter 2.1](02-1-cloud-protocol-and-snapshot.md)). Since v1.225.0 such a body is on show only where no newer one
    is there to be shown, after a restart as a rule.
  - What that one says is what the panel saw then, in a grid loss that may be over. It vetoes a declared grid as before;
    `oldWord` is then true, and nothing is known.
- **The Cores measure a drain**
  - It is also true where the pool is known to stand at or under its reserve now, no fresh reading of the panel says
    Grid OK, and the Cores measure a drain (`coresMeasureDrain`).
  - The Cores counted are those of the panels' rosters whose own stream has sent the power of every one of their packs
    within `DRAIN_STREAM_FRESH_MS` (150 s). Together they give more than `SLOT_UNMETERED_DRAW_W` (100 W) for each, where
    a Core draws 65 to 85 W from its packs for itself.
  - Where two or more are heard, at least two give that much each. The three Cores did so in 98.8 % of 24,132 recorded
    minutes in which they carried the house, and in 99.6 % at 30 % and below.
- **Where the pool stands now**
  - Where the pool stands now is the ladder's word (`atMostPct`, from `poolAtMostPct` in `ladderFeed.ts`): the panel's
    own figure while the ladder reads it, else the mean of its Cores that the ladder reads or holds beside the kept
    figure, and a point (`CORES_MEAN_SLACK_PCT`: over 70,171 recorded minutes the two stood within one of each other in 99.9
    %).
  - Either counts only by a reading no older than those of the drain (`POOL_LEVEL_NOW_MS`, 150 s): an older percent says
    nothing of now.
- **Why an older percent misleads**
  - Judged by the one its panel kept, a pool restarted at 8 %, its panel dark from then on, was at its reserve at 43 %
    the next evening, and that evening's ordinary discharge was a grid gone: a critical for 8 % was spoken.
  - Judged by one of five minutes before, the same was said at sunrise, when the cloud's copy of the panel stood still
    at 10 % while the sun lifted the pool to 11 and the panel gave the house back to it.
  - With neither, and where the panel shows no figure at all, a drain says nothing.
- **The reserve without slack:** The reserve is taken without the slack of the floor test (`atReserve`): between the two
  the panel has not handed the house over, and the pool goes on giving with the grid there, as on every evening.
- **What is no drain**
  - What one Core of several gives to its own sockets, or to another Core it charges, is no drain of the pool.
  - Where only one Core is heard, or the pool has only one, it cannot be told from the house, and at the reserve it can
    stand for a grid gone while the grid carries the house.
  - The polled pack power is not read, because the cloud's REST body goes on giving each pack's last non-zero reading
    after a handover to the grid.
- **Where nothing is heard**
  - `knownGone` is false where "not backstopping" is only the safe answer to nothing heard: the panel is dark, or the
    pool stands at its floor with no import measured and a drain can be neither seen nor ruled out.
  - The second is so in the first poll after every start of the add-on, and all the time where no Core reports. It can
    be true beside `presenceUnknown`: no source says a word of the grid, and the Cores measure the drain at the reserve.
- **Who reads it:** Only the SoC ladders read it, for a critical still owed from before (*Grid-aware priority downgrade*
  below); every other reader goes by `backstopping`.

`panelFresh` (v1.179.0) is the server's `shp2ReadbackFresh` verdict on the panel (null with no
panel). The Energy flow card treats `panelFresh === false` as frozen, like an offline or
shadowed panel: the server has already zeroed that panel's grid reading, and a client-side clock
would reintroduce skew.

**Surviving a restart (v1.180.0).** The last not-OK reading is persisted per panel serial to
`grid-reading.json` next to the database (`GRID_READING_PATH` overrides; off by default outside
the add-on, so test processes never share a file). It is written only when the reading changes,
deleted the moment the panel reports Grid OK, and never holds a Grid OK reading. The write is
atomic (temp file + rename); a failed write is logged once and retried on every later panel
reading. The store loads the file when it is constructed. Two restart cases then keep the veto:
- **The cloud is reachable but the panel is dark.** On first sight `setDeviceList` puts the
  reading back on the panel as `lastGridReading`, logged once. A panel listed offline is never
  polled, so it has no projection and nothing else would restore the reading; the resolver
  finds such a panel by product identity.
- **The cloud itself is unreachable** (an outage that also takes the internet down). No
  `/device/list` succeeds, `setDeviceList` never runs and there is no panel device at all.
  `SnapshotStore.persistedGridAbsent()` hands the reading to `liveGridBackstop`
  (`GridBackstopInput.persistedGridAbsent`, registered in `index.ts`).

The hand-over is per serial and needs evidence. A persisted reading is served until **its own
panel** appears in a list; from then on it lives on the panel's device. A list that comes back
empty or without the panel is a cloud-side glitch, not evidence (v1.145.0), so it leaves the
reading standing. Three lists in a row (`PANEL_ABSENT_LISTS`, v1.185.0) that show a **different**
panel and not this one are evidence the old one was replaced or removed, and prune its entry, so a
stale reading cannot veto a later restart made while the cloud is unreachable.

Before v1.180.0 an outage with the toggle ON, a cloud-dark panel and a restart (watchdog, host reboot, update) brought
"grid present" back for as long as the panel stayed dark.

- **No age limit:** The persisted reading has no age limit, because the veto clears on evidence, not silence. The cost
  is a stale "no grid" after a long dark period in which the grid returned.
- **How it clears:** It clears on the panel's first report; while the panel stays dark, the dashboard's "Grid is back —
  clear" (v1.184.0, `POST /api/grid-veto/clear`) sets it aside until the panel's next reading. The reason marks it
  "(last reading from before a restart; panel offline)", "(…; nothing since)" or "(…; the device list is unreachable)".
- **Grid state at boot:** A persisted reading never feeds presence, which still needs a fresh readback. With nothing
  persisted, the grid-state fields at boot follow the declaration as before: with no evidence against it, the operator's
  statement is the best information, and withholding it would leave `off_grid` unknown for the whole of a long cloud
  outage.

#### 4.3 The `backstopping` decision (stricter than `present`)

`backstopping` = safe to downgrade the floor to advisory. It requires the grid to actually be **carrying** the load. Two floor-scoped guards distrust a merely-declared grid:

- **`poolDischargingAtFloor`** — `poolDischarging && atReserveFloor`. `poolDischarging = (aggregateFleetFlow.fleetBatteryNet > POOL_DISCHARGE_WATTS=50) OR !homeCoreCoverage.complete`.
  - **A drain at the floor:** At the reserve floor a present grid must have transferred and the pool must stop draining; if it keeps draining (or the roster is incomplete so drain is unobservable — v1.3.0 coverage gate: "we can PROVE discharge from a partial sum but never DISPROVE it"), the declared grid isn't really there.
  - **The old power check:** The old `chargeWattPower < −50` check was permanently dead. That field is a non-negative configured charge *limit*, ~7.2 kW per connected battery, even when idle.
  - **Cores on a frozen meter**
    - The coverage is judged with the resolver's clock (v1.188.1). A Core listed online on a frozen meter is not reporting, as the backup timers, the energy bridge and the Battery Net sensor read it.
    - A meter is frozen when its content is unchanged for `SHP2_READBACK_STALE_MS`: a quota that keeps failing, a cloud replaying its cached body, the first list cycle after an online flip.
    - Before, its held pack net of 0 W read as "every Core reporting, not draining": at the floor with gridSta = Grid OK and that Core's slot delivering 1.1 kW, the guard backstopped and the SoC-ladder and runway alarms were downgraded, while the same Cores offline kept them critical.
- **`floorWithoutFlow`** — `atReserveFloor && importWatts==0 && homeGridWatts==0`. A stale "grid available" toggle with no measured flow must not mute a real at-floor outage.
- **`atReserveFloor` slack is operator-configurable** (v1.74.0): `GRID_FLOOR_SLACK_PCT`
  sets how many points above the reserve the pool counts as "at the floor" (one exception, 4.4) —
  which is also the lighting-austerity pre-arm point. Default 1.5, clamped 0–10;
  blank/garbage falls back to 1.5 (`floorSlackPct()`, tested against the
  `Number("")===0` trap). 0 arms only at the reserve itself. At a typical evening
  drain (~7 %/h) each point is ≈9 min of pre-arm warning; the trade-off is
  documented in the option description (en+es).

```
gridStaBackstop = shp2GridConnected===true && !poolDischargingAtFloor   # exempt from floorWithoutFlow (live device signal)
backstopping    = importLive
               OR gridStaBackstop
               OR (declared && !poolDischargingAtFloor && !floorWithoutFlow)
```
Away from the floor, a flow-less declaration remains a valid backstop (grid available, not yet needed) so a self-consumption home doesn't nuisance-escalate every evening.

#### 4.4 Staleness fail-safe (`liveGridBackstop`)

`liveGridBackstop(devices)` reads env + HA cache.

- **Home Assistant unreachable:** A configured grid entity older than `GRID_ENTITY_MAX_AGE_MS` = 120 s (`getCacheAgeMs` since the last *successful* fetch) is treated as **UNKNOWN, not its frozen value** — when HA is unreachable (Pi reboot / network partition / token expiry, exactly when the grid may be down), replaying a stale "on" is the one false "grid is fine" the safety posture forbids.
- **The reserve floor:** `atReserveFloor` is true when any panel's `socPct = backupRemainWh/backupFullCapWh × 100 ≤ backupReserveSoc + floorSlackPct()` (`GRID_FLOOR_SLACK_PCT`, default 1.5, see §4.3). The slack absorbs SoC quantisation jitter.
- **Under a raised reserve:** Under a reserve that a daytime charge holds raised on the house panel, while the panel is being read and its last word on the grid is Grid OK, the level is 1.5 points under the raised reserve instead, or the owner's own reserve and the slack where that is higher (`floorLevelPct`, v1.228.0, [chapter 15.6](15-6-night-charge-daytime-cycle.md)).
- **Floor by the Cores' percent**
  - Since v1.221.0 a pool is at its floor by its Cores' percent too, where its SoC ladder reads them in place of a figure the panel is only keeping (`livePoolGridBackstop`, `coresPct`; `coresPctOf` in `ladderFeed.ts`). By the kept 80 % the floor was never reached in an outage.
  - With a grid that was only declared, the ladder announced 10, 8, 4 and 2 % as "the grid is available as backup".
  - The ladders pass it, and the alert monitor for the alarm that says what the ladder reads (`reserve-alarm-blind`, `ConnectivityContext.ladderGridOf`), so the card and the voice go by one verdict; every other reader is judged by the panel's own percent.

#### 4.5 Grid-aware priority downgrade + SoC dispatch (`socGridDispatch.ts`)

`downgradePriorityForGrid(p, backstopping)`: collapses `critical`/`high` → `low` when backstopping; medium/low unchanged (already non-emergency).

- `socGridCrossDecision(t, backstopping)` → `{priority, onGrid}` where `onGrid = priority !== t.priority`. `onGrid=true` means the consumer must **record** the crossing's true priority in the `socDowngraded` map so a later grid drop can restore it.
- `noteCrossing(t, own, onGrid, before, records, marks)` (v1.221.0) — records one crossed rung, or clears its record, and marks what is known of it (below).
- `reEscalateGridDrop(socDowngraded, soc, backstopping, isPriorityEnabled, armed, {marks, now, before, own, older, mean})` — the grid-drop re-escalation pass.
  - **What a pass does**
    - It deletes a band's record once its rung has re-armed (`armed`: the engine's map after this tick's reading, two points above the threshold, `REARM_MARGIN_PCT`).
    - When the grid is **not** backstopping, it deletes and returns every recorded band the figure is at or under, so the consumer re-announces it at its **true** priority. The shallowest comes first, so the last of them heard is the deepest.
    - (A rung that the same reading crosses is announced before them, as before.) A record that comes due while its priority is switched off is used up without a line, as before.
  - **A figure above the band:** A record whose figure reads above its band, inside the two points, is kept and not spoken. Until v1.221.0 a record was dropped at the first reading above the threshold itself while its rung stayed disarmed: a pool read at 10 % on the grid, then 11 %, then 10 % again with the grid down, said nothing until 8 %.
  - **The gap it closes:** This closes the one-shot fail-silent window: the SoC ladder fires once per downward crossing, so without re-escalation a grid drop while the pool sits in a downgraded band would never re-fire.

In `socLadders.ts` (index.ts before v1.187.22) the SoC alarm's `onCross` uses `socGridCrossDecision`, records/clears `socDowngraded` for **every** crossed band (not just the primary), and the store-change tick runs `reEscalateGridDrop` each tick once the boot gate is open (§3.8). This self-heals on the ~60 s REST poll cadence even under a total MQTT stall (the poll loop unconditionally emits 'change').

The records are kept in the ladder's state file (*State persistence* above, v1.221.0), so a restart no longer forgets a critical owed, and the file is put right as soon as the pass removes or marks one.

What a record waits for depends on what is known of it (`RecordMarks`; the marks go with the record, and a rung crossed anew begins without them):

- *No mark*: the version before holds it too. It is spoken at the first "not backstopping", whatever that rests on, for its own rung, as before.
- *`kept`*: the version before would no longer hold it. It was read back from the file at a start, or read above its band since, by the figure the ladder is fed or by the panel's own, `own`.
  - **The panel's own figure** is the one that version is fed: with the panel dark at 11 %, that version lets go of a critical owed at 10 % while the ladder stays on its Cores' 10.
  - **When it is spoken**
    - It is spoken only where the grid is known to be gone (`gridKnownGone`, the resolver's `knownGone` in *Signals combined* above).
    - "Not backstopping" is also the resolver's answer to nothing heard. Spoken on it, a restart with the pool at its reserve floor said "Critical alarm. Backup pool at 10 percent. Restore charge immediately." within ten seconds, for a grid that had never failed. With no Core reporting, a night at the floor with one restart in it said it in the morning, at the first moment the sun carried the house and the main line read 0 W.
    - No limit in time stands in for evidence.
  - **While it waits:** (A rung crossed anew in that first poll is still announced by the verdict of that poll, as before.) While such a record waits the ladder goes on, and a deeper rung is announced as it is crossed. So it is spoken for the deepest rung the pool is at, one line however many records wait, with that rung's priority where that is the higher one and switched on.
  - **Where the pool is**, beside a figure the panel only keeps, is the higher of the figure fed and the mean of its Cores (`mean`): while they read the pool above the record's band it waits, and no critical for 8 % is spoken of a pool that has recharged to 43 %.
  - **Older body of the panel**
    - Any record waits like this, and is not marked, while the cloud serves an older body of the panel whose percent is above its band (`older`, v1.225.0): the store does not show it, and it says nothing of the pool as it is.
    - After the panel's next own answer, or once the panel is listed offline or has given no answer for five minutes, the record is what it was before.
- *`cores`*: its rung was crossed on the Cores' word alone, in this process; the version before has never had it.
  - **What it is spoken on**
    - It is spoken at the first "not backstopping" that something says, and not where nothing at all is heard of the grid (`presenceUnknown`), or only from a body older than the panel's last (`oldWord`): with the panel dark, a restart of Home Assistant is no grid loss.
    - A drain that the Cores measure with the pool at its reserve is a word on the grid (`knownGone`, beside `presenceUnknown`), and it is spoken there.
  - **One line, deepest rung:** Like a `kept` one it is spoken for the deepest rung the pool is at, in one line: a deeper critical can have been announced while it waited, and "Backup pool at 8 percent." was then the last critical the house heard, with the pool at 4 %.
  - **Readings above its band:** The panel's own figure above its band says nothing of it (it was never crossed there). Once its Cores have read above its band it is `kept` as well, and from there on it waits, as those do, for a grid known to be gone.
- *`told`*: its alarm has been spoken on the Cores' word, and the version before still holds it.
  - **Two verdicts in a tick:** Where the ladder reads the Cores a tick has two verdicts (`GridVerdicts`): the one it goes by, whose reserve floor is judged by the Cores' percent too, and the one the version before reaches by the kept figure alone. At the reserve floor the first distrusts a grid that is only declared while the second still trusts it.
  - **The record after speaking:** The critical is spoken on the first, once, and stays on record for the second: used up there and refused by the broadcast in quiet hours, it was missing in the morning, when the panel came back and reported the grid gone. One that is also `kept` (after a restart, or read above its band since) waits until the second verdict knows the grid to be gone.

Two records that come to one percent are one line, with the higher of their priorities. A record without a mark is spoken for the percent the panel keeps even where its Cores read the pool higher, as before this version.

A record is not asked for in words the same reading has just been announced in (`houseSaid`; `said` for another panel's ladder).

- **Two records, one rung:** A pool at 9 % before a restart and read at 5 % with the grid gone crosses the 8 % rung, and the kept record of the 10 % rung is spoken for that same rung: "Critical alarm. Backup pool at 8 percent." was requested twice at one reading.
- **Record use and scope:** The record is used up either way, or marked, as if it had been spoken. The comparison covers that one reading only: words spoken at an earlier one are left to the broadcast's own ten-minute rule (chapter 10).

---

### 5. Load-shed advisor — `loadShedAdvisor.ts`

#### 5.1 What it does

Advisory-only (**never actuates**). Reads the runway projection + live HA device state + SHP2 circuit watts, decomposes the load, and emits a recommendation like *"shed pool pump + EVSE, runway extends from ~3.5 h to up to ~8 h."* The operator's own HA automations consume it. It **reuses `classifyRunway()` verbatim** so shed bands line up exactly with the audible runway alarm, and it is passed the same live grid backstop so it stays grid-aware.

#### 5.2 The counterfactual — `computeRunwayWithShedOffset`

Given `shedWatts`, backs the average net pool-drain rate out of the projection's own energy/time and re-derives the time after removing the shed power. It is an **UPPER BOUND** (assumes the shed load drew across the whole horizon), so results are labeled `isUpperBound` and phrased "up to".
```
shedKw = max(0, shedWatts)/1000
netKw  = energyKwh / hours                       # gross pool-drain rate (delivered/η)
newNetKw = netKw − shedKw / RUNWAY_DISCHARGE_EFFICIENCY   # v1.26 pool-basis consistency
if newNetKw <= 0.001: return null                # shedding ≥ net draw → no depletion
return round((energyKwh / newNetKw), 1)
```
The `/η` on the shed term is essential: since v1.26 `hours` is the η-corrected pool-drain countdown, so `netKw` is the *gross pool-drain* rate; shedding `shedKw` of **delivered** load reduces pool drain by `shedKw/η`, not `shedKw`. Dividing onto the same pool basis keeps the two terms consistent (else the shed benefit is under-counted by ~1/η). `hoursToReserve` uses `remain − reserve`; `hoursToEmpty` uses `remain`.

#### 5.3 Composition & recommendation

`buildLoadComposition` picks the best watt source per allowlisted entity: **SHP2 circuit (authoritative) → HA power sensor → operator estimate**. An entity missing/unavailable/unknown in HA is flagged `available:false` (a phantom candidate, e.g. a dead device still on the allowlist) rather than silently counted.

`computeAdvisory` recommends only when **in an actionable band** (`classifyRunway` returns medium/high/critical) **AND below** `thresholdHours`.

- **How loads are added up:** It walks the composition shed-first, accumulating loads that are currently ON with positive watts until the (upper-bound) counterfactual clears `thresholdHours + restoreMarginHours` or the list is exhausted.
- **What a shed must achieve:** `actionable` additionally requires the shed to **materially help**: either it clears the depletion, or it extends `hoursToReserve` by ≥ `MIN_SHED_BENEFIT_HOURS` = 0.25 h (a 70 W shed off a 6 kW draw is cosmetic and a "shed now" prompt would mislead).
- **With the grid backstopping:** Grid-aware: when backstopping, `classifyRunway` returns null above the reserve floor and `low` at it, never an actionable band → no shed recommended, matching the audible alarm.

**An unavailable runway holds the advisory (v1.195.0).** `createLoadShedAdvisor.update` returns its last advisory built on an available runway, unchanged (its `generatedAt` included), while `runway.unavailable` is set, as the runway alarm holds its latch (2.4). `classifyRunway` reads unavailable as no band, so the advisor had called the runway healthy and cleared `load_shed_recommended` in the middle of a depletion; since v1.195.0 a panel hold makes the house runway unavailable 2 h after its last recorded load (Step 2), so every hold past that reached it. Before the first available runway the note reads "Runway projection unavailable — no shed recommended.", never "healthy".

#### 5.4 Config, outputs & endpoints

| Env | Default | Meaning |
| --- | --- | --- |
| `LOAD_SHEDDING_ADVISORY_ENABLED` | `true` | Master enable (set `false` to disable) |
| `LOAD_SHEDDING_RUNWAY_THRESHOLD_H` | 4.0 | Only advise when runway ≤ this |
| `LOAD_SHEDDING_RESTORE_MARGIN_H` | 2.0 | Extra margin the shed must buy past the threshold |
| `LOAD_SHEDDING_SHED_ENTITIES` | (empty) | Allowlist (empty ⇒ advisory inactive, zero overhead) |

- REST: `GET /api/load-shedding/status` → `{enabled, mode:'advisory', candidatesConfigured, haStateCacheAgeMs, advisory}`.
- MQTT (via `advisoryStateFields`): `load_shed_recommended` (bool), `load_shed_recommended_count`, `load_shed_recommended_watts`, `runway_to_reserve_if_shed_hours`.
- Driven by a 2-min tick (index.ts, `loadShedTick`) that skips entirely when no candidates are configured (opted-out installs pay zero cost), and skips a tick whose runway still waits for the panel's solar basis after a start (`alarmSolarPending`, v1.220.0).

> `..._runway_to_reserve_if_shed` reading `unknown` is **by design** on a healthy fleet: with no depletion in the horizon `projectedAfterShed.hoursToReserve` is null, and `advisoryStateFields` publishes it as null. It is not a broken sensor.

---

### 6. Cross-cutting: the audible path

All three alarms (runway, SoC, and the grid-drop re-escalation) converge on `broadcast.announce(priority, message, messageEs)` — a **dedicated** audible path bypassing the alert→condition pipeline so they annunciate even at a `critical` broadcast min-severity.

- **What gates an announcement**
  - Every announce is gated by `isPriorityEnabled(priority)` (per-priority Alert-Settings toggles) and, for runway, additionally by `shouldGateRunwayAudible` (mute while grid backstopping).
  - Inside `announce` the broadcast's storm gates apply as well ([chapter 10](10-audible-broadcast.md)): unless it is an escalation over the last level played, the text played last is not repeated within 10 minutes, and nothing is spoken within 2 minutes of an alert broadcast of the same or a higher level.
  - What they hold back is not tried again (the log says `audible suppressed`); a playback that fails is.
- **Languages:** Each message carries an English + Latin-American-Spanish second pass; the Spanish pass is spoken only while `BROADCAST_BILINGUAL` is on and a Spanish voice is named (`BROADCAST_BILINGUAL` ships off on a new install since v1.191.0; a saved configuration keeps its value).
- **Alerts, maintenance windows, priority switches:** The matching on-screen alerts (`forecast-runtime-*` for runway, the `alerts.ts` reserve band for SoC) are excluded from the broadcast condition so nothing double-chimes. A Core's maintenance window (v1.197.0; the alert monitor's maintenance windows) never touches these three paths, nor the reserve-floor, near-reserve and reserve-blind alerts: it holds only that Core's own alerts. The Alert Settings priority switches, by contrast, do gate them, for the whole plant and with no expiry.

> **Quiet hours.** Inside `BROADCAST_QUIET_HOURS` (default `22-06`) the audible broadcast is silent — the condition broadcast and the dedicated `announce` path alike — unless `CRITICAL_BREAKS_QUIET_HOURS` is on (default off), in which case a red condition (or, for `announce`, a high or critical priority) still sounds.
>
> - **Pushes:** Pushes have their own window, `NOTIFY_QUIET_HOURS` (default `22-06`): warnings and info are held for the morning digest, and critical is held too unless the same option is on (§8, 4.2).
> - **Clock, screen, off-grid sites:** Both windows are judged on the site's hour (`inQuietWindow` reads `siteHour`, v1.191.0). On-screen alerts are unaffected. On an off-grid site with quiet hours set and that option off, the add-on logs a boot warning naming the trade-off.


---

