## 1.216.5

### The 1.216.4 entry, corrected

The ## 1.216.4 entry below is corrected in place. Nothing is booked differently: this release changes text and tests only.

- **The check's bound.** Where the main has a reading, Battery Energy from Grid never books more than Grid Import (Home) counted for the panel's main since the last booking. The entry said the check never exceeds what Grid Import (Home) counted for the windows booked, and its heading said the check errs only low. Neither holds after a failed write at an update where Grid Import (Home) also paused:
  - The rows stay level and the base valid, so the per-update rule does not apply. It applies only after a failed write at an update where Grid Import (Home) advanced.
  - The next booking holds the grid held from before the failure to a count that includes the failed update's import. That grid is booked, not dropped, and no line is logged. The entry had such grid dropped and logged after any failed write; the Entities guide listed it as counted in neither.
  - On the plant tests 500 Wh were booked where the main imported 340 Wh over the windows booked. Grid Import (Home) counted 510 Wh since the last booking, and the run without the failure booked 510 Wh. v1.216.3 booked the same.
- **A span with no reading of the main.** The check is off there, whatever Grid Import (Home) counted. "Never more than Grid Import (Home) counted" and "the main's import can only lower the check" now say they hold where the main has a reading.
- **The guard.** 73.3 Wh is cut on two plant tests, not one: a 6-minute step back right after an update at which Grid Import (Home) paused, on a running host and at a crash.
- **The replay.** It runs the split alone, not the check or the guard, so it cannot show the check unchanged. The entry now gives the reason the live path is unchanged: with every write committed, the rows stay level and the base valid, and the check is the one v1.216.3 applied.
- **The figures.**
  - Of the 450 Wh booked where the energy bridge paused at the failed update, 283.3 Wh is the import counted at the booking update. The other 166.7 Wh is a dark slot on a panel without a main, booked without the check.
  - Of the four cases v1.216.3 over-counted, the second is bounded by the main's import over the windows booked (566.7 Wh), not by Grid Import (Home)'s count (850 Wh since the last booking).
  - In the list of cases that over-counted, two figures are Grid Import (Home)'s count since the last booking, which takes in the failed window. The rest are its count for the windows booked. The entry now says which.
  - 1,050 Wh after two failed writes is the slots' grid before the check, not what the packs took.
- **`droppedGridWh`.** At an update whose write fails it shows a figure, but nothing is dropped there. The held grid stays, and only an update whose write commits drops it, logged once.
- **Detail.** The Entities guide (the Energy counters) and chapter 7 of the reference, "Battery Energy from Grid and from Solar", are corrected the same way. So are the debug page's description of `droppedGridWh` and the comment on the check in the source.

### Verification

7,738 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

- `recorderBatterySources.test.ts` gains five tests. Each passes on v1.216.4's code, which this release does not change:
  - rv7-F1: the counters' write fails at an update where Grid Import (Home) also paused. 500 Wh are booked, within the 510 Wh Grid Import (Home) counted since the last booking; the main imported 340 Wh over the windows booked. Nothing is dropped and no line is logged. With the per-update rule forced in place of the check's base, both rv7-F1 tests pass unchanged.
  - rv7-F1, the control: with no failure, 510 Wh are booked.
  - rv7-T2: a 6-minute step back right after an update at which Grid Import (Home) paused, on a running host and at a crash. Battery Energy from Grid reads 6,326.7 Wh against Battery Energy In's 6,400.0 Wh, 73.3 Wh short. Both tests fail with v1.216.3's guard, which books 6,400 Wh in both counters there.
  - rv7-T2, the control: a 3-minute step back books 6,700 Wh in both.
- The rv7-T2 tests leave Grid Import (Home) out of the plant's read check. Its pending energy runs to the clock, and the step back shrinks it while Grid Import (Home) pauses.
- `check-mutant-anchors.mjs`: all 7,480 anchors resolve. The only source changes are comments.

## 1.216.4

### Each panel's check on Battery Energy from Grid stays within Grid Import (Home)'s count where the main reads

