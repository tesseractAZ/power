## 1.231.0

### Charging at the peak rate is noticed while the battery units are offline

The add-on warns when the batteries have been charged from the grid for ten minutes in the peak hours of the electricity plan. It took the charging power from each battery unit's own readings. With all units offline in EcoFlow's cloud, that came to 0 W, whatever was charging.

- **A unit that is offline is read at its slot on the Smart Home Panel.** So is one that EcoFlow still lists as online and that has sent nothing for five minutes. The notice names the units and their power, as before. What the slots take in counts only as far as the panel draws it from the grid: a unit that is charged by another one is not buying.
- **If the panel drops out while they charge, the notice stays, and says that it shows the last reading.** It ends when the charging is read as over, or with the peak hours. The add-on's answer to Charge Now waits in the same way.
- **A restart of the add-on in the middle of it sends no "Resolved"**, and no second notification after that.

### A battery that has left the backup pool is repeated until it is acknowledged

Since 1.230.0 faults in the equipment are repeated until somebody has seen them. One battery out of a pool of three is a warning, and was still announced only once.

- **It is in the red box and is repeated like the others**: after an hour, and then at 9 AM and 6 PM.
- **Acknowledged as a warning, it is not acknowledged as a critical alarm.** When the grid fails, the same fault becomes critical. It is then repeated again, from an hour later, until it is acknowledged as that. Every outage counts anew, unless the grid was back for half an hour or less.

### No "All clear" over a battery that has stopped reporting

In 1.230.0 an offline battery unit became an advisory. If a unit went offline in the middle of a critical alarm of its own, such as overheated cells, the alarm left the list with it, and some minutes later the speakers said "All clear. All stations report normal." Now they stay silent, also where the add-on is restarted in between, and the all-clear of the next alarm is said as ever. An error code that had not been read as cleared was treated in this way already.

### Corrections

- **Refresh cloud sends the reserve that was set last.** The button sent the panel its backup reserve again as it was last read, and that could be the raised one of a charge: during the charge, or long after it, when the panel had stopped reporting. The batteries would then have charged to it at whatever rate applied.
  - **What is sent now:** While a charge holds the reserve, nothing is sent now. Otherwise the last known value goes out: what the panel reported last, or what Power ordered after that, such as a reserve set in Power or the one that a charge puts back. Both are remembered over a restart.
  - **In the dialog:** The dialog names the value, and says that a reserve changed in the EcoFlow app since the panel last reported is set back.
- **The reminders follow Alert Settings.** An alarm whose priority is switched off there is not repeated either.
- **A new warning waits for the end of the quiet hours, also where critical alarms may break them.** With Critical Alarms Break Quiet Hours on, one that came in the evening was spoken inside the quiet hours, until midnight.
- **A reminder is not noted as sent to the phone when no phone is set up.** One that is set up while the reminder is due gets it.
- **The night-charge card stays on the Strategy tab while the panel is offline.** It was hidden then, and with it the Cancel button of a charge that was armed or under way.
- **Poll Health shows a failed poll.** When a whole poll of EcoFlow's cloud failed, the sensor and `/api/health` kept the result of the one before, as a rule "ok". They now show `poll-failed`.

## 1.230.1

### A fault that only the EcoFlow app explains is explained here too

EcoFlow's public code list leaves out faults that its app does explain. An alert on such a code said that only EcoFlow's support could tell what it means.

- **Error code 63 of a battery unit has a name.** The EcoFlow app shows it as 1063, "internal software communication error". The alert, its notification and the red box on the page now give that number, the name and the app's advice: force the unit to shut down, then switch it on again, and contact customer service if the fault stays. They add how EcoFlow's guide switches a unit off and on: its main power button, held for 2 to 3 seconds and then for 1 second. The speakers say the name and the app's number.
- **For a code that is not explained here**, the alert points to the EcoFlow app as well as to EcoFlow's support.
- **On the panel's card, "SHP2 errors" is now "Error code".** It is the code that the battery unit in that slot reports, not a number of errors.

