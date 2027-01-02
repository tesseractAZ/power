## 8. Alerts, Anomaly Detection, Incidents & Learning Loop

This is the complete reference for the ecoflow-panel alerting subsystem: how conditions become alerts, how learned/anomaly alerts are derived, how the monitor turns the per-tick alert list into notifications, incidents, and telemetry, and how operator feedback feeds a learning loop. Everything below is drawn from the actual source in `server/src/` — real function names, constants, thresholds, endpoint paths, and env keys.

The architecture is a pipeline:

```
                            ┌── computeAlerts()        (threshold, alerts.ts)
                            ├── computeLearnedAlerts() (peer-comparison)
                            ├── computeBaselineAlerts()(self-baseline)      ─┐  analytics.ts
                            ├── computeForecastAlerts()(degradation/runtime) │
snapshot.devices ─► evaluateInner() (alertMonitor.ts) ├── forecastDayAlerts()   (solar/load)          ─┘
                            ├── outageAlerts()         (data-gap events)
                            ├── broadcastHealthAlert() (audible self-alert)
                            └── rateFloorAlerts()      (msg-rate collapse)
                                       │
                                       ├─► store.setAlerts()   → snapshot.alerts → /api/snapshot, WS
                                       ├─► buildIncidents()     → /api/incidents
                                       ├─► rising/falling edges → notify.ts (HA drawer + mobile_app push) + digest
                                       ├─► telemetry rollups     → /api/alert-telemetry (drives auto-silence)
                                       ├─► featureSnapshot capture → learning loop
                                       └─► cleared log            → /api/alerts/history
```

Two independent identity concepts run throughout and must not be confused:

- **`alert.id`** — the stable per-subject key, e.g. `soc-low-<SN>-<packNum>`, `dpu-err-<SN>`, `peer-temp-<SN>-<pack>`. It is the notification dedup key and the cleared-history key.
- **`familyOf(alert.id)`** (`alertOutcomes.ts`) — the rollup key that strips device serials and trailing pack numbers, e.g. `soc-low`, `vdiff-crit`, `temp-cell`. Auto-silencing and outcome precision are keyed by **family** so a condition spread across 5 packs aggregates as one statistical unit.

---

### 1. The `Alert` type and priority taxonomy

#### The `Alert` shape (`alerts.ts`)

```ts
interface Alert {
  id: string;
  severity: 'critical' | 'warning' | 'info';
  category: 'Battery' | 'Solar' | 'Thermal' | 'SHP2' | 'Grid' | 'Connectivity';
  device: string;
  title: string;
  detail: string;
  source?: 'threshold' | 'learned';       // default 'threshold'; 'learned' = anomaly/forecast engine
  priority?: 'critical' | 'high' | 'medium' | 'low';  // explicit ISA tier (wins over the heuristic)
  coreNum?: number | null;                // subject identity: Core (DPU) number — topology.coreNumber: from the
                                          //   Core's name, else its panel slot when it has no name of its own (v1.191.0)
  packNum?: number | null;                // subject identity: pack number
  facts?: AlertFact[];                    // { label, value } statistical breakdown
  fault?: string;                         // v1.64.0 sub-identity: WHICH fault, when one id spans many
  sourceSn?: string;                      // v1.78.0 serial whose telemetry proves the condition (falling-edge evidence gate)
  sourcePackSn?: string;                  // v1.102.0 BMS-reported pack serial on pack-scoped alerts
  annunciate?: boolean;                   // false = VISIBLE but never chime/push/raise-condition
  audible?: boolean;                      // v1.187.0 false = card + push, never raises or voices the broadcast condition
  voiceSeverity?: 'warning';              // v1.221.0 the severity the voice goes by, where the card is louder (reserve-alarm-blind, critical on the Cores' word alone)
  mutedBy?: VdiffCritMuteReason;          // v1.187.0 the bounded cell-spread mute holding a vdiff-crit this tick ('balancing' | 'end-of-charge' | 'charging' | v1.195.0 'low-charge')
  muteReason?: string;                    // v1.187.0 why annunciate is false, in words (diagnostic only)
  shelvedUntilMs?: number;                // v1.197.0 a maintenance window holds it: the window's end (read by the all-clear gate)
  pushInQuietHours?: boolean;             // v1.208.0 pushed at once inside the notify quiet hours, at any severity (shp2-pool-out only)
  spokenDetail?: string;                  // v1.208.0 what the voice reads after the title, in place of the cut of `detail` (shp2-pool-out; since v1.219.0 temp-slot-; reserve-alarm-blind, since v1.222.0 in every state; since v1.230.0 shp2-src-err-)
  spokenTitleEs?: string;                 // v1.222.0 the title of the Spanish pass (reserve-alarm-blind; since v1.223.0 also dpu-err-, telemetry-blind, shp2-multi-panel, storm-, shp2-near-reserve-<SN>)
  spokenDetailEs?: string;                // v1.222.0 what the Spanish pass reads after it, in place of the English spokenDetail or detail
  codeUnread?: true;                      // v1.225.0 its code is no longer sent: the voice names others first
  oldNews?: true; saidBefore?: true;      // the voice's own marks, never published (chapter 10)
}
```

Three fields carry most of the subtlety:

- **`fault`** (v1.64.0) — a short, **stable**, machine-readable discriminator for *which*
  fault this is, set only where the `id` is deliberately reused across materially
  different faults.
  - **Ids that stay constant:** `dpu-err-<sn>` is emitted for **every** value of
    `sysErrCode` (the id is held constant so a standing fault does not re-raise on
    upgrade), and `shp2-src-err-<slot>` likewise — with a title that never varies
    at all. Both set `fault: err<code>`.
  - **In the red replay gate:** `redReplayGate.alertFingerprint` folds `id + title +
    fault` into the identity the post-restart red replay gate compares, so a code
    change is a *different fault* and always announces.
  - **What it must not carry:** ★ It must never carry a live measurement (watts,
    mV, percent, temperature) or a timestamp: a value that drifts every tick makes
    every fingerprint unique and silently turns that gate into a no-op. Omit it
    when the id already names exactly one fault.
- **`annunciate: false`** — the annunciation gate (v0.16.4). The condition still renders in `snapshot.alerts` (never hide an active alarm), but it must never produce an audible broadcast, a push, or raise the broadcast condition level. Used for expected steady states (a designated bench spare offline). Both annunciation channels honour it: `broadcast.conditionFromAlerts` (audible) and the monitor's rising-edge router (push/digest).
- **`priority`** — explicit ISA-18.2 tier. When present, `priorityOf()` reads it FIRST and skips the severity+source heuristic. Lets a *real* measured threshold crossing reach ISA Medium without faking `source='learned'` (which would misroute it to the Predictive page).

#### ISA-18.2 / IEC 62682 priority derivation (`alertPriority.ts`)

`priorityOf(alert)` is the single source of truth:

```
if alert.priority present          → use it verbatim
else if severity === 'critical'    → 'critical'  (P1)
else if severity === 'warning'     → source === 'learned' ? 'medium' (P3) : 'high' (P2)
else                               → 'low'        (P4)
```

| Priority | ISA | rank | colorToken | rung | klaxon asset | Meaning |
|----------|-----|------|-----------|------|--------------|---------|
| critical | P1  | 0 | bad  | `critical` | `red-alert.wav`               | Immediate action to protect people/battery/plant |
| high     | P2  | 1 | high | `high`     | `powerplant-red-alert.wav`    | Protective hardware limit crossed; prompt action |
| medium   | P3  | 2 | warn | `medium`   | `yellow-alert.wav`            | Learned/statistical anomaly; investigate |
| low      | P4  | 3 | info | `low`      | `powerplant-yellow-alert.wav` | Advisory / situational awareness |
| —        | —   | — | ok   | `clear`    | `all-clear.wav`               | Recovery — not a priority; see `AlarmRung` below |

The High-vs-Medium split on `source` is itself ISA logic: a deterministic threshold breach is more certain and more actionable than a learned deviation. `notifyBracketPriority(alert, effectiveSeverity)` computes the `[Medium]`-style title bracket, honouring the explicit priority UNLESS auto-tune demoted the severity for this send (then the demoted severity drives the bracket → `[Low]`). The web app mirrors this file at `web/src/alertPriority.ts` and the two must stay in lockstep.

**`AlarmRung` (v1.59.0) — the audible vocabulary.** `type AlarmRung = AlarmPriority | 'clear'`. Each of the four priorities now carries its **own** tone, plus a fifth rung for recovery. Before v1.59.0 the audible path collapsed to three levels (`red`/`yellow`/`green`) via `klaxonLevelForPriority()`, so P1 and P2 were audibly identical, as were P3 and P4.

`clear` is deliberately **NOT** a member of `AlarmPriority`, for three independent reasons:

1. `ALARM_PRIORITY_ORDER` drives **retained** MQTT discovery (`mqttDiscovery.ts`). A fifth member mints `switch.ecoflow_alarms_clear_p5` permanently, and there is no reaper for retained discovery topics.
2. `ALARM_PRIORITY_META` requires an `isa` string and the builder calls `.toLowerCase()` on it; a recovery has no ISA tier.
3. `priorityOf()` structurally cannot return it — nothing classifies an alert as "cleared"; clearing is the *absence* of raised alerts.

`klaxonLevelForPriority()` survives, but ONLY for legacy bookkeeping (`lastLevel`, cooldown/status reporting). It no longer selects a tone — every `resolveChime()` / `renderAnnouncement()` call site takes the rung. Do not reintroduce it on the audio path.

---

### 2. Threshold alerts — `computeAlerts()` (`alerts.ts`)

**WHAT.** The static-rule engine and the single source of truth for `snapshot.alerts`. Given the device map (plus optional connectivity and grid context) it returns a sorted `Alert[]`. The web UI renders this; the monitor uses the same output to decide what to push.

**Signature:** `computeAlerts(devices, connectivity?, grid?, poolGrid?)`. `poolGrid?: (panelSn) => verdict` (v1.185.0) is passed only on a multi-panel plant; each pool's reserve alarms then read their own panel's verdict (`livePoolGridBackstop`) instead of the plant `grid`.

- `grid?: { present?, backstopping, reason?, importLive?, okUndisputed? }` — when the grid backstops the home, at/near-reserve conditions merely transfer to mains: at the reserve critical→warning (info while the night-charge plan holds it raised), near it warning→info. Omitted ⇒ treated as off-grid (safe default).
- `connectivity?: ConnectivityContext` — carries last `/device/list` attempt/success timestamps, per-device MQTT last-seen/count, and several debounce-onset maps read from the snapshot store (`backupPoolUnknownSinceMs`, `dpuErrOnsetBySn`, `shp2SrcErrOnsetBySlot`).

#### 2.1 Constants and temperature bands

Temperature bands (`TempBand = { infoF, warnF, critF? }`, one band per physically-distinct sensor; exported so the TUI colours readings against the same lines):

| Band | infoF | warnF | critF |
|------|-------|-------|-------|
| `CELL_TEMP` | 104 | 113 | 131 |
| `MOS_TEMP` | 104 | 131 | 149 |
| `BOARD_TEMP` | 113 | 140 | 158 |
| `SHUNT_TEMP` | 113 | 140 | — |
| `MPPT_TEMP` | 131 | 149 | 167 |
| `CELL_TEMP_COLD_F` | — | — | ≤ 41 °F fires a cold-charge-derate warning |

`classifyTemp()` converts °C→°F (`cToF = c*1.8+32`) and returns the highest band crossed. `tempAlert()` builds the alert with verb (`overheating`/`running hot`/`getting warm`).

Panel slot temperature lines (`panelSlotTemp.ts`, `PANEL_SLOT_TEMP_LINES_C`): the alarm on the one temperature a panel reports for each connected slot (`emsBatTemp`, whole °C), for a battery whose own cell temperatures are not current (`temp-slot-`, below).

- **How the offset was measured**
  - Each line is the `CELL_TEMP` line of the same level less `PANEL_SLOT_TEMP_OFFSET_C` (8 °C): while the Cores reported their own cells, the hottest cell of all the Cores read typically 3–5 °C above a slot's panel reading, and 6–8 °C at the 99.9th percentile (July to October 2026).
  - The hottest cell of the Core in the slot itself read typically 3 °C above it, never less than 1 °C and never more than 5 °C (23 August to 15 October 2026: 45 255 five-minute means over three slots, those in which all five packs were recorded).
- **Rounding:** The reading is rounded to whole °C before it is classified, and °F is shown from the rounded °C.

| Level | Panel reading | Shown as | Raised on |
|-------|---------------|----------|-----------|
| info | ≥ 32 °C | 90 °F | one counted reading |
| warning | ≥ 37 °C | 99 °F | two counted readings in a row |
| critical | ≥ 47 °C | 117 °F | two counted readings in a row |

Battery/voltage/health thresholds:

