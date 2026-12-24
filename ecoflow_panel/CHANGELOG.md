## 1.220.2

### An alert is not closed by a reading that was not taken

- **An energy-source error stays up when its error code changes.** A new code restarted the three-minute wait, so the alarm left the list, the phone read "Resolved", and three minutes later the alarm was pushed again as new. The wait now counts how long the slot has reported any error. The same holds for a Core's own error code.
- **Nor is it closed when the Core drops out of its slot.** A Core that left its slot with a protection fault was answered with "Resolved: Energy source error", because the panel still answered and no longer listed the slot. The alarm is now resolved only by a reading of the slot as connected with no error code. While the slot is not read the alarm stands. After 30 minutes without a reading it ends with "Ended: Energy source error no longer read", which says that the reading was lost and that it is not known whether the fault cleared. The 30 minutes are a choice, set longer than the wait of the alarm for a battery missing from the pool.
- **Other alerts that ended on a missing reading now stand until a reading ends them:** the alarm that the battery percent cannot be read (it ended when the panel's online flag flipped for a moment, or when the cloud repeated the panel's reading from before the outage), "connected, no hardware link" when the panel left the slot out (after a restart too), the host's temperature and under-voltage alerts while their sensor cannot be read, the projected battery dip while no forecast can be computed, and the on-peak idle-battery notice while the panel is not read.
- **Where an end says nothing about a repair, the message says so.** A solar-input error that leaves because its string stopped producing reads "Ended", with the string's reading, in place of "Resolved". An overloaded circuit that drops to 0 W reads "Ended", and says that the circuit carries no load or is off: a tripped breaker reads the same.
- **After a restart,** an energy-source error, a host temperature or under-voltage alert, or a projected battery dip whose reading stays missing for six hours is closed with an "Ended" message that says the reading was lost. It used to be dropped, and its card stayed on the phone. A "connected, no hardware link" warning whose slot stays unlisted that long is still dropped: its card stays on the phone, and the log says so.
- **A "Resolved" for a Core's error code waits while the Core reports a new code.** A new code is raised after three minutes. A "Resolved" for the earlier one, held overnight or across a restart, could go out inside those minutes.

### Alerts and "Resolved" messages that were not delivered

- **A push that fails is tried again.** It used to be left for the next morning digest, up to a day later, and a rise to critical in the meantime was not pushed. It is now tried again after 20 seconds and then at doubling waits up to 10 minutes, and a critical alert about once a minute; a rise is tried at once. The tries go on after a restart. In quiet hours it is held for the digest, as before. A digest that goes out meanwhile lists the alert with the note "(its own push failed)", and its own push still follows.
- **A missed digest hour no longer costs a day.** When the add-on was down during the digest hour, or every send in it failed, everything held waited for the next day. The digest now goes out at the first chance after its hour on the same day, outside quiet hours, and at most once a day.
- **A "Resolved" that fails to send is kept and tried again,** across a restart too, and so is an "Ended" message. One failed send at the check after a restart used to leave the card on the phone for good. The "Resolved" of an energy-source error that was read as cleared is no longer held back when its Core is unplugged afterwards.
- **An alert that rises just before or during a restart is announced.** It used to be taken as already announced, and was never pushed. The add-on now keeps a record of the alerts whose push is still pending (`notify-state-pending.json`). The first start of this version has no such record and treats standing alerts as before: one that already stood unannounced at the update stays so until it ends and returns.
- **An alert pushed in the evening that ends in quiet hours and returns the same night is announced again:** in the digest, or pushed where critical alerts break quiet hours. It used to continue the old alert without a word. Its first end still gets its "Resolved" once quiet hours are over.

### The morning digest

- An alert that ended overnight is given the time it ended. One pushed by day that ended at 01:10 was printed with 05:00, the hour its "Resolved" could be sent.
- A held alert is printed as it stands when the digest is sent. If its device cannot be read at that moment, the line says when it was last read.
- An alert that ended while a worse one of its kind stands is listed as replaced by it, not as "self-resolved".
- The "Resolved" of a low-battery or projected-runtime alert that ends just before quiet hours could go out at any hour of the night once its send had failed. It is now sent only within two minutes after its three-minute wait, and otherwise when quiet hours end.

### Verification