### The red box gives the true start of a fault

- **A start that was lost at an update is put right.** For an error code that had stood for days, v1.230.0 gave the time of its own first start as the time at which the fault began. The red box and the reminders now take it from the recorded readings of that code.

### Without readings, the add-on reconnects again after 15 minutes instead of an hour

- **Further reconnects while the alarm stands.** When the readings of the panel stop, the add-on renews its connection to EcoFlow's cloud and raises the alarm if that does not help, or at once if the last renewal was less than 15 minutes ago. The next try came an hour after the last one. There are now up to three more in 24 hours, 15 minutes apart, while the alarm stands and EcoFlow's cloud answers. They are made beside the hourly ones and take nothing from their limit of six a day.

## 1.230.0

### A fault in the equipment is repeated until somebody has seen it

An error code from a battery unit was announced and pushed once, when it came. With nobody near a speaker at that moment, it then stood for days on a list. The announcement asked to acknowledge it at the console, and the console had no button for that.

- **A red box at the top of every tab** shows each critical alarm and each fault in the equipment that nobody has acknowledged: what it is, since when, and an **Acknowledge** button. Once acknowledged, it is one quiet line for as long as the fault stands. Acknowledging mutes nothing and ends no alarm.
- **Faults in the equipment are repeated on the speakers and on the phone**: an hour after they are first seen, if that is between 7 AM and 10 PM, and then at 9 AM and 6 PM, until they are acknowledged or over. These are the error codes of a battery unit, a slot or a solar input, a battery that has left the backup pool or lost its hardware link, faults of cells and packs, and critical temperatures. One that already stands when this version starts counts as first seen then.
- **An error code is explained.** The alert says that the battery unit itself reports it, and what EcoFlow's public code list says of it, or that the list does not have it.

### The speakers name the alarm that has just come

- **A new critical alarm is announced in its own words.** When one came while another stood, the alarm sounded and the speakers could read out the older one.
- **Every other new alarm is said once, too.** A warning that came while another alarm stood, such as a storm watch, was pushed and never said; so was a critical alarm that came in the quiet hours. Both are now announced after they have stood for some minutes. They wait for the end of the quiet hours, and warnings at least until 7 AM.

### A battery unit that is offline is an advisory

The Smart Home Panel reads the charge, power, temperature and error code of each battery itself. A Delta Pro Ultra that has lost its own connection to EcoFlow's cloud is therefore only shown on the Alerts tab; it is no longer spoken or pushed. It stays a warning where the panel reads its slot as not connected, and in a system without a panel. The panel itself going offline is announced as before.

### A library update

- **`glob`, which the web server uses to list the page's files, is 15.0.21.** The four security notices about 14.0.7 concern its `ignore` option, which nothing in this add-on sets.

## 1.229.3

This release brings what is described under 1.229.2. That version was never published: on the build machine, one of its new tests placed an announcement in the wrong minute. The clock that these tests run on did not wait for a file to be closed; now it does. The add-on itself is the same.

## 1.229.2

### A short drop of the panel's connection is no longer announced

While the EcoFlow cloud lists the panel offline, its alarms cannot be checked. When that lasted only seconds and fell on one of the add-on's checks, the speakers announced a warning and then announced every critical alarm of the panel again, as if it were new. The warning could even be read out in the words of another device that had been offline for months. Phone notifications were not affected.

- **A critical alarm that is only out of sight is not announced again.** For the speakers it stands for up to five minutes after it was last read. If the panel stays away, "Alarm system is blind" is announced, as before.
- **"Device offline" is spoken after one minute**, as its phone notification is sent.
- **A warning that has stood for more than a day is no longer read out as news.** Any newer warning is named first. When a critical alarm ends and only such old warnings are left, the speakers say "The critical alarm has cleared. Earlier warnings remain active." If nothing has shown that the alarm is over, they stay silent.

The cards, the alert history and the notifications are unchanged.

## 1.229.1

### The evening notice names only a charge that will come

