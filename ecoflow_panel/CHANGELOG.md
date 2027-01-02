## 1.231.0

### Charging at the peak rate is noticed while the battery units are offline

The add-on warns you when the grid has charged the batteries for ten minutes in the peak hours of your electricity plan. Before this version it took the charging power only from each battery unit's own readings. With all units offline in EcoFlow's cloud, that came to 0 W, whatever was charging.

- **A unit that is offline is read at its slot on the Smart Home Panel.** The same holds for a unit that EcoFlow still lists as online but that has sent nothing for five minutes. The notice names the units and their power, as before. Power into a slot counts only as far as the panel draws it from the grid: a unit that is charged by another one is not buying.
- **If the panel drops out while they charge, the notice stays** and says that it shows the last reading. It ends when a reading shows that the charging is over, or with the peak hours. The add-on's answer to Charge Now waits in the same way.
- **A restart of the add-on during such a charge sends no "Resolved"** and no second notification
  afterwards.

### A battery that has left the backup pool is repeated until it is acknowledged

Since 1.230.0 faults in the equipment are repeated until somebody has seen them. One battery missing from a pool of three is a warning, and was still announced only once.

- **This warning is now in the red box and is repeated like the others**: after an hour, and then at
  9 AM and 6 PM.
- **If it becomes critical, it needs a new acknowledgement.** When the grid fails, the same fault turns from a warning into a critical alarm. An hour later the add-on starts to repeat it again, until you acknowledge the critical alarm too. Every outage counts anew, unless the grid was back for half an hour or less.

### No "All clear" over a battery that has stopped reporting

In 1.230.0 an offline battery unit became an advisory. If a unit went offline during a critical alarm of its own, such as overheated cells, that alarm left the list too. Some minutes later the speakers said "All clear. All stations report normal."

Now the speakers stay silent in that case, even if the add-on restarts in between. The all-clear of the next alarm is spoken as usual. An error code that had not been read as cleared was already treated this way.

### Corrections

- **Refresh cloud sends the reserve that was set last.** The button used to send the panel the backup reserve that was last read. That could be the raised reserve of a charge, during the charge or long after it, when the panel had stopped reporting. The batteries would then have charged to it at whatever rate applied.
  - **What is sent now:** While a charge holds the reserve, the button sends none. Otherwise it sends the last known value: what the panel reported last, or what the add-on ordered after that. Such an order is a reserve set in the add-on, or the one that a charge puts back. Both values are remembered over a restart.
  - **In the dialog:** The dialog names the value. It also says that a reserve changed in the EcoFlow app since the panel's last report is set back.
- **The reminders follow Alert Settings.** An alarm whose priority is switched off there is no
  longer repeated.
- **A new warning waits for the end of the quiet hours, even where critical alarms may break them.** With Critical Alarms Break Quiet Hours on, a warning that came in the evening used to be spoken inside the quiet hours, until midnight.
- **A reminder does not count as sent to the phone when no phone is set up.** A phone that is set up
  while the reminder is due gets it.
- **The night-charge card stays on the Strategy tab while the panel is offline.** It used to be hidden then, and with it the Cancel button of a charge that was armed or under way.
- **Poll Health shows a failed poll.** When a whole poll of EcoFlow's cloud failed, the sensor and `/api/health` used to keep the result of the poll before, as a rule "ok". They now show `poll-failed`.

## 1.230.1

### A fault that only the EcoFlow app explains is explained here too

EcoFlow's public code list leaves out faults that its app does explain. An alert on such a code said that only EcoFlow's support could tell what it means.

- **Error code 63 of a battery unit has a name.** The EcoFlow app shows it as 1063, "internal software communication error". The speakers say the name and the app's number. The alert, its notification and the red box on the page now give more:
  - the app's number and the name;
  - the app's advice: force the unit to shut down, then switch it on again, and contact customer service if the fault stays;
  - how EcoFlow's guide switches a unit off and on: hold its main power button for 2 to 3 seconds, and then for 1 second.
- **For a code that is not explained here**, the alert points to the EcoFlow app as well as to EcoFlow's support.
- **On the panel's card, "SHP2 errors" is now "Error code".** It is the code that the battery unit in that slot reports, not a number of errors.