- **What happened.** v1.216.3 checked dark-slot grid held from before a failed write on its own, against the main's import over that window's own span. Such windows were grouped only when their spans were identical. Four cases booked more grid than the main imported. Three booked above what Grid Import (Home) counted for the windows booked. In the second, Grid Import (Home) counted those windows merged with the failed one (850 Wh since the last booking), so the bound is the main's import over the windows booked, from its readings:
  - The main's import over a window's own span can exceed what Grid Import (Home) counts for a merged update across a row gap. On the plant tests 750 Wh were booked where Grid Import (Home) counted 625 Wh. With a paused update after the failed one, 750 Wh were booked against 658.3 Wh.
  - Two dark slots held at one update can start at different times. Their spans then overlap, and the main's import over the overlap was used twice: 666.7 Wh booked where the main imported 566.7 Wh over the windows booked.
  - Two failed writes in a row, the second at an update where the energy bridge paused. The rest of the update was held to the import since the last booking, which takes in the first failed window, so the main's import over the merged span set the limit: 1,050 Wh against 1,016.7 Wh. v1.216.2 booked the same.
  - The first booking after a release without the check's records ran was held to the main's import over the span alone: 1,050 Wh against 1,016.7 Wh.
- **The change.** The check now has one rule:
  - While Battery Energy from Grid's row is level with Grid Import (Home)'s and the check's base is the one the last booking wrote, the slots' grid is held to what Grid Import (Home) counted for the panel's main since that booking, as before.
  - Otherwise it is held to what Grid Import (Home) counted at the update that books. That is the case after a write failed or the split stopped at an update where Grid Import (Home) advanced, after an older release ran, and after the clock stepped back. Dark-slot grid held from before Grid Import (Home)'s last update is then not booked, and the log says so once, with its energy. A dark window the energy bridge held across a failed write is held to that update's import, which can cut the slot's own grid.
  - Where the main has a reading over the span, its import there can only lower the check, never stand in for it. A running total never written counts as 0.
  - The separate check of held windows and its grouping by span are removed.
  - Over a span with no reading of the main, the slots' grid is still booked without the check, as before, whatever Grid Import (Home) counted.
- **A failed write while Grid Import (Home) pauses.** A write that fails, or a split that stops, at an update where Grid Import (Home) also paused moves neither row. The rows stay level and the base valid, so the next booking holds the grid held from before the failure, with the rest, to what Grid Import (Home) counted since the last booking. That count includes the failed update's import. Nothing is dropped and no line is logged. On the plant tests (two panels, every house Core dark, one feeding another's slot, the garage main stalling) 500 Wh were booked where the main imported 340 Wh over the windows booked. Grid Import (Home) counted 510 Wh since the last booking, and the run without the failure booked 510 Wh. The per-update rule would book the same, and v1.216.3 booked the same. It needs dark grid held while Grid Import (Home) pauses and the energy bridge books: a second panel whose main stalls, or a main with no reading while the slots read.
- **What it costs.** After a failed write the counter can book less than the grid the packs took. Where the main has a reading, it never books more than Grid Import (Home) counted since the last booking. After a failed write at an update where Grid Import (Home) paused, that count can exceed what the main imported over the windows booked (above). On the plant tests:
  - 283.3 Wh where the packs took 500 Wh from the grid; v1.216.3 booked 533.3 Wh.
  - 0 Wh where they took 750 Wh; v1.216.3 booked 750 Wh, above Grid Import (Home)'s 625 Wh.
  - 733.3 Wh after two failed writes, where the slots' grid before the check was 1,050 Wh; v1.216.3 booked all of it, above the 1,016.7 Wh Grid Import (Home) counted.
- **The log and the debug page.** A new line says when held grid is not booked, and gives its energy. The line logged when the check's records cannot be read at start now names the new rule. On the debug page each panel's `importWh` is always a figure; before, it was null where not known. A new field, `droppedGridWh`, gives the grid that update drops. At an update whose write fails it shows the figure, but nothing is dropped there: the held grid stays, and only an update whose write commits drops it, logged once.
- **What does not change.** The check while every write succeeds, no older release runs and the clock does not step back. That covers the live path with every Core dark: with every write committed the rows stay level and the base valid, and the check is the one v1.216.3 applied. The replay below runs the split alone, not the check or the guard, so it does not show this. Also unchanged: Battery Energy from Solar, every other counter, value, alarm, plan and write, and the options. What is already booked stays.
- **Detail.** The Entities guide (the Energy counters) and chapter 7 of the reference, "Battery Energy from Grid and from Solar".

