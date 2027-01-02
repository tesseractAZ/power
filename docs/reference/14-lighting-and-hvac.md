## 14. Intelligent Lighting & HVAC Posture (energy-aware automation)

This chapter documents the add-on's **energy-aware automation layer**. The add-on computes and
publishes signals that say how much stored or harvested energy is really available overnight.
Automations in *Home Assistant* can use these signals to control the home's lighting. They could
also control its HVAC (heating and cooling), but that part is only a plan for a later Phase 2.

> **Read this first — the division of labor.** In this layer the add-on is a *sensor*, not an
> *actuator*: it reports, and it switches nothing.
>
> - **What it publishes:** It computes one enum from the runway, the **Lighting Posture**, and a set
>   of **PV-curtailment / surplus** signals. It publishes them as MQTT sensors. It **never toggles a
>   light, never sets a thermostat and never calls a dimmer**.
> - **What Home Assistant does:** Everything that acts lives in **Home Assistant automations** that
>   the operator writes: heartbeat pulses, the exterior-light policy, "dimmer ceilings" and
>   pre-cooling. They are gated behind `input_boolean.lighting_postures_enabled`.
> - **Dormant or HA-side features:** Where a consumer is on the Home Assistant side, or a feature is
>   dormant, this chapter says so. It describes no behavior that does not exist in the repository.

Two engines live in the add-on:

1. **Lighting Posture sensor:** `server/src/lightingPosture.ts` holds the enum computed from the
   runway, the asymmetric hysteresis and the persistence across restarts.
   `server/src/mqttDiscovery.ts` publishes it.
2. **PV curtailment, surplus and opportunistic loads:** `computeCurtailment()` in
   `server/src/analytics.ts` produces the trigger of the `surplus` posture. It also produces the
   HVAC suggestions `ac_precool` and `dehumidifier`, which are advice only.

Everything else in the "HVAC posture framework" is **dormant**. It exists as data structures and as
hint fields that are always `null`, not as running logic. Section 3 says what exists and what does
not.

---

### 1. Lighting Posture sensor

#### 1.1 WHAT it does + why

`lightingPosture.ts` reduces the whole question of overnight energy to **one enum** that Home
Assistant automations can act on. The posture follows the **forward question of the runway model**:
*"will we reach sunrise above the reserve floor?"* It does **not follow the raw state of charge**.
The file header names this as the key design decision and gives the reason:

> *"a 45% pool at 21:00 with a clear-day forecast is fine; the same pool at 01:00 drawing
> 8 kW is not. Raw-SoC triggers nag on good nights and under-react on bad ones."*

The published enum has six levels, from the calmest to the most severe:

| Posture | Meaning (from header) | Severity rank |
|---|---|---|
| `surplus` | PV curtailment is active: energy goes unharvested, so the lighting and everything else may run freely. It is entered from `normal` after a 10-min dwell, or when a sterner posture relaxes. | 0 |
| `normal` | The projected dawn minimum is comfortably above the reserve. | 0 |
| `conserve` | The projected dawn minimum is getting thin (`< CONSERVE_DAWN_PCT`). | 1 |
| `amber` | The pool is projected to cross the reserve within the horizon. | 2 |
| `red` | The crossing is near (`≤ RED_HOURS_TO_RESERVE` h away). | 3 |
| `critical` | The pool is at or below its reserve floor **right now**. | 4 |

The severity ranks come from `POSTURE_RANK`:

```ts
const POSTURE_RANK: Record<LightingPosture, number> = {
  surplus: 0, normal: 0, conserve: 1, amber: 2, red: 3, critical: 4,
};
```

`surplus` and `normal` **share rank 0**. `surplus` is *not* a warning tier: it means "normal with
headroom". A swap between the two therefore skips the 15-min hold and waits out a 10-min dwell of
its own (section 1.3.2).

#### 1.2 INPUTS