### The red box gives the true start of a fault

- **A start that was lost at an update is put right.** For an error code that had stood for days, v1.230.0 gave the time of its own first start as the beginning of the fault. The red box and the reminders now take the beginning from the recorded readings of that code.

### Without readings, the add-on reconnects again after 15 minutes instead of an hour

- **The add-on reconnects more often while the alarm stands.** When the panel's readings stop, the add-on renews its connection to EcoFlow's cloud. It raises the alarm if that does not help, or at once if the last renewal was less than 15 minutes ago.
  - **Before this version** the next try came an hour after the last one.
  - **Now** there are up to three more tries in 24 hours, 15 minutes apart, while the alarm stands and EcoFlow's cloud answers. They come on top of the hourly ones and do not count towards their limit of six a day.

## 1.230.0

### A fault in the equipment is repeated until somebody has seen it

An error code from a battery unit used to be announced and pushed once, when it came. If nobody was near a speaker at that moment, it then stood on a list for days. The announcement asked you to acknowledge it at the console, and the console had no button for that.

- **A red box at the top of every tab** shows each critical alarm and each equipment fault that nobody has acknowledged. It says what the fault is and since when, and has an **Acknowledge** button. Once acknowledged, the fault is one quiet line for as long as it stands. Acknowledging mutes nothing and ends no alarm.
- **Faults in the equipment are repeated on the speakers and on the phone** until they are acknowledged or over.
  - **When:** The first reminder comes an hour after the fault is first seen, if that is between 7 AM and 10 PM. Further ones come at 9 AM and 6 PM. A fault that already stands when this version starts counts as first seen then.
  - **Which faults:** These four kinds are repeated:
    - the error codes of a battery unit, a slot or a solar input;
    - a battery that has left the backup pool or lost its hardware link;
    - faults of cells and packs;
    - critical temperatures.
- **An error code is explained.** The alert says that the battery unit itself reports the code. It adds what EcoFlow's public code list says of it, or that the code is not in the list.

### The speakers name the alarm that has just come

- **A new critical alarm is announced in its own words.** When one came while another stood, the alarm sounded, but the speakers could read out the older one.
- **Every other new alarm is spoken once, too.** A warning that came while another alarm stood, such as a storm watch, used to be pushed but never spoken. The same was true of a critical alarm that came in the quiet hours. Both are now announced after they have stood for some minutes. They wait for the end of the quiet hours, and warnings at least until 7 AM.

### A battery unit that is offline is an advisory

The Smart Home Panel itself reads the charge, power, temperature and error code of each battery. A Delta Pro Ultra that has lost its own connection to EcoFlow's cloud is therefore only shown on the Alerts tab. It is no longer spoken or pushed.

It stays a warning where the panel reads its slot as not connected, and in a system without a panel. The panel itself going offline is announced as before.

### A library update

- **`glob`, which the web server uses to list the page's files, is 15.0.21.** The four security notices about 14.0.7 concern its `ignore` option, which nothing in this add-on sets.

## 1.229.3

This release brings what is described under 1.229.2, which was never published. On the build machine, one of its new tests placed an announcement in the wrong minute, because the clock of these tests did not wait for a file to be closed. That clock now waits. The add-on itself is the same.

## 1.229.2

### A short drop of the panel's connection is no longer announced

While the EcoFlow cloud lists the panel offline, the add-on cannot check the panel's alarms. Sometimes that lasted only seconds but fell on one of the add-on's checks. The speakers then announced a warning, and after it every critical alarm of the panel again, as if it were new. The warning could even be read out in the words of another device that had been offline for months. Phone notifications were not affected.

- **A critical alarm that is only out of sight is not announced again.** For the speakers it stands for up to five minutes after it was last read. If the panel stays away, they announce "Alarm system is blind", as before.
- **"Device offline" is spoken after one minute**, when its phone notification is sent.
- **A warning that has stood for more than a day is no longer read out as news.** Any newer warning is named first. When a critical alarm ends and only such old warnings are left, the speakers say "The critical alarm has cleared. Earlier warnings remain active." If nothing has shown that the critical alarm is over, they stay silent.

The cards, the alert history and the notifications are unchanged.