### An update with the clock behind the last write is evaluated again

- **What happened.** v1.216.3 skipped every update at or before the time of the last write. Right after an update at which the energy bridge paused, such an update can still have the bridge's window to book. Battery Energy In booked it and neither source counter did. On the plant tests 400 Wh were lost for good (6,500 Wh against 6,900 Wh).
- **The change.** As in v1.216.2, an update evaluates nothing only when it falls at the very instant of the last write, which only a test clock gives. An update behind that write books the bridge's window in both counters (6,900 Wh against 6,900 Wh).
- **What it costs.**
  - The log: such an update can end a dark slot's condition while it goes on. The condition is logged again once the clock passes the last write.
  - Battery Energy from Grid's row steps back to the update's time, and the next update is held to what Grid Import (Home) counted at it (the check above).
  - Right after an update at which Grid Import (Home) paused, the grid held then is checked against Grid Import (Home)'s import only up to the clock behind, which can cut it. On the plant tests a 6-minute step back cut 73.3 Wh, on a running host and the same at a crash.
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

## 1.216.3

### Battery Energy from Grid takes off only the outlet load a Core's own AC input carried

- **What happened.** Since v1.216.2, a reporting Core's grid is its slot's AC intake less what its own outlets drew that its own solar did not cover. That outlet load was taken off over the whole update, whatever the Core took in at each moment. Outlet load that the Core's battery fed while its slot was idle or exporting was therefore taken off a grid charge in the same update. On the plant tests, outlets on the battery before a charge started booked 625 Wh against 775 Wh with the outlets off. In a 10-minute merged update, eight minutes of battery-fed outlets cut a 2-minute charge entirely (500 Wh against 675 Wh). With the slot exporting first, 975 Wh were booked against 1,020 Wh.
- **The change.** At each moment the outlet load taken off is capped by the Core's own AC input then. That input is read from the same device on the same clock. With no AC input reading, the load is not capped, as before. The cap assumes the AC input includes what passes straight through to the outlets, as Grid to Battery Charge does.
- **What does not change.** A Core with no reading of its own. Its outlets are not seen: what they draw from the slot's intake is counted in Battery Energy In and split with it (at night, as grid), and what its battery feeds them is counted in no counter. The Entities guide now says that only a reporting Core's outlets are taken off. Battery Energy from Solar, every other counter, value, alarm, plan and write, and the options. What is already booked stays.
- **Detail.** The Entities guide (the Energy counters) and chapter 7 of the reference, "Battery Energy from Grid and from Solar".

### Each panel's check on held grid after a failed write

- **What happened.** A write of the two counters can fail. That failed update's window is booked by neither path. Dark-slot grid held from before it was checked together with the next update's entries, over a span that included the failed window. That window's import was counted by Grid Import (Home) but booked by nobody. As a result, intake from another Core could be booked as grid. On the plant tests, 666.7 Wh were booked where the main imported 566.7 Wh over the windows booked. With a paused update after the failed one, 1,083.3 Wh were booked against 816.7 Wh.
- **The change.** A held window from before the window being booked is now checked alone, against the main's import over its own span. When a paused update moves the watermark on, the check's base becomes the running total as it stood at the new watermark, not the older base.
- **Two related fixes.**
  - A panel whose running total was never written (every write of it failed) now has a check of 0 while the base is valid. Before, it fell back to the main's import over the span, the figure the total exists to bound.
  - A failure that ends the whole transaction of Grid Import (Home) and the running total now fails the update with its own error. Before, it was reported as a lost savepoint. Neither value is written, and the next update writes both, as before.
- **The log and the debug page.** A panel's cut and unchecked lines now name "the slots' grid before the check": what was checked, after the outlets and the spans with no total output reading are taken off. They no longer say "the slots' AC intake". On the debug page the field `intakeWh` is renamed `gridBeforeCapWh`.
- **Downgrade.** Going back to v1.216.0 or v1.216.1 loses the dark grid held at the last update before the downgrade, at most the 30-minute hold. That release does not read it, the energy bridge is already past those windows, and on return the records no longer match the watermark. The loss is an under-count, never a double count.
- **What does not change.** The check while every write succeeds, Battery Energy from Solar, every other counter, value, alarm, plan and write, and the options. What is already booked stays.
- **Detail.** Chapter 7 of the reference, "Battery Energy from Grid and from Solar".

