### 9. Delivery surfaces

**State payloads.** `nightChargeStateFields(plan, now)` + `nightChargeGateFields(readiness)` (and, v1.189.0, `nightChargeRoleFields` + `middayChargeStateFields`) are spread into **both** the MQTT state payload (`mqttDiscovery.ts`) and `/api/ha-state` (`index.ts`) — deliberate MQTT/REST parity.

- **When a plan is fresh:** A plan is *fresh* only when `basisComplete && age < PLAN_STALENESS_MS` (12 h = 43 200 000 ms, design I12): numeric fields are null and `charge_tonight` strictly `false` otherwise, so a dead or wedged advisor (the host power-cycles daily) can never leave a stale ON.
- **The window strings** are informational (published whenever the plan carries a window) and **day-qualified beyond 24 h** via `fmtSiteDayHm` (formerly `fmtPhoenixDayHm`, kept as an alias) — `"23:00"` within a day, `"Mon 00:00"` beyond — so a Saturday plan resolving Monday's window is never presented as tonight's (v1.39.0).
- **Before a daytime charge:** On a night left without a charge for the next day's daytime one (v1.228.0, part 6) `overnightStandDownFields` sets the figures and the role to null and `charge_tonight` to `false` until that window closes.

**HA MQTT-discovery entities** (all carry `expire_after = 90 000 s` (~25 h) so the once-nightly cadence doesn't trip expiry but a dead add-on flips them to `unavailable` — a retained `charge_tonight=ON` from a dead advisor would be worse):

| Entity | Type | Content |
|---|---|---|
| `ecoflow_night_charge_recommended` | binary_sensor | `charge_tonight` — the single flag an owner automation gates on |
| `ecoflow_night_charge_target_soc` | sensor (%) | The reserve SETPOINT for the advisory automation to write — `plan.setpointSocPct` clamped to the actuator's `[10, 50]` envelope (`clampReserveTarget`). Not a predicted SoC (v1.62.0 ask/forecast split). More below the table. |
| `ecoflow_night_charge_expected_soc` | sensor (%) | The pool SoC at window close projected on the islanded worst case the plan is sized on (`plan.targetSocPct`, contention-derated; the rationale's "projecting ~X% by the window close"), not the charge the write is expected to make (that is `ecoflow_night_charge_expected_buy_kwh` and the push's level). Its value is unchanged by v1.187.22, and its friendly name is "Night-Charge Arrival SoC (Worst Case)" (was "Night-Charge Expected SoC"); the unique_id, the config topic, the value key and the value are the same and no `object_id` is published, so Home Assistant keeps the entity_id it minted at first discovery |
| `ecoflow_night_charge_buy_kwh` | sensor (kWh) | The meter-side buy the plan is sized on — the islanded worst case (`plan.buyKwh`); its value is unchanged by v1.187.22, and its friendly name is "Night-Charge Buy (Worst Case)" (was "Night-Charge Buy"). The unique_id, the config topic and the value are the same and no `object_id` is published, so Home Assistant keeps the entity_id it minted at first discovery: history and automations carry over (a fresh install mints one from the new name) |
| `ecoflow_night_charge_expected_buy_kwh` | sensor (kWh) | v1.187.22 — what the armed write is expected to draw from the expected window-open SoC (`plan.expectedBuyKwh`, §5 "Expected buy"); `unknown` with no P50 basis |
| `ecoflow_night_charge_window_start` / `_end` | sensor (string) | Day-qualified `HH:MM` window bounds in site time |
| `ecoflow_night_charge_readiness` | sensor (diagnostic) | `LEARNING` / `READY_TO_CONSIDER_WRITES` / `BLOCKED` |
| `ecoflow_night_charge_write_ready` | binary_sensor (diagnostic) | Fail-closed gate boolean |
| `ecoflow_night_charge_role` | sensor (string) | What tonight's overnight window is for in the cycle the add-on runs (`nightChargeRoleFields`): `cost` (it carries the cost buy — every overnight cycle the add-on arms) or `backup` (the outage backup ahead of a mid-day charge, which nothing arms, so it is not published); null under the entities' freshness rule and on a night left without a charge (v1.228.0), which the template renders `unknown`. The entities above stay bound to the overnight leg |
| `ecoflow_midday_charge_recommended` | binary_sensor | ON only when a LIVE mid-day leg is armed to charge (`middayChargeStateFields`). With `ARB_COST_WINDOW` on `super_off_peak` that is from the evening that armed one until it has ended, is cancelled, or cannot run any more (the start missed, or a raise that the panel never took); it is OFF while the cycle is only computed: a shadow is never a recommendation an automation may act on |
| `ecoflow_midday_charge_target_soc` / `_reserve_hold` | sensor (%) | The mid-day cost leg's level (`chargeLevelPct`) and its reserve, T_mid — the refreshed figures once the morning refresh ran, null after a cancel and once an armed charge has ended or cannot run |
| `ecoflow_midday_charge_expected_buy_kwh` / `_buy_kwh` | sensor (kWh) | Its expected draw, and the worst case it is sized on |
| `ecoflow_midday_charge_window_start_at` / `_end_at` | sensor (timestamp) | The mid-day window: `device_class: timestamp` instants (ISO 8601, UTC), shown as times. The payload is null whenever no record is served (weekdays from 15:00 to the evening's run, from Friday 15:00 to Sunday evening's, all summer) and renders as `None`, which HA's MQTT sensor maps to unknown for every sensor type, ahead of any parsing and without a warning (core `mqtt/sensor.py`, `PAYLOAD_NONE`). v1.189.0 published them as text on the premise that a timestamp sensor logs a warning for that payload; it does not (restored in v1.190.1) |
| `ecoflow_midday_charge_refresh` | sensor (string) | `pending`, then the refresh's disposition: `unchanged`, `lowered`, `capped`, `cancelled`, `stood`, `not-comparable` or (v1.205.1) `not-armed` — the evening cycle would not arm, so nothing is re-sized; such a cycle reads `not-armed` from the evening, never `pending`; null (`unknown`) on an armed charge, which gets no re-check (v1.228.0) |

**More on `ecoflow_night_charge_target_soc`:**

- **Attributes since v1.204.0:** **v1.204.0** — two attributes (`NIGHT_CHARGE_ATTRIBUTES_TEMPLATE`; `json_attributes` is an allowlist, so exactly these), both null under the night-charge freshness rule. `pv_basis` is `cores` — the Cores' own band — or `panel` / `mixed` — the panel's own per-slot readings. With no solar basis it is `none`: v1.203.0's plan, cushion-only or its long-gap fill, or a refused plan.
- **Why the panel was refused:** `pv_basis_refused_by` is why the panel's readings were not used, a reason code. It is null when they were, where none was judged, and on the transient class.

The text entities of v1.189.0 (`night_charge_role`, the refresh) render a null as `unknown` (`{{ "unknown" if value_json.x is none else value_json.x }}`, the null pattern `ecoflow_backup_reserve_enabled` set). The window bounds render it as `None` (the row above): a timestamp sensor would log a warning for `unknown`, which is no datetime.

The mid-day entities read the shadow record while it is current — computed within 25 hours and its window not yet closed (`shadowServed`) — and null otherwise, with the same `expire_after`. Each mid-day figure (every entity above but the recommendation) carries a `basis` attribute from the state topic (`json_attributes_template`; the payload's `midday_charge_basis`): `shadow` while the mid-day charge is computed only, `live` for one that is armed (v1.228.0). The unique_ids, and so the entity ids, are the same for both; the attribute is what tells a preview from a charge that runs, in a dashboard, an automation or the recorder's history.

Buy, expected SoC and the window come from the latest plan, recomputed every 30 min: before the window they can differ from the announced and armed figures (`GET /api/night-charge/status` → `actuation`), and inside it the buy is what is still needed and reaches 0 once the target is met. The armed buy is not an actuation input — force-charge stops on the frozen SoC target.

The remaining gate diagnostics (`night_charge_under_buy_rate`, `night_charge_band_coverage_pct`, `night_charge_plan_nights_scored`, `night_charge_effective_n`, `night_charge_forecast_basis_pct`, `night_charge_exclusion_fraction`) ride the same payloads without dedicated discovery entities.

**`GET /api/night-charge/status`**: `{ enabled, mode, siteTimeZone, reserveWriteMaxPct, window, reserveFloorPercent, confidence, notify:{hour,minute,lastNotifyDay}, plan, armRefusal, readiness, actuation, legs, middayShadow, middayShadowPreview, recentOutcomes }`.

- **Fields present at times**
  - Present only where they apply (v1.228.0): `armStandDown`, why this plan's window has no charge on purpose, "the Tuesday 10am–3pm charge is planned in its place"; `actuation.daytimeWhen`, the name of a daytime charge on record; `daytimeWindow`, true, while the options ask for one (part 6, "The daytime charge in place of tonight's").
  - `actuation` carries the banner's own words in the same way: `lineStartClosed` and `writeUnread` (v1.200.0; the second on every leg since v1.228.1), `writeNeverHeld`, `restoreWaits` and `undoEnded` (v1.227.0).
- **Time zone and evening job:** `siteTimeZone` (v1.191.0) is the zone every time in it was computed in, and the card writes its clock times in it; `notify` is when the evening job fires, after the schedule's clamp (`nightSchedule.ts`).
- **A refused arm**
  - `armRefusal` (v1.187.22) is why a supervised or auto mode refused to arm this plan (`armRefusalReason`). It is "the announcement could not be delivered" when the arm reached no announcement channel (`eveningNotArmedReason`, §8b). The evening job records it with the notify latch, keyed by the refused plan's window.
  - It is served (`servedArmRefusal`) while the served plan is a charge plan for that window, in a write mode, until the window closes. Null otherwise.
  - An evening that misses its notify window latches the day and keeps a standing record: Saturday's refusal for the Monday window Saturday and Sunday share still leads the card on Sunday night.
- **Mode and reserve maximum:** `mode` is the resolved `NIGHT_CHARGE_MODE`. `reserveWriteMaxPct` (v1.182.0) is the panel's reserve maximum, so the card shows what will actually be written.
- **The actuation record**
  - `actuation` is tonight's supervised-write record: armed/applied/cancelled/reverted, the force-charge fields, `cancelDeadlineMs`, and `forceChargeOnVerify` (§8b). Since v1.209.0 the force-charge fields have `forceChargeLeftOutSlots`: the connected slots the ON was not sent to because the pool alarm named their Core out of the panel's backup pool, slot numbers, null with none.
  - Since v1.214.0 they have `forceChargeOnEarlyRetryAtMs`, `forceChargeOnEarlyRetrySlots` and `forceChargeOnRetrySlots`. Those are the early re-issue's time and slots and the slots of the re-issue at the 15-minute check, a time and slot numbers, null where none went.
- **What no route shows:** The record has no other field from the pool alarm's verdict, so the count the rate was timed with and the slots counted out of it are on no route. A slot the ON's readback check took as out of the pool is on one only where a failure with no slot in the pool reading ON lists it, unmarked, in `forceChargeOnFailedSlots`.
- **The ON's readback:** The verify field (v1.186.0) is whether the force-charge ON was read back. Since v1.209.0 `verified` needs a slot the pool alarm's verdict does not leave out reading ON.
- **The legs:** `legs` lists the charge cycle's legs in order — a trailing leg, the active one (the `actuation` record), the pending ones — each with its role, window kind, position, state (`armed`, `applied`, `restoring`, `completed`, `cancelled`, `missed`, `unconfirmed` (v1.227.0), `foreign`, `forceChargeOff`), window, cancel deadline and write stamps (`cycleLegsStatus`); one entry with one leg.
- **The mid-day shadow:** `middayShadow` is the mid-day cycle computed in shadow while it is current (the record above, `shadowServed`), else null, and `middayShadowPreview` the 21:30 push and spoken notice the mid-day switch would send for it (`middayShadowPreview`: never sent), else null.
- **The reserve floor:** `reserveFloorPercent` is read live from `projection.backupReserveSoc` — the same field the floor alarm defends; while a charge holds the reserve raised it is the raised value, and the runway, its alarm and the forecast then measure against the owner's reserve (`ownerReserveFloorPct`, chapter 12).
- **Recent outcomes**
  - `recentOutcomes` is an in-memory mirror of the last 7 ledger days refreshed by the timers, so the request handler never touches the DB inline (CWE-770).
  - Its rows are served whole, so each carries the six fate columns and the three re-issue columns of the force-charge ON ([part 3](15-3-night-charge-ledger-and-scoring.md), "The fate of the force-charge ON"), whose slot lists hold slot numbers only.
  - A stamp of those columns does not refresh the mirror (`refreshNightRecentOutcomes` runs on the 30-minute recompute tick, in the evening job and a minute after a start), so the route's rows show a stamp only from the next refresh; the record's own fields under `actuation` are current.
- **Access:** No auth: read-only, exposes no secrets, actuates nothing.

**The solar basis on the status's `plan`** (v1.204.0) is on every live overnight plan but one of the Cores' own band covering every connected slot.

- **Basis, day and slots:** Its fields are `pvBasis`, `pvBasisAsOfDay` (E), `pvBasisSlots` (`[{slot, source: core | panel | none}]`, slot numbers only) and `pvBasisChecks` (the 7-day energy balance's figures as of E).
- **Checks: ratios and nights:** The checks begin with `ratio`, `balanceDaylightRatio` and `nightResidualKwhPerNight`. From v1.211.0 they have `ratioUnguarded` (R without the %-scale guard) and `guardedDaylightRatio` (the daylight-only ratio at the nights' scale). With these come `nightResidualCoreFitKwhPerNight` (the night residual on the Core fit's own night terms) and `nightConstants`. The constants are per field slot: `basis` `panel-nights` or `core-fit` with `why`, `nights`, `firstNight`, `lastNight`, `gFitted`, `scale` ŝ and `kappa` κ.
- **Checks: threshold and line**
  - Next are `max7` and `threshold`, which is 1.05 (1.04 on plans made before v1.207.1). From v1.212.0 there are `line` (the line the newest week is refused above: the threshold, or the higher line of a low-solar week) and `lowSolar` (the allowance sets that line).
  - With these come `excessKwh`, `allowedKwh` and `estimateKwh` (the week's solar over its estimate, what the line allows, the estimate) and `max7OverLine` (the largest ratio of a judged week to its own line).
- **Checks: days; the refusal:** The last checks are `blindBandPct` (line ÷ R − 1), `fieldDays`, `newestFieldDay`, `fieldSlots`, the constants' days and charge hours per slot, `vendorDaysPresent`, `vendorMaxDiffKwh`, `nightMaxW` and `frozenHours`. After the checks come `pvBasisRefusedBy` (the reason's code and figures), `pvBasisTransient` and `pvBasisText` (the sentence the rationale closes with).
- **The evening push** adds " Solar from the panel's readings (7-day energy balance `<R>`, refused above 1.05)." to a plan on them (in a low-solar week "… refused above `<line>` in this low-solar week)."). It adds " Panel solar not used: `<reason>`." to a plan of v1.203.0's (cushion-only, or its long-gap fill) whose panel basis was refused. A refused plan's no-plan push carries the reason in its gate words.
- **The card's Basis stat** reads "panel solar" (or "Cores + panel solar") with "balance `<R>` ≤ 1.05" beneath (in a low-solar week "balance `<R>` ≤ `<line>` (low-solar week)"), or "no solar basis · panel solar refused" on such a plan, and shows the closing sentence word for word.

**A low finish** (v1.213.0, `lowFinish`, notify.ts). The pool read at the close, not late, more than 1 point (`LOW_FINISH_TOLERANCE_PTS`; the reading is a whole percent) under the level the evening notice named: the morning summary leads "fell short of the level announced" and its title gives "fell short (55% at the close, ~61.7% announced)".

- **Which nights it covers**
  - Any low finish counts, whatever caused it: an ordinary night with a late load is one. A reserve-only night and one whose close account is not given take it too, and there the body adds the two figures.
  - It never replaces another flag of the close account, and it is not read on a line night, on a night a cancel or a grid loss ended, or with no reading or no announced level.
- **A window-bound night** is not one (v1.213.2): where the evening notice said the window ends before the level (the spoken notice's "toward", `chargeEndsShortOfLevel`, stamped on the leg at the arm as `announcedWindowBound` and kept across a restart), the close account sets the reading beside that ("the evening notice said the window would close before ~76.3%") and the summary reads "completed".
- **No account of its own:** A night with no close account of its own (reserve only; a start the notice did not expect) says it in a sentence of its own, "The pool read 35% at the close; the evening notice said the window would close before ~50%." (`windowBoundClose`), unless the reading is missing or late.
- **Scope of the window-bound rule**
  - The push words its own "toward" by `chargeIsWindowBound`; the two rules differ only on a line walk whose level is the window's reach, a night whose record carries its line and whose summary is passed no `cost`.
  - The rule is the plan's own, so it follows any tariff's short windows (Friday's one-hour 23:00 window on the reference tariff) with no list of days; a night whose notice said "to" is judged as before, and a force-charge that did not run or did not take effect is still named by its own lead.
  - Nothing then flags a window-bound close that ends below what the window could deliver.
- **Summary, flag and card**
  - The summary goes with the restore: a night whose write never applied has none, and no flag.
  - Whatever flag the title carries (a line night's too: "closed at 48%, under the 55.6% outage line"; a grid loss: "stopped (grid lost)"; not a cancel) is kept on the record as `closeFlag`, and the web card's banner gives it in place of "Completed", with "reserve restore to 16% sent" while the restore has not read back.

**Notification** (`buildNightChargeMessage`, `notify.ts`) has three shapes: `charge`, `hold` and `insufficient_basis`.

- **Charge: title and body**
  - Since v1.187.22 the charge shape states the charge the write arms, never the worst case it is sized on (§5 "What is stated"). Its title is "Night-charge: charging to ~80% tonight (~34.9 kWh)" — "charge to ~50% recommended tonight" in advisory mode.
  - Its body is "Charging the backup pool to ~80% overnight, ~34.9 kWh of grid energy expected.", with no kWh where there is no expected figure. The body gives the whole-house island troughs without vs with the charge.
  - They are labelled "Whole-house island projection (if the grid were lost)" because with the grid present the SHP2 holds the reserve.
- **Charge: line, write, wording**
  - The body also gives the floor+cushion line the plan is sized on (`floorCushionLinePct`, §5), confidence, honest shortfall/over-buy notes, and the advisory automation contract or the supervised write. The supervised write's force-charge clause names where it stops (`forceChargeStopPct`) and when it is expected to start (§5).
  - A night expected to charge nothing reads "Night-charge: reserve held at 50% tonight — no charge expected" (§5). The wording is "toward" the level when the window cannot reach it (§5).
- **Charge: arming refused:** When a supervised or auto mode REFUSED to arm the plan, the push reads "Night-charge: planned charge NOT armed tonight" with the reason and no level or kWh. The reason (`armRefusalReason`) follows armFromPlan's checks in its order — an unresolved prior write, a force-charge OFF not verified, a window already more than 30 minutes under way. The push is never the advisory recommendation of a write nothing will make.
- **Refused reserve hold:** On a night expected to charge nothing the refused push reads "Night-charge: planned reserve hold NOT armed tonight". The body is then "Tonight's plan holds the backup reserve at 50% overnight as a floor, with no charge expected, but the supervised write was not armed — `<reason>`. The add-on will not raise the reserve tonight.". In auto mode it says "the write" rather than "the supervised write".
- **Refused, with a line force-charge**
  - Since v1.205.0 a refused night whose plan carries a line force-charge says once that nothing is armed to carry its line. The note is "NOTE: tonight's 59.4% outage line is above the 50% the panel accepts as a reserve, and nothing is armed to carry it — residual risk remains.".
  - For a line in (49, 50] the note stands beside the 49% the panel holds. It is then "NOTE: tonight's 49.99% outage line is above the 49% the panel holds the pool at under the 50% it accepts as a reserve, and nothing is armed to carry it …".
  - The note comes whatever the line's kind and in either write mode. It is never an armed night's line note, which states the close of a charge the refusal does not arm.
- **Refused: caps and envelope notes:** Where the sizing fell short the caps note comes first. A plan with no line force-charge keeps its envelope note (the reserve reading above the write, say). The card drops its line row then.
- **Refused, with a cushion line**
  - Since v1.205.1 a refused night with no line force-charge and no envelope note whose cushion asked for energy (`requiredExtraKwh` above 0) says once that nothing is armed to hold its floor+cushion line. The note names the line as its armed push names it.
  - For 2026-10-13 21:30, on nameplate at 4 h, it is "NOTE: nothing is armed to hold tonight's 31.3% floor+cushion line — residual risk remains." by `refusedCushionLineNote`. It comes after the caps note where the sizing fell short, in either write mode and either shape.
  - On the fixture year's 21:30 plans at 4–20 h on both pools, 3,711 charge-shape and 1,128 hold-shape refused pushes per write mode had said nothing of it. A plan whose cushion asked for nothing reads as before.
- **Refused, cushion-only plan**
  - On a cushion-only plan (chapter 15 part 1, "The cushion-only plan") the armed push calls the same figure "the 33.3% line". It defines that line in its basis sentence: "the 33.3% line is the 16% reserve floor plus 4 h of islanded backup load at the window close".
  - The refused push's short basis sentence does not, so the note keeps "floor+cushion line" there. Every NOTE of a refused cushion-only push follows its basis sentence, the caps note first, as the armed push orders its notes.
- **Such a push, 2026-10-12:** For 2026-10-12 with the Cores dark, on the held ratio at 4 h, it is "… The add-on will not raise the reserve tonight. Outage cushion only; no solar basis (only 0 scored calibration day(s), …). NOTE: nothing is armed to hold tonight's 33.3% floor+cushion line — residual risk remains.".
- **Before v1.205.1, and the card:** Before v1.205.1 the notes of such a push came between the lead and the basis. The card's refused lead carries no note (its "Island low, with charge" stat states the line).
- **Hold: which hold it is**
  - In the hold shape nothing is charged, and since v1.187.22 it says which hold, on the figure the hold was decided on.
  - One is "No overnight charge needed — even if the grid were lost overnight, the pack would close the charge window at ~37.5%, at or above the 31.1% floor+cushion line".
  - That figure is the trough the cushion test judged, `cushionTroughSocPct` against `cushionLineSocPct`, labelled as the islanded case it is (the whole-house low on the `legacy-pct` basis). It is never the unlabelled whole-house island trough the push used to state as "the projected overnight low SoC (0%)".
  - Another hold is "the need is under the minimum buy". Another is "no charge tonight (the window cannot cover the cushion)" with the shortfall disclosed, where it used to say "No overnight charge needed". The last is no window resolved.
- **The provisional solar band:** Since v1.198.0 a plan sized on the provisional solar band, a charge or any hold but the one with no window, also states the band's "PROVISIONAL SOLAR BAND" sentence — chapter 15 part 1, "The provisional band".
- **Insufficient basis: no plan**
  - The insufficient-basis shape is sent so the *absence* of a plan is explicit — the owner never wonders if the job died. A null plan can only ever render this shape regardless of the requested one.
  - Since v1.196.0 its body names what refused the plan (`plan.basisBlockedBy`, chapter 15 part 1, "basisBlockedBy"). An example is "No overnight charge plan tonight — the forecast/telemetry basis is incomplete: PV band coverage 72% < 78% (forecast present, tier=forecast, calDays 14/14), so nothing will be charged.".
  - A null plan — no panel, or no pool capacity, SoC or reserve reading — has words of its own. They are "No overnight charge plan tonight — the panel's pool readings (capacity, state of charge, reserve) are unavailable, so nothing will be charged.".
  - A refused plan issued before v1.196.0 reads as before.
- **Severity and delivery:** All severity `info` with a single `dedupId: 'night_charge_plan'` so the nightly message lands in **one updating card**, and dispatched via a *direct* `sendNotification` that bypasses quiet-hours and min-severity (design I10) — a plan queued past the charge-window open is worse than none. `NIGHT_CHARGE_NOTIFY_ON_HOLD=false` suppresses hold-night sends (still latching the day).
- **The spoken notice**
  - On a supervised arm the spoken advisory (`nightChargeSpokenNotice`, bilingual) states, since v1.187.22, the level and the expected draw: "Night charge notice. Charging the backup pool to about 80 percent, about 35 kilowatt hours, in the charge window that opens at 00:00. Cancel on the Power panel before then."
  - It gives no energy figure when there is no expected one, and says "less than 1 kilowatt hour" rather than "about 0". A night expected to charge nothing is spoken as the reserve held, "… ; no charge is expected." (§5).
  - The time is the window's, not "starting at": a pool that opens above the reserve is not charged at the open (the house draws it until the just-in-time force-charge).
- **A window a day out**
  - A window is a day or more out (v1.206.0) where `plan.window.startMs − plan.generatedAt` is 24 h or more (`siteTime.windowBeyondTonight`, the rule `fmtSiteDayHm` words the window sensors by).
  - On the APS tariff that is a Saturday evening for Monday 00:00 and the Sunday before a Monday holiday for Tuesday 00:00, 26.5 h after a 21:30 job. Every shape of the push then names the window (`chargeText.farWindowWords`: "Monday 12am–5am") in place of "tonight" / "overnight".
  - A charge is "Night-charge: charging to ~90% Monday 12am–5am (~46.6 kWh)" or "charge to ~90% recommended for Monday 12am–5am".
  - The others are "reserve held at 37% Monday 12am–5am — no charge expected", "planned charge for Monday 12am–5am NOT armed", "no plan for Monday 12am–5am" and "hold for Monday 12am–5am (no charge needed)".
  - A charge or a reserve hold opens "No charge is planned for tonight: the charge window opens Monday at 12:00 AM." and says "in that window".
- **Words for that window**
  - The island lows read "the low SoC after that window", one figure where the two are the same ("~0% with or without this charge"; "with no charge or with the plan's full buy" on a reserve read above the write) and no day beside them.
  - The notes and the supervised sentence read "that window's" for "tonight's", "needs no buy in that window", "the PV headroom of the morning after that window" and "if the car charges in that window" (`farNoteWords`, applied to the builder's own notes and tail only: a refusal reason and a basis sentence pass through as they are).
- **What is armed by then**
  - An armed push ends "The figures above are this evening's. A later evening run that arms the same window replaces this arm." (an arm persists only once announced, and then replaces the record; nothing is said of a later run that does not arm).
  - And a hold, a refused arm and an incomplete basis say what is armed at that moment — "so nothing is armed for it." / "Nothing is armed for it." / "Nothing is armed for that window.".
  - These stand in place of "nothing will be charged", "The add-on will not charge tonight" and "The add-on will not raise the reserve tonight". A later evening's plan for the same window could contradict those.
- **Words left unchanged:** A null plan and a plan with no window keep their words (there is no window to name). Inside 24 h v1.206.0 left every push, and at any distance the spoken notice (it already names the window's day), byte-identical to v1.205.1's.
- **Since v1.229.1** the projection names its low by the weekday where that falls later than the day after the evening ("the low SoC through Monday" for "tomorrow's low SoC"), and with `ARB_OUTAGE_CUSHION_HOURS` at `0` an economic buy says that nothing above the reserve is held for an outage, not that the pack covers the cushion.

**Web**: `NightChargeCard` on the Strategy panel, titled "Night-charge plan" (v1.191.0). The card is zero-prop and self-fetching, with `/api/night-charge/status` on a 60 s poll. Its clock times are in the status's `siteTimeZone` (none without it, never the browser's zone).

- **Plans a day or more out:** Since v1.206.0 the card's times carry the weekday for a charge plan's window that opens a day or more after the card is drawn ("in the Mon 00:00–Mon 05:00 window", `fmtWeekdayHHMMIn`, `farCardWindow`). A line under the figure then reads "No charge is planned for tonight — the charge window opens Mon 00:00." (`farLeadText`; not under a refused or closed-start lead).
- **Armed writes days ahead**
  - An armed write whose window is a day or more out is treated likewise: its banner gives the deadline with the weekday ("reserve → 50% at Mon 00:00"), and its button reads "Cancel this write". Once cancelled, the banner reads "Cancelled — the armed write is withdrawn." (`farBannerState`).
  - Each of these holds while the window is still a day or more out on the viewer's clock. From 24 h before the window the banner reads as every banner does inside 24 h ("Cancel tonight", "Cancelled — no write tonight.").
  - The card's hold, no-plan and refused leads and the status-blind Cancel keep their words at any distance — with its own matching 12 h client-side staleness guard.
- **Unavailable plan:** A null/incomplete/stale plan renders the grey "unavailable" shape, never a fabricated number.
- **Headline and figures**
  - Since v1.187.22 its headline is the charge the write arms — the expected draw and the level ("34.9 kWh — expected charge to ~80%"), or the level alone with no expected figure (`chargeFigureParts`, nightChargeText.ts) — and the worst case appears once, in the sizing line beneath it (`sizingLine`, the server's `sizingBasisText` wording, the calibration beside the figure it multiplies).
  - The stats label the sizing figures as such — "Worst-case arrival" (`targetSocPct`, sub "sizing basis", was "Expected SoC") and "Island low, no charge" / "Island low, with charge" (sub "if the grid were lost") — and a hold night shows the push's hold shape (`holdSummary`).
  - A night expected to charge nothing leads with the reserve the write holds ("50% — reserve held as a floor — no charge expected").
- **Refused and no-charge nights**
  - A night a write mode refused to arm (the status's `armRefusal`) leads with "Planned charge not armed tonight — `<reason>`." and no level or kWh (`refusedArmLead`), as the push does.
  - On a night expected to charge nothing the lead is "Planned reserve hold not armed tonight — `<reason>`.", and in auto mode it says "the write".
  - Since v1.205.0 the "Worst-case arrival" of a refused night names no reserve set (it said "reserve set to 38%" beside "The add-on will not charge tonight"). On a force-charge night with no start expected the headline states the reserve the night reaches ("expected charge to ~50%", §5).
  - A night expected to charge nothing shows no EV-contention line. The "Island low, with charge" stat states the line the plan is sized on (`floorCushionLinePct`).
- **Mid-day cycle section**
  - Beneath every shape whose status is known, a read-only section shows the mid-day cycle computed in shadow (`middayShadowView`): the outage backup, the 10:00–15:00 charge and its morning refresh, each with whether it would arm, the title of the evening notice it would have sent ("not sent"), and a closing note that nothing of it is armed, written or announced.
  - It has no control, and shows nothing with no mid-day leg or for a charge the evening armed (v1.228.0: that one is in the banner, with its Cancel); with `ARB_COST_WINDOW` on `super_off_peak`, an evening that turned a daytime charge down shows one line there instead, the reason, until midnight (part 6).
- **Charges that never ran:** Since v1.227.0 a charge whose write never went or was never confirmed leads the card in those words ("The charge did not start."), and since v1.228.0 a night left without a charge leads with that ("No overnight charge tonight — …") and states no buy and no level of the overnight plan (part 6).
- **Force-charge slots**
  - The card reads neither `forceChargeLeftOutSlots`, `forceChargeOnVerify` and the record's other ON fields, nor `recentOutcomes`, and no Home Assistant entity carries them: the slots an ON was not sent to and the ON's fate (v1.209.0) are in the status route's JSON, the ledger, the add-on log and the pushes only.
  - Since v1.213.0 the banner of a restored night whose morning summary was flagged gives that flag (`closeFlag`, part 2), which can name a slot the ON did not take on: "Night charge: force-charge not applied on slot(s) 3 — reserve restored to 16%."

---

### 10. Configuration

Add-on options (`config.yaml` → env):

| Option | Default | Range | Meaning |
|---|---|---|---|
| `NIGHT_CHARGE_ADVISOR_ENABLED` | `true` | bool | Master switch for the timers + surfaces (env compare is `!== 'false'`). Switched off during a charge, it ends it: the force-charge goes OFF and the raised reserve is restored (v1.227.0) |
| `NIGHT_CHARGE_MODE` | `advisory` | list(advisory\|supervised\|auto) | Write posture (v1.50.0). `advisory` starts no write (a raise already made is still restored); `supervised` runs the announced, cancellable, bounded, auto-reverting reserve write per charge night. In `cost` mode with `ARB_COST_MAX_SOC_PCT` above 50 it adds a force-charge that rides the verified write, or a line night's stood reserve, to the night's ceiling (v1.165.0) (§8b), and on a night whose outage line is higher than a 50% reserve holds it force-charges toward that line whatever the objective (v1.200.0); `auto` is honored only after gate graduation and operates as supervised until then. Unknown values fail closed to `advisory`. |
| `ARB_OUTAGE_CUSHION_PCT` | `15` | int 0–40 | Legacy fallback only: the cushion as % of pool, tested against the whole-house forward trough. It is used only when no islanded-load measurement exists. The primary cushion is `ARB_OUTAGE_CUSHION_HOURS` × (7-day mean islanded load × `ARB_ISLANDED_LOAD_SAFETY` ÷ discharge efficiency (v1.125.0) + the Cores' standby, the runway's figure (v1.201.0)). Never changes the independent floor alarm |
| `ARB_MIN_BUY_KWH` | `1` | float 0–50 | Below this recommended buy, the night is a "hold" |
| `ARB_CHARGE_CAP_KW` | `0` | float 0–50 | Grid-side charge-power ceiling for the feasibility cap. `0` = AUTO (v1.173.0): connected Cores × the per-Core rate (`FORCE_CHARGE_KW_PER_CORE`, 5.5 kW measured on the reference plant when unset) ÷ √RTE (~5.9 kW per Core there), counting, while the pool alarm stands, only the Cores it does not count out of the backup pool (v1.209.0); > 0 is a fixed override. Home load comes off separately via `ARB_GRID_INPUT_CAP_KW`. Sizing only, no device is ever set |
| `ARB_LOAD_P90_FACTOR` | `1.15` | float 1–2 | Floor of the calibrated load-band multiplier (`calibratedLoadBandFactor`, v1.106.0): the band can only widen above it, and it is the factor itself below 10 ledger samples |
| `NIGHT_CHARGE_NOTIFY_HOUR` / `_MINUTE` | `21` / `30` | clamped int 0–**22** / 0–59 | Evening-job fire time, site time. The catch-up window is `[fire, window start)`, so the hour is clamped below the start: to 22 with the preset (23 made the window empty, v1.39.0), and with another plan to the hour before its window opens, with a repair issue (`nightSchedule.ts`) |
| `NIGHT_CHARGE_NOTIFY_ON_HOLD` | `true` | bool | Send the nightly advisory even on hold nights (consistent "the job ran" confirmation) |
| `TARIFF_APS_*_CENTS` ×6 | `""` | str | The APS R-EV preset's per-period effective ¢/kWh from a bill (§3 table), used while `TARIFF_PLAN` is unset or `aps_r_ev`; empty = unconfirmed |
| `TARIFF_APS_RATES_CONFIRMED` | `false` | bool | While false, **every** `$` output is null regardless of entered rates; `TARIFF_RATES_CONFIRMED`, when set, decides instead, for any plan |
| `TARIFF_PLAN` | unset (`aps_r_ev`) | list(aps_r_ev\|flat\|two_tier\|custom) (optional) | The tariff the window is planned in (part 1, section 3). No window is planned on a plan with no cheap period (`flat`, or `two_tier` with `NIGHT_CHARGE_CHEAP_PERIOD` unset) or an unusable spec |
| `SITE_TIMEZONE` | unset | str (optional) | The zone of every local time here; unset: the container's `TZ` (Home Assistant's), else `America/Phoenix` |
| `ARB_OUTAGE_CUSHION_HOURS` | `4` | float 0–72 | Outage length the cushion carries the measured islanded load, and the Cores' standby (v1.201.0), through (v1.125.0); `0` disables the cushion (basis `disabled`, v1.133.0) and with it the outage condition of the daytime charge (v1.229.0) |
| `ARB_ISLANDED_LOAD_SAFETY` | `1.25` | float 1–5 | Multiplier on the 7-day mean islanded (panel) load in the cushion, not on the Cores' standby; raising it buys more |
| `ARB_OBJECTIVE` | `resilience` | list(resilience\|cost) | Sizing objective (§8b) |
| `ARB_COST_MAX_SOC_PCT` | `90` | int 50–100 | Cost-mode fill ceiling; above 50 it is reached by force-charge (v1.165.0); `50` disables the **cost** force-charge, not the line force-charge (v1.200.0) |
| `ARB_COST_WINDOW` | unset (`overnight`) | list(overnight\|super_off_peak) (optional) | `super_off_peak` arms the next day's daytime charge in place of tonight's on an evening whose conditions hold (v1.228.0; part 6, "The daytime charge in place of tonight's") |
| `ARB_GRID_INPUT_CAP_KW` | `17` | float 0–100 | The panel's total grid-input envelope shared by house load and charging; sets the live force-charge rate and the planner's contention cap (≤ 0 disables contention modelling). The default is the reference plant's measured figure; a home enters its grid-input breaker capacity |
| `NIGHT_CHARGE_CHEAP_PERIOD` | unset | str (optional) | The tariff period the planner charges in, by id; unset takes the plan's cheap period (`overnight` with the preset) |
| `FORCE_CHARGE_KW_PER_CORE` | unset (5.5) | float (optional) | The rate one Core takes into its pack under force charge (pack side). More below the table. |
| `EV_MAX_LOAD_W` / `EV_CHARGER_COUNT` | unset (`11520` / 1) | int (optional) | The per-hour EV block cap, shared with the EV detection engine, and the chargers that can run at once (2 or more add overlapping sessions) |

**More on `FORCE_CHARGE_KW_PER_CORE`:**

- **Rate and planner cap:** With the slots known, the slots × this value bound the force-charge rate that times the run, and the planner's AUTO cap is connected Cores × this ÷ √RTE. While the pool alarm stands, both count only the Cores it does not count out of the backup pool, never under one while a slot is connected (v1.209.0).
- **The fallback rate:** With no live rate the start's fallback rate takes that count only where this option is set (the counted Cores × this value), and is the fixed 10 kW where it is unset

The knobs below are env-only (not in the options form). `NIGHT_CHARGE_LATCH_PATH`, `NIGHT_CHARGE_PLANSNAP_PATH` and `NIGHT_CHARGE_ACTUATION_PATH` are the latch, persisted pre-window plan and actuation-state files, and all default beside the DB.

- **Load-band cap:** `ARB_LOAD_P90_CAP` (default `2.0`, `index.ts`) is the upper bound of the load-band widening. **If this is ever added to the options schema it MUST ship an `options:` default**, because `Number('')` is `0` and an unset option would pin the load band to zero.
- **Efficiency seams:** The last two are the shared efficiency seams, the first of which is `DISPATCH_ROUND_TRIP_EFFICIENCY` (default `0.86`, clamped [0.8, 1]). The advisor's charge leg is its square root ≈ 0.927, and since v1.194.0 the runway's and the SoC projections' charge leg too. The second is `RUNWAY_DISCHARGE_EFFICIENCY` (default `0.94`, clamped [0.8, 1]). Both are injected from `analytics.ts`, never re-declared.

---

### 11. Failure modes & known limitations

- **Basis-completeness gate.** No plan is sized on the Cores' solar band unless that band exists, the confidence tier is not climatology, `calScoredDays ≥ 4`, *and* realized band coverage ≥ 0.78 (`BASIS_MIN_BAND_COVERAGE`).
  - **Young installs:** From 4 to 13 scored days the plan is sized on a widened solar band (the provisional band, [part 1](15-1-night-charge-planning.md)); from 14 on the band as published. On a young install (or after a forecast-model reset, or Cores dark for weeks) that basis is refused nightly until 4 days have scored — this is by design, not a fault.
  - **Supervised and auto modes:** In a write mode the plan then stands on the panel's own solar readings once they have passed their checks (v1.204.0, [part 5](15-5-night-charge-panel-solar-basis.md)), else on the outage cushion alone with no solar credited (v1.203.0, the cushion-only plan, [part 1](15-1-night-charge-planning.md)).
  - **Nights with no plan:** In `advisory` mode, and where neither can be made (no window, a stale panel reading; the cushion-only plan also needs a cushion that is not disabled and a measured islanded load), the advisor publishes the explicit `insufficient_basis` shape.
  - **Provisional plans:** A provisional plan arms and writes like any other: the readiness verdict only demotes `auto` to `supervised`, the same announced, cancellable write, and provisional nights are ordinary ledger nights for it.
- **SHP2 offline / missing battery fields** ⇒ `recomputeNightChargePlan` returns null and the holder keeps the prior plan until the 12 h staleness guard nulls the surfaces: the figures in Home Assistant then read unknown and `ecoflow_night_charge_recommended` OFF. The state payload still goes out every 30 s, so the entities turn `unavailable` only where the add-on itself has stopped: at once by the MQTT will, else by the ~25 h `expire_after`. The scorer likewise cannot source actuals while the SHP2 projection is absent; affected nights land as MNAR exclusions, which the gate's expected-nights denominator counts against readiness.
- **Weekend tariff boundary (open question).** The model's per-instant weekday gating makes Friday's window Fri 23:00–24:00 only (Sat 00:00–05:00 is weekend off-peak) with the next window opening Mon 00:00 — a ~48 h carry sized against a 1-hour charge window (charge-power capped, `cushionShortfall` honestly flagged) on a mostly `mixed`-tier basis that never enters gate eligibility. This describes the APS R-EV preset. Whether real APS billing extends Friday's overnight into Saturday morning can only be settled from a bill; if it does, the correction belongs in `tariff.ts` weekday gating. Rates are null until confirmed, so no `$` output depends on the answer.
- **Hardware charge envelope.** The panel's `chargeWattPower` (`chChargeWatt`) is the AC charge-rate limit for EACH connected battery, 7.2 kW, equal to every source slot's `ratePower` and the charge time-task's `chargeWatts`; the pool's envelope is that times the connected Cores (21.6 kW with three).
  - **Measured rates:** Measured on the reference plant 2026-09-16/18: grid import pins at ~19.1 kW and the pack takes (19.1 − house) × ~0.93, up to ~17 kW across three Cores. Measured again 2026-10-13/14 (the recorder's one-minute `ac_in` and `grid_home_w` rows): each Core's own AC input peaked at 7,223 / 6,033 / 7,218 W, the three together at 18.1 kW, the main at 19,253 W.
  - **Derived charge cap:** Since v1.173.0 `ARB_CHARGE_CAP_KW` = 0 derives the cap from the connected Cores (since v1.209.0 less those the standing pool alarm counts out of the backup pool, never under one while a slot is connected); the old 7.2 kW under-stated every plan by reading the per-battery limit as the pool's. The dashboard's Smart Home Panel card labels the field "Charge limit (per battery)" with that envelope (v1.190.1).
- **Write posture is mode-gated and fail-closed.** In `advisory` (the default) the add-on performs no night-charge write but the restore of a raise already made.
  - **Supervised and auto**
    - `supervised` performs one announced, cancellable, bounded, auto-reverting reserve write per charge night. In `cost` mode above 50%, or on a night whose outage line is higher than a 50% reserve holds (v1.200.0), it adds a force-charge that rides the verified write, or a line night's stood reserve.
    - The force-charge is switched OFF at the target, the window close, a revert, a cancel or a grid loss (§8b). `auto` is demoted to supervised until the gate graduates (§8).
  - **Scoring:** Since v1.105.0 every night, actuated or not, is scored on the planner's own sizing basis ([part 3](15-3-night-charge-ledger-and-scoring.md), "Realized-need buy"), which reads neither the window's import nor the delivered charge.
- **The close account, the pool-aware force-charge and the ON's fate: what they do not cover (v1.209.0).**
  - **The close account**
    - The morning summary of an overnight night with no outage line whose force-charge rode it states its close ([part 2](15-2-night-charge-writes.md)).
    - It states none on a reserve-only night, on a night ended by a cancel or a grid loss, or on a night whose force-charge never started and whose evening notice did not name the force-charge's stop as its level (it announced no start, or the record holds no announced level); a mid-day leg has its own summary.
  - **Rate and ON under the alarm:** While the pool alarm stands for the panel, the force-charge's live rate is bounded by only the Cores the alarm does not count out (never under one while a slot is connected), and its ON is not sent to a slot the alarm names on a verdict whose newest counted reading is at most 15 minutes old, with no return dwell running and nothing contesting it (`forceChargePoolSlots`, [part 2](15-2-night-charge-writes.md)).
  - **The fallback rate:** With no live rate (`ARB_GRID_INPUT_CAP_KW` at or under 0, or no circuit reporting its watts) the start is timed on a fallback rate (`planRateFallbackKw`) that reads that count only where `FORCE_CHARGE_KW_PER_CORE` is set (the counted Cores × that value) and is the fixed 10 kW where it is unset, whatever the alarm counts.
  - **Readback and ledger:** The ON's readback check takes such a slot as out of the pool, and only a slot in the pool reading ON verifies the ON. The ledger records whether the ON took ([part 3](15-3-night-charge-ledger-and-scoring.md), "The fate of the force-charge ON").

  Known limits:
  - A loss the alarm has not yet raised is not counted: with no alarm standing nothing is read (`poolOutRead`), so a run of readings on its way to a raise takes no Core out of the rate and no slot out of the ON.
    - **While an alarm stands:** While one stands, the ON targets read its latched names, and the count reads its latched count or, where larger, the largest count on its way through a dwell (`countAtMost`).
    - **An unreadable verdict:** A verdict that cannot be read is taken as no alarm, like a panel with no tracker state: the store's reader returns nothing (one warning line per distinct failure), and every connected slot is counted for the rate and sent ON, for the planner's charge cap too.
  - With every connected slot left out no ON is sent (`decideForceCharge` declines the start, `noPoolSlots`). A night on which that lasts gets no force-charge and closes on the reserve alone. On a night whose record carries no line ask nothing is pushed for it (the declined-start push is sent only for a line ask), the morning summary says at most that the force-charge never started, with no cause, and the ledger row reads as a night with no ON ([part 3](15-3-night-charge-ledger-and-scoring.md)); the add-on log is the only place the cause is stated.
  - The start rule is unchanged. In cost mode the ON comes the time the charge needs plus a 15-minute buffer before the close, and not at all where that moment falls inside the last 20 minutes: a charge that needs under about 5 minutes is never switched ON. The ON's early re-issue goes 6 minutes after the ON's writes and its re-issue at the check 15 minutes after them; neither is sent in the last 20 minutes before the close. A charge that needs under about 13 minutes has room for neither, under about 22 for only the early one.
  - With no live rate and `FORCE_CHARGE_KW_PER_CORE` unset (the default), the start's fixed 10 kW takes no Core out. With one Core counted in the pool the live rate's bound would be 5.5 kW, so the start is timed for 10 kW against that 5.5 kW and comes later than the bound would time it, on a line night too.
  - Charge Now reading ON on a slot left out for the pool alarm still declines the whole start: `decideForceCharge` tests the panel's ON readings before it takes the left-out slots from its candidates, and the tick does not filter those readings. While that slot reads ON no ON goes to the slots in the pool. The add-on log states the cause, and on a night whose record carries a line ask so does the declined-start push, once the refusal has held 10 minutes; on any other night nothing is pushed for it.
  - The flat-pool hold of a line night's at-risk push (`lineFlatPushHeld`) and the clock a declined-start push quotes (`lineDeclinedLatestStartMs`) take, for their slot bound (`lineDeliverableRateKw`), the count of slots an ON is sent to (the clock, on a stale panel reading, the panel's last connected count), not the count the rate is timed with. The hold's rate is that bound alone. The clock's rate is the lower of that bound and the live rate, where there is one, and the live rate carries the rate's count.
  - A contest by flow is the newest usable reading's alone, and it is a verdict on the whole reading: `contested` (`poolOutRead`) takes that reading's flow as healthy only when every slot is seen carrying its share.
    - **Readings that do not contest:** A reading in which the named slot itself carries its share while another slot's flow is not judged, or is the one at fault, does not contest; and one counted reading whose flow cannot be judged (an idle pool, a charging pool) ends a contest that earlier readings had raised. The named slot is then left out of the ON on the latch and that reading.
    - **Effect on the charge:** The start is timed without that slot either way, so the close is not lowered by it; a Core that is in fact in the pool is not charged that night.
    - **No memory between readings:** A return dwell and a contest by names have no memory either: one reading with the capacity short ends a return dwell that was running, and one reading that names the latched set ends a contest by another set, and on that tick the named slot is left out again.
  - A slot the alarm counts short and has not named is taken out of the connected slots' count even when the short slot is one that no longer reads connected (the tracker's roster follows the panel's own connected flag, the force-charge's list the hardware link). The rate, and the plan's automatic charge cap, then count one Core fewer than the pool holds until the alarm names the slot. The start still covers the need; a cap that binds on charge power sizes a smaller buy.
  - The ON's readback check is handed the slots left out of the connected list. A slot the alarm names that no longer reads connected is not among them, so its reading ON would still count as proof.
  - The log line of a verified ON says "it applied late" whenever a failure warning went before it, also where the check came to verify because the alarm now names the slot the warning named out of the pool.
  - A line night's re-ON has its own readback check (`lineReOnCheckDue`), and that check does not read the pool alarm. A slot it switched back on that the alarm names out afterwards counts as not applied when it reads OFF under the ceiling, and as a slot that took the re-ON when it reads ON. The rule that only a slot in the pool reading ON proves an ON applies to the first ON's check alone ([part 2](15-2-night-charge-writes.md)).
  - A slot the ON was sent to is out of the pool for the ON's readback check when the alarm's verdict leaves it out there (named since the ON, or named before it on a verdict the ON did not act on). The add-on log line of a verified ON names it.
    - **Ledger row and morning summary:** The ledger row names only the slots left out at the ON (and, in a failure with no slot in the pool reading ON, the slots out of the pool among the failed ones, not marked as such), and the morning summary names the slots left out at the ON only where it gives a close account (an overnight leg with no line ask, not ended by a cancel or a grid loss).
    - **What a failure names**
      - In a failure on some slots (a slot in the pool reads ON, another reads OFF under the ceiling) nothing the force-charge writes names a slot that is out of the pool for the check: the failed list, the failure's log lines and its push hold only the slots judged failed.
      - Such a slot is named only if a later readback verifies the ON while the verdict still leaves it out, in that log line ([part 3](15-3-night-charge-ledger-and-scoring.md)).
  - A slot left out at the ON gets no ON later that night, whatever the alarm does: the ON is sent once a night, and its re-issues and a line night's re-ONs go only to the slots it was sent to (while the record keeps its slot list).
    - **Re-issues and cost nights:** A slot the ON was sent to is in no re-issue sent while the readback check takes it as out of the pool. On a cost night nothing switches it on once the check has verified the ON or declared it failed.
    - **Later re-ONs:** On a line night a later re-ON (`lineReOnDue`) includes it only once the alarm's verdict no longer leaves it out, and under that re-ON's own conditions.
  - No reader of the ledger decides on the columns of the ON's fate. The readiness gate, `forceChargeStateAt` and the mid-day hour mask read `force_charge_on_at_ms` alone, so a night whose ON never took still reads to them as a night whose force-charge was on. Every fate stamp writes that time again from the record, and the record takes the ON before the first switch-on write goes out. So a night on which the add-on restarted before any ON command was sent, and none followed, reads to them the same way ([part 3](15-3-night-charge-ledger-and-scoring.md)).
  - The last stamp of the ON's fate, at the leg's first OFF, is made once, after the OFF's switch-off writes. A restart during those writes leaves it unmade, and a fate stamp lost before it stays lost.
  - The close account flags the morning summary's lead and title only where the force-charge never started, did not take effect, or was never confirmed short of its stop, or (since v1.213.0) where the pool read more than 1 point under the announced level at the close. A force-charge whose ON was verified and that was switched off early (on a grid-loss reading that did not end the night, or by the run backstop) is flagged only by that last test; otherwise it keeps the lead "completed" and the plain title, and the body states the early switch-off and the close.
- **A ledger row with no stored window** is unscoreable, and **v1.132.0 distinguishes the two reasons**: a *pre-v1.39.0* row predates the window columns (a data-vintage problem), while a current-`algo_version` row with no window simply had **no cheap window to resolve that night** — normal on a tariff day that offers none, e.g. Saturday on the APS R-EV preset.
  - **How both reasons are captured:** Both capture as `scored=0`, now with different `score_notes`; calling the second a "pre-v1.39.0 row" sent readers hunting a migration bug that was not there.
  - **Nights past the retention:** Nights whose raw telemetry has aged past the configured samples retention (default 30 days) capture honestly unscored rather than staying open forever.
- **The calibration table is not yet live.** The `night_charge_calibration` table (seasonal cushion, buy de-bias, EV-tail inflation) exists as schema and API only and nothing reads or writes it. Three ledger-driven calibrations do run, computed directly from `night_charge_ledger` rows:
  - the announced-buy de-bias (§15.12);
  - the load-band factor (§8);
  - the cost-ceiling load and PV de-bias (§15.13).

  Since v1.125.0 the cushion is sized from the measured islanded load (`ARB_OUTAGE_CUSHION_HOURS` / `ARB_ISLANDED_LOAD_SAFETY`). `ARB_OUTAGE_CUSHION_PCT` is only its legacy fallback.

---

### 12. Announced-buy de-bias (`calibratedBuyDebiasFactor`, v1.112.0)

The 08-26/27 night announced "buy ~21.6 kWh" and delivered ~35.8 — a 1.66×
under-prediction. Actuation is bounded by the reserve setpoint so nothing unsafe
happened, but the announcement is the advisory's product.

- **The factor** is the MEDIAN of `delivered_kwh / buy_kwh` over
  eligible ledger nights (actuated, scored, no disclosed cushion shortfall, plan ≥ 3
  kWh), FLOOR 1.0 (only ever raises the announcement — the raw physics estimate is
  the lower bound), CAP 1.75, minSamples 7.
- **What the factor multiplies:** It multiplies the ANNOUNCED figure only:
  `plan.buyKwh` stays raw and is what the ledger records. ★ This is the
  self-reference guard: feeding the debiased figure back would collapse each night's
  ratio to ~1 and the learner would eat its own output. `chargeTonight` thresholds
  on the raw figure so learned data can never flip the decision, only the
  disclosure.
- **Worst-case figure and disclosure:** v1.187.22: the factor multiplies the
  worst-case figure only, which no spoken or pushed line states. The rationale's
  sizing sentence and the card's sizing line name the de-biased figure with the
  calibration beside it, and the expected buy (§5) is never de-biased. New plan
  fields `buyKwhDebiased` / `buyDebiasFactor`; the rationale and the card disclose
  the calibration when active. This is the first live producer/consumer for the
  design §3.4 "buy de-bias" lane.

**One delivered basis (v1.187.3).** A night is a sample only when its
`delivered_basis` is `DELIVERED_BASIS` (`source-charge`, §6 "DELIVERED ENERGY").

- **Older rows:** Rows captured before v1.187.3 hold the import-minus-house-load
  estimate, which under-counts any night the SHP2 carried the house from the pack
  inside the hold (2026-09-30: a 0.26 delivered/planned ratio for a true ~1.1);
  they are kept as recorded, never samples, and counted in the result's
  `setAside`.
- **Before enough nights:** Until seven nights on the current basis exist the
  factor is 1.0 with basis `default`, and the `announced-buy calibration
  UNMEASURED (N eligible night(s), M set aside …)` line says so on change.
- **Reported basis and samples:** `plan.buyDebiasBasis` / `plan.buyDebiasSamples`
  report the learner's own basis and sample count; before v1.187.3
  `buildNightChargeInputs` copied only the factor, so every plan reported
  `default` / 0 whatever the learner said (the 09-30 log counted 6 eligible
  nights while the plan said 0).

**One stratum per window kind.** A mid-day leg charges beside the sun and an overnight one in the dark, so their
delivered/planned ratios are not one population.

- **Rows the factor reads:** The factor reads only the rows of the leg's window kind (`ledgerRowWindowKind`: a row
  written before the charge cycle record is overnight). The planned figure is the morning refresh's worst case
  (`refreshed_buy_kwh`) when the row has one. Every row is overnight unless `ARB_COST_WINDOW` is `super_off_peak`, so
  the overnight factor is the one it always was.
- **What stays pooled:** The load band and the cost-ceiling load factor stay pooled: they learn the forecast load
  over the 24 hours from issue, which does not depend on the window, and a thin mid-day stratum would sit on their
  floors.

### 13. Cost-ceiling load and PV de-bias (`costSurplusLoadFactor`, v1.187.1; `costSurplusPvFactor`, v1.196.0)

The cost ceiling leaves room for the morning surplus, Σ max(0, P50 PV − load) over window
close → +14 h. The load forecast is the panel's hour-of-day history curve, and on every ledger
night `/api/night-charge/status` shows on 2026-09-30 (09-23..29) it ran above the measured load
(`load_err_frac` −0.29 to −0.43, the actual under the load P10 on all seven). Every kW of
over-forecast load is a kW of sun the ceiling leaves no room for: the 09-29 ceiling of 77.7%
bought ~18.9 kWh, the pool was full by 13:00 on 09-30 and ~9-12 kWh of PV was curtailed until
~16:00.

The other term is censored the other way. The P50 PV is the analytics forecast, whose solar fit
and `pvBiasFactor` (`analytics.ts`) learn from hours when the pool was full and the Cores shed
their PV, so on exactly the sunny mornings the ceiling matters the P50 under-states the sun, the
surplus comes out small and the ceiling high. Since v1.196.0 that term is de-biased
too, from the same ledger rows.

The surplus the cost ceiling uses is computed on a de-biased load and a de-biased P50 PV by
`buildCostSurplusLoad` (`nightChargeAdvisor.ts`; `index.ts` supplies the ledger read, the hourly
panel-load query and the tariff timezone's clock hour as callbacks):

- **Builder** (`buildCostSurplusLoad`): the hours are those of the raw morning surplus (window
  close → +14 h, an hour with no day-ahead load skipped).
  - **When the builder returns null:** It returns null — the planner keeps the raw surplus — in
    resilience mode, with no morning hour, or when neither factor applies (a load factor of 1 —
    under 5 ledger nights, or a load at or above its forecast — and a PV factor of 1). A ledger
    read that throws counts as no nights.
  - **Panel-load query and log:** The panel-load query runs only when the load de-bias can apply;
    a query that fails or returns nothing leaves every hour on its forecast. A change of either
    factor, its sample count or the floor coverage is logged once (`night-charge: cost-ceiling
    surplus counts the house load at ×… and the median sun at ×…`).
- **Factor** (`costSurplusLoadFactor`): the median of `1 + load_err_frac` over the ledger rows
  of the last `COST_SURPLUS_LOAD_LOOKBACK_DAYS` (14) days (rows with no finite error, or an
  actual of 0 or less, are not samples). Capped at **1** — the load is only ever lowered, so
  the ceiling can only fall. Under `COST_SURPLUS_LOAD_MIN_SAMPLES` (5) nights it is 1; from
  there the correction ramps in linearly (`n / COST_SURPLUS_LOAD_FULL_SAMPLES`, whole at 10).
  Bounded below at `COST_SURPLUS_LOAD_FACTOR_MIN` (0.6): `actual_load_kwh` skips telemetry
  gaps, so a broken night under-counts the actual.
- **Physical floor** (`measuredHourlyLoadFloorW`): per local clock hour, the least hourly-mean
  panel load over the trailing `COST_SURPLUS_FLOOR_DAYS` (7) days, read in hourly buckets; an
  hour seen on fewer than `COST_SURPLUS_FLOOR_MIN_DAYS` (4) days has no floor.
- **Per hour** (`costSurplusLoadW`): the expected-value EV block (`predictedEvLoadW`) is kept
  whole; the rest is `max(rest × factor, min(floor, rest))` — never below the floor, never above
  the forecast. An hour with no floor keeps its forecast.
- **PV factor** (`costSurplusPvFactor`, v1.196.0): the median of `1 + pv_err_frac` over the same
  rows. That is the ledger's realized/forecast ratio of the same 24 h P50 PV sum the morning
  hours are part of.
  - **Rows that count**
    - Only a row that measured the sun counts: forecast tier, and its PV verdict standing
      (`pv_verdict_set_aside` NULL, the readiness gate's own PV pool).
    - The row also needs a forecast of at least `COST_SURPLUS_PV_MIN_FORECAST_KWH` (5 kWh: a
      near-dark day's ratio is noise), an error over −1, and to be **not saturated**
      (`pv_saturated`, below). A row captured before the column (NULL) counts: censoring only
      pulls its ratio down, toward the forecast as is.
  - **Bounds of the factor:** **Expand-only** — at least 1, so the sun is only ever raised and
    the ceiling can only fall; at most `COST_SURPLUS_PV_FACTOR_MAX` (**1.3**); under 5 nights it
    is 1, and it ramps in as the load factor does, whole at 10.
  - **Hourly scaling:** Per hour (`costSurplusPvW`) the P50 is scaled by it but never past that
    hour's own P90 (the band's best case), and the P90 stand-in itself is not scaled.
  - **Dark Cores and sunny weeks:** While the Cores are dark no night is a sample (the actual PV
    is withheld, or, on a row planned on the panel's readings (v1.204.0), its verdict is set
    aside) and the factor stays 1; in the sunniest weeks, when most days saturate, it may stay 1
    too — the honest result of leaving out days that measured the curtailment.
- **Saturation** (`pvSaturationColumns`, `nightLedgerScoring.ts`): the outcome capture records the highest pool SoC over
  the forecast span the PV actual is summed over as `actual_max_soc_pct`. The SoC is `backup_pct`, after the 3-sample
  median filter the trough uses.
  - **The charge taper:** `pv_saturated` = 1 when that highest SoC reached the charge taper, where the Cores start
    shedding PV. The taper is `saturationThresholdPct` of the home Cores' mean `chgMaxSoc` (90 with a 100% ceiling or
    none reported).
  - **Core charge ceilings:** A Core's own `chgMaxSoc` counts only while its projection is a fresh reading
    (`dpuContentFresh`) that carries one; a dark Core, and a fresh one that reports none, counts at 100
    (`chargeCeilingPctsOf`, v1.210.2), the most a ceiling can be, never its last cached setting. The panel reports no
    charge ceiling of its own (its force-charge ceiling is another setting).
  - **Misplaced line, missing readings:** A line placed too high can only keep a day whose PV was shed, at a ratio no
    higher than its true one, so the factor can only come out lower and the ceiling higher; one placed too low could
    drop a real day and move the factor either way. NULL with no reading. The held-telemetry and forecast-span resets
    clear both with the PV actual.
- **Use** (`debiasedCostSurplusKwh`): the de-biased P50 (or P90 stand-in) replaces the raw one
  only where it is **larger**, and never so large that the ceiling falls below the pack the
  resilience lift arrives at (`targetPackKwh`; the force-charge stops at the ceiling) — unless
  the raw ceiling already sat below it. Raw unknown ⇒ raw.
  - **A `cushionShortfall` night keeps the raw surplus**: there the arrival is derated (charge
    rate, a predicted EV sharing the grid input, a clamp) below the requirement. A stop bounded
    by that arrival could fall under the cushion line the raw stop cleared.
  - An example is a 10 kW islanded load (line 73.71%), a 12 kW grid input and a 40 kWh session
    predicted at window open. They give an arrival of 21.5%, a raw stop of 77.7% and a
    de-biased one of 72.8%.
  - A car that never plugs in lets the force-charge run at full rate to that de-biased stop.
  - **Every other night:** On any other night the arrival holds the line: on the islanded
    cushion it is the trough itself, and on the legacy band its whole-house trough clears the
    line.

Scope: cost mode only, and only the `p50` / `p90` bases — a long-gap night keeps its pessimistic P10 pre-peak surplus.

- **What stays on the forecast:** The P90 over-buy flag, the resilience sizing, the setpoint requirement, the islanded
  cushion, the solar model, the runway and every alarm read the forecast load and PV as before. The PV term is de-biased
  for the cost ceiling only: the solar fit and `pvBiasFactor` that feed the alarm-facing forecast still include hours
  when the pool was full (curtailed output), and are unchanged.
- **Shown on the plan:** Plan fields `costCeilingSurplusRawKwh`, `costSurplusLoadFactor`, `costSurplusLoadSamples`, and
  since v1.196.0 `costSurplusPvFactor`, `costSurplusPvSamples` (cost mode; null with no de-biased surplus and on a
  long-gap night; 1 and 0 on a surplus from before the PV factor; a term the ledger did not de-bias reads 1 — the load
  pair is 1 with its nights when only the sun was de-biased, and the PV pair 1 when only the load was).
- **In the rationale:** When the de-bias widened the headroom the rationale gives both figures and names each term that
  moved it ("counting the house load at ×0.793 of its forecast from 6 realized nights and the median sun at ×1.095 of
  its forecast from 10 realized nights").
- **Stored in the ledger:** Ledger columns (`costSurplusLedgerColumns`, written with each plan row): `cost_surplus_kwh`
  (the headroom used), `cost_surplus_raw_kwh` (on the forecast as is), `cost_surplus_load_factor`,
  `cost_surplus_load_samples`, `cost_surplus_pv_factor`, `cost_surplus_pv_samples`; NULL in resilience mode, with no
  de-biased surplus and on rows before v1.187.1 (the PV pair: v1.196.0), a factor of 1 for a term not de-biased, used =
  raw where the de-bias did not widen the headroom. Outcome columns `actual_max_soc_pct` and `pv_saturated` (v1.196.0,
  above).

Reconstructed on the 2026-09-29 night (the hourly shape of the 09-30 band, P50 PV scaled to
the recorded 20.55 kWh surplus) with the six rows scored before it that the status still shows
(09-23..28, ×0.793): ceiling 77.7% → 72.8%. The deployed planner reads up to 14 days of the
ledger, the correction whole at ten nights, including rows the status no longer shows, so the
factor it applies differs and the log line above states it; the same morning at ×0.70 gives
70.7%. Harness: `scripts/mutate-v1187-1f.mjs` (53).

On the 2026-10-12 evening fixture (cost, a 90% maximum, force-charge riding, a 40 kWh P50
morning surplus), ten unsaturated nights whose sun ran 5–13% over the P50 (×1.095) widen the
headroom to 45.7 kWh: the ceiling and the force-charge stop fall 56.6% → 50.4%, the worst-case
buy 44.88 → 39.93 kWh and the expected one 11.6 → 5.1 kWh. Harness: `scripts/mutate-v1196-night.mjs`
(P-i..xx).