With `ARB_COST_WINDOW` on `super_off_peak` and `ARB_OUTAGE_CUSHION_HOURS` at 0, each evening gives up the night's charge for the 10 AM–3 PM window of the next day. A Saturday evening plans further ahead: it armed and announced a charge for Monday from midnight, and Sunday evening then replaced it with Monday's daytime charge.

- **Such an evening now arms nothing and says so.** The notice names the next super off-peak window and the evening that decides on it. The card and the Home Assistant entities show no charge for that night, the card with the reason, and nothing is spoken. The Sunday before a Monday holiday is treated the same way.
- **An outage cushion is no longer called covered when none is set.** The notice of an overnight charge said "the pack already covers the outage cushion" with the hours at 0 too. It now says that nothing above the reserve is held for an outage.
- **The low point of the projection is named by its day.** Before a weekend or a holiday it can fall two or three days ahead, and the notice called it "tomorrow's low". This applies with any number of hours.

When and how much is charged stays the same: Sunday evening replaced the announced charge before, too.

### A library update

- **`minimatch`, used by the library that serves the web page, is 11.0.26.** A pattern made for the purpose could keep the older version busy. The add-on gives it one fixed pattern, at the start, so nobody could reach this from outside.

## 1.229.0

### With no outage margin set, the cost charge always waits for the lowest rate

With `ARB_COST_WINDOW` on `super_off_peak`, an evening moved the charge to the next day only when the battery would have carried an outage until 11 PM of that day with nothing charged. A battery slightly too low for that was charged overnight at the higher rate.

- **`ARB_OUTAGE_CUSHION_HOURS` at 0 now means that here too: nothing above the backup reserve is kept for an outage.** Every evening before a day with a super off-peak window then waits for it, Sunday evenings included. The other conditions stay: confirmed rates, a panel read lately, a charge measured in the last 21 days, and the rest.
- **What it costs is said.** The evening notice and the card state that nothing above the reserve is held for an outage. If the grid is lost before the daytime charge, the house runs on what the battery holds at that moment.
- **The warning that a night has run short of outage backup is not sent then**, since none was asked for. The low-battery alarms are unchanged.

With any other number of hours, 4 as shipped, nothing changes.

## 1.228.1

### A charge the panel never took is no longer shown as done

The EcoFlow cloud can accept an order for the backup reserve that the panel then does not carry out, as on 2026-08-16. The add-on repeats such an order twice and sends a notification when the panel still does not follow. But the card went on reading "Reserve raised to 50%", and the morning summary said the reserve had been raised or held and called the charge completed. Only a night with an outage line above 50 % told it as it was.

- **The card says "raised" only once the panel reads the new reserve back.** Until then it says "Reserve write to 50% has not read back". This holds for the first minute or so of every charge as well, and by night as by day.
- **The summary of such a charge is titled "reserve write never read back",** and its text no longer says raised, held or completed, or gives an expected purchase. If the battery also closed under the level announced, the title names that, as before.
- **"Completed — reserve restored" on the card waits for the panel too.** Until the panel reads the old reserve back it says that the restore was sent.

What is charged, and when, is unchanged.

## 1.228.0

### The cost charge can run in the daytime, where the lowest rate is

On the APS R-EV plan the lowest rate of the winter is from 10 AM to 3 PM on weekdays, and not at night. Since 1.189.0 the add-on has worked out a charge in those hours on the evenings before such a day, and recorded it without making it.

**What it needs:** The new option **Cost Charge Window** (`ARB_COST_WINDOW`), set to `super_off_peak`, makes it. It needs the objective `cost` with a level above 50 %, the night-charge mode `supervised` or `auto`, and confirmed rates.

**As shipped:** **The option is unset as shipped: every charge then stays in the overnight window.** What this version changes for those is listed further down.

