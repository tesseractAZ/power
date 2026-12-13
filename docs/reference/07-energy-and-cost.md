## 7. Energy Accounting, Self-Consumption, Cost & Dispatch

This cluster covers the "economics" engines of ecoflow-panel: how the add-on
decomposes fleet energy flows into a conserved balance (PV → load / battery /
grid), how it accumulates the monotonic lifetime counters that feed Home
Assistant's Energy Dashboard, and the derived KPIs built on top of them —
self-consumption / solar-fraction, carbon avoided, TOU tariff cost, the greedy
day-ahead **dispatch plan**, the dynamic-programming **MPC** dispatch
recommender, and the two "wasted PV" detectors (inverter **clipping** and
SoC-saturation **curtailment**).

All code lives in `server/src/analytics.ts` unless noted. The lifetime
accumulators live in `server/src/recorder.ts`; the MPC lives in
`server/src/dispatch/mpc.ts`; the trapezoidal energy integrator lives in
`server/src/aggregator.ts`.

Every "local" day, hour, weekday and midnight below is the **site's** (`siteTime.ts`, v1.191.0):
`SITE_TIMEZONE`, else the container's `TZ`, else `America/Phoenix`, resolved once at start.
`startOfLocalDayMs` (aggregator.ts) is the site midnight, so the reports' "today", the Today card
and the tariff share one clock with the rate table; the host's own clock is not read.

---

### 0. Foundations: the two grid quantities and the energy integrator

Two facts underpin every engine below, and getting them wrong is the source of
most historical bugs in this cluster.

#### 0.1 Trapezoidal, gap-aware integration (`integrateWh`)

`server/src/aggregator.ts::integrateWh(points, sinceMs, untilMs, maxGapMs=600000)`
is the one primitive that turns a power series (W samples) into energy (Wh) over
a window. Algorithm:

1. Clip samples to `[sinceMs, untilMs]`. If a sample exists just *before*
   `sinceMs` **and** the first in-window sample is within `maxGapMs` of it,
   synthesize a head point at `sinceMs` holding the pre-window value (assume the
   value held up to the window start).
2. Hold the last value to `untilMs` only if the tail sample is within `maxGapMs`.
3. Trapezoid each adjacent pair: `wh += ((v[i]+v[i-1])/2 · dtMs) / 3_600_000`,
   **skipping** any interval where `dtMs <= 0` or `dtMs > maxGapMs` (a gap → not
   extrapolated).

Returns `{ wh, coverageMs, totalMs, gapMs, samples }`. `coverageMs` (ms actually
integrated) is what the coverage gates below compare against.

| Constant | Value | Meaning |
|---|---|---|
| `maxGapMs` (default) | `10 min` | recorder heartbeats every 5 min while a device reports fresh content; a held device writes nothing (architecture chapter, section 4.3), so its stretch is a gap; > 10 min = lost coverage, do not extrapolate. The lifetime counters alone restate a held panel's reading across a gap the gate explains, up to 30 min, before integrating (architecture chapter, 4.4) |
| `INTEGRATE_HEAD_LOOKBACK_MS` | `10 min` | how far callers widen the query lower bound so the pre-window boundary sample is available |

> **F9 correctness note (v1.14.0):** the head-hold is conditioned on the *real*
> inter-sample gap (first-in-window − boundary), **not** the distance to the
> window edge. Otherwise the 5-min lifetime-rollup watermark could chop a real
> >10 min telemetry stall into ≤10 min slices and fabricate held-power Wh into
> `total_increasing` counters. An empty window contributes exactly 0.

#### 0.2 `gridImport` (DPU `ac_in`) vs `gridToHome` (SHP2 `grid_home_w`)

There are **two distinct grid metrics** and they are not interchangeable:

| Quantity | Source field | Recorder metric | Captures | Fleet lifetime key |
|---|---|---|---|---|
| **Grid import to battery** | DPU `ac_in` | `ac_in` (per DPU) | grid that AC-**charged the DPUs** — a *subset* of home grid | `fleet_grid_import_wh` |
| **Whole-home grid import** | SHP2 `wattInfo.gridWatt` | `grid_home_w` (SHP2) | grid metered at the SHP2 main that serves **home loads directly through the panel** — the term that closes the *load* balance | `fleet_grid_home_wh` |

On an SHP2 home the DPU `ac_in` reads **~0** while real grid flows through the
SHP2 main. Therefore **`grid_home_w` is the authoritative grid term** for the
solar-fraction, carbon, and tariff KPIs. But `grid_home_w` was only instrumented
in v0.34.0 with **no historical back-fill**, so for ~7 days after that update it
covered only the tail of the window while `panel_load` covered all of it — which
made the solar-fraction come out impossibly inflated. The fix is a **coverage
gate** (see §1.3), used identically by self-consumption, carbon, and tariff.

---

### 1. Self-Consumption / Solar-Fraction (`computeSelfConsumption`)

#### 1.1 What & why

Decomposes the last-7-day fleet energy into a conserved breakdown —
PV-generated, household load, battery charge/discharge, and grid import — and
derives the headline **solar fraction of load** (share of household consumption
*not* served by grid) and **direct-use ratio** (PV that went straight to load).
On an off-grid/no-export home the naive "self-consumption %" is structurally
100%, so the useful outputs are the breakdown and the two ratios.

#### 1.2 Inputs

| Input | Source | Notes |
|---|---|---|
| `pv_total` (per home DPU) | recorder | fleet PV |
| `ac_in` (per home DPU) | recorder | `gridImportKwh` |
| `pack{N}_in` / `pack{N}_out` (per pack) | recorder | battery charge / discharge |
| `panel_load` (SHP2) | recorder | `loadKwh` — the denominator |
| `grid_home_w` (SHP2) | recorder | whole-home grid (`gridToHomeKwh`) |
| SHP2 connector membership | `shp2ConnectedDpuSns(devices)` | scope: **home cores only** |

**Scope discipline (v0.9.76):** the numerator (PV/charge/discharge/`ac_in`) sums
over **SHP2-connected home DPUs only** because the denominator `panel_load` is
intrinsically home-only. Summing spare-core PV against home load once produced a
physically impossible `solarFractionOfLoadPct = 127%`.

#### 1.3 The calculation, step by step

1. **Window:** `since = now − windowDays·86_400_000` (default 7 days).
2. **Integrate energy per metric** via `windowedEnergyWh(...)` at a **300 s
   bucket** (`ANALYTICS_BUCKET_SEC = 300`). `windowedEnergyWh` memoizes each
   *completed calendar day*'s integral (immutable) keyed by
   `${dayStart}|${sn}|${sortedMetrics}` and only re-integrates today + the
   window's leading partial (7.4× faster warm; identical to whole-window to
   ~0.011 %). Cache retains ~10 days, pruned at 256 entries. It is cleared, with the
   report caches, when rows leave `samples` (a held-sample move, v1.188.1: the samples
   generation, architecture chapter section 4.4).
3. **Restore cloud-wedged cores (v0.78.0):** a SHP2-connected SN that's absent
   from the live device map (cloud-wedged) is added back by enumerating the
   `pack{N}_in/out` metrics that *actually exist* in the recorder via
   `listMetrics(sn)` — anti-fabrication: real recorded metrics only, an SN with
   no history contributes 0.
4. **Grid coverage gate:**
   ```
   gridHomeCoverageFrac = coverageMs(grid_home_w) / coverageMs(panel_load)   // clamped ≤1
   gridHomeTrusted      = shp2 present && gridHomeCoverageFrac ≥ 0.9          // GRID_HOME_MIN_COVERAGE
   ```
5. **Pick the grid term for KPIs:**
   ```
   gridForKpiKwh =
     no SHP2 (DPU-only)          → gridImportKwh          // ac_in IS the grid measure
     SHP2 && gridHomeTrusted     → max(gridToHomeKwh, gridImportKwh)
     SHP2 && NOT trusted (ramp)  → null                   // publish "unknown", never a wrong number
   ```
