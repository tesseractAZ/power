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

## 1.216.6

### Three fixes from the 2026-12-15 log review

- **A slot the panel stopped, seen before the add-on's OFF, is logged as changed on the panel.** On 2026-12-15 the panel's own 80% ceiling stop turned slot 2 off at 04:31:22. The settings-drift watchdog confirms a change on its second sighting, a minute later. By then the add-on's own Charge Now OFF had been stamped, at 04:32:22, and the change was logged as "this add-on's night-charge write". The watchdog now keeps when it first saw each change. A slot's ON or OFF first seen before the add-on issued the command it matches is logged as changed on the panel, whenever it is confirmed. One first seen at or after the command, or with either time unknown, is judged as before, as is the panel's ceiling setting. Only the log line changes: neither kind is pushed.
  - What it does not catch: the first sighting is the watchdog's own minute tick, so a panel stop in the minute before the add-on's OFF can still be first seen after it and logged as the add-on's write. A restart between a sighting and its confirmation forgets the sighting. Both times are wall-clock times, so a clock stepped back between them can log the add-on's own write as the panel's.
- **The solar-basis gate compares the exact share of covered days.** The night-charge planner uses a solar band only when at least 78% of its scored days fell inside it. Both checks of that bar, the basis selector's and the planner's, read the share as a whole percent, so 21 of 27 days (77.8%) read as 78% and passed. The 2026-12-14 evening's panel band passed on 21 or 22 of 27 days; its share was not logged. The band now carries the count, and both checks compare the exact share: 21 of 27 is refused, and the night is planned as on any refused basis.
  - A refusal near the bar prints one decimal ("PV band coverage 77.8% < 78%"), never "78% < 78%". Other refusals read as before.
  - The evening's "plan row recorded" line now ends with the band the plan was sized on: its covered days against the bar and its σ-cal, for example `bandCoverage=23/27 (85.2%; the solar basis needs 78%) bandSigmaCal=1 (saturated)`. A refused panel band's share is in its refusal instead. No ledger column is added.
- **The cut line names no single cause.** Where the panel slots' grid intake exceeds what Grid Import (Home) counted for the panel main, the excess is cut from Battery Energy from Grid and not counted as solar. The log line and the comments said the excess was energy from another Core or solar crossing the panel. The Entities guide and chapter 7 said the same, chapter 7 also naming a dark slot's own grid after a failure. The 2026-12-15 02:51 cut of 0.074 kWh came at night with every Core charging, as the force-charge switched on, so neither another Core nor solar could have fed it. The readings point to a step in the charge that the slot readings and the main's reading place at different moments. The text now gives all three causes and says the readings do not tell them apart. The cut is still not booked back: where the slot readings over-state a step, that would over-count grid. Nothing is booked differently.

### Verification

7,749 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- `settingsDriftHold.test.ts` replays 2026-12-15 through the drift tick. Slot 2 is first seen off at 04:31, the OFF is stamped at 04:31:30, and the change confirms at 04:32: it is logged as changed on the panel. Slot 1, first seen off after the OFF, is logged as the add-on's write. The test harness now passes the tick's clock, as the add-on does.
- `nightForceCharge.test.ts` gains three tests. An OFF first seen before the OFF stamp is the panel's; at or after it, or with no first-seen time, the add-on's. An ON is judged by the ON time alone, never the OFF time. A commands record without the times is judged as before. The source pin now also requires the drift tick's clock.
- `bandCalIntegrity.test.ts` builds a band whose calibrator saturates with 21 of 27 days inside it: the count is 21, the percent 78, and the gate refuses the exact share where the percent passed. It also asserts the count beside the percent on the existing cases.
- `bandCoverageExact.test.ts` (6 tests): 21 of 27 days is refused, and the rounded figure it replaced passes; 22 of 27 and 39 of 50 (exactly at the bar) pass; the fallback to the percent and to 0; the refusal reads below 78 for every share under the bar on up to 60 scored days; the plan-row text; and source pins on both checks' inputs.
- `recorderBatterySources.test.ts` asserts the cut line's new wording. `auditRound2.test.ts`'s source scan follows the refusal text. `runwayBasisContracts.test.ts`'s copy of the planner's inputs reads the exact share, as the add-on does.
- `scripts/mutate-drift-first-seen-coverage.mjs` (19 mutants) breaks each rule in turn; each is killed by a named test. The band-edge tolerance the count keeps from before is not pinned by a test and has no mutant here. `check-mutant-anchors.mjs`: all 7,499 anchors resolve.