- **One charge an evening, never two.** On an evening when the battery would carry an outage until 11 PM of the next day with nothing charged, the evening plan arms that day's charge from 10 AM to 3 PM in place of tonight's.
  - **On any other evening** before such a day tonight's charge is planned as before, and the evening notice gives the reason in one more sentence: "No daytime charge is planned for Tuesday: …".
  - **No such window next day:** On a Friday, on a Saturday, on the evening before a holiday of the plan and in summer there is no such window the next day, and nothing is said.
- **It is announced the evening before, at the usual time,** by notification and on the speakers, with the hours, the level, the expected purchase, and that nothing is charged tonight. The notification also gives the lowest level the battery would come to if the grid were lost overnight. A charge that could not be announced is not made.
- **It uses the same writes as the night's charge, with the same confirmation, repeats and warnings.** At 10 AM the backup reserve is raised to at most 50 %. Charge Now is switched on just in time to reach the level by 3 PM, and off when it is reached; the panel's own limit for it is lowered to the level as well, or to 80 %, the lowest it takes. At 3 PM all of it is set back, an hour before the expensive hours begin.
- **A night left without a charge is watched.** Until it ends at 5 AM the plan is worked out again every half hour.
  - **The notification and its card**
    - If the battery has fallen further than the evening expected, after a car charge for example, and would no longer carry an outage until 11 PM of the next day, one notification says so, and what can still be done by hand.
    - One that does not get through is sent again with the next of those plans. Its card is taken down when a later plan finds the battery sufficient again, and otherwise when the night is over.
  - **Car charges:** A car that is still charging is counted with what it usually still takes, and with a large charge where no later plan of the night would see one. No second charge is armed.
- **It can be stopped at any time.** Cancel on the card works from the announcement to the end of the charge. By day somebody may be standing at the EcoFlow app instead: with the reserve set back there to its value from before the charge, the add-on ends the charge within about ten minutes, switches Charge Now off, and says so in one notification. A lost grid ends it at once, as at night. Taking the option away, or setting the mode to `advisory`, withdraws a charge that has not begun; switching night charging off also ends one that has.
- **The notification after it says how it ended:** the level at the close beside the one announced, and, already in the title, a close more than a point under that level or a Charge Now that did not run.
- **The card and Home Assistant show what is planned.** The card names the charge by its day and hours, and says first that tonight has none, with the lowest level to be expected if the grid is lost. `ecoflow_midday_charge_recommended` is on from the evening that armed the charge until it has ended, is cancelled or cannot run any more; `ecoflow_charge_tonight` is off for that night. The attribute `basis` of the mid-day sensors reads `live` for a charge that is armed and `shadow` for one that is only worked out.

All conditions are listed in chapter 15 of the reference, under "The daytime charge in place of tonight's".

### For every charge

- **A restore that the panel does not carry out is sent on.** When EcoFlow's cloud accepts the order and the panel keeps the raised reserve, the order goes again every quarter of an hour, for up to a day after the window's end.
  - **Earlier repeats and the alarms:** Until now it was sent three times within ten minutes, the alarm went out, and no order followed it. The alarms are the ones there were.
  - **During and after that day:** A restore that works later in that day takes their cards down, and no further message says so. When that day is over and the panel still shows the raised reserve, or cannot be read, one notification says that nothing more is sent, and what to set by hand. If nobody can be reached then, it is tried again for another day.
  - **A panel that was not read:** With a panel that could not be read from the window's end on, the first two repeats are still to come: they go out once it can be read again, also after that day, and the alarm that follows them says that nothing more is sent.
  - **A reserve set by hand:** During the day of repeats, a reserve that somebody sets to exactly the raised value cannot be told from it and is set back, unless another value of theirs had stood for five minutes before. Any other value is left alone, but for one set in the last minute and a half before an order goes out: that one can still be written over, once.
  - **Slow or silent cloud:** While EcoFlow's cloud does not answer, those orders wait; where its answers are always older than that, they go every half hour.
  - **Set through the add-on:** One set through the add-on is the one that is restored from then on; in the five minutes after a repeat the add-on takes none.
