## 15. Night-Charge TOU Arbitrage Advisor

*Tariff model, worst-case sizing brain, learning ledger, completion-gated scoring, the frozen write-readiness gate, and the supervised bounded write — the engine that recommends (and, when the owner enables a write mode, delivers) a cheap-overnight grid buy sized to hold an outage cushion above the reserve floor.*

On a day a battery shortfall is anticipated, the advisor recommends buying the *right* amount of grid energy in the tariff's cheap window.

- **Cheap window and purpose:** With the built-in APS R-EV preset that is the overnight 23:00–05:00 Mon–Fri; with `ARB_COST_WINDOW` on `super_off_peak` a winter cost charge can take the next day's 10:00–15:00 instead (v1.228.0). The buy is made so the home (a) never imports on-peak (4–7pm on the preset) and (b) carries an **outage cushion** above the reserve floor into the next day. It is framed as much a *resilience* feature as a cost feature.
- **Mode advisory:** The write posture is owned by `NIGHT_CHARGE_MODE`: **`advisory`** (default) never issues a device write — the recommendation is published as HA entities, an API endpoint, a nightly notification and the web card, and an owner-authored HA automation decides whether to act.
- **Mode supervised:** **`supervised`** performs one announced, cancellable, bounded reserve write per charge night with an automatic revert, plus a force-charge that rides the verified write to the night's ceiling when the objective is `cost` and `ARB_COST_MAX_SOC_PCT` is above 50 (v1.165.0), or, with either objective, on a night whose outage line is above what a 50% reserve holds (v1.200.0) (§8b).
- **Mode auto:** **`auto`** is honored only after the readiness gate graduates on actuated-night evidence and operates as supervised until then.
- **The nightly record:** In parallel, every night's plan is frozen into a durable ledger and scored against measured reality, and a fail-closed readiness gate reduces that record into a single "is the accuracy proven enough for unattended writes?" verdict.

The subsystem's modules, shipped incrementally (v1.36.0 tariff → v1.37.0 sizing brain → v1.38.0 ledger + wiring + surfaces → v1.39.x scoring/gate hardening → v1.49.0 sizing-model correction → v1.50.0 supervised write + gate v2 → v1.165.0 force-charge → v1.187.0 pure ledger scoring → v1.189.0 charge cycle + mid-day shadow → v1.191.0 schedule and cheap period from the tariff):

| Module | Role |
|---|---|
| `tariff.ts` | Declarative multi-period, seasonal, timezone-resolved TOU model + `rateAt` resolver (pure) |
| `nightChargeAdvisor.ts` | Pure sizing brain (`computeNightChargePlan`), input assembly, outcome scoring math, actuated-delivery helpers, night-clock bounds, plan holder |
| `nightChargeGate.ts` | Pure write-readiness reduction (v2: actuated-night evidence) over the ledger + readiness holder |
| `nightChargeActuator.ts` | Pure supervised-write decision core: mode resolution, arming from the announced plan, apply/revert decisions (all clocks injected) |
| `nightForceCharge.ts` | Pure force-charge core: gate, just-in-time start, software stop, OFF triggers and wall-clock deadline, `foceChargeHight` backstop sync/restore, step order against the reserve revert |
| `chargeWindows.ts` | Pure: the start of the on-peak period after a charge window (`nextOnPeakStartMs`), stamped on each armed night for the on-peak guard |
| `nightLedgerScoring.ts` | Pure ledger-scoring spans: governed on-peak span, realized cost, delivered-energy hold span, PV verdict set-aside, forecast-span capture gate and repair |
| `nightSchedule.ts` | Pure: the evening job's schedule from the tariff in effect ("The schedule", below) |
| `chargeCycle.ts`, `middayShadow.ts`, `morningRefresh.ts`, `chargeText.ts` / `chargeAnnounce.ts` | The charge-cycle record, the mid-day cycle in shadow, the morning refresh and the day-aware words (parts 2 and 6) |
| `middayEvening.ts` | Whether an evening arms the next day's daytime charge in place of tonight's (v1.228.0, part 6) |
| `recorder.ts` | `night_charge_ledger` / `night_charge_calibration` durable tables + injection-safe upsert |
| `index.ts` (`recomputeNightChargePlan`, `runNightChargeEveningJob`, `runNightActuationTick`, the `nightChargeEnabled` timer block, the status/cancel routes) | Orchestration: 30-min recompute tick, ~21:30 evening job, backfill scorer, premature-capture repair, 60 s actuator, mid-day shadow and morning-refresh ticks, `/api/night-charge/status`, `/api/night-charge/cancel` |

---

### 1. Purpose & safety posture

The binding safety invariants, enforced structurally rather than by convention:

- **The alarm spine never consumes the plan.** The engine reads the same `projection.backupReserveSoc` the reserve-floor alarm (§5) defends — the *same field*, never a divergent copy, and the owner's own value while a write of this add-on holds it up (v1.116.0) — and no figure it plans reaches the floor/runway/SoC alarms.
  - **What the alarms read:** They take from the actuator's record only what its own write did to the reserve (that it stands raised, v1.113.0; the owner's floor, v1.115.0; what it was raised from, v1.226.0: chapter 12, 12h; whether it is a daytime charge's, v1.228.0), so that the raised value is not taken for the owner's floor.
  - **Writes in each mode:** In `advisory` mode (the default) no raise and no force-charge is ever written. In `supervised`/`auto` the actuator's one bounded write raises that reserve for the charge-window span and auto-restores it (§8b), while the floor alarms keep their own independent protection throughout.
  - **Reach of a sizing bug:** A sizing bug here can mis-recommend or mis-charge within the [10, 50] clamp (`RESERVE_WRITE_MIN_PCT` / `RESERVE_WRITE_MAX_PCT`) and, where the force-charge rides, up to its stop. It cannot mis-alarm.
- **Under-buy is a safety miss, not a cost miss.** The outage cushion is an explicit resilience requirement; a confidently under-sized buy leaves the home at the floor with no cushion when an outage hits. Sizing therefore uses **worst-case inputs**: P10 (pessimistic-low) PV and P90 (pessimistic-high) load, with committed EV load placed as a worst-case block.
- **The over-buy ceiling is the deliberate asymmetry.** The floor is sized with P10 PV (never under-buy); the "don't clip tomorrow morning's PV" ceiling is sized with **P90** PV (never over-buy into clipping). Where the two collide on a genuinely tight day, **resilience wins**: the buy is kept, the clip is accepted, and `bindingCap='overBuy'` is surfaced.
- **Emit null over a fabricated number.** An incomplete, incoherent, thin, or climatology-only basis yields a *null plan* (`chargeTonight=false`, every numeric field `null`) — never a best-effort small number the operator might trust as cushion. Where only its solar side is refused, a write mode can plan the outage cushion alone, with no solar credited ("The cushion-only plan", v1.203.0). The same discipline runs through the tariff (`ratesConfirmed=false` ⇒ every `$` output null), the scorer (zero telemetry samples ⇒ `null`, not a "measured" `0`), and the gate (null readiness ⇒ `write_ready` strictly `false`).
- **The gate governs unattended writes only.** `writeReady` gates the `auto` mode alone (`effectiveActuationMode` structurally demotes `auto` to `supervised` until the gate graduates, §8); `supervised` is an explicit owner action in the add-on configuration with a per-night announced cancel window (§8b). The write path shipped in v1.50.0 per the 2026-07-31 amendment to `docs/NIGHT_CHARGE_ARBITRAGE_DESIGN.md`.

---

### 2. Architecture & data flow

```
  SHP2 projection (backupFullCapWh, backupBatPercent,      analytics worker reports
  backupRemainWh, backupReserveSoc)                        probabilisticForecast · forecast
          │                                                multiDayForecast(4d) · evWindowPrediction
          └──────────────┬─────────────────────────────────────────┘
                         ▼
        recomputeNightChargePlan()  (index.ts, every 30 min + evening job)
          tariffModelFromEnv() → periodIdAt = rateAt(...).periodId
          buildNightChargeInputs(deps)   (nightChargeAdvisor.ts, pure)
          computeNightChargePlan(inputs) (nightChargeAdvisor.ts, pure)
                         │
                         ▼
        setLatestNightChargePlan(plan)  — in-process holder (12 h staleness guard)
          ├─→ /api/ha-state + MQTT state payload (nightChargeStateFields)
          ├─→ /api/night-charge/status (index.ts)
          ├─→ web NightChargeCard (Strategy panel)
          │
   ~21:30 evening job (once per site-time day, restart-persistent latch)
          ├─→ recordNightPlanRow() → night_charge_ledger (frozen PLAN columns)
          ├─→ scoreCompletedNights() → OUTCOME + SCORE columns (completion-gated)
          ├─→ computeNightChargeReadiness(readNightLedger(400)) → readiness holder
          └─→ ONE notification (buildNightChargeMessage, dedupId night_charge_plan)
```

Everything below the report boundary is dependency-injected and pure — `computeNightChargePlan`, `buildNightChargeInputs`, `resolveCheapWindow`, `scoreNightOutcome`, `nightWindowBounds`, `medianFilter3`, and `computeNightChargeReadiness` perform no I/O and read no clocks, so the sizing and gating math is provable by unit test.

