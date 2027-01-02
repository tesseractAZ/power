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

On an SHP2 home the DPU `ac_in` reads **~0** outside a grid charge while real grid flows through the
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
3. **Restore unprojected cores (v0.78.0):** a SHP2-connected SN with no projection
   (absent from the device map, or dark since a restart: a Core listed offline is
   not fetched) is added back by enumerating the
   `pack{N}_in/out` metrics that *actually exist* in the recorder via
   `listMetrics(sn)` — anti-fabrication: real recorded metrics only, an SN with
   no history in the window contributes 0.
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

Because each home core's own metrics are integrated, the hours a wired core is
cloud-offline are missing from `pvKwh`, `gridImportKwh` and the battery sums: these read
low, and the PV split and `directUseRatioPct` built on them are off (the energy bridge of
2.2 (c) is not read here). `solarFractionOfLoadPct` is not deflated: it is built on the panel's own load and the gated
grid term. `selfConsumptionCoverage(connected,
homeDpus, devices, shp2Present)` reports:

- `homeDpusConnected` = `connected.size`
- `homeDpusReporting` = 0 when `connected.size===0`, else home cores with
  `devices[sn].online !== false`
- `coveragePartial` = `shp2Present && (homeDpusConnected===0 || reporting < connected)`

> **Anti-footgun (v0.69.0):** when the SHP2's projection lists
> **zero** connectors the KPI is *least* trustworthy. Deriving the flag naively
> as `reporting < connected` would read `N < 0 = false` ("fine") in exactly that
> window. The explicit `homeDpusConnected===0` clause flags it partial. A panel that goes
> cloud-offline keeps its last connector list, so this clause does not flag it; with no
> panel projected (offline since a restart) `shp2Present` is false, and the flag with it.

**On the digest card (v1.216.7).** In the Dashboard's Overview digest, the Self-consumption (7-day) tiles
read these fields (`web/src/cards/insightsText.ts` `selfConsumptionTiles`).

- **Tiles from the Cores' telemetry:** PV gen, PV to battery (the tile was "To battery"), Bat discharge and
  Direct use are built on the Cores' own telemetry. That is their PV and pack flows; PV to battery and
  Direct use also take the panel's grid and load.
- **When Cores are not reporting:** While `homeDpusCoveragePartial` is set these tiles carry "partial · R
  of C Cores reporting". When, besides, no Core reports and `pvKwh`, `batteryChargeKwh` and
  `batteryDischargeKwh` are all 0 (nothing integrated), they read "—" with "not evaluated · Cores not
  reporting". The kWh tiles showed 0.0 kWh before. With `homeDpusConnected` 0 either caption says "the
  panel lists no connected Cores" instead.
- **Load, import, model fit:** Load, Grid import and Solar fraction are shown as computed. The Model fit
  tiles' null R² reads "not evaluated · Cores not reporting" while the panel lists Cores and none reports
  (`modelFitTiles`).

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
`fleet_grid_import_wh`, `fleet_grid_home_wh`, plus `circuit_<N>_wh` keys.
`rollupLifetime()` runs every **5 min** (`LIFETIME_ROLLUP_INTERVAL_MS`; first run ~30
s post-boot).

