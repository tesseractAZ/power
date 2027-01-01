# Power

Power is a Home Assistant add-on for a grid-tied EcoFlow home that runs with or without the grid: a Smart Home
Panel 2 and its Delta Pro Ultra Cores. It reads the system through the EcoFlow cloud and turns it into
a live dashboard, battery and grid alarms spoken on your speakers and pushed to your
phone, a day-ahead solar and battery forecast, pack-health tracking and Home Assistant entities.
A night-charge planner sizes a grid charge in a time-of-use tariff's cheap window; it only
advises unless you allow it to write.

> [!WARNING]
> Power can warn you only while its host, your network, the EcoFlow cloud and your speakers all
> work. If the host loses power or the add-on stops, every alarm Power owns goes quiet with it.
> Set `HEARTBEAT_URL` to an outside monitoring service, which alerts you when Power stops
> checking in, and keep the host on an always-on circuit.

## Scope and requirements

These are limits of the product, not settings:

- **Hardware.** An EcoFlow Smart Home Panel 2 with Delta Pro Ultra Cores. Other EcoFlow devices
  on the account are listed, but only these two have dedicated logic. With two panels, the house
  panel is the one alone on the account when Power first saw it, or the one you pin:
  alarms, sensors and night-charge writes follow it, and the role never moves by itself. The
  second gets only its own charge levels and runway.
- **Connection.** Cloud only, through EcoFlow IoT-Open developer keys. Power polls the cloud
  every minute and follows its MQTT stream. There is no local (LAN) API: when the cloud stops
  answering, Power cannot see the system, and it raises an alarm saying so.
- **Tariff.** `TARIFF_PLAN` picks the built-in APS R-EV time-of-use preset (the default), a flat
  or two-tier tariff, or a custom period table, for the night-charge planner and the cost
  figures. A setting that cannot be read is never replaced by the preset: every price reads
  unknown and the planner holds.
- **Clock.** The site time zone, `SITE_TIMEZONE` (empty means Home Assistant's zone), runs the
  nightly notice, the charge window, the tariff periods, quiet hours and the daily jobs. A zone
  whose UTC offset is not a whole number of hours is not supported.
- **Language.** Alarms are spoken in English, and also in Spanish with `BROADCAST_BILINGUAL`
  on and a Spanish voice in `BROADCAST_WYOMING_VOICE_ES`; no other language.
- **Optional.** An MQTT broker (for the Home Assistant entities), Music Assistant speakers or
  announce-capable SIP targets (for spoken alarms), and Piper over Wyoming (the voice). Without
  speakers, alarms reach you only as notifications.
- **Host.** A 64-bit Home Assistant OS or Supervised install (aarch64 or amd64).

## What Power changes on your system

Power writes to your EcoFlow devices only through the paths below, each audit-logged with its
outcome. With the default options it writes nothing on its own: a write happens only when you
press a button or make an API request.

| Writer | When it writes | Limits | Off switch |
|---|---|---|---|
| **Backup-reserve setpoint** (night charge) | `NIGHT_CHARGE_MODE` is `supervised` or `auto`, and that evening's notice reached you. Once, at the charge window's open (or up to 30 minutes after), it raises the panel's backup reserve to the plan's setpoint. It restores the earlier value at the window close (an hour before on-peak at the latest), or at once on a cancel or a grid loss. A reserve of 10–50 % you set yourself while the night's raise stands is left as you set it once it has read the same for 5 minutes. One set before the raise has read back, in the last 5 minutes before the restore, outside 10–50 %, or (on a night the panel took only part of the raise) within what the night asked for is overwritten by the night's write or its restore. | 10–50 %, whole numbers, and only above the current reserve. Not while the alarm host is under critical pressure, nor within an hour of on-peak. Read back after each write and re-issued up to twice; a restore that does not take, or is not confirmed 30 minutes after the close, is announced as critical, and no later night's write is armed while the panel still reads the raised reserve. | `advisory` (the default). **Cancel tonight** on the night-charge card (**Cancel this write** while the write's window is a day or more away). A cancel withdraws the arm of the evening that made it; an evening run still to come before the same window plans it again. A reserve already raised is still restored. |
| **Force charge ON/OFF per Core slot** and the panel's **force-charge ceiling** (night charge) | As above, on a night whose reserve write has read back, or on a line night whose reserve already read the target behind the same guards. The cost force charge also needs `ARB_OBJECTIVE` `cost` and `ARB_COST_MAX_SOC_PCT` above 50; the line force charge runs on a night whose outage line is above 49 % (the panel holds a pool it charges to its 50 % reserve at 49 %), whatever those two say. The ceiling is set to the night's target and restored afterwards. Force charge switches on just in time to reach the target, which on a line night can be early in the window, and off at a cost target, the window close, a cancel or a grid loss. | Panel slots 1–3; ceiling 80–100 %. On only with the grid known present and no slot already on. No ON, and so no OFF, for a slot that the alert for a Core out of the backup pool names on a reading at most 15 minutes old that nothing newer contests (see Night charge below). ON and OFF are read back; a slot that does not read ON is sent the ON again up to twice, about 6 and about 15 minutes after it, where the window leaves room (none in its last 20 minutes), and the warning comes after the last re-issue the window allows; a slot that stays on is announced as critical and sent OFF again every 15 minutes. | The cost force charge: `ARB_COST_MAX_SOC_PCT` 50, `ARB_OBJECTIVE` `resilience`, or `advisory`. The line force charge: `advisory`, the per-night cancel, or a line at or under 49. The OFF side keeps running. |
| **Force charge OFF** (Charge Now responder) | `CHARGE_NOW_RESPONSE` is `supervised`, and a Core's Charge Now has been buying grid power on-peak (800 W or more for 10 minutes) with the pool more than 10 points above the reserve. | OFF only, never ON. Once per episode, at most twice a day, read back with one retry; a push says so where it is not confirmed. Stands down while a storm pre-charge advisory is active. | `advisory` (the default: a notification only) or `off`. |
| **Reserve floor** (your request) | `POST /api/reserve-floor?pct=N`, through the write gate. | 10–50 %, whole numbers. Refused while a night-charge write holds the reserve up; the refusal says when it is restored. At most 10 an hour. | Do not call it. |
| **Cloud-presence refresh** | The **Refresh cloud** button on the panel's card. | Re-sends the reserve the panel already holds, so nothing changes; refused if that reading is missing or outside 10–50. Once per 30 seconds. | Do not press it. |
| **Raw command** (debugging) | `POST /api/device/send-command` through the write gate, only while `WRITE_DEBUG_TOKEN` is set and the request carries it. | Allow-listed command sets, parameters up to 1 KB, once per 30 seconds per device. | Leave `WRITE_DEBUG_TOKEN` empty (the default). |