The classifier takes a `PostureInputs` object, which `mqttDiscovery.ts` assembles anew for every
MQTT publish:

| Field | Type | Source (see §1.5 trace) | Meaning |
|---|---|---|---|
| `belowReserveFloor` | `boolean` | `belowReserveFloor(runway)` — the runway report | The pool is at or below its reserve floor now. |
| `hoursToReserve` | `number \| null` | `runway.hoursToReserve` | Projected hours until the pool crosses the reserve. `null` means no crossing within the horizon. |
| `dawnMinSocPct` | `number \| null` | `alarmForecast.minProjectedSoc` | The lowest SoC % projected over the horizon, called the "dawn minimum". It comes from the forecast as the runway counts it (v1.220.0). |
| `reservePct` | `number \| null` | `ownerFloorOr(shp2.projection.backupReserveSoc, null)` | The reserve kept for an outage, used for the amber margin. It is the SHP2's setting. While one of the add-on's own charges holds the reserve raised, it is the level before the raise (v1.227.0). |
| `curtailmentActive` | `boolean` | `curtailment.active` (`computeCurtailment`) | PV curtailment is active now: energy goes unharvested. |
| `gridBackstopping` | `boolean?` (v0.87.0) | `liveGridBackstop(snap.devices).backstopping` | The utility grid carries the home now, or is really able to carry it. |
| `gridImportLive` | `boolean?` (v1.186.3) | `liveGridBackstop(snap.devices).importLive` | Measured grid import is flowing. It selects only the wording of the reason when the grid backs up the house ("grid supplying the house" or "grid available as backup"). |
| `nowMs` | `number` | `Date.now()` | The clock is passed in, so that tests are deterministic. |

#### 1.3 The CALCULATION — `rawPosture(i)` then hysteresis

`rawPosture()` classifies the inputs. It is a **pure function**: it keeps no state, and it is
exported for tests. A **stateful tracker** around it adds the asymmetric hysteresis and the
persistence across restarts.

##### 1.3.1 `rawPosture()` — the pure classifier

The constants in the file:

```ts
const CONSERVE_DAWN_PCT      = 35;   // dawn-min % below which "conserve" engages
const AMBER_DAWN_MARGIN_PCT  = 5;    // margin above reserve % treated as "grazing"
const RED_HOURS_TO_RESERVE   = 4;    // hoursToReserve at/below which "red" engages
```

The rules are tried in this order, and the first match wins:

1. **`critical`:** If `belowReserveFloor` is true, the posture is `critical` with the reason
   `"pool at/below reserve floor"`. This is the only rule for a pool at its floor. It is checked
   *before* the grid rule below, so such a pool is always critical.

2. **Grid backup (v0.87.0):** If `gridBackstopping` is true, the rules below are skipped. The
   projected hours to the reserve describe an *outage only*. With the grid present, the SHP2 simply
   transfers to mains at the floor, so the postures for a falling pool must **not** fire. The pool
   is above its floor here, because rule 1 has already handled the floor. The result is:
   - `surplus` if `curtailmentActive` is true, because excess solar still counts;
   - otherwise `normal`, with the reason `"grid available as backup — depletion projection is for an outage only"`. While measured grid import flows (`gridImportLive`, v1.186.3), the reason is `"grid supplying the house — …"`. Only the wording differs.

   When `gridBackstopping` is false or absent, the full ladder below runs unchanged. That is the
   **safe default**: the house is treated as islanded, that is, without grid.

3. **`red`:** If `hoursToReserve != null && hoursToReserve <= RED_HOURS_TO_RESERVE (4)`, the posture
   is `red` with the reason `"reserve crossing in {h}h"`.

