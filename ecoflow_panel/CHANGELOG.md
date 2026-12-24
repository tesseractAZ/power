## 1.220.3

### What "Reserve alarm blind" says of the charge-level alarm

- **"Reserve alarm blind" names the figure the audible charge-level alarm is reading.** The add-on keeps a panel's last battery percent while the panel is listed offline, and the alarm ladder goes on reading that kept figure: with the panel dark at 40 % and the Cores at 18 %, no rung sounds. The alert said "The SoC alarm ladder is running on the Core-fleet fallback (mean 18% across reporting Cores)" all the while. That is true only when the panel sends no percent at all. The alert now says "The SoC alarm ladder is reading the panel's last pool figure (40%), which is not live, so it is not following the pool", and gives the average of the Cores listed online beside it as a reading of the pool, or "No home Core is reporting either". With no Core online it used to call the ladder "fully dark" while the ladder still held the kept figure. A second panel's alert follows the same rule. The earlier sentences stay where they are true: when the panel answers without a battery percent, and after a restart until the panel has been read.
- **The alarm itself is unchanged.** A change that made the ladder read the Cores' average ten minutes into a panel outage was built for this release and withdrawn after review. With the Cores reporting it could lose the critical announcement at a grid drop, speak one on a Core's stale percent, or skip a rung after a restart, none of which 1.220.2 does. It is left for a release of its own.

### Alerts around a restart

- **A rise to critical whose push failed is pushed on its own after a restart.** For an alert already pushed at a lower level, a restart with the morning digest still due had the digest list the rise as a night hold, and the critical was never pushed. The failed rise is now kept on file as a push still to make. A digest that goes out first lists it with the note "(its own push failed)", and its own push still follows.
- **An alert that was muted when the add-on stopped is announced when its mute ends after the restart.** It was taken as already announced and never pushed. The commonest case is "Device offline" caught by a restart inside its three-minute onset hold: it is now pushed about 20 seconds after the start. The standing warnings of a Core that is off the panel are not pushed after each restart: such an alert waits, for at most ten minutes, until the panel's list of Cores has been read.
- **After a restart in quiet hours, an alert that ended while the add-on was down and returns the same night is a new alert:** it is in the morning digest, or pushed where critical alerts break quiet hours. It used to continue its earlier card without a word.
- **"Reserve alarm blind" is not ended by a reading from before the restart.** The first panel reading after a restart counted as new, so a reading the cloud repeated from before the outage ended the alarm with "Resolved". The first reading is now compared with the one saved before the restart, and the alarm's card stays open while the panel has only repeated it. The card also stays open while the panel answers without a battery percent: that is the alarm's own condition, and "Resolved" was pushed ten minutes after such a restart, five minutes before the alarm was pushed again as new (also on 1.220.2).

### Sends, retries and the digest

- A push that fails, and whose alert then drops below the push level, is still tried again after a restart. It was left to the next digest.
- After a restart, a push that failed before it is tried at the start and, if that fails, again after 20 seconds. It was 40 seconds, and 20 only for a rise that the earlier versions did not keep on file.
- A critical push that fails is tried again every 60 seconds. It could be 80 seconds, because a try that came due just after an evaluation waited for the next one.
- A "Resolved" or "Ended" message that fails to send is tried again after 20 seconds and then at doubling waits up to 10 minutes, with one log line per try. It was tried, and logged, every 20 seconds. After a long outage of the notification service such a message can arrive up to ten minutes after the service is back. It is always tried at the last evaluation before quiet hours, so a wait does not carry it over the night.
- The morning digest lists alerts whose own push failed under a heading of their own, "Alerts whose own push failed:". They stood under "Held during overnight quiet hours", also when the push had failed by day.
- A Core-out-of-pool alarm whose rise failed to push, and which then eased back to the level already pushed, is reported by its digest line like any other alert. It kept the mark of a failed push and was listed the next morning as ended overnight.

### Ends that say only what was read

- An energy-source error whose "Resolved" was still owed when its slot reported a fault again and then stopped being read is closed after 30 minutes with "Ended: Energy source error no longer read". Its card stayed open for good.
- After a restart, a "connected, no hardware link" warning whose slot stays unlisted for six hours is closed with "Ended: Source link issue", which says that the link is not read. It was dropped, and its card stayed on the phone.
- A "Resolved" sent hours after a restart, once its alert could be judged, says that the condition cleared "at some time since the add-on restarted" or while it was down. It said "while the add-on was restarting".
- After a restart, a delivery record that does not name its panel is judged on the house panel. It was resolved on any reading, also with the panel offline.
- On the dashboard, a standing energy-source error stays in the list through a reading that leaves its slot out. It left the list for about four minutes. An error whose readings alternated with such readings was never raised, and is now raised after three minutes of fault readings. A short error that then stops being read is forgotten after three minutes, so two short errors far apart do not add up to an alarm.

### Verification

8,597 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- Each fault was first reproduced on 1.220.2 by a test that fails there. The tests run through the real alert monitor, the real snapshot store and the real alarm ladder, on a clock the test sets.
- Both versions were fed the same 40 random days of alerts, mutes, restarts and failed sends, in the monitor's own steps. 29 days came out identical. On the other 11 every difference is one of the changes above: four alerts that were never announced after their mute ended are announced, four that returned after a quiet-hours restart are in the digest, a failed critical is tried every 60 seconds (one arrived 20 seconds earlier), and a failed "Resolved" is tried 4 to 9 times where it was tried 12 to 127 times and arrives 20 seconds to 9 minutes 20 seconds later. On one day, with a restart inside an outage of the notification service, two pushes arrived 20 seconds later: their tries after the restart start again at 20 seconds. Neither version sent a push or a "Resolved" in quiet hours. The random days drive the alert monitor only; the blind alarm and the slot clocks are covered by their own tests.
- `scripts/mutate-alert-gaps-2.mjs` (104 mutants) breaks each new rule in turn; each is killed by a named test.
- @@REVIEW@@
- Left as they are: an alert that moves between two levels while its push fails is tried at every evaluation, as before; during a panel outage the charge-level alarm goes on reading the panel's last percent and speaks no rung until the panel is read again, which the alert now says; a panel that stays listed online while its readings fail or repeat raises no "Reserve alarm blind"; after a restart "Reserve alarm blind" is off the list for 15 minutes and returns counted from the restart; the notice that closes the card of an alert unread for six hours after a restart, when its send fails within two minutes of 23:00, can wait until 05:00; a solar-input error whose code changes is still closed and raised again three minutes later.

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

## Older releases

Earlier releases are in [CHANGELOG-ARCHIVE.md](https://github.com/tesseractAZ/power/blob/main/ecoflow_panel/CHANGELOG-ARCHIVE.md). Every version also has its own notes on the [GitHub Releases page](https://github.com/tesseractAZ/power/releases).
