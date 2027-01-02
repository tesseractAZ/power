### The daytime cycle: a charge in the super off-peak hours (v1.189.0, v1.228.0)

On the APS R-EV plan the lowest rate of the winter is from 10:00 to 15:00 on weekdays.

- **What this part holds:** This part holds what the add-on does with it: the evening's decision to charge there in place of tonight's (v1.228.0, an option, unset as shipped), the cycle it works out every evening since v1.189.0 without a write, its words, and the morning refresh.
- **What other parts hold:** The windows and the sizing of a leg stand in part 1 ("The charge cycle: overnight or mid-day", "The leg"), the record of the legs, the writes, their confirmation and the guards in part 2, the ledger's columns in part 3.

#### The daytime charge in place of tonight's

With `ARB_COST_WINDOW` on `super_off_peak` (v1.228.0; unset or `overnight`, nothing below applies) the evening job arms ONE charge: the next day's super off-peak charge in place of tonight's where every condition below holds, else tonight's overnight charge exactly as without the option. It never arms two. `middayEvening.ts` holds the rule (pure). `index.ts` sizes both legs with the shadow's own sizer (`sizeMiddayEvening`: the outage backup for tonight, then the daytime leg), asks the rule (`middayEveningChoice`), and sends the answer down the one path every charge takes: `armCycle`, the push and the speech, the record, the latch.

The conditions, in order; the first that fails is the reason:

1. **The calendar and the options.** A super off-peak window opens the next day (none on a Friday or Saturday evening, on the evening before an R-EV holiday or in summer: nothing is said then); `ARB_OBJECTIVE` `cost`, `ARB_COST_MAX_SOC_PCT` above 50, a write mode, no `NIGHT_CHARGE_CHEAP_PERIOD`; the rates confirmed, both given, the daytime one below the overnight one; not in the season grace.
2. **No earlier attempt of the evening failed.** A fault in the sizing, the decision or the arm keeps tonight's charge, and a later minute does not try the daytime one again.
3. **Tonight's own plan is sound**: the panel read lately (from 22:30 on tonight is planned on the last reading there is, and no night is left without a charge on one), a window, a complete basis that is not cushion-only, no outage line to force-charge for and no shortfall.
4. **No earlier charge is still to run or still open.** What Saturday armed for Monday 00:00 is not in the way on Sunday: nothing has written it, and Sunday's plan replaces or cancels it in any case.
5. **Tonight needs nothing for an outage.** The backup leg is sized first and alone, its islanded walk running to the next overnight open with nothing of a daytime charge in it.
   - **What the backup leg must show:** It must need no charge, not even one under the smallest buy (`ARB_MIN_BUY_KWH`), and its lowest point must clear its line. A daytime charge that is then cancelled, missed or refused leaves the pool no lower than a line the planner holds with nothing bought.
   - **With no outage cushion**
     - With `ARB_OUTAGE_CUSHION_HOURS` at `0` (v1.229.0) this is not asked: nothing above the reserve is kept for an outage, the chooser leaves out the backup leg (`ChargeCycleConfig.floorOnly`), and the daytime leg is sized from the pool as the night leaves it, no lower than the reserve while the grid is there.
     - The notice and the card then say that nothing above the reserve is held for an outage, the row's `backup_arm_disposition` begins "not asked" and the row holds no backup line (the night is then graded on the reserve plus `ARB_OUTAGE_CUSHION_PCT`, part 3), and the warning that the night has run short of an outage backup is not given.
6. **The daytime leg** was sized, is expected to draw 1 kWh or more, would arm, and holds its own line.
7. **Both legs stand on this evening's solar figures.**
8. **The notice can be spoken in full** (560 characters over both languages).
9. **The way to the panel is proven**: on one of the last 21 evenings a charge of 9 kWh or more was measured (`delivered_basis` `source-charge`).
10. **`armCycle` takes this very candidate.**

Turned down, the evening's push and the web card carry one more sentence, "No daytime charge is planned for Tuesday: …", with the day's name, and the log names the reason. With an objective or a level under which there is no daytime cycle the card has no such sentence.

**An evening whose night is still a day or more off** (v1.229.1, `middayWaitsFor`). On a Saturday, and on the Sunday before a Monday holiday, the evening's plan is for the night after the next.

