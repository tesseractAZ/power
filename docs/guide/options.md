# Configuration options

This page lists every option, grouped by what it is for. The columns are:

- **Option / Env:** The option's name. The exported environment variable ("Env var") has the
  identical name in all cases.
- **Default:** The value in the `options:` block of the configuration file. A key with no default
  there is unset until you set it, and is not passed to the server while unset. Its Default cell
  then says what Power does, which is the built-in behaviour.
- **Schema:** The values Home Assistant accepts, written as the `voluptuous`-style validator from
  the `schema:` block. A trailing `?` marks the field optional.
- **Purpose:** What the option does for you. Where a cell ends with "More below the table", the
  details follow there.

Set options on the add-on's **Configuration** tab in Home Assistant. Saving restarts the add-on. The
operator guide, `ecoflow_panel/DOCS.md`, groups the common options by goal.

This page has one row per option, and `scripts/check-docs.mjs` holds every Default and Schema cell
to `ecoflow_panel/config.yaml`.

#### Credentials & core (the only fields a fresh install must set)

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `ECOFLOW_ACCESS_KEY` | `""` | `password` | Your access key for the EcoFlow IoT-Open API. **Required:** without it the add-on exits at start. |
| `ECOFLOW_SECRET_KEY` | `""` | `password` | The secret that belongs to the access key of the EcoFlow IoT-Open API. **Required.** |
| `ECOFLOW_API_HOST` | `https://api-a.ecoflow.com` | `url` | The address of the EcoFlow cloud API. Change it if the log shows a `401`: to `api-e.ecoflow.com` for the EU, or to `api-us.ecoflow.com` for the US. |
| `LOG_LEVEL` | `info` | `list(trace\|debug\|info\|warn\|error\|fatal)` | How much detail the server writes to the add-on log. |

#### Site location

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `FORECAST_LAT` | `33.4484` | `float(-90,90)` | Your site's latitude. The default is a placeholder: replace it. It serves the day-ahead solar forecast (Open-Meteo), the NWS storm alerts, and the PV model once a `PV_*` key is set. It also tells day from night while a Core is offline and its solar is counted at the panel. With `SITE_LOCATION_FROM_HA` on, Home Assistant's home location replaces both coordinates from the start after it is read. |
| `FORECAST_LON` | `-112.074` | `float(-180,180)` | Your site's longitude, for the same uses. The default is a placeholder too. |

#### Push notifications

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `NOTIFY_CHANNEL` | `none` | `list(none\|ha)` | Turns Home Assistant notifications on (`ha`) or off (`none`). The Energy settings check's one-time notification is created whatever this is set to. |
| `NOTIFY_MIN_SEVERITY` | `warning` | `list(warning\|critical)` | The lowest severity of an alert that is pushed to you. Some notices are pushed whatever you choose: those of the night charge, the Charge Now responder, a maintenance window and a Core back after a day offline. |
| `NOTIFY_RESOLVED` | `true` | `bool` (→ `1`/`0`) | Also sends you a push when an alert clears. |
| `NOTIFY_HA_PUSH_TARGETS` | `""` | `str?` | The phones and other devices that receive the push, given as Home Assistant notify services. Examples are `notify.mobile_app_iphone`, or `notify.notify` for every registered device. Left empty, you only get a card in Home Assistant's notification drawer, no push. |
| `NOTIFY_CRITICAL_BYPASS_DND` | `true` | `bool` (→ `1`/`0`) | Lets critical alerts sound through your phone's Do Not Disturb. They then carry the companion app's critical payload and sound. Warnings never do. |
| `NOTIFY_QUIET_HOURS` | `"22-06"` | `str?` | The hours, as `HH-HH`, in which alert pushes are held for the morning digest. Critical ones are held too, unless `CRITICAL_BREAKS_QUIET_HOURS` is on. The alert for a Core out of the backup pool is never held. Nor are the notices of the night charge, the Charge Now responder, a maintenance window and a Core back after a day offline. |
| `NOTIFY_DIGEST_HOUR` | `7` | `int(0,23)?` | The hour at which the morning digest is sent. It holds the alerts that quiet hours kept back. |

#### Audible broadcast (spoken alarms + chimes over HA media_player speakers)

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `BROADCAST_ENABLED` | `false` | `bool` (→ `true`/`false`) | Turns spoken alarms and chimes on. The broadcast switch on the dashboard (**Alerts → Alert Settings**) outranks this option; it is saved and survives restarts. Where the two differ, alarms can stay silent although this option is on. |
| `BROADCAST_TARGETS` | `""` | `str?` | The speakers that Music Assistant plays alarms on: their `media_player` entity IDs, comma-separated. An entry that does not start with `media_player.` is dropped. |
| `BROADCAST_SIP_TARGETS` | `""` | `str?` | More speakers, for devices that can only play announcements, such as a SIP phone exposed as a media player. They get alarms via `media_player.play_media(announce)` instead of Music Assistant. This list adds to `BROADCAST_TARGETS` and does not replace it: with that list empty, nothing is announced at all. An entry in both lists is played by Music Assistant only. |
| `BROADCAST_MIN_SEVERITY` | `critical` | `list(critical\|warning)` | How serious an alarm must be to be spoken. `critical` speaks the red fleet condition, new critical alarms and the reminders of critical equipment faults. `warning` also speaks the yellow condition, new warnings and the reminders of warning-level faults. The charge-level ladder, the runway alarm and the night-charge and Charge Now notices are spoken whatever you choose. |
| `BROADCAST_QUIET_HOURS` | `"22-06"` | `str?` | The hours, as `HH-HH`, in which the speakers stay silent. `CRITICAL_BREAKS_QUIET_HOURS` lets critical alarms through. |
| `CRITICAL_BREAKS_QUIET_HOURS` | `false` | `bool` (→ `true`/`false`) | Lets critical alerts wake you: with it on, they break through quiet hours, on the phone and on the speakers. Off, quiet hours silence every level. More below the table. |
| `BROADCAST_AUDIO_BASE` | `http://homeassistant.local:8787` | `str?` | The address of this add-on as your speakers reach it. They fetch the klaxon and announcement WAVs from this base URL. |
| `BROADCAST_VOLUME` | `0.5` | `float(0,1)` | How loud the whole announcement is, chime and speech alike. |
| `BROADCAST_ANNOUNCE_VOLUME` | `""` | `str?` | Sets another volume than `BROADCAST_VOLUME`, on a scale of 0–100, for the chime and the speech alike. Empty means `BROADCAST_VOLUME` × 100. With `off`, `none` or `standing` no volume is sent, and each speaker stays at its own. Any other level is also set as the Music Assistant speakers' own volume and not set back, so `0` leaves them silent. |
| `BROADCAST_USE_PRE_ANNOUNCE` | `false` | `bool` (→ `true`/`false`) | Plays the platform's own pre-announce tone before the message. |
| `BROADCAST_LEAD_SILENCE_MS` | `1000` | `int(0,5000)?` | Silence before each alarm, in ms. It gives a slow speaker (AirPlay, ecobee) time to join the stream before the chime starts. Raise it toward 1500 if the start is clipped. |
| `BROADCAST_REPEAT` | `2` | `int(1,3)?` | How many times the announcement is repeated. |
| `BROADCAST_REPEAT_GAP_MS` | `1500` | `int(0,5000)?` | The pause between two repeats, in ms. |
| `BROADCAST_CHIME_GAP_MS` | `1000` | `int(0,5000)?` | The pause between the chime and the speech, in ms. |
| `BROADCAST_ANNOUNCE_RETRIES` | `1` | `int(0,3)?` | How many times the add-on tries again if the announce call fails. |
| `BROADCAST_WYOMING_HOST` | `core-piper` | `str?` | The host name of the speech engine that turns the alarms into speech (Piper, reached over the Wyoming protocol). |
| `BROADCAST_WYOMING_PORT` | `10200` | `port` | The port of that speech engine (Wyoming). |
| `BROADCAST_WYOMING_VOICE` | `""` | `str?` | The Piper voice that speaks the English announcement. |
| `BROADCAST_BILINGUAL` | `false` | `bool` (→ `true`/`false`) | Speaks each announcement a second time, in Spanish, after the English. It works only once `BROADCAST_WYOMING_VOICE_ES` names a Spanish voice. It is off by default; a saved configuration keeps the value it holds. |
| `BROADCAST_WYOMING_VOICE_ES` | `""` | `str?` | The Piper voice that speaks the Spanish announcement. |
| `BROADCAST_TTS_PASS_TIMEOUT_MS` | unset (behaves as 12000, more for a long sentence that no other language waits behind) | `int(3000,60000)?` | The longest time, in ms, the speech engine may take to prepare one spoken pass of an alarm. A pass is the announcement in one language. Raise it if a slow engine loses speech; the alarm may then start later. More below the table. |

