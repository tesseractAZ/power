## 1. System Architecture & Data Flow

This chapter is the reference for how `ecoflow-panel` moves data from the EcoFlow cloud to its
outputs. The outputs are the HTTP endpoints, the Home Assistant MQTT sensors, the SSH control-room
TUI and the React web UI.

It covers the ingest pipeline, the storage layer (SQLite time-series + lifetime accumulators) and
the analytics worker, which runs off the main thread. It also covers the report registry and the
path on which a request is resolved.

Every function name, constant, endpoint, and config key below is drawn from the
actual source in `server/src/`.

---

### 1. End-to-end data flow

The add-on is a single Node process: a Fastify HTTP server on the main thread, plus
**one worker thread** for heavy analytics. Telemetry arrives by two independent paths and meets in a
single in-memory `SnapshotStore`. Every downstream consumer is fed from that store.

```
                          EcoFlow Cloud (IoT-Open OpenAPI)
                          │                        │
              REST /device/list + /quota/all      MQTT /open/{user}/{sn}/quota,/status
              (poll, POLL_INTERVAL_MS=60s)         (push, ~5–60 msg/min per device)
                          │                        │
                snapshot.ts refreshAll()     ecoflow/mqtt.ts on('message')
                store.setDeviceList()        → translateDpuMqtt() (DPU only)
                store.setDeviceQuota()       → store.setMqttMessage(sn,cmdId,param,translated)
                          │                        │
                          └──────────┬─────────────┘
                                     ▼
                         ┌──────────────────────────┐
                         │  SnapshotStore (snapshot.ts) │  ← single source of live truth
                         │  - rawBySn / mqttFlatBySn    │
                         │  - devices[sn].projection    │  projectByProduct(productName, raw)
                         │  - grace-holds, err onsets   │
                         │  emits 'change' (frameSeq++)  │
                         └──────────────────────────┘
             ┌──────────────┬──────────────┬────────────────┬──────────────┐
             ▼              ▼              ▼                ▼              ▼
      recorder.ts     analyticsClient   /ws snapshot    alertMonitor   mqttDiscovery
      (on 'change')   .pushSnapshot()   frame (WS)      (20s eval)     .publishState()
      extract()→SQL   throttled 750ms   snapshotForClient  alarms        (30s → HA MQTT)
             │              │
             │ WAL DB (samples + lifetime_totals)
             │              ▼
             │      analyticsWorker.ts (worker thread)
             │      read-only recorder (readRecorder.ts)
             │      buildReport(name) via reports.ts registry
             │              ▲
             └──────────────┘ same WAL file, separate read connection
```

**Two schemas, one store.** The REST poll and the MQTT push carry *different* field schemas
(`snapshot.ts` header comment). REST has the `hs_yj751_*` / `pd303_mc.*` quota shape. MQTT is routed
by `cmdId` (`bpInfo[].*`).

- **Caches and DPU translation:** `SnapshotStore` keeps the two schemas in separate caches:
  `rawBySn` for REST, `mqttByCmd`/`mqttFlatBySn` for MQTT. Only the MQTT messages of a DPU
  (`delta pro ultra`, called a Core here) are translated back into the REST schema
  (`translateDpuMqtt`). When the translation succeeds, MQTT drives the live projection, the typed
  view of the device's readings.
- **Other products:** For all other products, notably the SHP2 (the panel), the MQTT message is
  stored for `/api/debug/raw` but does **not** refresh the projection. The REST poll owns those
  projections. This is why the SHP2's healthy MQTT chatter must **not** touch the freshness clock
  (see §1.7, *The `lastUpdated` freshness contract*, below).

---

### 2. Module map

| Module | Thread | Responsibility |
|---|---|---|
| `config.ts` | both | The option table (`OPTIONS`, read through `option(name)`) holds every add-on option, and the environment knobs and deployment constants moved to it. Each entry has the parse rule its reader applies. Also here: the `config` object and the getters for EcoFlow secrets, which throw only when they are read. |
| `siteTime.ts` | both | The site clock: one IANA zone, resolved when the module loads, and every helper for local dates, hours and clock text (section 12) |
| `siteTimeHa.ts` | main | The site zone's boot log line and the background comparison with Home Assistant's zone |
| `site.ts` | both | Site location, the PV array the physics uses (`pvSite`), the PV strings and the `GET /api/site` payload |
| `limits.ts` / `topology.ts` | both | Plant limits (EV, per-Core charge rate, runway overhead, SoC ladder, opportunistic loads) and device topology (aliases, bench-spare floor, slot names), from the option table |
| `ecoflow/rest.ts` | main | EcoFlow OpenAPI REST client (`listDevices`, `getQuotaAll`) |
| `ecoflow/mqtt.ts` | main | EcoFlow MQTT client; subscribes per-device quota/status topics |
| `ecoflow/mqttTranslate.ts` | main | `translateDpuMqtt()` — DPU cmdId schema → REST quota schema |
| `ecoflow/project.ts` | main | `projectByProduct()` — raw quota → typed `Projection` (dpu/shp2/generic) |
| `snapshot.ts` | main | `SnapshotStore` (live state), `startPollLoop`, `refreshAll` |
| `recorder.ts` | main (write) | SQLite time-series writer, dedupe, lifetime rollup, retention, gap detection |
| `heldSamples.ts` | main (the worker reads the samples generation) | The recorder's freshness gate, the log of held spans, and the scan that moves held rows to `held_samples` (4.3, 4.4) |
| `energyBridge.ts` | main (the worker reads `bridge_ledger`) | Meters the battery and solar energy of a dark home Core at its panel slot. Keeps the per-window rows the Today card reads. |
| `readRecorder.ts` | worker (read) | Read-only twin of the recorder's read path. The two are kept alike by convention (§6.1). `test/worker-offload.test.ts` pins the twin's own read semantics. |
| `aggregator.ts` | both (on main, `integrateWh` for the lifetime rollup and the energy bridge) | Trapezoidal Wh integration (`integrateWh`, `computeTotals`, `circuitHistoryByDay`) |
| `analyticsWorker.ts` | worker | Worker entry: owns the read recorder, runs `buildReport` and warms its own caches |
| `analyticsWorkerBootstrap.mjs` | worker | `.mjs` shim that registers tsx's loader then imports the `.ts` worker |
| `analyticsClient.ts` | main | Main-thread proxy: spawn/respawn worker, id-correlate, coalesce + TTL-cache |
| `reports.ts` | worker | The **report registry** (`BUILDERS`), dependency chains, `WARM_REPORTS` |
| `analytics.ts` | worker (its pure assemblers also run on main) | The ~700 KB compute engine (forecast, runway, degradation, …) |
| `index.ts` | main | Fastify bootstrap, the HTTP routes, `/ws`, and the wiring of every subsystem. The backup-window hooks are in `backupWindow.ts`, the browser console's in `console/wsConsole.ts`. |
| `mqttDiscovery.ts` | main | HA MQTT discovery config + 30s state publish |
| `console/server.ts` | main | SSH control-room TUI (`startSshServer`, port 2323). The directory was `telnet/` until v1.191.6. |
| `alertMonitor.ts` / `alerts.ts` | main | Alarm engine (life-safety path) |

---

### 3. Ingest pipeline (detail)

#### 3.1 REST poll (`snapshot.ts`)

`startPollLoop(store, POLL_INTERVAL_MS, log, warn)` runs `refreshAll(store)` on a chain of
`setTimeout` calls. Each poll schedules the next one. It is **not** a `setInterval`, so a slow poll
can't overlap with the next.

Since v1.123.0 the poll's own duration is taken off the wait: the next tick is armed
`intervalMs − poll duration` later (`nextPollDelayMs`). The period therefore stays constant instead
of stretching by the vendor's own latency.

- `POLL_INTERVAL_MS` default `60_000` (env `POLL_INTERVAL_MS`).
- `refreshAll`:
  1. `store.markDeviceListAttempt()` (records attempt time).
  2. `ecoflow.listDevices()` → `store.setDeviceList()` updates or adds each device:
     - It sets `online = (d.online === 1)` and logs each change between online and offline.
     - It resolves the display name. An alias comes first: `DEVICE_ALIASES`, merged over
       `device-aliases.json` beside the database and over the image's own file. Without an alias,
       `resolveDeviceName` gives the name.
     - Two unnamed devices can share a fallback name. `disambiguateFallbackNames` then adds their
       panel slot, or else the last four characters of the serial.
  3. For each `online === 1` device, `ecoflow.getQuotaAll(sn)` → `store.setDeviceQuota(sn, quota)`.
     On an error it calls `store.setDeviceError(sn, msg)`.
- **Logging:** There is no success line for each poll. These lines exist:
  - A poll after a failed one logs `poll ok in Nms (recovered)` at INFO.
  - A poll at or over `SLOW_POLL_MS = 5_000` logs `poll slow: …` at INFO.
  - At `LOG_LEVEL` debug/trace (`POLL_DEBUG`), a summary of the durations (p50/p95/max) is logged
    once every `POLL_SUMMARY_EVERY` polls (default 30, v1.148.0).
  - A poll that throws logs `poll failed: …` at **warn**.
  - Quota failures of single devices are logged only as changes of the failing set
    (`pollFailureLines`).
    - At **warn:** devices that newly fail, outside the standing 1006 set.
    - At **info:** devices that newly fail with 1006, recoveries, and devices no longer asked
      because they are listed offline. Once a day a failing set that has not changed is stated
      again.
- **Fleet status:** Every `STATUS_DUMP_INTERVAL_MS = 10 min` a `fleet-status` line gives the MQTT
  message count and last-seen time of each device (SN).
  - It goes out in full at INFO only when a device's state changes (ON, OFF or API-online-no-MQTT),
    plus once an hour as an anchor (v1.145.0).
  - Otherwise a compact `fleet-status (unchanged)` line goes to debug, with only the counters of the
    devices that report over MQTT (v1.187.10).

#### 3.2 MQTT push (`ecoflow/mqtt.ts`)

`startMqtt(store, log, warn)` fetches a broker cert from `/iot-open/sign/certification` and
connects. For each device it subscribes to `/open/{username}/{sn}/quota` and `.../status` (QoS 0).
On `message`:

- `kind === 'quota'`: It extracts `cmdId` + `param`. If the product name includes `delta pro ultra`,
  it runs `translateDpuMqtt(cmdId, param, store.getRaw(sn))`, else `translated = null`. Then it
  calls `store.setMqttMessage(sn, cmdId, param, translated)`.
- `kind === 'status'`: `store.setDeviceOnline(sn, status === 1)`.

**A failed start of MQTT** (`index.ts` `startMqttWithRetry`) is retried without end, after waits of `MQTT_RETRY_MS = [10s, 30s, 60s, 120s, 300s]` (cap 5 min). REST polling works regardless of MQTT state.

`classifyMqttStartFailure` chooses the log level:

- **Warn:** One of the first `MQTT_BOOT_GRACE_ATTEMPTS = 5` failures, if it matches a boot transient (`MQTT_BOOT_TRANSIENT_RE`). That is a DNS race (`EAI_AGAIN`/`ENOTFOUND`/`getaddrinfo`) or EcoFlow's `8521 signature is wrong`.
- **Error:** Any other error class, at any attempt, or a transient that still recurs past the grace window.

#### 3.3 Projection (`ecoflow/project.ts`)

Every ingest path (`setDeviceQuota`, `mergeDeviceQuota`) calls `projectByProduct(productName, raw)`.
That rebuilds a typed `Projection` (`kind: 'dpu' | 'shp2' | 'generic'`) attached to
`devices[sn].projection`. The store then hides phantom packs (`hidePhantomPacks`), annotates stream
flow (`annotateStreamFlow`), and runs four per-device trackers:

- `applyBackupPoolGraceHold` — SHP2 only. When the cloud reconnects, the panel's pool figures are
  briefly incoherent. For up to `BACKUP_POOL_GRACE_HOLD_MS` the store then shows the last coherent
  trio (`backupBatPercent`/`backupFullCapWh`/`backupRemainWh`) instead of publishing "unknown". This
  smooths ~10–15 reconnect blips/day.
- `trackDpuErrOnset` — for each DPU, `{code, sinceMs}` of the standing `sysErrCode`. With it
  `alerts.ts` can debounce the inverter-error CRITICAL against transient reconnect blips. A cleared
  code ends the clock.
  - A change of code keeps the clock (v1.220.2).
  - A body without the code neither clears the clock nor runs it (v1.225.0).
