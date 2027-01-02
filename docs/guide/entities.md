# Home Assistant entities

Power publishes its readings to Home Assistant through MQTT discovery. Turn it on with
`MQTT_DISCOVERY_ENABLED`. Point `MQTT_DISCOVERY_HOST`, `MQTT_DISCOVERY_USER` and
`MQTT_DISCOVERY_PASS` at your broker, for example the Mosquitto add-on. Every entity appears under
one device, **Power**. This page has one row per entity. `scripts/check-docs.mjs` and the test suite
check that it matches what the discovery code publishes.

**How entities are named.** Home Assistant creates an entity_id once, the first time it discovers an
entity. It builds the id from the device name and the entity's name, and keeps it tied to the
unique_id. The first column shows the id a fresh install gets. An older install, or one where you
renamed an entity, may show a different entity_id. In that case find the entity by its unique_id
under **Settings → Devices & services → Entities**. Renaming an entity in Power changes only its
friendly name.

**How values arrive.** One state message on `ecoflow_panel/state` refreshes every sensor and binary
sensor every 30 seconds. Each alarm-priority switch has its own state, sent when it changes.

- **Unknown:** A reading Power does not have reads unknown, never a made-up 0.
- **Unavailable:** Every entity reads unavailable while the add-on is stopped or has lost the
  broker. Live sensors also turn unavailable 120 seconds after their last update, so a stalled
  add-on does not show as frozen values.
- **Counters, estimates and plans:** The lifetime counters and the two daily estimates (PV Clipped
  Today, PV Curtailed Today) never expire. The night-charge and mid-day entities expire after 25
  hours.

## Power flow

Live power, refreshed every 30 seconds. The fleet figures sum the Cores connected to the panel; bench spares off the panel are not counted.

While a Core connected to the panel has no reading of its own, Fleet PV and Battery Net count it from the panel's own meter on its slot.

- **Which Cores are counted this way:**
  - A Core that is cloud-offline.
  - A Core listed online whose readings have stopped changing. Its cloud answers with an old reading, or not at all.
  - A Core listed online whose readings have not arrived yet after a reconnect.
- **What is counted:** Battery Net adds the power that the Core's slot delivers, minus the Core's solar. Fleet PV adds that solar.
- **Solar of the slot:** At night the solar is 0. Night is judged at the site's coordinates: `FORECAST_LAT` / `FORECAST_LON`, or Home Assistant's home location with `SITE_LOCATION_FROM_HA`. In daylight the solar is the panel's solar reading for the slot. Through the day that reading is checked against the solar the Core demonstrably took in: its output plus the rise in its charge level.
- **When both figures read unknown:** Fleet PV and Battery Net read unknown, rather than show a partial sum, in these cases:
  - The panel reports no solar reading for the slot.
  - The solar reading has fallen short of the check above for an hour, or is 2 kWh short, which counts at once. Both figures then stay unknown for the rest of the day.
  - The panel's own reading is not fresh.
- **Offline panel:** A Core on a panel that is itself offline is left out of both figures, because nothing of it can be read. On a two-panel install the other panel's Cores still count.
- **Offline listing:** A Core the cloud lists offline whose own data still arrives counts at its own reading.
- **First minutes of an outage:** For its first three minutes without a reading of its own, a Core is in neither figure, so both read unknown. A brief offline flag is not an outage.
- **Standby and conversion:** The slot meter sees only the power crossing between the Core and the panel. It leaves out the Core's own standby and conversion draw.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `sensor.power_fleet_pv` | `ecoflow_fleet_pv_watts` | Solar power into the Cores (MPPT input, DC). A Core with no reading of its own counts from the panel | W |
| `sensor.power_panel_load` | `ecoflow_panel_load_watts` | Load on the panel's circuits, summed | W |
| `sensor.power_ac_import` | `ecoflow_ac_import_watts` | AC power into the Cores' inputs (grid charging). A Core with no reading of its own counts from the AC its panel slot takes in, never from its last reading. Unknown while no Core connected to the panel is online in the EcoFlow cloud, even while the panel charges them. Battery Net and Grid Power (Home) go on | W |
| `sensor.power_battery_net` | `ecoflow_fleet_battery_net_watts` | Net battery power across the packs. Positive is discharging. A Core with no reading of its own counts from its panel slot | W |
| `sensor.power_grid_power_home` | `ecoflow_grid_home_watts` | Whole-home grid power at the panel's main | W |

## Battery pool and panel settings