| Constant | Value | Purpose |
|----------|-------|---------|
| `VOL_DIFF_WARN_MV` | 20 | vdiff warning HOLD floor (hysteresis low side) |
| `VOL_DIFF_WARN_RISE_MV` | 24 | vdiff warning FIRE line (rise-side hysteresis) |
| `VOL_DIFF_CRIT_MV` | 50 | cell-imbalance critical (off-plateau) |
| `VOL_DIFF_PLATEAU_SOC_PCT` | 85 (`VOL_DIFF_PLATEAU_SOC_PCT` env) | above this SoC, relax the crit; the knee session (`graceFromMs`) and its rest run at or above it, and a reading below it ends the session (v1.187.2) |
| `VOL_DIFF_PLATEAU_CRIT_MV` | 90 (`VOL_DIFF_PLATEAU_CRIT_MV` env) | relaxed crit on the LFP top-of-charge plateau |
| `VOL_DIFF_PLATEAU_QUIET_SOC_PCT` | 95 (env) | top-of-charge line: gates the vdiff-crit end-of-charge / charging graces. |
| `VOL_DIFF_KNEE_HARD_MV` | 150 | unconditional ceiling on every cell-spread mute (fixed, not env) |
| `VOL_DIFF_LOW_KNEE_PEER_PTS` | 10 | v1.195.0: a pack this many SoC points or more below its siblings' median is stranded, never the low-charge knee (fixed, not env) |
| `VOL_DIFF_LOW_KNEE_SOC_PCT` | 15 | v1.195.0: the pack's own SoC at or below which a critical spread may be the low-charge knee (fixed, not env) |
| `VDIFF_KNEE_RELAX_MS` | 5 min | end-of-charge relaxation window after the last top-of-charge balancing; also the longest charge input alone holds a critical at the top of charge, from the session's first crossing (`graceFromMs`) |
| `VDIFF_KNEE_MAX_MUTE_MS` | 20 min | longest a plateau-critical spread stays silent, from its first crossing; also the longest the end-of-charge grace and the balancing mute last in one session (on the plateau, v1.187.2), and the unbroken rest under 50 mV that ends a session. **v1.195.0** — below the plateau and with no SoC it bounds the balancing mute and the low-charge grace, from the off-plateau session's first crossing (`offFromMs`); a seen 20-minute rest under 50 mV at any SoC ends that session |
| `VDIFF_KNEE_CHARGE_W` | 50 W | stream-delivered pack charge input above which a pack counts as charging (exclusive) |
| `VDIFF_KNEE_STREAM_FRESH_MS` | 150 s | oldest stream-delivered charge reading that counts as knee evidence (its own constant, not the display `STREAM_FLOW_WINDOW_MS`) |
| `VDIFF_KNEE_GAP_CARRY_MS` | 60 min | longest a pack's critical-line and session clocks (v1.195.0: the off-plateau session's too) are carried across a reading gap; also the oldest persisted onset that seeds the session clocks after a restart |
| `CELL_OVP_CRIT_MV` / `CELL_OVP_IMPLAUSIBLE_MV` | 3600 / 5000 mV | cell-overvoltage critical line / readings at or above this are not measurements |
| `SOH_WARN_PCT` / `SOH_CRIT_PCT` | 85 / 75 | pack health warn/critical |
| `PACK_SOC_LOW_PCT` | 10 | per-pack "nearly empty" |
| `PACK_IMBALANCE_WARN_PCT` | 15 | intra-DPU SoC spread warning |
| `STALE_MS` | 3 min | telemetry-stale threshold |
| `CIRCUIT_BREAKER_WARN_FRAC` | 0.9 | circuit ≥90% of breaker capacity |
| `CLOUD_SESSION_STALE_MS` | 5 min | `/device/list` poll gap → session-stale alert |
| `RESERVE_BLIND_AFTER_MS` / `_CRITICAL_MS` | 15 min / 60 min | reserve-alarm-blind debounce / off-grid escalation |
| `POOL_UNKNOWN_CARRY_MAX_GAP_MS` (snapshot.ts) | 60 min | how long ago an unread pool may last have been seen so for its onset to be carried across a restart (**v1.187.4**, `pool-unknown.json`) |
| `POOL_UNKNOWN_PERSIST_EVERY_MS` / `POOL_UNKNOWN_MAX_EPISODE_MS` (snapshot.ts) | 1 min / 366 d | the file's refresh cadence while a pool is unknown / the longest episode the file is believed for (**v1.187.4**): longer is an onset stamped by an unset clock or a hand-edited file; a panel dark for weeks keeps its onset (**v1.195.0**; was 7 d) |
| `POOL_OUT_CAP_TOLERANCE_WH` (poolOut.ts) | 1,024 Wh | pool-out: the panel's pool capacity equals the sum of its slots within this, and a shortfall is a whole number of slots within this (v1.208.0) |
| `POOL_OUT_STRONG_MIN_OBS` / `_MIN_MS`, `POOL_OUT_SLOW_MIN_OBS` / `_MIN_MS` (poolOut.ts) | 6 over 10 min, 15 over 15 min | pool-out raise: with a second signal naming the slot / on the capacity alone |
| `POOL_OUT_CLEAR_MIN_OBS` / `_MIN_MS`, `POOL_OUT_FAST_CLEAR_MIN_OBS` / `_MIN_MS` (poolOut.ts) | 18 over 30 min, 6 over 10 min | pool-out clear: on the capacity alone / with power or percent evidence for the returned slot |
| `POOL_OUT_IN_RESET_OBS` / `_MS`, `POOL_OUT_STREAK_MAX_GAP_MS` (poolOut.ts) | 3 over 2 min, 15 min | pool-out streak: the healthy readings that end it / the longest gap it is carried across, by the bodies' times |
| `POOL_OUT_FLAP_STEPS` / `_STEP_MIN_OBS` / `_WINDOW_MS` (poolOut.ts) | 3 / 2 / 60 min | pool-out flap rule: loss steps, readings a step, window |
| `POOL_OUT_SKIP_CONVERT_POLLS` / `POOL_OUT_BLIND_WARN_MS` (poolOut.ts) | 5 polls / 30 min | pool-out: an unusable reading of one kind becomes a vote / one WARN line with no capacity verdict, skipped and unjudged readings alike |
| `POOL_OUT_SPOKEN_MESSAGE_MAX_CHARS` (poolOut.ts) | 345 | pool-out: the longest English spoken message of a critical of this alert, every shape (held by `poolOutAlert.test.ts`; the first of two passes has time for about 354 at a 20 s pass limit) |
| `POOL_OUT_GRID_READINGS` / `_GRID_MAX_AGE_MS` (poolOut.ts) | 3 / 5 min | pool-out critical by the grid: consecutive readings, each no older |
| `POOL_OUT_SENSOR_FRESH_MS` (poolOut.ts) | 15 min | the oldest capacity verdict on which `ecoflow_pool_core_out` reads off (a verdict of fault reads off only with a healthy one in the 15 minutes before it) |
| `ERR_ENTRIES_KEPT` (ecoflow/poolDiag.ts), `POOL_DIAG_LINES_MAX` (poolOutRecord.ts) | 64 / 12 | pool-out records: non-empty entries kept from one error list (all are counted) / changes in one reading above which the change log writes one line |
| `DPU_ERR_DEBOUNCE_MS` | 3 min | inverter/source error must persist this long before CRITICAL |
| `SRC_ERR_ONSET_UNREAD_KEEP_MS` | 30 min | how long a source slot's error clock is kept through bodies that do not read the slot (`snapshot.ts`, v1.220.3) |
| `SRC_ERR_ONSET_UNRAISED_KEEP_MS` | 3 min | the same, for a clock that had not stood longer than `DPU_ERR_DEBOUNCE_MS` when its slot went unread: no alarm was raised on it (`snapshot.ts`, v1.220.3) |
| `MPPT_WATT_FLOOR` / `MPPT_AMP_FLOOR` | 20 W / 0.3 A | "string is meaningfully producing" gate |

#### 2.2 Alerts emitted (id → condition → severity)

**System / connectivity:**