8,447 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- The cases run through the real alert monitor, on a clock the test sets and with the real snapshot store where the reading matters. Against 1.220.1 the tests of these faults fail.
- Both versions were fed the same 40 random days of alerts, restarts and failed sends, minute by minute. Alerts that rose at a restart and were never announced: 37 before, none now. Neither version sent a push or a "Resolved" in quiet hours.
- `scripts/mutate-alert-gaps.mjs` (130 mutants) breaks each rule in turn; each is killed by a named test.
- Two adversarial reviews of these changes (each finding reproduced by a second reader) led to further corrections, which are included above.
- Left as they are: a solar-input error whose code changes is still closed and raised again three minutes later (its end now reads "Ended"); an alert that is muted when the add-on stops is not pushed when its mute ends after the restart; after a restart in quiet hours, an alert that ended while the add-on was down and returns the same night continues its earlier card without a digest line; on the dashboard, a standing energy-source error leaves the list for about four minutes after one reading that omits its slot (the phone is not told "Resolved"); after a restart, the first reading the cloud returns for the panel is taken as new, so one that repeats the reading from before the outage still ends the alarm that the battery percent cannot be read; a rise to critical of an alert already pushed at a lower level, whose push failed and which is followed by a restart while the morning digest is still due, is listed by that digest as critical and not pushed on its own.

## 1.220.1

### Alerts that change overnight are reported as what they are

- **An alert that gets worse is no longer announced as "Resolved".** On 2026-12-22 at 05:00 the phone read "Resolved: Freeze Watch" with a Freeze Warning in force since the night; the warning itself arrived with the 06:00 digest. A weather alert raised to a more dangerous one for the same hazard is now handed over to it. The same holds for the battery alerts (from one low-battery level to the next, and "Backup approaching reserve" when the pool reaches its reserve), the add-on host's temperature and load, a Core's temperatures, cell spread and pack health, and a device that barely reports and then goes offline.
- **Nor after a restart.** The check that closes alerts which ended while the add-on was restarting did not ask whether a worse one had replaced them: a low-battery alert could be closed with the battery at its reserve. The worse alert is now also pushed when it first appears during the restart; it used to be taken as already announced.
- **The "Resolved" that was held back is sent when it is true.** Once the worse alert has ended as well, each alert that was pushed gets its own end, which also removes its card. Until now a low-battery card that had been handed over stayed until it was dismissed by hand. Expect two "Resolved" messages where an alert and its worse successor were both pushed. The exception is "Device barely reporting" handed to "Device offline": a device that is back online has not yet shown how often it reports, so that alert gets no "Resolved".
- **A battery percent that cannot be read no longer ends a battery alert.** When the panel answered without a readable percent, "Resolved: Backup at reserve" could be sent up to 15 minutes before the alarm that says the percent is unknown. The projected-runtime alert could also end just after the percent came back, on a result computed without it; its "Resolved" now waits three minutes.
- **An overloaded circuit is no longer "resolved" by its panel going offline.**

### The morning digest

- **It holds only what the day would push.** Alerts that the auto-tune keeps on screen by day, or whose priority is switched off, were still sent at 06:00 when they rose at night. After a night restart those were the data-gap warnings of every offline Core. A critical alert is never held back by the auto-tune.
- **"Self-resolved" is said only of an alert that simply ended.** One replaced by a worse alert names it, and one that ended and is active again says so.
- **Nothing held is lost.** An alert held before a restart that ended after it is listed with its end; it used to be left out. One not seen since the restart is listed under its own heading, which does not say that it ended. A critical alert that ended in the night keeps its line when a milder one of the same kind follows.
- **Just after a restart the digest waits,** for up to ten minutes, for a held alert that has not been worked out yet. It still goes out within its hour.
- An alert pushed after 05:00 is not listed again at 06:00, and one the auto-tune shows as "[Low]" reads "[Low]" in the digest too.

### A frozen panel feed is acted on about four minutes sooner

- **The "cannot see the panel" clock starts at the last new reading.** EcoFlow's cloud can go on repeating an old panel reading. That is recognised after four minutes, and the clock started only then: the reconnect that ends most such freezes ran after about nine minutes, and the alarm was due after about fourteen. The reconnect now runs after five minutes and the alarm sounds after ten (after five instead of about nine when no reconnect is available, because one has just run or the day's are used up). The minutes in its text count from when the reading stopped changing, or from the add-on's start if that was later.