**Timers** (all created only when `NIGHT_CHARGE_ADVISOR_ENABLED !== 'false'`, all `unref()`'d):

| Timer | Cadence | Work |
|---|---|---|
| Recompute tick | 30 min | Fresh plan → holder; score completed nights; recompute readiness; refresh the status route's in-memory ledger cache |
| Evening-job tick | 60 s | `runNightChargeEveningJob()` (minute-granular fire gate, see below) |
| Actuator tick | 60 s | `runNightActuationTick()`: supervised apply / verify / revert and the force-charge steps (§8b) |
| Mid-day shadow, morning refresh | 60 s each | `runMiddayShadowTick()` (part 6, "The mid-day cycle in shadow"); `runMorningRefreshTick()`, switched off (`LIVE_MORNING_REFRESH`) |
| Boot warm-up | once, +60 s | `repairPrematureNightOutcomes()`; `repairShortForecastSpanOutcomes()` (v1.187.10); `tagKnownFleetMismatchPvRows()` (v1.187.0); a once-per-boot warning for confirmed-tariff periods with no rate (`unpricedTariffPeriods`); fresh plan; score; readiness. This keeps the holder and HA gate fields from being null for up to 30 min after the daily host power-cycle (v1.39.0) |

The recompute tick also refreshes the islanded load that sizes the outage cushion (v1.129.0). Outside the `NIGHT_CHARGE_ADVISOR_ENABLED` block, a 60 s safety tick (`runNightUndoTick`, v1.165.0) runs while the advisor is disabled.

- **What the undo tick may do:** It can only switch a force-charge of this add-on OFF (a trailing leg's included, v1.189.0) and, since v1.227.0, take back a reserve this add-on raised and the panel's own force-charge ceiling it lowered. The actuation tick exists only while the advisor is enabled, and changing the option restarts the add-on: switched off during a charge, nothing lowered the reserve again.
- **Undoing a standing raise**
  - `runReserveUndoStep` marks a night whose raise stands cancelled (not past its close, where only the restore is owed), so its restore is due now. It drives the same actuation step as the feature does (`undoOnly`: the readback, the re-sends, the pages of a restore that does not take, the summary).
  - It does so in `advisory` and with every raise refused, a re-issue too. It waits `NIGHT_RESERVE_COOLDOWN_MS` (5 min) from the last raise on the record: the write path counts its pause between two orders in the process that sent the first, and the restart would forget it.
- **Which writes it acts on**
  - It acts only on a write still open (`revertOutstanding`: a raise not read back as restored, or an attempt the cloud never confirmed, taken back if the panel comes to read its target) and only within `RESERVE_UNDO_FEATURE_OFF_MS` (24 h) of the window's close (`reserveUndoDue`): an older record does not say who has set the reserve since.
  - If it was never read back as restored by then (`undoGivenUp`), one push and the card, for a week, say that nothing more is written, and the cards that promise another try go.
- **Whose value it writes over (`restoreAsksFirst`).** At its moment (the close, a cancel, the grid's loss) a restore goes, unless a foreign value has settled before it. One that comes later asks first: with night charging off, after an order the cloud refused (`revertTriedAtMs`), or more than `FOREIGN_RESERVE_SETTLE_MS` (5 min) past the moment it was due.
- **A foreign value or no reading**
  - A reading that is neither ours nor the value to be restored holds it back, and once it has stood for five minutes it settles the night as foreign, with the push that says so (15-2, "The foreign rule"); a value seen once and gone again does not count towards that.
  - With night charging off none goes on no reading either, nor on an answer the panel sent before this process began (`answerOfBeforeStart`): it does not show what was set by hand in the minute before.
- **Switched on again**
  - Switched on again before this is done, the night stays ended (`switchedOffAtMs`): its restore asks first and waits for a reading up to the close (`nightUndone`), and the ceiling is sent on as with the option off.
  - A night that has raised nothing yet, refused so far or not due, goes on where the option is on again before its last moment to be raised (`goesOnAfterSwitch`: `APPLY_LATE_MS` after the open); later than that, the push about a charge that did not start names the switch.
- **Force-charge first, ceiling last**
  - The force-charge goes off first, as at a close. The ceiling comes last (`ceilingUndoDue`, the same bound; a trailing leg's too), because only an ended night gives it back (`decideForceCharge`, step 3), and the reserve step is what ends it.
  - It is written only over the night's own values (`isNightCeiling`: the one last synced, or the cost ceiling a line night lowers it from), and past the first two attempts every `FORCE_CHARGE_OFF_PERSIST_EVERY_MS` (15 min), as after any night since v1.228.0.
- **Before v1.227.0** the step ran only while slots of ours were on or not read back as off, and the panel kept the night's 80 to 90 % as the limit of a Charge Now by hand.

**The schedule** (`nightSchedule.ts`, v1.191.0). The evening job's clock is data: `nightScheduleOf(model, notify)` keeps the APS R-EV preset's constants verbatim and derives them for any other plan from its **nominal cheap window**.

- **The preset's constants:** The constants are catch-up cutoff 23:00, notify hour at most 22, deferral until 22:30 whatever the notify time, fallback night D 23:00 → D+1 05:00 complete at D+1 21:00, full-window minimum 3 h, force-charge run cap 7 h.
- **The nominal window** is the cheap period's own hours; for `off_peak`, the longest run of hours no period covers. The night of plan date D is the first such window at or after D 12:00, so one that opens before noon opens on D+1.
- **Rules for any other plan**
  - The rules: cutoff = the open, at most midnight. Notify hour = at most the hour before the open, and 22. Deferral = the earlier of fire + 60 min and the open − 30 min. Fallback night = the open, the close and the close + 16 h.
  - Full-window minimum = the lesser of 3 h and the window's length. Run cap = the greater of 7 h and the window's length + 1 h. A clamped notify hour on another plan raises the repair issue `night-charge-notify-after-window` and a start-up warning.
- **The night bound** (`chargeWindows.ts cheapNightOf`): on any plan but the preset, a window is one night of the cheap period, a run of it inside the nominal window that ends where the next night's opens, so an off-peak run longer than a night (a weekend with Mon–Fri on-peak: Friday 19:00 to Monday 14:00) is planned one night per evening.
- **Without the bound, and the preset:** Unbounded, Saturday's and Sunday's plans resolved a window that had opened a day earlier, which a write mode refuses. The preset has no bound (golden G4); a daylight-saving change stays inside its night.
- **What stays constant:** Every rule gives the preset's constant on the preset's window except the deferral at a notify time other than 21:30, which is why the preset carries its constants. `LONG_GAP_MS` (24 h: a skipped night, for any daily window), `PRE_PEAK_SURPLUS_MAX_HOURS` and `SCORE_SPAN_AFTER_CLOSE_MS` are measured from the window itself and stay constants.

**The evening job** (`runNightChargeEveningJob`). Fires at most **once per site-time calendar day**, keyed by a restart-persistent latch file (`.night-charge-latch.json` beside the DB, atomic write, in-memory mirror so no request/timer performs an unbounded filesystem read).

- **The fire window** is `[NIGHT_CHARGE_NOTIFY_HOUR:MINUTE, window start)` in site time (default 21:30; the window start is 23:00 with the APS R-EV preset and the cheap window's start with another plan, at most midnight); a re-entrancy guard prevents a slow run (awaited analytics + weather + notify) from overlapping the next 60 s tick (v1.39.0).
- **Order of the steps**
  - In order: recompute fresh plan → record the plan row → score completed nights → recompute readiness. Then, with `ARB_COST_WINDOW` on `super_off_peak`, decide on the next day's daytime charge (v1.228.0, part 6) → send **one** notification → latch *only after a successful send*.
  - A failure retries on the next tick within the window. Since v1.213.0 a failed push on a night with a write to arm goes on to the spoken notice ("A push that fails", below).
- **Deferral**
  - Before 22:30 with the preset (`NIGHT_PLAN_STALE_DEFER_UNTIL_MIN`) the job **defers** while the panel reading is stale (v1.174.0) or the basis is incomplete for a transient-shaped reason (`eveningBasisDefers`, v1.186.5). Another plan uses, in place of 22:30, the earlier of the fire time plus 60 minutes and the window start less 30 minutes.
  - Before that same time the job also defers while last night's write is still open (`armOpenItem`). It does so for ten minutes from a start (`OPEN_NIGHT_WAIT_MS`, v1.227.0), since the open write would refuse the arm for good.
  - It does so for five from the acceptance of that write's restore (`isRevertSettling`, v1.228.0), since the arm would replace a record whose restore has not read back.
  - A deferral writes no plan row, sends no notification, sets no latch and cancels no prior arm; the minute tick retries, and from 22:30 the night is decided on what is known.
- **A prior night's arm:** A prior night's never-applied arm that tonight's plan does not supersede is cancelled (`cancelStalePriorArm`, v1.171.1).
- **Past the cutoff** (23:00 with the preset) the notify is skipped-and-latched — a plan pushed after charging should already have begun is worse than none — but scoring and readiness still run, so a missed notify window can never orphan a night's outcome (an MNAR bias in the gate's evidence).
- **Time zone:** All local-time gates resolve via explicit `Intl` parts in the site time zone (`SITE_TIMEZONE`, else the container's `TZ`, which the Supervisor sets to Home Assistant's zone, else `America/Phoenix`; resolved once at start, v1.191.0), never the host clock.
- **The plan kept on disk:** The freshest pre-window plan (with its ledger extras) also persists to disk on every recompute (`.night-charge-plan.json`, atomic write, v1.40.0); when the live record window is missed entirely (a restart or update between 21:30 and 23:00), the next run records the persisted plan with its original `generatedAt` — the plan row survives, timestamps are never backdated.

**A push that fails (v1.213.0, `eveningNotice.ts`)** no longer skips the spoken notice. A notice the speakers confirmed (`ok` and `verified`) arms the night alone: the card's cancel works as on any night, and the push is sent again every minute to the cutoff while that arm stands.

- **Timeouts, and push before card:** A dispatch that timed out is not a confirmation here. On a write to arm the push goes first and the Home Assistant card only once it has (`notify.sendPushThenCard`), so a failed push never leaves the card reading "armed".
- **A card that is owed:** A card that fails after the push went is owed (`cardOwed`) and posted again each minute while the arm stands (`owedCardStands`: this evening's own, not cancelled, to the day's end; a card is silent, so the cutoff that ends the owed push does not end it).
- **With neither channel through**
  - "Tonight's charge is not armed yet" goes up before the speakers are tried, and the plan's card is put back on their confirmation.
  - With neither through, nothing is armed and the job tries again: the push every minute; the speakers at most every 15 minutes (`SPOKEN_NOTICE_RETRY_GAP_MS`), and only after an attempt that did not go out.
  - One that went out unconfirmed may have been heard, so it is not said again (`spokenNoticeDue`), and the card says that what it announced is not armed.
- **Next spoken attempt**
  - The card names the next spoken attempt only where one will be made and can play (`nextSpokenNoticeAtMs`: the speakers on, the attempt's whole run, `SPOKEN_ATTEMPT_SLACK_MS` from its due time, outside quiet hours and before the cutoff minute).
  - A minute that defers on a stale panel or a waiting basis replaces it with one that promises nothing until the plan can be made, and keeps the warning about a notice that went out unconfirmed.
- **No replay of the notice:** Where the speakers are the arming channel the broadcast monitor replays nothing of the notice, by any of its retry paths (`announce`'s `selfRetried`): a replay it never reports back could tell the house of a charge that never arms.
- **With the speakers alone:** With `NOTIFY_CHANNEL` `none` the speakers are the channel chosen: a notice that went out arms as through v1.212.1, a timed-out one included (`spokenNoticeArms`), and one that did not go out latches the evening unarmed.
- **At the cutoff** a last message says the charge did not arm. A midnight cutoff, which `siteMinuteOfDay` (0–1439) never reaches, is closed at the next day's first tick (`closePastUndeliveredEvening`). On a line night the "no write is armed for the outage line" warning still goes, since the push that would have said so never went.
- **Replaced cards and superseded arms:** A hold reached after an undelivered attempt with `NIGHT_CHARGE_NOTIFY_ON_HOLD` off replaces the card. An earlier evening's arm is called superseded only once the one that replaces it is announced.

**A cancel while the charge is being announced (v1.213.1).** The arm goes on record only once it is announced, about a minute after the push that says it can be cancelled. Until then the record is an earlier evening's.

- **Before v1.213.1:** A cancel pressed in that minute was set on that record and answered as done, and the job then put tonight's arm on record over it: as on a Sunday evening, when Saturday's arm for the same Monday window is the record, the charge ran.
- **How a cancel is taken:** From the first attempt to the evening's latch the job now holds the arm it is announcing (`ArmAnnouncing`), and the cancel route answers for it (`armBeingAnnounced`). Tonight's arm goes on record cancelled. An earlier evening's arm for the same window, if it never wrote and was not cancelled itself, is stamped `cancelled by a person, as the <date> plan for the same window was announced`.
- **What the job reads back:** The job reads that back after the recompute, after the push and after the speakers (`eveningArmCancelled`: the record is this evening's and is cancelled), and at the head of every minute. It then latches the evening, arms, pushes and speaks nothing more (a notice already handed to the speakers is heard to its end), and replaces the card (`closeCancelledEvening`).
- **Between or before attempts:** A cancel pressed between two attempts of an evening neither channel announced ends that evening too. A cancel before the first attempt is of the earlier evening's arm alone: tonight is planned and announced as usual.

**The speakers' own replay of the notice (v1.213.1).** Beside a push that went, the broadcast monitor replays a notice that failed (chapter 10, 2.5). Such a replay was never checked against the charge, so a notice could be spoken minutes after its charge was cancelled. The job now passes `announce` a test (`replayStale`, `spokenReplayStale`), asked when the replay would run: it is dropped when the charge is cancelled or is no longer the one on record, or when less than `SPOKEN_ATTEMPT_SLACK_MS` is left before the time it gives to cancel by.

**Limits.** With a midnight cutoff, a cancel pressed after midnight, while the day's last attempt is still being announced, is for the record in place and not for that attempt's arm, which can be cancelled once it shows.

- **After a restart:** Attempts are kept in memory: a restart starts them over, and one across the cutoff leaves the last "not armed yet" card standing (true, and its retries already past). An owed push or card is in memory too: a restart after the arm drops it.
- **After midnight:** An owed card is not tried after midnight, so one owed in a midnight cutoff's last minute, or through an outage that runs past midnight, leaves the earlier card standing.
- **An unconfirmed notice:** A notice that went out unconfirmed after a failed push leaves the night unarmed, and only the card says so.

---

### 3. The tariff model (`tariff.ts`, v1.36.0)

A declarative, pure TOU model — periods, seasons, holidays, timezone — plus the `rateAt(model, tsMs)` resolver. `buildApsREvModel(rates)` constructs the built-in preset, and the plan in force while `TARIFF_PLAN` is unset or `aps_r_ev`, **APS Rate Schedule R-EV** (four periods, two seasons, no demand charge); `flat`, `two_tier` and `custom` plans are built from their own options instead:

| Period id | Local window | Days | Seasons | Notes |
|---|---|---|---|---|
| `on_peak` | 16:00–19:00 | Mon–Fri | year-round | `onPeak: true` (drives the `isOnPeak` back-compat flag) |
| `super_off_peak` | 10:00–15:00 | Mon–Fri | winter only | overlaps solar |
| `overnight` | 23:00–05:00 (wraps) | Mon–Fri | year-round | **the cheap charge window the advisor sizes against** |
| `off_peak` | catch-all | — | — | all remaining hours, all weekends, observed holidays |

The ids are named once, `APS_PERIOD` (`tariff.ts`): `buildApsREvModel` builds its periods from it, and the planner's cheap period, the nightly plan's tariff snapshot, the `/api/tariff` view (`tariffPricingView`) and the window chooser compare `rateAt(...).periodId` against it rather than a string literal.

Holidays (v1.187.13): the APS model's `holidays` default to `APS_OFF_PEAK_HOLIDAYS` (`TARIFF_HOLIDAYS` replaces them with `none` or a list of dates).

- **Rule and years:** The default is Rate Schedule R-EV's rule (A.C.C. No. 6152, effective 2024-03-08), computed for 2015–2045 by `apsOffPeakHolidays(year)` and, since v1.191.0, for any later year on demand (`isModelHoliday`).
- **The days**
  - New Year's Day, Cesar Chavez Day (Mar 31), Juneteenth, Independence Day, Veterans Day and Christmas Day are observed on the Friday before a Saturday or the Monday after a Sunday.
  - Martin Luther King Day and Presidents Day (3rd Monday of January / February), Memorial Day (last Monday of May), Labor Day (1st Monday of September), Indigenous Peoples' / Columbus Day (2nd Monday of October), Thanksgiving (4th Thursday of November). Christmas Eve and New Year's Eve on the day itself.
- **Effect on prices:** A holiday is off-peak all day — no on-peak, overnight or super off-peak hour — so the night-charge window search (`periodId === 'overnight'`), the on-peak checks and the ledger pricing all see it. Until v1.187.13 the list was empty and a holiday was priced as an ordinary weekday.

Seasons (v1.187.10 — billing cycles, by usage month): `APS_SUMMER_MONTHS = [4,5,6,7,8,9]` (April–September usage); the rest is winter. `TARIFF_SUMMER_MONTHS` sets another range, which may wrap the year.

- **How APS bills:** APS bills May–October at summer rates and November–April at winter rates, and each bill covers the usage since the previous meter read, early in the month — so summer usage runs from the early-April read to the early-October read (the 2026-10-02 APS notice: winter rates from the November billing period, the winter 10:00–15:00 super-off-peak in effect).
- **Until v1.187.10** the months were read as if they were bills (`[5..10]`), so October usage priced as summer — summer on-peak, no super-off-peak tier — and April as winter; `analytics.ts` also carried its own calendar May–October test for the two-tier basis.
- **One season source:** `seasonAt(model, tsMs)` = `seasonOf(localParts(tsMs, model.timezone).month, model.summerMonths)`, read by `rateAt` (same function on the same local month), `resolveTariffCents` (`apsSeasonIsSummer`), the `/api/tariff` view (`tariffPricingView`) and the nightly plan's tariff snapshot (tests: `tariffBillingSeason.test.ts`).
- **Approximation:** the boundary is the 1st of the local month; the real one is the meter-read day, which falls in the first days of the month and varies by billing cycle, so the first few days of April and of October can be seasoned one cycle off (± the read day; inert while rates are unconfirmed).
- **Older ledger rows:** Ledger rows captured before v1.187.10 keep the cost they were priced with, except the rows the one-time forecast-span repair re-captures (`repairShortForecastSpanOutcomes`, §7): their `realized_cost_cents` is re-priced by `rateAt` on the current season map, so a span in October is priced at winter rates — NULL with an unpriced note where a winter rate is blank.
- **Blank winter rates:** With the winter On-Peak / Off-Peak options blank, only `resolveTariffCents` (the KPIs) falls back to the flat default; `rateAt` leaves those hours unpriced, so `tariff_rate_now_usd_per_kwh` (Grid Rate Now) reads unknown outside the overnight period and every October ledger row's realized cost is NULL.
- **Holidays:** `holidays` (local `YYYY-MM-DD` strings, all-day off-peak, checked *before* every specific period) defaults in `buildApsREvModel` to the R-EV rule list `APS_OFF_PEAK_HOLIDAYS` (v1.187.13, above) unless the rates name their own list; `flatTariffModel` carries none.

**Resolution algorithm** (`rateAt`): resolve the instant into local parts via a memoized `Intl.DateTimeFormat('en-US', { timeZone, hourCycle:'h23' })` `formatToParts` (one formatter per timezone; never the host clock, so a container in another zone cannot bleed a rate boundary).

- **Day of the week:** Derive day-of-week from the *resolved calendar date* via `Date.UTC(y,m-1,d).getUTCDay()` rather than an ICU `weekday` part — a degraded/small-ICU runtime that dropped the part would otherwise collapse every weekday to Sunday and silently misprice every on-peak/overnight hour as weekend off-peak (fail-safe by construction).
- **Order of the checks:** Then: holiday check → first matching period in priority order (season gate, weekday gate, `inHourWindow` with wrap-around: `start>end` wraps past midnight, `start===end` means all 24 h) → the `off_peak` catch-all.

**★ Per-instant weekday semantics (load-bearing).** A period's `weekdays` gate is evaluated against **each instant's own** local day-of-week, not the day the window "started". The wrap-around overnight window therefore resolves literally: Fri 23:00 *is* overnight (Friday is Mon–Fri) but Sat 00:00–05:00 is **off-peak** (Saturday is a weekend); likewise Sun 23:00 is off-peak while Mon 00:00–05:00 is overnight. Whether real APS billing treats Friday-night→Saturday-morning as a single overnight block is an **open tariff question** only a bill can settle (see §11); the model's reading is the defensible default consistent with "off-peak = all weekends".

**Rates-unconfirmed ⇒ `$` outputs null.** Every period carries per-season `centsBySeason` values that default to `null`, and the model carries `ratesConfirmed` (default `false`).

- **While rates are unconfirmed:** While `ratesConfirmed=false`, `rateAt` resolves `centsPerKwh` to **null for every period regardless of the numbers in the model**, and `buildApsREvModel` also nulls `fixedDailyCents` — an unconfirmed model can never leak a fabricated basic-service charge or energy rate into a cost consumer. The returned `RateSlice` mirrors `ratesConfirmed` so a consumer can distinguish "null because unconfirmed" from "null because this confirmed period has a missing-season data gap".
- **The charge window:** `periodId` is **structural** and needs no confirmed rate — which is what lets the advisor resolve the charge window while every `$` output stays null.
- **Flat and unreadable tariffs:** `flatTariffModel(cents)` is a single rate in the same shape. A tariff setting that cannot be read is never replaced by the preset: `failClosedTariffModel`, built on it, has no period, no rate and no cheap window, so the plan holds (v1.191.0, chapter 7).

**Env mapping** of the preset's rates (`apsREvRatesFromEnv`, `tariff.ts` — moved from `index.ts` in v1.70.0 so every consumer shares one reader; the one model reader is `tariffModelFromEnv`): empty-string/unset options read as `null` (unconfirmed).

| Env option | Fills |
|---|---|
| `TARIFF_APS_ONPEAK_SUMMER_CENTS` / `TARIFF_APS_ONPEAK_WINTER_CENTS` | `on_peak` summer / winter |
| `TARIFF_APS_OFFPEAK_SUMMER_CENTS` / `TARIFF_APS_OFFPEAK_WINTER_CENTS` | `off_peak` summer / winter |
| `TARIFF_APS_OVERNIGHT_CENTS` | `overnight`, **both** seasons (one env, same rate) |
| `TARIFF_APS_SUPEROFFPEAK_WINTER_CENTS` | `super_off_peak` winter (summer stays `null` — the period is winter-only) |
| `TARIFF_APS_RATES_CONFIRMED` | `ratesConfirmed` (`'true'` only) while `TARIFF_RATES_CONFIRMED` is unset; set, that key decides for any plan (`tariffRatesConfirmation`) |

---

### 4. Input assembly — the worst-case basis

`recomputeNightChargePlan()` (`index.ts`) assembles `NightChargeInputDeps` from live state, then hands off to the pure `buildNightChargeInputs` → `computeNightChargePlan`. It returns `null` (no plan recorded, holder untouched) when inputs cannot be constructed at all — SHP2 projection missing, or `backupFullCapWh`/`backupBatPercent`/`backupReserveSoc` absent (design invariant I5) — and `'panelStale'` on a stale panel reading (v1.174.0: the tick keeps its plan, the evening job defers).

**Battery state.** `fullKwh = backupFullCapWh/1000`, `socNowPct = backupBatPercent`, `reserveFloorPct` = the owner's floor (`ownerReserveFloorPct`: `backupReserveSoc`, or the prior value while a write of this add-on holds or is settling it, v1.116.0). SoC coherence (I11): `socCoherent = |remainWh/fullWh·100 − socNowPct| ≤ 8` — the same %-vs-Wh cross-check discipline the SoC alarm uses; `false` forces a null plan downstream.

**Efficiency seams** (injected, never hard-coded downstream): `legEff = √DISPATCH_ROUND_TRIP_EFFICIENCY ≈ 0.927` (charge leg — the pack stores `legEff` of what reaches the charger and, since v1.194.0, of a PV surplus in every walk; `DISPATCH_ROUND_TRIP_EFFICIENCY` defaults 0.86, §7) and `dischargeEff = RUNWAY_DISCHARGE_EFFICIENCY` (default 0.94, the runway DC-bus discharge tax, §5).

**The conservative band** (within ~24 h, authoritative): for each probabilistic-forecast hour with a matching day-ahead hour, `pvP10W = p10W` and `loadP90W = forecastLoadW × loadP90Factor`.

- **The load factor:** Since v1.106.0 `loadP90Factor` is `calibratedLoadBandFactor` over 120 days of ledger `load_err_frac`: 1 + the nearest-rank 80th percentile of the absolute error. It is floored at `ARB_LOAD_P90_FACTOR` (default 1.15), capped at `ARB_LOAD_P90_CAP` (default 2.0), and below 10 samples it is the floor alone (§8).
- **EV block and missing hours:** The day-ahead load already folds an *expected-value* EV block (`predictedEvLoadW`) into `forecastLoadW`, so `embeddedEvW = predictedEvLoadW × factor` is carried alongside for de-duplication. Hours with no load side are skipped — the band must carry both.

**Beyond the band**: multi-day rollup hours, widened per day by `√daysAhead`: `pvP10 = pvW·max(0, 1 − errHalfFrac·√daysAhead)`, `loadP90 = loadW·(1 + errHalfFrac·√daysAhead)` where `errHalfFrac` is the probabilistic forecast's realized daily error half-width. The merge is keyed by hour timestamp and **the band always wins** where both cover an hour.

**Cheap-window resolution** (`resolveCheapWindow`, `chargeWindows.ts`, re-exported by `nightChargeAdvisor.ts`): scan the injected `periodIdAt` resolver forward hour-by-hour (default 30 h) for the next contiguous run of the plan's cheap period id (`tariff.ts cheapPeriodIdOf`: `overnight` with the preset, the period a custom plan flags `cheap`, or `NIGHT_CHARGE_CHEAP_PERIOD`; a plan with none resolves no window, and the plan holds).

- **Who reads the period id:** Every planner path reads that id at each evaluation: the window, the horizon end (`nextChargeableOpenMs`), the cycle chooser, the long-gap scan and the scorer's on-peak attribution (`ledgerCheapPeriodIds`). Until v1.191.0 these paths named `overnight`, so a custom plan's cheap period had no window unless it was called that.
- **End of the run:** A run's *end* is scanned up to 24 h past the run's own start so a run straddling the scan edge is not truncated (v1.39.0). A Saturday-evening scan finding Monday 00:00 at hour 27 of 30 must still report the close as 05:00, not 04:00.
- **Scan from inside a window:** When the scan instant is already *inside* a cheap window (the recompute tick runs around the clock), the resolver walks **back** to the window's true start so the reported `window_start` is the real 23:00, not the live mid-window clock (display honesty). A pathological always-cheap resolver is bounded at 25 h.

**`nextRechargeMs`** = the start of the *next* cheap window after tonight's (`nextChargeableOpenMs`, `chargeWindows.ts`: under the overnight cycle, the separate 96 h overnight scan) — the horizon end. Tariff-based and deterministic: a single transient sunny hour, or a central-forecast pv≥load crossing that the P10/P90 sim would still be draining through, cannot truncate the multi-day carry. On a weekday this lands ~tomorrow night; across a weekend it produces the 24–50 h carry described in §11.

**Morning-PV ceiling headroom**: `morningPvSurplusP90Kwh = Σ max(0, p90W − forecastLoadW)/1000` over `[windowEnd, windowEnd+14 h)` — P90 (best-case) PV by design, so the ceiling never over-buys into clipping. `null` when the band doesn't cover the span (ceiling simply not applied). The sums (P90 and the P50 the cost ceiling uses) are `pvSurplusFromBand` and the span `surplusSpanEndMs` (`chargeTaper.ts`); for a super off-peak window the span is the window close to the on-peak start (15:00–16:00 on a weekday).

#### The charge cycle: overnight or mid-day (`chargeWindows.ts`)

A charge cycle is planned at ~21:30 and holds one or two legs, applied in order. Every cycle the add-on arms is one leg: the overnight window carries the buy or, with `ARB_COST_WINDOW` on `super_off_peak`, the APS super off-peak window of the next day (10:00–15:00 Mon–Fri in winter; "The daytime charge in place of tonight's", below). The full mid-day cycle has the overnight window before it as a resilience-only **backup** leg (it writes the reserve, never force-charges). `chooseChargeCycle(model, nowMs, config)` decides which, structurally, from the calendar:

- **cost** — the first `super_off_peak` run within `CHARGE_CYCLE_SCAN_HOURS` (30 h; the run in progress, mid-window) when the configuration asks for a mid-day buy (`middayConfigGate`: cost window `super_off_peak`, objective `cost`, `ARB_COST_MAX_SOC_PCT` above 50) and the run is not vetoed (`middayRunVeto`). Otherwise the overnight window the planner has always resolved.
- **backup** — with a mid-day cost leg, the overnight run that ends by its start (none for a plan made after that run, e.g. a 06:00 recompute).
- **The 30 h scan** is what keeps the weekend and the evening before a holiday on the overnight cycle: from a 21:30 plan the next morning's run is 12.5 h out, Friday's next run (Monday 10:00) 60.5 h and Saturday's 36.5 h. Sunday evening plans a backup Monday 00:00–05:00 and the cost leg Monday 10:00–15:00; Monday to Thursday a backup 23:00–05:00 and the cost leg the next day. An R-EV holiday has no super off-peak hours and no overnight hours, its 23:00 hour included.
- **The season grace** (`seasonGraceActive`, `SEASON_GRACE_DAYS` = 7): usage from October 1 to the meter read is billed on a summer cycle, which has no super off-peak period, so runs in the first seven days of the first winter month stay overnight.
- **The rate veto** (`superOffPeakRateVeto`) is the one rate check: confirmed rates that put super off-peak at or above overnight. Unconfirmed or missing rates never veto.
- **Per leg** (`legObjective`, `legForceChargeEligible`): the backup leg is sized for resilience and never force-charges whatever is configured; the cost leg keeps the configuration.
- **`nextChargeableOpenMs`** — the next window a cycle can charge in: the overnight run, and with mid-day buys an unvetoed super off-peak run (vetoed runs are stepped over). After a mid-day window that is the same evening's 23:00.
- **`planDateOwningCycle`** — the plan date a cycle belongs to: the evening that plans it. Before the evening's plan time, a cycle whose first leg starts before it (a mid-day leg recomputed at 06:00) is still last evening's.

With `ARB_COST_WINDOW` unset every live plan uses `OVERNIGHT_CYCLE`: the chooser then serves only the shadow that computes the mid-day cycle beside the live one and writes nothing (chapter 15 part 6, "The mid-day cycle in shadow"), and `nextChargeableOpenMs` is the overnight scan above (tests: `chargeWindows.test.ts`, every evening of the 2026-27 winter against an independent calendar; `legacyIdentity.test.ts`).

**Committed-EV worst case**: from the EV window prediction report — `p90SessionKwh` (the P90 session energy, **not** the probability-weighted expected value), `chargeStartMs` = the first upcoming/ongoing predicted session (floored to ≥ the current hour), `sessionCount`. Placement (in `buildNightChargeInputs`) lays the P90 energy down from the predicted charge hour forward, capped at `EV_MAX_LOAD_W` (default 11 520 W) per hour, spilling into later hours until exhausted, and bounded to the next-24 h band region (beyond-24 h rollup hours already embed typical EV in their `loadW` and are not de-duplicated — adding the block there would double-count).

**★ EV strip/re-add atomicity.** The embedded expected-value EV is stripped from the base load **only** on the hours the committed P90 block actually covers, hour-by-hour, atomically with the re-add: `loadP90W = max(0, loadP90W − embeddedEvW) + addW`.

- **Hours that keep their EV:** Hours before the block, after it exhausts, or beyond the band keep their embedded EV untouched. Stripping without replacing would erase a real charging night from the sizing basis and under-buy — a safety miss — so "never strip without replacing" holds **per-hour**, not per-plan (v1.39.0; the earlier whole-band strip erased *other* predicted sessions).
- **An unusable EV power:** A degenerate `evMaxLoadW` (≤ 0 / NaN) would make every placement hour add 0 W while still stripping. It is treated as "cannot place" and the embedded EV is kept.
- **A charge already running:** v1.228.0: a block that is the rest of a charge that is running also replaces the forecast's hours of that same charge behind it, and is not drained in the hour in progress again. That block is `NightEvCommit.rest`, only on a night left without a charge ([part 6](15-6-night-charge-daytime-cycle.md)).

**Confidence tier**: `forecast` when the whole horizon (through `nextRecharge`) is inside the real-weather horizon; `climatology` when there is no weather-backed day-ahead forecast at all *or* the charge window itself lies past the weather horizon; `mixed` when only part of the horizon runs past it (the weekend carry beyond the ~4-day forecast).

**`basisComplete`** = `forecastPresent && confidenceTier !== 'climatology' && calScoredDays ≥ 4 && bandCoverageFrac ≥ BASIS_MIN_BAND_COVERAGE` — the probabilistic band must have ≥ `NIGHT_PROVISIONAL_MIN_CAL_DAYS = 4` scored calibration days *and* realized in-band coverage ≥ **78%** (`BASIS_MIN_BAND_COVERAGE = 0.78`, `nightChargeAdvisor.ts`) before the advisor will size anything on it.

- **Exact share since v1.216.6:** Since v1.216.6 the coverage is the exact share, `bandCoveredDays / calScoredDays` (`bandCoverageFracOf`, analytics.ts), for the basis selector's gate and the planner's alike; until then both read `bandRealizedCoveragePct / 100`, a whole percent, so 21 of 27 days (77.8%) read 78% and passed. The 2026-12-14 evening's panel band passed on 21 or 22 of 27; its share was not logged.
- **In the log:** The evening's `plan row recorded` line now ends with the band the plan was sized on, for example `bandCoverage=23/27 (85.2%; the solar basis needs 78%) bandSigmaCal=1 (saturated)` (`planBandLogText`; no ledger column). A panel band the gate refuses is not that band: its share is in the refusal (below), and the published band's figure follows, none while that band has no scored day.
- **Day counts and bands:** From 4 to 13 scored days the plan is sized on the **provisional band** below; from `NIGHT_MIN_CAL_DAYS = 14` on the band as published, exactly as before the provisional band existed. `false` forces the null plan or, in a write mode on a fresh panel, the cushion-only plan below (v1.203.0).

`calScoredDays` counts only days on which every Core the day is measured on reported at least 80% of the daylight hours and, where the membership record covers the day, on which the recorded pool held every current home Core, in person or through the Core then in its panel slot (the forecast skill's roster, [chapter 3](03-solar-forecast.md)).

- **Days before the record** (`unrecordedRosterDays`: a fresh install, a lost file, entries past the 64-entry cap) count on telemetry coverage alone, measured on the current home Cores.
- **After an added Core:** After a Core is ADDED through a slot nobody held, the recorded days before it do not score. The gate therefore stays false until 4 days on the new set of Cores are scored (a provisional plan), and the band as published returns at 14. That is at least four days and two weeks respectively, and longer for each day lost to weather or a telemetry gap.
- **After a swap or removal:** A like-for-like swap (a Core into the slot a departing Core held, taking over its PV array) loses the day of the swap, and any day before it on which no fresh panel reading confirmed the record (a swap made while the panel was cloud-offline is recorded only when it next reads fresh); a removal loses none.

**The provisional band** (`PROVISIONAL_BAND_WIDEN`, `buildNightChargeInputs`). A day on which a home Core had no readings is a coverage gap and does not score, so after a stretch of cloud-offline Cores the 14-day gate refused every plan for about two weeks after they reported again, and the backup pool spent those nights at its reserve floor.

**First plan after an outage:** Counting from the day they report again (R, itself normally a gap) after an outage long enough that the covered days before it have left the 30-day window: the 14-day gate first plans on the evening of R + 15, the 4-day one on the evening of R + 5.

While covered days from before the outage are still inside the window they count too, so the 4-day gate can plan on the return evening itself.

Both are lower bounds: a day scores only when it is also weather-covered and on the roster with more than 0.5 kWh of actual and predicted PV, and the first evening needs the forecast refitted on the returned Cores.

**The wider band:** While fewer than 14 days are scored the plan is sized on a deliberately wider solar band, by a factor

    k(n) = t0.90(n − 1) · √(1 + 1/n) / (t0.90(13) · √(1 + 1/14))

the Student-t predictive inflation of a scale estimated from n days, normalised to exactly 1 at 14 (the √(1 + 1/n) because the P50's own bias correction is fitted on the same recent days):

| Scored days n | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14+ |
|---|---|---|---|---|---|---|---|---|---|---|---|
| k(n) | 1.3102 | 1.2018 | 1.1407 | 1.1013 | 1.0738 | 1.0535 | 1.0379 | 1.0255 | 1.0154 | 1.0071 | 1 |

Below 14 days the band is the raw one (the calibration below cannot engage), not an order statistic of the n errors, so k is a deliberate inflation of the right form rather than a derivation.

- **Why it starts at 4 days:** 4 is where the table starts: the maximum of n exchangeable daily errors covers a new day with probability n/(n + 1), 0.75 at 3 and 0.80 at 4, and at 4 the 78% coverage gate needs every scored day inside the band — 3 of 4 is 75% and refuses.
- **The alternative:** `√(14/n)` (1.87 at 4) was the more conservative alternative; on a raw lower half-width of 0.40–0.55 it puts the P10 at 0 on most daylight hours.

Where k applies — the planner only:

- **Band hours**: `P10′ = min(P10, max(0, P50 − k · (P50 − P10)))` (`provisionalP10W`): the band's lower half-width × k below the median, never above the published P10, never below 0. An hour with no P50 gets 0, and its P50 walks (the expected carry, window lift and just-in-time start) keep the published P10 they read in the P50's absence, so that hour's 0 does not reach the expected figures.
- **The beyond-24 h carry**: widened by `k · H · √daysAhead`, where H = Σ max(0, P50 − P10) / Σ P50 over the band (`bandLowerHalfFrac`; 1 when the band holds under 0.5 kWh of P50). Below 14 days `realizedDailyErrHalfFrac` is null and index.ts passes 0, so before the provisional band such a carry was not widened at all; from 14 the realized half-width is the widening, as before.
- **The long-gap headroom**: index.ts hands the planner the pre-peak hours it sums the P10 surplus over, each with its P50 (`prePeakSurplusBasis`), and a provisional plan sums the surplus again on the widened P10 (none handed: the headroom is set aside, the full long-gap buy).

What stays: the coverage gate is judged on the published band, before any widening, so the widening never helps a plan pass.

- **Figures left alone:** P50 and P90 are not touched, nor is the band the forecast publishes, its display, the alarms, or the ledger's `pv_p10/p50/p90_kwh`: `pv_in_band` keeps its meaning and `CURRENT_ALGO_VERSION` stays 3 (no scored column changes formula); `cal_scored_days` records n, from which k follows. A provisional night is an ordinary ledger night.
- **The readiness gate** is not part of this: it never blocks the write (a BLOCKED or LEARNING verdict demotes `auto` to `supervised`, the same announced, cancellable write — [chapter 15 part 2](15-2-night-charge-writes.md)), so a provisional plan that arms is written.
- **From 14 scored days** nothing here runs and every plan is byte-identical to the planner before it (`legacyIdentity.golden.json`; `provisionalBand.test.ts` runs the year's cases with the provisional minimum passed).

The direction. Every reader of the sizing P10 is monotone in it: the islanded carry, the with-buy window walk, the grid gain's acceptance bound, the long-gap pre-peak surplus.

- **What never falls:** A lower P10 therefore never lowers the requirement on a night that can meet it, the written setpoint or the cost ceiling. Against the alternative (no plan, nothing bought) any provisional plan buys at least as much.
- **Disclosures that can fall**
  - Three figures are disclosures that can fall: the modelled arrival (`targetSocPct`), when less P10 sun before the window opens the carry lower and the charge rate binds.
  - `buyKwh` where the widened carry raises the load on a window beyond the 24 h band (Saturday's plan for Monday's window, whose charge rate is derated) or turns a meetable night unmeetable.
  - And, on such a night, the requirement itself (`requiredExtraKwh`, the ledger's `required_extra_kwh`), because, with no standby counted, the planner then states the pool-headroom placeholder, which can sit under the meetable requirement (with one, v1.201.0, the window's full effort, `hiLift`).
- **Figures that follow the write:** The figures computed from what is written follow it: the expected buy (`expectedBuyKwh`) and the just-in-time start read the written level, the over-buy flag (`bindingCap` `overBuy`) reads the requirement and the lift, and the held-import shadow holds at the setpoint, so where a provisional plan writes more they move with it.
- **The expected buy** moves either way: a higher force-charge stop starts the just-in-time charge earlier, so the pool drains less before it and less is bought back (over every n = 4..13 of the year's 1,035 forecast nights against the same night unwidened, it rose on 209 of 10,350 and fell on 21, each with the write raised).
- **What does not move:** The expected start (`expectedStartSocPct`, the P50 carry to the window) and the morning surplus (P90 PV) do not move. What is written — the setpoint, the reserve the actuator arms and the force-charge ceiling — does not fall on any night of the year of cases (`provisionalBand.test.ts`, against the same night unwidened).

What a provisional plan says: `plan.pvBandWiden` (`factor`, `calScoredDays`, `fullCalScoredDays`, `bandP10Kwh` / `widenedP10Kwh` over the next 24 h, `rollupHalfFrac`) on a charge or hold plan sized on it, and one sentence. The field is absent on the full basis, so that plan's JSON is unchanged.

- **Where the sentence stands**
  - The sentence stands at the end of the rationale, after the confidence tier in the evening push, and after the sizing line on the card.
  - On a hold sized on the band (the cushion holds, the need is under the minimum buy, or the window cannot cover the cushion) it stands at the end of the hold push and of the card's hold summary.
  - A hold with no window was sized on nothing and says nothing of it.
- **Its words:** The sentence reads: *"PROVISIONAL SOLAR BAND: 4 of 14 calibration days scored, so the P10 PV this plan is sized on is widened ×1.31 (the next 24 h: ~21.9 → ~16.9 kWh) and the multi-day carry by ±56% per √day. the full band returns at 14 scored days."* The spoken notice is unchanged.

> **This line read `≥ 0.9` / “≥ 90%” until v1.149.0, and that was wrong by twelve points.** The error is recorded rather than silently corrected because of how it survived: `docs/PERFORMANCE.md` identified and corrected the identical claim on 2026-09-06 — in its own text, about its own prior snapshot — and this file, the normative reference the correction was measured against, was never touched. A correction applied to one document is not applied to the codebase. The threshold is now read from the named constant in both places so the two cannot drift apart again.

**`basisBlockedBy`** (v1.148.0) names *which* of the four conditions failed, because “forecast/telemetry basis incomplete” is four conditions wearing one coat and the null-plan rationale previously printed only the coat.

- **Order and day counts:** It is evaluated in the same order as the gate: no forecast → climatology tier → too few calibration days → band coverage. The calibration-day branch names both minimums: `only 2 scored calibration day(s), need 4 (a provisional plan on a widened solar band from 4; the full band from 14)`. A caller that passes no provisional minimum reads `need 14` as before.
- **The coverage text:** The coverage branch additionally prints the three quantities that *passed*, so a reader can tell a six-point miss from a collapsed forecast: `PV band coverage 72% < 78% (forecast present, tier=forecast, calDays 29/14)`. A share under the bar that rounds to it prints one decimal (`PV band coverage 77.8% < 78%`, v1.216.6, `coveragePctText`), never `78% < 78%`.
- **On a provisional day count** the day count is printed against the provisional minimum it passed, and the band named as provisional: `PV band coverage 75% < 78% (forecast present, tier=forecast, calDays 4/4, provisional band below 14)`. That is 3 of 4 scored days inside the band, the likeliest refusal in the first days after a return. From 14 days it reads as before.
- **Solar readings since v1.204.0:** Since v1.204.0 it can also name a band that passes all four but leaves out the Core of a connected slot, and why the panel's own solar readings are not used (part 5).
- **On a refused plan**
  - Since v1.196.0 it is also carried on every refused null plan (`plan.basisBlockedBy`, served in `/api/night-charge/status`). It is absent on a complete plan, so a charge or hold plan's JSON is unchanged.
  - The planner's own preconditions are named the same way: `SoC telemetry incoherent (% vs remaining/full mismatch)`, `horizon is climatology-only (no real forecast)`, `pool capacity unavailable` and `current SoC unavailable`.
  - The others are `reserve floor / outage cushion is not a finite non-negative number`, `efficiency/charge-power configuration is not a finite number` and `empty forecast horizon`.
- **In the 21:30 push:** The 21:30 "Night-charge: no plan tonight" push states it ("the forecast/telemetry basis is incomplete: PV band coverage 72% < 78% (…)"), and a night with no plan at all — no panel, or no pool capacity, SoC or reserve reading — says the panel's pool readings are unavailable. Before v1.196.0 it reached the rationale only: the push was one fixed sentence for every refusal. Nothing is spoken on that shape.

Finally the horizon is trimmed to `[floor(now to hour), nextRecharge)`.

---

### 5. The sizing brain (`computeNightChargePlan`, `nightChargeAdvisor.ts:1156`)

Pure; the objective is **lexicographic**: (1) *hard resilience constraint* — the pack at the window close must be ≥ floor+cushion, on the P10-PV/P90-load walk (v1.125.0; on the `legacy-pct` fallback and for a backup leg the whole walk from window-end to the next recharge must be); (2) source that energy in the cheap window (the arbitrage); (3) ceiling so a too-full pack doesn't clip morning PV.

#### Fail-closed gates (every one ⇒ the null plan — all numerics null, `chargeTonight` strictly false)

1. `basisComplete === false` (the cushion-only plan below is made with it true); 2. `socCoherent === false`; 3. `confidenceTier === 'climatology'` ("will not size a buy on a guessed sky"; not asked of a cushion-only plan, which credits no sun).
   - **Window, capacity and SoC:** 4. no valid window (`window` null or `endMs ≤ startMs`). 5. non-finite/non-positive `fullKwh`. 6. non-finite `socNowPct`.
   - **Floor, efficiency and horizon:** 7. non-finite or negative `reserveFloorPct`/`cushionPct` (v1.39.0 — a NaN floor made `targetFloorKwh` NaN, every bisection comparison false, and the buy silently resolved to the *full pool headroom*: a confident max-buy instead of the promised fail-closed null). 8. non-finite `legEff`/`dischargeEff`/`chargeCapKw` (same class — all operator-config-sourced). 9. empty horizon.

#### The DC-bus recurrence

Each simulated hour: `packWh ← clamp(packWh + chargeLegStep(pvP10W − loadP90W/dischargeEff − standbyW, legEff), [0, fullWh])`. Delivering `load` at the panel draws `load/η` from the pack.

- **Standby and the charge leg:** The Cores' standby draws `standbyW` pack-side (v1.202.0, "The plan on the packs' measured capacity" below). It is 0 W with no figure, and in the with-buy window walk it counts only for the share of the hour the grid is not charging. Since v1.194.0 a surplus hour's net reaches the cells at `legEff` (`chargeLegStep`, `physics/chargeLeg.ts`: a deficit as it is, a surplus × the leg).
- **Walks that take this step:** Every walk below takes the same step: the with-buy window walk (the P10 PV beyond the hour's drain; the grid gain is already pack-side), the expected carry, the PV credit and the just-in-time walk on the median basis, and the mid-day shadow's held-import walk.
- **Before v1.194.0** they credited a surplus at unity, which put a trough that follows a sunny day above what the packs would hold: 8 h of P10 surplus at 6 kW over a 2 kW house (30.98 kWh) stores 28.73 kWh, so that trough sits 2.25 kWh lower and the buy that holds the line is 2.43 kWh larger. The runway's walks take the same leg (√RTE, chapter 5).
- **Against the runway's recurrence**
  - This was identical to the runway/forecast/multi-day recurrence until v1.187.19; since then those integrate on the packs' measured capacity with the Cores' overhead added (`runwayDrainW`, §5.1.3a).
  - From v1.187.19 to v1.201.0 the advisor kept the panel's nameplate `fullKwh` and `load/η`, so its trough read higher than the runway trajectory's by about 6 % of the energy above the floor plus ~270 Wh per hour.
  - Since v1.202.0 `fullKwh` is the planning pool (the measured capacity) and every walk drains the same standby figure: at the runway's default marginal efficiency (0.94 = η) the two drain the same per kW of load.
- **The starting hour:** The simulation starts from the **floor of the current hour** (`simFromMs = floor(nowMs/1h)·1h`), not `nowMs` (v1.39.0). Where the horizon holds the hour in progress, that hour is walked whole: on a deficit hour this over-counts by at most the elapsed fraction (the over-buy direction); on a daylight surplus hour it banks the whole hour's surplus, part of which has passed.

**The hour in progress is usually not in the horizon (v1.212.1).** The day-ahead forecast begins at the next hour whenever it is built inside the hour in progress (it is cached for 30 minutes, so a plan in the first half of an hour can still be given a forecast that holds the hour).

- **How missing hours are filled**
  - The islanded walks then stand in for every hour the horizon lacks before its first one (`islandedLeadHours`): the hour in progress weighted by the part still ahead of now, any later missing hour whole (a forecast with a gap, logged as a warning once an hour).
  - A stood-in hour has no sun. It drains the larger of the first forecast hour's P90 load and the house part of the same clock hour tomorrow, at the discharge efficiency, with the Cores' standby.
- **Expected and committed EV:** Where the first forecast hour carries an expected EV and no committed block replaced it, the stand-in keeps that EV. A committed session predicted to be charging in the stood-in hour is drained there only where its placed block reaches past the walk's mark (the window open before the window, its close inside it): the block already lays the whole session on the horizon's hours.
- **Inside the window** the stood-in part-hour is a slot of the with-buy walk: it can charge for the time it has left, at a rate read on its load with the predicted EV, and it drains for the rest.
- **What is recorded:** The plan records the stand-in as `islandedLead` (`hours`, `drainKwh`, `loadKw`, and `evKw` where an EV was drained); the ledger records it as `lead_stand_in_h` and `lead_stand_in_kwh` (part 3).
- **Before v1.212.1** nothing was drained for those hours: a plan made at half past stated a pool half an hour of P90 load above the one an outage would leave.

Limits of the stand-in. It borrows the next hour's figures: in daylight it states an islanded figure below the truth by up to the part-hour's P10 solar net of load, and with an expected EV in the next hour it drains that EV whether or not the car has started. The expected-buy figures, `evContention` and the horizon itself (`horizon_hours`) do not include the stood-in hours. The same minute can give two islanded figures, by whether a forecast built before the hour is still cached; `islandedLead` tells them apart.

#### Baseline and the pre-window carry

One baseline walk yields `packAtWindowEnd_noBuy` (pack entering the window close with no buy, carrying tonight's pre-window + in-window house load) and the no-buy trough over `[windowEnd, horizon end]` → `baselineMinSocPct`.

When the plan is issued *before* the window opens, a second walk over `[simFromMs, windowStart)` produces the **pre-window carry** (v1.39.0, §4-honesty): `projSocAtWindowStartPct` (pack entering the window — frozen into the ledger's `soc_at_window_start_pct`) and `preWindowMinSocPct` (the projected minimum over the span a tonight buy *cannot* protect).

- **Weekend evenings:** On weekend evenings the resolved window can be 24–50 h away, so this span covers whole nights the scored `[windowEnd, …)` trough never sees; if it dips below floor+cushion, the rationale carries an explicit "a dip tonight's buy cannot prevent; the floor alarm owns that span" note with the day-qualified window-open time.
- **Mid-window** (`nowMs ≥ windowStart`) there is no pre-window span: both fields stay `null` and no note is emitted — the pre-fix code collapsed them to the current SoC and could emit a false "before the charge window opens" statement about a window already open.

#### The hold branch

With `targetFloorKwh = reserveKwh + cushionKwh` on the planning pool (v1.202.0: `fullKwh` is the panel's nameplate figure × the measured scale s, "The plan on the packs' measured capacity" below; until then the same percent as `reserveKwh + cushionKwh / s` on nameplate, `cushionLineKwh`), where `reserveKwh = fullKwh·reserveFloorPct/100` and `cushionKwh` comes from `outageCushionKwh` (v1.125.0):
- `islanded-outage`: `round2(round2(outageHours × islandedLoadKw × safetyFactor / dischargeEff) + outageHours × standbyW / 1000)`, the load leg plus the Cores' standby for the same hours (v1.201.0, "The Cores' standby in the cushion" below), tested against the pack at window close;
- `legacy-pct` fallback: `fullKwh·cushionPct/100`, tested against the whole-house forward trough;
- `disabled`: 0.

The write setpoint (`setpointSocPct`) is solved on the same test as the leg arms on (v1.196.0). On `islanded-outage` and `disabled` it is the line itself, asked to the whole percent above it (`⌈line⌉`), or in cost mode the cost target where that is higher, never the derated arrival.

- **Rounding and the legacy band:** The actuator writes a whole percent, and a write under the line would not be the line. Since v1.203.0 the setpoint is one point more on `islanded-outage` (the panel's point, below). On `legacy-pct` it is the pack at the window close whose whole-house forward trough holds the line (`troughFromPack`).
- **Before v1.196.0** the `islanded-outage` setpoint was solved on that whole-house walk too, against a line that already holds the outage energy; on this plant the walk falls under the line from any start, so every charge night asked ~73–100% and wrote the 50% maximum where the plan was sized on its line (31.1%, written 32% since). A cost ceiling under 50% is now written as itself.
- **On the measured capacity**
  - On `islanded-outage` the line counts the cushion on the packs' measured capacity (below), the basis of the pool percent the panel holds. The written percent therefore holds the whole cushion above the floor wherever the write is under the 50% envelope.
  - On a 10% floor with an 18.85 kWh cushion on a 92.16 kWh pool at a scale of 0.944 the line is 31.67%. It is written 33% and held by the panel at 32%, which holds 22% × 86.999 = 19.14 kWh.
- **A line above the envelope:** A line above 50% cannot be written. Since v1.200.0 a charge night whose line asks above 50 (not economic-only; since v1.203.0 whose whole percent and the panel's point do, a line in (49, 50] included) is **armed** with the night force-charge in supervised or auto mode (`forceChargeLine`), whatever the ask, unless the plan reads the reserve above the write, or at it on a mid-day leg.
- **Carried or disclosed**
  - Such a night is **carried** where ⌈L⌉ + 10 ≤ 100 and its line walk holds the line (a night whose sizing fell short keeps its caps note). Else it is **disclosed** (`cushionShortfall`, cause `'envelope'`). Of the disclosed kinds, `nearFull` and `closeUnder` are armed; `advisory` and `backupLeg` are not.
  - Nor is `reserveAtTarget`, those two readings: no write is due while one holds and no ride comes of it. A reserve read at the write on an overnight leg, however, keeps the ask and rides it with no write (v1.200.1, `lineStanding`).
  - Nor is `armedNoLine` armed, a recompute of a window whose record has no line ask. Nor is `startClosed`, a window whose record has its ask and whose force-charge can no longer run, or that no record holds with no evening job left.
  - That last kind stands on the plan the card serves, never the ledger's.
- **The reserve sentence**
  - The reserve sentence says which, whether or not the setpoint is above the arrival: "tonight's 55.55% outage line is above it, so the panel's force-charge switches on at ~03:25 and runs until the panel switches it off at its 80% ceiling. … ~80% expected at the close", with a NOTE where an armed walk cannot hold the line.
  - Where none runs it says "… and no force-charge runs in advisory mode, so the cushion is not fully held — residual risk remains" (chapter 15 part 2, "The outage line above the reserve envelope").
  - The setpoint, the written reserve and every sizing figure are unchanged by it.
- **Carried by the cost force-charge**
  - A line night the **cost** force-charge carries (its stop ⌈L⌉ + 10 or more) states its stop as the level reached. Since v1.202.0 its walk past the stop is walked too (`expectedBuyFromPlan`).
  - That is the run to the stop on the median basis, then, with no re-ON in cost mode, the house and the EV drawing the pool, held at the written reserve, to the close.
  - Where that close is under the line less 0.05 the plan names it (`expectedCloseAfterStopPct`), whatever the sizing, as a line-mode night's close is named. It is named in the NOTE, the 21:30 notice, the ARMED line and the card's outage-line row.
  - A night whose sizing held its line is disclosed (`closeUnder`, or `nearFull` on a line within 10 points of full). One whose sizing fell short keeps its caps note beside it. Disclosure only: the write, the mode, the stop and the buy are as without it.
- **Nights on the test year**
  - In a write mode at 4–20 h with 270 W, 23 such nights on nameplate closed under their line with nothing disclosed on v1.201.0, all at 12 h or more and 22 with an EV session predicted; their walk falls up to 31 points from the stop, to up to 11.6 under the line.
  - 25 are disclosed on nameplate and 28 at ×0.944; 70 and 57 more, sized short, name their close beside the caps note, at 6 h or more and up to 22.4 points under the line; none is left under its line undisclosed (`measuredPlannerWalks.test.ts` T14).

#### The plan on the packs' measured capacity

The panel's reserve percent is a share of the packs' BMS full-charge capacity, about 0.944 of nameplate on the reference fleet (chapter 5, the runway's measured basis).

**Before v1.202.0:** Until v1.199.0 the line converted the cushion to a percent on the nameplate `fullKwh`, so the written line held only about that share of the cushion above the floor. The 30.45% line of the example above, written 31%, held 21% × 86.999 = 18.27 kWh of an 18.85 kWh cushion.

Of the islanded charge nights of `legacyIdentity`'s year written under 50%, 114 of the 175 held less than their cushion. v1.199.0 converted it on the measured capacity: line % = floor + 100 · cushion ÷ (`fullKwh` · s), the walks still on nameplate.

**Since v1.202.0 the plan counts its pool there** (`plannerPoolKwh`, once, after the refusals): the planning pool is the panel's `fullKwh` × s, every walk, clamp and kWh per percent follows from it, and the line is plain reserve + cushion on it — the same percent.

**What follows from the line:** Every reader of `targetFloorKwh` follows from the one figure: the hold test, the requirement and its bisection, `cushionShortfall`, the trough and line reported (`cushionTroughSocPct`, `cushionLineSocPct`), the setpoint (`⌈line⌉`), the mid-day leg's T_mid line term and R, and the backup leg's walk. `cushionKwh` (and the `cushion_kwh` column) stays the energy.

- **On every basis.** The pool rides the scale on `measured`, `held` and `min-known`: a figure built on substitutes is answered as the lower of it and the figure last applied from a complete measurement, where there is one (chapter 5, 1.3a), and a rise waits 24 h at the lowest figure seen.
  - **Nameplate and held ratios:** Nameplate (1) would be the most optimistic answer for the drains: a point of a larger pool holds more kWh. A held or lowest-known ratio can still be high for packs that have since lost capacity (the guarantee's limit, above).
  - **Legacy band and disabled cushion:** The legacy band and a disabled cushion keep their percent line; their walks move with the pool.
- **The walks drain the Cores' standby** (B's one figure, `plausibleStandbyW`; 0 W with none) on every discharge leg: the islanded walks, the with-buy window walk's share not charging, the expected carry, the drain to a just-in-time start and a line walk before its start and while latched. Never a charging gain (the grid feeds the Cores while it charges them), the morning surplus or the cushion, whose hours start at the close where every walk ends. Where a figure above 0 W is drained, an unmeetable night is sized at the window's full effort (`hiLift`), as for the cushion's.
- **Three reads keep the panel's figure.** The tick's mirror (`tickPoolKwh`): the force-charge times its start on `backupFullCapWh`, so the stated start is the minute that tick comes due along the plan's walk.
  - **The cost room:** The cost room: the morning surplus is counted × pool ÷ panel in the cost ceiling, the cost target and the over-buy flag, and the de-bias bound is on the panel's figure — v1.201.0's conversion, since the walks drain the standby and the surplus does not subtract it. The headroom it converts can move where the de-bias's gate or its bound reads the walks ("What moves", below).
  - **The plan's record:** And the plan's record, `planPool` {`kwh`, `standbyW`}, present where the pool or the standby differs from v1.201.0's walks.
- **What moves** (the year at 4–20 h, ×0.944, 270 W, a write mode, against v1.201.0 at the same scale and figure; `measuredPlannerWalks.test.ts` pins its figures' hours): no write falls and no charge night holds.
  - **Writes, line and disclosures:** 188 writes rise and 127 holds charge. The line and every ask are unchanged. 370 plans newly disclose a shortfall and 135 no longer do (charge nights the charge rate, 91, or a predicted EV sharing the grid input, 37, held under the line on v1.201.0's walks, and 7 line nights that closed under it, whose walks on the measured pool reach it).
  - **Cost stops and ceilings**
    - 3 cost stops fall (by up to 3.4 points, at 8, 10 and 13 h), 59 rise. 3 of 9,571 cost ceilings fall and 88 rise (17 of them one night, 2026-11-06 13:00 at every hour, whose same percent rounds 0.1 point higher).
    - Each stop that falls is a night v1.201.0's walks disclosed short of its line and the measured pool's walks hold, so the de-bias v1.201.0 applies to every night that holds its line applies.
  - **On a held or lowest scale:** On a held (×0.92) or lowest-known (×0.9) scale the same gate lowers 4 and 3 stops and 1 and 2 cost writes, each write to ⌈line⌉.
  - **Where kWh figures fall:** A worst-case buy, a requirement or an expected buy can be fewer kWh where the write is not: a point of the measured pool holds fewer kWh.
  - **The live-shaped nights:** On the live-shaped nights the cost ceiling and stop (80.4%, 77.7%), the writes (50%, and 34% on the resilience night) and the starts (02:43, 02:54) are v1.201.0's; the resilience night's requirement rises 24.30 → 26.42 kWh and its worst case 26.22 → 28.50 kWh.

- **Where the scale comes from.** `recomputeNightChargePlan` reads the device map once and evaluates `measuredCushionScale` on it, beside `fullKwh` and before its first `await`: a `PoolEnergyBasisTracker` on the main thread for the house panel, with its own file (`pool-energy-basis-cushion.json`), the runway's algorithm and fail-safe.
  - **Lower and higher figures:** A lower figure applies at once; a higher one waits 24 h at the lowest figure seen; a Core not reporting takes its held ratio (up to 30 days), else the lowest known ratio. The first complete measurement after an upgrade applies at once.
  - **The log line:** Every plan evaluates it, shadow legs included; live legs log it on change ("night-charge plans count the pool and the outage-cushion line on the packs' measured capacity, ×0.944 of nameplate (measured, 3 connected Core(s))").
- **Fail-safe.** A lower scale is a higher line, so nothing falls back below the nameplate line: no scale (the tracker threw, a caller without one) is the nameplate line exactly, and so is a scale that is not a finite number in 0.5..1 (0.5 is `CAPACITY_SCALE_MIN`'s own lower clamp), which is recorded as basis `implausible`.
  - **Plans left on nameplate:** A ratio never measured is scale 1, basis `nameplate`. `CAPACITY_SCALE_MIN` set to 1 keeps the plan on nameplate.
  - **What the plan carries:** The plan carries `cushionPoolScale` (scale and basis) only where a scale applied — since v1.202.0 on every basis where it moved the pool; the rationale names the measured share only where the scale is under 1 ("8 h of islanded backup load (18.9 kWh, 21.7% of the packs' measured capacity at ×0.944 of nameplate)").
- **The guarantee and its limit.** (⌈L⌉ − floor)/100 · N · s ≥ cushion, N the panel's nameplate figure, so the pool the panel holds under a write of ⌈L⌉ + 1 (v1.203.0: one point under it) holds the whole cushion on the capacity the scale s states.
  - **Where it is exact:** That is exact on a `measured` basis at or above `CAPACITY_SCALE_MIN`, where s is the packs' ratio now, or lower while a rise waits out its 24 h hold.
  - **Packs under the clamp:** Under the clamp the tracker counts the packs at `CAPACITY_SCALE_MIN`: packs at 0.75 of nameplate are counted at 0.8, and on the 10% floor the 35.57% line, written 37% and held at 36%, holds 26% × 69.12 = 17.97 kWh of the 18.85 kWh cushion.
  - **Held or lowest-known ratios:** A held or lowest-known basis relies on that ratio, which can be high. A Core that is cloud-dark while the panel still lists it keeps its last ratio for up to 30 days, whatever its packs do meanwhile: with 0.944 held while one of three Cores falls to 0.85, the 33% write, held at 32%, holds 22% × 84.11 = 18.50 kWh (`measuredCushionLine.test.ts`).
  - **Above the panel's envelope**
    - A line above 50% is truncated by the panel's envelope.
    - Until v1.200.0, with no force-charge stop at or above it, such a night closed near 50% under its line with no shortfall disclosed, and the realized verdict could strike: 13 charge plans of the year on the nameplate line, 24 on the measured one at 0.944 (22 with v1.202.0's walks).
    - With `index.ts` passing the line force-charge's eligibility these are now carried or disclosed (`lineForceCharge.test.ts` T4; the counts in `measuredCushionLine.test.ts` are taken with no eligibility passed).
- **The year at 0.944** (`measuredCushionLine.test.ts`, against the golden's planner, no standby figure): all 702 islanded-outage lines move, by up to 2.01 points; 126 written reserves and 9 cost ceilings rise and none falls; no charge night becomes a hold.
  - **Requirements and buys:** On the measured pool a point holds fewer kWh: 274 requirements, 248 worst-case buys and 336 expected buys fall, 380, 254 and 119 rise.
  - **The live-shaped night:** On the live-shaped night (a 16% floor, 4 h × 2.62 kW × 1.25 ÷ 0.94 = 13.94 kWh) the line moves from 31.13% to 32.02% and the write from 32% to 33% (34% since v1.203.0's point).
  - **At lower scales:** Down to a scale of 0.5 no write, line, write level or cost ceiling falls below the plan without a scale.
- **Ledger.** `cushion_pool_scale` and `cushion_pool_scale_basis` record the scale the line was converted on (NULL where none applied, and on earlier rows), so `cushion_line_soc_pct` = `reserve_floor_pct` + 100 · `cushion_kwh` ÷ (`pool_full_kwh` · `cushion_pool_scale`); `plan_pool_kwh` and `plan_walk_standby_w` (v1.202.0, chapter 15 part 3) say which pool and standby a row's walks counted. `CURRENT_ALGO_VERSION` stays 3: every scored column keeps its formula and the plan's own line.

If the no-buy trough already holds the line (`≥ targetFloorKwh − 1e-9`) and the objective is `resilience`, the plan is an honest **hold** — `buyKwh: 0`, `requiredExtraKwh: 0`, `objective: 'none'`, trough fields populated, rationale "no charge needed". In `cost` mode (v1.174.0) the plan instead falls through to the cost block. It holds only when the pack already sits at or above the night's cost ceiling, or when the window can deliver less than `ARB_MIN_BUY_KWH` toward it.

#### The Cores' standby in the cushion

The islanded load is the panel's own circuit sum (`panel_load`); the Cores' standby draw is not in it, and on an island the Cores' inverters form the grid and draw whether or not the backup circuits load.

**The runway's figure:** The runway counts that draw as its pool overhead (chapter 5, "1.3a The measured energy basis": ≈ 267 W + load/0.94 on 30 pack-only discharge spans; `RUNWAY_POOL_OVERHEAD_FLOOR_W`, 270 W).

**Sized on the load alone:** Sized on the panel load alone, the live-shaped night's 13.94 kWh cushion carries 3.71 of its 4 h at the safety-factored load plus 270 W.

**Since v1.201.0** an `islanded-outage` cushion adds that figure for its hours: `cushionKwh = round2(round2(H·L·k/η) + H·w/1000)`; the line is floor + 100 · `cushionKwh` ÷ (`fullKwh` · s) as before.

- **Additive, not × k, not ÷ η.** At the runway's default marginal efficiency (`RUNWAY_DRAIN_MARGINAL_EFFICIENCY` 0.94 = η) `runwayDrainW(k·L, w)` is `w + k·L/η`: the cushion is the runway's own drain for its hours. The safety factor covers the panel load's CT scaling and its spread about a 7-day mean; the overhead is the pack drain's intercept, already pack-side. The line divides the whole cushion by the scale once.
- **The figure.** `recomputeNightChargePlan` evaluates a second door, `cushionStandbyOverheadW`, right after the scale and before its first `await`, from the same snapshot: `runwayPoolOverheadW` for the Cores the cushion tracker counted (the panel's `isConnected`, so a cloud-dark Core counts), the panel reporting a pool; a tracker that threw counts none, which is the floor.
  - **Default and log line:** At the defaults it is 270 W for 0–3 Cores (three source slots). Live legs log it when the figure or the Core count changes ("night-charge: the Cores' standby figure for the outage cushion is 270 W (the runway's figure for 3 connected Core(s)); …"); whether a night counted it is the plan's `cushionStandby`.
  - **Reading and contract:** The planner reads it once (`plausibleStandbyW`), and `cushionStandbyKwh` alone makes it energy. The contract pins both doors (chapter 5, "1.3a The measured energy basis").
- **Fail-safe.** No figure (every caller and fixture before v1.201.0) is the plan without it, byte for byte; a figure that is not a finite number in 0..1500 W counts as 0 W, recorded `implausible`; 0 W moves nothing. `legacy-pct` and `disabled` never take it; both overhead options at 0 remove it from the runway and the cushion.
- **Figures** (`cushionStandby.test.ts`). The live-shaped night (16% floor, 4 h × 2.62 kW × 1.25 ÷ 0.94 = 13.94 kWh) adds 4 h × 270 W = 1.08 kWh: at 0.944 the line moves 32.02% → 33.26% and a resilience write 33% → 34% (18% × 86.999 = 15.66 kWh held); on nameplate 31.13% → 32.30%, written 32% → 33%.
  - **On cost nights:** Its cost nights still write 50%, buy and expect what they did, and a requirement above 0 rises 0.86–0.92 kWh (on v1.201.0's walks; v1.202.0's walks move the buys: "What moves", above).
  - **In the rationale:** The rationale names the share as the runway's figure, part of what the line is sized to carry: "(15 kWh, 1.1 kWh of it the runway's 270 W standby figure, 17.3% of the packs' measured capacity at ×0.944 of nameplate)".
- **Past the pool.** Where a figure above 0 W is counted, a night the standby makes unmeetable is sized at the window's full effort (`hiLift`), so the requirement and the worst-case buy never fall as the figure rises and no charge night becomes a minimum-buy hold (2027-02-09 21:30, 12 h at ×0.75, 560 → 570 W: requirement 84.67 → 99.04 kWh, where the legacy proxy gave 61.27).
- **The year** (v1.201.0's walks, 270 W against the plan without it, both bases): all 702 `islanded-outage` lines rise and nothing written or sized falls; 156 written reserves rise at 0.944 (162 on nameplate; 163 and 163 with v1.202.0's walks draining it too), 5 nights the caps hold under the higher line disclose a shortfall, 3 holds charge, none holds.
  - **Line nights in each mode:** In a write mode the line nights (an ask above 50) go from 37 to 53 (22 to 40; 16 and 18 cross 50): every one armed, none disclosed by the envelope, no expected close or buy falls; 2 on nameplate newly close under their line, both already disclosed by the caps note. In advisory mode each is disclosed.
  - **Reserve already at the maximum**
    - With the reserve already reading 50% (v1.200.1's stand), the line nights go from 663 → 668 (659 → 666). The expected close falls on 110 (90) and the expected buy on 49 (44).
    - The cause is that the line walk is not monotone in its ask and that a line within 10 points of the cost ceiling hands the night from the cost force-charge to the line's own. 13 (9) newly close under the line, each disclosed.
  - **Closes under the line:** No line night in any state closes under its line undisclosed on the walks v1.201.0 stated; the cost-carried nights' walk past the stop, which it did not walk, is above.
- **As the figure rises** (0–1500 W in 30 W steps, both bases): the line, a charge night's setpoint and write, the requirement, the worst-case buy and the cost ceiling never fall.
  - **What can fall since v1.202.0:** Since v1.202.0 the walks drain the figure too, so a hold's setpoint (its no-buy prediction) falls, and the expected buy, its level and the arrival are disclosures that can fall below the 0 W plan; a disclosed night can become a claim where more drain hands it to the line force-charge's walk (`measuredPlannerWalks.test.ts` T12).
  - **At longer cushions:** At 8–16 h no armed line is disarmed (2026-10-26 21:30 at 16 h on nameplate: ask 88 → 92, still armed, disclosed `nearFull`).
- **Ledger.** `cushion_standby_w`, `cushion_standby_basis`, `cushion_standby_kwh` (NULL where none applied): `cushion_kwh` − `cushion_standby_kwh` is the cushion without it, to its rounding. `CURRENT_ALGO_VERSION` stays 3: every verdict keeps its rule on the row's own line.
- **Limits.** The 270 W is a pack-only fit; the live implied overhead averaged 303 W (266–336, `PERFORMANCE.md`), at which the 15.02 kWh is 3.97 h of the safety-factored load plus that drain. With `RUNWAY_DRAIN_MARGINAL_EFFICIENCY` below 0.94 the runway drains faster than the cushion assumes (above it, the cushion is the more conservative). Until v1.202.0 the planner's walks drained `load/η` without the standby.

#### The panel's point (v1.203.0)

The house panel holds the pool **one point under a backup reserve it charged up to**: all 11 reserve-only charge-ups to a 50% reserve from 2026-08-31 to 2026-09-17 closed at 49.

- **The recorded night:** The night of 2026-09-04 is kept whole as `test/fixtures/panelReserveHold0904.json`: the pool read 50 at 08:09 UTC and 49 from 08:10 until the 12:06 restore, every slot at 49% and 0 W, the house on the grid.
- **Effect on the line:** A write of ⌈line⌉ therefore held ⌈line⌉ − 1, under the line it was sized on, and the scorer struck it. `PANEL_RESERVE_HOLD_UNDERSHOOT_PCT` (`hwSpec.ts`) is that point, 1.
- **The write:** On the overnight leg's pack-at-close test on the `islanded-outage` basis the write is `lineReserveAskPct`: ⌈line⌉ + 1 where that is at most 50, so the pool the panel holds is ⌈line⌉. A line whose ⌈line⌉ + 1 is above 50 is the line force-charge's (`lineNeedsForceCharge`), asked at 51 at least, the least it rides on. That includes one in (49, 50], whose 50% reserve holds 49.
- **Across the test plans**
  - Every plan, not only a cushion-only one: on the year (`legacyIdentity.test.ts`) 166 of 1,104 plans move, each by its setpoint (⌈line⌉ → ⌈line⌉ + 1) and the expected figures and words that follow it; nothing sized moves.
  - Across four scales, 0 and 270 W, 4–16 h and both modes (`reserveHoldPoint.test.ts`, 70,656 plans) 7,044 writes rise by the point. 394 of them are cost nights whose cost target sat within a point of the line. 12 cost targets equal to ⌈line⌉ + 1 are named the resilience requirement.
  - 784 lines in (49, 50] are carried (a write mode) or disclosed (advisory). Every one of the 6,141 reserve-held charge nights holds its whole cushion at the pool the panel holds.
- **In the reserve sentence:** The reserve sentence names the point ("one point above the 31.13% outage line's whole percent, since the panel holds the pool one point under a reserve it charges up to"), and a line in (49, 50] is said to be above the 49% the panel holds, never above the 50% reserve.
- **Where no point is added:** A disabled cushion's line is the reserve floor, which no write raises: no point. The walk legs (`legacy-pct`, the backup and mid-day legs) keep their walk's setpoint, and T_mid its ⌈line⌉ term.
- **Limit of the measurement:** ★ Measured at a 50% reserve only: no charge-up to a lower reserve is on record.
- **A pool drawn down**
  - A pool the panel draws **down** onto a written reserve is held differently (34 such holds from 2026-08-30 to 2026-11-09, read at five-minute resolution): every Core's discharge stopped at once when the lowest slot read the reserve, the pool then read the reserve or one point above it, and no hold shorter than 7 hours read below the reserve.
  - Three of the seven holds longer than 11.8 hours read one point under it, 7.3–9.2 hours after the stop, the slots settling 0.03–0.14 points an hour with the Cores at 0 W and no top-up.
  - Only two of the 34 were onto a 50% reserve, both written onto a pool already at or near it; a natural draw-down onto 50 is not on record.
- **The planner without the point:** `computeNightChargePlan(inputs, 0)` is the planner with no point: it reproduces the digests before it (`legacyIdentity.v1202.golden.json`).

#### The cushion-only plan (v1.203.0)

With the Cores dark on the vendor cloud the forecast PV is 0 and no calibration day scores, so every plan was refused for its solar basis, and from 2026-10-16 nothing charged overnight.

**What the plan is:** Where the solar basis is refused, `buildNightChargeInputs` makes the **cushion-only plan**: the sizer as it is, with every PV figure zeroed (the band's and the rollups' P10 and P50, P50 staying null where there was none), every solar surplus null, no band widening, and the objective resilience (but for Friday's long-gap fill, below).

**Solar and load sides:** It credits no solar and reads no solar calibration; the load side (the P90 band, a committed EV block, the envelope) is as before.

- **When.** The solar basis is refused: no scored day, too few, a band-coverage miss, no widening for the count, or the climatology tier (a verdict on the weather, which a plan with no PV does not read).
  - **Which plans take it:** This holds on the live overnight plan in a write mode on a fresh panel (`cushionOnlyEligible`, `index.ts`: `shadowLeg == null && lineForceChargeOn(legRole) && panel.fresh`). The plan also has forecast and load hours, a resolved window and the overnight cost leg.
  - **Which plans do not:** A night that plans today (`basisComplete`) never takes it. No forecast or load hours, no window, advisory mode, the stale panel's 22:30 last resort, the backup and mid-day legs, the shadow and the morning refresh refuse as before.
- **Refused by name.** The legacy band (its test is the whole-house trough, which needs the forecast) and a disabled cushion: "No plan — forecast/telemetry basis incomplete (`<the solar refusal>`; no cushion-only plan: no islanded-load measurement | the outage cushion is disabled); nothing will be charged.", keeping the solar refusal's transience.
- **The pool.** The cushion tracker arrived with v1.199.0, after the Cores went dark, and had never seen a ratio, so it answered nameplate while the runway counted the pool on the Cores' held ratios.
  - **Seeding the tracker**
    - The tracker is now **seeded**, read-only, from the worker's file (`seedPath`) while it has no ratio of its own. It takes the per-Core ratios at their own timestamps, never the worker's panel figures, so the planner's scale is the runway's at every instant.
    - That scale is held (×0.944 on the reference plant's 0.940/0.919/0.973) until the ratios age out after 30 days (2026-11-14 01:54 MST), then the lowest known (×0.919). A seeded entry reaches the tracker's own file only with a live reading's save.
  - **With no ratio known** at all (no scale, a reading out of 0.5–1, or the tracker's nameplate answer) a cushion-only plan counts its pool on `CAPACITY_SCALE_MIN` and says so ("The pool is counted on the capacity floor, ×0.80 of nameplate: no pack capacity ratio is known."); a smaller pool is a higher line.
- **What it writes.** The pack-at-close leg's line, ⌈line⌉ + 1 (the panel's point), at the open, restored at the close (`revertDueMs`), as on any resilience night; a hold where the islanded no-sun walk keeps the pack at or above the line at the close; above 50 the line force-charge (v1.200.0, the stand of v1.200.1). On the reference plant at today's 1.6–1.8 kW islanded load and 4 h that is 29–30% (the line 27.0–28.3% at ×0.944).
- **Friday's long gap** (owner, 2026-11-08). Before a gap of more than a day after its window a cost-mode cushion-only night keeps the cost objective with the long-gap rule (`longGapAhead`) and no solar headroom.
  - **Which gap, and the ceiling:** Such a gap is `nextRechargeMs − window.endMs > LONG_GAP_MS`, or no next window in the scan: Friday's 1 h window before Monday, and a holiday's own gap. The cost ceiling is `ARB_COST_MAX_SOC_PCT`, and the cost force-charge rides it to its stop.
  - **Conditions:** It needs `ARB_OBJECTIVE` `cost`, `ARB_COST_MAX_SOC_PCT` above 50 and a write mode; in resilience mode no fill runs and the night holds the cushion only, said so. The gap is the one after this window (Thursday's next window is Friday's, 18 h on).
- **The evening.** A cushion-only plan made on a transient refusal (0 scored days, the shape a restart leaves) waits to the deferral end as a refused one does (`eveningBasisDefers`), so it is the 22:30 last resort, never a 21:30 latch that a full plan minutes later would have replaced; on a persistent refusal it is decided at 21:30.
  - **A charge since v1.213.0**
    - Since v1.213.0 a cushion-only **charge** is decided at 21:30 as well where a verdict refused the panel's own solar readings (`pvRefusalStands`: the energy balance, too few days, stale days, a slot unresolved, and the other codes that judge days already past).
    - Its "0 scored days" is the Cores' solar meter, which an hour's wait does not fill while the Cores are dark, so the wait only cut the owner's time to cancel from 90 minutes to 30.
  - **What still waits:** A refusal that read no verdict (`stale-panel`, `cancelled`, `latched`, `advisory`) and `not-needed` (every Core's own meter covered yesterday) still wait. So does a refusal a moment can make: `band` (a climatology-tier forecast while the weather cache refills after a restart or a failed fetch), `no-capacity`, `no-capacity-ratio` and `no-membership-record`. A hold waits too: there is nothing to cancel, and an hour more of drain can turn it into a charge.
  - **On the recorded evenings** 10-16..10-27 the cost-mode charges arm the same writes an hour earlier (`panelPvReplay.test.ts`).
  - **Not covered:** Not covered: with the Cores reporting again, a restart in the evening while one Core missed a fifth of yesterday's daylight refuses the panel's readings on too few field days; that night is decided at 21:30 on the cushion-only plan, where the wait would have let the Cores' own band fill.
- **The words.**

  The rationale closes with "OUTAGE CUSHION ONLY; NO SOLAR BASIS: the solar basis is refused (…), so this plan is sized only to hold the outage cushion at the window close — no solar is credited, no solar calibration is used, and no cost target or mid-day charge is planned." (a resilience-mode long-gap night adds that no fill runs).
  - **On the long-gap fill**
    - A night on the long-gap fill (`cushionOnlyFills`) is not the cushion only, and no text of it says so.
    - Its rationale and card close with "NO SOLAR BASIS. THE OUTAGE CUSHION AND THE LONG-GAP FILL: … sized only on the outage cushion at the window close and, before the gap, the long-gap fill …" and the fill's ceiling.
    - Its push reads "No solar basis (…)" and its title "— no solar basis, long-gap fill" where every other night's reads "— outage cushion only", and the card's Basis stat reads "cushion + long-gap fill".
  - **Sizing basis and caps note:** The sizing basis is "no PV, P90 load …", the expected clause and the island trough credit no solar. A night the charge rate or an EV cannot carry keeps its "toward" headline and caps note beside it.
  - **Field on the plan:** The plan carries `cushionOnly` {`refusedBy`, `transient`, `gapAfterMs`, `longGapAfter`, `poolFloorScale`?}, absent on every other plan.
- **Live log** (on change): "night-charge: the solar basis is refused (…) — tonight's plan is sized on the outage cushion at the window close alone, with no solar credited" ("… and the long-gap fill, …" on a fill night), or "night-charge: no cushion-only plan — …". With no pack capacity ratio known the pool's log line adds "; a cushion-only plan counts them on the capacity floor instead".
- **Not done.** No solar credit, no calibration, no cost target or force-charge but the long-gap fill's, no over-buy flag, no mid-day or shadow leg. The actuator, `decideForceCharge`, the runway and the readiness gate are unchanged. The plan holds the cushion at the window close only: after it the house drains the pool as on any night.

#### The panel-measured solar basis, in part 5

While the house Cores are dark on the vendor cloud, the night plan may take its solar from the house panel's own per-slot reading of each Core's chargers (`src{n}_pv_w`), on a planning band beside the published one, when a 7-day full-day energy balance passes; otherwise the plan is v1.203.0's.

- **What part 5 covers:** The resolver, the constants and the night terms refitted on the panel's own nights, the balance, its %-scale guard and its low-solar allowance, admission, the planning layer, the selection and its latch, the replay on the reference plant, availability, what the check can and cannot see, and the words are in [part 5 of this chapter](15-5-night-charge-panel-solar-basis.md#the-panel-measured-solar-basis-v12040).

#### ★★ The sizing authority — bisection against the re-simulated with-buy trough

`troughAtLift(lift)` re-runs the with-buy window walk with `lift` kWh charged and returns the pack at the window close (v1.125.0; the outage's own energy is in `targetFloorKwh`); on `legacy-pct` and for a backup leg it also re-runs the full post-window simulation from there and returns that trough. Sizing is **solved against this clamp-exact re-simulation, never the additive offset** `targetFloor − clampedBaselineTrough`, which the DC-bus clamps break in *both* safety-critical directions (two confirmed v1.37.0 criticals):

- (a) a mid-window PV surge that clamps the pack to FULL **erases the lift** — an additive estimate reports "requirement met" while the trajectory still dips below floor+cushion (unflagged residual risk);
- (b) a deep drain that clamps the baseline trough at 0 **truncates the apparent deficit** at `targetFloor` — the additive requiredExtra under-sizes the buy on exactly the deep-shortfall night (an under-buy, the life-safety miss).

`trough(lift)` is monotone non-decreasing in `lift` (`max(0,min(full,·))` preserves order), so a bisection is exact: if even `troughAtLift(hiLift)` (`hiLift = max(chargePowerLiftKwh, poolHeadroomLiftKwh)`) cannot hold the line, `requiredExtraKwh` is `hiLift` where a standby figure above 0 W is counted (v1.201.0), else `poolHeadroomLiftKwh` (the full-pack lift); the unmet cushion is flagged via the trough below, never assumed met. Otherwise 48 bisection iterations over `[0, hiLift]` find the minimal lift whose re-simulated trough reaches `targetFloorKwh`.

#### The three caps

```
availH(h)             = share of window hour h at or after max(windowStart, nowMs)   // mid-window clamp (v1.39.0)
rateKw(h)             = clamp(gridInputCapKw − loadP90W(h)/1000, 0, chargeCapKw)     // v1.60.0; chargeCapKw with no grid input cap
chargePowerLiftKwh    = Σ rateKw(h) · legEff · availH(h) over the window's hours
poolHeadroomLiftKwh   = max(0, fullKwh − packAtWindowEnd_noBuy)
liftKwh               = min(requiredExtraKwh, chargePowerLiftKwh)
```

The charge-power cap credits only the **remaining** window when computed mid-window (v1.39.0).

- **Why only the remainder:** The 30-min recompute tick runs around the clock and `resolveCheapWindow` deliberately walks back to the true window start for display honesty. Crediting the full window length would therefore over-credit up to ~6 h × `chargeCapKw` of nonexistent lift and present an undeliverable buy as fully meeting the cushion.
- **Charge-only since v1.49.0**
  - The horizon is already trimmed to ≥ the current hour upstream. v1.49.0: the cap is **charge-only** — `chChargeWatt` limits grid→battery power and window house load rides the grid service feed, never debiting the charge budget.
  - While the charger runs, the home is on grid bypass, so charging hours do not drain the pack either (the prior shared-budget model double-counted window load and under-sized buys ~5×, falsified by measured window imports sustaining ~2× the cap). Only `legEff` of what reaches the charger is stored.
- **Cores the rate counts:** With `ARB_CHARGE_CAP_KW` at 0, `chargeCapKw` is a Core count × the per-Core rate, back through the charge leg (`planChargeCapKw`; 7.2 kW where the count is unknown or under one). Since v1.209.0 the count is the connected slots less those the standing pool alarm counts out, never under one while a slot is connected (`forceChargePoolSlots`' `rateCount`, the force-charge tick's own count: chapter 15 part 2).
- **With a slot counted out:** While it counts a connected slot out, `chargePowerLiftKwh` is therefore computed for fewer Cores: a plan the full connected count states as met can bind on charge power (`bindingCap` `'chargePower'`, or its refinement `'evContention'`) and, where the deliverable lift no longer holds the line, disclose `cushionShortfall`.
- **Fixed cap, and timing:** With `ARB_CHARGE_CAP_KW` above 0 the cap is the option, and the alarm changes nothing in the plan. The count is the verdict's as it stands when the plan is computed.
- **What no text names**
  - No plan field names the alarm as the cause of a lower cap, and the evening notice, the card and the planner's log have no words for it: a plan that binds on charge power for this reason reads `'chargePower'` or `'evContention'` like any other.
  - The alarm itself says a Core is out of the pool, and the force-charge tick's log lines (part 2) say how many Cores its rate counts; neither names the plan's cap.

`bindingCap` resolution: `'requirement'` by default; where even `hiLift` cannot hold the line, `'poolHeadroom'` when `poolHeadroomLiftKwh ≤ chargePowerLiftKwh`, else `'chargePower'`; otherwise `'chargePower'` when `chargePowerLiftKwh < requiredExtraKwh − 1e-6` or, in cost mode, when it bounds the lift toward the cost target.

- **EV contention and shortfall**
  - A `'chargePower'` that a predicted EV's share of the grid input causes is named `'evContention'` (v1.60.0). **`cushionShortfall`** is driven by the re-simulated trough *under the lift actually deliverable* (`troughAtLift(liftKwh).minKwh < targetFloorKwh − 1e-6`) — so neither a full-clamp erasing the lift nor a below-empty deficit can present as "requirement met".
  - If the shortfall exists while `bindingCap` still reads `'requirement'` (a clamp, not a linear cap, was the limiter), the flag is re-attributed to the tighter physical bound so it is never `'requirement'`-with-shortfall.
- **The over-buy ceiling:** Finally the **over-buy ceiling** is a *flag only* (resilience wins; never set in cost mode, v1.127.0): when the cushion IS met and `targetPackKwh > fullKwh − morningPvSurplusP90Kwh · pool ÷ panel + 1e-6` (v1.202.0), `bindingCap='overBuy'` — the buy is kept and the accepted clip is disclosed.

#### Outputs

`buyKwh = liftKwh / legEff` (the meter sees more than the pack stores). In cost mode this figure and the next count the lift raised toward the cost target.

- **Target and troughs:** `targetSocPct` = the pack the with-buy window walk reaches at the close ÷ `fullKwh`·100. `minProjSocPct`/`minProjSocTsMs` come from the whole-house re-simulation past the close with the resilience lift alone. Since v1.186.0 the ledger's floor verdict reads `cushionTroughSocPct` against `cushionLineSocPct`, the trough and the line the plan was sized on. `baselineMinSocPct` is the minimum of the same re-simulation with no buy.
- **Charge or hold:** `chargeTonight = buyKwh ≥ minBuyKwh` (`ARB_MIN_BUY_KWH`, default 1). Below that minimum the night is a "hold", no nagging about a trivial top-up.
- **The rationale:** A composed `rationale` string carries the buy, target, no-buy trough, floor+cushion line, and the honest shortfall / over-buy / pre-window notes.

**Expected buy (v1.187.22).** `buyKwh` is the buy the plan is **sized** on: the islanded worst case (P10 PV, P90 load, the committed P90 EV block, no reserve floor on the pre-window carry). It is not what the write draws.

- **What the write draws:** The write is level-driven: the reserve setpoint (`clampReserveTarget(setpointSocPct)`, at most 50%), then — when force-charge rides the night (`forceChargeEnabled`) and the cost ceiling sits above the reserve maximum — force-charge to `forceChargeStopPct(costCeilingSocPct)` (`nightForceCharge.armedWriteLevelPct`, from the same plan fields `armFromPlan` arms).
- **An example, and scored nights:** The plan once announced "Buy ~64.2 kWh" from a sizing start of 16.9% at the 00:00 window open (P90 load ×1.35 and a 19.3 kWh P90 EV block before the window); the pool was at 46%, and from there the write draws ≈34 kWh (50% reserve, then force-charge to 80.4%). Over the seven nights scored on the delivered basis, delivered/buy had a median of 0.49.

The plan now also carries:

- `expectedStartSocPct` — the SoC expected **at the window open**: a **grid-present** carry from now to the window open on the median forecast (`loadP50W`: the day-ahead `forecastLoadW` without the P90 factor, its expected-value EV kept, never the P90 block; `pvP50W`, falling back to P10), weighting the current hour by its remaining part, floored at the reserve the SHP2 holds (`expectedCarryKwh`). The day-ahead forecast's hours start at the next hour, so an in-progress hour missing from the band is carried at the next hour's figures; any other missing hour leaves no median basis. Mid-window it is the live SoC.
- `expectedWriteLevelPct` — the level the write drives to (above).
- `expectedBuyKwh` — what the write draws from that start (`expectedBuyFromPlan`), never negative, bounded by what the window can deliver on the median load (`expectedWindowLiftKwh`, the sizing's contended rate with `loadP50W`), × `fullKwh / legEff`:
  - the **reserve leg** — below the written reserve the reserve charges the pool up to it at the window open and then holds the house on the grid; at or above it, nothing;
  - the **force-charge leg**, when force-charge rides the night — from the reserve or above, the house runs from the pool (held at the reserve) until the just-in-time start, and the force-charge then fills to its stop, so the drain before the start is bought back too.
    - **The expected start:** `expectedForceChargeStart` walks the window minute by minute on the median load the way `decideForceCharge` decides each tick. There is no start at or above the stop, and none in the last `FORCE_CHARGE_MIN_RUN_MS`. Otherwise the start is due once the clock reaches `forceChargeStartAtMs` for the armed ceiling, the pool, the hour's median contended rate × `legEff` and the window's remaining P90 EV displacement.
    - **Rate, EV and draw:** The rate so multiplied is what `forceChargeRateKw` reads live. The EV displacement is `evDisplacedPackKwh`, as the live tick reads it from the plan. An in-progress hour missing from the band supplies its EV from the same next-hour stand-in as its load. Draw = stop − the pool at the start; no start expected ⇒ 0.

  - the **line force-charge** (v1.200.0), on a night whose outage line is armed and whose cost stop does not already clear ⌈L⌉ + 10 (`forceChargeModeOf` with the plan's own gates; `expectedForceChargeMode: 'line'`).
    - **Until the start**
      - v1.200.1: it covers a reserve reading the write too (`lineStanding`), the walk the same and no write in it. From the reserve or above, the house runs from the pool until the line's start.
      - That start is timed to max(target, ⌈L⌉ + 5) (95 where ⌈L⌉ + 10 > 100) at the close less 20 minutes on `tickPoolKwh`. This is the pool the tick times its start on: the panel's own nameplate `backupFullCapWh`, equal to `fullKwh` here.
    - **From the start to the close**
      - From the start the pack rises at the hour's median contended rate × `legEff` (the house on the grid, the P50 sun on top) up to the panel ceiling, **to the window close**.
      - At the ceiling the panel switches the slots' Charge Now off by itself and leaves it off, so the walk lets the house draw the pool again from there; back under that start target it switches them on again, as the tick does (`lineReOnDue`: at most twice a night, 15 minutes apart, never in the last 20 minutes).
      - `expectedWriteLevelPct` is the expected **close** (2027-01-04 21:30 at 0.944: a 55.55% line, the force-charge from ~03:25, ~78.4%, ~28.2 kWh where the reserve alone expected none).
    - **With a predicted EV:** A predicted EV pulls the start earlier (its displacement is counted, as the tick counts it) while the median walk charges at the full rate, so an EV night can reach the ceiling well before the close: 2026-10-29 21:30 at 0.944 starts at the window open, reaches 80% and is drawn back to ~72.1% by the close.
    - **A stop at the ceiling:** A plan whose walk reaches the ceiling carries `expectedLineCeilingStop` (the ceiling and the start target), and its texts say the panel switches the force-charge off there and the add-on switches it back on under the start target, never that it stays on until the window closes (6 of the year's 39 line-mode plans).
    - **What the window can deliver**
      - The walk books the reserve leg as instant, so the close is capped where the leg and the walk ask more than the window can deliver (`expectedDeliverableBound`). The cap is the window-open pool plus that deliverable and the window's P50 PV, floored at the 50% reserve.
      - The stop is set only where that reach clears the ceiling: 2026-10-29 21:30 on nameplate at 14 h, 30% plus ~57.9 kWh, ~92.8% with no stop.
      - 206 of the year's 919 bound line plans at 4-20 h (224 of 1,037 at 0.944) reach under 50% and state 50%, all disclosed, though the pool may close lower; only these are spoken as ending short of their level (`chargeEndsShortOfLevel`).
    - **As the line rises** (`lineForceChargeYear.test.ts` T15) the force-charge never disarms and neither its start target nor its ceiling falls (the start target can with `ARB_COST_MAX_SOC_PCT` above 95); the expected close and buy can (on 384 / 395 and 136 / 138 steps, pinned), never to an undisclosed close under the line.
    - **Against the worst-case figure:** Because the walk runs to the close, the expected buy on a line night usually **exceeds the worst-case figure the plan is sized on** — the overshoot, not the EV: on the year 24 of the 39 line-mode plans exceed `buyKwh` and 20 the de-biased figure, and 12 of the 20 with no predicted EV exceed `buyKwh` (`lineForceCharge.test.ts` T4).
    - **Between targets and versions:** The expected figure is not monotone in the target: a higher target starts earlier from a less-drained pool, and the figure can move either way between targets. On the year with eligibility the expected buy never falls below v1.199.1's (36 plans rise; `lineForceCharge.test.ts` I-A6 pins it rather than assuming it).

  - **The line claim** (v1.205.0). A night the line force-charge is armed on, in line mode or carried by the cost force-charge with its walk past the stop, is **carried** only where two walks hold the line (L − 0.05, `lineWalkHolds`).
    - **The two walks:** One is the **median walk** above (the close every surface states). The other is the **assured walk** (`assuredClosePct`): the same walk with nothing charging before each whole ON minute up to the window open + `FORCE_CHARGE_OPEN_ALLOWANCE_MS`, its reach counted from that minute. Its close is the lowest of them, capped at the reach and never floored at the reserve.
    - **The allowance**
      - The allowance is 20 minutes, built from the actuator's own constants. They are the reserve write's tick at or after the open, its readback (which writes the panel ceiling), and the ceiling's readback (which sends the ON).
      - Last is the re-issue of a Core that missed it after `FORCE_CHARGE_ON_VERIFY_AFTER_MS` plus a tick of stamp jitter, read back a tick later. On 2026-11-10 the ON came at +2:47, every Core reading ON at +19:47.
      - A start timed inside the window carries its own slack (⌈L⌉ + 5 by the close less 20 minutes); a start at the open carries none, hence the second walk.
    - **Why every minute is walked:** The latching walk is not monotone in the minute (2027-08-09 13:00 at 0.944, 12 h: ~69.1% at +5 min, ~76.2% at +20, ~77.8% on the median), so every minute is walked; where the median start is past the allowance only its end is (the reach falls with the minute).
    - **When the allowance runs:** The allowance is anchored at the window open: it runs only while the plan's own start (`max(open, now)`) is inside it, defers only the remainder, and lapses at +20 minutes whatever is read. A verified ON (`forceChargeOnVerifiedAtMs`, read through `armedLineRunOnSinceMs`) ends it only where stamped at or after the window open and at or before the plan's pool reading.
    - **A verify during a recompute:** Index.ts reads the time and the pool before its first await and the record after, so a verify landing in between keeps the allowance for that recompute. The same recompute may read the run as on, and then walks it from a pool read before the ON and still discloses `lateStart` (the conservative side; nothing is pushed) until the next recompute, past the allowance's end (accepted).
    - **A late-start night:** A night whose median walk holds and whose assured walk does not is disclosed **`lateStart`**: `cushionShortfall`, cause `'envelope'`, still armed, its level, buy, start and ledger `expected_buy_kwh` the median walk's.
    - **What the texts say**
      - The rationale, the 21:30 push, the card (on a line-mode night), the ARMED line and the mid-day push say the line is too close to the expected close to allow for a late start.
      - They call it a late switch-on at the window open where the plan's own force-charge start is inside the allowance (`cushionLateStartAtOpen`). They call it a late start of the window's charge where that start is past the allowance or none is expected.
      - There only the reach counted from the allowance's end moved: 2027-02-15 21:30 on nameplate at 18 h, the force-charge from ~00:58; 4 of the 57 below. They never state a switch-on at the open the plan does not make, nor what the actuator or the Cores will do.
      - The spoken notice says the cushion is not fully met, as on any shortfall.
    - **Under a refused arm** nothing is armed, so the 21:30 and mid-day pushes say instead that nothing is armed to carry the line, on every kind (chapter 15 part 4).
    - **Carried by the cost force-charge:** A cost-carried `lateStart` night carries its close past the stop (`expectedCloseAfterStopPct`, otherwise carried only under the line). The rationale, the 21:30 push and the ARMED line name that close, never the stop. Its card row says the force-charge runs and the line is not claimed, as on any cost-carried line night. Examples are 2027-02-05 21:30 at 0.944, 20 h (~59.9%, its stop 87%) and the 12 cost-carried nights below.
    - **Lines near the reserve maximum:** The same rule reads a line in (49, 50]: the stated close is floored at 50%, the assured walk's is not. On 2026-11-27 21:30 at 0.944, 16 h, the median walk holds a 49.99% line, capped at a reach of ~50.0%, and the assured walk does not, ~47.5% at the allowance's end. Floored, every minute would read 50% and the night be carried.
    - **A close on the reserve**
      - The walk itself still holds a pool it draws down at the written 50% reserve. A close the walk ends on the reserve is therefore read at 50%, not at the 49% the panel holds a pool it charged up to.
      - A pool drawn down onto a written reserve is measured held at it only on holds under 7 hours (see the reserve hold below).
      - So 2026-10-19 21:30 on nameplate at 13 h is carried (a residual): a 49.63% line, the cost force-charge from the open, a predicted EV drawing the pool back to the reserve.
    - **On the test year**
      - On the year's 21:30 plans at 4-20 h on both pools 57 carried nights are disclosed (45 in line mode, 12 cost-carried) on 22 dates, 53 of them one-hour windows (49 on a Friday); at a 4-hour cushion no line on the year is above 50%, so none.
      - Replayed through the real apply, readback, ceiling and ON decisions with every Core switching on, and with one or two Cores 17 minutes late, no claimed one-hour night closes under its line (`lineAtOpenReplay.test.ts`; 7 to 17 of 168 did on v1.204.0).
    - **Not covered**
      - Not covered, and not pushed (a mid-window flip of the served plan is not pushed): a start worse than every Core switching on at the allowance's end — a ceiling re-sync beside a late Core, a re-ON that takes late — and an unpredicted load.
      - After the allowance lapses the median check still reads the reserve-floored close, so a mid-window recompute of a line in (49, 50.05] reads as held on the floor.
  - **A cost-carried night's close past its stop** (v1.205.0) is capped at the window's reach as a bound line walk's close is — the window-open pool, the deliverable and the window's P50 PV (`lineWindowReachKwh`, the one expression both read) — and floored at the 50% reserve where stated: 2027-02-05 21:30 at 0.944, 20 h, ~59.9% (the walk alone, ~65.8%). Nothing bought, levelled or written reads it; nights already disclosed for their sizing name the capped close.

  From below the reserve the two legs come to `level − start` (2026-10-12: ~45% → 50% → 80%, ≈35 kWh).

  - **From above the reserve:** From above it they come to more: on the 2026-10-12 inputs a pool at 74% at 21:30 opens near 66%, is drawn to ~58% by a ~03:14 start, and buys ≈22 kWh (the window-open arithmetic said ≈14); 2026-09-30 (74% at 23:00, drawn to ~55%, charged to 76%) is that shape.
  - **Zero and null:** 0 on a hold; null when an hour of the carry or the window, or a minute of the walk, has no P50 basis (the rationale's and the card's headlines and every spoken or pushed line then state no expected kWh; the worst case appears only in the labelled sizing sentence and sizing line).
  - **In the rationale:** The rationale's `Expected:` sentence names the start, the reserve leg, the expected force-charge start and the pool then, or that no start is expected.

The pool basis is the planning pool, the same as `buyKwh`'s, so the two figures compare like for like (since v1.202.0 the packs' measured capacity, the basis of the SoC; the live force-charge times its start on the panel's `backupFullCapWh`, the nameplate figure the walks mirror).

- **An estimate, not a reading:** The expected buy is an estimate of the energy into the Cores, never a meter reading: the grid meter also counts the house load the grid serves during the window and the Cores' own standby while the grid charges them.
- **What reads the figures:** On an overnight leg nothing sizes, arms or gates on the expected figures (the pool expected at its open is one term of a mid-day leg's reserve, T_mid below, and since v1.228.0 such a leg is armed only where it is expected to draw 1 kWh or more), and the de-bias (§12) never touches them.

**What is stated (v1.187.22).** Anything spoken or pushed states what the write will do: the level it drives the pool to (`chargeLevelPct` — `expectedWriteLevelPct`, else, on an older plan, the reserve as written) and the energy it is expected to draw (`statedBuyKwh` — `expectedBuyKwh`, else nothing: never a fallback to `buyKwh`).

**Where the worst case appears:** The islanded worst case is a sizing basis, not an outcome: it appears once, in the rationale and on the card, labelled as such.

**Order of the rationale:** The rationale leads with the charge: "Charge to ~80% in the 00:00–05:00 window: ~34.9 kWh expected." It says "toward" when the window cannot pass the whole draw, and no kWh with no expected figure. The `Expected:` sentence follows, and then the sizing sentence (`sizingBasisText`).

That one reads "Sized on an islanded worst case (P10 PV, P90 load including any committed EV session, no grid) of ~63.9 kWh, from ~17.6% at the window open, projecting ~80.4% by the window close." With a learned de-bias (§12) it gives the de-biased figure with "(raw estimate … × F realized-buy calibration)" beside it.

- **The worst-case arrival** (`targetSocPct`, the sizing sentence's "projecting ~X%") is stated once, there.
  - **Reserve sentence and push**
    - The reserve sentence that follows when the requirement exceeds it names the written reserve and the ask only. It no longer adds "and the window is only expected to reach ~X%".
    - The supervised push no longer says "The pack is only expected to reach ~X% — the reserve is the ask, not a forecast".
    - On a reserve-only night that read "charging to ~50% … ~5.1 kWh expected … only expected to reach ~27.5%": two outcomes, the one called expected the sizing basis.
  - **Card and Home Assistant:** The card shows it as "Worst-case arrival" (sub "sizing basis") and Home Assistant as "Night-Charge Arrival SoC (Worst Case)" (§9).
- **"Toward", not "to"** (`expectedDeliverableBound`, `chargeIsWindowBound`): when the window cannot pass the whole expected draw on the median load, every surface that states the level says the write charges *toward* it.
  - **Push, speech and card:** The push title and body say "charging toward ~80% tonight" and "… overnight, as far as the window can deliver, ~14.2 kWh of grid energy expected". The spoken pair says "toward 80 percent … which ends before it gets there" / "rumbo al 80 por ciento … y termina antes de alcanzar ese nivel". The card says "expected charge toward ~80%".
  - **Friday's one-hour window:** Friday's one-hour 23:00 window from ~48% passes ~14 kWh, ~62%, not the 80% it charges toward.
- **The whole-house island troughs** are labelled wherever they appear ("Whole-house island projection (if the grid were lost)" in the push; "Island low, no charge" / "Island low, with charge", sub "if the grid were lost", on the card): with the grid present the SHP2 holds the reserve.
- **A night expected to charge nothing** (`noChargeExpected`: the expected draw is under `NO_CHARGE_EXPECTED_KWH`, 0.05 kWh — what a push would state as "~0 kWh") is not a charge.
  - **When it happens:** The pool is expected to open the window at or above the level the write drives it to. On a reserve-only night that is above the reserve (the 2026-10-12 inputs at 74%, force-charge not riding: opening ~65.9% over a 50% reserve). With force-charge riding the night it is near enough its stop that no just-in-time start is expected (opening ~91.9% under an 80% stop).
  - **The write and the push**
    - The write is unchanged (the reserve is still raised and restored; a force-charge still stands by), and every surface says what it does. The push says "Night-charge: reserve held at 50% tonight — no charge expected".
    - Its text is "Holding the backup reserve at 50% overnight as a floor; no charge is expected — the pool should open the window near ~65.9% and stay at or above 50%", or "reserve hold at 50% recommended" in advisory mode.
  - **The spoken pair** is "The backup reserve will be held at 50 percent in the charge window that opens at 00:00. No charge is expected." / "La reserva de respaldo se mantendrá en el 50 por ciento … . No se espera ninguna carga."
  - **Card, morning push and rationale:** The card says "50% — reserve held as a floor — no charge expected". The morning push says "the reserve was held at 50% overnight as a floor (no charge was expected)". The rationale says "Hold the reserve at 50% in the 00:00–05:00 window: no charge expected." None says "charging to ~50% (~0 kWh)", "about 0" or "less than 1 kilowatt hour".
  - **With no expected figure:** No expected figure is not an expectation of none: with no P50 basis the charge shapes apply, with no kWh.
- **One floor+cushion line** (`floorCushionLinePct`): the line the plan is sized on — the reserve floor plus the cushion as applied (`targetFloorKwh`, recorded as `cushionLineSocPct`; on `islanded-outage` the cushion on the packs' measured capacity) — on the charge push, the hold push, the card's hold summary and its "Island low, with charge" stat.
  - **The figure stated earlier:** The charge push and the stat used to state `reserveFloorPct + cushionPct`, the legacy flat band, which is the applied cushion only on the `legacy-pct` basis (a resilience plan with an 8 h cushion on a 1 kW island is sized on 27.55% and was pushed as 31%).
  - **Plans before v1.186.0:** The sum stands in only on a plan issued before v1.186.0, which has no `cushionLineSocPct`.
- **When force-charge is expected to start** (`expectedForceChargeStartMs`, the just-in-time walk's start; null when none is expected): the supervised push's force-charge clause says it — "Then, at ~02:43, timed to finish by the window close, it switches the panel's force-charge ON just long enough to reach ~80%, …".
  - **On a window-bound night** "Then it switches the panel's force-charge ON at ~23:00 and charges toward ~80%. The window is expected to close before it gets there, and force-charge switches OFF then.".
  - **Without an expected start:** With no start expected "It also arms the panel's force-charge toward ~80%, timed to finish by the window close. It is not expected to start.". With no P50 basis, untimed ("just in time to finish by the window close").
  - **The earlier words:** It said "near the end of the window, … just long enough to reach ~80%" on every night, Friday's included.
- **The level a night is expected to reach** (`chargeLevelPct`): the force-charge stop when force-charge rides the night and a just-in-time start is expected; the reserve as written when no start is expected (`expectedForceChargeStartMs` null) — the force-charge only stands by, and the pool is expected to stop at the reserve.
  - **An example**
    - From 40% under a 51% cost ceiling the pool opens near ~31.9%, the reserve leg draws ~18 kWh to 50% and no force-charge start is expected.
    - The push says "Night-charge: charging to ~50% tonight (~18 kWh)", and the speakers "Charging the backup pool to about 50 percent, about 18 kilowatt hours, …". The card says "18.0 kWh — expected charge to ~50%", and the rationale "Charge to ~50% in the 00:00–05:00 window: ~18 kWh expected." Every surface had said "to ~51%".
  - **What is unchanged:** The force-charge clause still says it is armed toward ~51% and not expected to start. The write's own level (`expectedWriteLevelPct`) and the expected-buy model are unchanged; the card mirrors the rule (`chargeFigureParts`).
- **No EV-contention note on a night expected to charge nothing.** The push's "NOTE: EV charging is predicted inside the window (…); it shares the grid input, leaving ~2.5 kW for the packs while the car charges." (and the unmodelled "if the car charges overnight the packs will receive less than planned") describe a pack charge such a night is not expected to make; the push and the card leave both out there. A charge night keeps them, and so does a hold the car's charging starves, where the note is why nothing can be charged.

#### The leg (`WindowSpec`)

`buildNightChargeInputs` and `computeNightChargePlan` take the leg a plan sizes as a `WindowSpec` (`kind` overnight or super off-peak, `role` cost or backup). The plan held and served is the overnight cost leg — `OVERNIGHT_WINDOW_SPEC`, or no spec, the same plan byte for byte; the daytime charge the evening job can arm in its place (v1.228.0, part 6) is a mid-day cost leg sized beside it. A mid-day leg differs only in terms that are no-ops on the overnight leg, where there is no sun:

- **The window** the chooser pinned (`window`), not the one the resolver finds.
- **The packs' acceptance** (`packAcceptKw`; default `chargeCapKw × legEff`, the grid charge rate alone): PV and the grid charger share it, so an hour's grid gain is at most the acceptance less the hour's PV (`gridGainKw`; P10 PV in the sizing walk, P50 in the expected deliverable). With no PV it is the contended rate × `legEff` as before. The EV-contention derate is measured on the contended rate without it.
- **The P50 PV credit** (`expectedPvChargeWalk`): the sun that lands in the pack while the write charges — during the reserve leg, and during the force-charge — is not bought, and the house draws on the pool only once the reserve leg is done.
  - **The walk and an example**
    - The sun lands at `legEff` (v1.194.0; the grid gain beside it is already pack-side).
    - Walked minute by minute with the force-charge timed as the live tick times it (`forceChargeStartAtMs`, PV-blind); on the 09-30 morning from 29.9% at 10:00 the expected buy is ~37.3 kWh sunny and ~50.5 kWh cloudy (~35.9 and ~49.8 with the sun at unity), against 47.8 kWh PV-blind, and an independent minute model of the write agrees (`middayPlan.test.ts`).
  - **No sun, and the bound:** With no sun the credit is 0. The acceptance bound above stays on the raw PV (conservative).
- **C_mid**, the cost ceiling under the charge taper (`curtailFromPct`, the saturation threshold of the Cores' charge ceiling, `chargeTaper.ts`): `min(ARB_COST_MAX_SOC_PCT, taper − 100·S50/full)`, basis `pv-curtail`, where S50 is the P50 surplus from the window close to the on-peak start. The ceiling is the mean of each home Core's own `chgMaxSoc` while its projection is a fresh reading that carries one, and 100 for a dark Core or a fresh one that reports none (`chargeCeilingPctsOf`), never a cached setting: a higher taper can only raise C_mid, so a Core whose setting is not known never lowers the buy.
- **T_mid**, the reserve written at the window open (`middayReserveTargetPct`): `clampReserveTarget(max(floor + 1, ⌈line⌉, ⌊expected pool⌋ − 2, ⌈R⌉))`, R the resilience setpoint over the window close to the next chargeable open (`troughFromPack`), asked whatever cost mode says. The reserve write carries the resilience lift; the force-charge carries only the cost fill. R is usually above 50, so T_mid is usually 50. The plan records which term set it (`reserveTargetBasis`).
- **The re-entry hold** (`middayReentryLinePct`): after the pool stops at its reserve the panel resumes discharging only once it has climbed back roughly 20 points above it (measured at 36–38% against a 16% reserve; chapter 7, the on-peak idle-pool notice).
  - **When a mid-day leg holds:** A mid-day charge restores the reserve at 15:00, so a write whose level — the reserve T_mid, or the force-charge stop when force-charge rides the leg (`expectedWriteLevelPct`) — is under floor + `MIDDAY_REENTRY_MARGIN_PCT` (25) would leave the pool where the panel holds it and the grid carries the house into on-peak. Such a leg holds (`middayReentryHold`: the level and the line; the rationale says why).
  - **With the line force-charge:** A leg the line force-charge is armed on never holds (v1.200.0, `lineForceCharge.test.ts` T23): its outage line outranks the re-entry economy, and there the level is the walk's capped close, not the write's; its rationale says the re-entry line is not met.
  - **What the level counts:** The level is a fact about the write, known with or without a P50 basis; a window that cannot deliver all of it ends lower, and the window's PV above it is not counted. With force-charge riding the leg the stop is C_mid and the line is cleared; a reserve-only leg holds when T_mid is under the line (38% against 41% on a light day).
  - **Not established:** Whether the panel counts the re-entry from the restored reserve or from the stop point is not established; the line counts it from the reserve.
- **The backup anchors** (`backupHold`): with a backup armed ahead of the cost leg, the islanded carry is max(walk, hold) at the backup's close and the expected carry is held at the hold until then — the pool the cost leg is sized from is the one the backup protects. A hold whose window has closed is history.
- **A backup leg** is sized for resilience and never force-charges. Its arm test and its setpoint are one walk: the islanded P10 PV / P90 load walk from its close to the horizon end the caller passes, against reserve + cushion (`troughAtLift` for the backup is the whole-house trough the setpoint is solved on).
  - **Horizon on option A:** On option A — the default the shadow uses — that horizon is the next overnight open, so the backup alone carries the house to 23:00 if the mid-day charge never happens; with the line plus about 18 hours of P90 drain the setpoint is above 50 and the reserve is written at 50.
  - **The other legs:** Every other leg keeps the cushion test it has: the pack at the window close. Every leg's setpoint is its own arm test (v1.196.0): the walk for the backup leg and the `legacy-pct` band, the pack at the window close for the overnight cost leg, T_mid for a mid-day leg.

The evening job arms a mid-day leg only as "The daytime charge in place of tonight's" says; the shadow sizes both legs and arms nothing.

- **The digests:** `legacyIdentity.test.ts` holds 1,104 overnight plans (a year of evenings, middays and mid-window recomputes, and the 2026-10-12 and 2026-09-29/30 nights) to digests: produced before the leg existed and reproduced by it, then regenerated for v1.194.0's charge leg (472 moved) and for v1.196.0's write setpoint, `basisBlockedBy` and PV factor (870 moved).
- **Direction of the charge leg**
  - The same test pins the direction of the charge leg against the planner without it (v1.196.0's, `legacyIdentity.withoutChargeLeg.figures.json`): no buy, no expected buy and no requirement fell. 95 worst-case buys rose, by up to 2.84 kWh, mean 0.44.
  - 108 expected buys rose — 118 when v1.194.0 measured the charge leg against v1.192.0's planner, before this setpoint. One hold became a 1.49 kWh charge. A setpoint fell only on a window-bound charge whose requirement rose or on a hold, whose setpoint is the no-buy pack at the close.
- **Against v1.192.0** no buy and no requirement fell; 85 expected buys rose and 122 fell, and 381 setpoints fell, every fall on the islanded-outage leg, whose setpoint is now its line or its cost target.
- **Nameplate and measured scale:** The digests are the planner on the nameplate line, which a plan without a measured capacity scale (or with a scale of 1) reproduces byte for byte; the add-on passes the measured scale, and `measuredCushionLine.test.ts` holds the same year at 0.944 to its own per-case figures (`measuredCushionLine.figures.json`).

#### The daytime charge in place of tonight's, in part 6

With `ARB_COST_WINDOW` on `super_off_peak` (v1.228.0; unset as shipped) an evening whose night needs nothing for an outage (with `ARB_OUTAGE_CUSHION_HOURS` at `0` this is not asked, v1.229.0) arms the next day's 10:00–15:00 charge in place of tonight's where the other conditions hold too. With the cushion at `0` an evening whose night is still a day or more off can arm nothing at all: that night's own evening decides (v1.229.1). The conditions, what is armed, the night left without a charge, and the cycle in shadow stand in [part 6](15-6-night-charge-daytime-cycle.md).

---