6. **PV↔battery↔grid apportionment (v0.93.0 audit #4):** the SHP2 carries the
   home from grid and tops the pool at the ~10 % floor, so grid *beyond* the load
   is what charged the battery from grid:
   ```
   gridToBatteryKwh = (shp2 && gridForKpiKwh!=null) ? max(0, gridForKpiKwh − loadKwh) : gridImportKwh
   pvToBatteryKwh   = max(0, batteryChargeKwh − gridToBatteryKwh)
   pvToLoadKwh      = max(0, pvKwh − pvToBatteryKwh)
   ```
7. **Headline KPIs (grid-displacement form, caps at 100 % by construction):**
   ```
   solarFractionOfLoadPct = (loadKwh>0.5 && gridForKpiKwh!=null)
        ? max(0, round(((loadKwh − gridForKpiKwh) / loadKwh)·1000)/10)  : null
   directUseRatioPct      = pvKwh>0.5 ? round((pvToLoadKwh/pvKwh)·1000)/10 : null
   ```
   > **v0.10.4 fix:** the prior `(pvToLoad + batteryDischarge)/load` form
   > double-counted PV that transited the battery (counted at charge *and* again
   > at discharge), yielding an impossible 104.5 % while importing 76 kWh grid.

#### 1.4 Coverage telemetry (`selfConsumptionCoverage`)

Because each home core's own metrics are integrated, a wired core that goes
cloud-offline silently deflates the KPIs. `selfConsumptionCoverage(connected,
homeDpus, devices, shp2Present)` reports:

- `homeDpusConnected` = `connected.size`
- `homeDpusReporting` = 0 when `connected.size===0`, else home cores with
  `devices[sn].online !== false`
- `coveragePartial` = `shp2Present && (homeDpusConnected===0 || reporting < connected)`

> **Anti-footgun (v0.69.0):** when the SHP2 *itself* is cloud-offline it reports
> **zero** connectors — the KPI is *least* trustworthy. Deriving the flag naively
> as `reporting < connected` would read `N < 0 = false` ("fine") in exactly that
> window. The explicit `homeDpusConnected===0` clause flags it partial.

#### 1.5 Outputs — `SelfConsumption`

`GET /api/self-consumption?days=<1..30>` (default 7), cached 60 s.

```jsonc
{
  "generatedAt": 0, "windowDays": 7,
  "pvKwh": 0, "loadKwh": 0,
  "batteryChargeKwh": 0, "batteryDischargeKwh": 0,
  "gridImportKwh": 0,          // DPU ac_in
  "gridToHomeKwh": 0,          // SHP2 grid_home_w
  "pvToLoadKwh": 0, "pvToBatteryKwh": 0,
  "solarFractionOfLoadPct": 0,      // null when grid untrusted
  "directUseRatioPct": 0,           // null when pvKwh ≤ 0.5
  "gridForKpiKwh": 0,               // null on the grid_home_w ramp
  "gridHomeCoverageFrac": 0.0,
  "homeDpusConnected": 0, "homeDpusReporting": 0,
  "homeDpusCoveragePartial": false
}
```

#### 1.6 Trace to HA

`/api/ha-state` → `solar_fraction_of_load_percent` (= `solarFractionOfLoadPct`),
`direct_use_ratio_percent`, `self_consumption_coverage_partial`. MQTT sensors:
`ecoflow_solar_fraction_of_load`, `ecoflow_direct_use_ratio`,
`ecoflow_self_consumption_coverage_partial` (binary; `entity_category:
diagnostic`).

#### 1.7 Config & guards

| Knob | Default | Effect |
|---|---|---|
| `?days` query | 7 | window (clamped 1–30) |
| `GRID_HOME_MIN_COVERAGE` (const) | `0.9` | grid-trust gate |
| `ANALYTICS_BUCKET_SEC` (const) | `300` | SQL bucket |
| `SELF_CONSUMPTION_TTL_MS` (const) | `15 min` | engine cache |

- **Honest null:** `solarFractionOfLoadPct` / `gridForKpiKwh` are `null` (→ HA
  "unknown") during the `grid_home_w` instrument ramp — by design.
- **No poison-cache:** latched with a projected DPU and the panel (`dpus.length > 0 &&
  shp2 != null`), or (v1.191.3) with no Core projected and every connected home Core known
  dark: the panel lists restored Cores (`homeRestoredSns`), none pending (`homeBasisPending`,
  10 min from the worker's start). A boot-partial snapshot (a DPU
  without the panel) is *returned* but never cached (v0.15.13); nor, with no Core projected,
  a panel listing no Core or a pending Core.
- **Keyed on its basis (v1.191.3):** `d<days>|<house panel>|<homeModelSns>|<homeRestoredSns>`,
  so a dark Core joining, leaving or returning (also inside the deferred re-arrival window),
  a Core's first projection, a projected Core leaving the list and a re-pinned house panel
  each rebuild it.

---

### 2. Lifetime Energy Accumulators (`recorder.getLifetimeTotals` + rollup)

#### 2.1 What & why

Monotonically-increasing kWh counters for HA's Energy Dashboard. HA ingests them
with `state_class: total_increasing` (`homeassistant/components/sensor/recorder.py`):
a reading below 0.9 × the previous one is a **meter reset**, and HA books the whole
new reading again; a smaller drop books a negative hour ("not strictly increasing");
a rise is booked as energy, whatever caused it. So these counters must never regress,
and never jump when what they measure changes: every published counter is
non-decreasing (the publish guard `guardLifetimeEmit`, below), and a battery-pool
change or the floor-gap re-seed is carried across explicitly (path (b)).

#### 2.2 The two accumulation paths

**(a) Watt-integrated fleet keys** — `fleet_pv_wh`, `fleet_load_wh`,
`fleet_grid_import_wh`, `fleet_grid_home_wh`, plus `circuit_<N>` keys.
`rollupLifetime()` runs every **5 min** (`LIFETIME_ROLLUP_INTERVAL_MS`; first run
~30 s post-boot). Each tick, for each key it integrates
`integrateWh(samples, watermark, now)` from `watermark − LIFETIME_ROLLUP_LOOKBACK_MS`
(so `integrateWh` sees the pre-window boundary), adds `wh`, clamps negative
deltas to 0 (a sign-flip can't decrement), and advances the watermark.
A read between rollups (`getLifetimeTotals`) integrates each series from the
watermark up to its **newest reading** only, never to the read instant (v1.193.0):
`integrateWh` holds the last reading forward, and the next reading revises that span,
so an extrapolated read came out lower after a load drop (100 Wh at 9 → 1 kW across a
90 s row gap, 3.2 kWh across a 10-min silence at 19.2 kW). Up to the newest reading
the segments are the next rollup's, and the rollup only adds after them, so a read
never exceeds what the next rollup persists. A published value lags the newest
reading by at most one sample interval (up to the 5-min heartbeat for a steady load):
delayed, never lost. The rollup still holds the last reading to its own instant.

**(b) BMS-sourced battery keys** — `fleet_battery_charge_wh`,
`fleet_battery_discharge_wh`. These come from the BMS coulomb registers
(`accuChgMah`/`accuDsgMah`), converted to home-relative Wh by subtracting a
per-pack baseline (`packDeltaWh`, deltas floored at 0), not integrated from
power. Each rollup stores `max(BMS, persistedFloor)` so a momentary BMS readback
dropout (0/null) never looks like "battery emptied".

The floors are pool-relative: the sum, over the member Cores' packs, of each pack's
delta from its baseline. The members are the **accepted roster**: a changed SHP2
source set is accepted only once it holds for `BMS_MEMBERSHIP_SUSTAINED_ROLLUPS` (3)
rollups, in both directions (v1.193.0). A Core that left stays in the sum meanwhile
(its held packs carried); a Core that joined is not summed, by reads or by rollups,
until the re-seed counts it (before, it entered at the next read with its packs' whole
history since their baselines: +6,144 Wh in one read on the test plant). Energy a
joining Core moves in the ~15 min before its re-seed is not counted.

**Continuity across a re-seed (v1.193.0).** The **membership re-seed** (v1.96.0) and
the **floor-gap re-seed** (v1.98.0, below) move the floors to the live sum of a
different set of batteries and carry the published counters by a **basis shift**: the
floor as that rollup ratchets it (`max(floor, live)`) less the new floor, per counter
(negative when a joiner's history raises the floor). It is kept per key in
`lifetime_basis` (`metric_key`, `shift_wh`, `updated_ts`, `reason`, and `owed_wh` /
`owed_ts` for the guard's take-back, below), loaded before the first read and included in `persistedWh`. The two floors, the accepted roster (the
`bms_membership` row) and every changed shift commit in **one transaction**
(`writeBatteryFloors`, absolute values). A failed commit writes nothing; the in-memory
floors, roster and shifts stay a matched pair for the process (the read path takes the
battery floors from memory) and the next rollup retries. A battery shift is never
written outside that transaction. `bms-membership.json` follows each commit (for a
release before v1.193.0; retried until written) and is read only while there is no row
(the first boot after an upgrade); one that disagrees with the row is logged and
rewritten. The log line ends `the published Battery Energy In / Out continue from their
last values (basis shift ±A / ±B Wh, now C / D Wh)`. Before v1.193.0 both re-seeds
published the step (at 10 % or more a meter reset: about 12,043 kWh of Battery Energy
In by 2026-09-07).

**(c) The energy bridge, while a home Core is dark** (`energyBridge.ts`). Paths (a)
and (b) read the Cores themselves. A Core with no reading of its own while its panel
slot stays connected reports nothing: its packs are carried at their held values (both
counters flat) and its PV integrates to 0. On 2026-10-14 23:52 MST all five Cores
went dark with the panel online; Home Assistant read battery in/out 0/0 and solar
0.0 kWh for 10-15 and 10-16 while the house ran about 48 kWh a day off those
batteries (the vendor ledger for 10-15: solar 48.8, battery out 49.0 kWh).

A Core is **dark** when it delivers no reading of its **own** (`coreReports`), whatever
the cloud's online flag says. Its own reading is a projection the recorder's gate writes:
content landed within 3 min and, for a Core, changed within `SHP2_READBACK_STALE_MS`
(5 min, the content clock the Energy flow card and the backup timers read). A Core the
cloud lists offline must also have changed after the offline flip. Dark therefore covers:

- a Core cloud-offline with no data since the flip;
- a Core listed online on a frozen meter: a quota that keeps failing, or a REST 200
  replaying a cached body;
- a Core listed online with no projection yet, or whose first body after a restart only
  seeded the content witness.

Not dark: a Core the cloud lists offline whose MQTT data still arrives and changes. Its
measured `pv_total` and BMS registers count, as the gate records them. The recorder writes
exactly the Cores that report, and the bridge meters every other connected home Core, so
no span is booked twice or by nobody. A Core the bridge has booked (it holds hand-over
markers) stays dark until it **hands back** (`handsBack`, below): through an online flip
before its first fresh body, and through a quota that keeps failing after the flip.

A slot is bridged once its Core has been dark for `BRIDGE_DWELL_MS` (3 min) from the
instant its own reading stopped (`ownReadingStoppedAt`). Listed offline, that is the later
of its `onlineChangedAtMs` and its last content change. Listed online, it is its last
content change; after a restart the instant persisted for it stands in. A slot is bridged
at once when no run of the add-on saw the Core stop (offline at the device list's first
sight, none persisted), or while it is marked. An online Core with no instant known (a
restart's first body) starts its dwell at the process's first sight of it, so a live Core
that reports seconds after a restart is never bridged. A `/status` flip lasts seconds, and
the 2026-10-03 `/device/list` blip flagged three Cores offline for about 92 s while their
MQTT data kept arriving (not dark at all). Inside the dwell nothing is bridged and no marker
or log line is written. The Core is then in neither power figure, so Fleet PV and Battery
Net read unknown rather than a partial sum.

**The hand-off instant.** The bridge takes a Core over at the instant its own reading
stopped. For each dark slot the window starts at max(the rollup watermark, that instant),
and the recorder counts the Core's own `pv_total` / `ac_in` only up to it
(`offlineHomeCores` / `ownEnergyUntil` in `buildContributors`): on every read at once,
and in a rollup once the dwell has passed. A rollup that falls inside the dwell still
counts the Core itself, and the bridge then starts at that rollup. So a Core that goes
dark between rollups keeps the energy the read path already showed, and no stretch is
counted twice. In a window where the bridge can book nothing for a dark slot (no slot
reading inside it: the recorder writes none while the panel's reading is not fresh), a
marked Core whose own readings arrive again counts them for that window instead: the
recorder its measured `pv_total` / `ac_in`, the bridge its own pack meters for battery in
and out (Σ ∫ `pack<N>_in` / `pack<N>_out`, the rows the gate wrote; `own` on the window in
`bridge.lastRollup`). Its BMS movement is still absorbed, the marker kept. Before, its PV
counted and its battery energy was booked by nobody for as long as that lasted (a REST
problem that keeps the panel's quota failing while the Cores' MQTT stream has resumed).

The instant is persisted (`bridge_offline_<sn>`, the row's ts). It is written when the Core
goes dark, kept through an online flip while the Core is marked, and deleted once the Core
is no longer dark (`/api/debug/battery-lifetime` → `bridge.offlineSince`). A restart reads
it back: the store then has no clocks for the Core, and the persisted instant stands in.
That matters after a
**crash** (a power cut, an OOM kill, an uncaught exception), which runs no final rollup:
the watermark is the last rollup's, up to 5 min before the crash, and the emit high-water
sidecar is the one that rollup persisted. Without the instant the cut and the bridge's
window would both fall at the watermark. The first publish after the restart would then
drop the PV and AC input the crashed process had shown since the flip (PV Production
stepped down 150-525 Wh in the replays), and the bridge would book again the battery
energy the BMS had counted before the flip (125-375 Wh). The Core's recorded series also
count up to the cut when it has no projection: no quota is fetched for a device listed
offline, so after a restart a dark Core usually has none. A crash restart therefore
publishes what the uninterrupted process would have (`recorderEnergyBridgeTransitions`:
read for read, every minute).

Each rollup window, for each dark slot, the bridge reads the slot meter
(`src<n>_w`, the panel's `backupInfo.chWatt`; negative = the Core supplies the panel):

```
acOut = ∫ max(0, −chW)      acIn = ∫ max(0, chW)
net   = acOut − acIn − pv   net ≥ 0 → battery out += net;  net < 0 → battery in += −net
```

The slot meters the **AC exchange** between Core and panel, not battery flow: PV that
charges a Core never crosses it, and the Cores' own conversion and standby draw is
invisible to it. The panel balance closes at AC (10-15: grid 2.22 + slot out 45.60 kWh
against a panel load of 47.95), and the split keeps grid + PV + out − in equal to the
panel load. `pv` comes from one of the bases in the table below. The window is clamped to
15 min (`BRIDGE_MAX_WINDOW_MS`), so the first rollup after a graceful restart never spans
the downtime (its final rollup leaves nothing pending). After a **crash** the rows from the
last rollup to the crash are in `samples`, so when slot rows were recorded in the 15 min
after the watermark the window starts at the watermark instead: the downtime itself has
no rows, and `integrateWh` does not integrate across a gap over 10 min. Clamping past them
had dropped up to one rollup window of every dark Core's battery and solar energy (about
0.28 kWh at a 3.4 kW drain) while Panel Load and the grid counters booked the same minutes.

**Which rows.** A window books the slot rows that exist, whatever the panel's reading is at
the rollup instant: the recorder writes a panel row only while the panel's reading is fresh
(`projectionRecordable`), so each row is a reading. Judging the whole window on the instant
had dropped the minutes that had rows whenever a rollup landed in a cloud shadow or a quota
stall (an hour with a quota stall across one rollup instant booked 3.10 of 3.39 kWh of
battery out). A dark slot
with no row in the window while its last row is less than 10 min old
(`INTEGRATE_HEAD_LOOKBACK_MS`) **holds** the window: nothing is booked or written, the
watermark stays, and the next window integrates across the gap from the rows on both sides,
as `integrateWh` bridges a gap of up to 10 min inside one window (`bridge.lastRollup.held`).
The recorder holds `fleet_pv_wh` and `fleet_grid_import_wh` with it, so the Cores' own rows
and the slots cover the same span. A longer gap that the gate explains (the panel watched
through it and held: architecture chapter, 4.4) is held too while it is within
`HELD_ENERGY_BRIDGE_MAX_MS` (30 min), the 15-min clamp waiting for it as well, and once it ends
the panel's held reading is restated across it every 5 min, as v1.188.0's rows were (a 10-poll
replay had lost 0.52 of an hour's 3.39 kWh of battery out). A gap past the bound, or one the gate
does not explain, is not bridged. A Core whose own readings arrive (above) is not held: its own
meters count instead.

A Core listed connected by two panels (one panel's source list is stale) is metered once,
at one listing (`connectedSourceListings`): on an online panel whose reading is fresh, else
online, then the house panel, then the lower serial, never the device map's order. Battery
Net and the rollup had counted both slots. The backup timers' bound reads the same listing.

| Basis | When | PV over the window |
|---|---|---|
| `night` | sun below the horizon at both ends of the window (`solarPosition` at the install site: `bridgeSite` of the recorder's `siteCoordinates()`, which is `FORECAST_LAT` / `FORECAST_LON`, or, with `SITE_LOCATION_FROM_HA`, Home Assistant's home location as an earlier run saved it; the options' placeholder default, a Phoenix centroid, when that is not a coordinate) | 0 — physics, not a reading |
| `measured` | daylight, and this slot's panel PV field has passed its check against the inferred bound (persisted `bridge_pvseen_<panel>_<slot>`) | ∫ `src<n>_pv_w` (the panel's `pvHeightChargeWatts + pvLowChargeWatts`, else `pvChargeWatts`) |
| `inferred` | daylight, the field not trusted (not yet checked, or below the bound) | monotone envelope `max(prev, Σ(acOut − acIn) + (pct − pct₀) × capWh)` from the slot's first daylight window of its dark span that day, rising by at most `slotMaxRiseWh` in a window (below) |
| `unchecked` | the power sensors only (`slotPowerBasis`): daylight, the field present, not trusted and not found below today | the field as read, for Fleet PV and Battery Net; the rollup books the same window `inferred` |
| `unbridgeable` | no slot reading in the window (the panel reading was not fresh), or an inferred window the meter did not cover or whose rise the slot's solar cannot make (re-anchored); for the power sensors, the panel reading is not fresh now (`shp2ReadbackFresh`) | nothing booked at the slot (a marked Core's own readings count instead, above) |

The site matters on any install away from the placeholder: judged at Phoenix's coordinates, a
Berlin morning (10:00 CEST is 01:00 MST) would take the night basis and book the solar a dark
Core passes to the house as battery out, and a Berlin night the inferred basis, with both
power sensors unknown all night.

`capWh` is the slot's capacity: the Core's capacity ratio × the slot's nameplate (the
panel's per-source `fullCap`), capped at the nameplate, the basis the panel's per-source
percent is a fraction of. The ratio (Σ the packs' full-charge capacity ÷ Σ their design
capacity) comes from a capacity tracker the recorder keeps for the bridge (`coreRatios`;
file `pool-energy-basis-bridge.json`, seeded from the runway tracker's file while its own
holds no Core, the seeded ratios written to its own file at that first load; a failed
write is not logged, and is tried again when a Core is measured or at the next boot). At
each rollup the tracker measures every panel's connected Cores that are listed online with
a complete pack list and are not dark to the bridge: a Core that delivers a reading of its
own, and a marked Core once it has handed back. A
dark slot's Core is never measured, so its slot is counted on what the tracker holds: the
Core's own last measured ratio at any age (`held`), else, when the tracker holds none for
that Core, the lowest ratio it holds for any Core (`min-known`), else the nameplate, only
when it holds no ratio at all (`nameplate`). `measured` is the tracker's basis for a ratio
read from the pack figures now, so it is not the basis of a dark slot: a replayed body, or
the first body after a restart, lists pack figures and is not a reading, and does not move
a dark slot's figure. When the tracker does
not answer, the slot keeps the figure last resolved in that process (`unavailable`), and
with none, or when the panel reports no capacity for the slot, it has no capacity: the
inferred basis and the field check do not run for it. The pool figures replace a held
ratio older than 30 days with the lowest known one, the runway's safe side (chapter 5);
the bridge does not, since that would lower one slot's bound rather than describe its
Core. Each slot's capacity is resolved at every rollup that books a bridged dark slot, day
or night (a rollup that holds its window for a missing panel row resolves nothing), and
logged when the bridge starts metering the slot and on every change of basis or whole-Wh
figure (`energy bridge: slot 2 is counted on 28.23 kWh — ×0.9188 of its 30.72 kWh
nameplate, its Core's last measured ratio, of <ISO time> (held)`; with more than one panel
the line names the panel, never a serial); nothing is resolved or logged while no slot is
bridged. The instant in a `(held)` line is the tracker's: the last rollup the Core
delivered a reading at, and after a restart the instant last written to the tracker's
file, which is re-stamped hourly while the ratio is unchanged (up to an hour before the
last reading; the ratio is the same). A figure that changes while its slot stays bridged
restates that day's percent change on the new figure in the window where it changes. A
Core's own ratio does not change while its slot is dark; the figure of a slot counted on
the lowest ratio the tracker holds, or on the nameplate, changes when another Core's
reading changes what the tracker holds (on the reference ratios one Core's return raises
it by up to 2.4 %, which revokes a trusted field reading under about 0.87 of its bound).
A reading the tracker does not measure, one that arrives between two rollups or over MQTT
while the Core is listed offline, is in the recorded pack rows only: if the Core is dark
again by the next rollup its slot stays on the older ratio, and a newer reading lower by
about 2.4 % or more leaves a field reading 0.87 of its bound revoked while that ratio
stands. A Core that hands back at a rollup that holds its window, and is dark again by the
next, keeps the day's earlier starting point with its new ratio.

Before v1.207.0 the bridge read the recorded `pack<k>_full_cap_mah` rows at most 45 days
back (and only while they survived the samples retention, 30 days by default), cached for
6 hours, and then counted the slot on its nameplate without a log line:
2.8–8.8 % more a slot on the reference plant, which raises the inferred bound by that
share of its stored-energy term (due at the first daylight window of 2026-11-29 for Cores
whose last pack rows are of 2026-10-14). The figures are the same before and after the
release on a supervised install whose Cores' ratios are in the runway tracker's file
(`pool-energy-basis.json`) and whose last pack rows were still being read (inside the 45
days and the samples retention): ratio ×
nameplate is the pack rows' sum where the packs' design capacity sums to the slot's
nameplate (five packs of 6,144 Wh on the reference plant), 28,889 / 28,227 / 29,879 Wh by
the ratios in that file. On the reference plant the running v1.205.1 build's step × 100
(28,888.99 / 28,226.97 / 29,878.58 Wh on 2026-11-15) equalled ratio × nameplate to under
0.01 Wh on each slot. They differ in five cases, each named by its log line. Where the
pack rows are no longer read at the update (older than 45 days, or pruned by the samples
retention), the figure returns from the nameplate to the Core's own. Where the tracker holds no ratio of the Core's own, the slot
takes the lowest ratio the tracker holds: a secondary panel's Cores (their ratios are in
`pool-energy-basis-panels.json`, which is not the seed) and a Core no tracker ever
measured. A run with persistence disabled (`POOL_ENERGY_BASIS_DIR` empty, or unsupervised
with it unset) is on the nameplate after a restart while the Cores are dark, where the
pack rows had covered 45 days. A supervised install with no readable tracker file (neither
the bridge's own nor the runway tracker's) is on the nameplate, where pack rows inside the
45 days had been used. A slot whose panel reports no capacity (`fullCap` missing)
has no capacity figure, where the pack rows' sum had been used: while its field is not
trusted nothing is booked for it in daylight (no solar, no battery energy), and the field
is not checked.

A 0 W reading from a field never checked is not "no PV": the panel PV fields read 0
at night on 2026-10-16 and had not been observed in daylight when the bridge shipped.

**Checking the panel's PV field** (`pvFieldVerdict`). One reading proves nothing, so the
inferred envelope runs in every daylight window of a dark slot whatever the basis, and
the field's integral is summed over the same windows. Once the envelope has risen
`BRIDGE_PV_EVIDENCE_STEPS` SoC steps (8; one step = 1 % of `capWh`, 0.28-0.30 kWh on the
live Cores), the field is **consistent** if it reads at least the bound less a tolerance of
max(`BRIDGE_PV_TOLERANCE_STEPS` steps, `BRIDGE_PV_TOLERANCE_FRACTION` of the bound) — two
steps or 15 %, `pvFieldTolerance` — and **below** otherwise (in a check begun just after a
refused window, below only past the tolerance and 3 steps more; see "A rise the slot's solar
cannot make"): it reads less PV than the Core
demonstrably took in, by more than the bound's own error. That error is one step of SoC
quantization at each end (the percent is an integer) plus the capacity error of `capWh`.
Measured on 2026-10-18 (one panel, three dark slots; the field replayed from the recorded
`src<n>_pv_w` series against the bound, which reproduced the log's six verdicts to the
minute): the honest field read 1.13 / 1.37 / 0.89 of the bound at 1 kWh, 1.05 / 1.16 /
0.91 at 2 kWh, 0.99 / 1.07 / 0.93 at 5 kWh, 0.93 / — / 0.94 at 10 kWh and 0.92 / 0.97 /
0.90 at dusk (28.1 vs 30.3 kWh over the three slots), its shortfall by dusk 2.7 / 1.2 /
3.4 steps (7.7 / 3.5 / 9.6 %), one window at 10.4 %. With one step of tolerance and four
steps of evidence, the rule as first shipped, all three slots were trusted at about 1 kWh
and revoked at 2.99 / 7.66 / 9.54 kWh, each by 0.29-0.32 kWh — just over one step — and
the Now view lost solar, battery and consumption from 11:15 until dusk. On the days the
Cores reported (10-12, 10-13) the bound read 0.84-0.85 of their own `pv_total`, and
0.79-0.94 of the vendor ledger's solar on 10-15..10-17; the field was not recorded before
v1.188.1, so its ratio to the Cores' own figure is unmeasured.

A verdict is acted on once it has held for `BRIDGE_PV_VERDICT_HOLD_MS` (one hour) of
daylight check windows, or at once when the field differs from the bound by
`BRIDGE_PV_GENUINE_WH` (2 kWh, about seven steps) in the verdict's direction
(`pvVerdictHolds`): the same rule for trust and for revocation, so a transient the growing
tolerance absorbs within the hour — the bound rising in whole steps while the field
integrates smoothly, a field that lags the meter across a ramp — changes nothing. A
consistent field is trusted from then on (persisted, so it survives restarts and later
days). A below field is not trusted, and a trusted field that falls below is revoked (its
row deleted). Until the revocation acts, a trusted field found short is still booked on the
`measured` basis: the shortfall against the bound has first to exceed the tolerance (two
steps, or 15 % of the day's bound so far), and the verdict then holds for an hour unless the
shortfall reaches 2 kWh — so a slot whose trusted field freezes low books up to about the
larger of the tolerance and 2 kWh of solar short of the bound (in a check begun just after a
refused window, the larger of the tolerance plus 3 steps and 2 kWh), plus a window's rise and a
step of quantization, before the field is revoked, and its battery in and out carry the same
error the other way (the slot meter is preserved); the one-step rule's exposure was about one
step. In time that is an hour or more after the freeze, longer when the day's bound is large
or the Core charges slowly (a replay: 3 kW of solar, 1 kW to the house, a 28.9 kWh Core, the
field frozen at 500 W at 11:00 — revoked 80 min later, 2.5 kWh short of a 15.2 kWh bound; the
same freeze at 14:00, the bound past 20 kWh — 135 min, 4.2 kWh), and a field that stays
within the tolerance is never revoked. The shortfall is not booked back: the inferred basis
resumes from the envelope, which kept rising through the held windows, so nothing steps down
and the day's counters keep the error. The power sensors publish the frozen field through
the hold (Fleet PV low, Battery Net high by the same amount), as does the backup timers'
bound. Every verdict acted on logs both figures, the tolerance and when the verdict
first appeared (`energy bridge: panel … slot … PV field read X kWh since … against the
inferred lower bound Y kWh (one SoC step Z kWh, tolerance T kWh) — … since …`), so the
first sunny day of an outage can be checked from the log; the debug block's `pvChecks`
carry a candidate verdict not yet acted on. The check restarts at night, when the field or
the slot meter does not cover a window, when a window's rise is refused (below), and when a
dark span begins. A below verdict holds until the check restarts, and a refused window does not
end it, so there is no trust/revoke churn within a day. A field that reads a
fraction r of the solar passes the first verdict only when r ≥ 0.75 (as before), and at a
large bound only when r ≥ 0.85. A field reading high is not caught: the bound is a lower
one.

**A rise the slot's solar cannot make** (v1.213.3, `slotMaxRiseWh`). The bound rises with the
percent, so a percent that moves without the energy raises it as if solar had come in. Near
full the packs' BMS does that: on 2026-12-11 each pack climbed to 99 % within 10-15 minutes,
4-8 steps in one 5-minute window (1.18-2.29 kWh, 14-27 kW), while the fields read a steady
~1.3, ~1.7 and ~2.2 kW (slots 1, 2, 3) and the slots drew nothing from the grid. The bound
overtook the honest fields, which had read 1.06-1.47 of it in the hour before each slot's first
jump, and revoked all three (slot 2 at 12:39, on the 2 kWh margin;
slots 3 and 1 at 13:24 and 14:19, after the hour); slot 2's inferred basis then booked the
jump, 2.29 kWh of solar for a window whose field read 0.14 kWh, and 2.26 kWh of battery in. Each window's rise now has a ceiling: the solar
the slot's Core can make in it, its `PV_STRINGS` strings (today's 10 + 4 × 400 W when the
option is unset; the recorder's `pvStringsW`) at `BRIDGE_PV_RISE_HEADROOM` (1.25), plus one
SoC step — the percent is an integer, so a window's rise can exceed the solar by under one
step. On today's strings a 5-minute window of a 28.9 kWh Core may rise 0.87 kWh. A window that
would raise the envelope by more is not inferred: it re-anchors at the window's end, as an
uncovered window does, so nothing of the jump is booked from the percent, and the field check
restarts with it, except a below verdict in force: that verdict reads no sums and lasts as long
as its check (until night, an add-on restart, a window the field or the slot's meter does not
cover, or the Core reporting again), so it stands (its base moves with the re-anchor and the
window's field is not added, so the figures `pvChecks` shows go on from where they stood).
Deleted, it would publish a field already found short as `unchecked`, and near full a restarted
check cannot reach its evidence before dusk. Nothing else is carried across a refusal, a
consistent verdict included. The windows on either side of a jump rise under the ceiling (12-11,
slot 3: a step each at 12:04 and 12:09, two at 12:19 between its refused windows, one at 12:34),
and sums kept across it would hold the climb before it: replayed with the check begun at sunrise
or restarted between 09:00 and 12:15 and the field read at the recorded figure or 3-20 % under it
(mostly within the tolerance the check is meant to pass), a kept check revoked the field in 32 of
66 runs, every one with the field read under the recorded figure; a restarted one, in none. The
climb after a jump lands in the restarted check and stays in its sums, while its tolerance starts
again at the two-step floor, and three steps over the solar there would revoke an honest field.
So a check the slot begins within 30 minutes of a refused window
(`BRIDGE_PV_REFUSAL_MARGIN_WINDOW_MS`, from the window's end to the check's start, across a window
the panel does not cover) needs the field 3 steps further short before it finds it below, for as
long as it runs (`BRIDGE_PV_REFUSAL_TOLERANCE_STEPS`, shown in `pvChecks` as `belowMarginWh`); the
consistent side is unchanged, so a field in between reaches no verdict. In that check a field
short by more than the tolerance but by no more than 3 steps beyond it reaches no verdict: a trusted one stays trusted, an
untrusted one is published `unchecked`. A check begun later holds none of the climb and is judged
with no margin. A refusal while a below verdict is in force is not recorded (that check is kept,
and the field is already known short). An add-on restart forgets the refusal with the checks. A
field short by more than the tolerance and the 3 steps is still found below, and its log line
names the margin. A candidate verdict on hold is dropped with the sums, so a field
that goes bad shortly before a jump is found only when a check next reaches its evidence. The
rise judged
is the envelope's, so a percent climbing back to where the envelope already stands is not
refused. Each refusal logs one line (`energy bridge: slot 2's state of charge read 91 → 99 %
over 5 min, a rise of 2.29 kWh where its solar can make at most 0.87 kWh — the window is not
inferred: the inferred bound restarts from 99 % and the PV field check restarts`, or `keeps its
below verdict`;
with more than one panel the line names the panel, never a serial). The rollup's reason for the
window (the debug block's `lastRollup`) says the state of charge rose by more than the slot's
solar can make; its ledger row is `unbridgeable` with nothing booked. A trusted field books the
window as before. Replayed through `inferPvStep` and a copy of the field check on every daylight
window from 2026-10-20 to 2026-12-12 (20,274; the replay reproduced the ledger's basis on each and the log's six trust and revocation lines
to the minute): exactly the six jump windows of 12-11 are refused and none of the three
revocations happens; no other window rose more than 0.64 kWh (2.1 steps, 11-20, also near
full), and the highest field reading in those 54 days was 4.5 kW. A climb under the ceiling still
raises the bound: 11-20's 2.1-step windows passed, and the tolerance held them with 0.29 kWh to
spare. The ceiling scales with the strings, so a larger array catches less: on 9 kW strings the
4-step windows pass and two of the three revocations stand. A slot whose strings are set to none
(0 W) makes no solar and may rise the one step alone; with no capacity figure there is no
ceiling. A percent that falls without the energy lowers nothing (the envelope holds), so it
is not refused. The ceiling is a window's, so a jump inside a stall the rollup holds open (a
gap the quota gate explains) is judged against that window's whole ceiling: the window after
the stall runs up to 15 minutes (`BRIDGE_MAX_WINDOW_MS`), with three times a 5-minute window's
ceiling, so a jump of about 4-6 steps there is not refused and lands in the running check
(probed in the recorder: a 20-minute stall with a 4-step jump under a 1.8 kW field revoked the
honest field after its hour; 3-step jumps did not, and 8-step jumps were refused).

Where the energy goes:

- **Battery.** Rows `bridge_battery_charge_wh` / `bridge_battery_discharge_wh` (their ts
  is the bridge's watermark) are added to the emitted battery totals in
  `getLifetimeTotals`, on top of the BMS floors. They are deliberately **not** folded into
  `bmsChargeFloor` / `bmsDischargeFloor` or the persisted `fleet_battery_*` rows: the floors
  are seeded from those rows, and the floor-gap re-seed (floor more than
  `BMS_RESEED_MIN_GAP_WH` above the live sum for `BMS_RESEED_SUSTAINED_ROLLUPS` rollups)
  would read a bridged total as a floor for a pool that no longer exists and re-seed the
  floors needlessly. (Before v1.193.0 that re-seed also stepped Home Assistant down: a
  negative hour while the step was under 10 % of the counter, a meter reset — the whole
  counter booked again, the phantom-kWh failure — at 10 % or more. It now carries the
  published counters by a basis shift, path (b) above.)
- **PV.** Added to `fleet_pv_wh` at each rollup (`bridge_pv_wh` keeps the bridged share);
  the dark Cores' own `pv_total` / `ac_in` count only up to the hand-off instant, so a
  frozen projection's heartbeat rows cannot double-count.
- **Grid to Battery Charge.** The dark slots' `acIn` (the Cores' AC input, metered at the
  panel) is added to `fleet_grid_import_wh` in place of their own `ac_in`.
- Bridged energy steps in at each rollup. Between rollups the pending integral keeps each
  dark Core's own energy up to its hand-off instant, so a Core going dark between rollups
  does not take back what a read already showed. As a backstop, every published counter
  holds a dip between reads of up to `LIFETIME_HOLD_DIP_WH` (5 kWh; v1.188.1 gave it to
  `fleet_pv_wh` and `fleet_grid_import_wh` alone, the rest held 50 Wh): their rows only
  grow, so a lower total is pending energy the read path no longer sees (a Core whose
  slot leaves the panel mid-window, for one), never a reset. A replaced database
  continues from the last published value (a basis shift, `guardLifetimeEmit` below)
  instead of passing through.
- **The Today card** (`/api/summary/today`, and the Solar tab's Today tile). Each rollup also
  writes one row per bridged Core to the `bridge_ledger` table (`bridgeLedgerRows`): the window
  `[since_ts, until_ts]`, its basis, what the rollup booked for that Core (PV, AC input, battery
  in and out), the slot's AC output (∫ max(0, −chW), which no lifetime counter keeps) and the
  slot meter's coverage of the window. A window the bridge metered but could not book (no slot
  reading in it, no capacity, a re-anchored inferred window) is written with zeros; a held
  rollup writes nothing; a window where the Core's own meters counted instead
  (`BridgeSlotWindow.own`) is not a bridged window and is not written. The rows are pruned with
  the samples retention. `computeTotals` with `bridged` adds, for each window that ended in the
  range, the booked energy to Solar produced, AC output and the battery flows, and leaves the
  Core's own samples out of the window (`integrateWhOutside`); outside the windows its own
  samples count as before. The windows are the bridge's hand-off instants, the cut the lifetime
  rollup makes, so the card's day is the change of `fleet_pv_wh` and of the two emitted battery
  totals over the same day, and no stretch is counted twice across a hand-over, including an
  hour in which a marked Core's own MQTT readings are recorded while the bridge still meters its
  slot. A window counts at its rollup instant, when the counters stepped by it: one that
  straddles midnight counts to the day it ended in, as Home Assistant's daily change does. While
  the bridge still meters a Core (its last window ends at the bridge's watermark), the Core's own
  samples since are left out as well, so a read between rollups never shows what the next one
  takes back. A connected home Core with no projection (dark since a restart) keeps its recorded
  series up to the windows, as `buildContributors` does. The slot meter's coverage of the
  windows counts toward `pvCoverage` and `homeCoverage` (the card's "% measured"). `fleet.bridged`
  carries the share (already in the figures, and in `batteryChargeWh` / `batteryDischargeWh`,
  which then hold this AC-basis share beside the pack-DC one), the windows by basis, and
  `pvInferredWh`, the solar booked on the inferred basis: a lower bound. The card notes "via
  panel" under each figure with a panel-metered part and "lower bound" under inferred solar
  (`web/src/cards/todayText.ts`); a bridged span that is all night leaves Solar unmarked (no
  solar is booked at night). No other caller asks for the bridged totals: the vendor-ledger
  comparison and the pack-DC round trip (energy history) and the reconnect report's PV coverage
  keep the Cores' own meters. The ledger has no backfill: windows booked before it existed are
  not in it, so on the day it first runs the card counts the bridged energy from then on. The
  card's day runs from the site's midnight (`startOfLocalDayMs`) to the next (`dayEndMs`), and the
  payload carries `siteTimeZone` (v1.191.1), the zone the card writes its "since" time in rather
  than the browser's.

**Hand-over.** For every held pack of a bridged Core the bridge writes a marker
`bridge_dark_<pack>`: the packs the Core's projection carries, or, with no projection (dark
since a restart), every held row except a pack another chassis carries now
(`heldPackKeysOf`). A row a pack left when it moved or was replaced, or a slot the store
hides, can never move, so its marker was never spent and the Core stayed marked for good:
bridged at once on any later dark moment, a 6 s `/status` blip included, with no dwell, its
whole rollup window booked at the slot beside what the BMS had counted. A Core that hands
back with its whole pack list (its pack count met) also spends the marker of any pack it no
longer reports, logged (`marker(s) spent for pack(s) the Core no longer reports`). A marked pack reports its held value, and any movement of its
registers off it is absorbed as `computeBmsBatteryDetail` sees it: the pack is re-baselined
(`base := register − held`), so that pass reports exactly the held value and counting
resumes from it. The marker is spent (the hand-over) only once the Core **hands back** (`handsBack`). It
must have **reported since its return** (`reportsSinceReturn`): it is online and its content
clock (`contentChangedAtMs`, the v1.181.0 `dpuContentWitness`) moved at or after its online
flip, or, online since before this process saw it, moved at all (the store's first body
after a restart only seeds the witness). It must also deliver a reading of its own now
(`coreReports`). That is the instant the bridge stops metering it. Movement before that is
energy from the dark span, which the bridge counts, so it is absorbed with the marker kept
and the energy kept in `bridge_absorbed_<pack>_chg` / `_dsg`:

- MQTT battery data (DPU `cmdId` 28, `accuChgCap` / `accuDsgCap`) that the store still
  translates while the cloud lists the Core offline. Without this the held value trailed
  the projection: an online flip on that projection re-baselined on a stale register,
  spent the marker, and the real jump arrived later through the normal path (the v0.45.0
  guard caps only one pack's capacity per pass). A 4-h night replay with 10 min of such data
  booked 26.7 kWh of battery out against 13.6 kWh true.
- A frozen projection at an online flip that lands before the first fresh reading, and a
  reconnect burst of queued data from early in the dark span that arrives just before the
  flip.

At the hand-over the marker and the absorbed rows are deleted, and one line per Core logs
what the BMS counted while dark (the absorbed rows plus this pass: absorbed) against what
the bridge counted (published: at the slot on the AC basis, or the Core's own pack meters
for a window its slot could not be read). The jump is absorbed whatever its size, below or above one
pack's capacity. A pack whose registers have not moved since the return keeps its marker
until they do; that pass's line then says `(N still marked)`, and the pack's own line
follows with its figures. A read-only (debug) pass reports held and writes nothing. A gap
the bridge did not count (no marker) still goes through the corrupt-read guard and the
persistence re-baseline of path (b).

The per-Core figures behind the two return lines (`bridge_core_<sn>_chg` / `_dsg`) are
cleared by the bridge's own rollup, once the Core has left the dark set and every marker
of it is handed over. The hand-over usually runs first, in a read (the publish runs
every 30 s, a rollup every 5 min), so the hand-over line and the bridge's `Core … is no
longer bridged … bridged X kWh in / Y kWh out while dark` line both print the figures,
in either order.

**Limits.** The bridged battery figures are on the AC basis at the panel: replayed on the
online days 10-03..10-14, the inferred split kept battery in within about 2 kWh/day of the
DC counters and read battery out 5-8 kWh/day low. Inferred PV is a lower bound: 0.83-0.90 of
the measured PV on 8 recorded days, short by a near-constant 4.7-6.1 kWh/day (most likely
the Cores' own draw), and up to one SoC step (~290 Wh) per Core per anchor either way. With
the measured basis, battery in would read about 5 kWh/day high instead. At the return, the
span from the bridge's last rollup to the Core's hand-back (at most one rollup window, 5 min)
is booked by neither: the hand-over absorbs it. That holds however long the Core stays listed
online without a reading of its own before handing back, since the bridge meters it until
then. At an outage start, the battery flow from the Core's last register reading to the
bridge's window start is absorbed at the hand-over without being bridged. That window is the
cloud's offline detection or the 5-min content window, plus a rollup that fell inside the
dwell. When no
run of the add-on saw the flip, there is no instant to persist: the Core went offline while
the add-on was down, or within one publish (30 s) before a crash. After a graceful stop
nothing is lost (the final rollup leaves nothing pending). After a crash while the Core
was reporting, the first publish drops the PV and AC input pending since the last rollup.
The bridge's first window books that span back (it starts at the watermark when slot rows
were recorded after it, however long the downtime), so Home Assistant sees a dip of up to
one rollup window's energy, then the rise. That span's battery energy is counted by the BMS
and again by the bridge (at most one rollup window). Nothing can be bridged while the
panel itself is dark, beyond a gap the gate explains of up to `HELD_ENERGY_BRIDGE_MAX_MS` (its
held reading restated, above); and there is no backfill: a bridge that starts mid-outage counts
from its first window (the energy before it is absorbed at the hand-over; the vendor's
`ecoflow_panel:vendor_*` statistics cover those days).

> **Anti-footgun — no rollback past the bridge once it has booked energy.** The bridged battery
> energy lives only in the `bridge_battery_*` rows, which a release without the bridge does not
> read. The rows only grow: a hand-over clears the markers and the per-Core rows, never these.
> So from the bridge's first booked window (`/api/debug/battery-lifetime` → `bridge.chargeWh` /
> `dischargeWh` non-zero) for good, rolling back below v1.188.1 drops every outage's bridged
> energy at once from the two emitted battery totals. What Home Assistant does with the step
> down depends on its size against the counter (`reset_detected`: a reading below 0.9 × the
> previous one):
>
> - **Under 10 % of the counter** (the sum of every outage bridged so far: at the 2026-10-16
>   totals, 3,589.7 kWh in and 3,566.5 kWh out, up to about 359 kWh, roughly 7 dark days at
>   about 50 kWh/day): the hour of the rollback books the bridged energy as a negative change,
>   with HA's "not strictly increasing" warning, and an upgrade back to v1.188.1 or later reads
>   the rows again and books the same amount back as a positive hour.
> - **10 % or more:** HA treats the drop as a meter reset and books the whole counter again
>   (the phantom-kWh failure).
>
> Either way the Energy dashboard is wrong for those hours, so once the bridge has booked
> battery energy, do not roll back below v1.188.1.

> **Anti-footgun — no rollback past v1.193.0 once a counter carries a basis shift.** The shifts
> live only in the `lifetime_basis` table, which an older release does not read: it publishes
> the rows without them. Once any key's `details.<key>.shiftWh` in `/api/lifetime-energy` is
> non-zero (after a battery-pool change, a floor-gap re-seed or a rebased drop), rolling back
> steps that counter by the shift at once: down for a positive shift (a Core that left, the
> floor-gap repair, a replaced database), up for a negative one (a Core that joined). Home
> Assistant books a step down of 10 % or more as a meter reset, a smaller one as a negative
> hour, and a step up as energy. Do not roll back past v1.193.0 after a pool change.

#### 2.2b Battery Energy from Grid and from Solar (v1.215.0)

Home Assistant 2026.12's home battery can be measured per direction (`BatterySourceType`:
`stat_energy_from_grid`, `stat_energy_from_solar`, `stat_energy_to_home`, `stat_energy_to_grid`).
Two lifetime rows give the charge by source, `fleet_battery_from_grid_wh` and
`fleet_battery_from_solar_wh` (`battery_from_grid_lifetime_kwh`, `battery_from_solar_lifetime_kwh`;
energy, `total_increasing`, kWh): its energy from the grid and from solar. Battery Energy Out is its
energy to the home; nothing is its energy to the grid.
This release publishes no power sensor per direction, which that mode requires for the battery's
power (`_validate_battery_measurement` refuses a `stat_rate` without `power_config`), so the
guidance stays "Only total in and out" (the power wiring in 2.7 below).

`recorder.ts bookBatterySources` books both at each rollup, after the watt loop, from the windows
the other counters just booked; the arithmetic is `batterySources.ts` (pure). Each part comes from
the meter that measures it, never as a remainder of Battery Energy In.

**A dark slot** (a home Core metered by the energy bridge), per bridge window, from the bridge's
own figures (`darkWindowSources`, `darkSlotSources`):

```
in    = windowSplit(acOut, acIn, pv).inWh        the window's Battery Energy In (pv = 0 on 'night')
grid  = min(acIn, in)                            the AC intake that stayed in the battery
solar = in − grid                                PV serves the slot's AC output first
```

so `grid + solar = in`, `grid ≤ acIn`, `solar ≤ pv`. On the `inferred` basis with `acIn` above
`SOURCES_EPS_WH` (1 Wh) the PV figure is the rise in stored energy less the net AC intake, which
can carry grid energy: that share is booked as neither (`unattributedWh`). A window the bridge did
not book (`unbridgeable`: no slot reading, a refused or uninferable daylight window) books nothing,
whatever AC it carries, as Battery Energy In books nothing for it. A window booked from the Core's
own pack meters (`own`) books no grid (the slot has no reading); its solar comes from the reporting
path below. A held bridge window books nothing; its windows come back merged.

**A reporting Core**, in Battery Energy In's set (`bmsMembersOf`):

```
grid  = ∫ max(0, src<slot>_w)                    over the slot's window below, one listing a Core
solar = min(∫ pv_total, ∫ max(0, pv_total − max(ac_out, total_out)))   over PV Production's window
```

- `grid` keeps its own watermark (`battery_sources_reporting_grid_wh`'s `ts`), moved only at a
  rollup at which Grid Import (Home) and the bridge both advanced (so never past the bridge's): a
  held one holds it, and the merged window books once. From it each slot books the parts its
  bridge windows leave (`spansOutside` of all its windows, own-meter ones included;
  `bridge_ledger` read back at start): the two partition the span wherever a window starts, so
  each instant of a slot's intake is booked once, by one path. Lost at a restart: own-meter
  windows (no slot reading) and a window whose ledger write failed (booked twice if the watermark
  lags).
- `solar` uses the Core's own meters only (one device, one clock): `pv_total`, `ac_out`
  (`outAc5p8Pwr`) and `total_out` (`wattsOutSum`), step-wise on the union of their row instants
  (`pvIntoPackWh`), each held less than `SOURCES_MAX_HOLD_MS` (10 min), fetched from before the
  window (`LIFETIME_ROLLUP_LOOKBACK_MS`) so a heartbeat-spaced row is in force at its start. A
  span with PV and no output reading books nothing (`noOutMs`). 0 when the sun is down at both
  ends (`bridgeSite`). Booked for every Core PV Production counted, listed at a slot
  or not. A Core inside the bridge's dwell is cut at its last reading (`offlineSinceMs`), though
  PV Production still counts its held value.

**The cap, per panel per rollup** (`capPanelGrid`): the slots' grid together never exceeds the
panel main's import over the span (`grid_home_w` from the earliest window start to now). Intake
above it (energy from another Core, or PV crossing the panel's bus) is cut pro rata, reported,
and never booked as solar. With no `grid_home_w` row over the span nothing is cut, and the cap is
reported skipped.

**First run.** Both rows and the watermark are created at 0 in one write at the first rollup with a panel
(`shp2Panels`) at which the bridge neither held nor failed and PV Production and Grid Import
(Home) both advanced; nothing is booked then. Every later window starts at or after that instant,
so a held window from before the rows existed is never booked. Before that the two fields publish
null (unknown); from then on the stored value, through the publish guard (2.4 below), never null again
(`allLifetimeKeys` keys on the rows' `ts`, not their value).

**One write.** The rows and the watermark advance in one transaction: a failed write advances neither, books
nothing for that window, and is logged once per message. A failure of the split itself is
isolated the same way, after every other counter has advanced.

**Conditions.**
- While every Core is dark: `grid + solar + unattributed` = the bridge's Battery Energy In less
  the cut, and `grid ≤` Grid to Battery Charge (the bridge adds `acIn` there).
- While a Core reports, both are measured at the Core's AC and PV terminals, so their sum exceeds
  Battery Energy In (pack DC) by the Core's charger, converter and self-use losses, and from Grid
  can exceed Battery Energy In.
- Never steps back, as every lifetime counter (2.4 below): after a database restore only while the
  `.emit-highwater.json` file beside the database is not restored with it.
- A period an older release ran is not booked on return: the windows start at the other counters'
  rows, which that release advanced (the watermark only while from Grid's row is not behind Grid
  Import (Home)'s).

**Episodes.** Each condition that keeps the counters from splitting something logs one INFO line
when it starts and one when a rollup sees it end, never on missing evidence (`createSourcesEpisodes`), with a slot label
(`bridgeSlotLabel`) or the panel's name, never a serial: a dark window not booked, an own window
(grid unmetered), inferred solar beside intake (with the share left unsplit), a reporting slot
with no reading over the window, Cores not listed at a slot, PV with no output reading, the cap
skipped, a cut (every cut totalled, logged once its episode passes `SOURCES_CUT_LOG_WH`, 50 Wh), and two
bug detectors (solar above PV Production's increment by more than 1 Wh; the dark split differing
from the bridge's Battery Energy In by more than 1 Wh). A bridge failure's line adds that these
book nothing for dark slots, nor from Grid a reporting Core's intake, until a bridge rollup succeeds. `GET /api/debug/battery-lifetime` carries the last
rollup's split as `batterySources` (2.5 below); none of it is in `json_attributes`.

**Downgrade.** The two retained discovery configs
(`homeassistant/sensor/ecoflow_battery_from_grid_lifetime_kwh/config`, `…from_solar…`) stay on
the broker: an older release neither publishes nor clears them. Home Assistant keeps each entity
on its last value and logs a template warning at each state publish. Publishing an empty retained
payload to each config topic removes them. The two rows stay in `lifetime_totals`, unread; on a
re-upgrade counting resumes from them and the time in between is not counted.

#### 2.3 The RTE clamp invariant — history and current state

> **Anti-footgun.** The BMS packs ship with `accuDsgMah > accuChgMah` (bench
> cycling), so on the raw absolute registers the home discharge total permanently
> exceeded charge. Two one-time, marker-gated resets fixed the *sign* of the
> problem:
> - **v0.9.74** (`.shp2-filter-v1.flag`): re-zero the four fleet counters when the
>   SHP2-membership filter shipped.
> - **v0.13.0** (`.bms-baseline-v1.flag`): capture per-pack BMS baselines and
>   re-zero the two battery counters, so subsequent deltas drive them.
>
> **The old `discharge ≤ charge` clamp was REMOVED in v0.45.0.** Rationale: the
> `accu*` registers are **coulomb counters** over an *open* window (baseline →
> now) that legitimately ends **below** baseline SoC, so cumulative discharge
> honestly exceeds cumulative charge. HA never requires in ≥ out — it ingests the
> two counters as **independent** `total_increasing` sensors. The clamp protected
> no RTE sensor (RTE = `computeRoundTripEfficiency`, windowed, with its own ≤100 %
> clamp). Both monotone floors are now emitted **unclamped**; the discharge floor
> stepped up to its true (~+45 kWh higher) value once, post-deploy — an intended
> honest correction.

The surviving artifact is **informational only**: `battery_baseline_deficit_kwh
= discharge − charge` (positive = discharge ahead of charge; shrinks toward zero
as the pool returns to baseline SoC). A one-line log fires **once per transition**
into the deficit state (`deficitWh > 1000`), latched by `bmsClampActive`.

> Marker-file fail-safety (`markerPresentProbe`, v0.79.0): the one-time markers
> are probed by **reading** (not `existsSync`) to close a TOCTOU race; only a
> confirmed-absent (`ENOENT`) marker counts as "not yet claimed". Any other read
> error (EIO from a corrupt inode after unclean power-off — the reference host's dominant
> reboot cause) is treated as **claimed**, so the destructive reset never re-runs
> per boot. Writes use `wx` (exclusive create); `EEXIST` = a racing starter, = success.

#### 2.4 The published-counter guard (`guardLifetimeEmit`)

The live total (`persistedWh + pendingWh`, the basis shift inside `persistedWh`) is
re-estimated every call and can come out below the last emitted value: rounding,
pending energy the read path no longer sees (a Core handed to the energy bridge, a
restated held reading gone after a restart). The guard (v1.193.0; it replaces the
v0.15.14 `clampLifetimeDip`, which held 50 Wh and let a larger drop through as "a
genuine reset") never emits below the last value emitted:

```
if lastEmitted == null:            emit total                        // 'first'
if total is not finite:            emit lastEmitted                  // 'held'
if total ≥ lastEmitted:
  rise = total − lastEmitted
  if owed > 0 and rise > 0 and (owed ≤ 5 kWh or (rise > 5 kWh and rise ≥ owed / 2)):
                                   back = min(owed, rise)
                                   emit total − back, shift −= back, owed −= back  // 'returned'
  else:                            emit total                        // 'rise'
dip = lastEmitted − total
if dip ≤ LIFETIME_HOLD_DIP_WH (5 kWh): emit lastEmitted              // 'held'
else:                     emit lastEmitted, shift += dip, owed += dip // 'rebased'
```

A **held** dip (`heldWh` in `details`) is never counted twice: energy the reading
takes back for a while is published late; energy it drops for good (a Core whose slot
leaves the panel mid-window) costs that much of what follows. The hold errs low, never
high. A **rebased** drop has no known cause (the known ones are shifted where they
happen, path (b)): the counter continues from the last value, the difference joins
the key's basis shift, and one line is logged: `recorder: v1.193.0 WARN lifetime
counter <key> read X kWh, D kWh below the L kWh last published — …`. The shift is
written at once; a battery key's waits for the floors' transaction at the next rollup
(written alone after a failed floor commit, it would pair the old floor row with the
new shift). A replaced database (rows near 0, the sidecar intact) is that case. The
rebased amount stays **owed** (`lifetime_basis.owed_wh`) until the reading climbs back:
a rise over 5 kWh and at least half of what is owed is the drop **returning**, and up
to the amount owed is taken back off the shift (logged: `… climbed back X kWh of an
unexplained drop — taken back off its basis shift`). Without it a counter that read 0
and then its old value (every counter on 2026-06-08, 18:00–19:00) would publish twice
its value. A rise taken back by mistake costs at most the amount owed. Once no more
than 5 kWh is owed (what a return left over: a dip held before the drop, coming back
after it), every rise is taken back until nothing is. What is owed expires 24 h after
the last drop on the key (`LIFETIME_OWED_WINDOW_MS`; `owed_ts`; logged `… did not come
back within 24 h — kept in its basis shift for good`), so a drop that never comes back
(a replaced database) cannot hide a later drop's return. Not recognised: a drop that
comes back in steps each under half of what is owed, and a drop still owed at a stop
whose return the first read after the restart sees together with the energy counted
while the add-on was down; both are published as they come back. The high-water file
keeps a key's previous value while its basis is not committed (a failed write, a
battery shift waiting for the floors' transaction), so a crash never pairs a new last
value with an old shift. With
no last value and no finite reading the key is left out and its field publishes null,
never a fabricated 0.

`lifetimeEmitHighWater` (the per-key last-emitted map) is seeded from a persisted
sidecar (`.emit-highwater.json`) so the guard keeps its baseline across restarts,
and persisted on the 5-min rollup and after a rebase, to a `.tmp` renamed over the
old file: a crash mid-write leaves the previous map, never a torn file that reads as
empty. A missing or corrupt file yields an empty map.

**Not covered:** an add-on restore of `/data` reverts the rows, the shifts and the
sidecar together, so a restored counter publishes its older value, a step HA reads
as a negative hour or (at 10 % or more) a meter reset.

The MQTT state payload and `/api/ha-state` read the counters through
`lifetimeTotalsOrNone`, and the MQTT state reads the persisted keys its circuit fields
enumerate through `lifetimeKeysOrNone`: a failing read publishes the lifetime fields
null (HA: unknown, not a reset; the circuit fields follow the live circuits) and logs
once per message, instead of losing the payload that also carries the runway and the
alert counts.

#### 2.5 Outputs — `GET /api/lifetime-energy` (cached 15 s)

`toKwh(x) = round(x/1000·1000)/1000`; `live(k) = toKwh(persistedWh + pendingWh)`.

```jsonc
{
  "generated_at": 0,
  "pv_lifetime_kwh": 0,
  "load_lifetime_kwh": 0,
  "grid_import_lifetime_kwh": 0,        // fleet_grid_import_wh (DPU ac_in)
  "grid_to_home_lifetime_kwh": 0,       // fleet_grid_home_wh (SHP2 main)
  "battery_charge_lifetime_kwh": 0,
  "battery_discharge_lifetime_kwh": 0,
  "battery_from_grid_lifetime_kwh": 0,  // v1.215.0 (2.2b): null until the rows exist
  "battery_from_solar_lifetime_kwh": 0,
  "battery_baseline_deficit_kwh": 0,    // DISPLAY-ONLY: discharge − charge, measured (no shift)
  "details": { "<key>": { "persistedWh", "pendingWh", "watermarkMs", "shiftWh", "heldWh" } }
}
```

`details.<key>.shiftWh` is the key's basis shift (inside `persistedWh`), `heldWh`
what the guard holds above the reading (inside `pendingWh`); a key the recorder left
out reads null. `battery_baseline_deficit_kwh` (`batteryBaselineDeficitKwh`) uses the
measured values, `persistedWh − shiftWh + pendingWh`: a shift says nothing of the
pool's state of charge.

`GET /api/debug/battery-lifetime` (cached 15 s, strictly read-only) surfaces
`rawChargeFloorWh`/`rawDischargeFloorWh`, emitted totals (persisted+pending
split), `deficitWh` (what the removed clamp *would* have shaved), the per-pack
`PackLifetimeDetail[]` (filter membership + offline held-carry +
`backfilledFromHistory`), `offlineHeldMembers`, and `bridge`: the energy bridge's
totals (`chargeWh`, `dischargeWh`, `pvWh`, `gridImportWh`, `watermarkMs`), the pack
`markers` whose jump will be absorbed on return, the BMS energy of marked packs already
absorbed before their hand-over (`absorbed`), the `trustedSlots` (PV field passed its
check), the running field checks (`pvChecks`: `fieldWh`, `inferredWh`, `stepWh`, `verdict`
per dark slot in daylight), each bridged dark slot's capacity as last resolved (`capacity`:
`slot`, `wh`, `ratio`, `basis`, `atMs`; `pvChecks[].stepWh` is `wh` / 100; `atMs` is the
tracker's instant for a held ratio, after a restart the one last written to its file, up to
an hour before the Core's last reading), per-Core bridged
energy since it went dark (`cores`), the persisted
hand-off instant of each home Core listed offline (`offlineSince`), each dark slot's power
basis now (`slots`; `leftOut` when its panel is cloud-offline), and the last rollup window
per slot with its basis and the reason a window was not booked (`lastRollup`). The emitted battery totals (and the battery
`details.persistedWh` of `/api/lifetime-energy`) include the bridge rows and (v1.193.0)
the basis shift, which `charge.shiftWh` / `discharge.shiftWh` report; the floors are the
in-memory ones `getLifetimeTotals` reads, and the emitted totals are before the guard.
v1.215.0 — `batterySources` (2.2b above; absent before this process's first rollup): the last
rollup's `state` (`not-created`, `created`, `booked`, `failed`), what it added (`gridWh`,
`solarWh`), the dark slots' split (`dark`: `inWh`, `gridWh`, `solarWh`, `unattributedWh`; null
when the bridge held or failed), the reporting Cores' intake before the cap from the watermark and solar
(`reporting`: `gridWh`, `gridSinceMs`, `solarWh`; null where held), each panel's cap (`panels`:
`label`, `intakeWh`, `panelGridWh`, `cutWh`, `skipped`), the open `episodes`, this process's
totals (`sinceBootWh`: `grid`, `solar`, `notSplit` incl. `cut`, `capSkippedRollups`) and `lastError`.

#### 2.6 HA Energy Dashboard wiring

All eight counters publish `device_class: energy, state_class: total_increasing`
MQTT sensors so they slot directly into HA's Energy Dashboard:

| MQTT `unique_id` | HA name | Value key |
|---|---|---|
| `ecoflow_pv_lifetime_kwh` | EcoFlow PV Production | `pv_lifetime_kwh` |
| `ecoflow_load_lifetime_kwh` | EcoFlow Home Consumption | `load_lifetime_kwh` |
| `ecoflow_grid_import_lifetime_kwh` | EcoFlow Grid to Battery Charge (diagnostic) | `grid_import_lifetime_kwh` |
| `ecoflow_grid_to_home_lifetime_kwh` | EcoFlow Grid Import (Home) | `grid_to_home_lifetime_kwh` |
| `ecoflow_battery_charge_lifetime_kwh` | EcoFlow Battery Energy In | `battery_charge_lifetime_kwh` |
| `ecoflow_battery_discharge_lifetime_kwh` | EcoFlow Battery Energy Out | `battery_discharge_lifetime_kwh` |
| `ecoflow_battery_from_grid_lifetime_kwh` | EcoFlow Battery Energy from Grid | `battery_from_grid_lifetime_kwh` |
| `ecoflow_battery_from_solar_lifetime_kwh` | EcoFlow Battery Energy from Solar | `battery_from_solar_lifetime_kwh` |

Per-circuit `ecoflow_circuit_<ch>_lifetime_kwh` sensors are enumerated from
`shp2.projection.circuits` (also `total_increasing`). `listLifetimeKeys()` lets
the MQTT payload emit per-circuit keys at startup — before the first poll — to
match retained HA sensors from the prior run.

#### 2.7 Energy Dashboard **power** wiring (`stat_rate`) — required for the Now tab

The counters above drive the kWh views. The Now tab's **Power profile** graph
(`hui-power-sources-graph-card`, titled "Power profile" in frontend 20261125.5) and its
Power usage badge (`hui-power-total-badge`) are a separate, easily-missed data path: they
read the power statistic named by `stat_rate` on each source. Without a `home` source
(Home Assistant 2026.11 and later) the usage line is `max(0, Σ plotted series)` and the
badge is `max(0, grid in + solar + battery out − grid out − battery in)`, each term gated
on `source.stat_rate`, so consumption is **not a measurement** and a source with no
`stat_rate` is silently absent from both. With a `home` source that has a `stat_rate`,
both use that sensor (`homeAt(x) ?? sum`; `_computeTotalPower`).

Consequence, and the reason this section exists: without a home meter, with only solar
and grid rated, `Consumption ≡ Solar + Grid` identically, the stacked grid band's upper
edge *is* the consumption line at every x, and the number is wrong by the whole battery
flow — overstating house load while the pack charges, understating it while it
discharges. `energy/validate` does **not** flag a missing `stat_rate`, and never checks
solar, Standard battery or device `stat_rate`, nor `stat_soc` (2026.12.2 `validate.py`).
Grid and home `stat_rate` are checked for class, unit and state class, not sign.

Complete mapping (all three sources must be rated unless a home source with a power sensor is configured):

| Energy source | `stat_energy_from` / `_to` | `stat_rate` (power) | Basis |
|---|---|---|---|
| Grid | `ecoflow_grid_to_home_lifetime_kwh` | `ecoflow_grid_home_watts` (SHP2 `wattInfo.gridWatt`) | AC, service main |
| Solar | `ecoflow_pv_lifetime_kwh` | `ecoflow_fleet_pv_watts` | DC, MPPT input; a dark Core's share from the panel (see below) |
| Home (optional, 2026.11+) | `ecoflow_load_lifetime_kwh` (`stat_energy_to`) | `ecoflow_panel_load_watts` | AC, the panel's circuit CTs. Home Assistant takes it as the whole home's consumption, so only where every load is on the panel's circuits |
| Battery | out `…discharge…` / in `…charge…` | `ecoflow_fleet_battery_net_watts`; `stat_soc` `ecoflow_backup_pool` | DC, pack terminals; a dark Core's share AC, at its panel slot |

While a home Core is dark the two rated power sensors add its slot
(`energyBridge.bridgeFleetFlow`): Battery Net adds `−chW − pv`, Fleet PV adds `pv`, with
`pv` = 0 at night and, in daylight, the panel's PV field whenever it is present and today's
check has not found it below the inferred bound — trusted (`measured`) or not yet checked
(`unchecked`, `slotPowerBasis`). The two sum to the slot meter whatever the field reads, so
the consumption the Energy dashboard derives is the measured one and only the solar/battery
split carries the field's error, where an unknown loses all three (2026-10-18 13:30-17:45,
the hours the one-step rule had revoked the field); the sensors cannot carry a quality flag
(no attribute is published, and the dashboard reads the state), so a present field is either
published or withheld. The rollup books an unchecked window on the inferred basis. The
inferred basis has no power figure, so in daylight with no PV field for the slot, or one
found below today, or while an online panel's reading is not fresh, both sensors publish
null (unknown) rather than a partial sum: their readiness flag is `flowBridged` (`publishReadiness.ts`), which the Cores'
own in/out/AC-import sums (`flow`) do not share. A dark slot whose panel is itself
cloud-offline is left out of both sums instead (`leftOut` in the debug block), as an
offline Core always was: nothing of it can be read or bridged until that panel returns,
and on a two-panel plant a garage panel that drops off the cloud with its Core must not
blank the house's Fleet PV and Battery Net for the whole outage. Before the bridge both were withheld
whenever no home Core reported, and the Now view's Power usage read 0 W through the
2026-10-15/16 outage while the house drew ~3.4 kW from the Cores.

- **Battery sign convention is "Standard"** — positive = discharging, negative =
  charging, matching HA's own helper text. `fleet_battery_net_watts` already
  follows it: Type of power measurement **Standard**, not "Inverted" and not "Two
  sensors". Choose "Only total in and out": "Separately for grid, solar, and home"
  (2026.12) rejects a single Standard sensor (`_validate_battery_measurement`) and
  needs per-direction energy counters, with non-negative per-direction power sensors
  for its power. Power publishes the per-direction energy (Battery Energy from Grid and from
  Solar, 2.2b above, with Battery Energy Out to the home) but no power sensor per direction, so in
  that mode the battery would have no power and leave the Now tab.
- **Grid must be rated to `grid_home_watts`, not `ac_import_watts`.** The latter is
  DPU `ac_in` — grid energy that AC-*charges the packs* — a diagnostic sub-metric
  that sits near zero on a solar-charged home (§ the `v0.44.0` naming-honesty note
  in `mqttDiscovery.ts`).
- **`power_config.stat_rate` vs top-level `stat_rate`:** the HA config dialog writes
  the former, the graph reads the latter, and the backend mirrors one to the other.
  After any programmatic `energy/save_prefs`, re-read `energy/get_prefs` and confirm
  the **top-level** key is present rather than assuming the mirror ran.
- **Irreducible residual — do not chase it.** Solar is metered at the MPPT DC input
  and battery at the DC pack terminals, while grid is the AC main, so PV→battery
  conversion loss lands in HA's node model as phantom load. Expect a roughly flat
  offset that scales with PV throughput, not with house load. Ground truth for house
  load is `panel_load` (Σ the SHP2 circuit CTs), never the derived consumption line.

Per-circuit counters are eligible for `device_consumption` (the per-device
breakdown), but **the residual they leave is not the conversion loss.** This
paragraph used to claim the circuit CTs sum to approximately whole-home load, so
that "untracked consumption" would read as the PV→battery conversion residual
above. Two things break that:

- The SHP2 meters the **backup-circuit subset**, not the service. Anything on a
  non-backup branch is invisible to the CT sum but present in the grid main, so
  the untracked figure carries real load as well as conversion loss.
- Channel 1 has never been reconciled. It reads 0.147 kWh lifetime against
  channel 3's 66.6 kWh on a pairing that should be comparable, and telemetry
  cannot settle whether that is a dead CT or a genuinely idle branch — it needs a
  physical check at the panel. Until it is settled, one channel of the sum is of
  unknown validity.

So treat "untracked consumption" as an upper bound on conversion loss, never as a
measurement of it, and do not tune anything against its absolute value. With a home
meter configured, "untracked" is the home meter minus the devices (Home Assistant's
home-consumption page), not the meter balance.

Whether the settings hold Power's entities where this section puts them is checked by the
Energy settings check ([chapter 2](02-2-home-assistant-wiring.md#energy-settings-check-energysettingscheckts-energysettingshats-hacorewsts)):
each key's accepted entities, a meter counted twice (a live counter beside its (EcoFlow ledger)
series included), and the per-direction battery, which accepts none of Power's counters.

---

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
gate): `lifetimeKg = (fleet_pv_wh_live / 1000) · intensity` (lifetime PV ≈ grid
kWh avoided).

#### 3.3 Guards

- Reuses `computeSelfConsumption`'s **coverage-gated** `gridForKpiKwh`; window
  fields are **null** during the `grid_home_w` ramp (mirrors the solar-fraction
  gate) rather than overstating ~1.7×. Lifetime fields stay populated.
- Cache (`CARBON_TTL_MS = 15 min`) only latched when the fleet is **complete**
  (≥1 DPU *and* an SHP2), else the uncached zero is returned (v0.15.13). With no DPU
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

> **v0.9.58:** defaults to a **flat** rate — the prior 25¢/8¢ split implied a TOU
> plan most utility customers lack and silently overstated both cost and solar value.
> The tariff model is chosen with `TARIFF_PLAN` (v1.191.0, `tariffModelFromEnv`; the old
> `apsREvModelFromEnv` is an alias of it): unset or `aps_r_ev` is the built-in APS R-EV
> preset, priced with the `TARIFF_APS_*_CENTS` options; `flat` is `TARIFF_FLAT_CENTS_PER_KWH`
> every hour; `two_tier` is one on-peak period, `TARIFF_ON_PEAK_HOURS` on `TARIFF_ON_PEAK_DAYS`,
> at `TARIFF_ON_PEAK_CENTS` / `TARIFF_OFF_PEAK_CENTS` (the MPC's `…_CENTS_PER_KWH` names are
> accepted as aliases there only); `custom` is a period table in `TARIFF_PERIODS` with
> `TARIFF_RATES`. Every plan takes `TARIFF_SUMMER_MONTHS` (`4-9` unset), `TARIFF_HOLIDAYS`
> (unset: `aps` for the preset, `none` otherwise) and `TARIFF_FIXED_DAILY_CENTS`. Its rates
> count as confirmed with `TARIFF_RATES_CONFIRMED`, or `TARIFF_APS_RATES_CONFIRMED` while that
> is unset (`tariffRatesConfirmation`, §4.2b). A spec that does not parse fails closed
> (`failClosedTariffModel`: no periods, no rates, nothing confirmed, no cheap window), so the
> cost figures price at the flat fallback and a repair issue names the option; it never falls
> back to the R-EV table. `TARIFF_CURRENCY` (USD unset; EUR, GBP, CAD or AUD) sets the unit of
> the money sensors below.
>
> The table above pins the **unconfigured-install** contract. On an install that
> has confirmed its utility's rate table, §4.2b supersedes it — do not read the
> `= flat (17)` rows as what a configured system prices at.

#### 4.2b Rate resolution — `resolveTariffCents(nowMs)` (v1.52.0)

Before v1.52.0 the cost engine and the dispatch planner each closed over their own
module constants, so a confirmed utility rate table configured for the night-charge
work priced correctly there and nowhere else. `resolveTariffCents` is the single
exported resolver both now call; it returns `{ onPeakCents, offPeakCents, basis }`
and picks the first tier that applies:

> **Superseded in part by v1.136.0.** `resolveTariffCents` returns TWO tiers, and
> both call sites used to price every hour as `onPeakAt(t) ? onPeak : offPeak`.
> The APS R-EV preset has **four** priced periods, so every overnight kWh was billed at the
> off-peak rate — 16.91¢ instead of 12.59¢ on the reference plant's rates. The KPI tally and the dispatch planner
> now call `hourlyRateCents(tsMs, fallback)` and `isOnPeakHour(tsMs)`, which read
> the confirmed rate table's period for that hour and fall back to the two-tier
> answer only when no table is configured. `resolveTariffCents` remains correct
> for the two-tier fallback it describes; it is no longer the whole story for a
> configured install.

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
calendar May–October test). A plan generated in one season for a window that opens
in the next resolves at *generation* time.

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

**The stated window and rates are the ones that price (v1.187.0, `tariffPricingView`).**
The window and cents fields come from the table the tally above is priced with, mirroring
`hourlyRateCents` / `isOnPeakHour`. With the plan's rates confirmed (`pricingBasis:
'rate-table'`) they are the tariff model's (the APS R-EV preset's while `TARIFF_PLAN` is unset): `onPeakHours` / `onPeakDays` from its
on-peak period (`onPeakWindowStrings`, tariff.ts: hours `start-end` local and end-exclusive,
days on the 1=Mon…7=Sun scale — `16-19`, `1-5` on the preset; the legacy window for a plan with
none), and the current season's `onPeakCents`,
`offPeakCents`, `overnightCents` and `superOffPeakCents` (the in-season periods with the ids
`overnight` / `super_off_peak`: winter only on the preset), each falling back to
the two-tier figure exactly where `hourlyRateCents` does (a period with no rate this season;
`overnightCents` null then). Otherwise (`pricingBasis: 'two-tier'`) the report carries the
two-tier pair and the legacy `TARIFF_ON_PEAK_HOURS` / `TARIFF_ON_PEAK_DAYS` window it is priced
with (defaults `15-20`, `1-5`; a plan other than the preset with neither set, its own on-peak
period), and `overnightCents` / `superOffPeakCents` are null. Before
v1.187.0 the report printed the legacy `15-20` default on a confirmed install — two hours of
"on-peak" nothing charged — and omitted the overnight rate. `tariffBasis` still names the
two-tier tier (`resolveTariffCents`, §4.2). Observed holidays (all-day off-peak in the model)
are not expressible in the window strings. The HA `tariff_on_peak_cents` /
`tariff_off_peak_cents` fields read the same values. Test: `tariffReportHonest.test.ts`.

---

### 5. Greedy Dispatch Plan (`computeDispatchPlan`) — advisory only

#### 5.1 What & why

A day-ahead, hour-by-hour **advisory** plan showing what to do with the battery
(charge from PV / discharge to load / grid-import / hold) to minimize TOU cost,
plus estimated savings vs an all-grid baseline. **Advisory only** — issues no
writes.

#### 5.2 Round-trip efficiency (v1.27.0)

Unlike the discharge-only runway sims (which use `RUNWAY_DISCHARGE_EFFICIENCY`
0.94), this planner both charges and discharges, so a **round-trip** loss
applies, split **symmetrically** across the two legs:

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
`socKwh`, `backupReserveSoc` → `reservePct` (default 15). Returns `empty()` if
either capacity or remaining is null. `reserveKwh = fullKwh·reservePct/100`;
`targetPrePeakSocPct = 80` → `targetPrePeakKwh`. PV/load come from the day-ahead
`forecast.hours` (`forecastPvW`, `forecastLoadW`).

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

**The top-off hours** (v1.187.10, `dispatchTopOffHours`): an off-peak hour may top
off only when an on-peak hour lies later in the horizon, and only at the cheapest
rate of the off-peak run before that on-peak hour (from the previous on-peak hour or
the horizon start); a run with no on-peak after it inside the horizon never tops off.
Before v1.187.10 every off-peak deficit hour below the 80% target imported. On a
weekend — the APS R-EV preset has no on-peak and no overnight tier — the reference plant's 2026-10-03 plan
imported for 12 h at 16.91¢ with the pack at 76–79% ($6.55, "savings" $6.20) while
Sunday PV later filled it to 100% and the night-charge engine bought nothing; a
weekday evening imported 19:00–23:00 at 16.91¢ ahead of the 12.59¢ overnight tier.
On an unconfirmed table every off-peak hour carries the same fallback rate, so every
off-peak hour ahead of an on-peak hour qualifies. The 80% target and the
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

Returns `503 {error:'SHP2 not online'}` if no SHP2, and (v1.187.18) `503 {error:'backup pool
unknown'}` when `mpcPoolBasis` (`dispatch/mpc.ts`) returns null: `backupFullCapWh` missing, not
finite or ≤ 0, or `backupBatPercent` missing, not finite or outside 0–100 (0 % is valid). Before
v1.187.18 the route substituted a 60 kWh pool at 50 % and served that plan with a 200. Inputs
assembled in `index.ts`: `currentSocPct` and `capacityKwh` from `mpcPoolBasis` (no substitute
values), `reserveFloorPct = backupReserveSoc??20`, per-hour
`pvP50`/`pvP10` (from forecast + probabilistic bands), `loadForecast`,
`tariffByHour` (`hourlyRateCents` for each hour of the local day in site time, falling back to the two-tier pair `TARIFF_ON_PEAK_CENTS_PER_KWH` / `TARIFF_OFF_PEAK_CENTS_PER_KWH`, default the flat rate, when the rate table is unconfirmed; v1.136.0; since v1.191.0 the pair is `mpcFallbackPair`, which with `TARIFF_PLAN` set is the cost figures' own pair, `resolveTariffCents`, so an unconfirmed `two_tier` plan's hours are priced at its two rates, not at the flat default), and **`gridAvailable = process.env.GRID_AVAILABLE
=== 'true'`** (default **false** — v0.15.2 off-grid honesty: a hardcoded `true`
let the optimizer "assume away" reserve dips via imports that don't physically
exist on an islanded site). `cyclingCostUsdPerKwh` is fed **live** from RTE:
`baseWear (CYCLING_BASE_WEAR_USD_PER_KWH, an add-on option, 0.015) + (1−effFrac)·(flatCents/100)`,
fallback 0.02. Response = `{ inputs, ...MpcResult }` where `MpcResult` carries
`steps[]`, `totalCostUsd`, `costBreakdown`, `savingsVsBaselineUsd`,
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

Scope = SHP2-connected home cores **plus** cloud-wedged connected SNs (v0.78.0
display-basis restore), read straight from each SN's own recorded `pv_total`
(anti-fabrication).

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
both), `ecoflow_pv_array_peak_watts` (diagnostic).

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
| load measured (v1.188.1) | the hour has a `panel_load` sample |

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

#### 8.3 History & outputs — `GET /api/curtailment` (cached 60 s route; `CURTAIL_TTL_MS = 5 min` engine)

`today` walks past hours with weather and is always live; `recent7d`
(`CURTAIL_HISTORY_DAYS = 7`) covers the 7 finished local days before today. An hour is
weather-verified when the analytics worker's own Open-Meteo cache (`past_days=7`, UTC days)
holds a value the provider sent for it: below `CURTAIL_MIN_GHI_WM2` such an hour is dark or
cloudy, never curtailment (v1.186.2), and otherwise it needs posterior support. Only an hour
with no such value takes the heuristic path: load ≥ 100 W with PV ≤
`CURTAIL_PV_MATCH_LOAD_FACTOR` × load, and expected PV = μ × `curtailGhiCapWm2()` (site.ts) —
900 W/m² while no `PV_*` key is set, the site's own clear-sky noon GHI (never above 900) once
one is (v1.191.0). **Frozen days (v1.186.1, `curtailmentFreeze.ts`).** A finished day is
walked only until it *settles*: the weather in hand was fetched at least
`CURTAIL_SETTLE_LAG_MS` (12 h) after the day ended, so none of its hours is a forecast value
and the provider's past-hour revisions are done (past hours are stitched from each model run's
first hours; the slowest listed model is ingested ~7.2 h after initialisation); every hour of
the day is in that cache with a value the provider sent (no `radiationMissing`); and a posterior
exists. The walk that first finds a day settled freezes its kWh and curtailed hours (hour of day,
surplus W); from then on `recent7dKwh`, `recent7dHoursCount` and `hourlyHistogram` read the
frozen record, whatever the posterior or the weather cache later says. A stale cache (every
fetch failing) keeps its old `fetchedAt`, so the days after it stay live. Frozen days persist in
`curtailment-days.json` next to the database (atomic; `CURTAILMENT_DAYS_PATH` overrides; memory
only outside the add-on) and are pruned once they leave the window, so the figure changes
between midnights only while an unsettled day is still being estimated, and by one step at local
midnight when the window slides. `CurtailmentReport` fields: `active`, `currentSurplusW`,
`current{socAvg, pvActualW, pvExpectedW, loadW, ghiWm2, bayesianSamples,
chargeCeilingPct, saturationThresholdPct}`, `inactiveReason`, `todayKwh`,
`todayHours[]`, `recent7dKwh`, `recent7dHoursCount`, `recent7dSettledDays` (days read
frozen), `hourlyHistogram[]` (hour-of-day siting for opportunistic loads), and `opportunisticLoads[]` (the
add-on option `OPPORTUNISTIC_LOADS`, `<id>:<watts>:<category>[:<label>]` comma-separated, or while
it is unset the reference plant's suggestions — pool pump 1800 W, dehumidifier 700 W, AC pre-cool
3500 W, water heater 4500 W, EV full-rate 7200 W — each with `fitsInSurplus`).
`computeCurtailmentAlerts` wraps this for the alert monitor.

→ `/api/ha-state`: `pv_curtailment_active`, `pv_curtailment_kwh_today`
(=`todayKwh`). MQTT: `ecoflow_pv_curtailment_active` (binary — ON means "we are
curtailing", not power-present), `ecoflow_pv_curtailment_surplus_watts`,
`ecoflow_pv_curtailment_kwh_today` (kWh with no device class, `state_class: total` with
`last_reset`), `ecoflow_pv_curtailment_kwh_7d`, `ecoflow_charge_ceiling` (diagnostic).
**v1.187.10:** today's curtailed and clipped kWh are re-estimated on every walk (each hour
of today re-walked on the current posterior and weather cache, the partial hour included),
so they go down as well as up; on 2026-10-02 PV Curtailed Today read 3.54 → 3.03 kWh after
curtailment had ended, then 3.79. As `total_increasing`, Home Assistant reads a drop of
10 % or more as a meter reset and counts the day again, and a smaller one as a negative
delta. Both are now `state_class: total` with `last_reset_value_template` on
`pv_curtailment_kwh_today_since` / `pv_clipped_kwh_today_since` (also on `/api/ha-state`):
the local midnight that starts the day the report covers, ISO 8601, taken from the report's
`generatedAt` (`dailyFigureResetIso`), never the publish clock, so a report from before
midnight republished after it keeps its own day. A revision is then a correction, and only
a new day is a reset. Neither carries `expire_after`. The table audit
(`auditDiscoveryTables`, rule `daily-figure-needs-total-with-reset`) refuses a `_today`
figure declared `total_increasing`, or `total` without a `last_reset_value_template`.
Upgrade effect of v1.187.10: the existing statistics rows carry no `last_reset`, and the first
state after the update carries the day's midnight, which Home Assistant's statistics compiler
treats as a new cycle — so the long-term sum may count the update day's value up to the update
a second time, once (not verified against Home Assistant).

Neither figure carries a device class. Both are estimates of solar energy the array did not
deliver, and Home Assistant 2026.12 offers every sensor with device class `energy` and a sum
statistic that is not yet on the Energy dashboard as a meter to add to it: added as solar,
either would count energy never produced. The class does not carry the statistics. With no
class, Home Assistant takes the statistics' unit class from the unit (kWh, energy) and the sum
from `state_class: total`, and the statistics metadata holds no device class, so dropping the
class from both has no upgrade effect on the statistics: the existing rows continue in the same
series and no repair is raised. Home Assistant takes the change from the republished discovery
config with no restart of its own: the state that config update writes has no `device_class`,
and the same write refreshes the entity registry's original device class. A display unit chosen
for either sensor no longer applies, since Home Assistant converts a sensor's display unit only
when it has a device class; the value shows in kWh. The table audit's rule
`energy-class-needs-total-increasing` keeps device class `energy` to counters that only rise.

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
gridToBatteryW = max(0, gridImportW - max(0, panelLoadW - pvW))
```

Inputs come from `aggregateFleetFlow(devices)` (`acIn`, `panelLoad`, `fleetPv`) — the
same aggregation the dashboard renders — and SoC/reserve from `findShp2().projection`
(`backupBatPercent`, `strategy.backupReserveSoc`).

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

**Against the owner's floor while a night-charge restore has not taken (heldByChargeWrite).**
The guard protects the owner's floor. A night-charge restore that did not take leaves the
night's target (50%) as the panel's reserve, and a pool refilling to it at the on-peak rate
then reads "near the reserve". While a write of ours is past its restore with the restore not
read back (`chargeWriteHold`, published by the actuator) and the panel still reads exactly its
target, `moneyDetectorReservePct` hands this detector and the idle-pool detector below the
prior floor, and each alert names the reserve the panel reads and the one to restore
(`heldByChargeWriteText`). It applies only once the restore has had its readback grace
(`heldFromMs`: 5 minutes after the restore was accepted, or after it fell due while none has
been), so a restore that goes to plan, whose panel echoes the old value for a minute after
05:00, never engages it. The runway and below-reserve alarms keep the live value.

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
`acIn`, so parts reconcile with the total). Cores below `CORE_ATTRIBUTION_MIN_W` (500 W)
are standby and are not named; when none qualify the fact reads `no single Core dominant`.

**Proof.** `scripts/mutate-peak-grid-draw.mjs`, 15 anchor-asserted mutants, 15/15 killed.

#### 10.1 On-peak grid while the house pool sits idle (`peakGridDraw.ts`, v1.187.0)

The detector above watches grid flowing **into** the pack. It cannot see the opposite
waste: the grid carrying the house on-peak while the pool, well above its reserve, does
nothing. On Mon 2026-09-28 the house bought 4.27 kWh at 44.2¢ (16:00–19:00) with the pool
at 26% against a 16% reserve and every SHP2 channel at 0 W. The measured cause is the
panel's **re-entry band**: after the pool stops at its reserve, the SHP2 resumes discharging
only once the pool has climbed back roughly 20 points above it (36–38% against 16 on
2026-09-13, 09-14 and 09-27); a pool that refills only part of the way on solar holds in
between.

**Condition** (`classifyIdlePool`, one tick, pure): grid present; `rateAt(model, now).isOnPeak`;
the house panel's reading live (`deviceEvidencePositive`); SHP2 `gridWatt` ≥
`IDLE_MIN_IMPORT_W` (300 W); the pool idle — Σ|`sourceWatts`| (per-channel `chWatt`: negative
discharging, positive charging) ≤ `IDLE_MAX_POOL_FLOW_W` (150 W); and SoC above
`strategy.backupReserveSoc + IDLE_HEADROOM_PCT` (5). Suppressions: `outage`, `off-peak`,
`insufficient-data`, `near-reserve`, `pool-active`, `low-import`, `fired-today`.

> **The near-reserve band is a safety property.** At or within 5 points of the reserve a
> held pool is the panel defending the owner's floor; advising otherwise would be advising
> to spend outage margin — the same reason as the grid-to-battery detector's below-reserve
> band. Mutant `xxii` of `scripts/mutate-v1187-d.mjs`.

**Episode** (`stepIdlePool`, pure): active after `IDLE_DWELL_MS` (10 min) of continuous
holding; an active episode ends at once when on-peak ends or the grid goes, otherwise only
after the condition has been absent for `IDLE_CLEAR_MS` (10 min), so a load dip is not a
resolution; at most **one episode per on-peak day** (the local date it rose). The episode is
in memory, but the day it rose is not: the monitor restores it at start-up from
`idle-pool-state.json` beside the database (`IDLE_POOL_STATE_PATH` overrides;
`loadIdlePoolFiredDay` / `restoreIdlePoolFiredDay`) and writes it whenever it changes
(`persistIdlePoolFiredDay`), so a restart inside an on-peak afternoon re-earns the dwell but
cannot push the notice a second time that day. A missing or malformed file restores nothing. The
day is written on the tick the notice rises, so a restart inside the push debounce that follows
(about a minute) loses that day's notice. The wiring is pinned by running the real monitor twice
on the same state files (`peakIdlePoolRestart.test.ts`).
Because the episode is not carried, the boot orphan sweep (`orphanedNotifiedIds`) **drops** a
pushed `peak-idle-pool` record without a "Resolved:", as it does `msg-rate-floor-`: ten minutes
after an auto-update the id is absent while the house may still be buying on-peak, and there is
no evidence the condition ended. The card then stands until the next notice (same id, updated in
place) or a manual dismissal.

**Alert.** Id `peak-idle-pool`, severity `warning` (so it pushes), priority `low`, category
`Grid`; the detail names the pool, the reserve, the kWh held above it, the import and its
on-peak cost per hour, describes the re-entry band, and says the add-on changes no setting.
The kWh held above the reserve is (SoC − reserve)% of the pool's **measured** capacity, the
capacity the panel's percent is a share of (v1.187.19): the day forecast's `poolFullWh`
(`backupFullCapWh × poolCapacityScale`, §5.1.3a), which the monitor reads from its forecast
feed each pass and hands `idlePoolInputsFrom` together with the forecast's own
`poolCapacityBasis`. The forecast's figure counts as measured only when that basis is `measured`,
`held` or `min-known` (an allowlist, §5.1.3a); with basis `nameplate` — no Core capacity ratio
ever measured, as on a fresh install or with packs that never report `fullCapMah`/`designCapMah`
— the forecast's figure is the nameplate itself, and a forecast with no basis vouches for nothing.
The forecast can be up to its day TTL old, and the worker resets its report caches when a Core
joins the pool but not when one leaves, so a measured figure is also taken only while it lies
between `CAPACITY_SCALE_MIN` (0.8) and 1 × the panel's live nameplate: outside that band it
describes a different pool. Only when no measured capacity is available — no forecast delivered
yet after a start, one with no pool, one whose basis is not a measured one, or one outside the
live-pool band — is the panel's nameplate `backupFullCapWh`
used, and the alert then names it: "(about 9.2 kWh above it on the nameplate capacity)", and the
card's *Above reserve* fact "9.2 kWh (nameplate capacity)" (`poolCapacityBasis` on the inputs and
the verdict). Until v1.187.23 the figure was always on the nameplate, high by
the packs' whole measured fade (~6% at a 0.944 scale). Pinned through the real monitor in
`peakIdlePoolMeasuredCapacity.test.ts`.
**Never audible**: the alert carries `audible: false`, which is what keeps it off the speakers —
`speakableAlerts` (broadcast.ts) drops it from the array the condition count and the spoken
message are both built from, and `pickPrimaryAlert` refuses it, so it neither raises the chime
nor becomes the alert a yellow raised by another warning names aloud. (Until the v1.187.0 log
review only the id exclusion in `conditionFromAlerts` applied: it kept the notice out of the
count, but when the alarm host running hot raised a yellow on an on-peak afternoon this
unlocated Grid notice outranked that Connectivity warning and was the alert voiced.) The id
exclusion stays as a second guard. The card and the `[Low]` push remain (`risingEdgePushes`
reads `annunciate` only). A device-derived family (`DEVICE_ALERT_ID_PREFIXES`).
No device write. On a multi-panel plant it reads the house panel only: the inputs are
assembled by `idlePoolInputsFrom` (alertMonitor.ts) from `findShp2`, and `fresh` is
`deviceEvidencePositive` on that panel — a cloud-dark panel's kept projection is never read
as an idle pool.

**Counts like the grid-to-battery notice.** It carries no `source`, so while active it counts
in the HA `alert_warning_count` (**Warning Alerts**, `makeAlertCounter`) and — through its
explicit priority — `alert_low_count` (**Low Priority Alarms (P4)**), exactly as
`peak-grid-draw` (§7.10, also warning / low) does, and the warning-tier auto-tune rules apply
to it (it is not an `ENERGY_STATE_FAMILIES` member). An automation keyed to
`alert_warning_count` therefore sees an on-peak spend notice as one warning; the priority
counts place it in P4. Tests: `peakIdlePool.test.ts`.


---