### Verification

8,308 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- The overnight cases run through the real alert monitor on a clock the test sets, and the frozen feed through the real poll loop. Against 1.220.0 the tests of these faults fail.
- `scripts/mutate-night-alerts.mjs` (91 mutants) breaks each rule in turn; each is killed by a named test.
- Known limit: an energy-source error whose code changes is still closed, and raised again three minutes later.

## 1.220.0

### The runway counts the panel's solar while the Cores are offline

- **The off-grid runway now counts the solar the panel measures for a Core the add-on has not read since it started.** Until now it counted only Cores read since the add-on started. After a restart with every Core offline in the cloud it therefore assumed no sun at all, day after day, while the panel measured each slot's solar. It now counts those readings while the checks the night plan already runs on them pass (among them a 7-day energy balance and the panel's daily solar total). Expect a longer runway and a higher projected low in that state.
- **Everything read off the runway or the forecast changes with it:** the runway alarm, the projected-dip, forecast-runtime and low-solar alerts, the lighting posture, load-shed advice, the calendar's dip event, the console and the dashboard cards.
- **Home Assistant's solar-forecast sensors publish the same figure.** The forecast for the next 24 hours and the typical day read "unknown" once the Cores had recorded no solar for 30 days; before that they gave the offline Cores' own records. They now give the panel's solar while the runway counts it, and Projected Low SoC is computed on it.
- **When the readings are not counted, the runway goes back to the Cores' own solar and says why.** While a Core is not read, the runway card, the line under the forecast tiles and the projected-dip alert give the reason. The readings are not counted when:
  - a check refuses them (only a later check that passes brings them back), or has too few whole days to judge (the last readings that passed then stand in, for as long as their check is at most two days old and no refusal has come since);
  - the newest check is more than two days old, because the panel has given no fresh reading since, or the panel has given none since the add-on started;
  - a Core reported its own solar until recently and is not read now, so no check covers its slot yet;
  - the panel's battery pool is too small for all the connected Cores, which is how a Core that has dropped out of it shows, or the panel gives no capacity for its pool. The panel does not say which Core is out, so the add-on leaves out the one whose absence leaves the least solar;
  - the slot now holds another Core, or Cores are connected to a second panel.
- **A Core that comes back does not by itself shorten the runway.** Until most of the daylight hours in the 30-day window are its own, its slot stays on the panel's readings, under the same checks. One check is new for it: a day on which the Core made at least 10 kWh and the panel read more than 2 % above it drops the panel's solar for every slot, until most of that slot's daylight hours are the Core's own. With every Core read, and recording for most of the last 30 days, the runway is computed as before.
- **The cards say whose solar they show:** the panel's readings, how many of its connected slots are counted and why one is left out, and, once it is not today's, the day of the newest check that passed. While the runway counts the panel's solar they ask again every minute. With no solar on any basis they still say why the panel's readings are not counted.
- **After a start there is a short wait** while a Core is offline, or was offline for more than about a quarter of the last 30 days. The readings have to be checked again, which takes up to about four minutes from the panel's first fresh reading. During the check Home Assistant's runway and forecast sensors are unknown, its alert counts wait as well, no projected-dip or runtime alert is raised or cleared, and the runway alarm acts only at its high and critical levels. Without a fresh reading there is no such wait: the runway counts no panel solar, and the alerts act on that, until one comes. Nor is there one with every Core read, and recording for most of the last 30 days.
- **Console.** The plant's PV page keeps no figures from that wait over checked ones, and shows a dash, not 0.00 kWh/day, for a typical solar it does not have.
- **What stays as it was:** the night plan, the dispatch plan, the probabilistic and the multi-day forecasts read the same data as before. Nothing the add-on writes to a device depends on this change.
- **Limits.** The checks pass readings up to about 2 kWh a day too high in a winter week, and up to 5 % too high in a brighter one: an hour or so of runway. A solar input that stops today leaves the forecast gradually, over about 7 days.

### Dependency updates