### The log's battery-source lines across a downgrade, a failed write and a clock behind

- **What happened.** Five cases were wrong:
  - After a return from a release without the two counters (v1.215.0 or earlier), the conditions under way were read back with their old start and count. No line was logged from the return, though the guide said one is.
  - A failed write still logged its lines. A crash after it then logged the same first line or end line twice.
  - A fault confined to the table that keeps the conditions stopped both counters while it lasted. Those windows were never booked.
  - The first update after a start, with the clock behind the last write, closed every dark slot's condition while it went on. It also stepped Battery Energy from Grid's row back.
  - An episode no update can close, such as a removed panel's, was kept and read back at every start.
- **The change.** The five cases are changed as follows; the second is fixed except after a crash:
  - The table also keeps Grid Import (Home)'s time at the write. Rows are read back only while both counters' rows are as that write left them.
  - The column is added at start to a v1.216.2 table. Its default lets v1.216.2 still run after a downgrade. Rows v1.216.2 wrote are not read back, so a condition under way at the upgrade is logged again once.
  - An update's lines are logged only once its write commits. Otherwise they are dropped, and the conditions stay as the last committed write left them. After a crash that followed a failed write nothing is read back: a condition still under way is logged again, and one that ended at the failed update has no end line.
  - The table is written under a savepoint of its own. A fault confined to it is logged once, and both counters are still written.
  - An update at or before the time of the last write evaluates nothing. Right after an update at which the energy bridge paused, this also left the bridge's window unbooked in both counters, an under-count.
  - Only places still listed are kept. An episode no update can close, such as a removed panel's, lasts until the next restart, not for ever.
- **What does not change.** Everything else. Both counters now book the windows of the third case, which were lost before; with the clock behind the last write the fourth case's change can leave a window unbooked (above). No case above over-counted.
- **Detail.** Chapter 7 of the reference, "Battery Energy from Grid and from Solar".

### The 1.216.2 entry, corrected

The ## 1.216.2 entry below is corrected in place:

- **The log lines.** "What happened" no longer says a stop right after an update wrote an end line for every Core with no reading of its own. On the add-on that never happened: only a test clock gives an update at the very instant of the last one. "The change" now says:
  - after a return from v1.216.0 or v1.216.1, a condition still under way is logged again from the return;
  - after a return from a release without the two counters, it kept its earlier start and count;
  - an update at the very instant of the last one, which only a test clock produces, changes nothing.
- **The check.** Held grid is booked at the next update where Grid Import (Home) and the energy bridge both advance, not only Grid Import (Home). A failure confined to the running total's write leaves Grid Import (Home) written, is logged once, and lowers the check. The exception is a panel with no total yet, whose check was the main's import over the span. A failure that ends the whole transaction writes neither, and the next update writes both. The error logged was the lost savepoint, not the failure's own.
- **Verification.** One probe there is named "a stop at the same instant as a failed write".

### Verification

7,725 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

**Outlets (rv5-outlets).**
- `batterySources.test.ts` gains a test of the cap at each step: by the Core's AC input, after its solar, a reading's hold, and no reading.
- `recorderBatterySources.test.ts` gains four tests. Three fail on v1.216.2: outlets fed from the battery before a charge, the same in a merged update, and an export then a charge. The fourth, a Core back inside the update whose outlets pass through AC it takes at its own input, pins the clip to the intake over the spans with a total output reading.

**The check (rv5-docs-1, rv5-cap).** `recorderBatterySources.test.ts` gains seven tests:
- the two cases of rv5-docs-1 (533.3 Wh and 816.7 Wh, where v1.216.2 booked 666.7 Wh and 1,083.3 Wh);
- a skip across a house row gap, where keeping the older base would book 1,050 Wh against 1,016.7 Wh;
- the energy bridge paused at the failed update. Holding the rest of the update to the import since Grid Import (Home)'s watermark would cut the dark slot's own grid there (450 Wh against 733.3 Wh); that step was not taken.
- a total never written;
- a failure that ends the transaction, against a control run;
- when held grid is booked.