## 1.229.1

### The evening notice names only a charge that will come

With `ARB_COST_WINDOW` on `super_off_peak` and `ARB_OUTAGE_CUSHION_HOURS` at 0, each evening gives up the night's charge for the 10 AM–3 PM window of the next day. A Saturday evening plans further ahead. It used to arm and announce a charge for Monday from midnight, which Sunday evening then replaced with Monday's daytime charge.

- **Such an evening now arms nothing and says so.** The notice names the next super off-peak window and the evening that decides on it. The card and the Home Assistant entities show no charge for that night, and the card gives the reason. Nothing is spoken. The Sunday before a Monday holiday is treated the same way.
- **An outage cushion is no longer called covered when none is set.** With the hours at 0, too, the notice of an overnight charge said "the pack already covers the outage cushion". It now says that nothing above the reserve is held for an outage.
- **The low point of the projection is named by its day.** Before a weekend or a holiday it can fall two or three days ahead, but the notice called it "tomorrow's low". This change applies with any number of hours.

When and how much is charged stays the same, because Sunday evening already replaced the announced
charge before.

### A library update

- **`minimatch`, used by the library that serves the web page, is 11.0.26.** A specially made pattern could keep the older version busy. The add-on gives it only one fixed pattern, at the start, so nobody could reach this from outside.

## 1.229.0

### With no outage margin set, the cost charge always waits for the lowest rate

With `ARB_COST_WINDOW` on `super_off_peak`, an evening used to move the charge to the next day only under one condition. The battery had to be able to carry an outage until 11 PM of that day with nothing charged. A battery slightly too low for that was charged overnight at the higher rate.

- **`ARB_OUTAGE_CUSHION_HOURS` at 0 now has its meaning here too: nothing above the backup reserve is kept for an outage.** Every evening before a day with a super off-peak window then waits for that window, Sunday evenings included. The other conditions stay: confirmed rates, a panel read lately, a charge measured in the last 21 days, and the rest.
- **You are told what this costs.** The evening notice and the card state that nothing above the reserve is held for an outage. If the grid is lost before the daytime charge, the house runs on what the battery holds at that moment.
- **With the hours at 0, no warning says that a night has run short of outage backup,** since none was asked for. The low-battery alarms are unchanged.

With any other number of hours, 4 as shipped, nothing changes.

## 1.228.1

### A charge the panel never took is no longer shown as done

The EcoFlow cloud can accept an order for the backup reserve that the panel then does not carry out, as on 2026-08-16. The add-on repeats such an order twice and sends a notification if the panel still does not follow.

But the card went on reading "Reserve raised to 50%". The morning summary said that the reserve had been raised or held, and called the charge completed. Only a night with an outage line above 50 % was reported correctly.

- **The card says "raised" only once the panel reads the new reserve back.** Until then it says "Reserve write to 50% has not read back". You see this in the first minute or so of every charge as well, by night and by day.
- **The summary of such a charge is titled "reserve write never read back".** Its text no longer says raised, held or completed, and gives no expected purchase. If the battery also closed under the level announced, the title names that, as before.
- **"Completed — reserve restored" on the card waits for the panel too.** Until the panel reads the old reserve back, the card says that the restore was sent.

What is charged, and when, is unchanged.

## 1.228.0

### The cost charge can run in the daytime, where the lowest rate is

On the APS R-EV plan the lowest rate of the winter is from 10 AM to 3 PM on weekdays, and not at night. Since 1.189.0 the add-on has worked out a charge in those hours on the evenings before such a day. It only recorded that charge and did not make it.

**What it needs:** The new option **Cost Charge Window** (`ARB_COST_WINDOW`), set to `super_off_peak`, makes this charge. It also needs the objective `cost` with a level above 50 %, the night-charge mode `supervised` or `auto`, and confirmed rates.

**As shipped, the option is unset: every charge then stays in the overnight window.** What this version changes for those charges is listed under "For every charge".

- **One charge an evening, never two.** On some evenings the battery would carry an outage until 11 PM of the next day with nothing charged. The evening plan then arms that day's charge from 10 AM to 3 PM in place of tonight's.
  - **On any other evening** before such a day, tonight's charge is planned as before. The evening notice gives the reason in one more sentence: "No daytime charge is planned for Tuesday: …".
  - **No such window the next day:** This is so on a Friday, on a Saturday, on the evening before a holiday of the plan, and in summer. Nothing is said then.