- Server: semver 7.8.6, for a published advisory (GHSA-rfgr-cjwv-66j6). The add-on uses it only at start, on the version strings of its own web-server plugins; no outside input reaches it.
- Dashboard: es-toolkit 1.54.0, for a published advisory (GHSA-mc5p-3gj7-h877). The chart library brings it in; the flaw is in a template function that neither the charts nor the dashboard call.

### Verification

8,246 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- The golden capture of 1.216.7 still matches: the planning reports, and the runway computed on the Cores' own series, are unchanged to ten digits.
- `scripts/mutate-alarm-solar-basis.mjs` (104 mutants) breaks each rule in turn; each is killed by a named test.

## 1.219.1

### Dependency updates, one of them against a crash

- **A malformed reply from an MQTT broker no longer ends the add-on.** With mqtt 5.17.0 a connection reply whose keep-alive value was repeated or cut short ended the process, and Home Assistant's watchdog had to start the add-on again. Both of its MQTT connections (EcoFlow's server and the local broker) could receive one. mqtt 5.18.0 refuses the reply, logs the error and connects again. A test sends both replies to the installed version. No such reply is known to have been received.
- Server: mqtt 5.18.0, fastify 5.12.10, ws 8.23.3; tooling tsx 4.23.16. The fastify release fixes a leak on HTTP/2 connections, which the add-on does not use. Web tooling: vite 8.4.4. CI: codeql-action 4.39.7.
- A broadcast test no longer fails when a sound clip lands in its folder while that folder is being removed.

8,176 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

## 1.219.0

### A battery temperature alarm from the panel's slot reading

- **New: a battery temperature alarm for a battery whose own cell temperatures are not being read.** A Core listed offline, a Core dark since a restart, and a battery that is not a Delta Pro Ultra had no battery temperature alarm; a Core listed online whose telemetry had stopped or kept repeating, or whose inverter alone was sending, had only the alarm on the cell temperatures it last sent. The panel still reports one temperature for each connected slot, and the add-on now alarms on that reading: "Battery warm", "running hot" or "overheating (panel slot reading)" at 90 °F, 99 °F and 117 °F (32, 37 and 47 °C), each 8 °C under the line of the same level for a Core's own hottest cell. Warning and critical need two counted panel readings in a row (no more than 10 minutes apart); info needs one. A Core listed online is covered while no telemetry has been read from it in the last 3 minutes, or no new cell reading in the last 10 (the first after a start counts as new). The detail names the panel, the slot, the reading and its time, the line it crossed, that it is the panel's one temperature for that slot and not the hottest cell, and why the battery's own cells are not read.
- A reading counts only from a panel report the add-on takes as current (listed online, polled within 5 minutes, not a replayed cloud copy) whose circuit and grid watts and slot data are not all those of an earlier one (the last 60 that differed from the one before are remembered since the start; the cloud can serve an older cached one again), and never from the first report after a start, which may repeat one from before it. Readings of 1 °C or less, or 90 °C or more, are not counted. A panel whose circuit, grid and pool readings do not move at all for about 4 minutes is taken as a cloud replay: while it is, no alarm is raised, changed or ended from it, whatever its slot temperatures do.
- While no reading is counted (panel offline, stale, replayed or repeating an earlier report, the slot without a hardware link or a temperature, a report missing the slot's data), the alarm keeps its level and says why. It ends on a counted reading under 90 °F, once each of the battery's packs that gives a temperature has sent three new reports of its cells since they were last not current (the first after a start is not one of the three, and its inverter's messages do not count; the notice does not say the battery cooled; until then both alarms can stand) and no counted panel reading of the last 10 minutes is above the hottest of them (a slot that reads hotter may hold a pack that is missing from the Core's telemetry), or when two counted reports in a row from its panel list its slot as not connected or with another battery in it, and no panel with a current reading lists it. A slot listed as not connected that still shows a hardware link and gives that battery a temperature at or above 90 °F keeps the alarm: a reading at or above the alarm's own line is counted and can raise it, and a lower one is held. A change of level replaces the alert, and the notice that closes the old one reads "Replaced:", not "Resolved:"; one that goes out late also says what became of the alarm since.
- Pushes, quiet hours and the audible alarm follow the Cores' own cell temperature alarms: a critical is never muted and breaks through quiet hours only when criticals are set to; a warning can be shelved with its Core. A standing alarm and its level are kept across a restart (in `panel-slot-temp.json` beside the database); one with a notification on record is not pushed again. There is no cold-side panel alarm, and no way to clear the alarm by hand. On the Battery tab, a slot's temperature tile is painted at the same lines while its battery is not listed online, its own power, charge, voltage and current readings have not been seen to change in the last 5 minutes, or no cell temperature is read from it.

## 1.218.0

### A solar forecast from the panel's own readings while the Cores are dark

- **The forecast cards show solar from the panel's readings while no Core's PV is in the window.** With every Core's own solar record older than the forecast's 30-day window and none of the house panel's Cores read since the add-on started, the dashboard's 24-hour forecast and the Solar tab's day-ahead card read "Solar not forecast". They now show the solar from the panel's own per-slot readings, on the days the night plan's checks admitted (among them a 7-day energy balance and the panel's daily solar total), badged "Solar from N days of the panel's readings". N counts the days with a daylight hour that took the panel's reading.
  - The solar, the typical day, the projected low and the Outlook come from those readings. The runway alarm's own figures stay beside them: the line under the tiles, the dashed "Alarm-basis SoC" line on the chart and the "Alarm-basis SoC" column in the hour table.
  - The caption and the info popover say what each hour is built from: a response fitted on the panel's readings for the hours marked "model", and the typical-day production of those readings, scaled by the cloud forecast where it covers the hour, for the others. With no fitted hour, or no weather, they say only what applies. Where the response was fitted in part on hours when not every slot had a reading, the popover says its hours can read low.
  - The Solar tab's learned-model card stays the Cores' own fit. Its lines now name the Cores' own PV; the takeaway and the line in place of the coefficient table also say what the forecast above uses.
  - The runway card's PV tile reads "none counted · no panel-wired Core read since the add-on started" beside such a forecast, not "not forecast".
  - The basis is built in the background, after the alarm reports in progress, and only from a fresh panel reading. While the panel's reading is not fresh (replayed, offline or old), the last basis is shown as long as the add-on holds it; once its day is not the forecast's own, the badge adds "as of" that day and the popover names the 30 days it read. A restart, or a reset of the add-on's cached reports, drops it: the cards then read "Solar not forecast" until it is rebuilt. With a Core read since the start, Core PV in the window or another panel listing a connected Core, the cards read as before. It writes nothing to `panel-pv-constants.json`.
  - The runway alarm, the projected-dip and forecast-runtime alerts, Home Assistant's forecast and projected-low sensors and the night plan do not read it. `forecast_pv_next_24h_kwh` and `typical_pv_per_day_kwh` stay unknown in that state. Tests hold the runway and forecast reports and the night plan's planning layer to those of 1.216.7, every figure to ten digits, with and without it built.