- **With no outage cushion:** With `ARB_OUTAGE_CUSHION_HOURS` at `0` that night's own evening gives it up for the daytime window after it, so an arm made now would announce a charge that does not come. Conditions 1, 2 and 9 and the choice of the window are asked as of that later evening.
- **This evening and the later one:** Where they hold, this evening arms nothing and speaks nothing: its notice names the window and the evening that decides on it, an arm still open for that night is cancelled, and the latch stands the night down with that reason, which the card and the entities show. The later evening plans afresh. If the daytime charge is refused then, the night is charged as before.

**What is armed** is the cost leg of the daytime cycle (part 1, "The leg"): one reserve write at the window open, Charge Now at a start timed to reach the level by the close, and the restore at the close, with the readbacks, the retries, the guards and the failure pages of part 2.

- **Left out of this version:** Two things are left out of this first version: an outage backup in the night before it (such a night keeps its overnight charge, condition 5), and a morning re-check (`LIVE_MORNING_REFRESH` is off; only the shadow computes it).
- **The pushes** name the charge by its window, "the Tuesday 10am–3pm charge", and speak of today (`noticeOfLeg`).

**A reserve set back by hand** (`reserveReading`). By day somebody may stop the charge in the EcoFlow app by setting the reserve back. A night's rule takes a reading of the old value for its own.

- **Two answers of the panel**
  - On a daytime charge, two answers of the panel that show the value the charge would restore, five minutes apart and both sent after the raise had read back, end it as a cancel does (`setBack`): Charge Now goes off, the restore is still written and read back, and one push says that the reserve was set back.
  - An answer of before the raise, or one of no known time, counts for nothing.
- **Before the raise reads back:** Until the raise has read back, a value set by hand is taken for the panel's own answer to it: the reserve set back is raised again, a value in between is adopted as what the panel granted and goes back to the earlier reserve at the close, and Charge Now switched off before its ON has read back is switched on again. A cancel works throughout.

**The night without a charge.** The evening latch keeps tonight's window as stood down (`ArmRefusalRecord.standDown`).

- **Card, entities and plan:** While it is open or ahead the card leads with "No overnight charge tonight — the Tuesday 10am–3pm charge is planned in its place.", the night-charge entities recommend nothing (`overnightStandDownFields`), and the recomputed plan claims no outage line.
- **The ledger row:** The evening's ledger row holds the daytime plan (`window_kind` `super_off_peak`), with the window, the lowest point and the line of the backup walk beside it; the night is graded on that line (`nightWithoutChargeLinePct`; condition 5 says what stands in for it with no outage cushion), and its cost runs from the daytime window to the next overnight open.

The plan of the night is still worked out every half hour. The evening's forecast knows of few car charges, and one it does not know of can take the pool under the outage line.

- **The question asked again**
  - `standDownNeedDue` therefore asks the evening's own question again (`standDownShort`): would the whole house, with nothing bought, stay at the outage line until the next overnight window?
  - From 3 points under it (`STAND_DOWN_LOW_PTS`; the projection moves by one or two between two plans), one warning push and card (`night_charge_stood_down_need`) names that lowest level and the line, the night they reach to, that no charge runs tonight, and that Charge Now can be switched on by hand until the window's end.