## 1.216.5

### The 1.216.4 entry, corrected

The ## 1.216.4 entry below is corrected in place, as are the Replay lines of the 1.216.3 and 1.216.2 entries. Nothing is booked differently: this release changes text and tests only.

- **The check's bound.** Where the main has a reading over the span, Battery Energy from Grid never books more than Grid Import (Home) counted for the panel's main since the last booking. That is not a bound on the main's import over the windows booked: after a failed write, another Core's intake can be counted as grid within it. The entry said the counter never books more than Grid Import (Home) counted, and measured the cases against its count for the windows booked. Its heading said the check errs only low. Chapter 7 gave the windows booked as the bound.
- **Held grid after a failed write.** Grid held from before a failed write is either dropped or booked at a later update, within that bound where the main has a reading. Which one depends on the updates that follow. The entry, the Entities guide and chapter 7 had such grid dropped and logged after any failed write; they now say only this. The drop line covers only grid held under the current watermark: grid left held across an older release, or not read back at start, can be lost without it.
  - On the rv7-F1 plant test the write fails at an update where Grid Import (Home) also paused, and the next update books. The held grid is booked with the rest: 500 Wh where the main imported 340 Wh over the windows booked, within the 510 Wh Grid Import (Home) counted since the last booking. The run without the failure booked 510 Wh, and v1.216.3 booked the same 500 Wh. Nothing is dropped and no line is logged.
- **A span with no reading of the main.** The check is off there, whatever Grid Import (Home) counted. "Never more than Grid Import (Home) counted" and "the main's import can only lower the check" now say they hold where the main has a reading.
- **The guard.** 73.3 Wh is cut on two plant tests, not one: a 6-minute step back right after an update at which Grid Import (Home) paused, on a running host and at a crash. The entry no longer says that the update after a step back is held to the import counted at it, or that an update behind the last write books the bridge's window in both counters; it gives the second as the plant tests' figure.
- **The replay.** It runs the split alone, not the check or the guard, so it cannot show the check unchanged. The entry now gives the reason the live path is unchanged: with every write committed, the rows stay level and the base valid, and the check is the one v1.216.3 applied. The Replay lines of the 1.216.3 and 1.216.2 entries now say the same.
- **The figures.**
  - For each of the four cases under "What happened", the entry now names the bound it crossed. The first booked above what Grid Import (Home) counted since the last booking. The second stayed within that count (850 Wh) but booked above the main's import over the windows booked (566.7 Wh). The third and fourth booked above what Grid Import (Home) counted for the windows booked. The entry said all four booked above what Grid Import (Home) counted for the main.
  - Of the 450 Wh booked where the energy bridge paused at the failed update, 283.3 Wh is the import counted at the booking update. The other 166.7 Wh is a dark slot on a panel without a main, booked without the check.
  - In the list of cases that over-counted, two figures are Grid Import (Home)'s count since the last booking, which takes in the failed window. The rest are its count for the windows booked. The entry now says which.
  - 1,050 Wh after two failed writes is the slots' grid before the check, not what the packs took.
- **`droppedGridWh`.** It gives the held grid that update's check leaves out. Nothing is dropped at an update whose write fails.
- **Detail.** The Entities guide (the Energy counters) and chapter 7 of the reference, "Battery Energy from Grid and from Solar", are corrected the same way. So are the debug page's description of `droppedGridWh` and the comments on the check in the source. In the guide's list of what is counted in neither, three items now name only what always is: solar while a Core that reports has no output reading, intake above Grid Import (Home)'s count for the panel main where the main has a reading, and held grid an update drops.

### Verification

7,738 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- `recorderBatterySources.test.ts` gains five tests. Each passes on v1.216.4's code, which this release does not change:
  - rv7-F1: the counters' write fails at an update where Grid Import (Home) also paused, and the next update books. 500 Wh are booked, within the 510 Wh Grid Import (Home) counted since the last booking; the main imported 340 Wh over the windows booked. Nothing is dropped and no line is logged. With the per-update rule forced in place of the check's base, both rv7-F1 tests pass unchanged.
  - rv7-F1, the control: with no failure, 510 Wh are booked.
  - rv7-T2: a 6-minute step back right after an update at which Grid Import (Home) paused, on a running host and at a crash. Battery Energy from Grid books 6,326.7 Wh against Battery Energy In's 6,400.0 Wh, 73.3 Wh short. Both tests fail with v1.216.3's guard, which books 6,400 Wh in both counters there.
  - rv7-T2, the control: a 3-minute step back books 6,700 Wh in both.