- **The daytime charge is announced the evening before, at the usual time,** by notification and on the speakers. Both give the hours, the level and the expected purchase, and say that nothing is charged tonight. The notification also gives the lowest level the battery would come to if the grid were lost overnight. A charge that could not be announced is not made.
- **It uses the same writes as the night's charge, with the same confirmation, repeats and warnings.**
  - **At 10 AM** the add-on raises the backup reserve to at most 50 %.
  - **Charge Now** is switched on just in time to reach the level by 3 PM, and off when the level is reached. The panel's own limit for Charge Now is lowered to the level as well, or to 80 %, the lowest it takes.
  - **At 3 PM** all of it is set back, an hour before the expensive hours begin.
- **A night left without a charge is watched.** The add-on works out the plan again every half hour until the night ends at 5 AM.
  - **If the battery runs short:** It may have fallen further than the evening expected, after a car charge for example. If it would then no longer carry an outage until 11 PM of the next day, one notification says so. It also says what you can still do by hand.
  - **If that notification does not get through,** it is sent again with the next of those plans. Its card is taken down when a later plan finds the battery sufficient again, and otherwise when the night is over.
  - **Car charges:** For a car that is still charging, the add-on counts what it usually still takes. Where no later plan of the night would see a large charge, it counts a large one. No second charge is armed.
- **You can stop it at any time.**
  - **On the card,** Cancel works from the announcement to the end of the charge.
  - **In the EcoFlow app,** set the reserve back to its value from before the charge. The add-on then ends the charge within about ten minutes, switches Charge Now off, and says so in one notification.
  - **By option:** Taking the option away, or setting the mode to `advisory`, withdraws a charge that has not begun. Switching night charging off also ends one that has.
  - **A lost grid** ends the charge at once, as at night.
- **The notification after it says how it ended.** It gives the level at the close beside the one announced. The title already names a close more than a point under that level, or a Charge Now that did not run.
- **The card and Home Assistant show what is planned.**
  - **The card** first says that tonight has no charge, with the lowest level to be expected if the grid is lost. It names the daytime charge by its day and hours.
  - `ecoflow_midday_charge_recommended` is on from the evening that armed the charge until the charge has ended, is cancelled or cannot run any more.
  - `ecoflow_charge_tonight` is off for that night.
  - **The attribute `basis`** of the mid-day sensors reads `live` for a charge that is armed and `shadow` for one that is only worked out.

All conditions are listed in chapter 15 of the reference, under "The daytime charge in place of tonight's".

### For every charge

- **A restore that the panel does not carry out is sent again for longer.** EcoFlow's cloud can accept the order while the panel keeps the raised reserve. The order then goes again every quarter of an hour, for up to a day after the window's end.
  - **Before this version** it was sent three times within ten minutes, the alarm went out, and no order followed. The alarms themselves are unchanged.
  - **During and after that day:** If a later restore works within that day, the alarm cards are taken down without a further message. The day can also end with the panel still showing the raised reserve, or not readable. One notification then says that nothing more is sent, and what to set by hand. If nobody can be reached then, the notification is tried again for another day.
  - **If the panel could not be read** from the window's end on, the first two repeats are still to come. They go out once it can be read again, even after that day. The alarm that follows them then says that nothing more is sent.
  - **A reserve set by hand** during the day of repeats is left alone, with two exceptions:
    - If you set exactly the raised value, the add-on cannot tell it from its own and sets it back. It does not do so if another value of yours had stood for five minutes before.
    - A value set in the last minute and a half before an order goes out can still be written over, once.
  - **Slow or silent cloud:** While EcoFlow's cloud does not answer, those orders wait. Where its answers are always older than a minute and a half, the orders go out every half hour.
  - **A reserve set through the add-on** is the one that is restored from then on. In the five minutes after a repeat, the add-on does not accept one.