4. **`amber`:** With `reserve = reservePct ?? 15` (15% is the fallback), amber fires if **either**
   condition holds:
   - `hoursToReserve != null`: a crossing is projected, but more than 4 h away;
   - `dawnMinSocPct != null && dawnMinSocPct < reserve + AMBER_DAWN_MARGIN_PCT`: the dawn minimum is
     less than 5 points above the reserve, or below it.

   The reason is `"reserve crossing in {h}h"` or `"dawn minimum {n}% grazes reserve {reserve}%"`.

5. **`conserve`:** If `dawnMinSocPct != null && dawnMinSocPct < CONSERVE_DAWN_PCT (35)`, the posture
   is `conserve` with the reason `"dawn minimum {n}% (< 35%)"`.

6. **`surplus`:** If `curtailmentActive` is true, the posture is `surplus` with the reason
   `"PV curtailment active — surplus energy available"`.

7. **`normal`:** This is the result when nothing above matched. The reason is `"dawn minimum {n}%"`
   when a dawn minimum is available, else `"no depletion projected"`.

##### 1.3.2 Asymmetric hysteresis — `createPostureTracker()`

The stateful wrapper follows the rule **"escalate immediately, de-escalate slowly"**.

```ts
export const DEESCALATE_HOLD_MS = 15 * 60 * 1000;   // 15 minutes
```

On each `update(i)`:

- **First tick** (`current == null`): The tracker adopts the raw posture and sets
  `changedAtMs = nowMs`.
- **Escalation** (`POSTURE_RANK[raw] > POSTURE_RANK[current]`): The sterner posture applies
  **immediately**, for safety. The timer of a calmer posture is reset.
- **De-escalation** (`POSTURE_RANK[raw] < POSTURE_RANK[current]`): The `calmerSinceMs` timer starts,
  or goes on.
  - **Hold:** `current` relaxes only when the raw posture has **stayed calmer for `holdMs` (15
    min)**. Until then the sterner posture is held, with its original reason.
  - **Why:** Without the hold, the edge of a cloud or a cycle of a compressor would make the house
    "breathe up and down".
- **Same rank, same posture:** The fresh reason is adopted immediately. Any pending hold or dwell is
  cleared.
- **Same rank, different posture** (`normal↔surplus`, v1.63.0): The new posture must hold for
  `SURPLUS_DWELL_MS` (10 min) before it is adopted, in both directions. Until then the current
  posture is held.
  - **Why it dwells:** Home Assistant automations act on this change. A surplus pre-cool, for
    example, moves thermostat setpoints on `→ surplus` and restores them on `→ normal`. The
    curtailment signal behind it is a bare 300 W threshold with no hysteresis of its own.
  - **No delay for warnings:** A move from `surplus` to `conserve`/`amber`/`red`/`critical` raises
    the rank, so it still applies on the next tick.

The classifier runs again at every publish, on purpose. Only the *hold* is asymmetric.

##### 1.3.3 Restart persistence (v0.15.20)

The tracker persists `{posture, reason, changedAtMs, calmerSinceMs, swapSinceMs, savedAtMs}` to disk. Files written before v1.63.0 have no `swapSinceMs`: it is read as null, and the dwell starts again. Before v0.15.20 the tracker lived only in the process. A restart in the middle of an event then made the published posture flap (observed live: `amber → normal → amber` within minutes), and the house saw a false "restore-then-reclamp" heartbeat.

- **When it writes:** The tracker writes only when the posture changes and when a hold starts or
  ends, **not** at every tick. This spares the SD card.
- **Loading at start:** If the tracker is created with a `statePath`, `loadPersisted()` restores the
  held posture, so a restart **resumes** it. Right after a restart the forecast may not be fully
  warm and may read calmer. Such a reading is only a *candidate* for relaxing and must still survive
  the 15-min hold.
- **Staleness guard:** Saved state older than `PERSIST_MAX_AGE_MS = 60 * 60 * 1000` (1 hour) is
  discarded, because the event is likely over. Corrupt JSON and an unknown posture string are
  discarded as well. In all these cases the tracker starts fresh.