- Two rv6 tests now also assert the figures the 1.216.4 entry gives: the dark slots held with different starts, Grid Import (Home)'s 850 Wh since the last booking and the main's 566.7 Wh over the windows v1.216.3 booked; two failed writes, the slots' 1,050 Wh before the check.
- Only the rv7-T2 test at a crash leaves Grid Import (Home) out of the plant's read check. After that crash, with the clock behind, Grid Import (Home)'s published total steps down (80 Wh on that test), a known issue outside this release.
- `check-mutant-anchors.mjs`: all 7,480 anchors resolve. The only source changes are comments.

## 1.216.4

### Each panel's check on Battery Energy from Grid stays within Grid Import (Home)'s count where the main reads

- **What happened.** v1.216.3 checked dark-slot grid held from before a failed write on its own, against the main's import over that window's own span. Such windows were grouped only when their spans were identical. Four cases booked above a bound on the plant tests. The first booked above what Grid Import (Home) counted since the last booking, a count that takes in the failed window. The second stayed within that count, but booked above the main's import over the windows booked, from its readings. The third and fourth booked above what Grid Import (Home) counted for the windows booked:
  - The main's import over a window's own span can exceed what Grid Import (Home) counts for a merged update across a row gap. 750 Wh were booked where Grid Import (Home) counted 625 Wh since the last booking. With a paused update after the failed one, 750 Wh were booked against 658.3 Wh.
  - Two dark slots held at one update can start at different times. Their spans then overlap, and the main's import over the overlap was used twice: 666.7 Wh booked where the main imported 566.7 Wh over the windows booked. Grid Import (Home) counted 850 Wh since the last booking.
  - Two failed writes in a row, the second at an update where the energy bridge paused. The rest of the update was held to the import since the last booking, which takes in the first failed window, so the main's import over the merged span set the limit: 1,050 Wh booked, against the 1,016.7 Wh Grid Import (Home) counted for the windows booked. v1.216.2 booked the same.
  - The first booking after a release without the check's records ran was held to the main's import over the span alone: 1,050 Wh booked, against the 1,016.7 Wh Grid Import (Home) counted for the windows booked.
- **The change.** The check now has one rule:
  - While Battery Energy from Grid's row is level with Grid Import (Home)'s and the check's base holds, the slots' grid is held to what Grid Import (Home) counted for the panel's main since the base, as before. The base is the count at the last booking, or where an update last moved the watermark on.
  - Otherwise it is held to what Grid Import (Home) counted at the update that books. Dark-slot grid held under the current watermark from before Grid Import (Home)'s last update is then not booked, and the log says so once, with its energy. Grid left held under an older release's watermark, or whose records could not be read at start, can be lost without that line. The rest is held to that update's import, which can cut a slot's own grid. The row falls behind when a write fails or the split stops at an update where Grid Import (Home) advances, and can after an older release runs or the clock steps back. The base no longer holds after an older release moved the watermark, or when the check's records could not be read at start.
  - After a failed write, grid held from before it is either dropped or booked at a later update, within what Grid Import (Home) counted since the last booking where the main has a reading. Which one depends on the updates that follow.
  - Where the main has a reading over the span, its import there can only lower the check, never stand in for it. A running total never written counts as 0.
  - The separate check of held windows and its grouping by span are removed.
  - Over a span with no reading of the main, the slots' grid is still booked without the check, as before, whatever Grid Import (Home) counted.