The test of a return after an older release ran now has the older release book only its own window, and asserts that the held windows are booked by neither release.

**The log lines (rv5-ep, rv5-docs-3).** `recorderBatterySources.test.ts` gains fifteen tests:
- six hours of a release without the counters, with a cut and with a panel stall;
- a v1.216.2 database: the column is added once, v1.216.2's rows are not read back, and v1.216.2's own statements still run;
- a crash after an update at which Grid Import (Home) paused (read back);
- a failed write, with and without a crash;
- a fault on the table alone, for an hour and at a paused update followed by a crash;
- the clock 1 ms, 60 s and 10 min behind, after a crash and after a restart;
- a removed panel, and a Core's condition under a slot that lists no Core.

The test that pinned the old coupling (a failed write of the conditions advances neither counter) is replaced. `batterySources.test.ts` gains tests of the held lines and the listed places.

**Mutants.** `mutate-battery-sources.mjs` (116 mutants) gains 23, all killed, and 10 earlier ones are re-aimed at the new code:
- 4 for the outlets;
- 6 for the check;
- 13 for the log lines.

**Plant sweep.** All 800 runs of seeds 1 to 200 pass under both plant checks.

**Replay.** Replayed over the recorded bridge ledger from 2026-10-19 to 2026-12-12, every day is unchanged: 494.76 kWh from grid and 1,274.74 kWh from solar.

## 1.216.2

### Battery Energy from Grid no longer counts what a reporting Core passes to its own outlets

- **What happened.** While a Core reports, Battery Energy from Grid booked its slot's whole AC intake, and that includes the AC the Core passes straight to its own outlets without storing it. v1.216.1 only documented this. On the plant tests, three reporting Cores each took 3 kW at their slots at night and passed 1 kW of it to their own outlets. Over an hour, from Grid booked 9 kWh, but only 6 kWh went into the packs.
- **The change.** A reporting Core's grid is now its slot's AC intake less what its own outlets drew of it that its own solar did not cover. The Core's solar serves its outlets first. The outlets' draw is the Core's total output less its AC output to the panel. Each reading counts for at most 10 minutes, as on the solar side. Some spans have readings from the Core but no total output reading. There, the slot's intake is counted as neither grid nor solar, because what the outlets took is not known. The log says so once per slot, with the energy left out, and again when the reading is back. A span with no reading at all from the Core is counted as before.
- **What does not change.** Battery Energy from Solar, the split while a Core has no reading of its own, every other counter, value, alarm, plan and write, and the options. What is already booked stays.
- **Detail.** The Entities guide (the Energy counters) and chapter 7 of the reference, "Battery Energy from Grid and from Solar".

### Each panel's check on Battery Energy from Grid uses the import Grid Import (Home) counted

- **What happened.** Each panel's check on the slots' grid integrated the panel main's import afresh over each update's span. When the main's rows have a gap, integrating across a boundary inside it does not give what Grid Import (Home) counted in its two windows. So a charge that stopped or rose inside such a gap could book above the import Grid Import (Home) counted for that main. On the plant tests:
  - The charge stopped inside a gap while Grid Import (Home) paused: 825 Wh were booked against 591.7 Wh.
  - The charge rose across a window that lagged: 1,050 Wh were booked against 1,016.7 Wh.
- **The change.** Grid Import (Home) now keeps a running total for each panel, written in the same transaction as the counter. Each panel's check is what that total grew by since grid was last booked, and never more than the main's import over the span. While Grid Import (Home) pauses, a Core with no reading of its own still charges from the grid. That grid waits in the database and is booked at the next update where Grid Import (Home) and the energy bridge both advance. At the first update after a return from an earlier release, the check is the main's import over the span, as before. Either way, any grid that v1.216.0 or v1.216.1 booked over that span while the reporting slots' window was held is taken off. A failure confined to the running total's write leaves Grid Import (Home) written and is logged once; it lowers the check, except for a panel with no total yet, whose check is then the main's import over the span. A failure that ends the whole transaction writes neither, and the next update writes both; the error logged is then the lost savepoint, not the failure's own.
- **What does not change.** Battery Energy from Solar, every other counter, value, alarm, plan and write, and the options. What is already booked stays.
- **Detail.** The Entities guide (the Energy counters) and chapter 7 of the reference, "Battery Energy from Grid and from Solar".