- **Safe writes:** Every write goes through `atomicWriteFileSync` (`atomicWrite.ts`, shared with
  battery-soc-alarm / runway-alarm), so a crash in the middle of a write cannot corrupt the file.

The path of the state file:

```ts
const STATE_PATH =
  process.env.LIGHTING_POSTURE_STATE_PATH ??
  resolve(process.cwd(), config.dbPath, '..', 'lighting-posture.json');
```

One tracker serves the whole process: `lightingPostureTracker`, created with `DEESCALATE_HOLD_MS`
and `STATE_PATH`. Every consumer shares it.

#### 1.4 OUTPUTS + API / MQTT

The tracker returns `{ posture, reason, changedAtMs }`. `mqttDiscovery.ts` publishes two of these
values as MQTT discovery sensors:

| MQTT `unique_id` | Sensor name | value_json key | Notes |
|---|---|---|---|
| `ecoflow_lighting_posture` | Lighting Posture | `lighting_posture` | The enum string. Icon `mdi:lightbulb-auto`. |
| `ecoflow_lighting_posture_reason` | Lighting Posture Reason | `lighting_posture_reason` | The reason in plain words. Icon `mdi:information-outline`, `entity_category: diagnostic`. |

The fields in the MQTT state payload:

```json
{
  "lighting_posture": "amber",
  "lighting_posture_reason": "dawn minimum 18% grazes reserve 15%"
}
```

No REST endpoint carries these two values, `/api/ha-state` included. They are computed in the MQTT
`buildState` path (`mqttDiscovery.ts`), and Home Assistant receives them over MQTT. The reports
behind them (`runway`, `forecast`, `curtailment`) each have an `/api/*` endpoint of their own.
Section 2 describes the one for curtailment.

#### 1.5 The TRACE — where inputs come from, where the output goes

**Upstream (inputs):** In `mqttDiscovery.ts` `buildState`, `settleStateReports` settles each
analytics report on its own (v1.186.0). The reports are `alarmForecast`, `degradation`, `runway`,
`roundTripEfficiency`, `clipping`, `selfConsumption`, `carbon`, `tariff` and `curtailment`. The
value of a report is the first of these that exists:

- its answer, if it arrives within `STATE_REPORT_WAIT_MS` (5 s);
- its last good answer, if that is no older than the live sensors' `expire_after`;
- null.

The code then calls `lightingPostureTracker.update({...})` with:

```
belowReserveFloor : belowReserveFloor(runway)
hoursToReserve    : runway.hoursToReserve
dawnMinSocPct     : alarmForecast.minProjectedSoc   # v1.220.0
reservePct        : ownerFloorOr(shp2.projection.backupReserveSoc, null)   # v1.227.0
curtailmentActive : !!curtailment.active
gridBackstopping  : liveGridBackstop(snap.devices).backstopping
gridImportLive    : liveGridBackstop(snap.devices).importLive   // v1.186.3 — reason wording only
nowMs             : Date.now()
```

`liveGridBackstop()` decides `gridBackstopping`. The `off_grid` and
`runway_projection_islanded_only` sensors and the floor-alarm engine use the **same** resolver, so
the posture and the alarms agree about the grid.

**Downstream (output → actuation):** The two MQTT sensors arrive in Home Assistant. The file header
and the comments in `mqttDiscovery.ts` name three intended consumers there:

- a **heartbeat pulse**: a brief flash of the lights when the posture escalates;
- an **exterior-light policy**;
- **dimmer ceilings**: a cap on brightness under conserve/amber/red.

**All of these are Home Assistant automations that the operator writes**, and they are **gated
behind `input_boolean.lighting_postures_enabled`**. The add-on "only ever computes and publishes"
and "never toggles a light". These automations act on the moment of an escalation. That is why the
persistence across restarts matters (§1.3.3): a flap would send a false pulse through the house.

#### 1.6 CONFIG knobs