- **The alarm-basis line names whose solar the alarm counts.** It read "Runway alarm basis (reporting Cores only)". It now reads "Runway alarm basis (panel-wired Cores the add-on has read since it started)": the alarm counts each of those, reporting now or not.
- **The projected-dip alert says what its projection counts, and no longer explains the dip by the average cloud cover alone.** By that average it put the dip down to the clouds or to the load; over 50% it also said the projection would stay above reserve under a clear sky, unchecked. With one of three Cores counted, or a Core just back from a long outage, the solar counted is small because Cores or recorded hours are missing. It now gives the solar counted over the next 24 h, whose it is (the panel-wired Cores the add-on has read since it started) and the average forecast cloud cover. With no Core counted, or only Cores with no solar production on record in the last 30 days, it says the projection counts no solar, and that the dip follows from the projected load and the battery's starting point.
  - Its solar fact reads "Solar counted (runway alarm basis)". The "Clear-sky ceiling" fact is gone: it added up each clock hour's highest recorded output, which is no clear-sky figure for a Core with a few recorded hours.
  - Only the wording changed: the trigger and the level are the same.
- **An hour the weather forecast does not cover is no longer averaged as 0% cloud.** The "Avg cloud cover" of the projected-dip and low-solar alerts is averaged over the hours the weather forecast covers. With no weather forecast on hand the projected-dip alert reads "not known" instead of "0%".
- **The Solar tab's runtime note names no cause for a low below the reserve.** It read "Consumption outpaces solar" whenever solar was forecast, also on a day whose solar is over its load, with the low before sunrise. It now says how far the pool is projected to fall and when.
- **The hover text of the solar tiles names no source.** "Solar next 24h" said the figure came from the cloud forecast run through the learned array model, which is not so on the panel's readings or without weather. "Typical solar / day" was described as household load.