With two panels and none pinned as the house panel, Power will not raise the reserve, switch
force charge on, set the ceiling, answer Charge Now or set the reserve floor; restoring a raised
reserve and switching force charge off still run. The dashboard offers the pin.

Power also writes to Home Assistant: notifications (when `NOTIFY_CHANNEL` is `ha`; the Energy
settings check's one-time notification whatever it is set to), speaker
announcements (when `BROADCAST_ENABLED` is on), retained MQTT discovery and state messages (when
`MQTT_DISCOVERY_ENABLED` is on), and once a day five external long-term statistics series from
EcoFlow's own daily energy record. The night-charge writes in full:
[the night-charge writes](https://github.com/tesseractAZ/power/blob/main/docs/reference/15-2-night-charge-writes.md).

## Getting started

1. In Home Assistant open **Settings → Add-ons → Add-on Store**, choose **⋮ → Repositories** and
   add `https://github.com/tesseractAZ/power`. Install **Power**. Updates arrive through Home
   Assistant's own update button.
2. Create IoT-Open access and secret keys in the EcoFlow developer portal
   (`developer.ecoflow.com`). On the add-on's **Configuration** tab, enter them as
   `ECOFLOW_ACCESS_KEY` and `ECOFLOW_SECRET_KEY`. Power does not start without both.
3. Set `FORECAST_LAT` and `FORECAST_LON` to your site, or turn on `SITE_LOCATION_FROM_HA` to take
   Home Assistant's home location (applied from the next start). The defaults are a placeholder;
   every solar forecast, and so the runway and the night-charge plan, is fetched for these
   coordinates. Then set what else differs from the reference plant, such as the tariff, the solar
   array and bench spares:
   [setting Power up for your home](https://github.com/tesseractAZ/power/blob/main/docs/guide/your-home.md).
   The start-up log names the zone and the tariff in force.
4. Tell Power whether you have a grid connection: `GRID_AVAILABLE` on if you do. Better still,
   name a Home Assistant entity that turns off when the grid drops in `GRID_PRESENCE_ENTITY`. A
   low battery is an emergency only when no grid can carry the house, and the alarms are graded
   on this.
5. Start the add-on and open **Power** in the Home Assistant sidebar. The first readings arrive
   within a minute; forecasts and learned baselines improve over the first days.
6. Turn on phone notifications: `NOTIFY_CHANNEL` to `ha`, and `NOTIFY_HA_PUSH_TARGETS` to your
   phone's notify service, for example `notify.mobile_app_<phone>`.
7. Turn on spoken alarms: `BROADCAST_ENABLED` on, `BROADCAST_TARGETS` to your Music Assistant
   speakers, and a Piper add-on reachable at `BROADCAST_WYOMING_HOST`. The speakers fetch the
   alarm audio from `BROADCAST_AUDIO_BASE` (default `http://homeassistant.local:8787`); if they
   cannot resolve that name, use the host's address. Play a spoken preview from
   **Alerts → Alert Settings**.
8. Set `HEARTBEAT_URL` (see the warning above).
9. Optional: `MQTT_DISCOVERY_ENABLED` and the broker options for Home Assistant entities, and
   `NWS_ENABLED` for US storm warnings.

Saving any option restarts the add-on; its alarms are silent until it is back.

## When you hear an alarm

Power speaks an alarm as a chime and then the words: once in each language when Spanish is set
up (above), otherwise `BROADCAST_REPEAT` times (default 2). An announcement whose delivery
cannot be confirmed is retried after 30 seconds, 90 seconds and 3 minutes. The alert behind a
charge level is pushed to your phone when it is a warning or a critical (see
`NOTIFY_MIN_SEVERITY`); the Low levels are spoken and shown, never pushed. From ten minutes after
the panel's last reading the spoken levels follow the batteries' own live readings down, while every
battery unit sends them; the alert and its push stay on the panel's last figure. The runway's
"Projected runtime … to reserve" alert is pushed only inside 6 hours.

| You hear | It means | Do this |
|---|---|---|
| Advisory, "backup pool at 50 / 40 / 30 percent" (Low, P4) | The pool crossed that charge level on the way down. | Nothing urgent; note the trend. |
| Medium, "at 20 / 15 percent" (P3) | The pool is low. | Cut discretionary loads. |
| Critical, "at 10 / 8 / 4 / 2 percent … restore charge immediately" (P1) | The pool is nearly empty. | Shed load, charge from the grid or a generator. |
| "Projected to reach reserve in about N hours" (Low, or Medium within 6 hours) | The forecast trajectory reaches the reserve before solar recovers. | Reduce consumption. |
| High, "projected to deplete in about N hours … reduce load now" (P2) | Empty within 8 hours on the forecast. | Shed load now. |
| Critical, "projected empty …" or "at the reserve floor … start the generator" (P1) | Empty within 3 hours, or at the reserve with no grid carrying the house. | Shed load; start a generator; check the panel. |
| Advisory, "backup pool at 10 / 8 / 4 / 2 percent … no action needed" (Low, P4) | A near-empty level, with the grid carrying the house. | Nothing. |

These are the built-in charge levels; `BATTERY_SOC_LADDER` replaces them. Each is spoken once
on the way down and re-arms when the pool recovers; one that was spoken from the batteries' readings
is spoken again when the panel reads it. A reading that falls through several speaks once, at the
lowest, so a Medium can name 10 percent. A runway alarm repeats every
`BATTERY_RUNWAY_ALARM_REANNOUNCE_MIN` minutes (default 60) while it lasts.
When the grid is carrying the house, the near-empty levels are spoken as a calm advisory and the
runway alarm stays silent; if the grid then drops while the pool is still low, the true priority
is announced.

**A fault in the equipment** (an error code, an overheating battery, a battery out of the pool) is
repeated after an hour and then at 9 AM and 6 PM, on the speakers and the phone, until it is over
or you press **Acknowledge** in the red box at the top of the page. Every other new alarm is said once.

**When speech is slow.** Nothing sounds until the words have been rendered. Each spoken pass
has 12 seconds to render, a long sentence that no other language waits behind up to 20
(`BROADCAST_TTS_PASS_TIMEOUT_MS` sets one limit for all), and the spoken part as a whole 25. A pass
that is not ready in time is dropped: with two languages the other can still be spoken, and
when no pass is ready the tones play alone. A longer limit keeps a long sentence on a slow
voice, and makes the first sound of the alarm wait longer whenever the speech engine stalls.
The option has no default, so the **Configuration** tab lists it under **Show unused optional
configuration options**.

**Priorities and their switches.** Every alarm has an ISA-18.2 priority: Critical (P1), High
(P2), Medium (P3) or Low (P4). **Alerts → Alert Settings** has one switch per priority, also
published as Home Assistant switches. Off silences that priority's pushes, speech and chime; the
alarm stays visible on the dashboard. Other alarms are spoken only at or above
`BROADCAST_MIN_SEVERITY` (default: critical only); the charge-level and runway alarms above
speak at every priority.

**Quiet hours.** By default `BROADCAST_QUIET_HOURS` silences every spoken alarm and
`NOTIFY_QUIET_HOURS` holds every push, critical included (both `22-06`). Silenced speech is not
played later: a charge level the panel read overnight is not spoken in the morning. A runway alarm that
still stands speaks at its next repeat, and a night-charge force charge that will not switch off
is paged again. Held pushes arrive in one morning digest at `NOTIFY_DIGEST_HOUR`. Turn on
`CRITICAL_BREAKS_QUIET_HOURS` to be woken: then a critical push, any critical spoken alarm and a
High runway alarm break through; other High alarms stay silent. The nightly night-charge notice
ignores the push quiet hours.

**The audible channel.** Power probes its speakers. When none can play, "Audible alarm channel
unreachable" is pushed; when some cannot, "Audible alarm channel degraded" names them. Both are
warnings that never break through quiet hours, and clear when the speakers return. Check
the speakers and Music Assistant.

**The host.** Power watches the machine it runs on:

- **Temperature.** "Alarm host running hot" at 78 °C and "overheating" (critical) at 84 °C,
  read from the kernel (lines tuned for a Raspberry Pi). Improve airflow or move the host.
- **Pressure.** "Alarm host under pressure" when event-loop delay, free memory, free data disk
  or load average crosses its line, usually because another add-on is consuming the host. It is
  spoken only after 5 minutes, and becomes critical after 3 minutes at the critical line, when
  Power pauses its optional analytics to protect the alarm path.
- **Power.** "Alarm host power — under-voltage" when the `binary_sensor` named in
  `HOST_POWER_ENTITY` reports it. Check the power supply before the host browns out.

## Alerts and phone notifications

With `NOTIFY_CHANNEL` set to `ha`, every alert at or above `NOTIFY_MIN_SEVERITY` becomes a card
in Home Assistant's notification drawer, dismissed when the condition clears, and a push to each
service in `NOTIFY_HA_PUSH_TARGETS`. Leave the targets empty for drawer cards only. A critical
push carries the companion app's critical payload, so it sounds through Do Not Disturb and the
silent switch (turn that off with `NOTIFY_CRITICAL_BYPASS_DND`); warnings arrive as ordinary
pushes. `NOTIFY_RESOLVED` also pushes when an alert clears. Serial numbers are shortened in pushes.
The Energy settings check's notification is not an alert and goes to the drawer whatever
`NOTIFY_CHANNEL` is set to.

The alert families you are most likely to see:

| Alert | Means | Do this |
|---|---|---|
| Below or near the reserve floor | The pool is at or approaching the panel's backup reserve. | Shed load unless the grid carries the house. |
| A Core out of the backup pool | The panel counts one Core less (or more) in its backup capacity than its source slots hold. Pushed at once, at night too, with the slot, its percent and any code the panel reports; critical when the grid is down or more than half the pool is gone. | Check that Core and its cable at the panel. The alert ends by itself once the capacity has read whole again, and a notice says so. A Core you removed on purpose keeps it standing. |
| Running off-grid | No grid is present; the house runs on solar and batteries. Shown on the dashboard, not pushed. | Watch the runway: the battery alarms are now graded with no grid. |
| Error code (energy source, inverter, battery protection) | A battery unit reports a fault of its own; the alert gives EcoFlow's meaning where its public list has one. | Write the code down and contact EcoFlow support. |
| Device offline, cloud session stale, reserve alarm blind | The panel stopped reporting, or the EcoFlow session went stale, so an alarm cannot see. Blind while off-grid is critical. A Core offline is only shown: the panel reads it. | Check the device's Wi-Fi and the EcoFlow app. |
| Cell voltage spread | A pack's cells have drifted apart. A warning is pushed, not spoken; a critical is spoken. | Watch it; a critical one needs EcoFlow support. |
| Temperature | A cell, circuit board or solar charger reads warm or hot, or a pack is too cold to charge at full rate. | Improve ventilation; expect slower charging in the cold. |
| Battery temperature (panel slot reading) | A battery that sends no current cell temperatures of its own (its Core is offline or silent, or it is not a Delta Pro Ultra) reads warm, hot or overheating on the one temperature its panel slot reports: 90, 99 and 117 °F, 8 °C under the cell lines, since that reading runs cooler than the hottest cell. Warning and critical need two new panel reports in a row. While the panel's report is not current the alarm holds and says why; it ends on a report under the 90 °F line (a report under a higher line lowers it), once the battery's own cells are read again and no panel reading of the last 10 minutes is above them, or when two reports in a row show the slot empty or with another battery in it. A panel whose circuit, grid and pool readings do not move at all for about 4 minutes is taken as a cloud replay: while it is, its slot temperatures raise, change and end no alarm. | Check the battery and its ventilation; bring the Core back online so its own cells are read. |
| Pack health | State of health is falling, or a pack is confirmed defective. | Export the warranty evidence (below). |
| Charging from the grid on-peak | The batteries are buying grid power at the on-peak rate, usually a Core's Charge Now. | Turn Charge Now off in the EcoFlow app, or see `CHARGE_NOW_RESPONSE`. |
| Setting changed | A panel or Core setting, such as the reserve, changed outside Power (held through quiet hours). | If you made the change, nothing. |
| Storm pre-charge recommended | A National Weather Service warning near your coordinates. | Charge the pool before it arrives. |

**Shelve this Core's alarms…** on a Core's card holds its own alerts for 30 minutes to 4 hours:
shown, not pushed or spoken. Pool, grid and plant alarms, and a hot, over-voltage or defective
pack, still sound. It ends on time, 15 minutes after the Core is back to normal, or by
**End now** or Home Assistant's **End All Maintenance**; a push lists what it held.

Every alert family, its condition and severity:
[alerts](https://github.com/tesseractAZ/power/blob/main/docs/reference/08-1-alerts.md) and
[the alert monitor](https://github.com/tesseractAZ/power/blob/main/docs/reference/08-2-alert-monitor.md).

## Night charge and other advisories

**Night charge.** Each evening at `NIGHT_CHARGE_NOTIFY_HOUR`:`NIGHT_CHARGE_NOTIFY_MINUTE`
(21:30 site time by default) the planner decides whether the tariff's next cheap window should
charge the pool from the grid, and sends one notice. With the APS R-EV preset that is 23:00 to
05:00 on Monday to Friday nights; a Friday window ends at midnight, and a Sunday window starts
at midnight. The plan is sized on a worst case: low solar and high load tomorrow, and the house
cut off from the grid, so the pack still holds the reserve plus an outage cushion
(`ARB_OUTAGE_CUSHION_HOURS` of the panel's own load). A flat plan, or a two-tier plan without
`NIGHT_CHARGE_CHEAP_PERIOD` `off_peak`, has no cheap window, so the planner holds every night.

While the Cores are dark on the vendor cloud, a `supervised` or `auto` plan takes its solar from the
panel's own per-slot readings of the Cores' chargers once 7 whole days of those readings (the newest
no more than two days old) pass the add-on's checks, among them a 7-day energy balance against the
plant's own metered flows (refused when a week's solar is above the estimate those flows give by
more than 5% of it or by more than 0.63 kWh for each slot and day, whichever is larger; its night
terms are refitted on the panel's own nights, and the daylight battery energy is read at the scale
those nights show) and the panel's own daily solar total. The notice and
the card say which basis a night was planned on and, on a night they are refused for a reason, why
the panel's readings were not used.

The runway, its alarm, the projected low and Home Assistant's forecast sensors count the same readings,
for a Core the add-on has not read since it started, or one just back (until most of the last 30 days'
daylight is its own), while the same checks accept them (the newest check at most two days old). A slot is
left out when the panel's battery pool has no room for its Core, which is how a Core that has dropped out of
the pool shows, and none is counted while the panel gives no capacity for its pool. After a refusal only a
later check that passes counts them again. When the readings are not counted, the runway goes back to the
solar the Cores themselves recorded, which is none for a Core not read since the start. While a Core is not
read, the runway card, the forecast card and the projected-dip alert say why. The checks pass readings up to about 2 kWh a day too high in a winter week, and up to 5 % too high
in a brighter one: an hour or so of runway.

While the solar basis is refused (for example while the Cores are dark on the vendor cloud and no
such week has passed yet), a `supervised` or `auto` plan is a cushion-only plan: it credits no
solar, sizes the reserve plus the cushion at the window close, and says so in the notice and on the
card. Before a gap of more than a day after its window (Friday before Monday) it also fills toward
`ARB_COST_MAX_SOC_PCT` with `ARB_OBJECTIVE` `cost`, and says that too; in resilience mode it holds
the cushion only. A reserve held at the outage line is written one point above it: the panel holds
the pool one point under a reserve it charges up to.

The notice states the charge, not the worst case: the level the charge drives the pool to and
the grid energy it is expected to draw, for example "charging to ~80% tonight (~34.9 kWh)", or
"toward" a level the window cannot reach. A night with no charge says so, and a hold or no-plan
night says why. When the charge window opens a day or more after the notice (a Saturday
evening's plan for Monday 12 AM, or the Sunday before a Monday holiday), the notice names the
window in place of "tonight", for example "charging to ~90% Monday 12am–5am (~46.6 kWh)", and
opens with "No charge is planned for tonight: the charge window opens Monday at 12:00 AM." A
hold, a refused arm or a missing plan for such a window says that nothing is armed for it. An
armed notice ends by saying that its figures are that evening's and that a later evening run
that arms the same window replaces the arm. The worst case appears only on the night-charge card,
as the basis the target is sized on, and as the "(Worst Case)" sensors. A morning summary says
what the night did, including the force charge. On a night armed with the cost force charge and
no outage line, it also states what ended a force charge that ran (its stop, the window close, or
an earlier switch-off with its time and cause) and gives the pool reading beside the level
announced the evening before. A reading taken more than 15 minutes after the close is given as
what the pool reads now, and with no fresh panel reading the summary says that the pool was not
read. Where the switch-on failed or was never confirmed, the summary gives a stop or an earlier
switch-off, and says nothing of a force charge left on to the window close. The title of such a
night says so when the switch-on failed its readback check (on every slot or on some), or was
never confirmed short of its stop, or when a start the evening notice announced never came and
the pool did not read at or above that stop at the close. A force charge that ran and was
switched off early (by the run backstop, for one) stays under "completed", and the text gives the
switch-off and the pool reading. So does one that reached its stop before its switch-on was
confirmed or judged failed; the text says that no readback showed every slot on. On such a night
a slot not switched on because the alert for a Core out of the backup pool named its Core is
named. A night whose evening notice expected no force charge, and that had none, gets no such
account, and neither does a night that a cancel or a grid loss ended. The summary says "restored"
once the panel reports the restored reserve, and otherwise, 5 minutes after the restore was
accepted, that it was sent and is not yet confirmed.

While the alert for a Core out of the backup pool stands (in the table of alerts above; its
title begins "Core out of the backup pool", or "2 Cores out of the backup pool" with two out),
the force charge follows it. Its charge rate leaves out every Core the alert names or counts as
missing (though never all of them), so the charge can start earlier; with `ARB_CHARGE_CAP_KW` at
0 the plan caps its charge by the same count. Charge Now is not switched on for a slot the alert
names, and the alert can name the wrong slot. A slot the alert has not named is still switched
on, and so is a named one when the alert's newest reading that counts a Core out is more than 15
minutes old, or while newer readings show the capacity whole again, fewer Cores out, other slots,
or every slot carrying its share of the load. A slot left out when the force charge switches on
stays out for that night, even if its Core returns, and the night charge's switch-off goes to the
slots it switched on: a Charge Now you switch on yourself for a slot left out is yours to switch
off. A slot the alert comes to name after the switch-on is, under the same conditions, left out
of the readback check: it is sent no repeats of the switch-on, and its Charge Now reading on
proves nothing. The switch-on counts as confirmed only when a slot that is not left out in this
way reads on, and the warning that none did lists a slot left out and says why. A Core that is
out of the pool and that the alert counts without naming, or names on an older or contested
reading, is not left out: its slot is still switched on, sent the repeats if it reads off, and
counted as confirmation when its Charge Now reads on.

While the start waits, the add-on log gives the count and any slot left out ("an ON is not sent
to slot(s) 1"); the switch-on line names the slot again; and the morning summary of a cost night
with no outage line says "slot(s) 1 not switched on (named out of the backup pool by the pool
alarm)". Neither the evening notice nor the night-charge card says that a Core was counted out.
A line night's summary names no such slot. If every connected slot is left out, no
force charge starts: the log says so, and on a line night a notification does too once that has
lasted 10 minutes. The morning summary gives no cause for it.

The night-charge ledger (in the database; see Data and backups below) keeps, for each night's
force charge, the slots it was switched on for, any slot left out, and what became of the
switch-on: confirmed by the panel's readback, judged not applied, or never judged before the
force charge ended. A night recorded before the ledger kept this says nothing either way.
Nothing in Power decides on it: the write-readiness gate described below, for one, takes a
force charge as on once its switch-on is on record, whether or not it took. The columns and how
to read them:
[the night-charge ledger](https://github.com/tesseractAZ/power/blob/main/docs/reference/15-3-night-charge-ledger-and-scoring.md).

| Mode (`NIGHT_CHARGE_MODE`) | What happens |
|---|---|
| `advisory` (default) | Nothing is written. Use the notice, or automate on the night-charge entities. |
| `supervised` | On a charge night the notice announces the write and is also spoken; the write is armed only if the notice reached you (a notification or the speakers). The panel's reserve is raised at the window open and restored at the close; in cost mode, a just-in-time force charge carries the pool past 50 %. |
| `auto` | Runs exactly as `supervised`. |

To stop a night, press **Cancel tonight** (or **Cancel & revert** once the reserve is raised) on
the night-charge card on the **Strategy** page. While an armed write's window is a day or more
away the button reads **Cancel this write**, where the card can read its status (a card that
cannot shows **Cancel tonight** at any distance). A cancel made before the last evening run ahead
of a window (for Monday 12 AM, any time before Sunday's 21:30 run, whatever the button reads)
withdraws that evening's arm only: that run plans the window again and announces what it arms.
To stop all writes, set `NIGHT_CHARGE_MODE` to
`advisory`: a reserve already raised is still restored. To stop only the cost force charge, set
`ARB_COST_MAX_SOC_PCT` to 50. `ARB_COST_MAX_SOC_PCT` 50 does not stop the line force charge;
`NIGHT_CHARGE_MODE` `advisory` or the night's **Cancel** does. Turning `NIGHT_CHARGE_ADVISOR_ENABLED` off during a charge
ends the charge: once the add-on has restarted, its force charge goes off, and the reserve it raised and the panel's own
Charge Now limit are set back, unless somebody has set another value since. The write-readiness gate
(`LEARNING`, `READY_TO_CONSIDER_WRITES` or `BLOCKED`) needs 21 scored nights on which Power itself
raised the reserve, so it never graduates in an install that only advises; it informs `auto`
only and does not hold back `supervised`. Planning in full:
[night-charge planning](https://github.com/tesseractAZ/power/blob/main/docs/reference/15-1-night-charge-planning.md).

**Winter daytime charge.** Where the lowest rate is in the daytime (`super_off_peak`: 10am–3pm
on winter weekdays on APS R-EV), `ARB_COST_WINDOW` `super_off_peak` moves the cost charge there
(`ARB_OBJECTIVE` `cost`, `ARB_COST_MAX_SOC_PCT` above 50, a charge of 9 kWh or more measured in
the last 21 days). When the battery would carry an outage until 11pm of the next day uncharged (not asked with
`ARB_OUTAGE_CUSHION_HOURS` 0),
the evening notice announces that day's charge in place of tonight's, never both. Otherwise
tonight's runs as above, and before a day with such a window the notice says why. The writes
and the card's Cancel are the same. From 10am the reserve stands at up to 50 %, and with the
battery at or under it the house runs on the grid. To stop the charge, press Cancel, or set the
reserve back in the EcoFlow app: Power then ends it within about ten minutes. One that fails is
not made up for before 4–7pm. With the option unset it is only worked out (shadow), for the
Midday-Charge entities, a read-only part of the card and the log
(`night-charge[midday-shadow]:`).

**Load shedding.** With `LOAD_SHEDDING_SHED_ENTITIES` listing your sheddable loads, Power
recommends which to switch off when the runway alarm stands at Medium or above and the runway
falls under `LOAD_SHEDDING_RUNWAY_THRESHOLD_H`, and how much runway that buys. It never switches
anything; your automations do.

**Storm pre-charge.** With `NWS_ENABLED`, a National Weather Service warning near your
coordinates raises a "pre-charge recommended" alert advising a full charge before it arrives. It
is advice; while it stands, the Charge Now responder stands down.

**Pack health.** Power tracks each pack's state of health, internal resistance, cell spread and
projected end of life, compares packs with their peers, and keeps a confirmed-defective pack
latched to its serial number. For a warranty claim, open
`http://<host>:8787/api/warranty-export?sn=<Core serial>`: a Markdown bundle of live per-pack and
per-cell data with the alert history (`&format=csv` for the cell grid).

**Lighting posture.** `ecoflow_lighting_posture` (`surplus`, `normal`, `conserve`, `amber`,
`red` or `critical`) tells lighting automations how to behave, by whether the pool reaches
sunrise above the reserve.

## Configuration by goal

Every option, with its default and range, is in
[the option reference](https://github.com/tesseractAZ/power/blob/main/docs/guide/options.md).
Set them on the **Configuration** tab.

| Goal | Options |
|---|---|
| Connect | `ECOFLOW_ACCESS_KEY`, `ECOFLOW_SECRET_KEY`; `ECOFLOW_API_HOST` (try the EU or US host on a 401) |
| Site and forecasts | `FORECAST_LAT` and `FORECAST_LON`, or `SITE_LOCATION_FROM_HA`; `SITE_TIMEZONE`; `PV_*` |
| Grid-aware alarms | `GRID_AVAILABLE`, `GRID_PRESENCE_ENTITY`, `GRID_FLOOR_SLACK_PCT` |
| Phone alerts | `NOTIFY_CHANNEL`, `NOTIFY_HA_PUSH_TARGETS`, `NOTIFY_MIN_SEVERITY`, `NOTIFY_CRITICAL_BYPASS_DND`, `NOTIFY_RESOLVED` |
| Spoken alarms | `BROADCAST_ENABLED`, `BROADCAST_TARGETS`, `BROADCAST_SIP_TARGETS`, `BROADCAST_MIN_SEVERITY`, `BROADCAST_VOLUME`, `BROADCAST_WYOMING_*`, `BROADCAST_BILINGUAL`, `BROADCAST_TTS_PASS_TIMEOUT_MS` |
| Quiet nights | `NOTIFY_QUIET_HOURS`, `BROADCAST_QUIET_HOURS`, `NOTIFY_DIGEST_HOUR`, `CRITICAL_BREAKS_QUIET_HOURS` |
| Alarm engines | `BATTERY_SOC_ALARM_ENABLED`, `BATTERY_SOC_LADDER`, `BATTERY_RUNWAY_ALARM_ENABLED`, `BATTERY_RUNWAY_ALARM_REANNOUNCE_MIN`; `RUNWAY_*` with fewer than three Cores |
| Night charge | `NIGHT_CHARGE_MODE`, `ARB_OBJECTIVE`, `ARB_COST_MAX_SOC_PCT`, `ARB_COST_WINDOW`, `ARB_OUTAGE_CUSHION_HOURS`, `ARB_GRID_INPUT_CAP_KW`, `FORCE_CHARGE_KW_PER_CORE`, `NIGHT_CHARGE_CHEAP_PERIOD`, `NIGHT_CHARGE_NOTIFY_HOUR` |
| Cost figures | `TARIFF_PLAN` and the other `TARIFF_*` keys (`TARIFF_APS_*` for the preset), then confirm the rates |
| Devices and loads | `BENCH_SPARE_SNS`, `DEVICE_ALIASES`, `EV_*`, `LOAD_SHEDDING_SHED_ENTITIES`, `OPPORTUNISTIC_LOADS` |
| Console | `SSH_ENABLED`, `TUI_USERNAME`, `TUI_PASSWORD` |
| Out-of-band alarm | `HEARTBEAT_URL`, `HEARTBEAT_INTERVAL_S` |
| Home Assistant entities | `MQTT_DISCOVERY_ENABLED`, `MQTT_DISCOVERY_HOST`, `MQTT_DISCOVERY_USER`, `MQTT_DISCOVERY_PASS` |
| Charge Now on-peak; host power | `CHARGE_NOW_RESPONSE`; `HOST_POWER_ENTITY` |

Until the rates are confirmed, the cost and savings figures use the flat rate,
`TARIFF_FLAT_CENTS_PER_KWH` (17 ¢/kWh when unset), or the `TARIFF_ON_PEAK_CENTS` and
`TARIFF_OFF_PEAK_CENTS` pair when both are set.

## Entities and Energy Dashboard

With MQTT discovery on, Power publishes about 100 sensors and binary sensors under one device,
**Power**, plus an energy and a power sensor for each panel circuit and four
alarm-priority switches.
Every entity, its unique_id, meaning and unit:
[the entity reference](https://github.com/tesseractAZ/power/blob/main/docs/guide/entities.md).

- **Energy Dashboard.** Solar panels: `ecoflow_pv_lifetime_kwh` with `ecoflow_fleet_pv_watts`.
  Electricity grid, one grid connection: `ecoflow_grid_to_home_lifetime_kwh` with
  `ecoflow_grid_home_watts` (Standard), price entity `ecoflow_grid_price_now`. Home battery
  storage, Only total in and out: `ecoflow_battery_charge_lifetime_kwh` (in),
  `ecoflow_battery_discharge_lifetime_kwh` (out), `ecoflow_fleet_battery_net_watts` (Standard),
  state of charge `ecoflow_backup_pool`. Give each source its power sensor, or the Now tab's
  consumption is wrong. Add Home consumption (`ecoflow_load_lifetime_kwh` with
  `ecoflow_panel_load_watts`) only when every load in the home is on the panel's circuits: Home
  Assistant takes it as the whole home's consumption. Each circuit's energy
  sensor can be an individual device, with the same circuit's power sensor. Every energy counter
  only rises. Battery Energy from Grid (`ecoflow_battery_from_grid_lifetime_kwh`) and Battery
  Energy from Solar (`ecoflow_battery_from_solar_lifetime_kwh`) split the batteries' charge by
  source, unknown until they start counting from 0; keep the battery on Only total in and out
  (Power publishes no power sensor per direction), and do not use **Add as** on them in the
  suggested meters (a new battery would count the same charge twice): dismiss them or leave them
  listed. The settings check below reports either one in any Energy setting where Home Assistant's
  own check does not already report its device class.
- **Settings check.** Every 6 hours Power reads the Energy settings (Home Assistant 2026.3 and
  later) and names, once, in a notification, any of its entities in the wrong place or counted
  twice. Energy Settings Problem (`ecoflow_energy_settings_problem`) lists what is still open,
  and reads unknown when the check could not read or judge everything. It changes no setting
  ([what it checks](https://github.com/tesseractAZ/power/blob/main/docs/guide/entities.md#energy-dashboard-wiring)).
- **A Core with no reading of its own** (offline in the cloud, or its readings stopped). Its
  battery and solar energy, and its share of Fleet PV and Battery Net, are counted from the
  panel's meter on its slot, so the counters keep rising (the Today card marks it "via panel").
  In daylight the two power sensors read the panel's solar reading, checked through the day
  against the Core's charge, and read unknown once it falls short of that check; the log states
  each check. When the Core reports again, the jump in its
  own counters is absorbed, not booked in one hour. Once energy has been counted this way, or a
  Core has left or joined the panel, do not go back to a release that does not count it: Home
  Assistant would book the step as a negative hour, a meter reset or energy ([why](https://github.com/tesseractAZ/power/blob/main/docs/reference/07-1-energy-accounting.md#22-the-two-accumulation-paths)).
- **Gap-free history.** Each morning Power imports EcoFlow's own daily energy record into Home
  Assistant's statistics as series named "(EcoFlow ledger)"; pick those for history without the
  gaps restarts leave, each in place of the live counter of the same flow, never beside it
  (Battery grid-charge replaces none). Home Assistant takes no price entity or fixed price on them, and Power
  publishes no cost series, so they track no cost.
- **Automations.** `ecoflow_night_charge_recommended`, `ecoflow_load_shed_recommended`,
  `ecoflow_off_grid` and `ecoflow_lighting_posture` are the usual hooks.
- **Names.** Home Assistant names an entity once, when it first appears, and keeps that
  entity_id; find an entity by its unique_id.

## Dashboard and console

Open **Power** in the Home Assistant sidebar. The dashboard has five pages:

- **Dashboard**: the runway, the energy flow, today's summary, the panel and every Core, and the
  forecast.
- **Solar**: per-Core solar, the solar response model, curtailment and the solar forecast.
- **Battery**: every pack's state, and the battery projection and diagnostics.
- **Strategy**: the night-charge card (with its cancel button), forecast and storm preparation,
  and the database snapshot.
- **Alerts**: active, learned and cleared alerts, and **Alert Settings**: the broadcast switch,
  one card per priority with its switch, tone and spoken preview, and the tone library.

While the runway counts the panel's own solar readings, the forecast cards show that solar, badged "Solar
from N days of the panel's readings", and the runway card names its source. It is rebuilt only on a fresh
panel reading; without one, the badge adds "as of" its day once that is an earlier one, and after two days
it is no longer counted. While the checks refuse the readings and none of the Cores' own solar is on record,
the forecast cards can still show the days that passed, with the runway alarm's own figures beside them.
After a restart while a Core is offline, or was for more than about a quarter of the last 30 days, the panel's
readings are checked again. That takes up to about four minutes from the first fresh panel reading, and Home
Assistant's forecast and runway sensors and its alert counts are unknown meanwhile. With no fresh reading there
is no such wait: the runway counts no panel solar, and the alerts act on that, until one comes.

A panel card whose reading the add-on does not count as fresh (the panel last known offline in
the EcoFlow cloud, a replayed cloud copy, or no new reading for 5 minutes) carries a **stale**
chip and a banner with the cause and the age of its last reading; the banner's second line says
what is blanked and what is kept. Its backup %, reserve, stored energy and slot charge stay,
dimmed, as its latest reading on hand; its circuit and slot power, both time estimates and its
last-hour charts are blanked. The header pill reads **STALE** once a panel has been counted not
fresh for 30 seconds.

On your LAN the dashboard is also at `http://<host>:8787`. The control-room console is in the
browser at `http://<host>:8787/console`, and over SSH on port 2323 once `SSH_ENABLED` is on:
`ssh -p 2323 <user>@<host>`, with the Console Username (`TUI_USERNAME`, `operator` when empty)
and Console Password (`TUI_PASSWORD`); it displays and writes nothing. Without a password the
SSH console refuses every login; with one, the browser console asks for the login too.
To move the port, change the host port in the add-on's **Network** settings and leave
`SSH_PORT` at 2323. The host key fingerprint is in the add-on log at every start, to compare with
what `ssh` shows on the first connection.
[User interfaces](https://github.com/tesseractAZ/power/blob/main/docs/reference/11-user-interfaces.md)
describes both.

## Access and security

- Port 8787 is published on your network and is meant for a trusted network only. Reading (the
  dashboard and the read API) needs no login.
- Every write and every admin request needs one of: Home Assistant's sidebar (ingress), the
  dashboard's own origin, or the `X-Panel-Write-Token` header carrying the token Power creates
  on first start in `/data/panel-write-token.txt`.
- The origin condition is not a login. It stops a web page on another site from writing through
  a browser, but any program on your network can send that origin and write, including turning
  the alarm-priority switches off. Keep untrusted devices off the host's network, and reach Power
  from outside it only through Home Assistant, which asks for its own login.
- `TUI_TRUSTED_ORIGINS` adds exact browser origins to the dashboard's own; a listed origin
  passes the write gate without a token.
- The SSH console is off by default and refuses every login until `TUI_PASSWORD` is set.
  Turn it on with `SSH_ENABLED`; telnet is not served.
- `WRITE_DEBUG_TOKEN` stays empty unless you are debugging a device command.
- The add-on runs under an AppArmor profile and asks the Supervisor only for a read-only add-on
  list. Every device write is recorded in `/data/writes.log` (`GET /api/writes/log`, through the
  write gate).

How writes are authorised, the full posture and how to report a vulnerability:
[security policy](https://github.com/tesseractAZ/power/blob/main/SECURITY.md).

## Data and backups

Power keeps its history in SQLite at `/data/ecoflow.db`. `RECORDER_RETENTION_DAYS` (default 30,
7–3,650) bounds the raw samples; the night-charge ledger and the lifetime energy totals are never
pruned. Home Assistant backups include it while Power keeps running: just before the copy Power
pauses the database's background tidy-up, and resumes after (on its own after 10 minutes if the
backup never reports back). **Refresh snapshot** on the Strategy page writes a consistent copy
to `/share/ecoflow-panel/` for an outside SQLite viewer. Power records a device only while its
readings are fresh; repeats of an offline device's last reading, saved by earlier versions, are
kept apart, unused for history, learning or scoring.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| The add-on stops right after starting | An EcoFlow key is empty. | Enter both keys; the log says they must be set. |
| No devices; the log shows a 401 | The keys belong to another EcoFlow region. | Set `ECOFLOW_API_HOST` to `https://api-e.ecoflow.com` (EU) or `https://api-us.ecoflow.com` (US). |
| No push on the phone | `NOTIFY_CHANNEL` is `none`, or `NOTIFY_HA_PUSH_TARGETS` is empty. | Set both; check the notify service name under Developer tools. |
| Nothing is spoken | Broadcast off, no targets, quiet hours, or the speakers cannot reach `BROADCAST_AUDIO_BASE`. | Check those, then play a spoken preview from Alert Settings. |
| Alarms are silent overnight | Quiet hours silence every tier. | Turn on `CRITICAL_BREAKS_QUIET_HOURS`. |
| Low-battery alarms on a grid-tied home | Power does not know the grid is there. | Set `GRID_AVAILABLE` and `GRID_PRESENCE_ENTITY`. |
| No Home Assistant entities | MQTT discovery is off or cannot reach the broker. | Set `MQTT_DISCOVERY_ENABLED` and the broker options; check the log. |
| Entities read unavailable | The add-on is stopped or its state messages stopped. | Check the add-on and broker logs. |
| Circuit entities missing | They appear after the first poll. | Wait a minute. |
| History shows a gap for a device | The EcoFlow cloud listed it offline, so Power had no fresh reading and recorded nothing. After 6 hours in which the other devices kept reporting, a "Device telemetry gap" warning is pushed. | Check the device's Wi-Fi and the EcoFlow app; recording resumes with its first reading. |
| The supervised night charge was not armed | The notice reached no channel, or arming was refused. | Set `NOTIFY_CHANNEL` to `ha`; the card and the notice name the reason. |
| The night charge holds every night | The tariff has no cheap window, or a setting cannot be read (the log names it). | See Night charge above. |
| Cost figures look flat | The tariff is not confirmed. | Enter the rates, then `TARIFF_APS_RATES_CONFIRMED` (another plan: `TARIFF_RATES_CONFIRMED`). |
| "Setting changed" notification | A setting was changed outside Power, usually in the EcoFlow app. | Confirm it was yours. |
| An API write returns 401 | The request has no write authority. | Use the sidebar, or send `X-Panel-Write-Token`. |
| An SSH login is refused | No `TUI_PASSWORD`, a wrong login, or ten failures from that address in ten minutes. | Set `TUI_PASSWORD`; the user is `TUI_USERNAME`. |
| Heartbeat monitor reports down | Power stopped checking in: the host, the add-on or its power is down, so none of Power's alarms runs; or the internet link is down, cutting off the EcoFlow cloud too. Less often, a changed URL was rejected. | Check the batteries and the panel in the EcoFlow app now, then the host and the add-on. If Power is running, use an https URL; the log names a rejection. |

## More documentation

- [The engineering reference](https://github.com/tesseractAZ/power/blob/main/docs/reference/README.md):
  how every engine works, and where each heading of the old single-file manual moved.
- What changed: [the changelog](https://github.com/tesseractAZ/power/blob/main/ecoflow_panel/CHANGELOG.md)
  and [the releases](https://github.com/tesseractAZ/power/releases), each with a printable
  manual. Questions and bugs: [issues](https://github.com/tesseractAZ/power/issues).