- **The panel's own Charge Now limit** is sent back in the same way after a charge that had lowered it, as long as the panel still shows the lowered limit. Before this version, the add-on gave two orders and then waited for the next night's charge. If the panel still shows the lowered limit when that day is over, only the log says so.
- **If the panel refuses a lower limit** before Charge Now starts, the limit is also ordered again every quarter of an hour. Before this version, two refusals six minutes apart cost everything the charge was to add above the reserve, with hours left before its start. As before, Charge Now does not start without the limit.
- **The reserve is not raised while the grid reads as lost.** Before this version it was raised and set back five minutes later, and the charge was over.
  - **What counts** is what the panel has said of the grid in the last 25 minutes, because not every answer mentions the grid. Where a presence sensor is set up, that counts too.
  - **If the grid is reported back** within half an hour of the window's opening, the charge still starts. If not, there is no charge, and a notification says so.
- **The evening plan waits if a restore was accepted less than five minutes before it.** A new charge armed in those minutes could take the place of the record that holds the reserve to go back to.

### Known limits

- **No daytime charge has run on a real panel yet.** The sequence was run in a simulation of the house, with the add-on's own code. Two things are not on record from the panel:
  - whether a Core (a battery unit) takes in its solar in full while the grid charges it;
  - what Charge Now does by itself when the grid is lost. The add-on switches it off as soon as the panel reports that the grid is gone.
- On an evening when the battery needs a charge for an outage, the overnight charge stays, including the part made for the cost. On the reference installation that is mostly a Sunday evening, after two days without a cheap window.
- The evening's plan is not checked again in the morning. A sunnier or a cloudier day than forecast moves the start of Charge Now, but the level stays.
- From 10 AM the reserve stands at up to 50 %. With the battery above the reserve, the house runs on the battery. With the battery at or under it, the house runs on the grid, and the raised reserve itself charges the battery to just under 50 %. After that the panel gives the house back to the battery only some twenty points above the reserve.
- If the panel or EcoFlow's cloud does not answer at 10 AM, the charge starts when they do, up to half an hour late, or not at all. If there is none, the notification gives the reason. The night's charge that it replaced is not made up for.
- If you switch Charge Now off by hand during the charge, it stays off, provided the panel has already reported it on. The reserve then stands until 3 PM, unless the charge is cancelled or the reserve is set back as well.
- In the first minutes of the charge the panel has not yet reported the add-on's own change back. Until it has, the add-on does not recognise a reserve or a Charge Now that you set by hand as yours:
  - A reserve that you set back is raised again.
  - A reserve that you set to another value goes to the earlier reserve at 3 PM.
  - A Charge Now that you switched off is switched on again.

  Cancel works throughout.
- During a daytime charge you are told later than at night of a lost grid that the panel does not report.
  - **Why:** Down to the raised reserve the battery carries the house by design. The alarms of a battery at its reserve begin a point and a half under the raised reserve, and not a point and a half above it.
  - **The gap:** Between the raised reserve and that alarm level, a loss that the panel does not report goes unnoticed.
  - **A loss that the panel reports** counts at once.
- The critical alarm of a battery at its reserve can go out, as it can during a night's charge. This takes two things: the battery is at or under the raised reserve, and EcoFlow's cloud repeats an old answer for more than four minutes.
- On a night left without a charge, the projected level comes out too low while a car charges and for up to three hours after that. The reason is that the forecast of the next four hours follows the load of the last three. The notification that the battery has run short can then go out although it has not. Its card goes with a later plan, or when the night is over.
- The timing of Charge Now does not count a car charge predicted between 10 AM and 3 PM. The charge can then end under the level announced.

### Verification

10,217 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- With the new option unset, 1.227.0 and this version were run side by side over 500 random nights. These had restarts, long outages, refused and lost orders, a panel that cannot be read, a lost grid and a reserve set by hand. 480 nights are the same in every write, message and record. In the others the difference is one of the changes for every charge listed above.
- An update from 1.227.0 in the middle of a night was run at thirteen moments, from the evening's announcement to noon of the next day. The way back was run at six. Each time, the version that starts takes over the charge the other one had begun.
- The tests run whole evenings, nights and days through the add-on's own code, on a made-up panel, cloud, phone and set of speakers. 242 deliberate faults in the new rules are each caught by a test.