### Verification

8,067 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- A golden capture taken from 1.216.7 holds the reports named above in four made-up worlds: every Core reporting, one of three
  reporting, all dark for 19 days, and all dark for longer than the 30-day window. Each is checked with and without the new
  basis built.
- `scripts/mutate-panel-solar-display.mjs` (144 mutants) breaks each rule in turn; each is killed by a named test.

## 1.217.0

### The panel card says when its reading is not fresh

- **The Smart Home Panel card now says when its reading is not fresh.** While the add-on does not count a panel's reading as fresh (the panel last known offline in the EcoFlow cloud, a replayed cloud copy, or no new reading inside the 5-minute window), its card carries a "stale" chip and a banner with the cause and the age of the last reading. The banner's second line says what is blanked and what is kept, on screen as well as in its tooltip. The backup %, reserve, stored energy and each slot's charge and temperature stay, dimmed, as the panel's latest reading on hand, and each says so in its tooltip; the pool's "Stored now (nameplate)" reads "Stored (nameplate)". Circuit and slot power and both backup timers read "—", circuit tiles lose their green and their load bar, and the last-hour charts give way to a "panel reading not fresh" note. Before, apart from the online/offline badge, the card drew such a panel like a fresh one, including a frozen "Remain" estimate while Home Assistant published both timer sensors as unknown. The verdict is the one the Core cards, the Battery tab and the Energy flow card already used.
- **The verdict ages during an outage.** The dashboard's frame is rebuilt and sent to every open dashboard when none has gone to them all for 30 seconds, so a panel that stops reporting is flagged within about half a minute of the server counting its reading not fresh, even when nothing else changes. Before, a frame was built only when the snapshot changed, so the verdict could stay "fresh" through an outage. A refresh that fails is logged and tried again 30 seconds later; it does not stop the add-on.
- **The header pill reads STALE once the server has counted a panel's reading not fresh for 30 seconds.** A shorter offline blip does not flip it. Its tooltip names the three causes.
- **The grid line no longer says "Off-grid (islanded)" when the grid's presence is only unknown.** It reads "Grid: not known" when nothing reports the grid either way (no grid declaration or grid entity reporting it present or absent, no fresh panel grid status, no grid flow at or above the import threshold), and when the only evidence of absence is a panel's last grid reading that was not Grid OK; that line's tooltip says so, in place of "off-grid (no grid declared, no import)". In the same states the Energy flow card, when it has no grid flow to draw, reads "grid not known" in place of "off-grid" and "islanded". "Off-grid (islanded)" is shown on a fresh panel reading that is not Grid OK, or on the grid entity reporting the grid off. The strip with the "Grid is back — clear" button no longer reads "Off-grid from the panel's last reading": it says that the declared grid is not counted, because a panel's last grid reading was not Grid OK and no fresh reading has replaced it. Home Assistant's off-grid sensor and the alarm basis are unchanged.
- **Slot badge and circuit pop-up.** A slot whose Core is offline in the cloud reads "counted in the panel's last reading" in place of "battery still counted" while the panel's own reading is not fresh. The circuit pop-up shows "Now" as "—" and notes that its peak, average, today and charts are recorded history that holds no reading newer than the panel's last one received. An open pop-up's "Now" follows each new panel reading; before, it kept the figure from when it was opened.

### Verification

8,011 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- The card's layout is drawn in tests from its own source for a fresh panel and for each cause of a stale one, and the grid
  sentences are checked against the real grid resolver.
- `scripts/mutate-panel-card-stale.mjs` (158 mutants) breaks each rule in turn; each is killed by a named test.
- The new bundle was rendered through a read-only proxy with the live panel shown as fresh, silent, replayed and offline.

## 1.216.7

### The GUI's figures say what they are

On 2026-12-15 every tab's numbers, charts and captions were checked against the payloads they are drawn from, with all five Cores cloud-offline. The live readings were right: the backup pool, the load, the grid, the circuits, the slot readings, the runway arithmetic and the 24-hour chart. What was wrong was what many figures said about themselves: a nameplate figure with no label, a 0 where nothing had been computed, a sparkline drawn upside down, a caption naming a model that did not exist. This release fixes the display. No write, alarm level, plan or projection figure changes. On the server, two alert texts change and the runway payload gains one field.