| Knob | Where | Default | Effect |
|---|---|---|---|
| `LIGHTING_POSTURE_STATE_PATH` | env var | `<config.dbPath>/../lighting-posture.json` | Sets another location for the state file. |
| `input_boolean.lighting_postures_enabled` | **HA-side** (operator-created) | — | Master switch for all *consumers* of the lighting posture. It gates only the Home Assistant automations. The add-on ignores it. |

The thresholds of the classification are **compile-time constants**, not options in the environment
or in config.yaml. Changing the posture ladder requires a change of the code:

- `CONSERVE_DAWN_PCT` (35);
- `AMBER_DAWN_MARGIN_PCT` (5);
- `RED_HOURS_TO_RESERVE` (4);
- `DEESCALATE_HOLD_MS` (15 min);
- `SURPLUS_DWELL_MS` (10 min, v1.63.0);
- `PERSIST_MAX_AGE_MS` (1 h).

#### 1.7 EDGE CASES / guards / honest-null behavior

- **The floor beats everything.** `belowReserveFloor → critical` is checked *before* the grid rule,
  so a pool at its floor is `critical` even on grid.
- **Evenings on grid do not nag.** With `gridBackstopping` true and the pool above its floor, `red`,
  `amber` and `conserve` are suppressed. Only `surplus` and `normal` can be published. If the grid
  signal is absent or false, the full ladder runs, which is the safe default for an outage.
- **Missing reports publish no posture (v1.186.0, v1.187.10).** The tracker advances only when both
  conditions hold:
  - the `runway`, `alarmForecast` and `curtailment` reports all settled;
  - neither the forecast (`homeBasisPending`) nor the runway (`basisPending`) was built while a home
    Core's first reading was pending.

  Otherwise `lighting_posture` and `lighting_posture_reason` publish null ("unknown" in Home
  Assistant), and the held posture stays as it is. So no posture is computed from reports that were
  never measured.