## 1.227.0

This version corrects faults around a reserve that the night charge has raised, or did not get to raise, and two in the alert history. They were found while preparing a charge in the daytime super off-peak hours. Each of them also exists with the overnight charge.

### The night charge

- **A reserve that the night charge raised is set back when night charging is switched off.**
  - **Before this version:** The reserve was restored only while `NIGHT_CHARGE_ADVISOR_ENABLED` was on, and changing that option restarts the add-on. Switching it off during a charge left the raised reserve in the panel. The house stayed on the grid, in the expensive hours too, until somebody lowered the reserve by hand.
  - **When you switch the option off,** the charge now ends with it. The force charge goes off, and the reserve goes back to its value from before the raise. Confirmation, repeats and warnings are the same as at the end of any other charge.
  - **The panel's own limit for Charge Now,** which a charge lowers while it lasts, goes back too. It used to stay at 80 to 90 %, and a Charge Now started by hand stopped there.
  - **If you switch it on again before that is done,** the charge stays ended, and the reserve goes back at the end of its window at the latest. A charge that has not raised anything yet goes on instead, if the option is on again within half an hour of the start of its window.
  - **What is left alone:** The add-on takes back only the charge's own values. A reserve or a limit that somebody has set to another value stays as it is. Nothing is raised with the option off.
  - **Old charges:** With the option off, a charge whose window ended more than a day ago is left alone, because the record does not say who has set the values since. It no longer counts for the alarms and the runway either.
- **A late restore does not write over a reserve that somebody has set.** At the end of a charge the reserve goes back, unless a value set by hand has stood for five minutes by then. A value set more recently is overwritten.
  - **Before this version** a late restore overwrote a value however long it had stood. A restore is late if EcoFlow's cloud had refused it before. It is also late if it comes after the end of the window because the add-on had not been running.
  - **Now** a late restore waits while the panel reads a value that is neither the raise nor the one to be restored. Once that value has stood for five minutes, the restore is given up. A notification says so, and the warnings about the restore are taken down in Home Assistant.
- **A restore that the panel does not carry out is sent again at the end of the window.** After a cancel in the middle of the night it used to be sent three times within ten minutes and then no more. The raise then stood into the expensive hours. Now the restore is sent three more times from the end of the window.
  - **The critical cards about it** are taken down in Home Assistant when the reserve is back after all. They used to stay until somebody dismissed them.
- **No notification wrongly says that a reserve set by hand is left as it is.** This concerns a value set in the last minutes before the end of a charge. The restore goes over such a value, as before. But a minute later a notification could say that the add-on leaves it alone.
- **An add-on that starts around the time of the evening's plan finishes the night before first.** If it had been down since the last charge, it used to make the plan while the raised reserve was still to be set back. Nothing was then armed for that night. The plan now waits until the reserve is back, for ten minutes from the start at most.
- **A charge that did not start is reported on every night.**
  - **Before this version** an ordinary overnight charge said nothing if the reserve was not raised within half an hour of the window's start, or if the cloud confirmed none of the attempts. Its card read "write armed" until the morning, over the energy that the plan expected.
  - **Now** one notification gives the reason, and the card says that the charge did not start. On nights with a force charge for the outage line it has been so since 1.200.0.
  - **The reasons:** If the panel could not be read, the text now says so. Before, it said that the pool's reading was incoherent. If the reserve already stood at or above the value of the charge, the text says that there was nothing to raise.
  - **When the card goes:** Home Assistant's card about it is taken down when the charge starts after all, when it is cancelled, or when night charging is switched off. It goes with the next evening at the latest.
- **A raise whose confirmation was lost counts as the add-on's own from the first reading that shows it.** For up to a minute after that reading it used to count as a reserve that somebody had set. An alarm evaluated in between was measured against it.
- **A raise that never reached the panel is over with its night.** Its record stands until the next charge is planned, which can take a whole weekend. If somebody set the reserve to the same value in that time, it used to be taken for the raise and set back.
- **A restore whose confirmation was lost is over as soon as the panel reads the restored reserve.**
  - **Before this version** only the word of EcoFlow's cloud counted. If the panel had carried the restore out but that word did not come, the restore was sent again every few minutes. At the third time the speakers and a notification said that the reserve was stuck at the raised value.
  - **Which reading counts:** It has to come from after the first attempt. An older one that is shown again confirms nothing.
  - **A restore that the panel did not take** is repeated and reported as before.