- **Capacity names its basis.** The panel's capacity figures are nameplate: 92.16 kWh for three Cores. The add-on's runway uses the packs' measured capacity where one is known, 84.7 kWh here. The panel card now reads "Nameplate capacity (full)" and "Stored now (nameplate)". Each slot reads "Remain (est, nameplate)", and the Battery tab's tile reads "Nameplate capacity". The slot banner no longer says the panel "measures it directly". The panel's own discharge timer reads "Remain (disch, panel's estimate)". On 2026-12-15 it showed 2d 3h, against the runway's about 36 h to the reserve, which counts the Cores' standby draw and the inverter loss.
- **Not evaluated is not zero.** Some figures are computed only from the Cores' own telemetry. While no Core reports, they now show "—" with "not evaluated · Cores not reporting", where they showed 0. This covers:
  - the Solar tab's live and peak PV, the HV/LV split, curtailment and the array response;
  - the next-24-hour solar, once no Core has PV history in the 30-day window (until then the solar of Cores not read since the add-on started is restored from their own records, and the runway counts none of it);
  - self-consumption;
  - pack health, temperature, cell spread and balancing;
  - round-trip efficiency;
  - the end-of-life projection.
  Curtailment showed a green "not curtailing" over zeros. Round-trip efficiency gave a reason that was not the cause.
  - Where the panel measures the figure, the panel's figure is shown. Producing now is the panel's slot PV, labelled "via panel".
  - With only some array Cores reporting, Producing now adds "· N of M Cores". Peak today adds it when its history read's peak summed fewer than all the array Cores, whether or not they all report now. Before its first read it shows "—" with no caption, where it showed "no peak yet".
  - Curtailment totals the server computed from recorded hours stay on screen while the Cores are dark, marked "recorded hours only · Cores not reporting".
- **Sparklines point the way the energy flows.** The panel reports a slot's power as negative while it discharges, so the slot and Core "via SHP2" sparklines drew discharge as a dip. They now draw output upward. Percent sparklines keep a span of at least 10 points, and points are spaced by their time, not by their index.
- **Today adds up.** On the panel's basis, the battery tile reads "Into batteries (AC, net)" or "Out of batteries (AC, net)". Its figure is solar plus AC input less AC output: the AC-side figure, which includes the Cores' charging loss and standby draw. Today it read 37.94 kWh in, beside about 25.4 kWh actually stored. Where any daylight window's solar is inferred, a net in or out reads "solar inferred" (or "solar partly inferred") and its tooltip gives the bounds, give or take the 1% state-of-charge steps and the error in the packs' capacity figure, without calling the figure measured. The Solar tile reads "lower bound" on such a day even when the inferred windows booked 0 Wh. A new AC input tile shows the AC energy the slots took in. The panel load tile says how much of the load did not come from the Cores, beyond the meters' own mismatch.
- **Forecasts claim a model only when there is one.** The Solar tab's info popover names the response model only for the hours it projected; every other hour's PV is based on the typical-day production. With no PV history, the forecast cards drop the "cloud-aware" badge, the model caption and the 0 W solar area. They read "Solar not forecast — no Core PV history (Cores not reporting)". This happens when every Core has been dark longer than the 30-day window.
  - Each projected SoC is the state at the end of a one-hour step from the build, and the chart now draws it there, up to an hour later than before. Figures carry one decimal.
  - A low at the last hour is captioned "by <time> · end of the 24-h window", not as a low point. A 0% low reads "by" the end of its step.
  - Chart ticks fall on whole hours. The hour table's SoC column names the instant its values apply to.
- **The runway card.**
  - It says "no solar counted" while a forecast exists but no panel-wired Core has been read since the add-on started. The forecast's solar is then restored from the Cores' own records, as in the first 30 days of an outage, and the runway counts the solar only of panel-wired Cores read since the add-on started. It does not say "not forecast" there.
  - A runway that counted solar is never labelled "no solar".
  - The drain line names the load, the inverter loss (94% efficiency by default) and the Cores' fixed overhead (270 W here). /api/runway now serves the efficiency as `drainEfficiency`.
  - A projection still falling at the horizon reads "the end of the 24-hour window", not a trough.