- **The panel's own Charge Now limit** is sent back in the same way after a charge that had lowered it, as long as the panel still shows the lowered one. After two orders it used to wait for the next night's charge. If the panel still shows the lowered one when that day is over, only the log says so.
- **A lower limit that the panel refuses** before Charge Now starts is ordered again every quarter of an hour as well. Two refusals six minutes apart cost everything the charge was to add above the reserve, with hours left before its start. As before, Charge Now does not start without the limit.
- **The reserve is not raised while the grid reads as lost.** What counts is what the panel has said of the grid in the last 25 minutes (its word on the grid does not come with every answer), or a presence sensor, where one is set up. If the grid is reported back within half an hour of the window's opening, the charge still starts; if not, there is none, and a notification says so. Until now the reserve was raised, set back five minutes later, and the charge was over.
- **The evening plan waits for a restore accepted less than five minutes before it.** A new charge armed in those minutes could take the place of the record that holds the reserve to go back to.

### Known limits

- **No daytime charge has run on a real panel yet.** The sequence was run in a simulation of the house, with the add-on's own code. Two things are not on record from the panel: whether a Core takes in its solar in full while the grid charges it, and what Charge Now does by itself over a loss of the grid. The add-on switches Charge Now off as soon as the panel reports that the grid is gone.
- An evening on which the battery needs a charge for an outage keeps its overnight charge, the part for the cost included. On the reference installation that is mostly the evening of a Sunday, after two days without a cheap window.
- The plan of the evening is not checked again in the morning. A sunnier or a cloudier day than forecast moves the start of Charge Now, and the level stays.
- From 10 AM the reserve stands at up to 50 %. With the battery above it the house runs on the battery; at or under it the house runs on the grid, and the raised reserve itself charges the battery to just under 50 %. After that the panel gives the house back to the battery only some twenty points above the reserve.
- With the panel or EcoFlow's cloud not answering at 10 AM, the charge starts when they do, up to half an hour late, or not at all; the notification then gives the reason. The night's charge that it replaced is not made up for.
- Charge Now switched off by hand during the charge stays off, once the panel has reported it on. The reserve stands until 3 PM then, unless the charge is cancelled or the reserve is set back as well.
- In its first minutes, before the panel has reported the add-on's own change back, a reserve or a Charge Now set by hand is not recognised as somebody's: the reserve set back is raised again, another value goes to the earlier reserve at 3 PM, and Charge Now is switched on again. Cancel works throughout.
- During a daytime charge a lost grid that the panel does not report is told later than at night: the alarms of a battery at its reserve begin a point and a half under the raised reserve, and not a point and a half above it. Down to the raised reserve the battery carries the house by design; between that level and the alarm such a loss goes unnoticed. A loss that the panel reports counts at once.
- With the battery at or under the raised reserve, and EcoFlow's cloud repeating an old answer for more than four minutes, the critical alarm of a battery at its reserve can go out, as it can during a night's charge.
- On a night left without a charge, the level projected while a car charges, and for up to three hours after that, comes out too low: the forecast of the next four hours follows the load of the last three. The notification that the battery has run short can then go out although it has not. Its card goes with a later plan, or when the night is over.
- A car charge predicted between 10 AM and 3 PM is not counted when the start of Charge Now is timed. The charge can then end under the level announced.

### Verification

10,217 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- With the new option unset, 1.227.0 and this version were run side by side over 500 random nights, with restarts, long outages, refused and lost orders, a panel that cannot be read, a lost grid and a reserve set by hand. 480 are the same in every write, message and record. In the others the difference is one of the changes for every charge listed above.
- An update from 1.227.0 in the middle of a night was run at thirteen moments, from the evening's announcement to noon of the next day, and the way back at six: the version that starts takes over the charge the other one had begun.
- Whole evenings, nights and days run through the add-on's own code on a made-up panel, cloud, phone and set of speakers are in the tests. 242 deliberate faults in the new rules are each caught by a test.

## 1.227.0