### Forecast and plan while the reserve is raised

- **Forecasts and plans now measure the pool against the reserve that is kept for an outage, not against the raise.** This applies to the day forecast and its alerts, the dispatch plan, the recommendation and the lighting posture.
  - **Before this version,** during a charge, the forecast card read "Reserve floor 50%" and "Tight" beside a runway card that keeps 16 %. "Projected battery dip below reserve" could be raised for a pool that was going to stay at 40. With the pool itself under the raise it was the other way round: no notice came that the pool was going to reach the real reserve.
  - **The figure on the card** is now labelled "kept for an outage".

### The alert history

- **A row says when an alert reached its highest level, and in what words.** A row has the highest level of the episode and the words of its first reading. An alert that began as a notice and became critical therefore stood there as critical with the words of the notice. The time and the words of the first reading at the highest level now stand under them.
- **An alert that became critical is listed under "Critical + High".** The row used to carry the priority of its first reading. If that was lower, the alert was left out there.

### Libraries

- **The WebSocket library is 8.23.4, the MQTT library 5.18.1.** The first closes two faults. With them, anybody who reached the port of the add-on could keep it busy:
  - A compressed message over the size limit was unpacked to its end although it is refused.
  - A message in very many small pieces took far longer than its length.

### Known limits

- If you switch night charging off during a charge, the reserve is set back within about two minutes of the restart, or five minutes after the raise if that is later. This needs a panel that can be read and a cloud that takes the change.
  - **If EcoFlow's cloud refuses the change or the panel cannot be read,** the add-on tries again until a day after the end of the window.
  - **If the cloud takes it and the panel does not carry it out,** the add-on tries twice more, and three times from the end of the window.
  - **Messages:** The messages about a restore that does not take go out as at the end of any other charge. After that day one more says that nothing more is written.
  - **A stopped add-on** sets nothing back until it runs again.
- A reserve that you set by hand in the last minute before a restore can still be overwritten, because the panel's answer does not show it yet. With night charging on, two more cases are as before. They concern the restore at a cancel, at a power cut or at the end of the window:
  - It also goes over a value that has not stood for five minutes yet.
  - It goes over any value while the panel cannot be read, or if a stop of the add-on had held the restore up and the window is still open.
- The panel's own limit for Charge Now is put back with two attempts, a few minutes apart. If the panel takes neither, the limit stays at the value of the charge until the end of the next charge, when the add-on tries again. Only the log says so.
  - **With night charging switched off,** it is sent every quarter of an hour instead, up to a day after the end of the window. A limit that is left from the charge before that one is then taken for one set by hand, and stays.
- The notification about a charge that did not start comes half an hour after the start of the window, so in the night, like the others about a charge. It is sent once: a phone that cannot be reached at that time does not get it later. If the add-on is down at that time, the notification follows when it runs again, up to a day after the end of the window. It does not follow if the next evening's plan has been made by then.
- A row of the alert history has the times of the whole episode. Its level and its words are only those since the last start of the add-on, as before. Rows from before this version stay as they are.

### Verification

10,054 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- 1.226.0 and this version were run side by side over 480 random nights of the night charge. These had restarts, refused and lost orders, a panel that cannot be read, a lost grid and a reserve set by hand. 473 nights are the same in every write, message and record.
  - **In the other seven** the panel ends the night in the same state, and the messages differ. In two, 1.226.0 announced a stuck reserve that the panel had already set back. In five it did not say that the charge had not started.
- The tests now run whole nights through the add-on's own code, on a made-up panel, cloud, phone and set of speakers. Each of the faults above is among them. 147 deliberate faults in the new rules are each caught by a test.

## Older releases

Earlier releases are in [CHANGELOG-ARCHIVE.md](https://github.com/tesseractAZ/power/blob/main/ecoflow_panel/CHANGELOG-ARCHIVE.md). Every version also has its own notes on the [GitHub Releases page](https://github.com/tesseractAZ/power/releases).