- `trackShp2SrcErrOnsets` — for each SHP2 slot, the onset of a source error (`<sn>:<slot>`). The
  `shp2-src-err-<slot>` CRITICALs are debounced in the same way.
- `trackMpptErrOnsets` (v1.174.0) — for each string, the onset of an MPPT error (`<sn>:hv` /
  `<sn>:lv`). It is kept only while that string is producing. The `dpu-pvh-err` / `dpu-pvl-err`
  warnings therefore need a code that stands, and a standby code during the sunrise ramp does not
  raise them.

The two Core trackers read the Core's own telemetry. While a Core is offline in the EcoFlow cloud,
its inverter and string errors cannot be evaluated (`isDpuEvaluable`, `alerts.ts`). What is left is
the error code the panel reads at that Core's slot (`trackShp2SrcErrOnsets`).

Each REST body of a panel also goes, as received, into the pool-out tracker (`poolOut.ts`,
v1.208.0). That tracker raises the alarm for a Core that has left the panel's backup pool. It reads
the panel alone, so it works while the Cores are offline too
([chapter 8](08-1-alerts.md#22-alerts-emitted-id--condition--severity)).

#### 3.4 The `change` event and frame sequencing

Every mutating store method ends with `this.emit('change', this.snap, sn?)`. `SnapshotStore.emit` is
overridden to raise a monotonic `frameSeq` on each `'change'`.

`snap` is mutated in place, so its reference never changes. Consumers therefore key on `frameSeq`.
They do not use `generatedAt`, which can repeat within a millisecond when MQTT messages arrive in
bursts.

This lets `index.ts` serialize the body of the WS snapshot frame **once per emit**
(`snapshotFrame()`) and reuse it across all clients. Each send adds its own `serverNowMs`. Since
v1.217.0 the frame is also rebuilt, with no emit, once it is 30 s old (`wsFrameCache.ts`; see
"WebSocket `/ws`" below).

---

### 4. Storage layer — `recorder.ts`

The recorder owns the **sole write connection** to the WAL SQLite database at
`config.dbPath`.

#### 4.1 `config.dbPath`

`process.env.DB_PATH ?? (process.env.SUPERVISOR_TOKEN ? '/data/ecoflow.db' : '../data/ecoflow.db')`.
Inside the HA add-on container `SUPERVISOR_TOKEN` is always injected, so the default there is the
absolute path `/data/ecoflow.db`. Without it, a dropped `DB_PATH` would silently redirect writes to
`/app/data`, which the AppArmor profile would block.

#### 4.2 Schema

```sql
CREATE TABLE IF NOT EXISTS samples (
  ts     INTEGER NOT NULL,   -- ms epoch
  sn     TEXT    NOT NULL,   -- device serial (or 'weather' for GHI/cloud series)
  metric TEXT    NOT NULL,
  value  REAL    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_samples_sn_metric_ts ON samples (sn, metric, ts);
CREATE INDEX IF NOT EXISTS idx_samples_ts           ON samples (ts);  -- retention DELETE seek

CREATE TABLE IF NOT EXISTS lifetime_totals (
  metric_key         TEXT PRIMARY KEY,
  wh                 REAL    NOT NULL DEFAULT 0,
  last_integrated_ts INTEGER NOT NULL DEFAULT 0   -- watermark
);
```

The same database also holds the durable night-charge tables `night_charge_ledger` and
`night_charge_calibration` (chapter 15 §6). The retention sweep never touches them.

It also holds `bridge_ledger`, which the Today card reads (chapter 7, the energy bridge). The energy
bridge meters a dark home Core at its panel slot. The table has one row per rollup window and
metered Core, with what that rollup booked for the Core.

- **Pruning of bridge_ledger:** Its rows age off with the retention of the samples.
- **Battery Energy from Grid**
  - Small tables hold what Battery Energy from Grid needs across a restart (chapter 7, 2.2b). They
    are rewritten in the transaction that writes the counters, and read back at start.
  - `battery_sources_spans` (`panel_sn`, `slot`, `since_ts`, `until_ts`): the spans over which the
    energy bridge metered each slot.
  - `battery_sources_main` (`panel_sn`, `mark_ts`, `wh`): the base of each panel's cap.
  - `battery_sources_pending` (`panel_sn`, `slot`, `mark_ts`, `since_ts`, `until_ts`, `wh`,
    `pv_out_wh`): the grid energy of the dark slots that was held back while Grid Import (Home)
    held.
  - `battery_sources_episodes` (`kind`, `panel_sn`, `slot`, `since_ts`, `rollups`, `wh`, `logged`,
    `written_ts`, `gh_ts`): the open log episodes (v1.216.2). The column `gh_ts` came with v1.216.3
    and is added at start to a v1.216.2 table.
- **Running total:** `battery_sources_main_cum` (`panel_sn`, `wh`) is the running total of Grid
  Import (Home) per panel. It is written in the transaction that writes Grid Import (Home).
- **Booked grid:** `battery_sources_booked` (`panel_sn`, `since_ts`, `until_ts`, `wh`) is read at
  start and no longer written. It holds the grid that v1.216.0–v1.216.1 booked for dark slots while
  the reporting grid held.
- **Synthetic series:** `samples.sn` holds hardware serials and three synthetic series:
  - `weather` (GHI/cloud);
  - `forecast` (day-ahead archive);
  - `night_charge` (disposable chart overlay).

Four tables hold what the recorder knows about held readings (`heldSamples.ts`, v1.188.1). A reading
is held when it is only the device's last reading over again: the device no longer reports, or the
cloud repeats an old body of it.

- **Held samples:** `held_samples` has the same four columns as `samples`. It holds the rows that
  were moved out of `samples` because they restated a held reading (see 4.4). Nothing in it is read
  as a measurement.
- **Held spans:** `held_spans` (`sn`, `start_ts`, `end_ts`, `reason`, `rows`, `detected_at_ms`,
  `restored_at_ms`) logs each hold of an hour or more. The `reason` is one of these:
  - `gate-stale` or `gate-shadow`: the recorder wrote nothing (4.3).
  - `frozen`: held rows were moved, and `rows` is their number. `start_ts` is then the newest row of
    the device that stayed in `samples` before them, and is itself not part of the span. That row is
    the device's last fresh reading, or a restated row left there (4.4).
- **Scan watermark and generation:** `held_scan` keeps the time up to which the scan has read.
  `held_generation` is a single counter, the samples generation. It advances in the same transaction
  as every move and every restore (4.4).

The composite `(sn, metric, ts)` index serves `query()`/`queryMulti()`. The single-column
`idx_samples_ts` serves the hourly retention `DELETE WHERE ts < ?`. With it the delete seeks its
rows instead of scanning the whole table under the write lock.

**Pragmas** (write connection): `journal_mode = WAL`, `synchronous = NORMAL`,
`cache_size = -32768` (32 MB), `mmap_size = 268435456` (256 MB), `temp_store = MEMORY`.

- **Planner statistics:** At startup `PRAGMA optimize=0x03` lists the tables that need an `ANALYZE`.
  A table needs one when one of its indexes has no `sqlite_stat1` row (a fresh install, or an index
  a migration just created). The recorder runs exactly those, with no sampling bound, and logs
  `recorder: planner stats — SQLite <version>, …`.
- **Re-analysis and its cost:** A table whose indexes all have statistics is not re-analyzed at
  boot, however stale they are. Every statement that reads `samples` has the same plan with no, full
  or truncated statistics (`test/bootPlannerStats.test.ts`). An `ANALYZE` of `samples` reads every
  index page, bounded or not. That was ~917 MB in a 2026-09-07 snapshot of the live database.

#### 4.3 Write path — `record(extract(snap))`

`store.on('change')` coalesces bursts with a `setImmediate` guard: one `extract`+`record` per tick,
not one per MQTT message. `extract(snap)` walks `devices[*].projection` and emits `MetricSample[]`
(`{sn, metric, value}`). It passes on only finite numbers. Each kind of projection gives these
metrics:

- **DPU**
  - Unit: `soc`, `pv_total`, `pv_high`/`pv_low` (+ `_v`/`_a`), `ac_in`, `ac_out`, `total_in`,
    `total_out`, `bat_vol`, `bat_amp`, `mppt_hv_temp`, `mppt_lv_temp`, `chg_max_soc`.
  - EcoFlow's EMS parallel band (**v1.187.3**): `ems_para_vol_min_mv`/`ems_para_vol_max_mv`, in mV
    as projected, from the same backend block as `bat_vol`. The `ems-volt-*` notice compares the
    two.
  - Each pack:
    `packN_soc/temp/in/out/cell_max/ cell_min/mos_max/board/vol_diff_mv/vol_max_mv/vol_min_mv/balancing/soh/cycles/ full_cap_mah/remain_cap_mah/lifetime_chg_mah/lifetime_dsg_mah`.
- **SHP2**
  - Pool: `backup_pct`, `backup_reserve` (the reserve setpoint, v1.117.0), `backup_remain_min`,
    `backup_charge_min`.
  - Loads and grid: `chN_w` per circuit, their sum `panel_load`, `grid_home_w` (home grid import as
    the SHP2 meters it), and `pairN_w` for the split-phase pairs.
  - Each source: `srcN_pct/temp/w`, and the panel's PV and input fields of its slot,
    `srcN_pv_w/pv_hv_w/pv_lv_w/in_w` (the energy bridge's).
  - The pool series of v1.208.0: `backup_full_wh`, `backup_full_raw_wh`, `backup_pct_raw`,
    `srcN_full_wh/flags/err/ctrl` per source, `err_backup_n`, `err_master_n`, `err_hall_n`,
    `panel_flags`, `pool_counted_slots` and `pool_out_mask`.
- **Generic**: `soc`, `in_watts`, `out_watts`, `pv_watts`, `ac_in`, `ac_out`,
  `temp`.

**Freshness gate (v1.188.1).** `extract()` writes a device's projection only while
`projectionRecordable(d, now)` holds.

- **Conditions for a write**
  - **Recent content:** `lastTelemetryAtMs` must be within `RECORD_FRESH_MS` of now, in either
    direction. That is 3 min, the figure of the 'Telemetry stale' alarm.
  - **No replay by the cloud:** The panel's cloud-shadow latch (`contentStaleSinceMs`) must be
    clear. This latch is set while the cloud repeats an old body of the panel. While it is set, the
    panel is written only if the arrival that stamped `lastTelemetryAtMs` brought a NEW body.
  - **A new body** (`latchedBodyNew`: `contentNewAtMs`) is one whose witness has not been seen since
    the content froze (`shp2Shadow.ts advanceBodySeen`). The witness is the part of a body that
    shows a change of content.
  - **A Core's readings must move:** A Core's content clock (`contentChangedAtMs`, the v1.181.0
    witness) must also have moved within `SHP2_READBACK_STALE_MS` (5 min, `dpuContentFresh`).
  - **Why arrival is not enough:** A REST 200 that replays a Core's cached body still lands content,
    so an arrival alone is not a reading. A Core's first body after a restart only seeds the
    witness. The Core is written from its first change.
- **When the stamp is set:** `lastTelemetryAtMs` is stamped only when telemetry content lands. Two
  functions do that, and only they write a projection: `setDeviceQuota` (a REST quota) and
  `mergeDeviceQuota` (a translated MQTT delta). A device without the stamp is not recorded.
- **Before v1.188.1:** The store keeps a device's last projection across `/device/list` polls,
  because the alarms read it. It fetches quota only for a device listed online. Before v1.188.1
  every change event after a device went offline in the cloud therefore restated its last reading.
  After the 2026-10-14 internet outage that was about 1,300 rows per Core per hour, with no value
  changing for 20 h.
- **Why content is the key**
  - The gate looks at content, and not at these fields:
    - `online`: A Core that streams MQTT while it is listed offline keeps recording, and a device
      absent from the list keeps its last flag.
    - `lastUpdated`: A bare `/status` flip changes it.
    - `lastQuotaAtMs`: It covers REST only.
  - A device's own content arrival emits `change`, so it is recorded at age 0. The poll cadence and
    the dedupe are unchanged. The 3-min window bites only on rows written on another device's event.
  - The content tests hold a device on its own arrival too: a Core whose body is replayed, and a
    panel on its frozen body.
- **While the panel latch holds**
  - A panel's latch releases after two distinct new bodies. But a body that arrives new is a reading
    at once, so the first moving reading after a replay is recorded while the latch still holds.
  - A replay of that new body is not a reading. Neither is the frozen body again, nor a cloud that
    alternates between cached bodies.
  - A held panel's hold then starts at that new body (`heldSinceMs`). When the gate looked at the
    latch alone, it had dropped that first reading: a 9-poll replay was an 11-min row gap.
- **Logged holds**
  - A hold of an hour or more is logged in `held_spans`, from the device's last fresh content. One
    log line appears when it reaches an hour, and one when the device reports again.
  - A later start still belongs to the same hold if the device was held at every evaluation since
    its span opened (`noteGate`). A Core with no content clock yet, after a restart, is held from
    its last arrival, which moves with every poll.
  - Its span therefore runs from the first instant the process held it, never from before the
    restart. When the span was opened again at each new start, a replay after a restart was never an
    hour long and never logged.
- **Alarms:** The gate never writes the store. The offline, stale and blind alarms and the SoC
  ladder (the alarms on a falling charge) read the same projection as before.

#### 4.4 Dedupe / heartbeat

`shouldRecord(sn, metric, value, now)` (constants top of file):

- `MIN_INTERVAL_MS = 10_000` — never write the same metric more than once / 10 s.
- `MAX_INTERVAL_MS = 300_000` — heartbeat: always write at least every 5 min even
  if unchanged.
- `VALUE_EPSILON = 0.5` — between those two bounds, write only if the value moved ≥ 0.5 (W or %).
- The heartbeat restates only fresh content. The effects are:
  - **A device that stops reporting:** The window of the freshness gate (4.3) is shorter than
    `MAX_INTERVAL_MS`, so a device that stops reporting gets no restated row at all. A held stretch
    is therefore a gap. Every consumer already handles gaps: the coverage gates, `integrateWh`'s
    `maxGapMs`, the night ledger's per-Core coverage and the per-device gap sweep (4.7).
  - **Lifetime rollup windows**
    - The lifetime rollup integrates each 5-min window on its own. `integrateWh` gives a window with
      no row 0 Wh.
    - The panel counters would lose energy by this: Panel Load, Grid Import (Home) and each circuit.
      Such a counter therefore holds its watermark, the time up to which it has booked. It does so
      when its series has no row in the window and its last row is less than 10 min old.
    - The next window then integrates across the gap from the rows on both sides, as `integrateWh`
      bridges a gap of up to 10 min inside one window. The energy bridge holds its window in the
      same way (energy chapter, the bridge).
    - Before, those counters lost every 5-min window inside a cloud shadow or a quota stall for
      good. The hold is judged per contributor, so the rows of a live second panel do not release
      the window of a held panel.
- **The lifetime counters across a held panel.** v1.188.0 lost no energy to a replay or a stall: its
  heartbeat restated the held reading and the counters integrated it. The gate writes no such rows,
  so the counters bridge these gaps themselves.
  - **Which gaps are bridged**
    - This holds for the lifetime energy counters only; `samples` stay as written. A row gap that
      the gate itself explains is integrated with the held reading, up to
      `HELD_ENERGY_BRIDGE_MAX_MS` (30 min).
    - `createHeldGapLog` (`heldSamples.ts`) keeps each panel's evaluations in memory, held or fresh.
    - A gap (a, b) of one series is explained when all of this is true:
      - The recorder watched the panel through the gap: no two evaluations are more than
        `HELD_EVAL_GAP_MS` (3 min) apart.
      - The gate held the panel at some evaluation inside the gap.
      - The gate read the panel fresh no later than one heartbeat after a, the start of the gap. A
        fresh evaluation after that would have written the metric, so its absence would not be the
        gate's doing.
  - **Inside the bound:** `energyPoints` (`recorder.ts`) restates the reading at the gap's start a
    every 5 min across the gap. These are the rows v1.188.0 wrote. The watt counters, their read
    path and the energy bridge get them. A gap that is still open within the bound holds the window
    (`heldGaps.open`).
  - **Past the bound:** A gap stays a gap. The next window books nothing for it, beyond
    `integrateWh`'s own tail of up to 10 min after the last row.
  - **Where the bound comes from**
    - The bound comes from the panel's whole recorded history: 2026-07-02 → 10-16, 2.75 M rows,
      written by recorders that restated a held reading.
    - It contains 703 restated runs of 5-180 min through which the recorder kept evaluating the
      panel. Their median is 11.2 min, p90 15.0, p99 15.6. Of these runs, 702 are at most 15.8 min
      long.
    - The one longer run is the 2026-10-15 01:54-04:16 internet outage, 142 min.
    - A metric written only at the heartbeat starts its gap up to 5 min before the content froze. So
      30 min covers every common episode with margin and stays far below an outage.
  - **Gaps not explained:** The gate does not explain a gap across a restart, because the log is in
    memory. Nor does it explain a gap with a silence of the whole fleet inside it, or a gap of a
    device with no projection. Only the panels are logged. A Core held by the gate is the energy
    bridge's after its 3-min dwell.

**Held rows already written.** Before v1.188.1 the recorder wrote rows while a device was held. A
scan finds these rows and moves them, unchanged, from `samples` to `held_samples`. No consumer then
reads them as measurements.

- **What qualifies**
  - A stretch runs from the device's last changed value (a fresh reading, which is kept) to its last
    restated row. It qualifies when all of this is true (`createFrozenScanner`):
    - at least an hour of observed constancy passed with no metric of the device changing;
    - some metric was restated at least three times;
    - at least eight metrics were restated.
  - Observed constancy counts only the intervals between two consecutive rows no more than
    `HELD_ROW_BRIDGE_MS` (10 min, two heartbeats) apart.
  - A gap with no rows is therefore never a hold and adds nothing to a stretch's length. So a
    constant device that comes back from a gap with identical heartbeats is not moved after a few
    minutes of them.
- **Replay after a long gap:** The cloud may replay a body after a long gap. Its rows are moved once
  the body has been restated for an hour, not before. The gate's own span over the gap still refuses
  the night-ledger row.

What a gap does to a stretch depends on its length. The limit is `HELD_RETURN_GAP_MS`, an hour,
which is also the longest gap the night ledger bridges:

- A gap of up to an hour is a **hole** (an add-on restart, a host reboot, a poll outage). The
  stretch goes on across it, and the observed time on both sides adds up.
- A longer gap is a **silence**, and the restated rows after it are a **return piece**.
  - **When it joins the stretch:** It joins only once it qualifies on its own, with an hour observed
    after the silence. The stretch then runs from the last change before the silence. The incident's
    Cores were such a case: silent through the 2 h outage, then restated for 20 h.
  - **When it stays a reading**
    - A return piece that ends before that is a **return reading** and stays in `samples`. The
      stretch before it ends at its last restated row.
    - On a copy of the live database, a Core held for about 23 h was silent for 9.8 days and came
      back with one group of rows equal to its held values. Before the dry run that return reading
      had been moved with the span, which then claimed 257.9 h.
- **A stretch that is over:** When a silence begins, a stretch that neither qualifies nor extends a
  moved span is over. Its rows stay, and the next stretch starts from its last row. It does so too
  after a return reading that another silence follows.
  - **As a span's start:** Such a kept restated row can then be the start of a span that an earlier
    scan moved. The scanner then measures the gap to the next row again, from the end of the moved
    rows. A scan that re-reads the span from before its start therefore treats a short gap there as
    a hole. A scan anchored on that row does the same.
  - **Before this change** (v1.188.1, third review), the next row always opened a return piece. If
    the hold ended within the hour, a scan that re-read the span left the rest of it in `samples`
    for good. Three scans re-read a span: one with the 3 h overlap, the boot scan after a stop, and
    the retry after a failed slice, which always starts at the span's start.

The anchor of every stretch is therefore the newest row kept in `samples` before it. An hourly scan
reads the same row as its anchor. Which rows are moved, where a span starts and where it ends
therefore do not depend on how often the scan runs (v1.188.1, second review).

- **Before the second review,** every gap of more than two heartbeats ended a stretch. The effects
  were:
  - The 20-min hole of a restart had left a running hold's tail in `samples`.
  - Two 40-min parts of one hold had never added up.
  - A scan of the whole history and the hourly scans had disagreed about equal groups between two
    silences.
- **Holds with sparse rows**
  - The one limit is a hold whose observed hour takes longer than the 3 h rescan overlap to build
    up. An interval of more than two heartbeats between its rows adds nothing to the observed time.
    Restatements 25 min apart are therefore enough to cause this, not only hour-long holes.
  - Only a scan that reads such a hold whole moves all of it, and that is the first scan. The hourly
    scans leave its first restated rows in `samples` as the anchor.
  - If its restatements stay that far apart throughout, the hourly scans leave all of it there,
    since no 3 h re-read then holds an observed hour. Before the fourth review of v1.188.1 this text
    said only "its first restated rows".
- **Extending a moved span:** A stretch that does not qualify on its own is kept only to extend a
  span that an earlier scan moved, from the same start. The scanner measures its first row from
  where that span ends (`movedThroughMs`). A hole after the moved rows is therefore a hole, and a
  longer silence makes the rows after it a return piece.
- **How rows are moved**
  - Synthetic series and bench spares are never scanned. Each hour of a stretch moves in one
    transaction: copy the rows, delete them, compare the two counts, log the span. If the counts
    differ, the transaction rolls back.
  - If the transaction of a slice fails, it rolls back and the rest of that span stays in `samples`.
    The scan then saves its watermark no later than the span's start. The next scan re-reads the
    span from there and extends what was already moved.
- **When the scan runs:** It runs a minute after boot, then hourly, on the main thread (the alarm
  engine's). One timer tick reads six hours of one device's rows, or moves one hour of them. Rows
  younger than 15 min wait for the next scan, because the lifetime rollup re-reads its last 10 min.
- **Stretches kept in memory**
  - A device's frozen spans are read once per scan, before its rows. The scanner keeps only the
    stretches that can be moved: those that qualify and the tails described above.
  - Before, the finishing step looked a span up for every stretch the device had, 100,000 to 486,000
    per device over the live retention window. On the reference plant's Raspberry Pi this took 1.6
    to 5.4 s of the alarm thread per device. It also kept all stretches until the device finished
    (+190 to 360 MB).
- **First and later scans:** The first scan covers the retention window. It starts at each device's
  oldest row (one index seek per series) and not at the horizon, where most of its six-hour steps
  read nothing. The night-charge capture waits for it (section 7 of chapter 15). Later scans re-read
  3 h before their watermark, so a hold still running is extended from where its last move stopped.
- **Switching the scan on or off:** In the add-on (`SUPERVISOR_TOKEN` set) the scan runs unless
  `RECORDER_HELD_SCAN=off`. Elsewhere it runs only with `RECORDER_HELD_SCAN=on`.
- **Log lines and counters**
  - Each span logs one `HELD SAMPLES` line, from its start to the end of what that scan moves. The
    line estimates the held flow that the lifetime counters had integrated in that range. It counts
    only the stretch's observed time (`FrozenStretch.observed`), the intervals the counters
    integrate.
  - Each later scan that extends the span logs a `held samples of … moved` line with the range it
    moved and the held flow in that range. The parts therefore add up to the span's held flow once.
  - The counters are not rewritten, because Home Assistant reads a decrease as a meter reset.
- **Gap clock set back**
  - A device's gap clock is the time of its last row, the start of a possible gap (4.7). It is
    seeded at boot or written in this process. It goes back to the span's start if it was one of the
    moved rows.
  - It also goes back if it was a restatement of the same stretch that the scan read and has not
    moved yet. Such a row is younger than 15 min, or in a later slice (`onMoved`'s `heldThroughMs`).
  - A per-device gap record whose start was one of these rows is re-dated to the span's start and
    keeps its alert id (4.7).
- **Clock written after planning**
  - The clock can also be a row the scan never read, because it was written after the scan was
    planned. The scan reads every device before its first move, which takes minutes on the reference
    plant's Raspberry Pi.
  - In that case too the clock goes back, as long as every write of the device since `heldThroughMs`
    restated the stretch's values (`onMoved`'s `heldValues`) within an hour of it. That means two
    things: no write in which a value changed, even back again, and each metric's last write equal
    to its held value.
  - Before (v1.188.1, fifth review), a heartbeat in that time left a replayed Core unheld. Its
    record came at the next hourly scan, or never.
- **Seeded clocks and that test**
  - That test reads only the writes of this process, so it holds only a clock this process wrote. A
    seeded clock is a persisted row that the scan read, because the scan is planned after the boot.
    If it lies past the stretch's last restated row, it is a fresh reading or a later hold's start.
  - Before (v1.188.1, sixth review), such a clock could be held. A Core was back fresh for 15 min
    after a 40 h hold and was dark again for 25 min at the restart. It was held from the hold's
    start and pushed as dark for 41 h.

**Readers that memoise.** Every move and restore advances the samples generation (`held_generation`)
in its own transaction. Both recorders read it (`samplesGeneration()`). Readers that keep results in
memory learn from it that rows have moved.

- **The worker's two memos:** The analytics worker keeps two memos that assume `samples` only grows:
  - the per-day energy integrals of closed days (`windowedEnergyWh`, chapter 7 section 1.3);
  - the 60-day equipment-health series (`eqQueryMulti`).
- **When the generation has moved**
  - Every report passes one point in the worker (`reports.ts` `buildReport`), which reads the
    samples generation first. If it has moved since the previous report, the worker clears both
    memos and every report cache (`resetWorkerSampleCaches`). In that case the worker also advances
    the flight generation, so a report still running on the moved rows writes no cache.
  - The samples generation is part of the key of a running report (the flight key).
  - Without this, the worker's first warm pass, seconds after the upgrade boot, memoised the
    incident's closed day with its held flows. The scan moved those rows only a minute later.

**Restoring.** `restoreHeldSamples(sn, start)` moves one span back unchanged and sets
`held_spans.restored_at_ms`. No later scan moves a restored span again, nor the rest of its hold.

- **Rest of a restored hold**
  - A stretch continues a restored span if it overlaps the span, or if its anchor is one of the
    span's rows. No metric of the device then changed since the span's start. Such a stretch is left
    in `samples`, whether or not it qualifies in that scan's window. The span's `end_ts` follows the
    stretch's last row.
  - A restore can be made while the device still restates its readings. It then holds to the end of
    the hold, however often the scan runs. A change of a reading ends the hold: the stretch from the
    change is a new hold.
  - A return reading ends it too, if it comes after a silence of more than an hour and another
    silence follows. As for any device, the stretch starts again from that reading. The reading lies
    after the restored end, so a later replay of the same readings is a new hold.
  - The restore's log line states this limit. Before the fifth review of v1.188.1 it promised the
    rest of the hold without the limit.
- **Before the fourth review** of v1.188.1, a stretch was matched on overlap alone, and a restore
  held for about four hours.
  - Once the 3 h re-read started after the restored end, each hourly scan's anchor was a restated
    row of the same hold.
  - The rest of that hold was then moved as a new span with a second `HELD SAMPLES` line. A boot
    scan after a stop left the same rows.
- **Restore during a scan**
  - A restore can land while a scan runs. The SQL below needs no restart, and a scan runs one step
    per timer tick. It may have read the device's spans before the SQL. So each move slice reads the
    device's restored spans again in its own transaction (`BEGIN IMMEDIATE`).
  - No other connection commits between that read and the move. A write lock held elsewhere fails
    that slice, which the next scan retries. A stretch that continues a span restored since the scan
    was planned is left in `samples` like any other.
  - Before (v1.188.1, sixth review), the scan moved the rest of the hold under the span that had
    just been marked restored. Those rows stayed in `held_samples` for good, under a span that no
    reader treats as held.
- **Gap record and clock:** The move may have changed two things that the restore now puts back
  (4.7). A per-device gap record that was re-dated to the span's start goes back to the start it was
  filed with. A gap clock that was set back into that span goes forward again.
- **Restoring in SQL**
  - In SQL, in one transaction: copy the span's rows (`sn = ? AND ts > start_ts AND ts <= end_ts`) from `held_samples`
    to `samples`, delete them from `held_samples`, set `restored_at_ms` on the span, and advance the samples generation
    with `UPDATE held_generation SET gen = gen + 1 WHERE id = 1`.
  - Without that last step the analytics worker's closed-day memos and report caches (above) keep serving the days
    without the restored rows until the next restart: the generation is the only signal that `samples` changed other
    than by appending.
- **Gap records after the SQL**
  - **Record re-dated from the span:** The next boot returns it to its filed start, if the device is
    still dark. The seed of that boot reads the row at that start again (4.7).
  - **Record filed at the span's start after the move:** That boot extends it, and it keeps its
    start.
  - In the second case the seed lies inside the record's window, or inside the restored span from
    its start. That span can run past the record's end (4.7). `telemetry-gaps.json` needs no edit.
- **Running hold after the SQL:** The SQL does not extend `end_ts` over the rest of a running hold.
  The next scan does (above).
- **Restored span in the sweep**
  - After a restore in SQL a device's gap clock can still be the span's start (4.7). Before the
    per-device sweep files a record from that start, it looks the span up (`restoredSpanFrom`). If
    the span was restored, the device is released.
  - Such a device gets the treatment of a restore instead: its clock moves to its last restated
    write, the hold ends, and a re-dated record is returned. So the add-on need not be restarted
    after the SQL.
  - Before (v1.188.1, fifth review), a Core could go on restating the restored readings, with every
    row in `samples`, and still be filed and pushed as dark 6 h after the span's start.
- **Span moved by another process**
  - That release works whichever process moved the span. A boot after the move seeds the span's
    start, the newest row then left in `samples`. Such a process has no hold and no clock of its own
    to give back.
  - The restore then moves the clock to the device's newest row back in `samples`. The next boot
    would seed the same row.
  - Before (v1.188.1, sixth review), the record was filed from the span's start 6 h after it. It
    read "no data for 372 min (09:00 → 15:12)" for a Core whose restored rows ran to 12:00.
  - The restore cannot move a clock if nothing of the span is back in `samples`. The record is then
    filed from where the clock is.
- **Night-ledger rows:** A night-ledger row may have been refused for the span's hours. The next
  sweep captures it again while its telemetry is retained (chapter 15, section 7).

#### 4.5 Retention

An hourly `setInterval` runs `DELETE FROM samples WHERE ts < now − RETAIN_MS`. Its timer is
`.unref()`'d.

- **The retention:** `RETAIN_MS` comes from the `RECORDER_RETENTION_DAYS` option (v1.51.0). The
  default is 30 days, clamped to [7, 3650]; v1.108.0 raised the cap from 730. A malformed value
  falls back to the default, so a typo in the configuration can never delete everything. The
  effective value is logged at startup.
- **Held rows:** The same sweep ages `held_samples` off at the same cutoff. `held_spans` rows are
  kept for the retention or 61 days, whichever is longer. That is past the night ledger's 60-day
  sweep.

#### 4.6 Lifetime accumulators — `rollupLifetime()`

The rollup runs every `LIFETIME_ROLLUP_INTERVAL_MS = 5 min`, the first time ~30 s after boot. There
are two kinds of lifetime keys:

1. **Watt-integrated keys** from `buildContributors(snap)`: `fleet_pv_wh`, `fleet_load_wh`,
   `fleet_grid_import_wh` (DPU `ac_in`), `fleet_grid_home_wh` (SHP2 `grid_home_w`), and per-circuit
   `circuit_<ch>_wh`.
   - For each key the rollup integrates each contributor's series over `[watermark, now]` and sums
     the Wh. It clamps negatives to 0 and calls `writeLifetime(key, prev.wh + addedWh, now)`.
   - It fetches the rows from `watermark − LIFETIME_ROLLUP_LOOKBACK_MS`, so that `integrateWh` gets
     the last sample before the window.
   - The first run seeds the watermark only 60 s back. That avoids integrating all history.
   - `LIFETIME_ROLLUP_LOOKBACK_MS = 10 min` (== `integrateWh` default `maxGapMs`).
   - Fleet PV and grid rollups count only the Cores that are members of the SHP2's pool (spare cores
     excluded).
   - **A dark home Core** has no reading of its own. The energy bridge meters it at its panel slot:
     see [chapter 7, path (c)](07-1-energy-accounting.md#22-the-two-accumulation-paths).
     - Its own `pv_total` / `ac_in` count only up to the instant its reading stopped.
     - The bridged PV and AC input of its slot are added to `fleet_pv_wh` / `fleet_grid_import_wh`.
     - Its bridged battery energy (`bridge_battery_charge_wh` / `_discharge_wh`) is added on top of
       the two battery totals. It is never folded into their floors, the stored values described
       under point 2.
   - **The battery's charge by source (v1.216.0):** After the watt loop,
     `fleet_battery_from_grid_wh` / `fleet_battery_from_solar_wh` split the battery's charge by
     source. They cover the windows the other keys just booked. Both rows are written in one
     transaction, and created at 0 on the first rollup with a panel
     ([chapter 7, "Battery Energy from Grid and from Solar"](07-1-energy-accounting.md#22b-battery-energy-from-grid-and-from-solar-v12160)).
2. **BMS coulomb-counter keys**: `fleet_battery_charge_wh` / `fleet_battery_discharge_wh`. Each is
   stored as monotone `max(BMS, persistedFloor)`. The stored value is called the floor.

   The old discharge≤charge clamp was **removed** in v0.45.0. Over an open window that ends below
   the baseline SoC, cumulative discharge legitimately exceeds charge. HA ingests the two as
   independent `total_increasing` sensors.

   **v1.96.0 — membership rollover.** A monotone floor is correct while the pool is stable. It is
   wrong the moment the pool's membership changes.

   - **When a Core leaves** the SHP2 source list, its packs drop out of the live sum. That sum can
     land far BELOW the pinned floor (measured ~904 kWh after the 2026-08-20 reconfiguration). Both
     counters then read FLAT, with no message, until the new pool climbs back over the old mark
     (estimated ~35 days).
   - **Re-seeding the floors:** When the source set changes, the floors now RE-SEED from the live
     sum. Since v1.188.1 they do so only once the change has held for
     `BMS_MEMBERSHIP_SUSTAINED_ROLLUPS` (3) rollups.
     - The change is found by a stored fingerprint of the source set. Since v1.193.0 the
       `bms_membership` row is read first; `/data/bms-membership.json` stands in only while there is
       no row. In v0.9.74 this was a one-time marker. A fingerprint works more than once, since
       membership can change again.
     - While the roster is stable, the floors still only rise. A device that is offline for a short
       time therefore re-seeds nothing.
   - **Since v1.193.0**
     - With v1.193.0 the floors re-seed, and the published counters continue from their last values.
       The difference is a basis shift (`lifetime_basis`), an amount added to the stored value when
       it is published. One transaction writes the shift, the floors and the accepted roster, the
       `bms_membership` row.
     - The file is written after the commit, for an older release. This release reads it only while
       there is no row.
     - Before, the counters themselves stepped down, and that was not honest. HA books a reading
       below 0.9 × the previous one as a meter reset and counts the whole new reading again. That
       was about 12,043 kWh of Battery Energy In by 2026-09-07. It books a step up as energy.
     - A Core that joins counts from the re-seed. The re-seed's negative shift absorbs the history
       of its packs: see
       [chapter 7, path (b)](07-1-energy-accounting.md#22-the-two-accumulation-paths).

   **v1.98.0 — the gap invariant.**

   - **Why the fingerprint fell short:** Repairing only on a fingerprint CHANGE was insufficient. v1.96.0 wrote the fingerprint on first observation without repairing. On every later boot the fingerprint therefore matched, and the repair branch was unreachable, with v1.97.0's first-run repair inside it. The freeze survived both releases.
   - **The direct check:** The gap between floor and live sum is therefore now checked DIRECTLY. The floor is re-seeded when it sits more than `BMS_RESEED_MIN_GAP_WH` (50 kWh) above the live sum for `BMS_RESEED_SUSTAINED_ROLLUPS` (2, ~10 min) consecutive rollups. This happens at most once per process.
   - **Why it is safe:** The gap must persist. A genuinely-offline device cannot open that gap, because its last-known Wh is carried in the live sum for exactly that reason (held-carry).
   - **Explicit membership changes:** The fingerprint path is kept for these. It re-seeds whatever the size of the gap. Since v1.188.1 it does so once the changed source set has held for `BMS_MEMBERSHIP_SUSTAINED_ROLLUPS` (3) consecutive rollups. Since v1.193.0 this re-seed too carries the published counters by a basis shift, so Home Assistant sees no step.

   **v1.103.0 — membership history (`membershipHistory.ts`).**

   - **Before v1.103.0:** Pool membership was resolved once from the live snapshot and applied to past windows. A query over a reconfiguration therefore booked one fleet's energy under another's roster.
     - `computeLocalPackRte` accumulated 77,218 Wh in against 92,676 Wh out. That is a round-trip ratio of 1.20, which is impossible. It came about because the two legs of a day were measured over different batteries.
   - **Record:** EVERY rollup now gives the connected-DPU set, with its time, to `recordMembership`. A repeated call with the same set adds no new entry. It records the STATE rather than the EVENT, and that is what makes the first entry appear on a stable plant. An empty fingerprint (panel unreadable) is never recorded.
   - **Verdicts:** `membershipVerdict(from,to)` returns `stable` / `changed` / **`unknown`**. A window that starts before the record is REFUSED, never assumed clean.
   - **Excluded and unknown windows:** The pack-DC RTE (round-trip efficiency) excludes non-`stable` days and reports `excludedDays`. `computeTotals` declares its `membershipBasis`. The limit: history cannot be reconstructed backwards, so windows before this release report `unknown`.
   - **Since v1.196.0**
     - Each entry also carries the panel slot each Core held (`slots`, `<panel SN>:<slot>` → Core, from `connectedSlotMap`). If the same Cores sit in other slots, the newest entry is updated in place, since membership did not change. An entry from before v1.196.0 gains its slot map on the first rollup after the update.
     - A fresh reading of every panel (`shp2ReadbackFresh`) stamps the newest entry `confirmedMs`, at most once an hour. A cloud-offline panel keeps its last projection. The record therefore cannot vouch for the time between an entry's last stamp and the next entry.
     - The forecast-skill hindcast reads this record to measure each past day on that day's Cores
       ([chapter 3](03-solar-forecast.md)).

**v1.96.0 — orphaned held rows.**

- **After packs are moved:** Held per-pack rows, the last known values of a pack, are keyed
  `(chassisSn, packSn)`. The carry gate, which decides whether a held row still counts, checked only
  the CHASSIS. After packs are physically moved, the old chassis therefore keeps rows for packs it
  no longer holds (five rows, ~937 kWh, after the same reconfiguration).
  - These rows are dormant only while that chassis is off-panel.
  - Re-wiring it would re-add all five in ONE 5-minute rollup, with no rate guard. That is ~520x the
    fleet's physical charge ceiling.
- **The guard:** A `packSn` observed in a DIFFERENT chassis in this snapshot proves the row is
  stale, so the row is never carried. The skip logs once per change.
- **When no source set is read**
  - The guard works only if the pack's new chassis is projected. So the member set must not fall
    back to "every row" when the panel reads no source set. On a boot with the cloud unreachable, or
    with the panel's quota failing, the panel has no projection until its first quota lands.
  - The empty set is the fallback for a plant with no panel. Before, it then carried those five
    rows: +938.8 kWh in and +965.9 kWh out on the first publish. Once the panel returned, a re-seed
    stepped the counters down again.
  - Now, with an accepted roster on file, the members are that roster while the panel reads no
    source set. The roster is in `bms-membership.json`, and since v1.193.0 in the `bms_membership`
    row.
- **Since v1.193.0**
  - With v1.193.0 the members are the accepted roster whatever the panel reads, until a change has
    held for `BMS_MEMBERSHIP_SUSTAINED_ROLLUPS` (3) rollups and is re-seeded. The rollup already
    read an empty set as no change.
  - Until then a Core that left stays in the sum. A Core that joined is not summed, by reads or
    rollups, until the re-seed counts it.
  - Before, every read summed the live set until the first rollup saw a change. A joining Core's
    packs therefore entered with their whole history since their baselines.

The read-only worker reproduces these totals from the persisted table only (`getLifetimeTotals`). It
reports `persistedWh` with `pendingWh = 0`. Since v1.193.0 `persistedWh` includes each key's basis
shift from `lifetime_basis`. The worker lags by at most one rollup interval, which is negligible
against a forever-accumulating total.

Every published counter passes the publish guard (`guardLifetimeEmit`, v1.193.0; [chapter 7, the publish guard](07-1-energy-accounting.md#24-the-published-counter-guard-guardlifetimeemit)):

- It never emits below the last value.
- It holds the last value through a dip of up to 5 kWh.
- After a larger dip it continues from the last value, with a basis shift and one WARN line.

A read integrates each panel series up to its newest reading only.

#### 4.7 Telemetry-gap detection

`record()` runs only on a `'change'`, so nothing runs when telemetry *stops*. The recorder therefore
keeps the time of the last HOME-device insert (spares excluded), the fleet clock. When writes resume
after a silence, it writes a durable marker, not synthetic samples, to `telemetry-gaps.json`. That
file is a bounded ring (`GAPS_MAX = 50`), and `/api/telemetry-gaps` serves it.

- **Stall in a running process:** the threshold is
  `GAP_THRESHOLD_MS = 3 × MAX_INTERVAL_MS = 15 min`.
- **Gap across a restart:** the floor is `RESTART_GAP_FLOOR_MS = MAX_INTERVAL_MS = 5 min` (one
  heartbeat). A restart that lost even one interval is real dark time.
- **Host without a real-time clock (RTC), such as a Raspberry Pi:** before NTP steps the clock, the
  boot clock can be behind the newest persisted sample. The boot check is then deferred and resolved
  while the process runs. It uses the monotonic `performance.now()` (`bootMonoMs`,
  `RESTART_GAP_SETTLE_MS = 10 min`).
- **Per-device silence (v1.150.0, seed reworked v1.154.0).** The fleet clock cannot see one dark
  device, because any surviving device resets it. Each device therefore has its own gap clock, the
  time of its last sample.
  - **Sweep:** Every home write runs a sweep over the devices. It records a gap for any SN silent
    past `PER_DEVICE_GAP_THRESHOLD_MS` (6 h), once per blackout (`perDeviceGapOpen`). The log line
    is `DEVICE TELEMETRY GAP`.
  - **Seed at boot**
    - The per-SN clocks are seeded from the database at boot, so a blackout that spans a restart is
      still seen. This works while the device's newest row is inside the retention (4.5). A device
      dark for longer has no row left to seed from, and is not considered again until it writes.
    - The seed is an exact index skip-scan: distinct SN → distinct metric → `MAX(ts)`. Every
      statement is an index SEARCH. The seed skips only the synthetic SNs; the sweep filters the
      bench spares against the live roster.
  - **Waiting for the first scan**
    - Where the held-sample scan runs (4.4), the sweep files or extends a record from a seeded clock
      only once the first scan has finished (`heldSamplesReady`). On the upgrade boot the seed is a
      held row, and the scan sets that clock back.
    - Before (v1.188.1, fifth review), a record filed earlier was dispatched about a minute after
      the boot. It had that row's start, and its duration was short by the whole hold. It went out
      under the id that the re-dating then kept, so the corrected figures were never pushed.
  - **Devices back during the scan**
    - A seeded device may write before the first scan has finished. The recorder then remembers it
      with the clock that this write ended (`returnedDuringScan`). If the scan moves the row that
      clock read, the remembered clock goes back to the span's start.
    - Once the scan has finished, the sweep judges the device as it would have at that write.
    - A record filed then ends at the write, since the device is back.
    - Before (v1.188.1, sixth review), the waiting sweep saw such a device only after the write had
      moved its clock on. A Core back during the first scan after a 40 h hold got no record and no
      warning.
  - **Dark time charged**
    - A device still on its seeded clock is charged only with dark time the add-on could observe
      (`seededDeviceDarkMs`). That is the time its last sample trails the fleet's newest before the
      outage, plus the monotonic time since this process's first home write.
    - Every fleet-dark window already in the gap ledger between those two samples is taken off. An
      intervening short boot therefore cannot charge a silent device with an earlier outage. The
      outage itself is the restart-spanning fleet gap, not every device's.
- **Held devices (v1.188.1).** With the freshness gate (4.3) a held device writes nothing. The
  per-device sweep therefore files a gap for a device that the EcoFlow cloud lists offline. Before,
  its restated rows reset its clock.
  - **Time a device is charged**
    - A device is charged only with time in which another home device could report.
    - For a device that has written in this process, `inProcessDeviceDarkMs` takes the time since
      its last sample less every fleet-dark window in it. These windows are the gap ledger's fleet
      records and the fleet silence that the current batch is ending. The fleet block files that
      silence only after the sweep.
    - The deduction is needed because, with the gate, a device is in a batch only once its own
      content lands. Quota and MQTT deltas arrive device by device. Measured as now − last, a
      fleet-wide outage of more than 6 h filed every device but the first to answer.
  - **After a fleet-wide hold:** The fleet gap of such a hold ends at the first FRESH home write.
    Each Core still held is filed 6 h after that reading, not 6 h after it went quiet. After the
    2026-10-14 outage that was 6 h after the panel's first fresh reading (04:16 → about 10:16).
  - **Start of the held span**
    - A Core still held at a restart is measured from the start of its held span, as a rule its last
      fresh sample. This applies once the scan has moved its held rows, or has read the newest of
      them as restatements of that stretch (4.4).
    - The same holds for a device whose held body was written in this process. When the scan moves
      the stretch that the row under its clock belongs to, the clock goes back to the span's start.
  - **Replayed bodies and late records**
    - A cached body can be replayed unchanged. The content-clock gate (4.3) holds such a Core once
      its content clock is more than 5 min old. In this process such a replay therefore writes its
      first minutes at most.
    - The held rows that the scan finds are those written before v1.188.1, as on the upgrade boot,
      and any that reach `samples` anyway. Rows can still get there while a marker that the gate
      reads moves and the recorded readings repeat.
    - With the clock left on the moved row, the sweep filed the record a hold late. The record
      started at the last held row, and its duration was short by the whole hold. No later move
      re-dated that record.
  - **Held from the span's start:** The device is then held from that start (`heldReplayFrom`). Its
    writes leave the clock there and its record open while they only restate the same readings. That
    means each metric equals its previous write, within `HELD_RETURN_GAP_MS` of it, which is the
    scanner's own rule. A replay still being written is therefore filed 6 h after the span's start,
    once.
  - **What ends the hold:**
    - A write in which a metric changes ends the hold and re-arms the sweep.
    - So does a write after more than an hour without one. This is a return, which the scan keeps as
      a reading until it has been restated for an hour.
    - So does a restore of the span (4.4), by SQL too. The sweep looks the span up before it files a
      record from its start.
  - **Metrics not yet written:** A metric with no write in this process yet is compared with the
    stretch's held value and its last restated row (`heldValues`, `heldThroughMs`). This is needed
    because the dedupe map is empty after a restart, and the boot scan holds a Core from its seeded
    clock. Before (v1.188.1, fifth review), such a metric was compared with nothing. The Core's
    first write after that scan then ended the hold, so the record came at the next hourly scan, or
    never.
  - **Before the fourth review (v1.188.1):** Each replayed write reset the clock and re-armed the
    sweep. Because the scan never moves a row younger than 15 min, the clock was always newer than
    any moved range. There was no warning while the replay lasted, and none at all when it ended
    with a fresh reading. When it ended in silence, the warning came a whole replay late.
  - **Fleet clock**
    - A write that only restates such a hold is not a home insert. It neither moves the fleet clock
      nor runs the sweeps.
    - When the move holds a device, the fleet clock goes back to the newest gap clock of any home
      device, but not before this process's first home write (`pullFleetClockBack`). A restore that
      moves a device's clock past the fleet clock moves the fleet clock forward again.
    - Every home device can be held at once: the panel behind its shadow latch, the Cores' held rows
      written with fresh clocks. No device is then filed. When a fresh home reading comes, the fleet
      gap is filed from the last fresh one.
    - Before (v1.188.1, sixth review), the replayed writes kept the fleet clock current and no fleet silence
      was seen. At 6 h each device then got a per-device warning saying that other home devices kept
      reporting.
- **One blackout, one record (v1.188.1).** A per-device record can have been filed from a held row,
  the seed before the scan moved it. This boot or an earlier version may have filed it. When that
  row is moved, the record is re-dated.
  - **The new start**
    - The record's start becomes the span's start, the newest row of the device left in `samples`.
      That row is its last fresh reading, or a restated row that a silence followed and that was too
      short to be a hold (4.4). The log names it as the newest row left in `samples`, and the next
      boot's seed reads it.
    - The start the record was filed with is kept as `alertStartMs`. It keys the record's alert id,
      so the push and digest dedupe hold (alerts chapter, section 2.3).
  - **Overlapping records**
    - The sweep also extends an overlapping record of the same device that starts later than the gap
      it measures, with the same re-dating. A boot finds such a record when the move happened in a
      process that did not re-date it.
    - When records were matched only on the exact start, the restart after the move filed a second
      record for every Core that was still dark. Each of these second records also had a new id:
      four more warnings pushed at once and `system_device_gap_count_24h` doubled.
    - A device that wrote since its record starts its next gap after that record's end. A second
      blackout is therefore a second record.
  - **After a restore**
    - A restore of the span (4.4) returns the record to the start it was filed with (`alertStartMs`,
      then dropped). If the move had set a gap clock back from a time in that span, the restore also
      returns the clock to that time. The earlier clock is remembered per device, and only the
      restore of the span it lies in uses it.
    - After a restore by SQL, a boot whose seed reads that start again does the same through the
      sweep. When the record was left re-dated, the next boot's seed matched neither the record's
      start nor its overlap. That boot filed a second record with the same alert id.
  - **Filed at the span's start**
    - A record filed at the span's start after the move is not re-dated by a restore. It has no
      `alertStartMs`, because it was filed from the set-back clock. This is the upgrade boot's path:
      the first sweep runs before the scan, but it files nothing from a seeded clock (see above).
    - The next boot's seed, the restored span's last row, lies inside the record's window. The sweep
      extends that record, and the record keeps the start it was filed with.
    - A device that wrote after a record's end starts its next gap past that end. Only rows moved
      back to `samples` can therefore put a seed inside a record.
    - Before (v1.188.1, fourth review), no rule matched such a seed. That boot filed a second record
      with a new id, so a second warning was pushed for the same darkness.
  - **Window of the record**
    - The record's window reaches to the end of a restored span that starts where the record does.
    - This is needed for the record of a replayed Core. It is filed 6 h into the replay, while the
      replay is still being written. The hourly scans then move the replay on past the record's end
      (its detection time).
    - After a restore, the next boot's seed is the replay's last row, past that end. Before
      (v1.188.1, sixth review), the boot filed a second record with a new id.
  - **Merging records**
    - Any other record of the device that starts at or after the span's start, up to the moved end,
      is the same darkness. It lies inside the re-dated record's window and is merged into it: it is
      dropped, and the re-dated record keeps its id.
    - Such a pair arises in three steps with no scan in between (scans off or failing, or an upgrade
      over such a pair):
      1. A first silence files a record at the last fresh reading.
      2. That reading is replayed.
      3. A second silence files a record from the last replayed row.
    - The scan joins the replay to the hold. Before (v1.188.1, fifth review), the second record was
      re-dated alone and took the first one's start. There were two alerts for one darkness, and
      `system_device_gap_count_24h` stood at 2.
- **Silences the gate explains (v1.188.1).** Each time the recorder evaluates the fleet, it keeps
  which home devices the gate held, and the time between the evaluations. It starts afresh at an
  evaluation with a recordable home reading: one that was written, or that the dedupe skipped. The
  dedupe skips only within one heartbeat of the last home write.
  - **What a fleet gap carries:** A fleet gap in a running process, or the silence after a boot, can
    carry the set of held devices. The field `held` has each SN and whether it was the panel's cloud
    shadow. It is carried only when the evaluations went on through the gap: none more than
    `RECORD_FRESH_MS` (3 min) apart, and the last that close to its end. The alert then names what
    was held instead of an MQTT/broker stall.
  - **Fresh but unmeasured devices:** Those evaluations can read a home device with fresh content
    and nothing measurable, such as an SHP2 body with no channel and no grid reading. If it was
    never held in the silence, it is carried beside the set (`unmeasured`). The alert then names it
    instead of saying that every home device it had a reading for was held.
  - **Replayed readings:** A device held from a moved span's start (`heldReplayFrom`), whose
    readings only restate that hold, is carried too. It is marked `replayed` (written, then moved by
    the scan), unless the gate held it in the silence. An evaluation with only such readings does
    not count as one with a recordable home reading.
  - **Before the gate:** A held projection was restated every 5 min, so a fleet gap meant that no
    change event reached the recorder at all. With the gate, a fleet gap is also filed when the
    panel is shadowed or stale for 15 min while no Core has a projection.
  - **The first version:** It took the set from every evaluation that wrote no home row. A panel
    reading that the dedupe skipped then added every held Core. A true stall minutes later, with no
    evaluation at all, was filed as held readings.
- **Clean-shutdown marker.** `close()` writes a marker when the add-on stops. A gap across a restart
  is graceful (a deploy, not a power loss) when that marker is no older than one heartbeat before
  the newest persisted home sample (`cleanShutdownWasGraceful`). If the recorder went on judging
  held devices after that sample, the time of its last judgement counts instead. An older marker, or
  none, is not graceful.
  - **Before v1.188.1:** The marker had to be within a heartbeat on either side, which assumed that
    the newest sample was always near the stop. With the gate, a deploy made while every home device
    was held finds its newest sample hours earlier.
- **Held-evaluation marker.** Behind the gate a hold writes nothing, so the newest home sample
  can predate the stop by the whole hold.
  - **When the marker is written:** When an evaluation has no recordable home reading and the
    gate held a home device in it, the recorder writes that evaluation's time to
    `/data/.held-evaluation`, at most once a minute.
  - **The restart probe** (the boot check) starts the dark window at the marker's time when that is
    later than the newest home sample. Up to that time the recorder was evaluating the held devices,
    as the restated rows of earlier releases showed.
  - **Example:** A crash 19 min into a panel quota stall with every Core dark is now a 70 s stop (no
    record) instead of "System outage — alarm was dark 20 min".
  - **With nothing reaching the recorder** (the internet down: no list, no MQTT), no evaluation
    runs. The window then starts at the newest home sample, as before. The marker is never deleted;
    an older one loses to a newer sample.
- **Boot phases.** `createRecorder` blocks the whole add-on while it runs: no HTTP listener, MQTT
  ingest, poll or alarm evaluation. It therefore ends with one log line on the monotonic clock:
  `open`, `schema+migrations`, `analyze`, `setup`, `seed`, `restart-probe`, `rest` and `total`.
  - `analyze` is the refresh of the planner statistics. Normally no `ANALYZE` runs at all; see
    **Planner statistics** above.
  - `index.ts` also logs the call's duration from outside, and the two should agree.

---

### 5. Aggregation — `aggregator.ts`

`integrateWh(points, sinceMs, untilMs, maxGapMs = 10 min)` is the shared trapezoidal integrator. It
is aware of gaps:

- It filters the points to `[sinceMs, untilMs]`. It also takes the last sample before `sinceMs` as a
  head-hold (the value held until the window starts), but **only if** the first in-window sample is
  within `maxGapMs` of it.
  - This condition (the v1.14.0 F9 fix) looks at the *real* gap between the samples, not at the
    distance to the window edge. A window boundary inside a real coverage loss over `maxGapMs`
    therefore cannot fabricate held-power Wh.
- It holds the last value to `untilMs` only if that value is within `maxGapMs`.
- It sums `avg(v[i], v[i-1]) × dt / 3_600_000` for each segment with `0 < dt ≤ maxGapMs`. It skips
  segments over `maxGapMs` and counts them as gap.
- It returns `{ wh, coverageMs, totalMs, gapMs, samples }`.

Callers widen their fetch by `INTEGRATE_HEAD_LOOKBACK_MS = 10 min`, so that the head segment can be
recovered. They then integrate the exact window.

- `computeTotals(store, recorder, sinceMs, untilMs, { bridged? })` returns `FleetEnergyTotals`: the
  fleet `pvWh`/`acOutWh`/`panelLoadWh`/`batteryNetWh` plus `coverage`/`pvCoverage`.
  - **Fleet membership:** Fleet PV/AC/battery rollups count **only SHP2-connected DPUs**
    (`shp2ConnectedDpuSns`). Spares get per-device metrics but are not in the fleet figures.
  - **Battery net:** It is the per-pack `in`/`out` (true battery flow), not `total_in/out`.
  - **With `bridged`** (`/api/summary/today` only): `bridge_ledger` (`Recorder.bridgeLedger`) holds
    the windows in which the energy bridge metered a home Core, and the energy booked for that Core.
    Over those windows the Core counts the booked energy in place of its own samples.
    `fleet.bridged` names that share (chapter 7, the energy bridge). With no bridged window in the
    range, the payload is the one without it.
- `circuitHistoryByDay(recorder, sn, ch, days, metric?)` returns kWh, peakW and coverage per day for
  one SHP2 circuit, including the in-progress today.

---

### 6. Threading model & the analytics worker

#### 6.1 Why a worker (`analyticsWorker.ts` header)

Heavy history scans of several seconds (7-day forecasts, degradation, etc.) used to run on the main
event loop. They intermittently starved the HTTP port and tripped the Supervisor watchdog into a
restart every ~40 min.

**Since v0.10.0** the recorder-backed reports are built on **one worker
thread** with its own read-only WAL connection. The main thread keeps the sole write
connection and runs none of those scans.

**Reads on the main thread:** It still reads SQLite itself in bounded pieces. Examples are the seeds
and the restart probe at boot (4.7), the lifetime rollup, the steps of the held-sample scan (4.4)
and the windows the night ledger is scored on.

- WAL allows one writer and many concurrent readers across connections. The worker's read connection
  therefore sees the writer's committed rows with no locking.
- `readRecorder.ts` is a faithful copy of `recorder.ts`'s read path (same SQL, same bucketing). Its
  read pragmas add `PRAGMA query_only = ON`.
  - Parity is maintained by convention, not by an automated test that compares the two modules.
  - `test/worker-offload.test.ts` pins `readRecorder`'s own read semantics: ts ordering, 60 s bucket
    averaging, `queryMulti` batching and `listMetrics`. It also pins that the write methods are
    stubbed no-ops.

#### 6.2 Worker message protocol

Messages **in**:
- `{kind:'snapshot', snapshot}`
- `{kind:'ownerFloor', pct}` (v1.119.0): the owner reserve floor that the runway model measures against.
- `{kind:'homeRoster', sns}` (v1.191.0): the last-known home roster that the bench-spare floor honours. With it the worker's spare answers match the main thread's.
- `{kind:'report', id, name, args}`: single-flighted by name + args since v1.186.0, so identical requests share one computation.
- `{kind:'query', id, …}` and `{kind:'listMetrics', id, sn}`

Messages **out**: `{kind:'ready'}`, `{kind:'log', message}`, `{kind:'result', id, ok, result|error}`.

The worker holds the latest `FleetSnapshot` and builds reports against
`ctx = {recorder, snapshot, log}`.

#### 6.3 Self-warm

The worker keeps the TTL caches of the reports hot. Every `WARM_INTERVAL_MS = 4 min` it recomputes
every report in `WARM_REPORTS`, all no-arg reports that the dashboard and HA hit on each poll. A
separate 500 ms poll starts the first pass once a device carries a projection. A pass is left out
while the one before it still runs, or while no device has a projection. The recomputing happens on
the worker, never on main, so an endpoint request returns the cached value over a ~1 ms IPC hop.

#### 6.4 Main-thread proxy (`analyticsClient.ts`)

`createAnalyticsClient(dbPath, log)` is a process-wide singleton via `initAnalyticsClient` /
`getAnalytics`. It spawns the worker via the `.mjs` bootstrap and matches each response to its
request by an incrementing `id`. Its other rules:

- **Timeout / retry**: `REQUEST_TIMEOUT_MS = 30_000`. A request that timed out is tried once more,
  unless the client is stopping. This rides out the warm-up of a cold worker at boot.
  - Since v1.187.20 a report can have its own budget in `REPORT_TIMEOUT_OVERRIDES_MS`
    (`reportTimeoutMs`). `chargeCurve` has 90 s, for its cold build after a start or a device-basis
    reset.
- **Respawn**: when the worker exits (`exit`), the client fails all in-flight requests, clears the
  caches, and respawns after `RESPAWN_DELAY_MS = 1_000`. On `ready` it sends again:
  - `lastSnapshot`
  - the owner reserve floor (`{kind:'ownerFloor'}`, v1.119.0). Without it, a respawned worker's
    runway model would read the device reserve instead.
  - the last home roster (`{kind:'homeRoster'}`).
- **First-snapshot gate (v1.186.0)**: a report request waits until the worker holds a
  snapshot with device projections. While no devices exist yet it waits up to
  `FIRST_SNAPSHOT_WAIT_MS = 5_000`, once per process, so a boot-time report is not
  computed against an empty fleet.
- **Snapshot throttle**: `store.on('change')` → `pushSnapshot()` sets a dirty flag. A
  `SNAPSHOT_PUSH_MS = 750` timer forwards the latest snapshot at most about once per 750 ms.
  Analytics is mostly historical and does not need every frame.
- **Coalesce + TTL cache** (`report()` only): concurrent identical calls collapse into one worker
  round-trip (`inflightReport`). A repeat within the TTL is served from a `structuredClone` of the
  cached value. The clone is needed because `alertMonitor` mutates `a.annunciate` on alert objects
  inside report results. No two consumers share a mutable ref.
  - Default TTL `ANALYTICS_REPORT_TTL_MS = 20_000`.
  - **Overrides for alarm-path and fast-moving reads:** `forecast`/`alarmForecast`/`runway` = 5 s,
    and `curtailmentAlerts`/`baselineAlerts`/`forecastAlerts` = 3 s. Coalescing does the heavy
    lifting here, and the TTL staleness stays well under one 20 s alert-eval interval.
  - **No TTL:** `circuitHistory`/`totals`/`backtest` = 0. Their answers vary with the arguments, so
    they are only coalesced and the keys cannot grow without bound. `/api/summary/today` and
    `/api/backtest/forecast` HTTP-cache their answers, `/api/circuit/history` does not.
  - **Cache key:** report name + canonicalised args. The keys are sorted, and numeric args are
    `Math.trunc`'d so that fractional `{days:7.1}` cannot grow the map.
  - `query()`/`listMetrics()` are **not** cached, because their args are unbounded (`untilMs≈now`).
    `/api/history` HTTP-caches instead.

---

### 7. The `lastUpdated` freshness contract

`devices[sn].lastUpdated` is the clock of the last **fresh telemetry**. The `Telemetry stale` alarm
keys on it (`alerts.ts`, `STALE_MS = 3 min`). Two hard rules keep it honest:

- A **failed** REST poll (`setDeviceError`) records `lastErrorAt` but does **not** bump
  `lastUpdated` (v0.97.0). Otherwise a recurring REST error with a frozen projection would reset the
  clock every ~60 s and defeat the stale safety-net.
- An **untranslatable** MQTT message (`setMqttMessage` with `translated == null`, e.g. every SHP2
  message) does **not** bump `lastUpdated`, because it carries no telemetry (v1.3.0). It does update
  `lastMqttAt` and the source, and it emits `'change'`.

Three calls advance `lastUpdated`:
- **`setDeviceQuota`** (a real REST refresh) and **`mergeDeviceQuota`** (a translated DPU MQTT
  delta). An empty REST payload is a no-op and advances nothing (v1.171.1).
- **`setDeviceOnline`** (an MQTT `/status` online/offline flip). It bumps the clock deliberately
  (v1.142.0), so that a brief status flip cannot raise a self-clearing stale alert.

`setDeviceOnline` never refreshes the projection. Control readbacks therefore key on `lastQuotaAtMs`
instead, which only `setDeviceQuota` sets.

---

### 8. How a `/api/<report>` request resolves

Using `/api/forecast` as the canonical example:

```
HTTP GET /api/forecast
  → index.ts route handler
      fc = await analytics.report('forecastCards')
      cached(req, reply, { ...fc, siteTimeZone: siteTimeZone() }, 60)
                              │
        analyticsClient.report('forecastCards', {})
          1) TTL fresh?  → return structuredClone(cachedValue)         [no worker]
          2) in-flight?  → await the coalesced promise, then clone
          3) miss        → request({kind:'report', name:'forecastCards', id})
                              worker.postMessage(...)
                                 │
                  analyticsWorker on('message', {kind:'report'})
                    buildReport('forecastCards', ctx, {})
                       reports.ts BUILDERS.forecastCards(ctx)
                         fc = getDayForecast(devicesOf(ctx), ctx.recorder, ctx.log)
                              reads samples via read-only recorder (readRecorder.ts)
                         alarm = alarmForecastParts(devices, recorder, fc)   [whose solar the alarms count]
                         = { ...alarm.forecast, panelSolar: alarm.panel ? null : panelSolarForCards(…) }
                                 │
                    postMessage({kind:'result', id, ok:true, result})
                              │
          cache RAW value under its TTL (20 s by default); resolve promise
      → cached(): sets Cache-Control: private, max-age=60 + ETag (sha1)
                  returns 304 if If-None-Match matches, else the body
```

The name of this route and the name of its report differ (v1.218.0):
- **`forecast`** is the day forecast that the planning readers read.
- **`alarmForecast`** is built on it. The alarms and the publishers read this one (v1.220.0).
- **`forecastCards`** is `alarmForecast` plus `panelSolar` ([chapter 3](03-solar-forecast.md)), for
  this route alone.

Two caching layers stack: the **HTTP** `cached()` helper (ETag + `max-age`, per browser tab) and the
**analyticsClient** TTL/coalesce layer (per process). Under them, each heavy report has its own
internal TTL cache of 5–30 min inside the worker.

The day forecast has its own cache (`dayForecastCache`, `analytics.ts`). It holds a complete
forecast for `FORECAST_DAY_TTL_MS` (30 min). A structurally incomplete one stays for
`INCOMPLETE_FORECAST_TTL_MS` (150 s, which an environment variable can override).

- **When an entry is written:** An entry is written while at least one Core is projected or the
  house panel is. A fleet with no projection at all caches nothing.
- **Start with every Core dark (v1.191.2):** A process can start while every home Core is dark in
  the EcoFlow cloud. It then builds a complete forecast on the panel's load and each connected
  Core's own recorded PV of the last 30 days, and caches it. Before, every report that read that
  forecast rebuilt it.
- **Panel's own solar:** Once that 30-day window holds no PV reading of any home Core, the entry
  says so (`pvForecastUnavailable`). `forecastCards` then adds the panel's own per-slot solar
  (v1.218.0).
  - `alarmForecast` counts that solar earlier, where its checks accept it. It does so already while
    a connected Core has not been read since the start, or has fewer PV hours on record than its
    slot (v1.220.0; [chapter 3](03-solar-forecast.md)).
- **Dark-Core basis**
  - The entry records the dark-Core basis it was built on. This is the list of connected home Cores
    with no projection whose recorded PV it re-adds (`homeRestoredSns`), the restored Cores. It also
    records whether a home Core's first reading was pending (`homeBasisPending`).
  - `dayForecastCacheUsable` serves the entry only while the projected home Cores (`solarModelSns`)
    and the restored Cores both match the current map.
  - It never serves an entry built with no pending Core to a map on which one is now pending.
  - Each restored Core's 30-day PV series is read once per build. The solar-forecast chapter
    describes the build.

Self-consumption is cached on the same dark-Core basis (v1.191.3):
- Its key records the house panel, `homeModelSns` and `homeRestoredSns`.
- While no Core is projected, an entry is written only when the panel lists restored Cores and none
  of them is pending (`homeBasisPending`).

Carbon and tariff are not cached while no Core is projected, as their `basisComplete` says. A carbon
rebuild then reads the cached self-consumption, and the tariff's hourly tally reads each hour's own
samples (`windowIntegrator`). The energy chapter has the rules.

#### Report registry (`reports.ts`)

`BUILDERS` is the single source of truth for what each report contains and what it depends on. Each
entry is a named async builder `(ctx, args) => result`.
- **Dependencies** are explicit. For example, `runway`, `clipping`, `forecastAlerts`,
  `multiDayForecast` and `probabilisticForecast` each first `await getDayForecast(...)` (`runway`
  and `forecastAlerts` through `alarmForecastOf`, v1.220.0). That call is cached internally, so the
  repeat calls are free.
- **Callers** pass the name to `analytics.report('<name>')`. Most of them are in `index.ts`. The
  three alert reports (`curtailmentAlerts`, `baselineAlerts`, `forecastAlerts`) are read by
  `alertMonitor.ts` alone.

**Arguments:** The reports with a `{days}` parameter default to 7 or 3 days: `roundTripEfficiency`,
`selfConsumption`, `carbon`, `tariff`, `forecastSkill` and `multiDayForecast`.
`circuitHistory`/`totals`/`backtest` take explicit args.

**Main-thread assemblers:** Pure assemblers that need no recorder intentionally stay on the **main**
thread and compose these reports there. They are `computeConfidenceSnapshot`, `computeRepairIssues`,
`computePackRiskScores`, `computeDispatchPlan` and `buildCalendarIcs`.

---

### 9. Outputs & their surfaces

#### 9.1 HTTP (Fastify, `index.ts`)

The server listens on `config.port` (default `8787`) and `config.host` (default `::`, dual-stack).
Node does not set `IPV6_V6ONLY`, so IPv4 works via mapped addresses. Dual-stack is required because
macOS resolves `.local` to IPv6. Notable endpoints:

| Endpoint | Source | Cache |
|---|---|---|
| `/api/snapshot` | `snapshotForClient()` | none |
| `/api/health` | The blind assessment (`assessBlind`) plus `pollHealth()`, `shp2ContentFrozenMs`, vitals and heartbeat. The answer is **HTTP 503** while the add-on cannot see telemetry (v1.69.0). | none |
| `/api/version`, `/api/panel-info` | trivial (`{version, builtAt, ref}`; write-auth hints) | none |
| `/api/history?sn&metric&since&until&bucket` | `analytics.query()` | 15 s |
| `/api/summary/today` | `analytics.report('totals', { …, bridged: true })` plus `dayEndMs` and `siteTimeZone`. A dark home Core counts what the energy bridge booked for it. The default `since` is the site's midnight. | 30 s |
| `/api/site` | `siteResponse()` (`site.ts`): the site zone and its source, the coordinates and their source, the currency, the PV array, the mains voltages and the web's solar assumptions. PV strings are given globally and per Core with a projection. A Core dark since before the last restart therefore has no entry there. A Core carries a `benchSpare` flag only while `BENCH_SPARE_SNS` is set. | 60 s |
| `/api/calendar.ics` | forecast + EV windows + active NWS alerts | `public, max-age=300` (5 min; HA's ics calendar honours it). This is an iCal feed to subscribe to: point a calendar client at it. |
| `/api/circuit/history?sn&(ch\|pair)&days` | `analytics.report('circuitHistory')` | none at any layer (identical calls in flight share one computation) |
| `/api/metrics?sn` | `analytics.listMetrics(sn)` | none |
| `/api/runway`, `/api/degradation`, … | `analytics.report(name)` | 60 s (runway 30 s) |
| `/api/forecast` | `analytics.report('forecastCards')`: the `alarmForecast` report plus `panelSolar`, as traced above. The route adds `siteTimeZone`, the zone its hours were computed in. | 60 s |
| `/api/ha-state` | composed multi-report | short |
| `/api/lifetime-energy`, `/api/telemetry-gaps`, `/api/debug/*` | recorder/store | varies |

`cached<T>()` computes a sha1 ETag over the JSON and sets `Cache-Control: private, max-age=N`. On an
`If-None-Match` hit it returns a `304` (via `reply.code(304).send()`).

#### 9.2 WebSocket `/ws`

On connect, the server sends the current `snapshotFrame()`. On every store `'change'` it sends
`{type:'snapshot', serverNowMs, data: snapshotForClient()}`, cached by frame sequence. The body is
serialized once per emit. `serverNowMs` is stamped at send time (v1.176.0), so the dashboard
measures data age on the server's clock.

- **Refresh without a change**
  - Some verdicts in the body depend on the time and are judged when the body is built. Since
    v1.217.0 a frame is therefore also rebuilt and sent to every open socket with no `'change'`.
    This happens when no frame has gone to them all for 30 s (`wsFrameCache.ts`, checked every 5 s).
  - A refresh can throw, because the build can write a `bridge_offline_*` row to the recorder's
    database. The error is then logged, and the next refresh falls due 30 s later.
- **Origin check and frame cap:** Cross-origin upgrades are rejected (`isAllowedOrigin`). A request
  with no Origin passes (same-origin, HA dashboards, curl). The socket is registered with
  permessage-deflate and a 64 KiB inbound frame cap.

#### 9.3 HA MQTT discovery (`mqttDiscovery.ts`)

The publisher is opt-in (`MQTT_DISCOVERY_ENABLED=1` + `MQTT_DISCOVERY_HOST`). It connects to the HA
broker with MQTT protocol **v5** and a last-will message (LWT) on the availability topic.
`MQTT_DISCOVERY_PORT` defaults to 1883 and `MQTT_DISCOVERY_PREFIX` to `homeassistant`.

- **What it publishes:**
  - Retained discovery configs. A one-time cleanup of legacy configs is guarded by a `/data` dedup
    flag.
  - A single big JSON state payload to `ecoflow_panel/state` every `PUBLISH_INTERVAL_MS = 30 s`, via
    `publishState()` → `buildState(snap)`. It reuses the same analytics reports as the HTTP layer.
- **Expiry:** Live-measurement sensors carry `expire_after: 120` s (`EXPIRE_AFTER_S`). A stalled
  publisher therefore turns them unavailable instead of leaving a frozen value. `total_increasing`
  and `total` energy sensors carry no expiry. The night-charge sensors carry ~25 h
  (`NIGHT_CHARGE_EXPIRE_AFTER_S`).
- **Late reports:** The publisher waits `STATE_REPORT_WAIT_MS = 5 s` for each report. For a late one
  it publishes the last good value for no longer than `EXPIRE_AFTER_S`, then null (v1.186.0).

#### 9.4 SSH TUI

`startSshServer` listens on `config.ssh.port` (default `2323`), host `::`. The host key comes from
`config.ssh.hostKeyPath` (`loadOrCreateHostKey`), and its fingerprint is on the startup line.

- **Off by default:** The add-on ships `SSH_ENABLED: false`, which the runner bridges to `0`, so the
  SSH transport is **off by default**. In bare env (run outside the add-on) it is enabled unless
  `SSH_ENABLED=0`. The `TELNET_ENABLED` / `TELNET_PORT` aliases were removed in v1.191.6.
- **Browser console:** The same Plant Operator console is always served in a browser at `/console` on the web port
  (xterm.js over `/console/ws`), independent of the SSH toggle.
- **Logins:** SSH logins are password only, against `TUI_USERNAME` / `TUI_PASSWORD`. They are all
  refused until a password is set; from then on the browser console shows its login card.
- **Failed logins:** Each connection allows `AUTH_MAX_ATTEMPTS` = 3 attempts. Both transports also
  spend one failure budget per source address: `AUTH_THROTTLE_MAX_FAILURES` = 10 per
  `AUTH_THROTTLE_WINDOW_MS` = 10 min. Once it is spent, that address alone is refused. A successful
  login clears the budget.
- **Connection limits:** The TCP side is a plain `net` server that hands each socket to ssh2.
  - `MAX_SSH_CONNS` = 16 and `MAX_SSH_CONNS_PER_IP` = 4.
  - The login grace is 2 min (`SSH_AUTH_GRACE_MS`). A connection that receives nothing for 5 min is
    closed, and TCP keep-alive is on.
  - One terminal per connection; exec, sftp and port forwarding are refused.

#### 9.5 Web UI

`@fastify/static` serves the built React bundle at `/` with SPA fallback (`WEB_DIST_PATH`), beside
the SSH TUI. In dev, Vite is the front-end and proxies `/api` + `/ws` back to this process.

---

### 10. Configuration reference (`config.ts` + env)

`config.ts` holds the option table, `OPTIONS` (v1.191.0). It has a row for every `config.yaml`
option: 83 with a default and 40 schema-only, 123 in all. It also has rows for the environment knobs
and deployment constants moved to it. Each row carries the parse rule that its reader applies. The
four truthiness conventions, the blank and `null` rules and the clamps are kept per key.

- **How a value is read:** `option(name)` reads a value through its row. A knob with no row
  (`POLL_INTERVAL_MS`, `ANALYTICS_REPORT_TTL_MS`) is read by the module that uses it.
- **Schema-only keys** have no default, and the run script exports such a key only when it is set.
  An unset key leaves the variable absent, and the code takes the path it took before the key
  existed.
- **Where the lists are:** The full option list is in [the option reference](../guide/options.md).
  The table below lists the `config` object's fields and the knobs this chapter uses.

| Key | Env var | Default | Purpose |
|---|---|---|---|
| `accessKey` | `ECOFLOW_ACCESS_KEY` | *(required, lazy)* | EcoFlow OpenAPI access key |
| `secretKey` | `ECOFLOW_SECRET_KEY` | *(required, lazy)* | EcoFlow OpenAPI secret key |
| `apiHost` | `ECOFLOW_API_HOST` | `https://api-a.ecoflow.com` | REST/MQTT sign base |
| `port` | `PORT` | `8787` | HTTP listen port |
| `host` | `HOST` | `::` | HTTP bind (dual-stack) |
| `dbPath` | `DB_PATH` | `/data/ecoflow.db` (container) | SQLite WAL DB |
| `logLevel` | `LOG_LEVEL` | `info` | Pino level. `debug`/`trace` add the periodic poll-duration summary (every `POLL_SUMMARY_EVERY` polls) and the recorder's sample-count heartbeat. |
| `forecastLat` | `FORECAST_LAT` | `33.4484` | Solar forecast latitude. The default is a placeholder (Phoenix, the reference plant's city). |
| `forecastLon` | `FORECAST_LON` | `-112.074` | Solar forecast longitude |
| `ssh.enabled` | `SSH_ENABLED` | bare env: `true` (unless `0`); add-on option default `false` (bridged to `0`) | SSH transport on/off (the `/console` browser terminal is always served) |
| `ssh.host` | `SSH_HOST` | `::` | TUI bind |
| `ssh.port` | `SSH_PORT` | `2323` | TUI port |
| `ssh.hostKeyPath` | `SSH_HOST_KEY` | `/data/ssh_host_ed25519_key` | ed25519 host key, generated on first start |
| `retentionDays` | `RECORDER_RETENTION_DAYS` | `30` (clamped [7, 3650]) | `samples` retention (4.5), read at call time |
| `dataRoot` / `dataFile(name, override)` | `DB_PATH` | the directory beside the database | Where the state files live; a `*_PATH` override wins |
| `siteTimeZone()` (`siteTime.ts`) | `SITE_TIMEZONE`, else `TZ` | `America/Phoenix` (`DEFAULT_SITE_TIME_ZONE`) | The site clock (section 12) |
| — | `POLL_INTERVAL_MS` | `60_000` | REST poll cadence |
| — | `ANALYTICS_REPORT_TTL_MS` | `20_000` | Default report cache TTL (main thread) |
| — | `SNAPSHOT_INCLUDE_RAW` | `0` | Attach raw quota to snapshots (debug) |
| — | `MQTT_BOOT_GRACE_ATTEMPTS` | `5` | MQTT retries treated as benign at warn |
| — | `MQTT_DISCOVERY_ENABLED` / `_HOST` / `_PORT` / `_USER` / `_PASS` / `_PREFIX` | off / — / `1883` / — / — / `homeassistant` | HA discovery target |
| — | `BUILD_VERSION` / `BUILD_DATE` / `BUILD_REF` | `dev`/null/null | Version stamp for `/api/version` |
| — | `ECOFLOW_TRACE_SN` | — | Env-gated MQTT topic/payload trace for one SN |
| — | `BMS_REBASELINE_SUSPECT_ROLLUPS` | `3` | Rollups before a BMS reconnect re-baseline is trusted |
| — | `BMS_RESEED_MIN_GAP_WH` (add-on option) / `BMS_RESEED_SUSTAINED_ROLLUPS` | `50_000` / `2` | A BMS-counter floor this far above the live sum, for this many rollups, re-seeds (§4.6). The published counters continue across it (a basis shift, v1.193.0). |
| — | `BACKUP_POOL_GRACE_HOLD_MS` | `180_000` | SHP2 backup-pool grace hold (§3.3) |
| — | `POLL_SUMMARY_EVERY` | `30` | Polls per debug-level poll-duration summary (§3.1) |

**Secret handling**: `config.accessKey`/`secretKey` are lazy getters. They throw
`Missing required env var: …` on **first access**, not at import. Tests and scripts that never call
the EcoFlow API can therefore import `config.ts` safely.

---

### 11. Edge cases & guards (cross-cutting)

- **Honest-null over fabrication**:
  - `extract()` skips non-finite values.
  - The head-hold guard (section 5) prevents fabricating held-power Wh across gaps that a window
    boundary chops.
  - The read worker reports the persisted lifetime only (no phantom `pendingWh`).
- **Two grid quantities** are distinct series and not interchangeable:
  - `fleet_grid_import_wh` is the grid energy that charges DPUs (DPU `ac_in`). For a dark home Core
    it is the AC input that the panel meters at its slot.
  - `fleet_grid_home_wh` is the grid energy that serves home loads directly (SHP2 `grid_home_w`).
- **Spare-Core exclusion**: fleet rollups (`computeTotals`, `buildContributors`) count only
  SHP2-connected DPUs. Spares are recorded per device but never dilute fleet PV/coverage/energy.
- **Worker respawn is transparent**: in-flight requests fail fast, so callers don't hang on a dead
  worker. Caches clear, `lastSnapshot` is pushed again on `ready`, and the first post-respawn report
  recomputes fresh.
- **Frame de-dup correctness**: the shared WS frame is keyed by `frameSeq`, a counter. It is not
  keyed by `generatedAt`, a millisecond timestamp that can collide under bursts.
- **Immutability contract**: `mergeDeviceQuota` mutates the raw map **in place**, which saves
  garbage collection (GC) on ~1 Hz deltas. No consumer may retain a raw-map reference across merges.
  The mutation is safe because:
  - `partial` is always fresh, and MQTT reads `getRaw()` before the merge.
  - The projection is rebuilt, and the WS frame is re-stringified per `frameSeq`.
  - The worker gets a `structuredClone` via `postMessage`.

---

### 12. The site clock (`siteTime.ts`)

Every local calendar date, hour, weekday and clock text the add-on computes is in one IANA zone, the
site zone (v1.191.0). Before, three sources disagreed: the host's clock, the literal
`America/Phoenix` and fixed UTC−7 arithmetic. They agreed only on a host whose zone was the
reference plant's.

- **Resolution.** `resolveSiteTimeZone` runs once, when `siteTime.ts` loads. The zone is never
  switched while the process runs. The first source that the runtime resolves wins:
  1. `SITE_TIMEZONE`.
  2. `TZ`, the container's zone, which the Supervisor sets to Home Assistant's. A leading `:` is
     accepted.
  3. `DEFAULT_SITE_TIME_ZONE` (`America/Phoenix`, the only copy of that literal in `server/src`).
  - **Refused names:** `checkTimeZone` refuses three kinds of name:
    - a name `Intl` does not know
    - a name the runtime answers with UTC because its zone data lacks it
    - a zone it cannot format numeric parts in.
  - **After a refusal:** The refused value is recorded (`siteTimeZoneResolution().rejected`) and
    raised as a repair issue, and the next source is tried. It never becomes UTC silently.
  - **Legacy names:** Links of the legacy zone (`US/Arizona`, `MST`, any letter case) read as
    `America/Phoenix` (`LEGACY_ZONE_LINKS`).
- **Both threads.** The module resolves from the environment alone. The analytics worker therefore
  computes the same zone as the main thread with no message between them. The module logs nothing;
  the main thread logs `site time zone <zone> (source: <source>)` at boot.
  - **Comparison with Home Assistant:** `siteTimeHa.ts` reads the `time_zone` of Home Assistant's
    `/core/api/config` in the background after boot. A different zone raises a warning and a repair
    issue. The add-on keeps the zone it booted with until it restarts.
- **Helpers.**
  - **Pure functions with a zone parameter:** `zonedWallParts`, `zonedWallTimeMs`,
    `zonedDayStartMs`, `zoneOffsetMs`. `zonedWallTimeMs` returns the first occurrence of a repeated
    fall-back time, and the first instant after a spring-forward gap.
  - **Their forms for the site zone:** `siteYmd`, `siteHour`, `siteDow`, `siteMinuteOfDay`,
    `siteDayStartMs`, `siteDayStartOf`, `siteNextDayStartOf`, `siteShiftDaysMs`, `siteNoonIso` (for
    the statistics import) and the `fmtSite…` text forms.
  - **Formatters:** Every formatter is an `en-US` `formatToParts`. Spanish weekday names come from a
    fixed map (`WEEKDAY_ES`), never from an `es` locale.
- **Readers.** These parts read the site clock:
  - the tariff periods and the MPC tariff vector
  - the night-charge window, its evening notice and its schedule
  - quiet hours and the morning digest
  - the daily totals and day starts (`startOfLocalDayMs`)
  - the Home Assistant statistics import
  - the telemetry-gap and outage alert times
  - the console's stamps and its two 1 Hz divider clocks.
- **The web.** The browser never formats a site time in its own zone. The server reports the zone as
  `siteTimeZone` on `/api/site`, `/api/summary/today`, `/api/forecast` and
  `/api/night-charge/status`. `web/src/siteTime.ts` formats in that zone. A card with no zone shows
  no time rather than the browser's.

In `America/Phoenix` the site clock equals the former fixed-offset arithmetic at every instant. An
install in that zone with `SITE_TIMEZONE` unset therefore computes what it did before.

---

