### Home Assistant service layer (`haService.ts`)

Under the Home Assistant (HA) Supervisor, `SUPERVISOR_TOKEN` gives the add-on access to Core's REST
API at `http://supervisor/core/api`. Every helper needs that token. Outside the Supervisor nothing
crashes: a service call returns `{ ok:false, error }` and a state read returns `null`.

Key helpers:

- `callHaService(domain, service, data)` — POST `/services/…`. On a non-2xx answer it passes on the
  `message` from HA's JSON.
  - **Own time limit:** A caller may pass its own timeout budget. The announce path does, because
    `play_announcement` returns only when playback finishes. It sizes the budget from the duration
    of the rendered clip (`announceTimeoutMs`, v1.119.0: floor 75 s, ceiling 10 min).
  - **Without a budget:** Music Assistant `play_announcement` gets **75 s headers / 120 s body**.
    Everything else gets **5 s / 10 s**.
- `getEntityState(entityId, opts?)` — GET `/states/<encoded id>`. The operator supplies the id, and
  the helper encodes it with `encodeURIComponent`. The reachability poll reads the ping sensors this
  way every 30 s. The grid-presence entity is read through `getAllStates()`.
- `getServiceCatalog()` / `hasService()` / `probeService()` — The last one is 3-state
  (`present`/`absent`/`unknown`). So if the catalog cannot be fetched at boot, that is not read as
  "service genuinely absent".
- `getAllStates()` — Lists every entity. It serves the search for broadcast targets and the refresh
  of grid presence. Its limits of 4 s/8 s keep a hung Supervisor from stalling the alert loop.
- `ttsGetUrl(...)` — Renders speech (TTS) to a URL. On HTTP 500 it tries again with the other locale
  separator (`en-US`/`en_US`), and then without a language.
- Helpers for the Supervisor's add-on API and Core's config flows (`listAddons`,
  `listConfigEntries`, `startConfigFlow`, `submitConfigFlow`, `deleteConfigEntry`). The endpoints
  that set up Piper/Wyoming for broadcasts use them.

The details of broadcasts and TTS belong to the audible alerts. Two points matter here:

- The add-on reaches HA through the **Supervisor Core proxy**, and only with the token.
- `getEntityState`/`getAllStates` are the read path that supplies grid presence and device
  reachability.

---

### HA MQTT auto-discovery entity set + Energy Dashboard (`mqttDiscovery.ts`)

#### What it does + why

A **separate** MQTT client publishes HA's own auto-discovery configs to the user's HA broker (e.g.
`core-mosquitto`). Every metric then appears under one **"Power"** device, and nobody has to edit
`configuration.yaml`. This client is not the EcoFlow cloud MQTT client in `mqtt.ts`.

**Enable:** `MQTT_DISCOVERY_ENABLED=1` (or `true`) **and** `MQTT_DISCOVERY_HOST` set.
Off by default.

#### Topic scheme

```
<prefix>/sensor/<unique_id>/config          (retained entity definition)
<prefix>/binary_sensor/<unique_id>/config   (retained)
<prefix>/switch/<unique_id>/config          (retained; alarm-priority toggles)
<prefix>/button/<unique_id>/config          (retained; End All Maintenance)
ecoflow_panel/state                         (one big retained JSON state payload)
ecoflow_panel/availability                  (online/offline; LWT = offline)
```

`prefix` is `MQTT_DISCOVERY_PREFIX` (default `homeassistant`). The `value_template` of every sensor takes its field from the single `ecoflow_panel/state` payload. So **one state publish refreshes every sensor at once**. The alarm-priority switches have state topics of their own, below.