- `cloud-session-stale` (warning, Connectivity) — no successful `/device/list` in `CLOUD_SESSION_STALE_MS`; per-device online flags are last-known, not current.
- `host-power-undervoltage` (warning, Connectivity) — the under-voltage `binary_sensor` named by `HOST_POWER_ENTITY` (on a Raspberry Pi host, Home Assistant's Raspberry Pi Power Supply Checker) reads on; early warning that the host running the monitor is browning out. A standing alert is held while the entity reads `unavailable` or `unknown` (v1.220.2): no reading is not an OK reading. The held verdict is in memory: after a restart of the add-on the alert is raised again only when the sensor reports under-voltage, and the detail says so. The detail names the host and the entity, not a particular board (safety chapter, `hostPower.ts`).
- `host-temp-warn` / `host-temp-crit` (warning / critical, Connectivity) — the alarm host's SoC temperature past `HOST_TEMP_WARN_C` / `HOST_TEMP_CRIT_C`, with rise/clear hysteresis (§13.0). A standing alert is held at its last verdict while no thermal zone can be read (v1.220.2); its detail then gives the last sample and its age. The held verdict is in memory: after a restart of the add-on the alert is raised again only on a reading that hot, and the detail says so.
- `host-pressure-warn` / `host-pressure-crit` (warning / critical, Connectivity) — one rolled host-resource-pressure alert; it rises as critical only once crit pressure has stood its dwell (`hostPressureCritSustained`, §13.0b), and since v1.187.20 the warning is audible only after the warning dwell (§13.0b).
- `tts-render-degraded` (warning, Connectivity) — ≥ 2 consecutive failed fresh TTS renders; chimes still deliver, without speech (§10, 4.7).
- `shp2-multi-panel` (critical, SHP2, explicit `priority: 'critical'`) — two or more smart panels with none pinned as the house panel, or the pinned house panel missing from the device list. Supervised reserve and Charge-Now writes are blocked while it stands. In `isNeverMutedAlert` (§2, *Two panels (v1.185.0)*).
- `grid-offgrid` (info, Grid) — off-grid. Decision uses `grid.present` when supplied (the same resolver behind `binary_sensor.off_grid`); falls back to `acIn < 5` W over SHP2-bound cores only. Wall-charging spares never register as grid.
- `offline-<SN>` / `offline-spare-<SN>` (warning for a panel; for a Core info, v1.230.0, with two exceptions under `coreFeedIsAdvisory` below; info for any other device; spare=info+`annunciate:false`) — device offline per `/device/list`.
  - **Last data and hint**
    - The alert is enriched with last-data age/source, MQTT count, and a cause-matched hint.
    - *v1.187.1:* the hint is matched to a cause only for a measured gap. A device with no data since the add-on started is said to have "not reported since the add-on started", and that the cause is not known.
    - With it goes how long EcoFlow has reported it offline when this session saw it go offline (`onlineChangedAtMs`). Or else it says that the device has been listed offline since the add-on's first device list and for how long (`ConnectivityContext.perDevice.firstListedAtMs`, from `SnapshotStore.firstListedAt`).
    - A device with REST data but no MQTT this session states its last data instead of "no telemetry".
  - **What counts as reported:** Whether the device has reported is decided from data: a last source or MQTT time in the store, or the device's `lastTelemetryAtMs` / `lastQuotaAtMs`. It is never decided from `lastUpdated`, which a bare MQTT `/status` online/offline flip also bumps (`setDeviceOnline`). A device whose only traffic this session was such a flip is still "not reported since the add-on started".
  - **Wedged cloud or outage:** When `ECOFLOW_DEVICE_REACHABILITY` is configured, `classifyDeviceLink()` adds a `cloud_wedge` vs `real_outage` fact and hint.
  - **The first-seen stamp**
    - *v1.187.10:* the alert monitor keeps a restart-persistent "first seen listed offline" stamp every evaluation (`repairIssues.syncCloudOfflineFirstSeen`, the `cloud-offline-<SN>` entries of `repair-first-seen.json`). It is set when a device that is not a bench spare is first seen listed offline.
    - It is cleared only when the device is listed ONLINE (an MQTT `/status` online flip counts), and persisted on either change. Absence from a list, or a `/api/repair-issues` fetch on a map without the device, clears nothing.
  - **How the stamp is worded**
    - When the stamp predates this process's first listing (`ConnectivityContext.perDevice.offlineSinceMs`), the hint reads "listed it offline since at least `<age>` ago (first seen offline before the add-on's last restart, and not seen online since)"; a stamp taken in this process leaves the v1.187.1 wording.
    - The repair card's `firstSeenAt` for the same device is the same stamp.
    - *v1.216.7:* that `<age>` rounds down at every step (`fmtAgeAtLeast`: the steps and thresholds of `fmtAge`, each floored), so it never states more than the stamp shows.
  - **Hint for a wired Core**
    - *v1.216.7 — the wired-Core hint.* For a device with no data since the add-on started, the hint's closing sentence follows how a panel lists it (`panelSlotReadings` over `connectedSourceListings`, which takes a Core's listing from a panel whose reading is current first; `offlinePanelSlotHint`).
    - Listed in a connected slot of a panel whose reading is current, the hint says the panel still reads that slot (state of charge, watts, temperature), and that the device's own telemetry is what is missing.
    - A reading is current (`shp2ReadbackFresh`) when the panel is listed online, with a quota within `SHP2_READBACK_STALE_MS`, 5 min, and not a cloud replay. If the device is meant to report on its own, the hint says to check its Wi-Fi.
  - **Panel without a current reading:** Listed only by a panel whose reading is not current (a panel keeps its last projection through an offline listing, a stale quota and a replay), it says there is no current reading of that slot either, and keeps "If the device is meant to be on, check its power and its Wi-Fi."
  - **Devices no panel lists**
    - A device no panel lists keeps that sentence alone, and so does one whose slot the panel shows with no hardware link (`hwConnect` false; while that panel is listed online this also raises `shp2-src-hw-<slot>`) or one listed by a panel with a standing pool-out episode (`ConnectivityContext.poolOutBySn`, keyed by the panel's serial): `panelSlotReadings` does not count those listings.
    - The id does not change, and the spare logic keeps `shp2ConnectedDpuSns` (membership from the kept projection, with no freshness check).
  - **Priority by device:** Explicit priority: Panel=high (alarm data source), a Core that is a warning=medium, every other device=low.
  - **A Core's own connection:** **v1.230.0 — `shp2Membership.coreFeedIsAdvisory`:** a Core's own connection is an advisory where the plant has a panel: on the card, not pushed, not spoken; its `stale-<SN>` and its per-device gap likewise. The panel reads each slot's charge, power, temperature and error code itself. It stays a warning for a Core whose slot reads as not connected, and on a plant without a panel.
  - **Hold at the onset**
    - *v1.187.10 — onset hold* (`cloudOfflineOnsetHeld`): a home Core listed offline while its own MQTT data still arrives is on screen at once but `annunciate:false`. Still arriving means a data message within `CLOUD_OFFLINE_MQTT_LIVE_MS`, 90 s. It carries `MUTE_REASON_CLOUD_OFFLINE_MQTT_LIVE` and an `Onset hold` fact.
    - It is not spoken, not pushed and not counted toward the condition for `CLOUD_OFFLINE_ONSET_HOLD_MS` (3 min) from the transition (`onlineChangedAtMs`).
    - It is judged on every evaluation: the moment no data message has landed for 90 s, or the hold runs out, it annunciates as before, and its push dwell has already run (it counts from the first sighting).
  - **What is never held**
    - Never held: a device with no transition seen in this process (offline at the first device list), no MQTT data this session, a peripheral, a bench spare, or the panel.
    - The panel's MQTT messages stamp `lastMqttAt` but are never translated into its projection (only Core quotas are), and its REST quota is fetched only for devices listed online.
    - So while it is listed offline its backup pool, reserve, grid status and `lastQuotaAtMs` are frozen, and arriving panel data is not evidence the alarm inputs are live.
    - Residual: a device whose data stops at the same moment as the flag is held until its last message is 90 s old.
- `stale-<SN>` / `stale-spare-<SN>` (warning; info for a Core whose connection is an advisory; spare=info) — online per EcoFlow but no fresh telemetry for > `STALE_MS`.

**Per-DPU (Core), for online DPUs:** these and the per-pack entries below need the Core listed online with a projection (`isDpuEvaluable`). When it goes offline in the EcoFlow cloud, one that stood leaves the list and is not read as ended ([chapter 8.2](08-2-alert-monitor.md), section 14); its panel then watches that battery: `shp2-src-err-`, `shp2-src-hw-`, `shp2-pool-out`, `temp-slot-`.

- `dpu-err-<SN>` (critical, Battery) — `sysErrCode != 0`, **debounced** by `DPU_ERR_DEBOUNCE_MS`: suppressed until the Core has reported an error code for 3 min without a break (cloud-reconnect blips 20–160 s are dropped).
  - **A change of code** keeps the clock (v1.220.2): until then it restarted the debounce, so a Core in fault whose code changed left the set for three minutes and read "Resolved".
  - **Missing code or context:** A reply without the code is not a reading of 0 (v1.225.0): the alarm stands on the last code for 30 min from the first such reply, says so, and then reads "Ended". No onset context ⇒ fires immediately (never silently loses a real fault).
- `dpu-pvh-err-<SN>` / `dpu-pvl-err-<SN>` (warning, Solar) — HV/LV MPPT error code AND the string is actually producing per `mpptProducing(watts, amps)` (`server/src/mppt.ts` since v1.174.0; needs BOTH watts > 20 W and, if reported, amps > 0.3 A) AND, since **v1.174.0**, the SAME code has stood for `MPPT_ERR_DEBOUNCE_MS` (3 min, shared with the inverter-error and SHP2-source-error windows).
  - **Standby codes:** The producing test rejects sunset/dusk standby codes that are identical across independent cores; the debounce rejects the SUNRISE case the producing test cannot see, where the same standby code rides a ramping string that is genuinely producing (2026-09-22: 407 W / 301 V / 1.38 A, ~60 s, twice).
  - **How the window is measured:** The window is measured by `SnapshotStore.trackMpptErrOnsets` (keyed `<sn>:hv` / `<sn>:lv`), whose clock advances only while the code is non-zero AND the string is producing — so a code standing overnight on a dark string banks no time, and no onset context at all (older callers, unit tests) fires immediately. A code that keeps changing within three minutes is never raised.
  - **End and change of code:** When the alert leaves the set because its string stopped producing, its end is not a clear: the push reads "Ended:", gives the string's reading and says nothing was read as repaired (`endNotices.ts`, v1.220.2); a string producing with code 0 still reads "Resolved:". A change of code still restarts this debounce.
- `mppt-hv-temp-<SN>-<severity>` / `mppt-lv-temp-<SN>-<severity>` — `MPPT_TEMP` band (`tempAlert` appends the band's severity to the id). Channel slug precedes SN so `familyOf` yields per-channel families.
- `ems-volt-<SN>` (info, Battery, `priority: 'low'`, `audible: false`; **v1.187.3**, a warning until then) — "Pack voltage swing outside EMS band": `batVol` outside EcoFlow's `emsParaVolMin/Max` parallel band.
  - **What the band is:** The band is relative, not a limit: 2.3-3.0 V wide around a reference voltage the Core reports in the same ~5-minute backend block as `batVol`, within about 40 mV of `batVol` at rest, and found anywhere from 81.6 to 112.4 V across the cleared ledger.
  - **As a warning**
    - `batVol` leaves it on a fast current change (night grid-charge onset, an evening load step) or at the top of charge. In 33 home-Core episodes from 2026-08-25 to 10-01 `batVol` was 102.3-109.3 V and the highest cell at most 3.512 V.
    - As a warning it took ISA High, raised the yellow, was spoken and pushed. That was the one audible alarm of a top of charge (108.9 V, 0.45 V below a 109.4-112.4 V band, highest cell 3.494 V).
  - **As info** it stays on the card, below the push minimum, and is never counted toward or voiced in the broadcast condition; the detail says whether `batVol` is below or above the band and that the band is not a voltage limit.
  - **Real faults and records:** A real overvoltage is `cell-ovp-*` (critical at 3.600 V, never muted) and an inverter/BMS fault `dpu-err-*`; neither reads the band. The band is recorded (`ems_para_vol_min_mv` / `ems_para_vol_max_mv`, §1, 4.3), and its cleared rows keep the warning eviction tier (`CLEARED_INFO_KEPT_AS_WARNING_PREFIXES`).
- `dpu-imbalance-<SN>` (warning) — SoC spread across the DPU's packs ≥ `PACK_IMBALANCE_WARN_PCT` (15%).

**Per-pack (each DPU pack):**

- `soh-crit-<SN>-<pk>` (critical) / `soh-warn-<SN>-<pk>` (warning) — `actSoh ?? soh` below 75 / 85%.
- `vdiff-crit-<SN>-<pk>` (critical) / `vdiff-warn-<SN>-<pk>` (warning) — cell spread. **v1.187.12:** `vdiff-warn` carries `audible: false` — its card and push stand, it never raises the spoken condition; `vdiff-crit` is unchanged.
  - **Rise-side hysteresis** (F28): warning fires only at ≥ `VOL_DIFF_WARN_RISE_MV` (24 mV), then HOLDS while still ≥ `VOL_DIFF_WARN_MV` (20 mV); held state is keyed `${sn}-${pk}` and pruned each cycle for any pack that produced no reading. Critical at ≥ `critMv` where `critMv` = 90 mV on the plateau (`packSoc ≥ 85%`) else 50 mV.
  - **The silent demotions**
    - Three `annunciate:false` demotions keep benign excursions visible-but-silent. (a) `balanceState != 0` (BMS actively balancing; on a critical, bounded by `vdiffCritMute` below). (b) A plateau-benign excursion (would be crit off-plateau but under the relaxed plateau ceiling, BMS idle).
    - (c) **v1.45.0, widened v1.187.14** — any warn-band spread on a pack at ≥ `VOL_DIFF_PLATEAU_SOC_PCT` (85%; `plateauQuietWarnSpread`; ≥ `VOL_DIFF_PLATEAU_QUIET_SOC_PCT` 95% until v1.187.14).
    - At top of charge the LFP curve transiently widens warn-band spread fleet-wide (observed: 14 of 15 packs within two hours of a full top-up, all self-clearing), so those stay visible without pushing.
    - Silence is bounded — for (b) and (c), SoC dropping below the respective plateau line re-arms standard annunciation; for (a) on a critical, the session bounds below.
  - **What mutes a critical**
    - The critical and the plateau lines (`VOL_DIFF_CRIT_MV`, `VOL_DIFF_PLATEAU_*`, `vdiffCritMvFor`, `plateauQuietWarnSpread`) live in `cellSpread.ts`. **v1.187.0 — the critical's mute is `vdiffCritMute`'s alone**, over per-pack state from `advanceVdiffKnee` (keyed `${sn}-${pk}`, bound to the pack serial): a spread ≥ `VOL_DIFF_KNEE_HARD_MV` (150 mV) annunciates at any SoC, balancing or not.
    - On the plateau, a spread first at the critical line `VDIFF_KNEE_MAX_MUTE_MS` (20 min) ago annunciates even while balancing ("First reached the critical line N minutes ago.").
    - Otherwise `balancing` mutes (`mutedBy: 'balancing'`), for at most `VDIFF_KNEE_MAX_MUTE_MS` from the session's first crossing on the plateau and (v1.195.0) from the off-plateau session's below it (see **Below the plateau** at the end of this entry).
  - **The graces near full**
    - At ≥ 95% SoC two narrower graces follow, each fed by evidence recorded only while the spread is ≥ `VOL_DIFF_WARN_MV`: (1) **end-of-charge** (`mutedBy: 'end-of-charge'`, detail "End-of-charge cell spread, relaxing.") for `VDIFF_KNEE_RELAX_MS` (5 min) after the last BALANCING tick — the observed benign mechanism, since every benign reading ≥ 90 mV in the recorder had balancing on.
    - (2) **charging** (`mutedBy: 'charging'`, detail "Top-of-charge cell spread while charging.") while stream-delivered charge input > `VDIFF_KNEE_CHARGE_W` was seen within `VDIFF_KNEE_RELAX_MS` AND the session's first crossing (below) was less than `VDIFF_KNEE_RELAX_MS` ago.
    - That is measured from the first crossing, never the last charge tick, so a steady trickle cannot refresh its own mute. Charge-only benign peaks were 84 and 77 mV; the one charge-only reading ≥ 90 mV in history was a fault.
  - **Both graces are bounded by the SESSION (v1.187.0 log review).** `graceFromMs` is the first critical-line crossing seen on the plateau, at ≥ `VOL_DIFF_PLATEAU_SOC_PCT` (85%) SoC. Until **v1.187.2** it was the first seen at ≥ 95%, from the running episode's own first crossing when it began lower on the plateau. It is not reset when the spread falls under 50 mV, and is carried across reading gaps like the critical-line clock.
  - **When the session ends**
    - The session clock is cleared by a reading below 85% (until v1.187.2 below 95%; a missing SoC does not clear it). It is also cleared once the pack has **rested** on the plateau: an unbroken `VDIFF_KNEE_MAX_MUTE_MS` of readings under 50 mV (`quietSinceMs`).
    - A rest is started only at ≥ 85% (v1.187.2; ≥ 95% until then). It is broken by any reading at or above 50 mV, one with no SoC included, and not started by a reading with no SoC.
    - It is not carried across a reading gap: a rest must be seen.
  - **Limits from the first crossing**
    - The charging grace lasts at most `VDIFF_KNEE_RELAX_MS` and the end-of-charge grace at most `VDIFF_KNEE_MAX_MUTE_MS` from the session's first crossing. While the session runs the **balancing mute** too lasts at most `VDIFF_KNEE_MAX_MUTE_MS` from it, at any SoC the session stands at.
    - The detail is "First reached the critical line at this top of charge N minutes ago." at ≥ 95%, and "First reached the critical line above 85% charge N minutes ago." below.
    - The graces themselves apply only at ≥ 95%, and a session begun lower on the plateau bounds them from that first crossing. This fails loud: a crossing at 90%, no rest, then 95 mV at 97% on a 600 W charge annunciates at once.
  - **Before and since v1.187.2**
    - *v1.187.2* — until then no session ran between 85% and 95%, so the balancing mute there was bounded by the critical-line clock alone. That clock (v1.187.1, log review) survives readings under the line shorter than `VDIFF_KNEE_RELAX_MS` (below) but ends after a longer run.
    - A balancing spread at 95 / 45 / 45 mV on a ~180 s cadence, 95 / 45 mV with one reading missed, or 95 / 70 / 70 mV restarted the bound on every crossing and was never announced.
    - It now annunciates on the first critical tick at or past `VDIFF_KNEE_MAX_MUTE_MS` from its first crossing (at most one reading later), in-process and across a restart.
  - **Measured from each crossing**
    - Measured from the current crossing instead, each dip under 50 mV restarted both. A spread that follows the charge current on isolated readings (95 / 45 mV every ~180 s at 97% on a 600 W charge) was held as "charging" on every crossing for a whole afternoon.
    - A 100 mV reading between balancing 45 mV readings was held as "end-of-charge". Both now annunciate on the first critical reading past the bound, and so does a spread balancing on alternate readings (95 mV balancing / 45 mV), which the episode-bound balancing mute held for hours.
  - **Second knee, new session**
    - A second knee in the same session without a rest gets no second grace and annunciates (fail loud).
    - A pack that rests on the plateau for 20 minutes, or discharges below 85% and charges back, starts a new session (v1.187.2; at the top of charge and below 95% until then) — a benign pack relaxes to 3-30 mV within minutes, while a spread that follows the charge current is never under 50 mV for 20 minutes.
  - **Evidence of charging:** Charge input is `vdiffKneeChargeW`: `DpuPack.streamInputW`, the pack's `inputWatts` exactly as the MQTT stream delivered it, at most `VDIFF_KNEE_STREAM_FRESH_MS` old — never the REST value (the poll replays the last non-zero reading) and never `liveFlow` (which falls back per field to the polled value); absent or stale ⇒ no charge evidence ⇒ the critical keeps only its balancing grace.
  - **When a grace lapses:** A spread still at the line when a grace lapses annunciates ("Did not relax at the top of charge."). The BMS reports cell voltages every ~180 s, so the window always holds a reading taken ≥ 2 min after balancing stopped; benign top-of-charge spreads ≥ 90 mV were back under it within 2.7 min, slow-relaxing ones (110-138 mV, 3-9% in 3 min) annunciate.
  - **The critical-line clock**
    - The critical-line clock ends when the pack leaves the plateau, or once the spread has stayed under the plateau line for an unbroken `VDIFF_KNEE_RELAX_MS` (one sub-line reading does not end it).
    - *v1.187.1 (log review)* — that includes readings under 50 mV, which used to end it at once. Between 85% and 95% no session ran until v1.187.2, so this clock was the balancing mute's only bound there.
    - A balancing spread alternating 95 / 45 mV every ~180 s restarted it on every low reading and was held silent with no limit. The persisted session held its latest crossing, or none, so a restart did not catch it either.
  - **Alternating spreads since v1.187.1:** It now annunciates on the first critical reading at or past `VDIFF_KNEE_MAX_MUTE_MS` from its first crossing ("First reached the critical line N minutes ago."), and the file carries that first crossing across a restart. A spread that stays under the line for 5 minutes between crossings starts a new episode each time, as before; since v1.187.2 the session still bounds it.
  - **Clocks from a persisted onset**
    - A clock seeded from a persisted onset (`vdiffKneeSeed`: never seen in a process) still ends on a reading under 50 mV, as in v1.187.0. The onset may be a day old, and kept for five more minutes it made the next day's benign knee annunciate.
    - *v1.187.2* — it ends on ANY reading under 50 mV until a reading at the critical line confirms it (`VdiffKneeState.critSeeded`). That mark is set by `vdiffKneeSeed`, and cleared by a reading at or above `vdiffCritMvFor(packSoc)` and whenever `critSinceMs` is cleared.
    - Release v1.187.1 applied the rule only to the first reading after the restart, so a first reading at 50-89 mV kept a day-old onset through the readings under 50 mV after it.
  - **The mark in the file:** The mark is written to the knee-session file with the clock (`critSeeded: true`, present only while set; a non-boolean value makes the entry malformed) and restored with it (a mark with no clock is dropped): without it the restore read the clock as one a process had seen, and a second restart restored the day-old onset unmarked.
  - **Replay for v1.187.1:** For v1.187.1, the recorded days with top-of-charge spreads (2026-07-23, 07-28, 09-18, 09-25 and 09-29, every pack, replayed through `computeAlerts`) gave the same critical ticks and the same annunciations as before.
  - **On a reading gap** the activity evidence is dropped (re-earned from fresh readings) but the clocks (`critSinceMs`, `graceFromMs`) are carried, bound to the pack serial, for `VDIFF_KNEE_GAP_CARRY_MS` from the last reading, so offline blips cannot restart the duration bound or re-grant a grace.
  - **Across a restart (v1.187.1)** the clocks are persisted per pack: `vdiff-knee-state.json` beside the database (`VDIFF_KNEE_STATE_PATH` overrides) holds, for each `${sn}-${pk}` holding a clock, the pack serial, `critSinceMs`, `graceFromMs`, the rest (`quietSinceMs`), the last reading time and (v1.187.2) the seed mark (`critSeeded`), floored to `VDIFF_KNEE_SEEN_PERSIST_MS` (5 min).
  - The monitor restores it at start-up, before its first evaluation (`restoreVdiffKneeSessions`), and writes it after each `computeAlerts` only when a persisted value changed (`persistVdiffKneeSessions`): a serial, a clock or the rest, an entry gained or lost, or the last reading entering a new 5-minute grain — never on a tick that changed nothing.
  - The grain turns on the same tick for every pack seen, so the last reading costs one write per 5 minutes however many packs hold a session.
  - **Which entries are carried**
    - The restore applies the in-process gap rule: an entry is carried while the pack's last reading is at most `VDIFF_KNEE_GAP_CARRY_MS` old, and dropped after it. That age is the outage, never the onset's age.
    - The file's last-reading time is read as the latest the true one can have been (file value + 5 min − 1 ms, capped at the restart). That bound floors back to the file value, so restarts that see no reading cannot walk it forward.
    - As across any reading gap, the activity evidence (`lastBalancingMs`, `lastChargeMs`) and the under-the-line run (`belowCritSinceMs`) are neither persisted nor restored: a mute is re-earned from fresh readings.
  - **When the rest is restored:** The rest is restored only when the file's last reading is at most `VDIFF_KNEE_SEEN_PERSIST_MS` + `VDIFF_KNEE_RELAX_MS` (10 min) old at the restart, and starts over at the restart otherwise. That age bounds the outage from above, and at most three ~180 s BMS readings fall inside it. A pack unseen on a tick after the restart loses the rest, as in the process.
  - **When a rest is coherent**
    - It is also restored only when it is coherent (`vdiffKneeRestCoherent`, v1.187.1 log review): an unfinished rest inside a running session, begun after the session's first crossing and, while an episode still stands, after that episode's first crossing (the episode outlives the first `VDIFF_KNEE_RELAX_MS` of a rest), and less than `VDIFF_KNEE_MAX_MUTE_MS` before the file's last reading.
    - Anything else — 0, a negative clock, a rest before the session — came from a corrupt file and starts over at the restart: restored, a rest dated far enough back ended a running session on the first reading under 50 mV and granted the next crossing fresh graces.
  - **Why the rest is kept**
    - Started over at every restart, the rest after a benign knee kept the restored session up to 20 minutes longer than the process would have, and a second benign knee inside that window (two knees 30 minutes apart, the add-on restarted 12-25 minutes after the first) sounded the red klaxon.
    - After a longer outage the rest must be seen again for 20 minutes, and a second knee inside that window annunciates (fail loud).
  - **Crossings hidden in an outage**
    - A spread that follows the charge current breaks its rest on every crossing, before and after a restart (hi / lo / lo with a crossing hidden inside the outage rests at most 15 minutes).
    - Only a spread crossing the line on one reading in four or fewer (about every 12 minutes or longer) can have its session ended by a crossing hidden inside a restart's outage. In such an outage the add-on is down for at least one whole ~180 s reading.
    - The spread's next crossing then earns one more session's graces. A spread with 20 minutes under 50 mV between crossings ends its session in the process alike.
  - **A clock step:** A clock ahead of the restart (a clock step) is clamped to it; the restored state stays bound to the pack serial.
  - **Restored by the onset's age** instead (v1.187.0), a fault that crosses the line on isolated readings came back from a restart on a sub-line reading with no session. Its onset was held through the resolve dwell for over an hour (95 / 45 mV alternating), or already retired (hi / lo / lo). The next crossing opened a new session with up to `VDIFF_KNEE_MAX_MUTE_MS` more silence. It now stays loud.
  - **Missing or malformed files:** A missing, unreadable or malformed file is ignored with one log line, and a malformed entry is skipped and counted in that line.
  - **Packs without an entry**
    - A pack the file holds no entry for starts from `vdiffKneeSeed`: the file was ignored, or the outage was longer than the carry. The persisted onset of its standing `vdiff-crit-<SN>-<pk>` (alertOnset.ts), clamped to now, seeds both clocks. The session clock is seeded only from an onset at most `VDIFF_KNEE_GAP_CARRY_MS` old.
    - An onset persisted before a long outage that began inside a knee is not the current session: seeded, it was never ended, so the next day's benign knee had no grace.
    - A critical still standing re-derives the session from the seeded critical-line clock on its first reading at the line and still fails loud. The current reading then clears whichever clock it contradicts. The evidence is never seeded.
  - **What a seeded onset does**
    - An onset is at or before the true first crossing, so the bounds can only come due sooner (fail loud). A restart at minute 21 of a balancing-held spread keeps it annunciating ("First reached the critical line 21 minutes ago.") instead of buying up to 20 more minutes of silence.
    - A restart inside a grace does not re-grant it. A pack with neither an entry nor a standing critical starts fresh.
  - **The key** is pack SoC, never the max cell alone: a runaway-high cell on a mid-SoC pack stays an immediate critical.
  - **Below the plateau (v1.195.0) — the off-plateau session and the low-charge knee.** The bounds above run only on the plateau and are cleared below it.
  - So below 85%, and whenever the pack's SoC is unknown, the balancing mute had no limit at all: 80 mV at 60% stayed muted for as long as the BMS balanced. A balancing spread alternating 55 / 45 / 45 mV on the ~180 s cadence was never announced.
  - A pack whose SoC read 84 / 85% on alternate readings restarted its plateau session on every 85% reading.
  - **The off-plateau session**
    - A critical below the plateau or with no SoC now opens an **off-plateau session** (`offFromMs`) on its first reading at or above `VOL_DIFF_CRIT_MV`; an on-plateau reading never opens one.
    - Dips under the line do not end it: only an unbroken `VDIFF_KNEE_MAX_MUTE_MS` of readings under 50 mV, at any SoC (`offQuietSinceMs`, broken by any reading at or above 50 mV), does.
    - `vdiffCritMute` returns no mute below the plateau without a session, or once `VDIFF_KNEE_MAX_MUTE_MS` has passed since its first crossing ("First reached the critical line below 85% charge N minutes ago.", "…with no charge reading…" with no SoC, on a balancing or low-charge reading), so the 84% readings of the 84 / 85% flicker annunciate from 20 minutes.
  - **The low-charge knee**
    - Inside that bound the balancing mute applies as before, and so does a new grace, the **low-charge knee** (`mutedBy: 'low-charge'`, muteReason "low-charge cell spread, at most 20 minutes", detail "Low-charge cell spread.").
    - Below about 15% the LFP curve is steep, and the cell holding the least charge falls away from the rest and closes back on recharge.
    - So a healthy pack at the bottom of a discharge crosses the instantaneous 50 mV line (2026-08-20: Core 5, cleared in 6.7 minutes; 08-16 about 5 minutes).
  - **Which readings earn the grace**
    - The critical stays on the card, not pushed and not sounded, the treatment the top-of-charge knee gets, while the reading is the knee and every reading at the line in the session was one.
    - A reading is the knee (`lowChargeKnee`) with the pack's OWN SoC at or below `VOL_DIFF_LOW_KNEE_SOC_PCT` (15%) and less than `VOL_DIFF_LOW_KNEE_PEER_PTS` (10) points below the upper median of its sibling packs' own SoC readings. That needs the pack's own SoC and at least two siblings reporting.
    - A reading at the line that is not one — above 15%, with no own SoC, or stranded — forfeits the grace for the session (`offKnee`).
  - **Packs without this grace**
    - These get no low-charge grace: a stranded pack, 10 or more points below its siblings (the 07-18 → 08-23 warranty pack read 11% against 58% and 1% against 21-26%; detail "Pack at X% charge against a sibling median of Y%."), and a session that reached the line on any other reading.
    - They page at once while the BMS is idle. While it reports balancing, `vdiffCritMute` checks the balancing mute first and holds them (`mutedBy: 'balancing'`, the stranded note on the card throughout); they speak `VDIFF_KNEE_MAX_MUTE_MS` after the session's first crossing, like any balancing critical below 85%.
    - 150 mV or more pages at once, balancing or not.
  - **Off-plateau gaps and restarts**
    - The session is carried across a reading gap under `VDIFF_KNEE_GAP_CARRY_MS` like the plateau clocks (its rest is not: a rest must be seen). It is seeded by `vdiffKneeSeed` from a standing critical's onset under the same age cap (a seed never earns the low-charge grace).
    - It is persisted in `vdiff-knee-state.json` as `offFromMs`, `offQuietSinceMs` and `offKnee: true`, each written only while set. An entry with no off-plateau session keeps its earlier shape. An entry whose only clock is `offFromMs` is a session, and v1.192.0 skips it as malformed.
    - The restore clamps `offFromMs` to the restart, keeps `offKnee` only with its clock, and restores the rest under the same two rules as `quietSinceMs` (an outage of at most 10 minutes, and coherent: begun after the session's first crossing and less than 20 minutes before the last reading).
- `cell-ovp-<SN>-<pk>` (critical, Battery, **v1.187.0**) — "Cell overvoltage": `maxCellVoltageMv` ≥ `CELL_OVP_CRIT_MV` (3.600 V; LFP rating ~3.65 V; fleet maximum observed 3.533 V) and below `CELL_OVP_IMPLAUSIBLE_MV` (65535 is the BMS "unknown" sentinel). Independent of the spread rule and all its gates, and in `isNeverMutedAlert` (exempt from the bench-spare stamp and the off-panel demotion, like a critical Thermal alert). Facts: highest and lowest cell, the line, pack SoC, cell forensics.
- **Cell forensics (v1.41.0).** Every cell-fault alert carries detection → isolation → root cause with supporting ranges, sourced from the pure helpers `packCellForensics` and `packLatchSignature` (`alerts.ts`, unit-tested, null when per-cell telemetry is absent):
  - `packCellForensics` isolates the cell farthest from the pack's median cell voltage across the 32S1P string (`cellVoltagesMv`) and reports the deviant cell's 1-based index, its voltage, the pack median, the **signed deviation** (negative = weak/low cell), the pack spread, and the sibling packs' spreads for contrast. The critical's detail names the isolated cell inline (spoken by the audible pipeline); the full dossier renders as alert facts.
  - `packLatchSignature` classifies a **BMS protection latch** only when all three legs hold: the pack is SoC-stranded ≥ 20 points below the sibling median, exchanging < 25 W, while the sibling median flow is ≥ 100 W. A pack idling alongside idle siblings never classifies (no false latch verdicts from shared idleness).
  - `dpu-err-<SN>` titles by error-code band: codes 500–599 present as **"Battery protection fault"** (battery/BMS protection band) instead of the historical blanket "Inverter error code" that mis-pointed triage; the alert id is unchanged so a standing fault does not re-raise on upgrade. When a pack shows the latch signature, the alert names the probable source pack and attaches the cell dossier.
  - `dpu-imbalance-<SN>` names the lowest pack and, when the latch signature holds, states the stranded-pack flow contrast explicitly.
- `balancing-<SN>-<pk>` (info) — BMS actively balancing (housekeeping).
- `temp-cell-` / `temp-mos-` / `temp-board-` / `temp-shunt-<SN>-<pk>-<severity>` — per-sensor `tempAlert()` against the respective band. The id ends in the band's severity (`info` / `warning` / `critical`), so a band change is a different id: the previous band's alert clears (into `critical` without a "Resolved", 8.2) and the new one rises.
- `temp-cold-<SN>-<pk>` (warning, Thermal) — min cell temp ≤ 41 °F (charge derates near freezing).
- `temp-slot-<battery SN>-<severity>` (Thermal, **v1.219.0**; `-<panel SN>` appended for a battery on a panel other than the house panel, latched at the raise) — "Battery warm / running hot / overheating (panel slot reading)" (`panelSlotTemp.ts` `panelSlotTempPass`, called once per evaluation from `computeAlerts`).
  - **Covered:** a battery that a panel, any panel, lists in a connected slot with a serial, and whose own cell temperatures are not current. The listings come from `connectedSourceListings`: one listing per battery, a panel whose reading is current first.
  - Not current means no device on the account, not a DELTA Pro Ultra, listed offline, no projection, or no telemetry of its own (`lastTelemetryAtMs`) within `STALE_MS` (3 min).
  - It also means no new report of its cells within `OWN_CELLS_NEW_MS` (10 min; a Core's BMS publishes cell voltages about every 3 min), or no cell temperature in its telemetry.
  - **Cores counted as silent**
    - A Core listed online on a projection kept from before its outage, answered with one cached body on every poll or with several in turn, or sending its inverter's messages alone, is therefore covered; its own `temp-cell-` alarms, which read the cell temperatures it last sent, stand beside this one.
    - The first report of its cells read from a Core after a start keeps this alarm from being raised for it for the same 10 min, while it is listed online and its telemetry arrives; it does not end one that stands.
    - A bench spare is never in a connected slot; a pool-out episode does not exclude a slot.
  - **New report:** a body is told by its content, never by its time, because the host clock can be set back and the cloud can serve an older cached body again with no replay latch set.
  - Of a panel, the circuit and grid watts and all the slot data (serial, connection, state of charge, temperature and power among it) are compared (`panelReport`). The pool figures are not compared, which the store can hold over from an earlier body.
  - Of a Core, every cell temperature and cell voltage of its packs is compared (`coreReport`), and of each pack its own, for the count that ends an alarm (`packCells`).
  - **What is no new report**
    - What arrives from a Core without its cell readings is no report of its cells, because it says nothing of when they were last read, and can arrive before any of them has been.
    - That is the inverter's messages (`cmdId` 1, 2 and 21), and a pack's charge, power and pack temperature (`cmdId` 4). A pack that gives no highest cell temperature is read by its pack temperature, as its own cell alarm reads it.
    - The first report this process sees from a device, or from a pack, is not new (the baseline: after a restart it may repeat one from before it), nor is one among the last 60 that differed from the one before (`REPORTS_REMEMBERED`; repeats count in the 60, so cached bodies served in turn are not forgotten).
  - **Counted reading:** the panel's reading is current (`shp2ReadbackFresh`: listed online, a polled quota within 5 min, no cloud-replay latch), its report carries circuit readings and is new, and is not the one last counted for that battery from that panel.
  - The reading is dated by when the report arrived; the slot has a hardware link and a temperature, and the rounded value is above 1 °C and below 90 °C (a single-sample glitch reads about 0 °C).
  - **Levels:** lines in the table in 2.1; a gap of more than 10 min between two counted readings starts the count again; a standing level is kept by a counted reading at or above its own line, and one counted reading below it lowers it to the reading's level or ends it under the info line (no hysteresis).
  - **Held:** with no counted reading the level stands and the detail says why ("No reading has been counted since then: …. The alarm is held, not cleared."). None is counted with the panel offline, stale or replayed, no circuit readings, the baseline, or an earlier report's readings again.
  - Nor is one with no hardware link, no temperature, a glitch value, or a report missing the slot data that would show the battery. The same goes for the first report that lists its slot as not connected or with another battery in it.
  - The detail names the reading as the panel's one temperature for that slot, not the battery's hottest cell, and the line it crossed, then why the battery's own cells are not read.
  - **Ends and changes:** a counted reading under the info line ("Resolved:", with the peak). The battery's own cell temperatures are current again and, since they were last not, three new reports (`OWN_REPORTS_TO_END`) have come from each pack that gives a temperature.
  - The reason is that the cloud can answer with two cached bodies this process had not seen, and packs can report one by one. The count of a pack with nothing new for 10 min starts again.
  - There must also be no counted panel reading of the last 10 min above the hottest of these cell temperatures (`panelReadsHotter`).
  - A Core's hottest cell reads above its slot's panel reading, so a slot that reads hotter than every cell shown may hold a pack that is missing from the Core's telemetry, hidden by the store or left out of a body. One reading a degree lower is not enough.
  - This is judged after the evaluation's own reading is counted, and a level that reading has just changed stands for that evaluation.
  - **Notice when its cells report**
    - "Ended:", "Battery temperature read from … own cells again", with the hottest temperature of the Core's telemetry and the last counted panel reading: it does not say the battery cooled, and the Core's own `temp-cell-` alarms take over.
    - When the last counted reading was above them and is over 10 min old, the notice is "Battery temperature, last panel reading over 10 min old": a pack may be missing from the telemetry, and whether the battery cooled is not known.
  - **Slot no longer connected**
    - Two new reports in a row from its panel list its slot as not connected (`isConnect` 0) or with another battery's serial in it (`slotNow`), and no panel whose reading is current lists it in a connected slot.
    - A listing another panel left behind when it went offline, stale or into a replay does not hold the alarm. The notice says "Ended:"; whether it cooled is not known.
    - A body is read key by key: one that leaves out the slot, its serial or its connect flag, or shows another slot connected with no serial, neither raises nor ends anything.
  - **Slot still giving readings**
    - A slot listed as not connected that still gives the battery's serial, a hardware link and a temperature at or above the info line keeps the alarm: a reading at or above the standing level's own line is counted as any other and can raise the level, and one under it is held, with a detail that says so.
    - An alarm that ends on its slot's connection leaves the audible set like any other, so the spoken all-clear can follow it.
  - **Records of each change**
    - A change of level is a new id, and the id it replaces resolves with a "Replaced:" notice. Every id that leaves the set has a transition record in the module, and the monitor resolves a `temp-slot-` id only on one (see the monitor chapter).
    - An error in the pass costs that pass's readings, never a standing alarm: every episode is emitted on every evaluation, with a short detail when its own cannot be built.
  - **No cold-side alarm:** the offset is from the hottest cell, and the panel's glitch is a reading near 0 °C.
  - **Delivery** as the cell alarms: no quiet-hours flag (a critical breaks through only with `CRITICAL_BREAKS_QUIET_HOURS`), a critical is never muted (`isNeverMutedAlert`), a warning is shelvable with its battery (`temp-`, named by `sourceSn`).
  - **State:** kept per battery (level, streaks, last counted reading, the readings counted in the 10 min up to it, peak, latched name and Core number) with its transition records, in `panel-slot-temp.json` beside the DB (no override of its own).
  - The file is written atomically after an evaluation that changed it (a new reading alone at most once a minute) and read before the first evaluation.
  - A restart keeps a standing alarm, does not push again one with a notification on record, and treats one whose push had not gone out as new (a warning's waits out the debounce; `bootSeedNotified`).
  - The restored level holds until a counted reading confirms, changes or ends it, or one of the other ends above applies. The reports seen from each device, which of them was last counted and the count of the battery's own new ones are never written.
  - **Limits:** an older cached body that this process had not read before is counted, at any time (after a restart only the first body is known to be a possible repeat). So is one served again after 60 others.
  - Three such bodies of a Core can end an alarm that stands, when no counted panel reading of the last 10 min is above their hottest temperature.
  - A report whose compared readings are all those of one of the last 60 is not counted even when it is new, so on a panel with few loads a return to a temperature of the last hour can raise, lower or end a level late, and does not while the reports go on repeating earlier ones.
  - **Replay latch and resting Cores**
    - A panel whose circuit, grid and pool readings do not move at all is latched as a cloud replay (five equal bodies over at least 4 min), and no alarm is raised, changed or ended from it while it is, whatever its slot temperature does.
    - A Core listed online whose cell temperatures and voltages stay the same, or only repeat earlier ones, for 10 min is covered like a silent one, so this alarm can stand for a Core at rest whose own cells read under their lines; and one that stands waits for a single pack whose readings do the same.
    - A host clock set forward by more than 10 min makes the counted panel readings look that old at once.
  - **Packs missing from the telemetry**
    - With no alarm standing, one pack's new cell readings are enough for its Core to count as reporting, so no alarm is raised here for a pack that is gone from the telemetry of a Core whose other packs report.
    - An alarm that stands does end on those other packs once, for 10 min, no panel reading above their hottest temperature has been counted.
    - Either the readings counted are not above it (a missing pack a few degrees hotter than the others is not told from them), or none is counted.
    - None is counted with the panel offline, stale, replayed or repeating earlier reports, its slot not read, or listed as not connected and read under the alarm's own line.
    - A slot that read hotter than every cell of a Core that reports all its packs would keep its alarm beside that Core for as long as it did; that has not been seen (2.1).
  - **Unplugged batteries:** A battery unplugged from a slot that goes on giving its serial, a hardware link and a temperature at or above the info line keeps its alarm until one of these changes or its own cells end it. There is no owner clear; an episode whose panel has left the account, for a battery that reports nothing of its own, holds with that cause.
- `soc-low-<SN>-<pk>` (warning) — pack SoC ≤ `PACK_SOC_LOW_PCT` (10%).

Online bench spares (a serial in the bench-spare floor — `BENCH_SPARE_SNS` when set, which replaces the built-in `SPARE_DPU_SNS` list, else that list — and not a connected panel source) get `annunciate:false` stamped on **every** alert they emitted this DPU block (dpu-err, mppt-*, vdiff-*, soh-*, soc-low, temp-*, ems-volt, imbalance) except the `isNeverMutedAlert` ids (critical Thermal, `cell-ovp-*`, `pack-defective-*`).

**`muteReason` (v1.187.0).** Every site that sets `annunciate:false` also stamps `Alert.muteReason`, the policy in words.

- **Reasons and their sources**
  - `MUTE_REASON_BALANCING` / `MUTE_REASON_PLATEAU` come from the vdiff gate. `MUTE_REASON_BENCH_SPARE` is the alerts.ts spare stamp — offline, stale and online — which overrides a balancing or plateau reason because it outlives them.
  - `MUTE_REASON_OFF_PANEL` or the spare reason comes from the monitor's own roster gate (`applyRosterMute` / `monitorMuteReason`), which likewise replaces a condition gate's reason on an alert whose subject is on the roster lists. `MUTE_REASON_REMEDIATION` is the telemetry-blind remediate-first hold, and `MUTE_REASON_CLOUD_OFFLINE_MQTT_LIVE` (**v1.187.10**) the offline onset hold.
  - `MUTE_REASON_MAINTENANCE` (v1.197.0) is a Core's maintenance window, stamped by the monitor's `applyMaintenanceMute` with `shelvedUntilMs`; see the alert monitor's maintenance windows. The rest are the self-baseline's own reasons (cooler MPPT, load-explained MPPT, regime shift).
- **Where the field is read**
  - It is diagnostic only — `annunciate` alone is the gate. A test pins that the field is read nowhere but the silent-critical log line (`silentCriticalLine`) and its edge detector (`silentCriticalEdges`).
  - The log line names the title, the subject (`notifyLocator`: device, pack and pack serial tail) and the reason, and says "reason not recorded" rather than guessing one.
  - The edge detector logs once per (id, reason), so a critical whose muting policy changes mid-episode is logged again with the reason now in force.
  - *v1.187.10* — and the boot-yellow drop line (`bootYellowDropLine`), which names why a held warning still present no longer counts.

**SHP2:**

- `shp2-below-reserve` (critical off-grid, less in one state under our own raise (v1.226.0, chapter 12); on-grid a warning with explicit `priority: 'medium'` (v1.81.0), or info while the night-charge plan holds the reserve raised (`getReserveArbitrageRaised`, title "Backup filling to arbitrage reserve"); SHP2) — `backupBatPercent <= reserve` (INCLUSIVE, matching `runwayAlarm.belowReserveFloor`; the pool pins at exactly the integer reserve for hours nightly). `reserve = backupReserveSoc ?? 15`.
- `shp2-near-reserve` (warning off-grid, info on-grid or in that one state, v1.226.0) — `reserve < backupBatPercent < reserve+10`.
- `shp2-src-err-<slot>` (critical, SHP2) — energy-source error code `errorCodeNum != 0`, **debounced** by the same `DPU_ERR_DEBOUNCE_MS` per `<sn>:<slot>` onset.
  - **Code in text and voice:** It is the source device's error code, not a count (v1.45.0), and is carried as `fault: err<code>`. Since v1.230.0 the detail ends with whose code it is and what EcoFlow's public list or (v1.230.1) its app says of it (`ecoflow/errorCodes.ts`). The voice says "The battery unit in slot N reports error code C.", or, for a code only the app explains, its name and the app's number: 63 is 1063.
  - **The three-minute clock**
    - A change of code keeps the clock (v1.220.2). A body that says nothing of the slot (no error code for it, or the slot not listed as connected) neither clears nor runs the clock, and after 30 min of such bodies the next error starts its three minutes again.
    - A clock that had not stood longer than three minutes when its slot went unread (no alarm raised) is kept through 3 min of them only (v1.220.3; until then one such body cleared the clock, and a standing alarm left the list for about four minutes).
    - Two short errors add up to an alarm only when three unread minutes or fewer lie between them, with no reading of the slot as clear.
  - **Replays and failed polls:** An empty reply, a failed quota call, a panel listed offline and a body the cloud repeats are no new reading: the clock runs on through them, so an error read once just before a replay is raised after three minutes. While the panel is listed offline the error is off the list; it is raised at the first answer that still reads it.
  - **How it ends**
    - It ends only on a reading of its slot as connected with code 0.
    - A slot the answering panel leaves unread freezes it (on the list too since v1.225.0), and after 30 min unread it ends with "Ended: Energy source error no longer read" (monitor chapter, *An input that cannot be read is not an end*).
    - An end that was already owed when the slot went unread is closed the same way (v1.220.3).
- `shp2-src-hw-<slot>` (warning) — slot `isConnected && !hwConnect`. A body that leaves the slot out does not end it: the last verdict is held until a body lists the slot (`srcHwLinkIssue`, v1.220.2). The held verdict is in memory; after a restart the boot sweep holds the delivered record while the panel answers without listing the slot, and a slot left unlisted through the whole hold ends it with "Ended: Source link issue" (v1.220.3).
- `circuit-overload-<primaryCh>` (warning) — paired-circuit watts ≥ `capacity * 0.9`, where `capacity = breakerAmps * (isSplitPhase ? 240 : 120)`. It names its panel (`sourceSn`, v1.220.1), so a panel that goes dark under the load does not read as the load having ended. An end at 0 W, or with the circuit unread, is pushed as "Ended:" with the circuit's present reading, because a tripped breaker reads the same as a load that was switched off; a load read under the limit keeps "Resolved:" (`endNotices.ts`, v1.220.2).
- **Secondary panels (v1.185.0).** On a multi-panel plant, `secondaryPanelAlerts` gives every panel other than the house panel the same reserve pair, source, circuit, reserve-blind and SoC-band alerts. Their ids carry a `-<serial>` suffix (`familyOf` stops at the serial, so every family rule applies) and their titles lead with the panel's name (of the source and circuit alerts, their details). Each reads its own panel's grid verdict and has no arbitrage posture: on grid at or below reserve is always a Medium warning (§2, *Two panels (v1.185.0)*).

**A Core out of the panel's backup pool (v1.208.0, `poolOut.ts`):**

- `shp2-pool-out` (warning; critical on a qualified reading; SHP2; `shp2-pool-out-<panel serial>` on a panel other than the house panel) — the panel's pool capacity is short of the sum of its source slots' capacities by one whole slot or more. On 2026-11-14 the capacity fell from 92.16 to 61.44 kWh and the slot delivered 0 W for 44.5 hours while the panel listed it as connected with `errorCodeNum` 0: neither slot rule above could fire, and nothing was logged or recorded.
- **Where it runs.** `SnapshotStore.setDeviceQuota` folds every REST body of a panel through the pure `advancePoolOut`, with the raw quota map (never the projection's held trio), the body's arrival time on the store's clock, its content witness and the shadow latch as it stands after the poll.
  - **Reading the fields:** `ecoflow/poolDiag.ts` reads the fields: a missing key is null, never false or 0; an enum is taken by name or by integer; no meaning is attached to a code, a flag or an error-list entry. The reader's output is held in a store side map beside the raw map, not on the projection (which is cloned to the worker and served to clients).
  - **Emitting the alert:** `computeAlerts` emits the alert from the store's state (`ConnectivityContext.poolOutBySn`), outside the online-and-projected gate, after every panel's reserve pair, under the id and the panel name the store latched at the raise (so it is emitted with no device list at all).
  - **Choice of spoken alert:** Which one alert the spoken message names is `pickPrimaryAlert`'s choice, and there this alert yields to every other candidate of its level; "Backup at or below reserve" is not a candidate (it has its own announcer and is left out of `conditionNamePool`).
- **Observations.** A body is skipped, and moves no counter in either direction, when the panel is listed offline, no witness can be formed or the latch is set.
  - **Other bodies skipped:** A body is also skipped when its witness is among the last 30 the tracker itself kept (persisted, so a replayed body is not counted after a restart either). The same holds when the raw trio is absent, zero or incoherent, or a roster slot has no `isConnect`.
  - **After repeated skips:** After 5 consecutive skips of one kind a defined vote replaces the skip: a zero capacity with a reference reads as every slot out, an absent capacity as capacity unknown, an absent `isConnect` as a slot the panel no longer lists.
  - **Capacity that cannot be judged**
    - A usable observation whose capacity cannot be judged (a roster slot with no capacity on record, a capacity above the reference, a shortfall that is not slot-sized, a slot not listed with the capacity unchanged) is noted in the log when its reason first appears and every 30 minutes.
    - One clock runs through skipped and unjudged bodies alike: after 30 minutes with no capacity verdict while the panel is fresh, one WARN line names the reason. A gap of more than 15 minutes between such bodies (a restart, an outage) starts the clock again.
- **Signals.**
  - CAP: E is the sum over the reference roster of each slot's `devInfo.fullCap` (its reference value when the current one is 0 or absent) and K the raw `backupFullCap`; healthy within 1,024 Wh with every roster slot listed connected, a fault when E − K matches a non-empty proper subset of the slots within 1,024 Wh, unknown otherwise.
  - PCT: the pool percent is more than 1.5 points from the roster's capacity-weighted mean and within 0.75 of the mean without exactly one set of the size CAP gave.
  - FLOW: with no slot charging (channel or AC input above 50 W) and at least 300 W delivered in total, a slot expected to carry at least 150 W delivers under 0.2 of its share, the shares taken by percent above the reserve.
  - FLAG: a slot value that differs from its reference and from every other slot, or a non-zero `errorCodeNum`. FLAG is quoted and recorded; it never names a slot, shortens a dwell or blocks a clear.
- **Classes and the raise.** STRONG is a CAP fault on an observation where PCT or FLOW also reads fault. Any other CAP fault is SLOW, unless every slot carries its share: that one is held, not counted.
  - **Unlisted slots and lone signals:** A slot the panel itself no longer lists as connected, or that reports no capacity, is named by CAP and still waits the 15 minutes. Percent or power pointing at a slot without the capacity is logged and recorded, never alarmed.
  - **Dwells and the flap rule:** The alarm is raised at 6 STRONG observations spanning 10 minutes, or at 15 counted observations spanning 15 minutes; the third loss step of at least 2 consecutive fault observations inside 60 minutes raises too (the flap rule: the only raise with no dwell behind it).
  - **When a streak ends:** Three consecutive healthy observations spanning 2 minutes end a streak; one does not. A gap of more than 15 minutes between counted observations starts a streak again.
- **What a raise latches.** A streak's count is the smallest its observations support ("at least k slots short").
  - **Larger and smaller shortfalls**
    - An observation more slots short counts toward the dwell, changes neither the count, the capacity nor the names, and runs a dwell of its own (`more`); an observation fewer slots short takes the streak over, and the count it replaces keeps its tally.
    - The raise latches the largest count whose own observations have met a dwell, with that count's capacity (the severity reads it); a larger count still on its way goes on as the episode's pending change.
  - **When slots are named:** A set is named only from 6 observations naming it over 10 minutes (the STRONG dwell's numbers): otherwise the raise is count-only, the set its observations agree on goes on as the pending change, and it is latched, with a log line and no second push, when they have named it that long.
  - **Observations naming different slots**
    - Observations that name different sets establish none, before a raise and after it. Inside an episode an observation that names the latched set ends a pending rename (two slots named by turns do not flip the title).
    - An observation that only counts, at the latched count, keeps a pending name from ageing out between the observations that name it (a slot seen for two minutes in every twenty is still named at its sixth).
  - **After a flap-rule raise**
    - A raise by the flap rule latches the count and capacity of its third step's observations with no dwell behind them (`episode.unconfirmed`, the step's own tally).
    - The severity does not read that capacity until counted observations at the latched count or above have met a dwell, or until a set change brings a capacity confirmed by a dwell of its own.
    - The first of these dwells is counted by a streak's own rules: the tally starts again after a gap of more than 15 minutes and after three healthy observations spanning 2 minutes. Observations fewer slots short do not count.
- **The reference.** The roster, each slot's capacity, the pool capacity and the flag values, adopted with one log line after CAP has read healthy for 6 observations over 10 minutes, and never while a streak or an episode stands (a streak whose last counted observation is past the 15-minute gap is over and holds nothing back).
  - **Larger or missing reference:** A capacity above the reference that matches the slots now listed, held for the same dwell, enlarges it. With no reference on file the roster is the slots the panel lists as connected: a reference adopted then that leaves a slot out is logged at WARN, because a Core already out in that slot is outside it and cannot be told from an empty slot.
- **Identity.** The count and the slots in the title ("Core out of the backup pool: slot 1") and in `fault` (`out:<slots or ?>;k=<count>`) are latched at the raise.
  - **Changing count and slots:** The count and the slots change only on a set change confirmed by a dwell of its own observations, which is logged. A larger count or another name comes through the pending change, fewer slots short through a pending decrease that one observation at the latched count ends.
  - **Id and panel name:** The alert's id and the panel's name are latched at the raise as well, kept with the state and let go at the end. The alert is therefore emitted with no device list (a restart into a cloud outage), and a house pin that moves between two panels does not move a standing alarm to another id. A second alarm never takes an id that is held.
  - **The detail text**
    - The detail is rebuilt each pass from the newest usable observation. It says which count the alarm stands at when that observation is short by another count than the latched one.
    - While no slot is latched it says what the observations so far point at ("2 readings since 23:10 point at slot 1, and a slot is named only from 6 such readings over 10 minutes").
    - It names the last whole reading as the one before the shortfall (before the latest dip, for a flap raise), and quotes the panel's codes and differing flags as sent. It says when that observation is more than 5 minutes old.
  - **What the voice reads** is not the detail: `poolOutSpoken` gives one short sentence of the capacity in the tense of its reading, and a second for the grid when it made the alarm critical ([chapter 10](10-audible-broadcast.md)).
- **Severity.** Warning. Critical when the dwell-confirmed counted capacity is under half the reference (never the capacity of a flap raise that no dwell has confirmed).
  - **When the grid is absent:** It is also critical when the grid is known absent on the last 3 usable observations, each at most 5 minutes old. Known absent means that the add-on's verdict for that pool says not present and not merely unheard, and the panel's own `gridSta` is numeric and not 1.
  - **Unknown or returning grid:** An unknown grid holds the severity in force; three consecutive usable observations with the grid present on both sources return it to warning. The alert monitor wires the verdict (`livePoolGridBackstop`) into the store; with none wired the grid is not known.
  - **The log line** of a severity change names what moved in that step: the grid flag, or the capacity the severity reads.
- **The clear.** CAP healthy on every counted observation for 18 observations over 30 minutes always clears. With power or percent evidence for the named slot (it was seen carrying its share, or the percent was consistent while it was separable), 6 observations over 10 minutes suffice. PCT, FLOW and FLAG never block a clear. A restart, a skipped observation, a missing panel, a held trio and age never clear it.
- **State.** `pool-out.json` beside the database inside the add-on, and nowhere elsewhere (a constructor option names the file in tests), written atomically on a change and otherwise at most once a minute while a streak or an episode stands.
  - **Files that cannot be used**
    - A failed save removes the file; a file in a directory that cannot be written is not restored.
    - The load is contained (a value that cannot be restored starts every panel empty and is logged), and a file that could not be read, in whole or in part, is kept as `pool-out.json.unread`.
    - What could not be restored is logged at WARN, through the warn sink, in the order found (with a Core out it is the only line that says why the alarm is gone); what was restored, at INFO.
  - **Home Assistant after unread state:** After such a start `ecoflow_pool_core_out` reads unknown, not off, for a panel whose reference leaves out a slot the panel's data holds, until a start that restores a file.
  - **After a restart**
    - After a restart a standing episode is in the alert set at the first pass, before any body arrives, and a streak is carried only when the next observation comes within 15 minutes of its last, by the bodies' times.
    - An episode restored with a notification on record is not pushed again; one restored with none (a restart between the raise and its push) is pushed by the process that restored it (`bootSeedNotified`).
- **Delivery.** `poolOutDelivery(severity, inQuietHours)` is the one statement of the policy: pushed at any hour with no quiet-hours hold, with the detail as the push body (`Alert.pushInQuietHours`, which the monitor reads where it decides whether an alert breaks through the notify quiet hours).
  - **Debounce and failed sends**
    - The monitor reads the flag in three places: the quiet-hours decision, the push debounce and the hold after a failed send. The debounce (`DEBOUNCE_MS`, 60 s) does not apply: the tracker's dwell has already held the alert.
    - After a failed send the alert stays eligible, and the send is tried again after 20 s and then at waits that double to 10 minutes, for a critical to 60 s.
    - The digest never stands in for it, with one exception since v1.220.3: a failed rise that has eased back to the level already pushed is reported by its digest line alone.
  - **When the push goes out:** The push therefore goes out at the evaluation after the raise; an escalation to critical is dispatched at the next evaluation. An alarm raised after the one on record ended is pushed as a new one ([chapter 8.2](08-2-alert-monitor.md)).
  - **Speech** follows the broadcast's rules for every alert; nothing reads the function's `speak` output, which states what those rules give under the shipped options and is pinned to them by a test.
- **Containment.** A failure in the fold, its log lines, a capture or a save does not stop the store from taking the panel's body.
  - **Standing alarm and other alerts:** A standing alarm whose detail cannot be built is emitted under its latched title, fault and severity. One panel's entry that `computeAlerts` cannot read costs that alarm and no other alert.
  - **Boot sweep, recorder, Home Assistant:** The store's two answers to the boot sweep and the monitor about an end on file (`poolOutOrphanReleased`, `poolOutEndedSince`) read "held" and "no end" on a state they cannot read. The return notice falls back to the usual resolve text. The recorder writes every other series. The Home Assistant state reads unknown. Each failure is logged once at WARN.
- **A deliberate removal** raises the same alarm with the same neutral text and keeps it standing: no control accepts the smaller pool.

**Reserve-alarm-blind compensating alert (F3):**

- `reserve-alarm-blind` (warning; critical after `RESERVE_BLIND_CRITICAL_MS` off-grid) — the entire reserve chain keys off the SHP2 backup-pool %; when that reads null (cloud wedge) for ≥ `RESERVE_BLIND_AFTER_MS` (15 min past the grace hold), this says the reserve alarm is *blind right now*.
  - **Fallback ladder it reports**
    - Reports the `housePoolFallbackSoc()` fallback ladder: `homeFleetMeanSoc` on a one-panel plant, the house panel's own Cores on two (v1.185.0). It is resolved on the roster the ladder reads (`lastKnownHomeRoster()`, the set index.ts publishes and hands socLadders.ts; v1.187.22).
    - Without it, a panel whose sources lost `isConnected` fell back to the stale `SPARE_DPU_SNS` literal here while the ladder used the remembered roster, and the push could name a mean ~20 points off the ladder's.
  - **Onset across a restart**
    - Listed in `ENERGY_STATE_FAMILIES` so the auto-silencer can never eat it. **v1.187.4** — the onset survives a restart (`pool-unknown.json` beside the DB, refreshed by the poll loop) when the add-on was down at most `POOL_UNKNOWN_CARRY_MAX_GAP_MS`.
    - Until its pool is read or its alarm stands, a carriable entry keeps the alert set unsettled. **v1.224.0** — the onset of every outage is on that file from the poll that shows it, and only a reading of the pool takes it off ([chapter 2](02-1-cloud-protocol-and-snapshot.md), *The onset across a restart*).
    - Before, a panel listed offline, which keeps its last percent, was not on it.
    - Before, the alarm was absent for 15 min after every restart and came back as a warning until boot + 60 even when it had been critical. **v1.195.0** — the file believes an episode of up to `POOL_UNKNOWN_MAX_EPISODE_MS` (366 days; 7 before): a panel dark for more than a week lost its onset at every restart.
  - **A panel not read yet:** A panel not read since the restart keeps the set unsettled only until its own carried alarm is raised (`darkPanelBlindRaised`: its onset at least `RESERVE_BLIND_AFTER_MS` old); until v1.197.1 that was a panel other than the house panel, which had no reserve-blind alarm while it had no projection and so stayed pending until it reported.
  - **Read-only data directory**
    - The file is not carried when its directory cannot be written at start-up (`poolUnknownDirWritable`: a read-only `/data` could neither update nor remove an onset that cleared, and carried, a pool that read again after the last save raised a false off-grid critical with an inflated age).
    - The line `backup-pool: N pool-unknown onset(s) on file are not carried — …` says so. Each panel's clock then starts in this process (at its first listing, for a pool not read since), and its entries are never written back.
    - The panel holds the alert set unsettled by the same rule: until it reports or its own alarm, timed from its first listing, stands. The residual: a `/data` read-only in the previous process and writable after a host reboot is still believed (nothing on disk can record the retirement).
  - **The pinned house panel with no projection (v1.197.1).** `findShp2` resolves a flagged panel without a projection to nothing (no singleton path may stand another panel in for it) and `secondaryPanels` leaves the house panel out.
  - A house panel the cloud had not returned a body for since the restart therefore raised no reserve-blind alarm at all: the house pool was dark with only the grid-offgrid info on screen.
  - `pinnedDarkHousePanel` finds it (the panel the store flags `housePanel`, with no projection), and it raises this alarm (the same id, words, family, debounce and escalation) from `darkPanelBlindSince`: the earlier of the onset the store would carry and its first listing in this process.
  - **First listing and grid verdict:** That listing is the cold-boot grace: nothing for `RESERVE_BLIND_AFTER_MS` while the first quota may legitimately take a while. Its grid verdict is its own pool's (`poolGrid`) on a multi-panel plant, its fallback its own Cores (`housePoolFallbackSoc` covers a panel with no projection), and the pending rule counts it as raised by the same comparison.
  - **At the first projection**
    - At a panel's first projection the store hands over: a pool still unknown keeps that onset (`applyBackupPoolGraceHold`: the earlier of the carried onset and the first listing, never later than now).
    - The alarm is therefore not withdrawn with a "Resolved" push and back 15 minutes later, a warning until 60 minutes after that projection. A pool that reads ends it. This holds for a dark secondary panel too, whose clock restarted at its first projection before.
  - **Missing panel or no pin:** A pinned panel MISSING from the account (another panel is on it) is unchanged: no panel carries the flag, the `shp2-multi-panel` critical ("House panel not on the account") stands, no reserve-blind is raised for it and its carried onset stays pending. With no pin, a dark panel is a secondary one (`reserve-alarm-blind-<serial>`).
  - **Review (v1.197.1).** (a) The alarm names its panel (`sourceSn`, as a secondary panel's does), so the monitor's falling-edge evidence gate holds its vanish while that panel has no fresh data. A dark pinned panel leaving the account no longer pushes "Resolved" for a pool still unread.
  - (b) A one-panel plant's pinned panel that three lists leave out stays the house panel (`resolveHousePanel`'s `mapped`).
  - Dark, it became a secondary panel, and the alarm moved between `reserve-alarm-blind` and `reserve-alarm-blind-<serial>`, a "Resolved" push and a new critical at each move. (c) The onset of a panel dark since a cold boot is saved in `pool-unknown.json`, so a second restart while it stays dark carries it.
  - Before, the critical was absent 15 min (the boot orphan sweep pushed "Resolved"), then a warning until 60 min after the new listing. (d) The monitor builds its connectivity context after the HA refresh, so a first quota landing during that await no longer drops the alarm for one pass.
  - **Panel no list names:** The residual: on a one-panel plant whose pinned panel no device list names after a restart, the panel is not in the device map and the census is empty, so the pin reads `none`, not missing. No alarm here describes that pool.
  - **What ends a standing alarm**
    - *v1.220.2* — a standing alarm keeps its onset and ends only when the pool has been read (`standingReserveBlindSince`). A one-pass flip of the panel's online flag no longer ends it and starts it again as a new warning.
    - Neither does a body the cloud replays from before the outage: the shadow latch set, or a body with a twelve-channel witness and no new content since the alarm last read the pool blind. A body with no witness is believed.
    - Since v1.223.0 a reading of the pool is a body whose own pool figure the store took (`DeviceSnapshot.poolRead`).
  - **Bodies without own pool figure:** A new body without one (the store shows the percent of before the outage over it for three minutes, and a replayed body keeps that hold fresh), an older copy served again and a body whose figure the store refuses do not end it, nor does a host clock set back. Nor does an answer that came more than five minutes after the panel sent it ([chapter 2](02-1-cloud-protocol-and-snapshot.md)).
  - **Memory of bodies and record**
    - The memory of bodies seen is the running process's. Since v1.220.3 it starts from the witness the process before it saved (`shadow-witness.json`), so the body of before a restart, replayed, is not new content and does not end the alarm. With no witness on file the first body is new.
    - Since v1.225.0 those of the last hour are on file, so of two old ones served in turn neither is new. A second panel's standing alarm is kept on the monitor's record like the house panel's.
  - **Which figure the ladder reads**
    - Since v1.220.3 the alarm says which figure the audible ladder is fed, by the ladder's own rule (`socLadders.ts`: the panel's pool percent while the snapshot holds one, else the Cores' mean).
    - While the snapshot holds a percent for the panel, kept through an outage or replayed, the text is "The SoC alarm ladder is reading the panel's last pool figure (N%), which is not live, so it is not following the pool".
    - The mean of the pool's Cores listed online follows, as a reading of the pool. Once none of them has brought anything new for `LADDER_PANEL_KEPT_MS`, that mean is given as the one last read, with its age.
    - Where there is no such mean, what follows is "It has no mean of the pool's Cores to read now". The fact row is `Alarm ladder reads`.
  - **Wording about the Cores:** The sentences speak of what the ladder has to read and not of the Cores: "No home Core is reporting", said until v1.222.0, was also said while they were heard on their streams, and of a pool whose Cores the add-on did not know.
  - **When the figure may be live**
    - In one state the figure may be a reading: the panel is listed online, the percent shown is its newest body's own (v1.223.0: not one the store holds over it), and that body brought new content.
    - The body must have been read since the panel was last listed online and no more than three minutes ago (`RECORD_FRESH_MS`, the recorder's measure of a reading). That age is counted on the host clock either way.
    - After that clock is set back the figure is a possible reading while the clock reads within three minutes of the body's stamp, before or after.
    - That can be later than three minutes after the body, for a window of six minutes at most; an exact age needs a clock that cannot be set back. The state happens while the alarm still stands on the replay latch (the latch releases at a second new body).
    - There the text is "…(N%), which is not confirmed as live" with no consequence clause, since the ladder has just been fed that figure and may have spoken on it (`blindLadderFigure`).
  - **The spoken form**
    - The voice cuts a detail at the last sentence end inside 200 characters, where this sentence does not fit beside the lead. The alarm therefore carries a spoken form of its own, since v1.222.0 in every state and in both languages (`blindAlarmVoice.ts`).
    - It says how long the panel has been unread, then what the ladder reads, in the longest wording whose whole announcement fits one spoken pass ([chapter 10](10-audible-broadcast.md) gives the words and the lengths).
    - The rest of the lead, the Cores' mean and the advice stay on the push and the card.
  - **With no pool percent**
    - Only with no percent (a body without pool figures, or no projection since a restart) does it say the ladder is running on the mean of the pool's Cores listed online, or is fully dark, with the `Fallback ladder` fact row.
    - The device list goes on calling a Core online while its polls fail or its old body is served again, and the ladder is fed that mean all the same.
    - Once none of the Cores counted has brought anything new for ten minutes, the card, the push and the voice call it an old mean and say that the ladder is not following the pool (v1.222.0; `housePoolFallbackNewestAtMs`, `panelMeanNewestAtMs`).
  - **Ladder off, second panel:** With `BATTERY_SOC_ALARM_ENABLED` off no ladder runs, and the card, the push and the voice say that it is switched off (v1.222.0; before, that it was reading the panel's last figure or the Cores). A second panel's alarm follows the same rule with its own Cores.
  - **Earlier wording:** Until v1.220.3 the text named the Cores' mean as the ladder's figure, or called the ladder fully dark, in every case, while the ladder sat on the kept percent ([chapter 5](05-runway-and-soc-alarms.md), *SHP2-blind failover*); `test/ladderPanelOutage.test.ts` holds the sentence, written and spoken, against the baseline the ladder's engine saves.
  - **Stand-in beside the figure:** Since v1.221.0 the ladder is fed the lower of the kept figure and the pool's stand-in (chapter 5, same section), and where it holds a stand-in beside the figure this alarm prints, the sentence is the ladder's own account of its last tick (`socLadders.ts` `feedOf`, handed to the monitor by `setLadderFeedSource` and read as `ConnectivityContext.ladderFeedOf`; `blindLadderStandIn`).
  - **Stand-in below the figure**
    - A stand-in below the kept figure, read within ninety seconds (`BLIND_STAND_IN_READ_MS`): "The SoC alarm ladder is reading the mean of the pool's Cores (19%), which is below the panel's last pool figure (80%, not live)."
    - An older one: "…is holding the last mean it read of the pool's Cores (39%, 12 min ago), which is below the panel's last pool figure (80%, not live): it is not following the pool.", and after it the sentence on the Cores listed online, whose REST bodies can go on arriving where their streams are silent.
  - **Stand-in at or above it:** A stand-in at or above the kept figure, read within ninety seconds: "…is reading the panel's last pool figure (80%), which is not live; the pool's Cores read a mean of 85%, and the ladder takes the lower of the two." An older one at or above it changes nothing: the ladder reads the kept figure alone, and the text is that of a kept figure.
  - **Clock, mean and rounding**
    - A stand-in stamped ahead of the host clock (the clock set back) is never a reading: the ladder is holding it, and no age is printed. The mean of the Cores listed online is not printed beside a stand-in that is read: it is the same mean, a minute apart.
    - The spoken forms use whole percents; two figures that print as one whole percent and differ are written to a tenth on the push and the card.
  - **No stand-in held:** Where the ladder holds no stand-in beside the printed figure (no Core heard on its own stream for half an hour, which is every plant with no Core reporting; an account one tick behind the snapshot; none in this process), the sentence, the spoken form and the fact row are those of a kept figure.
  - **Grid verdict with Cores read**
    - Where the ladder reads the Cores in place of the kept figure, now or held, this alarm is also judged by the grid verdict that ladder goes by (`ConnectivityContext.ladderGridOf`, from `ladderCardGrid`: `livePoolGridBackstop` with the Cores' percent, which counts for the reserve floor beside the kept one).
    - By the kept 60 % alone the pool stood far from its reserve, a grid that was only declared was trusted, and the alarm was a warning that said "The grid is available as backup" beside a spoken "Critical alarm. Backup pool at 10 percent. Restore charge immediately."
  - **Cores at the reserve floor**
    - With the Cores at the reserve floor and nothing but a declaration for the grid (`reserveBlindGrid`: the verdict on the kept figure trusts it, the ladder's does not) it is critical from `RESERVE_BLIND_CRITICAL_MS`, on the card and in the push.
    - It says why: "A setting or a grid sensor says the grid is there. With the pool at its reserve by its Cores and no import measured, the ladder does not count on it." Its title stays "Reserve alarm blind", without "off-grid": the add-on publishes that grid as present.
    - That is the loud side: where the grid does carry the house and only the panel is dark, it is a false critical.
  - **Voice for that critical:** The voice takes it as the warning it was (`voiceSeverity`). A red names one alert and holds back the lines of the two minutes after it, so a red of its own stood in the place of "Alarm system is blind" and could cost the ladder's own next level. `test/ladderHeardInTheHouse.test.ts` plays such nights through the ladders, the monitor and the broadcast engine together.
  - **Reserve raised by night charge:** A house pool that rests on a reserve the night-charge plan holds raised (`getReserveArbitrageRaised`) is at no floor of the owner's: until it is down to the owner's own reserve (`getOwnerReserveFloorPct`, and the slack), the ladder's verdict is left out and the alarm is the warning it was.
  - **Account not renewed:** An account that no tick has renewed for thirty minutes (with the whole cloud out nothing ticks the ladders) is no longer what the ladder reads (`feedAsOf`): the alarm then says what it says of a ladder with no stand-in, and is judged by the verdict on the kept figure.
  - **Second panel and tests:** A second panel's alarm says the same of its own ladder and its own Cores. `test/ladderStandInOutage.test.ts` holds each state on the real store, `test/ladderOutageCards.test.ts` the grid verdict, and `test/ladderFeedSourceMonitor.test.ts` the hand-off through the monitor.

**Backup-pool SoC ladder:**

- `backup-soc-<pct>` — one on-screen alert for the lowest SoC threshold the pool is at/below, on the ladder the audible SoC alarm speaks at (`BATTERY_SOC_THRESHOLDS`): `BATTERY_SOC_LADDER` when it parses to at least one rung, else the built-in **50 / 40 / 30 / 20 / 15 / 10 / 8 / 4 / 2 %**, read once at start.
  - **Hysteresis and severity:** Via `activeSocBandWithHysteresis(socPct, prevBandPct)` (clears only once SoC climbs past band+2, matching the audible ladder's re-arm margin). Severity/priority from `socAlertSeverity`.
  - **Dedup:** suppressed inside the `shp2-near/below-reserve` window when the SHP2 is online (`coveredByShp2Pair`); on a cloud-offline SHP2 the band remains the fallback. The id MUST start `backup-soc` so `broadcast.ts` excludes it from its own chime — the escalating audible SoC alarm is fired separately by `batterySocAlarm`/`socLadders.ts`.

Output is sorted by `SEVERITY_ORDER` (critical=0, warning=1, info=2) then category.

#### 2.3 System data-gap / unplanned-outage EVENTS (`outageAlerts()`)

The recorder persists telemetry blackouts (host power loss / add-on stop / MQTT stall) into a gaps sidecar. `outageAlerts(gaps, now, opts)` turns each recent gap into a WARNING push (ISA medium, or **low** when the gap matched a graceful clean-shutdown marker — a deploy). It is an EVENT, not a condition:

- Stable id `outageAlertId(startMs, durationMs)` = `system-outage-<startMs>[-<tier>]`, where `outageDurationTier` is 0 (<15 min), 1 (≥15 min), 2 (≥1 h), 3 (≥6 h). Crossing a tier changes the id so an in-place-extended blackout re-notifies with its true magnitude.
- `isOutageEventFamily()` (id starts `system-outage-`) → **never** sends a "Resolved:" (`shouldSendResolve` returns false) and is NOT firstRun-boot-seeded (`bootSeedNotified`), so a restart-spanning outage fires on the boot that follows it.
- A **critical** is never firstRun-boot-seeded without a notify-state record either (`bootSeedNotified`, v1.187.0 log review): a critical held silent before a restart (a `vdiff-crit` inside its end-of-charge or charging grace across an auto-update) had no record, was seeded "already notified", and was spoken but never pushed when the grace lapsed. A critical that was pushed keeps its record and stays deduped; one that was not pushes once when it annunciates (a duplicate critical push is the safe direction).
- Every time in the outage and gap texts and in their `Started` / `Detected` / `Ended` facts is written on the site clock (`fmtClock`: `SITE_TIMEZONE`, else the container's `TZ`, else `America/Phoenix`; v1.191.0), never the host's zone.
- `resolveOutageAlertOptions(env)` (NaN-safe via `envNum`): `SYSTEM_OUTAGE_ALERT_ENABLED` (default true), `SYSTEM_OUTAGE_RECENT_WINDOW_H` (24), `SYSTEM_OUTAGE_MIN_MINUTES` (15), `SYSTEM_OUTAGE_RESTART_MIN_MINUTES` (5 — lower floor for restart-spanning gaps).
- `outageTracking()` / `systemOutageFields()` feed HA `system_outage_*` sensors, splitting count into `powerOutageCount` (host down) vs `gracefulRestartCount` (deploys) vs `telemetryGapCount` (cloud stall) so a deploy doesn't poison the power-loss trend.
- **Per-device gaps (v1.155.0).** A ledger record carrying `sn` is ONE device silent past the per-device threshold while the rest of the fleet kept writing.
  - **Title and detail**
    - It renders as its own alert (warning; info where that connection is an advisory). The title is `Device telemetry gap — no data for N min`, and `device` is the store's display name (else the SN, so the push title reads `… — Core 2`).
    - The detail names the device, says the other home devices kept reporting, and says the gap is measured to detection (the device may still be dark).
  - **What the detail says under-counts**
    - It closes on what under-counts (`gapUndercountText`, v1.216.7): for a device no panel lists, anything summed across the fleet in that window (production, load, forecast inputs).
    - For a device a panel lists in a connected slot, it says that this gap does not take the house load or the panel's own readings of that slot (state of charge, watts, temperature) with it.
    - Which devices these are comes from `shp2ConnectedDpuSns` over the store's device map when the alert is assembled, passed by `alertMonitor` as `outageAlerts`' `onPanel`. It also says that sums built from the device's own telemetry in that window under-count (forecast inputs and the 7-day self-consumption totals among them).
    - And it says that the round-trip efficiency, a ratio, may read high or low for the days the gap falls in, or leave those days out.
  - **The id**
    - Its id is `deviceGapAlertId(sn, alertStartMs ?? startMs, durationMs)` = `system-outage-device-<SN>-<alertStartMs ?? startMs>[-<tier>]`, in practice always `-3`. The reason is that a record is filed only once the device has been dark for more than 6 h (`PER_DEVICE_GAP_THRESHOLD_MS`); `alertStartMs` is explained in the paragraph below.
    - The prefix keeps the outage EVENT lifecycle above, and the SN keeps apart devices written in the same batch (and the fleet gap sharing their startMs). `familyOf` rolls them up as `system-outage-device`, and `isEvidenceExemptFamily` exempts them because the id names the dark device. Outage alerts sort by gap start.
  - **Counts and the gaps API:** Per-device records are EXCLUDED from `outageTracking` and every `system_outage_*` field and counted apart by `deviceGapCount()` → `system_device_gap_count_24h` (HA **Device Telemetry Gaps 24h**). `/api/telemetry-gaps` serves `telemetryGapLedgerSummary()` beside the raw ledger: `count` (every record), `fleet_gap_count`, `longest_gap_min` (fleet records only), `device_gap_count`, `longest_device_gap_min`.
- **What the text states (v1.188.1).** A per-device record whose start was moved to the start of the device's held span keeps its id on the start it was first filed with (`alertStartMs`).
  - **Moved and restored starts**
    - The start of the held span is the newest row of the device left in `samples` (its last fresh reading, or a restated row a scan left there: architecture chapter, sections 4.4 and 4.7). The detail and the `Started` fact give the new start.
    - The id, the push and digest dedupe key, does not change, so nothing is pushed again while the alert is listed. A restore of the held span returns the record to that start, under the same id.
    - A record filed at the span's start after the move keeps that start, and the next boot extends it instead of filing a second record.
    - The reason is that its seed, the restored span's last row, lies inside the record's window, or inside the restored span from its start when a replay ran on past the record's end.
  - **Filing during a scan**
    - A Core whose replayed body is still being written is held from the span's start once the scan has moved part of it, so its record is filed 6 h after that start, once, while the replay goes on.
    - That is so also when it wrote between the scan's plan and its move or first after a restart's boot scan (architecture chapter, section 4.7).
    - Where the scan runs, a device still dark at a boot is filed only once the first scan has finished, so the first push states the start the scan re-dates to.
    - A device that comes back while that scan runs is judged when it has finished, from the clock its first write ended, and a record filed for it ends at that write.
    - And two records of one darkness that a move joins are merged into one under the open record's id.
  - **Still dark at a restart:** A record whose alert has aged out of the 24 h window and whose device is still dark at a later restart is extended with a new detection time, and its alert, the same id, is delivered again: once a day at most, as before v1.188.1.
  - **Several devices dark together**
    - With several per-device records overlapping in time the detail says how many home devices were dark at the same time (`devicesDarkAlongside`: the most distinct devices whose records cover one instant of this record's window, a window ending as another begins, or beginning as another ends, not counted), not that one device went dark.
    - Counting every record that overlaps the window, two devices dark at either end of a long record, never together, made three.
  - **Fleet gaps with held readings**
    - An in-process FLEET gap whose record carries `held` reads `No fresh home-device readings reached the recorder for N min (…): the add-on kept checking the fleet, but every home device it had a reading for was held — …`.
    - The record carries it when the evaluations through the silence, none more than 3 min apart and the last that close to its end, found no recordable home reading, and the freshness gate held the devices named (architecture chapter, section 4.7).
    - The text names each device, as a cloud shadow (`the EcoFlow cloud replayed the last payload of …`) or as sending no new readings.
    - A device whose rows were written and then moved by the held-sample scan (`replayed`) is named as `<device> only restated its last readings, which the hourly check moved out of the history as held samples` (`heldGapPhrase`). The alert carries the fact `Type: in-process (held readings)`.
    - With a replayed device the sentence ends `so no fresh reading was recorded (only fresh readings are kept)`, not `so nothing was recorded`.
  - **Nothing measurable, no held set:** When those evaluations also read a home device with fresh content and nothing measurable, never held in the silence (the record's `unmeasured`), it reads `No home-device reading could be recorded for N min (…): the add-on kept checking the fleet, but no home device it had a reading for gave one to record — …; <device> reported nothing measurable`. Without a held set it keeps the MQTT/broker-stall text.
- **Held devices (v1.188.1).** A device the EcoFlow cloud lists offline is filed as a per-device gap too, once it has been silent for more than 6 h of time in which another home device wrote: the recorder no longer restates its held reading as new rows, which had reset its clock (architecture chapter, sections 4.3 and 4.7).
  - **Fleet-wide silence**
    - Time in which every home device was silent is the fleet gap's and counts toward no device, so a fleet-wide outage files the fleet `Telemetry gap` alone, however the devices come back.
    - So does a fleet-wide hold in which the cloud replays the Cores' cached bodies: the content-clock gate stops writing a Core five minutes after its readings stop changing, and replayed bodies written anyway (before v1.188.1) count once the scan has found them held (their restatements are not home inserts).
  - **After a cloud outage** that leaves the Cores held while the panel reports again, each Core is filed 6 h after the panel's first fresh reading: one `Device telemetry gap` alert per Core (info where its connection is an advisory), retrospective and never audible, beside the `offline-<SN>` alerts already standing.
  - **Live alarms:** The offline, stale and blind alarms and the SoC ladder read the live store and are unchanged.

---

### 3. The four learned-alert families (`analytics.ts`)

Learned alerts carry `source: 'learned'` (→ ISA Medium at warning severity). Robust statistics use `median` + `mad` (median absolute deviation) and a MAD-floored modified z (`robustZ(value, med, madValue, floor, zAtFloor)`). Global gates: `Z_INFO = 3.5`, `Z_WARN = 5`.

#### 3.1 Peer-comparison — `computeLearnedAlerts(devices)`

**WHAT.** For each online DPU with ≥3 packs, compares each pack against its sibling packs on four metrics, flagging the outlier. Naturally cancels positional bias.

`PEER_METRICS` (getters return DISPLAY units):

| key | label | category | floor | source field |
|-----|-------|----------|-------|--------------|
| `temp` | temperature | Thermal | 9 °F | `maxCellTemp ?? temp` (→°F) |
| `voldiff` | cell-voltage spread | Battery | 10 mV | `maxVolDiffMv` |
| `soh` | state of health | Battery | 2 % | `actSoh ?? soh` |
| `soc` | state of charge | Battery | 8 % | `soc` |

**CALCULATION.** Per metric: collect finite sibling values → `med`, `m = mad`. For each pack, `absDev = |v − med|`; skip if `absDev < floor`.

- **Score and hysteresis:** Compute `z = robustZ(v, med, m, floor, Z_INFO)` (a bare floor-cross with zero sibling scatter scores exactly `Z_INFO`, not infinity); skip if `z < Z_INFO`. **Hysteresis** (`bumpPeerHit(key)` keyed `metric-sn-pack-packSn`; since v1.173.0 a different pack in the slot re-earns its cycles): require ≥ `PEER_HIT_EMIT_MIN` = 3 consecutive eval cycles before emitting; `prunePeerHitCounts(seen)` resets any key that lapsed a cycle.
- **Warning or info:** Severity: `z ≥ Z_WARN && warnEligible ? 'warning' : 'info'`, where thermal outliers are `warnEligible` only on the HOT side (a cold pack is benign).
- **Low cell spread**
  - *v1.187.1* — the cell-voltage spread (`voldiff`) is one-sided too. A spread LOWER than the sibling median is the healthy direction (a better-balanced pack, or the first pack to report after the knee relaxes, compared with siblings' staler knee readings), so it is never `warnEligible`.
  - It is emitted at info with `annunciate: false` and `muteReason` `PEER_SPREAD_LOW_MUTE_REASON` and a detail that says it is not a fault. It is on screen only: not pushed, not spoken, not counted toward the condition, and (`autoTuneCounts`) not fed to the auto-tune rollups.
- **High side and fixed limits:** The high side, and SoC and SoH in both directions, keep the rule above; `vdiff-warn` / `vdiff-crit` judge every pack against fixed limits whatever its siblings read.

**OUTPUT id** `peer-<key>-<SN>-<pk>` with facts: this pack, sibling median, deviation, peer z-score, flag thresholds.

**A cell-spread warning is pushed, not announced (`voldiff` only, v1.187.21).** A `voldiff` outlier at **warning** carries `audible: false` at any SoC and any spread, and its detail says so ("Cell-spread warnings are pushed, not announced; a cell imbalance at the critical line is announced.").

- **Push, condition and speech:** Card and push are unchanged (`annunciate` is not touched). The outlier is excluded from `conditionFromAlerts` and dropped by the broadcast tick (`speakableAlerts`, the one array that feeds both the level and the spoken message; `pickPrimaryAlert` also refuses it). It reports the same physical signal as the pack's own `vdiff-warn`, push-only since v1.187.12; the pack's `vdiff-crit`, at its fixed lines, is the audible signal for a cell spread.
- **Outliers and gate unchanged:** Info outliers and the low side (above) are unchanged, and so are the `temp`, `soh` and `soc` outliers, whose warnings still raise and voice the condition. The push gate (`risingEdgePushes`) reads `annunciate` only, never `audible`.
- **An evening it spoke:** Once the outlier was the only speakable alert and spoke a yellow: Core 2 pack 4 on an evening discharge at 63-65% SoC, raised at 17 mV against a sibling median of 4 mV and a warning from 20 mV (z 5.6), voiced once its 10-minute speak hold ran out; the same pack's `vdiff-warn` rose at 18:36:59, off the speakers.
- **Before v1.187.21**
  - *History:* from v1.187.0 the audible was removed only at the top of charge: `topOfChargeQuietSpread` on the outlier pack's own SoC (`pk.soc ?? projection.soc`) ≥ `VOL_DIFF_PLATEAU_QUIET_SOC_PCT` with its spread below the critical line.
  - That came after a 2026-09-29 knee in which the first pack to arrive (a ~14 mV deviation) spoke four yellows and an all-clear. At the critical line, the audible was removed while the pack's `vdiff-crit` was held by a bounded mute (`alertMonitor.quietPeerSpreadUnderHeldCritical`).
  - With the warning never audible both were redundant, and v1.187.21 removed them.

#### 3.2 Self-baseline — `computeBaselineAlerts(devices, recorder)`

**WHAT.** Each sensor learns its OWN normal range from history, bucketed by hour-of-day (±1 h window) so daily cycles don't false-alarm. Catches "unusual for itself" deviations peer/threshold both miss. Cached ~5 min (`BASELINE_TTL_MS`).

**Targets** (`buildBaselineTargets`, devices listed online): per DPU — `mppt_hv_temp`/`mppt_lv_temp` (floor 9 °F), `pack{N}_temp` (9 °F), `pack{N}_board` (11 °F); per SHP2 — `pair{ch}_w` for paired circuits and `ch{N}_w` for the rest (floor 500 W, `sustained: true`).

**CALCULATION.** Pull `BASELINE_HISTORY_MS` (14 d) of history; need ≥ `BASELINE_MIN_SAMPLES` (8) samples and ≥ `BASELINE_MIN_SPAN_MS` (2 d) span. Bucket samples within ±1 hour of the current hour-of-day (again ≥8).

- **Deviation and persistence:** `med`, `m = mad`, `absDev = |live − med|`; skip if `< floor`. For `sustained` load circuits: require the excursion to PERSIST — of the recent `BASELINE_SUSTAINED_MS` (30 min) real-time samples (≥ `BASELINE_SUSTAINED_MIN_RECENT`=3), ≥ `BASELINE_SUSTAINED_FRAC` (0.6) must sit on the same side past the floor, else skip (rejects AC-compressor cycling). `z = robustZ(live, med, m, floor, Z_INFO)`; skip `< Z_INFO`.
- **Severity:** `sustained` targets are capped at INFO (a bimodal on/off circuit scores huge z every cycle; the dedicated `circuit-overload-<ch>` absolute alert covers real faults); other targets use `z ≥ Z_WARN ? 'warning' : 'info'`.

**OUTPUT id** `baseline-<metric>-<SN>` (e.g. `baseline-pair6_w-<SN>`, `baseline-pack3_temp-<SN>`), title "… unusual for the hour", facts: current, typical-this-hour, deviation, baseline window (days/samples), z-score.

**Regime-shift absorption (v1.42.0).** The baseline is a rolling 14-day hour-of-day median with no stored model, so a persistent behavior change (for example two AC zones exchanging duty roles) is fully absorbed once the new pattern becomes the window majority (≈ 7 days).

- **Until it is absorbed:** Until then the deviation is real but is a *new normal*, not an anomaly. `regimeShiftDays` (pure, exported) counts trailing consecutive days whose daily bucket-median deviates in the same direction past the floor. At ≥ `REGIME_SHIFT_MIN_DAYS` (5) the alert states the situation ("persisted N consecutive days — a new normal pattern the rolling baseline is absorbing, ~M day(s) to full absorption") and sets `annunciate:false` until absorption completes.
- **When the streak breaks:** A trailing day that reverses direction, or deviates under the floor, breaks the streak and restores normal annunciation.

**MPPT targets are load-coupled (v1.187.0).** An MPPT's temperature is a step function of its Core's operating state — near 90 °F idle (|in| + |out| < 30 W), near 120 °F at 300 W and above regardless of how much more — so a same-hour comparison is meaningful only at comparable load. The `mppt_hv_temp` / `mppt_lv_temp` targets carry `loadCoupled` and the live `|totalInWatts| + |totalOutWatts|`, and a past-floor deviation is classified by `mpptBaselineVerdict`:

- **`cooler`** (below typical) — never a hazard. Info, `annunciate:false`, detail and `muteReason` say why.
- **`load-explained`** (above typical, within the load's reach) — all of: the hour's typical load is below the loaded plateau `MPPT_LOAD_PLATEAU_W` (300 W); the Core stepped up to ≥ typical + `MPPT_LOAD_EXPLAINS_MIN_W` (300 W) — now (the live reading) or in a bucket ending at most `MPPT_LOAD_RECENT_MS` (6 h) ago (`loadAgoMs`); and the reading is at or below `mpptLoadCeiling`. Info, `annunciate:false`, with the load figures, the loaded reference and the ceiling in the detail and facts.
- **`anomalous`** (above typical otherwise) — the normal `z ≥ Z_WARN` rule and normal annunciation. Missing load evidence (no history, a null reading, a failed read), a typical already on the plateau, no load step within the lookback, and any reading above the ceiling land here.

**The ceiling.** `mpptLoadCeiling = typical + max(0, loadedRef − typical) · e^(−loadAgoMs / MPPT_COOL_TAU_MS) + floor`: the MPPT's own loaded reference plus the floor while the load runs, decaying toward the hour's typical plus the floor with the heatsink's cool-down (`MPPT_COOL_TAU_MS`, 2 h).

- **Cool-down:** The measured τ is ≈ 1.5-2 h: 120 °F falls to ~105 °F one hour after the load stops and ~97 °F after two. At the 3 τ lookback less than 5 % of the span remains.
- **The loaded reference**
  - `loadedRef` is the upper quartile of the MPPT's 14-day buckets **settled** under load: the bucket and the `MPPT_LOADED_SETTLE_BUCKETS` − 1 (2) before it all at ≥ `MPPT_LOAD_PLATEAU_W`, so a short load's heat-up does not drag it down.
  - When fewer than `BASELINE_MIN_SAMPLES` such buckets exist it is `MPPT_LOADED_REF_FALLBACK_F` (122 °F, the house Cores' measured settled upper quartile of 121-123 °F).
  - A reference at or below the typical leaves nothing above the floor to explain, so a temperature typical already on the plateau (possible because the typical is a median over raw change-detected samples, which over-weights a fluctuating loaded MPPT) cannot quiet a hot reading.
- **Without the ceiling**, a failed MPPT cooler at 62 °C (144 °F) during an outage-night charge on an idle-typical hour would have been on-screen only; with it that reading warns (house-Core ceilings under load: 130-132 °F).
- **Replay of raw history:** Replayed over 14 days of raw history at 5-minute steps on five Cores, the v1.186.5 rule gave 52 warning episodes and this one none; the median of all loaded buckets as the reference would have left 18 (a Core cycling short 600 W loads reads 101 °F "loaded" against 118 °F settled), the settled median 7.

The typical load, the load step and the loaded references come from `coreActivityContext`: one bucketed (600 s) `queryMulti` of `total_in`, `total_out`, `mppt_hv_temp` and `mppt_lv_temp` over the 14-day window, read only for a hot MPPT excursion and at most once per Core per pass; the typical is the median over the same ±1 h window and needs `BASELINE_MIN_SAMPLES` buckets.

- **Quiet verdicts, absolute band:** Both quiet verdicts stay on-screen but are not pushed, spoken, counted toward the broadcast condition, or fed to the auto-tune rollups (`autoTuneCounts`). The absolute `MPPT_TEMP` band is unchanged.
- **Pack and board targets:** Pack cell and BMS-board targets are **not** load-gated: a pack warming while electrically idle is the internal-fault signature their baseline exists to catch.

#### 3.3 Degradation & runtime forecast — `computeForecastAlerts(devices, recorder, forecast?)`

**WHAT.** Regression-based projections (packs: Cores online only). Cached ~10 min (`FORECAST_TTL_MS`), keyed also on the depletion gate boolean, the alarm basis and whether the pool percent was read.

- **`forecast-runtime-<SN>`** (SHP2) — linear regression of `backup_pct` over the trailing `RUNTIME_TRAIL_MS` (3 h). Fires only when slope `pctPerHour < -0.05`, `cur > reserve` (the owner's floor under a raise of the add-on's own, v1.227.0), AND the diurnal day-ahead forecast ALSO confirms depletion (`diurnalConfirmsDepletion` = `forecast.minProjectedSoc < forecast.reserveSoc`).
  - **Displayed time and severity:** The displayed time-to-reserve is **bounded** by the diurnal forecast's own first reserve-crossing hour (the flat trailing extrapolation ignores dawn recovery and can read ~4× the authoritative runway). Severity: `<6 h` warning, `≤18 h` info; grid-backstopping downgrades warning→info.
  - **Facts and grid downgrade:** Facts include decline rate, implied draw, R², reserve floor, ETA. **v1.181.0:** the grid downgrade is applied by the alert monitor on the main thread (`applyRuntimeGrid`, with the live resolver), not in the analytics worker that computes the alert: the worker never refreshes the HA grid entity, has no persisted-reading source, and caches the alert for `FORECAST_TTL_MS` (10 min).
- **`forecast-soh-<SN>-<pk>`** (info, Battery) — SoH decline → projected months to 85%. Uses its OWN tighter gates: `SOH_FORECAST_HISTORY_MS` (120 d), `SOH_DEGRADE_MIN_SPAN_MS` (45 d), `SOH_DEGRADE_MIN_R2` (0.5), plus `sohStepDominated`/`sohSignalBelowFloor` guards and a `MAX_SOH_FADE_PCT_PER_YEAR` (10%/yr) ceiling — so it fires only on an abnormal ~6–10 %/yr decline, never on normal 2–3 %/yr aging (which would be alarm fatigue and is backstopped by the SoH threshold alarm).
- **`forecast-imbalance-<SN>-<pk>`** (warning, Battery) — cell-spread rising → projected weeks to 50 mV. Shared gates: `DEGRADE_MIN_SPAN_MS` (5 d), `DEGRADE_MIN_R2` (0.25); fires when `mvPerWeek > 0.5` and current spread < 50 mV and `0 < weeksTo50 < 52`.

#### 3.4 Solar/load day-ahead — `forecastDayAlerts(df, grid?)`

**WHAT.** Narrative alerts from the learned solar-response `DayForecast`. `forecast-low-solar` also does **counterfactual driver analysis** — decomposing a shortfall into "cloud cover" vs "everything else (shading/soiling/model error)". The average cloud cover both alerts print is over the forecast hours the weather forecast covers, "not known" when it covers none (v1.218.0; an hour it did not cover was averaged as 0; one the provider sends with no cloud value is still read as 0, `openMeteoHours`).

- **`forecast-soc-dip`** (warning; info when grid backstopping, SHP2) — `minProjectedSoc < reserveSoc`. The grid alone sets the severity; the size of the dip is told by *hours-below-reserve* (depth alone is degenerate on a grid-tied home that pins at the floor).
  - **While no low is projected:** While the forecast has no projected low (it was built with no pool basis, or none was delivered) a standing alert is frozen, not ended (`forecastDipUnevaluable`, v1.220.2).
  - **Facts and solar counted:** Facts: projected low SoC, reserve, hours below reserve, expected-at, solar counted (runway alarm basis), avg cloud, history depth. Since v1.218.0, with solar counted, the `why` says how much the projection counts over the next 24 h, that it comes from the panel-wired Cores the add-on has read since it started, and the average forecast cloud cover when it is known.
  - **Causes the text leaves out:** It names no cause: before, it was chosen by average cloud cover alone (>50% / >30% / else), and with some of the Cores counted, or one just back with a few recorded hours, that solar is small whatever the sky. The "clear-sky ceiling" fact went with it: it was the sum of each clock hour's highest recorded output (`solarModel.hourly[].observedMaxPvW`), no clear-sky figure for such a Core.
  - **When no solar is counted**
    - With no Core in the alarm series (`solarModelSns` empty) the `why` is "The projection counts no solar from Cores the add-on has not read since it started, and it has read no panel-wired Core: the dip follows from the projected load and the battery's starting point."
    - With a Core counted and no solar in the series (`typicalPvWhPerDay` and `forecastPvWhNext24` both 0: a Core just back from an outage longer than the 30-day window) it is "The projection counts no solar: the Cores it counts had no solar production on record in the 30 days before it was built. The dip follows from the projected load and the battery's starting point."
    - Wording only: the trigger and severity are unchanged.
  - **Panel's own solar readings:** Since v1.220.0 the alert reads the alarm basis ([chapter 3](03-solar-forecast.md)). Where that counts the panel's readings the `why` says how much, "from the panel's own solar readings" (with the Cores' own records, the slots counted and the day it is as of, where they apply). Where it does not though a Core needs them, "The panel's own solar readings are not counted: `<reason>`." follows the sentence above.
- **`forecast-low-solar`** (info, Solar; only with a weather forecast) — `forecastPvWhNext24 < 0.6 × typicalBiasAdjusted`, where `typicalBiasAdjusted = typicalPvWhPerDay × pvBiasFactor` (puts both sides on the same bias basis). `why` attributes the gap to cloud (>60% / >40% / else) vs equipment.
- **`soiling-pv`** (info; warning if `dropPct ≥ 22`, Solar) — clear-sky output ≥ 12% below the clean-panel baseline, with `cleanDays ≥ 6` and `recentCovered !== false`. `audible: false` at every severity (v1.187.1): a maintenance estimate that moves over weeks keeps its card and push but never raises or voices the broadcast condition (§10, 2.1); `conditionFromAlerts` also excludes the id.

#### Other learned/situational sources threaded into the monitor's eval

- **`stormPrepAlerts(devices)`** — NWS storm → `storm-*` (severe products only, and none while `NWS_ENABLED` is off, the default).
  - **Severity, handoff and location**
    - A storm alert is critical when rated Extreme or of Immediate urgency, else warning, with one id per product name (`stormAlertId`). A product raised to a more dangerous one is handed off to it, not resolved: *Ownership handoff* in the [alert monitor chapter](08-2-alert-monitor.md), v1.220.1.
    - Storm alerts are also converted to repair issues. They are fetched for the site coordinates (`siteCoordinates`: `FORECAST_LAT` / `FORECAST_LON`, or Home Assistant's home location once `SITE_LOCATION_FROM_HA` has saved it; v1.191.0).
  - **Failed first fetch**
    - *v1.187.3* — with NWS enabled, a failed fetch with no earlier feed cached (`getNwsAlerts` returns null) throws and caches nothing. The storm alerts are unknown, not none, so the storm-prep feed stays cold until a fetch succeeds and the alert set is not settled (`alertSetTrusted`).
    - It returned `[]` cached for `STORM_PREP_TTL_MS` (10 min, the whole broadcast warm-up), a warm delivery, so after a restart whose first api.weather.gov call failed the set counted as settled with its storm alerts unknown.
  - **Carrying the last feed**
    - After a first success `getNwsAlerts` serves its last good feed on a failure.
    - A successful fetch with no alerts is still `[]`, cached. **v1.187.10** — for at most `NWS_ALERTS_MAX_CARRY_MS` (60 min): past it the alarm path's `getNwsAlerts()` answers null (`nwsAlertsCarryExpired`), so `stormPrepAlerts` throws and the storm-prep feed carries its last alerts (held, not cleared) with its carry log, stuck-feed warning and `/api/notify/status` engaged.
    - Nothing bounded the carried feed's age, so an outage that began after a boot was served as a fresh answer indefinitely. An answer built from a carried feed (older than the alerts TTL) is not cached for `STORM_PREP_TTL_MS`.
    - The display route (`/api/nws-alerts`, the calendar) keeps the last good feed at any age (`maxCarryMs: Infinity`).
  - **Log lines:** The client logs through sinks the alert monitor installs (`setNwsLog`) — every caller passed no logger, so no storm-alert fetch ever reached the journal. It logs transitions only: the first answer, a change in the set of active events, the first failure of an outage, the carry limit passing (warn) and the recovery.
  - *v1.187.3 (seam fix)* — `getNwsAlerts` backs off a failed fetch: no new request for `NWS_ALERTS_FAILURE_BACKOFF_MS` (2 min) after one fails (`nwsAlertsBackingOff`). A failure stamped later than the clock, which stepped back, does not hold it.
  - A call inside the backoff answers exactly as the failure did, the last good feed or null, so the storm-prep feed stays cold (unknown) rather than reading "no storms". Concurrent callers (the storm-prep feed, `/api/nws-alerts`, the calendar) share one request (`singleFlight`).
  - **Before the backoff:** Nothing was cached on a failure before the first success, so every 20 s alert-monitor pass, and every alerts or calendar request, sent a request to api.weather.gov: about 180 an hour from the monitor alone for as long as NWS failed (an outage, a User-Agent block), against 6 an hour while the failure was cached as `[]`.
- **`curtailmentAlerts`** (analytics report) — `pv-curtailment-active`, SoC-saturation headroom advisory (info).
- **`broadcastHealthAlert(getBroadcastHealth(), now)`** — the audible-delivery self-alert: when audible broadcasting is enabled but the broadcast monitor CONFIRMED no reachable speaker, one WARNING push rides the notify path (the audible channel can't announce its own outage). Null health ⇒ no alert. Its id is excluded from `conditionFromAlerts` so it never tries to chime.
- **`rateFloorAlerts(getRateFloorCollapses())`** — devices whose incoming message RATE collapsed below their learned baseline while `lastUpdated` stays fresh (the SHP2 ~13 h crawl that defeats staleness/gap detectors). WARNING push.
- **`broadcastDegradedAlert(getBroadcastHealth(), now)`** (v1.186.0) — the partial audible channel: some, not all, configured speakers usable, each named. It rides the same push path and is likewise excluded from the audible condition, and yields to the unreachable alert once no speaker is usable (§10, 13).
- **`telemetryBlindAlerts(...)`** — `telemetry-blind`: the add-on can see no device. It is held non-annunciating while `blindRemediationStep` runs its remediate-first hold (`MUTE_REASON_REMEDIATION`, v1.166.0) (§2.15; up to three further rebuilds in 24 hours while it stands, v1.230.1).
  - **Panels it covers:** It also stands for a panel that is listed online and brings nothing new ("Panel is not answering", "Panel data is stale"), where `reserve-alarm-blind` is not raised, and beside that alarm for one listed offline ("Panel is offline to the cloud").
  - **What the ladder reads**
    - Since v1.221.0 it ends in every form with what each pool's SoC ladder reads, where that is the pool's Cores in place of the panel's kept figure (`ladderOnCores`: the sentences of `reserve-alarm-blind` above, another panel's by its name).
    - That comes after "One alarm can still fire:" where every poll fails, the alarm says that no other one can, and the ladder hears its Cores' streams. The alarm also carries the fact row `Alarm ladder reads`.
    - The reason is that the dashboard shows the kept percent meanwhile, and the alarm says that no alarm that depends on the panel can be trusted.
- **`peakGridDrawAlerts`** / **`peakIdlePoolAlerts`** — the on-peak grid-to-battery notice `peak-grid-draw` (§7.10) and the on-peak idle-pool notice `peak-idle-pool` (§7.10.1, v1.187.0). Both are assembled on the main thread together with the `computeAlerts` and `computeLearnedAlerts` output.
  - **Tariff and currency:** Both judge on-peak on the tariff the options configure (`tariffModelFromEnv`, v1.191.0; the APS R-EV table while `TARIFF_PLAN` is unset). Both state cost in `TARIFF_CURRENCY` (`fmtMoney`).
  - **heldByChargeWrite (v1.189.0):** while a night-charge restore has not taken and the panel still reads the raised reserve, both measure against the reserve as it was before the raise. That applies from 5 minutes after the restore fell due, or was accepted in those minutes (`getChargeWriteHold`, `moneyDetectorReservePct`). The detail says so (`heldByChargeWriteText`), the draw alert adds a `Reserve` fact, and the monitor logs each change of that state.

---