- **Missing forecast or runway figures raise no warning.** With `hoursToReserve == null` and
  `dawnMinSocPct == null`, no amber or conserve rule fires, and the result is `normal` ("no
  depletion projected"). Without data the add-on invents no warning.
  - **Unavailable runway:** A runway is unavailable when the panel is not read, and it counts as
    such a missing figure. A sterner posture then relaxes after its 15-min hold. It stays only if
    the dawn minimum, or a last pool reading at or under the floor, keeps it.
  - **Not an alarm:** The posture is no alarm.
- **Fallback for `reservePct`:** The value is `15` when the SHP2 reserve is unknown.
- **Swaps between `surplus` and `normal`:** Both have rank 0, so a swap does not start the 15-min de-escalation hold. It must dwell for `SURPLUS_DWELL_MS` (10 min) before it is published (v1.63.0). A restart during the dwell resumes the countdown, because `swapSinceMs` is persisted.
- **Persistence is best-effort.** A failed save is ignored (`catch {}`), and the only cost is one
  possible flap after a restart. Corrupt or stale state is discarded, never trusted.
- **A restart during a hold** resumes the countdown instead of resetting it, because the start of
  the hold is persisted.

---

### 2. PV-curtailment / surplus signal + opportunistic loads

#### 2.1 WHAT it does + why

`computeCurtailment()` (`analytics.ts`) is the engine behind the **`surplus`** posture and the
opportunistic loads. It answers two questions. *Is the fleet's PV being thrown away right now
because the batteries are full? If so, how much surplus power is available to use?*

Curtailment here means PV that the array could produce but the pool does not accept, because its
**SoC** is near the charge ceiling. Inverter **clipping** is something else and has a report of its
own.

Two results go to the automation layer:

1. `active` and `currentSurplusW` feed the **`curtailmentActive`** input of the lighting posture,
   which drives `surplus`. They also feed the `pv_curtailment_*` MQTT sensors.
2. `opportunisticLoads[]` is a ranked list of loads that could absorb the surplus, each flagged
   `fitsInSurplus`. The HVAC pre-cool suggestion, which is advice only, is in this list.

#### 2.2 INPUTS

- **Live readings:** SoC, actual PV (W) and load (W) come from the device snapshots: the home DPUs
  (`homeConnectedDpus`) and the SHP2. The panel's readings do not stand in for a Core's.
  - **No Core read since the start:** If no Core has been read since the start, because every Core
    is offline in the cloud, the report is inactive and its `basisComplete` is false. Then `surplus`
    is not entered, and the sensors below read unknown.
  - **A Core that goes offline later** stays in the judgement with its last readings.
- **Charge ceiling:** `homeChargeCeilingPct()` is the mean of `projection.chgMaxSoc` across the home
  DPUs.
- **Solar irradiance:** GHI (`radiationWm2`) for the current hour comes from the weather cache.
- **Expected PV:** The **Bayesian solar posterior** gives the PV to expect for the hour of the day
  and the GHI.
- **History:** 7 days of recorder history serve the curtailment figures for today and the last 7
  days, and the histogram by hour of day.

Hours of the day and days are the **site's**, never those of the host's clock. Since v1.191.0 the
time zone is `SITE_TIMEZONE`, else `TZ`, else `America/Phoenix`. This applies to each part of the
calculation:

- the posterior is keyed on `siteHour`, and the current hour is `siteHour(now)`;
- today starts at the site's midnight (`startOfLocalDayMs`);
- the past days step back by site days (`siteShiftDaysMs`);
- the histogram sorts into the same hours.

#### 2.3 The CALCULATION (relevant constants)

```ts
const CURTAIL_TTL_MS         = 5 * 60 * 1000;  // report cached 5 min
const CURTAIL_MIN_SURPLUS_W  = 300;            // min gap before we call it curtailment
const CURTAIL_MIN_BAYES_SAMPLES = 3;           // posterior support required
const CURTAIL_TAPER_BAND_PCT = 10;             // chargeTaper.ts: SoC band below ceiling where shedding begins
```

- **Saturation threshold:**
  `saturationThresholdPct(ceiling) = max(0, (ceiling>0 ? ceiling : 100) − CURTAIL_TAPER_BAND_PCT)`.
  With no reported ceiling this is `100 − 10 = 90%`. The band allows for the batteries taking less
  power just below the ceiling. It replaces an older fixed 96.
- **Expected PV:** `predictExpectedPv()` returns `posteriorMean × GHI`, but only if the posterior of
  that hour has `≥ CURTAIL_MIN_BAYES_SAMPLES (3)` samples. Otherwise it returns `null`, which means
  "no model".
- **Surplus** is the gap between expected and actual PV (`expected − pvActualW`). The load is not
  subtracted. Curtailment is `active` only when all of these hold:
  - the mean SoC of the home DPUs is ≥ the saturation threshold;
  - actual PV is ≥ `CURTAIL_MIN_PV_W` (200 W);
  - GHI is ≥ `CURTAIL_MIN_GHI_WM2` (100 W/m²);
  - a trusted model exists;
  - the gap is ≥ `CURTAIL_MIN_SURPLUS_W` (300 W);
  - PV does not exceed `CURTAIL_PV_MATCH_LOAD_FACTOR` (2.0) × the SHP2 circuit load. This is checked
    only when that load is > 100 W, and it is the only use of the load.

  Otherwise `inactiveReason` is one of:
  `soc-too-low | pv-too-low | no-daylight | no-model | small-gap | pv-exceeds-load |
  no-shp2 | no-home-dpus`.
- **Opportunistic loads** are compared with `currentSurplusW`: for each load,
  `fitsInSurplus = currentSurplusW >= estimatedW`.

#### 2.4 OUTPUTS + endpoints

**REST:** `GET /api/curtailment` (cached 60 s) returns the full `CurtailmentReport`. The large
`/api/ha-state` payload carries curtailment fields too (`pv_curtailment_active`,
`pv_curtailment_surplus_watts`, `pv_curtailment_kwh_today`, `pv_curtailment_kwh_7d`, …).

**MQTT sensors** (`mqttDiscovery.ts`):

| unique_id | key | notes |
|---|---|---|
| `ecoflow_pv_curtailment_active` | `pv_curtailment_active` | Binary ON/OFF, and the trigger of the `surplus` posture. It is unknown while the report's basis is incomplete. |
| `ecoflow_pv_curtailment_surplus_watts` | `pv_curtailment_surplus_watts` | Power (W). |
| `ecoflow_pv_curtailment_kwh_today` | `pv_curtailment_kwh_today` | kWh without a device class, because it is an estimate and not a meter. The state class is `total`, with `last_reset` from `pv_curtailment_kwh_today_since` (v1.187.10). |
| `ecoflow_pv_curtailment_kwh_7d` | `pv_curtailment_kwh_7d` | kWh over 7 days. |
| `ecoflow_charge_ceiling` | `pv_curtailment_charge_ceiling_pct` | Diagnostic, in %. |

> **History:** Before v0.15.3 the MQTT `buildState` did not fetch the `curtailment` report. The five
> `pv_curtailment_*` sensors (added v0.9.77) therefore always read "unknown". Since the report is
> fetched, they have values, and the lighting posture has its live `pv_curtailment_active` signal.

#### 2.5 CONFIG knobs

The list of opportunistic loads below is the built-in default, sized for the home of the reference
plant.

- **Replacing the list:** The add-on option `OPPORTUNISTIC_LOADS` replaces it
  (`parseOpportunisticLoads`, limits.ts). Its entries are separated by commas, and each has the form
  `<id>:<watts>:<category>[:<label>]`. `none` empties the list.
  - **Category:** It is one of pool, ev, water, hvac or other. An unknown or missing one reads as
    other.
  - **Label:** Without a label the id is shown.
- **Entries that do not parse** are skipped, and a repeated id keeps its first entry. If the option
  is unset, or none of its entries parses, the list below applies unchanged. An entry from the
  option carries no description.
- **Fixed constants:** The curtailment constants above are compile-time constants. No option changes
  the surplus thresholds.

---

### 3. HVAC posture framework + surplus pre-cool — DORMANT (honest status)

**Most of the "HVAC posture" idea is a plan, not running code.** This section separates the two.

#### 3.1 What actually exists

The add-on's only HVAC logic is **two entries in the built-in list of opportunistic loads**
(`DEFAULT_OPPORTUNISTIC_LOADS` in `analytics.ts`), both with `category: 'hvac'`. The list applies
while `OPPORTUNISTIC_LOADS` is unset:

```ts
{ id: 'ac_precool',
  name: 'AC pre-cool (-5°F)',
  estimatedW: 3500,
  category: 'hvac',
  description: 'Drop the thermostat ~5°F now to bank thermal mass for evening hours when SoC is dropping.' },
{ id: 'dehumidifier',
  name: 'Dehumidifier',
  estimatedW: 700,
  category: 'hvac',
  description: 'Reduces moisture load the AC has to remove later — banks comfort into the building envelope.' },
```

**Why pre-cool on surplus:** While PV is curtailed, the surplus energy is free and otherwise wasted.
Cooling the house further than usual now stores that energy in the building, which is called
"banking thermal mass". The AC then runs *less* in the evening, when the SoC is falling and every
watt comes out of the battery.

**What is computed:** The engine gives `ac_precool` with `fitsInSurplus = true` whenever
`currentSurplusW ≥ 3500 W`, and `dehumidifier` when it is `≥ 700 W`. It computes nothing more.

#### 3.2 What does NOT exist (dormant / Phase-2)

- **No HVAC posture sensor.** No MQTT sensor and no REST field is named `hvac_posture`,
  `climate_posture` or `cooling_posture`. A search of the code finds none of them. Only **lighting**
  has a posture.
- **No control of ecobee or other thermostats from this layer.** The add-on never calls `climate.set_temperature` or any other thermostat service. Where the server code mentions `ecobee`, it means the **speakers** of the ecobee units. They play audible alerts and TTS (`media_player.*`) and have nothing to do with climate control. The mentions are in `broadcast.ts`, with one comment each in `haService.ts` and `audioRenderer.ts`.
- **`haServiceHint` is always `null`.** Every opportunistic load is built with
  `haServiceHint: null // Phase 2 — wire to HA service.call here.` In Phase 2 the add-on itself
  would call a Home Assistant service to start the pre-cool. That feature is deferred and not
  implemented.
- **Names that mean something else:**
  - **`sonos.snapshot` and `sonos.restore`:** Only comments name these services (`haService.ts`,
    `index.ts`), and no code calls them. Music Assistant's `play_announcement` resumes the music.
    They are **not** a "snapshot & restore" of HVAC or lighting.
  - **"Gauge":** In the code this word means the SHP2 backup-pool gauge and the *icons* of the
    self-consumption gauge, not a "capacity-gauge ceiling" engine.

#### 3.3 On "capacity-gauge ceilings" and "dimmer ceilings"

The design texts use the word "ceiling" in two senses. Only one of them is code in the add-on:

- **Charge ceiling:** This is the only **ceiling the add-on computes**. `homeChargeCeilingPct()` is
  the mean `chgMaxSoc` across the home DPUs, and the curtailment engine uses it to decide when the
  pool is full. It limits the charge of the batteries, not the output of lighting or HVAC.
- **"Dimmer ceilings"** cap the brightness of lights under conserve/amber/red. Only comments name
  them, as a **consumer** of the posture enum **on the Home Assistant side**. The add-on's part ends
  with publishing `lighting_posture` and `lighting_posture_reason`.
  - **Not in this repository:** The add-on has **no code for dimmer ceilings, none that saves and
    restores the state of lights, and no occupancy sweeps**.
  - **Where they belong:** The operator builds these automations in Home Assistant, gated behind
    `input_boolean.lighting_postures_enabled`.

---

### 4. Summary — add-on vs. Home Assistant responsibilities

| Responsibility | Where it lives | Status |
|---|---|---|
| Compute runway-driven lighting posture enum | Add-on (`lightingPosture.ts`) | **Live** |
| Asymmetric hysteresis (immediate up, 15-min down) + 10-min `normal↔surplus` dwell | Add-on | **Live** |
| Restart-persist the held posture | Add-on (atomic JSON, 1-h staleness) | **Live** |
| Publish `lighting_posture` + `_reason` MQTT sensors | Add-on (`mqttDiscovery.ts`) | **Live** |
| Compute PV-curtailment / surplus + `surplus` trigger | Add-on (`computeCurtailment`) | **Live** |
| Rank opportunistic loads incl. AC pre-cool / dehumidifier | Add-on | **Live (advisory only)** |
| Heartbeat pulse / exterior policy / dimmer ceilings / occupancy sweeps | **Home Assistant automations** | HA-side, gated by `input_boolean.lighting_postures_enabled` |
| HVAC posture sensor | — | **Does not exist** |
| Automatic pre-cool actuation (`haServiceHint`) | — | **Dormant / Phase-2 (`null`)** |
| Ecobee climate control | — | **Not implemented** (ecobee is only an audible-alert speaker target) |

**Bottom line:** The add-on *publishes a posture and estimates a surplus*. It computes these signals
and hands them to Home Assistant. Missing data gives "normal" or "inactive", never an invented
warning. Every action on lighting or HVAC is an automation in Home Assistant. On the HVAC side the
add-on today offers little more than a labeled recommendation.

---