- **A failed write while Grid Import (Home) pauses.** A write that fails, or a split that stops, at an update where Grid Import (Home) also paused moves neither row: the rows stay level and the base holds. On the rv7-F1 plant test (two panels, every house Core dark, one feeding another's slot, the garage main stalling) the write fails at such an update and the next update books. The grid held from before the failure is booked with the rest: 500 Wh where the main imported 340 Wh over the windows booked. That is within the 510 Wh Grid Import (Home) counted since the last booking, a count that takes in the failed update's import. The run without the failure booked 510 Wh. Nothing is dropped and no line is logged. The per-update rule books the same there, and so did v1.216.3. The test holds dark grid while Grid Import (Home) pauses and the energy bridge books, as when a second panel's main stalls.
- **What it costs.** After a failed write the counter can book less than the grid the packs took. Where the main has a reading, it never books more than Grid Import (Home) counted since the last booking. That is not a bound on the main's import over the windows booked: after a failed write, another Core's intake can be counted as grid within it (above). On the plant tests:
  - rv5-docs-1's first case: 283.3 Wh where the packs took 500 Wh from the grid; v1.216.3 booked 533.3 Wh.
  - rv4-cap-1's first case with a failed write: 0 Wh where they took 750 Wh; v1.216.3 booked 750 Wh, above the 625 Wh Grid Import (Home) counted since the last booking.
  - Two failed writes: 733.3 Wh, where the slots' grid before the check was 1,050 Wh; v1.216.3 booked all of it, above the 1,016.7 Wh Grid Import (Home) counted for the windows booked.
- **The log and the debug page.** A new line says when an update drops held grid, and gives its energy. Grid left held across an older release, or whose records cannot be read at start, can be lost without it. The line logged when the check's records cannot be read at start now names the new rule. On the debug page each panel's `importWh` is always a figure; before, it was null where not known. A new field, `droppedGridWh`, gives the held grid that update's check leaves out. Nothing is dropped at an update whose write fails.
- **What does not change.** The check while every write succeeds, no older release runs and the clock does not step back. That covers the live path with every Core dark: with every write committed the rows stay level and the base valid, and the check is the one v1.216.3 applied. The replay below runs the split alone, not the check or the guard, so it does not show this. Also unchanged: Battery Energy from Solar, every other counter, value, alarm, plan and write, and the options. What is already booked stays.
- **Detail.** The Entities guide (the Energy counters) and chapter 7 of the reference, "Battery Energy from Grid and from Solar".

### An update with the clock behind the last write is evaluated again

- **What happened.** v1.216.3 skipped every update at or before the time of the last write. Right after an update at which the energy bridge paused, such an update can still have the bridge's window to book. Battery Energy In booked it and neither source counter did. On the plant tests 400 Wh were lost for good (6,500 Wh against 6,900 Wh).
- **The change.** As in v1.216.2, an update evaluates nothing only when it falls at the very instant of the last write, which only a test clock gives. An update behind that write is evaluated. On the rv6-ep4 plant tests it books the bridge's window in both counters (6,900 Wh against 6,900 Wh).
- **What it costs.**
  - The log: such an update can end a dark slot's condition while it goes on. The condition is logged again once the clock passes the last write.
  - Battery Energy from Grid's row steps back to the update's time, which can leave it behind Grid Import (Home)'s (the check above).
  - On the rv7-T2 plant tests, a 6-minute step back right after an update at which Grid Import (Home) paused cut 73.3 Wh of the grid held then, on a running host and the same at a crash.
- **Detail.** Chapter 7 of the reference, "Battery Energy from Grid and from Solar".

### The 1.216.3 entry, corrected

The ## 1.216.3 entry below is corrected in place:

- **Outlets, the figures.** Outlets on the battery before a charge started booked 625 Wh against 775 Wh with the outlets off. The old text gave 500 Wh where the packs took 675 Wh; those are the merged update's figures, and 675 Wh was the run with the outlets off, not what the packs took.
- **Outlets, a Core with no reading of its own.** Only what its outlets draw from the slot's intake is counted in Battery Energy In and split with it. What its battery feeds them is counted in no counter. The Entities guide and chapter 7 are corrected the same way.
- **The log lines.**
  - Five cases are listed, not four: the fifth is an episode no update can close, such as a removed panel's.
  - The second case is fixed except after a crash that followed a failed write. Then a condition still under way is logged again, and one that ended at the failed update has no end line. The Entities guide and chapter 7 now say so too.
  - The fourth case's change also left the bridge's window unbooked in both counters, right after an update at which the bridge paused.
  - "What does not change" no longer says no case miscounted. The third case's windows were lost before, and are now booked. No case over-counted.
- **Verification.**
  - The cases are named by their review id.
  - The entry no longer gives a reason for not holding the rest of the update to the import since Grid Import (Home)'s watermark. The reason it gave was wrong: with the bridge paused at the failed update, the rest's span starts before that watermark.

### Verification

7,733 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

**The check (rv6).**
- `recorderBatterySources.test.ts` gains five tests. Each fails on v1.216.3, which booked the figure in brackets:
  - rv4-cap-1's first case with a failed write: 0 Wh, the held window dropped and said once (750 Wh);
  - the same with a paused update after the failed write: 66.7 Wh (750 Wh);
  - two dark slots held with different starts: 283.3 Wh, both held windows dropped (666.7 Wh);
  - two failed writes: 733.3 Wh, within the 1,016.7 Wh counted (1,050 Wh);
  - no valid base: 733.3 Wh (1,050 Wh).
- Four earlier tests now assert the new figures, each held to the import Grid Import (Home) counted at the booking update:
  - the two cases of rv5-docs-1: 283.3 Wh and 566.7 Wh, against 533.3 Wh and 816.7 Wh;
  - the energy bridge paused at the failed update: 450 Wh, against 733.3 Wh. That is 283.3 Wh for the house, the import counted at the booking update, and 166.7 Wh for the garage's dark slot, on a panel without a main, booked without the check;
  - two failed writes after a lagging window, then a paused update: 1,566.7 Wh, against 1,700 Wh.

**The cases that over-counted (rv4 to rv6)**, booked against what Grid Import (Home) counted for the windows booked. Two of them, rv5-docs-1's second case and the second rv6 case, give its count since the last booking instead. There it counted a window booked merged with the failed one, which neither path books, so the figure is larger:
- rv4-cap-1's two cases: 591.7 against 591.7 Wh, and 1,016.7 against 1,016.7 Wh (unchanged);
- rv5-docs-1's two cases: 283.3 against 283.3 Wh, and 566.7 against 1,133.3 Wh;
- a running total never written: 0 Wh (unchanged);
- the four rv6 cases above: 0 against 33.3 Wh, 66.7 against 658.3 Wh, 283.3 against 283.3 Wh, and 733.3 against 1,016.7 Wh.

**The guard (rv6-ep4-guard-window).**
- `recorderBatterySources.test.ts` gains three tests: a 6-minute step back right after an update at which the energy bridge paused, on a running host and at a crash (6,900 Wh against 6,900 Wh). Both fail on v1.216.3, which booked 6,500 Wh. The third is a control: a 3-minute step back.
- The four tests of a clock behind the last write now assert that the update is evaluated: an end line per dark slot, and Battery Energy from Grid's row stepped back, its value unchanged. They also assert that the condition is logged again, and that Battery Energy from Grid equals Battery Energy In.
- Both guards were measured on every clock-behind case: neither over-counts. The guard of v1.216.3 under-counts 400 Wh on two of them, and this one 73.3 Wh on two: a 6-minute step back right after an update at which Grid Import (Home) paused, on a running host and at a crash. A probe measured that figure; no test of this release asserts it.

**Mutants.** `mutate-battery-sources.mjs` (119 mutants), all killed:
- 2 are retired with the code they mutated: BSRC-ci (the separate check) and BSRC-ciii (where it started);
- 5 are added: 3 for the dropped grid and its line, 2 for the import counted at the booking update;
- 2 are inverted, as the code now does what they did: BSRC-cii (the booking update's import) and BSRC-cxiv (the guard);
- 4 are re-aimed at the new code: BSRC-lix, BSRC-xlvi, BSRC-xciv and BSRC-civ;
- 1 is re-aimed at what it now changes: BSRC-lxxv. Where Grid Import (Home) advanced past the held rows that an older release left, the new rule drops them at the return anyway, so the mutant changes only the log there. The test of that return now also asserts that nothing is logged as dropped.

**Plant sweep.** All 800 runs of seeds 1 to 200 pass under both plant checks.

**Replay.** Replayed over the recorded bridge ledger from 2026-10-19 to 2026-12-12, the split of every day is unchanged: 494.76 kWh from grid and 1,274.74 kWh from solar. The replay runs the split alone, without the recorder: those are the split's figures before any check, and it covers neither the check nor the guard.

## Older releases

Earlier releases are in [CHANGELOG-ARCHIVE.md](https://github.com/tesseractAZ/power/blob/main/ecoflow_panel/CHANGELOG-ARCHIVE.md). Every version also has its own notes on the [GitHub Releases page](https://github.com/tesseractAZ/power/releases).