### The log's battery-source lines carry across a restart

- **What happened.** The lines saying when something is counted as neither, and when that ends, were kept in memory, as v1.216.1 said. After a restart, such as an add-on update, a condition still under way was logged again. Its first line gave the restart as its start, and its end line counted only from the restart.
- **The change.** The conditions under way are written with the two counters and read back at start. A condition that spans a restart or a crash keeps one first line and its start. Its end line counts every update and all its energy. No name is stored; names come from the devices again. Only a panel's serial and a slot number identify a condition, never a Core's serial. A Core's condition is stored at the slot the Core is listed at. A Core listed at no slot is kept in memory only, and is logged again after a restart. After a return from v1.216.0 or v1.216.1, a condition still under way is logged again from the return; after a return from a release without the two counters (v1.215.0 or earlier) it kept its earlier start and count, and no line was logged from the return. An update at the very instant of the last one, which only a test clock produces, changes nothing.
- **What does not change.** The two counters and everything else.
- **Detail.** The Entities guide (the Energy counters) and chapter 7 of the reference, "Battery Energy from Grid and from Solar".

### Verification

7,697 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed.

**Outlets (rv4-docs-2).**
- `batterySources.test.ts` gains the outlets' draw left uncovered: with and without readings, solar first, the 10-minute hold.
- `recorderBatterySources.test.ts` gains three tests, each failing on v1.216.1. Three Cores passing 1 kW each to their own outlets book 6 kWh in the hour, not 9 kWh. In daylight, the Core's solar serves its outlets first. Without a total output reading, the slot's intake books no grid while it lasts, said once per slot with the energy, and books again from the first reading.
- The test of a Core not yet counted by Battery Energy In now gives that Core a total output reading. Without one, its slot booked no grid whether or not the Core was counted, so the test no longer checked that rule.