**More on `CRITICAL_BREAKS_QUIET_HOURS`:** The option governs both the push and the speakers.

- **Off (the default):** Quiet hours silence every level. The alert still shows on screen, and its push arrives in the morning digest.
- **On, for the phone:** A critical alert is pushed during quiet hours.
- **On, for the speakers:** Every critical alarm breaks through. So do a High (P2) runway alarm and a `high` level of your own `BATTERY_SOC_LADDER`. Other High alarms stay silent.
- **Once quiet hours end:** Silenced speech is not replayed. A new alarm that still stands once the hours end is spoken then, a warning from 07:00.
- **A force-charge not confirmed off:** When the night charge could not confirm its force-charge off, that is spoken again after quiet hours. It is repeated every 30 minutes until it is heard, at most 16 times.
- **Levels only the Cores read:** While the panel is not reporting, a charge level may be known from the Cores only. Such a level has no alert or push of its own. Where quiet hours silence it, nothing tells of it until the panel reports.

**More on `BROADCAST_TTS_PASS_TIMEOUT_MS`:**

- **When unset:** Each pass may take 12 s. The only pass of an announcement, or the last of two, may take longer if its text is long. It then gets 1.5 s and 50 ms for each character where that is more than 12 s, and 20 s at the most. The first of two always has 12 s.
- **A pass that is late** is dropped. With two languages the other can still be spoken. When no pass is ready, the tones play alone.
- **Delay of the first sound:** Nothing plays until the speech is ready. A longer limit therefore delays the first sound of the alarm whenever the engine is slow or stalled. A pass that stalls delays it by up to the limit. The delay is never more than 25 s in all.
- **With two languages** and a limit set above 12000, the pass that is prepared first is cut off in time to leave the other 8 s. That is not always the English one. A limit of 20000, for example, gives the pass prepared first 17 s. On a very slow engine the cut can cost you the other language. See [the time limits of the spoken phase](../reference/10-audible-broadcast.md#time-limits-of-the-spoken-phase).

> Note for developers: an option reaches the server only through the runner's options→env bridge
> (`rootfs/etc/services.d/ecoflow-panel/run`). That script exports every option on this page, a key
> with no default only while it is set. A new option added to config.yaml has no effect until the
> runner exports it. See
> [the options→env bridge](../reference/12-configuration-deployment-security.md#the-optionsenv-bridge-run-script).

#### Battery & grid alarms

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `BATTERY_SOC_ALARM_ENABLED` | `true` | `bool` (→ `true`/`false`) | Speaks the battery level as it falls, at the levels `BATTERY_SOC_LADDER` sets. Turning it off silences only the speech: the alert on screen and its push still come. |
| `BATTERY_RUNWAY_ALARM_ENABLED` | `true` | `bool` (→ `true`/`false`) | Speaks an alarm about the runway, the time until the battery reaches its reserve. Turning it off silences only the speech: the alert on screen and its push still come. |
| `BATTERY_RUNWAY_ALARM_REANNOUNCE_MIN` | `60` | `int(5,720)?` | How many minutes pass before a runway alarm that still stands is announced again. |
| `GRID_AVAILABLE` | `false` | `bool` (→ `true`/`false`) | Tells Power whether your home has a grid connection. It must be `false` for an islanded (off-grid) site, so that Power does not take a grid for granted. It also feeds the grid-aware floor: while the grid backs the home up, low-battery alarms have a lower priority. |
| `GRID_PRESENCE_ENTITY` | `""` | `str?` | A Home Assistant entity that shows whether the grid is really there. When the grid drops, low-battery alarms that Power had lowered because of the grid come back at their full priority (the grid-aware floor). |
| `GRID_FLOOR_SLACK_PCT` | `"1.5"` | `str?` | How close to the backup reserve Power gets careful about the grid, in points above the reserve. From there on it no longer trusts a declared grid with no measured flow, and lighting austerity (the energy-saving light mode) may start early. Limited to 0–10; blank or unreadable means 1.5. The critical floor alarm's own +1.5 % coherence check is unaffected ([the backstopping decision](../reference/05-runway-and-soc-alarms.md#43-the-backstopping-decision-stricter-than-present)). |
| `CHARGE_NOW_RESPONSE` | `advisory` | `list(off\|advisory\|supervised)?` | What Power does when the SHP2's "Charge Now" switch is on and the grid charges the battery at the on-peak price. `advisory` sends one push per episode. `supervised` also turns the switch OFF through the audited write path. `off` disables the responder. A Core that is offline in the EcoFlow cloud is measured at its slot on the panel ([Charge Now responder](../reference/12-configuration-deployment-security.md#12c-charge-now-responder-chargenowresponderts-v1840)). |
| `HOST_POWER_ENTITY` | `""` | `str?` | Warns you when the computer that runs Home Assistant gets too little voltage, before it goes dark. Name the `binary_sensor` (device_class=problem) that reports this. On a Raspberry Pi that is the Raspberry Pi Power Supply Checker's `binary_sensor.rpi_power_status`. Empty means no such warning. |

#### Load-shedding advisor (read + advise only; never actuates)

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `LOAD_SHEDDING_ADVISORY_ENABLED` | `true` | `bool` (→ `true`/`false`) | Turns on the advice on which loads to switch off when the battery runs low. Power only advises; your Home Assistant automations do the switching. |
| `LOAD_SHEDDING_SHED_ENTITIES` | `""` | `str?` | The loads the advisor may recommend switching off, comma-separated, each as `entity_id:priority:label:watts[:circuit]`. Priority 1 is shed first. `watts` is your estimate; with the optional panel circuit number, Power reads the measured watts instead. Example: `switch.pool_pump:2:Pool pump:400:5`. |
| `LOAD_SHEDDING_RUNWAY_THRESHOLD_H` | `4.0` | `float(0,168)` | The runway, in hours, below which the advisor recommends switching loads off. |
| `LOAD_SHEDDING_RESTORE_MARGIN_H` | `2.0` | `float(0,168)` | How many hours the runway must be above that threshold before the advisor recommends switching loads back on. |

#### Integrations (opt-in): NWS storm alerts + MQTT auto-discovery

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `NWS_ENABLED` | `false` | `bool` (→ `1`/`0`) | Warns you of storms announced by the US National Weather Service (NWS), so that you can prepare. It works in the US only. It also adds a second source of cloud cover, which is averaged into the solar forecast. |
| `MQTT_DISCOVERY_ENABLED` | `false` | `bool` (→ `1`/`0`) | Creates Power's sensors in Home Assistant through MQTT discovery. It also creates one writable switch for each alarm priority (four) and an End All Maintenance button. Anyone who can publish to the broker can therefore silence the push and the speech of a whole priority. Its alerts stay on screen. |
| `MQTT_DISCOVERY_HOST` | `""` | `str?` | The host name or address of your MQTT broker. |
| `MQTT_DISCOVERY_PORT` | `1883` | `port` | The port of your MQTT broker. |
| `MQTT_DISCOVERY_USER` | `""` | `str?` | The user name for the MQTT broker. |
| `MQTT_DISCOVERY_PASS` | `""` | `password?` | The password for the MQTT broker. |
| `MQTT_DISCOVERY_PREFIX` | `homeassistant` | `str?` | The topic prefix for MQTT discovery. Change it only if your Home Assistant uses another one. |

#### SSH control-room TUI (LAN; password login)

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `SSH_ENABLED` | `false` | `bool` (→ `1`/`0`) | Opens the text console over SSH on `SSH_PORT`: `ssh -p 2323 <user>@<host>`. **Default OFF** (CWE-1188). You log in with `TUI_USERNAME` / `TUI_PASSWORD`; every login is refused until a password is set. The host key fingerprint is in the add-on log at every start. |
| `SSH_PORT` | `2323` | `port` | The port of the SSH console inside the container (the published port). |
| `TUI_USERNAME` | empty | `str?` | The user name for the console. When it is empty and a password is set, the name is `operator`. |
| `TUI_PASSWORD` | empty | `password?` | The password for the console. Left empty, the browser console asks for no login, and the SSH console refuses every login. The field is masked in the options form. |
| `TUI_TRUSTED_ORIGINS` | empty | `str?` | More browser addresses that may use the console and the live data, comma-separated, each the **exact** origin (for example one specific Nabu Casa URL). A listed origin can open `/console/ws` and `/ws`, **and it passes the write-auth gate with no token** ([write-auth gate](../reference/12-configuration-deployment-security.md#write-auth-gate-requirewriteauth-serversrcauthts), condition 2). Empty means the LAN and Home Assistant's ingress only. |

#### Night-charge engine

The engine plans a charge from the grid in the cheap hours of your tariff, in site time. Those hours
are the "cheap window":

- **With the APS R-EV preset:** The overnight period, 23:00–05:00 Monday to Friday.
- **On a custom plan:** The period flagged `cheap`. `NIGHT_CHARGE_CHEAP_PERIOD` names another period
  of the plan.

These words return throughout this section:

- **The outage line** is the backup reserve plus the cushion, the energy kept for an outage.
- **A force-charge** means that the add-on switches on the panel's Charge Now.
- **A write mode** is `supervised` or `auto` (`NIGHT_CHARGE_MODE`).
- **The solar basis** is the solar data a plan rests on. It is refused when that data is missing or
  fails a check.

The nightly job runs before the cheap window opens. Four limits are fixed with the preset and follow
the plan's cheap window on any other plan (see `NIGHT_CHARGE_NOTIFY_HOUR` and
`NIGHT_CHARGE_NOTIFY_MINUTE` below). With the preset they are:

- A job that was missed can be caught up until 23:00.
- The latest hour for the job is 22. A later setting counts as 22.
- When the panel reading is stale, the job waits for a fresh one until 22:30 at the latest.
- A force-charge runs for at most 7 hours.

The full semantics are in [night-charge planning](../reference/15-1-night-charge-planning.md),
[the night-charge writes](../reference/15-2-night-charge-writes.md) and
[the night-charge ledger and its scoring](../reference/15-3-night-charge-ledger-and-scoring.md).

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `NIGHT_CHARGE_ADVISOR_ENABLED` | `true` | `bool` (→ `true`/`false`) | Turns the night-charge planner on. It works out the plan every 30 minutes, sends the nightly notice and runs the timers for the writes. Off, there is no plan, no notice and no write, and the night-charge sensors carry no plan. Switched off during a charge, it ends the charge. More below the table. |
| `NIGHT_CHARGE_MODE` | `advisory` | `list(advisory\|supervised\|auto)` | Decides whether the engine may change anything on your panel. `advisory` writes nothing. More below the table. |
| `ARB_OUTAGE_CUSHION_PCT` | `15` | `int(0,40)` | The cushion for an outage as a percent of the pool, used only while no measurement of your home's islanded load exists. This is the old form of the cushion, and it never changes the floor alarm. The primary cushion is `ARB_OUTAGE_CUSHION_HOURS` of the measured islanded load. |
| `ARB_OUTAGE_CUSHION_HOURS` | `4` | `float(0,72)` | How many hours of outage the battery must carry the panel's own circuits, above the reserve, after the cheap window closes. More below the table. |
| `ARB_ISLANDED_LOAD_SAFETY` | `1.25` | `float(1,5)` | A safety margin on the measured panel load in the cushion: the load is multiplied by this. It does not multiply the Cores' standby draw. A higher value buys more. |
| `ARB_OBJECTIVE` | `resilience` | `list(resilience\|cost)` | What the night charge aims for. `resilience` buys only the reserve plus the cushion. `cost` treats that as the minimum and fills further, toward a ceiling that leaves room for tomorrow morning's solar, capped at `ARB_COST_MAX_SOC_PCT`. It can buy more, never less. More below the table. |
| `ARB_COST_MAX_SOC_PCT` | `90` | `int(50,100)` | How full the cost objective may charge the battery. The panel's backup reserve stops at 50, so a target above 50 is reached by force-charge. `50` turns the **cost** force-charge off. More below the table. |
| `ARB_COST_WINDOW` | unset (behaves as `overnight`) | `list(overnight\|super_off_peak)?` | When the cost charge runs. `overnight` is the overnight window; `super_off_peak` is the tariff's super-off-peak period in the daytime. More below the table. |
| `ARB_MIN_BUY_KWH` | `1` | `float(0,50)` | The smallest charge worth making. When the plan recommends less than this, the night is a "hold": nothing is bought. |
| `ARB_CHARGE_CAP_KW` | `0` | `float(0,50)` | The charging power at the grid that the plan reckons with. `0` is automatic. Leave it there unless the measured rate is wrong for your Cores. A value above 0 is a fixed override. Either way the option only sizes the plan; no device is set. More below the table. |
| `ARB_GRID_INPUT_CAP_KW` | `17` | `float(0,100)` | The most power the panel can take from the grid, shared by house load and charging. Enter your grid-input breaker capacity: the default is the reference plant's measured figure. `0` ignores that the two compete. More below the table. |
| `ARB_LOAD_P90_FACTOR` | `1.15` | `float(1,2)` | How much the forecast household load is padded, at the least, when the buy is sized. The factor calibrated from your home can only widen the margin above this value. |
| `NIGHT_CHARGE_NOTIFY_HOUR` | `21` | `int(0,23)` | The hour, in site time, at which the nightly job runs. The job records the plan, sends the notice and, in a write mode, arms the write. More below the table. |
| `NIGHT_CHARGE_NOTIFY_MINUTE` | `30` | `int(0,59)` | The minute of that hour. More below the table. |
| `NIGHT_CHARGE_NOTIFY_ON_HOLD` | `true` | `bool` (→ `true`/`false`) | Sends the nightly notice on hold nights too, so you know that the job ran. A night with no plan always notifies. |

**More on `NIGHT_CHARGE_ADVISOR_ENABLED`:** Changing the option restarts the add-on. If a charge was
running when you switched the planner off, the following happens after that restart:

- A force-charge of this add-on goes off.
- A reserve it raised and the panel's own Charge Now limit are set back, unless somebody has set
  another value since.

**More on `ARB_CHARGE_CAP_KW`:**

- **Automatic (`0`):** The plan multiplies the number of connected Cores by the rate each is
  measured to take. On the reference plant that is about 5.9 kW per Core at the grid.
- **A Core out of the pool:** While the alert "Core out of the backup pool" stands, a Core it counts
  out of the pool is not counted.

**More on `ARB_GRID_INPUT_CAP_KW`:** The value is used twice:

- It limits what the plan assumes the packs receive while the house draws power, above all an EV.
- It times the start of the force-charge. What is left for charging is this value less the live
  house load.

**More on `NIGHT_CHARGE_MODE`:**

- **Supervised**
  - `supervised` arms one write per charge night. It is announced and you can cancel it. It is armed only once its notice is delivered, as a Home Assistant notification or on the speakers.
  - When the cheap window opens, the add-on raises the backup reserve to the plan's setpoint (limited to 10–50) and reads it back.
  - It restores the reserve when the window closes, an hour before on-peak at the latest. On a cancel or a grid loss it restores the reserve at once.
  - Within an hour of on-peak nothing is raised or switched on. If the panel does not confirm a restore, a critical alert goes out.
- **Cost force-charge:** With `ARB_OBJECTIVE` set to `cost` and `ARB_COST_MAX_SOC_PCT` above 50, `supervised` adds a force-charge toward the night's target. It starts just in time to reach it.
- **Force-charge toward the outage line**
  - The outage line (see `ARB_OUTAGE_CUSHION_HOURS`) can be above the 50 % reserve. On such a night `supervised` and `auto` force-charge the pool toward that line, whatever `ARB_OBJECTIVE` says. Charge Now then stays on until the window closes.
  - At its force-charge ceiling the panel switches Charge Now off by itself; the add-on switches it back on if the pool falls back under its start target before the close. It does so at most twice a night. The start target is at least 5 points above the line, or 95 % on a line within 10 points of full.
  - Only `advisory` and the per-night cancel stop this force-charge.
  - Some nights have a cost force-charge that already stops 10 points or more above the line. Such a night runs that cost force-charge instead, and it stops at its own target.
- **Auto and unknown values:** `auto` runs exactly as `supervised`. An unknown value counts as
  `advisory`, so nothing is written.

**More on `ARB_OUTAGE_CUSHION_HOURS`:**

- **The sum:** The cushion is the hours × (house load + standby draw of the Cores). The house load is the 7-day mean panel load × `ARB_ISLANDED_LOAD_SAFETY` ÷ the discharge efficiency.
- **Zero hours:** `0` disables the cushion: nothing above the reserve is then kept for an outage. With `ARB_COST_WINDOW` on `super_off_peak`, every evening before a day with that window then waits for it.
- **Choosing the hours:** Think of an outage that starts as the window closes. Choose the hours the battery must carry it before you can act, for example by starting a generator.
- **Reserve write**
  - On a charge night the add-on raises the reserve to hold the outage line, which is the reserve plus the cushion. It writes the line rounded up to a whole percent and one point more. The extra point is there because the panel holds the pool one point under a reserve it charges up to.
  - With `ARB_OBJECTIVE` `cost` the reserve goes to the night's cost target where that is higher. The panel takes at most 50 %.
- **Measured capacity**
  - The line counts the cushion's energy on the packs' measured capacity, which is about 0.94 of nameplate on the reference plant. The runway uses the same basis, and the panel's reserve percent is a share of it.
  - The reserve written at the line therefore holds the whole cushion above the reserve, as far as the measured ratio is current.
  - A Core that stops reporting keeps its last ratio for up to 30 days. After that it counts on the lowest ratio measured for any Core, never on nameplate.
  - A ratio under `CAPACITY_SCALE_MIN` counts as that minimum.
  - Until a capacity ratio has been measured, the line is on nameplate. There is one exception: a plan made with the solar basis refused counts its pool on `CAPACITY_SCALE_MIN` until a ratio is known.
- **Standby draw of the Cores**
  - The cushion also counts what the Cores themselves use during those hours, because the panel load does not include it. `ARB_ISLANDED_LOAD_SAFETY` does not multiply it.
  - The figure is the runway's: `RUNWAY_POOL_OVERHEAD_FLOOR_W`, 270 W, or `RUNWAY_CORE_OVERHEAD_W` per connected Core where that is higher.
  - At the default 4 h that is 1.08 kWh, about 1.2 points of the line on the reference plant's 92 kWh pool.
- **Line above the reserve maximum**
  - The panel accepts at most 50 % as a reserve. A line above 49 % would need a higher one, so in `supervised` or `auto` mode it is reached by force-charge.
  - The add-on times the force-charge to reach the line plus 5 points 20 minutes before the window closes. Charge Now stays on until the window closes. The pool therefore usually closes several points above the line, about 13 on average in emulation.
- **Switching Charge Now on again:** The panel itself switches a battery slot's Charge Now off when that Core reaches the force-charge ceiling. The pool may then fall back under the line plus 5 points (95 % near full). If that happens before the last 20 minutes, the add-on switches Charge Now on again, at most twice a night.
- **When the cushion falls short**
  - A large load that starts after the force-charge, and that the plan did not predict, can still leave the pool under the line at the close. An example is an 11.52 kW EV that starts 90 minutes before the close.
  - In `advisory` mode no force-charge runs, and none runs for a separate outage backup charge (the
    backup leg). The plan then says that the cushion is not fully held.
  - A line within 10 points of full, or above it, is still force-charged. The charge is timed to 95 %, under the panel's 100 % ceiling, and the plan says the cushion is not assured.
  - A night whose own expected close is under its line says that the cushion is not fully held. One reason can be that the window cannot deliver enough.
  - On some nights the line is held only if Charge Now takes at once when the window opens, with no allowance for a late switch-on. Such a night says that the cushion is not assured.
- **Grid failure during Charge Now:** Nobody has tested how the panel behaves if the grid fails while Charge Now is on. See "Grid connection and the night charge" in the home guide.

**More on `ARB_OBJECTIVE`:**

- **While the Cores are offline** in the EcoFlow cloud, a `supervised` or `auto` plan takes its solar from the panel's own per-slot readings of their chargers once 7 whole days of those readings (the newest no more than two days old) have passed the add-on's checks. The rules above then apply.
- **While the solar basis is refused** (no such week yet, or a check fails)
  - A `supervised` or `auto` plan then buys the reserve plus the cushion only, and `cost` sets no cost target. That holds for every night, Thursday included, except the one described next.
  - The exception is a night whose own window is followed by more than a day without another. With the APS R-EV preset that is Friday's 1-hour window before Monday. That night fills toward `ARB_COST_MAX_SOC_PCT`.
  - In `advisory` mode a refused solar basis means no plan, and the panel's readings are not used.
- **Winter daytime charge**
  - With `cost` and `ARB_COST_MAX_SOC_PCT` above 50, the evening before a winter weekday also works out a daytime charge. That is the charge it would make in the tariff's `super_off_peak` period instead (10:00–15:00 with the APS R-EV preset).
  - You see it as a preview on the Midday-Charge entities and the night-charge card. Nothing is written for it unless `ARB_COST_WINDOW` is `super_off_peak`.

**More on `ARB_COST_MAX_SOC_PCT`:**

- **While the solar basis is refused**
  - This is the case, for example, while the Cores are offline in the cloud and the panel's own readings have not passed the 7-day check. Only one night then fills toward this ceiling, in `supervised` or `auto` mode.
  - It is the night whose own window is followed by more than a day without another: with the APS R-EV preset, Friday's 1-hour window before Monday. Thursday holds the cushion only.
- **Thursday on the panel's readings:** On a night planned on the panel's readings, Thursday, before a long gap, fills toward the lower of it and full less the pessimistic (P10) solar surplus expected before the next on-peak (toward it when no P10 is known).
- **High outage line:** A night whose outage line is above the 50 % reserve still force-charges toward it in `supervised` or `auto` mode. Setting `50` here does not stop that. `NIGHT_CHARGE_MODE` `advisory` or the night's cancel does.

**More on `ARB_COST_WINDOW`:**

- **Daytime window**
  - Choose `super_off_peak` if your tariff's lowest rate is in the daytime. With the APS R-EV preset that is so from October to March, 10:00–15:00 on weekdays.
  - The evening job then asks whether the battery would carry an outage until 23:00 of the next day with nothing charged. If so, it arms that day's daytime charge in place of tonight's, never both.
  - With `ARB_OUTAGE_CUSHION_HOURS` at `0` that question is not asked. The daytime charge is then armed on every evening the other conditions hold.
- **Saturdays and holiday Sundays:** On a Saturday, or the Sunday before a Monday holiday, the next charge night is still a day or more off. With `ARB_OUTAGE_CUSHION_HOURS` at `0` and the conditions met, such an evening arms nothing. Its notice names the next daytime window and the evening that decides on it.
- **Cancelling:** You can cancel the daytime charge at any time until it ends.
- **On any other evening** tonight's charge is planned as with `overnight`. Before a day with a daytime window, the notice says why that window is not used.
- **Turning it on or off:** When you choose `super_off_peak`, it counts from the next evening plan. When you take it away, a daytime charge that has not begun is called off too.
- **Conditions of the daytime charge:** Among other things, `NIGHT_CHARGE_CHEAP_PERIOD` must be unset, and a charge of 9 kWh or more must have been measured in the last 21 days. All conditions are required; they are listed in [the daytime charge](../reference/15-6-night-charge-daytime-cycle.md#the-daytime-charge-in-place-of-tonights).

**More on `NIGHT_CHARGE_NOTIFY_HOUR`:**

- **Latest hour:** The job may run only until the cheap window opens. That is 23:00 with the APS R-EV preset, and at most midnight with any plan. A later hour is therefore set back to the hour before the window opens, and never above 22.
- **Changed hour on other plans:** If the hour is set back on another plan than the preset, a repair issue names the time the job runs at. The job must run before the window opens, because a write mode refuses to arm a window that opened more than 30 minutes earlier.

**More on `NIGHT_CHARGE_NOTIFY_MINUTE`:**

- **Add-on down at that time:** If the add-on is down from the set time until the cheap window opens, that night's notice is skipped rather than sent late. If the window opens after midnight, midnight is the limit.
- **Waiting for data:** The plan waits when the panel reading is stale. It also waits after a start, while minutes may still complete the data it rests on.
- **How long it waits:** With the preset it waits until 22:30. With another plan it waits until an hour after the set time or 30 minutes before the window opens, whichever is earlier.
- **No wait for the Cores:** A charge for the cushion only does not wait for the Cores when the panel's solar readings failed their checks.

#### Tariff: the APS R-EV preset

`TARIFF_PLAN` chooses the tariff model; its keys are under "Your home" below. The keys in this table
are used when `TARIFF_PLAN` is unset or `aps_r_ev`. That is the built-in APS Rate Schedule R-EV
preset, with these periods:

- **On-peak:** 16:00–19:00 Monday to Friday.
- **Overnight:** 23:00–05:00 Monday to Friday.
- **Super-off-peak:** 10:00–15:00 Monday to Friday, in winter only.
- **Off-peak:** All other hours, including weekends and the schedule's holidays.

Summer is April to September by month of use. Enter each rate as the effective ¢/kWh from a bill.

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `TARIFF_APS_ONPEAK_SUMMER_CENTS` | `""` | `str?` | The price you pay on-peak in summer, in ¢/kWh. Empty means not set. |
| `TARIFF_APS_ONPEAK_WINTER_CENTS` | `""` | `str?` | The price you pay on-peak in winter, in ¢/kWh. |
| `TARIFF_APS_OFFPEAK_SUMMER_CENTS` | `""` | `str?` | The price you pay off-peak in summer, in ¢/kWh. |
| `TARIFF_APS_OFFPEAK_WINTER_CENTS` | `""` | `str?` | The price you pay off-peak in winter, in ¢/kWh. |
| `TARIFF_APS_OVERNIGHT_CENTS` | `""` | `str?` | The price you pay overnight, in ¢/kWh, for both seasons. |
| `TARIFF_APS_SUPEROFFPEAK_WINTER_CENTS` | `""` | `str?` | The price you pay super-off-peak in winter, in ¢/kWh. |
| `TARIFF_APS_RATES_CONFIRMED` | `false` | `bool` (→ `true`/`false`) | Turn it on once the rates above come from a bill. Until then Power does not use them as prices. More below the table. |

**More on `TARIFF_APS_RATES_CONFIRMED`:**

- **While it is false** the tariff table prices nothing, and Grid Rate Now reads unknown. The cost and savings figures use the flat rate instead (`TARIFF_FLAT_CENTS_PER_KWH`, 17 ¢/kWh when unset). Where `TARIFF_ON_PEAK_CENTS` or `TARIFF_OFF_PEAK_CENTS` is set, it replaces the flat rate for its own hours.
- **With another plan:** While that plan's `TARIFF_RATES_CONFIRMED` is unset, it takes the value of this option.
- **Periods without a rate**
  - Fill the rates in first, then confirm them. Once confirmed, a period left without a rate (overnight or super-off-peak) is priced at that season's off-peak rate in the cost and savings figures.
  - When the season's on-peak or off-peak rate is empty too, those figures price every unpriced hour at the flat rate.
  - Grid Rate Now reads unknown in an hour without a rate. A night that crosses such an hour has no cost in the night-charge ledger.

#### Heartbeat (dead-man's switch)

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `HEARTBEAT_URL` | `""` | `str?` | Lets an outside monitoring service tell you when Power itself has gone silent: host down, add-on killed or power lost. Power calls this https URL (a GET) every `HEARTBEAT_INTERVAL_S`, and the service alerts you when the calls stop. Empty means off. Treat the URL as a secret: only its host is ever logged. A value that is not a valid https URL is rejected: nothing is sent, and the log names the reason. |
| `HEARTBEAT_INTERVAL_S` | `300` | `int(60,3600)?` | The seconds between two pings, limited to 60–3600. Set the period of the outside check to match, with a grace of about two intervals. |


#### Diagnostic / advanced

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `RECORDER_RETENTION_DAYS` | `30` | `int(7,3650)` | How many days Power's own recorder (an SQLite database) keeps its raw samples. The value is limited to 7–3650; an unreadable one counts as 30. The durable night-charge ledger and the lifetime totals are never pruned, whatever you set. |
| `ECOFLOW_DEVICE_REACHABILITY` | `""` | `str?` | Helps Power tell a lost cloud session, with the device still reachable on your LAN, from a real outage. Give a JSON object that maps a device serial to a Home Assistant ping `binary_sensor` watching its LAN address, for example `{"<Core 1 serial>":"binary_sensor.core1_lan"}`. It never changes whether or how loud an alarm is. |
| `WRITE_DEBUG_TOKEN` | `""` | `password?` | For debugging only: a token here unlocks `POST /api/device/send-command`, which sends commands to a device. Leave it empty to keep that write path disabled. See [the write-debug lockdown](../reference/12-configuration-deployment-security.md#write-debug-lockdown--post-apidevicesend-command). |

## Your home

These keys describe your home: the site, the tariff, the solar array, EV charging, the devices and
the plant limits. Each is optional and has no default. While a key is unset, it is not passed to the
server. Power then keeps the built-in behaviour named in the Default cell, which is the reference
plant's.

Home Assistant lists these keys under **Show unused optional configuration options**. What to
measure for each, and where: [setting Power up for your home](your-home.md).

#### Site and time

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `SITE_TIMEZONE` | unset (behaves as Home Assistant's time zone) | `str?` | The time zone your schedule runs in, as an IANA name such as `Europe/Berlin`. Leave it empty unless the schedule must differ from Home Assistant's zone. More below the table. |
| `SITE_LOCATION_FROM_HA` | unset (behaves as off: `FORECAST_LAT` / `FORECAST_LON`) | `bool?` | Uses your home location from Home Assistant instead of `FORECAST_LAT` / `FORECAST_LON`: for the forecast, the storm alerts, the day/night test and the PV model. It is read in the background after a start, saved, and applies from the next start. While this is off, a repair item warns you when Home Assistant's home is more than 50 km from those two coordinates. |

**More on `SITE_TIMEZONE`:**

- **What runs in this zone:** The nightly notice, the charge window, the tariff periods, quiet hours, the morning digest and the daily jobs. So do the times shown on the console and on the night-charge, Today and forecast cards.
- **Empty:** Power uses the zone the Supervisor passes from Home Assistant, and `America/Phoenix` when there is none.
- **Unknown name:** It raises a repair issue and is ignored.
- **Read at start:** The zone is read once at start. One that differs from Home Assistant's raises a
  warning and a repair issue.

#### Tariff plan

If you leave `TARIFF_PLAN` unset, the tariff is the APS R-EV preset above. Otherwise it picks
another: `flat` (one rate), `two_tier` (one on-peak window) or `custom` (a period table).

A tariff setting that cannot be read never falls back to the APS table. Instead:

- Every price reads unknown, and the cost figures are priced as with unconfirmed rates.
- The night charge holds.
- A repair issue names the option.

This is a custom plan, written for the APS R-EV schedule in the grammar of `TARIFF_PERIODS`:

```
TARIFF_PERIODS  on_peak 16-19 mon-fri all onpeak; super_off_peak 10-15 mon-fri winter; overnight 23-05 mon-fri all cheap
TARIFF_RATES    on_peak=31.2/22.5; off_peak=16.9/15.1; overnight=12.6; super_off_peak=-/8.2
```

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `TARIFF_PLAN` | unset (behaves as `aps_r_ev`) | `list(aps_r_ev\|flat\|two_tier\|custom)?` | The kind of tariff you have. More below the table. |
| `TARIFF_PERIODS` | unset (behaves as no custom table) | `str?` | The periods of your custom plan, highest priority first, separated by semicolons. Set it only with `TARIFF_PLAN` `custom`. Every hour no period covers is `off_peak`. More below the table. |
| `TARIFF_RATES` | unset (behaves as no custom table) | `str?` | The price in ¢/kWh of each custom period and of `off_peak`; each of them needs an entry. Write `id=summer/winter`, or `id=rate` for both seasons, with `-` for no rate in a season. Any number counts, 0 included. Set it only with `TARIFF_PLAN` `custom`. |
| `TARIFF_RATES_CONFIRMED` | unset (behaves as `TARIFF_APS_RATES_CONFIRMED`) | `bool?` | Turn it on once the rates of the plan in effect come from a bill, whichever plan it is. Until then every price reads unknown, and the cost figures use fallback rates. More below the table. |
| `TARIFF_FIXED_DAILY_CENTS` | unset (behaves as no fixed charge) | `float?` | The fixed basic-service charge of your bill, in ¢ per day. It is for reference only and not part of any per-kWh price. It is shown once the rates are confirmed. |
| `TARIFF_SUMMER_MONTHS` | unset (behaves as `4-9`) | `str?` | The months of use priced at summer rates, as a range or a comma list. All other months are winter. A range may wrap the year, such as `10-3` south of the equator. It applies to every plan. |
| `TARIFF_HOLIDAYS` | unset (behaves as `aps` for `aps_r_ev`, `none` otherwise) | `str?` | The days priced off-peak all day. Write `aps` for the R-EV holiday rule (computed for any year), `none`, or a comma list of dates written YYYY-MM-DD. |
| `TARIFF_CURRENCY` | unset (behaves as USD) | `str?` | The currency of your rates and cost figures: USD, EUR, GBP, CAD or AUD. Rates stay in hundredths of the unit. Changing it changes the unit of the Home Assistant cost and rate sensors, and Home Assistant asks once to repair their statistics. An unknown code keeps USD and raises a repair issue. |
| `NIGHT_CHARGE_CHEAP_PERIOD` | unset (behaves as the plan's cheap period) | `str?` | The tariff period in which the night charge plans and charges, if not the plan's own. That is `overnight` on the APS R-EV plan and the period flagged `cheap` on a custom plan. `off_peak` names every hour no period covers. If the plan does not have the period, the night charge holds and a repair issue names it. The nightly job follows the period's hours (see `NIGHT_CHARGE_NOTIFY_HOUR`). |

**More on `TARIFF_PLAN`:**

- **`aps_r_ev`** is the APS R-EV table with the `TARIFF_APS_*` rates.
- **`flat`** prices every hour at `TARIFF_FLAT_CENTS_PER_KWH`.
- **`two_tier`** has one on-peak period, `TARIFF_ON_PEAK_HOURS` on `TARIFF_ON_PEAK_DAYS`, at `TARIFF_ON_PEAK_CENTS`. Every other hour costs `TARIFF_OFF_PEAK_CENTS`.
- **`custom`** is `TARIFF_PERIODS` with `TARIFF_RATES`.
- **Night charge without cheap window**
  - `flat` and `two_tier` have no cheap window, so the night charge holds every night unless `NIGHT_CHARGE_CHEAP_PERIOD` names a period. On `two_tier` that can only be `off_peak`, which is every hour outside the on-peak window.
  - Each evening then plans one night in `off_peak`: the longest daily run of off-peak hours, on weekend nights too. With on-peak 14-19 that is 19:00 to 14:00 the next day.
  - To charge at night only, write the plan as `custom` with a night period flagged `cheap` at the off-peak rate.

**More on `TARIFF_PERIODS`:** Write each period as `id start-end days season`, then `onpeak` and `cheap` where they apply.

- **Hours** are local, and the end hour is not included. `23-05` wraps midnight, and `0-24` is a whole day.
- **Days** are `all`, a day (`mon` … `sun`), a range or a comma list. A range is `mon-fri`, for example, or `fri-mon` across the weekend.
- **Season** is `all`, `summer` or `winter`.

**More on `TARIFF_RATES_CONFIRMED`:** Until the rates are confirmed, the cost figures are priced like this:

- **On-peak window:** `TARIFF_ON_PEAK_CENTS`, where it is above zero.
- **Outside it:** `TARIFF_OFF_PEAK_CENTS`, where it is above zero.
- **Otherwise** the flat rate applies.

On a `two_tier` plan those two are the plan's own rates. With `TARIFF_PLAN` set, the dispatch planner (MPC) prices an unconfirmed hour the same way.

#### Tariff rates read by every plan

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `TARIFF_FLAT_CENTS_PER_KWH` | unset (behaves as `17`) | `float?` | Your rate on the flat plan, in ¢/kWh. That plan needs it: left unset there, every price reads unknown and a repair issue names this key. With any other plan it is the fallback rate of the cost figures while no confirmed rate prices an hour. |
| `TARIFF_ON_PEAK_CENTS` | unset (behaves as no override) | `float?` | Your on-peak rate on the two-tier plan, which needs it. With any other plan, a value above zero is the cost figures' on-peak rate for an hour that no confirmed rate prices. Where that plan's own on-peak and off-peak rates are confirmed, it is used only when `TARIFF_OFF_PEAK_CENTS` is set too. |
| `TARIFF_OFF_PEAK_CENTS` | unset (behaves as no override) | `float?` | Your off-peak rate on the two-tier plan, which needs it. With any other plan it works as `TARIFF_ON_PEAK_CENTS` does, for an off-peak hour, and the two depend on each other in the same way. |
| `TARIFF_EXPORT_CENTS_PER_KWH` | unset (behaves as `0`) | `float?` | What you are credited per kWh exported to the grid. The dispatch optimiser uses it. |
| `TARIFF_ON_PEAK_HOURS` | unset (behaves as `15-20`) | `str?` | The on-peak hours of the two-tier plan, `start-end`, local, with the end hour not included. With any other plan, the cost figures use this window while the rates are unconfirmed. On a custom plan that flags an on-peak period, they use that period's own hours and days instead, while this and `TARIFF_ON_PEAK_DAYS` are both unset. |
| `TARIFF_ON_PEAK_DAYS` | unset (behaves as `1-5`) | `str?` | The on-peak days of the two-tier plan, `first-last`, with 1 = Monday to 7 = Sunday. With any other plan, they are the days of the window described for `TARIFF_ON_PEAK_HOURS`. |

#### Solar array

As soon as you set any `PV_*` key, the PV model describes an array at your own site instead of the
reference array. The site is `FORECAST_LAT` / `FORECAST_LON`, or Home Assistant's home location with
`SITE_LOCATION_FROM_HA`.

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `PV_ARRAY_KWP` | unset (behaves as the 16.8 kWp reference array) | `float(0.1,500)?` | The size of your solar array: its nameplate power in kWp. It sets the most the array can make under a clear sky, and how much scatter the solar learner expects. |
| `PV_TILT_DEG` | unset (behaves as 25°) | `float(0,90)?` | How steeply your panels are tilted, in degrees from horizontal. |
| `PV_AZIMUTH_DEG` | unset (behaves as 180°, due south) | `float(0,360)?` | The direction your panels face, in degrees clockwise from north. |
| `PV_STRINGS` | unset (behaves as `hv=10x400,lv=4x400` on every Core) | `str?` | The solar strings connected to each Core: `hv=<panels>x<watts>,lv=<panels>x<watts>`. More below the table. |

**More on `PV_STRINGS`:**

- **Override for one Core:** Add it after a semicolon, with the panel slot or the Core's name in front: `hv=10x400,lv=4x400; slot2=hv=8x450`. A string the override leaves out keeps the first layout. `hv=0` / `lv=0` means no string.
- **Solar page:** The layout drives this page.
- **A Core offline in the cloud**
  - For such a Core, Power can work out the solar from the rise of its charge level (SoC). It does not do so for a time window in which the level rises by more than 1.25 × what the strings can make, plus one SoC step. With no strings, the limit is the step alone.
  - Such a window is not counted in the check of the panel's PV field either. A field the check trusts is booked as read ([chapter 7, path (c)](../reference/07-1-energy-accounting.md#22-the-two-accumulation-paths)).
- **Unreadable or conflicting layouts:** An unreadable value falls back to the default and raises a repair item. If a layout disagrees with `PV_ARRAY_KWP`, a warning at start names it.

#### EV charging

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `EV_MAX_LOAD_W` | unset (behaves as 11520) | `int(0,)?` | The most one EV charger draws, in W (48 A at 240 V when unset). It limits each predicted charging session in the load forecast, and the projected draw of a session in progress. |
| `EV_CHARGER_COUNT` | unset (behaves as 1) | `int(0,4)?` | How many EV chargers you have. With 1, predicted sessions that overlap are alternatives, and the largest counts. With 2–4 they add up, capped at the count × `EV_MAX_LOAD_W`. With 0 there is no charger, so no circuit is treated as EV charging. |
| `EV_PLATEAU_MIN_W` | unset (behaves as 6000) | `int(0,)?` | The average W above which a sustained load on a circuit counts as EV charging. It separates a Level 2 charger from air conditioners. Lower it for a smaller charger. |
| `EV_CIRCUITS` | unset (behaves as every circuit) | `str?` | The circuits Power searches for EV charging: SHP2 circuit numbers 1–12, comma-separated, e.g. `11,12`. A 240 V circuit is searched when either of its channels is listed. A list with no valid number searches every circuit. |

#### Devices

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `BENCH_SPARE_SNS` | unset (behaves as the built-in spare list) | `str?` | The Cores you keep off the panel as spares: their serials, comma-separated, or `none`. Your list replaces the built-in one. A spare's offline alarm is shown without a sound or a push, and the unit is left out of the pool. A unit the panel lists as a connected source is never a spare, and a missing unit is never taken for one. A serial that matches no device raises a repair item. |
| `DEVICE_ALIASES` | unset (behaves as the alias files alone) | `str?` | Your own display names for devices, by serial, as JSON: `{"<serial>":"Core 5"}`. They take precedence over `/data/device-aliases.json`, which takes precedence over the image's own file. They are read at start. A value that is not a JSON object is ignored and raises a repair item. |

#### Plant limits and factors

The defaults were measured on a three-Core reference plant.

| Option / Env | Default | Schema | Purpose |
|--------------|---------|--------|---------|
| `FORCE_CHARGE_KW_PER_CORE` | unset (behaves as 5.5) | `float(0,)?` | How fast each connected Core charges during a force-charge, in kW into its pack. It times the start of the force-charge and sizes the planner's automatic charge cap. `0` means the measured 5.5. More below the table. |
| `RUNWAY_POOL_OVERHEAD_FLOOR_W` | unset (behaves as 270) | `float(0,1500)?` | What the Cores themselves use, in W, for the whole pool. The runway adds it while the panel reports a pool, and the night charge counts it too. More below the table. |
| `RUNWAY_CORE_OVERHEAD_W` | unset (behaves as 90) | `float(0,500)?` | What each connected Core itself uses, in W. In a pool with more Cores than `RUNWAY_POOL_OVERHEAD_FLOOR_W` covers, this lifts the total above that floor. It does so alike in the runway, the night charge's walks (its simulations of the pool) and the outage cushion. |
| `BMS_RESEED_MIN_GAP_WH` | unset (behaves as 50000) | `int?` | How far the stored lifetime energy totals and the batteries' own counters may be apart, in Wh, before the totals are seeded again from the counters. The default is about 1.6 times one five-pack Core's 30.7 kWh. |
| `CAPACITY_SCALE_MIN` | unset (behaves as 0.8) | `float(0.5,1)?` | The lowest measured capacity Power reckons with, as a share of nameplate (full-charge over nameplate). A lower measured ratio counts as this value. It applies to the panel's energies. `1` keeps the night-charge plan on nameplate. More below the table. |
| `FORECAST_NIGHT_START_HOUR` | unset (behaves as 21) | `int(0,23)?` | The first hour of the night band. In that band the load forecast is trimmed toward the load measured recently. |
| `FORECAST_NIGHT_END_HOUR` | unset (behaves as 5) | `int(0,23)?` | The last hour of that night band. |
| `GRID_CO2_INTENSITY_LB_PER_MWH` | unset (behaves as 1100) | `float?` | How much CO2 your grid's power causes, in lb CO2 per MWh. Power uses it for the avoided-CO2 figures. Your utility or grid operator publishes the figure for an area. |
| `CYCLING_BASE_WEAR_USD_PER_KWH` | unset (behaves as 0.015) | `float?` | What a kWh cycled through the battery costs in wear. The dispatch planner (MPC) weighs it against the tariff savings. It is in the tariff's currency (`TARIFF_CURRENCY`; the key keeps its USD name). |
| `OPPORTUNISTIC_LOADS` | unset (behaves as the built-in examples) | `str?` | Loads that Power suggests running when solar power would otherwise go unused (PV curtailed). Write `id:watts:category[:label]` entries, comma-separated, e.g. `pool_pump:1800:pool:Pool pump,water_heater:4500:water`. The category is pool, ev, water, hvac or other (other when left out). `none` lists nothing; a value with no valid entry keeps the built-in examples. |
| `BATTERY_SOC_LADDER` | unset (behaves as 50/40/30/20/15/10/8/4/2) | `str?` | The battery levels (SoC) announced on the way down. Write `pct:tier` entries, comma-separated, e.g. `50:low,30:medium,15:critical`. The tier is low, medium, high or critical. A value with no valid entry keeps the built-in ladder (50–30 low, 20–15 medium, 10–2 critical). |

**More on `FORCE_CHARGE_KW_PER_CORE`:**

- **The automatic cap** is the number of connected Cores × this value, converted from the pack to the grid side. `ARB_CHARGE_CAP_KW` above 0 still sets the planner's cap.
- **A Core out of the pool:** The alert "Core out of the backup pool" says which Cores are out of the pool. While it stands, those Cores are counted neither for the start nor for the cap.
- **Unknown number of Cores:** While the connected-Core count is unknown, the fixed 10 kW start rate and 7.2 kW cap apply. The 10 kW start rate also applies while no live charging rate is available and this option is unset.

**More on `RUNWAY_POOL_OVERHEAD_FLOOR_W`:**

- **Where the night charge counts it:** The outage cushion (`ARB_OUTAGE_CUSHION_HOURS`) counts it for its hours. The plan's walks, its simulations of the pool, count it wherever the grid is not charging the pool.
- **Choosing a value:** 270 was fitted on three Cores. For another pool, about 90 W per connected Core is a starting point.
- **Zero:** `0` here and in `RUNWAY_CORE_OVERHEAD_W` removes the standby draw from all three: the runway, the walks and the cushion.
- **Discharge efficiency**
  - The cushion's load uses the planner's discharge efficiency. The runway uses its own marginal drain efficiency, an environment setting that is 0.94 by default.
  - At that default the cushion counts the runway's own drain for its hours. Set lower, the runway drains faster than the cushion assumes.

**More on `CAPACITY_SCALE_MIN`:**

- **Where it applies:** The runway, the forecast, the idle-pool check and the night-charge plan, with its pool and its outage line.
- **With no ratio known:** While no pack capacity ratio is known, a night plan made with the solar basis refused counts its pool on this value.