- **What a tick does:** Each tick, for each key it integrates `integrateWh(samples,
  watermark, now)` from `watermark − LIFETIME_ROLLUP_LOOKBACK_MS` (so `integrateWh`
  sees the pre-window boundary), adds `wh`, clamps negative deltas to 0 (a sign-flip
  can't decrement), and advances the watermark.
- **A read between rollups**
  - A read between rollups (`getLifetimeTotals`) integrates each series from the
    watermark up to its **newest reading** only, never to the read instant
    (v1.193.0). `integrateWh` holds the last reading forward, and the next reading
    revises that span, so an extrapolated read came out lower after a load drop.
  - That was 100 Wh at 9 → 1 kW across a 90 s row gap, and 3.2 kWh across a 10-min
    silence at 19.2 kW.
  - Up to the newest reading the segments are the next rollup's, and the rollup only
    adds after them, so a read never exceeds what the next rollup persists.
- **Delay of a published value:** A published value lags the newest reading by at
  most one sample interval (up to the 5-min heartbeat for a steady load): delayed,
  never lost. The rollup still holds the last reading to its own instant.

**(b) BMS-sourced battery keys** — `fleet_battery_charge_wh`,
`fleet_battery_discharge_wh`. These come from the BMS coulomb registers
(`accuChgMah`/`accuDsgMah`), converted to home-relative Wh by subtracting a
per-pack baseline (`packDeltaWh`, deltas floored at 0), not integrated from
power. Each rollup stores `max(BMS, persistedFloor)` so a momentary BMS readback
dropout (0/null) never looks like "battery emptied".

The floors are pool-relative: the sum, over the member Cores' packs, of each pack's
delta from its baseline.

- **When a roster is accepted:** The members are the **accepted roster**: a changed
  SHP2 source set is accepted only once it holds for
  `BMS_MEMBERSHIP_SUSTAINED_ROLLUPS` (3) rollups, in both directions (v1.193.0).
- **Cores that leave or join:** A Core that left stays in the sum meanwhile (its held
  packs carried); a Core that joined is not summed, by reads or by rollups, until the
  re-seed counts it (before, it entered at the next read with its packs' whole history
  since their baselines: +6,144 Wh in one read on the test plant). Energy a joining
  Core moves in the ~15 min before its re-seed is not counted.

**Continuity across a re-seed (v1.193.0).** The **membership re-seed** (v1.96.0) and the **floor-gap re-seed** (v1.98.0,
below) move the floors to the live sum of a different set of batteries and carry the published counters by a **basis
shift**: the floor as that rollup ratchets it (`max(floor, live)`) less the new floor, per counter (negative when a
joiner's history raises the floor).

- **Where a shift is kept:** It is kept per key in `lifetime_basis` (`metric_key`, `shift_wh`, `updated_ts`, `reason`,
  and `owed_wh` / `owed_ts` for the guard's take-back, below), loaded before the first read and included in
  `persistedWh`.
- **One transaction:** The two floors, the accepted roster (the `bms_membership` row) and every changed shift commit in **one
  transaction** (`writeBatteryFloors`, absolute values). A failed commit writes nothing; the in-memory floors, roster
  and shifts stay a matched pair for the process (the read path takes the battery floors from memory) and the next
  rollup retries. A battery shift is never written outside that transaction.
- **The membership file:** `bms-membership.json` follows each commit (for a release before v1.193.0; retried until
  written) and is read only while there is no row (the first boot after an upgrade); one that disagrees with the row is
  logged and rewritten.
- **The log line** ends `the published Battery Energy In / Out continue from their last values (basis
  shift ±A / ±B Wh, now C / D Wh)`.
- **Before v1.193.0** both re-seeds published the step (at 10 % or more a meter reset: about 12,043 kWh
  of Battery Energy In by 2026-09-07).

**(c) The energy bridge, while a home Core is dark** (`energyBridge.ts`). Paths (a)
and (b) read the Cores themselves.

- **What a dark Core reports:** A Core with no reading of its own while its panel slot
  stays connected reports nothing: its packs are carried at their held values (both
  counters flat) and its PV integrates to 0.
- **The outage of 2026-10-14:** On 2026-10-14 23:52 MST all five Cores went dark with
  the panel online; Home Assistant read battery in/out 0/0 and solar 0.0 kWh for 10-15
  and 10-16 while the house ran about 48 kWh a day off those batteries (the vendor
  ledger for 10-15: solar 48.8, battery out 49.0 kWh).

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

A slot is bridged once its Core has been dark for `BRIDGE_DWELL_MS` (3 min) from the instant
its own reading stopped (`ownReadingStoppedAt`).

- **When the reading stopped:** Listed offline, that is the later of its `onlineChangedAtMs`
  and its last content change. Listed online, it is its last content change; after a restart
  the instant persisted for it stands in.
- **Unknown or marked Cores:** A slot is bridged at once when no run of the add-on saw the
  Core stop (offline at the device list's first sight, none persisted), or while it is
  marked. An online Core with no instant known (a restart's first body) starts its dwell at
  the process's first sight of it, so a live Core that reports seconds after a restart is
  never bridged.
- **Short blips:** A `/status` flip lasts seconds, and the 2026-10-03 `/device/list` blip
  flagged three Cores offline for about 92 s while their MQTT data kept arriving (not dark
  at all).
- **Inside the dwell** nothing is bridged and no marker or log line is
  written. The Core is then in neither power figure, so Fleet PV and Battery Net read
  unknown rather than a partial sum.

**The hand-off instant.** The bridge takes a Core over at the instant its own reading
stopped.

- **Where the window starts**
  - For each dark slot the window starts at max(the rollup watermark, that instant), and
    the recorder counts the Core's own `pv_total` / `ac_in` only up to it
    (`offlineHomeCores` / `ownEnergyUntil` in `buildContributors`): on every read at once,
    and in a rollup once the dwell has passed.
  - A rollup that falls inside the dwell still counts the Core itself, and the bridge then
    starts at that rollup. So a Core that goes dark between rollups keeps the energy the
    read path already showed, and no stretch is counted twice.
- **Windows without a slot reading**
  - In a window where the bridge can book nothing for a dark slot, a marked Core whose own
    readings arrive again counts them for that window instead. Such a window has no slot
    reading inside it: the recorder writes none while the panel's reading is not fresh.
  - The recorder then counts the Core's measured `pv_total` / `ac_in`. The bridge counts
    the Core's own pack meters for battery in and out (Σ ∫ `pack<N>_in` / `pack<N>_out`,
    the rows the gate wrote; `own` on the window in `bridge.lastRollup`). Its BMS movement
    is still absorbed, the marker kept.
  - Before, its PV counted and its battery energy was booked by nobody for as long as that
    lasted (a REST problem that keeps the panel's quota failing while the Cores' MQTT
    stream has resumed).

The instant is persisted (`bridge_offline_<sn>`, the row's ts). It is written when the Core
goes dark, kept through an online flip while the Core is marked, and deleted once the Core
is no longer dark (`/api/debug/battery-lifetime` → `bridge.offlineSince`).

- **After a restart or crash:** A restart reads it back: the store then has no clocks for
  the Core, and the persisted instant stands in. That matters after a **crash** (a power
  cut, an OOM kill, an uncaught exception), which runs no final rollup: the watermark is
  the last rollup's, up to 5 min before the crash, and the emit high-water sidecar is the
  one that rollup persisted.
- **Without the instant** the cut and the bridge's window would both
  fall at the watermark. The first publish after the restart would then drop the PV and AC
  input the crashed process had shown since the flip (PV Production stepped down 150-525 Wh
  in the replays), and the bridge would book again the battery energy the BMS had counted
  before the flip (125-375 Wh).
- **Cores without a projection:** The Core's recorded series also count up to the cut when
  it has no projection: no quota is fetched for a device listed offline, so after a restart
  a dark Core usually has none. A crash restart therefore publishes what the uninterrupted
  process would have (`recorderEnergyBridgeTransitions`: read for read, every minute).

Each rollup window, for each dark slot, the bridge reads the slot meter
(`src<n>_w`, the panel's `backupInfo.chWatt`; negative = the Core supplies the panel):

```
acOut = ∫ max(0, −chW)      acIn = ∫ max(0, chW)
net   = acOut − acIn − pv   net ≥ 0 → battery out += net;  net < 0 → battery in += −net
```

The slot meters the **AC exchange** between Core and panel, not battery flow: PV that
charges a Core never crosses it, and the Cores' own conversion and standby draw is
invisible to it.

- **The panel balance** closes at AC (10-15: grid 2.22 + slot out 45.60
  kWh against a panel load of 47.95), and the split keeps grid + PV + out − in equal to the
  panel load. `pv` comes from one of the bases in the table below.
- **After a graceful restart:** The window is clamped to 15 min (`BRIDGE_MAX_WINDOW_MS`),
  so the first rollup after a graceful restart never spans the downtime (its final rollup
  leaves nothing pending).
- **After a crash**
  - After a **crash** the rows from the last rollup to the crash are in `samples`. So when
    slot rows were recorded in the 15 min after the watermark, the window starts at the
    watermark instead.
  - The downtime itself has no rows, and `integrateWh` does not integrate across a gap over
    10 min. Clamping past the rows had dropped up to one rollup window of every dark Core's
    battery and solar energy (about 0.28 kWh at a 3.4 kW drain).
  - Panel Load and the grid counters booked the same minutes meanwhile.

**Which rows.** A window books the slot rows that exist, whatever the panel's reading is at the
rollup instant: the recorder writes a panel row only while the panel's reading is fresh
(`projectionRecordable`), so each row is a reading.

- **Judged on the rollup instant:** Judging the whole window on the instant had dropped the
  minutes that had rows whenever a rollup landed in a cloud shadow or a quota stall (an hour with
  a quota stall across one rollup instant booked 3.10 of 3.39 kWh of battery out).
- **A held window**
  - A dark slot with no row in the window while its last row is less than 10 min old
    (`INTEGRATE_HEAD_LOOKBACK_MS`) **holds** the window: nothing is booked or written, the
    watermark stays, and the next window integrates across the gap from the rows on both sides,
    as `integrateWh` bridges a gap of up to 10 min inside one window (`bridge.lastRollup.held`).
  - The recorder holds `fleet_pv_wh` and `fleet_grid_import_wh` with it, so the Cores' own rows
    and the slots cover the same span.
- **Longer gaps**
  - A longer gap that the gate explains (the panel watched through it and held: architecture
    chapter, 4.4) is held too while it is within `HELD_ENERGY_BRIDGE_MAX_MS` (30 min), the 15-min
    clamp waiting for it as well.
  - Once it ends, the panel's held reading is restated across it every 5 min, as v1.188.0's rows
    were. A 10-poll replay had lost 0.52 of an hour's 3.39 kWh of battery out. A gap past the
    bound, or one the gate does not explain, is not bridged.
- **Cores with own readings:** A Core whose own readings arrive (above) is not held: its own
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
percent is a fraction of.

- **Where the ratio comes from**
  - The ratio (Σ the packs' full-charge capacity ÷ Σ their design capacity) comes from a
    capacity tracker the recorder keeps for the bridge (`coreRatios`; file
    `pool-energy-basis-bridge.json`).
  - The tracker is seeded from the runway tracker's file while its own holds no Core, the
    seeded ratios written to its own file at that first load. A failed write is not
    logged, and is tried again when a Core is measured or at the next boot.
  - At each rollup the tracker measures every panel's connected Cores that are listed
    online with a complete pack list and are not dark to the bridge: a Core that delivers
    a reading of its own, and a marked Core once it has handed back.
- **Basis of a dark slot**
  - A dark slot's Core is never measured, so its slot is counted on what the tracker
    holds: the Core's own last measured ratio at any age (`held`), else, when the tracker
    holds none for that Core, the lowest ratio it holds for any Core (`min-known`), else
    the nameplate, only when it holds no ratio at all (`nameplate`).
  - `measured` is the tracker's basis for a ratio read from the pack figures now, so it is
    not the basis of a dark slot: a replayed body, or the first body after a restart,
    lists pack figures and is not a reading, and does not move a dark slot's figure.
- **Tracker or capacity missing:** When the tracker does not answer, the slot keeps the
  figure last resolved in that process (`unavailable`), and with none, or when the panel
  reports no capacity for the slot, it has no capacity: the inferred basis and the field
  check do not run for it.
- **Ratios older than 30 days:** The pool figures replace a held ratio older than 30 days
  with the lowest known one, the runway's safe side (chapter 5); the bridge does not,
  since that would lower one slot's bound rather than describe its Core.
- **Resolving and logging**
  - Each slot's capacity is resolved at every rollup that books a bridged dark slot, day
    or night. A rollup that holds its window for a missing panel row resolves nothing. The
    capacity is logged when the bridge starts metering the slot and on every change of
    basis or whole-Wh figure.
  - The line reads `energy bridge: slot 2 is counted on 28.23 kWh — ×0.9188 of its 30.72
    kWh nameplate, its Core's last measured ratio, of <ISO time> (held)`. With more than
    one panel the line names the panel, never a serial.
  - Nothing is resolved or logged while no slot is bridged.
- **Instant in a held line:** The instant in a `(held)` line is the tracker's: the last
  rollup the Core delivered a reading at, and after a restart the instant last written to
  the tracker's file, which is re-stamped hourly while the ratio is unchanged (up to an
  hour before the last reading; the ratio is the same).
- **When a figure changes**
  - A figure that changes while its slot stays bridged restates that day's percent change
    on the new figure in the window where it changes. A Core's own ratio does not change
    while its slot is dark.
  - The figure of a slot counted on the lowest ratio the tracker holds, or on the
    nameplate, changes when another Core's reading changes what the tracker holds.
  - On the reference ratios one Core's return raises it by up to 2.4 %, which revokes a
    trusted field reading under about 0.87 of its bound.
- **Readings the tracker misses**
  - A reading the tracker does not measure is in the recorded pack rows only: one that
    arrives between two rollups, or over MQTT while the Core is listed offline. If the
    Core is dark again by the next rollup, its slot stays on the older ratio.
  - A newer reading lower by about 2.4 % or more then leaves a field reading 0.87 of its
    bound revoked while that ratio stands.
  - A Core that hands back at a rollup that holds its window, and is dark again by the
    next, keeps the day's earlier starting point with its new ratio.

Before v1.207.0 the bridge read the recorded `pack<k>_full_cap_mah` rows at most 45 days back, cached for 6 hours. It
read them only while they survived the samples retention, 30 days by default.

- **The silent nameplate:** It then counted the slot on its nameplate without a log line: 2.8–8.8 % more a slot on the
  reference plant. That raises the inferred bound by that share of its stored-energy term. This was due at the first
  daylight window of 2026-11-29 for Cores whose last pack rows are of 2026-10-14.
- **Where the figures agree**
  - The figures are the same before and after the release on a supervised install whose Cores' ratios are in the runway
    tracker's file (`pool-energy-basis.json`). Its last pack rows were also still being read (inside the 45 days and the
    samples retention).
  - Ratio × nameplate is the pack rows' sum where the packs' design capacity sums to the slot's nameplate (five packs of
    6,144 Wh on the reference plant). By the ratios in that file this is 28,889 / 28,227 / 29,879 Wh.
  - On the reference plant the running v1.205.1 build's step × 100 (28,888.99 / 28,226.97 / 29,878.58 Wh on 2026-11-15)
    equalled ratio × nameplate to under 0.01 Wh on each slot.
- **Where the figures differ**
  - They differ in five cases, each named by its log line. Where the pack rows are no longer read at the update (older
    than 45 days, or pruned by the samples retention), the figure returns from the nameplate to the Core's own.
  - Where the tracker holds no ratio of the Core's own, the slot takes the lowest ratio the tracker holds: a secondary
    panel's Cores (their ratios are in `pool-energy-basis-panels.json`, which is not the seed) and a Core no tracker
    ever measured.
- **Differing without a tracker file:** A run with persistence disabled (`POOL_ENERGY_BASIS_DIR` empty, or unsupervised
  with it unset) is on the nameplate after a restart while the Cores are dark, where the pack rows had covered 45 days.
  A supervised install with no readable tracker file (neither the bridge's own nor the runway tracker's) is on the
  nameplate, where pack rows inside the 45 days had been used.
- **Differing without a capacity:** A slot whose panel reports no capacity (`fullCap` missing) has no capacity figure,
  where the pack rows' sum had been used: while its field is not trusted nothing is booked for it in daylight (no solar,
  no battery energy), and the field is not checked.

A 0 W reading from a field never checked is not "no PV": the panel PV fields read 0
at night on 2026-10-16 and had not been observed in daylight when the bridge shipped.

**Checking the panel's PV field** (`pvFieldVerdict`). One reading proves nothing, so the
inferred envelope runs in every daylight window of a dark slot whatever the basis, and the
field's integral is summed over the same windows.

- **Consistent or below**
  - The verdict falls once the envelope has risen `BRIDGE_PV_EVIDENCE_STEPS` SoC steps (8;
    one step = 1 % of `capWh`, 0.28-0.30 kWh on the live Cores).
  - The field is **consistent** if it reads at least the bound less a tolerance of
    max(`BRIDGE_PV_TOLERANCE_STEPS` steps, `BRIDGE_PV_TOLERANCE_FRACTION` of the bound) —
    two steps or 15 %, `pvFieldTolerance`. It is **below** otherwise: it reads less PV than
    the Core demonstrably took in, by more than the bound's own error.
  - In a check begun just after a refused window it is below only past the tolerance and 3
    steps more (see "A rise the slot's solar cannot make"). That error is one step of SoC
    quantization at each end (the percent is an integer) plus the capacity error of `capWh`.
- **Measured on 2026-10-18**
  - On 2026-10-18 this was measured on one panel with three dark slots. The field was
    replayed from the recorded `src<n>_pv_w` series against the bound, which reproduced the
    log's six verdicts to the minute.
  - The honest field read 1.13 / 1.37 / 0.89 of the bound at 1 kWh, 1.05 / 1.16 / 0.91 at 2
    kWh and 0.99 / 1.07 / 0.93 at 5 kWh.
  - It read 0.93 / — / 0.94 at 10 kWh and 0.92 / 0.97 / 0.90 at dusk (28.1 vs 30.3 kWh over
    the three slots). Its shortfall by dusk was 2.7 / 1.2 / 3.4 steps (7.7 / 3.5 / 9.6 %),
    with one window at 10.4 %.
- **The rule as first shipped:** With one step of tolerance and four steps of evidence, the
  rule as first shipped, all three slots were trusted at about 1 kWh and revoked at 2.99 / 7.66
  / 9.54 kWh, each by 0.29-0.32 kWh — just over one step — and the Now view lost solar,
  battery and consumption from 11:15 until dusk.
- **Against the Cores' own PV:** On the days the Cores reported (10-12, 10-13) the bound
  read 0.84-0.85 of their own `pv_total`, and 0.79-0.94 of the vendor ledger's solar on
  10-15..10-17; the field was not recorded before v1.188.1, so its ratio to the Cores' own
  figure is unmeasured.

A verdict is acted on once it has held for `BRIDGE_PV_VERDICT_HOLD_MS` (one hour) of daylight
check windows. It is acted on at once when the field differs from the bound by
`BRIDGE_PV_GENUINE_WH` (2 kWh, about seven steps) in the verdict's direction
(`pvVerdictHolds`).

- **Transients:** The rule is the same for trust and for revocation. So a transient the growing
  tolerance absorbs within the hour changes nothing: the bound rising in whole steps while the
  field integrates smoothly, or a field that lags the meter across a ramp.
- **Trust and revocation:** A consistent field is trusted from then on (persisted, so it
  survives restarts and later days). A below field is not trusted, and a trusted field that
  falls below is revoked (its row deleted).
- **A trusted field found short**
  - Until the revocation acts, a trusted field found short is still booked on the `measured`
    basis. The shortfall against the bound has first to exceed the tolerance (two steps, or 15
    % of the day's bound so far).
  - The verdict then holds for an hour unless the shortfall reaches 2 kWh. So a slot whose
    trusted field freezes low books up to about the larger of the tolerance and 2 kWh of solar
    short of the bound before the field is revoked.
  - In a check begun just after a refused window it is the larger of the tolerance plus 3 steps
    and 2 kWh. A window's rise and a step of quantization come on top.
  - The slot's battery in and out carry the same error the other way (the slot meter is
    preserved). The one-step rule's exposure was about one step.
- **Time until the revocation**
  - In time that is an hour or more after the freeze, longer when the day's bound is large or
    the Core charges slowly. A replay had 3 kW of solar, 1 kW to the house and a 28.9 kWh Core,
    the field frozen at 500 W at 11:00.
  - The field was revoked 80 min later, 2.5 kWh short of a 15.2 kWh bound. The same freeze at
    14:00, the bound past 20 kWh, took 135 min and 4.2 kWh. A field that stays within the
    tolerance is never revoked.
- **Counters and sensors meanwhile:** The shortfall is not booked back: the inferred basis
  resumes from the envelope, which kept rising through the held windows, so nothing steps down
  and the day's counters keep the error. The power sensors publish the frozen field through the
  hold (Fleet PV low, Battery Net high by the same amount), as does the backup timers' bound.
- **Log and debug block**
  - Every verdict acted on logs both figures, the tolerance and when the verdict first appeared
    (`energy bridge: panel … slot … PV field read X kWh since … against the inferred lower
    bound Y kWh (one SoC step Z kWh, tolerance T kWh) — … since …`), so the first sunny day of
    an outage can be checked from the log.
  - The debug block's `pvChecks` carry a candidate verdict not yet acted on.
- **When the check restarts:** The check restarts at night, when the field or the slot meter
  does not cover a window, when a window's rise is refused (below), and when a dark span
  begins. A below verdict holds until the check restarts, and a refused window does not end it,
  so there is no trust/revoke churn within a day.
- **Fields that pass:** A field that reads a fraction r of the solar passes the first verdict
  only when r ≥ 0.75 (as before), and at a large bound only when r ≥ 0.85. A field reading high
  is not caught: the bound is a lower one.

**A rise the slot's solar cannot make** (v1.213.3, `slotMaxRiseWh`). The bound rises with the percent, so a percent that
moves without the energy raises it as if solar had come in.

- **The climbs of 2026-12-11**
  - Near full the packs' BMS does that: on 2026-12-11 each pack climbed to 99 % within 10-15 minutes, 4-8 steps in one
    5-minute window (1.18-2.29 kWh, 14-27 kW), while the fields read a steady ~1.3, ~1.7 and ~2.2 kW (slots 1, 2, 3) and
    the slots drew nothing from the grid.
  - The bound overtook the honest fields, which had read 1.06-1.47 of it in the hour before each slot's first jump, and
    revoked all three. Slot 2 was revoked at 12:39, on the 2 kWh margin, and slots 3 and 1 at 13:24 and 14:19, after the
    hour.
  - Slot 2's inferred basis then booked the jump: 2.29 kWh of solar for a window whose field read 0.14 kWh, and 2.26 kWh
    of battery in.
- **The ceiling of a window**
  - Each window's rise now has a ceiling: the solar the slot's Core can make in it, its `PV_STRINGS` strings (today's 10 +
    4 × 400 W when the option is unset; the recorder's `pvStringsW`) at `BRIDGE_PV_RISE_HEADROOM` (1.25), plus one SoC
    step — the percent is an integer, so a window's rise can exceed the solar by under one step.
  - On today's strings a 5-minute window of a 28.9 kWh Core may rise 0.87 kWh.
- **What a refusal does**
  - A window that would raise the envelope by more is not inferred: it re-anchors at the window's end, as an uncovered
    window does, so nothing of the jump is booked from the percent. The field check restarts with it, except a below
    verdict in force.
  - That verdict reads no sums and lasts as long as its check, so it stands. The check lasts until night, an add-on
    restart, a window the field or the slot's meter does not cover, or the Core reporting again.
  - The verdict's base moves with the re-anchor and the window's field is not added, so the figures `pvChecks` shows go
    on from where they stood. Deleted, it would publish a field already found short as `unchecked`, and near full a
    restarted check cannot reach its evidence before dusk.
  - Nothing else is carried across a refusal, a consistent verdict included.
- **Why the sums are dropped**
  - The windows on either side of a jump rise under the ceiling, and sums kept across it would hold the climb before it.
    On 12-11, slot 3 rose a step each at 12:04 and 12:09, two at 12:19 between its refused windows, and one at 12:34.
  - The jump was replayed with the check begun at sunrise or restarted between 09:00 and 12:15. The field was read at
    the recorded figure or 3-20 % under it (mostly within the tolerance the check is meant to pass).
  - A kept check revoked the field in 32 of 66 runs, every one with the field read under the recorded figure. A
    restarted one, in none.
- **The margin after a refusal**
  - The climb after a jump lands in the restarted check and stays in its sums, while its tolerance starts again at the
    two-step floor, and three steps over the solar there would revoke an honest field.
  - So a check the slot begins within 30 minutes of a refused window needs the field 3 steps further short before it
    finds it below. That time (`BRIDGE_PV_REFUSAL_MARGIN_WINDOW_MS`) runs from the window's end to the check's start,
    across a window the panel does not cover.
  - The margin holds for as long as the check runs (`BRIDGE_PV_REFUSAL_TOLERANCE_STEPS`, shown in `pvChecks` as
    `belowMarginWh`). The consistent side is unchanged, so a field in between reaches no verdict.
- **Short within the margin:** In that check a field short by more than the tolerance but by no more than 3 steps beyond
  it reaches no verdict: a trusted one stays trusted, an untrusted one is published `unchecked`. A check begun later
  holds none of the climb and is judged with no margin.
- **Refusals, restarts and verdicts**
  - A refusal while a below verdict is in force is not recorded (that check is kept, and the field is already known
    short). An add-on restart forgets the refusal with the checks.
  - A field short by more than the tolerance and the 3 steps is still found below, and its log line names the margin.
  - A candidate verdict on hold is dropped with the sums, so a field that goes bad shortly before a jump is found only
    when a check next reaches its evidence.
- **Judgement, log and ledger**
  - The rise judged is the envelope's, so a percent climbing back to where the envelope already stands is not refused.
  - Each refusal logs one line (`energy bridge: slot 2's state of charge read 91 → 99 % over 5 min, a rise of 2.29 kWh
    where its solar can make at most 0.87 kWh — the window is not inferred: the inferred bound restarts from 99 % and
    the PV field check restarts`, or `keeps its below verdict`; with more than one panel the line names the panel, never
    a serial).
  - The rollup's reason for the window (the debug block's `lastRollup`) says the state of charge rose by more than the
    slot's solar can make; its ledger row is `unbridgeable` with nothing booked. A trusted field books the window as
    before.
- **Replay since 2026-10-20**
  - Replayed through `inferPvStep` and a copy of the field check on every daylight window from 2026-10-20 to 2026-12-12
    (20,274; the replay reproduced the ledger's basis on each and the log's six trust and revocation lines to the
    minute): exactly the six jump windows of 12-11 are refused and none of the three revocations happens.
  - No other window rose more than 0.64 kWh (2.1 steps, 11-20, also near full), and the highest field reading in those
    54 days was 4.5 kW.
- **What the ceiling lets through**
  - A climb under the ceiling still raises the bound: 11-20's 2.1-step windows passed, and the tolerance held them with 0.29
    kWh to spare. The ceiling scales with the strings, so a larger array catches less: on 9 kW strings the 4-step
    windows pass and two of the three revocations stand.
  - A slot whose strings are set to none (0 W) makes no solar and may rise the one step alone; with no capacity figure
    there is no ceiling. A percent that falls without the energy lowers nothing (the envelope holds), so it is not
    refused.
- **Jumps inside a stall**
  - The ceiling is a window's, so a jump inside a stall the rollup holds open (a gap the quota gate explains) is judged
    against that window's whole ceiling. The window after the stall runs up to 15 minutes (`BRIDGE_MAX_WINDOW_MS`), with
    three times a 5-minute window's ceiling.
  - So a jump of about 4-6 steps there is not refused and lands in the running check. Probed in the recorder, a
    20-minute stall with a 4-step jump under a 1.8 kW field revoked the honest field after its hour.
  - In the same probe 3-step jumps did not, and 8-step jumps were refused.

Where the energy goes:

- **Battery.** Rows `bridge_battery_charge_wh` / `bridge_battery_discharge_wh` (their ts is
  the bridge's watermark) are added to the emitted battery totals in `getLifetimeTotals`, on
  top of the BMS floors.
  - **Why not in the floors:** They are deliberately **not** folded into `bmsChargeFloor` /
    `bmsDischargeFloor` or the persisted `fleet_battery_*` rows: the floors are seeded from
    those rows, and the floor-gap re-seed (floor more than `BMS_RESEED_MIN_GAP_WH` above the
    live sum for `BMS_RESEED_SUSTAINED_ROLLUPS` rollups) would read a bridged total as a
    floor for a pool that no longer exists and re-seed the floors needlessly.
  - **Before v1.193.0:** (Before v1.193.0 that re-seed also stepped Home Assistant down: a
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
  does not take back what a read already showed.
  - **Dips between reads:** As a backstop, every published counter holds a dip between
    reads of up to `LIFETIME_HOLD_DIP_WH` (5 kWh; v1.188.1 gave it to `fleet_pv_wh` and
    `fleet_grid_import_wh` alone, the rest held 50 Wh): their rows only grow, so a lower
    total is pending energy the read path no longer sees (a Core whose slot leaves the
    panel mid-window, for one), never a reset.
  - **A replaced database** continues from the last published value
    (a basis shift, `guardLifetimeEmit` below) instead of passing through.
- **The Today card** (`/api/summary/today`, and the Solar tab's Today tile).
  - **The ledger row**
    - Each rollup also writes one row per bridged Core to the `bridge_ledger` table (`bridgeLedgerRows`): the window
      `[since_ts, until_ts]`, its basis, what the rollup booked for that Core (PV, AC input, battery in and out), the
      slot's AC output (∫ max(0, −chW), which no lifetime counter keeps) and the slot meter's coverage of the window.
    - A window the bridge metered but could not book (no slot reading in it, no capacity, a re-anchored inferred window)
      is written with zeros; a held rollup writes nothing; a window where the Core's own meters counted instead
      (`BridgeSlotWindow.own`) is not a bridged window and is not written.
    - The rows are pruned with the samples retention.
  - **How the day adds up**
    - `computeTotals` with `bridged` adds, for each window that ended in the range, the booked energy to Solar produced,
      AC output and the battery flows, and leaves the Core's own samples out of the window (`integrateWhOutside`);
      outside the windows its own samples count as before.
    - The windows are the bridge's hand-off instants, the cut the lifetime rollup makes, so the card's day is the change
      of `fleet_pv_wh` and of the two emitted battery totals over the same day, and no stretch is counted twice across a
      hand-over, including an hour in which a marked Core's own MQTT readings are recorded while the bridge still meters
      its slot.
    - A window counts at its rollup instant, when the counters stepped by it: one that straddles midnight counts to the
      day it ended in, as Home Assistant's daily change does.
  - **Cores metered or unprojected:** While the bridge still meters a Core (its last window ends at the bridge's
    watermark), the Core's own samples since are left out as well, so a read between rollups never shows what the next
    one takes back. A connected home Core with no projection (dark since a restart) keeps its recorded series up to the
    windows, as `buildContributors` does.
  - **Coverage and bridged share:** The slot meter's coverage of the windows counts toward `pvCoverage` and
    `homeCoverage` (the card's "% measured"). `fleet.bridged` carries the share (already in the figures, and in
    `batteryChargeWh` / `batteryDischargeWh`, which then hold this AC-basis share beside the pack-DC one), the windows
    by basis, and `pvInferredWh`, the solar booked on the inferred basis: a lower bound.
  - **Captions under the figures**
    - The card notes "via panel" under each figure with a panel-metered part. Under solar with an inferred daylight
      window it notes "lower bound" (or "partly a lower bound"), by `web/src/cards/todayText.ts` `todaySolarInferred`.
    - That goes by `windows.inferred`, not by `pvInferredWh` > 0: a flat-envelope window that booked 0 Wh is marked too,
      as the true Solar there can exceed 0 by up to the Cores' draw. A bridged span that is all night leaves Solar
      unmarked (no solar is booked at night).
  - **The battery tile** names its basis (v1.216.7, `todayBatteryTile`): its value is the net's
    magnitude and its direction a word. With no bridged battery share it is the Cores' own pack readings ("Batteries
    (net)": "charged", "discharged" or "no net flow").
  - **Battery tile from the bridge**
    - Where every figure is the bridge's, the tile reads "Into batteries (AC, net)" or "Out of batteries (AC, net)".
      That is so (`todayBatteryBasis` `ac`) where PV, AC output and both battery flows are each within 1 Wh of
      `fleet.bridged`.
    - It reads "Batteries (AC, net)" with "no net flow" when the net prints as 0 Wh. The figure is the AC exchange at
      the panel's slots, Solar + AC input − AC output, which includes the Cores' charging loss and standby draw.
    - So a charging day's figure exceeds what the packs stored (2026-12-15: 37.94 kWh in while the pool rose about 25.4
      kWh on the measured basis). A discharging day's figure falls short of what they supplied.
  - **Inferred or mixed battery figures**
    - The bridge's plain caption holds only where no daylight window is inferred. With one, the caption reads "via panel
      · solar inferred" (or "solar partly inferred"). The tooltip gives the figure as lying between the stored-energy
      change S and S + the Cores' draw D, without calling it measured.
    - That is give or take the 1 % state-of-charge steps and the error in the packs' capacity figure. With no net flow
      the caption stays "no net flow · via panel" and the tooltip says only that the Solar is inferred.
    - A day that mixes the two bases reads "Batteries (net)" with "partly AC side, via panel".
  - **AC input and Panel load:** On either bridged basis an "AC input" tile shows `fleet.bridged.acInWh`, the AC energy
    into the Cores at their panel slots (`todayAcInTile`). On the `ac` basis, with `panelLoadCoverage` and
    `homeCoverage` both at least 0.99, the Panel load tile notes "`<X>` not from the Cores", the load less AC output, when
    that is at least max(250 Wh, 1 % of the load), above the panel meters' own non-closure (`todayPanelLoadNote`).
  - **Callers, backfill, day limits**
    - No other caller asks for the bridged totals: the vendor-ledger comparison and the pack-DC round trip (energy
      history) and the reconnect report's PV coverage keep the Cores' own meters.
    - The ledger has no backfill: windows booked before it existed are not in it, so on the day it first runs the card
      counts the bridged energy from then on.
    - The card's day runs from the site's midnight (`startOfLocalDayMs`) to the next (`dayEndMs`), and the payload
      carries `siteTimeZone` (v1.191.1), the zone the card writes its "since" time in rather than the browser's.

**Hand-over.** For every held pack of a bridged Core the bridge writes a marker `bridge_dark_<pack>`: the packs the
Core's projection carries, or, with no projection (dark since a restart), every held row except a pack another chassis
carries now (`heldPackKeysOf`).

- **Rows that can never move**
  - A row a pack left when it moved or was replaced, or a slot the store hides, can never move, so its marker was never
    spent and the Core stayed marked for good.
  - Such a Core was bridged at once on any later dark moment, a 6 s `/status` blip included, with no dwell. Its whole
    rollup window was booked at the slot beside what the BMS had counted.
  - A Core that hands back with its whole pack list (its pack count met) also spends the marker of any pack it no longer
    reports, logged (`marker(s) spent for pack(s) the Core no longer reports`).
- **While a pack is marked:** A marked pack reports its held value, and any movement of its registers off it is absorbed
  as `computeBmsBatteryDetail` sees it: the pack is re-baselined (`base := register − held`), so that pass reports
  exactly the held value and counting resumes from it.
- **When the marker is spent**
  - The marker is spent (the hand-over) only once the Core **hands back** (`handsBack`).
  - It must have **reported since its return** (`reportsSinceReturn`): it is online and its content clock
    (`contentChangedAtMs`, the v1.181.0 `dpuContentWitness`) moved at or after its online flip, or, online since before
    this process saw it, moved at all (the store's first body after a restart only seeds the witness).
  - It must also deliver a reading of its own now (`coreReports`). That is the instant the bridge stops metering it.

Movement before that is energy from the dark span, which the bridge counts, so it is absorbed with the marker kept and
the energy kept in `bridge_absorbed_<pack>_chg` / `_dsg`:

- MQTT battery data (DPU `cmdId` 28, `accuChgCap` / `accuDsgCap`) that the store still
  translates while the cloud lists the Core offline. Without this the held value trailed
  the projection: an online flip on that projection re-baselined on a stale register,
  spent the marker, and the real jump arrived later through the normal path (the v0.45.0
  guard caps only one pack's capacity per pass). A 4-h night replay with 10 min of such data
  booked 26.7 kWh of battery out against 13.6 kWh true.
- A frozen projection at an online flip that lands before the first fresh reading, and a
  reconnect burst of queued data from early in the dark span that arrives just before the
  flip.

At the hand-over the marker and the absorbed rows are deleted, and one line per Core logs what the
BMS counted while dark (the absorbed rows plus this pass: absorbed) against what the bridge counted
(published: at the slot on the AC basis, or the Core's own pack meters for a window its slot could
not be read).

- **Jumps and packs still marked:** The jump is absorbed whatever its size, below or above one
  pack's capacity. A pack whose registers have not moved since the return keeps its marker until
  they do; that pass's line then says `(N still marked)`, and the pack's own line follows with its
  figures.
- **Debug passes, uncounted gaps:** A read-only (debug) pass reports held and writes nothing. A gap
  the bridge did not count (no marker) still goes through the corrupt-read guard and the persistence
  re-baseline of path (b).

The per-Core figures behind the two return lines (`bridge_core_<sn>_chg` / `_dsg`) are
cleared by the bridge's own rollup, once the Core has left the dark set and every marker
of it is handed over. The hand-over usually runs first, in a read (the publish runs
every 30 s, a rollup every 5 min), so the hand-over line and the bridge's `Core … is no
longer bridged … bridged X kWh in / Y kWh out while dark` line both print the figures,
in either order.

**Limits.** The bridged battery figures are on the AC basis at the panel: replayed on the
online days 10-03..10-14, the inferred split kept battery in within about 2 kWh/day of the DC
counters and read battery out 5-8 kWh/day low.

- **Inferred and measured PV:** Inferred PV is a lower bound: 0.83-0.90 of the measured PV on 8
  recorded days, short by a near-constant 4.7-6.1 kWh/day (most likely the Cores' own draw),
  and up to one SoC step (~290 Wh) per Core per anchor either way. With the measured basis,
  battery in would read about 5 kWh/day high instead.
- **At the return**, the span from the bridge's last rollup to the Core's
  hand-back (at most one rollup window, 5 min) is booked by neither: the hand-over absorbs it.
  That holds however long the Core stays listed online without a reading of its own before
  handing back, since the bridge meters it until then.
- **At an outage start**, the battery flow from the Core's last register
  reading to the bridge's window start is absorbed at the hand-over without being bridged. That
  window is the cloud's offline detection or the 5-min content window, plus a rollup that fell
  inside the dwell.
- **No hand-off instant:** When no run of the add-on saw the flip, there is no instant to
  persist: the Core went offline while the add-on was down, or within one publish (30 s) before
  a crash.
- **After a stop or crash**
  - After a graceful stop nothing is lost (the final rollup leaves nothing pending). After a
    crash while the Core was reporting, the first publish drops the PV and AC input pending
    since the last rollup.
  - The bridge's first window books that span back (it starts at the watermark when slot rows
    were recorded after it, however long the downtime), so Home Assistant sees a dip of up to
    one rollup window's energy, then the rise.
  - That span's battery energy is counted by the BMS and again by the bridge (at most one
    rollup window).
- **Panel dark, no backfill:** Nothing can be bridged while the panel itself is dark, beyond a
  gap the gate explains of up to `HELD_ENERGY_BRIDGE_MAX_MS` (its held reading restated,
  above); and there is no backfill: a bridge that starts mid-outage counts from its first
  window (the energy before it is absorbed at the hand-over; the vendor's
  `ecoflow_panel:vendor_*` statistics cover those days).

> **Anti-footgun — no rollback past the bridge once it has booked energy.** The bridged battery
> energy lives only in the `bridge_battery_*` rows, which a release without the bridge does not
> read.
>
> - **What a rollback drops:** The rows only grow: a hand-over clears the markers and the
>   per-Core rows, never these. So from the bridge's first booked window
>   (`/api/debug/battery-lifetime` → `bridge.chargeWh` / `dischargeWh` non-zero) for good,
>   rolling back below v1.188.1 drops every outage's bridged energy at once from the two
>   emitted battery totals.
>
> What Home Assistant does with the step down depends on its size against the counter
> (`reset_detected`: a reading below 0.9 × the previous one):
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
> the rows without them.
>
> - **Which way counters step:** Once any key's `details.<key>.shiftWh` in
>   `/api/lifetime-energy` is non-zero (after a battery-pool change, a floor-gap re-seed or a
>   rebased drop), rolling back steps that counter by the shift at once: down for a positive
>   shift (a Core that left, the floor-gap repair, a replaced database), up for a negative one
>   (a Core that joined).
> - **In Home Assistant:** Home Assistant books a step down of 10 % or more as a meter reset, a
>   smaller one as a negative hour, and a step up as energy. Do not roll back past v1.193.0
>   after a pool change.

#### 2.2b Battery Energy from Grid and from Solar (v1.216.0)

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

so `grid + solar = in`, `grid ≤ acIn`, `solar ≤ pv`.

- **Inferred windows with AC:** On the `inferred` basis with `acIn` above `SOURCES_EPS_WH` (1 Wh)
  the PV figure is the rise in stored energy less the net AC intake, which can carry grid energy:
  that share is booked as neither (`unattributedWh`).
- **Unbooked, own, held windows:** A window the bridge did not book (`unbridgeable`: no slot
  reading, a refused or uninferable daylight window) books nothing, whatever AC it carries, as
  Battery Energy In books nothing for it. A window booked from the Core's own pack meters (`own`)
  books no grid (the slot has no reading); its solar comes from the reporting path below. A held
  bridge window books nothing; its windows come back merged.
- **When Grid Import (Home) holds:** At a rollup where Grid Import (Home) holds, a window's grid is
  held, not booked (the cap below needs the main's import over the same span), and booked with the
  next rollup that books the reporting grid, one at which Grid Import (Home) and the bridge both
  advance (v1.216.2); its solar is booked as usual.

**A reporting Core**, in Battery Energy In's set (`bmsMembersOf`):

```
grid    = max(0, ∫ max(0, src<slot>_w) − outlets)   per part of the slot's window below, one listing a Core
outlets = ∫ min(max(0, max(0, total_out − ac_out) − pv_total), ac_in)   the Core's own outlets its PV did not cover, up to its AC input
solar   = min(∫ pv_total, ∫ max(0, pv_total − max(ac_out, total_out)))   over PV Production's window
```

- `grid` keeps its own watermark (`battery_sources_reporting_grid_wh`'s `ts`), moved to the rollup's instant only at a
  rollup at which Grid Import (Home) and the bridge both advanced (so never past the bridge's): a held one holds it, and
  the merged window books once.
  - **While the row is behind:** While from Grid's row is behind Grid Import (Home)'s, the window starts at Grid Import
    (Home)'s watermark. The row is behind when an older release ran, when a write or the split failed at a rollup where
    Grid Import (Home) advanced, or when the clock stepped back. A held rollup's write moves the watermark there
    (`skipTo`, v1.216.1), booking nothing: the span it passes is booked by neither path.
  - **Which path books a span**
    - From the window's start each slot books the parts its bridge windows leave (`spansOutside` of all its windows,
      own-meter ones included): the two partition the span wherever a window starts, so each instant of a slot's intake
      is booked once, by one path.
    - A span is dropped once the watermark is at or after its end, not the window's start: with the rows behind, the
      window starts at Grid Import (Home)'s watermark, past its own, which moves there only when a write commits.
  - **Across a restart or crash**
    - The spans after the watermark are rewritten to `battery_sources_spans` (panel serial, slot, start, end) in the
      transaction that writes the counters, and read back at start, so a restart knows every span the last committed
      write knew; `bridge_ledger` (the Today card's, written apart) is not read.
    - A crash after a failed write loses that write's spans, whose dark split was not booked either: the reporting path
      may then book that intake, once.
- `outlets` (v1.216.2): what the Core passed from its slot to its own outlets (`total_out` less `ac_out`) that its own
  PV did not cover, from its own rows on its own clock, held as `solar`'s (`outletsUncovered`); it never entered the
  packs.
  - **The cap by AC input**
    - Since v1.216.3 (review rv5-outlets-1) each step's load is capped by the Core's own AC input then (`ac_in`,
      `inAc5p8Pwr` + `inAcC20Pwr`, the same device and clock; no reading leaves it uncapped).
    - So outlet load its battery fed while the slot was idle or exporting is not taken off a grid charge elsewhere in
      the window. Before it, such load was taken off and from Grid could read below Battery Energy In.
    - The cap assumes `ac_in` includes the share passed straight through to the outlets, as Grid to Battery Charge does.
  - **Slot and Core together:** The slot reading and the Core's rows meet only as energies, part by part (each part
    integrated whole; `outlets` is taken off up to the intake over the spans with a `total_out` reading).
  - **Spans without an outlet reading**
    - Over a span where the Core reports (a `pv_total` or `ac_out` reading in force) with no `total_out` reading its
      outlets are not known: that span's intake is booked as no grid (`noOutletWh`), an understatement, and logged.
    - Over a span with no reading of the Core's own at all (it came back inside the window, the bridge's windows ending
      at the rollup before) its gross AC intake is booked as grid, as before v1.216.2 (its outlets are not seen there;
      not a dark slot's split, which nets the slot's AC output).
- `solar` uses the Core's own meters only (one device, one clock): `pv_total`, `ac_out`
  (`outAc5p8Pwr`) and `total_out` (`wattsOutSum`), step-wise on the union of their row instants
  (`pvIntoPackWh`), each held less than `SOURCES_MAX_HOLD_MS` (10 min), fetched from before the
  window (`LIFETIME_ROLLUP_LOOKBACK_MS`) so a heartbeat-spaced row is in force at its start.
  - **Spans that book nothing:** A span with PV and no output reading books nothing (`noOutMs`).
    0 when the sun is down at both ends (`bridgeSite`).
  - **Which Cores count:** Booked for every Core PV Production counted, listed at a slot or not.
    A Core inside the bridge's dwell is cut at its last reading (`offlineSinceMs`), though PV
    Production still counts its held value.

**The cap, per panel per rollup** (`capPanelGrid`; v1.216.2, review rv4-cap-1; v1.216.4, review rv6): where the main has
a reading over the span, the slots' grid together never exceeds an import Grid Import (Home) counted for the panel's
main.

- **Running total and base**
  - That import is a running total per panel of Grid Import (Home)'s increments (`battery_sources_main_cum`, panel
    serial and Wh), added in the transaction that writes Grid Import (Home), less a base. The base is kept in
    `battery_sources_main`: panel serial, the reporting watermark it was written at, Wh.
  - It is the total when grid was last booked, or at the watermark a held rollup last moved it to (`skipTo`, below).
    That holds while from Grid's row is level with Grid Import (Home)'s and the reporting watermark is the one the base
    was written at.
  - The cap is then what Grid Import (Home) counted since.
- **Rows behind or no base**
  - Otherwise (v1.216.4) the base is the total before this rollup and the cap is what Grid Import (Home) counted at this
    rollup.
  - That is so with the rows behind: since they were last written, a write of the counters failed or the split stopped
    at a rollup where Grid Import (Home) advanced, a release without them ran, or the clock stepped back.
  - It is also so with no valid base: an older release moved the watermark, or the records were not read at start.
  - A write that fails, or a split that stops, at a rollup where Grid Import (Home) also held moves neither row: the
    rows stay level and the base valid.
- **The main's own reading:** Where the main has a reading over the entries' span (`grid_home_w` from the earliest
  entry's start to now), its import there only lowers the cap, never stands for it; with none there is no cap, whatever
  Grid Import (Home) counted (below; v1.216.5, review rv7-T5).
- **Grid held for later:** Grid is booked only at a rollup where Grid Import (Home) advanced (the one that books the
  reporting grid): at one where it holds, the dark slots' grid is held uncapped in `battery_sources_pending` (panel
  serial, slot, watermark, start, end, Wh, the window's PV that served the slot's output) for the rollup that books.
- **Held windows that are dropped**
  - Where the cap is that rollup's import (the rows behind, or no valid base), it drops a held window that starts before
    Grid Import (Home)'s watermark, whose import is not known: booked by neither path, and logged once with its grid
    when the write commits (`droppedGridWh`); a rollup whose write fails drops nothing.
  - Only windows held under the current reporting watermark are seen there: windows held under an older release's
    watermark, or not read back at start, are lost without that line.
  - The rest is held to that import, which can cut a slot's own grid (a dark window the bridge held, for one).
- **What the bound covers:** Where the main has a reading, what a panel's slots book never exceeds what Grid Import
  (Home) counted for its main since the last booking (every base is the running total at or after that booking, and the
  total only rises). That is not a bound on the main's import over the windows booked, and after a failed write another
  Core's intake can be counted as grid within it.
- **Held grid after a failure**
  - After a failed write, the dark grid held from before it is either dropped or booked at a later rollup, within that
    bound where the main has a reading, depending on the rollups that follow (v1.216.5, reviews rv7-F1 and rv8;
    v1.216.4's text gave the windows booked as the bound and had that grid dropped after any failed write).
  - The rv7-F1 plant test has two panels, every house Core dark, one feeding another's slot, and the second main
    stalling. The write fails at a rollup where Grid Import (Home) held, and the next rollup books.
  - The held grid is then booked: 500 Wh where the main imported 340 Wh over the windows booked, within the 510 Wh Grid
    Import (Home) counted since the base, which the run without the failure books. Nothing is dropped and no line is
    logged.
- **The check in v1.216.3**
  - Release v1.216.3 checked a held window from before a failed write alone, against the main's integral over its own
    span, grouped by identical span. That integral can exceed what Grid Import (Home) counts for a merged window
    (below).
  - Two held windows with different starts were checked over overlapping spans, so the main's import over the overlap
    was used twice. On the plant tests this gave 750 Wh where Grid Import (Home) counted 625 Wh since the last booking.
  - It also gave 666.7 Wh where the main imported 566.7 Wh over the windows booked, within the 850 Wh Grid Import (Home)
    counted since the last booking.
- **When the watermark moves on**
  - Where the rows fell behind and a held rollup moves the watermark on (`skipTo`), the held grid is kept under the new
    watermark and the base becomes the running total as it stood there (v1.216.3, review rv5-docs-1).
  - Release v1.216.2 kept the older base, whose span takes in the failed write's window. When a kept window from before
    the new watermark is booked, it is held with the rest to the import since then, which can cut it.
  - Both records are rewritten with the counters and read back at start; a rollup whose write failed holds nothing.
- **Total missing or not written**
  - A panel with no running total (every write of it failed) has a cap of 0 while the base is valid (v1.216.3, review
    rv5-cap-1; v1.216.2 fell back to the main's import over the span, which the total exists to bound).
  - A failure confined to the total's write (its own savepoint) leaves Grid Import (Home) written, is logged once per
    message, and only lowers the cap. One that ends the whole transaction (`SQLITE_FULL`, an I/O error, a trigger's
    `RAISE(ROLLBACK)`) writes neither.
  - The rollup then fails with that error (v1.216.3, review rv5-cap-2; v1.216.2 reported the lost savepoint instead),
    and the next rollup writes both over the merged window.
- **Going back to v1.216.0–v1.216.1:** Going back to v1.216.0 or v1.216.1 loses the dark grid held at the last rollup
  before it (at most the 30-minute hold): that release does not read `battery_sources_pending`, the bridge's watermark
  is already past those windows, and on return the watermark it moved no longer matches the rows, which are dropped. An
  under-count, never a double count.
- **Before v1.216.2** the cap integrated the main afresh over each span and took off, pro rata, the
  grid booked at rollups that held the reporting grid; `integrateWh` is not additive across a boundary inside a row gap,
  so a charge that changed inside one could book above the import Grid Import (Home) booked.
- **After returning from older releases**
  - After a return from v1.216.0–v1.216.1 the cap is also less what that release recorded in `battery_sources_booked`
    (read at start, dropped at the next booking), over the part of the span its windows cover.
  - Releases v1.216.2–v1.216.3 held the first booking after a return from an older release to the main's import over the
    span alone. That can exceed what Grid Import (Home) counted (1,050 Wh against 1,016.7 Wh on the plant tests).
- **Intake above the cap**
  - Intake above the cap is cut pro rata, reported, and never booked as solar.
  - The readings do not say where it came from: energy from another Core or PV crossing the panel's bus, a step in the
    charge that the slot readings and the main's reading place at different moments, or, after a failure, a dark slot's
    own grid.
  - On 2026-12-15 at 02:51, at night and with every Core charging, one panel cut 0.074 kWh as the force-charge switched
    on. Neither another Core nor PV could have fed it, and the readings point to the step.
  - Release v1.216.6 corrected the log line, which named only another Core or solar, and this text, which also named a
    dark slot's own grid after a failure. A cut is not booked back: where the slot readings over-state a step, that
    would over-count grid.
- **No reading of the main:** With no `grid_home_w` row over the span nothing is cut, whatever Grid Import (Home)
  counted for the panel (`importWh` still gives that count), and the cap is reported skipped (v1.216.5, review rv7-T1).

**First run.** Both rows and the watermark are created at 0 in one write at the first rollup with a panel
(`shp2Panels`) at which the bridge neither held nor failed and PV Production and Grid Import
(Home) both advanced; nothing is booked then. Every later window starts at or after that instant,
so a held window from before the rows existed is never booked. Before that the two fields publish
null (unknown); from then on the stored value, through the publish guard (2.4 below), never null again
(`allLifetimeKeys` keys on the rows' `ts`, not their value).

**One write.** The rows, the watermark, the records after it (`battery_sources_spans`,
`battery_sources_main`, `battery_sources_pending`) and the open episodes (`battery_sources_episodes`,
below) are written in one transaction: a failed write advances none of them, books nothing for that
window, and is logged once per message.

- **The episodes' savepoint:** The episodes, a record for the log only, are written under a savepoint
  of their own (v1.216.3, review rv5-ep-3): a fault confined to them is logged once per message and
  the counters are written all the same (before, it stopped both for as long as it lasted, its
  windows never booked); one that ends the transaction fails the write.
- **A failure of the split** itself is isolated the same way, after every
  other counter has advanced.

**Conditions.**
- While every Core is dark: `grid + solar + unattributed` = the bridge's Battery Energy In less
  the cut, and `grid ≤` Grid to Battery Charge (the bridge adds `acIn` there).
- While a Core reports, both are measured at the Core's AC and PV terminals, so their sum exceeds Battery Energy In
  (pack DC) by the Core's charger, converter and self-use losses; both leave out what the Core passes from its AC
  input to its own outlets (v1.216.2; before it, `grid` was the slot's gross AC intake, outlets included).
  - **Outlets of a dark Core:** A dark Core's own outlets are not seen (the bridge meters only the slot). What they
    draw from the slot's intake is in Battery Energy In and split with it (at night, as grid). What the Core's battery
    feeds them is counted in no counter. This corrects (v1.216.4, review rv6-dark-outlets) v1.216.3's text, which put
    all their draw in Battery Energy In.
- Never steps back, as every lifetime counter (2.4 below): after a database restore only while the
  `.emit-highwater.json` file beside the database is not restored with it.
- A period an older release ran is not booked on return: the windows start at the other counters'
  rows, which that release advanced; the reporting grid's at Grid Import (Home)'s while from Grid's
  row is behind it, where the first held rollup's write also moves its watermark.

**Episodes.** Each condition that keeps the counters from splitting something logs one INFO line when it starts and one
when a rollup sees it end, never on missing evidence (`createSourcesEpisodes`).

- **Which conditions are logged**
  - The line has a slot label (`bridgeSlotLabel`) or the panel's name, never a serial. The conditions are a dark window
    not booked, an own window (grid unmetered), inferred solar beside intake (with the share left unsplit), and a
    reporting slot with no reading over the window.
  - They are also a reporting slot whose Core has no `total_out` reading (v1.216.2; its intake then not booked), Cores
    not listed at a slot, PV with no output reading, and the cap skipped.
  - A cut is one too: every cut is totalled, and logged once its episode passes `SOURCES_CUT_LOG_WH`, 50 Wh. The last
    are two bug detectors: solar above PV Production's increment by more than 1 Wh, and the dark split differing from
    the bridge's Battery Energy In by more than 1 Wh.
- **Kept with the counters**
  - The episodes are kept with the counters (v1.216.2, review rv4-long-episodes-restart) in `battery_sources_episodes`.
    A row has kind, panel serial or '' for the fleet, slot or 0, start, rollups, Wh, whether the open line was logged,
    the instant of the write, and, v1.216.3, Grid Import (Home)'s `ts` then, `gh_ts`.
  - The table is rewritten in the counters' transaction. It is read back at start, without a line, while from Grid's row
    and Grid Import (Home)'s are both still the ones that write left (v1.216.3, review rv5-ep-1). A release without the
    two counters, v1.215.0 or earlier, moves only Grid Import (Home)'s.
  - Before that change its conditions were read back with their old start and count, no line logged from the return.
  - The column is added to a v1.216.2 table at start, when missing; it defaults to 0, so v1.216.2's statements still run
    after a downgrade, and the rows v1.216.2 wrote are not read back.
- **After a failed write**
  - After a crash that followed a failed write (Grid Import (Home) written, the counters not) nothing is read back: a
    condition still under way is logged again, and one that ended at the failed rollup has no end line (v1.216.4, review
    rv6-ep2-crash, corrects v1.216.3's text).
  - The episodes move on only with a write that commits (v1.216.3, review rv5-ep-2): a rollup's lines are logged once
    its write commits.
  - If it does not (it failed, or the split threw), they are dropped and the episodes stay as the last committed write
    left them, so the table and the log do not part while the add-on runs or across a graceful restart (before, a crash
    after a failed write logged the same open or end line twice).
- **Which places are kept:** Only places still listed are kept (v1.216.3, review rv5-ep-5): a panel's episodes while the
  panel is listed, a Core's at a slot only while a Core is listed there; an episode no rollup can close (a panel
  removed, a Core taken from its slot) lasts until the next restart.
- **Lines across a restart:** A condition under way across a restart (graceful or a crash, except a crash after a failed
  write, above) keeps one open line, its start, and an end line that counts every rollup and its energy. Labels are not
  kept: they are derived again from the devices.
- **Moved Cores, older releases:** A Core's episode is kept at the slot the Core is listed at, and moves to the Core
  listed there at the first rollup that sees it; one listed at no slot stays in memory (its key is its serial) and is
  logged again after a restart. After a release that keeps none ran (an older one), a condition still under way is
  logged again, from the return.
- **At the last write's instant:** A rollup at the instant the last write committed evaluates nothing and leaves from
  Grid's row as it is: every window it would book is empty. Only a test clock gives that instant (a stop's rollup on the
  add-on runs after the last one returned, its clock moved on).
- **Clock behind the last write**
  - A rollup behind the last write (a host whose clock runs from a saved time until it syncs) is evaluated, as in
    v1.216.2 (v1.216.4, review rv6-ep4-guard-window; v1.216.3 skipped it too, review rv5-ep-4).
  - Right after a rollup at which the energy bridge held or failed, the bridge's window can still be one to book, and
    the rollup evaluates it as any other.
  - Release v1.216.3 left it unbooked in both counters: 400 Wh on the plant tests, where both now book it with Battery
    Energy In.
  - Its empty windows can end a dark slot's condition while it goes on, logged again once the clock passes the last
    write (the log only), and from Grid's row steps back to it, which can leave the rows behind Grid Import (Home) (the
    cap above).
- **Grid cut after stepping back:** On the rv7-T2 plant tests, a step back right after a rollup at which Grid Import
  (Home) held cuts grid held then: 73.3 Wh with a 6-minute step back, on a running host and the same at a crash; none
  with a 3-minute step back, whose rollup is after the last write.
- **Before v1.216.2** the episodes were held in memory per process.
- **Bridge failure, debug endpoint:** A bridge failure's line adds that these book nothing for dark slots, nor from Grid
  a reporting Core's intake, until a bridge rollup succeeds. `GET /api/debug/battery-lifetime` carries the last rollup's
  split as `batterySources` (2.5 below); none of it is in `json_attributes`.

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

A **held** dip (`heldWh` in `details`) is never counted twice: energy the reading takes
back for a while is published late; energy it drops for good (a Core whose slot leaves
the panel mid-window) costs that much of what follows. The hold errs low, never high.

- **Drops with no known cause**
  - A **rebased** drop has no known cause (the known ones are shifted where they
    happen, path (b)): the counter continues from the last value, the difference joins
    the key's basis shift, and one line is logged: `recorder: v1.193.0 WARN lifetime
    counter <key> read X kWh, D kWh below the L kWh last published — …`.
  - The shift is written at once; a battery key's waits for the floors' transaction at
    the next rollup (written alone after a failed floor commit, it would pair the old
    floor row with the new shift). A replaced database (rows near 0, the sidecar
    intact) is that case.
- **When the reading climbs back**
  - The rebased amount stays **owed** (`lifetime_basis.owed_wh`) until the reading
    climbs back: a rise over 5 kWh and at least half of what is owed is the drop **returning**,
    and up to the amount owed is taken back off the shift (logged: `… climbed back X
    kWh of an unexplained drop — taken back off its basis shift`).
  - Without it a counter that read 0 and then its old value (every counter on
    2026-06-08, 18:00–19:00) would publish twice its value. A rise taken back by
    mistake costs at most the amount owed.
  - Once no more than 5 kWh is owed (what a return left over: a dip held before the
    drop, coming back after it), every rise is taken back until nothing is.
- **When the debt expires:** What is owed expires 24 h after the last drop on the key
  (`LIFETIME_OWED_WINDOW_MS`; `owed_ts`; logged `… did not come back within 24 h — kept
  in its basis shift for good`), so a drop that never comes back (a replaced database)
  cannot hide a later drop's return.
- **Returns not recognised:** Not recognised: a drop that comes back in steps each
  under half of what is owed, and a drop still owed at a stop whose return the first
  read after the restart sees together with the energy counted while the add-on was
  down; both are published as they come back.
- **The high-water file** keeps a key's previous value while its
  basis is not committed (a failed write, a battery shift waiting for the floors'
  transaction), so a crash never pairs a new last value with an old shift.
- **No value to publish:** With no last value and no finite reading the key is left out
  and its field publishes null, never a fabricated 0.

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
  "battery_from_grid_lifetime_kwh": 0,  // v1.216.0 (2.2b): null until the rows exist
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

`GET /api/debug/battery-lifetime` (cached 15 s, strictly read-only) surfaces `rawChargeFloorWh`/`rawDischargeFloorWh`,
emitted totals (persisted+pending split) and `deficitWh` (what the removed clamp *would* have shaved). It also surfaces
the per-pack `PackLifetimeDetail[]` (filter membership + offline held-carry + `backfilledFromHistory`),
`offlineHeldMembers`, and `bridge`.

- **The bridge block** has the energy bridge's totals (`chargeWh`, `dischargeWh`, `pvWh`,
  `gridImportWh`, `watermarkMs`) and the pack `markers` whose jump will be absorbed on return. It has the BMS energy of
  marked packs already absorbed before their hand-over (`absorbed`) and the `trustedSlots` (PV field passed its check).
  It has the running field checks (`pvChecks`: `fieldWh`, `inferredWh`, `stepWh`, `verdict` per dark slot in daylight).
- **Capacity of a dark slot:** The bridge block has each bridged dark slot's capacity as last resolved (`capacity`:
  `slot`, `wh`, `ratio`, `basis`, `atMs`). `pvChecks[].stepWh` is `wh` / 100. `atMs` is the tracker's instant for a held
  ratio, after a restart the one last written to its file, up to an hour before the Core's last reading.
- **Dark Cores and slots:** The bridge block has per-Core bridged energy since it went dark (`cores`) and the persisted
  hand-off instant of each home Core listed offline (`offlineSince`). It has each dark slot's power basis now (`slots`;
  `leftOut` when its panel is cloud-offline), and the last rollup window per slot with its basis and the reason a window
  was not booked (`lastRollup`).
- **Emitted totals and floors:** The emitted battery totals (and the battery `details.persistedWh` of
  `/api/lifetime-energy`) include the bridge rows and (v1.193.0) the basis shift, which `charge.shiftWh` /
  `discharge.shiftWh` report. The floors are the in-memory ones `getLifetimeTotals` reads, and the emitted totals are
  before the guard.
- **The split by source**
  - v1.216.0 — `batterySources` (2.2b above; absent before this process's first rollup) has the last rollup's `state`
    (`not-created`, `created`, `booked`, `failed`) and what it added (`gridWh`, `solarWh`). It has the dark slots' split
    (`dark`: `inWh`, `gridWh`, `solarWh`, `unattributedWh`; null when the bridge held or failed).
  - It has the reporting Cores' grid before the cap from the watermark and solar (`reporting`: `gridWh`, `gridSinceMs`,
    `solarWh`; null where held). There v1.216.2 has `outletsWh` (taken off for their own outlets) and `noOutletWh`
    (intake with no `total_out` reading, not booked), null where held as well.
- **Each panel's cap**
  - Each panel's cap is in `panels`: `label`, `gridBeforeCapWh`, `panelGridWh`, v1.216.2's `importWh` and `heldWh`,
    `cutWh`, `skipped`. The grid before the cap is the slots' grid before the check, the figure in the cut and
    cap-skipped lines (`intakeWh` before v1.216.3).
  - The import is what Grid Import (Home) counted for the main that the cap holds the grid to, since grid was last
    booked or a held rollup moved the watermark on.
  - With the rows behind or no valid base it is, v1.216.4, the count at this rollup; null where not known before
    v1.216.4. The held figure is dark grid held at earlier rollups, booked in this cap.
- **Held, dropped, running totals:** `heldGridWh` is the dark grid held this rollup for Grid Import (Home). v1.216.4's
  `droppedGridWh` is the dark grid held from before Grid Import (Home)'s watermark that this rollup's check leaves out.
  Nothing is dropped at a rollup whose write fails (v1.216.5, reviews rv7-T6 and rv8). The block also has the open
  `episodes`, this process's totals (`sinceBootWh`: `grid`, `solar`, `notSplit` incl. `cut` and `noOutlet`,
  `capSkippedRollups`) and `lastError`.

#### 2.6 HA Energy Dashboard wiring

All eight counters publish `device_class: energy, state_class: total_increasing`
MQTT sensors, so Home Assistant offers each as a meter. Five have a place in the Energy settings
(the Entities guide's wiring table): PV Production, Grid Import (Home), Battery Energy In, Battery
Energy Out and, optionally, Home Consumption. Grid to Battery Charge, Battery Energy from Grid and
Battery Energy from Solar belong in none: Power's Energy settings check reports them in any setting
where Home Assistant's own check does not already report their device class.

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
read the power statistic named by `stat_rate` on each source.

- **Without a home source:** Without a `home` source (Home Assistant 2026.11 and later)
  the usage line is `max(0, Σ plotted series)` and the badge is `max(0, grid in + solar +
  battery out − grid out − battery in)`, each term gated on `source.stat_rate`, so
  consumption is **not a measurement** and a source with no `stat_rate` is silently
  absent from both.
- **With a home source:** With a `home` source that has a `stat_rate`, both use that
  sensor (`homeAt(x) ?? sum`; `_computeTotalPower`).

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

While a home Core is dark the two rated power sensors add its slot (`energyBridge.bridgeFleetFlow`): Battery Net adds
`−chW − pv`, Fleet PV adds `pv`.

**The PV figure used:** At night `pv` = 0. In daylight it is the panel's PV field whenever that is present and today's
check has not found it below the inferred bound. The field is then trusted (`measured`) or not yet checked (`unchecked`,
`slotPowerBasis`).

**Where the error falls:** The two sum to the slot meter whatever the field reads, so the consumption the Energy
dashboard derives is the measured one and only the solar/battery split carries the field's error, where an unknown loses
all three (2026-10-18 13:30-17:45, the hours the one-step rule had revoked the field).

**Published or withheld:** The sensors cannot carry a quality flag (no attribute is published, and the dashboard reads
the state), so a present field is either published or withheld. The rollup books an unchecked window on the inferred
basis.

**When both read unknown:** The inferred basis has no power figure. So in daylight with no PV field for the slot, or one
found below today, or while an online panel's reading is not fresh, both sensors publish null (unknown) rather than a
partial sum. Their readiness flag is `flowBridged` (`publishReadiness.ts`), which the fleet's in/out/AC-import sums
(`flow`) do not share.

Those sums count a dark Core from its slot's readings (v1.188.1). They are null while a slot reading they need is
missing, or while no home Core is online with a projection.

**When the panel is offline:** A dark slot whose panel is itself cloud-offline is left out of all these sums instead
(`leftOut` in the debug block), as an offline Core always was. Nothing of it can be read or bridged until that panel
returns.

On a two-panel plant a garage panel that drops off the cloud with its Core must not blank the house's Fleet PV and
Battery Net for the whole outage.

**Before the bridge** both were withheld whenever no home Core reported, and the Now view's Power
usage read 0 W through the 2026-10-15/16 outage while the house drew ~3.4 kW from the Cores.

- **Battery sign convention is "Standard"** — positive = discharging, negative = charging,
  matching HA's own helper text. `fleet_battery_net_watts` already follows it: Type of power
  measurement **Standard**, not "Inverted" and not "Two sensors".
  - **Which total to choose:** Choose "Only total in and out": "Separately for grid, solar, and
    home" (2026.12) rejects a single Standard sensor (`_validate_battery_measurement`) and needs
    per-direction energy counters, with non-negative per-direction power sensors for its power.
  - **Power per direction:** Power publishes the per-direction energy (Battery Energy from Grid
    and from Solar, 2.2b above, with Battery Energy Out to the home) but no power sensor per
    direction, so in that mode the battery would have no power and leave the Now tab.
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