Corrections around a reserve that the night charge has raised, or did not get to raise, and two for the alert history. They were found while preparing a charge in the daytime super off-peak hours; each of them is there with the overnight charge as well.

### The night charge

- **A reserve that the night charge raised is set back when night charging is switched off.**
  - **Before this version:** What restores the reserve ran only while `NIGHT_CHARGE_ADVISOR_ENABLED` was on, and changing that option restarts the add-on. Switched off during a charge, it left the raised reserve in the panel: the house stayed on the grid, in the expensive hours too, until somebody lowered it by hand.
  - **When the option goes off**
    - The charge now ends with the option. The force charge goes off, and the reserve goes back to its value from before the raise, with the same confirmation, repeats and warnings as at the end of any other charge.
    - The panel's own limit for Charge Now, which a charge lowers while it lasts, goes back too: it used to stay at 80 to 90 %, and a Charge Now started by hand stopped there.
  - **When it is on again:** Switched on again before that is done, the charge stays ended, and the reserve goes back at the end of its window at the latest. A charge that has not raised anything yet goes on instead, if the option is on again within half an hour of the start of its window.
  - **What is left alone**
    - Only the charge's own values are taken back: a reserve or a limit that somebody has set to another value stays as it is. Nothing is raised with the option off.
    - With it off, a charge whose window ended more than a day ago is left alone, because the record does not say who has set the values since, and it no longer counts for the alarms and the runway either.
- **A restore that comes late does not write over a reserve that somebody has set.** At the end of a charge the reserve goes back, unless a value set by hand has stood for five minutes by then.
  - **Values set more recently:** A more recent one is overwritten, and that held as well for a restore that EcoFlow's cloud had refused before, or that came after the end of the window because the add-on had not been running, however long the value had stood.
  - **A late restore now:** Such a restore now waits while the panel reads a value that is neither the raise nor the one to be restored, and is given up once that value has stood for five minutes. A notification says so, and the warnings about the restore are taken down in Home Assistant.
- **A restore that the panel does not carry out is sent again at the end of the window.** After a cancel in the middle of the night it was sent three times within ten minutes and then no more, and the raise stood into the expensive hours. It is now sent three more times from the end of the window. When the reserve is back after all, the critical cards about it are taken down in Home Assistant, where they used to stay until somebody dismissed them.
- **A reserve set by hand in the last minutes before the end of a charge is not said to be left as it is.** The restore goes over such a value, as before, but a minute later a notification could say that the add-on leaves it alone.
- **An add-on that starts around the time of the evening's plan finishes the night before first.** Where it had been down since the last charge, the plan was made while the raised reserve was still to be set back, and nothing was armed for that night. The plan now waits until the reserve is back, for ten minutes from the start at most.
- **A charge that did not start is reported on every night.**
  - **On an ordinary overnight charge:** Where the reserve was not raised within half an hour of the window's start, or the cloud confirmed none of the attempts, an ordinary overnight charge said nothing, and its card read "write armed" until the morning, over the energy that the plan expected. One notification now gives the reason, and the card says that the charge did not start.
  - **Line nights and reasons:** On nights with a force charge for the outage line it has been so since 1.200.0. A panel that could not be read is named as the reason; so far the text said that the pool's reading was incoherent. Where the reserve already stood at or above the value of the charge, the text says that there was nothing to raise.
  - **When the card goes:** The card about it in Home Assistant is taken down when the charge starts after all, when it is cancelled or night charging is switched off, and with the next evening at the latest.
- **A raise whose confirmation was lost is the add-on's own from the first reading that shows it.** For up to a minute after that reading it counted as a reserve that somebody had set, and an alarm evaluated in between was measured against it.
- **A raise that never reached the panel is over with its night.** Its record stands until the next charge is planned, over a weekend for one. A reserve that somebody set to the same value in that time was taken for the raise, and set back.
- **A restore whose confirmation was lost is over as soon as the panel reads it.** Only the word of EcoFlow's cloud counted. Where the panel had carried the restore out and that word did not come, the restore was sent again every few minutes, and at the third time the speakers and a notification said that the reserve was stuck at the raised value. The reading has to come from after the first attempt; an older one that is shown again confirms nothing. A restore that the panel did not take is repeated and reported as before.