**The check (rv4-cap-1).** `recorderBatterySources.test.ts` gains tests for:
- the two cases above, which held at 591.7 Wh and 1,016.7 Wh where v1.216.1 booked 825 Wh and 1,050 Wh, and a control with no pause;
- a graceful restart between the paused update and the next;
- a return from v1.216.1 after it booked such a window, with a Core feeding another across the panel (the main's import used once) and with every Core dark;
- records left by an earlier release that moved the watermark (not booked twice);
- a failed write at the paused update (nothing booked later);
- a failed write of the running total.

**The log lines (rv4-long-episodes-restart).**
- `recorderBatterySources.test.ts` gains tests for:
  - an over-import cut that spans a graceful restart and one that spans a crash (one first line, its start, and an end line with every update's total and count);
  - six hours of a paused panel with three restarts;
  - a restored condition ended by an update that no longer sees its slot (named again);
  - a return from a release that keeps none;
  - what the table holds (no name, no Core serial; a listed Core's condition read back);
  - a failed write of the conditions, which advances neither counter.
- `batterySources.test.ts` gains the stored rows and their reading back.

**Where the reporting window starts (review vp1).**
- `recorderBatterySources.test.ts` gains ten probes:
  - a failed write, then an update where the energy bridge pauses while Grid Import (Home) advances (two times at which a Core goes dark, each with no stop, a restart and a crash);
  - the watermark's own write failing once;
  - a clock step back after a failed write;
  - a return from an earlier release with the bridge paused;
  - a stop at the same instant as a failed write.
- `recorderBatterySourcesPlantWatermark.test.ts` (4 tests) runs the randomized plant on fixed seeds of its own, 12 per mode. They are the seeds from 1 to 200 that use its check most. Its stricter check requires each reporting window to start exactly at the last reporting update, or at the last failed update at which Grid Import (Home) advanced. It also requires a paused update's write to leave the watermark there.
- All 800 runs of seeds 1 to 200 pass under both plant checks.

**Mutants.** `mutate-battery-sources.mjs` (93 mutants) gains 32, all killed:
- 7 for the outlets;
- 11 for the check, plus 4 earlier ones re-aimed at it;
- 12 for the log lines;
- 2 for where a paused update moves the watermark. The new probes and the stricter plant check kill them; the earlier plant check does not.

**Replay.** Replayed over the recorded bridge ledger from 2026-10-19 to 2026-12-12, every day is unchanged: 494.76 kWh from grid and 1,274.74 kWh from solar. The Cores had no reading of their own over that period, so neither the outlets nor the reporting path appear in it.

## 1.216.1

### Battery Energy from Grid no longer books a skipped period at once when the first update after it is held

- **What happened.** Battery Energy from Grid's rows can fall behind Grid Import (Home): an earlier release ran, a write failed, or the split itself failed. The next update then starts the reporting slots' window at Grid Import (Home)'s watermark, so that period is not booked. When that next update held the reporting slots' window instead (Grid Import (Home) or the energy bridge paused, as at a start before the panel's first reading lands), its write moved the rows on but left the reporting slots' watermark where it was. The update after it then booked the whole period in one go, after a return from an earlier release as far back as the samples are kept. On the plant tests, two hours on an earlier release with three reporting Cores charging at 9 kW added 19.78 kWh after the return where 1.73 kWh belonged; with the Cores dark at 6 kW, 13.18 kWh where Grid to Battery Charge added 1.15 kWh over the same span.
- **The change.** That held update now moves the reporting slots' watermark, in the same write and booking nothing, to Grid Import (Home)'s watermark before it, where the next window would have started. An earlier release's period and a failed write's window are booked by neither path, as v1.216.0 said.
- **What does not change.** Battery Energy from Solar, every other counter, value, alarm, plan and write, and the options. What is already booked stays.
- **Detail.** Chapter 7 of the reference, "Battery Energy from Grid and from Solar".

### The guides and the reference now say what the two counters and the settings check do

- **Battery Energy from Grid includes what a reporting Core passes to its own outlets.** While a Core reports, it books the slot's whole AC intake, which includes AC the Core passes straight to its own outlets and never stores. So it reads above Battery Energy In by that as well as by the charging and conversion losses; v1.216.0 named only the losses.
- **The check against the panel main needs a reading of it.** Over a span with no reading of the main, the slots' intake is booked as grid without that check, and the log says so. The Entities guide said the slots' grid never exceeds the main's import.
- **The log's episodes are per process.** After a restart, a condition still under way is logged again, its open line gives the restart as its start, and its end line counts from the restart.
- **The settings check and the two counters.** It reports them in any Energy setting where Home Assistant's own check does not already report the device class, which it does in a power, flow-rate or water setting. Elsewhere its text names the entity of Power's that belongs there, or says that none does. Chapter 7 section 2.6 no longer says all eight counters go into the Energy dashboard: Grid to Battery Charge, Battery Energy from Grid and Battery Energy from Solar belong in no setting.
- **What does not change.** Every value, alarm, plan and write, and the options.
- **Detail.** The Entities guide (the Energy counters and the Energy settings check), the add-on's Documentation tab, chapter 2 part 2 and chapter 7 of the reference.

### Verification

7,662 server tests pass on CI; four more need pandoc or LibreOffice and run where those are installed. `recorderBatterySources.test.ts` gains three tests, each failing on v1.216.0: two hours on an earlier release and then a first update on return that Grid Import (Home) holds, with the Cores reporting and with them dark (from Grid books only the windows since the return, and with the Cores dark no more than Grid to Battery Charge since then), and a failed write followed by a held update (its window is not booked). The test of two failed writes after the reporting window lagged, then a held update, now requires neither failed write's window booked: 1.70 kWh, where v1.216.0 booked 3.75 kWh. `mutate-battery-sources.mjs` gains one mutant, a held update that leaves the watermark where it was, which the new tests kill. It retires one that the change makes equivalent: the bridge's spans pruned to the reporting window's start rather than to its watermark, which no longer differ once a held update moves the watermark there. Its 61 mutants are all killed.

## Older releases

Earlier releases are in [CHANGELOG-ARCHIVE.md](https://github.com/tesseractAZ/power/blob/main/ecoflow_panel/CHANGELOG-ARCHIVE.md). Every version also has its own notes on the [GitHub Releases page](https://github.com/tesseractAZ/power/releases).