- **When the warning also speaks:** It speaks as well where the plan would charge 1 kWh or more for the hours after the window's close (`STAND_DOWN_NEED_KWH`), or finds a shortfall there that no charge could meet. It wants a complete basis, and it is said once, across a restart too; a push that failed goes again with the next plan.
- **The charging car**
  - A car that is charging is counted there with what it is still expected to take (`restOfCarSession`, from the `liveSession` of the car's forecast), and once: in place of all that the forecast carries of that charge, the hour in progress included (`NightEvCommit.rest`).
  - That is the usual rest; where a large session would go on past the last plan before the close, half an hour before it, its rest counts at once, because no later plan would see it.
- **Other nights and near-term load:** The plan of any other night lays a whole session of the 90th percentile from the hour on, whatever the battery has given already. In both, the forecast's next four hours follow the load of the last three (`anchorNearTermLoad`), the car's included, so that the level comes out too low during a charge and for up to three hours after it.
- **Web card and arming:** The web card marks the same nights (its `standDownShort`). Nothing is armed for it: that would be a second charge of one evening.

The card goes when the night is over (the minute tick of the evening job, whether a plan is worked out or not), at once when an option taken away has tonight's charge planned again or night charging is switched off, and with a plan of the same night that finds it at its line again (`standDownNeedOver`).

- **When it is said again:** A battery that falls short once more, or is short still when night charging is switched on again in that night, is then said anew. When the daytime charge that the card names is called off in that night, it goes as well, and the next plan of that night, where one still comes, says it again with that reason (`standDownCalledOff`).
- **Solar figures used:** All these plans stand on the solar figures of the evening that left the night without a charge. The evening latch names them, and so does the charge's own record (`stoodDown.basis`), for a latch that a cancel during the announcement or a restart has to write.

**The grid's verdict under the raised reserve** (`gridState.floorLevelPct`). With no Core reporting and no current at the main, a pool at its reserve reads as a house the grid does not carry; the early warning stands 1.5 points above the reserve (`GRID_FLOOR_SLACK_PCT`).

- **On a dim noon:** Above a reserve that a daytime charge holds raised the battery carries the house by design, until the pool is down to it. On a dim noon that takes over an hour, and all that time a grid that was there counted as lost: the runway was spoken, a warning went out, the lights turned amber.
- **The daytime rule**
  - On the house panel, while a daytime charge holds the reserve, the pool now counts as at its floor from 1.5 points UNDER the raised reserve (where a grid that is there would carry the house), or from the owner's own reserve and its slack, whichever is higher.
  - That holds on the word of a panel that is being read and whose last word on the grid is Grid OK, however old: its message has stood still for 37 minutes with the grid there ([chapter 2.1](02-1-cloud-protocol-and-snapshot.md)). Otherwise the level is the ordinary one.
- **The reserve's card:** With no import measured the reserve's card says what is read, as at night ([chapter 12](12-configuration-deployment-security.md)): that the pool is at or under a reserve the plan has raised, and that the grid is not measured carrying the house; "filling" stands only over a measured import.
- **The price, and overnight raises:** The price is that a lost grid which the panel does not report is told later than at night, by those three points of the pool. An overnight raise keeps the rule it has always had.

**The end of it.** The summary names the pool at the close beside the level announced ("the pool read 89% at the close, against the ~88% announced"), and says of a reading taken later that it is one.

- **What the title names**
  - What went wrong is in the title and in the card's banner (`middayCloseFlag`, `closeFlag`), never "completed": a lost grid. A slot on which Charge Now was not applied. A Charge Now whose order failed ("did not take effect", or "not confirmed" where the level was reached all the same).
  - A close more than a point under the level (`lowFinish`, as at night). And, where the level was not reached, a Charge Now that never ran or was not confirmed.
- **Shortfall and unconfirmed ON:** No shortfall is counted where the notice had said that the window would close before the level. With the level reached, a Charge Now whose ON never read back is told in the body alone.
- **Ended early, or unconfirmed off:** A charge that a person or the options ended says who. While Charge Now has not read off, the summary says when it was ordered off, or, once the order had to be repeated, that it is not confirmed off yet.
- **A restore not taken:** A restore that is refused or not taken is spoken in words for the daytime (`daytimeRestoreSpoken`): "Meanwhile the house can buy grid power instead of using the battery." No level is named with it. A battery on its way down carries the house as far as the raised reserve; one on its way up from there gets the house back only some twenty points above it, and buys until then.

**Switched off again.** A daytime charge that is announced and not yet written is withdrawn at the restart the changed option brings (`dropUnwantedMiddayCharge`), with a push; `NIGHT_CHARGE_MODE` `advisory` withdraws it as well. Before the evening's cutoff the evening is then planned again.

- **Writes already sent or ordered:** One already written ends at its close. A raise that was ordered and not confirmed is not ordered again: its record stays as a cancelled one, and a raise that did arrive is found on the readings and taken back; the push says so.
- **Charge Now limit still owed:** A record that still owes the panel its own Charge Now limit, from the charge before, is kept in the same way until that is back.

#### The mid-day cycle in shadow (`middayShadow.ts`)

With `ARB_COST_WINDOW` unset the add-on arms the overnight cycle only, and computes the winter mid-day cycle beside it; with it set, the same is computed on the evenings that keep tonight's charge. Nothing of the shadow is armed, written, pushed or spoken; it has no device, push or speech path to call.

- **When.** A minute tick (`runMiddayShadowTick`, single-flight) runs once the evening job has latched the day, inside the evening job's window (21:30–23:00 on the preset). It asks the chooser with the mid-day window and the configured objective and cost ceiling (`shadowCycleConfig`). A cycle that is not mid-day — Friday, Saturday, a holiday eve, summer, the season grace, a configuration without a cost objective or with `ARB_COST_MAX_SOC_PCT` at or below 50 — is recorded with its reason and nothing is sized.
- **The legs** (`runMiddayShadowEvening`). The backup leg is sized first on option A (`backupLegSizing`): its walk runs from its close to the next overnight open, and it arms when that walk dips under reserve + cushion (chapter 15 part 1, "The leg").
  - **The cost leg** is then sized from the pool the backup protects — the backup's hold only when the backup would arm — with C_mid under the Cores' charge taper and its PV surplus from the close to the on-peak start (`costLegSizing`).
  - **Planner of both legs:** Both use the planner the live plan uses (`recomputeNightChargePlan` with a shadow leg), which for a shadow leg returns the plan only: it sets no plan holder, writes no plan snapshot and logs no calibration change, so the night-charge entities, the card and the status keep the live overnight plan.
  - **With no outage cushion:** With `ARB_OUTAGE_CUSHION_HOURS` at `0` (v1.229.0) the cycle has no backup leg: the cost leg alone is sized, from the pool as the night leaves it, and there is no option B.
- **The solar basis** (`panelPvSelection.ts shadowPvBasis`, opted into by `sizeShadowLeg` alone).
  - **Each leg's own band**
    - Each leg the shadow sizes (both evening legs, option B, the morning refresh) selects its own band as the evening job's own call does: the Cores' band when it passes and covers every connected slot; else the panel-measured band as of the evening that owns the leg's window, when every clause holds; else the Cores' band, refused where it leaves a slot out (M2).
    - It reads no latch and not the live night's cancel, and takes the install's write mode whatever the leg's role (a backup leg in a write mode is no advisory leg).
  - **Fitted daylight hours**
    - One rule of its own, for the daylight the mid-day legs read: a band hour is a fitted solar figure only where it is modelled (the slope of its clock hour, fitted on at least two daylight pairs, times the forecast GHI).
    - The typical-day fallback while the sun may be up (GHI unknown or above 20 W/m², `unfittedDaylightHourTs`) is not, and reads 0 W on a clock hour with no rows.
    - A leg takes the panel band only when no hour from the plan instant to its horizon end falls on a clock hour the band lacks or reads that way (an hour past the 24-hour band is judged by the band hour of its clock hour: the slope is per clock hour).
  - **Refusals and the row**
    - A refusal is said in the leg's disposition after the gate's own words ("…; the panel's own solar readings are not used: …"), and the leg sizes nothing.
    - A leg the panel band sized says so on the row, and on a row planned on the panel basis the capture measures the cost leg's window on the panel's own per-slot readings, through the same 7-day energy balance as the row's own PV actual (chapter 15 part 3, "Held telemetry").
  - **Legs left as before:** A transient report, a report that does not list its unfitted hours, a span of hours that is not finite or ends at or before the plan instant, or the Cores' band passing, leaves the leg exactly as before. The live morning refresh selects nothing and stays on the published band.
- **Would it arm** (`shadowArmProbe`): `armCycle` against the cycle record in place, on the backup alone and then on both legs, the way the evening job would arm them. `armCycle` is pure and its cycle is dropped; only the verdict leaves (which legs armed, and the refusal words of those that did not). In `advisory` mode nothing is armed, and the record says so. A cost leg the planner held on the re-entry line (chapter 15 part 1, "The leg") is recorded as held for it, with its level and the line.
- **What a held reserve sends to the grid** (v1.192.0, `heldImportEstimate`). The SHP2 does not discharge the pool below its backup reserve. So while a leg's write holds that reserve, house load the pool would have carried down to the owner's reserve comes from the grid, at that hour's rate.
  - **How long it is held:** The hold runs from the write at the window open to the restore (`heldSpan`: the close, or the on-peak guard when that is sooner).
  - **How it is estimated**
    - Each sized leg is walked twice over its hold on the median load and PV of the band it was planned on. The walk is that of the planner's grid-present carry (PV into the pack, load out of it over the discharge efficiency, clamped to the floor and to full).
    - The pool is held once at the reserve the leg would write (lifted to it at the open), and once at the owner's reserve, from the pool expected at the open.
    - The load the held pool's floor turns away beyond the other's is the held import, in house kWh; the lift itself is the leg's own draw and is not in it.
  - **Price of the held import:** It is priced hour by hour at the tariff's rates, and credited with what the next charge no longer buys: the energy the pool kept (not what a full pool spilled), over the charge leg's efficiency, at the cycle's cost window rate. Their difference is what the hold adds to the bill.
  - **Overnight-only and mid-day cycles**
    - On the overnight-only cycle the hold and the charge share one cheap window and the difference is small.
    - On the mid-day cycle option A's backup (written 50, held 23:00–05:00) puts house load on the 12.59¢ overnight rate that the 8.2¢ mid-day charge would otherwise have bought back — on the 2026-10-14 fixture about 9.3 kWh and $0.30 a weeknight, against about 0.6 kWh and $0.02 for option B (written 40), while the mid-day leg's own hold under the sun sends nothing.
  - **Grading the estimate:** The figure is an estimate on the median forecast and nothing measures it yet: on a shadow night no hold is written (the live overnight leg runs instead), so the night's metered import cannot grade it until a hold is actually written.
  - **Legs with no figure:** A leg that writes nothing, or a hold the band does not cover hour for hour, has none, and with rates not confirmed the energy is stated and nothing is priced.
- **Option B beside A** (v1.192.0): the backup is sized a second time on option B (`backupLegSizing` with the cost window's open as its horizon), after both legs, so the backup-horizon choice is made on real nights: its reserve, its draw, its walk and its held import. It is never probed, armed or announced, it anchors nothing (the cost leg is sized from option A's hold), and a planner that has nothing for it leaves it null rather than deferring the evening.
- **The morning refresh, computed** (`refreshLeg`): from 30 minutes before the cost window opens, on a fresh panel reading, the cost leg is sized again.
  - **Only lower or cancel**
    - What the evening announced is the consent ceiling of every written value, the level and the reserve held from the open: the refresh may lower or cancel, never raise.
    - A refreshed level or reserve above the announced level, or a refreshed T_mid above the announced one, is recorded `capped` with every figure as announced and no expected draw. The worst case stays as announced too: the re-plan's was sized on a level or reserve that will not be written.
    - This is the rule the live refresh uses (`refreshLeg` for both). Otherwise the refreshed stop and T_mid, at most the announced ones (a figure the re-plan does not give stays as announced). A hold is `cancelled`.
  - **When the evening plan stands:** No refresh by 5 minutes before the open records `stood` (the evening plan stands); so does a re-plan on another solar band than the evening's (`refreshFromSized`: the panel-measured band on one, the Cores' on the other), its reason naming both bands and no figure of the re-plan recorded.
  - **After a live overnight write**
    - The refresh is not re-sized when the live overnight leg of the same evening wrote to the panel (its reserve raise applied, or its force-charge switched on: `liveOvernightWrote`). The 09:30 pool is then not the one a mid-day cycle would have had.
    - The live leg has filled it toward its own ceiling, often 30 points or more above a mid-day 10:00 open. The refresh is recorded `not-comparable`, with no refreshed figures and that reason, and the entities and the card keep the evening's figures.
  - **A cycle that would not arm**
    - Since v1.205.1 a cycle the evening would not arm is never re-sized, whatever the live leg did. That is a write mode whose arm probe refused the cost leg (`shadowCycleRefusal`), the cycle whose 21:30 words say the add-on will not charge.
    - From 30 minutes before the open its refresh is recorded `not-armed` (`notArmedRefresh`), with no push and the reason "the evening cycle would not arm (…), so there was nothing to refresh".
  - **Its figures and card row**
    - The record keeps the evening's figures, which the `shadow_refreshed_*` columns and the entities carry beside the `not-armed` disposition (`shadow_refresh_disposition`, `midday_charge_refresh`), but no word says they stand: they are the figures of a cycle that was not armed, so the log line states none and the card's row reads "Morning refresh 09:30: none — the evening cycle would not arm (…), so there was nothing to refresh".
    - Before it, from the evening, the card's row reads "none" rather than "due" and `midday_charge_refresh` reads `not-armed` rather than `pending`, in either write mode.
    - It used to be re-sized like any other, and could log "a live refresh would push this" beside a refresh push ending "Cancel from the charge card before 10:00 AM".
  - **What a re-sized refresh records**
    - A re-sized refresh records whether a live refresh would push (a cancel, a changed written value, a cap, or an expected draw moved by more than 25%), and pushes nothing. The record is re-read after the planner's await and persisted before it is logged.
    - A re-sized refresh also records how old the weather it was sized on was (`weatherAgeS`, the ledger's `shadow_refresh_weather_age_s`): the shadow asks the analytics worker for no particular age, so it sees the worker's cache as it stands (weather up to 2 hours old), where the live refresh asks for at most 45 minutes (below).
- **The words it would say** (`middayShadowPreview`, chargeText.ts through chargeAnnounce.ts). The evening's record is turned into the 21:30 push and spoken notice the mid-day switch would send for it, and the refresh into the push a live refresh would send. Both are logged — "the 21:30 push would read (not sent)", "the notice would be spoken (not spoken; N of 560 characters)", "the refresh push would read (not sent)" — and the evening's is served on the status as `middayShadowPreview`, whose title the card's read-only section shows. None of them is sent or spoken.
- **Where it goes.** Its own file (`.night-charge-midday-shadow.json`, beside the database); the log, every line tagged `night-charge[midday-shadow]:` (each leg's line and the refresh's end "Shadow only", the preview lines say "not sent"); the evening's ledger row, as the `shadow_*` columns (only onto a row the evening job recorded — a shadow never creates one); the `ecoflow_midday_charge_*` entities (section 9); and the card's read-only section.

#### The mid-day words (`chargeText.ts`, `chargeAnnounce.ts`)

A day-aware formatter reads every time a mid-day text states from the leg's resolved window, never a literal.

**Window and day names:** The window reads as "tomorrow 10am–3pm" or "tonight 11pm–5am", named from the moment the text is written. It is "tonight" for a window that opens this evening or in the small hours after it, so Sunday's Monday 00:00 backup is tonight. It is "today" and "tomorrow" by the site-time calendar, and the weekday beyond.

**Refresh, cancel, restore, on-peak:** The refresh time is the open − 30 minutes, and the cancel deadline is the write moment. The restore is the close, or an hour before on-peak if that is sooner. The on-peak span comes from the tariff ("4–7pm").

**Routing by window kind:** `chargeAnnounce.ts` routes by the leg's window kind: an overnight leg, and every record from before the cycle record, gets the overnight words, built by the same builders with the same arguments as before; only a super off-peak leg gets these.

**A golden test** holds every overnight shape (the 21:30 push and speech in each shape, the summary for every force-charge outcome, the revert-deadline page in every stage, and the missed-apply push, whose clocks are now the formatter's) to the words captured before the formatter existed (`overnightTextGolden.test.ts`).

- **The 21:30 push.** "Charge plan: charging to ~90% tomorrow 10am–3pm, about 34 kWh".
  - **Contents of the body**
    - The body names the window and the period, the expected draw and the 9:30 AM refresh ("it can only lower or cancel this charge").
    - It names the supervised write ("at 10:00 AM the backup reserve is held at 50% and Charge Now switches on just in time; both are restored at 3:00 PM, before the 4–7pm on-peak") and the cancel deadline.
    - Then comes the outage backup's own line when it arms ("Tonight 11pm–5am, outage backup: reserve held at 50%, about 2 kWh expected; cancel it separately on the card before 11:00 PM.").
  - **The cushion note**
    - The cushion note follows when a leg cannot hold it. Since v1.205.1 a leg's "the outage line is above … and no force-charge carries it on this leg" — or "on the backup leg" — is worded by that leg's own line, as the overnight envelope note is.
    - A line at or below 50 (49.00–50.00 on the fixture year's plans) is above "the 49% the panel holds the pool at under the 50% it accepts as a reserve".
    - Each leg goes by its own line and never the other leg's, the backup leg's line reaching the words from the record's `cushionLineSocPct` (`MiddayBackupText.linePct`). A line above 50, or a record with no figure, reads word for word as before.
    - The shadow's evening log line for the backup leg is worded alike. Last comes a labelled sizing-basis line with the islanded worst case of each leg.
  - **Shapes of the push:** Several cases have their own shape: a reserve held with no charge expected, "toward" a level the window cannot reach, and advisory ("recommended", nothing armed). So have a refused charge, a daytime hold with or without the backup, and an incomplete basis.
  - **When it is refused**
    - A refused charge says that nothing is armed and why, and "there is no outage backup tonight because …".
    - Since v1.205.0 a refused leg with a line ask says there "this leg's outage line is above the 50% the panel accepts as a reserve, and nothing is armed to carry it".
    - For a line in (49, 50] it stands beside the 49% the panel holds: "above the 49% the panel holds the pool at under the 50% it accepts as a reserve". That holds in either write mode, and it is never the armed leg's note.
    - Since v1.205.1 a refused cost leg with no line ask and no envelope note whose cushion asked for energy says "NOTE: nothing is armed to hold this leg's 31.3% floor+cushion line — residual risk remains."
    - That is the line the record carries for it, `cushionAskedLinePct` (optional: a record from before it reads as before). The note stands after the caps note and before the backup leg's.
  - **An incomplete basis**
    - Since v1.196.0 the incomplete-basis shape names the gate that refused the cost leg's plan, as the overnight push does. It reads "No charge plan for tomorrow 10am–3pm — the forecast/telemetry basis is incomplete: PV band coverage 72% < 78% (…), so nothing will be charged."
    - The shadow record keeps the gate on the leg (`basisBlockedBy`, beside the disposition's "not armed — the plan basis is incomplete (…)"), and a record from before v1.196.0 reads as before.
- **The spoken notice** (English, then the Spanish second pass) is within the 560-character bound in every shape.
  - **The daytime charge alone** reads "Charge notice. Tomorrow from 10 AM to 3 PM, charging the backup pool to about 90 percent, about 34 kilowatt hours. Cancel on the Power panel before 10 AM tomorrow." (359 characters with the Spanish). An armed one also says "Nothing is charged tonight."
  - **With an outage backup:** With a backup expected to draw under 5 kWh, one clause more ("Tonight the reserve is held at 50 percent as outage backup.", 485). With a larger backup, both legs with their windows and both cancel times (501), where "toward" stands for a window-bound charge.
  - **Cushion clause and length bound:** The cushion clause is spoken whenever a leg cannot hold the cushion. A shape that would run over the bound drops, in order, the window clause and the backup's energy figure (or says the backup clause compactly), and the last shape (no energy figure, no window clause) is within the bound by construction; none drops a level, a cancel time or the cushion clause.
  - **Missing figures, nothing armed:** A figure there is not is left unsaid, never spoken as a placeholder: the level falls back to the reserve the write holds, as the overnight notice's does. Nothing is spoken when nothing arms.
- **The refresh push** (never spoken): "Charge plan updated: still ~90% today 10am–3pm, now about 22 kWh (announced last night: about 34 kWh) — the morning solar forecast for the window is higher (~14 kWh, was ~9 kWh)." — lowered, capped ("a refresh never raises an announced charge"; a cap from the reserve alone: "calls for a higher reserve (45%) … with the reserve held at 30% from the open"), cancelled ("nothing will be written, and the reserve stays at 16%"); none when the refresh would not push.
- **The summary** at the restore: "Charge (Thu 10am–3pm) completed: reserve held at 50%, and Charge Now switched off at ~90% at 2:41 PM (about 34 kWh expected); the reserve was restored to 16% at 3:00 PM, before the 4–7pm on-peak."
  - **Expected energy:** The expected figure rides only beside the legs it counts, as the overnight summary's does; a cancel or a grid-loss stop is not a completed charge.
  - **When the summary goes:** It goes when the restore reads back, as the overnight summary does (v1.189.0 review, `restoreSummaryDue`); with no readback once the grace has run, it says "the restore to 16% was sent at 3:00 PM … (the EcoFlow cloud acknowledged it), and the panel has not read it back yet".
- **The critical page** for a restore that has not read back: "Critical. The 10 AM to 3 PM charge could not be confirmed stopped: the panel is not reporting its reserve, and on-peak pricing starts at 4 PM. Set the backup reserve to 16 percent and switch Charge Now off in the EcoFlow app." — Charge Now only when its OFF has not read back; within the bound in every stage (the on-peak page with a reading is said compactly, and a last shape, the reserve to set and why in the fewest words, is within it by construction).

With `ARB_COST_WINDOW` unset the 21:30 words reach only the shadow's preview, and no super off-peak leg exists for the summary and the critical page to speak of.

- **A charge that runs:** The push of a charge that runs names the weekday, the limit given to Charge Now, that nothing is charged tonight and what the reserve stays at, and the lowest level the backup walk comes to ("Even if the grid were lost overnight, the battery is projected to stay at or above ~41% until Tuesday night; an unplanned car charge would lower that."); it promises no refresh (`MiddayAnnounceInput.live`, `refreshAtMs` null).
- **The missed-apply push** (part 2, "The charge cycle record") shares the formatter's clocks.

#### The morning refresh (`morningRefresh.ts`)

The live refresh of an armed mid-day cost leg, built and switched off (`LIVE_MORNING_REFRESH`, v1.228.0): the minute tick (`runMorningRefreshTick`, single-flight) returns at once, so a daytime charge keeps the evening's level, and its push promises no refresh. With that switch on, `liveRefreshDue` finds a leg only when the cycle's active leg is a super off-peak cost leg; every overnight leg, of every shape, is refused at its first test. What it then does:

1. **When.** From 30 to 5 minutes before the open, for an announced leg with nothing attempted, not cancelled and not refreshed, with no trailing leg still open (a cost leg still pending behind an unresolved backup is not refreshed). From 5 minutes before the open with no refresh made, the evening's arm stands, stamped once.
2. **The forecast.** The leg is re-planned on its own window (the planner's pinned leg: the plan is returned only — no plan holder, no snapshot) on a fresh panel reading, and on a forecast built on weather at most 45 minutes old (`REFRESH_MAX_WEATHER_AGE_MS`).
   - **Age of the weather**
     - The analytics worker keeps its own caches (weather 2 hours, the day forecast 30 minutes, the band 15 minutes); the planner's `forecast` and `probabilisticForecast` reports therefore take `maxWeatherAgeMs`, which re-fetches older weather (`getWeather`'s `maxAgeMs`) and rebuilds a cached forecast built on other weather (`getDayForecast`'s `maxWeatherAgeMs`), and the forecast and the band say when their weather was fetched (`weatherFetchedAtMs`).
     - A request without it — every other caller — is served exactly as before.
   - **When a fetch fails:** A failed fetch leaves the stale weather in place; a forecast whose weather is older than 45 minutes (or of unknown age) defers the refresh to the next minute.
3. **Re-read** after the await (`refreshAborted`): a leg re-armed, cancelled, attempted or already refreshed meanwhile is not refreshed. The await can outlast the minute it started in, so everything after it reads the clock after it: an answer that arrives 5 minutes or less before the open is dropped unwritten (`refreshPastDeadline`), and the next tick stamps the arm standing.
4. **Lower only** (`liveRefreshOutcome`, `refreshLeg` against the announced level, the armed reserve and the announced expected draw). What the evening announced caps every written value, the reserve as well as the level, since the push said what the reserve is held at: a hold cancels the leg.
   - **Lower and higher needs:** A lower need lowers the written reserve and the force-charge ceiling (dropped when the re-plan needs none). A higher level or a higher reserve is recorded `capped` and writes nothing, its expected draw is not stated and its worst case (`refreshed_buy_kwh`) is the armed one (both re-plan figures were sized on values that will not be written) — `refreshLeg`'s rule, so the shadow records what this refresh would do.
   - **No level, pushes, arming:** A leg with no announced level stands. Whether it pushes is judged on the values it will actually write. It never re-arms: an arm would erase a cancel.
5. **Stamped before it speaks.** `refreshedAtMs` — with a lowered reserve and ceiling, or the cancel — is persisted with the leg before anything is pushed, so it runs once, across a restart too; the ledger's `refreshed_at_ms`, `refreshed_level_pct`, `refreshed_reserve_pct`, `refreshed_buy_kwh`, `refresh_disposition` and `refresh_weather_age_s` are stamped on the evening's row.
6. **A push, never speech**, on a cancel, a changed written value, a cap or an expected draw moved by more than 25% either way (the refresh push above).