### Forecast and plan while the reserve is raised

- **The day forecast and its alerts, the dispatch plan, the recommendation and the lighting posture measure the pool against the reserve that is kept for an outage, not against the raise.**
  - **Before, during a charge:** For the hours of a charge the forecast card read "Reserve floor 50%" and "Tight" beside a runway card that keeps 16 %, and "Projected battery dip below reserve" could be raised for a pool that was going to stay at 40. With the pool itself under the raise it was the other way round: the notice that it is going to reach the real reserve did not come.
  - **The label on the card:** The figure on the card is now labelled "kept for an outage".

### The alert history

- **A row says when an alert reached its highest level, and in what words.** A row has the highest level of the episode and the words of its first reading. An alert that began as a notice and became critical stood there as a critical with the words of the notice. The time and the words of the first reading at the highest level now stand under them.
- **An alert that became critical is listed under "Critical + High".** The row carried the priority of its first reading, and where that was lower the alert was left out there.

### Libraries

- **The WebSocket library is 8.23.4, the MQTT library 5.18.1.** The first closes two faults with which anybody who reaches the port of the add-on could keep it busy: a compressed message over the size limit was unpacked to its end although it is refused, and a message in very many small pieces took far longer than its length.

### Known limits

- With night charging switched off during a charge, the reserve is set back within about two minutes of the restart, or five minutes after the raise if that is later, provided that the panel can be read and EcoFlow's cloud takes the change.
  - **When it is tried again:** Where the cloud refuses the change or the panel cannot be read, it is tried again until a day after the end of the window; where the cloud takes it and the panel does not carry it out, twice more, and three times from the end of the window.
  - **Messages, and a stopped add-on:** The messages about a restore that does not take go out as at the end of any other charge, and after that day one more says that nothing more is written. An add-on that is stopped sets nothing back until it runs again.
- A reserve that is set by hand in the last minute before a restore can still be overwritten, because the panel's answer does not show it yet. With night charging on it is as before: the restore at a cancel, at a power cut or at the end of the window also goes over a value that has not stood for five minutes yet, and over any value while the panel cannot be read, or if a stop of the add-on had held it up and the window is still open.
- The panel's own limit for Charge Now is put back with two attempts, a few minutes apart. Where the panel takes neither, it stays at the value of the charge until the end of the next charge, when the add-on tries again; only the log says so. With night charging switched off it is sent every quarter of an hour instead, up to a day after the end of the window; a limit that is left from the charge before that one is then taken for one set by hand, and stays.
- The notification about a charge that did not start comes half an hour after the start of the window, so in the night, like the others about a charge. It is sent once: a phone that cannot be reached at that time does not get it later. With the add-on down at that time it follows when it runs again, up to a day after the end of the window, unless the next evening's plan has been made by then.
- A row of the alert history has the times of the whole episode, but its level and its words are those since the last start of the add-on, as before. Rows from before this version stay as they are.

### Verification

10,054 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- 1.226.0 and this version were run side by side over 480 random nights of the night charge, with restarts, refused and lost orders, a panel that cannot be read, a lost grid and a reserve set by hand. 473 are the same in every write, message and record. In the other seven the panel ends the night in the same state, and the messages differ: in two, 1.226.0 announced a stuck reserve that the panel had already set back, and in five it did not say that the charge had not started.
- Whole nights run through the add-on's own code on a made-up panel, cloud, phone and set of speakers are in the tests now, among them each of the faults above. 147 deliberate faults in the new rules are each caught by a test.

## Older releases

Earlier releases are in [CHANGELOG-ARCHIVE.md](https://github.com/tesseractAZ/power/blob/main/ecoflow_panel/CHANGELOG-ARCHIVE.md). Every version also has its own notes on the [GitHub Releases page](https://github.com/tesseractAZ/power/releases).