- **Interval:** The add-on publishes the state every `PUBLISH_INTERVAL_MS = 30 s`.
- **Connection defaults:** Port `MQTT_DISCOVERY_PORT` (1883), `MQTT_DISCOVERY_USER`/`PASS`, `protocolVersion: 5`.
- **Reconnect:** `reconnectPeriod: 5 s` (v1.148.0). Before, it was 30 s, and after a broker restart every entity stayed unavailable ~20 s longer than needed.
- **Last will:** The broker keeps the retained message `offline` (LWT, MQTT's last will) when the add-on's connection dies.

#### Availability + expiry

- **Republished `online`:** The add-on publishes `online` to `AVAILABILITY_TOPIC` on **every** state
  cycle, and first of all on every broker **reconnect** (v1.14.1). On a reconnect it must overwrite
  the `offline` that the broker retained as last will (LWT). Otherwise HA holds every entity (133 on
  a 12-circuit panel) unavailable until the add-on restarts.
- **v1.187.10 — the process's first connect:** After every restart the add-on does not publish
  `online` ahead of the state. The state cycle (`publishStateCycle`) publishes in this order: the
  per-circuit configs, the fresh state payload, then `online`. It publishes `online` also when the
  build or the publish throws.
  - **Why the order matters:** When `online` came first, HA showed every entity's value from before
    the restart until the first fresh payload arrived. A state trigger reads such a stale replay as
    a transition: an automation keyed on Lighting Posture "to normal" fired twice per deploy. The
    add-on's own retained `offline` (from `stop()` or its LWT) now stands about 5 s longer at a
    restart.
  - **At a release:** One thing has not changed. A release still changes every discovery payload
    (`sw_version`), so HA sets up each entity again. An `expire_after` entity then reads unavailable
    until its next state message. For the per-circuit power sensors this happens one cycle later,
    when their configs are first published.
- **Expiry:** `EXPIRE_AFTER_S = 120` (≈4× publish interval) makes HA mark a sensor unavailable when
  no state arrives. It applies to **live-measurement** sensors only. It **never** applies to the
  `total_increasing` lifetime/energy sensors, nor (v1.187.10) to the `total` daily energy figures.
  Those feed long-term statistics, and an expiring source would leave gaps in the HA Energy
  dashboard.

#### Entity categories

The tables hold `SENSORS[]` (90) and `BINARY_SENSORS[]` (14). To these come the four alarm-priority
switches, the End All Maintenance button (v1.197.0) and two dynamic sensors per SHP2 circuit: energy
and power, 24 on a 12-channel panel. Selected groups:

- **Power flow:** `fleet_pv_watts`, `panel_load_watts`, `ac_import_watts`, `fleet_battery_net_watts`
  and `grid_home_watts` (SHP2 `gridWatt`). Fleet PV and Battery Net count each connected home Core
  once. The energy bridge (`Recorder.bridgedFleetFlow`) does this. It meters a Core without readings
  at its panel slot; see
  [chapter 7, path (c)](07-1-energy-accounting.md#22-the-two-accumulation-paths).
  - **Live and dark Cores**
    - A Core with a reading of its own counts at its own figures. This holds even for a Core that
      the cloud lists offline while its MQTT data still arrives.
    - A dark Core is metered at its panel slot. A Core is dark when it has had no reading of its own
      for at least 3 minutes. That may be a cloud-offline Core, or one listed online with a frozen
      meter or no projection yet. A frozen projection listed online is never summed as live.
    - Fleet PV and Battery Net have their own readiness flag, `flowBridged`.
  - **A dark slot by day:** By day the slot's PV is the panel's PV field, whenever that field is
    present and the day's check has not found it short of the inferred bound. The field is then
    trusted or not yet checked (chapter 7). Whatever it reads, the two sensors add up to the slot
    meter.
  - **When PV and Net are null:** They are null, never a partial sum, in two cases:
    - A dark slot on an online panel cannot be bridged. Its panel has no fresh meter, or by day
      there is no PV field, or the field was found short today.
    - A Core is inside its 3-min dwell, the wait before a silent Core is metered at its slot. It is
      then in neither figure.
  - **Panel offline too:** A dark slot whose panel is itself cloud-offline is left out of both
    figures, as an offline Core always was.
  - **AC import and fleet totals**
    - `ac_import_watts`, and Fleet Total In / Out in the REST twin, count each Core the same way
      (v1.188.1). A frozen projection listed online is taken out of the online sums. A dark Core
      counts at the AC exchange of its slot: in `max(0, chW)`, out `max(0, −chW)`.
    - Fleet Total In also takes the PV of the dark slot, on the basis "night" (no PV), "measured" or
      "unchecked".
    - Before v1.188.1, when every Core froze online in the middle of a grid charge, AC Import stayed
      at their held 15 kW while the slots read 0 W.
  - **When the totals are null:** These three are null while a Core is inside its dwell, or while a
    dark slot on an online panel has no fresh meter. Fleet Total In is also null while the PV of
    that slot is unknown.
    - Through the `flow` readiness flag all three are also null while no connected Core is listed
      online with a projection. So with every Core cloud-offline they read unknown, whether the
      slots are metered or not.
- **Backup pool:** `backup_pool` (%), `backup_remaining_kwh`, `backup_full_capacity_kwh`
  (both `energy_storage`).
- **Forecast/degradation/runway/RTE/clipping/curtailment/self-consumption** — One or a few sensors
  each, mostly `measurement`. PV Clipped Today and PV Curtailed Today are `total` with a daily
  `last_reset`. They carry no `device_class energy`, because their kWh can go down.
- **Alert counts** — `alert_critical_count`, `alert_warning_count`, `learned_warning_count`, plus
  `alert_{high,medium,low}_count` per ISA priority.
  - **What they count:** They count every alert on screen, the same set as the badges of the web
    dashboard. Alerts with `annunciate: false` are included: spares on the bench and off-panel Cores
    muted by the roster, the top-of-charge cell-spread mutes, a remediate-first hold, and a Core's
    maintenance window.
  - **The one exception:** A severe-weather alert (source `learned`) at critical severity is in none
    of these six. `/api/ha-state` has a count of its own for it (`learned_critical_count`).
  - **For automations:** A count above zero does not say that anything was spoken or pushed. An
    automation that should follow the audible condition cannot key on these counts alone.
- **Night charge and the mid-day charge:** The `night_charge_*` figures are the target and arrival
  SoC, the worst-case and expected buy, the readiness, and the start and end of the window.
  - **Night attributes and role:** The target SoC carries two attributes (v1.204.0). `pv_basis`
    names the solar readings the plan stands on: `cores`, `panel`, `mixed` or `none`. The other is
    `pv_basis_refused_by`. There is also `night_charge_role`. It reads `cost`; neither publisher
    passes a role, so `backup` is never published.
  - **Mid-day figures:** The seven `midday_charge_*` figures are the target SoC, the reserve hold,
    the expected and worst-case buy, the window start and end as `timestamp` sensors, and the
    morning refresh. Each has a `basis` attribute. It reads `live` on a daytime charge that the
    evening armed (v1.228.0) and `shadow` otherwise.
  - **Expiry and empty values:** All of these expire after ~25 h (`NIGHT_CHARGE_EXPIRE_AFTER_S`).
    Home Assistant's MQTT sensor reads an empty value as unknown, for a timestamp sensor too.
- **Diagnostics** (`entity_category: 'diagnostic'`):
  - **Cloud and polling:** `ecoflow_cloud_wedge_count`, `poll_health`, `shp2_content_frozen_s`.
  - **Host vitals:** `host_evloop_lag`, `host_mem_available`, `host_disk_free`, `host_load_1m`,
    `host_soc_temp`.
  - **Outages:** `system_outage_24h` with its count and minutes, and `system_power_outage_count_24h`
    / `system_telemetry_gap_count_24h`. `system_device_gap_count_24h` counts gaps per device, not
    outages.
  - **Speakers:** `audible_channel_status` / `audible_speakers_reachable`.
  - **Panel settings:** `shp2_grid_sta`, `backup_reserve_percent`, `solar_backup_reserve_percent`,
    `backup_reserve_enabled`.
  - **Raw SHP2 mode codes:** `smart_backup_mode_code` / `backup_mode_code` / `overload_mode_code`.
    The add-on shows them as **honest integers**, with no invented labels.
- **Binary sensors:**
  - **Grid, pool and checks:** `off_grid`, `shp2_grid_connected`, `pool_core_out` (v1.208.0),
    `maintenance_active`, `energy_settings_problem` (diagnostic).
  - **Forecast and solar:** `runway_projection_islanded_only`, `projected_low_soc_islanded_only`,
    `pv_curtailment_active`, `load_shed_recommended`, `self_consumption_coverage_partial`,
    `forecast_basis_incomplete`.
  - **Charging:** `night_charge_recommended`, `night_charge_write_ready` (diagnostic),
    `midday_charge_recommended`. The last is always off while the mid-day charge is a shadow, which
    means that it is only calculated.

**Honest nulls:** A numeric field without a value emits `null`, and HA shows `unknown`. It is never
replaced with 0.

- `backup_reserve_enabled` uses `{{ "unknown" if … is none else … }}`. So a cloud-offline SHP2 never
  reads as an invented "reserve OFF".
- `off_grid` deliberately carries **no** `device_class connectivity`. In that class ON means
  connected, which would turn the meaning around.
- `backup_reserve_percent` (Backup Reserve Floor) carries **no** `device_class battery`, which Home
  Assistant reads as the charge left. The floor is a setting, not a charge level. `backup_pool`
  (Backup Pool) is the one battery-class sensor.

#### Energy Dashboard (`total_increasing` counters)

These lifetime kWh counters only rise, and HA collects them into long-term statistics. Two of them
are `pv_lifetime_kwh` and `load_lifetime_kwh`.

- **Grid counters:**
  - `grid_import_lifetime_kwh` is DPU `ac_in`, the grid energy that *charged the batteries*. It is a
    **diagnostic** sub-metric, near zero on a solar home.
  - `grid_to_home_lifetime_kwh` is SHP2-main `gridWatt`, the **true** grid import of the whole home.
    Set this sensor under Energy → Electricity grid → a grid connection's "Energy imported from
    grid". Since Home Assistant 2026.3 there is one object per connection.
- **Battery counters:** The battery has `battery_charge_lifetime_kwh` and
  `battery_discharge_lifetime_kwh`. Its charge by source is `battery_from_grid_lifetime_kwh` and
  `battery_from_solar_lifetime_kwh` (v1.216.0). Those two are null until the recorder creates their
  rows, and count from 0 at that instant. Their meters and formulas are in
  [the energy reference](07-1-energy-accounting.md#22b-battery-energy-from-grid-and-from-solar-v12160).
- **While a Core is dark:** The energy bridge feeds that home Core's share of the PV,
  grid-to-battery and battery counters from the panel's slot meter. See
  [chapter 7, path (c)](07-1-energy-accounting.md#22-the-two-accumulation-paths).
- **CO2, tariff and circuits:** The two lifetime CO2 counters (`carbon_lifetime_kg`,
  `carbon_lifetime_miles`) are also `total_increasing`. The tariff readouts are `measurement`; the
  table audit waives its currency rule for the USD ones (see Table invariants). The per-circuit
  lifetime counters are described below.

**Per-SHP2-circuit Energy sensors** are published dynamically (`planCircuitDiscovery` /
`publishCircuitDiscovery`). The recurring `publishState()` loop drives this, NOT the one-shot
connect path. The reason is that the circuit list exists only after the first REST poll, which can
land *after* the broker connect.

- **Keys:** `circuitLifetimeFields` emits a `circuit_<ch>_lifetime_kwh` key for the **union** of the
  live circuits and the persisted accumulator keys. So no discovered sensor refers to a missing
  `value_json` key, which would fill HA's log with template warnings.
- **Values:** It emits **null (not 0)** when the accumulator is not ready. On a `total_increasing`
  sensor a 0 would read as a false reset.

#### Per-circuit POWER sensors (v1.141.0)

`planCircuitDiscovery` publishes **two** configs per channel: `ecoflow_circuit_<ch>_lifetime_kwh`
(energy) and, since v1.141.0, `ecoflow_circuit_<ch>_watts` (power, `device_class: power`,
`state_class: measurement`, `W`). The watts already existed from end to end:
`loadInfo.hall1Watt[i-1]` → `Shp2Circuit.watts`, recorded as `ch<ch>_w`. So neither the projection
nor the recorder had to change.

- **Twelve, not six.** The "primaries only" idea, one sensor per pair, does not fit here. It comes
  from a *naming* problem. v1.65.0 solved it by labelling the two legs, the conductors of a
  split-phase pair, "X L1"/"X L2" and keeping twelve entities.
  - `stat_rate` is a field **on** a `device_consumption` entry, and there are twelve of those. Six
    sensors would fill six entries and silently drop half the panel from the Sankey.
  - A pair total on the primary would make that entity mean two things at once.

- **Entity ids survive a rename — but not because of `object_id`.** HA stores an entity_id against
  its `unique_id` at first discovery. This matters because the energy prefs wire `stat_rate`
  **by string**.
  - v1.141.0 published an `object_id`, and it had no effect. HA made
    `sensor.ecoflow_panel_kitchen_l1_power` from the device slug and the slugified name. v1.141.1
    removed the key.
  - The reference plant proves that the ids survive a rename. Its energy entity_ids still read
    `…_circuit_3_energy` from before v1.65.0's pair-aware naming. The power entity made for the same
    channel reads `…_kitchen_l2_power`.
- A missing reading is `null`, **never 0**. On a `measurement` sensor HA would take a zero into its
  mean, as a claim that the circuit drew nothing. A measured 0 passes through.
- Both field builders share `circuitChannels`, so they cannot drift apart. Such a drift would show
  only as a permanent `unknown` on the entity that was forgotten.
- For a channel that has gone, `clear` empties **both** config topics.
- The test suite now also passes the dynamic configs through `auditDiscoveryTables`. Before, the
  audit saw only the static tables. The table-invariant defects of v1.137.0 had the same pattern: a
  check that sees only a part (Table invariants + connect re-assertion, below).

**What the operator does in HA:** In the energy prefs, give each circuit's `device_consumption`
entry a `"stat_rate"` that names the power entity of that channel. Leave `stat_consumption` as it
is; the Energy tab does not change.

- **Which entity_id:** Take it from HA's entity registry (unique_id `ecoflow_circuit_<ch>_watts`).
  HA makes it from the device and circuit name, e.g. `sensor.power_kitchen_l1_power`. Where it was
  first discovered under the device's older name, EcoFlow Panel, it is
  `sensor.ecoflow_panel_kitchen_l1_power`. It is never `sensor.ecoflow_circuit_<ch>_power`.
- **A dead current transformer:** A circuit whose current transformer reads nothing publishes a
  steady 0 W. Pair sums are not published, so such a circuit stays visible.

The reference plant's own wiring note is in
[the reference plant's notes](../history/reference-plant-notes.md).

#### Maintenance windows (v1.197.0)

A Core's maintenance window (the alert monitor's maintenance windows) is published as three
entities.

- **Binary sensor:** `ecoflow_maintenance_active` is ON while any window is in force.
- **Sensor:** `ecoflow_maintenance_devices` says how many Cores have a window. Its one attribute is
  `cores`, e.g. `["Core 3 until 14:30"]`. `MAINTENANCE_ATTRIBUTES_TEMPLATE` builds it from the state
  key `maintenance_summary`.
- **Button:** `ecoflow_maintenance_end_all` ends every window (command topic
  `ecoflow_panel/maintenance/end_all/set`, payload `PRESS`, `isMaintenanceEndAllCommand`).
- **Starting and ending:** A press that arrives through the broker may end the windows, because
  ending is the loud direction: held alerts can sound again. No MQTT command starts a window. Only
  the card or `POST /api/maintenance` does.
- **State keys and counts:** The state keys are `maintenance_active`, `maintenance_count` and
  `maintenance_summary` (`maintenanceStateFields`). They hold no serial. They are in the MQTT
  payload and in `/api/ha-state` alike. They are known from start-up, so no readiness flag withholds
  them. The alert counts above still include the alerts that a window holds.

#### Energy settings check (`energySettingsCheck.ts`, `energySettingsHa.ts`, `haCoreWs.ts`)

This check reads Home Assistant's Energy settings. It finds Power's own entities in the wrong place
or counted twice.

The check only reads the settings. Its websocket session (`haCoreWs.ts`,
`ws://supervisor/core/websocket` with `SUPERVISOR_TOKEN`) sends nothing but the two reads in
`READ_ONLY_WS_TYPES`: `energy/get_prefs` and `config/entity_registry/get_entries`. `call()` refuses
any other type before a frame is built. This allowlist is the guard against a write: through the
Supervisor's proxy the add-on is an administrator, and the proxy refuses only `supervisor/` and
`hassio/` commands. One 20 s timer covers each session.

- **Cadence.** The check runs 90 s after start, then every 6 h. After a failure it runs again after
  5, 15 and 45 min, then every 6 h. A manual run (`runNow`) re-arms the next check from the same
  failure count.
  - **Without `SUPERVISOR_TOKEN`:** The check is not started outside the add-on. The sensor then
    reads unknown with the reason "This check needs the add-on's Supervisor access".
  - **Older Home Assistant:** One older than 2026.3 (`auth_ok`'s `ha_version`) is sent the auth
    frame and nothing else.
  - **Answers:** When `energy/get_prefs` answers `not_found`, the check reads "not set up". Any
    other error fails the attempt. The ids are asked in parts of at most 300 (`GET_ENTRIES_CHUNK`).
- **Whose entity.** An id is Power's in two cases. Either its registry entry has platform `mqtt` and
  one of Power's unique_ids over all 12 channels (`discoveryUniqueIds`), or it is one of the five
  `ecoflow_panel:` ledger series. Its device class is the entry's `device_class`, else
  `original_device_class`.
  - **Ids that hold the check:** To hold the check means that it could not judge everything. It then
    cannot read OFF, and no problem is marked fixed. It still reads ON when it found problems, and
    unknown otherwise. Three kinds of id do this:
    - an `ecoflow_` unique_id that Power does not publish, on the device of an entity that the same
      reply shows is Power's (`unrecognised`). On another device (another EcoFlow bridge) it is
      outside the check.
    - an unknown `ecoflow_panel:` statistic (`unknown-statistic`).
    - an id that the reply leaves out (`registry-missing`).
  - **Ids the registry answers null:** Such an id (YAML, template, removed) is outside the check,
    unless an open problem names it. Then it holds the check (`gone`), because a removal that may be
    temporary is not a fix.
- **wrong-entity.** Each judged key has a role (`SLOTS`). The role says which of Power's entities
  the key accepts, or that it accepts none, and gives the sentence that a finding adds.
  - **Checked by Home Assistant:** Where Home Assistant's own validate checks the device class and
    does not accept the entity's class, this check does not judge the key. Home Assistant reports
    it. The OFF reason names it (`classSkippedClause`, at most five) and does not count it among the
    placements found in place.
  - **Battery entries**
    - A battery measured per direction accepts nothing of Power's. That mode takes only battery
      power sensors per direction, and Power publishes none. The battery would therefore leave the
      Now tab.
    - Grid to Battery Charge, Battery Energy from Grid and Battery Energy from Solar are accepted
      nowhere (`NOT_IN_ENERGY`). In a per-direction battery the finding gives the reason above.
      Elsewhere it names the entity of Power's that belongs there, or says that none does.
  - **Power, flow-rate and water:** In a power, flow-rate or water setting Home Assistant's own
    check reports the wrong device class, and Power leaves it to that check.
  - **Circuits and upstream device:** A device entry accepts a circuit energy counter. It accepts
    Home Consumption or its ledger series only as the upstream device of another entry, one whose
    `included_in_stat` names it.
    - Once Home Consumption is an upstream device, every circuit counter's entry must reach it
      through `included_in_stat`, directly or through other entries. The length of the list bounds
      this walk.
    - A circuit that does not reach it is counted twice, inside Home Consumption and beside it
      (`w|device.stat_consumption|<circuit>|ecoflow_load_lifetime_kwh`).
  - **A device's power sensor** is judged only beside one of Power's
    counters: the same circuit's `ecoflow_circuit_<ch>_watts`, or Panel Load on the upstream
    device.
  - **What is not judged:** A key that the table does not know holds the check (`unknown-setting`).
    These known ones are not judged:
    - Prices, costs, compensation, capacity, the solar forecast and a Power entity named in
      `included_in_stat` (`NOT_JUDGED`). The links are followed only for the walk above.
    - The top-level `stat_rate` beside a `power_config`. It is Home Assistant's mirror of it.
- **double-counted.** One meter stands twice among the sources, or twice among the individual
  devices. It may be the same entity, or a live counter and its ledger series. A home source on the
  meter that is also the upstream device is not counted twice. The pairs (`LEDGER_TWIN`) are:
  - Grid import and Grid Import (Home);
  - Solar production and PV Production;
  - Home load and Home Consumption;
  - Battery discharge and Battery Energy Out.
- **Fingerprints.** A problem's identity is `w|<key>|<unique_id>[|<partner unique_id>]` or
  `d|<unique_id>`. It holds no rule code and no entity_id. So a problem stays the same one when an
  entity_id is renamed or a rule reworded.
- **The card.** When a check finds fingerprints that are not open in the ledger, the check's record
  of announced problems, it creates one persistent notification.
  - **Content:** The title is "Power: Energy settings". Each new instance has one line, and serials
    are masked.
  - **Id:** `ecoflow_panel_energy_settings_` and the first 12 hex digits of the sha256 of the sorted
    new fingerprints.
  - **How it is sent:** Through `callHaService('persistent_notification', 'create')`, whatever
    `NOTIFY_CHANNEL` is.
  - **Ledger rows and id:** The card's rows are written only after Home Assistant took it. Its id is
    recorded when the create is sent, whatever the answer. Home Assistant may have taken a create
    but answered too late. That card is then dismissed like any other once no open problem names it.
  - **After a restart of Home Assistant:** It keeps notifications in memory only. One lost to a
    restart is not created again.
  - **When it is dismissed:** Only a check that left nothing unjudged can mark a problem fixed. A
    card is dismissed once every problem on it is fixed, but never in the run that creates it. It
    counts as dismissed only after Home Assistant took the dismissal.
- **The ledger.** `/data/energy-settings-check.json` (`{v: 1, fps, cards}`) is written atomically
  when it changes. Each open problem keeps the ids it names now and the texts of its instances as
  last found (`openProblems`). An unreadable or other-version file is kept as `.bad`, and the check
  starts afresh. Fixed problems and dismissed cards are pruned after 30 days.
- **The sensor.** `ecoflow_energy_settings_problem` (`device_class: problem`, diagnostic, the live
  120 s expiry) has three states:
  - **ON:** The last completed check is at most 13 h old and found problems. A later failed attempt
    does not change this.
  - **OFF:** That check is at most 13 h old and found none. It must also be the latest attempt, have
    run on a supported Home Assistant and have left nothing unjudged.
  - **Otherwise null:** Home Assistant reads this as unknown.
  - **Names of the attributes:** `ENERGY_SETTINGS_ATTRIBUTES_TEMPLATE` gives `reason`, `problems`
    (at most 25 `{code, text}`), `problem_count` and `checked_at`.
  - **State keys:** They come from `energy_settings_problem`, `energy_settings_reason`,
    `energy_settings_problems`, `energy_settings_problem_count` and `energy_settings_checked_at`.
    `energySettingsStateFields` builds them, for the MQTT state and `/api/ha-state` alike.
  - **Problem list and count:** `problems` and `problem_count` depend on the state:
    - ON: what the check found.
    - OFF: `[]` and 0, because that check verified every open problem fixed.
    - Unknown: the ledger's open problems as last found, or null when it holds none. The template's
      defaults are `none`, so a missing key reads null, never 0.
  - **Without MQTT discovery:** The check also runs with MQTT discovery off. The card then points to
    `GET /api/energy-settings-check`.

#### Alarm-priority switches (bidirectional)

Each ISA priority gets a `switch` entity (`ecoflow_alarms_<p>_<isa>` / unique_id
`ecoflow_alerts_<p>`). It has its own state and command topics
(`ecoflow_panel/alerts/<p>/{state,set}`). When somebody toggles it in HA:

1. `parseAlertSwitchCommand` reads the command. It is pure and has no side effects. An unknown
   payload does nothing: the function never guesses a default that could silence an alarm.
2. `updateAlertSettings(...,'mqtt')` applies the change.
3. The add-on echoes the resulting state to the **state** topic, never to the command topic. So no
   feedback loop arises.

A change made in the web UI republishes the states of all switches through `onAlertSettingsChange`.

#### Legacy dedup

`MQTT_DISCOVERY_DEDUP_VERSION = 1`: on first startup the add-on publishes an empty retained payload
to every legacy config topic with the double prefix, `ecoflow_panel_<uid>`. HA takes an empty
retained config as "entity removed". A marker file in `DATA_DIR` or `/data` makes sure that this
happens once. The code first tries to read the file and then writes it exclusively (`wx`), which
hardens it against a race between check and write (TOCTOU).

#### The state payload (`buildState`)

Each report settles on its own (`settleStateReports`, v1.186.0). The add-on uses the first of these
that exists:

1. its fresh answer, if one arrives within `STATE_REPORT_WAIT_MS` (5 s);
2. its last good answer, if that is no older than `STATE_REPORT_LAST_GOOD_MAX_AGE_MS` (=
   `EXPIRE_AFTER_S`, 120 s);
3. null.

- **A slow or failed report** therefore nulls only its own fields. The snapshot, alarm and readiness
  fields are published every 30 s regardless.
- **Sources of the payload:**
  - `aggregateFleetFlow(devices)`;
  - the analytics worker's cached reports: `alarmForecast`, `degradation`, `runway`,
    `roundTripEfficiency`, `clipping`, `selfConsumption`, `carbon`, `tariff`, `curtailment`.
    `alarmForecast` is the forecast as the runway counts it (v1.220.0);
  - `recorder.getLifetimeTotals()`, the lighting posture, `liveGridBackstop`, `countCloudWedges`,
    `systemOutageFields` and the broadcast health.
- **Same as the HTTP payload:** For the shared fields the payload is **byte-aligned with
  `/api/ha-state`**. Both use the same `aggregateFleetFlow`, the same rounding and the same forecast
  display basis.

---

#### Table invariants + connect re-assertion (v1.137.0)

Two kinds of failure in this file are silent by nature. The publish succeeds and the broker retains
the topic, but the damage shows only in Home Assistant.

**`auditDiscoveryTables(sensors, binarySensors, waivers?)`** is pure and returns a
`DiscoveryViolation[]`. Callers assert that the list is **empty**. They never compare a count,
because removing an old violation could then mask a new one.

The audit is needed because HA does not loudly reject a
`(device_class, state_class, unit_of_measurement)` triple that does not fit together. It either
drops the entity with one log line, or accepts it and compiles the wrong statistic. These rules hold
for the whole table:

| Rule | What it catches |
|---|---|
| `device-class-state-class` | e.g. `energy` + `measurement`, which HA refuses outright |
| `device-class-unit` | e.g. `power` with the unit `kWh` |
| `unit-without-state-class` | compiles **no** long-term statistics at all |
| `total-increasing-without-unit` | a sum without a unit, which the Energy Dashboard cannot use |
| `daily-figure-needs-total-with-reset` | a daily figure (value key ending `_today`) that accumulates statistics without `total` and a `last_reset_value_template`. Under `total_increasing`, HA reads a revision of 10 % or more as a meter reset. Under `total` with no reset, it books the midnight drop as a negative day (v1.187.10) |
| `energy-class-needs-total-increasing` | device class `energy` on anything but a counter that only rises (`total_increasing`). Home Assistant 2026.12 offers every energy-class sensor with a sum statistic as a meter for the Energy dashboard. So a total that can be revised, with or without a `last_reset`, carries no class. Examples are PV Clipped Today and PV Curtailed Today, which are estimates. More on this rule is below the table |
| `currency-needs-monetary-total` | a currency amount that is not `monetary` + `total`. HA then compiles a **mean**, and the sensor can never be an Energy-Dashboard cost source |
| `duplicate-unique-id` | two entities with one id; HA silently drops one of them |

**`energy-class-needs-total-increasing`** stands apart from `device-class-state-class`, which also
fires on `measurement` or no state class. A waiver names one rule per `unique_id`. So only a genuine
`total` meter can waive this rule, with its reason.

`USD/kWh` is deliberately **not** treated as a currency. It is a *price*, not an amount of money,
and `monetary` does not apply to it. `ecoflow_grid_price_now` has exactly that form.

- **Import meter is an entity:** HA makes its own `monetary`/`total` cost entity from this price.
- **Import meter is an external statistic** (the EcoFlow ledger series): Home Assistant 2026.4 and
  later refuses an entity or static price and creates no cost entity.
- **Rates unconfirmed:** While the rate reads unknown, the cost entity books nothing. The whole gap
  is then priced at the next known rate.

The money units follow `TARIFF_CURRENCY` (v1.191.0). It is USD while unset, else EUR, GBP, CAD or
AUD, the codes that `CURRENCIES` in `money.ts` accepts.

- **Units:** The tables are written in USD. `sensorDiscoveryConfig` publishes `USD` as the
  configured code and `USD/kWh` as `<code>/kWh` (`currencyUnit`). The payload of a USD install is
  built exactly as before.
- **Audit:** The currency rule recognises every accepted code, not only USD.
- **Key names:** Those of the state payload (`…_dollars`, `…_usd_per_kwh`) are unchanged.

Deliberate departures from the rules are in `DISCOVERY_WAIVERS`, and **a waiver with an empty reason
is not a waiver**. The reason text is the only place where the intent is recorded. So whoever adds a
fourth `USD` sensor must state whether it is a dashboard readout or a cost source. The three shipped
waivers are the tariff readouts, which reset daily or cover a rolling window. None of them only
rises.

**`runBrokerConnect(latch, effects)`** is the connect sequence, extracted so that it can be tested
without a broker. Discovery configs are retained, so the case that breaks is a **broker** that loses
its retained store: a Mosquitto restart without persistence, or a re-created container. The configs
are then gone.

Before v1.137.0 a one-time `published` latch, a flag that stays set, kept the add-on from ever
publishing them again. HA kept only what was already in its registry, and a fresh HA never learned
the entities at all. The sequence is now:

| Step | Every connect? | Why |
|---|---|---|
| availability `online` | **reconnects only**, first (v1.187.10) | a retained LWT `offline` holds every entity unavailable regardless of what follows (live: 9+ h, 2026-07-12). On the process's first connect the state cycle publishes `online`, right after the fresh payload (see Availability + expiry) |
| `clearLegacyDiscovery()` | **no — once** | the empty payloads to *retired* config topics are needed once; repeated on every connect, that traffic would never stop |
| `publishDiscovery()` | yes | 109 retained publishes of unchanged payloads (90 sensors, 14 binary sensors, 4 switches, 1 button); they change nothing in HA |
| invalidate circuit signature | yes | the same broker retains the per-circuit configs, and they vanish with the same store |
| `publishedCircuitChannels` | **never reset** | not a latch — it is the *orphan ledger*, the memory of which circuits may need their config topic cleared. If it were reset, a removed circuit's retained config would stay on the broker forever, with nothing left to remove it |
| switch subscriptions | yes | MQTT subscriptions do not survive a clean-session reconnect |

`scripts/mutate-discovery-invariants.mjs` proves this with 23 mutants, deliberate faults that the tests must catch. They are the original 17 and six (xviii–xxiii) for the v1.141.0 per-circuit power sensors. One mutant leaves `runBrokerConnect` correct but makes the **real** `client.on('connect')` handler do nothing. That is the failure where a wired, tested, mutation-proven mechanism never reaches production.

### The write-command framework + audit log + rate limits (`ecoflow/commands.ts`, `writeLog.ts`)

#### Design posture

The add-on writes **as little as possible**. Tests against the cloud (v0.9.10) confirmed that **an
SHP2 reboot is not in the public IoT API**. `PD303_REBOOT`/`PD303_APP_REBOOT`/`PD303_SYS_REBOOT` and
the DPU-style shapes all return error 8524 "invalid parameter". A reboot exists only through the
mobile app's private MQTT protobuf channel (`cmdFunc=12`).

#### `setBackupReserveSoc` — the night-charge reserve write (v1.50.0)

This is the one write with which the supervised night charge moves the reserve. It sets
`backupReserveSoc` on the SHP2 to a new value. It uses the same documented `PD303_APP_SET` shape
with which the cloud-presence refresh sends the value back.

- **Validation:** The target must lie in the [10, 50] write envelope (`RESERVE_WRITE_MIN_PCT` /
  `RESERVE_WRITE_MAX_PCT`, nightChargeActuator.ts). A value outside is REFUSED, not silently
  clamped.
- **Log and pace:** The write is audit-logged under action `night-charge-reserve`. Each SN has a
  5-minute cooldown.
- **Callers:** One is the night-charge actuator (§15.8b). The other is the owner reserve-floor
  endpoint `POST /api/reserve-floor?pct=N`, which needs write-auth. It is refused outside the same
  envelope. It is also refused while a night-charge write, overnight or daytime, holds the reserve
  raised (§12h).
- **Outside the envelope:** One way around the envelope exists: the debug
  `POST /api/device/send-command` (below). It checks the shape of its `params`, not their values. It
  is off unless `WRITE_DEBUG_TOKEN` is set.

#### `setChannelForceCharge` / `setForceChargeCeiling` — the force-charge writes

`setChannelForceCharge` (v1.84.0) sets `ch{n}ForceCharge` to `FORCE_CHARGE_ON`/`FORCE_CHARGE_OFF` on
SHP2 slot 1–3. This is the EcoFlow app's "Charge Now". Any other slot is refused with
`slot-out-of-range`.

- **Log and cooldown per slot:** The write is audit-logged as action `charge-now-ch<n>`. It has a
  5-min cooldown per slot and SN. Since v1.186.0 an OFF is limited only by earlier OFFs, never by a
  preceding ON.
- **The charge ceiling:** `setForceChargeCeiling` (v1.165.0) sets `foceChargeHight` (the vendor's
  spelling) within the documented [80, 100]. Anything else is refused with `ceiling-out-of-range`.
  The write is audit-logged as `force-charge-ceiling` and has a 5-min cooldown.
- **Path and callers of both:** Both use the same `PD303_APP_SET` shape and the audited `runCommand`
  path. The callers are the Charge Now responder (OFF only) and the night force-charge path. The
  daytime cost charge uses that path as well (v1.228.0).

#### `refreshShp2CloudPresence` — the documented no-op write

This is a documented **no-op**, a write meant to change nothing. It sends the SHP2 its
`backupReserveSoc` once more (`{ cmdCode: 'PD303_APP_SET', params: { backupReserveSoc } }`). The
round-trip makes EcoFlow's cloud refresh the presence of the device. That is the actual fix when the
cloud says offline and the LAN says online.

Nothing changes as long as the value sent is the one that is set. The last reading may not be that
value: it can be the raise of a charge that is over. `reserveToSendAgain` (v1.231.0;
`nightChargeActuator.ts`) therefore sends the last word on the reserve, whoever gave it. It compares
two by their times:

- **The panel's newest answer,** as of when the panel sent it (`reserveWord`). It is kept in
  `shadow-witness.json`. So neither an older answer of the cloud nor a restart takes its place.
- **The last order of this add-on that was to stay,** as of when it was sent
  (`reserve-orders.json`). That is a restore, a floor set through `POST /api/reserve-floor`, or an
  order that this button sent. The raise of a charge is none.
  - An order whose answer was lost counts. One that never went out, or that EcoFlow's cloud refused,
    does not.
  - A charge does not count either if every try of its raise ended that way (`attemptRefusedAtMs` on
    its record).

| State | Sent |
|---|---|
| A charge of ours holds the reserve, or may hold it (in any part of the charge cycle), and nothing was ordered since its raise | nothing (`reserve-held`) |
| The same charge, but its window is over or it was cancelled, and still nothing was ordered | what its restore puts back, or the value of somebody else if the panel has read one since the raise |
| The panel sent its answer more than 2 minutes after the order (`RESERVE_TAKEN_MS`), and that answer is not the raise | that answer |
| The panel did not send such an answer | the order |
| Neither an answer nor an order is known | nothing (`no-snapshot`) |

- **Night charging switched off:** In that case a raise is still taken back for a day after the
  charge's close. A reading of the raise that the panel sent later than that is a reserve like any
  other.
- **Other panels:** A charge counts for the house panel alone.
- **Changed in the EcoFlow app:** A reserve changed there since the panel last reported is set back.
  The dialog names the value and says so.

- **Rate limit:** `REFRESH_COOLDOWN_MS = 30 s` per (action, sn). Within that time the write returns
  `rate-limited` and the remaining ms.
- **Sanity bound:** `backupReserveSoc` must be an integer in **[10, 50]**. Otherwise the write is refused (`no-reserve-soc`), so that no garbage value reaches the panel. The upper bound was raised to 90 in v1.161.0 and returned to 50 in v1.164.0, when the device proved the limit.
- **Endpoint:** **`POST /api/device/refresh-cloud/:sn`** (`preHandler: requireWriteAuth`).
  - **Errors:** 404 unknown sn; 409 with one of the codes above. 429 is rate-limited, 502 any other failure.
  - **With `?pct=`:** This is the value that the dialog named. If another one would go out now, nothing is sent (409 `reserve-changed`).
  - **Cooldown:** `GET /api/device/refresh-cloud-cooldown?sn=…` gives the cooldown. Its field `sends` gives the value that would go out now, or the reason why none would.

#### `debugSendCommand` — arbitrary command (admin, off by default)

`WRITE_DEBUG_TOKEN` gates this command. The token is compared in constant time (`timingSafeEqual`).
For unequal lengths a scratch compare of fixed shape runs, so the timing does not give the length
away. The endpoint **`POST /api/device/send-command`** (`requireWriteAuth` + `x-write-debug-token`
header) applies these guards before it forwards anything:

- **cmdSet allow-list:** `PD303_APP_SET` (SHP2) and the DPU prefixes `WN511_PORTABLE_*`,
  `WN511_BLE_FUNC_*`. Rejections are audit-logged.
- **`params` shape guard:** max depth 5, max 100 keys, max 1 KB serialized, must be a
  plain object.
- **Per-SN cooldown:** `SEND_CMD_COOLDOWN_MS` (default 30 s) → 429.

#### Audit log (`writeLog.ts`)

Every write, whether it succeeds or fails, appends one JSON-Lines row to `writes.log`
(`WRITE_LOG_PATH` env, else beside the DB):

```
{ ts, action, sn, params, source:{ip,ua}, outcome, code, message, durationMs }
```

`runCommand` records the timing and splits `EcoFlow API error <code>: <message>` into
`{code, message}`.

- **Protection of the file:** The path is a fixed constant that no request can influence.
  `sanitizeWriteLogEntry` rebuilds the content to defeat injection into the log or file access:
  finite numbers, and strings without control characters and of bounded length.
- **Failures:** A failed log entry never makes the underlying write fail.
- **Reading:** `tailWriteLog(limit)` reads at most the last 256 KB, newest first.
  **`GET /api/writes/log`** shows it.

---

### HTTP API surface

| Endpoint | Method | Auth | Returns |
|---|---|---|---|
| `/api/snapshot` | GET | none (read-only) | `snapshotForClient()` — full `FleetSnapshot` + grid/off_grid, with each SHP2 source annotated `dpuStale` / `dpuFrozen` and each panel `readbackFresh` |
| `/api/ha-state` | GET | none | flat HA-facing payload (power flow, backup pool, forecast, degradation, alerts, runway, RTE, clipping, curtailment, self-consumption, lifetime) |
| `/api/panel-info` | GET | none | `{ writeAuthRequired:true, sameOriginOk:true, ingressOk:true, tokenHeader:'X-Panel-Write-Token', tokenPath }` |
| `/api/debug/raw?sn=` | GET | none | `{ sn, raw, mqtt (by cmdId), mqttFlat, source, lastMqttAt, mqttMsgCount }` |
| `/api/debug/pool-out` | GET | none | the tracker of the pool-out alarm per panel, by role and never by serial. It shows the reference, the four verdicts on the newest body with their inputs, the streak, the episode and the reader's view of that body. It also lists the event capture files by index. It takes no parameter (v1.208.0) |
| `/api/debug/mqtt-summary` | GET | none | per-SN msg counts + cmdIds seen |
| `/api/version` | GET | none | `{ version, builtAt, ref }` (build-time env) |
| `/api/device/refresh-cloud/:sn` | POST | write | cloud-presence refresh: sends the panel once more the reserve that is meant to be set |
| `/api/device/refresh-cloud-cooldown?sn=` | GET | none | cooldown state, and what the refresh would send |
| `/api/device/send-command` | POST | write + debug token | arbitrary allow-listed command |
| `/api/writes/log?limit=` | GET | write | tail of the audit log (default 50, max 500 entries). It needs write-auth because the rows carry source IPs and the shapes of attempted commands |
| `/api/maintenance` | GET | none (120 a minute) | the maintenance windows in force and those that ended in the last 24 h (the alert monitor's API summary) |
| `/api/maintenance` | POST | write (10 a minute) | `{ sn, minutes, note?, source? }` starts or extends one Core's window; audited as `maintenance-start` / `maintenance-extend` |
| `/api/maintenance/end` | POST | write (10 a minute) | `{ sn }` or `{ all: true }`; audited as `maintenance-end` |
| `/api/criticals/ack` | POST | write (20 a minute) | `{ key }` or `{ all: true }` records that somebody has seen this critical alarm or equipment fault. This ends the fault's reminders and nothing else (v1.230.0). Audited as `critical-ack` |
| `/api/energy-settings-check` | GET | none | the last result of the Energy settings check: the sensor's fields, every finding (code, fingerprint, text), every placement it could not judge and the number judged. Also the last attempt, the next run, and the open problems and cards |
| `/api/energy-settings-check/run` | POST | write (6 an hour) | runs the check now and returns the same. If a run is in flight, it shares that one. It may create or dismiss the check's notification |

#### `snapshotForClient()`

This function wraps `store.get()` and adds the live grid backstop: `liveGridBackstop(devices)` →
`grid`, `off_grid = !grid.present`. Since v1.217.0 `grid` also carries `entityAbsent`: whether a
usable grid entity reports the grid absent. Only the dashboard's words use it.

It then enriches the SHP2 device **without changing the original**. It makes shallow copies of the
devices map and of the SHP2 device, attaches `grid`/`off_grid`, and adds `dpuStale` to each source.

- **Why it copies:** `/api/ha-state` and the broadcast path read the raw `store.get()`, which must
  stay byte-identical.
- **Freshness per source:** Since v1.188.1 every panel goes through `panelForClient`
  (`shp2Membership.ts`). The Energy flow card has no clock and keys on the two fields that this
  adds:
  - Each source carries `dpuFrozen`: its Core is listed online, but its content has not changed for
    `SHP2_READBACK_STALE_MS`.
  - The panel carries `readbackFresh` (`shp2ReadbackFresh`).
- **Verdicts of the energy bridge:** Since v1.188.1 (review) each connected source also carries the
  verdicts of the energy bridge. They come from the computation that the two power sensors publish
  (`slotVerdicts`).
  - `ownReading`: the sensors count its Core at its own reading.
  - `pvMeasuredW`: its PV where the sensors read the panel's PV field, trusted or not yet checked;
    else null.
- **Maintenance windows:** Since v1.197.0 the frame also carries `maintenance`, which the card's
  strip reads. It lists each Core whose window is in force, with label, number, start, end, time
  left, held and held-critical counts, source and note.
- **Criticals:** Since v1.230.0 the frame also carries `criticals`, which the page's red box reads.
  It lists each critical alarm and equipment fault that stands without `annunciate: false`. Each has
  its text, the time since when it stands and when it was acknowledged.

#### `/api/ha-state` (selected fields)

- **Power flow** comes from `aggregateFleetFlow` (rounded): `fleet_pv_watts`,
  `fleet_total_in_watts`, `fleet_total_out_watts`, `fleet_battery_net_watts` (positive =
  discharging), `panel_load_watts`, `ac_import_watts` and `off_grid`.
  - **Dark slots:** Fleet PV and Battery Net also count the dark home slots metered at the panel
    (`recorder.bridgedFleetFlow`). They are the same figures as in the MQTT payload.
  - **Off grid:** `off_grid` comes from `liveGridBackstop`, **not** from `acIn < 5`. On a solar home
    the DPU's `ac_in` is ~0 by design.

- **Backup and its timers**
  - **Fields:** `backup_pool_percent`, `backup_reserve_percent`, `backup_full_capacity_kwh`,
    `backup_remaining_kwh` and the two timers `backup_charge_minutes`/`backup_discharge_minutes`.
    The SHP2 always reports both timers, whatever the direction. So each timer passes a gate with a
    ±50 W deadband.
  - **The gate** is `backupTimerGate`. The console's RUN line uses it too. Since v1.190.1 so does
    the dashboard's Smart Home Panel card, through the per-panel `backupTimers` field that
    `panelForClient` sends.
  - **What it reads:** It reads the Cores' battery net while every home Core reports on a fresh
    meter. Since v1.188.1 the energy bridge must also count each Core at its own reading. The gate
    takes the bridge's verdicts (`BridgeVerdicts`).
- **The bound through the panel**
  - Otherwise that sum is not the pool's: with every Core dark it is 0 W. The gate then reads an
    upper bound through the panel. Each dark or frozen Core contributes the delivery of its slot
    (`−sourceWatts`) plus `SLOT_UNMETERED_DRAW_W` (100 W), while that panel is fresh.
  - The slot sees neither the Core's PV nor the Core's own standby and conversion draw. That draw
    comes out of its packs (65-85 W per Core, measured by the energy bridge). So pack net ≤ −slot +
    draw.
- **What a slot proves:** A slot proves a charge only while it takes in more AC than that draw. At
  the reserve hold the slots read about 0 W while the packs still supply the Cores' standby, so no
  time to full is published. A slot that delivers never proves a discharge, since it can be the
  Core's PV passing through. With nothing to bound the net, only the discharge timer is published.
- **Solar of a dark slot**
  - With the sun up, the power sensors read the panel PV field of a dark slot. The field must be
    trusted, or present and not found short of the inferred bound today. That PV then comes out of
    the bound (`−slot − PV + draw`).
  - So by day the timers follow the Battery Net sensor, which publishes `−slot − PV` for that slot.
    Before this rule, the bound stayed positive while Battery Net read a charge, and the time to
    empty was published beside it.
  - The field's check catches a field that reads low, not one that reads high. A field that reads
    high would show the time to full too early. Battery Net beside it would read the same charge.
- **A Core listed offline:** If the cloud lists a Core offline but its MQTT data still arrives, it
  counts at its own pack net, as in the sensors.
- **Remaining fields:**
  - forecast, degradation, runway, RTE, clipping, curtailment and self-consumption;
  - alert counts, split by engine source × severity;
  - the maintenance keys `maintenance_active`, `maintenance_count` and `maintenance_summary`
    (v1.197.0);
  - the Energy settings check's five `energy_settings_*` keys.
- **Cache times:** The worker caches the analytics reports. It keeps the runway 60 s, and clipping
  and curtailment 5 min. Round trip, self-consumption, carbon and tariff last 15 min, forecast and
  degradation 30 min.

---

### Config knobs reference

#### EcoFlow cloud / auth

| Key | Default | Effect |
|---|---|---|
| `ECOFLOW_ACCESS_KEY` | (required, lazy) | IoT-Open access key |
| `ECOFLOW_SECRET_KEY` | (required, lazy) | HMAC signing secret |
| `ECOFLOW_API_HOST` | `https://api-a.ecoflow.com` | REST base |
| `ECOFLOW_DEBUG_SIGN` | unset | `1` logs the signed `toSign` string |
| `ECOFLOW_TRACE_SN` / `ECOFLOW_TRACE_FILE` / `ECOFLOW_TRACE_TOPICS` | unset | MQTT trace diagnostics |

#### Snapshot / freshness / pool guards

| Key | Default | Effect |
|---|---|---|
| `SNAPSHOT_INCLUDE_RAW` | unset | `1` includes the full raw quota in each `DeviceSnapshot` |
| `BACKUP_POOL_GRACE_HOLD_MS` | `180000` | grace-hold window for the coherence gate (0 disables) |
| `BATTERY_SOC_MAX_DROP_PCT` | `25` | single-tick slew rejection threshold (`BACKUP_POOL_MAX_SLEW_PCT`) |
| `HOUSE_PANEL_PATH` | `house-panel.json` beside the DB (supervised), else in memory | house-panel pin + per-panel last rosters (v1.185.0) |
| `GRID_READING_PATH` | `grid-reading.json` beside the DB (supervised), else disabled | persisted not-OK grid reading for the declared-grid veto (v1.180.0); `''` disables |
| `POOL_UNKNOWN_PATH` | `pool-unknown.json` beside the DB (supervised), else disabled | since when each pool has not been read, carried across a restart (v1.187.4). Since v1.224.0 this holds for every panel outage. `''` disables |
| `PACK_GHOSTS_PATH` | `pack-ghosts.json` beside the DB (supervised), else disabled | hidden ghost pack slots carried across a restart (v1.187.1); `''` disables |
| `POOL_ENERGY_BASIS_DIR` | beside the DB (supervised), else disabled | directory for four files; `''` disables. `pool-energy-basis.json` holds the analytics worker's held per-Core capacity ratios and the applied scale. `pool-energy-basis-panels.json` is the main thread's file for secondary panels (v1.187.19, §5.1.3a). `pool-energy-basis-cushion.json` is the main thread's for the house panel, read by the night-charge cushion line (v1.199.0). `pool-energy-basis-bridge.json` is the recorder's on the main thread: the energy bridge's capacity per slot (v1.207.0) |
| `SHADOW_WITNESS_PATH` | `shadow-witness.json` beside the DB | last SHP2 shadow witness (v1.148.0), the record that shows whether the cloud replays an old panel body. Since v1.220.3 a new process also starts its memory of the panel bodies seen from it. Since v1.225.0 these are the last 64 a panel, with its last pool reading and what the next one is judged by. Later additions: its last word on the grid (v1.226.0) and its last backup reserve (v1.231.0) |
| `POLL_SUMMARY_EVERY` | `30` | polls per poll-duration summary line (v1.148.0) |

(`BACKUP_POOL_COHERENCE_SLACK_PCT = 5`, `BACKUP_POOL_HEALTHY_BASELINE_PCT = 30`,
`BACKUP_POOL_SLEW_MAX_AGE_MS = 10 min` are compile-time constants.)

#### Cloud-wedge / reachability

| Key | Default | Effect |
|---|---|---|
| `ECOFLOW_DEVICE_REACHABILITY` | unset | JSON `{ sn: entity_id }` that maps the HA ping sensors; while it is unset, the whole feature is off |
| `REACHABILITY_MAX_AGE_MS` | `150000` | after this age a reachability reading counts as `unknown` |

#### HA MQTT discovery

| Key | Default | Effect |
|---|---|---|
| `MQTT_DISCOVERY_ENABLED` | unset | `1`/`true` to enable (also needs host) |
| `MQTT_DISCOVERY_HOST` | — | HA broker host (required to enable) |
| `MQTT_DISCOVERY_PORT` | `1883` | broker port |
| `MQTT_DISCOVERY_USER` / `MQTT_DISCOVERY_PASS` | — | broker auth |
| `MQTT_DISCOVERY_PREFIX` | `homeassistant` | discovery topic prefix |
| `DATA_DIR` | `/data` | dedup marker location |

(Compile-time: `PUBLISH_INTERVAL_MS = 30 s`, `EXPIRE_AFTER_S = 120`.)

#### Writes

| Key | Default | Effect |
|---|---|---|
| `WRITE_DEBUG_TOKEN` | unset | enables `/api/device/send-command`; required in `x-write-debug-token` |
| `SEND_CMD_COOLDOWN_MS` | `30000` | per-SN send-command cooldown |
| `WRITE_LOG_PATH` | sibling of DB | audit-log location |

(`REFRESH_COOLDOWN_MS = 30 s` is a compile-time constant.)

#### Runtime / HA host

| Key | Default | Effect |
|---|---|---|
| `SUPERVISOR_TOKEN` | injected by HA | enables `haService` Core calls; also flips `dbPath` to `/data/ecoflow.db` |
| `SITE_TIMEZONE` / `TZ` | unset / Home Assistant's zone (set by the Supervisor) | the site clock: `SITE_TIMEZONE` when it resolves, else `TZ`, else `America/Phoenix`. It is resolved once at start. After boot the add-on reads Home Assistant's own `time_zone`; a different zone raises a repair issue (architecture chapter, section 12) |
| `PORT` | `8787` | HTTP server |
| `HOST` | `::` | dual-stack bind |
| `DB_PATH` | `/data/ecoflow.db` (supervised) | recorder DB |
| `LOG_LEVEL` | `info` | `debug`/`trace` adds the DEBUG channel (e.g. the compact unchanged fleet-status line) and a periodic summary of the poll durations. The summary gives p50/p95/max once per `POLL_SUMMARY_EVERY` polls (v1.148.0). There is no line per poll |
| `SSH_ENABLED` / `SSH_HOST` / `SSH_PORT` / `SSH_HOST_KEY` | `false` / `::` / `2323` / `/data/ssh_host_ed25519_key`. The add-on exports its option `false` as `0`. The server alone turns SSH off only on `0`, so SSH is on when the variable is unset | SSH TUI |
| `TUI_USERNAME` / `TUI_PASSWORD` | empty | console login. An empty username logs in as `operator`. With an empty password the browser console has no prompt, and the SSH console refuses every login |
| `TUI_TRUSTED_ORIGINS` | empty | comma-separated extra origins, accepted **verbatim, with no validation**. They need not be private-range or `.local`. A public HTTPS origin is accepted on purpose, for remote HA Cloud access. The same set gates the write-auth origin check, the `/ws` and `/console/ws` upgrades, and CORS. The built-in LAN matching is separate and automatic. |

---

### Edge cases & honest-null summary

- **No LAN protocol.** Everything comes from the cloud. Three things help against its failures, and
  a reflexive device reboot is never one of them:
  - the LAN ping tells a wedged cloud session from an outage;
  - the cloud presence can be refreshed by hand;
  - the add-on rebuilds its own MQTT session, a bounded number of times (§2.15, §2.16).
- **SHP2 is never MQTT-translated.** An untranslatable message does *not* bump `lastUpdated`, which
  protects the panel's freshness clock. So a frozen SHP2 with a failing REST poll still trips
  `Telemetry stale`.
- **Backup pool is an SHP2 aggregate**, not a sum over the slots. So a cloud-offline DPU never makes
  it count too much or too little. A stale slot is intentionally not subtracted.
- **Coherence + grace-hold + slew guard** together keep a short reconnect from causing a cascade of
  false SoC alarms. They never mask a real low near the danger zone, because they treat a drop and a
  rise differently.
- **Spares** are found in this order: the SHP2's live connected-source roster, the persisted
  last-known roster, and last the bench-spare list. A DPU that the list does not name is never a
  spare.
  - The list is `BENCH_SPARE_SNS` when set, else the `SPARE_DPU_SNS` literal. A literal goes stale
    when a plant is rewired. So it decides alone only while neither roster is known.
- **Energy settings check:** It reads OFF only on a fresh check that left nothing unjudged among the
  placements it judges.
  - **What is not judged:** Prices, capacity and the solar forecast are not judged. Nor are the
    `stat_rate` mirror beside a `power_config` and a device's power sensor beside another
    integration's meter. The Upstream device that each device names is used only to find a circuit
    outside Home Consumption. A placement left to Home Assistant's own device-class check is named
    in the reason, not counted as checked.
  - **What reads unknown:** A failed read, an id the registry did not report, an unknown setting or
    statistic, an older Home Assistant and a run outside the add-on. If the entity that an open
    problem names is removed from the registry, that alone is not taken as its fix. While the state
    is unknown, the problem list and count are the ledger's open problems or null, never 0.
- **Honest nulls everywhere:** A null numeric field emits `null`, and HA shows `unknown`, never an
  invented 0/OFF. A null `gridSta` stays null. `backup_reserve_enabled` reads `unknown` when the
  strategy object is absent.
- **Publish readiness (v1.178.0, `publishReadiness.ts`):** A figure computed before its data exists
  is null, not 0.
  - **How fields are withheld:** Both state publishers (MQTT `buildState` and the REST twin
    `/api/ha-state`) pass their payload through `withholdUnready(publishReadiness(...))`. It nulls
    each group of fields whose own input is missing.
  - **Null: fleet in/out, AC import:** These flows (`flow`) are null until an online Core has a
    projection.
  - **Null: Fleet PV, Battery Net:** This pair (`flowBridged`) is null until an online Core has a
    projection, a home Core reports, or the energy bridge meters a dark home slot. It is also null
    while neither figure counts a connected home Core on an online panel. That Core is inside its
    dwell, or its slot cannot be bridged.
  - **Null: panel load:** `panel_load_watts` until the panel reports a channel.
  - **Null: alarms:** The nine alarm counts until the monitor's alert set is complete. Since
    v1.186.0 that means: every alert feed has delivered on a hydrated store. The store is hydrated
    once the first poll has asked every device listed online. At the latest the set counts as
    complete 90 s after the start, or after 5 min while a feed waits for the panel's solar basis.
  - **Null: speakers:** `audible_usable_speakers` until the first speaker probe.
  - **Null: degradation, forecast, clipping**
    - The six degradation fields, while their report is missing or was built on a device map that
      was still filling (v1.187.18).
    - The forecast PV pair, while `pvForecastUnavailable`: there is no PV history on the published
      display basis. That basis adds back the own records of Cores that are connected but have no
      projection.
      - Since v1.220.0 the pair publishes the panel's readings while the alarm basis counts them.
        While the checks refuse them, the pair stays withheld, though the forecast cards may show
        the panel display basis.
    - The clipping trio, while the array peak is 0.
  - **Null: curtailment, CO2, tariff**
    - The curtailment four, CO2 7 d and the tariff three, while their report's `basisComplete` is
      false. For curtailment that basis is home Cores, the panel, weather and a solar posterior.
      After every restart the worker's weather cache is empty until the first Open-Meteo fetch
      succeeds.
    - For tariff, a DPU-only install with no panel listed at all is complete. A panel that is listed
      but not yet projected is not.
    - These four reports also need a Core with a projection, and a Core listed offline is not
      polled. So after a restart with every Core cloud-offline, their fields stay null for as long
      as the Cores are dark.
  - **Curtailment entities:** `pv_curtailment_active` is the one binary sensor governed. It renders
    null as `"None"` (unknown) rather than `"OFF"`, so a restart draws no on→off edge.
    `pv_curtailment_charge_ceiling_pct` is not governed. It is the Cores' live `chgMaxSoc`, null
    when unknown, never a 0 without a model.
  - **Order of the sums:** The fleet sums are taken after the wait for the reports, from the same
    live device map that readiness judges (v1.178.1). Before that, a boot-time sum over nothing was
    taken first and then passed a readiness verdict made after the first poll.
  - **Which Cores count**
    - The fleet flows need an online projected Core that the panel lists as a source. On a DPU-only
      install, with no panel listed at all, any Core will do. For Fleet PV and Battery Net, a home
      Core at its own reading or a dark home slot that the bridge meters serves instead.
    - The projection of a bench spare alone does not make a fleet sum real. While a panel is listed
      but not yet projected, membership is unknown.
  - **First publish and lifetime counters**
    - The first state publish runs on broker connect, ~0.8 s before the first poll. The next one
      came ~75 s later (30 s since v1.186.0). So each of these figures used to publish X → 0 → X at
      every restart.
    - `pv_curtailment_kwh_today` was then `total_increasing`. The dip read as a meter reset, and
      Home Assistant counted the day's curtailment again. Lifetime counters come from the recorder's
      persisted accumulators and are not governed.
  - *v1.187.10 — a reading, not a replay; a complete home basis.* The first part concerns the panel.
    While a Smart Home Panel 2 fails `shp2ReadbackFresh`, its projection is frozen. The same rule
    already makes `shp2_grid_connected` unknown and the dashboard show the panel STALE. The panel
    fails it when it:
    - is cloud-offline;
    - has sent no quota within `SHP2_READBACK_STALE_MS`;
    - replays a cloud shadow, an old answer of the cloud;
    - since v1.225.0, shows a body older than `SHP2_READBACK_STALE_MS` while the cloud goes back to
      old ones.
  - **Fields of a live panel**
    - `panel_load_watts` sums every panel's channels, so it now needs every projected panel fresh.
    - The new group `panelLive` needs the house panel fresh. It holds `grid_home_watts`,
      `shp2_grid_status`, `backup_pool_percent`, `backup_remaining_kwh`, `backup_charge_minutes` /
      `backup_discharge_minutes` and every `circuit_<ch>_watts`. The circuit keys are dynamic, so a
      pattern matches them (`READINESS_PATTERNS`).
    - Before, Panel Load kept its last value through a stale shadow while the Cores' battery net
      rose by ~2 kW. MQTT `expire_after` cannot catch such a freeze, because each 30 s republish
      resets the timer.
  - **Ungoverned fields, first quota**
    - This group does not govern the lifetime counters (per-circuit too), the battery net, the
      capacity, the reserve settings and the frozen-for diagnostic. The battery net is null through
      `flowBridged` while a dark home slot's panel reading is not fresh.
    - Only a quota first proves freshness (`lastQuotaAtMs`, which for the panel only the REST poll
      writes). So after a restart these fields are also null until the panel's first quota lands.
  - **Forecast and runway basis:** The second part concerns the home basis.
    `projected_low_soc_percent` / `_at` join the forecast PV group. A new `runwayBasis` group
    governs `runway_to_reserve_hours`, `runway_to_empty_hours`, `runway_recent_load_watts` and
    `runway_forecast_pv_used_kwh`.
    - Both groups are null while the forecast or runway was built on a pending home basis
      (`homeBasisPending`, below). The runway fields are also null while the runway report is
      missing.
  - **The audible status** is not a readiness field. By its own rule (`audibleStatus`) it reads
    `unknown` before the first probe.
- **Pending home basis (v1.187.10, `analytics.homeBasisPending`):** The analytics worker starts on
  the first snapshot with any projection. At a restart that is often the panel's alone.
  - **The first forecast before:** It lacked every Core's PV and was still published as definite
    values. It read Projected Low SoC 0 % and a finite runway to reserve and to empty.
    `forecast_basis_incomplete` was OFF, because the PV-cold test needs a home Core in the map.
  - **Which Core is pending:** A home Core that the panel lists as a connected source and the device
    list reports ONLINE, but that has no projection yet. Its first quota has not landed. A Core
    listed offline is a cloud wedge, not pending, and keeps the conservative figures.
  - **While it is pending:**
    - The forecast is structurally incomplete (`homeBasisPending` on the value). It is cached only
      briefly and then rebuilt.
    - The runway is marked `basisPending` and is not cached. It neither reads nor arms the to-empty
      hysteresis. Before, a crossing at boot had latched there and clamped the next complete reserve
      crossing to it.
    - The lighting posture is not advanced on either.
  - **Time limit:** `HOME_BASIS_PENDING_MAX_MS` (10 min) from the load of the analytics module.
    After that, a Core whose quota keeps failing while it stays listed online no longer counts as
    pending. The figures then publish again instead of reading unknown indefinitely.
  - **Alarm path:** Unchanged. It reads the same conservative figures as before.
  - **Other figures at a start:** These have not changed. `night_charge_recommended` still reads OFF
    until the first plan (fail-safe by design). `self_consumption_coverage_partial` and the daily PV
    peak restart from in-process state.
- **Write surface is intentionally tiny**, rate-limited, allow-listed, sanity-bounded,
  and fully audit-logged.


---

### 2.14 Request-signing clock correction (`server/src/ecoflow/clockOffset.ts`) — v1.69.0

The add-on signs every REST request to EcoFlow with a timestamp from the local clock. If the host's
clock is wrong, the cloud rejects every call with `8521 signature is wrong`. On 2026-08-04 the host
booted after a power cut with its clock 170 s behind (no RTC battery then fitted). The add-on held
zero telemetry for 22 minutes while it reported healthy.

Every HTTP response carries a `Date` header, **including the 8521 rejection itself**. So the first
rejected request already shows how far the clock is off.

- **Which offset is adopted:** `noteServerDate` adopts the measured offset within two limits. The
  deadband is 2 s: a smaller difference is round-trip latency, not a wrong clock. The sanity bound
  is 24 h: an absurd header means a broken proxy, not a wrong host clock.
- **Where the offset applies:** `signingNowMs()` applies it **to signing only**. Recorder
  timestamps, alert onsets and night-charge windows always use the system clock.
- **Recovery and test harness:** The add-on recovers within one poll cycle and need not wait for
  NTP. The committed harness is `scripts/mutate-telemetry-blind.mjs`. Its starred mutant makes
  signing ignore the learned offset, which silently restores the 22-minute outage.

**v1.109.0 — the deadband must yield to a rejection.**

- **The outage of 2026-08-25:** At 02:46 a marginal adoption of −2.1 s crossed the vendor's
  (evidently tight) timestamp tolerance. Every poll then failed with
  `8524 timestamp's value is invalid` for six minutes. The Date header of each rejection measured
  the true offset. But it differed from the bad offset by ~2.0 s, just inside the 2 s deadband. So
  the very evidence that would have fixed signing was discarded as jitter.
- **The rule for rejections:** `rest.ts` calls `noteTimestampRejection` whenever the response code
  is 8521/8524. It adopts any finite, plausible measurement and bypasses the deadband. Of the gate
  on the round-trip time (RTT) only the absolute cold ceiling applies here. The vendor's degraded
  window makes all responses slow, and a 2×-median gate could block recovery exactly when it is
  needed.
- **Clock steps on the host:** HAOS restarts systemd-timesyncd on every 2-hourly DHCP renewal. Each
  restart performs an "Initial clock synchronization" step. So small steps of the host clock are
  routine on the reference plant's Raspberry Pi, not exceptional.

### 2.15 Telemetry-blind self-alert (`server/src/telemetryBlind.ts`) — v1.69.0

When the add-on itself holds no telemetry, a quiet system is the most dangerous system. This is the
one condition where that is so. `assessBlind` raises the CRITICAL `telemetry-blind` alert when there
is no usable device telemetry. It waits for the boot grace (`TELEMETRY_BLIND_BOOT_GRACE_MS`, 3 min)
or the freshness bound (`TELEMETRY_BLIND_STALE_MS`, 5 min).

- **What counts as healthy:** Devices **and** a fresh successful poll. A device map left over from
  before an outage is not sight.
- **The clock starts at the last new reading (v1.220.1).** The add-on recognises a replayed panel
  body only after five identical polls and four minutes (*Cloud shadows and the sticky clocks* in
  [chapter 2](02-1-cloud-protocol-and-snapshot.md)). Before v1.220.1 each of those polls counted as
  a success. So a frozen feed was called blind nine minutes after its last new reading and rebuilt
  only then. Its alarm was due at fourteen.
- **The onset and its limits**
  - A failed panel verdict now tells `notePollFailed` when the standing body was first seen
    (`SnapshotStore.panelContentSinceMs`). The clock goes back to that time, never forward. So the
    feed is called blind and rebuilt at 5 minutes, and the alarm comes at 10, or at 5 when no
    rebuild is available (below). "Since" and the minutes in its text count from when the body
    stopped changing.
  - Two limits remain. A single new body during a freeze does not release the latch, so the count
    runs on from the first one. After a restart during a freeze, the count starts at the first poll
    after the start.
- **Classes of poll error:** `classifyPollError` tells `auth`, `network` and `other` apart. `auth`
  is 8521 / "signature is wrong"; on this hardware that means a wrong clock, not wrong credentials.
  Sustained auth-shaped failure sets `shouldSelfHeal` on the verdict, limited by a cooldown, but
  nothing reads that field. The rebuilds of a blind episode are the ones described next.
- **Remediate first (v1.166.0, `blindRemediation.ts`).** When the alert first goes active, the
  add-on rebuilds the MQTT session at once. It holds the alert silent for at most
  `BLIND_REMEDIATION_VERIFY_MS` (5 min): on screen and in `/api/health`, but with no voice or push.
- **How the hold ends**
  - If telemetry returns inside that window, the alert clears without ever sounding. If the add-on
    is still blind at the deadline, the alert is released as before.
  - When no remedy is available, the alert fires immediately. That is so when the rolling-24 h heal
    budget shared with §2.16 is spent, or when a heal ran less than `BLIND_REMEDIATION_MIN_GAP_MS`
    (15 min) ago. There is one held remediation per episode.
  - If a rebuild cannot fix the cause, the alarm therefore comes up to ~5 min later than the stale
    bound alone would bring it.
- **While the alert then stands (v1.230.1)**, the add-on tries the rebuild again beside it
  (`canRetryWhileBlind`). All of these must hold:
  - The last rebuild of any kind was at least 15 min ago.
  - There were fewer than `BLIND_RETRIES_MAX` (3) retries in the last 24 h.
  - EcoFlow's device list answered within the last 3 min (`CLOUD_ANSWERS_MS`). Without the cloud a
    new session has nothing at its other end.
- **How a retry is counted**
  - A retry holds nothing. It is booked apart (`retryTimesMs`) and takes nothing from the 24-h
    budget, the self-heal's cooldown or its dwell. So through one stall every rebuild that would be
    made without the retries is still made, and at the same minute.
  - A retry does count in the 15 min, because the readings it brought back did not last either. So
    an episode that begins sooner after it is not held for a rebuild but alarms at once. Before,
    such an episode waited for the self-heal's 60-min cooldown.
- **In the health route:** While blind, `/api/health` returns `ok:false` **and HTTP 503**, so an
  uptime probe that polls it sees it. The add-on declares no Supervisor `watchdog` address.
- **`pollErrorKind`** in `/api/health` is the error class only while a failure is current: blind, or
  a failed poll not yet followed by a success. Otherwise it is `null` (`healthPollErrorKind`,
  v1.187.10). Before, a healthy add-on read `"other"`, the classifier's fallback for no error.

**Panel verdicts (v1.154.0).** An alarm-path SHP2 poll that failed, was never asked or was replayed
also leads here. `notePollFailed` carries `{cause, sns}`. This is bound to that failure, and any
other failure clears it.

- **Other devices still current**
  - Another device is current (`blindAlertContext`) when it is online and has a dpu/shp2 projection
    and a quota write inside the stale bound. It must not itself be replaying, nor be a Core outside
    the home pool.
  - When the failure is a panel verdict and at least one other device is still current, the alert
    names the panel condition. It does not claim that the add-on sees nothing. An example is *"Panel
    data is stale — grid presence unknown"*, with the count of devices still reporting.
- **Nothing else current:** The alert then uses the original text, because that text is then true.
  Id, severity and priority are the same either way, and the Cause fact names the verdict.

### 2.16 Cloud-session self-heal (`server/src/sessionSelfHeal.ts`) — v1.76.0

**v1.108.0 — electrical-idleness gate.** EcoFlow devices send messages in proportion to electrical activity. So idleness, not a wedged session, explains why an idle device's rate collapses. The 08-24 audit found two effects. The detector repeatedly flagged an off-panel spare parked at its charge cap (2–4 msg/min against a baseline learned while panel-wired). And it burned the nightly self-heal budget on an all-idle fleet.

- **What is skipped**
  - The tick now does not SURFACE a device (push + warn) while `|totalInWatts| + |totalOutWatts| < 30 W` (`isElectricallyIdle`, messageRateFloor.ts). It still SAMPLES the device, so learned baselines stay honest.
  - A missing reading counts as not idle, so the device stays monitored. The SHP2's projection has no such fields, so idleness never suppresses it. A discharging (islanded) Core is never idle, and a wedge on hardware that moves real power still surfaces. One side effect is intended: the nightly all-idle vendor window no longer consumes self-heal budget.
- **Correction (v1.157.0):** That held only for collapses that never surfaced. Since v1.111.0 a collapse that surfaced while its device was active is HELD through idleness. An idle Core cannot clear the 10 msg/min recovery bar. So on 2026-09-13 three Cores held at reserve spent four heals on a healthy session (see v1.157.0 below).

**v1.111.0 — idleness gates ENTRY, never eviction.**

- **The stateless gate before:** The v1.108.0 gate decided anew on each tick. So a brief idle spell
  in the middle of a collapse EVICTED the standing alert. The alert resolved silently, and a
  duplicate push followed when it fired again. Some pushes also had no matching warn line, because
  the tracker's fired-edge had been used up while suppressed. On the night of 08-26 there were six
  pushes and zero warns. They fell on the night-charge write edges that woke the fleet.
- **The decision now:** `decideCollapseSurfacing` (pure) decides. Going offline evicts, since that
  is the offline alert's business. Recovery evicts. Idleness only blocks the initial entry. The
  collapse warn logs exactly once per surfaced episode, even when the edge passed during an idle
  spell. The harness now has 16 mutants.

**v1.112.1 — entry additionally requires starved-RIGHT-NOW.**

- **First live night of v1.111.0:** Every late surface fired during the RECOVERY dwell, the wait
  that confirms a recovery. The device woke at the night-charge write edge and its rate rebounded
  instantly. The warn then read "collapsed to 34 msg/min (baseline ~15)", contradicting itself.
  Meanwhile the alert pushed for the ~4 minutes the tracker needed to confirm recovery. One episode
  idled open 7 h that way.
- **The added condition:** Entry now also requires that the current rate is under the collapse floor
  (`floorFraction x baseline`). A missing value counts as starved. An episode that has already
  rebounded closes silently through the recovery dwell. An active device that is still starved (the
  SHP2-crawl case) surfaces exactly as before. Holding is untouched. Harness 17/17.

**v1.157.0 — an idle device's held collapse no longer votes for a heal.**

- **What counts for the quorum**
  - `selfHealQuorum` (sessionSelfHeal.ts) decides the heal quorum, not the size of the alert set. A
    surfaced collapse counts in two cases. Either its device is the alarm-path panel (by identity,
    whatever its projection reads), or the device is not electrically idle on this tick. The entry
    gate uses the same `isElectricallyIdle` reading, where a missing power reading counts as not
    idle.
  - Unchanged are the alert set, its push dwell, the latch, the dwell, the cooldown, the rolling
    budget and the panel exception (§12m).
- **The night of 2026-09-13:** The collapses of three Cores surfaced at 21:31 while they discharged.
  The 21:35 heal restored the session. At 21:37, inside the recovery dwell, the packs reached
  reserve. The held collapses kept a three-device quorum, which spent heals at 22:35, 23:35, 00:35
  and 01:35. At 02:35 the cap stood the healer down. Replayed under the new rule, that night heals
  once.
- **The log lines:** The heal warn line now lists its members (`[counted: …]`). Its "N devices
  starved" counts those members, not every surfaced collapse. When a device leaves the quorum as
  idle, one info line is logged per edge.
- **A single idle tick:** This is an accepted trade-off, pinned by a test. If a Core reads idle for
  a single tick during an active wedge and the count then drops below the quorum, the dwell
  restarts. Harness `scripts/mutate-heal-idle-quorum.mjs` (17/17).

**v1.158.0 — the same set now also holds the PUSH.** v1.157.0 took the heal vote from a held-idle
device but left the notification.

- **The cards of 2026-09-13:** So three `[Medium] Device barely reporting` cards pushed at 21:51.
  That was twenty minutes after a collapse which the 21:35 rebuild had already fixed: the panel was
  back at 31 msg/min by 21:41. The cards stood until the packs woke at 07:04-07:29. They told the
  operator to check the cloud session and power on three healthy packs.
- **The push dwell:** The rate-floor tick publishes the `idleExcluded` set of `selfHealQuorum`
  (`setRateFloorIdleHeld`). As long as an alert's device is in it, `pushDwellStart` re-bases the
  20-minute dwell. So the device must be ACTIVE and still starved for the whole dwell before the
  push goes out.
  - The CARD is unchanged: same episode, same on-screen alert. The alarm-path panel is never held
    (identity). A collapse that never idles pages at 20 minutes exactly as before.
- **Learned-baseline alerts:** ★ v1.158.0 left one effect in place: a held-idle collapse also
  suppressed the learned-baseline alerts for as long as it was held (9 h 30 m on 2026-09-13/14).
  Since v1.184.0 `applyStarvedFeedFilter` (`analytics.ts`) drops those alerts only for a collapse
  that is not held idle (`starvedFeedSns`). So an idle pack keeps its learned-baseline alerts.
  Harness: `scripts/mutate-push-dwell.mjs`.

The add-on rebuilds its own MQTT session when a quorum of devices is in a surfaced message-rate
collapse for `SELF_HEAL_AFTER_MS` (20 min). The rebuild is a stop, a new fetch of the certificate
and a fresh connect. `selfHealQuorum` counts a device that is not electrically idle on this tick, or
the alarm-path panel. That panel alone also satisfies the quorum (§12m).

- **The guards** are the multi-device threshold, the dwell, a 60-min cooldown, a post-heal onset
  reset and a 6-heal cap. The cap covers a **rolling 24 h window persisted to
  `/data/self-heal-budget.json`** (v1.93.0). Mutants prove that each guard is needed
  (`scripts/mutate-session-self-heal.mjs`, 8/8). The rule for quorum membership has its own
  (`scripts/mutate-heal-idle-quorum.mjs`, 17/17).
- **The cap across restarts:** Before v1.93.0 the budget lived in the process, so the cap was really
  "6 per process lifetime". With this add-on's restarts that gave 10 rebuilds in 22 h against a
  nominal cap of 6. `lastHealMs` is stored with the budget, so the cooldown also survives a restart.
  The retries of a blind episode are stored there too (`retryTimesMs`, v1.230.1). `starvedSinceMs`
  is deliberately not stored: the dwell is re-earned against live telemetry.
- **The rolling window:** The window rolls since v1.90.0. Each heal frees its slot when it is more
  than 24 h old, so the cap is a true rate limit. Before, the cap was keyed to the UTC day. It reset
  to zero at UTC midnight, 17:00 at the reference plant, and granted a fresh burst in mid-evening.
- **Failed rebuilds:** This only touches the read path. REST polling goes on, and a failed rebuild
  falls back to the existing `startMqttWithRetry` backoff.
- **Overlapping rebuilds:** Two rebuilds can come close together, since a retry does not move the
  cooldown. Only the newer keeps its session (`mqttChain`, v1.230.1). A session that is answered
  after a newer one began is closed, because two under one client id throw each other out.

The quorum is `effectiveQuorum`: the smaller of `SELF_HEAL_MIN_DEVICES` (2 when unset) and the
number of devices on the account (v1.191.0). So an account with a single device can still trigger a
rebuild. The count covers every device on the account, not only the online or eligible ones. On a
plant with more devices than the setting, a dark half of the fleet therefore does not lower the
quorum. With no device known yet the setting stands.

**Measured verdict (maiden night, 2026-08-11, reference plant).** The mechanism did exactly what it
was built to do: five rebuilds, each technically perfect (~1.4 s, all subscriptions restored). It
**did not shorten the starvation**. Message rates stayed pinned through every heal window. Recovery
arrived at ~05:11 MST, the same wall-clock minute as on the prior heal-free night.

- **Where the cause lies:** The nightly starvation is therefore **upstream of the client session**,
  and no client-side rebuild can end it. It is a window on EcoFlow's cloud or device side. Its onset
  varies; its recovery is anchored near 05:11 MST.
- **Why it is kept:** The healer stays as a bounded, harmless probe for other kinds of wedged
  session (e.g. the 08-08 keepalive death). It is not a fix for the nightly window.