The pool is the backup pool the panel reports. The reserve is the panel's own backup-reserve setting, read live.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `sensor.power_backup_pool` | `ecoflow_backup_pool` | Charge of the backup pool. Use it as the battery's state of charge sensor in the Energy dashboard (Home Assistant 2026.6 and later). It is the one battery-class sensor | % |
| `sensor.power_backup_remaining` | `ecoflow_backup_remaining_kwh` | Energy in the backup pool as the panel reports it: its pool % × the Cores' nameplate capacity. It reads high when the packs hold less than nameplate. The Off-grid runway uses their measured capacity where one is known | kWh |
| `sensor.power_backup_capacity` | `ecoflow_backup_full_capacity_kwh` | Full capacity the panel reports for the pool (the packs' nameplate sum) | kWh |
| `binary_sensor.power_core_out_of_backup_pool` | `ecoflow_pool_core_out` | On while the panel's pool capacity is one Core or more short of the sum of its source slots. The "Core out of the backup pool" alarm then stands. Off only on a capacity reading at most 15 minutes old. More below the table. | on / off |
| `sensor.power_backup_reserve_floor` | `ecoflow_backup_reserve_percent` | The panel's backup-reserve setting, read live. While an overnight or daytime charge of Power's holds the reserve up, it shows the raised value. It is a setting, not a charge level and not a state of charge, so it carries no battery device class (diagnostic) | % |
| `sensor.power_solar_backup_reserve` | `ecoflow_solar_backup_reserve_percent` | The panel's solar backup reserve setting (diagnostic) | % |
| `sensor.power_backup_reserve_enabled` | `ecoflow_backup_reserve_enabled` | Whether the panel's backup reserve is on; unknown while the panel's settings are unavailable (diagnostic) | on / off |
| `sensor.power_smart_backup_mode_code` | `ecoflow_smart_backup_mode_code` | The panel's smart-backup mode, as its raw code (diagnostic) | code |
| `sensor.power_backup_mode_code` | `ecoflow_backup_mode_code` | The panel's backup mode, as its raw code (diagnostic) | code |
| `sensor.power_overload_mode_code` | `ecoflow_overload_mode_code` | The panel's overload mode, as its raw code (diagnostic) | code |

**More on `binary_sensor.power_core_out_of_backup_pool`:**

- **When it reads unknown:**
  - Before the first usable reading, while the panel's reading is stale, and after a restart with no reading.
  - While the capacity reads short and no reading in the 15 minutes before it showed the whole capacity.
  - After a start at which the alarm's saved state could not be restored, while a slot of the panel is outside what its capacity is counted against.
- **What unknown means:** Unknown is not off.

## Grid

Grid presence is decided in one place, and the alarms use the same answer. The decision uses the panel's own grid flag, measured grid import, `GRID_PRESENCE_ENTITY` and `GRID_AVAILABLE`. When the signal is missing, the grid reads not present.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `binary_sensor.power_off_grid` | `ecoflow_off_grid` | On when the grid is not present | on / off |
| `binary_sensor.power_shp2_grid_connected` | `ecoflow_shp2_grid_connected` | The panel's own grid-line flag; unknown while the panel is offline or its reading is not fresh | on / off |
| `sensor.power_shp2_grid_status` | `ecoflow_shp2_grid_sta` | The panel's grid-status code, in words (diagnostic) | text |

## Runway and forecast

The runway says how long the pool would last with the house islanded, that is, running without the grid. It is an hour-by-hour projection. While the grid is carrying the house, the two "islanded-only" flags are on. A low reading is then information, not an emergency.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `sensor.power_runway_to_reserve` | `ecoflow_runway_to_reserve_hours` | Hours until the pool reaches its reserve; 999 when no crossing is projected. While a charge of Power's holds the reserve up, the level before the raise counts. With the pool already at or under the reserve it does not read 0. It then gives the next crossing after a projected recharge, or 999, so read Backup Pool and Runway to Empty then | h |
| `sensor.power_runway_to_empty` | `ecoflow_runway_to_empty_hours` | Hours until the pool is empty; 999 when no crossing is projected | h |
| `binary_sensor.power_runway_projection_islanded_only` | `ecoflow_runway_projection_islanded_only` | On while the grid is carrying the house, so the runway is an outage projection | on / off |
| `sensor.power_forecast_pv_next_24h` | `ecoflow_forecast_pv_next_24h_kwh` | Forecast solar energy for the next 24 hours. It comes from the panel's own solar readings while the runway counts them | kWh |
| `sensor.power_projected_low_soc` | `ecoflow_projected_low_soc` | Lowest pool charge in the forecast, on the solar the runway alarm counts. Two kinds of Core count from the panel's own solar readings, while the add-on's checks accept those. One is a Core not read since the add-on started. The other is a Core back for less than about half of the last 30 days. Otherwise only the Cores the add-on has read count | % |
| `binary_sensor.power_projected_low_soc_islanded_only` | `ecoflow_projected_low_soc_islanded_only` | On while the grid is carrying the house, so the projected low is an outage projection | on / off |
| `binary_sensor.power_forecast_basis_incomplete` | `ecoflow_forecast_basis_incomplete` | On when the forecast is missing part of its basis (diagnostic) | on / off |

## Solar, curtailment and efficiency

All of these entities but two need the Cores' own readings. The panel's solar readings do not stand in for them. The two exceptions are:

- **Solar Fraction of Load** comes from the panel's meters.
- **Self-Consumption Coverage Partial** is on while a Core is offline.

Some entities read unknown while no Core has been read since the add-on started (every Core offline in the EcoFlow cloud):

- The clipping, curtailment, charge ceiling, soiling and round-trip efficiency entities read unknown.
- PV Direct Use Ratio reads unknown once the last 7 days hold no solar recorded by a Core.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `sensor.power_pv_clipped_today` | `ecoflow_pv_clipped_kwh_today` | Estimated solar energy clipped today: a daily total that restarts each day. It is an estimate, not a meter, so it has no device class | kWh |
| `sensor.power_pv_array_peak` | `ecoflow_pv_array_peak_watts` | Highest hourly solar power observed. Clipping is judged against this ceiling (diagnostic) | W |
| `binary_sensor.power_pv_curtailment_active` | `ecoflow_pv_curtailment_active` | On while solar is being curtailed because the batteries are full | on / off |
| `sensor.power_pv_curtailment_surplus` | `ecoflow_pv_curtailment_surplus_watts` | Solar power going unharvested now | W |
| `sensor.power_pv_curtailed_today` | `ecoflow_pv_curtailment_kwh_today` | Estimated solar energy curtailed today: a daily total that restarts each day. It is an estimate, not a meter, so it has no device class | kWh |
| `sensor.power_pv_curtailed_7d` | `ecoflow_pv_curtailment_kwh_7d` | Solar energy curtailed over the last 7 days | kWh |
| `sensor.power_charge_ceiling` | `ecoflow_charge_ceiling` | The Cores' configured maximum charge level, averaged. Curtailment is judged against it (diagnostic) | % |
| `sensor.power_solar_soiling` | `ecoflow_soiling_drop_percent` | Estimated output loss from panel soiling | % |
| `sensor.power_solar_fraction_of_load` | `ecoflow_solar_fraction_of_load` | Share of household load met by solar | % |
| `sensor.power_pv_direct_use_ratio` | `ecoflow_direct_use_ratio` | Share of solar used directly by the house | % |
| `binary_sensor.power_self_consumption_coverage_partial` | `ecoflow_self_consumption_coverage_partial` | On when the self-consumption figures cover only some of the Cores (diagnostic) | on / off |
| `sensor.power_round_trip_efficiency` | `ecoflow_round_trip_efficiency` | Measured battery round-trip efficiency | % |

## Energy counters

These are lifetime counters (`total_increasing`) for the Energy Dashboard. They carry no expiry, so a pause in the updates leaves the last value standing. While the add-on is stopped they read unavailable, like every entity. A counter reads unknown, never 0, until its total exists.

Every counter only rises. Home Assistant reads a value below 90 % of the previous one as a meter reset and counts the whole new value again. It counts any rise as energy. So a counter never steps down or jumps up when what it measures changes.

- **When a Core leaves or joins:** When a Core leaves the panel or joins it, Battery Energy In and Out continue from where they were once the change has held for about 15 minutes. A Core that joins counts only from the end of those 15 minutes. Its battery energy before that is not counted, nor is anything it charged or discharged off the panel.
- **Drops between updates:**
  - If a reading drops by up to 5 kWh between updates, the counter holds its last value until the reading passes it again. Nothing is counted twice.
  - After a larger drop with no known cause, the counter continues from its last value. The log gets a warning that names the counter.
  - If the reading climbs back within a day of such a larger drop, in one update, up to the amount of the drop is not counted again.
- **Delay between updates:** Between updates every counter except Battery Energy In and Out counts up to the newest reading behind it. That is the panel's reading, or each Core's for PV Production and Grid to Battery Charge. The counter trails that reading by up to one reading interval (up to 5 minutes for a steady load). The energy arrives late; it is never lost.
- **Going back to older releases:** When a counter continues across one of these changes or drops, Power keeps the difference as `shiftWh` in `/api/lifetime-energy`. If you then go back to a release that does not carry it, the counter steps by that amount.

The battery and solar counters keep rising through a Core outage. While a Core connected to the panel has no reading of its own, its battery and solar energy are counted from the panel's meter on its slot. Such a Core is cloud-offline, or listed online with its readings stopped or not yet arrived.

- **Battery in and out:** Energy the slot delivers is battery out, unless it was solar. Energy into the slot is battery in, and so is the solar that charges the Core.
- **Solar share:**
  - At night the solar is 0.
  - Once the panel's solar reading for the slot has been checked against the inferred figure, that reading is used.
  - Otherwise the solar is inferred from the slot's net output plus the rise in the Core's charge level. This reads somewhat low, because the Core's own draw is invisible to the slot.
  - The add-on log states each check with both figures.
- **Panel figures and Core counters:** These figures are measured at the panel, after the Core's conversion. Battery out therefore reads lower than the Cores' own counters would.
- **Handover between Core and panel**
  - The panel takes over from the Core's own figures at the moment the Core's own readings stopped. Energy already counted is therefore neither dropped nor counted twice.
  - A Core the cloud lists offline whose own data still arrives keeps counting from its own figures.
  - When a Core the panel took over reports again, the jump in its own counters is absorbed instead of landing in one hour. That energy was already counted.
  - Battery data that arrives before the Core is listed online and reporting again is absorbed the same way, since the panel is counting that time.
- **Restarts and crashes**
  - No counter steps down when a Core goes offline between updates. The same holds when the add-on restarts during an outage, after a crash too.
  - There is one exception: the add-on crashes while a Core still reports, and the Core goes offline before the add-on is back.
  - In that case, right after the restart, solar and Grid to Battery Charge read up to 5 minutes' worth of energy lower. The first update, about 30 seconds later, counts it back. Up to 5 minutes of that Core's battery energy is counted twice.
- **Panel offline:** Nothing is counted while the panel itself is offline, except for the pause described below.
- **Panel reading not fresh:** The panel's reading is not fresh while the cloud replays it or a poll fails. During that time, a Core taken over by the panel whose own data has come back counts its battery energy from its own pack meters.
- **Pauses in the panel's readings**
  - A pause of up to 30 minutes in the panel's readings is filled in with the reading held through it. This applies to Panel Load, Grid Import (Home), each circuit and the Cores the panel meters.
  - In such a pause the cloud replays its last reading, a poll fails, or the panel is briefly listed offline. The add-on must keep reading the panel throughout.
  - A longer pause, such as an internet outage, is not filled in. Neither is a pause across an
    add-on restart.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `sensor.power_pv_production` | `ecoflow_pv_lifetime_kwh` | Solar energy produced. While a Core has no reading of its own, its share is counted at the panel | kWh |
| `sensor.power_home_consumption` | `ecoflow_load_lifetime_kwh` | Household energy consumed | kWh |
| `sensor.power_grid_import_home` | `ecoflow_grid_to_home_lifetime_kwh` | Grid energy imported by the home, at the panel's main | kWh |
| `sensor.power_grid_to_battery_charge` | `ecoflow_grid_import_lifetime_kwh` | Grid energy into the Cores' AC inputs: the battery-charging share. A Core with no reading of its own counts from its panel slot (diagnostic) | kWh |
| `sensor.power_battery_energy_in` | `ecoflow_battery_charge_lifetime_kwh` | Energy into the batteries. While a Core has no reading of its own, its share is counted at the panel | kWh |
| `sensor.power_battery_energy_out` | `ecoflow_battery_discharge_lifetime_kwh` | Energy out of the batteries. While a Core has no reading of its own, its share is counted at the panel | kWh |
| `sensor.power_battery_energy_from_grid` | `ecoflow_battery_from_grid_lifetime_kwh` | The batteries' charge from the grid: each panel slot's AC intake, less what a reporting Core passes from it to its own outlets. Where the panel main has a reading, the value is held to what Grid Import (Home) counted for the main | kWh |
| `sensor.power_battery_energy_from_solar` | `ecoflow_battery_from_solar_lifetime_kwh` | The batteries' charge from solar: each Core's solar less its outputs. While a Core has no reading of its own, its share is counted at the panel | kWh |

Battery Energy from Grid and Battery Energy from Solar split the batteries' charge by source. Each is counted from the meter that measures it, never as what is left of Battery Energy In.

- **When counting starts:** Both read unknown until the first update at which a panel is present and the counters they follow have all advanced. Those are Battery Energy In's panel share, PV Production and Grid Import (Home). Both then count from 0 at that instant, and nothing before it is counted.
- **A Core without readings**
  - While a Core has no reading of its own, its share of Battery Energy In is split. The slot's AC intake that stayed in the battery is grid. The rest of the share is the solar counted at the slot, which serves the slot's output first. At night all of the share is grid.
  - The Core's own outlets are not seen during that time. What they draw from the slot's intake is counted in Battery Energy In and split with it (at night, as grid). What the Core's battery feeds them is counted in no counter.
  - Sometimes that solar was inferred from the charge level while the slot also took AC in. The inferred figure can then carry grid energy, so that share is counted as neither.
- **A Core that reports**
  - While a Core reports, grid is its slot's AC intake less what the Core passed from that intake to its own outlets. Only the part that the Core's own solar did not cover is taken off. What its battery fed the outlets is not taken off.
  - Each moment is counted once. A span the panel counted while the Core had no reading of its own is left out. The slot reading counts the rest, also when Grid Import (Home) pauses.
  - Solar is the Core's own solar less its outputs: its AC output to the panel and its own outlets. It is never more than PV Production counted for that Core, and it is 0 at night.
  - Both are measured at the Cores' AC and solar terminals. While the Cores report, the two together therefore read above Battery Energy In, by the Cores' charging and conversion losses.
- **Sum against Battery Energy In:** Only while every Core has no reading of its own do the two, with the share counted as neither, add up to Battery Energy In. Any intake taken off at the panel main (below) is missing from that sum. Only then, too, is Battery Energy from Grid at most Grid to Battery Charge.
- **Check against the panel main**
  - The check applies on each panel where the main has a reading over the span. The slots' grid together then never exceeds what Grid Import (Home) counted for the panel main since the last update that counted grid.
  - AC intake above that count is taken off grid without being counted as solar. The readings do not say where it came from. It can be energy from another Core, or solar crossing the panel.
  - It can also be a step in the charge, such as Charge Now switching on, that the slots and the panel main read at different moments. After an update at which the two counters could not be written, it can also be a Core's own grid.
  - The check does not limit grid to the main's import over the spans counted. After an update at which the two counters could not be written, intake from another Core can be counted as grid within what the check allows.
- **While Grid Import (Home) pauses:** The grid of a Core with no reading of its own waits for Grid Import (Home). It is counted at the next update at which both Grid Import (Home) and the panel's slot counting advance, within Grid Import (Home)'s count. This holds while nothing fails, no older release runs and the clock does not step back.
- **After a failed write:** This concerns an update at which the two counters could not be written. Grid that waited from before it is either dropped or counted at a later update, depending on the updates that follow. Where the main has a reading, it is counted within Grid Import (Home)'s count. A failure can also take off part of a Core's own grid.
- **Without a main reading:** Over a span with no reading of the main, the slots' intake is counted without that check, and the log says so.
- **Counted in neither:**
  - A window the panel counts nothing for: it has no slot reading, or it is a daylight window that
    was refused or could not be inferred.
  - The grid of a Core counting from its own meters while its slot has no reading.
  - Solar while a Core that reports has no output reading of its own.
  - Grid while a Core that reports has no reading of its total output. What its own outlets took is not known then.
  - Intake above Grid Import (Home)'s count for the panel main, where the main has a reading (the check above).
  - A pause in the panel's readings that Grid Import (Home) does not fill in either.
  - Grid that waited for Grid Import (Home) and that an update drops. The log says so, except for grid left held across a downgrade.
  - The energy of a Core until Battery Energy In counts its packs.
- **Log lines**
  - The add-on log says when each of these conditions starts and when an update sees it end.
  - Intake taken off at a panel main is totalled every update and logged once it passes 0.05 kWh. The end line gives the total.
  - A condition under way across a restart of the add-on keeps its first line, and its end line counts from when it began. After a return from an older release, a condition still under way is logged again, from the return.
  - After a crash that followed an update whose write failed, a condition still under way is logged again. One that ended at that update has no end line.
- **After a database restore:** Like every counter here, the two never step down, also after a database restore. This holds as long as the `.emit-highwater.json` file beside the database is not restored with it.

**Going back to an older release.** A release without these two counters leaves both entities on their last value. Home Assistant's log then gets a template warning at each update, and the retained discovery configs stay on the broker. To remove the two entities:

1. Open **Settings → Devices & services → MQTT → Configure → Publish a packet** and turn Retain on.
2. Publish an empty retained payload to `homeassistant/sensor/ecoflow_battery_from_grid_lifetime_kwh/config`.
3. Publish another one to `homeassistant/sensor/ecoflow_battery_from_solar_lifetime_kwh/config`.

With another `MQTT_DISCOVERY_PREFIX`, use that prefix in place of `homeassistant`. The stored totals of the two counters stay in the add-on's database. If you upgrade again, they count on from there, and the time in between is not counted.

## Cost and carbon

Money figures use the rates of the tariff that `TARIFF_PLAN` names (the APS R-EV preset while it is unset) once `TARIFF_RATES_CONFIRMED` is on. While that key is unset, `TARIFF_APS_RATES_CONFIRMED` decides for every plan.

- **Until the rates are confirmed:**
  - The money figures use the flat rate, `TARIFF_FLAT_CENTS_PER_KWH` (17 ¢/kWh when unset).
  - Where `TARIFF_ON_PEAK_CENTS` and `TARIFF_OFF_PEAK_CENTS` are set, the figures use those instead. They are a `two_tier` plan's own rates. One set alone replaces the flat rate for its own hours.
  - Grid Rate Now reads unknown.
- **Unreadable tariff setting:** A tariff setting that cannot be read is treated the same way and raises a repair issue. The APS preset never stands in for it.
- **Currency:**
  - The unit is `TARIFF_CURRENCY`: USD when unset, or EUR, GBP, CAD or AUD. A cent is a hundredth of it. Any other code keeps USD and raises a repair issue.
  - Changing the currency on a running install changes the unit of a long-term statistic. Home Assistant then asks you to repair it.
- **CO2 avoided:** This is the grid energy displaced times `GRID_CO2_INTENSITY_LB_PER_MWH`. When unset, that is 1100 lb/MWh, an Arizona grid average, so enter your grid's figure. The miles figure is a fixed conversion of that mass.
- **While no Core is read:** Grid Cost Today, Solar Value Today, Net Savings (7d) and CO2 Avoided (7d) read unknown. This applies while no Core has been read since the add-on started, with every Core offline in the EcoFlow cloud. It is so although the panel still meters the grid import.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `sensor.power_grid_cost_today` | `ecoflow_tariff_today_cost` | Cost of today's grid import | currency |
| `sensor.power_solar_value_today` | `ecoflow_tariff_today_saved` | Value of today's solar used by the house | currency |
| `sensor.power_net_savings_7d` | `ecoflow_tariff_savings_7d` | Net savings over the last 7 days | currency |
| `sensor.power_grid_rate_now` | `ecoflow_grid_price_now` | Grid rate in force now; unknown until the rates are confirmed | currency/kWh |
| `sensor.power_co2_avoided_7d` | `ecoflow_carbon_kg_avoided_7d` | CO2 avoided over the last 7 days | kg |
| `sensor.power_co2_avoided_lifetime` | `ecoflow_carbon_lifetime_kg` | CO2 avoided, lifetime | kg |
| `sensor.power_equivalent_miles_not_driven` | `ecoflow_carbon_lifetime_miles` | Car miles not driven, lifetime equivalent | mi |

## Pack health

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `sensor.power_soonest_pack_eol` | `ecoflow_degradation_soonest_eol_years` | Years until the first pack is projected to reach end of life. Unknown while no pack shows a fade (loss of capacity) to project, as with no Core read since the add-on started | yr |
| `sensor.power_peer_outlier_packs` | `ecoflow_degradation_peer_outliers` | Packs whose fade stands out from their peers. It also reads 0 while no pack can be compared, as with every Core offline since the add-on started | count |

## Alarms and system health

The alert counts below are of alerts that are active now.

- **Severe weather:** A severe-weather alert at critical severity is in none of the counts. At warning severity it counts under Learned Warnings and Medium.
- **Core offline in the EcoFlow cloud:** The alarms on that Core's own readings (its error code, packs, cells and solar inputs) cannot be judged. A count of 0 therefore says nothing about those alarms. The alarms on the panel's reading of its slot still count.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `sensor.power_critical_alerts` | `ecoflow_alert_critical_count` | Active threshold alerts at critical severity | count |
| `sensor.power_warning_alerts` | `ecoflow_alert_warning_count` | Active threshold alerts at warning severity | count |
| `sensor.power_learned_warnings` | `ecoflow_learned_warning_count` | Active learned warnings (peer comparison, self-baseline, forecast, solar soiling and severe weather) | count |
| `sensor.power_high_priority_alarms_p2` | `ecoflow_alert_high_count` | Active alarms at High priority (P2) | count |
| `sensor.power_medium_priority_alarms_p3` | `ecoflow_alert_medium_count` | Active alarms at Medium priority (P3) | count |
| `sensor.power_low_priority_alarms_p4` | `ecoflow_alert_low_count` | Active alarms at Low priority (P4) | count |
| `binary_sensor.power_maintenance_active` | `ecoflow_maintenance_active` | On while a Core's maintenance window holds its own alerts | on / off |
| `sensor.power_cores_in_maintenance` | `ecoflow_maintenance_devices` | Cores whose maintenance window is in force. The attribute `cores` lists each with its end, such as "Core 3 until 14:30". The alert counts above still include the alerts a window holds | count |
| `button.power_end_all_maintenance` | `ecoflow_maintenance_end_all` | Ends every maintenance window now. Whatever a window held that is still active is then pushed and announced. You cannot start a window from Home Assistant | press |
| `sensor.power_fleet_devices_online` | `ecoflow_fleet_devices_online` | EcoFlow devices online | count |
| `sensor.power_cloud_wedged_devices` | `ecoflow_cloud_wedge_count` | Devices the cloud reports offline but the LAN can reach. It reads 0 unless `ECOFLOW_DEVICE_REACHABILITY` is set (diagnostic) | count |
| `sensor.power_poll_health` | `ecoflow_poll_health` | `ok`, or the reason why the last poll could not observe the alarm path (diagnostic) | text |
| `binary_sensor.power_energy_settings_problem` | `ecoflow_energy_settings_problem` | On while Power's entities are in the wrong place or counted twice in Home Assistant's Energy settings ([settings check](#energy-dashboard-wiring)). Unknown before the first check, when Home Assistant cannot be read or is older than 2026.3, when a placement cannot be judged, and outside the add-on. The settings check below describes its attributes (diagnostic) | on / off |
| `sensor.power_shp2_payload_frozen` | `ecoflow_shp2_content_frozen_s` | Seconds for which the panel's reading has been a repeated one, or older than one before it. It reads 0 while the reading is live, and until a repeated or older reading has lasted four minutes (diagnostic) | s |
| `sensor.power_system_outage_24h` | `ecoflow_system_outage_24h` | On if any data gap or outage occurred in the last 24 hours (diagnostic) | on / off |
| `sensor.power_system_outages_24h` | `ecoflow_system_outage_count_24h` | Data gaps and outages in the last 24 hours, all causes (diagnostic) | count |
| `sensor.power_host_power_outages_24h` | `ecoflow_system_power_outage_count_24h` | Times the add-on or host was down, not by a deliberate restart, in the last 24 hours (diagnostic) | count |
| `sensor.power_telemetry_gaps_24h` | `ecoflow_system_telemetry_gap_count_24h` | Cloud or MQTT stalls while the add-on stayed up, last 24 hours (diagnostic) | count |
| `sensor.power_device_telemetry_gaps_24h` | `ecoflow_system_device_gap_count_24h` | Times one device went silent for 6 hours or more while the others kept reporting, in the last 24 hours. A device offline in the EcoFlow cloud that long is included (diagnostic) | count |
| `sensor.power_system_outage_minutes_24h` | `ecoflow_system_outage_minutes_24h` | Total minutes of gaps and outages in the last 24 hours (diagnostic) | min |
| `sensor.power_audible_alarm_channel` | `ecoflow_audible_channel_status` | Health of the spoken-alarm channel: reachable, UNREACHABLE, disabled or unknown (diagnostic) | text |
| `sensor.power_audible_speakers_reachable` | `ecoflow_audible_speakers_reachable` | Speakers that answered the last probe (diagnostic) | count |

## Host

These entities describe the machine Power runs on, read from the kernel. Each reads unknown where it
cannot be read.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `sensor.power_host_soc_temperature` | `ecoflow_host_soc_temp` | Hottest thermal zone of the host (diagnostic) | °C |
| `sensor.power_host_event_loop_lag` | `ecoflow_host_evloop_lag` | How long the add-on's event loop is delayed (diagnostic) | ms |
| `sensor.power_host_memory_available` | `ecoflow_host_mem_available` | Host memory available (diagnostic) | MB |
| `sensor.power_host_data_disk_free` | `ecoflow_host_disk_free` | Free space on the data disk (diagnostic) | MB |
| `sensor.power_host_load_1m` | `ecoflow_host_load_1m` | Host load average, 1 minute (diagnostic) | — |

## Night charge

These entities show the latest plan, which is recomputed every 30 minutes. They carry a 25-hour expiry, which acts only when the state messages stop altogether.

- **Stale or incomplete plans:** A second rule covers a planner that has stopped while the add-on still publishes. A plan older than 12 hours, or one built on an incomplete basis, publishes no figures, and "charge tonight" is off.
- **With the solar basis refused:** This applies to a plan made in `supervised` or `auto` mode while the solar data it rests on is missing or fails a check.
  - The plan is sized on the outage cushion at the window close. Its figures credit no solar.
  - With `ARB_OBJECTIVE` `cost`, before a gap of more than a day after its window, the plan also fills toward `ARB_COST_MAX_SOC_PCT` (the long-gap fill).
  - It publishes its figures like any other plan.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `binary_sensor.power_night_charge_recommended` | `ecoflow_night_charge_recommended` | On when the current plan says to charge in its overnight window. Gate your automation on this flag. The two window rows below name that window, which can open a day or more away | on / off |
| `sensor.power_night_charge_target_soc` | `ecoflow_night_charge_target_soc` | The reserve SETPOINT to write, clamped to the panel's 10–50 range. It is not a prediction of where the pool ends. The attribute `pv_basis` (`cores`, `panel`, `mixed` or `none`) names the solar the plan was sized on. The attribute `pv_basis_refused_by` says why the panel's own readings were not used | % |
| `sensor.power_night_charge_arrival_soc_worst_case` | `ecoflow_night_charge_expected_soc` | Arrival SoC (Worst Case): the projected pool level at the window close. It is projected on the islanded worst case the plan is sized on. It is not the charge the write is expected to make | % |
| `sensor.power_night_charge_buy_worst_case` | `ecoflow_night_charge_buy_kwh` | Buy (Worst Case): the grid energy the plan is sized on. It assumes the islanded worst case | kWh |
| `sensor.power_night_charge_expected_buy` | `ecoflow_night_charge_expected_buy_kwh` | An estimate of the grid energy the charge is expected to put into the Cores. It starts from the expected pool level at the window open. Unknown with no median basis. More below the table. | kWh |
| `sensor.power_night_charge_window_start` | `ecoflow_night_charge_window_start` | Charge window start, in site time (`23:00`, or `Mon 00:00` when a day or more away) | text |
| `sensor.power_night_charge_window_end` | `ecoflow_night_charge_window_end` | Charge window end, same format | text |
| `sensor.power_night_charge_readiness` | `ecoflow_night_charge_readiness` | `LEARNING`, `READY_TO_CONSIDER_WRITES` or `BLOCKED`: the write-readiness gate (diagnostic) | text |
| `binary_sensor.power_night_charge_write_ready` | `ecoflow_night_charge_write_ready` | On when the readiness gate has graduated. Off when it has not or is unknown (diagnostic). Graduating takes at least 21 scored nights on which Power itself raised the reserve, so it stays off in an install that only advises. More below the table. | on / off |
| `sensor.power_night_charge_role` | `ecoflow_night_charge_role` | What tonight's overnight window is for: `cost` (it carries the charge) or `backup` (an outage backup ahead of a winter mid-day charge). Power never arms a `backup` window, so that value is not published. More below the table. | text |

**More on `binary_sensor.power_night_charge_write_ready`:**

- **Nights that count:** Only scored nights on which Power itself raised the reserve count, in
  `supervised` or `auto` mode.
- **Nights that do not count:** A night sized on the outage cushion alone is never scored. A night
  planned on the panel's own solar readings is not counted. Nights with every Core offline therefore
  add nothing to the at least 21 scored nights that graduating takes.

**More on `sensor.power_night_charge_role`:**

- **When it is unknown:** It reads unknown with no current plan. It also reads unknown on a night
  left without a charge because the next day's daytime charge is armed in its place. On such a night
  Night-Charge Recommended is off and the figures are unknown.
- **What the other entities describe:** The entities above it in the table always describe the
  overnight window.

**More on `sensor.power_night_charge_expected_buy`:**

- **Not a meter reading:** The estimate is never a meter reading. The grid meter also counts the house load the grid serves during the window, and the Cores' own standby while the grid charges them.
- **Force-charged nights:** This applies to a night whose outage line is above 49 % and that is force-charged to the window close. A 50 % reserve holds the pool at 49 %. On such a night the estimate counts the charge to the expected close, so it can exceed the worst-case figure the plan is sized on.

## Mid-day charge

These entities describe a charge in the cheapest hours of a winter day. On the APS R-EV preset the lowest winter rate, called super off-peak, runs from 10 AM to 3 PM on weekdays. A `custom` plan gets the same treatment for a period named `super_off_peak`.

- **What is planned:** With the cost objective (`ARB_OBJECTIVE` `cost` and `ARB_COST_MAX_SOC_PCT` above 50), Power works out the charge it would make in that window. It does so on the evening before each winter weekday. The plan has three parts:
  - an outage backup overnight,
  - then a daytime charge,
  - and a morning re-check against the latest solar forecast.
- **Shadow only:** Unless `ARB_COST_WINDOW` is `super_off_peak`, this runs in shadow. Power computes and records the plan, and writes, arms and announces nothing for it. The charge itself runs overnight only. The card shows the mid-day plan in a read-only section.
- **With the option on:** With `ARB_COST_WINDOW` at `super_off_peak`, the evening arms that daytime charge in place of tonight's where [its conditions](../reference/15-6-night-charge-daytime-cycle.md#the-daytime-charge-in-place-of-tonights) hold. There is no morning re-check of an armed charge.
- **Expiry:** These entities carry the same 25-hour expiry as the night-charge ones.
- **With no daytime charge to plan,** the sensors are unknown and the binary sensor reads off. That
  is so:
  - with the `resilience` objective (the default) or `ARB_COST_MAX_SOC_PCT` at 50,
  - before a weekend day or a holiday,
  - in summer and in the first week of the winter rates,
  - where confirmed rates do not make the window cheaper than the night,
  - after the window closes.
- **When only the figures are unknown:** The level, reserve and energy figures are also unknown while the plan's solar basis is refused, and after the charge is cancelled. The window is still shown then.
- **The basis attribute:** Every mid-day sensor below carries a `basis` attribute. It is `live` for a charge that is armed and `shadow` for one that is computed only. Check it before you build a dashboard or an automation on these figures.
- **The morning re-check:** In shadow, `sensor.power_midday_charge_refresh` reads `pending` in the evening and then one of these:
  - `unchanged`, `lowered` or `cancelled`: the result of the re-check.
  - `capped`: the new forecast asked for a higher level or reserve than the evening plan. The evening plan stays the limit.
  - `stood`: no re-check finished in time, so the evening plan stands.
  - `not-comparable`: the night's own overnight charge already filled the pool. The re-check was not made and the evening figures stand.
  - `not-armed`: the evening's mid-day charge would not have been armed, so there is nothing to re-check. Such a night reads `not-armed` from the evening rather than `pending`.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `binary_sensor.power_midday_charge_recommended` | `ecoflow_midday_charge_recommended` | On from the evening that armed a daytime charge until that charge has ended, is cancelled, or cannot run any more. It stays off while the mid-day charge runs in shadow. Power makes the charge itself, so do not use this flag to start one | on / off |
| `sensor.power_midday_charge_target_soc` | `ecoflow_midday_charge_target_soc` | The level the daytime charge would bring the pool to. In shadow, this is the level after the morning re-check | % |
| `sensor.power_midday_charge_reserve_hold` | `ecoflow_midday_charge_reserve_hold` | The backup reserve the daytime charge would hold through the window, within the panel's 10–50 range | % |
| `sensor.power_midday_charge_expected_buy` | `ecoflow_midday_charge_expected_buy_kwh` | The grid energy the daytime charge is expected to draw | kWh |
| `sensor.power_midday_charge_buy_worst_case` | `ecoflow_midday_charge_buy_kwh` | Buy (Worst Case): the grid energy the daytime plan is sized on. It assumes the islanded worst case | kWh |
| `sensor.power_midday_charge_window_start` | `ecoflow_midday_charge_window_start_at` | When the daytime window opens. Unknown when no daytime charge is in view. It is a timestamp sensor, shown as a time. The payload is ISO 8601 UTC: `2026-11-16T17:00:00.000Z` is 10:00 AM at UTC−7 | timestamp |
| `sensor.power_midday_charge_window_end` | `ecoflow_midday_charge_window_end_at` | When the daytime window closes, in the same form as the start | timestamp |
| `sensor.power_midday_charge_refresh` | `ecoflow_midday_charge_refresh` | The state of the shadow's morning re-check. Unknown for an armed charge. The list above the table explains each value | text |

## Load shedding and lighting

This is advice only: Power never switches these loads. Your automations decide. Power advises shedding only for the loads you list in `LOAD_SHEDDING_SHED_ENTITIES`. While that list is empty, as shipped, the flag stays off. The count and the watts then stay 0, not unknown.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `binary_sensor.power_load_shed_recommended` | `ecoflow_load_shed_recommended` | On when shedding is recommended | on / off |
| `sensor.power_load_shed_recommended_count` | `ecoflow_load_shed_recommended_count` | Loads recommended for shedding | count |
| `sensor.power_load_shed_recommended_watts` | `ecoflow_load_shed_recommended_watts` | Power those loads draw | W |
| `sensor.power_runway_to_reserve_if_shed` | `ecoflow_runway_to_reserve_if_shed_hours` | Runway to the reserve if those loads were shed. Unknown, not 999, when no crossing is projected | h |
| `sensor.power_lighting_posture` | `ecoflow_lighting_posture` | Lighting posture: `surplus`, `normal`, `conserve`, `amber`, `red` or `critical` | text |
| `sensor.power_lighting_posture_reason` | `ecoflow_lighting_posture_reason` | Why the posture is what it is (diagnostic) | text |

## Panel circuits

Each circuit of the Smart Home Panel 2 has two entities, named from the circuit. Paired legs read
"Name L1" and "Name L2". Power publishes them once the first poll lists the circuits, and removes
both when a circuit leaves the panel.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `sensor.power_<circuit>_energy` | `ecoflow_circuit_<ch>_lifetime_kwh` | Lifetime energy of circuit `<ch>` (`total_increasing`) | kWh |
| `sensor.power_<circuit>_power` | `ecoflow_circuit_<ch>_watts` | Live power of circuit `<ch>`; unknown, never 0, when the panel does not report it | W |

## Alarm-priority switches

There is one switch per alarm priority. Turning it off silences that priority's announcements: its
phone pushes, its spoken alarm and its chime.

- **Dashboard display:** The alarm itself stays on the dashboard and in the counts above.
- **Same toggles in two places:** The dashboard has the same toggles under
  **Alerts → Alert Settings**. A change in either place shows in both, and it is kept across
  restarts.
- **Entity ids:** A fresh install gets the ids below. The discovery message also asks for
  `switch.ecoflow_alarms_critical_p1` and so on through `object_id`, a key that current Home
  Assistant ignores. An install whose switches were first discovered while that key was honoured
  keeps those shorter ids. Look the switches up by unique_id.

| entity_id (fresh install) | unique_id | Meaning | Unit |
|---|---|---|---|
| `switch.power_alarms_critical_p1` | `ecoflow_alerts_critical` | Announce Critical (P1) alarms | on / off |
| `switch.power_alarms_high_p2` | `ecoflow_alerts_high` | Announce High (P2) alarms | on / off |
| `switch.power_alarms_medium_p3` | `ecoflow_alerts_medium` | Announce Medium (P3) alarms | on / off |
| `switch.power_alarms_low_p4` | `ecoflow_alerts_low` | Announce Low (P4) alarms | on / off |

## Energy Dashboard wiring

Add these under **Settings → Dashboards → Energy**. The energy entities drive the kWh views. The
power entities feed the **Now** tab: the Power profile graph and the Power usage badge.

- **Without a home meter:** Home Assistant computes consumption in the Now tab from the sources'
  power sensors. A source without one makes it wrong by that source's flow.
- **With a home meter that has a power sensor:** Consumption is that sensor.

| Section in Home Assistant | Energy entity (unique_id) | Power entity (unique_id) | Also set |
|---|---|---|---|
| Electricity grid → Add grid connection: Energy imported from grid | `ecoflow_grid_to_home_lifetime_kwh` | `ecoflow_grid_home_watts`, Type of power measurement Standard (positive is import) | Use an entity with current price: `ecoflow_grid_price_now`. Power publishes no export counter |
| Solar panels | `ecoflow_pv_lifetime_kwh` | `ecoflow_fleet_pv_watts` | |
| Home consumption (optional, Home Assistant 2026.11 and later) | `ecoflow_load_lifetime_kwh` | `ecoflow_panel_load_watts` | Add it only when every load in the home is on the panel's circuits. Home Assistant takes this meter as the whole home's consumption, in the Now tab and the kWh views |
| Home battery storage: Only total in and out | Energy charged into the battery: `ecoflow_battery_charge_lifetime_kwh`; Energy discharged from the battery: `ecoflow_battery_discharge_lifetime_kwh` | `ecoflow_fleet_battery_net_watts`, Standard (positive is discharging) | Battery state of charge sensor: `ecoflow_backup_pool` (Home Assistant 2026.6 and later). Do not put Battery Energy from Grid or Battery Energy from Solar in any setting (see below) |
| Individual electrical devices | `ecoflow_circuit_<ch>_lifetime_kwh` per circuit | `ecoflow_circuit_<ch>_watts`, the same `<ch>` | |

Choose **Only total in and out** for the battery and keep it there. Power publishes the charge by
source (Battery Energy from Grid and Battery Energy from Solar) but no power sensor per direction.

- **The other choice:** **Separately for grid, solar, and home** takes the battery's power only as
  one sensor per direction. It refuses Battery Net, so the battery would leave the Now tab.
- **Longer views:** With Only total in and out, Home Assistant estimates where the battery's energy
  came from. It does so per hour in the day view, and per day or month in longer views. Overnight
  grid charging can therefore show as solar charging in the week, month and year views.

Home Assistant 2026.12 and later lists Battery Energy from Grid and Battery Energy from Solar among
the suggested meters below, from their first update. It does so with every energy counter not on the
dashboard, for every administrator, until they are on it or dismissed.

- **What not to do:** Do not use **Add as** on them. Battery charging opens a new battery, which
  counts the same charge a second time. The other choices are not what they measure.
- **What to do:** Dismiss them, or leave them listed. A dismissed meter can be shown and restored
  from the same card, and dismissing one changes nothing else.

**Settings check.** On Home Assistant 2026.3 and later, Power checks its own entities in the Energy
settings against the table above. It reads these settings 90 seconds after the add-on starts and
every 6 hours. It also reads the entity registry entries they name.

- **What it finds:**
  - An entity of Power's in a place where another belongs. Examples are Grid to Battery Charge as
    the grid's import, Backup Reserve Floor as the battery's state of charge, or one circuit's power
    sensor on another circuit.
  - A battery measured per direction.
  - Battery Energy from Grid or Battery Energy from Solar in any setting where Home Assistant's own
    check does not already report its device class.
  - One meter counted twice. This includes a live counter beside its (EcoFlow ledger) series.
  - Home Consumption wrongly placed under Individual devices. It is in place there only as the
    upstream device of the circuits, with each circuit's **Upstream device** set to it. A circuit
    left beside it is counted twice, since Home Consumption already counts it.
- **What it does not judge:**
  - Other integrations' entities, prices, the battery capacity, the solar forecast and Home
    Assistant's `stat_rate` mirror beside the power settings.
  - A device's power sensor beside another integration's meter.
  - The Upstream device each device names, beyond finding a circuit outside Home Consumption.
  - A wrong device class, which Home Assistant's own check reports. The sensor's reason then names
    that placement as left to Home Assistant's check.
- **Notification of problems:**
  - New problems are named once in a notification, "Power: Energy settings", whatever
    `NOTIFY_CHANNEL` is set to.
  - Home Assistant keeps a notification only until it restarts, and Power does not create it again.
    The sensor Energy Settings Problem lists what is still open. While it reads unknown, it lists
    the problems not yet verified fixed, as last found.
  - A problem counts as fixed only on a check that could judge every placement it is meant to judge.
    Once all problems on a notification are fixed, Power dismisses it.
- **Attributes of the sensor:** Energy Settings Problem carries `reason`, `problems`,
  `problem_count` and `checked_at`. `problems` holds at most 25, each a `code` and a `text`. While
  the sensor is unknown, `problems` and `problem_count` are the problems not yet verified fixed, as
  last found, or null.
- **Retries and manual run:** After a check that failed, Power tries again after 5, 15 and 45
  minutes and then every 6 hours. A manual run (`POST /api/energy-settings-check/run`) counts in
  these steps like a scheduled one. `GET /api/energy-settings-check` shows the last result.
- **Access:** The check changes no setting. Its connection to Home Assistant sends only the two
  reads `energy/get_prefs` and `config/entity_registry/get_entries`.

**Suggested meters.** Home Assistant 2026.12 and later lists energy counters that are not yet on the
dashboard. The list is at the top of the energy settings' Electricity tab. Examples are Home
Consumption, Grid to Battery Charge or a circuit counter left out.

- **Which sensors it lists:** It lists a sensor there only when the sensor has the energy device
  class.
- **PV Clipped Today and PV Curtailed Today:** These are daily estimates, not meters, so they carry
  no device class and are not listed. They keep their kWh unit and their long-term statistics. If
  you add either to the dashboard by hand, Home Assistant's energy check reports an unexpected
  device class for it.
- **What not to add:** Do not add Grid to Battery Charge as a grid connection. It counts only the
  grid energy into the Cores' AC inputs.
- **Dismissing:** Dismiss a suggestion that does not belong. A dismissal applies only to the user
  who makes it.

**Gap-free daily history.** Once a day, in the morning (site time), Power fetches the panel's own
daily energy record from EcoFlow. It imports the record into Home Assistant's long-term statistics
as five external series. Each is named "(EcoFlow ledger)":

- "Home load": `ecoflow_panel:vendor_home_energy`
- "Solar production": `ecoflow_panel:vendor_solar_energy`
- "Grid import": `ecoflow_panel:vendor_grid_energy`
- "Battery grid-charge": `ecoflow_panel:vendor_battery_in_energy`
- "Battery discharge": `ecoflow_panel:vendor_battery_out_energy`

This import does not need MQTT discovery.

- **The series and live counters:**
  - The series have none of the gaps that restarts leave in the live counters. They hold one value
    per day.
  - A series goes in place of the live counter of the same flow, never beside it. Home load replaces
    Home Consumption, and Solar production replaces PV Production. Grid import replaces Grid Import
    (Home), and Battery discharge replaces Battery Energy Out.
  - Battery grid-charge counts only the grid share of the charge and replaces no counter. Energy
    charged into the battery is Battery Energy In.
  - The series never change the statistics of the sensors above.
- **Cost tracking:** A grid connection on `ecoflow_panel:vendor_grid_energy` tracks no cost. Home
  Assistant 2026.4 and later refuses a price on a grid connection whose import meter is one of these
  series, and makes no cost sensor for it. It accepts only an entity tracking total costs, and Power
  publishes none.
- **How the days appear:** Each day is imported as one hourly value at local noon. In the day view a
  past day's whole energy therefore shows as one bar at 12:00. Today's appears only after the next
  morning's import.
- **Where the series do not appear:** The Now tab gets nothing from them, and Home Assistant does
  not suggest them as meters.

## Automation hooks

Power computes and advises. Your automations can act on these entities.

| To do this | Gate on | Notes |
|---|---|---|
| Charge overnight yourself (advisory mode) | `ecoflow_night_charge_recommended` on, inside `ecoflow_night_charge_window_start` to `ecoflow_night_charge_window_end` | Write `ecoflow_night_charge_target_soc` to the panel's backup reserve, and restore it after the window. Do not require `ecoflow_night_charge_write_ready`. It turns on only after 21 scored nights on which Power itself raised the reserve, so in an install that only advises it never does. Once Power has run `supervised`, it is an optional extra gate |
| Shed loads when the runway is short | `ecoflow_load_shed_recommended` | Needs `LOAD_SHEDDING_SHED_ENTITIES`. With no load listed, the flag never turns on. `ecoflow_runway_to_reserve_if_shed_hours` says what shedding buys |
| Dim or limit lighting | `ecoflow_lighting_posture` | The posture escalates at once. It steps back down only after the calmer posture has held 15 minutes |
| React to a grid loss | `ecoflow_off_grid` | The grid reads not present when the signal is missing |
| React to any critical alarm | `ecoflow_alert_critical_count` above 0 | It counts active threshold criticals, so it does not count a severe-weather alert at critical severity |
| Mute a priority on a schedule | the four alarm-priority switches, unique_ids `ecoflow_alerts_critical` to `ecoflow_alerts_low` (entity_ids `switch.power_alarms_*` on a fresh install) | Muting hides nothing from the dashboard |