- **Core cards.** A Core card with no telemetry of its own shows its panel slot's figures (state of charge, slot power, sparklines) only while that panel's reading is fresh. Otherwise it shows "—" and the header reads "no direct telemetry · SHP2 reading not fresh". A Core two panels list in a connected slot is read at the panel whose reading is fresh, as on the Battery tab; before, the last panel listed won.
- **Battery and Strategy tabs.**
  - The EMS temperature tiles go stale with the panel's reading, not with the Cores'.
  - The pack matrix shows each wired Core's slot reading through the panel.
  - The time-of-use schedule calls its windows "Active" only while the panel acts on them. Otherwise it calls them "Configured" and says what stops them (the task or its time-range gate disabled).
  - The night-charge card shows why write readiness is blocked. It shows the mode in effect ("Auto write mode, in effect supervised (write readiness not met)"). It names every panel write a charge night may make: the reserve, the force-charge ceiling and Charge Now.
- **The header's LIVE pill.** Its tooltip said every panel and Core reading is under 3 minutes old. It now names the set the check covers: each panel, and each online Core wired to a panel. A Core the cloud lists offline, or one the add-on has no reading of at all, is outside the check. A panel the add-on has not read since it started turns the pill STALE.
- **Alerts.** Ids, levels, priorities and annunciation are unchanged.
  - For a Core with no data since the add-on started, the offline hint covers one listed in a connected slot of a panel whose reading is current. It says the panel still reads that slot (state of charge, watts, temperature) and that the Core's own telemetry is what is missing. Not when the panel shows that slot with no hardware link, or while its Core-out-of-the-backup-pool alarm stands: then the hint keeps "check its power and its Wi-Fi".
  - While that panel's reading is not current (offline, a stale reading or a replayed cloud shadow), the hint says there is no current reading of the slot either. It keeps "check its power and its Wi-Fi". With no hardware link or a standing pool-out alarm, the hint has only that sentence.
  - A per-device telemetry gap of a Core a panel lists in a connected slot says the gap does not take the house load or the slot's readings with it. Sums from the Core's own telemetry in that window under-count; the round-trip efficiency, a ratio, may read high or low for those days or leave them out.
  - "Since at least" ages round down, so they never state more than is known.
- **Not in this release:**
  - a solar forecast from the panel's own PV readings;
  - a battery temperature alarm from the panel's slot temperatures;
  - the server-side figures under three digest cards (self-consumption from the bridge ledger, the grid-to-battery split, a panel-basis R²);
  - breaks in sparklines over missing history;
  - Solar-tab times in the site's zone.

### Verification

7,949 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- Thirteen new test files pin the display texts and models: axisTicks, batteryTabTruth, dpuCardPanelFallback, forecastSolarBasisText, insightsDigestText, linkPillTitle, nightChargeWriteNote, runwayNotEvaluated, shp2PoolText, solarDisplayTruth, sparklineModel, strategyScheduleText and todayBatteryTile. Each display rule is checked in both states (Cores dark and Cores reporting), and where it applies also with some Cores reporting and with no panel.
- `offlineSinceCarried.test.ts` and `offlineNoDataWording.test.ts` cover the offline hint's three cases. One test runs through the real snapshot store: the panel is listed offline and keeps its projection, and the hint changes while the id, severity and priority do not. `deviceGapAlerts.test.ts` covers a panel gap and a Core gap at once. `runwayDischargeEfficiency.test.ts` checks the served efficiency.
- `scripts/mutate-gui-display-truth.mjs` (255 mutants) breaks each rule in turn; each is killed by a named test. Thirteen anchors in seven older harnesses moved with the code and are repointed. `check-mutant-anchors.mjs`: all 7,754 anchors resolve.
- The new bundle was rendered against the live add-on through a read-only proxy, tab by tab.

## Older releases

Earlier releases are in [CHANGELOG-ARCHIVE.md](https://github.com/tesseractAZ/power/blob/main/ecoflow_panel/CHANGELOG-ARCHIVE.md). Every version also has its own notes on the [GitHub Releases page](https://github.com/tesseractAZ/power/releases).
